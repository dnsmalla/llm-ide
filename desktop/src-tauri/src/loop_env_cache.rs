//! Host side of the Factory environment cache: the `loop_env_prepare` command and the native approval gate on the
//! setup command. The cache itself (keys, restore, save, the per-worktree PATH) lives in workspace-core, so the desktop
//! and the SSH helper run one copy.
//!
//! NOTE: the setup command is one more command in the Loop's native approval (`loop_approval.rs` lists it under
//! `ENV_CACHE_STAGE_ID`, pinned to its SHA-256), and it runs only on a cache miss. A hit is a plain copy made by the
//! core and needs no approval.

use std::path::Path;

use llmide_workspace_core::loops::env_cache::{prepare_with, EnvCacheSpec, EnvPrepare, SetupHooks};
pub(crate) use llmide_workspace_core::loops::env_cache::{apply_env, forget_env_use, read_spec, ENV_CACHE_STAGE_ID, ENV_CACHE_STAGE_NAME};

use crate::loop_approval::ApprovalStore;
use crate::loop_backend;
use crate::loop_runner::{clear_cancel, root_for, run_command_keyed};
use llmide_workspace_core::loops::exec::OutputSink;

/// Makes the run's environment ready. The approval is checked only when the setup command is about to run (a miss),
/// so a restore or an environment already in the worktree needs no token.
pub(crate) fn prepare_gated(root: &Path, worktree: &Path, run_id: &str, loop_id: &str, timeout_secs: Option<u64>, store: &ApprovalStore, token: Option<&str>) -> Result<EnvPrepare, String> {
    let begin = || clear_cancel(run_id);
    let authorize = |spec: &EnvCacheSpec, project: &Path, work: &Path| -> Result<(), String> {
        let token = token.ok_or_else(|| "the environment setup needs a native host approval before it can run".to_string())?;
        store.authorize_stage_at(token, project, work, loop_id, ENV_CACHE_STAGE_ID, &spec.setup, None, crate::confirm::now_ms())
    };
    // The host's own runner: the exit gate, the live output and the cancel registry apply to the setup command too.
    let run = |work: &Path, command: &str, timeout: Option<u64>| run_command_keyed(work, command, timeout, run_id);
    prepare_with(root, worktree, loop_id, timeout_secs, &SetupHooks { begin: &begin, authorize: &authorize, run: &run })
}

/// Tauri command. The run's own project and worktree come from `loop_worktree` (never from the page); the webview names
/// only the loop and carries the approval token minted for it. In SSH mode the setup runs on the server helper, and its
/// output reaches the screen live, as a stage's does.
#[tauri::command]
pub async fn loop_env_prepare(app: tauri::AppHandle, loop_id: String, run_id: String, approval_token: Option<String>, timeout_secs: Option<u64>) -> Result<EnvPrepare, String> {
    let sink = env_output_sink(app, &run_id);
    env_prepare(loop_id, run_id, approval_token, timeout_secs, Some(sink)).await
}

/// The live view of an SSH environment setup: each line goes to the screen as `loop-stage-output`, the event a remote
/// stage's output uses, under the setup's own stage id. The cap keeps a chatty install from flooding the webview.
fn env_output_sink(app: tauri::AppHandle, run_id: &str) -> OutputSink {
    let run = run_id.to_string();
    crate::loop_runner::capped_sink(move |text, stdout| {
        use tauri::Emitter;
        let _ = app.emit("loop-stage-output", loop_backend::output_payload(ENV_CACHE_STAGE_ID, Some(&run), stdout, text));
    })
}

/// `loop_env_prepare` with the live output sink given by the caller (none in tests, which have no app to emit to).
async fn env_prepare(loop_id: String, run_id: String, approval_token: Option<String>, timeout_secs: Option<u64>, sink: Option<OutputSink>) -> Result<EnvPrepare, String> {
    if !crate::loop_worktree::valid_run_id(&run_id) {
        return Err("invalid run id".into());
    }
    let (remote_loop, remote_run, remote_token) = (loop_id.clone(), run_id.clone(), approval_token.clone());
    loop_backend::switch(
        move || {
            let (project, work) = root_for(Some(&run_id))?;
            prepare_gated(&project, &work, &run_id, &loop_id, timeout_secs, crate::loop_approval::store(), approval_token.as_deref())
        },
        move |remote, connector| {
            let backend = loop_backend::backend_identity().map_err(loop_backend::approval_error)?;
            let grant = loop_backend::Grant { store: crate::loop_approval::store(), token: remote_token.as_deref(), backend: backend.as_deref(), now: crate::confirm::now_ms() };
            loop_backend::remote_env(remote, connector, &grant, &remote_loop, &remote_run, timeout_secs, sink)
        },
    )
    .await
}

#[cfg(test)]
use llmide_workspace_core::loops::env_cache::cache_root;

#[cfg(test)]
#[path = "loop_env_cache_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "loop_env_cache_e2e.rs"]
mod e2e;
