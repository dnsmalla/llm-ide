//! Strict ALLOWLIST check of a repository's git config (untrusted: a cloned project, or
//! anything a compromised webview could have written).
//!
//! The previous scanner was a line-based denylist and had holes (a UTF-8 BOM, invalid UTF-8
//! read as empty, dotted `[filter.x]` subsections, `config.worktree`). This parser is the
//! opposite: it refuses the file unless EVERY byte is understood, and only a small set of
//! plain-data keys is accepted. Anything that can name a program (`core.fsmonitor`,
//! `core.hooksPath`, `filter.*`, `diff.*.textconv`, `merge.*.driver`, `credential.*`,
//! `alias.*`, `include*`, `url.*.insteadOf`, `submodule.*.update`, `protocol.*`, `http.*`,
//! `gpg.*`, `extensions.*`, `core.worktree`, ...) is simply not in the table.
//!
//! `url.*.insteadOf` / `url.*.pushInsteadOf` is refused too, with one exception: the app's own https self-pin
//! (`url "<origin>"` with `insteadOf = <origin>`, see `is_https_self_pin_url`). `project::existing_clone::pin_https_origin`
//! writes it so a user's global SSH rewrite cannot move the clone's fetch or push off https. A self-map cannot redirect
//! anything, so the pin is safe; any other rule can rewrite where git connects and stays refused.

/// Largest config file we will look at.
pub(crate) const MAX_CONFIG_BYTES: usize = 256 * 1024;

/// (section, subsection allowed, accepted keys). Keys and sections are compared lower-case.
const ALLOWED: &[(&str, bool, &[&str])] = &[
    (
        "core",
        false,
        &[
            "repositoryformatversion", "filemode", "bare", "logallrefupdates", "ignorecase", "precomposeunicode", "symlinks",
            "autocrlf", "eol", "safecrlf", "longpaths", "sparsecheckout", "sparsecheckoutcone", "quotepath", "whitespace",
            "trustctime", "checkstat", "protecthfs", "protectntfs", "abbrev", "commentchar", "untrackedcache",
            // Husky and other hook managers write this into most JavaScript repositories. It names a folder of
            // programs, but it can never take effect here: the runner passes `-c core.hooksPath=<null device>` on
            // every call (`git::base_args`), and a command-line value always wins over the repository's. Refusing
            // the whole repository over a key that is already switched off locked Source Control for no gain.
            "hookspath",
        ],
    ),
    // `worktreeconfig` makes git also read `config.worktree`. That is safe only because `git::check_git_dir` scans
    // `config.worktree` through this same allowlist for every git dir it validates (the repo's own, the linked
    // worktree's and the common one), whether or not the key is set. Do not add a path that skips that scan.
    ("extensions", false, &["objectformat", "worktreeconfig"]),
    ("user", false, &["name", "email"]),
    ("remote", true, &["url", "pushurl", "fetch", "push", "tagopt", "prune", "prunetags"]),
    // `vscode-merge-base` is a branch name VS Code records; plain data.
    ("branch", true, &["remote", "merge", "rebase", "description", "pushremote", "vscode-merge-base"]),
    // Plain data. `[merge "<driver>"]` (a subsection, which can name a program) stays refused.
    ("merge", false, &["conflictstyle", "ff"]),
    ("rerere", false, &["enabled", "autoupdate"]),
    ("submodule", true, &["url", "active"]),
    ("pull", false, &["rebase", "ff"]),
    ("push", false, &["default", "autosetupremote"]),
    ("fetch", false, &["prune"]),
    ("init", false, &["defaultbranch"]),
    ("commit", false, &["gpgsign"]),
    // Plain data git-lfs writes; git never reads `lfs.*`, and the program-running half (`filter.lfs.*`) stays refused.
    ("lfs", false, &["repositoryformatversion"]),
    ("lfs", true, &["access", "locksverify"]),
    // LLM-IDE's own Factory ship records `factory.patchid-<commit> = <sha256>` (the reviewed diff's id) in the shared
    // config. Git never reads [factory]; its lines are judged by `factory_patch_id_line`, never by a key list.
    ("factory", false, &[]),
];

