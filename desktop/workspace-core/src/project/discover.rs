//! Finding the git checkouts already inside a project, so a repository the user cloned by hand (or that the app cloned
//! in an earlier version) is linked to the project without cloning it again. Read only: each checkout's own
//! `remote.origin.url` is read with the git dir pinned and the environment cleared (`existing_clone::origin_url`), no
//! hook runs and nothing touches the network.
//!
//! Looked at: the project root, its direct folders and the folders in `code/`. Only real directories with a real
//! `.git` directory that resolve inside the root count (a symlink could point anywhere).

use std::path::{Path, PathBuf};

use serde::Serialize;

use super::existing_clone::{origin_url, split_remote};

// A project folder with thousands of entries must not stall the open; the first ones are enough to find its repos.
const MAX_ENTRIES_PER_FOLDER: usize = 500;
const MAX_FOUND: usize = 50;

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FoundRepo {
    /// Absolute path of the checkout (the project root itself is allowed).
    pub path: String,
    /// Lower-cased host of the origin, such as `gitlab.com`.
    pub host: String,
    /// The repository path on that host, such as `group/sub/project`.
    pub repo: String,
}

fn is_real_dir(p: &Path) -> bool {
    std::fs::symlink_metadata(p).map(|m| m.is_dir()).unwrap_or(false)
}

/// The visible subfolders of `dir`, at most `MAX_ENTRIES_PER_FOLDER` entries read, sorted so the result is stable.
fn subfolders(dir: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<PathBuf> = rd
        .take(MAX_ENTRIES_PER_FOLDER)
        .filter_map(Result::ok)
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| e.path())
        .filter(|p| is_real_dir(p))
        .collect();
    out.sort();
    out
}

/// The checkouts inside `root` with an origin, each repository once (the first path wins).
pub fn discover(root: &Path, git: &Path) -> Vec<FoundRepo> {
    let Ok(canon_root) = root.canonicalize() else { return Vec::new() };
    let mut candidates = vec![root.to_path_buf()];
    candidates.extend(subfolders(root));
    candidates.extend(subfolders(&root.join("code")));
    let mut found: Vec<FoundRepo> = Vec::new();
    for dir in candidates {
        if found.len() >= MAX_FOUND {
            break;
        }
        let git_dir = dir.join(".git");
        if !is_real_dir(&dir) || !is_real_dir(&git_dir) {
            continue;
        }
        let Ok(canon) = dir.canonicalize() else { continue };
        if !canon.starts_with(&canon_root) {
            continue;
        }
        let Some((host, repo)) = origin_url(&git_dir, git).and_then(|u| split_remote(&u)) else { continue };
        let host = host.to_ascii_lowercase();
        if found.iter().any(|f| f.host == host && f.repo.eq_ignore_ascii_case(&repo)) {
            continue;
        }
        found.push(FoundRepo { path: dir.to_string_lossy().into_owned(), host, repo });
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git() -> PathBuf {
        crate::git::git_binary().expect("git on PATH")
    }

    fn init(dir: &Path, origin: Option<&str>) {
        std::fs::create_dir_all(dir).unwrap();
        let run = |args: &[&str]| assert!(Command::new("git").args(args).current_dir(dir).output().unwrap().status.success());
        run(&["init", "-q"]);
        if let Some(o) = origin {
            run(&["remote", "add", "origin", o]);
        }
    }

    fn temp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("llmide-discover-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn finds_root_direct_and_code_checkouts_once() {
        let root = temp_root("all");
        init(&root.join("code/iis"), Some("https://gitlab.com/grid-devs/personal/dinesh/iis_summary.git"));
        init(&root.join("app"), Some("git@GitHub.com:o/app.git"));
        init(&root.join("code/dup"), Some("https://gitlab.com/grid-devs/personal/dinesh/iis_summary"));
        init(&root.join("code/noorigin"), None);
        std::fs::create_dir_all(root.join("plain")).unwrap();
        let found = discover(&root, &git());
        let got: Vec<(&str, &str)> = found.iter().map(|f| (f.host.as_str(), f.repo.as_str())).collect();
        assert_eq!(got, vec![("github.com", "o/app"), ("gitlab.com", "grid-devs/personal/dinesh/iis_summary")]);
        // Path separators are `\` on Windows; the same directory must be recognised on every platform.
        assert!(Path::new(&found[1].path).ends_with(Path::new("code").join("dup")), "the first path in sorted order wins");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_project_root_itself_counts() {
        let root = temp_root("root");
        init(&root, Some("https://github.com/o/self.git"));
        let found = discover(&root, &git());
        assert_eq!(found, vec![FoundRepo { path: root.to_string_lossy().into_owned(), host: "github.com".into(), repo: "o/self".into() }]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_out_of_the_project_is_ignored() {
        let root = temp_root("link");
        let outside = temp_root("link-outside");
        init(&outside.join("r"), Some("https://github.com/o/outside.git"));
        std::fs::create_dir_all(root.join("code")).unwrap();
        std::os::unix::fs::symlink(outside.join("r"), root.join("code/r")).unwrap();
        assert!(discover(&root, &git()).is_empty());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn a_missing_root_finds_nothing() {
        assert!(discover(Path::new("/nonexistent/llmide-discover"), &git()).is_empty());
    }
}
