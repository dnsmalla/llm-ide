use super::*;
use std::cell::RefCell;
use std::fs;
use std::path::{Path, PathBuf};

/// Owns a temp folder (or marker file) and removes it on drop, so a failing test leaves nothing behind.
struct TempDirGuard(std::path::PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
        let _ = std::fs::remove_file(&self.0);
    }
}

impl std::ops::Deref for TempDirGuard {
    type Target = std::path::Path;
    fn deref(&self) -> &std::path::Path {
        &self.0
    }
}

impl AsRef<std::path::Path> for TempDirGuard {
    fn as_ref(&self) -> &std::path::Path {
        &self.0
    }
}

fn scratch(name: &str) -> TempDirGuard {
    let d = std::env::temp_dir().join(format!("llmide-nw-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    TempDirGuard(fs::canonicalize(&d).unwrap())
}

/// Moves the file into a scratch "trash" folder; the real Trash is never used.
struct FakeTrash {
    dir: PathBuf,
    calls: RefCell<Vec<PathBuf>>,
    fail: bool,
}
impl FakeTrash {
    fn new(dir: &Path) -> Self {
        let d = dir.join("fake-trash");
        fs::create_dir_all(&d).unwrap();
        FakeTrash { dir: d, calls: RefCell::new(vec![]), fail: false }
    }
}
impl Trasher for FakeTrash {
    fn trash(&self, p: &Path) -> Result<(), crate::trash::TrashError> {
        self.calls.borrow_mut().push(p.to_path_buf());
        if self.fail {
            return Err(crate::trash::unavailable("no trash here"));
        }
        let n = self.calls.borrow().len();
        fs::rename(p, self.dir.join(format!("{n}-{}", p.file_name().unwrap().to_string_lossy()))).map_err(|e| crate::trash::unavailable(e.to_string()))
    }
}

fn code<T: std::fmt::Debug>(r: Result<T, String>) -> String {
    r.unwrap_err().split(':').next().unwrap().to_string()
}
fn create(root: &Path, rel: &str, text: &str) -> SavedNote {
    create_note(root, &CreateReq { rel: rel.into(), text: text.into() }).unwrap()
}
fn save(root: &Path, rel: &str, text: &str, hash: &str) -> Result<SavedNote, String> {
    save_note(root, &SaveReq { rel: rel.into(), text: text.into(), bom: false, expected_hash: hash.into(), force: false })
}

#[test]
fn create_open_save_round_trip_is_byte_exact() {
    let root = scratch("rt");
    let text = "---\r\ntitle: Caf\u{e9} \u{65e5}\u{672c}\u{8a9e}\r\nx-unknown: keep\r\n---\r\n\r\nBody \u{1f600}\r\nline2\r\n";
    let c = create(&root, "a/b/n.md", text);
    assert_eq!(fs::read(root.join("a/b/n.md")).unwrap(), text.as_bytes());
    let o = open_note(&root, "a/b/n.md").unwrap();
    assert_eq!(o.text, text, "CRLF and unicode survive the host");
    assert_eq!(o.hash, c.hash);
    assert!(!o.bom);
    let s = save(&root, "a/b/n.md", &format!("{text}more\r\n"), &o.hash).unwrap();
    assert_ne!(s.hash, o.hash);
    assert_eq!(fs::read(root.join("a/b/n.md")).unwrap(), format!("{text}more\r\n").as_bytes());
    // The returned hash is the one the next save must present.
    assert!(save(&root, "a/b/n.md", "x", &s.hash).is_ok());
}

#[test]
fn bom_is_reported_and_restored() {
    let root = scratch("bom");
    fs::write(root.join("n.md"), b"\xEF\xBB\xBFhello\n").unwrap();
    let o = open_note(&root, "n.md").unwrap();
    assert!(o.bom);
    assert_eq!(o.text, "hello\n");
    let s = save_note(&root, &SaveReq { rel: "n.md".into(), text: "hello2\n".into(), bom: true, expected_hash: o.hash, force: false }).unwrap();
    assert_eq!(fs::read(root.join("n.md")).unwrap(), b"\xEF\xBB\xBFhello2\n");
    assert_eq!(s.size, 10);
}

#[test]
fn non_utf8_is_refused_not_corrupted() {
    let root = scratch("bin");
    fs::write(root.join("n.md"), b"ok \xFF\xFE bad\n").unwrap();
    assert_eq!(code(open_note(&root, "n.md")), "not_utf8");
    assert_eq!(fs::read(root.join("n.md")).unwrap(), b"ok \xFF\xFE bad\n");
}

#[test]
fn cas_conflict_and_force() {
    let root = scratch("cas");
    let c = create(&root, "n.md", "one\n");
    fs::write(root.join("n.md"), "changed elsewhere\n").unwrap();
    assert_eq!(code(save(&root, "n.md", "mine\n", &c.hash)), "conflict");
    assert_eq!(fs::read_to_string(root.join("n.md")).unwrap(), "changed elsewhere\n");
    let r = save_note(&root, &SaveReq { rel: "n.md".into(), text: "mine\n".into(), bom: false, expected_hash: c.hash, force: true }).unwrap();
    assert_eq!(fs::read_to_string(root.join("n.md")).unwrap(), "mine\n");
    assert_eq!(r.size, 5);
    // A bad hash is refused up front, not treated as "no hash".
    assert_eq!(code(save(&root, "n.md", "x", "")), "invalid_path");
    assert_eq!(code(save(&root, "n.md", "x", "zz")), "invalid_path");
}

#[test]
fn save_of_a_deleted_note_is_not_found_and_does_not_recreate() {
    let root = scratch("gone");
    let c = create(&root, "n.md", "one\n");
    fs::remove_file(root.join("n.md")).unwrap();
    assert_eq!(code(save(&root, "n.md", "x", &c.hash)), "not_found");
    assert!(!root.join("n.md").exists());
}

#[test]
fn create_never_overwrites() {
    let root = scratch("excl");
    create(&root, "n.md", "one\n");
    assert_eq!(code(create_note(&root, &CreateReq { rel: "n.md".into(), text: "two\n".into() })), "exists");
    assert_eq!(fs::read_to_string(root.join("n.md")).unwrap(), "one\n");
    // Even a dangling symlink at the name counts as "exists".
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.join("nowhere"), root.join("l.md")).unwrap();
        assert_eq!(code(create_note(&root, &CreateReq { rel: "l.md".into(), text: "x".into() })), "exists");
        assert!(!root.join("nowhere").exists());
    }
}

