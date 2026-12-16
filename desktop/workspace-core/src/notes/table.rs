//! The notes commands the SSH helper serves: one table over this module's logic, named as the host names them.
//!
//! The helper runs these against the open server folder's `llm-doc`, the same first rule the desktop uses for a local
//! project. Arguments are the JSON object the host sends; results are the JSON the result types serialise to. Errors
//! keep the `code: detail` text the Library shows, carried as a code and a message on the wire, so the host can
//! rebuild the same text (see [`wire_text`]).

use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};

use super::access::{canonical_root, check_chosen_root, project_notes_dir, root_info};
use super::read::{list_page, read_chunk, read_heads, MAX_PAGE, READ_DEFAULT_BYTES};
use super::write::{create_note, delete_many, open_note, rename_note, save_note, CreateReq, SaveReq, Trasher};
use crate::commands::arg;
use crate::{FsError, R};

/// The notes commands, named as the host's Tauri commands are.
pub const NOTE_COMMANDS: [&str; 9] = [
    "notes_root_get",
    "notes_list",
    "notes_read",
    "notes_heads",
    "note_open",
    "note_save",
    "note_create",
    "note_rename",
    "notes_delete_many",
];

/// Every code a note error can carry. A code outside this list is not rebuilt, so it could not be shown as the
/// same text; [`from_text`] reports such a text as `io` with its whole message.
pub const NOTE_CODES: [&str; 24] = [
    "no_root",
    "invalid_root",
    "outside_root",
    "not_found",
    "not_downloaded",
    "too_large",
    "invalid_path",
    "not_note",
    "not_utf8",
    "conflict",
    "exists",
    "hardlink",
    "not_regular",
    "trash_unavailable",
    "permission_denied",
    "io",
    "bom",
    "budget",
    "changed",
    "not_a_directory",
    "protected_path",
    "unsupported_encoding",
    // Why: the host turns an older server part's `unsupported` answer into this code, so the Library shows the
    // "server part is older" text instead of the generic read failure.
    "server_outdated",
    // Why: a note write answered while another change holds the repository; the UI says to try again.
    "busy",
    // NOTE: "unsupported" is not a note code. The SSH client rewrites that code to "the server part is older", so a
    // note error carrying it would be misreported as a version mismatch.
];

pub fn is_notes_command(cmd: &str) -> bool {
    NOTE_COMMANDS.contains(&cmd)
}

/// Runs one notes command. `project` is the open folder, or `None` when none is open; `trasher` moves a deleted note to
/// the OS trash. A `root` argument names a folder the user chose on this server, and then the open folder is not needed.
pub fn run(project: Option<&Path>, cmd: &str, args: &Value, trasher: &dyn Trasher) -> R<Value> {
    match cmd {
        "notes_root_get" => {
            let found = notes_root(project, args)?;
            to_value(root_info(&found.root, found.from_project))
        }
        "notes_list" => {
            let root = notes_root(project, args)?.root;
            let cursor: Option<String> = opt(args, "cursor")?;
            let limit: Option<usize> = opt(args, "limit")?;
            to_value(from_text(list_page(&root, cursor.as_deref(), limit.unwrap_or(MAX_PAGE)))?)
        }
        "notes_read" => {
            let root = notes_root(project, args)?.root;
            let rel: String = arg(args, "rel")?;
            let offset: Option<u64> = opt(args, "offset")?;
            let max_bytes: Option<usize> = opt(args, "max_bytes")?;
            to_value(from_text(read_chunk(&root, &rel, offset.unwrap_or(0), max_bytes.unwrap_or(READ_DEFAULT_BYTES)))?)
        }
        "notes_heads" => {
            let root = notes_root(project, args)?.root;
            let rels: Vec<String> = arg(args, "rels")?;
            let max_bytes: Option<usize> = opt(args, "max_bytes")?;
            to_value(from_text(read_heads(&root, &rels, max_bytes.unwrap_or(2048)))?)
        }
        "note_open" => {
            let root = notes_root(project, args)?.root;
            let rel: String = arg(args, "rel")?;
            to_value(from_text(open_note(&root, &rel))?)
        }
        "note_save" => {
            let root = notes_root(project, args)?.root;
            let req: SaveReq = arg(args, "req")?;
            to_value(from_text(save_note(&root, &req))?)
        }
        "note_create" => {
            let root = notes_root(project, args)?.root;
            let req: CreateReq = arg(args, "req")?;
            to_value(from_text(create_note(&root, &req))?)
        }
        "note_rename" => {
            let root = notes_root(project, args)?.root;
            let from: String = arg(args, "from")?;
            let to: String = arg(args, "to")?;
            to_value(from_text(rename_note(&root, &from, &to))?)
        }
        "notes_delete_many" => {
            let root = notes_root(project, args)?.root;
            let rels: Vec<String> = arg(args, "rels")?;
            to_value(from_text(delete_many(&root, &rels, trasher))?)
        }
        _ => Err(FsError { code: "unsupported", message: format!("the helper does not run `{cmd}`") }),
    }
}

