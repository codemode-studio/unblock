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

fn browser_tab(url: &str, revision: u32, status: &str, title: &str) -> Value {
    json!({
        "tabId":"tab-1","threadId":"t","url":url,"title":title,"status":status,"error":null,
        "canGoBack":revision > 1,"canGoForward":false,"revision":revision,"openedBy":"person",
        "reveal":false,"revealSeq":0,"updatedAt":"2026-12-18T10:00:00.000Z"
    })
}

#[track_caller]
fn next_call(rx: &Receiver<Value>, id: &str) -> Value {
    let found = rx.try_iter().find(|frame| frame["params"]["id"] == id);
    match found {
        Some(frame) => frame,
        None => panic!("no {id} call"),
    }
}

#[test]
fn live_browser_loads_an_entered_url_reports_the_page_and_follows_kernel_history() {
    let browser = web_surface::fake::install_controller();
    browser
        .titles
        .borrow_mut()
        .insert("http://127.0.0.1:4123/".into(), "Monodrive preview".into());
    browser.navigate_errors.borrow_mut().insert(
        "http://127.0.0.1:9/".into(),
        "net::ERR_CONNECTION_REFUSED".into(),
    );
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-globe");
    let watch = next_call(&rx, "browser.tabs");
    assert_eq!(watch["params"]["input"], json!({"threadId":"t"}));
    let watch = watch["id"].as_str().unwrap().to_owned();
    deliver(&mut rt, &watch, json!({"type":"snapshot","tabs":[]}));
    assert!(rt.find("browser-back").is_some() && rt.find("ws-browser-browser-t-tab-1").is_none());

    rt.click("browser-open");
    rt.frame(0.2);
    rt.paste("127.0.0.1:4123");
    press(&mut rt, rune::Key::Enter);
    let open = next_call(&rx, "browser.open");
    assert_eq!(
        open["params"]["input"],
        json!({"threadId":"t","url":"127.0.0.1:4123","reveal":false})
    );
    let loading = browser_tab("http://127.0.0.1:4123/", 1, "loading", "127.0.0.1:4123");
    reply(&mut rt, &open, json!({"tab": loading}));
    rt.frame(0.2);
    assert!(browser.calls.borrow().iter().any(|(method, params)| {
        method == "Page.navigate" && params["url"] == "http://127.0.0.1:4123/"
    }));
    rt.frame(0.2);
    let report = next_call(&rx, "browser.reportStatus");
    assert_eq!(
        report["params"]["input"],
        json!({"threadId":"t","tabId":"tab-1","revision":1,"status":"ready",
            "url":"http://127.0.0.1:4123/","title":"Monodrive preview","error":null})
    );
    reply(
        &mut rt,
        &report,
        json!({"tab": browser_tab("http://127.0.0.1:4123/", 1, "ready", "Monodrive preview")}),
    );
    assert!(shows(&rt, "Monodrive preview"));
    assert!(rt.find("ws-canvas-browser-t-tab-1").is_some());
    assert_eq!(element(&rt, "browser-back").label.as_deref(), Some("Back"));
    rt.click("browser-back");
    rt.frame(0.1);
    assert!(
        rx.try_iter()
            .all(|frame| frame["params"]["id"] != "browser.back"),
        "Back with no history reached the kernel"
    );

    let navigations = |calls: &web_surface::fake::Calls| {
        calls
            .borrow()
            .iter()
            .filter(|(method, _)| method == "Page.navigate")
            .count()
    };
    let before = navigations(&browser.calls);
    deliver(
        &mut rt,
        &watch,
        json!({"type":"updated","tab": browser_tab("http://127.0.0.1:9/", 2, "loading", "127.0.0.1:9")}),
    );
    assert_eq!(navigations(&browser.calls), before + 1);
    assert!(shows(&rt, "This site can\u{2019}t be reached"));
    rt.frame(0.2);
    let failed = next_call(&rx, "browser.reportStatus");
    assert_eq!(failed["params"]["input"]["status"], "error");
    assert_eq!(failed["params"]["input"]["revision"], 2);
    reply(&mut rt, &failed, json!({"tab": null}));

    rt.click("browser-back");
    rt.frame(0.1);
    let back = next_call(&rx, "browser.back");
    assert_eq!(
        back["params"]["input"],
        json!({"threadId":"t","tabId":"tab-1"})
    );

    deliver(
        &mut rt,
        &watch,
        json!({"type":"updated","tab": browser_tab("http://127.0.0.1:9/", 2, "error", "127.0.0.1:9")}),
    );
    assert_eq!(
        navigations(&browser.calls),
        before + 1,
        "a status change without a new revision reloaded the page"
    );

    let close = rt
        .elements()
        .into_iter()
        .filter_map(|e| e.key)
        .find(|key| key.starts_with("panel-close-browser-"))
        .expect("the browser tab can close");
    rt.click(&close);
    rt.frame(0.3);
    let close = next_call(&rx, "browser.close");
    assert_eq!(
        close["params"]["input"],
        json!({"threadId":"t","tabId":"tab-1"})
    );
}

