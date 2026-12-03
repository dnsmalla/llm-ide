//! Path access for the notes folder: relative-path checks, the root canonicalisation, the hardened open and the
//! note-name rule. Shared by the reader and the writer so both refuse the same paths.
//!
//! Errors are `code: detail` strings, the text the Library has always shown; see `notes` for the code list.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::read::FILE_MAX_BYTES;
use crate::fs::nlink;
use crate::paths::fd_path;

#[cfg(target_os = "macos")]
pub const SF_DATALESS: u32 = 0x4000_0000;

pub fn err(code: &str, detail: impl std::fmt::Display) -> String {
    format!("{code}: {detail}")
}

/// Splits and checks a relative path from the webview.
pub fn rel_segments(rel: &str) -> Result<Vec<&str>, String> {
    if rel.is_empty() || rel.len() > 4096 || rel.contains('\0') || rel.contains('\\') || rel.starts_with('/') {
        return Err(err("invalid_path", "not a relative notes path"));
    }
    let segs: Vec<&str> = rel.split('/').collect();
    if segs.iter().any(|s| s.is_empty() || *s == "." || *s == ".." || s.contains(':')) {
        return Err(err("invalid_path", "not a relative notes path"));
    }
    Ok(segs)
}

pub fn canonical_root(root: &Path) -> Result<PathBuf, String> {
    let root = std::fs::canonicalize(root).map_err(|e| err("no_root", format!("notes folder is not available: {e}")))?;
    // Re-evaluated on every call: the root may have been swapped for a symlink to a broad directory.
    if crate::paths::is_too_broad(&root, &crate::paths::home_or_empty()) {
        return Err(err("invalid_root", "the notes folder is too broad"));
    }
    Ok(root)
}

pub fn open_nofollow(p: &Path) -> Result<std::fs::File, String> {
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    opts.open(p).map_err(|e| err("io", format!("cannot open: {e}")))
}

#[cfg(target_os = "macos")]
pub fn is_dataless(m: &std::fs::Metadata) -> bool {
    use std::os::macos::fs::MetadataExt;
    m.st_flags() & SF_DATALESS != 0
}

#[cfg(not(target_os = "macos"))]
pub fn is_dataless(_: &std::fs::Metadata) -> bool {
    false
}

pub fn mtime_ms(m: &std::fs::Metadata) -> i64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Opens `rel` inside `root` (see the module docs) and returns the open file and its metadata.
pub fn open_in_root(root: &Path, rel: &str) -> Result<(std::fs::File, std::fs::Metadata), String> {
    let segs = rel_segments(rel)?;
    let root = canonical_root(root)?;
    let mut joined = root.clone();
    for s in &segs {
        joined.push(s);
    }
    let canonical = match std::fs::canonicalize(&joined) {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // An iCloud stub sits next to where the file would be: say so instead of "not found".
            if let (Some(parent), Some(name)) = (joined.parent(), joined.file_name().and_then(|n| n.to_str())) {
                if parent.join(format!(".{name}.icloud")).exists() {
                    return Err(err("not_downloaded", "the file is in iCloud and is not downloaded"));
                }
            }
            return Err(err("not_found", rel));
        }
        Err(e) => return Err(err("io", format!("cannot resolve {rel}: {e}"))),
    };
    if !canonical.starts_with(&root) {
        return Err(err("outside_root", "path is outside the notes folder"));
    }
    let file = open_nofollow(&canonical)?;
    let meta = file.metadata().map_err(|e| err("io", e))?;
    // A hard link may be another name for a file outside the notes folder: its path says nothing about where
    // the bytes live, so it is never read (same rule as the project file reads). Checked before the descriptor's
    // path, because for a file with several names the OS may report any of them there, which made the refusal's
    // reason differ from run to run.
    if meta.is_file() && nlink(&file, &meta) > 1 {
        return Err(err("hardlink", "the note has several hard links; refusing to read it"));
    }
    // Verify what was actually opened, not the path resolved a moment ago.
    // Fails closed: no descriptor path, no read.
    let real = fd_path(&file).ok_or_else(|| err("io", "cannot verify the opened file"))?;
    if !real.starts_with(&root) {
        return Err(err("outside_root", "path is outside the notes folder"));
    }
    if !meta.is_file() {
        return Err(err("invalid_path", "not a regular file"));
    }
    if is_dataless(&meta) {
        return Err(err("not_downloaded", "the file is in the cloud and is not downloaded"));
    }
    if meta.len() > FILE_MAX_BYTES {
        return Err(err("too_large", format!("{} bytes", meta.len())));
    }
    Ok((file, meta))
}

