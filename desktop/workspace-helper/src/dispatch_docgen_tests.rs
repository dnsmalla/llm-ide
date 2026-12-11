// Doc Gen output commands through the dispatcher: `docgen_dir_check` and `docgen_write`. Included into the dispatcher's
// test module, so it shares that module's fixture and helpers. Neither command needs an open folder: the destination is
// an absolute folder the user picked on the server, and a document may be written there with no project open.

fn docgen_write_line(id: u64, dir: &Path, name: &str, text: &str, expected: Option<&str>) -> String {
    let mut args = json!({"dir": dir.to_string_lossy(), "name": name, "text": text});
    if let Some(hash) = expected {
        args["expectedHash"] = json!(hash);
    }
    json!({"id": id, "cmd": "docgen_write", "args": args}).to_string()
}

/// A Doc Gen write the way production runs it: `main` hands it to `run_in_background`, never to `handle_request`, so
/// the tests must take that same path, or they would exercise a route the helper does not have.
fn write_call(f: &Fixture, line: &str) -> Value {
    let req = parse_request(line.as_bytes()).expect("the test request is valid JSON");
    let id = req.id;
    run_in_background(&f.session, req);
    reply_to(&f.captured, id)
}

#[test]
fn docgen_write_saves_into_an_absolute_folder_with_no_project_open() {
    let f = Fixture::new("docgen-write-plain");
    let out = f.home.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let saved = ok_of(&write_call(&f, &docgen_write_line(1, &out, "plan", "# plan", None))).clone();
    assert_eq!(saved["name"], "plan.md");
    assert_eq!(saved["size"], 6);
    assert_eq!(std::fs::read_to_string(out.join("plan.md")).unwrap(), "# plan");
    assert!(saved.get("path").is_none(), "the reply never carries the folder path");
}

#[test]
fn docgen_write_is_create_only_then_compare_and_swap() {
    let f = Fixture::new("docgen-write-cas");
    let out = f.home.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let first = ok_of(&write_call(&f, &docgen_write_line(1, &out, "x", "one", None))).clone();
    assert_eq!(code_of(&write_call(&f, &docgen_write_line(2, &out, "x", "two", None))), "exists");
    let hash = first["hash"].as_str().unwrap().to_string();
    let second = ok_of(&write_call(&f, &docgen_write_line(3, &out, "x", "two", Some(&hash)))).clone();
    assert_ne!(second["hash"], first["hash"]);
    assert_eq!(code_of(&write_call(&f, &docgen_write_line(4, &out, "x", "three", Some(&hash)))), "conflict");
    assert_eq!(std::fs::read_to_string(out.join("x.md")).unwrap(), "two");
}

#[test]
fn docgen_write_refuses_a_relative_folder() {
    let f = Fixture::new("docgen-write-relative");
    assert_eq!(code_of(&write_call(&f, &docgen_write_line(1, Path::new("out"), "x", "x", None))), "invalid_path");
}

#[test]
fn docgen_write_refuses_a_symlink_target() {
    let f = Fixture::new("docgen-write-symlink");
    let out = f.home.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let outside = f.outside.join("keep.md");
    std::fs::write(&outside, "keep").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, out.join("link.md")).unwrap();
    #[cfg(unix)]
    assert_eq!(code_of(&write_call(&f, &docgen_write_line(1, &out, "link", "x", None))), "invalid_path");
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "keep");
}

#[test]
fn docgen_dir_check_returns_the_canonical_folder_and_its_name() {
    let mut f = Fixture::new("docgen-dir-check");
    let out = f.home.join("reports");
    std::fs::create_dir_all(&out).unwrap();
    let reply = ok_of(&f.call(&json!({"id": 1, "cmd": "docgen_dir_check", "args": {"path": out.to_string_lossy()}}).to_string())).clone();
    assert_eq!(reply["name"], "reports");
    assert_eq!(reply["path"], std::fs::canonicalize(&out).unwrap().to_string_lossy().as_ref());
    let missing = f.home.join("missing");
    assert_eq!(code_of(&f.call(&json!({"id": 2, "cmd": "docgen_dir_check", "args": {"path": missing.to_string_lossy()}}).to_string())), "invalid_root");
    assert_eq!(code_of(&f.call(&json!({"id": 3, "cmd": "docgen_dir_check", "args": {"path": "reports"}}).to_string())), "invalid_path");
}

