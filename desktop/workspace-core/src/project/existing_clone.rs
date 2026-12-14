//! Adopting a clone that is already in `code/`. A saved repository can lose its recorded clone path (it was removed
//! and added again), and a fresh clone then fails with "already exists". When the folder there is a git clone of the
//! same repository, the desktop records it instead of refusing. A folder holding anything else is still refused.

use std::path::Path;
use std::process::{Command, Stdio};

use super::clone::{parse_repo, self_pin_entries, target_name, CloneRequest, CloneResult};
use crate::git_config::is_https_self_pin_url;

/// The existing `code/<name>` clone of the requested repository, or `None` when there is none or it is another
/// repository. Reads only the folder's `remote.origin.url`; runs no hook and never touches the network. An adopted
/// clone gets the https pin in its own config (the one write here), so its later git commands stay on https too.
pub fn adopt_existing(root: &Path, req: &CloneRequest, git: &Path) -> Option<CloneResult> {
    let host = provider_host(&req.provider)?;
    let repo_ref = parse_repo(&req.url, &req.provider)?;
    let name = target_name(req, &repo_ref).ok()?;
    // `code` itself may be a link out of the project: look at nothing (not even with git, read-only) beyond the root.
    crate::fs::ensure_writable_inside(root, "code").ok()?;
    let dest = root.join("code").join(&name);
    // A symlink could point the recorded path outside the project; only real directories are adopted, `code/<name>`
    // and its `.git` alike (a `.git` file names a git dir elsewhere), and the folder must resolve inside the root.
    let is_real_dir = |p: &Path| std::fs::symlink_metadata(p).map(|m| m.is_dir()).unwrap_or(false);
    let git_dir = dest.join(".git");
    if !is_real_dir(&dest) || !is_real_dir(&git_dir) {
        return None;
    }
    // `git clone` writes the index last, so a missing one means the checkout failed half-way. A clone of an empty
    // repository has no index either, but also no commit, so only an index-less clone WITH a commit is refused.
    let has_index = std::fs::symlink_metadata(git_dir.join("index")).map(|m| m.is_file()).unwrap_or(false);
    if !has_index && has_commit(&git_dir, git) {
        return None;
    }
    let inside = match (dest.canonicalize(), root.canonicalize()) {
        (Ok(d), Ok(r)) => d.starts_with(r),
        _ => false,
    };
    if !inside {
        return None;
    }
    let origin = origin_url(&git_dir, git)?;
    let (origin_host, origin_path) = split_remote(&origin)?;
    let same = origin_host.eq_ignore_ascii_case(host) && origin_path.eq_ignore_ascii_case(&repo_ref.path);
    if !same {
        return None;
    }
    if let Err(reason) = pin_https_origin(&git_dir, git) {
        eprintln!("project: could not keep the adopted clone's remote on https: {reason}");
    }
    Some(CloneResult { path: dest.to_string_lossy().into_owned(), name })
}

