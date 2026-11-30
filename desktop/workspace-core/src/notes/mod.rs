//! The Library's notes folder, as files: reads, the paged lister, and the note writes with their trash rule.
//!
//! The desktop reads and writes notes in the folder the Mac app uses, and an SSH server folder is served by the
//! helper with the same code. Nothing here knows which root it was given: the caller chooses and validates the
//! root (the desktop's host keeps the choice; the helper checks its open folder), then passes it in.
//!
//! - `access`: relative-path checks, the root canonicalisation, the hardened open (no symlink on the last component,
//!   the opened descriptor's real path must stay inside the root, hard links refused) and the note-name rule.
//! - `read`: bounded chunk reads, batched heads and the cursor-resumable lister.
//! - `write`: open-for-edit, compare-and-swap save, create, rename and delete-to-trash.
//! - `table`: the same operations as named host commands, run by the SSH helper against the open server project.
//!
//! Errors are `code: detail` strings. Codes: `no_root`, `invalid_root`, `outside_root`, `not_found`,
//! `not_downloaded`, `too_large`, `invalid_path`, `not_note`, `not_utf8`, `conflict`, `exists`, `hardlink`,
//! `not_regular`, `trash_unavailable`, `permission_denied`, `io`, `bom`, `budget`.

pub mod access;
pub mod read;
pub mod table;
pub mod write;