#[test]
fn traversal_and_non_note_paths_are_refused() {
    let root = scratch("trav");
    for bad in ["../x.md", "a/../b.md", "/etc/x.md", "a//b.md", "a\\b.md", "a\0b.md", "C:/x.md", "a/b:c.md"] {
        assert_eq!(code(create_note(&root, &CreateReq { rel: bad.into(), text: "x".into() })), "invalid_path", "{bad:?}");
        assert_eq!(code(open_note(&root, bad)), "invalid_path", "{bad:?}");
    }
    for bad in ["x.exe", "x", ".hidden.md", "a/.git/x.md", "node_modules/x.md", "x.partial.md", ".md"] {
        let c = code(create_note(&root, &CreateReq { rel: bad.into(), text: "x".into() }));
        assert_eq!(c, "not_note", "{bad:?}");
    }
    assert_eq!(code(create_note(&root, &CreateReq { rel: "a.md".into(), text: "x\0y".into() })), "invalid_path");
    assert!(fs::read_dir(&root).unwrap().next().is_none(), "nothing was created");
}

#[cfg(unix)]
#[test]
fn symlink_escapes_are_refused() {
    let root = scratch("esc");
    let outside = scratch("esc-out");
    fs::write(outside.join("secret.md"), "top secret\n").unwrap();
    std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
    std::os::unix::fs::symlink(outside.join("secret.md"), root.join("f.md")).unwrap();
    // Folder link out of the root: open, create and mkdir-through all refuse.
    assert_eq!(code(open_note(&root, "link/secret.md")), "outside_root");
    assert_eq!(code(create_note(&root, &CreateReq { rel: "link/new.md".into(), text: "x".into() })), "outside_root");
    assert_eq!(code(create_note(&root, &CreateReq { rel: "link/sub/new.md".into(), text: "x".into() })), "outside_root");
    assert!(!outside.join("new.md").exists() && !outside.join("sub").exists());
    // File link out of the root: cannot be opened or written through.
    assert_eq!(code(open_note(&root, "f.md")), "outside_root");
    let h = crate::loops::sha256_hex(b"top secret\n");
    assert!(save(&root, "f.md", "pwned\n", &h).is_err());
    assert_eq!(fs::read_to_string(outside.join("secret.md")).unwrap(), "top secret\n");
    // Rename out through a folder link.
    create(&root, "m.md", "m\n");
    assert_eq!(code(rename_note(&root, "m.md", "link/m.md")), "outside_root");
    assert!(!outside.join("m.md").exists());
    // Delete trashes the LINK, not the target.
    let t = FakeTrash::new(&root);
    delete_note(&root, "f.md", &t).unwrap();
    assert!(outside.join("secret.md").exists());
    assert_eq!(t.calls.borrow()[0], root.join("f.md"));
}