/// Pins a clone's own https origin to itself in the clone's OWN config: `url.<origin>.insteadOf` and
/// `url.<origin>.pushInsteadOf`, so git commands the app runs there (fetch, push, ship) stay on https even when a
/// global rule rewrites https to SSH. Returns `Ok(false)` for a non-https origin, which needs no pin.
///
/// Side effect, by design: the app owns this clone, so the user's own terminal git in this folder also keeps https
/// (their global SSH rule no longer applies to this one repository). The user's global config is never written.
/// Idempotent: `--replace-all` keeps one entry of each key. An origin that is not an eligible self-pin
/// (`git_config::is_https_self_pin_url`: github.com or gitlab.com, plain path, no port or userinfo) is not pinned:
/// `Ok(false)` and nothing is written, so the repository keeps passing the safe-list check.
pub(crate) fn pin_https_origin(git_dir: &Path, git: &Path) -> Result<bool, String> {
    let origin = origin_url(git_dir, git).ok_or_else(|| "the clone has no origin".to_string())?;
    if !is_https_self_pin_url(&origin) {
        return Ok(false);
    }
    let entries = self_pin_entries(&origin).ok_or_else(|| "the origin URL is not a plain https self-pin".to_string())?;
    for (key, value) in entries {
        let out = Command::new(git)
            .arg("--git-dir")
            .arg(git_dir)
            .args(["config", "--local", "--replace-all", key.as_str(), value.as_str()])
            .env_clear()
            .env("GIT_TERMINAL_PROMPT", "0")
            .current_dir(git_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("cannot run git config: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
    }
    Ok(true)
}

fn provider_host(provider: &str) -> Option<&'static str> {
    match provider {
        "github" => Some("github.com"),
        "gitlab" => Some("gitlab.com"),
        _ => None,
    }
}

/// The `remote.origin.url` of exactly `git_dir`'s own config; `None` when git fails or there is no origin. The git
/// dir is pinned and the environment cleared, so a broken `.git` never makes git walk up to a parent repository and
/// no inherited `GIT_DIR` / `GIT_CONFIG_*` can redirect the read.
pub(crate) fn origin_url(git_dir: &Path, git: &Path) -> Option<String> {
    let out = Command::new(git)
        .arg("--git-dir")
        .arg(git_dir)
        .args(["config", "--local", "--get", "remote.origin.url"])
        .env_clear()
        .env("GIT_TERMINAL_PROMPT", "0")
        .current_dir(git_dir)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let url = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (out.status.success() && !url.is_empty()).then_some(url)
}

/// Whether `git_dir`'s HEAD names a commit; pinned and env-cleared like `origin_url`. A git failure counts as a commit,
/// so an unreadable repository is never adopted without an index.
fn has_commit(git_dir: &Path, git: &Path) -> bool {
    Command::new(git)
        .arg("--git-dir")
        .arg(git_dir)
        .args(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
        .env_clear()
        .env("GIT_TERMINAL_PROMPT", "0")
        .current_dir(git_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success() || s.code() != Some(1))
        .unwrap_or(true)
}

/// The host and repository path of a remote: `https://[user@]host/path`, `ssh://[user@]host[:port]/path` or
/// `user@host:path`. The path loses a trailing `/` and `.git`.
pub(crate) fn split_remote(url: &str) -> Option<(String, String)> {
    let (host, path) = if let Some(rest) = url.strip_prefix("https://").or_else(|| url.strip_prefix("ssh://")) {
        let (authority, path) = rest.split_once('/')?;
        let host = authority.rsplit('@').next()?;
        (host.split(':').next()?, path)
    } else if !url.contains("://") {
        let (authority, path) = url.split_once(':')?;
        (authority.rsplit('@').next()?, path)
    } else {
        return None;
    };
    let path = path.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path).trim_matches('/');
    (!host.is_empty() && !path.is_empty()).then(|| (host.to_string(), path.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::clone::test_home;

    fn request(provider: &str, url: &str) -> CloneRequest {
        CloneRequest { provider: provider.into(), url: url.into(), token: None, folder: None, grant: None }
    }

    /// A project root holding `code/<name>` as a git repository whose origin is `origin`.
    fn project_with_clone(tag: &str, name: &str, origin: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("llmide-adopt-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dest = root.join("code").join(name);
        std::fs::create_dir_all(&dest).unwrap();
        let git = |args: &[&str]| {
            let out = Command::new("git").args(args).current_dir(&dest).output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        };
        git(&["init", "-q"]);
        git(&["remote", "add", "origin", origin]);
        root
    }

    fn git() -> std::path::PathBuf {
        crate::git::git_binary().expect("git on PATH")
    }

    #[test]
    fn split_remote_reads_https_ssh_and_scp_forms() {
        let want = Some(("gitlab.com".to_string(), "group/sub/proj".to_string()));
        assert_eq!(split_remote("https://gitlab.com/group/sub/proj.git"), want);
        assert_eq!(split_remote("https://oauth2@gitlab.com/group/sub/proj/"), want);
        assert_eq!(split_remote("ssh://git@gitlab.com:22/group/sub/proj.git"), want);
        assert_eq!(split_remote("git@gitlab.com:group/sub/proj.git"), want);
        assert_eq!(split_remote("file:///tmp/repo"), None);
        assert_eq!(split_remote("https://gitlab.com"), None);
        // Look-alike hosts keep their real host, so the provider check rejects them.
        assert_eq!(split_remote("https://gitlab.com.evil.com/g/p").map(|r| r.0), Some("gitlab.com.evil.com".into()));
        assert_eq!(split_remote("https://gitlab.com@evil.com/g/p").map(|r| r.0), Some("evil.com".into()));
        assert_eq!(split_remote("https://evil.com/@gitlab.com/g/p").map(|r| r.0), Some("evil.com".into()));
        assert_eq!(split_remote("git@evil:gitlab.com/g/p").map(|r| r.0), Some("evil".into()));
    }

    #[cfg(unix)]
    #[test]
    fn adopt_existing_ignores_a_code_link_that_leaves_the_root() {
        let root = project_with_clone("codelink", "app", "https://github.com/o/app.git");
        let outside = std::env::temp_dir().join(format!("llmide-adopt-out-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::rename(root.join("code"), outside.join("code")).unwrap();
        std::os::unix::fs::symlink(outside.join("code"), root.join("code")).unwrap();
        assert_eq!(adopt_existing(&root, &request("github", "o/app"), &git()), None);
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn refuses_a_clone_whose_checkout_never_finished() {
        let root = project_with_clone("noindex", "app", "https://github.com/o/app.git");
        let dest = root.join("code").join("app");
        let out = Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x"])
            .current_dir(&dest)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert!(adopt_existing(&root, &request("github", "o/app"), &git()).is_some(), "a healthy clone is adopted");
        std::fs::remove_file(dest.join(".git").join("index")).unwrap();
        assert_eq!(adopt_existing(&root, &request("github", "o/app"), &git()), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn adopts_a_clone_of_an_empty_repository_without_an_index() {
        let root = project_with_clone("emptyrepo", "app", "https://github.com/o/app.git");
        assert!(!root.join("code").join("app").join(".git").join("index").exists());
        assert!(adopt_existing(&root, &request("github", "o/app"), &git()).is_some());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// The clone's own config is pinned, so a user rule that sends https to SSH cannot reroute its later fetch or push.
    #[test]
    fn pinning_keeps_an_https_origin_on_https_and_is_idempotent() {
        let root = project_with_clone("pin", "app", "https://github.com/o/app.git");
        let dest = root.join("code").join("app");
        let git = git();
        // A push-only rule too: it rewrites `git push` alone, which `insteadOf` does not cover.
        let home = test_home::home_with_gitconfig("pin", "[url \"git@github.com:\"]\n\tinsteadOf = https://github.com/\n\tpushInsteadOf = https://github.com/\n");
        let env = test_home::env_with_home(&home);
        let show = |args: &[&str]| {
            let out = Command::new(&git).args(args).current_dir(&dest).env_clear().envs(env.clone()).output().unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        assert_eq!(show(&["ls-remote", "--get-url", "origin"]), "git@github.com:o/app.git", "the user's rule applies before the pin");
        assert_eq!(show(&["remote", "get-url", "--push", "origin"]), "git@github.com:o/app.git", "the push rule applies before the pin");
        let git_dir = dest.join(".git");
        assert_eq!(pin_https_origin(&git_dir, &git), Ok(true));
        assert_eq!(pin_https_origin(&git_dir, &git), Ok(true), "a second pin is allowed");
        assert_eq!(show(&["ls-remote", "--get-url", "origin"]), "https://github.com/o/app.git", "the pin keeps https");
        assert_eq!(show(&["remote", "get-url", "--push", "origin"]), "https://github.com/o/app.git", "the pin keeps pushes on https");
        let rule = "url.https://github.com/o/app.git.insteadOf";
        assert_eq!(show(&["config", "--local", "--get-all", rule]), "https://github.com/o/app.git");
        assert_eq!(show(&["config", "--local", "--get-all", rule]).lines().count(), 1, "one rule, not two");
        let push_rule = "url.https://github.com/o/app.git.pushInsteadOf";
        assert_eq!(show(&["config", "--local", "--get-all", push_rule]), "https://github.com/o/app.git");
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// An origin the safe list would refuse (here `=` in the query) is not pinned: no write, `Ok(false)`, and the
    /// repository still passes the safe-list check.
    #[test]
    fn an_origin_with_equals_is_not_pinned_and_not_written() {
        let root = project_with_clone("pin-eq", "app", "https://github.com/o/app.git?a=b");
        let git_dir = root.join("code/app/.git");
        assert_eq!(pin_https_origin(&git_dir, &git()), Ok(false));
        let out = Command::new(git()).arg("--git-dir").arg(&git_dir).args(["config", "--local", "--get-regexp", "^url\\."]).output().unwrap();
        assert!(out.stdout.is_empty(), "no url rule was written");
        crate::git::check_repo(&root.join("code/app")).expect("the repository still passes the safe-list check");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Origins the safe list would refuse as a self-pin (a port, another host) are never pinned, and the clone still
    /// passes the safe-list check and `git status`. Normal github.com and gitlab.com origins are still pinned.
    #[test]
    fn origins_outside_the_self_pin_predicate_are_not_pinned_and_stay_safe() {
        for origin in ["https://gitlab.com:443/g/p.git", "https://gitlab.example/g/p.git"] {
            let root = project_with_clone("pin-outside", "app", origin);
            let dest = root.join("code/app");
            assert_eq!(pin_https_origin(&dest.join(".git"), &git()), Ok(false), "{origin} is not pinned");
            let out = Command::new(git()).arg("--git-dir").arg(dest.join(".git")).args(["config", "--local", "--get-regexp", "^url\\."]).output().unwrap();
            assert!(out.stdout.is_empty(), "{origin}: no url rule was written");
            crate::git::check_repo(&dest).unwrap_or_else(|e| panic!("{origin} must pass the safe-list check: {}", e.message));
            assert!(crate::git::status(&dest).is_ok(), "{origin}: git status works");
            let _ = std::fs::remove_dir_all(&root);
        }
        for origin in ["https://gitlab.com/g/p.git", "https://github.com/o/app.git"] {
            let root = project_with_clone("pin-normal", "app", origin);
            assert_eq!(pin_https_origin(&root.join("code/app/.git"), &git()), Ok(true), "{origin} is pinned");
            let _ = std::fs::remove_dir_all(&root);
        }
    }

    #[test]
    fn an_ssh_origin_is_not_pinned_and_gets_no_rule() {
        let root = project_with_clone("pin-ssh", "app", "git@github.com:o/app.git");
        let git_dir = root.join("code/app/.git");
        assert_eq!(pin_https_origin(&git_dir, &git()), Ok(false));
        let out = Command::new(git()).arg("--git-dir").arg(&git_dir).args(["config", "--local", "--get-regexp", "^url\\."]).output().unwrap();
        assert!(out.stdout.is_empty(), "no url rule for an SSH origin");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Adopting an existing https clone pins its origin too, so the app's later commands there stay on https.
    #[test]
    fn adopting_an_https_clone_pins_its_origin() {
        let root = project_with_clone("adopt-pin", "app", "https://github.com/o/app.git");
        assert!(adopt_existing(&root, &request("github", "o/app"), &git()).is_some());
        let out = Command::new(git())
            .arg("--git-dir")
            .arg(root.join("code/app/.git"))
            .args(["config", "--local", "--get", "url.https://github.com/o/app.git.insteadOf"])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "https://github.com/o/app.git");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// The pin writes `[url "<origin>"]` into the clone's config; the strict config check that every git command runs
    /// (through `git status`) must still accept it, or Source Control refuses the whole repository.
    #[test]
    fn a_pinned_clone_passes_the_status_safety_check() {
        let root = project_with_clone("status-pin", "project", "https://gitlab.com/group/project.git");
        let dest = root.join("code").join("project");
        let got = adopt_existing(&root, &request("gitlab", "group/project"), &git());
        assert!(got.is_some(), "the clone is adopted");
        assert!(std::fs::read_to_string(dest.join(".git").join("config")).unwrap().contains("[url \"https://gitlab.com/group/project.git\"]"));
        crate::git::check_repo(&dest).expect("the pinned clone passes the repository config check");
        assert!(crate::git::status(&dest).is_ok(), "git status works on the pinned clone");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn adopts_a_nested_gitlab_group_and_a_custom_folder() {
        let root = project_with_clone("nested", "mine", "https://gitlab.com/a/b/c.git");
        let mut req = request("gitlab", "a/b/c");
        req.folder = Some("mine".into());
        assert_eq!(adopt_existing(&root, &req, &git()).map(|r| r.name), Some("mine".into()));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_broken_git_dir_never_reads_the_parent_repository() {
        // The project root is itself a clone of the same repository; code/app has an empty `.git`.
        let root = project_with_clone("broken", "unused", "https://github.com/o/app.git");
        let parent = |args: &[&str]| Command::new("git").args(args).current_dir(&root).output().unwrap();
        parent(&["init", "-q"]);
        parent(&["remote", "add", "origin", "https://github.com/o/app.git"]);
        std::fs::create_dir_all(root.join("code/app/.git")).unwrap();
        assert_eq!(adopt_existing(&root, &request("github", "o/app"), &git()), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_a_git_file_pointing_elsewhere() {
        let real = project_with_clone("gitfile-target", "app", "https://github.com/o/app.git");
        let root = std::env::temp_dir().join(format!("llmide-adopt-gitfile-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("code/app")).unwrap();
        std::fs::write(root.join("code/app/.git"), format!("gitdir: {}\n", real.join("code/app/.git").display())).unwrap();
        assert_eq!(adopt_existing(&root, &request("github", "o/app"), &git()), None);
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&real);
    }

    #[test]
    fn adopts_a_clone_of_the_same_repository() {
        let root = project_with_clone("same", "smart-input", "git@gitlab.com:Grid/Smart-Input.git");
        let got = adopt_existing(&root, &request("gitlab", "https://gitlab.com/grid/smart-input"), &git());
        let dest = root.join("code").join("smart-input");
        assert_eq!(got, Some(CloneResult { path: dest.to_string_lossy().into_owned(), name: "smart-input".into() }));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_another_repository_or_host() {
        let root = project_with_clone("other", "app", "https://gitlab.com/someone/app.git");
        assert_eq!(adopt_existing(&root, &request("gitlab", "grid/app"), &git()), None);
        // Same path on the other provider's host is a different repository.
        assert_eq!(adopt_existing(&root, &request("github", "someone/app"), &git()), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_a_plain_folder_or_a_missing_one() {
        let root = std::env::temp_dir().join(format!("llmide-adopt-plain-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("code/app")).unwrap();
        assert_eq!(adopt_existing(&root, &request("github", "o/app"), &git()), None);
        assert_eq!(adopt_existing(&root, &request("github", "o/missing"), &git()), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlinked_folder() {
        let real = project_with_clone("link-target", "app", "https://github.com/o/app.git");
        let root = std::env::temp_dir().join(format!("llmide-adopt-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("code")).unwrap();
        std::os::unix::fs::symlink(real.join("code/app"), root.join("code/app")).unwrap();
        assert_eq!(adopt_existing(&root, &request("github", "o/app"), &git()), None);
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&real);
    }
}