fn browser_running(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> String {
    let preferences = next_call(rx, "settings.changes");
    deliver(
        rt,
        preferences["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[]}),
    );
    let extensions = rx
        .try_iter()
        .find(|frame| frame["method"] == "extension.watch")
        .expect("watch extensions");
    receive(
        rt,
        Data::from_json(&json!({"id":extensions["id"],"chunk":true,"result":[
            {"_tag":"Snapshot","extensions":[{"id":"browser","state":"active"}]}
        ]})),
    );
    let watch = next_call(rx, "browser.tabs");
    assert_eq!(watch["params"]["input"], json!({}));
    watch["id"].as_str().unwrap().to_owned()
}

#[test]
fn an_agent_opening_a_browser_tab_reveals_it_in_the_selected_thread() {
    web_surface::fake::install_controller();
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    let shell_watch = browser_running(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    deliver(&mut rt, &shell_watch, json!({"type":"snapshot","tabs":[]}));
    assert!(rt.find("panel-tab-browser-tab-7").is_none());

    let mut agent = browser_tab("http://127.0.0.1:4123/", 1, "loading", "127.0.0.1:4123");
    agent["tabId"] = json!("tab-7");
    agent["openedBy"] = json!("agent");
    agent["reveal"] = json!(true);
    agent["revealSeq"] = json!(1);
    let mut elsewhere = agent.clone();
    elsewhere["threadId"] = json!("other");
    elsewhere["tabId"] = json!("tab-8");
    elsewhere["revealSeq"] = json!(2);
    deliver(
        &mut rt,
        &shell_watch,
        json!({"type":"updated","tab": elsewhere}),
    );
    assert!(rt.find("panel-tab-browser-tab-8").is_none());
    deliver(
        &mut rt,
        &shell_watch,
        json!({"type":"updated","tab": agent}),
    );
    rt.frame(0.4);
    assert!(rt.find("panel-tab-browser-tab-7").is_some());
    let watch = next_call(&rx, "browser.tabs");
    assert_eq!(watch["params"]["input"], json!({"threadId":"t"}));
    deliver(
        &mut rt,
        watch["id"].as_str().unwrap(),
        json!({"type":"snapshot","tabs":[agent]}),
    );
    assert!(rt.find("browser-agent").is_some());
    assert!(shows(&rt, "127.0.0.1:4123"));
}

fn linked_thread(issues: Value, pull_requests: Value) -> Value {
    json!({"id":"t","issues":issues,"pullRequests":pull_requests})
}

#[test]
fn live_linked_items_follow_the_thread_and_link_and_unlink_through_commands() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let issue = json!({
        "tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12",
        "url":"https://github.com/donnes/monodrive/issues/12","displayKey":"#12",
        "title":"Handle a full disk","source":"manual","linkedAt":"2026-12-18T10:00:00.000Z"
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":linked_thread(json!([issue]), json!([])),"runs":[],"visibleTurnItems":[]}}),
    );
    reply(&mut rt, &menu_check(&rx, "t"), json!({"allowed":true}));
    open_surface(&mut rt, "surface-link");
    let read = next_call(&rx, "source-control.issue");
    assert_eq!(
        read["params"]["input"],
        json!({"folder":"/repo","issue":"https://github.com/donnes/monodrive/issues/12"})
    );
    reply(
        &mut rt,
        &read,
        json!({"url":LINKED_ISSUE,"title":"Handle a full disk during sync","state":{"name":"Open","category":"open"},
            "body":"","assignees":[],"comments":[],"commentCount":2,"linkedPullRequests":[]}),
    );
    assert!(rt.find("linked-issue-12").is_some());
    assert!(shows(&rt, "Handle a full disk during sync"));

    rt.click("linked-add");
    rt.frame(0.2);
    rt.paste("https://github.com/donnes/monodrive/pull/31");
    press(&mut rt, rune::Key::Enter);
    let link = next_call(&rx, "threads.linkPullRequest");
    assert_eq!(
        link["params"]["input"],
        json!({"threadId":"t","pullRequest":"https://github.com/donnes/monodrive/pull/31"})
    );
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":link["id"],"error":{"message":"No pull request 31 in donnes/monodrive."}}),
        ),
    );
    assert!(shows(&rt, "No pull request 31 in donnes/monodrive."));
    assert!(
        rt.find("linked-input").is_some(),
        "a refused link closed the form"
    );

    rt.click("linked-submit");
    rt.frame(0.1);
    let link = next_call(&rx, "threads.linkPullRequest");
    reply(
        &mut rt,
        &link,
        json!({"pullRequest":{"host":"github.com","repository":"donnes/monodrive","number":31,"url":"https://github.com/donnes/monodrive/pull/31"},"alreadyLinked":false}),
    );
    assert!(rt.find("linked-input").is_none());
    let pull = json!({
        "host":"github.com","repository":"donnes/monodrive","number":31,
        "url":"https://github.com/donnes/monodrive/pull/31","source":"manual",
        "snapshot":{"title":"Pause sync when the disk is full","state":"open","isDraft":false}
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"thread.pull-request-synced","payload":linked_thread(json!([issue]), json!([pull]))}}),
    );
    assert!(rt.find("linked-pr-31").is_some());
    assert!(shows(&rt, "Pause sync when the disk is full"));

    let details = next_call(&rx, "source-control.read");
    assert_eq!(details["params"]["input"]["url"], pull["url"]);
    receive(
        &mut rt,
        Data::from_json(&json!({"id":details["id"],"error":{"message":"GitHub is offline."}})),
    );
    assert!(shows(&rt, "GitHub is offline."));
    assert!(shows(&rt, "Pause sync when the disk is full"));
    rt.click("linked-read-retry");
    rt.frame(0.2);
    let retry = next_call(&rx, "source-control.read");
    assert_eq!(retry["params"], details["params"]);
    reply(
        &mut rt,
        &retry,
        json!({"url":pull["url"],"number":31,"title":"Pause sync while offline","state":"open"}),
    );
    assert!(!shows(&rt, "GitHub is offline."));
    assert!(shows(&rt, "Pause sync while offline"));
    let [x, y, width, height] = rect(&rt, "linked-issue-12");
    rt.pointer_move(x + width / 2., y + height / 2.);
    rt.frame(0.2);
    rt.click("linked-unlink-issue-12");
    rt.frame(0.1);
    let unlink = next_call(&rx, "threads.unlinkIssue");
    assert_eq!(
        unlink["params"]["input"],
        json!({"threadId":"t","issue":"https://github.com/donnes/monodrive/issues/12"})
    );
    reply(&mut rt, &unlink, json!({"wasLinked":true}));
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"thread.issue-synced","payload":linked_thread(json!([]), json!([pull]))}}),
    );
    assert!(rt.find("linked-issue-12").is_none());
    assert!(rt.find("linked-pr-31").is_some());
}