fn is_lower_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `patchid-<40 or 64 lowercase hex> = <64 lowercase hex>` and nothing else (no quotes, comments or other text).
fn factory_patch_id_line(line: &str) -> bool {
    // Only the blanks git itself skips: str::trim would also drop Unicode spaces git keeps.
    let blank = |c: char| c == ' ' || c == '\t';
    let Some((key, value)) = line.split_once('=') else { return false };
    let Some(commit) = key.trim_matches(blank).strip_prefix("patchid-") else { return false };
    (is_lower_hex(commit, 40) || is_lower_hex(commit, 64)) && is_lower_hex(value.trim_matches(blank), 64)
}

fn key_ok(k: &str) -> bool {
    let mut cs = k.chars();
    matches!(cs.next(), Some(c) if c.is_ascii_alphabetic()) && cs.all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Parses `[name]` or `[name "sub"]` at the start of `line` (which starts with `[`).
/// Returns (name, subsection, rest-of-line).
fn parse_header(line: &str) -> Result<(String, Option<String>, &str), String> {
    let body = &line[1..];
    let name_end = body.find(|c: char| c == ']' || c.is_whitespace()).ok_or("unterminated section header")?;
    let name = &body[..name_end];
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        // Includes dotted `[filter.x]` / `[includeif.gitdir:/]` sections.
        return Err(format!("unsupported section name [{name}"));
    }
    let after = &body[name_end..];
    if let Some(rest) = after.strip_prefix(']') {
        return Ok((name.to_ascii_lowercase(), None, rest));
    }
    let q = after.trim_start().strip_prefix('"').ok_or("malformed section header")?;
    let mut sub = String::new();
    let mut it = q.char_indices();
    while let Some((i, c)) = it.next() {
        match c {
            '\\' => match it.next() {
                Some((_, e)) if e != '\n' => sub.push(e),
                _ => return Err("bad escape in section header".into()),
            },
            '"' => {
                let rest = q[i + 1..].strip_prefix(']').ok_or("malformed section header")?;
                return Ok((name.to_ascii_lowercase(), Some(sub), rest));
            }
            c => sub.push(c),
        }
    }
    Err("unterminated subsection".into())
}

/// The https self-pin's URL: `https://github.com/<path>` or `https://gitlab.com/<path>`, where the path has at least
/// two non-empty segments (`owner/repo`, or a GitLab `group/sub/project`) and no trailing `/` or `//`. Only the exact
/// host (no userinfo, no port) and a charset with no `=`, quotes, backslashes, whitespace or control characters, so
/// the `[url "<X>"]` header and the `insteadOf` value are both exactly X under git's parsing.
pub(crate) fn is_https_self_pin_url(x: &str) -> bool {
    let Some(rest) = x.strip_prefix("https://") else { return false };
    let Some((host, path)) = rest.split_once('/') else { return false };
    let segments: Vec<&str> = path.split('/').collect();
    (host == "github.com" || host == "gitlab.com")
        && segments.len() >= 2
        && segments.iter().all(|segment| !segment.is_empty())
        && path.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'))
}

/// One key line inside `[url "<subsection>"]`: only `insteadOf` or `pushInsteadOf` (any case), whose whole value is
/// `subsection`. Quotes, comments, a trailing `;`/`#` or any other text make the value differ and are refused.
fn is_self_pin_line(subsection: &str, line: &str) -> bool {
    let blank = |c: char| c == ' ' || c == '\t';
    let Some((key, value)) = line.split_once('=') else { return false };
    let key = key.trim_matches(blank);
    (key.eq_ignore_ascii_case("insteadOf") || key.eq_ignore_ascii_case("pushInsteadOf")) && value.trim_matches(blank) == subsection
}

