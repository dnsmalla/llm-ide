//! Doc Gen output files written into one folder: this computer's chosen folder (the desktop host) or a folder on the
//! SSH server (the helper). One copy of the rules, so both sides refuse the same names, symlinks and stale revisions.
//!
//! A save is a single sanitised filename inside the folder. A new file is created only if nothing has that name, and
//! a revision must name the hash the previous save returned. Neither path follows a symlink, and an error never
//! carries the folder's path, because the webview must not learn where the folder is.

use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::text::prefix_bytes;
use crate::{FsError, R};

/// The largest document a save accepts. It equals the wire's line limit, so the JSON envelope around a document this
/// size can push its line past that limit; the helper then answers `too long` instead of `too_large`.
pub const MAX_BYTES: usize = 64 * 1024 * 1024;

static TMP: AtomicU64 = AtomicU64::new(0);

/// What a save returns. The display name and the hash are all the webview gets back, never the folder's path.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSaved {
    pub name: String,
    pub hash: String,
    pub size: usize,
}

/// A server folder the user picked, checked: its display name and the canonical absolute path the host keeps.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckedDir {
    pub name: String,
    pub path: String,
}

/// Checks that `path` is a folder this computer accepts as a server folder and returns its canonical form. The rule is
/// `paths::check_named_root`, the Library's notes-folder rule, so Doc Gen refuses a too-broad folder too (the home
/// folder, `/`). A relative path is refused, because a relative folder would resolve against the helper's directory.
pub fn check_dir(path: &Path) -> R<CheckedDir> {
    let canonical = crate::paths::check_named_root(path).map_err(|refusal| match refusal {
        crate::paths::NamedRootRefusal::NotAbsolute => FsError { code: "invalid_path", message: "choose a folder by its full path".into() },
        crate::paths::NamedRootRefusal::Unusable => {
            FsError { code: "invalid_root", message: "that folder cannot be used: it is missing, not a folder, or too broad".into() }
        }
    })?;
    let name = canonical.file_name().and_then(|n| n.to_str()).map(str::to_string).unwrap_or_else(|| "Folder".into());
    Ok(CheckedDir { name, path: canonical.to_string_lossy().into_owned() })
}

/// Writes one document into `dir` under a sanitised name. `expected_hash` None creates a new file and fails if the
/// name is taken; `Some(hash)` replaces the file only when its current content still hashes to `hash`.
pub fn write_one(dir: &Path, name: &str, text: &str, expected_hash: Option<&str>) -> R<ExternalSaved> {
    if text.len() > MAX_BYTES {
        return Err(FsError { code: "too_large", message: "the document is too large to save".into() });
    }
    if !dir.is_dir() {
        return Err(FsError { code: "not_found", message: "the chosen output folder is missing".into() });
    }
    let name = safe_name(name)?;
    let target = dir.join(&name);
    if let Ok(meta) = std::fs::symlink_metadata(&target) {
        if meta.file_type().is_symlink() {
            return Err(FsError { code: "invalid_path", message: "refusing to write through a symlink".into() });
        }
        if expected_hash.is_none() {
            return Err(FsError { code: "exists", message: "a file with that name exists".into() });
        }
    }
    if let Some(expected) = expected_hash {
        if !target.is_file() {
            return Err(FsError { code: "conflict", message: "the saved file is missing or changed".into() });
        }
        if hash_file(&target)? != expected {
            return Err(FsError { code: "conflict", message: "the file changed on disk".into() });
        }
    }
    let fail = |e: std::io::Error| FsError { code: "io", message: format!("cannot write the document: {e}") };
    let open_new = |path: &Path| {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        opts.open(path)
    };
    if expected_hash.is_none() {
        // Direct create-only claim. This works on exFAT/FAT/SMB where rename-with-no-replace and hard links are
        // unsupported; O_NOFOLLOW still refuses a planted symlink at the target name.
        let mut f = open_new(&target).map_err(|e| {
            let code = if e.kind() == std::io::ErrorKind::AlreadyExists { "exists" } else { "io" };
            FsError { code, message: "cannot create the document".into() }
        })?;
        if let Err(e) = f.write_all(text.as_bytes()).and_then(|_| f.sync_all()) {
            let _ = std::fs::remove_file(&target);
            return Err(fail(e));
        }
        drop(f);
    } else {
        // Revision: a unique hidden temp file, then re-check the hash immediately before the rename installs it.
        let seq = TMP.fetch_add(1, Ordering::Relaxed);
        let partial = dir.join(format!(".{}.llmide-{}-{seq}.tmp", prefix_bytes(&name, 200), std::process::id()));
        let mut f = open_new(&partial).map_err(fail)?;
        if let Err(e) = f.write_all(text.as_bytes()).and_then(|_| f.sync_all()) {
            let _ = std::fs::remove_file(&partial);
            return Err(fail(e));
        }
        drop(f);
        let actual = match hash_file(&target) {
            Ok(h) => h,
            Err(e) => {
                let _ = std::fs::remove_file(&partial);
                return Err(e);
            }
        };
        if Some(actual.as_str()) != expected_hash {
            let _ = std::fs::remove_file(&partial);
            return Err(FsError { code: "conflict", message: "the file changed while saving".into() });
        }
        std::fs::rename(&partial, &target).map_err(|e| {
            let _ = std::fs::remove_file(&partial);
            fail(e)
        })?;
    }
    #[cfg(unix)]
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    let hash = hash_file(&target)?;
    Ok(ExternalSaved { name, hash, size: text.len() })
}