const LINKED_ISSUE: &str = "https://github.com/donnes/monodrive/issues/12";

#[test]
fn linked_items_include_related_pull_requests_and_open_independent_tabs() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    add_source_project(&mut rt, &rx, "/secondary");
    let issue = json!({
        "projectId":"secondary","tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12",
        "url":LINKED_ISSUE,"displayKey":"#12","title":"Handle a full disk","source":"manual"
    });
    let primary = "https://github.com/donnes/monodrive/pull/31";
    let other = "https://github.com/donnes/unblock/pull/5";
    let pull = json!({
        "host":"github.com","repository":"donnes/monodrive","number":31,"url":primary,
        "source":"manual","snapshot":{"title":"Pause sync","state":"open","isDraft":false}
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":linked_thread(json!([issue]), json!([pull])),"runs":[],"visibleTurnItems":[]}}),
    );
    reply(&mut rt, &menu_check(&rx, "t"), json!({"allowed":true}));
    open_surface(&mut rt, "surface-link");
    let detail = json!({
        "title":"Handle a full disk","url":LINKED_ISSUE,"key":"12","displayKey":"#12",
        "state":{"name":"Open","category":"open"},"body":"[Check available space](https://github.com/donnes/unblock/pull/5)",
        "labels":[],"assignees":[],"comments":[],"commentCount":0,"linkedPullRequests":[
            {"url":primary,"title":"Pause sync","state":"open","closesIssue":true},
            {"url":other,"title":"Check available space","state":"merged","closesIssue":false}
        ]
    });
    let read = next_call(&rx, "source-control.issue");
    assert_eq!(read["params"]["input"]["folder"], "/secondary");
    reply(&mut rt, &read, detail.clone());
    assert!(shows(&rt, "Check available space"));
    assert_eq!(
        rt.elements()
            .iter()
            .filter(|el| !el.exiting && el.key.as_deref() == Some("linked-pr-31"))
            .count(),
        1
    );
    rt.click("linked-pr-5");
    rt.frame(0.3);
    let follow = next_call(&rx, "source-control.pullRequest");
    assert_eq!(
        follow["params"]["input"],
        json!({"folder":"/secondary","url":other,"number":5,"viaIssue":LINKED_ISSUE})
    );
    rt.click("panel-tab-linked");
    rt.frame(0.3);
    let issue_tab = format!("panel-tab-issue-{LINKED_ISSUE}");
    rt.click("linked-issue-12");
    rt.frame(0.3);
    assert!(rt.find(&issue_tab).is_some());
    assert!(rt.find("panel-tab-linked").is_some());
    let issue_detail = next_call(&rx, "source-control.issue");
    assert_eq!(issue_detail["params"]["input"]["folder"], "/secondary");
    reply(&mut rt, &issue_detail, detail);
    let [x, y, _, h] = rect(&rt, &format!("md-root-review-issue-body-{LINKED_ISSUE}"));
    rt.pointer_move(x + 24., y + h / 2.);
    rt.pointer_down(x + 24., y + h / 2.);
    rt.pointer_up(x + 24., y + h / 2.);
    rt.frame(0.3);
    let reopened = next_call(&rx, "source-control.pullRequest");
    assert_eq!(reopened["params"], follow["params"]);
    assert!(rt.find(&issue_tab).is_some());
    rt.click("panel-tab-linked");
    rt.frame(0.3);
    rt.click("linked-pr-31");
    rt.frame(0.3);
    let primary_tab = format!("panel-tab-request-{primary}");
    assert!(rt.find(&primary_tab).is_some());
    rt.click("panel-tab-linked");
    rt.frame(0.3);
    rt.click("linked-issue-12");
    rt.frame(0.3);
    assert!(rt.find(&primary_tab).is_some());
    assert_eq!(
        rt.elements()
            .iter()
            .filter(|el| !el.exiting && el.key.as_deref() == Some(issue_tab.as_str()))
            .count(),
        1
    );
}