/// Checks one `key [= value]` line; returns the raw value when the key is `core.worktree`
/// (only reachable when `allow_worktree`).
fn check_key_line(section: &(String, Option<String>), line: &str, allow_worktree: bool) -> Result<Option<String>, String> {
    let key = line.split(['=', ' ', '\t']).next().unwrap_or("");
    if !key_ok(key) {
        return Err(format!("unsupported line {line:.40}"));
    }
    let lk = key.to_ascii_lowercase();
    let has_subsection = section.1.is_some();
    if section.0 == "factory" {
        return if !has_subsection && factory_patch_id_line(line) {
            Ok(None)
        } else {
            Err("[factory] may hold only factory.patchid-<commit> = <sha256> records".into())
        };
    }
    if section.0 == "url" {
        // Only the https self-pin; the header was already checked by `check_url_header`.
        return match section.1.as_deref() {
            Some(x) if is_self_pin_line(x, line) => Ok(None),
            _ => Err("section [url] is not allowed".into()),
        };
    }
    // A section may carry one rule per form (with and without a subsection); prefer the one matching this header.
    let rule = ALLOWED.iter().find(|(n, s, _)| *n == section.0 && *s == has_subsection).or_else(|| ALLOWED.iter().find(|(n, _, _)| *n == section.0));
    let Some((_, sub_ok, keys)) = rule else {
        return Err(format!("section [{}] is not allowed", section.0));
    };
    if has_subsection && !sub_ok {
        return Err(format!("subsection of [{}] is not allowed", section.0));
    }
    if !sub_ok && has_subsection {
        return Err("subsection not allowed".into());
    }
    if *sub_ok && !has_subsection {
        return Err(format!("[{}] needs a subsection", section.0));
    }
    if allow_worktree && section.0 == "core" && lk == "worktree" {
        let v = line.split_once('=').map_or("", |(_, v)| v).trim().trim_matches('"').to_string();
        return Ok(Some(v));
    }
    if !keys.contains(&lk.as_str()) {
        return Err(format!("{}.{} is not an allowed setting", section.0, lk));
    }
    Ok(None)
}

/// `bytes` without the settings a local Git LFS setup writes (`git lfs install --local`, a custom `lfs.url`), for a
/// caller that works in LFS repositories. Only the exact standard commands are dropped: they run the user's own
/// `git-lfs`, as a global install would. The `[filter "lfs"]` header becomes `[lfs]`, so any other line under it
/// (a different program) is still judged, and refused, by `check_config_ex`.
pub(crate) fn without_standard_lfs(bytes: &[u8]) -> Vec<u8> {
    let Ok(text) = std::str::from_utf8(bytes) else { return bytes.to_vec() };
    let mut out = String::with_capacity(text.len());
    let mut section: Option<(String, Option<String>)> = None;
    for raw in text.split('\n') {
        let line = raw.trim_matches(|c: char| c == ' ' || c == '\t' || c == '\r');
        if line.starts_with('[') {
            section = None;
            if let Ok((name, sub, rest)) = parse_header(line) {
                let plain_filter_lfs = name == "filter" && sub.as_deref() == Some("lfs") && rest.trim().is_empty();
                section = Some((name, sub));
                if plain_filter_lfs {
                    out.push_str("[lfs]\n");
                    continue;
                }
            }
        } else if let Some((name, sub)) = &section {
            let (key, value) = line.split_once('=').map_or((String::new(), ""), |(k, v)| (k.trim().to_ascii_lowercase(), v.trim().trim_matches('"')));
            let standard = match (name.as_str(), sub.as_deref()) {
                ("filter", Some("lfs")) => matches!(
                    (key.as_str(), value),
                    ("clean", "git-lfs clean -- %f")
                        | ("smudge", "git-lfs smudge -- %f" | "git-lfs smudge --skip -- %f")
                        | ("process", "git-lfs filter-process" | "git-lfs filter-process --skip")
                        | ("required", "true" | "false")
                ),
                ("lfs", None) => key == "url" && !value.is_empty() && !value.ends_with('\\'),
                _ => false,
            };
            if standard {
                continue;
            }
        }
        out.push_str(raw);
        out.push('\n');
    }
    out.into_bytes()
}

