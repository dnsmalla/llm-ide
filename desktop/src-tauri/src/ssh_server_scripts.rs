//! Constant POSIX `sh` scripts that run on the SSH server, and the parsers for what they print.
//!
//! Each script is a compile-time constant that `ssh` receives as one command string. Variable data
//! (release version, checksum, nonce, the tarball, the secrets payload) arrives only on stdin, so no
//! caller text is ever spliced into a shell command. Scripts print results as
//! `__LLMIDE_<NAME>__=<value>` lines; the parsers read only those, so login banners and rc-file noise
//! are harmless.

use serde::Deserialize;

use crate::confirm::herr;
use crate::fs_ops::FsError;
use crate::remote::marker;
use crate::remote_deploy::MIN_DISK_MB;

const PROBE_FAILED: &str = "SSH_PROBE_FAILED";
const STATE_FAILED: &str = "SSH_STATE_FAILED";
const STATE_INVALID: &str = "SSH_STATE_INVALID";
const PORT_MIN: u16 = 3460;
const PORT_MAX: u16 = 3479;
const CLAUDE_VERSION_MAX_CHARS: usize = 64;

/// Shell helpers shared by the scripts. Validation mirrors [`valid_release_name`] and friends so the
/// server rejects the same inputs the app rejects.
macro_rules! sh_validators {
    () => {
        r##"valid_version() {
  case "$1" in
    ''|.*|-*|*[!A-Za-z0-9._-]*) return 1 ;;
  esac
  [ "${#1}" -le 64 ]
}
valid_nonce() {
  case "$1" in
    ''|*[!A-Za-z0-9]*) return 1 ;;
  esac
  [ "${#1}" -ge 16 ] && [ "${#1}" -le 128 ]
}
valid_sha() {
  case "$1" in
    ''|*[!0-9a-f]*) return 1 ;;
  esac
  [ "${#1}" -eq 64 ]
}
"##
    };
}

/// Helpers that read `state.json` and identify the core process. Identification goes through
/// `/proc/<pid>/cmdline` and the pid recorded by this tool, never a pattern-based kill.
macro_rules! sh_state_helpers {
    () => {
        r##"state_field() {
  [ -f "$STATE" ] || return 0
  sed -n "s/.*\"$1\":\([0-9][0-9]*\).*/\1/p" "$STATE" | head -n 1
}
is_core() {
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
  # The script's own shell carries this script text (which names server.mjs) in its command
  # line, so its own pid is excluded explicitly.
  [ "$1" != "$$" ] || return 1
  [ -r "/proc/$1/cmdline" ] || return 1
  # cmdline is world-readable and pids get reused, so a process of another account that runs a server.mjs is
  # never the core: it must belong to the user running this script. Fail closed if the owner cannot be read.
  OWNER=$(stat -c %u "/proc/$1" 2>/dev/null) || return 1
  [ -n "$OWNER" ] && [ "$OWNER" = "$(id -u)" ] || return 1
  tr '\0' ' ' < "/proc/$1/cmdline" | grep -F -q server.mjs
}
is_alive() {
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
  kill -0 "$1" 2>/dev/null || return 1
  # A zombie still answers kill -0 until its parent reaps it, so where /proc exists its state is read.
  if [ -r "/proc/$1/stat" ]; then
    S=$(sed 's/^.*) //' "/proc/$1/stat" | cut -c1)
    [ "$S" != Z ] || return 1
  fi
  return 0
}
"##
    };
}

/// The start lock that START, INSTALL, ROLLBACK and UNINSTALL take before they read or change any state. It is the
/// `$ROOT/.start.lock` folder; its `pid` file names the holder: the holder's pid on line 1 and its process start time
/// on line 2 (empty where /proc is missing). Needs ROOT and the helpers of `sh_state_helpers!()` defined before it.
macro_rules! sh_start_lock {
    () => {
        r##"LOCK="$ROOT/.start.lock"
# 1 while this script holds the lock. The EXIT trap releases the lock only when this script took it.
LOCK_HELD=0
# The start time of a process: field 22 of /proc/<pid>/stat. It is counted after the last `)`, so a command name
# with spaces or parentheses cannot shift the fields. A pid that another process has since taken has another start
# time, which tells the two apart. Prints nothing where /proc is missing or unreadable.
proc_start_time() {
  case "$1" in ''|*[!0-9]*) return 0 ;; esac
  [ -r "/proc/$1/stat" ] || return 0
  sed 's/^.*) //' "/proc/$1/stat" 2>/dev/null | cut -d ' ' -f 20 | tr -cd '0-9'
  return 0
}
# A lock folder is stale when its recorded pid is gone. Without a readable pid the holder may still be between
# mkdir and its pid write, so the folder is stale only when it is older than 120 seconds. A live pid whose recorded
# start time differs from the live process's start time was reused by another process, so the folder is stale too.
start_lock_is_stale_at() {
  DIR=$1
  HOLDER=$(head -n 1 "$DIR/pid" 2>/dev/null || true)
  case "$HOLDER" in
    ''|*[!0-9]*) ;;
    *)
      if is_alive "$HOLDER"; then
        # Only when both start times are readable does a difference count; otherwise a live pid is the live holder.
        RECORDED=$(sed -n 2p "$DIR/pid" 2>/dev/null || true)
        SEEN=$(proc_start_time "$HOLDER")
        case "$RECORDED" in ''|*[!0-9]*) return 1 ;; esac
        case "$SEEN" in ''|*[!0-9]*) return 1 ;; esac
        if [ "$RECORDED" != "$SEEN" ]; then return 0; fi
        return 1
      fi
      return 0
      ;;
  esac
  NOW=$(date +%s)
  MTIME=$(stat -c %Y "$DIR" 2>/dev/null || stat -f %m "$DIR" 2>/dev/null || true)
  case "$MTIME" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ $((NOW - MTIME)) -gt 120 ]
}
start_lock_is_stale() {
  start_lock_is_stale_at "$LOCK"
}
# Returns 0 when the lock is taken, 1 when a live script holds it, 2 when the lock cannot be created.
# A stale lock is reclaimed by rename, never by rm and then mkdir. Two scripts can both judge the same lock stale;
# a rename of one path succeeds for only one of them, and the other answers busy. The renamed folder is judged
# again, because a lock that a script took after our check is live, and it is put back when nothing took its place.
take_start_lock() {
  if mkdir "$LOCK" 2>/dev/null; then
    # Ours from here, before the holder file exists: an exit in between must still remove the folder.
    LOCK_HELD=1
    return 0
  fi
  [ -d "$LOCK" ] || return 2
  start_lock_is_stale || return 1
  RECLAIMED="$LOCK.stale.$$"
  # A script that retries can have left this name behind on an earlier try; mv would then move the lock inside it.
  rm -rf "$RECLAIMED"
  mv "$LOCK" "$RECLAIMED" 2>/dev/null || return 1
  if ! start_lock_is_stale_at "$RECLAIMED"; then
    # Not put back over a lock that another script has just created: that folder stays where it is.
    if [ ! -e "$LOCK" ]; then
      mv "$RECLAIMED" "$LOCK" 2>/dev/null || true
    fi
    return 1
  fi
  rm -rf "$RECLAIMED"
  mkdir "$LOCK" 2>/dev/null || return 1
  LOCK_HELD=1
}
# Writes this script as the holder. A pid file that cannot be written removes the lock again, so no lock is left
# without a holder that could ever release it.
hold_start_lock() {
  if ! printf '%s\n%s\n' "$$" "$(proc_start_time "$$")" > "$LOCK/pid"; then
    rm -rf "$LOCK"
    LOCK_HELD=0
    return 1
  fi
}
# Removes the lock this script holds. A script that did not take the lock removes nothing, so another script's lock
# is never deleted.
release_start_lock() {
  [ "$LOCK_HELD" -eq 1 ] || return 0
  LOCK_HELD=0
  # The folder at this path can be another script's by now: a stale lock is reclaimed by rename, and a script that
  # judged ours stale may have moved it away before a third one took the path. Only a folder that names this script,
  # or names nobody yet, is removed.
  OWNER=$(head -n 1 "$LOCK/pid" 2>/dev/null || true)
  if [ -z "$OWNER" ] || [ "$OWNER" = "$$" ]; then
    rm -rf "$LOCK"
  fi
  return 0
}
"##
    };
}

/// Removes the upload files of installs that are gone. INSTALL receives its bundle as `.upload.<pid>` in the server
/// root, outside the lock, so a killed install can leave one behind. Needs `is_alive` from the state helpers.
macro_rules! sh_dead_uploads {
    () => {
        r##"# Only a suffix that is all digits, whose pid is dead, is removed: a live pid is another install still uploading,
# and any other name is not ours to judge.
remove_dead_uploads() {
  for LEFT in "$ROOT"/.upload.*; do
    [ -f "$LEFT" ] || continue
    LEFT_PID=${LEFT##*.}
    case "$LEFT_PID" in ''|*[!0-9]*) continue ;; esac
    is_alive "$LEFT_PID" && continue
    rm -f "$LEFT"
  done
  return 0
}
"##
    };
}

/// Stops the core recorded in `state.json`: TERM, up to 5 s grace, then KILL.
macro_rules! sh_stop_core {
    () => {
        r##"stop_core() {
  PID=$(state_field pid)
  # state.json is the only record of the core, so it is deleted only when the pid is provably
  # gone or after a kill succeeded. A live pid that cannot be confirmed as the core is left alone.
  if ! is_alive "$PID"; then
    rm -f "$STATE"
    printf '__LLMIDE_STOP__=not_running\n'
    return 0
  fi
  if ! is_core "$PID"; then
    printf '__LLMIDE_STOP__=unknown\n'
    return 1
  fi
  kill -TERM "$PID" 2>/dev/null || true
  i=0
  while is_alive "$PID" && [ "$i" -lt 5 ]; do
    sleep 1
    i=$((i + 1))
  done
  if is_alive "$PID"; then
    kill -KILL "$PID" 2>/dev/null || true
    sleep 1
  fi
  if is_alive "$PID"; then
    printf '__LLMIDE_STOP__=unknown\n'
    return 1
  fi
  rm -f "$STATE"
  printf '__LLMIDE_STOP__=stopped\n'
}
"##
    };
}

/// The directories the Claude CLI commonly installs to, as `LLMIDE_PATH_PREFIX`. PROBE uses it for the
/// `claude` lookup and START puts it in front of the core's PATH, so the probe and the core find the same
/// `claude`. The login PATH of a non-interactive ssh session often misses these directories.
macro_rules! sh_path_prefix {
    () => {
        r##"LLMIDE_PATH_PREFIX="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.claude/local:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:/snap/bin"
"##
    };
}

/// Reports the server's OS, disk, installed releases and Claude CLI. Never fails on a missing
/// tool: every probe degrades to an empty or zero value so the app can explain what is missing.
pub const PROBE: &str = concat!(
    r##"set -u
umask 077
LC_ALL=C
export LC_ALL
printf '\n'
printf '__LLMIDE_UNAME__=%s\n' "$(uname -s) $(uname -m)"
FREE_KB=$(df -Pk "$HOME" 2>/dev/null | awk 'NR == 2 { print $4 }')
case "$FREE_KB" in ''|*[!0-9]*) FREE_KB=0 ;; esac
printf '__LLMIDE_FREE_MB__=%s\n' "$((FREE_KB / 1024))"
INSTALLED=$(ls -1 "$HOME/.llmide-server/releases" 2>/dev/null | tr '\n' ' ')
printf '__LLMIDE_INSTALLED__=%s\n' "${INSTALLED% }"
CUR=$(readlink "$HOME/.llmide-server/current" 2>/dev/null || true)
printf '__LLMIDE_CURRENT__=%s\n' "${CUR##*/}"
# The glibc version decides which bundle the server can load. `getconf GNU_LIBC_VERSION` prints
# "glibc 2.31"; musl has no such variable, so the value is empty there. Only digits and dots are kept.
GLIBC=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{ print $2 }' | tr -cd '0-9.')
printf '__LLMIDE_GLIBC__=%s\n' "$GLIBC"
# The sha of the bundle the current release was installed from. The app compares it with the bundle it holds, so
# a rebuilt bundle with the same version is replaced. Only [0-9a-f] is kept, so the file cannot inject text.
CUR_SHA=""
if [ -f "$HOME/.llmide-server/current/BUNDLE_SHA256" ]; then
  CUR_SHA=$(tr -cd '0-9a-f' < "$HOME/.llmide-server/current/BUNDLE_SHA256" | cut -c1-64)
fi
printf '__LLMIDE_CURRENT_SHA__=%s\n' "$CUR_SHA"
"##,
    sh_path_prefix!(),
    r##"# The output is filtered because the server controls it: only plain text survives, so it cannot carry
# a marker.
CLAUDE_LINE=$(PATH="$LLMIDE_PATH_PREFIX:$PATH" claude --version 2>/dev/null | head -n 1 | tr -cd 'A-Za-z0-9 ._()-' || true)
printf '__LLMIDE_CLAUDE__=%s\n' "$CLAUDE_LINE"
"##,
);

/// Unpacks a release. Stdin is `<version> <sha256>\n` followed by the raw `.tar.gz`. The upload is received and checked
/// before the start lock is taken; the lock covers only the unpack and the switch.
///
/// The header is read with the `read` builtin: dash and bash both consume non-seekable input one
/// byte at a time for `read`, so the tarball after the newline is not swallowed. A read-ahead
/// tool such as `head` would take tarball bytes with it and fail the checksum.
pub const INSTALL: &str = concat!(
    r##"set -eu
umask 077
LC_ALL=C
export LC_ALL
ROOT="${HOME:?}/.llmide-server"
"##,
    sh_validators!(),
    sh_state_helpers!(),
    sh_start_lock!(),
    sh_dead_uploads!(),
    r##"DONE_MARK=0
# This script's upload, `$ROOT/.upload.<pid>`, set once the header is valid. Empty before that, so on_exit has
# nothing to remove for an early exit.
UPLOAD=""
STAGE=""
REL=""
SWAP_OLD=""
mark() {
  DONE_MARK=1
  printf '__LLMIDE_INSTALL__=%s\n' "$1"
}
# Keeps the new release and the one `current` pointed at before the switch (the rollback target) and removes
# every other release. Only names that pass valid_version are considered, so nothing outside releases/ is
# touched, and a removal that fails is ignored: the new release is already live.
prune_releases() {
  for DIR in "$ROOT/releases"/*; do
    [ -d "$DIR" ] || continue
    NAME=${DIR##*/}
    valid_version "$NAME" || continue
    [ "$NAME" = "$1" ] && continue
    [ "$NAME" = "$2" ] && continue
    rm -rf "$ROOT/releases/$NAME" || true
  done
  return 0
}
# The bundle sha a release was installed from, read from its record and kept to [0-9a-f]. Empty when there is none.
recorded_sha() {
  [ -f "$1/BUNDLE_SHA256" ] || return 0
  tr -cd '0-9a-f' < "$1/BUNDLE_SHA256" | cut -c1-64
}
# Any failure removes the partial files. The generic failed marker is printed only when no specific
# marker was, so a checksum or unpack failure keeps its precise name. A replacement that was cut short
# leaves the old release under SWAP_OLD: it goes back under its name, unless the new release is already there.
on_exit() {
  rc=$?
  # The upload is never needed once the script ends, so it is removed on every exit, success or failure.
  if [ -n "$UPLOAD" ]; then rm -f "$UPLOAD"; fi
  if [ "$rc" -ne 0 ]; then
    if [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi
    if [ -n "$SWAP_OLD" ] && [ -e "$SWAP_OLD" ]; then
      if [ -e "$REL" ]; then rm -rf "$SWAP_OLD"; else mv "$SWAP_OLD" "$REL" || true; fi
    fi
    if [ "$DONE_MARK" -eq 0 ]; then printf '__LLMIDE_INSTALL__=failed\n'; fi
  fi
  # Last, so the lock is released on every exit, including the busy and failed ones.
  release_start_lock
}
trap on_exit EXIT
trap 'exit 1' HUP INT PIPE TERM
IFS= read -r HEADER || HEADER=""
case "$HEADER" in
  *" "*) ;;
  *) mark invalid; exit 1 ;;
esac
VERSION=${HEADER%% *}
SHA=${HEADER#* }
if ! valid_version "$VERSION" || ! valid_sha "$SHA"; then
  mark invalid
  exit 1
fi
# The root is made here so that the upload and the lock folder have a parent. Nothing else is changed before the lock.
mkdir -p "$ROOT"
# A quick look at the lock, so a busy server is reported before megabytes are sent. It is only a courtesy: the holder
# may be gone by the time the upload is checked, so the lock is taken for real below.
if [ -d "$LOCK" ] && ! start_lock_is_stale; then
  mark busy
  exit 1
fi
# Upload files left by installs that are gone are removed first, so they cannot fill the disk.
remove_dead_uploads
# The bundle is received outside releases/ and checked before the lock is taken, because the upload can take minutes
# and the lock must not be held for it. The pid in the name keeps two concurrent installs apart.
UPLOAD="$ROOT/.upload.$$"
cat > "$UPLOAD" || { rm -f "$UPLOAD"; mark disk; exit 1; }
ACTUAL=$(sha256sum "$UPLOAD" | awk '{ print $1 }')
if [ "$ACTUAL" != "$SHA" ]; then
  rm -f "$UPLOAD"
  mark checksum
  exit 1
fi
# The lock is taken now for the unpack and the switch only. Another script may hold it for a moment (a START's health
# wait, another install's unpack), so this waits for it rather than throwing away a finished upload: up to 120 tries,
# two minutes, which is longer than a START can hold the lock (about 70 seconds: its health wait, then its stop).
# Return 2 means the lock folder cannot be created at all, which is not busy.
LOCK_RC=0
TRIES=0
take_start_lock || LOCK_RC=$?
while [ "$LOCK_RC" -eq 1 ] && [ "$TRIES" -lt 120 ]; do
  TRIES=$((TRIES + 1))
  sleep 1
  LOCK_RC=0
  take_start_lock || LOCK_RC=$?
done
# Busy means a live script still holds the lock after the wait: nothing under releases, current or data was changed,
# and the app restarts a core it stopped itself.
case "$LOCK_RC" in
  0) ;;
  1) mark busy; exit 1 ;;
  *) exit 1 ;;
esac
hold_start_lock || exit 1
mkdir -p "$ROOT/releases" "$ROOT/data"
chmod 700 "$ROOT" "$ROOT/releases" "$ROOT/data"
REL="$ROOT/releases/$VERSION"
STAGE="$ROOT/releases/.$VERSION.stage"
SWAP_OLD="$ROOT/releases/.$VERSION.old"
# A replacement cut short by a lost connection leaves the old release here, so it is restored before anything
# else is decided: it goes back under its name unless the new release already holds that name.
if [ -e "$SWAP_OLD" ]; then
  if [ -e "$REL" ]; then rm -rf "$SWAP_OLD"; else mv "$SWAP_OLD" "$REL"; fi
fi
# Older versions of this script received the bundle inside releases/ as .<version>.part; one an old app left is removed.
rm -rf "$ROOT/releases/.$VERSION.part" "$STAGE"
mkdir "$STAGE"
# GNU tar warns about extended headers in bundles built on macOS; the warnings are harmless, so
# stderr is dropped, but the exit status still decides success.
if ! tar -xzf "$UPLOAD" -C "$STAGE" 2>/dev/null; then
  rm -rf "$STAGE"
  mark unpack
  exit 1
fi
rm -f "$UPLOAD"
if [ ! -f "$STAGE/core/node/node" ] || [ ! -f "$STAGE/core/root/extension/server.mjs" ]; then
  rm -rf "$STAGE"
  mark layout
  exit 1
fi
chmod 700 "$STAGE"
# The release records the sha of the bundle it came from. PROBE reports it, and the app replaces a release whose
# record differs, so a rebuilt bundle with the same version is not left unused.
if ! printf '%s\n' "$SHA" > "$STAGE/BUNDLE_SHA256"; then
  mark disk
  exit 1