/// Where the notes are, in the same order as the desktop's own root. An open project's `llm-doc` comes first and never
/// falls back to a chosen folder. Only with no project open does the folder chosen on this server (`root`, re-checked
/// on every call) apply. Refused as `no_project` when neither is given.
fn notes_root(project: Option<&Path>, args: &Value) -> R<NotesRoot> {
    if let Some(project) = project {
        let notes = from_text(project_notes_dir(project))?;
        return Ok(NotesRoot { root: from_text(canonical_root(&notes))?, from_project: true });
    }
    if let Some(chosen) = opt::<String>(args, "root")? {
        return Ok(NotesRoot { root: from_text(check_chosen_root(Path::new(&chosen)))?, from_project: false });
    }
    Err(FsError { code: "no_project", message: "no project is open".into() })
}

/// The notes folder a command works in, and whether it is the open project's `llm-doc`.
struct NotesRoot {
    root: PathBuf,
    from_project: bool,
}

/// `notes_root_check {path}`: checks a folder the user picked on this server and answers its canonical path. Needs no
/// open folder, because the user is choosing the folder the notes will live in.
pub fn check_root(args: &Value) -> R<Value> {
    let path: String = arg(args, "path")?;
    let root = from_text(check_chosen_root(Path::new(&path)))?;
    Ok(json!({ "root": root.to_string_lossy() }))
}

/// The text a note error has always shown (`code: detail`), rebuilt from a wire error. A code outside
/// [`NOTE_CODES`] is a link or helper fault and keeps only its message, as the other Explorer commands do.
pub fn wire_text(error: &FsError) -> String {
    if NOTE_CODES.contains(&error.code) {
        format!("{}: {}", error.code, error.message)
    } else {
        error.message.clone()
    }
}

/// Turns a note function's `code: detail` text into a wire error with a static code.
pub fn from_text<T>(result: Result<T, String>) -> R<T> {
    result.map_err(|text| {
        if let Some((code, message)) = text.split_once(": ") {
            if let Some(known) = NOTE_CODES.iter().find(|c| **c == code) {
                return FsError { code: known, message: message.to_string() };
            }
        }
        FsError { code: "io", message: text }
    })
}

/// An optional argument: absent or null is `None`, any other value must fit `T`.
fn opt<T: DeserializeOwned>(args: &Value, key: &str) -> R<Option<T>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value.clone()).map(Some).map_err(|e| FsError {
            code: "invalid_path",
            message: format!("{key}: {e}"),
        }),
    }
}

