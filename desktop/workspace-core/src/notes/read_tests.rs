use super::*;
use std::fs;
use std::path::{Path, PathBuf};

/// Owns the scratch root and removes it on drop; the tests work in its `notes` folder, which derefs to.
struct TempDirGuard {
    root: PathBuf,
    notes: PathBuf,
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

impl std::ops::Deref for TempDirGuard {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.notes
    }
}

impl AsRef<Path> for TempDirGuard {
    fn as_ref(&self) -> &Path {
        &self.notes
    }
}

fn scratch(name: &str) -> TempDirGuard {
    let d = std::env::temp_dir().join(format!("llmide-notes-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    // Under the real temp dir (a deep path), never "too broad".
    let root = fs::canonicalize(&d).unwrap();
    TempDirGuard { notes: root.join("notes"), root }
}

#[cfg(unix)]
#[test]
fn a_hard_linked_note_is_never_read() {
    let root = scratch("hardlink-read");
    let outside = root.parent().unwrap().join("outside-secret.md");
    fs::write(&outside, "secret outside the notes folder").unwrap();
    mk(&root, "plain.md", "fine");
    fs::hard_link(&outside, root.join("linked.md")).unwrap();
    assert!(open_in_root(&root, "plain.md").is_ok());
    assert_eq!(open_in_root(&root, "linked.md").unwrap_err().split(':').next().unwrap(), "hardlink");
}

fn mk(root: &Path, rel: &str, body: &str) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, body).unwrap();
}

fn all(root: &Path, limit: usize) -> (Vec<String>, usize) {
    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0;
    loop {
        let p = list_page(root, cursor.as_deref(), limit).unwrap();
        pages += 1;
        out.extend(p.entries.into_iter().map(|e| e.rel));
        match p.next_cursor {
            Some(c) => cursor = Some(c),
            None => break,
        }
        assert!(pages < 100_000, "cursor must make progress");
    }
    (out, pages)
}

#[test]
fn lists_note_files_in_stable_path_order_and_skips_the_rest() {
    let root = scratch("order");
    mk(&root, "source/meetings/2026/10/b.md", "b");
    mk(&root, "source/meetings/2026/10/a.md", "a");
    mk(&root, "llm-doc/emails/x.md", "x");
    mk(&root, "source/emails/raw.txt", "raw");
    mk(&root, "source/meetings/2026/10/c.partial.md", "p");
    mk(&root, "source/meetings/2026/10/image.png", "png");
    mk(&root, ".hidden/h.md", "h");
    mk(&root, "node_modules/n.md", "n");
    mk(&root, "README", "no ext");
    let (rels, _) = all(&root, 100);
    assert_eq!(
        rels,
        ["llm-doc/emails/x.md", "source/emails/raw.txt", "source/meetings/2026/10/a.md", "source/meetings/2026/10/b.md"]
    );
}

#[test]
fn lists_a_generated_html_slide_in_llm_doc() {
    let root = scratch("html-slide");
    mk(&root, "llm-doc/generated/document-20261209.html", "<!DOCTYPE html><html></html>");
    mk(&root, "llm-doc/generated/document-20261209.md", "# doc");
    let (rels, _) = all(&root, 100);
    assert_eq!(rels, ["llm-doc/generated/document-20261209.html", "llm-doc/generated/document-20261209.md"]);
}

#[test]
fn paging_never_repeats_or_drops_an_entry_at_any_page_size() {
    let root = scratch("paging");
    for d in 0..7 {
        for f in 0..13 {
            mk(&root, &format!("d{d:02}/sub{}/n{f:02}.md", f % 3), "x");
        }
        mk(&root, &format!("d{d:02}/top.md"), "x");
    }
    mk(&root, "zz.md", "x");
    let (expect, _) = all(&root, 2000);
    assert_eq!(expect.len(), 7 * 14 + 1);
    for size in [1, 2, 3, 7, 50, 91] {
        let (got, pages) = all(&root, size);
        assert_eq!(got, expect, "page size {size}");
        // A page that exactly fills the limit leaves one final empty page behind it.
        assert_eq!(pages, expect.len() / size + 1, "page size {size}");
    }
}