fi
chmod 600 "$STAGE/BUNDLE_SHA256"
# A release is never edited in place: a core that is still running may load files from it. An identical release
# is kept (the stage is discarded). A release with another record, or none, is replaced whole: the old one is moved
# aside, the staged one moved into its name, and only then is the old one removed. The app stops a running core
# from this release before it sends INSTALL, but the lock was not held during the upload, so another desktop may
# have started a core from it since. That is checked here, under the lock, where no START can run: a core that
# runs from this release keeps its files, and the install answers busy (the app restarts the core it stopped).
if [ -e "$REL" ] && [ "$(recorded_sha "$REL")" = "$SHA" ]; then
  rm -rf "$STAGE"
elif [ -e "$REL" ]; then
  STATE="$ROOT/state.json"
  RUNS=$(readlink "$ROOT/current" 2>/dev/null || true)
  # The core's own record names the release it was started from. That still holds after a rollback or another
  # install repointed `current` while the core kept running, which the link alone would miss.
  STARTED_FROM=$(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$STATE" 2>/dev/null | head -n 1)
  if { [ "${RUNS##*/}" = "$VERSION" ] || [ "$STARTED_FROM" = "$VERSION" ]; } && is_core "$(state_field pid)"; then
    mark busy
    exit 1
  fi
  mv "$REL" "$SWAP_OLD"
  if ! mv "$STAGE" "$REL"; then
    mv "$SWAP_OLD" "$REL" 2>/dev/null || true
    exit 1
  fi
  rm -rf "$SWAP_OLD"
  SWAP_OLD=""
else
  mv "$STAGE" "$REL"
fi
touch "$REL"
PREV=$(readlink "$ROOT/current" 2>/dev/null || true)
PREV=${PREV##*/}
ln -sfn "$REL" "$ROOT/.current.tmp"
mv -T "$ROOT/.current.tmp" "$ROOT/current"
prune_releases "$VERSION" "$PREV"
mark ok
"##,
);

/// Starts the core from `current`. Stdin is `<version> <nonce>\n` followed by the secrets payload,
/// which is handed to the core's stdin untouched.
///
/// One START runs at a time per data folder: the lock is the `.start.lock` directory, taken before any
/// state is read. The core is recorded in `state.json` right after it is spawned, so STATUS and STOP can
/// see it while the health wait runs.
pub const START: &str = concat!(
    r##"set -eu
umask 077
# The core keeps the login locale. The script itself runs in C so that its character classes do not depend
# on the locale, so the login value is saved first.
LOGIN_LC_ALL=${LC_ALL-}
LC_ALL=C
export LC_ALL
ROOT="${HOME:?}/.llmide-server"
STATE="$ROOT/state.json"
STATE_WRITTEN=0
"##,
    sh_validators!(),
    sh_state_helpers!(),
    sh_start_lock!(),
    r##"# Stops the core this script spawned. The core is our own child, so it is reaped here after it is
# signalled: a zombie would otherwise look alive to is_alive on systems without /proc.
kill_started_core() {
  kill -TERM "$PID" 2>/dev/null || true
  j=0
  while is_alive "$PID" && [ "$j" -lt 5 ]; do
    sleep 1
    j=$((j + 1))
  done
  if is_alive "$PID"; then
    kill -KILL "$PID" 2>/dev/null || true
  fi
  wait "$PID" 2>/dev/null || true
  rm -f "$STATE"
}
# Runs on every exit, including the signals an ssh session drop sends. A core that was spawned but is not
# yet recorded in state.json is stopped, because STATUS and STOP cannot see it. Once state.json exists the
# core is kept, even when the health wait was cut short: state.json describes it, so the next STATUS or
# START finds it and reuses it or stops it.
on_start_exit() {
  if [ -n "${PID:-}" ] && [ "$STATE_WRITTEN" -eq 0 ]; then
    kill_started_core || true
  fi
  release_start_lock
}
IFS= read -r HEADER || HEADER=""
case "$HEADER" in
  *" "*) ;;
  *) printf '__LLMIDE_START__=invalid\n'; exit 1 ;;
esac
VERSION=${HEADER%% *}
REST=${HEADER#* }
NONCE=${REST%% *}
# Optional third token: `1` turns the phone listener on; absent, `0` or anything else leaves it off.
PHONE=""
case "$REST" in
  *" "*) PHONE=${REST#* } ;;
esac
if ! valid_version "$VERSION" || ! valid_nonce "$NONCE"; then
  printf '__LLMIDE_START__=invalid\n'
  exit 1
fi
mkdir -p "$ROOT" 2>/dev/null || { printf '__LLMIDE_START__=lock-failed\n'; exit 1; }
LOCK_RC=0
take_start_lock || LOCK_RC=$?
case "$LOCK_RC" in
  0) ;;
  1) printf '__LLMIDE_START__=busy\n'; exit 1 ;;
  *) printf '__LLMIDE_START__=lock-failed\n'; exit 1 ;;
esac
if ! hold_start_lock; then
  printf '__LLMIDE_START__=lock-failed\n'
  exit 1
fi
trap on_start_exit EXIT
trap 'exit 1' HUP INT PIPE TERM
if [ -f "$STATE" ]; then
  OLD_PID=$(state_field pid)
  if is_core "$OLD_PID"; then
    printf '__LLMIDE_STATE__=%s\n' "$(tr -d '\n' < "$STATE")"
    exit 0
  fi
  rm -f "$STATE"
fi
TARGET=$(readlink "$ROOT/current" 2>/dev/null || true)
if [ "${TARGET##*/}" != "$VERSION" ] || [ ! -f "$ROOT/current/core/node/node" ]; then
  printf '__LLMIDE_START__=version-mismatch\n'
  exit 1
fi
# A bundled node that cannot run at all (old glibc, musl, another architecture) is not a missing port, so it has its own marker.
if ! env -i HOME="$HOME" PATH="${PATH:-/usr/bin:/bin}" "$ROOT/current/core/node/node" -e '' >/dev/null 2>&1; then
  printf '__LLMIDE_START__=node-failed\n'
  exit 1
fi
# No ss or netstat on minimal servers, and /dev/tcp is bash-only, so the bundled node does the
# bind test. It is the same node that will run the core, so the check uses the real runtime. It runs with
# the same empty environment as the core: a login variable such as NODE_OPTIONS must not change the probes.
PORT=$(env -i HOME="$HOME" PATH="${PATH:-/usr/bin:/bin}" "$ROOT/current/core/node/node" -e 'const net = require("net");
let port = 3460;
const next = () => {
  if (port > 3479) { process.stdout.write("none"); return; }
  const srv = net.createServer();
  srv.once("error", () => { port += 1; next(); });
  srv.listen(port, "127.0.0.1", () => srv.close(() => process.stdout.write(String(port))));
};
next();') || PORT=""
case "$PORT" in
  ''|*[!0-9]*) printf '__LLMIDE_START__=no-port\n'; exit 1 ;;
esac
"##,
    sh_path_prefix!(),
    r##"mkdir -p "$ROOT/data/addons/plugins"
chmod 700 "$ROOT/data"
# The local spawn writes the Chrome extension pin into the core's data dir before it starts, and the core
# reads the pin once at boot. Without the file the core echoes CORS for any chrome-extension:// origin. The
# bytes are the ones core_env::pin_extension_ids writes (serde_json, no trailing newline). The file is renamed
# into place, so the core never reads a half-written pin. A failed write stops the start: a core without the
# pin would accept any extension.
PIN="$ROOT/data/extension-ids.json"
printf '%s' '{"ids":["ecojclccfoegmlffpiahbcenmkfhadlk"]}' > "$PIN.tmp" || { printf '__LLMIDE_START__=pin-failed\n'; exit 1; }
chmod 600 "$PIN.tmp" || { printf '__LLMIDE_START__=pin-failed\n'; exit 1; }
mv "$PIN.tmp" "$PIN" || { printf '__LLMIDE_START__=pin-failed\n'; exit 1; }
# The core starts from an empty environment, as the local core does (core_env::core_env). Only the names
# below are passed, and only when they have a value: core_env::scrub drops empty values, and an empty
# TZ or proxy variable would change the core's behaviour. The list mirrors core_env's Unix allow-list.
# LLMIDE_CLAUDE_PATH and LLMIDE_FEATURES are desktop settings, so the server never passes them. HOME and
# PATH are always set.
set -- "HOME=$HOME" "PATH=$LLMIDE_PATH_PREFIX:${PATH:-/usr/bin:/bin}"
if [ -n "$LOGIN_LC_ALL" ]; then
  set -- "$@" "LC_ALL=$LOGIN_LC_ALL"
fi
for NAME in USER LOGNAME SHELL LANG LANGUAGE TZ TMPDIR TEMP TMP XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_RUNTIME_DIR HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY http_proxy https_proxy no_proxy all_proxy SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS LC_CTYPE LC_NUMERIC LC_TIME LC_COLLATE LC_MONETARY LC_MESSAGES LC_PAPER LC_NAME LC_ADDRESS LC_TELEPHONE LC_MEASUREMENT LC_IDENTIFICATION; do
  # ${NAME-} is empty for both unset and set-but-empty, so one test covers both.
  eval "NAME_VALUE=\${$NAME-}"
  if [ -n "$NAME_VALUE" ]; then
    set -- "$@" "$NAME=$NAME_VALUE"
  fi
done
# The core gets the same PATH the PROBE lookup uses, so the core finds the same `claude`. The local spawn
# sets the core's CORS allow-list to the webview origins of every desktop OS, because one server core can be
# reached from any of them. Registration is single-owner: the core refuses a sign-up once an owner exists.
# The core is started without a parent-pid variable so it outlives this SSH session.
# Phone Talk (ADR 0024): only the phone listener and its read/compose/chat-clear capabilities. Never the write, shell,
# approval or push capabilities, which stay off on a server core.
if [ "$PHONE" = "1" ]; then
  set -- "$@" LLMIDE_HOST_API_TLS=1 LLMIDE_HOST_API_READ=1 LLMIDE_HOST_API_COMPOSE=1 LLMIDE_HOST_API_CHAT_CLEAR=1
fi
# A non-interactive shell gives a background job /dev/null as stdin, so the payload is first
# duplicated onto fd 3 and then handed to the core as its stdin. fd 3 is closed in the core so
# it does not keep the pipe open.
exec 3<&0
env -i "$@" LLMIDE_SECRETS_STDIN=1 LLMIDE_PORT="$PORT" LLMIDE_CORE_NONCE="$NONCE" \
  LLMIDE_DATA_DIR="$ROOT/data" LLMIDE_DB_PATH="$ROOT/data/data.db" \
  LLMIDE_PLUGIN_DIR="$ROOT/data/addons/plugins" \
  LLMIDE_CORS_ORIGINS='tauri://localhost,http://tauri.localhost,https://tauri.localhost' \
  LLMIDE_REGISTRATION_SINGLE_OWNER=1 \
  LLMIDE_SSH_SERVER=1 \
  LLMIDE_EXT_ACTIVE_SET=1 \
  setsid nohup "$ROOT/current/core/node/node" "$ROOT/current/core/root/extension/server.mjs" \
  <&3 3<&- >>"$ROOT/core.log" 2>&1 &
PID=$!
exec 3<&-
# Recorded before the health wait, so a cut-off START still leaves STATUS and STOP a core to see. A failed
# write stops the core (the trap does that, because STATE_WRITTEN is still 0).
if ! printf '{"running":true,"port":%s,"pid":%s,"nonce":"%s","version":"%s"}\n' "$PORT" "$PID" "$NONCE" "$VERSION" > "$STATE.tmp"; then
  rm -f "$STATE.tmp"
  printf '__LLMIDE_START__=state-failed\n'
  exit 1
fi
if ! { chmod 600 "$STATE.tmp" && mv "$STATE.tmp" "$STATE"; }; then
  rm -f "$STATE.tmp"
  printf '__LLMIDE_START__=state-failed\n'
  exit 1
fi
STATE_WRITTEN=1
# The health probe is the bundled node, so the server needs no extra tool. It passes only when the core answers
# /health with the nonce this START was given, which proves the core is ours and not another process on the port.
i=0
until env -i HOME="$HOME" PATH="${PATH:-/usr/bin:/bin}" "$ROOT/current/core/node/node" -e 'const http = require("http");
const [port, nonce] = process.argv.slice(1);
const req = http.get({ host: "127.0.0.1", port: Number(port), path: "/health" }, (res) => {
  res.resume();
  process.exit(res.headers["x-llmide-nonce"] === nonce ? 0 : 1);
});
req.setTimeout(2000, () => req.destroy(new Error("timeout")));
req.on("error", () => process.exit(1));' "$PORT" "$NONCE" >/dev/null 2>&1; do
  # A core that dies at boot is reported at once, with the last log line, instead of after 20 s.
  if ! is_alive "$PID"; then
    LOG_LINE=$(tail -n 1 "$ROOT/core.log" 2>/dev/null | tr -cd 'A-Za-z0-9 ._()-' | cut -c1-300)
    kill_started_core || true
    printf '__LLMIDE_START__=exited\n'
    printf '__LLMIDE_LOG__=%s\n' "$LOG_LINE"
    exit 1
  fi
  i=$((i + 1))
  if [ "$i" -ge 20 ]; then
    kill_started_core || true
    printf '__LLMIDE_START__=timeout\n'
    exit 1
  fi
  sleep 1
done
printf '__LLMIDE_STATE__=%s\n' "$(tr -d '\n' < "$STATE")"
"##,
);

/// Reports whether the core recorded in `state.json` is alive.
pub const STATUS: &str = concat!(
    r##"set -u
umask 077
LC_ALL=C
export LC_ALL
ROOT="${HOME:?}/.llmide-server"
STATE="$ROOT/state.json"
"##,
    sh_state_helpers!(),
    r##"if [ ! -f "$STATE" ]; then
  printf '__LLMIDE_STATE__={"running":false}\n'
  exit 0
fi
if is_core "$(state_field pid)"; then
  printf '__LLMIDE_STATE__=%s\n' "$(tr -d '\n' < "$STATE")"
else
  printf '__LLMIDE_STATE__={"running":false}\n'
fi
"##,
);

/// Asks the core recorded in `state.json` how many chat turns and Loop runs it is working on, from its `/health`.
/// Prints `__LLMIDE_BUSY__=<n>`, or `unknown` when no core runs, the request fails, or the core gives no count.
pub const BUSY: &str = concat!(
    r##"set -u
umask 077
LC_ALL=C
export LC_ALL
ROOT="${HOME:?}/.llmide-server"
STATE="$ROOT/state.json"
"##,
    sh_state_helpers!(),
    r##"N=unknown
PORT=$(state_field port)
if [ -n "$PORT" ] && is_core "$(state_field pid)"; then
  # The bundled node, as the START health probe runs it. An older core has no busy count, so it reports unknown.
  N=$(env -i HOME="$HOME" PATH="${PATH:-/usr/bin:/bin}" "$ROOT/current/core/node/node" -e 'const http = require("http");
const req = http.get({ host: "127.0.0.1", port: Number(process.argv[1]), path: "/health" }, (res) => {
  let body = "";
  res.setEncoding("utf8");
  res.on("data", (chunk) => { body += chunk; });
  res.on("end", () => {
    let total;
    try { total = JSON.parse(body).busy.total; } catch (error) { process.exit(1); }
    if (!Number.isSafeInteger(total) || total < 0) process.exit(1);
    process.stdout.write(String(total));
  });
});
req.setTimeout(3000, () => req.destroy(new Error("timeout")));
req.on("error", () => process.exit(1));' "$PORT" 2>/dev/null)
fi
case "$N" in
  ''|*[!0-9]*|??????????*) N=unknown ;;
esac
printf '__LLMIDE_BUSY__=%s\n' "$N"
"##,
);

/// Prints the SSH server core's redeem key (`<data dir>/clone-redeem.key`, 0600, regenerated at every core start) and
/// nothing else. Reads at most 65 bytes of a regular, non-symlink file; the host accepts exactly 64 lowercase hex.
pub const REDEEM_KEY: &str = r##"set -u
umask 077
F="${HOME:?}/.llmide-server/data/clone-redeem.key"
[ -f "$F" ] && [ ! -L "$F" ] || exit 1
head -c 65 "$F"
"##;

/// Stops the core recorded in `state.json`.
pub const STOP: &str = concat!(
    r##"set -u
umask 077
LC_ALL=C
export LC_ALL
ROOT="${HOME:?}/.llmide-server"
STATE="$ROOT/state.json"
"##,
    sh_state_helpers!(),
    sh_stop_core!(),
    "stop_core || exit 1\n",
);

/// Repoints `current` at the newest release other than the one it points at now.
pub const ROLLBACK: &str = concat!(
    r##"set -eu
umask 077
LC_ALL=C
export LC_ALL
ROOT="${HOME:?}/.llmide-server"
"##,
    sh_state_helpers!(),
    sh_start_lock!(),
    r##"# The EXIT trap releases the lock on every exit. A signal ends the script through the trap below, which then exits too.
trap release_start_lock EXIT
trap 'exit 1' HUP INT PIPE TERM
# A server with no root has nothing to roll back to, and no folder is made for it.
if [ ! -d "$ROOT" ]; then
  printf '__LLMIDE_ROLLBACK__=none\n'
  exit 0
fi
LOCK_RC=0
take_start_lock || LOCK_RC=$?
case "$LOCK_RC" in
  0) ;;
  # Busy: another script holds the lock, so `current` is left as it is. The value starts with `-`, which no release
  # name can, so it is never mistaken for the release that a rollback names.
  1) printf '__LLMIDE_ROLLBACK__=-busy\n'; exit 1 ;;
  # The lock folder could not be created for another reason, so `current` is untouched; say so rather than go silent.
  *) printf '__LLMIDE_ROLLBACK__=-failed\n'; exit 1 ;;
esac
# A holder file that cannot be written removes the lock; report that as a failure, not as a silent exit.
hold_start_lock || { printf '__LLMIDE_ROLLBACK__=-failed\n'; exit 1; }
CUR=$(readlink "$ROOT/current" 2>/dev/null || true)
CUR=${CUR##*/}
TARGET=""
# INSTALL touches each release when it lands, so ls -t orders releases by install time.
for NAME in $(ls -1t "$ROOT/releases" 2>/dev/null || true); do
  if [ "$NAME" != "$CUR" ] && [ -d "$ROOT/releases/$NAME" ]; then
    TARGET=$NAME
    break
  fi
done
if [ -z "$TARGET" ]; then
  printf '__LLMIDE_ROLLBACK__=none\n'
  exit 0
fi
ln -sfn "$ROOT/releases/$TARGET" "$ROOT/.current.tmp"
mv -T "$ROOT/.current.tmp" "$ROOT/current"
printf '__LLMIDE_ROLLBACK__=%s\n' "$TARGET"
"##,
);

/// Stops the core and removes releases and `current`. The `data` directory is kept on purpose: it
/// holds the user's database and survives a reinstall.
pub const UNINSTALL: &str = concat!(
    r##"set -u
umask 077
LC_ALL=C
export LC_ALL
ROOT="${HOME:?}/.llmide-server"
STATE="$ROOT/state.json"
"##,
    sh_state_helpers!(),
    sh_start_lock!(),
    sh_dead_uploads!(),
    sh_stop_core!(),
    r##"# The EXIT trap releases the lock on every exit. Only releases and current are removed below, never the root, so
# the lock folder is still there to be released. A signal ends the script through the trap below.
trap release_start_lock EXIT
trap 'exit 1' HUP INT PIPE TERM
# A server with no root has nothing installed and nothing running, and no folder is made for it.
if [ ! -d "$ROOT" ]; then
  printf '__LLMIDE_STOP__=not_running\n__LLMIDE_UNINSTALL__=ok\n'
  exit 0
fi
LOCK_RC=0
take_start_lock || LOCK_RC=$?
case "$LOCK_RC" in
  0) ;;
  # Busy: another script holds the lock. Nothing is stopped or removed, and the STOP marker is not printed.
  1) printf '__LLMIDE_UNINSTALL__=busy\n'; exit 1 ;;
  *) exit 1 ;;
esac
hold_start_lock || exit 1
stop_core || exit 1
rm -rf "$ROOT/releases" "$ROOT/current"
# An install that was killed can have left its upload here; one still uploading keeps its file.
remove_dead_uploads
printf '__LLMIDE_UNINSTALL__=ok\n'
"##,
);