#[test]
fn docgen_dir_check_refuses_a_too_broad_folder_as_the_library_does() {
    // Why: Doc Gen and the Library share one folder rule, so the home folder is refused by both.
    let mut f = Fixture::new("docgen-dir-check-broad");
    let line = json!({"id": 1, "cmd": "docgen_dir_check", "args": {"path": f.home.to_string_lossy()}}).to_string();
    assert_eq!(code_of(&f.call(&line)), "invalid_root", "the home folder itself is too broad");
}

#[test]
fn docgen_write_runs_off_the_queue_so_a_large_save_does_not_hold_other_requests() {
    let mut f = Fixture::new("docgen-write-background");
    let out = f.home.join("out");
    std::fs::create_dir_all(&out).unwrap();
    // A large document: writing it and syncing it takes long enough that the queue would wait on it if it ran inline.
    let text = "x".repeat(16 * 1024 * 1024);
    let req = parse_request(docgen_write_line(7, &out, "big", &text, None).as_bytes()).unwrap();
    assert!(runs_in_background(&req), "a Doc Gen write runs on its own thread");
    run_in_background(&f.session, req);
    // The queue moved on at once: a short Explorer request is answered whatever the write is doing.
    let hello = f.call(&json!({"id": 8, "cmd": "hello"}).to_string());
    assert!(hello.get("ok").is_some(), "{hello}");
    // The write answers by its own id, and it needed no open folder.
    let reply = reply_to(&f.captured, 7);
    assert_eq!(reply["ok"]["name"], "big.md", "{reply}");
    assert_eq!(std::fs::metadata(out.join("big.md")).unwrap().len(), text.len() as u64);
}

#[test]
fn two_revisions_naming_one_hash_cannot_both_win() {
    let f = Fixture::new("docgen-write-cas-race");
    let out = f.home.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let first = ok_of(&write_call(&f, &docgen_write_line(1, &out, "doc", "base", None))).clone();
    let mut hash = first["hash"].as_str().unwrap().to_string();
    // Each round races two revisions that name the same current hash. The one that lands first changes the file, so
    // the other must be refused as a conflict; a race that lets both through would overwrite the first silently.
    let mut id = 10;
    for round in 0..6 {
        let text_a = format!("revision a {round} {}", "a".repeat(4 * 1024 * 1024));
        let text_b = format!("revision b {round} {}", "b".repeat(4 * 1024 * 1024));
        let req_a = parse_request(docgen_write_line(id, &out, "doc", &text_a, Some(&hash)).as_bytes()).unwrap();
        let req_b = parse_request(docgen_write_line(id + 1, &out, "doc", &text_b, Some(&hash)).as_bytes()).unwrap();
        run_in_background(&f.session, req_a);
        run_in_background(&f.session, req_b);
        let reply_a = reply_to(&f.captured, id);
        let reply_b = reply_to(&f.captured, id + 1);
        id += 2;
        let winners: Vec<&Value> = [&reply_a, &reply_b].into_iter().filter(|r| r.get("ok").is_some()).collect();
        assert_eq!(winners.len(), 1, "round {round}: exactly one revision may land, got {reply_a} and {reply_b}");
        let loser = if reply_a.get("ok").is_some() { &reply_b } else { &reply_a };
        assert_eq!(code_of(loser), "conflict", "round {round}: the loser is a conflict, got {loser}");
        hash = winners[0]["ok"]["hash"].as_str().unwrap().to_string();
    }
}

#[test]
fn background_notes_reads_and_docgen_writes_refuse_the_server_install() {
    let f = Fixture::new("bg-server-dir");
    let data = f.home.join(".llmide-server/data");
    std::fs::create_dir_all(&data).unwrap();
    for (id, cmd) in [(1, "notes_list"), (2, "notes_heads")] {
        let line = json!({"id": id, "cmd": cmd, "args": {"root": data.to_string_lossy()}}).to_string();
        assert_eq!(code_of(&write_call(&f, &line)), "server_folder", "{cmd}");
    }
    assert_eq!(code_of(&write_call(&f, &docgen_write_line(3, &data, "plan", "# plan", None))), "server_folder");
    assert!(!data.join("plan.md").exists(), "a refused write wrote nothing");
}
