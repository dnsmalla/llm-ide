//! Write side of the notes folder: open-for-edit, compare-and-swap save, create, rename and delete-to-trash.
//!
//! Byte-level work is `crate::fs` (the same hardening as the Explorer), with the notes root in place of the project
//! root. Note rules on top: only note files, no hidden or `node_modules` segment, folders never renamed or deleted,
//! and deletes go through an injected `Trasher` that never falls back to a permanent delete.

use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::access::*;
use super::read::*;
use crate::fs as fs_ops;

fn from_fs(e: crate::FsError) -> String {
    err(e.code, e.message)
}

fn sha_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

pub const EDIT_MAX_BYTES: u64 = 8 * 1024 * 1024;
/// Items per `notes_delete_many` call (the webview chunks larger selections).
pub const BULK_MAX: usize = 200;
pub const MAX_DEPTH: usize = 24;

// ---- types -----------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct OpenedNote {
    pub rel: String,
    /// The whole file as text, without a leading BOM. Line endings are exactly the file's.
    pub text: String,
    /// SHA-256 (hex) of the raw bytes: send it back as `expected_hash` when saving.
    pub hash: String,
    pub bom: bool,
    pub size: u64,
    pub mtime_ms: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SavedNote {
    pub rel: String,
    pub hash: String,
    pub size: u64,
    pub mtime_ms: i64,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct SaveReq {
    pub rel: String,
    pub text: String,
    #[serde(default)]
    pub bom: bool,
    /// Hash from `note_open` / the previous save. Required: a save never overwrites blindly.
    pub expected_hash: String,
    /// "Keep mine" after a conflict: overwrite whatever is on disk.
    #[serde(default)]
    pub force: bool,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct CreateReq {
    pub rel: String,
    pub text: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct DeleteOutcome {
    pub rel: String,
    pub ok: bool,
    pub error: Option<String>,
}

pub use crate::trash::{OsTrash, Trasher};

// ---- validation ------------------------------------------------------------------------------

pub fn segments(rel: &str) -> Result<Vec<&str>, String> {
    let segs = fs_ops::split_rel(rel).map_err(from_fs)?;
    if segs.is_empty() || segs.len() > MAX_DEPTH + 1 || rel.starts_with('/') || segs.iter().any(|s| s.contains(':')) {
        return Err(err("invalid_path", "not a relative notes path"));
    }
    Ok(segs)
}

/// A note path: all segments visible and not `node_modules`, the last one a note file name.
pub fn note_segments(rel: &str) -> Result<Vec<&str>, String> {
    let segs = segments(rel)?;
    if segs.iter().any(|s| s.starts_with('.') || *s == "node_modules") {
        return Err(err("not_note", "hidden files and folders are not part of the Library"));
    }
    let (name, dirs) = segs.split_last().expect("non-empty");
    for d in dirs {
        fs_ops::valid_name(d).map_err(from_fs)?;
    }
    fs_ops::valid_name(name).map_err(from_fs)?;
    if !is_note_name(name) {
        return Err(err("not_note", "a note file ends in .md, .markdown or .txt"));
    }
    Ok(segs)
}

pub fn join(root: &Path, segs: &[&str]) -> PathBuf {
    let mut p = root.to_path_buf();
    for s in segs {
        p.push(s);
    }
    p
}

pub fn mtime(m: &std::fs::Metadata) -> i64 {
    mtime_ms(m)
}

/// The entry for `rel` WITHOUT resolving a final symlink: canonical parent (inside the root) +
/// name. Used by rename and delete so a link is moved/trashed itself, never its target.
pub fn entry_path(root: &Path, segs: &[&str]) -> Result<PathBuf, String> {
    let (name, dirs) = segs.split_last().expect("non-empty");
    let parent = std::fs::canonicalize(join(root, dirs)).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => err("not_found", "folder not found"),
        _ => err("io", format!("cannot resolve folder: {e}")),
    })?;
    if !parent.starts_with(root) {
        return Err(err("outside_root", "path is outside the notes folder"));
    }
    Ok(parent.join(name))
}

// ---- open ------------------------------------------------------------------------------------

/// Reads a whole note for editing.
pub fn open_note(root: &Path, rel: &str) -> Result<OpenedNote, String> {
    note_segments(rel)?;
    let (file, meta) = open_in_root(root, rel)?;
    if meta.len() > EDIT_MAX_BYTES {
        return Err(err("too_large", format!("{} bytes (editing is limited to {EDIT_MAX_BYTES})", meta.len())));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() > 1 {
            return Err(err("hardlink", "file has several hard links; refusing to edit it"));
        }
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    // `take` bounds the read even if the file grows after fstat.
    file.take(EDIT_MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|e| err("io", format!("read failed: {e}")))?;
    if bytes.len() as u64 > EDIT_MAX_BYTES {
        return Err(err("too_large", "file grew while reading"));
    }
    let hash = sha_hex(&bytes);
    let bom = bytes.starts_with(&[0xEF, 0xBB, 0xBF]);
    let body = if bom { &bytes[3..] } else { &bytes[..] };
    let text = std::str::from_utf8(body).map_err(|_| err("not_utf8", "the note is not valid UTF-8 text"))?.to_string();
    Ok(OpenedNote { rel: rel.to_string(), text, hash, bom, size: bytes.len() as u64, mtime_ms: mtime(&meta) })
}

// ---- save / create ---------------------------------------------------------------------------

pub fn check_text(text: &str) -> Result<(), String> {
    if text.len() as u64 > EDIT_MAX_BYTES {
        return Err(err("too_large", "the note is too large to save from the editor"));
    }
    if text.contains('\0') {
        return Err(err("invalid_path", "a note cannot contain NUL characters"));
    }
    Ok(())
}

pub fn saved(root: &Path, rel: &str, r: fs_ops::WriteResult) -> SavedNote {
    let _ = root;
    SavedNote { rel: rel.to_string(), hash: r.hash, size: r.size, mtime_ms: r.mtime_ms as i64 }
}

/// Saves an existing note (compare-and-swap on `expected_hash`).
pub fn save_note(root: &Path, req: &SaveReq) -> Result<SavedNote, String> {
    note_segments(&req.rel)?;
    check_text(&req.text)?;
    if req.expected_hash.len() != 64 || !req.expected_hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(err("invalid_path", "expected_hash must be the hash returned when the note was opened"));
    }
    // The file must exist, be a real downloaded regular file, and be small enough to be a note.
    let (_f, meta) = open_in_root(root, &req.rel)?;
    if meta.len() > EDIT_MAX_BYTES {
        return Err(err("too_large", "the note on disk is too large to edit"));
    }
    drop(_f);
    let r = fs_ops::write_file(
        root,
        &fs_ops::WriteReq {
            path: req.rel.clone(),
            text: req.text.clone(),
            encoding: "utf-8".into(),
            bom: req.bom,
            expected_hash: Some(req.expected_hash.clone()),
            force: req.force,
        },
    )
    .map_err(from_fs)?;
    Ok(saved(root, &req.rel, r))
}

/// Creates the folder `dir` through a descriptor of its PARENT that is verified to be inside `root`: a parent
/// swapped for a link between the check and the create cannot redirect the new folder (`mkdirat`). Where
/// descriptors are not available it is a plain `create_dir`.
#[cfg(unix)]
pub fn mkdir_pinned(root: &Path, dir: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;
    let (Some(parent), Some(name)) = (dir.parent(), dir.file_name()) else {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    };
    let pf = std::fs::File::open(parent)?;
    match crate::paths::fd_path(&pf) {
        Some(real) if real.starts_with(root) => {}
        Some(_) => return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "parent is outside the notes folder")),
        None => return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "cannot verify the parent folder")),
    }
    let c = CString::new(name.as_bytes()).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    // SAFETY: `pf` is an open directory descriptor and `c` a valid NUL-terminated name.
    if unsafe { libc::mkdirat(pf.as_raw_fd(), c.as_ptr(), 0o777) } == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(unix))]
