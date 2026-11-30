# Installing LLM-IDE from a DMG

No clone, no build, no dependencies — for testers who just want the app running.

## Install (macOS)

1. Get `LLM-IDE-<version>-arm64.dmg` from the maintainer. It runs on Apple silicon Macs
   (M1 or later; `uname -m` prints `arm64`). On an Intel Mac, ask the maintainer to build from
   source instead.
2. Open the `.dmg` and drag **LLM-IDE** onto **Applications**.
3. The app is **not signed or notarized**, so macOS blocks the first launch. Do one of:
   - Run `xattr -dr com.apple.quarantine /Applications/LLM-IDE.app` and open it normally. This also
     clears the flag on the bundled Node, so it is the more reliable route.
   - Or open it once, then go to System Settings > Privacy & Security and click **Open Anyway**.
4. Install the Claude CLI and run `claude login`; the app uses it for AI features.

If the maintainer shared a SHA-256 value, compare it with `shasum -a 256 <file>.dmg`.

## Making a DMG to share (maintainers)

Build it on your own Mac; no CI is involved, and nothing is uploaded to GitLab or GitHub — hand the
file to testers directly (Slack, Drive, AirDrop, whatever channel you already use).

Run these three commands from the repository root, in order: build a fresh SSH server bundle, build the
app and the `.dmg`, then hash the `.dmg` (share that value alongside the file).

```bash
node desktop/scripts/stage-hub-core.mjs
LLMIDE_OMIT_SOURCE_ROOT=1 LLMIDE_ADHOC_SIGN=1 scripts/build-desktop-mac.sh --dmg
shasum -a 256 desktop/src-tauri/target/release/bundle/macos/LLM-IDE-*.dmg
```

- `LLMIDE_OMIT_SOURCE_ROOT=1` keeps your checkout path out of the app you hand out.
- `LLMIDE_ADHOC_SIGN=1` signs ad-hoc instead of with a personal certificate from your keychain.
- The DMG is written next to the app in `desktop/src-tauri/target/release/bundle/macos/` and is
  built for your Mac's chip only.
- `desktop/src-tauri/target/` is gitignored, so the `.dmg` can never end up committed by accident.

Full developer setup (clone, build from source, other platforms): see [README.md](README.md).