/// Appends one public key to `~/.ssh/authorized_keys`. Stdin is exactly one line,
/// `ssh-ed25519 <base64> <comment>`, and nothing else is accepted: no options prefix, no second line,
/// no other key type. The check runs here as well as in the app, because this script is the last
/// thing that can refuse a line before it reaches the server's sshd.
///
/// Prints `added` or `present`, or `invalid` (nothing changed) or `failed`. Only the marker is printed,
/// never the key. Runs under dash, so no bash-only syntax.
pub const ADD_KEY: &str = r##"set -u
umask 077
LC_ALL=C
export LC_ALL
fail() {
  printf '__LLMIDE_ADDKEY__=failed\n'
  exit 1
}
invalid() {
  printf '__LLMIDE_ADDKEY__=invalid\n'
  exit 1
}
# Count the lines as they are read, so a second line is refused instead of silently dropped.
ADDKEY_COUNT=0
LINE=""
while IFS= read -r ADDKEY_IN || [ -n "$ADDKEY_IN" ]; do
  ADDKEY_COUNT=$((ADDKEY_COUNT + 1))
  LINE=$ADDKEY_IN
done
[ "$ADDKEY_COUNT" -eq 1 ] || invalid
case "$LINE" in
  'ssh-ed25519 '*) ;;
  *) invalid ;;
esac
REST=${LINE#ssh-ed25519 }
case "$REST" in
  *' '*' '*) invalid ;;
  *' '*) ;;
  *) invalid ;;
esac
KEY_B64=${REST%% *}
KEY_COMMENT=${REST#* }
case "$KEY_B64" in
  ''|*[!A-Za-z0-9+/=]*) invalid ;;
esac
case "$KEY_COMMENT" in
  ''|*[!A-Za-z0-9@._-]*) invalid ;;
esac
[ -n "${HOME:-}" ] || fail
SSH_DIR="$HOME/.ssh"
AUTH="$SSH_DIR/authorized_keys"
# An existing ~/.ssh keeps its mode: only a folder this script creates gets 0700.
if [ ! -d "$SSH_DIR" ]; then
  mkdir -m 700 "$SSH_DIR" || fail
fi
if [ ! -e "$AUTH" ]; then
  : > "$AUTH" || fail
fi
[ -f "$AUTH" ] || fail
grep -qxF -- "$LINE" "$AUTH"
case $? in
  0) printf '__LLMIDE_ADDKEY__=present\n'; exit 0 ;;
  1) ;;
  *) fail ;;
esac
# A file that does not end in a newline would join its last line with the new key.
if [ -s "$AUTH" ]; then
  NL=$(printf '\n.')
  NL=${NL%.}
  LAST=$(tail -c 1 "$AUTH"; printf '.')
  LAST=${LAST%.}
  if [ "$LAST" != "$NL" ]; then
    printf '\n' >> "$AUTH" || fail
  fi
fi
printf '%s\n' "$LINE" >> "$AUTH" || fail
printf '__LLMIDE_ADDKEY__=added\n'
"##;

/// Starts the helper channel: `llmide-workspace` in stdio mode, run by the SSH user from the installed release.
/// This literal is the only remote command the channel sends; every request travels on stdin.
pub const WORKSPACE: &str = r#"exec "$HOME/.llmide-server/current/core/bin/llmide-workspace" --stdio"#;

/// The remote command of an SSH terminal. The app writes the folder to the pty as one line before any output is
/// read, and this script reads it: the folder is data, never part of the command text.
///
/// Why `stty -echo` first: the folder line is typed into the remote pty, so without it the path would be echoed
/// onto the terminal. Echo is switched back on after the read, before the shell starts. `cd --` keeps a folder
/// name that starts with `-` from being read as an option; a folder that cannot be entered falls back to the home
/// folder, and the shell still starts.
pub const TERMINAL: &str = r#"stty -echo; IFS= read -r LLMIDE_DIR; stty echo; cd -- "$LLMIDE_DIR" 2>/dev/null || cd; unset LLMIDE_DIR; exec "${SHELL:-/bin/sh}" -l"#;

/// The Probe result the app decides on before uploading anything.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Probe {
    pub os: String,
    pub arch: String,
    pub free_mb: u64,
    pub installed: Vec<String>,
    pub current: Option<String>,
    /// The bundle sha the `current` release was installed from; `None` for a release installed before this was recorded.
    pub current_sha: Option<String>,
    /// The server's glibc version, `None` when it has none to report (musl, or no getconf).
    pub glibc: Option<String>,
    pub claude: ClaudeState,
}

/// Whether the Claude CLI exists on the server, and its reported version when it does.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClaudeState {
    Missing,
    Installed { version: String },
}

/// What `state.json` says about the core, after the pid and the port have been checked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CoreState {
    pub running: bool,
    pub port: Option<u16>,
    pub pid: Option<u32>,
    pub nonce: Option<String>,
    pub version: Option<String>,
}

#[derive(Deserialize)]
struct RawCoreState {
    running: bool,
    port: Option<u16>,
    pid: Option<u32>,
    nonce: Option<String>,
    version: Option<String>,
}

fn required<'a>(stdout: &'a str, name: &str, code: &'static str) -> Result<&'a str, FsError> {
    marker(stdout, name)
        .ok_or_else(|| herr(code, format!("the server did not print __LLMIDE_{name}__")))
}

/// Parses the output of [`PROBE`]. Every marker is required, so truncated output is an error.
pub fn parse_probe(stdout: &str) -> Result<Probe, FsError> {
    let uname = required(stdout, "UNAME", PROBE_FAILED)?;
    let mut words = uname.split_whitespace();
    let (Some(os), Some(arch)) = (words.next(), words.next()) else {
        return Err(herr(PROBE_FAILED, "the server printed an incomplete uname line"));
    };
    let free_mb = required(stdout, "FREE_MB", PROBE_FAILED)?
        .parse::<u64>()
        .map_err(|_| herr(PROBE_FAILED, "the server printed a non-numeric free space"))?;
    let installed = required(stdout, "INSTALLED", PROBE_FAILED)?
        .split_whitespace()
        .map(str::to_string)
        .collect();
    let current = Some(required(stdout, "CURRENT", PROBE_FAILED)?)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let claude_raw = required(stdout, "CLAUDE", PROBE_FAILED)?;
    let claude = if claude_raw.is_empty() {
        ClaudeState::Missing
    } else {
        // Control characters are dropped before truncating so a hostile banner cannot inject
        // escape sequences into the UI.
        let version: String = claude_raw
            .chars()
            .filter(|c| !c.is_control())
            .take(CLAUDE_VERSION_MAX_CHARS)
            .collect();
        ClaudeState::Installed { version }
    };
    Ok(Probe {
        os: os.to_string(),
        arch: arch.to_string(),
        free_mb,
        installed,
        current,
        current_sha: parse_current_sha(stdout),
        glibc: parse_glibc(stdout),
        claude,
    })
}

/// Refuses a server the desktop cannot install onto: non-Linux, non-x86_64, or short on disk.
pub fn check_probe(p: &Probe) -> Result<(), FsError> {
    if p.os != "Linux" {
        return Err(herr(
            "SSH_UNSUPPORTED_OS",
            format!("the server runs {}; only Linux is supported", p.os),
        ));
    }
    if p.arch != "x86_64" {
        return Err(herr(
            "SSH_UNSUPPORTED_ARCH",
            format!("the server is {}; only x86_64 is supported", p.arch),
        ));
    }
    if p.free_mb < MIN_DISK_MB {
        return Err(herr(
            "SSH_DISK_LOW",
            format!(
                "only {} MB free on the server; at least {} MB are needed",
                p.free_mb, MIN_DISK_MB
            ),
        ));
    }
    Ok(())
}

/// Parses the `__LLMIDE_STATE__` line printed by [`STATUS`] and [`START`].
pub fn parse_core_state(stdout: &str) -> Result<CoreState, FsError> {
    let json = required(stdout, "STATE", STATE_FAILED)?;
    let raw: RawCoreState = serde_json::from_str(json)
        .map_err(|_| herr(STATE_INVALID, "the server printed a state that is not valid JSON"))?;
    if let Some(port) = raw.port {
        if !(PORT_MIN..=PORT_MAX).contains(&port) {
            return Err(herr(STATE_INVALID, format!("port {port} is outside 3460..=3479")));
        }
    }
    if raw.pid == Some(0) {
        return Err(herr(STATE_INVALID, "the recorded pid is 0"));
    }
    if raw.running && (raw.port.is_none() || raw.pid.is_none()) {
        return Err(herr(STATE_INVALID, "a running core must record its port and pid"));
    }
    if let Some(nonce) = &raw.nonce {
        if !valid_nonce(nonce) {
            return Err(herr(STATE_INVALID, "the recorded nonce has an invalid shape"));
        }
    }
    if let Some(version) = &raw.version {
        if !valid_release_name(version) {
            return Err(herr(STATE_INVALID, "the recorded version has an invalid shape"));
        }
    }
    Ok(CoreState {
        running: raw.running,
        port: raw.port,
        pid: raw.pid,
        nonce: raw.nonce,
        version: raw.version,
    })
}

/// Reads a failed START: the `__LLMIDE_START__` value (`timeout`, `exited`, `invalid`, ...) and, for
/// `exited`, the last line of `core.log` that the script attached. Returns None when START printed
/// no START marker, which is the success case.
pub fn parse_start_failure(stdout: &str) -> Option<(String, Option<String>)> {
    let value = marker(stdout, "START")?;
    let log = marker(stdout, "LOG")
        .filter(|line| !line.is_empty())
        .map(|line| line.chars().take(300).collect());
    Some((value.to_string(), log))
}

/// Parses the `__LLMIDE_BUSY__` marker printed by [`BUSY`]: the chat turns and Loop runs in flight. None when the
/// count is unknown (no core, no answer, or an older core without a count), so the caller may replace the core.
pub fn parse_busy(stdout: &str) -> Option<u64> {
    let value = marker(stdout, "BUSY")?;
    if value.is_empty() || value.len() > 9 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

/// Parses the `__LLMIDE_STOP__` marker printed by STOP and UNINSTALL. `unknown` means a live pid
/// could not be confirmed as the core, so state.json was kept and nothing was removed.
pub fn parse_stop(stdout: &str) -> Result<&'static str, FsError> {
    match marker(stdout, "STOP") {
        Some("stopped") => Ok("stopped"),
        Some("not_running") => Ok("not_running"),
        Some("unknown") => Err(herr(
            "SSH_STOP_UNKNOWN",
            "a live process could not be confirmed as the core, so it was left running and state.json was kept",
        )),
        _ => Err(herr("SSH_STOP_FAILED", "the server did not report a stop result")),
    }
}

/// Parses the `__LLMIDE_UNINSTALL__` marker that UNINSTALL prints only after the releases and `current` were
/// removed. The caller reads the STOP marker first; this confirms the removal itself ran to the end.
pub fn parse_uninstall(stdout: &str) -> Result<(), FsError> {
    match marker(stdout, "UNINSTALL") {
        Some("ok") => Ok(()),
        Some("busy") => Err(busy_error()),
        _ => Err(herr("SSH_UNINSTALL_FAILED", "The server files could not be removed.")),
    }
}

/// Parses the `__LLMIDE_ADDKEY__` marker printed by ADD_KEY. `invalid` means the script refused the line and
/// changed nothing; any other value, or no marker, means the key could not be added.
pub fn parse_add_key(stdout: &str) -> Result<&'static str, FsError> {
    match marker(stdout, "ADDKEY") {
        Some("added") => Ok("added"),
        Some("present") => Ok("present"),
        Some("invalid") => Err(herr("SSH_KEY_INVALID", "The new key was not accepted.")),
        _ => Err(herr("SSH_KEY_INSTALL_FAILED", "The key could not be added on the server.")),
    }
}

/// The START result printed while another script holds the data folder's lock. The script prints it before
/// it reads any state, so the losing call starts no core.
pub const START_BUSY: &str = "busy";

/// The code and message for "another script holds the start lock". START, INSTALL, ROLLBACK and UNINSTALL all
/// answer with them, so the wording the user sees does not depend on which script was refused.
pub const BUSY_CODE: &str = "SSH_START_BUSY";
pub const BUSY_MESSAGE: &str = "The server is already starting or being updated. Try again in a moment.";

/// The error for a script that was refused by the start lock. Nothing was changed by the refused script.
pub fn busy_error() -> FsError {
    herr(BUSY_CODE, BUSY_MESSAGE)
}

/// Parses the `__LLMIDE_CURRENT_SHA__` marker printed by [`PROBE`]: the bundle sha of the installed release.
/// Returns None for an empty value or anything that is not 64 lowercase hex digits, so a bad value reads as
/// "no record" and the release is replaced.
pub fn parse_current_sha(stdout: &str) -> Option<String> {
    let value = marker(stdout, "CURRENT_SHA")?;
    let well_formed = value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    well_formed.then(|| value.to_string())
}

/// The glibc version the standard (non `-compat`) bundle needs, named in the message that refuses an older server.
pub const STANDARD_GLIBC: &str = "2.34";

/// True when a server glibc version is older than the standard bundle needs. The dotted parts are compared as
/// numbers, so `2.9` is older than `2.34`. An unknown or malformed version is not treated as old: the upload
/// then goes ahead, as it did before glibc was reported.
pub fn glibc_is_below_standard(version: &str) -> bool {
    let parse = |text: &str| -> Option<Vec<u64>> { text.split('.').map(|part| part.parse::<u64>().ok()).collect() };
    match (parse(version), parse(STANDARD_GLIBC)) {
        (Some(have), Some(need)) => have < need,
        _ => false,
    }
}

/// Parses the `__LLMIDE_GLIBC__` marker printed by [`PROBE`]: the server's glibc version (for example
/// `2.31`). Returns None when the server has no glibc version to report (musl, no getconf) or the value
/// is not digits and dots.
pub fn parse_glibc(stdout: &str) -> Option<String> {
    let value = marker(stdout, "GLIBC")?;
    let well_formed = !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit() || b == b'.');
    well_formed.then(|| value.to_string())
}

/// Parses the `__LLMIDE_INSTALL__` marker printed by [`INSTALL`]. Returns None on success (`ok`). A
/// failure returns its kind: `checksum`, `unpack`, `layout`, `disk`, `invalid` or `busy` (another script holds
/// the start lock); any other value, or no marker at all, returns `failed`.
pub fn parse_install_failure(stdout: &str) -> Option<&'static str> {
    match marker(stdout, "INSTALL") {
        Some("ok") => None,
        Some("checksum") => Some("checksum"),
        Some("unpack") => Some("unpack"),
        Some("layout") => Some("layout"),
        Some("disk") => Some("disk"),
        Some("invalid") => Some("invalid"),
        Some("busy") => Some("busy"),
        _ => Some("failed"),
    }
}

/// Parses the `__LLMIDE_ROLLBACK__` marker printed by [`ROLLBACK`]. `none` means there was no other release to return
/// to, and a valid release name means `current` was repointed to it; both are Ok. `-busy` means another script holds
/// the start lock. `-failed` means the script said it could not take the lock, so `current` was not repointed. Both
/// leave `current` as it was. No marker, an empty value or any other text means the answer was lost or garbled, and
/// the script may or may not have repointed `current`: that is a different code, so the caller can ask the server.
pub fn parse_rollback(stdout: &str) -> Result<(), FsError> {
    match marker(stdout, "ROLLBACK") {
        Some("none") => Ok(()),
        Some("-busy") => Err(busy_error()),
        Some("-failed") => Err(herr("SSH_ROLLBACK_FAILED", "the server could not put the previous release back")),
        Some(v) if valid_release_name(v) => Ok(()),
        _ => Err(herr("SSH_ROLLBACK_UNKNOWN", "the server did not report a rollback result")),
    }
}