pub fn mkdir_pinned(_root: &Path, dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir(dir)
}

/// Creates the missing folders of `segs[..n-1]` one level at a time, each verified inside `root`.
pub fn ensure_parents(root: &Path, dirs: &[&str]) -> Result<(), String> {
    let mut cur = root.to_path_buf();
    for d in dirs {
        cur.push(d);
        match std::fs::symlink_metadata(&cur) {
            Ok(m) if m.is_dir() => {}
            Ok(m) if m.file_type().is_symlink() => {
                // An existing link is fine only if it resolves to a folder INSIDE the root.
                let real = std::fs::canonicalize(&cur).map_err(|e| err("io", e))?;
                if !real.starts_with(root) || !real.is_dir() {
                    return Err(err("outside_root", "a folder in the path resolves outside the notes folder"));
                }
            }
            Ok(_) => return Err(err("invalid_path", format!("{d} is a file, not a folder"))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                mkdir_pinned(root, &cur).map_err(|e| err("io", format!("cannot create folder: {e}")))?;
            }
            Err(e) => return Err(err("io", e)),
        }
        let real = std::fs::canonicalize(&cur).map_err(|e| err("io", e))?;
        if !real.starts_with(root) {
            return Err(err("outside_root", "a folder in the path resolves outside the notes folder"));
        }
    }
    Ok(())
}