#[test]
fn the_cursor_survives_the_last_file_being_deleted_between_pages() {
    let root = scratch("cursor-del");
    for n in ["a", "b", "c", "d"] {
        mk(&root, &format!("{n}.md"), "x");
    }
    let p1 = list_page(&root, None, 2).unwrap();
    assert_eq!(p1.entries.len(), 2);
    let cur = p1.next_cursor.unwrap();
    assert_eq!(cur, "b.md");
    fs::remove_file(root.join("b.md")).unwrap();
    let p2 = list_page(&root, Some(&cur), 10).unwrap();
    assert_eq!(p2.entries.iter().map(|e| e.rel.as_str()).collect::<Vec<_>>(), ["c.md", "d.md"]);
    assert!(p2.next_cursor.is_none());
}

#[test]
fn a_huge_directory_pages_within_the_visit_budget() {
    let root = scratch("huge");
    fs::create_dir_all(&root).unwrap();
    for i in 0..2500 {
        fs::write(root.join(format!("n{i:05}.md")), "x").unwrap();
    }
    // Non-note files burn the visit budget without producing entries.
    for i in 0..300 {
        fs::write(root.join(format!("z{i:05}.bin")), "x").unwrap();
    }
    let (rels, pages) = all(&root, 1000);
    assert_eq!(rels.len(), 2500);
    assert_eq!(pages, 3);
    let p = list_page(&root, None, 5000).unwrap(); // limit is clamped to MAX_PAGE
    assert_eq!(p.entries.len(), MAX_PAGE);
}

#[test]
fn unicode_names_and_spaces_round_trip() {
    let root = scratch("uni");
    mk(&root, "会議/2026-10-31 週次 レビュー.md", "日本語の本文 🚀");
    mk(&root, "café/naïve résumé.md", "x");
    let (rels, _) = all(&root, 100);
    assert_eq!(rels, ["café/naïve résumé.md", "会議/2026-10-31 週次 レビュー.md"]);
    let c = read_chunk(&root, "会議/2026-10-31 週次 レビュー.md", 0, 4096).unwrap();
    assert_eq!(c.text, "日本語の本文 🚀");
    assert!(c.next_offset.is_none());
}

#[test]
fn icloud_stubs_are_listed_as_placeholders_and_refused_on_read() {
    let root = scratch("icloud");
    mk(&root, "a/.report.md.icloud", "stub");
    mk(&root, "a/real.md", "real");
    mk(&root, "a/.both.md.icloud", "stub");
    mk(&root, "a/both.md", "real");
    mk(&root, "a/.photo.png.icloud", "stub");
    let p = list_page(&root, None, 100).unwrap();
    let by: Vec<(String, bool)> = p.entries.iter().map(|e| (e.rel.clone(), e.placeholder)).collect();
    assert_eq!(
        by,
        [("a/both.md".to_string(), false), ("a/real.md".to_string(), false), ("a/report.md".to_string(), true)]
    );
    assert_eq!(p.entries[2].size, 0);
    let e = read_chunk(&root, "a/report.md", 0, 4096).unwrap_err();
    assert!(e.starts_with("not_downloaded:"), "{e}");
    assert_eq!(read_chunk(&root, "a/real.md", 0, 4096).unwrap().text, "real");
    assert!(read_chunk(&root, "a/missing.md", 0, 4096).unwrap_err().starts_with("not_found:"));
}