fn live_issue_composer() -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let url = LINKED_ISSUE;
    let issue = json!({
        "tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12",
        "url":url,"displayKey":"#12",
        "title":"Handle a full disk","source":"manual","linkedAt":"2026-12-18T10:00:00.000Z"
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":linked_thread(json!([issue]), json!([])),"runs":[],"visibleTurnItems":[]}}),
    );
    reply(&mut rt, &menu_check(&rx, "t"), json!({"allowed":true}));
    open_surface(&mut rt, "surface-link");
    let detail = json!({"title":"Handle a full disk","url":url,"state":{"name":"Open","category":"open"},
        "body":"","assignees":[],"comments":[],"commentCount":0,"linkedPullRequests":[]});
    reply(
        &mut rt,
        &next_call(&rx, "source-control.issue"),
        detail.clone(),
    );
    rt.click("linked-issue-12");
    rt.frame(0.2);
    reply(&mut rt, &next_call(&rx, "source-control.issue"), detail);
    let field = format!("issue-comment-t-{url}");
    rt.click(&field);
    rt.frame(0.2);
    (rt, rx, field)
}

#[test]
fn live_issue_detail_keeps_the_draft_across_tabs_and_escape() {
    let (mut rt, _, field) = live_issue_composer();
    rt.paste("Check the remaining space.");
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert_eq!(
        rt.state.text_fields[&field].text,
        "Check the remaining space."
    );
    rt.click("panel-tab-linked");
    rt.frame(0.2);
    assert!(rt.find(&field).is_none());
    rt.click("linked-issue-12");
    rt.frame(0.2);
    assert_eq!(
        rt.state.text_fields[&field].text,
        "Check the remaining space."
    );
}

