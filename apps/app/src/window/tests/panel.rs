use super::*;

#[test]
fn stale_double_close_keeps_other_tabs() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.click("right-panel");
    rt.frame(0.45);
    rt.click("surface-folder");
    rt.frame(0.3);
    rt.click("panel-new");
    rt.frame(0.3);
    rt.click("surface-diff");
    rt.frame(0.3);
    rt.click("panel-new");
    rt.frame(0.3);
    rt.click("surface-terminal");
    rt.frame(0.3);
    assert!(rt.find("panel-tab-files").is_some());
    assert!(rt.find("panel-tab-diff").is_some());
    assert!(rt.find("panel-tab-terminal-1").is_some());

    let (x, y) = rt.find("panel-close-files").unwrap();
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(0.4);

    assert!(rt.find("panel-tab-files").is_none());
    assert!(
        rt.find("panel-tab-diff").is_some(),
        "stale double close dropped diff tab"
    );
    assert!(
        rt.find("panel-tab-terminal-1").is_some(),
        "stale double close dropped terminal-1 tab"
    );
}

#[test]
fn find_files_enter_during_load_preserves_query() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-folder");
    let list = rx.try_recv().unwrap();
    reply(
        &mut rt,
        &list,
        json!({"entries":[{"path":"README.md","kind":"file"}],"truncated":false}),
    );
    rt.click("files-query-t-0");
    rt.paste("upload");
    rt.frame(0.1);
    let search = rx.try_recv().unwrap();
    assert_eq!(search["params"]["id"], "projects.searchEntries");
    assert_eq!(search["params"]["input"]["query"], "upload");

    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    assert!(
        rx.try_recv().is_err(),
        "Enter during load must not open a stale file"
    );
    assert!(
        rt.find("code-view").is_none(),
        "Enter during load opened code view"
    );
    let mut query_text = None;
    rt.update(|w, _| {
        query_text = w
            .text_fields
            .iter()
            .find(|(k, _)| k.starts_with("files-query-t-"))
            .map(|(_, edit)| edit.text.clone());
    });
    assert_eq!(
        query_text.as_deref(),
        Some("upload"),
        "Enter during load wiped the Find Files query"
    );
    assert!(shows(&rt, "upload"));

    reply(
        &mut rt,
        &search,
        json!({"entries":[{"path":"uploads.ts","kind":"file"}],"truncated":false}),
    );
    rt.paste("s");
    rt.frame(0.1);
    let superseded = rx.try_recv().unwrap();
    press(&mut rt, rune::Key::Backspace);
    rt.frame(0.1);
    let refresh = rx
        .try_recv()
        .expect("returning to an earlier query must see file changes");
    assert_eq!(refresh["params"]["input"]["query"], "upload");
    reply(
        &mut rt,
        &refresh,
        json!({"entries":[{"path":"upload-new.ts","kind":"file"}]}),
    );
    reply(
        &mut rt,
        &superseded,
        json!({"entries":[{"path":"stale.ts","kind":"file"}]}),
    );
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    let read = rx.try_recv().expect("Enter after load opens first result");
    assert_eq!(read["params"]["id"], "projects.readFile");
    assert_eq!(read["params"]["input"]["relativePath"], "upload-new.ts");
}

#[test]
fn terminal_multiline_cancel_preserves_draft() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.click("right-panel");
    rt.frame(0.45);
    rt.click("surface-terminal");
    rt.frame(0.3);
    rt.paste("echo one\necho two");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    assert!(rt.find("terminal-cancel").is_some());
    rt.click("terminal-cancel");
    rt.frame(0.2);
    assert!(rt.find("terminal-prompt").is_some());
    let field = focused(&rt).expect("prompt focused after cancel");
    assert!(field.starts_with("prompt-"));
    let mut draft = None;
    rt.update(|w, _| {
        draft = w.text_fields.get(&field).map(|e| e.text.clone());
    });
    assert_eq!(
        draft.as_deref(),
        Some("echo one\necho two"),
        "fixture multiline Cancel lost the draft"
    );

    let (mut rt, rx, ..) = started_terminal();
    rt.paste("echo alpha\necho beta");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    assert!(rt.find("terminal-cancel").is_some());
    let extra: Vec<_> = rx.try_iter().collect();
    assert!(
        extra.iter().all(|f| f["params"]["id"] != "terminal.write"),
        "ownership-loss write error still allowed terminal.write: {extra:?}"
    );
    rt.click("terminal-cancel");
    rt.frame(0.2);
    assert!(rt.find("terminal-prompt").is_some());
    let live_field = focused(&rt).expect("live prompt focused after cancel");
    assert!(live_field.starts_with("prompt-"));
    let mut live_draft = None;
    rt.update(|w, _| {
        live_draft = w.text_fields.get(&live_field).map(|e| e.text.clone());
    });
    assert_eq!(
        live_draft.as_deref(),
        Some("echo alpha\necho beta"),
        "live multiline Cancel lost the draft"
    );
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    assert!(rt.find("terminal-run").is_some());
    rt.click("terminal-run");
    rt.frame(0.2);
    let write = rx.try_recv().unwrap();
    assert_eq!(write["params"]["input"]["data"], "echo alpha\recho beta\r");
}