#[cfg(unix)]
#[test]
fn symlinks_are_not_listed_and_cannot_escape_the_root() {
    let root = scratch("symlink");
    let outside = scratch("symlink-out");
    mk(&outside, "secret.md", "top secret");
    mk(&root, "ok.md", "ok");
    std::os::unix::fs::symlink(&outside, root.join("linkdir")).unwrap();
    std::os::unix::fs::symlink(outside.join("secret.md"), root.join("link.md")).unwrap();
    let (rels, _) = all(&root, 100);
    assert_eq!(rels, ["ok.md"]);
    for rel in ["linkdir/secret.md", "link.md"] {
        let e = read_chunk(&root, rel, 0, 4096).unwrap_err();
        assert!(e.starts_with("outside_root:") || e.starts_with("io:"), "{rel}: {e}");
    }
    // The heads batch reports it per file, never reads it.
    let h = read_heads(&root, &["link.md".to_string(), "ok.md".to_string()], 2048).unwrap();
    assert!(h[0].head.is_none() && h[0].error.is_some());
    assert_eq!(h[1].head.as_deref(), Some("ok"));
}

#[cfg(unix)]
#[test]
fn open_refuses_a_symlink_on_the_last_component() {
    let d = scratch("nofollow");
    mk(&d, "real.md", "x");
    std::os::unix::fs::symlink(d.join("real.md"), d.join("link.md")).unwrap();
    assert!(open_nofollow(&d.join("link.md")).is_err());
    assert!(open_nofollow(&d.join("real.md")).is_ok());
}

#[test]
fn hostile_relative_paths_are_rejected_before_touching_the_disk() {
    let root = scratch("hostile");
    mk(&root, "a.md", "x");
    for rel in ["", "/etc/passwd", "../a.md", "a/../a.md", "a//b.md", "./a.md", "a\\b.md", "a\0b.md", "C:/x.md", "a/./b.md"] {
        let e = read_chunk(&root, rel, 0, 4096).unwrap_err();
        assert!(e.starts_with("invalid_path:"), "{rel:?}: {e}");
    }
    assert!(list_page(&root, Some("../x"), 10).unwrap_err().starts_with("invalid_path:"));
}

#[test]
fn a_missing_or_too_broad_root_is_refused() {
    let _root_root = scratch("missing");
    let root = _root_root.join("nope");
    assert!(read_chunk(&root, "a.md", 0, 4096).unwrap_err().starts_with("no_root:"));
    assert!(list_page(&root, None, 10).is_err());
    for broad in ["/", "/usr", "/etc"] {
        let e = list_page(Path::new(broad), None, 10).unwrap_err();
        assert!(e.starts_with("invalid_root:") || e.starts_with("no_root:"), "{broad}: {e}");
    }
    assert!(canonical_root(Path::new("/")).is_err());
}

#[test]
fn chunked_reads_reassemble_exactly_and_never_split_a_character() {
    let root = scratch("chunks");
    let body: String = "あいう𝄞e\u{301}x\n".repeat(1500); // multi-byte, 4-byte, combining
    mk(&root, "big.md", &body);
    let mut text = String::new();
    let mut offset = 0u64;
    let mut chunks = 0;
    loop {
        let c = read_chunk(&root, "big.md", offset, 4097).unwrap();
        assert!(!c.text.contains('\u{FFFD}'), "chunk {chunks} split a character");
        text.push_str(&c.text);
        chunks += 1;
        match c.next_offset {
            Some(n) => {
                assert!(n > offset);
                offset = n;
            }
            None => break,
        }
    }
    assert!(chunks > 3);
    assert_eq!(text, body);
}

#[test]
fn invalid_utf8_is_replaced_not_fatal_and_offsets_are_bounded() {
    let root = scratch("badutf");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("bad.md"), [b'a', 0xff, 0xfe, b'b']).unwrap();
    let c = read_chunk(&root, "bad.md", 0, 4096).unwrap();
    assert_eq!(c.text, "a\u{FFFD}\u{FFFD}b");
    assert!(read_chunk(&root, "bad.md", 99, 4096).is_err());
    assert_eq!(read_chunk(&root, "bad.md", 4, 4096).unwrap().text, "");
}