fn to_value<T: Serialize>(value: T) -> R<Value> {
    serde_json::to_value(value).map_err(|e| FsError { code: "io", message: format!("answer: {e}") })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_codes_round_trip_to_the_same_text() {
        let text = "conflict: the note changed on disk";
        let wire = from_text::<()>(Err(text.to_string())).unwrap_err();
        assert_eq!(wire.code, "conflict");
        assert_eq!(wire_text(&wire), text);
    }

    #[test]
    fn an_unknown_code_is_io_and_keeps_its_whole_text() {
        let wire = from_text::<()>(Err("weird: text".to_string())).unwrap_err();
        assert_eq!(wire.code, "io");
        assert_eq!(wire.message, "weird: text");
    }

    #[test]
    fn an_outdated_server_part_keeps_its_code_on_the_wire() {
        let outdated = FsError { code: "server_outdated", message: "The server part is older.".into() };
        assert_eq!(wire_text(&outdated), "server_outdated: The server part is older.");
        assert_eq!(from_text::<()>(Err(wire_text(&outdated))).unwrap_err().code, "server_outdated");
    }

    #[test]
    fn a_busy_answer_keeps_its_code_so_the_ui_can_say_try_again() {
        let busy = FsError { code: "busy", message: "Another change is running.".into() };
        assert_eq!(wire_text(&busy), "busy: Another change is running.");
        assert_eq!(from_text::<()>(Err("busy: Another change is running.".into())).unwrap_err().code, "busy");
    }

    #[test]
    fn a_link_fault_keeps_only_its_message() {
        let fault = FsError { code: "lost", message: "The link to the server dropped.".into() };
        assert_eq!(wire_text(&fault), "The link to the server dropped.");
    }

    #[test]
    fn a_note_text_starting_unsupported_is_not_rewritten_as_an_older_server() {
        assert!(!NOTE_CODES.contains(&"unsupported"));
        let mapped = from_text::<()>(Err("unsupported: a stray note message".into())).unwrap_err();
        assert_eq!(mapped.code, "io", "only the server's own unsupported answer means an older server");
    }

    #[test]
    fn other_commands_are_unsupported_here() {
        let trash = crate::trash::tests::FakeTrash::refusing();
        let e = run(Some(Path::new("/")), "fs_list_dir", &Value::Null, &trash).unwrap_err();
        assert_eq!(e.code, "unsupported");
    }

    #[test]
    fn a_project_without_llm_doc_is_no_root() {
        let dir = std::env::temp_dir().join(format!("llmide-notes-table-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let trash = crate::trash::tests::FakeTrash::refusing();
        let e = run(Some(&dir), "notes_list", &Value::Null, &trash).unwrap_err();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(e.code, "no_root");
    }

    /// A folder under the real temp dir (never "too broad") holding `reports`, canonical so it compares directly.
    fn chosen_folder(name: &str) -> std::path::PathBuf {
        let base = std::env::temp_dir().join(format!("llmide-notes-chosen-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("reports")).unwrap();
        std::fs::canonicalize(&base).unwrap()
    }

    #[test]
    fn check_command_answers_the_canonical_folder() {
        let base = chosen_folder("check");
        let reply = check_root(&json!({"path": base.join("reports").to_string_lossy()})).unwrap();
        assert_eq!(reply["root"], base.join("reports").to_string_lossy().as_ref());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_chosen_root_serves_notes_without_an_open_project() {
        let base = chosen_folder("serve");
        let notes = base.join("reports");
        std::fs::write(notes.join("a.md"), "hi").unwrap();
        let trash = crate::trash::tests::FakeTrash::refusing();
        let args = json!({"root": notes.to_string_lossy()});
        assert!(run(None, "notes_list", &args, &trash).unwrap().to_string().contains("a.md"));
        let info = run(None, "notes_root_get", &args, &trash).unwrap();
        assert_eq!(info["root"], notes.to_string_lossy().as_ref());
        assert_eq!(info["project"], false, "a chosen folder is not the project's llm-doc");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_chosen_root_is_checked_again_on_every_call() {
        let base = chosen_folder("recheck");
        let notes = base.join("reports");
        let trash = crate::trash::tests::FakeTrash::refusing();
        let args = json!({"root": notes.to_string_lossy()});
        assert!(run(None, "notes_list", &args, &trash).is_ok());
        std::fs::remove_dir_all(&notes).unwrap();
        assert_eq!(run(None, "notes_list", &args, &trash).unwrap_err().code, "invalid_root", "a root deleted after it was chosen");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn an_open_projects_llm_doc_wins_over_a_chosen_root() {
        // Why: the desktop's own order (local current_root): an open project's llm-doc comes first and never falls back.
        let base = chosen_folder("order");
        let project = base.join("project");
        std::fs::create_dir_all(project.join("llm-doc")).unwrap();
        let chosen = base.join("reports");
        std::fs::write(chosen.join("chosen.md"), "x").unwrap();
        let trash = crate::trash::tests::FakeTrash::refusing();
        let args = json!({"root": chosen.to_string_lossy()});
        let info = run(Some(&project), "notes_root_get", &args, &trash).unwrap();
        assert_eq!(info["root"], std::fs::canonicalize(project.join("llm-doc")).unwrap().to_string_lossy().as_ref());
        assert_eq!(info["project"], true);
        assert!(!run(Some(&project), "notes_list", &args, &trash).unwrap().to_string().contains("chosen.md"));
        std::fs::remove_dir_all(&project).unwrap();
        // No llm-doc in the open project: refused, and the chosen folder is NOT used as a fallback.
        assert_eq!(run(Some(&project), "notes_list", &args, &trash).unwrap_err().code, "no_root");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn no_open_project_and_no_chosen_root_is_no_project() {
        let trash = crate::trash::tests::FakeTrash::refusing();
        assert_eq!(run(None, "notes_list", &Value::Null, &trash).unwrap_err().code, "no_project");
    }
}
