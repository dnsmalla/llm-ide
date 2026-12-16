//! Generate a project's graph with the GraphKit TypeScript CLI (the schema-compatible sibling of the Mac's
//! Swift scanners), writing one file per mode: `system/graph/graph-code.json`, `graph-memory.json` or `graph-all.json`, which the Graph screen reads.
//!
//! Modes match the Mac's Code / InfiniteBrain / All: `code` scans the project, `memory` scans `llm-doc/`, and
//! `all` merges both canonical documents. Runs the bundled CLI with the bundled node; a dev build falls back to
//! the checkout. The page never chooses a path — the active project root and its llm-doc are host state.
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub use llmide_workspace_core::graph_gen::GraphGenerated;
use llmide_workspace_core::graph_gen::{self as core, GraphSpec, GraphTools, NO_LIMIT};
use llmide_workspace_core::loops::jobs::{job_key, JobKind, JobReq};
use tauri::{Manager, Runtime};

use std::path::Path;
use std::sync::Mutex;

use crate::confirm::herr;
use crate::fs_ops::{FsError, R};
use crate::loop_backend;
use crate::ssh_workspace::{VERSION_CODE, VERSION_MESSAGE};
use crate::workspace_backend::{self, Connector, Remote};

fn node_file() -> &'static str {
    if cfg!(windows) { "node.exe" } else { "node" }
}

/// The bundled CLI + node, or the checkout pair in a dev run. Both must exist.
fn toolchain<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<GraphTools, String> {
    let resources = app.path().resource_dir().map_err(|e| format!("resource dir: {e}"))?;
    let bundled_node = resources.join("core").join("node").join(node_file());
    let bundled_cli = resources.join("core").join("root").join("graph-kit").join("bin").join("graph-kit.js");
    if bundled_node.is_file() && bundled_cli.is_file() {
        return Ok(GraphTools { node: bundled_node, cli: bundled_cli });
    }
    let root = crate::core_host::repo_root()?;
    let cli = root.join("graph-kit").join("bin").join("graph-kit.js");
    let node = crate::core_host::node_binary();
    if cli.is_file() {
        return Ok(GraphTools { node, cli });
    }
    Err("the GraphKit generator is not bundled and no checkout CLI was found".into())
}

/// One generation at a time on this computer. A helper run on the server has its own single-job key.
static RUNNING: AtomicBool = AtomicBool::new(false);
/// Set by `graph_cancel` while a local run is in flight; the core's CLI run checks it and kills the generator.
static CANCEL: AtomicBool = AtomicBool::new(false);

/// Holds the generation slot; releasing it on drop, so a panic inside a run cannot wedge later runs.
struct RunSlot;