/// Trims a byte chunk to whole UTF-8 characters. An incomplete sequence at the END is cut
/// (the next chunk starts there) unless `at_eof`; invalid bytes elsewhere become U+FFFD.
/// Returns the text and how many bytes it consumed.
pub fn utf8_chunk(buf: &[u8], at_eof: bool) -> (String, usize) {
    match std::str::from_utf8(buf) {
        Ok(s) => (s.to_string(), buf.len()),
        Err(e) if e.error_len().is_none() && !at_eof && e.valid_up_to() > 0 => {
            let n = e.valid_up_to();
            (String::from_utf8_lossy(&buf[..n]).into_owned(), n)
        }
        Err(_) => (String::from_utf8_lossy(buf).into_owned(), buf.len()),
    }
}

/// The notes folder as the Library shows it. `project` is true when the root is the open project's `llm-doc`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct NotesRootInfo {
    pub name: String,
    pub root: String,
    /// The root is the open project's `llm-doc`: every listed `rel` is relative to it.
    pub project: bool,
}

/// The Library's display form of a notes root: its folder name, control characters removed, bounded.
const NAME_MAX_CHARS: usize = 60;

pub fn root_info(root: &Path, project: bool) -> NotesRootInfo {
    NotesRootInfo { name: display_name(root), root: root.to_string_lossy().into_owned(), project }
}

fn display_name(root: &Path) -> String {
    let n = root.file_name().and_then(|n| n.to_str()).unwrap_or("notes");
    n.chars().filter(|c| !c.is_control()).take(NAME_MAX_CHARS).collect()
}

/// Checks a folder the user chose on this server as the notes folder, and returns its canonical path. Run on every
/// notes call that names the folder, so a folder replaced or re-pointed after it was chosen is checked again then.
///
/// The rule is `paths::check_named_root`, shared with Doc Gen's output folder: a link is followed and its real target
/// is checked for existence, folder kind and breadth, so the server and this computer accept and refuse the same folders.
///
/// Errors: `invalid_path` for a relative path; `invalid_root` for a missing, non-folder or too-broad folder.
pub fn check_chosen_root(chosen: &Path) -> Result<PathBuf, String> {
    crate::paths::check_named_root(chosen).map_err(|refusal| match refusal {
        crate::paths::NamedRootRefusal::NotAbsolute => err("invalid_path", "the notes folder must be a full path"),
        crate::paths::NamedRootRefusal::Unusable => err("invalid_root", "the notes folder is missing, not a folder, or too broad"),
    })
}

/// The active project's `llm-doc` (the Mac's ProjectLayout.notesDir), refused when it resolves outside the
/// project (a symlinked `llm-doc`). Settings -> Paths owns that layout.
pub fn project_notes_dir(project: &Path) -> Result<PathBuf, String> {
    let notes = project.join("llm-doc");
    if !notes.is_dir() {
        return Err(err("no_root", "the project has no llm-doc folder"));
    }
    let real = std::fs::canonicalize(&notes).map_err(|e| err("no_root", format!("notes folder is not available: {e}")))?;
    let root = std::fs::canonicalize(project).map_err(|e| err("no_root", format!("project is not available: {e}")))?;
    if !real.starts_with(&root) {
        return Err(err("outside_root", "the project's llm-doc folder is outside the project"));
    }
    Ok(real)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("llmide-notes-access-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::canonicalize(&d).unwrap()
    }

    #[test]
    fn a_good_folder_is_checked_to_its_canonical_path() {
        let base = scratch("good");
        let notes = base.join("reports");
        std::fs::create_dir_all(&notes).unwrap();
        assert_eq!(check_chosen_root(&notes).unwrap(), notes);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_file_missing_or_relative_path_is_refused() {
        let base = scratch("refused");
        let file = base.join("a.txt");
        std::fs::write(&file, "x").unwrap();
        assert!(check_chosen_root(&file).unwrap_err().starts_with("invalid_root:"));
        assert!(check_chosen_root(&base.join("gone")).unwrap_err().starts_with("invalid_root:"));
        assert!(check_chosen_root(Path::new("reports")).unwrap_err().starts_with("invalid_path:"));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_too_broad_folder_is_refused() {
        let root = if cfg!(windows) { Path::new("C:\\") } else { Path::new("/") };
        assert!(check_chosen_root(root).unwrap_err().starts_with("invalid_root:"));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_an_allowed_folder_is_accepted_as_its_target() {
        // Why: this computer follows a link to its target and uses the target's real path; the server must match it.
        let base = scratch("link");
        let target = base.join("data-notes");
        std::fs::create_dir_all(&target).unwrap();
        let link = base.join("notes");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(check_chosen_root(&link).unwrap(), target, "the canonical target is what the notes use");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_too_broad_target_is_refused() {
        // Why: the breadth rule applies to the real folder behind a link, as it does on this computer.
        let base = scratch("link-broad");
        let link = base.join("root-link");
        std::os::unix::fs::symlink("/", &link).unwrap();
        assert!(check_chosen_root(&link).unwrap_err().starts_with("invalid_root:"));
        std::fs::remove_dir_all(&base).unwrap();
    }
}