#[test]
fn terminal_errors_preserve_controller_when_safe_and_drop_when_lost() {
    let (mut rt, rx, watcher, session) = started_terminal();
    rt.paste("keep draft");
    rt.frame(0.1);

    deliver(&mut rt, &watcher, json!({"type":"output","data":"YQ=="}));
    let read = rx.try_recv().unwrap();
    assert_eq!(read["params"]["id"], "terminal.read");
    receive(
        &mut rt,
        Data::from_json(&json!({"id":read["id"],"error":{"message":"Daemon busy"}})),
    );
    assert!(shows(&rt, "Daemon busy"));
    assert!(
        rt.find("terminal-prompt").is_some(),
        "terminal.read failure dropped controller"
    );
    assert!(rt.find("terminal-use").is_none());
    assert!(
        shows(&rt, "keep draft"),
        "terminal.read failure wiped draft"
    );

    deliver(&mut rt, &watcher, json!({"type":"output","data":"Yg=="}));
    let read2 = rx.try_recv().unwrap();
    reply(
        &mut rt,
        &read2,
        json!({"terminal":session,"text":"shell ready\nab\n","cursor":{"x":0,"y":2}}),
    );
    assert!(rt.find("terminal-error").is_none());
    assert!(rt.find("terminal-prompt").is_some());
    assert!(shows(&rt, "keep draft"));

    rt.click("terminal-end");
    rt.frame(0.2);
    rt.click("terminal-end-confirm");
    rt.frame(0.2);
    let close = rx.try_recv().unwrap();
    assert_eq!(close["params"]["id"], "terminal.close");
    receive(
        &mut rt,
        Data::from_json(&json!({"id":close["id"],"error":{"message":"Close refused"}})),
    );
    assert!(shows(&rt, "Close refused"));
    assert!(
        rt.find("terminal-prompt").is_some(),
        "terminal.close failure dropped controller"
    );
    assert!(rt.find("terminal-use").is_none());

    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    let write = rx.try_recv().unwrap();
    assert_eq!(write["params"]["id"], "terminal.write");
    receive(
        &mut rt,
        Data::from_json(&json!({
            "id": write["id"],
            "error": {"data": [{"_tag": "Fail", "error": {"_tag": "ConnectionBusy"}}]}
        })),
    );
    assert!(shows(&rt, "The kernel is busy. Try again shortly."));
    assert!(
        rt.find("terminal-prompt").is_some(),
        "transient write failure dropped controller"
    );
    assert!(rt.find("terminal-use").is_none());

    rt.paste("echo lost");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    let lost = rx.try_recv().unwrap();
    assert_eq!(lost["params"]["id"], "terminal.write");
    receive(
        &mut rt,
        Data::from_json(&json!({
            "id": lost["id"],
            "error": {"message": "local does not control terminal 17. Take control with terminal.control first."}
        })),
    );
    assert!(
        rt.find("terminal-prompt").is_none(),
        "ownership-loss write error kept unsafe prompt open"
    );
    assert!(
        rt.find("terminal-control").is_some(),
        "ownership-loss write error should offer Take control"
    );
    rt.paste("should not send");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    let extra: Vec<_> = rx.try_iter().collect();
    assert!(
        extra.iter().all(|f| f["params"]["id"] != "terminal.write"),
        "ownership-loss write error still allowed terminal.write: {extra:?}"
    );
}