#[test]
fn live_issue_detail_keeps_edits_made_while_a_comment_is_posting() {
    let (mut rt, rx, field) = live_issue_composer();
    rt.paste("Reproduced");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    let post = next_call(&rx, "source-control.commentIssue");
    rt.paste(" on Linux");
    rt.frame(0.1);
    assert_eq!(rt.state.text_fields[&field].text, "Reproduced on Linux");
    reply(&mut rt, &post, json!({"key":"12"}));
    assert!(
        rt.find("issue-comment-form").is_some(),
        "a reply discarded new edits"
    );
    assert_eq!(rt.state.text_fields[&field].text, "Reproduced on Linux");
}

#[test]
fn live_issue_detail_handles_a_success_after_closing_the_panel() {
    let (mut rt, rx, field) = live_issue_composer();
    rt.paste("The fix works.");
    rt.click("issue-comment-submit");
    rt.frame(0.1);
    let post = next_call(&rx, "source-control.commentIssue");
    rt.click(&format!("panel-close-issue-{LINKED_ISSUE}"));
    rt.frame(0.45);
    reply(&mut rt, &post, json!({"key":"12"}));
    rt.click("linked-issue-12");
    rt.frame(0.2);
    assert!(
        rt.state.text_fields[&field].text.is_empty(),
        "a posted comment returned as an unsent draft"
    );
}

#[test]
fn live_issue_detail_posts_one_comment_keeps_the_draft_on_failure_and_rereads_the_issue() {
    let (mut rt, rx, field) = live_issue_composer();
    let url = LINKED_ISSUE;
    rt.paste("Reproduced with a full SSD.");
    rt.click("issue-comment-submit");
    rt.frame(0.1);
    let post = next_call(&rx, "source-control.commentIssue");
    assert_eq!(
        post["params"]["input"],
        json!({"folder":"/repo","issue":url,"body":"Reproduced with a full SSD."})
    );
    rt.click("issue-comment-submit");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    assert!(
        rx.try_iter()
            .all(|frame| frame["params"]["id"] != "source-control.commentIssue"),
        "a second comment went out while the first was in flight"
    );
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":post["id"],"error":{"message":"GitHub refused the comment."}}),
        ),
    );
    assert!(shows(&rt, "GitHub refused the comment."));
    assert_eq!(
        rt.state.text_fields[&field].text,
        "Reproduced with a full SSD."
    );

    rt.click("issue-comment-submit");
    rt.frame(0.1);
    let post = next_call(&rx, "source-control.commentIssue");
    receive(&mut rt, interrupted(post["id"].as_str().unwrap()));
    assert_local_feedback(
        &rt,
        "issue-comment-error",
        "Couldn’t confirm the post. Check the issue before posting again.",
    );

    rt.click("issue-comment-submit");
    rt.frame(0.1);
    let post = next_call(&rx, "source-control.commentIssue");
    reply(
        &mut rt,
        &post,
        json!({"tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12"}),
    );
    assert!(rt.find("issue-comment-form").is_some());
    let read = next_call(&rx, "source-control.issue");
    assert_eq!(
        read["params"]["input"],
        json!({"folder":"/repo","issue":url})
    );

    assert_eq!(
        rt.state.text_fields[&field].text, "",
        "a posted comment came back as a draft"
    );
}

#[test]
fn a_thread_at_rest_raises_nothing_so_paint_reuses_the_last_frame() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.click("right-panel");
    rt.frame(0.45);
    rt.click("surface-diff");
    rt.frame(0.45);
    let raised: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| e.raised)
        .map(|e| e.path)
        .collect();
    assert!(raised.is_empty(), "raised at rest: {raised:?}");
}

