//! Loop host logic that needs no Tauri: reading `system/loop.json`, the fault reports, and running stages and git.
//!
//! The desktop host and the SSH workspace helper both run these, so the approval a command is bound to is derived by
//! the same code on either side, and a stage or git call behaves the same on either side. The host keeps what is
//! specific to it (the active project, the approval store, the cancel registry, the live-output sink).
//!
//! - `spec`: the stage and fault-report readers and the `command_hash` an approval is bound to.
//! - `exec`: the one stage runner (timeout, cancel, output cap, process-group kill).
//! - `exec_git`: the one git runner (repo overrides stripped, repo config guarded, deadline).
//! - `table`: the Loop's short commands (worktree, changes, environment, spec) behind one entry point, with the argument
//!   objects the UI sends; `commands::run` routes to it.
//! - `jobs`: the long jobs (stage, fault verify, environment setup), each re-checked against its approved command hash.
//! - `lint`: the known linters and their auto-fixers (the table shared with the page), used by the Factory baseline.

pub mod changes;
pub mod env_cache;
pub mod exec;
pub mod exec_git;
pub mod jobs;
pub mod lint;
pub mod spec;
pub mod table;
pub mod worktree;
pub mod worktree_git;
pub mod worktree_state;
#[cfg(test)]
pub(crate) mod worktree_test_support;

/// Lower-case hex SHA-256 of `bytes`: the one whole-buffer digest helper for both crates (file and note revisions,
/// Doc Gen revisions, project ids, deploy bundles). An approval is bound to this digest of the exact command text,
/// so the fingerprint must be computed the same way on the host and on the helper.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}