#[test]
fn terminal_expand_preserves_prompt_identity_selection_and_focus() {
    let (mut rt, _rx, ..) = started_terminal();
    rt.paste("echo hello");
    rt.frame(0.1);
    let field = focused(&rt).expect("prompt focused");
    assert!(field.starts_with("prompt-"));
    rt.update(|w, _| {
        w.text_fields.get_mut(&field).unwrap().set_selection(5, 10);
    });

    rt.click("panel-expand");
    rt.frame(0.5);
    assert_eq!(
        focused(&rt).as_deref(),
        Some(field.as_str()),
        "expanding panel replaced or blurred the prompt text field"
    );
    let mut text = String::new();
    rt.update(|w, _| {
        text = w
            .text_fields
            .get(&field)
            .expect("prompt field kept")
            .text
            .clone();
    });
    assert_eq!(text, "echo hello");
    rt.paste("world");
    rt.frame(0.1);
    rt.update(|w, _| {
        text = w.text_fields.get(&field).unwrap().text.clone();
    });
    assert_eq!(
        text, "echo world",
        "expanding panel lost prompt selection (paste did not replace selected range)"
    );

    rt.update(|w, _| {
        w.text_fields.get_mut(&field).unwrap().set_selection(5, 10);
    });
    rt.click("panel-expand");
    rt.frame(0.5);
    assert_eq!(focused(&rt).as_deref(), Some(field.as_str()));
    rt.paste("again");
    rt.frame(0.1);
    rt.update(|w, _| {
        text = w.text_fields.get(&field).unwrap().text.clone();
    });
    assert_eq!(text, "echo again", "restoring panel lost prompt selection");

    rt.click("terminal-find");
    rt.frame(0.2);
    let find_field = focused(&rt).expect("find focused");
    assert!(find_field.starts_with("find-"));
    rt.click("panel-expand");
    rt.frame(0.5);
    assert_ne!(
        focused(&rt).as_deref(),
        Some(field.as_str()),
        "expanding while Find is open stole focus to prompt"
    );
}

#[test]
fn terminal_output_burst_batches_reads() {
    let (mut rt, rx, watcher, session) = started_terminal();
    let items: Vec<Value> = (1..=20)
        .map(|seq| json!({"sequence": seq, "item": {"type": "output", "data": "bGluZQo="}}))
        .collect();
    receive(
        &mut rt,
        Data::from_json(&json!({"id": watcher, "chunk": true, "result": items})),
    );
    let read = rx.try_recv().expect("expected one terminal.read");
    assert_eq!(read["params"]["id"], "terminal.read");
    assert!(rx.try_recv().is_err(), "parallel terminal.read sent");
    reply(
        &mut rt,
        &read,
        json!({"terminal":session,"text":"shell ready\nline\n","cursor":{"x":0,"y":2}}),
    );
    assert!(
        rx.try_recv().is_err(),
        "single multi-item output chunk triggered redundant second terminal.read"
    );
}

#[test]
fn diff_fold_focus_and_inline_comment_draft_survive_virtualization() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.click("right-panel");
    rt.frame(0.45);
    rt.click("surface-diff");
    rt.frame(0.3);
    assert!(rt.find("diff-file-0").is_some());
    assert!(rt.find("diff-line-0-new-19").is_some());

    rt.click("diff-file-0");
    rt.frame(0.2);
    assert!(rt.find("diff-line-0-new-19").is_none());
    assert_eq!(focused(&rt).as_deref(), Some("diff-file-0"));
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    assert!(rt.find("diff-line-0-new-19").is_some());
    assert_eq!(focused(&rt).as_deref(), Some("diff-file-0"));

    rt.click("diff-line-0-new-19");
    rt.frame(0.2);
    assert!(
        rt.find("comment-add").is_some(),
        "inline comment editor did not open"
    );
    rt.paste("Check retry cap");
    rt.frame(0.1);
    assert!(
        shows(&rt, "Check retry cap"),
        "draft not visible before hide"
    );
    rt.click("right-panel");
    rt.frame(0.4);
    rt.click("right-panel");
    rt.frame(0.4);
    assert!(
        rt.find("comment-add").is_some(),
        "inline comment editor missing after reopen"
    );
    assert!(
        shows(&rt, "Check retry cap"),
        "draft lost after hide/reopen"
    );
    rt.click("comment-add");
    rt.frame(0.2);
    assert!(rt.find("review-comments").is_some());
    assert!(shows(&rt, "Check retry cap"));
}

