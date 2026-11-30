//! The per-worktree PATH: which prepared `bin` folders a stage command started in a worktree gets, and how the
//! registry is kept for as long as the worktree is.

use std::path::{Path, PathBuf};

use super::*;

/// What stage commands in one worktree get from a prepared environment.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct EnvUse {
    path_dirs: Vec<PathBuf>,
    virtual_env: Option<PathBuf>,
}

pub(super) static ENV_USE: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<PathBuf, EnvUse>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

pub(super) fn env_use() -> std::sync::MutexGuard<'static, std::collections::HashMap<PathBuf, EnvUse>> {
    ENV_USE.lock().unwrap_or_else(|p| p.into_inner())
}


/// The `bin` folders of the declared paths that exist now, and the venv root when one of them is a Python venv. A folder
/// that resolves outside the worktree (a `.venv` that is a link to somewhere else) is never put on `PATH`.
pub(super) fn env_use_of(worktree: &Path, spec: &EnvCacheSpec) -> EnvUse {
    let mut out = EnvUse::default();
    let Ok(canon) = std::fs::canonicalize(worktree) else { return out };
    let inside = |p: &Path| std::fs::canonicalize(p).ok().filter(|c| c.starts_with(&canon));
    for rel in &spec.paths {
        let root = worktree.join(rel);
        let Some(root_real) = inside(&root) else { continue };
        for sub in ["bin", "Scripts", ".bin"] {
            if let Some(dir) = inside(&root.join(sub)).filter(|d| d.is_dir()) {
                out.path_dirs.push(dir);
            }
        }
        if out.virtual_env.is_none() && root_real.join("pyvenv.cfg").is_file() {
            out.virtual_env = Some(root_real);
        }
    }
    out
}

/// Drops what `register_env_use` kept for a worktree that is gone, so the map never outlives the runs it describes.
pub fn forget_env_use(worktree: &Path) {
    let mut map = env_use();
    map.remove(worktree);
    if let Ok(canon) = std::fs::canonicalize(worktree) {
        map.remove(&canon);
    }
}

pub(super) fn register_env_use(worktree: &Path, spec: &EnvCacheSpec) {
    let key = std::fs::canonicalize(worktree).unwrap_or_else(|_| worktree.to_path_buf());
    let used = env_use_of(&key, spec);
    let mut map = env_use();
    if used.path_dirs.is_empty() && used.virtual_env.is_none() {
        map.remove(&key);
    } else {
        map.insert(key, used);
    }
}

/// Puts a prepared environment to use for a stage command about to start in `work`: its `bin` folders first on `PATH`
/// and `VIRTUAL_ENV` set. A folder that is not a registered, prepared worktree is left alone.
pub fn apply_env(work: &Path, cmd: &mut std::process::Command) {
    let key = std::fs::canonicalize(work).unwrap_or_else(|_| work.to_path_buf());
    let Some(used) = env_use().get(&key).cloned() else { return };
    if !used.path_dirs.is_empty() {
        let base = cmd.get_envs().find(|(k, _)| *k == "PATH").and_then(|(_, v)| v.map(|v| v.to_os_string())).or_else(|| std::env::var_os("PATH")).unwrap_or_default();
        let dirs = used.path_dirs.iter().cloned().chain(std::env::split_paths(&base));
        if let Ok(joined) = std::env::join_paths(dirs) {
            cmd.env("PATH", joined);
        }
    }
    if let Some(venv) = used.virtual_env {
        cmd.env("VIRTUAL_ENV", venv);
    }
}
