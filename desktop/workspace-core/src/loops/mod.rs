//! Loop host logic that needs no Tauri: reading `system/loop.json` and the fault reports.
//!
//! The desktop host and the SSH workspace helper both run these readers, so the approval a command is bound to
//! is derived by the same code on either side. The host keeps what is specific to it (the active project, the
//! approval store, the process spawning).
//!
//! - `spec`: the stage and fault-report readers and the `command_hash` an approval is bound to.

pub mod spec;

/// Lower-case hex SHA-256 of `bytes`. An approval is bound to this digest of the exact command text, so the
/// fingerprint must be computed the same way on the host and on the helper.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}
