use super::*;
use std::cell::{Cell, RefCell};

fn strings(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_string()).collect()
}

#[test]
fn off_to_on_asks_only_when_a_switch_is_turned_on() {
    let asked = Cell::new(0);
    assert!(gate_off_to_on(false, Some(true), || { asked.set(asked.get() + 1); true }, "refused").is_ok());
    assert_eq!(asked.get(), 1, "the one off-to-on change asks");
    for (current, requested) in [(true, Some(true)), (true, Some(false)), (false, Some(false)), (true, None), (false, None)] {
        assert!(gate_off_to_on(current, requested, || -> bool { panic!("must not ask") }, "refused").is_ok(), "{current} {requested:?}");
    }
}

#[test]
fn a_declined_switch_is_refused_with_its_own_text() {
    let err = gate_off_to_on(false, Some(true), || false, "remote edits were not enabled").unwrap_err();
    assert_eq!(err.code, "cancelled");
    assert_eq!(err.message, "remote edits were not enabled");
    let tls = gate_host_api_tls(false, Some(true), || false).unwrap_err();
    assert_eq!(tls.message, "pairing on the local network was not enabled", "the TLS gate keeps its text");
}

#[test]
fn web_origins_ask_only_for_an_origin_that_is_new() {
    let current = strings(&["https://a.example.com"]);
    let seen = RefCell::new(Vec::new());
    let list = strings(&["https://a.example.com", "https://b.example.com", "not a url"]);
    let ask = |added: &[String]| {
        seen.borrow_mut().extend_from_slice(added);
        true
    };
    assert!(gate_new_web_origins(&current, Some(&list), ask).is_ok());
    assert_eq!(seen.borrow().as_slice(), ["https://b.example.com"], "only the added origin is passed");
}

#[test]
fn removing_unchanged_or_absent_web_origins_never_asks() {
    let current = strings(&["https://a.example.com", "https://b.example.com"]);
    let never = |_: &[String]| -> bool { panic!("must not ask") };
    assert!(gate_new_web_origins(&current, Some(&strings(&["https://a.example.com"])), never).is_ok(), "removal");
    assert!(gate_new_web_origins(&current, Some(&current.clone()), never).is_ok(), "unchanged");
    assert!(gate_new_web_origins(&current, None, never).is_ok(), "absent");
    assert!(gate_new_web_origins(&current, Some(&strings(&["not a url"])), never).is_ok(), "invalid entries add nothing");
}

#[test]
fn a_declined_web_origin_change_is_refused() {
    let list = strings(&["https://c.example.com"]);
    let err = gate_new_web_origins(&[], Some(&list), |_| false).unwrap_err();
    assert_eq!(err.code, "cancelled");
    assert_eq!(err.message, "the web origins were not changed");
}

#[test]
fn the_web_origins_text_is_capped_and_says_so() {
    let short = web_origins_text(&strings(&["https://a.example.com"]));
    assert_eq!(short, "These web addresses will be able to pair with this app: https://a.example.com");
    let many: Vec<String> = (0..10).map(|i| format!("https://{}.{}.example.com", "a".repeat(60), i)).collect();
    let long = web_origins_text(&many);
    assert!(long.ends_with("..."), "{long}");
    assert!(long.len() < 400, "{long}");
}

#[test]
fn turns_on_is_the_only_case_that_asks_for_a_switch() {
    assert!(turns_on(false, Some(true)));
    for (current, requested) in [(true, Some(true)), (true, Some(false)), (false, Some(false)), (true, None), (false, None)] {
        assert!(!turns_on(current, requested), "{current} {requested:?}");
    }
}

#[test]
fn new_web_origins_is_empty_for_removal_unchanged_absent_and_invalid() {
    let current = strings(&["https://a.example.com"]);
    assert!(new_web_origins(&current, None).is_empty(), "absent");
    assert!(new_web_origins(&current, Some(&vec![])).is_empty(), "removal to nothing");
    assert!(new_web_origins(&current, Some(&current.clone())).is_empty(), "unchanged");
    assert!(new_web_origins(&[], Some(&strings(&["not a url"]))).is_empty(), "invalid");
    assert_eq!(new_web_origins(&current, Some(&strings(&["https://b.example.com"]))), ["https://b.example.com"]);
}

#[test]
fn an_ordinary_save_asks_nothing_and_touches_no_guard() {
    let cur = Prefs::default();
    assert!(!prefs_would_ask(&cur, &PrefsPatch::default()), "empty patch");
    let turn_off = PrefsPatch { host_api_shell: Some(false), host_api_tls: Some(false), ..PrefsPatch::default() };
    assert!(!prefs_would_ask(&cur, &turn_off), "turning off asks nothing");
    let theme = PrefsPatch { theme: Some(Theme::Light), ..PrefsPatch::default() };
    assert!(!prefs_would_ask(&cur, &theme), "an unrelated field asks nothing");
}

#[test]
fn each_privilege_switch_and_a_new_origin_makes_the_save_ask() {
    let cur = Prefs::default();
    let switches = [
        PrefsPatch { host_api_tls: Some(true), ..PrefsPatch::default() },
        PrefsPatch { host_api_workspace_write: Some(true), ..PrefsPatch::default() },
        PrefsPatch { host_api_shell: Some(true), ..PrefsPatch::default() },
        PrefsPatch { ssh_phone_talk: Some(true), ..PrefsPatch::default() },
        PrefsPatch { host_api_web_origins: Some(strings(&["https://a.example.com"])), ..PrefsPatch::default() },
    ];
    for patch in &switches {
        assert!(prefs_would_ask(&cur, patch));
    }
    // An origin already stored asks nothing, so the same save with an existing list does not take the guard.
    let mut stored_already = Prefs::default();
    stored_already.host_api_web_origins = strings(&["https://a.example.com"]);
    let same = PrefsPatch { host_api_web_origins: Some(strings(&["https://a.example.com"])), ..PrefsPatch::default() };
    assert!(!prefs_would_ask(&stored_already, &same));
}