#[test]
fn toggling_the_sidebar_keeps_the_header_actions_on_the_window_edge() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.frame(0.5);
    let right = |rt: &Runtime<Window>| {
        let [x, _, w, _] = rect(rt, "thread-details");
        x + w
    };
    let rest = right(&rt);
    let page = rect(&rt, "page")[2];
    for hidden in [true, false] {
        rt.click("toggle");
        let mut widths = Vec::new();
        for _ in 0..30 {
            rt.frame(1. / 60.);
            let edge = right(&rt);
            assert!(
                (edge - rest).abs() < 0.5,
                "the details button left the window edge: {edge} instead of {rest}"
            );
            widths.push(rect(&rt, "page")[2]);
        }
        rt.frame(0.5);
        let settled = rect(&rt, "page")[2];
        assert_eq!(settled > page, hidden);
        assert!(
            widths
                .iter()
                .any(|w| (w - page).abs() > 4. && (w - settled).abs() > 4.),
            "the page snapped instead of following the sidebar: {widths:?}"
        );
    }
}

#[test]
fn the_panel_clip_leaves_room_for_its_edge() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.click("right-panel");
    rt.frame(1.);
    let [x, y, w, h] = rect(&rt, "panel");
    assert_eq!(rect(&rt, "panel-clip"), [x - 1., y - 1., w + 2., h + 2.]);
    let [x, y, w, h] = rect(&rt, "selection-panel-tabs");
    assert_eq!(rect(&rt, "panel-scroll"), [x - 1., y - 1., w + 2., h + 2.]);
}

#[test]
fn the_sidebar_clip_leaves_room_for_the_selected_row_edge() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.frame(0.5);
    let face = rt
        .elements()
        .into_iter()
        .find(|e| {
            !e.exiting
                && e.path.contains("/sidebar-rows")
                && e.key
                    .as_deref()
                    .is_some_and(|k| k.starts_with("selection-"))
        })
        .expect("the selected row draws its face")
        .rect;
    assert_eq!([face[0], face[2]], [10., 260.]);
    let [x, _, w, _] = rect(&rt, "sidebar-rows-viewport");
    assert_eq!([x, w], [face[0] - 1., face[2] + 2.]);
}

#[test]
fn the_sidebar_resizes_between_its_limits_and_keeps_its_width() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.frame(0.5);
    assert_eq!(rect(&rt, "sidebar")[2], 280.);
    let (x, y) = rt.find("sidebar-resize").unwrap();
    rt.pointer_move(x, y);
    rt.frame(0.1);
    assert_eq!(rt.cursor(), rune::Cursor::ResizeColumn);
    let drag = |rt: &mut Runtime<Window>, from: f32, by: f32| {
        rt.pointer_down(from, y);
        for i in 1..=10 {
            rt.pointer_move(from + by * i as f32 / 10., y);
            rt.frame(0.016);
        }
        rt.pointer_up(from + by, y);
        rt.frame(0.3);
    };
    drag(&mut rt, x, -40.);
    assert_eq!(rect(&rt, "sidebar")[2], 240.);
    assert_eq!(rect(&rt, "sidebar-clip")[2], 240.);
    let (x, _) = rt.find("sidebar-resize").unwrap();
    drag(&mut rt, x, -200.);
    assert_eq!(
        rect(&rt, "sidebar")[2],
        220.,
        "the sidebar stops at its minimum"
    );
    let (x, _) = rt.find("sidebar-resize").unwrap();
    drag(&mut rt, x, 400.);
    assert_eq!(rect(&rt, "sidebar")[2], 400., "and at its maximum");
}

#[test]
fn a_restored_session_brings_back_the_sidebar_width() {
    let (mut rt, _) = live_runtime();
    rt.frame(0.2);
    rt.update(|s, _| {
        s.shell
            .script
            .call(
                "restore",
                [Data::from_json(
                    &json!({"selection":"t","sidebarWidth":320}),
                )],
            )
            .unwrap()
    });
    rt.frame(1.);
    assert_eq!(rect(&rt, "sidebar")[2], 320.);
}

