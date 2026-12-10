//! Desktop side of the graph-file read: the active project root is chosen by the host (environment or the opened
//! project), never by the webview. The confined read itself (`read_within`) is shared with the SSH helper and lives
//! in `llmide_workspace_core::project::graph`.

use std::path::PathBuf;

use base64::Engine;
use llmide_workspace_core::R;
use serde_json::json;

use crate::workspace_backend::{self, Connector, Remote};


pub(crate) use llmide_workspace_core::project::graph::{read_within_max, GRAPH_TOO_LARGE};

/// The largest graph file the host reads, from the user's Settings (`graphMaxMb`, MB). Read on every call, so a change applies at once.
/// A value saved by an older build (up to 4096) is held to today's limit.
pub(crate) fn graph_max_bytes() -> u64 {
    u64::from(crate::prefs::stored().graph_max_mb.min(crate::prefs::GRAPH_MAX_MB_LIMIT)) * 1024 * 1024
}

/// Debug builds only: used when neither `LLMIDE_POC_PROJECT_ROOT` nor `LLMIDE_POC_GRAPH` is set.
#[cfg(debug_assertions)]
const DEFAULT_PROJECT_REL: &str = "Desktop/LLM/code/affiliate";

/// SSH branch of `read_graph_file`: the helper reads `path` under the open server folder with `graph_read`.
/// The helper keeps the read inside that folder; the local root is never used.
pub(crate) fn ssh_read(remote: &Remote, connector: &dyn Connector, path: &str) -> R<String> {
    // A large graph cannot fit one helper line (the old answer was capped at 48 MiB). Ask for its
    // size, then fetch bounded base64 chunks; an older helper answers `unsupported`, so fall back
    // to the one-line `graph_read` and its own size error.
    let size = match workspace_backend::project_call_with(remote, connector, "graph_size", json!({"path": path})) {
        Ok(answer) => answer.as_u64().ok_or_else(crate::confirm::bad_answer)?,
        Err(error) if error.code == "unsupported" => {
            let answer = workspace_backend::project_call_with(remote, connector, "graph_read", json!({"path": path}))?;
            return answer.as_str().map(str::to_string).ok_or_else(crate::confirm::bad_answer);
        }
        Err(error) => return Err(error),
    };
    let max = graph_max_bytes();
    if size > max {
        return Err(crate::confirm::herr("too_large", GRAPH_TOO_LARGE));
    }
    const CHUNK: u64 = 8 * 1024 * 1024;
    let mut bytes = Vec::with_capacity(usize::try_from(size).unwrap_or(0));
    let mut offset = 0_u64;
    while offset < size {
        let length = CHUNK.min(size - offset);
        let answer = workspace_backend::project_call_with(remote, connector, "graph_read_range", json!({"path": path, "offset": offset, "length": length}))?;
        let encoded = answer.as_str().ok_or_else(crate::confirm::bad_answer)?;
        let chunk = base64::engine::general_purpose::STANDARD.decode(encoded).map_err(|e| crate::confirm::herr("bad_response", format!("graph chunk is not base64: {e}")))?;
        if chunk.len() as u64 != length {
            return Err(crate::confirm::herr("bad_response", "the server returned a short graph chunk"));
        }
        bytes.extend_from_slice(&chunk);
        offset += length;
    }
    // Each chunk opens the file again: a graph rewritten mid-read would join two files into one text.
    // shortcut: only a size change is caught (graph_size returns no mtime); a same-size rewrite still ends in a JSON
    // parse error the user can retry. Add mtime to the helper's graph_size answer if that ever matters.
    let after = workspace_backend::project_call_with(remote, connector, "graph_size", json!({"path": path}))?;
    if after.as_u64() != Some(size) {
        return Err(crate::confirm::herr("changed", "graph.json changed while it was being read; open the graph again"));
    }
    String::from_utf8(bytes).map_err(|e| crate::confirm::herr("bad_response", format!("graph.json is not UTF-8: {e}")))
}

/// The active project root: the folder opened through `project_open*` (host dialog).
/// Debug builds only fall back to `LLMIDE_POC_PROJECT_ROOT`, the parent of
/// `LLMIDE_POC_GRAPH`, then a default project under `$HOME`; a release
/// build has no environment or default root, so nothing is readable until the user
/// opens a project.
pub fn project_root() -> Option<PathBuf> {
    if let Some(active) = crate::project::active_root() {
        return Some(active);
    }
    #[cfg(debug_assertions)]
    {
        let env = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
        return env("LLMIDE_POC_PROJECT_ROOT")
            .or_else(|| env("LLMIDE_POC_GRAPH").and_then(|g| g.parent().map(std::path::Path::to_path_buf)))
            .or_else(|| env("HOME").map(|h| h.join(DEFAULT_PROJECT_REL)));
    }
    #[cfg(not(debug_assertions))]
    None
}