impl Drop for RunSlot {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

/// Takes the generation slot. A manual or Loop request waits for an in-flight auto run instead of failing the caller;
/// the wait is bounded so a wedged scan cannot queue requests forever.
fn claim_slot() -> Result<RunSlot, String> {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if !RUNNING.swap(true, Ordering::SeqCst) {
            CANCEL.store(false, Ordering::SeqCst);
            return Ok(RunSlot);
        }
        if Instant::now() >= deadline {
            return Err("a graph generation is still running".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The local run on this computer: the active project root, generated with the core and the bundled tools.
fn generate_local<R: Runtime>(app: &tauri::AppHandle<R>, spec: &GraphSpec) -> Result<GraphGenerated, String> {
    let tools = toolchain(app)?;
    let root = crate::project::active_root().ok_or_else(|| "open a project before generating a graph".to_string())?;
    run_local(&root, &tools, spec)
}

/// Generates `spec` under `root` with `tools`, holding the generation slot. Split out so the core call is testable
/// without an app handle.
fn run_local(root: &Path, tools: &GraphTools, spec: &GraphSpec) -> Result<GraphGenerated, String> {
    let _slot = claim_slot()?;
    core::generate(root, tools, spec, NO_LIMIT, &CANCEL)
}

/// The key of the SSH graph job this app has started, from the moment its slot is taken until it returns. A Stop reads
/// it, so a Stop that arrives before the helper has the job still marks it (see `generate_remote`).
static REMOTE_KEY: Mutex<Option<String>> = Mutex::new(None);

/// Clears [`REMOTE_KEY`] when the SSH run returns, so a later Stop never names a job that has ended. It also clears
/// the key's stop mark: a Stop that arrived before the job registered leaves the mark behind when the run returns
/// early, and the next run of the same mode would otherwise be stopped as soon as it started.
struct RemoteKeySlot(String);

impl Drop for RemoteKeySlot {
    fn drop(&mut self) {
        *REMOTE_KEY.lock().unwrap_or_else(|p| p.into_inner()) = None;
        loop_backend::clear_cancel_mark(&self.0);
    }
}

/// The helper's own default for a graph job is 30 minutes, too short for code, memory and merge on a large repo. The
/// desktop has no limit, so the SSH run asks for the longest the helper allows (its clamp is one day).
pub(crate) const REMOTE_TIMEOUT_SECS: u64 = 86_400;

/// An older helper refuses a graph job whose `kind` it does not know: its request decode fails on the variant name.
/// That is the only refusal that means "the server part is older"; every other error keeps its own text.
fn older_helper_refusal(err: FsError) -> FsError {
    if err.code == "bad_request" && err.message.contains("unknown variant `graph`") {
        return FsError { code: VERSION_CODE, message: VERSION_MESSAGE.into() };
    }
    workspace_backend::older_helper(err)
}

/// The SSH run without a Loop run: the Graph screen's job. Tests use it; the Loop path always passes its run id.
#[cfg(test)]
pub(crate) fn generate_remote(remote: &Remote, connector: &dyn Connector, spec: GraphSpec) -> R<GraphGenerated> {
    generate_remote_for_run(remote, connector, spec, None)
}

/// [`generate_remote`] for a graph step of a Loop run. The job carries the run id, so the run's Stop reaches it through
/// the `<run>:` prefix of its key; a job without one is only stopped by the Graph screen's own Stop.
pub(crate) fn generate_remote_for_run(remote: &Remote, connector: &dyn Connector, spec: GraphSpec, run_id: Option<&str>) -> R<GraphGenerated> {
    let _slot = claim_slot().map_err(|message| herr("graph_failed", message))?;
    let req = JobReq {
        fix: false,
        kind: JobKind::Graph,
        stage_id: String::new(),
        loop_id: String::new(),
        rel: String::new(),
        // An id the Loop would never have issued is dropped, so it cannot shape the key.
        run_id: run_id.filter(|id| crate::loop_worktree::valid_run_id(id)).map(str::to_string),
        expected_hash: None,
        timeout_secs: Some(REMOTE_TIMEOUT_SECS),
        graph: Some(spec),
    };
    let key = job_key(&req);
    *REMOTE_KEY.lock().unwrap_or_else(|p| p.into_inner()) = Some(key.clone());
    let _key_slot = RemoteKeySlot(key);
    // A Stop that set the flag before the key was published is honoured here: nothing is sent to the helper.
    if CANCEL.load(Ordering::SeqCst) {
        return Err(herr("loop_failed", core::CANCELLED));
    }
    let started = loop_backend::remote_job(remote, connector, &req, None).map_err(older_helper_refusal)?;
    loop_backend::decode(started)
}

/// True when a timer tick should run: off at 0, otherwise at or past the interval.
pub fn auto_due(minutes: u32, elapsed_secs: u64) -> bool {
    minutes > 0 && elapsed_secs >= u64::from(minutes) * 60
}

/// Background timer for Settings → Code Graph. It runs immediately on project open/switch and then every N
/// minutes, regenerating the code graph (the screen's default mode). In SSH mode the server folder is the project and
/// the helper runs the same generation there. File-watch debouncing and the memory graph stay Mac-only for now.
pub fn start_auto(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut last_root: Option<String> = None;
        let mut last_minutes = u32::MAX;
        let mut last_run = Instant::now();
        loop {
            std::thread::sleep(Duration::from_secs(30));
            let launch = crate::prefs::launch();
            let enabled = launch.features.is_empty() || launch.features.iter().any(|f| f == "code_graph_3d");
            let minutes = crate::prefs::stored().graph_auto_update_minutes;
            if minutes != last_minutes { last_minutes = minutes; last_run = Instant::now(); }
            if minutes == 0 || !enabled { last_root = None; continue; }
            // The project is the open server folder in SSH mode; the local active root is not the one to scan there.
            let ssh = workspace_backend::is_ssh_mode();
            let root = if ssh {
                workspace_backend::remote().folder().map(|folder| folder.root)
            } else {
                crate::project::active_root().map(|p| p.to_string_lossy().into_owned())
            };
            let changed = root != last_root;
            if changed { last_root = root.clone(); last_run = Instant::now(); }
            if root.is_none() { continue; }
            if !changed && !auto_due(minutes, last_run.elapsed().as_secs()) { continue; }
            if RUNNING.load(Ordering::SeqCst) { continue; }
            // The default repo is resolved where the project is (here or on the server), so the refresh names no path.
            let result = tauri::async_runtime::block_on(graph_generate(app.clone(), Some("code".into()), None, None, Some(true), None));
            last_run = Instant::now();
            match result {
                Ok(_) => { let _ = tauri::Emitter::emit(&app, "graph-auto-updated", serde_json::json!({})); }
                Err(e) => eprintln!("graph auto-update: {e}"),
            }
        }
    });
}

/// Generates a graph on this computer, or on the SSH server's folder when SSH mode is on. `auto` asks for the project's
/// default repo instead of a named target (the Settings refresh); the UI never sends it.
#[tauri::command]
pub async fn graph_generate(app: tauri::AppHandle, mode: Option<String>, target: Option<String>, out: Option<String>, auto: Option<bool>, run_id: Option<String>) -> Result<GraphGenerated, String> {
    graph_generate_on(app, mode, target, out, auto, run_id).await
}

/// The switch behind the command, over any runtime so tests can drive it with a mock app. The command itself is a
/// one-line delegate because Tauri's command registration cannot take a generic command.
pub(crate) async fn graph_generate_on<R: Runtime>(app: tauri::AppHandle<R>, mode: Option<String>, target: Option<String>, out: Option<String>, auto: Option<bool>, run_id: Option<String>) -> Result<GraphGenerated, String> {
    let spec = GraphSpec {
        mode: mode.unwrap_or_else(|| "code".into()),
        target,
        out,
        auto: auto.unwrap_or(false),
    };
    let local = spec.clone();
    loop_backend::switch(
        move || generate_local(&app, &local),
        move |remote, connector| generate_remote_for_run(remote, connector, spec, run_id.as_deref()),
    )
    .await
    .map_err(loop_backend::LoopError::into_text)
}

/// Stop the running generation: the local generator, and in SSH mode the helper's graph job.
#[tauri::command]
pub fn graph_cancel() -> bool {
    if !RUNNING.load(Ordering::SeqCst) {
        return false;
    }
    CANCEL.store(true, Ordering::SeqCst);
    if workspace_backend::is_ssh_mode() {
        // Set the flag before reading the key: a run that publishes its key after this read sees the flag and stops.
        let key = REMOTE_KEY.lock().unwrap_or_else(|p| p.into_inner()).clone();
        if let Some(key) = key {
            // This command runs on the main thread, and the send can wait out the link's whole call timeout: the local
            // flag above is already set, so the send goes on its own thread.
            std::thread::spawn(move || {
                loop_backend::cancel_remote_key(Some(workspace_backend::remote()), &key);
            });
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_due_honours_off_and_the_interval() {
        assert!(!auto_due(0, 99_999));
        assert!(!auto_due(5, 299));
        assert!(auto_due(5, 300));
    }

    /// The run registry is process-wide: a test that starts a run and one that expects none in flight must not overlap.
    static RUN_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn cancel_with_no_run_in_flight_reports_nothing_to_stop() {
        let _run = RUN_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        assert!(!graph_cancel());
    }

    /// SSH Stop: the local flag is set and the command returns at once, even though the remote send has no live link
    /// to wait on here. The send itself runs on its own thread, so it cannot hold the main thread.
    #[test]
    fn cancel_in_ssh_mode_sets_the_local_flag_and_returns_at_once() {
        let _run = RUN_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let _mode = crate::core_host::process_mode_guard();
        crate::core_host::set_process_mode(2);
        RUNNING.store(true, Ordering::SeqCst);
        *REMOTE_KEY.lock().unwrap_or_else(|p| p.into_inner()) = Some("graph-cancel-test".into());
        let started = Instant::now();
        let stopped = graph_cancel();
        let elapsed = started.elapsed();
        let local_flag = CANCEL.load(Ordering::SeqCst);
        RUNNING.store(false, Ordering::SeqCst);
        CANCEL.store(false, Ordering::SeqCst);
        *REMOTE_KEY.lock().unwrap_or_else(|p| p.into_inner()) = None;
        crate::core_host::set_process_mode(0);
        assert!(stopped);
        assert!(local_flag, "the local stop is set before the remote send");
        assert!(elapsed < Duration::from_secs(5), "the command returned in {elapsed:?}");
    }

    #[test]
    fn an_older_helper_refusing_the_graph_kind_maps_to_the_version_message() {
        let refusal = FsError { code: "bad_request", message: "the argument `req` is missing or invalid: unknown variant `graph`".into() };
        let mapped = older_helper_refusal(refusal);
        assert_eq!((mapped.code, mapped.message.as_str()), (VERSION_CODE, VERSION_MESSAGE));
        let other = FsError { code: "bad_request", message: "the argument `req` is missing or invalid: missing field".into() };
        assert_eq!(older_helper_refusal(other).message, "the argument `req` is missing or invalid: missing field");
    }

    #[cfg(unix)]
    #[test]
    fn a_local_run_hands_the_spec_to_the_core_and_installs_the_graph() {
        let _run = RUN_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let dir = std::env::temp_dir().join(format!("llmide-host-graph-local-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cli = dir.join("fake-cli.js");
        std::fs::write(&cli, "out=\"\"\nwhile [ $# -gt 0 ]; do if [ \"$1\" = \"--out\" ]; then out=\"$2\"; fi; shift; done\nprintf '{\"nodes\":[{\"id\":\"a\"}],\"edges\":[]}' > \"$out\"\n").unwrap();
        let tools = GraphTools { node: "/bin/sh".into(), cli };
        let spec = GraphSpec { mode: "code".into(), ..GraphSpec::default() };
        let done = run_local(&dir, &tools, &spec).unwrap();
        assert_eq!((done.path.as_str(), done.nodes), ("system/graph/graph-code.json", 1));
        assert!(dir.join("system/graph/graph-code.json").is_file());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// `graph_generate` picks its side by SSH mode: the server's job in SSH mode, this computer's generator otherwise.
    /// Each side is checked against the call it must make, and the two must differ, so the check discriminates.
    #[test]
    fn the_graph_command_routes_by_ssh_mode() {
        let _mode = crate::core_host::process_mode_guard();
        let app = tauri::test::mock_app();
        let handle = app.handle().clone();
        let spec = GraphSpec { mode: "code".into(), ..GraphSpec::default() };
        crate::core_host::set_process_mode(0);
        let local_call = generate_local(&handle, &spec);
        let local = tauri::async_runtime::block_on(graph_generate_on(handle.clone(), Some("code".into()), None, None, None, None));
        assert_eq!(local, local_call, "local mode runs this computer's generator");
        crate::core_host::set_process_mode(2);
        let remote_call = generate_remote(crate::workspace_backend::remote(), &crate::workspace_backend::LinkConnector, spec);
        let ssh = tauri::async_runtime::block_on(graph_generate_on(handle, Some("code".into()), None, None, None, None));
        crate::core_host::set_process_mode(0);
        assert_eq!(ssh, remote_call.map_err(|e| e.message), "ssh mode runs the server's job");
        assert_ne!(ssh, local_call, "the two sides are distinguishable");
    }
}