/// Creates a new note; never overwrites (`exists`). Missing folders are created.
pub fn create_note(root: &Path, req: &CreateReq) -> Result<SavedNote, String> {
    let segs = note_segments(&req.rel)?;
    check_text(&req.text)?;
    let (_name, dirs) = segs.split_last().expect("non-empty");
    // Refuse early (and without creating folders) when the note is already there.
    if std::fs::symlink_metadata(join(root, &segs)).is_ok() {
        return Err(err("exists", "a note with that name already exists"));
    }
    ensure_parents(root, dirs)?;
    let r = fs_ops::write_file(
        root,
        &fs_ops::WriteReq { path: req.rel.clone(), text: req.text.clone(), encoding: "utf-8".into(), bom: false, expected_hash: None, force: false },
    )
    .map_err(from_fs)?;
    Ok(saved(root, &req.rel, r))
}

// ---- rename / delete -------------------------------------------------------------------------

/// Renames (or moves, inside the notes folder) one note file. Never overwrites; the extension
/// must stay a note extension.
pub fn rename_note(root: &Path, from: &str, to: &str) -> Result<String, String> {
    let fsegs = note_segments(from)?;
    let tsegs = note_segments(to)?;
    let src = entry_path(root, &fsegs)?;
    let m = std::fs::symlink_metadata(&src).map_err(|_| err("not_found", from))?;
    if !m.is_file() {
        return Err(err("not_regular", "only note files can be renamed here"));
    }
    ensure_parents(root, &tsegs[..tsegs.len() - 1])?;
    fs_ops::rename(root, &fs_ops::RenameReq { from: from.to_string(), to: to.to_string() }).map_err(from_fs)
}

/// Moves one note to the trash through `trasher`.
pub fn delete_note(root: &Path, rel: &str, trasher: &dyn Trasher) -> Result<(), String> {
    let segs = note_segments(rel)?;
    let target = entry_path(root, &segs)?;
    let m = std::fs::symlink_metadata(&target).map_err(|_| err("not_found", rel))?;
    if !m.is_file() && !m.file_type().is_symlink() {
        return Err(err("not_regular", "only note files can be deleted here"));
    }
    trasher.trash(&target).map_err(|e| err(e.code, e.message))
}

/// Moves up to `BULK_MAX` notes to the trash; one failure does not stop the rest.
pub fn delete_many(root: &Path, rels: &[String], trasher: &dyn Trasher) -> Result<Vec<DeleteOutcome>, String> {
    if rels.len() > BULK_MAX {
        return Err(err("invalid_path", format!("at most {BULK_MAX} notes per call")));
    }
    Ok(rels
        .iter()
        .map(|rel| match delete_note(root, rel, trasher) {
            Ok(()) => DeleteOutcome { rel: rel.clone(), ok: true, error: None },
            Err(e) => DeleteOutcome { rel: rel.clone(), ok: false, error: Some(e) },
        })
        .collect())
}

#[cfg(test)]
#[path = "write_tests.rs"]
mod tests;