/// The file name a save writes: no separators or control characters, a `.md` suffix, and no reserved Windows stem.
pub fn safe_name(raw: &str) -> R<String> {
    let mut out: String = raw.chars().filter(|c| !c.is_control() && *c != '/' && *c != '\\' && *c != ':').collect();
    out = out.trim().trim_start_matches('.').trim().to_string();
    if out.is_empty() {
        out = "document".into();
    }
    // Bytes, not characters: 150 CJK characters would be 450 bytes, over the 255-byte file name limit.
    out = prefix_bytes(&out, 150).to_string();
    if !out.to_ascii_lowercase().ends_with(".md") {
        out.push_str(".md");
    }
    let stem = out[..out.len() - 3].to_ascii_lowercase();
    if is_reserved_windows_stem(&stem) {
        out = format!("_{out}");
    }
    Ok(out)
}

/// Windows device names cannot be created as files, so a document named after one gets a leading underscore.
fn is_reserved_windows_stem(stem: &str) -> bool {
    matches!(
        stem,
        "con" | "prn" | "aux" | "nul" | "com1" | "com2" | "com3" | "com4" | "com5" | "com6" | "com7" | "com8" | "com9"
            | "lpt1" | "lpt2" | "lpt3" | "lpt4" | "lpt5" | "lpt6" | "lpt7" | "lpt8" | "lpt9"
    )
}

/// SHA-256 of a saved file as lowercase hex. A file over the size limit, or one that cannot be read, counts as
/// missing: the caller then refuses the save instead of comparing against a partial read.
fn hash_file(path: &Path) -> R<String> {
    let missing = || FsError { code: "conflict", message: "the saved file is missing or unreadable".into() };
    if std::fs::metadata(path).map(|m| m.len() > MAX_BYTES as u64).unwrap_or(true) {
        return Err(missing());
    }
    let bytes = std::fs::read(path).map_err(|_| missing())?;
    Ok(crate::loops::sha256_hex(&bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn tmp() -> PathBuf {
        // The counter keeps parallel tests apart: macOS clocks tick in microseconds, so two tests could share a folder
        // and one would delete it under the other.
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let d = std::env::temp_dir().join(format!("llmide-docgen-core-{}-{nanos}-{n}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn names_are_single_plain_markdown_files() {
        assert_eq!(safe_name("a/b:c").unwrap(), "abc.md");
        assert_eq!(safe_name("..").unwrap(), "document.md");
        assert_eq!(safe_name("plan.MD").unwrap(), "plan.MD");
        assert_eq!(safe_name("con").unwrap(), "_con.md");
    }

    #[test]
    fn long_cjk_names_fit_the_byte_limit_on_create_and_revision() {
        // 100 CJK characters are 300 bytes; the 255-byte name limit (Linux) must still hold for the file and its temp.
        let cjk: String = "漢".repeat(100);
        let name = safe_name(&format!("{cjk}.md")).unwrap();
        assert!(name.len() <= 153 && name.ends_with(".md"), "{} bytes", name.len());
        let dir = tmp();
        let saved = write_one(&dir, &cjk, "one", None).unwrap();
        assert_eq!(saved.name.len(), name.len());
        let saved2 = write_one(&dir, &cjk, "two", Some(&saved.hash)).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join(&saved2.name)).unwrap(), "two");
        // 78 CJK characters plus `.md` is the first size that used to overflow a 255-byte name in the temp file.
        let edge: String = "字".repeat(78);
        let saved3 = write_one(&dir, &edge, "three", None).unwrap();
        write_one(&dir, &edge, "four", Some(&saved3.hash)).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join(&saved3.name)).unwrap(), "four");
    }

    #[test]
    fn writes_are_create_only_then_compare_and_swap() {
        let d = tmp();
        let a = write_one(&d, "x", "one", None).unwrap();
        assert_eq!(a.name, "x.md");
        assert!(write_one(&d, "x", "two", None).is_err(), "new save never overwrites");
        let b = write_one(&d, "x", "two", Some(&a.hash)).unwrap();
        assert_ne!(a.hash, b.hash);
        assert!(write_one(&d, "x", "three", Some(&a.hash)).is_err(), "stale hash is a conflict");
        let missing = write_one(&d, "missing", "x", Some("gone")).unwrap_err();
        assert_eq!(missing.code, "conflict");
        assert!(!missing.message.contains(d.to_string_lossy().as_ref()), "error never carries the folder path");
        assert_eq!(fs::read_to_string(d.join("x.md")).unwrap(), "two");
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn the_hash_is_the_sha256_of_the_content() {
        let d = tmp();
        let saved = write_one(&d, "abc", "abc", None).unwrap();
        assert_eq!(saved.hash, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(saved.size, 3);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_missing_folder_is_not_found() {
        let d = tmp().join("gone");
        assert_eq!(write_one(&d, "x", "x", None).unwrap_err().code, "not_found");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_target_is_refused() {
        let d = tmp();
        let outside = d.join("outside.md");
        fs::write(&outside, "keep").unwrap();
        std::os::unix::fs::symlink(&outside, d.join("link.md")).unwrap();
        assert_eq!(write_one(&d, "link", "x", None).unwrap_err().code, "invalid_path");
        assert_eq!(fs::read_to_string(&outside).unwrap(), "keep");
        fs::remove_dir_all(&d).unwrap();
    }
}