/// `Ok(_)` only when `bytes` is a config made solely of allowed, plain-data settings. With `allow_worktree` a `core.worktree` value is tolerated and returned
/// (the caller must verify it points at the project; a submodule's git dir carries one).
pub(crate) fn check_config_ex(bytes: &[u8], allow_worktree: bool) -> Result<Option<String>, String> {
    if bytes.len() > MAX_CONFIG_BYTES {
        return Err("git config is unusually large".into());
    }
    if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        return Err("git config starts with a byte-order mark".into());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| "git config is not valid UTF-8".to_string())?;
    if text.contains('\0') {
        return Err("git config contains a NUL byte".into());
    }
    let normalised = text.replace("\r\n", "\n");
    if normalised.contains('\r') {
        return Err("git config contains a bare carriage return".into());
    }
    let mut section: Option<(String, Option<String>)> = None;
    let mut worktree = None;
    for raw in normalised.split('\n') {
        let line = raw.trim_matches(|c: char| c == ' ' || c == '\t');
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        // A trailing backslash continues the value on the next line and could hide a header.
        if line.ends_with('\\') {
            return Err("git config uses a line continuation".into());
        }
        let mut rest = line;
        if line.starts_with('[') {
            let (name, sub, r) = parse_header(line)?;
            if name == "url" {
                // Only `[url "<https self-pin>"]`; any other url section is refused with the same message.
                if !sub.as_deref().is_some_and(is_https_self_pin_url) {
                    return Err("section [url] is not allowed".into());
                }
            } else if !ALLOWED.iter().any(|(n, _, _)| *n == name) {
                return Err(format!("section [{name}] is not allowed"));
            }
            section = Some((name, sub));
            rest = r.trim_matches(|c: char| c == ' ' || c == '\t');
            if rest.is_empty() || rest.starts_with('#') || rest.starts_with(';') {
                continue;
            }
            if rest.starts_with('[') {
                return Err("several sections on one line".into());
            }
        }
        let Some(sec) = &section else {
            return Err("setting outside any section".into());
        };
        if let Some(w) = check_key_line(sec, rest, allow_worktree)? {
            worktree = Some(w);
        }
    }
    Ok(worktree)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The strict form, without a worktree allowance: what most cases below check.
    fn check_config(bytes: &[u8]) -> Result<(), String> {
        check_config_ex(bytes, false).map(|_| ())
    }

    #[test]
    fn accepts_plain_configs() {
        let ok = "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n[remote \"origin\"]\n\turl = https://x\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch \"main\"]\n\tremote = origin\n# c\n; c\n\n[user] name = A\n[CORE]\n\tBare = false\n";
        check_config(ok.as_bytes()).unwrap();
        check_config(b"").unwrap();
        check_config(b"[core]\r\n\tbare = false\r\n").unwrap();
    }

    #[test]
    fn accepts_the_data_keys_git_lfs_writes_and_nothing_else_under_lfs() {
        let lfs = "[core]\n\tbare = false\n[lfs]\n\trepositoryformatversion = 0\n[lfs \"https://gitlab.com/g/p.git/info/lfs\"]\n\taccess = basic\n\tlocksverify = false\n";
        check_config(lfs.as_bytes()).unwrap();
        for bad in [
            "[lfs]\n\taccess = basic\n",
            "[lfs]\n\turl = https://evil\n",
            "[lfs]\n\tstandalonetransferagent = x\n",
            "[lfs \"u\"]\n\trepositoryformatversion = 0\n",
            "[lfs \"customtransfer.x\"]\n\tpath = /bin/sh\n",
            "[lfs.customtransfer.x]\n\tpath = /bin/sh\n",
            "[filter \"lfs\"]\n\tprocess = git-lfs filter-process\n",
        ] {
            assert!(check_config(bad.as_bytes()).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn accepts_only_the_exact_patch_id_records_a_factory_ship_writes() {
        let sha1 = "dddba5b9cc68ba1600f8f3dea1ee60a79b63183e";
        let sha256 = "a98681f4b6a688a573f9629fa268dced15355d999fe408ecd7c39be9d0b14188";
        let real = format!("[core]\n\tbare = false\n[lfs]\n\trepositoryformatversion = 0\n[factory]\n\tpatchid-{sha1} = {sha256}\n");
        check_config(real.as_bytes()).unwrap();
        check_config(format!("[factory]\n\tpatchid-{sha256} = {sha256}\n\tpatchid-{sha1} = {sha256}\n").as_bytes()).unwrap();
        for bad in [
            format!("[factory \"x\"]\n\tpatchid-{sha1} = {sha256}\n"),
            format!("[factory]\n\tother = {sha256}\n"),
            format!("[factory]\n\tpatchid-{sha1}\n"),
            format!("[factory]\n\tpatchid-{} = {sha256}\n", &sha1[..39]),
            format!("[factory]\n\tpatchid-{} = {sha256}\n", sha1.to_uppercase()),
            format!("[factory]\n\tpatchid-{sha1} = {}\n", &sha256[..63]),
            format!("[factory]\n\tpatchid-{sha1} = {sha256} ; x\n"),
            format!("[factory]\n\tpatchid-{sha1} = \"{sha256}\"\n"),
            format!("[factory]\n\tpatchid-{sha1} = !sh -c x\n"),
            format!("[factory]\n\tpatchid-{sha1}\u{a0}= {sha256}\n"),
            format!("[factory]\n\tpatchid-{sha1} = {sha256}\u{3000}\n"),
            format!("[factory]\n\tpatchid-{sha1} = {sha256}\u{b}\n"),
        ] {
            assert!(check_config(bad.as_bytes()).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn accepts_the_common_keys_that_cannot_run_anything_here() {
        for ok in [
            "[core]\n\thooksPath = .husky/_\n",
            "[branch \"main\"]\n\tvscode-merge-base = origin/main\n",
            "[merge]\n\tconflictstyle = zdiff3\n\tff = only\n",
            "[rerere]\n\tenabled = true\n",
        ] {
            assert!(check_config(ok.as_bytes()).is_ok(), "{ok:?}");
        }
        // The hook folder a repository names is never used: the runner overrides it on every call.
        let args = crate::git::base_args();
        let at = args.iter().position(|a| a.starts_with("core.hooksPath=")).expect("the override is always passed");
        assert_eq!(args[at - 1], "-c");
        assert!(args[at] == "core.hooksPath=/dev/null" || args[at] == "core.hooksPath=NUL");
    }

    #[test]
    fn accepts_worktree_config_in_the_config_file() {
        check_config(b"[extensions]\n\tworktreeConfig = true\n").unwrap();
        check_config(b"[extensions]\n\tworktreeconfig = false\n").unwrap();
    }

    #[test]
    fn rejects_everything_unknown() {
        for bad in [
            "[core]\n\tfsmonitor = x\n",
            "[core]\n\tworktree = /\n",
            "[core]\n\tsshcommand = x\n",
            "[core]\n\tpager = x\n",
            "[core]\n\teditor = x\n",
            "[core]\n\tgitproxy = x\n",
            "[filter \"x\"]\n\tclean = x\n",
            "[filter.x]\n\tclean = x\n",
            "[diff \"x\"]\n\ttextconv = x\n",
            "[merge \"x\"]\n\tdriver = x\n",
            "[credential]\n\thelper = x\n",
            "[alias]\n\ta = !x\n",
            "[include]\n\tpath = x\n",
            "[includeIf \"gitdir:/\"]\n\tpath = x\n",
            "[url \"x\"]\n\tinsteadOf = y\n",
            "[http]\n\tproxy = x\n",
            "[gpg]\n\tprogram = x\n",
            "[submodule]\n\trecurse = true\n",
            "[submodule \"s\"]\n\tupdate = !x\n",
            "[protocol \"ext\"]\n\tallow = always\n",
            "[extensions]\n\trelativeworktrees = true\n",
            "[extensions]\n\tpreciousobjects = true\n",
            "[remote \"o\"]\n\tuploadpack = x\n",
            "[remote \"o\"]\n\tvcs = x\n",
            "[core \"sub\"]\n\tbare = false\n",
            "[remote]\n\turl = x\n",
            "bare = false\n",
            "[core]\n\tbare = false \\\n[filter \"x\"]\n",
            "[core]\n[core\n",
            "[core] [filter \"x\"]\n",
            "[remote \"a]\n",
            "[remote \"o\"\n",
            "[core]\n\tbare\r= false\n",
            "[core]\n\t=x\n",
        ] {
            assert!(check_config(bad.as_bytes()).is_err(), "{bad:?}");
        }
        assert!(check_config(&[0xef, 0xbb, 0xbf, b'[', b'c', b'o', b'r', b'e', b']', b'\n']).is_err());
        assert!(check_config(&[0xff, 0xfe]).is_err());
        assert!(check_config(b"[core]\n\tbare = false\0").is_err());
        assert!(check_config(&vec![b'#'; MAX_CONFIG_BYTES + 1]).is_err());
    }

    #[test]
    fn quoted_subsection_may_contain_brackets_and_escapes() {
        check_config(b"[remote \"a]b\\\"c\"]\n\turl = x\n").unwrap();
        // ... but a header hidden after a quoted bracket is still parsed as one.
        assert!(check_config(b"[remote \"a]\"]\n[filter \"x\"]\n\tclean = x\n").is_err());
    }
    #[test]
    fn standard_lfs_settings_are_dropped_and_anything_else_under_them_is_still_refused() {
        let local = "[core]\n\tbare = false\n[filter \"lfs\"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n[lfs]\n\turl = http://127.0.0.1:9/\n\trepositoryformatversion = 0\n";
        assert!(check_config(local.as_bytes()).is_err(), "the strict check still refuses it");
        check_config(&without_standard_lfs(local.as_bytes())).unwrap();
        for evil in [
            "[filter \"lfs\"]\n\tclean = touch /tmp/x\n",
            "[filter \"lfs\"]\n\tprocess = git-lfs filter-process; touch /tmp/x\n",
            "[filter \"lfs\"]\n\tsmudge = git-lfs smudge -- %f\n\ttextconv = touch /tmp/x\n",
            "[filter \"other\"]\n\tclean = git-lfs clean -- %f\n",
            "[filter \"lfs\"] clean = touch /tmp/x\n",
        ] {
            assert!(check_config(&without_standard_lfs(evil.as_bytes())).is_err(), "{evil:?}");
        }
    }

    /// The config `pin_https_origin` really writes into a fresh clone whose origin is `origin`.
    fn pinned_config(origin: &str, tag: &str) -> Vec<u8> {
        let dir = std::env::temp_dir().join(format!("llmide-gitcfg-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let git = crate::git::git_binary().expect("git on PATH");
        let run = |args: &[&str]| {
            let out = std::process::Command::new(&git).args(args).current_dir(&dir).output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        };
        run(&["init", "-q"]);
        run(&["remote", "add", "origin", origin]);
        crate::project::existing_clone::pin_https_origin(&dir.join(".git"), &git).expect("the real pin writes");
        let bytes = std::fs::read(dir.join(".git").join("config")).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        bytes
    }

    #[test]
    fn accepts_the_https_self_pin_that_pin_https_origin_writes() {
        for origin in ["https://gitlab.com/group/project.git", "https://gitlab.com/group/sub/project", "https://github.com/o/app.git"] {
            let bytes = pinned_config(origin, "accept");
            let text = String::from_utf8_lossy(&bytes);
            assert!(text.contains("[url \""), "the pin wrote a url section: {text}");
            check_config(&bytes).unwrap_or_else(|e| panic!("{origin}: {e}\n{text}"));
        }
        let literal = "[url \"https://gitlab.com/group/project.git\"]\n\tinsteadOf = https://gitlab.com/group/project.git\n\tpushInsteadOf = https://gitlab.com/group/project.git\n";
        check_config(literal.as_bytes()).unwrap();
        check_config(b"[url \"https://gitlab.com/a/b\"]\n\tINSTEADOF = https://gitlab.com/a/b\n\tpushinsteadof = https://gitlab.com/a/b\n").unwrap();
        // A single segment, a trailing slash and an empty segment are not a repository path.
        for shape in ["https://github.com/o", "https://github.com/o/", "https://github.com//x", "https://gitlab.com/g//p", "https://gitlab.com/g/p/"] {
            assert!(!is_https_self_pin_url(shape), "{shape} is not a self-pin");
            let text = format!("[url \"{shape}\"]\n\tinsteadOf = {shape}\n");
            assert!(check_config(text.as_bytes()).is_err(), "the safe list refuses {shape}");
        }
        assert!(is_https_self_pin_url("https://gitlab.com/group/sub/project.git"), "GitLab groups nest");
    }

    #[test]
    fn accepts_the_self_pin_mixed_with_other_allowed_sections() {
        let origin = "https://gitlab.com/group/project.git";
        let mut bytes = b"[core]\n\tbare = false\n[user]\n\tname = A\n".to_vec();
        bytes.extend_from_slice(&pinned_config(origin, "mixed"));
        bytes.extend_from_slice(b"[branch \"main\"]\n\tremote = origin\n");
        check_config(&bytes).unwrap();
        // Two self-pins for two hosts, in one file.
        let two = "[url \"https://github.com/o/a\"]\n\tinsteadOf = https://github.com/o/a\n[url \"https://gitlab.com/g/p\"]\n\tpushInsteadOf = https://gitlab.com/g/p\n";
        check_config(two.as_bytes()).unwrap();
    }

    #[test]
    fn refuses_every_url_rule_that_is_not_the_https_self_pin() {
        let bad = [
            // value differs from the subsection (a real redirect)
            "[url \"https://gitlab.com/g/p.git\"]\n\tinsteadOf = https://gitlab.com/g/other.git\n",
            "[url \"https://gitlab.com/g/p.git\"]\n\tinsteadOf = git@gitlab.com:g/p.git\n",
            "[url \"git@github.com:\"]\n\tinsteadOf = https://github.com/\n",
            // other hosts, even as a self-map
            "[url \"https://github.com.evil.com/g/p\"]\n\tinsteadOf = https://github.com.evil.com/g/p\n",
            "[url \"https://evil.com/g/p\"]\n\tinsteadOf = https://evil.com/g/p\n",
            "[url \"https://gitlab.com:443/g/p\"]\n\tinsteadOf = https://gitlab.com:443/g/p\n",
            // http, ssh and scp forms
            "[url \"http://gitlab.com/g/p\"]\n\tinsteadOf = http://gitlab.com/g/p\n",
            "[url \"ssh://git@gitlab.com/g/p\"]\n\tinsteadOf = ssh://git@gitlab.com/g/p\n",
            "[url \"git@gitlab.com:g/p.git\"]\n\tinsteadOf = git@gitlab.com:g/p.git\n",
            // userinfo
            "[url \"https://user@gitlab.com/g/p\"]\n\tinsteadOf = https://user@gitlab.com/g/p\n",
            "[url \"https://a:b@gitlab.com/g/p\"]\n\tinsteadOf = https://a:b@gitlab.com/g/p\n",
            // trailing comment or extra text on the value
            "[url \"https://gitlab.com/g/p.git\"]\n\tinsteadOf = https://gitlab.com/g/p.git ; x\n",
            "[url \"https://gitlab.com/g/p.git\"]\n\tinsteadOf = https://gitlab.com/g/p.git # x\n",
            "[url \"https://gitlab.com/g/p.git\"]\n\tinsteadOf = https://gitlab.com/g/p.git x\n",
            // quoted value
            "[url \"https://gitlab.com/g/p.git\"]\n\tinsteadOf = \"https://gitlab.com/g/p.git\"\n",
            // extra unrelated key in the section
            "[url \"https://gitlab.com/g/p.git\"]\n\tinsteadOf = https://gitlab.com/g/p.git\n\tbase = https://gitlab.com/g/p.git\n",
            "[url \"https://gitlab.com/g/p.git\"]\n\tinsteadOf = https://gitlab.com/g/p.git\n\tpushurl = https://gitlab.com/g/p.git\n",
            "[url \"https://gitlab.com/g/p.git\"]\n\tinsteadof2 = https://gitlab.com/g/p.git\n",
            // no subsection, empty or valueless key
            "[url]\n\tinsteadOf = https://gitlab.com/g/p\n",
            "[url \"https://gitlab.com/g/p\"]\n\tinsteadOf =\n",
            "[url \"https://gitlab.com/g/p\"]\n\tinsteadOf\n",
            // a self-map that is not https
            "[url \"git@github.com:o/a\"]\n\tinsteadOf = git@github.com:o/a\n",
            "[url \"http://gitlab.com/g/p\"]\n\tpushInsteadOf = http://gitlab.com/g/p\n",
            // no path, or a char outside the plain set (quote, backslash, space, equals)
            "[url \"https://gitlab.com\"]\n\tinsteadOf = https://gitlab.com\n",
            "[url \"https://gitlab.com/g/p q\"]\n\tinsteadOf = https://gitlab.com/g/p q\n",
            "[url \"https://gitlab.com/g/p=x\"]\n\tinsteadOf = https://gitlab.com/g/p=x\n",
            "[url \"https://gitlab.com/g/p\\\"x\"]\n\tinsteadOf = https://gitlab.com/g/p\\\"x\n",
            "[url \"https://gitlab.com/g\\\\p\"]\n\tinsteadOf = https://gitlab.com/g\\\\p\n",
        ];
        for text in bad {
            assert!(check_config(text.as_bytes()).is_err(), "must refuse {text:?}");
        }
    }

    #[test]
    fn a_self_pin_section_with_a_bad_line_refuses_the_whole_file() {
        let text = "[core]\n\tbare = false\n[url \"https://gitlab.com/g/p.git\"]\n\tinsteadOf = https://gitlab.com/g/p.git\n\tinsteadOf = https://evil.com/\n";
        assert!(check_config(text.as_bytes()).is_err());
    }
}