/// A release name: 1 to 64 of `[A-Za-z0-9._-]`, not starting with `.` or `-`. The same rule is
/// enforced by the INSTALL and START scripts, so a name cannot escape the releases directory.
pub fn valid_release_name(v: &str) -> bool {
    (1..=64).contains(&v.len())
        && !v.starts_with('.')
        && !v.starts_with('-')
        && v.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn valid_nonce(n: &str) -> bool {
    (16..=128).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Stdin for [`START`]: the header line (`VERSION NONCE 1|0`), then the secrets payload exactly as given.
pub fn start_stdin(version: &str, nonce: &str, phone_talk: bool, secrets_payload: &[u8]) -> Vec<u8> {
    let phone = if phone_talk { "1" } else { "0" };
    let mut out = format!("{version} {nonce} {phone}\n").into_bytes();
    out.extend_from_slice(secrets_payload);
    out
}

/// Stdin for [`INSTALL`]: the header line, then the raw tarball exactly as given.
pub fn install_stdin(version: &str, sha256_hex: &str, tarball: &[u8]) -> Vec<u8> {
    let mut out = format!("{version} {sha256_hex}\n").into_bytes();
    out.extend_from_slice(tarball);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core_env::{scrub, webview_origins, EXTENSION_ID, EXTENSION_IDS_FILE};
    use crate::fsutil::Os;

    const PROBE_OUTPUT: &str = "Welcome to the server\n\
        Last login: Mon Nov 10 09:00:00\n\
        __LLMIDE_UNAME__=Linux x86_64\n\
        __LLMIDE_FREE_MB__=5000\n\
        __LLMIDE_INSTALLED__=1.0.0 2.0.0\n\
        __LLMIDE_CURRENT__=2.0.0\n\
        __LLMIDE_CLAUDE__=2.1.0 (Claude Code)\n\
        bye\n";

    const VALID_NONCE: &str = "abcdefgh12345678";

    fn all_scripts() -> [(&'static str, &'static str); 9] {
        [
            ("PROBE", PROBE),
            ("INSTALL", INSTALL),
            ("START", START),
            ("STATUS", STATUS),
            ("BUSY", BUSY),
            ("STOP", STOP),
            ("ROLLBACK", ROLLBACK),
            ("UNINSTALL", UNINSTALL),
            ("ADD_KEY", ADD_KEY),
        ]
    }

    #[test]
    fn probe_ignores_noise() {
        let probe = parse_probe(PROBE_OUTPUT).expect("probe parses");
        assert_eq!(probe.os, "Linux");
        assert_eq!(probe.arch, "x86_64");
        assert_eq!(probe.free_mb, 5000);
        assert_eq!(probe.installed, vec!["1.0.0".to_string(), "2.0.0".to_string()]);
        assert_eq!(probe.current.as_deref(), Some("2.0.0"));
        assert_eq!(
            probe.claude,
            ClaudeState::Installed { version: "2.1.0 (Claude Code)".to_string() }
        );
        assert!(check_probe(&probe).is_ok());
    }

    #[test]
    fn marker_takes_last_occurrence() {
        let out = "__LLMIDE_UNAME__=Darwin arm64\n__LLMIDE_FREE_MB__=1\n\
                   __LLMIDE_INSTALLED__=\n__LLMIDE_CURRENT__=\n__LLMIDE_CLAUDE__=\n\
                   __LLMIDE_UNAME__=Linux x86_64\n";
        let probe = parse_probe(out).expect("probe parses");
        assert_eq!(probe.os, "Linux");
        assert_eq!(probe.claude, ClaudeState::Missing);
        assert_eq!(probe.current, None);
        assert!(probe.installed.is_empty());
    }

    #[test]
    fn probe_rejects_arm() {
        let out = PROBE_OUTPUT.replace("x86_64", "aarch64");
        let probe = parse_probe(&out).expect("probe parses");
        let err = check_probe(&probe).expect_err("arm is refused");
        assert_eq!(err.code, "SSH_UNSUPPORTED_ARCH");
    }

    #[test]
    fn probe_rejects_low_disk() {
        let out = PROBE_OUTPUT.replace("__LLMIDE_FREE_MB__=5000", "__LLMIDE_FREE_MB__=1500");
        let probe = parse_probe(&out).expect("probe parses");
        let err = check_probe(&probe).expect_err("low disk is refused");
        assert_eq!(err.code, "SSH_DISK_LOW");
        assert!(err.message.contains("1500"), "{}", err.message);
        assert!(err.message.contains("2048"), "{}", err.message);
    }

    #[test]
    fn probe_rejects_other_os() {
        let out = PROBE_OUTPUT.replace("Linux x86_64", "Darwin x86_64");
        let probe = parse_probe(&out).expect("probe parses");
        let err = check_probe(&probe).expect_err("non-Linux is refused");
        assert_eq!(err.code, "SSH_UNSUPPORTED_OS");
    }

    #[test]
    fn probe_missing_marker() {
        let out = "motd only\n__LLMIDE_FREE_MB__=5000\n";
        let err = parse_probe(out).expect_err("no uname marker");
        assert_eq!(err.code, "SSH_PROBE_FAILED");
    }

    #[test]
    fn state_parses() {
        let out = format!(
            "noise\n__LLMIDE_STATE__={{\"running\":true,\"port\":3461,\"pid\":77,\"nonce\":\"{VALID_NONCE}\",\"version\":\"1.2.3\",\"extra\":1}}\n"
        );
        let state = parse_core_state(&out).expect("state parses");
        assert_eq!(
            state,
            CoreState {
                running: true,
                port: Some(3461),
                pid: Some(77),
                nonce: Some(VALID_NONCE.to_string()),
                version: Some("1.2.3".to_string()),
            }
        );
    }

    #[test]
    fn state_not_running() {
        let state = parse_core_state("__LLMIDE_STATE__={\"running\":false}\n").expect("parses");
        assert!(!state.running);
        assert_eq!(state.port, None);
        assert_eq!(state.pid, None);
    }

    #[test]
    fn state_rejects_bad_port() {
        let out = format!(
            "__LLMIDE_STATE__={{\"running\":true,\"port\":80,\"pid\":77,\"nonce\":\"{VALID_NONCE}\",\"version\":\"1.2.3\"}}\n"
        );
        assert!(parse_core_state(&out).is_err());
    }

    #[test]
    fn state_rejects_bad_nonce_and_version() {
        let bad_nonce = "__LLMIDE_STATE__={\"running\":true,\"port\":3461,\"pid\":77,\"nonce\":\"short\",\"version\":\"1.2.3\"}\n";
        assert!(parse_core_state(bad_nonce).is_err());
        let bad_version = format!(
            "__LLMIDE_STATE__={{\"running\":true,\"port\":3461,\"pid\":77,\"nonce\":\"{VALID_NONCE}\",\"version\":\"../x\"}}\n"
        );
        assert!(parse_core_state(&bad_version).is_err());
    }

    #[test]
    fn state_missing_marker_is_error() {
        assert!(parse_core_state("nothing here\n").is_err());
    }

    #[test]
    fn is_core_requires_the_process_owner() {
        // cmdline is world-readable and pids are reused: the helper every script shares must also check the owner.
        for (name, script) in all_scripts().into_iter().filter(|(_, script)| script.contains("is_core() {")) {
            let start = script.find("is_core() {").unwrap();
            let body = &script[start..start + script[start..].find("\n}\n").unwrap()];
            assert!(body.contains(r#"OWNER=$(stat -c %u "/proc/$1" 2>/dev/null) || return 1"#), "{name}: is_core has no owner check");
            assert!(body.contains(r#"[ -n "$OWNER" ] && [ "$OWNER" = "$(id -u)" ] || return 1"#), "{name}: is_core lacks the non-empty guard");
            let owner = body.find("OWNER=$(stat -c %u").unwrap();
            assert!(owner < body.find("grep -F -q server.mjs").unwrap(), "{name}: the owner is checked before the command line");
        }
        assert!(STATUS.contains("is_core() {"), "STATUS must carry the shared helper");
    }

    #[test]
    fn every_exit_trap_also_traps_the_session_signals() {
        // dash skips the EXIT trap when a signal kills the shell, so a dropped ssh session needs the signal trap too.
        for (name, script) in all_scripts() {
            if script.contains("trap ") && script.contains(" EXIT") {
                assert!(script.contains("trap 'exit 1' HUP INT PIPE TERM"), "{name} has an EXIT trap but no signal trap");
            }
        }
        assert!(START.contains("trap on_start_exit EXIT"), "START keeps its EXIT trap");
    }

    #[test]
    fn scripts_are_constant_and_safe() {
        for (name, script) in all_scripts() {
            assert!(!script.contains("sudo"), "{name} uses sudo");
            assert!(!script.contains("LLMIDE_PARENT_PID"), "{name} sets the parent pid");
            assert!(!script.contains("0.0.0.0"), "{name} binds all interfaces");
            assert!(!script.contains("pkill"), "{name} uses pkill");
            assert!(!script.contains("pgrep"), "{name} uses pgrep");
            assert!(!script.contains("[["), "{name} uses bash-only [[");
            assert!(!script.contains("<("), "{name} uses process substitution");
        }
        assert!(START.contains("127.0.0.1"));
        // The health check uses the bundled node; a server without curl must still start.
        assert!(!START.contains("curl"), "START still depends on curl");
    }

    /// The one `PATH` prefix line PROBE and START both include. Changing it here changes both scripts.
    const PATH_PREFIX_LINE: &str =
        r#"LLMIDE_PATH_PREFIX="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.claude/local:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:/snap/bin""#;
    /// `LLMIDE_CORS_ORIGINS` as START exports it: every webview origin, on every desktop OS.
    const START_CORS_VALUE: &str = "tauri://localhost,http://tauri.localhost,https://tauri.localhost";

    #[test]
    fn probe_and_start_share_the_path_prefix() {
        // User directories come first, so a user-installed claude or gh wins over a system copy.
        let user_first = PATH_PREFIX_LINE.find("$HOME/.local/bin").unwrap();
        for dir in ["/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin", "/snap/bin"] {
            let at = PATH_PREFIX_LINE.find(dir).unwrap_or_else(|| panic!("prefix lacks {dir}"));
            assert!(at > user_first, "{dir} must come after the user directories");
        }
        assert!(PROBE.contains(PATH_PREFIX_LINE), "PROBE lacks the shared prefix");
        assert!(START.contains(PATH_PREFIX_LINE), "START lacks the shared prefix");
        assert!(
            START.contains(r#""PATH=$LLMIDE_PATH_PREFIX:${PATH:-/usr/bin:/bin}""#),
            "START does not use the prefix for the core"
        );
    }

    #[test]
    fn start_cors_value_covers_every_webview_origin() {
        assert!(START.contains(&format!("LLMIDE_CORS_ORIGINS='{START_CORS_VALUE}' ")));
        for os in [Os::Mac, Os::Linux, Os::Windows] {
            for origin in webview_origins(os) {
                assert!(
                    START_CORS_VALUE.split(',').any(|o| o == *origin),
                    "START's CORS value lacks the webview origin {origin}"
                );
            }
        }
        assert!(!START_CORS_VALUE.contains('*'));
    }

    #[test]
    fn start_pins_the_extension_origin_like_the_local_spawn() {
        assert_eq!(EXTENSION_IDS_FILE, "extension-ids.json");
        assert_eq!(EXTENSION_ID, "ecojclccfoegmlffpiahbcenmkfhadlk");
        // The local pin writes serde_json of the one ID with no trailing newline; START writes the same bytes.
        let expected = serde_json::json!({ "ids": [EXTENSION_ID] }).to_string();
        assert!(START.contains(&format!("printf '%s' '{expected}' > ")), "START writes another pin");
        assert!(START.contains(&format!("/data/{EXTENSION_IDS_FILE}\"")), "START pins another file name");
        assert!(START.contains("chmod 600 \"$PIN.tmp\""));
        assert!(START.contains("mv \"$PIN.tmp\" \"$PIN\""));
    }

    #[test]
    fn start_passes_the_extension_switches_the_desktop_library_writes() {
        // Without this the core ignores the switches made in Library -> Extensions, and in SSH mode
        // the desktop's webview is served only by this core.
        assert!(START.contains("LLMIDE_EXT_ACTIVE_SET=1 "));
    }

    #[test]
    fn start_enables_single_owner_registration_only_on_the_core() {
        assert!(START.contains("LLMIDE_REGISTRATION_SINGLE_OWNER=1 "));
        assert!(!PROBE.contains("LLMIDE_REGISTRATION_SINGLE_OWNER"));
    }

    #[test]
    fn start_marks_the_core_as_an_ssh_server_only() {
        // The core serves the clone redeem only when this flag is set, so a local desktop core (which also gets a nonce)
        // answers 404 and writes no key file.
        assert!(START.contains("LLMIDE_SSH_SERVER=1 "));
        assert!(!PROBE.contains("LLMIDE_SSH_SERVER"));
    }

    #[test]
    fn install_stdin_header() {
        let sha = "ab".repeat(32);
        let out = install_stdin("1.2.3", &sha, b"T");
        let expected_head = format!("1.2.3 {sha}\n");
        assert!(out.starts_with(expected_head.as_bytes()));
        assert!(out.ends_with(b"T"));
        assert_eq!(out.len(), expected_head.len() + 1);
    }

    #[test]
    fn start_stdin_header_then_payload() {
        let out = start_stdin("1.2.3", VALID_NONCE, false, b"{\"k\":1}\n");
        assert_eq!(out, format!("1.2.3 {VALID_NONCE} 0\n{{\"k\":1}}\n").into_bytes());
        let on = start_stdin("1.2.3", VALID_NONCE, true, b"{}\n");
        assert_eq!(on, format!("1.2.3 {VALID_NONCE} 1\n{{}}\n").into_bytes());
    }

    #[test]
    fn valid_release_name_pattern() {
        assert!(valid_release_name("1.2.3"));
        assert!(valid_release_name("v_2-rc.1"));
        assert!(valid_release_name(&"a".repeat(64)));
        assert!(!valid_release_name(""));
        assert!(!valid_release_name(".hidden"));
        assert!(!valid_release_name("-rf"));
        assert!(!valid_release_name("a/b"));
        assert!(!valid_release_name("a b"));
        assert!(!valid_release_name(&"a".repeat(65)));
    }

    #[test]
    fn parse_rollback_accepts_only_a_finished_result() {
        // A finished script: no other release (none) or the release it repointed to.
        parse_rollback("__LLMIDE_ROLLBACK__=none\n").expect("none");
        parse_rollback("__LLMIDE_ROLLBACK__=2.0.0\n").expect("a release name");
        // The lock refused it: busy, or the script said it could not take the lock (failed).
        assert_eq!(parse_rollback("__LLMIDE_ROLLBACK__=-busy\n").expect_err("busy").code, BUSY_CODE);
        assert_eq!(parse_rollback("__LLMIDE_ROLLBACK__=-failed\n").expect_err("failed").code, "SSH_ROLLBACK_FAILED");
        // No usable result: no marker, an empty value, or text that is not a release name. The script may or may not
        // have repointed `current`, so this is not the same as a refusal.
        assert_eq!(parse_rollback("").expect_err("no marker").code, "SSH_ROLLBACK_UNKNOWN");
        assert_eq!(parse_rollback("__LLMIDE_ROLLBACK__=\n").expect_err("empty").code, "SSH_ROLLBACK_UNKNOWN");
        assert_eq!(parse_rollback("__LLMIDE_ROLLBACK__=a b\n").expect_err("not a name").code, "SSH_ROLLBACK_UNKNOWN");
        assert_eq!(parse_rollback("__LLMIDE_ROLLBACK__=-x\n").expect_err("other text").code, "SSH_ROLLBACK_UNKNOWN");
    }

    #[cfg(unix)]
    #[test]
    fn scripts_pass_sh_syntax() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        for (name, script) in all_scripts() {
            let mut child = Command::new("sh")
                .arg("-n")
                .stdin(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn sh");
            child
                .stdin
                .take()
                .expect("stdin")
                .write_all(script.as_bytes())
                .expect("write script");
            let out = child.wait_with_output().expect("wait sh");
            assert!(
                out.status.success(),
                "{name} fails sh -n: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
    }

    // ---- Real script runs against a temporary HOME (unix only) ----

    #[cfg(unix)]
    fn unique_dir(tag: &str) -> std::path::PathBuf {
        use std::time::{SystemTime, UNIX_EPOCH};
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock").as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "llmide-server-scripts-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    /// Runs one script the way ssh does: `sh -c <script>` with the payload on stdin.
    /// On macOS the BSD `mv` has no `-T`, so a shim maps `mv -T` to `mv -fh`; Linux
    /// (the real target) uses GNU `mv -T` unchanged.
    #[cfg(unix)]
    fn run_sh(script: &str, home: &std::path::Path, stdin: &[u8]) -> (bool, String) {
        run_sh_env(script, home, stdin, &[])
    }

    /// As [`run_sh`], with extra variables in the script's own environment, such as a secret the
    /// server login might export. The test process environment is otherwise inherited.
    #[cfg(unix)]
    fn run_sh_env(
        script: &str,
        home: &std::path::Path,
        stdin: &[u8],
        extra_env: &[(&str, &str)],
    ) -> (bool, String) {
        let out = spawn_sh(script, home, stdin, extra_env).wait_with_output().expect("wait sh");
        (out.status.success(), String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// Starts the script and returns the child, so a test can signal it while it runs.
    #[cfg(unix)]
    fn spawn_sh(
        script: &str,
        home: &std::path::Path,
        stdin: &[u8],
        extra_env: &[(&str, &str)],
    ) -> std::process::Child {
        use std::io::Write;
        let mut child = spawn_sh_open(script, home, extra_env);
        {
            let mut pipe = child.stdin.take().expect("stdin");
            // A script that exits early closes the pipe; that is a result, not a test error.
            let _ = pipe.write_all(stdin);
        }
        child
    }

    /// As [`spawn_sh`], but the script's stdin stays open and is left in `child.stdin` for the test to write in parts
    /// and close when it is done. Dropping it ends the input.
    #[cfg(unix)]
    fn spawn_sh_open(script: &str, home: &std::path::Path, extra_env: &[(&str, &str)]) -> std::process::Child {
        use std::process::{Command, Stdio};
        let path = path_with_shims(home);
        Command::new("sh")
            .arg("-c")
            .arg(script)
            .env("HOME", home)
            .env("PATH", path)
            .envs(extra_env.iter().copied())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn sh")
    }

    #[cfg(unix)]
    fn path_with_shims(home: &std::path::Path) -> String {
        let inherited = std::env::var("PATH").unwrap_or_default();
        // Stub commands a test put under home/stubs (a fake claude or setsid) go first.
        let mut front: Vec<String> = Vec::new();
        let stubs = home.join("stubs");
        if stubs.is_dir() {
            front.push(stubs.display().to_string());
        }
        if !cfg!(target_os = "macos") {
            front.push(inherited);
            return front.join(":");
        }
        let shim_dir = home.with_extension("shims");
        std::fs::create_dir_all(&shim_dir).expect("shim dir");
        let mv_shim = shim_dir.join("mv");
        std::fs::write(
            &mv_shim,
            "#!/bin/sh\nif [ \"$1\" = \"-T\" ]; then shift; exec /bin/mv -fh \"$@\"; fi\nexec /bin/mv \"$@\"\n",
        )
        .expect("write mv shim");
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&mv_shim, std::fs::Permissions::from_mode(0o755))
                .expect("chmod shim");
        }
        front.push(shim_dir.display().to_string());
        front.push(inherited);
        front.join(":")
    }

    /// Builds a `.tar.gz` shaped like the real bundle: `VERSION` and `core/` with a stub Node.
    #[cfg(unix)]
    fn make_bundle(base: &std::path::Path, version: &str) -> Vec<u8> {
        make_bundle_tagged(base, version, "plain")
    }

    /// As [`make_bundle`], with `tag` written into the core file, so two bundles of one version differ in bytes.
    #[cfg(unix)]
    fn make_bundle_tagged(base: &std::path::Path, version: &str, tag: &str) -> Vec<u8> {
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command;
        let src = base.join(format!("bundle-{version}-{tag}"));
        let node_dir = src.join("core/node");
        let ext_dir = src.join("core/root/extension");
        std::fs::create_dir_all(&node_dir).expect("node dir");
        std::fs::create_dir_all(&ext_dir).expect("ext dir");
        std::fs::write(src.join("VERSION"), format!("{version}\n")).expect("VERSION");
        let node = node_dir.join("node");
        std::fs::write(&node, "#!/bin/sh\nexit 0\n").expect("node stub");
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        std::fs::write(ext_dir.join("server.mjs"), format!("// stub core {tag}\n")).expect("server stub");
        let tarball = base.join(format!("bundle-{version}-{tag}.tar.gz"));
        let status = Command::new("tar")
            .env("COPYFILE_DISABLE", "1")
            .arg("-czf")
            .arg(&tarball)
            .arg("-C")
            .arg(&src)
            .args(["VERSION", "core"])
            .status()
            .expect("run tar");
        assert!(status.success(), "tar failed");
        std::fs::read(&tarball).expect("read tarball")
    }

    #[cfg(unix)]
    fn sha_hex(bytes: &[u8]) -> String {
        crate::fsutil::sha256_hex(bytes)
    }

    #[cfg(unix)]
    fn mode_of(path: &std::path::Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).expect("metadata").permissions().mode() & 0o777
    }

    #[cfg(unix)]
    #[test]
    fn install_then_rollback_in_temp_home() {
        let base = unique_dir("install");
        let home = base.join("home");
        std::fs::create_dir_all(&home).expect("home");
        let root = home.join(".llmide-server");
        let bundle_v1 = make_bundle(&base, "1.0.0");
        let bundle_v2 = make_bundle(&base, "2.0.0");

        // A path-like version is refused before anything is written.
        let (ok, out) =
            run_sh(INSTALL, &home, &install_stdin("../evil", &sha_hex(&bundle_v1), &bundle_v1));
        assert!(!ok);
        assert!(out.contains("__LLMIDE_INSTALL__=invalid"), "{out}");

        // A wrong checksum removes the part file and reports checksum.
        let (ok, out) =
            run_sh(INSTALL, &home, &install_stdin("1.0.0", &"0".repeat(64), &bundle_v1));
        assert!(!ok);
        assert!(out.contains("__LLMIDE_INSTALL__=checksum"), "{out}");
        assert!(upload_files_in(&root).is_empty(), "a refused upload is removed");

        for (version, bundle) in [("1.0.0", &bundle_v1), ("2.0.0", &bundle_v2)] {
            let stdin = install_stdin(version, &sha_hex(bundle), bundle);
            let (ok, out) = run_sh(INSTALL, &home, &stdin);
            assert!(ok, "install {version}: {out}");
            assert!(out.contains("__LLMIDE_INSTALL__=ok"), "{out}");
        }
        assert_eq!(
            std::fs::read_link(root.join("current")).expect("current link"),
            root.join("releases/2.0.0")
        );
        assert!(root.join("releases/2.0.0/core/node/node").is_file());
        assert_eq!(mode_of(&root), 0o700);
        assert_eq!(mode_of(&root.join("releases")), 0o700);
        assert_eq!(mode_of(&root.join("data")), 0o700);

        // PROBE reports both releases and the current one.
        let (ok, out) = run_sh(PROBE, &home, b"");
        assert!(ok, "{out}");
        let probe = parse_probe(&out).expect("real probe output parses");
        assert_eq!(probe.installed, vec!["1.0.0".to_string(), "2.0.0".to_string()]);
        assert_eq!(probe.current.as_deref(), Some("2.0.0"));

        // ROLLBACK moves current to the other release.
        let (ok, out) = run_sh(ROLLBACK, &home, b"");
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_ROLLBACK__=1.0.0"), "{out}");
        assert_eq!(
            std::fs::read_link(root.join("current")).expect("current link"),
            root.join("releases/1.0.0")
        );

        // STATUS with no state file, and STOP with nothing running.
        let (ok, out) = run_sh(STATUS, &home, b"");
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_STATE__={\"running\":false}"), "{out}");
        let (ok, out) = run_sh(STOP, &home, b"");
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_STOP__=not_running"), "{out}");

        // UNINSTALL removes releases and current but keeps data.
        let (ok, out) = run_sh(UNINSTALL, &home, b"");
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_UNINSTALL__=ok"), "{out}");
        assert!(!root.join("releases").exists());
        assert!(std::fs::symlink_metadata(root.join("current")).is_err());
        assert!(root.join("data").is_dir());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn start_rejects_bad_header_and_wrong_release() {
        let base = unique_dir("start");
        let home = base.join("home");
        let root = home.join(".llmide-server");
        std::fs::create_dir_all(root.join("releases/2.0.0/core/node")).expect("release");
        std::os::unix::fs::symlink(root.join("releases/2.0.0"), root.join("current"))
            .expect("current link");

        let (ok, out) = run_sh(START, &home, format!("../x {VALID_NONCE}\n").as_bytes());
        assert!(!ok);
        assert!(out.contains("__LLMIDE_START__=invalid"), "{out}");

        let (ok, out) = run_sh(START, &home, format!("1.0.0 short\n").as_bytes());
        assert!(!ok);
        assert!(out.contains("__LLMIDE_START__=invalid"), "{out}");

        // Asking for 1.0.0 while current points at 2.0.0 must not start anything.
        let (ok, out) = run_sh(START, &home, format!("1.0.0 {VALID_NONCE}\n").as_bytes());
        assert!(!ok);
        assert!(out.contains("__LLMIDE_START__=version-mismatch"), "{out}");
        assert!(!root.join("state.json").exists());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn marker_must_start_the_line() {
        let out = "__LLMIDE_UNAME__=Linux x86_64\n__LLMIDE_FREE_MB__=5000\n\
                   __LLMIDE_INSTALLED__=\n__LLMIDE_CURRENT__=\n__LLMIDE_CLAUDE__=\n\
                   noise __LLMIDE_FREE_MB__=999999\n";
        let probe = parse_probe(out).expect("probe parses");
        assert_eq!(probe.free_mb, 5000);

        let only_mid_line = "__LLMIDE_UNAME__=Linux x86_64\nnoise __LLMIDE_FREE_MB__=999999\n\
                             __LLMIDE_INSTALLED__=\n__LLMIDE_CURRENT__=\n__LLMIDE_CLAUDE__=\n";
        let err = parse_probe(only_mid_line).expect_err("a mid-line marker is not a result");
        assert_eq!(err.code, PROBE_FAILED);
    }

    #[test]
    fn claude_text_cannot_spoof() {
        let out = "__LLMIDE_UNAME__=Darwin arm64\n__LLMIDE_FREE_MB__=5000\n\
                   __LLMIDE_INSTALLED__=\n__LLMIDE_CURRENT__=\n\
                   __LLMIDE_CLAUDE__=2.1.0 __LLMIDE_UNAME__=Linux x86_64\n";
        let probe = parse_probe(out).expect("probe parses");
        assert_eq!(probe.os, "Darwin");
        assert_eq!(probe.arch, "arm64");
        assert_eq!(
            probe.claude,
            ClaudeState::Installed { version: "2.1.0 __LLMIDE_UNAME__=Linux x86_64".to_string() }
        );
    }

    #[test]
    fn start_failure_exited_carries_the_log_line() {
        let out = "__LLMIDE_START__=exited\n__LLMIDE_LOG__=Error: listen EADDRINUSE\n";
        let (value, log) = parse_start_failure(out).expect("a failure");
        assert_eq!(value, "exited");
        assert_eq!(log.as_deref(), Some("Error: listen EADDRINUSE"));
    }

    #[test]
    fn start_failure_timeout_has_no_log() {
        let (value, log) = parse_start_failure("__LLMIDE_START__=timeout\n").expect("a failure");
        assert_eq!(value, "timeout");
        assert_eq!(log, None);
        let invalid = parse_start_failure("__LLMIDE_START__=invalid\n").expect("a failure");
        assert_eq!(invalid.0, "invalid");
    }

    #[test]
    fn start_success_is_not_a_failure() {
        let out = "__LLMIDE_STATE__={\"running\":true,\"port\":3461,\"pid\":77,\"nonce\":\"abcdefgh12345678\",\"version\":\"1.2.3\"}\n";
        assert!(parse_start_failure(out).is_none());
    }

    #[test]
    fn parse_busy_takes_only_a_plain_count() {
        assert_eq!(parse_busy("__LLMIDE_BUSY__=0\n"), Some(0));
        assert_eq!(parse_busy("noise\n__LLMIDE_BUSY__=12\n"), Some(12));
        assert_eq!(parse_busy("__LLMIDE_BUSY__=unknown\n"), None);
        assert_eq!(parse_busy("__LLMIDE_BUSY__=\n"), None);
        assert_eq!(parse_busy("__LLMIDE_BUSY__=-1\n"), None);
        assert_eq!(parse_busy("__LLMIDE_BUSY__=1e3\n"), None);
        assert_eq!(parse_busy("__LLMIDE_BUSY__=1234567890\n"), None, "ten digits is over the cap");
        assert_eq!(parse_busy("nothing\n"), None);
    }

    #[cfg(unix)]
    #[test]
    fn busy_without_a_state_file_prints_unknown() {
        let base = unique_dir("busy");
        let home = base.join("home");
        std::fs::create_dir_all(&home).expect("home");
        let (ok, out) = run_sh(BUSY, &home, b"");
        assert!(ok, "{out}");
        assert_eq!(parse_busy(&out), None, "{out}");
        assert!(out.contains("__LLMIDE_BUSY__=unknown"), "{out}");
        let _ = std::fs::remove_dir_all(&base);
    }

    // Linux-only: BUSY recognises the core through /proc, as STATUS and STOP do.
    #[cfg(target_os = "linux")]
    #[test]
    fn busy_reports_the_count_the_core_gives_in_health() {
        let _guard = LINUX_CORE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(home) = live_home("busy-count") else {
            eprintln!("skipped: no node on PATH to borrow");
            return;
        };
        let _cleanup = CoreCleanup(home.parent().expect("base").to_path_buf());
        ensure_setsid(&home);
        // The stand-in core serves LLMIDE_DATA_DIR/health.json as its /health body.
        let data = home.join(".llmide-server/data");
        std::fs::create_dir_all(&data).expect("data dir");
        std::fs::write(data.join("health.json"), "{\"busy\":{\"total\":2}}").expect("health body");
        let (ok, out) = run_sh(START, &home, &start_stdin("1.0.0", VALID_NONCE, false, b"{}\n"));
        assert!(ok, "{out}");
        let (ok, busy) = run_sh(BUSY, &home, b"");
        assert!(ok, "{busy}");
        assert!(busy.contains("__LLMIDE_BUSY__=2"), "{busy}");
        assert_eq!(parse_busy(&busy), Some(2));
    }

    #[test]
    fn parse_stop_maps_the_three_results() {
        assert_eq!(parse_stop("__LLMIDE_STOP__=stopped\n").expect("ok"), "stopped");
        assert_eq!(parse_stop("__LLMIDE_STOP__=not_running\n").expect("ok"), "not_running");
        let unknown = parse_stop("__LLMIDE_STOP__=unknown\n").expect_err("unknown is an error");
        assert_eq!(unknown.code, "SSH_STOP_UNKNOWN");
        let missing = parse_stop("nothing\n").expect_err("no marker is an error");
        assert_eq!(missing.code, "SSH_STOP_FAILED");
    }

    #[test]
    fn stop_and_uninstall_never_delete_state_without_a_result() {
        // Guards the rule in text: the only removal of state.json sits after a verified exit.
        let stop = STOP;
        assert!(stop.contains("state.json is the only record"));
        assert!(stop.contains("__LLMIDE_STOP__=unknown"));
        assert!(UNINSTALL.contains("stop_core || exit 1"));
    }

    #[cfg(unix)]
    #[test]
    fn install_failure_leaves_no_partial_release() {
        let base = unique_dir("truncated");
        let home = base.join("home");
        std::fs::create_dir_all(&home).expect("home");
        let root = home.join(".llmide-server");
        let bundle = make_bundle(&base, "3.0.0");

        // Header matches the real bundle but the body is cut short: the checksum refuses it.
        let cut = &bundle[..bundle.len() / 2];
        let (ok, out) = run_sh(INSTALL, &home, &install_stdin("3.0.0", &sha_hex(&bundle), cut));
        assert!(!ok);
        assert!(out.contains("__LLMIDE_INSTALL__=checksum"), "{out}");
        assert_eq!(parse_install_failure(&out), Some("checksum"));

        // Garbage whose checksum matches the header: tar refuses it.
        let garbage = b"not a tarball".to_vec();
        let stdin = install_stdin("3.0.0", &sha_hex(&garbage), &garbage);
        let (ok, out) = run_sh(INSTALL, &home, &stdin);
        assert!(!ok);
        assert!(out.contains("__LLMIDE_INSTALL__=unpack"), "{out}");
        assert_eq!(parse_install_failure(&out), Some("unpack"));

        assert!(upload_files_in(&root).is_empty(), "a damaged upload is removed");
        assert!(!root.join("releases/.3.0.0.stage").exists());
        assert!(!root.join("releases/3.0.0").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn install_failure_without_a_marker_prints_failed() {
        let base = unique_dir("blocked");
        let home = base.join("home");
        let root = home.join(".llmide-server");
        std::fs::create_dir_all(&root).expect("root");
        // A file where the releases directory must go makes INSTALL fail before any marker.
        std::fs::write(root.join("releases"), b"in the way").expect("blocker");
        let bundle = make_bundle(&base, "3.0.0");
        let (ok, out) = run_sh(INSTALL, &home, &install_stdin("3.0.0", &sha_hex(&bundle), &bundle));
        assert!(!ok);
        assert!(out.contains("__LLMIDE_INSTALL__=failed"), "{out}");
        assert_eq!(parse_install_failure(&out), Some("failed"));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn probe_finds_claude_in_local_bin_and_filters_it() {
        use std::os::unix::fs::PermissionsExt;
        let base = unique_dir("claude");
        let home = base.join("home");
        let bin = home.join(".local/bin");
        std::fs::create_dir_all(&bin).expect("local bin");
        let claude = bin.join("claude");
        // The stub's output carries a marker-looking text; the filter must keep it from being one.
        std::fs::write(&claude, "#!/bin/sh\necho '2.9.9 __LLMIDE_UNAME__=Linux x86_64'\n").expect("stub");
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).expect("chmod");

        let (ok, out) = run_sh(PROBE, &home, b"");
        assert!(ok, "{out}");
        let probe = parse_probe(&out).expect("probe parses");
        assert_eq!(
            probe.claude,
            ClaudeState::Installed { version: "2.9.9 __LLMIDE_UNAME__Linux x86_64".to_string() }
        );
        let uname = std::process::Command::new("uname").arg("-s").output().expect("uname");
        assert_eq!(probe.os, String::from_utf8_lossy(&uname.stdout).trim());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Writes the seven constants to `LLMIDE_DUMP_SCRIPTS_DIR` for a manual smoke test on a Linux
    /// host. Ignored by default and a no-op when the variable is unset.
    #[test]
    #[ignore = "writes the scripts for a manual Linux smoke test; set LLMIDE_DUMP_SCRIPTS_DIR"]
    fn dump_scripts() {
        let Some(dir) = std::env::var_os("LLMIDE_DUMP_SCRIPTS_DIR") else {
            return;
        };
        for (name, body) in all_scripts() {
            std::fs::write(std::path::Path::new(&dir).join(format!("{name}.sh")), body)
                .expect("write script");
        }
    }

    // ---- Core launch tests (unix). The stop and reuse tests need /proc, so they stay Linux-only ----

    #[cfg(unix)]
    static LINUX_CORE_TESTS: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[cfg(unix)]
    fn find_on_path(name: &str) -> Option<std::path::PathBuf> {
        let paths = std::env::var_os("PATH")?;
        std::env::split_paths(&paths)
            .map(|dir| dir.join(name))
            .find(|candidate| candidate.is_file())
    }

    /// The core the stand-in node runs: an HTTP server on `LLMIDE_PORT` that answers `/health` with the
    /// `x-llmide-nonce` header, as the real core does. A file `answer-nonce` in HOME replaces the nonce,
    /// so a test can play a core that answers with the wrong identity.
    #[cfg(unix)]
    const STUB_HTTP_CORE: &str = r#"const fs = require("fs");
const http = require("http");
http.createServer((req, res) => {
  let nonce = process.env.LLMIDE_CORE_NONCE;
  try { nonce = fs.readFileSync(process.env.HOME + "/answer-nonce", "utf8").trim(); } catch (error) { nonce = process.env.LLMIDE_CORE_NONCE; }
  res.setHeader("x-llmide-nonce", nonce);
  let body = "{}";
  try { body = fs.readFileSync(process.env.LLMIDE_DATA_DIR + "/health.json", "utf8"); } catch (error) { body = "{}"; }
  res.end(body);
}).listen(Number(process.env.LLMIDE_PORT), "127.0.0.1");
"#;

    /// A home with one release whose `node` is a stand-in core. The stand-in tells its two invocations
    /// apart by the first argument: `-e` is a helper (the port probe or the health probe), which runs the
    /// real node unchanged; anything else is the core, which records its pid and environment and then
    /// serves [`STUB_HTTP_CORE`]. Returns None when there is no node to borrow, so the test is skipped.
    #[cfg(unix)]
    fn live_home(tag: &str) -> Option<std::path::PathBuf> {
        use std::os::unix::fs::PermissionsExt;
        let real_node = find_on_path("node")?;
        let base = unique_dir(tag);
        let home = base.join("home");
        let root = home.join(".llmide-server");
        let release = root.join("releases/1.0.0");
        std::fs::create_dir_all(release.join("core/node")).expect("node dir");
        std::fs::create_dir_all(release.join("core/root/extension")).expect("extension dir");
        std::fs::write(release.join("core/root/extension/server.mjs"), "").expect("server");
        let node = release.join("core/node/node");
        let body = format!(
            "#!/bin/sh\nif [ \"$1\" = \"-e\" ]; then exec '{real}' \"$@\"; fi\n\
             echo $$ > \"$HOME/core-pid\"\n\
             env > \"$HOME/core-env.tmp\" && mv \"$HOME/core-env.tmp\" \"$HOME/core-env.txt\"\n\
             exec '{real}' -e '{js}' -- \"$@\"\n",
            real = real_node.display(),
            js = STUB_HTTP_CORE,
        );
        std::fs::write(&node, body).expect("node stub");
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        std::os::unix::fs::symlink(&release, root.join("current")).expect("current");
        std::fs::create_dir_all(home.join("stubs")).expect("stubs");
        Some(home)
    }

    /// Kills whatever core the home's state.json recorded and removes the temp tree, even when the
    /// test panicked part way through.
    #[cfg(unix)]
    struct CoreCleanup(std::path::PathBuf);

    #[cfg(unix)]
    impl Drop for CoreCleanup {
        fn drop(&mut self) {
            let state_path = self.0.join("home/.llmide-server/state.json");
            if let Ok(raw) = std::fs::read_to_string(&state_path) {
                if let Ok(state) = parse_core_state(&format!("__LLMIDE_STATE__={}", raw.trim())) {
                    if let Some(pid) = state.pid {
                        let _ = std::process::Command::new("kill")
                            .args(["-KILL", &pid.to_string()])
                            .status();
                    }
                }
            }
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Puts a `setsid` stub on the test PATH when the host has none (macOS). The stub only execs its
    /// arguments, so START's launch line runs unchanged. Linux uses the real `setsid`.
    #[cfg(unix)]
    fn ensure_setsid(home: &std::path::Path) {
        use std::os::unix::fs::PermissionsExt;
        if find_on_path("setsid").is_some() {
            return;
        }
        let stubs = home.join("stubs");
        std::fs::create_dir_all(&stubs).expect("stubs");
        let stub = stubs.join("setsid");
        std::fs::write(&stub, "#!/bin/sh\nexec \"$@\"\n").expect("setsid stub");
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    }

    /// The core is started with the environment the local spawn gives it, and the extension pin is
    /// written before the launch. Runs on macOS and Linux.
    #[cfg(unix)]
    #[test]
    fn start_launches_the_core_with_the_local_environment() {
        let _guard = LINUX_CORE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(home) = live_home("env") else {
            eprintln!("skipped: no node on PATH to borrow");
            return;
        };
        let _cleanup = CoreCleanup(home.parent().expect("base").to_path_buf());
        ensure_setsid(&home);
        // The login environment of the server account: a provider key and an unrelated secret must not reach
        // the core, while the locale and time zone the account sets must.
        let login_env = [
            ("ANTHROPIC_API_KEY", "sk-test-not-for-the-core"),
            ("SECRET_THING", "hidden-value"),
            ("LLMIDE_PARENT_PID", "1"),
            ("NODE_OPTIONS", "--require /tmp/evil.js"),
            ("LANG", "en_US.UTF-8"),
            ("TZ", "Asia/Tokyo"),
            // Set but empty: core_env::scrub drops these, so the server core must not get them either.
            ("HTTP_PROXY", ""),
            ("TMPDIR", ""),
        ];
        let (ok, out) = run_sh_env(START, &home, &start_stdin("1.0.0", VALID_NONCE, false, b"{}\n"), &login_env);
        assert!(ok, "{out}");

        // START returns only after the stand-in answers /health with the nonce, so the env file is written.
        let env_file = home.join("core-env.txt");
        let mut waited = 0;
        while !env_file.exists() && waited < 100 {
            std::thread::sleep(std::time::Duration::from_millis(100));
            waited += 1;
        }
        let env_text = std::fs::read_to_string(&env_file).expect("the stub saw the core's environment");
        let env: std::collections::HashMap<&str, &str> =
            env_text.lines().filter_map(|line| line.split_once('=')).collect();
        let home_text = home.display().to_string();
        let path_head = format!(
            "{home_text}/.local/bin:{home_text}/.npm-global/bin:{home_text}/.claude/local:/usr/local/bin:"
        );
        assert!(env["PATH"].starts_with(&path_head), "PATH was {}", env["PATH"]);
        assert_eq!(env.get("LLMIDE_CORS_ORIGINS"), Some(&START_CORS_VALUE));
        assert_eq!(env.get("LLMIDE_REGISTRATION_SINGLE_OWNER"), Some(&"1"));
        assert_eq!(env.get("LLMIDE_SSH_SERVER"), Some(&"1"));
        assert_eq!(env.get("LLMIDE_EXT_ACTIVE_SET"), Some(&"1"));
        assert!(!env.contains_key("LLMIDE_PARENT_PID"), "the server core must outlive the desktop");
        assert!(!env.contains_key("ANTHROPIC_API_KEY"), "a provider key leaked into the core");
        assert!(!env.contains_key("SECRET_THING"), "an unrelated secret leaked into the core");
        assert!(!env.contains_key("NODE_OPTIONS"), "NODE_OPTIONS leaked into the core");
        assert!(!env.contains_key("HTTP_PROXY"), "an empty HTTP_PROXY reached the core");
        assert!(!env.contains_key("TMPDIR"), "an empty TMPDIR reached the core");
        assert_eq!(env.get("LANG"), Some(&"en_US.UTF-8"));
        assert_eq!(env.get("TZ"), Some(&"Asia/Tokyo"));
        assert_eq!(env.get("LLMIDE_CORE_NONCE"), Some(&VALID_NONCE));
        assert_eq!(env.get("LLMIDE_SECRETS_STDIN"), Some(&"1"));
        assert_eq!(env.get("HOME"), Some(&home_text.as_str()));

        let data = home.join(".llmide-server/data");
        let pin = data.join(EXTENSION_IDS_FILE);
        let expected = serde_json::json!({ "ids": [EXTENSION_ID] }).to_string();
        assert_eq!(std::fs::read_to_string(&pin).expect("pin file"), expected);
        assert_eq!(mode_of(&pin), 0o600);
        assert!(!data.join(format!("{EXTENSION_IDS_FILE}.tmp")).exists(), "no temp file left");
    }

    /// Runs START with `header` and returns the environment the core got, or None when no node is on PATH.
    #[cfg(unix)]
    fn core_env_for_header(tag: &str, header: &str) -> Option<std::collections::HashMap<String, String>> {
        let home = live_home(tag)?;
        let _cleanup = CoreCleanup(home.parent().expect("base").to_path_buf());
        ensure_setsid(&home);
        let (ok, out) = run_sh(START, &home, format!("{header}\n{{}}\n").as_bytes());
        assert!(ok, "{out}");
        let env_file = home.join("core-env.txt");
        let mut waited = 0;
        while !env_file.exists() && waited < 100 {
            std::thread::sleep(std::time::Duration::from_millis(100));
            waited += 1;
        }
        let text = std::fs::read_to_string(&env_file).expect("the stub saw the core's environment");
        Some(text.lines().filter_map(|l| l.split_once('=')).map(|(k, v)| (k.to_string(), v.to_string())).collect())
    }

    #[cfg(unix)]
    #[test]
    fn phone_talk_header_turns_on_only_the_phone_listener_and_its_capabilities() {
        let _guard = LINUX_CORE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        const PHONE_VARS: [&str; 4] = [
            "LLMIDE_HOST_API_TLS",
            "LLMIDE_HOST_API_READ",
            "LLMIDE_HOST_API_COMPOSE",
            "LLMIDE_HOST_API_CHAT_CLEAR",
        ];
        let on = format!("1.0.0 {VALID_NONCE} 1");
        let Some(env) = core_env_for_header("phone-on", &on) else {
            eprintln!("skipped: no node on PATH to borrow");
            return;
        };
        for var in PHONE_VARS {
            assert_eq!(env.get(var).map(String::as_str), Some("1"), "{var} missing with PHONE=1");
        }
        for (header, tag) in [
            (format!("1.0.0 {VALID_NONCE} 0"), "phone-zero"),
            (format!("1.0.0 {VALID_NONCE}"), "phone-absent"),
            (format!("1.0.0 {VALID_NONCE} yes"), "phone-yes"),
        ] {
            let env = core_env_for_header(tag, &header).expect("node on PATH");
            for var in PHONE_VARS {
                assert!(!env.contains_key(var), "{var} set for header `{header}`");
            }
        }
        // Never a write, shell, approval or push capability, whatever the header says.
        for name in ["LLMIDE_HOST_API_WORKSPACE_WRITE", "LLMIDE_HOST_API_SHELL", "LLMIDE_HOST_API_TOOL_APPROVALS", "LLMIDE_HOST_API_PUSH"] {
            assert!(!env.contains_key(name), "{name} reached the core");
        }
    }

    #[cfg(target_os = "linux")]
    fn pid_is_running(pid: u32) -> bool {
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(stat) => {
                let state = stat.rsplit(')').next().and_then(|rest| rest.trim_start().chars().next());
                state.is_some() && state != Some('Z')
            }
            Err(_) => false,
        }
    }

    #[cfg(target_os = "linux")]
    fn started_pid(out: &str) -> u32 {
        parse_core_state(out).expect("state parses").pid.expect("pid")
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn start_happy_path_writes_state() {
        let _guard = LINUX_CORE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(home) = live_home("happy") else {
            eprintln!("skipped: no node on PATH to borrow");
            return;
        };
        let _cleanup = CoreCleanup(home.parent().expect("base").to_path_buf());
        let (ok, out) = run_sh(START, &home, &start_stdin("1.0.0", VALID_NONCE, false, b"{}\n"));
        assert!(ok, "{out}");
        let state = parse_core_state(&out).expect("START prints a state line");
        assert!(state.running);
        // STATUS, STOP and the reuse check recognise the core by `server.mjs` in /proc/<pid>/cmdline, so the
        // stand-in must keep the script path in its own command line the way the real core has it.
        let cmdline = std::fs::read(format!("/proc/{}/cmdline", started_pid(&out))).expect("cmdline");
        assert!(String::from_utf8_lossy(&cmdline).contains("server.mjs"), "{cmdline:?}");
        let port = state.port.expect("port");
        assert!((3460..=3479).contains(&port), "port {port}");
        assert_eq!(mode_of(&home.join(".llmide-server/state.json")), 0o600);

        let (ok, status) = run_sh(STATUS, &home, b"");
        assert!(ok, "{status}");
        assert!(parse_core_state(&status).expect("status parses").running, "{status}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn start_reuses_a_live_core() {
        let _guard = LINUX_CORE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(home) = live_home("reuse") else {
            eprintln!("skipped: no node on PATH to borrow");
            return;
        };
        let _cleanup = CoreCleanup(home.parent().expect("base").to_path_buf());
        let (ok, first) = run_sh(START, &home, &start_stdin("1.0.0", VALID_NONCE, false, b"{}\n"));
        assert!(ok, "{first}");
        let (ok, second) = run_sh(START, &home, &start_stdin("1.0.0", VALID_NONCE, false, b"{}\n"));
        assert!(ok, "{second}");
        // The same pid comes back, so no second core was started.
        assert_eq!(started_pid(&second), started_pid(&first));
        assert_eq!(second.trim(), first.trim());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn stop_kills_and_reports_stopped() {
        let _guard = LINUX_CORE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(home) = live_home("stop") else {
            eprintln!("skipped: no node on PATH to borrow");
            return;
        };
        let _cleanup = CoreCleanup(home.parent().expect("base").to_path_buf());
        let (ok, started) = run_sh(START, &home, &start_stdin("1.0.0", VALID_NONCE, false, b"{}\n"));
        assert!(ok, "{started}");
        let pid = started_pid(&started);

        let (ok, stop) = run_sh(STOP, &home, b"");
        assert!(ok, "{stop}");
        assert_eq!(parse_stop(&stop).expect("stopped"), "stopped");
        assert!(!pid_is_running(pid), "pid {pid} still running");

        let (ok, status) = run_sh(STATUS, &home, b"");
        assert!(ok, "{status}");
        assert!(!parse_core_state(&status).expect("status parses").running, "{status}");
    }

    // ---- START lock, health probe and cut-off start (unix; the core is a stand-in node) ----

    #[cfg(unix)]
    fn lock_dir_of(home: &std::path::Path) -> std::path::PathBuf {
        home.join(".llmide-server/.start.lock")
    }

    #[cfg(unix)]
    fn wait_until(mut ready: impl FnMut() -> bool) -> bool {
        for _ in 0..100 {
            if ready() {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        false
    }

    #[cfg(unix)]
    fn process_alive(pid: &str) -> bool {
        std::process::Command::new("kill")
            .args(["-0", pid])
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    #[test]
    fn start_takes_the_lock_before_it_reads_state() {
        let lock = START.find("take_start_lock || LOCK_RC=$?").expect("START takes the lock");
        let state_read = START.find("if [ -f \"$STATE\" ]; then").expect("START reads state");
        assert!(lock < state_read, "state is read before the lock is taken");
        let state_write = START.find("> \"$STATE.tmp\"").expect("START writes state");
        let health = START.find("until env -i HOME=").expect("health wait");
        assert!(state_write < health, "state.json must be written before the health wait");
    }

    #[test]
    fn start_node_failed_flows_through_the_failure_parser() {
        assert!(START.contains("printf '__LLMIDE_START__=node-failed\\n'"));
        let (value, log) = parse_start_failure("__LLMIDE_START__=node-failed\n").expect("node-failed is a failure");
        assert_eq!(value, "node-failed");
        assert_eq!(log, None);
    }

    #[cfg(unix)]
    #[test]
    fn start_reports_node_failed_when_the_bundled_node_cannot_run() {
        let Some(home) = live_home("node-failed") else {
            eprintln!("skipped: no node on PATH to borrow");
            return;
        };
        let _cleanup = CoreCleanup(home.parent().expect("base").to_path_buf());
        // A node that exits non-zero even for the trivial `-e ''` probe, as on a system with too old libraries.
        let node = home.join(".llmide-server/releases/1.0.0/core/node/node");
        std::fs::write(&node, "#!/bin/sh\nexit 1\n").expect("broken node");
        let (ok, out) = run_sh(START, &home, &start_stdin("1.0.0", VALID_NONCE, false, b"{}\n"));
        assert!(!ok, "START exits 1 on a node that cannot run");
        assert!(out.contains("__LLMIDE_START__=node-failed"), "{out}");
        assert!(!out.contains("no-port"), "{out}");
        assert!(!home.join("core-pid").exists(), "no core is spawned");
    }

    #[test]
    fn start_health_probe_uses_node_and_the_nonce_header() {
        assert!(!START.contains("curl"));
        assert!(START.contains("/health"));
        assert!(START.contains("res.headers[\"x-llmide-nonce\"] === nonce"));
        assert!(START.contains("setTimeout(2000"));
    }

    #[test]
    fn start_busy_is_the_marker_and_flows_through_the_failure_parser() {
        assert_eq!(START_BUSY, "busy");
        assert!(START.contains("printf '__LLMIDE_START__=busy\\n'"));
        let (value, log) = parse_start_failure("__LLMIDE_START__=busy\n").expect("busy is a failure");
        assert_eq!(value, START_BUSY);
        assert_eq!(log, None);
    }

    #[cfg(unix)]
    #[test]
    fn start_reports_busy_while_a_live_start_holds_the_lock() {
        let base = unique_dir("lock-busy");
        let home = base.join("home");
        let lock = lock_dir_of(&home);
        std::fs::create_dir_all(&lock).expect("lock");
        // This test process is alive, so it stands in for a START that is still running.
        std::fs::write(lock.join("pid"), format!("{}\n", std::process::id())).expect("pid");
        let (ok, out) = run_sh(START, &home, format!("1.0.0 {VALID_NONCE}\n").as_bytes());
        assert!(!ok, "{out}");
        assert!(out.contains("__LLMIDE_START__=busy"), "{out}");
        assert_eq!(out.matches("__LLMIDE_START__=").count(), 1, "one result marker: {out}");
        assert!(lock.is_dir(), "a losing START must not remove the winner's lock");
        assert!(!home.join(".llmide-server/state.json").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn start_waits_on_a_fresh_lock_whose_pid_is_not_written_yet() {
        let base = unique_dir("lock-fresh");
        let home = base.join("home");
        let lock = lock_dir_of(&home);
        std::fs::create_dir_all(&lock).expect("lock");
        let (ok, out) = run_sh(START, &home, format!("1.0.0 {VALID_NONCE}\n").as_bytes());
        assert!(!ok, "{out}");
        assert!(out.contains("__LLMIDE_START__=busy"), "{out}");
        assert!(lock.is_dir());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn start_reclaims_a_lock_whose_holder_is_dead_or_very_old_and_releases_it() {
        // The holder is a pid that has exited and been reaped.
        let base = unique_dir("lock-dead");
        let home = base.join("home");
        let lock = lock_dir_of(&home);
        std::fs::create_dir_all(&lock).expect("lock");
        let mut gone = std::process::Command::new("sh").arg("-c").arg("exit 0").spawn().expect("spawn");
        let dead_pid = gone.id();
        gone.wait().expect("reap");
        std::fs::write(lock.join("pid"), format!("{dead_pid}\n")).expect("pid");
        let (ok, out) = run_sh(START, &home, format!("1.0.0 {VALID_NONCE}\n").as_bytes());
        assert!(!ok, "{out}");
        assert!(out.contains("__LLMIDE_START__=version-mismatch"), "a dead holder must be reclaimed: {out}");
        assert!(!lock.exists(), "the reclaimed lock is released on exit");
        let leftovers = stale_folders_in(&home);
        assert!(leftovers.is_empty(), "the reclaimed folder is removed, not left beside the lock: {leftovers:?}");
        let _ = std::fs::remove_dir_all(&base);

        // No pid at all, and the lock is older than 120 seconds.
        let base = unique_dir("lock-old");
        let home = base.join("home");
        let lock = lock_dir_of(&home);
        std::fs::create_dir_all(&lock).expect("lock");
        let touched = std::process::Command::new("touch")
            .args(["-t", "200001010000"])
            .arg(&lock)
            .status()
            .expect("touch");
        assert!(touched.success());
        let (ok, out) = run_sh(START, &home, format!("1.0.0 {VALID_NONCE}\n").as_bytes());
        assert!(!ok, "{out}");
        assert!(out.contains("__LLMIDE_START__=version-mismatch"), "an old lock must be reclaimed: {out}");
        assert!(!lock.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Names of the `.start.lock.stale.*` folders under the server root. A reclaim renames the stale lock to one of
    /// these before it removes it.
    #[cfg(unix)]
    fn stale_folders_in(home: &std::path::Path) -> Vec<String> {
        std::fs::read_dir(home.join(".llmide-server"))
            .map(|entries| {
                entries
                    .filter_map(|entry| entry.ok())
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .filter(|name| name.starts_with(".start.lock.stale."))
                    .collect()
            })
            .unwrap_or_default()
    }

    #[cfg(unix)]
    #[test]
    fn a_leftover_stale_folder_does_not_block_a_later_start() {
        // A reclaim that died between its rename and its removal leaves a folder with the stale name. The lock itself
        // is what START takes, so the leftover must not make a later START answer busy.
        let base = unique_dir("lock-leftover");
        let home = base.join("home");
        let root = home.join(".llmide-server");
        std::fs::create_dir_all(root.join(".start.lock.stale.4242")).expect("leftover");
        let (ok, out) = run_sh(START, &home, format!("1.0.0 {VALID_NONCE}\n").as_bytes());
        assert!(!ok, "{out}");
        assert!(out.contains("__LLMIDE_START__=version-mismatch"), "a leftover folder must not block the lock: {out}");
        assert_eq!(out.matches("__LLMIDE_START__=").count(), 1, "one result marker: {out}");
        assert!(!lock_dir_of(&home).exists(), "the lock is released on exit");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The four scripts that take the start lock, and that each release it on every exit.
    #[test]
    fn every_script_that_takes_the_lock_releases_it_on_every_exit() {
        let takers: Vec<&str> = all_scripts()
            .into_iter()
            .filter(|(_, script)| script.contains("take_start_lock || LOCK_RC=$?"))
            .map(|(name, script)| {
                // The shared fragment defines these functions in every taker, so only the script's own text after
                // it says whether the script calls them.
                let own = &script[script.find("release_start_lock() {").expect("fragment")..];
                let own = &own[own.find("\n}\n").expect("end of fragment") + 3..];
                assert!(own.contains("hold_start_lock"), "{name} takes the lock but never writes its holder");
                assert!(own.contains("trap 'exit 1' HUP INT PIPE TERM"), "{name} has no signal trap");
                assert!(own.contains("release_start_lock"), "{name} never releases the lock");
                name
            })
            .collect();
        assert_eq!(takers, vec!["INSTALL", "START", "ROLLBACK", "UNINSTALL"]);
        // INSTALL and START release through their own EXIT handler; ROLLBACK and UNINSTALL through a trap of their own.
        assert!(INSTALL.contains("trap on_exit EXIT"));
        assert!(START.contains("trap on_start_exit EXIT"));
        assert!(ROLLBACK.contains("trap release_start_lock EXIT"));
        assert!(UNINSTALL.contains("trap release_start_lock EXIT"));
        let on_exit = &INSTALL[INSTALL.find("on_exit() {").expect("on_exit")..];
        assert!(on_exit[..on_exit.find("\n}\n").expect("end")].contains("release_start_lock"), "INSTALL's on_exit releases the lock");
    }

    #[test]
    fn the_lock_holder_is_written_as_pid_and_start_time_on_two_lines() {
        for (name, script) in all_scripts().into_iter().filter(|(_, s)| s.contains("take_start_lock || LOCK_RC=$?")) {
            assert!(script.contains(r#"printf '%s\n%s\n' "$$" "$(proc_start_time "$$")""#), "{name} writes one line");
        }
        // The checker reads the start time of the holder the same way the writer does.
        assert!(START.contains("SEEN=$(proc_start_time \"$HOLDER\")"));
        assert!(START.contains("RECORDED=$(sed -n 2p \"$DIR/pid\""));
    }

    /// A home whose root holds two releases, with `current` on 2.0.0: ROLLBACK has 1.0.0 to repoint to.
    #[cfg(unix)]
    fn lock_home(tag: &str) -> std::path::PathBuf {
        let home = unique_dir(tag).join("home");
        let root = home.join(".llmide-server");
        std::fs::create_dir_all(root.join("releases/1.0.0")).expect("1.0.0");
        std::fs::create_dir_all(root.join("releases/2.0.0")).expect("2.0.0");
        std::os::unix::fs::symlink(root.join("releases/2.0.0"), root.join("current")).expect("current");
        home
    }

    /// The pid of a process that has exited and been reaped.
    #[cfg(unix)]
    fn dead_pid() -> u32 {
        let mut gone = std::process::Command::new("sh").arg("-c").arg("exit 0").spawn().expect("spawn");
        let pid = gone.id();
        gone.wait().expect("reap");
        pid
    }

    /// The lock script `name` runs once in `home`, with `header` on stdin where it takes one.
    #[cfg(unix)]
    fn run_lock_script(name: &str, home: &std::path::Path) -> (bool, String) {
        let (script, stdin) = match name {
            "INSTALL" => {
                let bundle = make_bundle(home.parent().expect("base"), "3.0.0");
                (INSTALL, install_stdin("3.0.0", &sha_hex(&bundle), &bundle))
            }
            "ROLLBACK" => (ROLLBACK, Vec::new()),
            "UNINSTALL" => (UNINSTALL, Vec::new()),
            other => panic!("not a lock script: {other}"),
        };
        run_sh(script, home, &stdin)
    }

    #[cfg(unix)]
    #[test]
    fn install_rollback_and_uninstall_answer_busy_while_a_live_lock_is_held() {
        for (name, marker) in [("INSTALL", "__LLMIDE_INSTALL__=busy"), ("ROLLBACK", "__LLMIDE_ROLLBACK__=-busy"), ("UNINSTALL", "__LLMIDE_UNINSTALL__=busy")] {
            let home = lock_home(&format!("busy-{name}"));
            let root = home.join(".llmide-server");
            let lock = lock_dir_of(&home);
            std::fs::create_dir_all(&lock).expect("lock");
            // This test process is alive, so it stands in for a script that still holds the lock.
            std::fs::write(lock.join("pid"), format!("{}\n", std::process::id())).expect("pid");
            let (ok, out) = run_lock_script(name, &home);
            assert!(!ok, "{name}: {out}");
            assert!(out.contains(marker), "{name}: {out}");
            assert_eq!(out.matches("__LLMIDE_").count(), 1, "{name} prints one result only: {out}");
            assert!(lock.is_dir(), "{name} must not remove the holder's lock");
            assert!(upload_files_in(&root).is_empty(), "{name} received an upload while the lock was held");
            assert_eq!(std::fs::read_link(root.join("current")).expect("current"), root.join("releases/2.0.0"), "{name} changed current");
            assert!(!root.join("releases/3.0.0").exists(), "{name} installed while the lock was held");
            assert!(root.join("releases/1.0.0").is_dir(), "{name} removed a release while the lock was held");
            let _ = std::fs::remove_dir_all(home.parent().expect("base"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn install_rollback_and_uninstall_take_and_release_a_free_lock() {
        for name in ["ROLLBACK", "INSTALL", "UNINSTALL"] {
            let home = lock_home(&format!("free-{name}"));
            let root = home.join(".llmide-server");
            let (ok, out) = run_lock_script(name, &home);
            assert!(ok, "{name}: {out}");
            assert!(!out.contains("busy"), "{name}: {out}");
            assert!(!lock_dir_of(&home).exists(), "{name} left its lock behind");
            assert!(stale_folders_in(&home).is_empty(), "{name} left a reclaimed folder");
            match name {
                "ROLLBACK" => assert_eq!(std::fs::read_link(root.join("current")).expect("current"), root.join("releases/1.0.0")),
                "INSTALL" => assert!(out.contains("__LLMIDE_INSTALL__=ok"), "{out}"),
                _ => assert!(out.contains("__LLMIDE_UNINSTALL__=ok"), "{out}"),
            }
            let _ = std::fs::remove_dir_all(home.parent().expect("base"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn install_rollback_and_uninstall_reclaim_a_lock_whose_holder_is_dead() {
        for name in ["INSTALL", "ROLLBACK", "UNINSTALL"] {
            let home = lock_home(&format!("dead-{name}"));
            let lock = lock_dir_of(&home);
            std::fs::create_dir_all(&lock).expect("lock");
            std::fs::write(lock.join("pid"), format!("{}\n", dead_pid())).expect("pid");
            let (ok, out) = run_lock_script(name, &home);
            assert!(ok, "{name} must reclaim a dead holder's lock: {out}");
            assert!(!out.contains("busy"), "{name}: {out}");
            assert!(!lock.exists(), "{name} left the reclaimed lock behind");
            let _ = std::fs::remove_dir_all(home.parent().expect("base"));
        }
    }

    /// Names of the `.upload.*` files directly under the server root: the bundles INSTALL is receiving or has left.
    #[cfg(unix)]
    fn upload_files_in(root: &std::path::Path) -> Vec<String> {
        let Ok(entries) = std::fs::read_dir(root) else {
            return Vec::new();
        };
        entries
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(".upload."))
            .collect()
    }

    /// The order INSTALL works in: the quick look at the lock, then the upload, then the binding take, then the unpack.
    #[test]
    fn install_receives_the_upload_before_it_takes_the_lock() {
        let look = INSTALL.find("if [ -d \"$LOCK\" ] && ! start_lock_is_stale; then").expect("the quick look");
        let upload = INSTALL.find("cat > \"$UPLOAD\"").expect("the upload");
        let take = INSTALL.find("take_start_lock || LOCK_RC=$?").expect("the binding take");
        let unpack = INSTALL.find("tar -xzf \"$UPLOAD\"").expect("the unpack");
        assert!(look < upload && upload < take && take < unpack, "INSTALL runs out of order");
    }

    /// The upload is received while the lock is NOT held: a START or ROLLBACK of another desktop is not blocked for
    /// the minutes it takes. The lock appears only after the upload is complete.
    #[cfg(unix)]
    #[test]
    fn install_receives_its_upload_without_holding_the_lock() {
        use std::io::Write;
        let home = lock_home("upload-unlocked");
        let root = home.join(".llmide-server");
        let bundle = make_bundle(home.parent().expect("base"), "3.0.0");
        let stdin = install_stdin("3.0.0", &sha_hex(&bundle), &bundle);
        let header_len = stdin.len() - bundle.len();
        let cut = header_len + bundle.len() / 2;
        let mut child = spawn_sh_open(INSTALL, &home, &[]);
        let mut pipe = child.stdin.take().expect("stdin");
        pipe.write_all(&stdin[..cut]).expect("first part");
        let upload = root.join(format!(".upload.{}", child.id()));
        let partial = (cut - header_len) as u64;
        assert!(
            wait_until(|| std::fs::metadata(&upload).map(|m| m.len() == partial).unwrap_or(false)),
            "the first part is written to {upload:?} while stdin is still open"
        );
        assert!(!lock_dir_of(&home).exists(), "the lock is held during the upload");
        pipe.write_all(&stdin[cut..]).expect("rest");
        drop(pipe);
        let out = child.wait_with_output().expect("wait for INSTALL");
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success(), "{text}");
        assert!(text.contains("__LLMIDE_INSTALL__=ok"), "{text}");
        assert!(root.join("releases/3.0.0/core/node/node").is_file(), "the release is installed");
        assert!(upload_files_in(&root).is_empty(), "the upload is removed once unpacked");
        assert!(!lock_dir_of(&home).exists(), "the lock is released");
        let _ = std::fs::remove_dir_all(home.parent().expect("base"));
    }

    /// A lock that is held when the upload is complete is waited for, not answered busy at once: the install takes the
    /// lock once its holder has gone. The lock is created only after INSTALL passed its first look and began the upload,
    /// so the first look sees no lock. The holder goes away about 1.5 s after the upload is complete; the wait tries
    /// once a second for up to 120 tries, so the install lands on a later try.
    #[cfg(unix)]
    #[test]
    fn install_waits_for_a_lock_that_is_released_after_its_upload() {
        use std::io::Write;
        let home = lock_home("upload-wait");
        let root = home.join(".llmide-server");
        let lock = lock_dir_of(&home);
        let bundle = make_bundle(home.parent().expect("base"), "3.0.0");
        let stdin = install_stdin("3.0.0", &sha_hex(&bundle), &bundle);
        let cut = stdin.len() - bundle.len() / 2;
        let mut child = spawn_sh_open(INSTALL, &home, &[]);
        let mut pipe = child.stdin.take().expect("stdin");
        pipe.write_all(&stdin[..cut]).expect("first part");
        let upload = root.join(format!(".upload.{}", child.id()));
        assert!(wait_until(|| upload.exists()), "INSTALL began its upload");
        // This test process is alive, so it stands in for a script that holds the lock.
        std::fs::create_dir_all(&lock).expect("lock");
        std::fs::write(lock.join("pid"), format!("{}\n", std::process::id())).expect("pid");
        pipe.write_all(&stdin[cut..]).expect("rest");
        drop(pipe);
        std::thread::sleep(std::time::Duration::from_millis(1500));
        std::fs::remove_dir_all(&lock).expect("the holder releases the lock");
        let out = child.wait_with_output().expect("wait for INSTALL");
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success(), "{text}");
        assert!(text.contains("__LLMIDE_INSTALL__=ok"), "{text}");
        assert!(!text.contains("busy"), "{text}");
        assert!(root.join("releases/3.0.0/core/node/node").is_file(), "the release is installed");
        assert!(upload_files_in(&root).is_empty(), "no upload is left");
        assert!(!lock.exists(), "the lock is released");
        let _ = std::fs::remove_dir_all(home.parent().expect("base"));
    }

    /// Upload files of scripts that are gone are removed by the next INSTALL. A live pid and a name without a numeric
    /// suffix are another script's business, so they stay. A legacy `.<version>.part` in releases/ is removed.
    #[cfg(unix)]
    #[test]
    fn install_removes_upload_leftovers_of_dead_scripts_and_keeps_the_rest() {
        let home = lock_home("upload-leftovers");
        let root = home.join(".llmide-server");
        let bundle = make_bundle(home.parent().expect("base"), "3.0.0");
        let dead = root.join(format!(".upload.{}", dead_pid()));
        let live = root.join(format!(".upload.{}", std::process::id()));
        let odd = root.join(".upload.notanumber");
        let legacy = root.join("releases/.3.0.0.part");
        for file in [&dead, &live, &odd, &legacy] {
            std::fs::write(file, b"left over").expect("leftover");
        }
        let (ok, out) = run_sh(INSTALL, &home, &install_stdin("3.0.0", &sha_hex(&bundle), &bundle));
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_INSTALL__=ok"), "{out}");
        assert!(!dead.exists(), "a dead script's upload is removed");
        assert!(live.exists(), "a live script's upload is left alone");
        assert!(odd.exists(), "a name without a numeric suffix is left alone");
        assert!(!legacy.exists(), "a legacy .part in releases/ is removed");
        let _ = std::fs::remove_file(&live);
        let _ = std::fs::remove_file(&odd);
        let _ = std::fs::remove_dir_all(home.parent().expect("base"));
    }

    #[test]
    fn install_checks_for_a_running_core_before_it_moves_a_release() {
        // The lock is not held during the upload, so a core may have been started from the release since. The check
        // sits under the lock and before the first move of the release folder.
        let take = INSTALL.find("hold_start_lock || exit 1").expect("lock taken");
        let guard = INSTALL.find(r#"is_core "$(state_field pid)""#).expect("running-core check");
        let swap = INSTALL.find(r#"mv "$REL" "$SWAP_OLD""#).expect("swap");
        assert!(take < guard && guard < swap, "the check is under the lock and before the swap");
        assert!(INSTALL[guard..swap].contains("mark busy"), "a running core answers busy");
        // The release a core runs from is known two ways: `current`, and the version the core's own record names.
        assert!(INSTALL[take..guard].contains(r#"readlink "$ROOT/current""#) && INSTALL[take..guard].contains(r#""version":""#));
    }

    /// A core that another desktop started from the release while the bundle was uploading keeps its files.
    #[cfg(target_os = "linux")]
    #[test]
    fn install_leaves_a_release_alone_while_a_core_runs_from_it() {
        let _guard = LINUX_CORE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(home) = live_home("install-running") else {
            eprintln!("skipped: no node on PATH to borrow");
            return;
        };
        let _cleanup = CoreCleanup(home.parent().expect("base").to_path_buf());
        ensure_setsid(&home);
        let root = home.join(".llmide-server");
        let (ok, started) = run_sh(START, &home, &start_stdin("1.0.0", VALID_NONCE, false, b"{}\n"));
        assert!(ok, "{started}");
        let pid = started_pid(&started);
        let node_before = std::fs::read(root.join("releases/1.0.0/core/node/node")).expect("node");
        // The same version from other bytes: the release would be replaced whole.
        let bundle = make_bundle_tagged(home.parent().expect("base"), "1.0.0", "rebuilt");
        let (ok, out) = run_sh(INSTALL, &home, &install_stdin("1.0.0", &sha_hex(&bundle), &bundle));
        assert!(!ok, "{out}");
        assert!(out.contains("__LLMIDE_INSTALL__=busy"), "{out}");
        assert_eq!(out.matches("__LLMIDE_INSTALL__=").count(), 1, "one result only: {out}");
        assert!(pid_is_running(pid), "the running core was left alone");
        assert_eq!(std::fs::read(root.join("releases/1.0.0/core/node/node")).expect("node"), node_before, "the release was not replaced");
        assert!(!root.join("releases/.1.0.0.old").exists() && !root.join("releases/.1.0.0.stage").exists(), "no half-done swap");
        assert!(upload_files_in(&root).is_empty(), "the upload was removed");
        assert!(!lock_dir_of(&home).exists(), "the lock was released");
    }

    #[cfg(unix)]
    #[test]
    fn uninstall_removes_upload_leftovers_of_dead_installs_and_keeps_a_live_one() {
        let home = lock_home("uninstall-uploads");
        let root = home.join(".llmide-server");
        let dead = root.join(format!(".upload.{}", dead_pid()));
        let live = root.join(format!(".upload.{}", std::process::id()));
        for file in [&dead, &live] {
            std::fs::write(file, b"left over").expect("leftover");
        }
        let (ok, out) = run_sh(UNINSTALL, &home, b"");
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_UNINSTALL__=ok"), "{out}");
        assert!(!dead.exists(), "a dead install's upload is removed");
        assert!(live.exists(), "an install still uploading keeps its file");
        let _ = std::fs::remove_dir_all(home.parent().expect("base"));
    }

    /// SIGTERM while INSTALL is still reading the upload runs its trap, which removes the upload; no lock is held yet,
    /// so none is left, and nothing is installed. The shell runs a trap only after the `cat` that is reading stdin
    /// returns, so the test closes stdin after the signal, as a dropped ssh connection would.
    #[cfg(unix)]
    #[test]
    fn a_signal_during_the_upload_removes_the_upload_and_leaves_no_lock() {
        use std::io::Write;
        let home = lock_home("upload-signal");
        let root = home.join(".llmide-server");
        let bundle = make_bundle(home.parent().expect("base"), "3.0.0");
        let stdin = install_stdin("3.0.0", &sha_hex(&bundle), &bundle);
        let cut = stdin.len() - bundle.len() / 2;
        let mut child = spawn_sh_open(INSTALL, &home, &[]);
        let mut pipe = child.stdin.take().expect("stdin");
        pipe.write_all(&stdin[..cut]).expect("first part");
        let upload = root.join(format!(".upload.{}", child.id()));
        assert!(wait_until(|| upload.exists()), "INSTALL began its upload");
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &child.id().to_string()])
            .status();
        drop(pipe);
        let out = child.wait_with_output().expect("wait for INSTALL");
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(!out.status.success(), "{text}");
        // The trap exits 1 and on_exit prints the generic marker, so the signal path is the one that ran.
        assert!(text.contains("__LLMIDE_INSTALL__=failed"), "the trap did not end INSTALL: {text}");
        assert!(!text.contains("__LLMIDE_INSTALL__=ok"), "{text}");
        assert!(upload_files_in(&root).is_empty(), "the upload is removed by the signal");
        assert!(!lock_dir_of(&home).exists(), "no lock is left by a script cut off before the lock");
        assert!(!root.join("releases/3.0.0").exists(), "nothing is installed");
        let _ = std::fs::remove_dir_all(home.parent().expect("base"));
    }

    #[cfg(unix)]
    #[test]
    fn rollback_says_failed_when_the_lock_cannot_be_created() {
        // A regular file where the lock folder goes: mkdir fails and the path is not a folder, so the lock is neither
        // taken nor busy. ROLLBACK must say so and leave `current` on 2.0.0.
        let home = lock_home("rollback-failed");
        let root = home.join(".llmide-server");
        std::fs::write(lock_dir_of(&home), "not a folder\n").expect("lock file");
        let (ok, out) = run_sh(ROLLBACK, &home, b"");
        assert!(!ok, "{out}");
        assert!(out.contains("__LLMIDE_ROLLBACK__=-failed"), "{out}");
        assert_eq!(out.matches("__LLMIDE_").count(), 1, "one result only: {out}");
        assert_eq!(std::fs::read_link(root.join("current")).expect("current"), root.join("releases/2.0.0"), "current moved");
        let _ = std::fs::remove_dir_all(home.parent().expect("base"));
    }

    /// The start time of this test process, as field 22 of /proc/self/stat (the 20th field after the command name).
    #[cfg(target_os = "linux")]
    fn own_start_time() -> String {
        let stat = std::fs::read_to_string("/proc/self/stat").expect("stat");
        let after_command = stat.rsplit(')').next().expect("after the command name");
        after_command.split_whitespace().nth(19).expect("field 22").to_string()
    }

    /// A lock whose pid is alive but whose recorded start time is not the live process's start time is a reused pid:
    /// START takes it over. The same pid with the matching start time is a live holder.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_lock_with_a_reused_pid_is_stale_and_one_with_the_same_start_time_is_live() {
        let base = unique_dir("lock-reused");
        let home = base.join("home");
        let lock = lock_dir_of(&home);
        std::fs::create_dir_all(&lock).expect("lock");
        std::fs::write(lock.join("pid"), format!("{}\n1\n", std::process::id())).expect("pid");
        let (ok, out) = run_sh(START, &home, format!("1.0.0 {VALID_NONCE}\n").as_bytes());
        assert!(!ok, "{out}");
        assert!(!out.contains("__LLMIDE_START__=busy"), "a reused pid must not block START: {out}");
        assert!(out.contains("__LLMIDE_START__=version-mismatch"), "{out}");
        assert!(!lock.exists(), "the reclaimed lock is released");
        let _ = std::fs::remove_dir_all(&base);

        let base = unique_dir("lock-same-start");
        let home = base.join("home");
        let lock = lock_dir_of(&home);
        std::fs::create_dir_all(&lock).expect("lock");
        std::fs::write(lock.join("pid"), format!("{}\n{}\n", std::process::id(), own_start_time())).expect("pid");
        let (ok, out) = run_sh(START, &home, format!("1.0.0 {VALID_NONCE}\n").as_bytes());
        assert!(!ok, "{out}");
        assert!(out.contains("__LLMIDE_START__=busy"), "a live holder with its own start time is busy: {out}");
        assert!(lock.is_dir(), "a losing START must not remove the winner's lock");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The holder file a script writes: the pid on line 1 and, where /proc exists, the start time on line 2.
    #[cfg(unix)]
    #[test]
    fn the_holder_file_has_the_pid_and_where_proc_exists_the_start_time() {
        const HARNESS: &str = concat!(
            "set -eu\nROOT=\"$HOME/.llmide-server\"\nmkdir -p \"$ROOT\"\n",
            sh_state_helpers!(),
            sh_start_lock!(),
            "take_start_lock\nhold_start_lock\ncat \"$LOCK/pid\"\nrelease_start_lock\n",
        );
        let home = unique_dir("holder-file").join("home");
        let (ok, out) = run_sh(HARNESS, &home, b"");
        assert!(ok, "{out}");
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 2, "pid and start time: {out:?}");
        assert!(!lines[0].is_empty() && lines[0].bytes().all(|b| b.is_ascii_digit()), "{out:?}");
        if cfg!(target_os = "linux") {
            assert!(!lines[1].is_empty() && lines[1].bytes().all(|b| b.is_ascii_digit()), "{out:?}");
        } else {
            assert!(lines[1].is_empty(), "no /proc, no start time: {out:?}");
        }
        assert!(!lock_dir_of(&home).exists(), "the harness released its lock");
    }

    /// What one harness run of the shared lock fragment printed, in `home`.
    #[cfg(unix)]
    fn run_lock_harness(tag: &str, body: &str) -> (std::path::PathBuf, String) {
        let script = format!(
            "set -eu\nROOT=\"$HOME/.llmide-server\"\nmkdir -p \"$ROOT\"\n{}{}{body}",
            sh_state_helpers!(),
            sh_start_lock!()
        );
        let home = unique_dir(tag).join("home");
        let (ok, out) = run_sh(&script, &home, b"");
        assert!(ok, "{out}");
        (home, out)
    }

    #[cfg(unix)]
    #[test]
    fn a_release_never_removes_a_lock_that_names_another_script() {
        // The folder at the lock path was replaced while this script ran (a reclaim by rename, then a new taker).
        let (home, _) = run_lock_harness(
            "release-other",
            "take_start_lock\nhold_start_lock\nprintf '%s\\n' 1 > \"$LOCK/pid\"\nrelease_start_lock\n",
        );
        assert!(lock_dir_of(&home).is_dir(), "another script's lock was removed");
    }

    #[cfg(unix)]
    #[test]
    fn an_exit_between_taking_the_lock_and_naming_its_holder_leaves_no_lock() {
        // No holder file yet: the script that made the folder still removes it on its way out.
        let (home, _) = run_lock_harness("release-unnamed", "trap release_start_lock EXIT\ntake_start_lock\nexit 0\n");
        assert!(!lock_dir_of(&home).exists(), "a lock with no holder was left behind");
    }

    #[cfg(unix)]
    #[test]
    fn rollback_and_uninstall_on_a_server_with_nothing_installed_make_no_folder() {
        for (script, expected) in [(ROLLBACK, "__LLMIDE_ROLLBACK__=none"), (UNINSTALL, "__LLMIDE_UNINSTALL__=ok")] {
            let home = unique_dir("no-root").join("home");
            let (ok, out) = run_sh(script, &home, b"");
            assert!(ok, "{out}");
            assert!(out.contains(expected), "{out}");
            assert!(!home.join(".llmide-server").exists(), "a folder was made on a server with nothing installed");
        }
        let (_, out) = run_sh(UNINSTALL, &unique_dir("no-root-stop").join("home"), b"");
        assert_eq!(parse_stop(&out).expect("stop"), "not_running");
        parse_uninstall(&out).expect("uninstall");
    }

    #[cfg(unix)]
    #[test]
    fn start_health_probe_refuses_a_core_that_answers_another_nonce() {
        let _guard = LINUX_CORE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(home) = live_home("wrong-nonce") else {
            eprintln!("skipped: no node on PATH to borrow");
            return;
        };
        let _cleanup = CoreCleanup(home.parent().expect("base").to_path_buf());
        std::fs::write(home.join("answer-nonce"), "not-the-nonce-0000000000").expect("answer");
        ensure_setsid(&home);
        let (ok, out) = run_sh(START, &home, &start_stdin("1.0.0", VALID_NONCE, false, b"{}\n"));
        assert!(!ok, "{out}");
        assert!(out.contains("__LLMIDE_START__=timeout"), "{out}");
        assert_eq!(out.matches("__LLMIDE_START__=").count(), 1, "one result marker: {out}");
        assert!(!home.join(".llmide-server/state.json").exists(), "a refused core is not recorded");
        assert!(!lock_dir_of(&home).exists(), "the lock is released");
        let pid = std::fs::read_to_string(home.join("core-pid")).expect("the core ran");
        assert!(!process_alive(pid.trim()), "the refused core must be stopped");
    }

    #[cfg(unix)]
    #[test]
    fn a_start_cut_off_during_the_health_wait_keeps_its_core_and_its_state() {
        let _guard = LINUX_CORE_TESTS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(home) = live_home("cut-off") else {
            eprintln!("skipped: no node on PATH to borrow");
            return;
        };
        let _cleanup = CoreCleanup(home.parent().expect("base").to_path_buf());
        // The core never answers with the nonce, so START is still in its health wait when it is signalled.
        std::fs::write(home.join("answer-nonce"), "not-the-nonce-0000000000").expect("answer");
        ensure_setsid(&home);
        let state_path = home.join(".llmide-server/state.json");
        let mut child = spawn_sh(START, &home, &start_stdin("1.0.0", VALID_NONCE, false, b"{}\n"), &[]);
        assert!(wait_until(|| state_path.exists()), "state.json is written before the health wait");
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &child.id().to_string()])
            .status();
        let status = child.wait().expect("wait for START");
        assert!(!status.success());
        let raw = std::fs::read_to_string(&state_path).expect("state.json survives the cut-off");
        let state = parse_core_state(&format!("__LLMIDE_STATE__={}", raw.trim())).expect("state parses");
        let pid = state.pid.expect("pid").to_string();
        assert!(process_alive(&pid), "the core was started, so state.json must describe a live core");
        assert!(!lock_dir_of(&home).exists(), "the lock is released when START is cut off");
    }

    #[cfg(unix)]
    #[test]
    fn install_keeps_only_the_new_release_and_the_previous_one() {
        let base = unique_dir("prune");
        let home = base.join("home");
        std::fs::create_dir_all(&home).expect("home");
        let root = home.join(".llmide-server");
        // A directory whose name is not a release name is never touched.
        std::fs::create_dir_all(root.join("releases/.keep-me")).expect("keep");
        for version in ["1.0.0", "2.0.0", "3.0.0"] {
            let bundle = make_bundle(&base, version);
            let (ok, out) = run_sh(INSTALL, &home, &install_stdin(version, &sha_hex(&bundle), &bundle));
            assert!(ok, "install {version}: {out}");
            assert!(out.contains("__LLMIDE_INSTALL__=ok"), "{out}");
        }
        let mut names: Vec<String> = std::fs::read_dir(root.join("releases"))
            .expect("releases")
            .map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, vec![".keep-me".to_string(), "2.0.0".to_string(), "3.0.0".to_string()]);
        assert_eq!(
            std::fs::read_link(root.join("current")).expect("current link"),
            root.join("releases/3.0.0")
        );
        assert!(root.join("data").is_dir(), "the data folder is never pruned");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn parse_install_failure_names_each_failure_kind() {
        assert_eq!(parse_install_failure("__LLMIDE_INSTALL__=ok\n"), None);
        for kind in ["checksum", "unpack", "layout", "disk", "invalid", "busy"] {
            assert_eq!(parse_install_failure(&format!("__LLMIDE_INSTALL__={kind}\n")), Some(kind));
        }
        assert_eq!(parse_install_failure("__LLMIDE_INSTALL__=failed\n"), Some("failed"));
        assert_eq!(parse_install_failure("__LLMIDE_INSTALL__=something-new\n"), Some("failed"));
        assert_eq!(parse_install_failure("banner only\n"), Some("failed"));
    }

    #[test]
    fn parse_glibc_reads_a_version_or_nothing() {
        assert_eq!(parse_glibc("noise\n__LLMIDE_GLIBC__=2.31\n").as_deref(), Some("2.31"));
        assert_eq!(parse_glibc("__LLMIDE_GLIBC__=\n"), None, "musl and no-getconf servers print an empty value");
        assert_eq!(parse_glibc("no marker here\n"), None);
        assert_eq!(parse_glibc("__LLMIDE_GLIBC__=2.31 extra\n"), None);
        assert_eq!(parse_glibc("x __LLMIDE_GLIBC__=2.31\n"), None, "a marker must start its line");
    }

    #[test]
    fn probe_asks_for_the_glibc_version() {
        assert!(PROBE.contains("getconf GNU_LIBC_VERSION"));
        assert!(PROBE.contains("printf '__LLMIDE_GLIBC__=%s\\n'"));
    }

    #[cfg(unix)]
    #[test]
    fn probe_reports_glibc_only_as_a_version() {
        let base = unique_dir("glibc");
        let home = base.join("home");
        std::fs::create_dir_all(&home).expect("home");
        let (ok, out) = run_sh(PROBE, &home, b"");
        assert!(ok, "{out}");
        let glibc = parse_glibc(&out);
        if let Some(version) = glibc {
            assert!(version.bytes().all(|b| b.is_ascii_digit() || b == b'.'), "{version}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn start_passes_the_core_only_names_that_core_env_allows() {
        let start_at = START.find("for NAME in ").expect("START has the allow-list loop");
        let rest = &START[start_at + "for NAME in ".len()..];
        let names: Vec<&str> = rest[..rest.find(';').expect("list ends")].split_whitespace().collect();
        assert!(names.len() >= 20, "the allow-list shrank: {names:?}");
        for required in ["TMPDIR", "LANG", "HTTPS_PROXY", "SSL_CERT_FILE", "LC_CTYPE"] {
            assert!(names.contains(&required), "{required} is missing from the allow-list");
        }
        for name in names {
            assert!(
                !scrub(&[(name.to_string(), "1".to_string())], Os::Linux).is_empty(),
                "START passes {name}, which core_env does not allow on Linux"
            );
        }
        // The login environment is not an allow-list: none of these names may be passed.
        for denied in ["ANTHROPIC_API_KEY", "SECRET_THING", "NODE_OPTIONS", "PATH", "LLMIDE_FEATURES"] {
            assert!(!START[start_at..].split(';').next().unwrap_or("").contains(&format!(" {denied} ")));
        }
    }

    #[test]
    fn no_script_assigns_a_name_that_zsh_or_bash_treat_as_special() {
        // Assigning these in a script breaks it under a zsh login shell: LINES and COLUMNS are special
        // parameters, status and path are special in zsh, and the rest are shell parameters too.
        const SPECIAL: &[&str] = &[
            "LINES", "COLUMNS", "RANDOM", "SECONDS", "LINENO", "OPTIND", "OPTARG", "UID", "EUID", "PPID",
            "USERNAME", "HOST", "TTY", "ERRNO", "FUNCNAME", "GROUPS", "status", "path", "options", "argv",
            "prompt", "commands", "functions", "history", "signals", "aliases", "dirstack", "pipestatus",
            "parameters", "reply", "match", "watch", "fpath", "cdpath", "mailpath", "manpath",
        ];
        const BINDING_WORDS: &[&str] = &["for", "read", "-r", "export", "local", "readonly"];
        let mut hits = Vec::new();
        for (script_name, script) in all_scripts() {
            for line in script.lines() {
                if line.trim_start().starts_with('#') {
                    continue;
                }
                let words: Vec<&str> = line.split_whitespace().collect();
                for (index, raw) in words.iter().enumerate() {
                    let word = raw.trim_start_matches(['"', '\'']);
                    let name = word.split('=').next().unwrap_or("");
                    let assigns = word.contains('=') && SPECIAL.contains(&name);
                    let binds = !word.contains('=')
                        && SPECIAL.contains(&word)
                        && index > 0
                        && BINDING_WORDS.contains(&words[index - 1]);
                    if assigns || binds {
                        hits.push(format!("{script_name}: {}", line.trim()));
                    }
                }
            }
        }
        assert!(hits.is_empty(), "special names assigned:\n{}", hits.join("\n"));
    }

    #[test]
    fn parse_current_sha_takes_only_64_lowercase_hex() {
        let good = "a".repeat(64);
        assert_eq!(parse_current_sha(&format!("__LLMIDE_CURRENT_SHA__={good}\n")), Some(good.clone()));
        assert_eq!(parse_current_sha("__LLMIDE_CURRENT_SHA__=\n"), None, "an empty value means no record");
        assert_eq!(parse_current_sha("noise\n"), None);
        assert_eq!(parse_current_sha(&format!("__LLMIDE_CURRENT_SHA__={}\n", "A".repeat(64))), None);
        assert_eq!(parse_current_sha(&format!("__LLMIDE_CURRENT_SHA__={}\n", "a".repeat(63))), None);
    }

    #[test]
    fn probe_output_carries_the_current_sha_and_glibc() {
        let sha = "b".repeat(64);
        let out = format!("{PROBE_OUTPUT}__LLMIDE_CURRENT_SHA__={sha}\n__LLMIDE_GLIBC__=2.31\n");
        let probe = parse_probe(&out).expect("probe parses");
        assert_eq!(probe.current_sha.as_deref(), Some(sha.as_str()));
        assert_eq!(probe.glibc.as_deref(), Some("2.31"));
        let bare = parse_probe(PROBE_OUTPUT).expect("probe parses");
        assert_eq!(bare.current_sha, None, "an older server prints no sha line");
        assert_eq!(bare.glibc, None);
    }

    #[test]
    fn glibc_below_the_standard_compares_each_dotted_part_as_a_number() {
        assert!(glibc_is_below_standard("2.31"));
        assert!(glibc_is_below_standard("2.9"), "2.9 is older than 2.34; a text compare would say otherwise");
        assert!(glibc_is_below_standard("1.99"));
        assert!(!glibc_is_below_standard("2.34"));
        assert!(!glibc_is_below_standard("2.35"));
        assert!(!glibc_is_below_standard("3.0"));
        assert!(!glibc_is_below_standard("2.34.1"));
        assert!(!glibc_is_below_standard(""), "an unknown version proceeds");
        assert!(!glibc_is_below_standard("2..3"), "a malformed version proceeds");
    }

    #[test]
    fn probe_prints_the_release_sha_line() {
        assert!(PROBE.contains("__LLMIDE_CURRENT_SHA__=%s"));
        assert!(PROBE.contains("current/BUNDLE_SHA256"));
    }

    #[cfg(unix)]
    #[test]
    fn probe_without_a_release_prints_an_empty_sha() {
        let base = unique_dir("probe-no-sha");
        let home = base.join("home");
        std::fs::create_dir_all(&home).expect("home");
        let (ok, out) = run_sh(PROBE, &home, b"");
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_CURRENT_SHA__=\n"), "{out}");
        assert_eq!(parse_current_sha(&out), None);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    fn hidden_entries(dir: &std::path::Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .expect("releases dir")
            .map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with('.'))
            .collect()
    }

    #[cfg(unix)]
    #[test]
    fn install_records_the_bundle_sha_beside_the_release() {
        let base = unique_dir("sha-file");
        let home = base.join("home");
        std::fs::create_dir_all(&home).expect("home");
        let root = home.join(".llmide-server");
        let bundle = make_bundle(&base, "4.0.0");
        let sha = sha_hex(&bundle);
        let (ok, out) = run_sh(INSTALL, &home, &install_stdin("4.0.0", &sha, &bundle));
        assert!(ok, "{out}");
        let record = root.join("releases/4.0.0/BUNDLE_SHA256");
        assert_eq!(std::fs::read_to_string(&record).expect("sha file"), format!("{sha}\n"));
        assert_eq!(mode_of(&record), 0o600);
        let (ok, out) = run_sh(PROBE, &home, b"");
        assert!(ok, "{out}");
        assert_eq!(parse_current_sha(&out), Some(sha));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn install_keeps_a_same_version_release_with_the_same_bundle() {
        let base = unique_dir("keep-same");
        let home = base.join("home");
        std::fs::create_dir_all(&home).expect("home");
        let root = home.join(".llmide-server");
        let bundle = make_bundle_tagged(&base, "5.0.0", "same");
        let stdin = install_stdin("5.0.0", &sha_hex(&bundle), &bundle);
        let (ok, out) = run_sh(INSTALL, &home, &stdin);
        assert!(ok, "{out}");
        let release = root.join("releases/5.0.0");
        std::fs::write(release.join("MARK"), b"kept").expect("mark");
        let (ok, out) = run_sh(INSTALL, &home, &stdin);
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_INSTALL__=ok"), "{out}");
        assert!(release.join("MARK").exists(), "an identical release is kept, not replaced");
        assert!(hidden_entries(&root.join("releases")).is_empty(), "no stage or part folder is left");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn install_replaces_a_same_version_release_with_a_different_bundle() {
        let base = unique_dir("replace-same");
        let home = base.join("home");
        std::fs::create_dir_all(&home).expect("home");
        let root = home.join(".llmide-server");
        let first = make_bundle_tagged(&base, "5.0.0", "first");
        let second = make_bundle_tagged(&base, "5.0.0", "second");
        assert_ne!(sha_hex(&first), sha_hex(&second));
        let (ok, out) = run_sh(INSTALL, &home, &install_stdin("5.0.0", &sha_hex(&first), &first));
        assert!(ok, "{out}");
        let release = root.join("releases/5.0.0");
        std::fs::write(release.join("MARK"), b"old").expect("mark");
        let (ok, out) = run_sh(INSTALL, &home, &install_stdin("5.0.0", &sha_hex(&second), &second));
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_INSTALL__=ok"), "{out}");
        assert!(!release.join("MARK").exists(), "the old release's files are gone");
        let server = std::fs::read_to_string(release.join("core/root/extension/server.mjs")).expect("server");
        assert!(server.contains("second"), "the new bundle's files are in place");
        assert_eq!(
            std::fs::read_to_string(release.join("BUNDLE_SHA256")).expect("sha file"),
            format!("{}\n", sha_hex(&second))
        );
        assert_eq!(std::fs::read_link(root.join("current")).expect("current"), release);
        assert!(hidden_entries(&root.join("releases")).is_empty(), "no stage, part or old folder is left");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_replacement_keeps_the_old_release_whole() {
        let base = unique_dir("replace-fail");
        let home = base.join("home");
        std::fs::create_dir_all(&home).expect("home");
        let root = home.join(".llmide-server");
        let good = make_bundle_tagged(&base, "6.0.0", "good");
        let (ok, out) = run_sh(INSTALL, &home, &install_stdin("6.0.0", &sha_hex(&good), &good));
        assert!(ok, "{out}");
        let release = root.join("releases/6.0.0");
        std::fs::write(release.join("MARK"), b"old").expect("mark");
        // Not a tarball, but its checksum matches the header: the unpack fails before the old release is touched.
        let garbage = b"not a tarball at all".to_vec();
        let (ok, out) = run_sh(INSTALL, &home, &install_stdin("6.0.0", &sha_hex(&garbage), &garbage));
        assert!(!ok);
        assert!(out.contains("__LLMIDE_INSTALL__=unpack"), "{out}");
        assert!(release.join("MARK").exists(), "the old release is still whole");
        assert_eq!(
            std::fs::read_to_string(release.join("BUNDLE_SHA256")).expect("sha file"),
            format!("{}\n", sha_hex(&good))
        );
        assert!(hidden_entries(&root.join("releases")).is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }

    // ---- ADD_KEY: the one public line that switches a password login to a key (unix only) ----

    const ADD_KEY_LINE: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholderKeyBody llmide-desktop";

    #[cfg(unix)]
    fn add_key_home(tag: &str) -> std::path::PathBuf {
        let base = unique_dir(tag);
        let home = base.join("home");
        std::fs::create_dir_all(&home).expect("create home");
        home
    }

    #[cfg(unix)]
    #[test]
    fn add_key_is_idempotent() {
        let home = add_key_home("addkey-idem");
        let stdin = format!("{ADD_KEY_LINE}\n");
        let (ok, out) = run_sh(ADD_KEY, &home, stdin.as_bytes());
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_ADDKEY__=added"), "{out}");
        let (ok, out) = run_sh(ADD_KEY, &home, stdin.as_bytes());
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_ADDKEY__=present"), "{out}");

        let auth = home.join(".ssh").join("authorized_keys");
        assert_eq!(std::fs::read_to_string(&auth).expect("read"), stdin);
        assert_eq!(mode_of(&auth), 0o600);
        assert_eq!(mode_of(&home.join(".ssh")), 0o700);
        let _ = std::fs::remove_dir_all(home.parent().expect("base"));
    }

    #[cfg(unix)]
    #[test]
    fn add_key_rejects_multiline() {
        let home = add_key_home("addkey-reject");
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(&ssh).expect("create .ssh");
        let auth = ssh.join("authorized_keys");
        let before = "ssh-rsa AAAAOLDKEY old-laptop\n";
        std::fs::write(&auth, before).expect("seed");
        let cases = [
            format!("{ADD_KEY_LINE}\n{ADD_KEY_LINE}\n"),
            format!("{ADD_KEY_LINE}\nssh-ed25519 AAAAsecond second\n"),
            "ssh-rsa AAAAB3NzaC1yc2E llmide-desktop\n".to_string(),
            format!("command=\"echo x\" {ADD_KEY_LINE}\n"),
            "ssh-ed25519 AAAAC3NzaC1 my key\n".to_string(),
            "ssh-ed25519 AAAAC3NzaC1 comment\textra\n".to_string(),
            "ssh-ed25519 AAAAC3NzaC1 bad$comment\n".to_string(),
        ];
        for stdin in cases {
            let (ok, out) = run_sh(ADD_KEY, &home, stdin.as_bytes());
            assert!(!ok, "accepted {stdin:?}: {out}");
            assert!(out.contains("__LLMIDE_ADDKEY__=invalid"), "{stdin:?}: {out}");
            assert_eq!(std::fs::read_to_string(&auth).expect("read"), before, "{stdin:?} changed the file");
        }
        let _ = std::fs::remove_dir_all(home.parent().expect("base"));
    }

    #[cfg(unix)]
    #[test]
    fn add_key_keeps_existing_lines() {
        let home = add_key_home("addkey-keep");
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(&ssh).expect("create .ssh");
        let auth = ssh.join("authorized_keys");
        // No trailing newline: the new key must start on its own line.
        std::fs::write(&auth, "ssh-rsa AAAAOLDKEY old-laptop").expect("seed");
        let stdin = format!("{ADD_KEY_LINE}\n");
        let (ok, out) = run_sh(ADD_KEY, &home, stdin.as_bytes());
        assert!(ok, "{out}");
        assert!(out.contains("__LLMIDE_ADDKEY__=added"), "{out}");
        assert_eq!(
            std::fs::read_to_string(&auth).expect("read"),
            format!("ssh-rsa AAAAOLDKEY old-laptop\n{ADD_KEY_LINE}\n")
        );
        let _ = std::fs::remove_dir_all(home.parent().expect("base"));
    }

    #[test]
    fn parse_add_key_maps_results() {
        assert_eq!(parse_add_key("__LLMIDE_ADDKEY__=added\n").expect("added"), "added");
        assert_eq!(parse_add_key("banner\n__LLMIDE_ADDKEY__=present\n").expect("present"), "present");
        let invalid = parse_add_key("__LLMIDE_ADDKEY__=invalid\n").unwrap_err();
        assert_eq!(invalid.code, "SSH_KEY_INVALID");
        assert_eq!(invalid.message, "The new key was not accepted.");
        for out in ["__LLMIDE_ADDKEY__=failed\n", "", "noise __LLMIDE_ADDKEY__=added\n"] {
            let err = parse_add_key(out).unwrap_err();
            assert_eq!(err.code, "SSH_KEY_INSTALL_FAILED", "{out:?}");
            assert_eq!(err.message, "The key could not be added on the server.");
        }
    }
}

#[cfg(test)]
mod uninstall_marker_tests {
    use super::*;

    #[test]
    fn uninstall_needs_its_own_ok_marker() {
        assert!(parse_uninstall("__LLMIDE_STOP__=not_running\n__LLMIDE_UNINSTALL__=ok\n").is_ok());
        // The STOP line alone means the core was stopped and the removal never ran.
        let stop_only = parse_uninstall("__LLMIDE_STOP__=stopped\n").unwrap_err();
        assert_eq!(stop_only.code, "SSH_UNINSTALL_FAILED");
        assert_eq!(stop_only.message, "The server files could not be removed.");
        // A marker must start its line.
        assert!(parse_uninstall("noise __LLMIDE_UNINSTALL__=ok\n").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn terminal_script_starts_the_shell_in_the_folder() {
        // The folder arrives as one line on stdin; the rest of stdin is the shell's own input. `/usr` exists on
        // macOS and Linux, and `pwd` shows where the shell really started.
        use std::io::Write;
        use std::process::{Command, Stdio};
        let mut child = Command::new("/bin/sh")
            .args(["-c", TERMINAL])
            .env("SHELL", "/bin/sh")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("sh starts");
        child.stdin.take().expect("stdin").write_all(b"/usr\npwd\nexit\n").expect("stdin written");
        let out = child.wait_with_output().expect("sh finishes");
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.lines().any(|l| l == "/usr"), "the shell did not start in the folder: {stdout}");
    }

    #[test]
    fn terminal_script_is_one_constant_line_group() {
        assert!(TERMINAL.contains("IFS= read -r LLMIDE_DIR"));
        assert!(TERMINAL.contains("cd -- \"$LLMIDE_DIR\""));
        assert!(!TERMINAL.contains('\n'), "one line: the folder is read by the script, never spliced in");
    }
}