#[test]
fn files_virtual_reveal_and_controls_preserve_identity_and_selection() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-folder");
    let list = rx.try_recv().unwrap();
    let mut entries: Vec<Value> = vec![json!({"path":"src","kind":"directory","ignored":false})];
    for i in 0..200 {
        entries.push(json!({
            "path": format!("file_{i:03}.ts"),
            "kind": "file",
            "ignored": false
        }));
    }
    reply(
        &mut rt,
        &list,
        json!({"entries": entries, "truncated": false}),
    );
    assert!(rt.find("entry-file_000.ts").is_some());
    assert!(
        rt.find("entry-file_199.ts").is_none(),
        "large file list was not virtualized"
    );

    rt.click("entry-src");
    rt.frame(0.2);
    let sub = rx.try_recv().unwrap();
    assert_eq!(sub["params"]["input"]["directoryPath"], "src");
    reply(
        &mut rt,
        &sub,
        json!({"entries":[{"path":"src/deep.ts","kind":"file"}],"truncated":false}),
    );
    assert!(rt.find("entry-src/deep.ts").is_some());
    assert_eq!(focused(&rt).as_deref(), Some("entry-src"));

    rt.click("files-collapse");
    rt.frame(0.2);
    assert!(rt.find("entry-src/deep.ts").is_none());
    assert_eq!(focused(&rt).as_deref(), Some("files-query-t-0"));

    rt.paste("file_180");
    rt.frame(0.1);
    let search = rx.try_recv().unwrap();
    reply(
        &mut rt,
        &search,
        json!({"entries":[{"path":"file_180.ts","kind":"file"}],"truncated":false}),
    );
    rt.click("entry-file_180.ts");
    rt.frame(0.3);
    let read = rx.try_recv().unwrap();
    reply(
        &mut rt,
        &read,
        json!({"relativePath":"file_180.ts","byteLength":8,"binary":false,"truncated":false,"contents":"export 1"}),
    );
    rt.click("code-reveal");
    rt.frame(0.3);
    let relist = rx.try_recv().unwrap();
    reply(
        &mut rt,
        &relist,
        json!({"entries": entries, "truncated": false}),
    );
    rt.frame(0.3);
    assert!(
        rt.find("entry-file_180.ts").is_some(),
        "Reveal in Files did not scroll virtualized tree to deep entry"
    );
}

#[test]
fn terminal_new_tab_restores_each_shell_and_close_requires_focus() {
    let (mut rt, rx, _, first) = started_terminal();
    rt.click("terminal-new");
    rt.frame(0.3);
    let open = rx.try_recv().unwrap();
    assert_eq!(open["params"]["id"], "terminal.open");
    let mut second = first.clone();
    second["terminalId"] = json!(23);
    reply(&mut rt, &open, second.clone());
    assert!(rt.find("panel-tab-terminal-2").is_some());
    assert!(rt.find("panel-tab-terminal-1").is_some());
    let activate = |rt: &mut Runtime<Window>, terminal_id| {
        let list = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "terminal.list")
            .expect("refresh terminal list on tab change");
        reply(rt, &list, json!({"terminals":[first,second]}));
        let watcher = rx.try_recv().unwrap();
        assert_eq!(watcher["params"]["input"]["terminalId"], terminal_id);
        watcher
    };
    activate(&mut rt, 23);
    rt.click("panel-tab-terminal-1");
    rt.frame(0.3);
    let watcher = activate(&mut rt, 17);
    deliver(
        &mut rt,
        watcher["id"].as_str().unwrap(),
        json!({"type":"snapshot","terminal":first,"attachmentId":"back","role":"controller","screen":""}),
    );
    reply(
        &mut rt,
        &rx.try_recv().unwrap(),
        json!({"terminal":first,"text":"shell ready\n"}),
    );
    let shortcut = rune::KeyEvent {
        key: rune::Key::Command('w'),
        mods: rune::Mods {
            ctrl: true,
            ..Default::default()
        },
    };
    rt.click("composer-t");
    rt.frame(0.2);
    rt.key(shortcut.clone());
    rt.key_up(shortcut.clone());
    rt.frame(0.2);
    assert!(rt.find("terminal-end-dialog").is_none());
    rt.click("terminal-focus");
    rt.frame(0.2);
    rt.key(shortcut.clone());
    rt.key_up(shortcut);
    rt.frame(0.2);
    assert!(rt.find("terminal-end-dialog").is_some());
    assert!(rx.try_recv().is_err());
    rt.click("terminal-end-confirm");
    rt.frame(0.2);
    let close = rx.try_recv().unwrap();
    assert_eq!(
        close["params"],
        json!({"id":"terminal.close","input":{"threadId":"t","terminalId":17}})
    );
    reply(&mut rt, &close, json!({}));
    rt.frame(0.3);
    assert!(rt.find("panel-tab-terminal-1").is_none());
    assert!(rt.find("panel-tab-terminal-2").is_some());
    activate(&mut rt, 23);
}
