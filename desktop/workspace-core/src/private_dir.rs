//! A private scratch folder for one run: a random name, owner-only mode on unix, never reused, removed on drop.
//! The GraphKit generator and the clone credential both need it, so the rule lives here once.

use std::path::{Path, PathBuf};

/// One run's folder. Dropping it removes the folder and everything in it, on every way out, including an error.
pub(crate) struct PrivateDir(PathBuf);

impl PrivateDir {
    /// Makes `<base>/<prefix><32 hex digits>` with mode 0700. The name is random, so another user on a shared temp
    /// dir cannot pre-plant a file or symlink at a name the run will use. `create` refuses a path that already
    /// exists, so a run never reuses a folder it did not make.
    ///
    /// NOTE: on Windows no ACL is set, so privacy relies on the per-user temp dir that `base` normally is.
    pub(crate) fn create(base: &Path, prefix: &str) -> Result<Self, String> {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|e| format!("cannot make a scratch folder: {e}"))?;
        let name: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let dir = base.join(format!("{prefix}{name}"));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&dir).map_err(|e| format!("cannot make a scratch folder: {e}"))?;
        Ok(Self(dir))
    }

    /// The folder itself.
    pub(crate) fn path(&self) -> &Path {
        &self.0
    }

    /// Writes `bytes` to a new file `name` in the folder with mode 0600 on unix. A file already at that name is
    /// refused, never written through, so a planted symlink or file cannot receive the bytes.
    pub(crate) fn write_new(&self, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
        use std::io::Write;
        let path = self.0.join(name);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path).map_err(|e| format!("cannot write {name}: {e}"))?;
        file.write_all(bytes).map_err(|e| format!("cannot write {name}: {e}"))?;
        Ok(path)
    }
}

impl Drop for PrivateDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn the_folder_and_its_files_are_owner_only_and_removed_on_drop() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("llmide-private-dir-{}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();
        let folder = PrivateDir::create(&base, "t-").unwrap();
        let dir_mode = std::fs::metadata(folder.path()).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);
        let file = folder.write_new("secret.txt", b"x").unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(folder.write_new("secret.txt", b"y").is_err(), "a file already at the name is refused");
        let path = folder.path().to_path_buf();
        drop(folder);
        assert!(!path.exists(), "the folder is removed on drop");
        let _ = std::fs::remove_dir_all(&base);
    }
}