#[test]
fn panel_toolbars_align_with_tabs_keep_compact_buttons_and_single_line_url() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.click("right-panel");
    rt.frame(0.45);
    rt.click("surface-globe");
    rt.frame(0.3);
    let tabs_x = rect(&rt, "panel-tabs")[0];
    assert_eq!(
        rect(&rt, "browser-back")[0],
        tabs_x,
        "browser back button must align with panel tabs"
    );
    assert_eq!(rect(&rt, "browser-address")[3], 28.);
    rt.click("browser-address");
    rt.frame(0.2);
    rt.paste("localhost:3000/produtos/legging-flare-move-extra-long-path-segment");
    rt.frame(0.2);
    assert_eq!(
        rect(&rt, "browser-edit")[3],
        28.,
        "browser URL wrapper must stay compact"
    );
    assert!(
        rect(&rt, "browser-url")[3] <= 24.,
        "browser URL text input must stay single-line without wrapping"
    );

    rt.click("panel-new");
    rt.frame(0.3);
    rt.click("surface-link");
    rt.frame(0.3);
    rt.click("linked-issue-208");
    rt.frame(0.3);
    assert_eq!(
        rect(&rt, "issue-back")[0],
        rect(&rt, "panel-tabs")[0],
        "issue back button must align with panel tabs"
    );
    assert_eq!(rect(&rt, "issue-state")[3], 28.);
    assert_eq!(rect(&rt, "issue-build-208")[3], 28.);
    assert_eq!(rect(&rt, "issue-actions")[3], 28.);
    assert!(shows(&rt, "Start thread"));
    assert!(!shows(&rt, "Build"));
}

#[test]
fn linked_items_modal_keeps_refusals_in_dialog_and_read_errors_compact() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let issue = json!({
        "tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12",
        "url":LINKED_ISSUE,"displayKey":"#12",
        "title":"Handle a full disk","source":"manual","linkedAt":"2026-12-18T10:00:00.000Z"
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":linked_thread(json!([issue]), json!([])),"runs":[],"visibleTurnItems":[]}}),
    );
    reply(&mut rt, &menu_check(&rx, "t"), json!({"allowed":true}));
    open_surface(&mut rt, "surface-link");
    let read = next_call(&rx, "source-control.issue");
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":read["id"],"error":{"message":"GitHub could not find the requested issue."}}),
        ),
    );
    assert!(
        rect(&rt, "linked-read-error")[3] < 80.,
        "linked read error must stay a compact banner, not stretch across the panel"
    );

    rt.click("linked-add");
    rt.frame(0.2);
    assert_eq!(element(&rt, "linked-form-1").role, "dialog");
    rt.paste("999");
    press(&mut rt, rune::Key::Enter);
    let link_issue = next_call(&rx, "threads.linkIssue");
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.1);
    assert!(
        rt.find("linked-input").is_some(),
        "Escape must not dismiss the modal while a link request is in flight"
    );
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":link_issue["id"],"error":{"message":"GitHub could not find the requested issue."}}),
        ),
    );
    let link_pr = next_call(&rx, "threads.linkPullRequest");
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":link_pr["id"],"error":{"message":"GitHub could not find the requested pull request."}}),
        ),
    );
    let dialog = rect(&rt, "linked-form-1");
    let err = rect(&rt, "linked-error");
    assert!(
        err[1] >= dialog[1] && err[1] + err[3] <= dialog[1] + dialog[3],
        "link refusal must render inside the modal dialog"
    );
    assert!(
        shows(&rt, "999"),
        "Enter refusal must preserve the typed reference in the input"
    );
    rt.click("linked-cancel");
    rt.frame(0.1);
    rt.click("linked-add");
    rt.frame(0.2);
    assert!(
        !shows(&rt, "999"),
        "reopening the link modal after cancel must start with an empty input"
    );
}