#[test]
fn delete_goes_to_the_injected_trash_and_never_permanently() {
    let root = scratch("del");
    create(&root, "n.md", "x\n");
    let t = FakeTrash::new(&root);
    delete_note(&root, "n.md", &t).unwrap();
    assert!(!root.join("n.md").exists());
    assert_eq!(fs::read_to_string(t.dir.join("1-n.md")).unwrap(), "x\n");
    // Trash unavailable: the file is still there (no permanent-delete fallback).
    create(&root, "k.md", "keep\n");
    let bad = FakeTrash { fail: true, ..FakeTrash::new(&root) };
    assert_eq!(code(delete_note(&root, "k.md", &bad)), "trash_unavailable");
    assert_eq!(fs::read_to_string(root.join("k.md")).unwrap(), "keep\n");
    // Missing, folders and non-notes.
    assert_eq!(code(delete_note(&root, "nope.md", &t)), "not_found");
    fs::create_dir(root.join("dir.md")).unwrap();
    assert_eq!(code(delete_note(&root, "dir.md", &t)), "not_regular");
    assert_eq!(code(delete_note(&root, "../x.md", &t)), "invalid_path");
    assert_eq!(code(delete_note(&root, "x.png", &t)), "not_note");
}

#[test]
fn bulk_delete_isolates_failures_and_is_bounded() {
    let root = scratch("bulk");
    for i in 0..5 {
        create(&root, &format!("n{i}.md"), "x\n");
    }
    let t = FakeTrash::new(&root);
    let rels: Vec<String> = ["n0.md", "missing.md", "n1.md", "../out.md", "n2.md"].iter().map(|s| s.to_string()).collect();
    let out = delete_many(&root, &rels, &t).unwrap();
    assert_eq!(out.iter().map(|o| o.ok).collect::<Vec<_>>(), vec![true, false, true, false, true]);
    assert!(out[1].error.as_deref().unwrap().starts_with("not_found"));
    assert!(root.join("n3.md").exists() && root.join("n4.md").exists());
    let many: Vec<String> = (0..BULK_MAX + 1).map(|i| format!("n{i}.md")).collect();
    assert_eq!(code(delete_many(&root, &many, &t)), "invalid_path");
}

#[test]
fn rename_never_overwrites_and_keeps_note_names() {
    let root = scratch("ren");
    create(&root, "a.md", "A\n");
    create(&root, "b.md", "B\n");
    assert_eq!(code(rename_note(&root, "a.md", "b.md")), "exists");
    assert_eq!(fs::read_to_string(root.join("b.md")).unwrap(), "B\n");
    assert_eq!(code(rename_note(&root, "a.md", "a.png")), "not_note");
    assert_eq!(rename_note(&root, "a.md", "sub/dir/c.md").unwrap(), "sub/dir/c.md");
    assert_eq!(fs::read_to_string(root.join("sub/dir/c.md")).unwrap(), "A\n");
    assert_eq!(code(rename_note(&root, "gone.md", "x.md")), "not_found");
    fs::create_dir(root.join("d.md")).unwrap();
    assert_eq!(code(rename_note(&root, "d.md", "e.md")), "not_regular");
}

#[test]
fn size_limits_apply() {
    let root = scratch("big");
    let big = "x".repeat(EDIT_MAX_BYTES as usize + 1);
    assert_eq!(code(create_note(&root, &CreateReq { rel: "b.md".into(), text: big })), "too_large");
    let f = fs::File::create(root.join("huge.md")).unwrap();
    f.set_len(EDIT_MAX_BYTES + 1).unwrap();
    assert_eq!(code(open_note(&root, "huge.md")), "too_large");
}

#[cfg(unix)]
#[test]
fn hard_linked_notes_are_not_edited() {
    let root = scratch("hl");
    let outside = scratch("hl-out");
    fs::write(outside.join("o.md"), "o\n").unwrap();
    fs::hard_link(outside.join("o.md"), root.join("h.md")).unwrap();
    assert_eq!(code(open_note(&root, "h.md")), "hardlink");
}
