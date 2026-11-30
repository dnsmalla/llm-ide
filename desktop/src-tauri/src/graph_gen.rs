//! Generate a project's graph with the GraphKit TypeScript CLI (the schema-compatible sibling of the Mac's
//! Swift scanners), writing one file per mode: `system/graph/graph-code.json`, `graph-memory.json` or `graph-all.json`, which the Graph screen reads.
//!
//! Modes match the Mac's Code / InfiniteBrain / All: `code` scans the project, `memory` scans `llm-doc/`, and
//! `all` merges both canonical documents. Runs the bundled CLI with the bundled node; a dev build falls back to
//! the checkout. The page never chooses a path — the active project root and its llm-doc are host state.
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub use llmide_workspace_core::graph_gen::GraphGenerated;
use llmide_workspace_core::graph_gen::{self as core, GraphSpec, GraphTools, NO_LIMIT};
use tauri::Manager;

fn node_file() -> &'static str {
    if cfg!(windows) { "node.exe" } else { "node" }
}

/// The bundled CLI + node, or the checkout pair in a dev run. Both must exist.
fn toolchain(app: &tauri::AppHandle) -> Result<GraphTools, String> {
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

static RUNNING: AtomicBool = AtomicBool::new(false);
/// Set by `graph_cancel` while a run is in flight; the core's CLI run checks it and kills the generator.
static CANCEL: AtomicBool = AtomicBool::new(false);

fn generate(app: &tauri::AppHandle, mode: &str, target: Option<&str>, out: Option<&str>) -> Result<GraphGenerated, String> {
    let tools = toolchain(app)?;
    let root = crate::project::active_root().ok_or_else(|| "open a project before generating a graph".to_string())?;
    // The core owns the arguments, the output paths and the atomic install; the host supplies the tools and the root.
    let spec = GraphSpec { mode: mode.to_string(), target: target.map(str::to_string), out: out.map(str::to_string), auto: false };
    core::generate(&root, &tools, &spec, NO_LIMIT, &CANCEL)
}

/// True when a timer tick should run: off at 0, otherwise at or past the interval.
pub fn auto_due(minutes: u32, elapsed_secs: u64) -> bool {
    minutes > 0 && elapsed_secs >= u64::from(minutes) * 60
}

/// Background timer for Settings → Code Graph. It runs immediately on project open/switch and then every N
/// minutes, regenerating the code graph (the screen's default mode). File-watch debouncing and the memory
/// graph stay Mac-only for now.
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
            // The project is a server folder in SSH mode; the local active root is not the one to scan.
            if minutes == 0 || !enabled || crate::workspace_backend::is_ssh_mode() { last_root = None; continue; }
            let root = crate::project::active_root().map(|p| p.to_string_lossy().into_owned());
            let changed = root != last_root;
            if changed { last_root = root.clone(); last_run = Instant::now(); }
            if root.is_none() { continue; }
            if !changed && !auto_due(minutes, last_run.elapsed().as_secs()) { continue; }
            if RUNNING.load(Ordering::SeqCst) { continue; }
            let target = root.as_ref().and_then(|r| core::default_auto_target(Path::new(r)));
            let result = tauri::async_runtime::block_on(graph_generate(app.clone(), Some("code".into()), target, None));
            last_run = Instant::now();
            match result {
                Ok(_) => { let _ = tauri::Emitter::emit(&app, "graph-auto-updated", serde_json::json!({})); }
                Err(e) => eprintln!("graph auto-update: {e}"),
            }
        }
    });
}

#[tauri::command]
pub async fn graph_generate(app: tauri::AppHandle, mode: Option<String>, target: Option<String>, out: Option<String>) -> Result<GraphGenerated, String> {
    crate::workspace_backend::refuse_in_ssh_mode().map_err(|e| e.message)?;
    let mode = mode.unwrap_or_else(|| "code".into());
    let result = tauri::async_runtime::spawn_blocking(move || {
        // A manual/loop request waits for an in-flight auto run instead of failing the caller. The wait is
        // bounded so a wedged scan cannot queue requests forever.
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if !RUNNING.swap(true, Ordering::SeqCst) {
                CANCEL.store(false, Ordering::SeqCst);
                break;
            }
            if Instant::now() >= deadline { return Err("a graph generation is still running".into()); }
            std::thread::sleep(Duration::from_millis(100));
        }
        // Cleared on drop, so a panic inside `generate` cannot wedge every later run.
        struct Running;
        impl Drop for Running {
            fn drop(&mut self) { RUNNING.store(false, Ordering::SeqCst); }
        }
        let _running = Running;
        generate(&app, &mode, target.as_deref(), out.as_deref())
    }).await.map_err(|e| format!("graph task failed: {e}"));
    result?
}

/// Stop the running GraphKit child. The generate call returns its cancellation to the screen.
#[tauri::command]
pub fn graph_cancel() -> bool {
    if !RUNNING.load(Ordering::SeqCst) {
        return false;
    }
    CANCEL.store(true, Ordering::SeqCst);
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

    #[test]
    fn cancel_with_no_run_in_flight_reports_nothing_to_stop() {
        assert!(!graph_cancel());
    }
}
