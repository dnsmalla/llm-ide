//! File-level helpers of the environment cache: copying a tree (cloned on macOS), deleting one even when read-only,
//! refusing a symlinked parent, and rewriting the worktree path baked into restored text files.

use std::path::Path;

use super::safe_rel;

const MAX_DEPTH: usize = 64;
pub(super) const MAX_ENTRIES: usize = 1_000_000;
const MAX_REWRITE_FILE_BYTES: u64 = 1024 * 1024;

pub(super) fn entry_exists(p: &Path) -> bool {
    std::fs::symlink_metadata(p).is_ok()
}

/// Where a failed copy went wrong: reading the cached/built source, or writing the destination (full disk, ...).
#[derive(Debug)]
pub(super) enum CopyFail {
    Source(String),
    Dest(String),
}

impl CopyFail {
    pub(super) fn into_message(self) -> String {
        match self {
            CopyFail::Source(m) | CopyFail::Dest(m) => m,
        }
    }
}

pub(super) fn copy_tree(src: &Path, dst: &Path, depth: usize, budget: &mut usize) -> Result<(), CopyFail> {
    if depth > MAX_DEPTH {
        return Err(CopyFail::Source("the environment folder is nested too deeply to copy".into()));
    }
    if *budget == 0 {
        return Err(CopyFail::Source("the environment folder has too many files to copy".into()));
    }
    *budget -= 1;
    let meta = std::fs::symlink_metadata(src).map_err(|e| CopyFail::Source(format!("cannot read {}: {e}", src.display())))?;
    let ft = meta.file_type();
    if ft.is_symlink() {
        let target = std::fs::read_link(src).map_err(|e| CopyFail::Source(format!("cannot read link {}: {e}", src.display())))?;
        #[cfg(unix)]
        {
            return std::os::unix::fs::symlink(&target, dst).map_err(|e| CopyFail::Dest(format!("cannot copy link {}: {e}", src.display())));
        }
        #[cfg(not(unix))]
        {
            let _ = target;
            return Err(CopyFail::Source(format!("{} is a link, which this platform cannot cache", src.display())));
        }
    }
    if ft.is_dir() {
        std::fs::create_dir(dst).map_err(|e| CopyFail::Dest(format!("cannot create {}: {e}", dst.display())))?;
        let mut names: Vec<std::ffi::OsString> = std::fs::read_dir(src)
            .map_err(|e| CopyFail::Source(format!("cannot list {}: {e}", src.display())))?
            .flatten()
            .map(|e| e.file_name())
            .collect();
        names.sort();
        for name in names {
            copy_tree(&src.join(&name), &dst.join(&name), depth + 1, budget)?;
        }
        std::fs::set_permissions(dst, meta.permissions()).map_err(|e| CopyFail::Dest(format!("cannot set permissions on {}: {e}", dst.display())))?;
        return Ok(());
    }
    if ft.is_file() {
        std::fs::File::open(src).map_err(|e| CopyFail::Source(format!("cannot read {}: {e}", src.display())))?;
        std::fs::copy(src, dst).map_err(|e| {
            let msg = format!("cannot copy {}: {e}", src.display());
            // The source opened fine, so only a full or over-quota disk is clearly the destination's fault.
            if matches!(e.kind(), std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded | std::io::ErrorKind::ReadOnlyFilesystem) {
                CopyFail::Dest(msg)
            } else {
                CopyFail::Source(msg)
            }
        })?;
    }
    Ok(())
}

/// Copies one cached or built path. On macOS an APFS clone (`cp -c`) is tried first: it is near-instant and still an
/// independent copy; any failure falls back to the plain copy above.
pub(super) fn copy_path(src: &Path, dst: &Path) -> Result<(), CopyFail> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| CopyFail::Dest(format!("cannot create {}: {e}", parent.display())))?;
    }
    #[cfg(target_os = "macos")]
    {
        let cloned = std::process::Command::new("/bin/cp").arg("-cR").arg(src).arg(dst).output().map(|o| o.status.success()).unwrap_or(false);
        if cloned && entry_exists(dst) {
            return Ok(());
        }
        let _ = remove_any(dst);
    }
    let mut budget = MAX_ENTRIES;
    let result = copy_tree(src, dst, 0, &mut budget);
    if result.is_err() {
        let _ = remove_any(dst);
    }
    result
}