#[test]
fn oversize_files_are_refused_and_requested_sizes_are_clamped() {
    let root = scratch("caps");
    mk(&root, "a.md", &"x".repeat(10_000));
    let c = read_chunk(&root, "a.md", 0, 1).unwrap(); // clamped up to the minimum chunk
    assert_eq!(c.text.len(), READ_MIN_BYTES);
    assert_eq!(c.next_offset, Some(READ_MIN_BYTES as u64));
    let c = read_chunk(&root, "a.md", 0, usize::MAX).unwrap(); // clamped down
    assert_eq!(c.text.len(), 10_000);
    assert_eq!(FILE_MAX_BYTES, 64 * 1024 * 1024);
}

#[test]
fn heads_are_bounded_per_file_and_per_batch() {
    let root = scratch("heads");
    mk(&root, "a.md", &format!("---\ntitle: A\n---\n{}", "x".repeat(20_000)));
    let h = read_heads(&root, &["a.md".to_string(), "gone.md".to_string()], 100_000).unwrap();
    assert_eq!(h[0].head.as_ref().unwrap().len(), HEAD_MAX_BYTES);
    assert!(h[0].head.as_ref().unwrap().starts_with("---\ntitle: A"));
    assert!(h[1].error.as_ref().unwrap().starts_with("not_found:"));
    let many: Vec<String> = (0..=HEADS_MAX_FILES).map(|i| format!("n{i}.md")).collect();
    assert!(read_heads(&root, &many, 2048).is_err());
}

#[test]
fn note_names() {
    for ok in ["a.md", "A.MD", "a.markdown", "raw.txt", "x.y.md", "slide.html"] {
        assert!(is_note_name(ok), "{ok}");
    }
    for bad in ["a.partial.md", ".md", "a", "a.png", "a.md.bak"] {
        assert!(!is_note_name(bad), "{bad}");
    }
}

/// 50k-note benchmark: `LLMIDE_NOTES_BENCH=1 cargo test --lib notes_fs -- --ignored --nocapture`.
#[test]
#[ignore]
fn bench_50k_notes() {
    let root = scratch("bench");
    let t = std::time::Instant::now();
    for m in 0..50 {
        let dir = root.join(format!("source/meetings/2026/{:02}", m % 12 + 1)).join(format!("g{m:02}"));
        fs::create_dir_all(&dir).unwrap();
        for i in 0..1000 {
            let body = format!(
                "---\nid: m-{m}-{i}\ntitle: Meeting {m}-{i}\nstarted_at: '2026-10-01T10:00:00Z'\nparticipants:\n- Alice\n- Bob\nplatform: meet\nlanguage: en\ntldr: []\n---\n\n## Transcript\n\n[10:00:01] **Alice**: hello {i}\n"
            );
            fs::write(dir.join(format!("2026-10-01-m{i:04}.md")), body).unwrap();
        }
    }
    println!("BENCH notes create 50000: {} ms", t.elapsed().as_millis());
    let t = std::time::Instant::now();
    let (rels, pages) = all(&root, MAX_PAGE);
    println!("BENCH notes list 50000: {} ms in {pages} pages ({} entries)", t.elapsed().as_millis(), rels.len());
    assert_eq!(rels.len(), 50_000);
    let t = std::time::Instant::now();
    let mut got = 0;
    for chunk in rels.chunks(HEADS_MAX_FILES) {
        got += read_heads(&root, chunk, 2048).unwrap().iter().filter(|h| h.head.is_some()).count();
    }
    println!("BENCH notes heads 50000: {} ms ({got} heads)", t.elapsed().as_millis());
    assert_eq!(got, 50_000);
    let t = std::time::Instant::now();
    let p = list_page(&root, Some(&rels[49_000]), MAX_PAGE).unwrap();
    println!("BENCH notes resume near the end: {} ms ({} entries)", t.elapsed().as_millis(), p.entries.len());
    let _ = fs::remove_dir_all(root.parent().unwrap());
}

