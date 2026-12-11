// Notes through the dispatcher: the `notes_root_check` command and the `root` argument that names a folder the user
// chose on this server. Included into the dispatcher's test module, so it shares that module's fixture.

fn chosen_folder(f: &Fixture, name: &str) -> PathBuf {
    let dir = f.home.join(name);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn notes_root_check_answers_the_canonical_folder_with_no_folder_open() {
    let mut f = Fixture::new("notes-check");
    let notes = chosen_folder(&f, "reports");
    let reply = f.call(&json!({"id": 1, "cmd": "notes_root_check", "args": {"path": notes.to_string_lossy()}}).to_string());
    assert_eq!(ok_of(&reply)["root"], std::fs::canonicalize(&notes).unwrap().to_string_lossy().as_ref());
}

#[test]
fn notes_root_check_refuses_a_file_a_missing_folder_and_a_relative_path() {
    let mut f = Fixture::new("notes-check-bad");
    let file = f.home.join("a.txt");
    std::fs::write(&file, "x").unwrap();
    for (id, path) in [(1, file.to_string_lossy().into_owned()), (2, f.home.join("gone").to_string_lossy().into_owned())] {
        let line = json!({"id": id, "cmd": "notes_root_check", "args": {"path": path}}).to_string();
        assert_eq!(code_of(&f.call(&line)), "invalid_root", "{path}");
    }
    let relative = json!({"id": 3, "cmd": "notes_root_check", "args": {"path": "reports"}}).to_string();
    assert_eq!(code_of(&f.call(&relative)), "invalid_path");
}

#[test]
fn notes_root_check_refuses_a_too_broad_folder() {
    let mut f = Fixture::new("notes-check-broad");
    let line = json!({"id": 1, "cmd": "notes_root_check", "args": {"path": f.home.to_string_lossy()}}).to_string();
    assert_eq!(code_of(&f.call(&line)), "invalid_root", "the home folder itself is too broad");
}

#[cfg(unix)]
#[test]
fn notes_root_check_follows_a_link_to_an_allowed_folder() {
    // Why: the same rule as this computer: the link's real target is the notes folder.
    let mut f = Fixture::new("notes-check-link");
    let link = f.home.join("linked");
    std::os::unix::fs::symlink(&f.outside, &link).unwrap();
    let line = json!({"id": 1, "cmd": "notes_root_check", "args": {"path": link.to_string_lossy()}}).to_string();
    assert_eq!(ok_of(&f.call(&line))["root"], std::fs::canonicalize(&f.outside).unwrap().to_string_lossy().as_ref());
}

#[cfg(unix)]
#[test]
fn notes_root_check_refuses_a_link_to_a_too_broad_target() {
    let mut f = Fixture::new("notes-check-link-broad");
    let link = f.home.join("root-link");
    std::os::unix::fs::symlink("/", &link).unwrap();
    let line = json!({"id": 1, "cmd": "notes_root_check", "args": {"path": link.to_string_lossy()}}).to_string();
    assert_eq!(code_of(&f.call(&line)), "invalid_root");
}

#[test]
fn a_chosen_notes_root_serves_notes_with_no_folder_open() {
    let mut f = Fixture::new("notes-chosen");
    let notes = chosen_folder(&f, "reports");
    std::fs::write(notes.join("a.md"), "hi").unwrap();
    let line = json!({"id": 1, "cmd": "notes_list", "args": {"root": notes.to_string_lossy()}}).to_string();
    assert!(ok_of(&f.call(&line)).to_string().contains("a.md"));
}

#[test]
fn a_chosen_notes_root_is_checked_again_on_every_call() {
    let mut f = Fixture::new("notes-recheck");
    let notes = chosen_folder(&f, "reports");
    let line = json!({"id": 1, "cmd": "notes_list", "args": {"root": notes.to_string_lossy()}}).to_string();
    ok_of(&f.call(&line));
    std::fs::remove_dir_all(&notes).unwrap();
    let again = json!({"id": 2, "cmd": "notes_list", "args": {"root": notes.to_string_lossy()}}).to_string();
    assert_eq!(code_of(&f.call(&again)), "invalid_root", "a folder deleted after it was chosen is refused");
}

#[test]
fn the_default_notes_root_still_needs_an_open_folder() {
    let mut f = Fixture::new("notes-default");
    assert_eq!(code_of(&f.call(r#"{"id":1,"cmd":"notes_list","args":{}}"#)), "no_project");
}

#[test]
fn a_chosen_notes_root_read_runs_in_the_background_and_is_checked_there() {
    // Why: a notes read runs on a worker thread; the chosen folder must reach it without an open folder too.
    let f = Fixture::new("notes-background");
    let notes = chosen_folder(&f, "reports");
    std::fs::write(notes.join("b.md"), "hi").unwrap();
    let req = parse_request(json!({"id": 41, "cmd": "notes_list", "args": {"root": notes.to_string_lossy()}}).to_string().as_bytes()).unwrap();
    assert!(runs_in_background(&req));
    run_in_background(&f.session, req);
    let reply = reply_to(&f.captured, 41);
    assert!(reply["ok"].to_string().contains("b.md"), "{reply}");
}

#[test]
fn an_open_projects_llm_doc_wins_over_a_chosen_root_on_the_server() {
    // Why: the same order as the desktop. The open folder's llm-doc comes first; the chosen folder waits for no folder.
    let mut f = Fixture::new("notes-order");
    let project = f.open_project();
    std::fs::create_dir_all(project.join("llm-doc")).unwrap();
    let chosen = chosen_folder(&f, "reports");
    let line = json!({"id": 1, "cmd": "notes_root_get", "args": {"root": chosen.to_string_lossy()}}).to_string();
    let info = ok_of(&f.call(&line)).clone();
    assert_eq!(info["root"], std::fs::canonicalize(project.join("llm-doc")).unwrap().to_string_lossy().as_ref());
    assert_eq!(info["project"], true);
}

#[test]
fn a_chosen_root_applies_only_when_no_folder_is_open() {
    let mut f = Fixture::new("notes-order-none");
    let chosen = chosen_folder(&f, "reports");
    let line = json!({"id": 1, "cmd": "notes_root_get", "args": {"root": chosen.to_string_lossy()}}).to_string();
    let info = ok_of(&f.call(&line)).clone();
    assert_eq!(info["root"], std::fs::canonicalize(&chosen).unwrap().to_string_lossy().as_ref());
    assert_eq!(info["project"], false);
}

#[test]
fn notes_and_docgen_folders_refuse_the_server_install() {
    let mut f = Fixture::new("notes-server-dir");
    let data = f.home.join(".llmide-server/data");
    std::fs::create_dir_all(&data).unwrap();
    let path = data.to_string_lossy().into_owned();
    for (id, cmd) in [(1, "notes_root_check"), (2, "docgen_dir_check")] {
        let line = json!({"id": id, "cmd": cmd, "args": {"path": path}}).to_string();
        assert_eq!(code_of(&f.call(&line)), "server_folder", "{cmd}");
    }
}