/// Like `remove_any`, but first gives owner write+search permission to every directory under `p` so a tree copied
/// with read-only modes can be deleted. Symlinks are never followed (and never chmod-ed); only real directories
/// below `p` itself change mode. Callers pass paths inside the cache root only.
pub(super) fn remove_tree_forced(p: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    pub(super) fn open_up(dir: &Path, depth: usize) {
        use std::os::unix::fs::PermissionsExt;
        if depth > MAX_DEPTH {
            return;
        }
        let Ok(meta) = std::fs::symlink_metadata(dir) else { return };
        if !meta.file_type().is_dir() {
            return;
        }
        let mode = meta.permissions().mode();
        if mode & 0o700 != 0o700 {
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode | 0o700));
        }
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            open_up(&e.path(), depth + 1);
        }
    }
    #[cfg(unix)]
    open_up(p, 0);
    #[cfg(not(unix))]
    if let Ok(m) = std::fs::symlink_metadata(p) {
        if m.is_dir() {
            let mut perms = m.permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            perms.set_readonly(false);
            let _ = std::fs::set_permissions(p, perms);
        }
    }
    remove_any(p)
}

pub(super) fn remove_any(p: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(p) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(p),
        Ok(_) => std::fs::remove_file(p),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// Refuses `rel` when an existing folder between `worktree` and the entry is a symlink: the join would follow it out
/// of the worktree. The entry itself may be a link (it is copied and removed as one).
pub(super) fn parent_link_free(worktree: &Path, rel: &str) -> Result<(), String> {
    let parts: Vec<&str> = rel.split('/').collect();
    let mut walk = worktree.to_path_buf();
    for part in &parts[..parts.len() - 1] {
        walk.push(part);
        match std::fs::symlink_metadata(&walk) {
            Ok(m) if m.file_type().is_symlink() => return Err(format!("{rel}: a parent folder is a symlink")),
            Ok(_) => {}
            Err(_) => break,
        }
    }
    Ok(())
}

/// Removes the `paths` entries a failed setup created (they were absent before it ran). A symlink is removed as a link,
/// and an entry whose parent folders pass through a symlink is left alone, so nothing outside the worktree is touched.
pub(super) fn remove_created(worktree: &Path, created: &[&String]) -> Result<(), String> {
    let mut errors: Vec<String> = Vec::new();
    for rel in created {
        let rel = safe_rel(rel, "paths")?;
        let target = worktree.join(&rel);
        if let Err(e) = parent_link_free(worktree, &rel) {
            errors.push(e);
        } else if let Err(e) = remove_any(&target) {
            errors.push(format!("{rel}: {e}"));
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors.join("; ")) }
}

/// The spellings of a worktree path that may be baked into files: as given, and fully resolved.
pub(super) fn path_variants(p: &Path) -> Vec<String> {
    let mut out = vec![p.to_string_lossy().into_owned()];
    if let Ok(c) = std::fs::canonicalize(p) {
        let s = c.to_string_lossy().into_owned();
        if !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

/// Rewrites `old` to `new` in the small text files under `dir` (never binaries, never links).
pub(super) fn rewrite_prefix(dir: &Path, pairs: &[(String, String)], depth: usize, budget: &mut usize) -> Result<(), String> {
    if depth > MAX_DEPTH || *budget == 0 {
        return Err("the restored environment is too large to adjust".into());
    }
    *budget -= 1;
    let meta = std::fs::symlink_metadata(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
    if meta.is_dir() {
        for entry in std::fs::read_dir(dir).map_err(|e| format!("cannot list {}: {e}", dir.display()))?.flatten() {
            rewrite_prefix(&entry.path(), pairs, depth + 1, budget)?;
        }
        return Ok(());
    }
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_REWRITE_FILE_BYTES {
        return Ok(());
    }
    let Ok(bytes) = std::fs::read(dir) else { return Ok(()) };
    if bytes.contains(&0) {
        return Ok(());
    }
    let Ok(text) = String::from_utf8(bytes) else { return Ok(()) };
    if !pairs.iter().any(|(old, _)| text.contains(old.as_str())) {
        return Ok(());
    }
    let mut next = text;
    for (old, new) in pairs {
        next = next.replace(old.as_str(), new);
    }
    write_through_readonly(dir, &meta, next.as_bytes()).map_err(|e| format!("cannot update {}: {e}", dir.display()))
}

/// Writes `data` to `path`; a read-only file (copies keep their mode) gets owner write for the write only.
pub(super) fn write_through_readonly(path: &Path, meta: &std::fs::Metadata, data: &[u8]) -> std::io::Result<()> {
    let original = meta.permissions();
    if !original.readonly() {
        return std::fs::write(path, data);
    }
    let mut open = original.clone();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        open.set_mode(original.mode() | 0o200);
    }
    #[cfg(not(unix))]
    open.set_readonly(false);
    std::fs::set_permissions(path, open)?;
    let written = std::fs::write(path, data);
    let restored = std::fs::set_permissions(path, original);
    written.and(restored)
}