#[test]
fn code_html_and_3d_previews_fill_panel_and_resolve_inside_worktree() {
    let _browser = web_surface::fake::install();
    let base = crate::scratch_path("code-preview");
    let repo = base.join("repo");
    let worktree = base.join("worktree");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::create_dir_all(&worktree).unwrap();
    std::fs::write(worktree.join("shape.stl"), b"solid s\nendsolid s\n").unwrap();
    let repo_str = repo.to_string_lossy().into_owned();
    let wt_str = worktree.to_string_lossy().into_owned();

    let (mut rt, rx) = live_runtime();
    let _stream = connect(&mut rt, &rx);
    sidebar_change(
        &mut rt,
        json!({"kind":"project.updated","project":{"id":"p","title":"monodrive","workspaceRoot":repo_str}}),
    );
    sidebar_change(
        &mut rt,
        json!({"kind":"row.updated","row":{
            "threadId":"t","projectId":"p","title":"Live","section":"active","orderKey":"a",
            "updatedAt":"2026-12-15T10:10:00Z","worktreePath":wt_str,"branch":"un/test"
        }}),
    );
    rt.update(|s, _| {
        s.shell
            .script
            .call(
                "patch",
                [Data::from_json(
                    &json!({"t":{"openPanel":{"kind":"code","path":"report.html"}}}),
                )],
            )
            .unwrap();
    });
    rt.frame(0.4);
    let read_html = next_call(&rx, "projects.readFile");
    reply(
        &mut rt,
        &read_html,
        json!({"relativePath":"report.html","binary":false,"contents":"<h1>Report</h1>","byteLength":15,"truncated":false}),
    );
    let panel_rect = rect(&rt, "panel");
    let html_surface = rect(&rt, "ws-surface-code-html-source-t-report.html-new");
    assert_eq!(
        html_surface[2], panel_rect[2],
        "HTML file preview must fill the full panel width without a card wrapper"
    );
    assert!(
        rt.find("ws-card-code-html-source-t-report.html-new-false")
            .is_none()
    );
    rt.click("code-preview");
    rt.frame(0.2);
    assert!(shows(&rt, "<h1>Report</h1>"));
    rt.click("code-preview");
    rt.frame(0.2);
    rt.click("code-reload");
    rt.frame(0.2);
    let reload_html = next_call(&rx, "projects.readFile");
    reply(
        &mut rt,
        &reload_html,
        json!({"relativePath":"report.html","binary":false,"contents":"<h1>Updated</h1>","byteLength":16,"truncated":false}),
    );
    rt.click("code-preview");
    rt.frame(0.2);
    assert!(
        shows(&rt, "<h1>Updated</h1>") && !shows(&rt, "<h1>Report</h1>"),
        "HTML preview reload must re-read the file from disk and clear cached source highlights"
    );

    rt.update(|s, _| {
        s.shell
            .script
            .call(
                "patch",
                [Data::from_json(
                    &json!({"t":{"openPanel":{"kind":"code","path":"shape.stl"}}}),
                )],
            )
            .unwrap();
    });
    rt.frame(0.4);
    let read_stl = next_call(&rx, "projects.readFile");
    reply(
        &mut rt,
        &read_stl,
        json!({"relativePath":"shape.stl","binary":true,"byteLength":19,"truncated":false}),
    );
    let stl_surface = rect(&rt, "ws-surface-code-3d-source-t-shape.stl-new");
    assert_eq!(
        stl_surface[2], panel_rect[2],
        "3D file preview must fill the full panel width without a card wrapper"
    );
    assert!(
        !shows(&rt, "Preview unavailable"),
        "3D file in worktree must resolve against worktree cwd, not project root"
    );
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn branch_only_pull_request_enables_pull_request_but_keeps_linked_items_disabled() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut thread = linked_thread(json!([]), json!([]));
    thread["branchPullRequest"] = json!({
        "repository":"donnes/monodrive","number":42,
        "url":"https://github.com/donnes/monodrive/pull/42"
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":thread,"runs":[],"visibleTurnItems":[]}}),
    );
    reply(&mut rt, &menu_check(&rx, "t"), json!({"allowed":true}));
    sidebar_change(
        &mut rt,
        json!({"kind":"row.updated","row":{
            "threadId":"t","projectId":"p","title":"Live","section":"active","orderKey":"a",
            "updatedAt":"2026-12-15T10:11:00Z","branch":"un/test",
            "pullRequest":{"host":"github.com","repository":"donnes/monodrive","number":42,
                "url":"https://github.com/donnes/monodrive/pull/42","state":null,"title":null,"isDraft":false}
        }}),
    );
    rt.click("right-panel");
    rt.frame(0.45);
    assert!(
        element(&rt, "surface-pull-request").focusable,
        "branch-only PR must enable Pull request surface"
    );
    assert!(
        !element(&rt, "surface-link").focusable,
        "branch-only PR without explicit links or issues must keep Linked items disabled"
    );
}
