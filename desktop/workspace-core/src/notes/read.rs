//! Reading side of the notes folder: bounded chunk reads, batched heads and the paged, cursor-resumable lister.
//!
//! Every function takes the already-chosen notes root. Which root that is (the active project's `llm-doc`, a
//! remembered folder, a server folder) is the caller's business, so the desktop and the SSH helper share this code.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::access::*;
use crate::fs::mtime_ms;

pub const MAX_PAGE: usize = 2000;
/// Files examined per `notes_list` call (matching or not), so a folder full of other files
/// cannot hold the call; the cursor then continues where it stopped.
pub const VISIT_BUDGET: usize = 20_000;
/// Deepest directory level listed.
pub const MAX_DEPTH: usize = 24;
pub const READ_DEFAULT_BYTES: usize = 256 * 1024;
pub const READ_MAX_BYTES: usize = 1024 * 1024;
pub const READ_MIN_BYTES: usize = 4 * 1024;
/// Files larger than this are refused outright.
pub const FILE_MAX_BYTES: u64 = 64 * 1024 * 1024;
/// `notes_heads`: files per call, bytes per file, and total bytes returned per call.
pub const HEADS_MAX_FILES: usize = 400;
pub const HEAD_MAX_BYTES: usize = 8 * 1024;
pub const HEADS_TOTAL_MAX: usize = 4 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct NoteEntry {
    /// Forward-slash path relative to the root (also on Windows).
    pub rel: String,
    pub size: u64,
    pub mtime_ms: i64,
    /// Not downloaded (iCloud stub or dataless file): listed, never read.
    pub placeholder: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ListPage {
    pub entries: Vec<NoteEntry>,
    /// Pass back to continue; `None` when the walk finished.
    pub next_cursor: Option<String>,
    /// Files examined in this call (for progress and benchmarks).
    pub visited: usize,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ReadChunk {
    pub rel: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub offset: u64,
    pub text: String,
    /// Offset for the next chunk; `None` at the end of the file.
    pub next_offset: Option<u64>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct NoteHead {
    pub rel: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub head: Option<String>,
    pub error: Option<String>,
}

// ---- read ------------------------------------------------------------------------------------

/// Reads up to `max_bytes` of `rel` starting at `offset`.
pub fn read_chunk(root: &Path, rel: &str, offset: u64, max_bytes: usize) -> Result<ReadChunk, String> {
    let max = max_bytes.clamp(READ_MIN_BYTES, READ_MAX_BYTES);
    let (mut file, meta) = open_in_root(root, rel)?;
    let size = meta.len();
    if offset > size {
        return Err(err("invalid_path", "offset is past the end of the file"));
    }
    file.seek(SeekFrom::Start(offset)).map_err(|e| err("io", e))?;
    let mut buf = Vec::with_capacity(max.min(size.saturating_sub(offset) as usize));
    // `take` bounds the read even if the file grows after fstat.
    file.take(max as u64).read_to_end(&mut buf).map_err(|e| err("io", format!("read failed: {e}")))?;
    let at_eof = offset + buf.len() as u64 >= size;
    let (text, used) = utf8_chunk(&buf, at_eof);
    let end = offset + used as u64;
    Ok(ReadChunk {
        rel: rel.to_string(),
        size,
        mtime_ms: mtime_ms(&meta) as i64,
        offset,
        text,
        next_offset: if end >= size { None } else { Some(end) },
    })
}

/// The first `head_max` bytes of each file (frontmatter and a little body), for classifying
/// and titling many notes without a read round trip each. Per-file failures are reported in
/// the entry, not as a whole-call error.
pub fn read_heads(root: &Path, rels: &[String], head_max: usize) -> Result<Vec<NoteHead>, String> {
    if rels.len() > HEADS_MAX_FILES {
        return Err(err("invalid_path", format!("at most {HEADS_MAX_FILES} files per call")));
    }
    let head_max = head_max.clamp(512, HEAD_MAX_BYTES);
    let mut out = Vec::with_capacity(rels.len());
    let mut total = 0usize;
    for rel in rels {
        if total >= HEADS_TOTAL_MAX {
            out.push(NoteHead { rel: rel.clone(), size: 0, mtime_ms: 0, head: None, error: Some(err("budget", "batch byte budget reached")) });
            continue;
        }
        let one = open_in_root(root, rel).and_then(|(file, meta)| {
            let mut buf = Vec::new();
            file.take(head_max as u64).read_to_end(&mut buf).map_err(|e| err("io", e))?;
            let at_eof = buf.len() as u64 >= meta.len();
            let (text, _) = utf8_chunk(&buf, at_eof);
            Ok((text, meta.len(), mtime_ms(&meta) as i64))
        });
        match one {
            Ok((text, size, m)) => {
                total += text.len();
                out.push(NoteHead { rel: rel.clone(), size, mtime_ms: m, head: Some(text), error: None });
            }
            Err(e) => out.push(NoteHead { rel: rel.clone(), size: 0, mtime_ms: 0, head: None, error: Some(e) }),
        }
    }
    Ok(out)
}

// ---- list ------------------------------------------------------------------------------------

pub const NOTE_EXTS: [&str; 4] = ["md", "markdown", "txt", "html"];

pub fn is_note_name(name: &str) -> bool {
    if name.ends_with(".partial.md") {
        return false;
    }
    match name.rsplit_once('.') {
        Some((stem, ext)) => !stem.is_empty() && NOTE_EXTS.contains(&ext.to_ascii_lowercase().as_str()),
        None => false,
    }
}

pub struct Item {
    /// Effective name (the real name for an iCloud stub).
    name: String,
    is_dir: bool,
    stub: bool,
}

pub struct Walk {
    limit: usize,
    budget: usize,
    visited: usize,
    out: Vec<NoteEntry>,
    last: Option<String>,
    stopped: bool,
}

impl Walk {
    fn walk(&mut self, dir: &Path, rel: &str, depth: usize, cursor: &[&str]) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        let mut items: Vec<Item> = Vec::new();
        for e in rd.flatten() {
            let Ok(name) = e.file_name().into_string() else { continue };
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_symlink() {
                continue; // never followed while listing
            }
            if ft.is_dir() {
                if !name.starts_with('.') && name != "node_modules" {
                    items.push(Item { name, is_dir: true, stub: false });
                }
            } else if ft.is_file() {
                if let Some(real) = name.strip_prefix('.').and_then(|n| n.strip_suffix(".icloud")).filter(|n| !n.is_empty()) {
                    items.push(Item { name: real.to_string(), is_dir: false, stub: true });
                } else if !name.starts_with('.') {
                    items.push(Item { name, is_dir: false, stub: false });
                }
            }
        }
        // A real file beats its own stub; order by name so a cursor can resume by path.
        items.sort_by(|a, b| a.name.cmp(&b.name).then(a.stub.cmp(&b.stub)));
        items.dedup_by(|b, a| a.name == b.name && !a.is_dir && !b.is_dir);

        let mut cursor = cursor;
        for it in items {
            if let Some(c0) = cursor.first().copied() {
                if it.name.as_str() < c0 {
                    continue;
                }
                if it.name == c0 {
                    if it.is_dir && cursor.len() > 1 {
                        let child_rel = join_rel(rel, &it.name);
                        self.walk(&dir.join(&it.name), &child_rel, depth + 1, &cursor[1..]);
                        if self.stopped {
                            return;
                        }
                    }
                    cursor = &[];
                    continue;
                }
                cursor = &[]; // past the resume point: the rest of this directory is new
            }
            let child_rel = join_rel(rel, &it.name);
            if it.is_dir {
                if depth + 1 <= MAX_DEPTH {
                    self.walk(&dir.join(&it.name), &child_rel, depth + 1, &[]);
                    if self.stopped {
                        return;
                    }
                }
                continue;
            }
            self.visited += 1;
            self.last = Some(child_rel.clone());
            if is_note_name(&it.name) {
                let path = if it.stub { dir.join(format!(".{}.icloud", it.name)) } else { dir.join(&it.name) };
                if let Ok(m) = std::fs::symlink_metadata(&path) {
                    let placeholder = it.stub || is_dataless(&m);
                    self.out.push(NoteEntry {
                        rel: child_rel,
                        size: if placeholder { 0 } else { m.len() },
                        mtime_ms: mtime_ms(&m) as i64,
                        placeholder,
                    });
                }
            }
            if self.out.len() >= self.limit || self.visited >= self.budget {
                self.stopped = true;
                return;
            }
        }
    }
}

pub fn join_rel(rel: &str, name: &str) -> String {
    if rel.is_empty() {
        name.to_string()
    } else {
        format!("{rel}/{name}")
    }
}

/// One page of note files under `root`, in stable path order, resuming after `cursor`.
pub fn list_page(root: &Path, cursor: Option<&str>, limit: usize) -> Result<ListPage, String> {
    let root = canonical_root(root)?;
    let limit = limit.clamp(1, MAX_PAGE);
    let segs: Vec<&str> = match cursor {
        None | Some("") => Vec::new(),
        Some(c) => rel_segments(c).map_err(|_| err("invalid_path", "bad cursor"))?,
    };
    let mut w = Walk { limit, budget: VISIT_BUDGET, visited: 0, out: Vec::new(), last: None, stopped: false };
    w.walk(&root, "", 0, &segs);
    Ok(ListPage {
        entries: w.out,
        next_cursor: if w.stopped { w.last } else { None },
        visited: w.visited,
    })
}

#[cfg(test)]
#[path = "read_tests.rs"]
mod tests;
