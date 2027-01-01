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
fn live_project_script_runs_in_a_new_terminal_tab_and_claims_control_when_done() {
    let shell = super::terminal::Shell::new();
    let (mut rt, rx) = shell.runtime();
    let stream = connect_thread(&mut rt, &rx);
    let first = rx.try_recv().expect("project list");
    let projects = if first["params"]["id"] == "bots.all" {
        list_bots(&mut rt, first["id"].as_str().unwrap(), json!([]));
        let preferences = rx.try_recv().expect("watch preferences");
        assert_eq!(preferences["params"]["id"], "settings.changes");
        rx.try_recv().expect("project list after settings")
    } else {
        first
    };
    assert_eq!(projects["params"], json!({"id":"projects.list","input":{}}));
    reply(
        &mut rt,
        &projects,
        json!({"projects":[{
            "id":"p",
            "title":"Project",
            "workspaceRoot":"/repo",
            "scripts":[
                {"id":"dev","name":"Dev server","command":"vp run dev","icon":"play"},
                {
                    "id":"preview","name":"Preview server","command":"vp run dev","icon":"play",
                    "autoOpenPreview":true,"previewUrl":"http://127.0.0.1:5173"
                }
            ]
        }]}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    rt.frame(0.2);

    rt.click("thread-details");
    rt.frame(0.2);
    assert!(
        rt.find("details-script").is_some(),
        "saved project scripts must appear in live Thread Details"
    );
    rt.click("details-script");
    rt.frame(0.2);
    rt.click("script-dev");
    rt.frame(0.2);

    let mut list = None;
    let mut open = None;
    for msg in rx.try_iter() {
        match msg["params"]["id"].as_str() {
            Some("terminal.list") => list = Some(msg),
            Some("terminal.open") => open = Some(msg),
            _ => {}
        }
    }
    let open = open.expect("running a project script must open a dedicated terminal");
    if let Some(list) = list {
        reply(&mut rt, &list, json!({"terminals":[]}));
    }
    let started = json!({
        "threadId":"t","terminalId":41,"title":"sh","cwd":"/repo","cols":80,"rows":24,
        "status":"running","openedBy":"person","busy":false,"exitCode":null
    });
    reply(&mut rt, &open, started.clone());

    let run_script = rx
        .try_iter()
        .find(|msg| msg["params"]["id"] == "terminal.runScript");
    let watch = shell.next(&mut rt, "terminal.output");
    assert_eq!(
        watch["params"]["input"],
        json!({"threadId":"t","terminalId":41}),
        "script terminal must not preempt runScript control while starting"
    );
    let run_script = run_script.expect("invoke terminal.runScript with scriptId");
    assert_eq!(run_script["params"]["input"]["threadId"], "t");
    assert_eq!(run_script["params"]["input"]["scriptId"], "dev");
    assert_eq!(run_script["params"]["input"]["terminalId"], 41);
    assert!(
        run_script["params"]["input"].get("command").is_none(),
        "live views must pass scriptId, never a raw command"
    );

    shell.says(json!({"type":"snapshot","terminal":started,"attachmentId":"obs-1","screen":""}));
    shell.says(json!({"type":"controller","attachmentId":"run-1"}));
    reply(
        &mut rt,
        &run_script,
        json!({
            "terminalId":41,"scriptId":"dev","scriptName":"Dev server",
            "exitCode":0,"output":"listening on 5173\n","truncated":false,"timedOut":false,"controlTaken":false
        }),
    );
    let claim = shell.next(&mut rt, "terminal.control");
    assert_eq!(claim["params"]["input"]["attachmentId"], "obs-1");

    // Switching to another tab and back must reattach to terminal 41 without re-running the script.
    rt.click("panel-new");
    rt.frame(0.3);
    rt.click("surface-folder");
    rt.frame(0.3);
    assert!(rt.find("panel-tab-files").is_some());
    rt.click("panel-tab-terminal-1");
    rt.frame(0.3);
    let mut reopen_list = None;
    let mut extra_open = false;
    let mut extra_script = false;
    for msg in rx.try_iter() {
        match msg["params"]["id"].as_str() {
            Some("terminal.list") => reopen_list = Some(msg),
            Some("terminal.open") => extra_open = true,
            Some("terminal.runScript") => extra_script = true,
            _ => {}
        }
    }
    assert!(
        !extra_open,
        "returning to a script tab must not open a second terminal"
    );
    assert!(
        !extra_script,
        "returning to a script tab must not re-run the script"
    );
    if let Some(reopen_list) = reopen_list {
        reply(&mut rt, &reopen_list, json!({"terminals":[started]}));
    }
    for msg in rx.try_iter() {
        assert_ne!(
            msg["params"]["id"], "terminal.runScript",
            "reattaching after terminal.list must not re-run the script"
        );
    }

    // Running a script with autoOpenPreview opens both the terminal and browser tabs without
    // losing the terminal binding when returning to the terminal tab.
    rt.click("thread-details");
    rt.frame(0.2);
    rt.click("details-script");
    rt.frame(0.2);
    rt.click("script-preview");
    rt.frame(0.2);
    let mut preview_open = None;
    for msg in rx.try_iter() {
        if msg["params"]["id"] == "terminal.open" {
            preview_open = Some(msg);
        }
    }
    let preview_open = preview_open.expect("open terminal for preview script");
    let preview_term = json!({
        "threadId":"t","terminalId":42,"title":"sh","cwd":"/repo","cols":80,"rows":24,
        "status":"running","openedBy":"person","busy":false,"exitCode":null
    });
    reply(&mut rt, &preview_open, preview_term.clone());
    rt.frame(0.2);
    let mut preview_script_runs = 0;
    for msg in rx.try_iter() {
        if msg["params"]["id"] == "terminal.runScript" {
            preview_script_runs += 1;
        }
    }
    assert_eq!(preview_script_runs, 1);
    let browser_tabs_before = rt
        .elements()
        .iter()
        .filter(|el| {
            !el.exiting
                && el
                    .key
                    .as_deref()
                    .is_some_and(|k| k.starts_with("panel-tab-browser-"))
        })
        .count();
    assert_eq!(
        browser_tabs_before, 1,
        "autoOpenPreview must open a browser tab"
    );
    rt.click("panel-tab-terminal-2");
    rt.frame(0.3);
    let mut back_list = None;
    for msg in rx.try_iter() {
        assert_ne!(
            msg["params"]["id"], "terminal.open",
            "returning to an autoOpenPreview script tab must not open a second terminal"
        );
        assert_ne!(
            msg["params"]["id"], "terminal.runScript",
            "returning to an autoOpenPreview script tab must not re-run the script"
        );
        if msg["params"]["id"] == "terminal.list" {
            back_list = Some(msg);
        }
    }
    if let Some(back_list) = back_list {
        reply(
            &mut rt,
            &back_list,
            json!({"terminals":[started, preview_term]}),
        );
    }
    let browser_tabs_after = rt
        .elements()
        .iter()
        .filter(|el| {
            !el.exiting
                && el
                    .key
                    .as_deref()
                    .is_some_and(|k| k.starts_with("panel-tab-browser-"))
        })
        .count();
    assert_eq!(
        browser_tabs_after, 1,
        "returning to an autoOpenPreview script tab must not open a second browser tab"
    );
}

pub(super) fn browser_tab(url: &str, revision: u32, status: &str, title: &str) -> Value {
    json!({
        "tabId":"tab-1","threadId":"t","url":url,"title":title,"status":status,"error":null,
        "canGoBack":revision > 1,"canGoForward":false,"revision":revision,"openedBy":"person",
        "window":null,"reveal":false,"revealSeq":0,"updatedAt":"2026-12-18T10:00:00.000Z"
    })
}

#[track_caller]
pub(super) fn next_call(rx: &Receiver<Value>, id: &str) -> Value {
    let found = rx.try_iter().find(|frame| frame["params"]["id"] == id);
    match found {
        Some(frame) => frame,
        None => panic!("no {id} call"),
    }
}

fn extension_running(rt: &mut Runtime<Window>, rx: &Receiver<Value>, id: &str) {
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
            {"_tag":"Snapshot","extensions":[{"id":id,"state":"active"}]}
        ]})),
    );
}

pub(super) fn browser_running(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> String {
    extension_running(rt, rx, "browser");
    let watch = next_call(rx, "browser.tabs");
    assert_eq!(watch["params"]["input"], json!({}));
    watch["id"].as_str().unwrap().to_owned()
}

#[test]
fn an_agent_opening_a_browser_tab_reveals_it_in_the_selected_thread() {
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

#[test]
fn an_agents_pages_open_where_someone_wants_them() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    let preferences = next_call(&rx, "settings.changes");
    deliver(
        &mut rt,
        preferences["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[{"id":"browser.agentPages","value":"hidden"}]}),
    );
    let extensions = rx
        .try_iter()
        .find(|frame| frame["method"] == "extension.watch")
        .expect("watch extensions");
    receive(
        &mut rt,
        Data::from_json(&json!({"id":extensions["id"],"chunk":true,"result":[
            {"_tag":"Snapshot","extensions":[{"id":"browser","state":"active"}]}
        ]})),
    );
    let watch = next_call(&rx, "browser.tabs");
    let shell_watch = watch["id"].as_str().unwrap();
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    deliver(&mut rt, shell_watch, json!({"type":"snapshot","tabs":[]}));
    let mut reveal = |id: &str, by: &str| {
        let mut tab = browser_tab("http://127.0.0.1:4123/", 1, "loading", "127.0.0.1:4123");
        tab["tabId"] = json!(id);
        tab["openedBy"] = json!(by);
        tab["reveal"] = json!(true);
        tab["revealSeq"] = json!(1);
        deliver(&mut rt, shell_watch, json!({"type":"updated","tab":tab}));
        rt.frame(0.4);
        rt.find(&format!("panel-tab-browser-{id}")).is_some()
    };
    assert!(!reveal("tab-7", "agent"));
    assert!(reveal("tab-8", "person"));
}

#[test]
fn a_page_floats_over_its_thread_until_someone_opens_it_or_closes_it() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    let shell_watch = browser_running(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    deliver(&mut rt, &shell_watch, json!({"type":"snapshot","tabs":[]}));
    let mut tab = browser_tab("http://127.0.0.1:4123/", 1, "ready", "Orders");
    tab["reveal"] = json!(true);
    tab["revealSeq"] = json!(1);
    deliver(
        &mut rt,
        &shell_watch,
        json!({"type":"updated","tab":tab.clone()}),
    );
    rt.frame(0.4);
    assert!(rt.find("browser-float").is_none(), "the panel shows it");

    let close_panel = |rt: &mut Runtime<Window>| {
        rt.click("right-panel");
        rt.frame(0.016);
        let watch = rx
            .try_iter()
            .filter(|frame| frame["params"]["id"] == "browser.tabs")
            .last()
            .expect("the page that floats follows its tab");
        deliver(
            rt,
            watch["id"].as_str().unwrap(),
            json!({"type":"snapshot","tabs":[tab]}),
        );
        for _ in 0..40 {
            rt.frame(0.016);
        }
    };
    close_panel(&mut rt);
    let before = element(&rt, "browser-float").rect;
    let thread = element(&rt, "thread-body").rect;
    let gap = thread[0] + thread[2] - before[0] - before[2];
    assert!((gap - 12.).abs() < 1., "it stopped {gap} from the side");
    let from = [before[0] + before[2] / 2., before[1] + before[3] / 2.];
    rt.pointer_down(from[0], from[1]);
    for step in 1..=4 {
        rt.pointer_move(from[0] - 130. * step as f32, from[1] + 100. * step as f32);
        rt.frame(0.1);
    }
    rt.pointer_up(from[0] - 520., from[1] + 400.);
    for _ in 0..60 {
        rt.frame(0.016);
    }
    let after = element(&rt, "browser-float").rect;
    assert!((after[0] - thread[0] - 12.).abs() < 1., "{thread:?} {after:?}");
    assert!(after[1] > before[1], "{before:?} {after:?}");

    rt.click("browser-float-close");
    rt.frame(0.4);
    assert!(rt.find("browser-float").is_none());
    rt.click("right-panel");
    rt.frame(0.4);
    assert!(rt.find("browser-view").is_some());
    close_panel(&mut rt);
    assert!(
        rt.find("browser-float").is_some(),
        "it floats once it was seen again"
    );
}

#[test]
fn turning_the_browser_off_closes_its_tabs_and_sends_links_to_the_system_browser() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    let preferences = next_call(&rx, "settings.changes");
    deliver(
        &mut rt,
        preferences["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[]}),
    );
    let extensions = rx
        .try_iter()
        .find(|frame| frame["method"] == "extension.watch")
        .expect("watch extensions");
    let browser = |rt: &mut Runtime<Window>, state: &str| {
        receive(
            rt,
            Data::from_json(&json!({"id":extensions["id"],"chunk":true,"result":[
                {"_tag":"Updated","status":{"id":"browser","state":state}}
            ]})),
        );
        rt.frame(0.4);
    };
    let follow = |rt: &mut Runtime<Window>| {
        rt.update(|s, _| {
            s.shell
                .script
                .call(
                    "patch",
                    [Data::from_json(
                        &json!({"t":{"openPanel":{"kind":"browser","url":"https://unblock.dev"}}}),
                    )],
                )
                .unwrap();
        });
        rt.frame(0.4);
    };
    browser(&mut rt, "active");
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    follow(&mut rt);
    assert!(shows(&rt, "unblock.dev"));
    assert!(rt.take_url_requests().is_empty());

    browser(&mut rt, "disabled");
    assert!(rt.find("panel").is_none());
    follow(&mut rt);
    assert!(rt.find("panel").is_none());
    assert_eq!(rt.take_url_requests(), ["https://unblock.dev"]);
}

fn devices(state: &str, acting: bool, order: Option<u32>) -> Value {
    devices_with("getting", state, acting, order)
}

fn devices_with(decoder: &str, state: &str, acting: bool, order: Option<u32>) -> Value {
    let opened: Vec<_> = order
        .map(|order| json!({"threadId":"t","deviceId":"Pixel_9","order":order}))
        .into_iter()
        .collect();
    let device = |id: &str, name: &str, state: &str, acting: bool| {
        json!({"deviceId":id,"name":name,"platform":"android","kind":"emulator",
            "state":state,"agentActing":acting})
    };
    json!({"here":"desk","missing":[],"problems":[],"decoder":decoder,"opened":opened,"devices":[
        device("Pixel_9", "Pixel 9", state, acting), device("Small", "Small Phone", "off", false)
    ]})
}

#[test]
fn devices_are_listed_under_their_machine_or_their_pool() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-phone");
    let follow = next_call(&rx, "device.changes");
    let device = |id: &str, name: &str, source: Value| {
        json!({"deviceId":id,"name":name,"platform":"ios","kind":"simulator","state":"off",
            "agentActing":false,"source":source})
    };
    let pool = json!({"id":"simlock","title":"Simlock","pool":true});
    deliver(
        &mut rt,
        follow["id"].as_str().unwrap(),
        json!({"here":"desk","missing":[],"problems":[],"decoder":"ready","opened":[],"devices":[
            device("simlock:1", "iPhone 17", pool),
            device("a64", "iPhone 18", json!({"id":"x86sim","title":"x86sim","pool":false})),
        ]}),
    );
    rt.frame(0.2);
    let top = |key: &str| element(&rt, key).rect[1];
    assert!(top("device-place-/") < top("device-row-/a64"));
    assert!(top("device-row-/a64") < top("device-place-/simlock"));
    assert!(top("device-place-/simlock") < top("device-row-/simlock:1"));
    assert!(shows(&rt, "desk") && shows(&rt, "Simlock"));
    assert!(shows(&rt, "x86sim"), "it says what runs it");

    rt.click("device-start-/a64");
    rt.frame(0.1);
    let start = next_call(&rx, "device.start");
    assert_eq!(start["params"]["input"]["deviceId"], "a64");
}

#[test]
fn an_agent_opening_a_device_shows_its_tab_and_who_is_in_control() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    extension_running(&mut rt, &rx, "device");
    let shell = next_call(&rx, "device.opened");
    let shell = shell["id"].as_str().unwrap();
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    let earlier = json!({"opened":[{"threadId":"t","deviceId":"Small","order":1}]});
    deliver(&mut rt, shell, earlier);
    rt.frame(0.4);
    assert!(
        rt.find("device-view").is_none(),
        "what was open before the window is not news"
    );
    deliver(
        &mut rt,
        shell,
        json!({"opened":[{"threadId":"t","deviceId":"Pixel_9","order":2}]}),
    );
    rt.frame(0.4);
    let follow = next_call(&rx, "device.changes");
    let follow = follow["id"].as_str().unwrap();

    let works = |rt: &Runtime<Window>, key: &str| !element(rt, key).disabled;
    deliver(&mut rt, follow, devices("on", true, Some(2)));
    rt.frame(0.2);
    assert!(shows(&rt, "Agent in control"));
    assert!(works(&rt, "device-power"));
    assert!(!works(&rt, "device-home"), "nothing is on screen yet");
    deliver(&mut rt, follow, devices("on", false, Some(2)));
    rt.frame(0.2);
    assert!(!shows(&rt, "Agent in control"), "a person took over");
    deliver(&mut rt, follow, devices("off", false, Some(2)));
    rt.frame(0.2);
    assert!(shows(&rt, "Pixel 9 is off"));
    assert!(!works(&rt, "device-power") && !works(&rt, "device-home"));

    rt.click("device-start");
    rt.frame(0.1);
    let start = next_call(&rx, "device.start");
    assert_eq!(start["params"]["input"], json!({"deviceId":"Pixel_9","threadId":"t"}));
}

fn simulator(rest: Value) -> Value {
    let mut device = json!({"deviceId":"A","name":"iPhone 18 Pro","platform":"ios",
        "kind":"simulator","state":"on","agentActing":false,"system":"iOS 27.0"});
    device
        .as_object_mut()
        .unwrap()
        .extend(rest.as_object().unwrap().clone());
    json!({"here":"desk","missing":[],"problems":[],"decoder":"getting","showFrame":true,
        "opened":[{"threadId":"t","deviceId":"A","order":1}],"devices":[device]})
}

#[test]
fn a_setting_shows_what_was_asked_until_the_device_answers_or_refuses() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-phone");
    let follow = next_call(&rx, "device.changes");
    deliver(
        &mut rt,
        follow["id"].as_str().unwrap(),
        simulator(json!({"can":["tools"]})),
    );
    rt.frame(0.2);
    rt.click("device-tools");
    rt.frame(0.4);
    let tools = next_call(&rx, "device.tools");
    assert!(element(&rt, "device-reduceMotion").disabled);

    let tools = tools["id"].as_str().unwrap();
    let item = |on: bool| {
        json!({"app":"com.example.shop","settings":{"appearance":"light","reduceMotion":on},
            "activity":[{"at":"2026-01-01T00:00:00.000Z","what":"Home"}]})
    };
    deliver(&mut rt, tools, item(false));
    rt.frame(0.2);
    assert!(shows(&rt, "com.example.shop") && shows(&rt, "Event log"));
    assert!(
        rt.find("device-voiceOver").is_none(),
        "this device has no such setting"
    );
    let on = |rt: &Runtime<Window>| element(rt, "device-reduceMotion").item_selected;

    rt.click("device-reduceMotion");
    rt.frame(0.1);
    let adjust = next_call(&rx, "device.adjust");
    assert_eq!(
        adjust["params"]["input"],
        json!({"deviceId":"A","change":{"do":"set","settings":{"reduceMotion":true}}})
    );
    deliver(&mut rt, tools, item(false));
    rt.frame(0.1);
    assert!(on(&rt), "what was read before the answer is not news");
    receive(
        &mut rt,
        Data::from_json(&json!({"id":adjust["id"],"error":{"message":"The simulator is busy."}})),
    );
    rt.frame(0.1);
    assert!(!on(&rt), "a refused change is not shown");
    assert!(shows(&rt, "The simulator is busy."));

    rt.key(rune::Key::Escape.into());
    rt.frame(0.1);
    rt.frame(0.6);
    assert!(rt.find("device-tools-panel").is_none());
}

#[test]
fn an_android_device_offers_its_own_settings_under_its_own_names() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-phone");
    let follow = next_call(&rx, "device.changes");
    let android = json!({"name":"Pixel 9","platform":"android","can":["tools"]});
    deliver(&mut rt, follow["id"].as_str().unwrap(), simulator(android));
    rt.frame(0.2);
    rt.click("device-tools");
    rt.frame(0.4);
    let tools = next_call(&rx, "device.tools");
    assert!(shows(&rt, "Font size") && !shows(&rt, "Liquid Glass"));
    deliver(
        &mut rt,
        tools["id"].as_str().unwrap(),
        json!({"settings":{"textSize":"extra-extra-large","voiceOver":true},"activity":[]}),
    );
    rt.frame(0.2);
    assert!(shows(&rt, "TalkBack") && shows(&rt, "130%"));
    assert!(!shows(&rt, "VoiceOver") && !shows(&rt, "Push notification"));
}

#[test]
fn coordinates_typed_for_one_device_are_not_shown_for_the_next() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-phone");
    let follow = next_call(&rx, "device.changes");
    let follow = follow["id"].as_str().unwrap();
    let both = |opened: &str, order: u32| {
        let mut all = simulator(json!({"can":["tools"]}));
        let mut other = all["devices"][0].clone();
        other["deviceId"] = json!("B");
        all["devices"].as_array_mut().unwrap().push(other);
        all["opened"] = json!([{"threadId":"t","deviceId":opened,"order":order}]);
        all
    };
    deliver(&mut rt, follow, both("A", 1));
    rt.frame(0.2);
    rt.click("device-tools");
    rt.frame(0.6);
    rt.click("device-latitude");
    rt.key(rune::Key::Text("12".into()).into());
    rt.frame(0.1);
    let latitude = |rt: &Runtime<Window>| rt.state.text_fields["device-latitude"].text.clone();
    assert_eq!(latitude(&rt), "12");

    deliver(&mut rt, follow, both("B", 2));
    rt.frame(0.2);
    assert_eq!(latitude(&rt), "");
}

#[test]
fn a_turned_device_lies_down_in_its_frame_or_in_a_drawn_one() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-phone");
    let follow = next_call(&rx, "device.changes");
    let follow = follow["id"].as_str().unwrap();
    deliver(&mut rt, follow, simulator(json!({"can":["frame"]})));
    rt.frame(0.1);
    let ask = next_call(&rx, "device.frame");
    receive(
        &mut rt,
        Data::from_json(&json!({"id":ask["id"],"result":{"png":"","width":456,"height":910,
            "screen":{"x":27,"y":18,"width":402,"height":874,"radius":62}}})),
    );
    rt.frame(0.1);
    rt.frame(0.6);
    let room = rect(&rt, "device-room");
    assert!((room[3] / room[2] - 910. / 456.).abs() < 0.02, "{room:?}");
    assert!(rt.find("device-drawn-frame").is_none());
    let (scale, picture) = (room[2] / 456., rect(&rt, "device-frame"));
    for (side, points) in [(0, 27.), (1, 18.)] {
        let hole = room[side] + points * scale;
        let end = hole + [402., 874.][side] * scale;
        assert!(picture[side] < hole - 1., "{picture:?}");
        assert!(picture[side] + picture[side + 2] > end + 1., "{picture:?}");
    }

    deliver(
        &mut rt,
        follow,
        simulator(json!({"can":["frame"],"turned":true})),
    );
    rt.frame(0.1);
    rt.frame(0.8);
    let room = rect(&rt, "device-room");
    assert!((room[2] / room[3] - 910. / 456.).abs() < 0.02, "{room:?}");

    rt.click("device-show-frame");
    rt.frame(0.1);
    let save = next_call(&rx, "settings.set");
    assert_eq!(
        save["params"]["input"],
        json!({"id":"device.showFrame","value":false})
    );
    assert!(rt.find("device-frame-art").is_none());

    let mut set_by_space = simulator(json!({"can":["frame"]}));
    set_by_space["showFrameLayer"] = json!("space");
    set_by_space["showFrame"] = json!(false);
    deliver(&mut rt, follow, set_by_space);
    rt.click("device-show-frame");
    rt.frame(0.1);
    let save = next_call(&rx, "settings.set");
    assert_eq!(
        save["params"]["input"],
        json!({"id":"device.showFrame","value":true,"layer":"space"})
    );
    rt.click("device-show-frame");
    rt.frame(0.1);

    deliver(&mut rt, follow, devices("on", false, Some(2)));
    rt.click("device-show-frame");
    rt.frame(0.2);
    assert!(rt.find("device-drawn-frame").is_some());
}

#[test]
fn what_a_device_refused_is_swiped_away_and_the_next_refusal_shows() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-phone");
    let follow = next_call(&rx, "device.changes");
    let follow = follow["id"].as_str().unwrap();
    deliver(&mut rt, follow, devices("off", false, Some(1)));
    rt.frame(0.2);
    let mut refused = |why: &str| {
        rt.click("device-start");
        rt.frame(0.1);
        let start = next_call(&rx, "device.start");
        receive(
            &mut rt,
            Data::from_json(&json!({"id":start["id"],"error":{"message":why}})),
        );
        rt.frame(0.1);
        rt.frame(0.5);
        assert!(shows(&rt, why));
        toasts::swipe_away(&mut rt, "device-error");
        assert!(!shows(&rt, why));
    };
    refused("The emulator is busy.");
    refused("The emulator is gone.");
}

#[test]
fn a_decoder_that_did_not_download_says_why_and_is_asked_for_again_only_by_the_person() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-phone");
    let follow = next_call(&rx, "device.changes");
    let follow = follow["id"].as_str().unwrap();
    let needed = || devices_with("needed", "on", false, Some(1));
    deliver(&mut rt, follow, needed());
    rt.frame(0.1);
    let get = next_call(&rx, "device.getDecoder");
    deliver(
        &mut rt,
        follow,
        devices_with("getting", "on", false, Some(1)),
    );
    receive(
        &mut rt,
        Data::from_json(&json!({"id":get["id"],"error":{"_tag":"Cause","data":[
            {"_tag":"Fail","error":{"_tag":"CommandFailed","reason":"Cisco can't be reached."}}
        ]}})),
    );
    rt.frame(0.1);
    deliver(&mut rt, follow, needed());
    rt.frame(0.2);
    assert!(shows(&rt, "Cisco can't be reached."));
    assert!(
        rx.try_iter()
            .all(|frame| frame["params"]["id"] != "device.getDecoder"),
        "it asked again by itself"
    );
    rt.click("device-decoder");
    rt.frame(0.1);
    next_call(&rx, "device.getDecoder");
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
fn live_issue_detail_edits_title_body_labels_and_loads_earlier_comments() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let url = LINKED_ISSUE;
    let issue = json!({
        "tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12",
        "url":url,"displayKey":"#12",
        "title":"Fix sync queue","source":"manual","linkedAt":"2026-12-18T10:00:00.000Z"
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":linked_thread(json!([issue]), json!([])),"runs":[],"visibleTurnItems":[]}}),
    );
    reply(&mut rt, &menu_check(&rx, "t"), json!({"allowed":true}));
    open_surface(&mut rt, "surface-link");
    let detail = json!({
        "tracker": "github",
        "host": "github.com",
        "scope": "donnes/monodrive",
        "key": "12",
        "displayKey": "#12",
        "title": "Fix sync queue",
        "url": url,
        "state": {"name": "Open", "category": "open"},
        "states": [{"name": "Open", "category": "open"}, {"name": "Closed", "category": "closed"}],
        "author": "donnes",
        "assignees": [],
        "labels": ["bug"],
        "createdAt": "2026-12-15T09:00:00Z",
        "updatedAt": "2026-12-15T10:00:00Z",
        "closedAt": null,
        "body": "Original body",
        "commentCount": 2,
        "comments": [{"id": "c2", "author": "donnes", "body": "Latest comment", "createdAt": "2026-12-15T10:00:00Z"}],
        "commentsTruncated": true,
        "commentsCursor": "cursor-older",
        "viewerPermissions": {"setState": true, "comment": true, "edit": true, "labels": true, "assignees": true},
        "linkedPullRequests": []
    });
    reply(
        &mut rt,
        &next_call(&rx, "source-control.issue"),
        detail.clone(),
    );
    rt.click("linked-issue-12");
    rt.frame(0.2);
    let read = next_call(&rx, "source-control.issue");
    reply(&mut rt, &read, detail);

    // Load earlier comments inline.
    rt.click("issue-load-earlier");
    rt.frame(0.2);
    let page = next_call(&rx, "source-control.issueComments");
    assert_eq!(page["params"]["input"]["cursor"], "cursor-older");
    reply(
        &mut rt,
        &page,
        json!({
            "comments": [{"id": "c1", "author": "alice", "body": "Earlier comment", "createdAt": "2026-12-15T09:30:00Z"}],
            "nextCursor": null
        }),
    );
    assert!(shows(&rt, "Earlier comment"));
    assert!(rt.find("issue-load-earlier").is_none());

    // The title and the description are edited apart, and each saves only itself.
    rt.click("issue-edit-body-start");
    rt.frame(0.1);
    rt.click("issue-edit-body-cancel");
    rt.frame(0.1);
    rt.click("issue-edit-title-start");
    rt.frame(0.1);
    rt.paste(" again");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let edit = next_call(&rx, "source-control.updateIssue");
    assert_eq!(edit["params"]["input"]["title"], "Fix sync queue again");
    assert!(edit["params"]["input"].get("body").is_none());
    reply(
        &mut rt,
        &edit,
        json!({"tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12"}),
    );
    let reread = next_call(&rx, "source-control.issue");
    reply(
        &mut rt,
        &reread,
        json!({
            "tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12",
            "displayKey":"#12","title":"Fix sync queue","url":url,
            "state":{"name":"Open","category":"open"},"states":[{"name":"Open","category":"open"}],
            "author":"donnes","assignees":[],"labels":["bug"],"createdAt":"2026-12-15T09:00:00Z",
            "updatedAt":"2026-12-15T10:05:00Z","closedAt":null,"body":"Original body",
            "commentCount":1,"comments":[],"commentsTruncated":false,"commentsCursor":null,
            "viewerPermissions":{"setState":true,"comment":true,"edit":true,"labels":true,"assignees":true},
            "linkedPullRequests":[]
        }),
    );

    // Edit labels via issueCandidates.
    rt.click("issue-edit-labels");
    rt.frame(0.2);
    let cands = next_call(&rx, "source-control.issueCandidates");
    reply(
        &mut rt,
        &cands,
        json!({
            "labels": [{"name": "bug", "color": "ff0000"}, {"name": "urgent", "color": "ff9900"}, {"name": "triaged", "color": "00aa55"}],
            "assignees": [{"login": "donnes", "name": "Donald"}],
            "truncated": false
        }),
    );
    rt.click("issue-label-opt-urgent");
    rt.frame(0.2);
    let label_edit = next_call(&rx, "source-control.updateIssue");
    assert_eq!(
        label_edit["params"]["input"]["labels"],
        json!(["bug", "urgent"])
    );
    reply(
        &mut rt,
        &label_edit,
        json!({"tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12"}),
    );
    let label_reread = next_call(&rx, "source-control.issue");
    // While reread is in flight, clicking another label must be ignored so it cannot overwrite the first update.
    rt.click("issue-label-opt-triaged");
    rt.frame(0.1);
    assert!(
        rx.try_iter()
            .all(|frame| frame["params"]["id"] != "source-control.updateIssue"),
        "label update fired while post-mutation reread was still in flight"
    );
    reply(
        &mut rt,
        &label_reread,
        json!({
            "tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12",
            "displayKey":"#12","title":"Fix sync queue","url":url,
            "state":{"name":"Open","category":"open"},"states":[{"name":"Open","category":"open"}],
            "author":"donnes","assignees":[],"labels":["bug","urgent"],"createdAt":"2026-12-15T09:00:00Z",
            "updatedAt":"2026-12-15T10:06:00Z","closedAt":null,"body":"Original body",
            "commentCount":1,"comments":[],"commentsTruncated":false,"commentsCursor":null,
            "viewerPermissions":{"setState":true,"comment":true,"edit":true,"labels":true,"assignees":true},
            "linkedPullRequests":[]
        }),
    );
    rt.click("issue-label-opt-triaged");
    rt.frame(0.2);
    let second_label = next_call(&rx, "source-control.updateIssue");
    assert_eq!(
        second_label["params"]["input"]["labels"],
        json!(["bug", "urgent", "triaged"])
    );
}

fn issue_with_activity() -> (Runtime<Window>, Receiver<Value>, Option<Value>) {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let url = LINKED_ISSUE;
    let issue = json!({
        "tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12","url":url,"displayKey":"#12",
        "title":"Fix sync queue","source":"manual","linkedAt":"2026-12-18T10:00:00.000Z"
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":linked_thread(json!([issue]), json!([])),"runs":[],"visibleTurnItems":[]}}),
    );
    reply(&mut rt, &menu_check(&rx, "t"), json!({"allowed":true}));
    open_surface(&mut rt, "surface-link");
    let detail = json!({
        "tracker":"github","host":"github.com","scope":"donnes/monodrive","key":"12","displayKey":"#12",
        "title":"Fix sync queue","url":url,"state":{"name":"Open","category":"open"},
        "states":[{"name":"Open","category":"open"},{"name":"Closed","category":"closed"}],
        "author":"zoe","assignees":["zoe"],"labels":["bug"],"labelColors":{"bug":"00c800"},
        "avatars":{"zoe":"https://avatars.githubusercontent.com/u/1?v=4"},
        "createdAt":"2026-12-15T09:00:00Z","updatedAt":"2026-12-15T10:00:00Z","closedAt":null,
        "body":"Uploads stall.","commentCount":1,"commentsTruncated":false,"commentsCursor":null,
        "comments":[{"id":"c1","author":"zoe","body":"Seen twice.","createdAt":"2026-12-15T10:00:00Z"}],
        "viewerPermissions":{"setState":true,"comment":true,"edit":true,"labels":true,"assignees":true},
        "linkedPullRequests":[],
        "activity":[{
            "id":"e1","kind":"referenced","actor":"zoe","createdAt":"2026-12-15T10:05:00Z","detail":null,
            "reference":{"kind":"pull-request","repository":"donnes/monodrive","number":31,"url":"https://github.com/donnes/monodrive/pull/31"}
        }]
    });
    reply(
        &mut rt,
        &next_call(&rx, "source-control.issue"),
        detail.clone(),
    );
    rt.click("linked-issue-12");
    rt.frame(0.2);
    let calls: Vec<_> = rx.try_iter().collect();
    let of = |id: &'static str| calls.iter().filter(move |call| call["params"]["id"] == id);
    reply(&mut rt, of("source-control.issue").next().unwrap(), detail);
    assert!(
        of("source-control.avatar").count() <= 1,
        "a person's picture is asked for once"
    );
    let picture = of("source-control.avatar").next().cloned();
    (rt, rx, picture)
}

fn has_color(rt: &mut Runtime<Window>, within: &str, color: [u8; 3]) -> bool {
    let shot = rt.capture_subtree_pixels(within).unwrap();
    let (_, _, pixels) = shot.to_rgba().unwrap();
    pixels.chunks(4).any(|pixel| pixel[..3] == color)
}

#[test]
fn live_issue_detail_shows_pictures_and_the_colors_of_labels() {
    let picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEElEQVR42mNgOMGAHQ0tCQCJ5TIBgf2TMgAAAABJRU5ErkJggg==";
    let (mut rt, rx, asked) = issue_with_activity();
    let asked = asked.expect("the picture is asked for");
    assert_eq!(
        asked["params"]["input"],
        json!({"url":"https://avatars.githubusercontent.com/u/1?v=4"})
    );
    let letters = |rt: &Runtime<Window>| {
        let elements = rt.elements();
        let is_letter = |e: &&rune::ElementInfo| e.text.as_deref() == Some("z");
        elements.iter().filter(is_letter).count()
    };
    assert_eq!(letters(&rt), 4, "a letter stands in for each picture");
    reply(&mut rt, &asked, json!({"image":picture}));
    let image = crate::images::resolve_image_at(picture, None, Some(16.)).unwrap();
    while !image.is_ready() {
        std::thread::yield_now();
    }
    rt.frame(1. / 60.);
    assert_eq!(letters(&rt), 0);

    assert!(has_color(&mut rt, "issue-label-bug", [0, 200, 0]));
    rt.click("issue-edit-labels");
    rt.frame(0.3);
    reply(
        &mut rt,
        &next_call(&rx, "source-control.issueCandidates"),
        json!({"labels":[{"name":"sync","color":"c80000"}],"assignees":[],"truncated":false}),
    );
    rt.frame(0.3);
    assert!(has_color(&mut rt, "issue-label-opt-sync", [200, 0, 0]));
}

#[test]
fn live_issue_headers_and_events_are_as_wide_as_their_text() {
    let (rt, _, _) = issue_with_activity();
    let panel = rect(&rt, "panel");
    for key in ["issue-description", "issue-activity", "issue-event-e1"] {
        let [x, _, w, _] = rect(&rt, key);
        assert!(
            x + w < panel[0] + panel[2] - 80.,
            "{key} takes the whole row"
        );
    }
}

#[test]
fn live_issue_label_picker_holds_what_it_shows_while_it_loads_and_after() {
    let (mut rt, rx, _) = issue_with_activity();
    rt.click("issue-edit-labels");
    rt.frame(0.3);
    let menu = rect(&rt, "issue-labels-menu");
    let waiting: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| {
            e.key
                .as_deref()
                .is_some_and(|key| key.starts_with("issue-labels-sk"))
        })
        .collect();
    assert!(!waiting.is_empty());
    for e in waiting {
        let [x, _, w, _] = e.rect;
        assert!(
            menu[0] <= x && x + w <= menu[0] + menu[2],
            "{:?} runs out of the picker",
            e.key
        );
    }
    let labels: Vec<_> = (0..40)
        .map(|i| json!({"name":format!("area {i}"),"color":null}))
        .collect();
    reply(
        &mut rt,
        &next_call(&rx, "source-control.issueCandidates"),
        json!({"labels":labels,"assignees":[],"truncated":false}),
    );
    rt.frame(0.3);
    assert!(rect(&rt, "issue-labels-menu")[3] <= 260.);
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
    let html_surface = rect(&rt, "html-page-frame-code-html-source-t-report.html-new");
    assert_eq!(
        html_surface[2], panel_rect[2],
        "HTML file preview must fill the full panel width without a card wrapper"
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
                    &json!({"t":{"openPanel":{"kind":"code","path":"long.html"}}}),
                )],
            )
            .unwrap();
    });
    rt.frame(0.4);
    let read_long = next_call(&rx, "projects.readFile");
    reply(
        &mut rt,
        &read_long,
        json!({"relativePath":"long.html","binary":false,"contents":"<h1>Long</h1>","byteLength":2_000_000,"truncated":true}),
    );
    rt.frame(0.2);
    assert!(!shows(&rt, "Showing the first 1 MiB"));
    rt.click("code-preview");
    rt.frame(0.2);
    assert!(shows(&rt, "Showing the first 1 MiB"));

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
    let read_model = next_call(&rx, "threads.file");
    let shape = worktree.join("shape.stl").to_string_lossy().into_owned();
    assert_eq!(
        read_model["params"]["input"],
        json!({"threadId":"t","path":shape,"model":true}),
        "3D file in worktree must resolve against worktree cwd, not project root"
    );
    reply(
        &mut rt,
        &read_model,
        json!({"path":shape,"sizeBytes":19,"modifiedAt":1}),
    );
    rt.frame(0.2);
    let stl_surface = rect(&rt, "html-page-frame-code-3d-source-t-shape.stl-new");
    assert_eq!(
        stl_surface[2], panel_rect[2],
        "3D file preview must fill the full panel width without a card wrapper"
    );

    rt.click("code-reload");
    assert_eq!(
        next_call(&rx, "threads.file")["params"],
        read_model["params"],
        "Reload preview must ask for the 3D file again"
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

#[test]
fn panel_strips_picker_on_direct_open_expands_on_narrow_window_and_persists_tabs() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    rt.frame(0.2);

    // Open the empty picker, then toggle the diff directly — picker tab must be stripped.
    rt.click("right-panel");
    rt.frame(0.3);
    assert!(rt.find("panel-tab-picker").is_some());
    chord(&mut rt, 'd', rune::Mods::default());
    rt.frame(0.3);
    assert!(
        rt.find("panel-tab-picker").is_none(),
        "opening a surface directly must not leave a stale picker tab behind"
    );
    assert!(rt.find("panel-tab-diff").is_some());

    // Resize below 756px split threshold: panel expands cleanly instead of crushing below 340px.
    rt.set_viewport((640., 800.), 1.);
    rt.frame(0.3);
    let panel_rect = rect(&rt, "panel");
    assert!(
        panel_rect[2] >= 600.,
        "narrow window must expand panel instead of crushing below 340px (got {})",
        panel_rect[2]
    );
    assert!(rt.find("panel-resize").is_none());

    // Session JSON captures open panel tabs and restores them cleanly into a fresh window.
    let Some(Ok(Data::String(saved_json))) = rt.state.shell.eval("session", &[]) else {
        panic!("expected session JSON");
    };
    let saved: Value = serde_json::from_str(&saved_json).unwrap();
    assert_eq!(saved["panels"]["t"]["visible"], true);
    assert_eq!(saved["panels"]["t"]["activeId"], "diff");
    assert_eq!(saved["panels"]["t"]["tabs"][0]["kind"], "diff");

    let (mut restored, rx2) = live_runtime();
    restored
        .state
        .shell
        .script
        .call("restore", [Data::from_json(&saved)])
        .unwrap();
    let stream2 = connect_thread(&mut restored, &rx2);
    deliver(
        &mut restored,
        &stream2,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    restored.frame(0.3);
    assert!(
        restored.find("panel-tab-diff").is_some(),
        "restoring a desktop session must reopen the thread's saved panel tabs"
    );

    // At 1080px with a 400px sidebar, split layout auto-hides the sidebar instead of overflowing.
    let mut wide_sidebar = saved.clone();
    wide_sidebar["sidebarWidth"] = json!(400);
    wide_sidebar["showSidebar"] = json!(true);
    let (mut narrow_split, rx_narrow) = live_runtime();
    narrow_split.set_viewport((1600., 800.), 1.);
    narrow_split
        .state
        .shell
        .script
        .call("restore", [Data::from_json(&wide_sidebar)])
        .unwrap();
    let stream_narrow = connect_thread(&mut narrow_split, &rx_narrow);
    deliver(
        &mut narrow_split,
        &stream_narrow,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    narrow_split.set_viewport((1080., 800.), 1.);
    narrow_split.frame(0.3);
    let p_rect = rect(&narrow_split, "panel");
    assert!(
        p_rect[0] + p_rect[2] <= 1080.,
        "panel must not overflow 1080px viewport when sidebar is 400px (rect: {p_rect:?})"
    );

    // Restoring a single browser-3 tab must advance serial past 3 so the next browser tab does not overwrite it.
    let browser_saved = json!({
        "showSidebar": true,
        "preferredWidth": 520,
        "sidebarWidth": 280,
        "panels": {
            "t": {
                "visible": true,
                "full": false,
                "activeId": "browser-3",
                "tabs": [{
                    "id": "browser-3",
                    "kind": "browser",
                    "title": "example.com",
                    "symbol": "globe",
                    "url": "https://example.com"
                }]
            }
        }
    });
    let (mut browser_rt, rx_browser) = live_runtime();
    browser_rt
        .state
        .shell
        .script
        .call("restore", [Data::from_json(&browser_saved)])
        .unwrap();
    let stream_b = connect_thread(&mut browser_rt, &rx_browser);
    deliver(
        &mut browser_rt,
        &stream_b,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    browser_rt.frame(0.2);
    browser_rt.update(|s, _| {
        s.shell
            .script
            .call(
                "patch",
                [Data::from_json(
                    &json!({"t":{"openPanel":{"kind":"browser","url":"https://unblock.dev"}}}),
                )],
            )
            .unwrap();
    });
    browser_rt.frame(0.2);
    assert!(
        browser_rt.find("panel-tab-browser-3").is_some()
            && browser_rt.find("panel-tab-browser-4").is_some(),
        "opening a new browser tab after restoring browser-3 must allocate browser-4"
    );

    // Visiting 25 empty threads must not evict thread t's open panel from session().
    let mut rows = vec![json!({
        "threadId":"t","projectId":"p","title":"First","section":"active","orderKey":"a",
        "updatedAt":"2026-12-15T10:10:00Z"
    })];
    for idx in 0..25 {
        rows.push(json!({
            "threadId": format!("empty-{idx}"),
            "projectId": "p",
            "title": format!("Empty {idx}"),
            "section": "active",
            "orderKey": format!("b-{idx:02}"),
            "updatedAt": "2026-12-15T10:00:00Z"
        }));
    }
    sidebar_change(
        &mut browser_rt,
        json!({"kind":"snapshot","rows":rows,"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}],"olderSettled":[]}),
    );
    for idx in 0..25 {
        let tid = format!("empty-{idx}");
        browser_rt.update(|s, _| {
            let _ = s.shell.script.call("select", [Data::String(tid.clone())]);
        });
        browser_rt.frame(0.05);
    }
    let Some(Ok(Data::String(after_empty_json))) = browser_rt.state.shell.eval("session", &[])
    else {
        panic!("expected session JSON");
    };
    let after_empty: Value = serde_json::from_str(&after_empty_json).unwrap();
    assert!(
        after_empty["panels"]["t"].is_object(),
        "visiting 25 empty threads must not evict a thread's saved panel"
    );
}

#[test]
fn live_linked_items_one_click_link_composer_attach_and_start_thread() {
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
    let related_pr_url = "https://github.com/donnes/monodrive/pull/77";
    reply(
        &mut rt,
        &read,
        json!({
            "url":LINKED_ISSUE,
            "title":"Handle a full disk during sync",
            "state":{"name":"Open","category":"open"},
            "body":"Sync pauses cleanly when disk is full.",
            "assignees":[],
            "comments":[],
            "commentCount":0,
            "linkedPullRequests":[{
                "url":related_pr_url,
                "number":77,
                "repository":"donnes/monodrive",
                "title":"Guard disk full writes",
                "state":"open",
                "isDraft":false
            }]
        }),
    );

    // 1. Issue-discovered related PR exposes a one-click Link button that invokes threads.linkPullRequest.
    let related_row = rect(&rt, "linked-pr-77");
    rt.pointer_move(related_row[0] + 20., related_row[1] + 20.);
    rt.frame(0.2);
    assert!(
        rt.find("linked-link-pr-77").is_some(),
        "unlinked issue-discovered PR must expose a one-click Link button"
    );
    rt.click("linked-link-pr-77");
    rt.frame(0.1);
    let link_call = next_call(&rx, "threads.linkPullRequest");
    assert_eq!(
        link_call["params"]["input"],
        json!({"threadId":"t","pullRequest":related_pr_url})
    );
    reply(
        &mut rt,
        &link_call,
        json!({"pullRequest":{"host":"github.com","repository":"donnes/monodrive","number":77,"url":related_pr_url},"alreadyLinked":false}),
    );

    // 2. Open the issue detail panel -> attach to composer via "Ask a question" -> submit sends the note.
    rt.click("linked-issue-12");
    rt.frame(0.3);
    assert!(rt.find("issue-actions").is_some());
    rt.click("issue-actions");
    rt.frame(0.2);
    assert!(
        rt.find("issue-ask").is_some(),
        "live issue panel must expose composer attachment actions"
    );
    rt.click("issue-ask");
    rt.frame(0.2);
    assert!(
        rt.find("review-comments").is_some(),
        "attaching an issue in live mode must display the review-comments chip in the composer"
    );
    rt.click("composer-t");
    rt.frame(0.1);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    let send_call = next_call(&rx, "threads.send");
    let sent_text = send_call["params"]["input"]["text"].as_str().unwrap_or("");
    assert!(
        sent_text.contains("#12") && sent_text.contains(LINKED_ISSUE),
        "live threads.send must include attached review comment: {sent_text:?}"
    );
    assert!(
        rt.find("review-comments").is_none(),
        "submitting must clear attached review comments"
    );
    reply(
        &mut rt,
        &send_call,
        json!({"delivery":"started","runId":"r-att","messageId":"m-att"}),
    );

    // 3. Issue detail panel exposes "Start thread" in live mode, creating and linking a thread.
    assert!(
        rt.find("issue-build-12").is_some(),
        "live issue panel must expose Start thread"
    );
    rt.click("issue-build-12");
    rt.frame(0.2);
    rt.click("build-in-p");
    rt.frame(0.2);
    let create_call = next_call(&rx, "threads.create");
    assert_eq!(create_call["params"]["input"]["folder"], "/repo");
    sidebar_change(
        &mut rt,
        json!({"kind":"row.updated","row":{
            "threadId":"t-built","projectId":"p","title":"#12 · Handle a full disk during sync",
            "section":"active","orderKey":"a0","updatedAt":"2026-12-15T10:12:00Z"
        }}),
    );
    reply(&mut rt, &create_call, json!({"threadId":"t-built"}));
    rt.frame(0.2);
    rt.frame(0.2);
    let mut link_issue_call = None;
    let mut built_stream = None;
    for msg in rx.try_iter() {
        if msg["params"]["id"] == "threads.linkIssue" {
            link_issue_call = Some(msg);
        } else if msg["method"] == "stream.subscribe" && msg["params"]["id"] == "threads.thread" {
            built_stream = Some(msg);
        }
    }
    let link_issue_call = link_issue_call.expect("invoke threads.linkIssue");
    assert_eq!(
        link_issue_call["params"]["input"],
        json!({"threadId":"t-built","issue":LINKED_ISSUE})
    );
    let built_stream = built_stream.expect("subscribe to new thread stream");
    deliver(
        &mut rt,
        built_stream["id"].as_str().unwrap(),
        json!({"kind":"snapshot","projection":{"thread":{"id":"t-built","title":"#12"},"runs":[],"visibleTurnItems":[]}}),
    );
    // Surface a link failure on the new thread with a retry action that re-invokes threads.linkIssue.
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":link_issue_call["id"],"error":{"message":"Issue link failed temporarily."}}),
        ),
    );
    rt.frame(0.2);
    assert!(
        shows(&rt, "Issue link failed temporarily"),
        "failed issue link must surface an error banner on the created thread"
    );
    assert!(
        rt.find("retry-link-issue").is_some(),
        "failed issue link must offer a retry button"
    );
    rt.click("retry-link-issue");
    rt.frame(0.2);
    let retry_link_call = next_call(&rx, "threads.linkIssue");
    assert_eq!(
        retry_link_call["params"]["input"],
        json!({"threadId":"t-built","issue":LINKED_ISSUE})
    );
    reply(&mut rt, &retry_link_call, json!({"alreadyLinked":false}));
    let draft_text = rt
        .state
        .text_fields
        .get("composer-t-built")
        .map(|edit| edit.text.as_str())
        .unwrap_or("");
    assert!(
        draft_text.contains("#12") && draft_text.contains(LINKED_ISSUE),
        "Start thread must populate the new thread composer draft: {draft_text:?}"
    );
}

fn shown_file(name: &str, kind: &str, item: &str, size: Value) -> Value {
    json!({"name":name,"kind":kind,"path":format!("/shots/{name}"),"from":"agent","itemId":item,
        "at":"2026-12-18T10:00:00.000Z","sizeBytes":size,"modifiedAt":if size.is_null() { Value::Null } else { json!(1) }})
}

fn media_calls(rx: &Receiver<Value>) -> Vec<Value> {
    rx.try_iter()
        .filter(|call| call["params"]["id"] == "threads.media")
        .collect()
}

fn media_call(rx: &Receiver<Value>) -> Option<Value> {
    media_calls(rx).into_iter().next()
}

/// Answers each of the gallery's `calls` with those of `listed` its tab has.
fn list_media(rt: &mut Runtime<Window>, calls: &[Value], listed: &[Value]) {
    for call in calls {
        let files = call["params"]["input"]["only"] == "files";
        let media: Vec<_> = listed
            .iter()
            .filter(|entry| (entry["kind"] == "file") == files)
            .collect();
        reply(
            rt,
            call,
            json!({"media":media,"hasMore":false,"nextCursor":null}),
        );
    }
}

#[test]
fn gallery_browses_a_threads_files_and_follows_new_ones() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    open_surface(&mut rt, "surface-image");
    let calls = media_calls(&rx);
    assert_eq!(calls.len(), 2, "opening the gallery lists both its tabs");
    assert_eq!(calls[0]["params"]["input"]["threadId"], "t");
    let listed = [
        shown_file("memo.webm-audio", "audio", "i5", json!(64)),
        shown_file("clip.mp4", "video", "i3", json!(2048)),
        shown_file("gone.png", "image", "i2", Value::Null),
        shown_file("sizes.csv", "file", "i1", json!(12)),
        shown_file("gone.pdf", "file", "i0", Value::Null),
    ];
    list_media(&mut rt, &calls, &listed);
    rt.frame(0.3);
    assert!(shows(&rt, "Unavailable") && rt.find("gallery-/shots/sizes.csv").is_none());

    rt.click("gallery-/shots/memo.webm-audio");
    rt.frame(0.3);
    rt.click("gallery-open");
    assert_eq!(
        rt.take_path_requests()[0].path,
        std::path::Path::new("/shots/memo.webm-audio")
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);

    rt.click("gallery-/shots/clip.mp4");
    rt.frame(0.3);
    assert!(rt.find("gallery-open").is_some());
    rt.click("gallery-open");
    assert_eq!(
        rt.take_path_requests()[0].path,
        std::path::Path::new("/shots/clip.mp4")
    );
    press(&mut rt, rune::Key::Right);
    rt.frame(0.3);
    assert!(rt.find("gallery-open").is_none() && shows(&rt, "gone.png"));
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    assert!(element(&rt, "gallery-/shots/gone.png").focused);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);

    rt.click("files");
    rt.frame(0.3);
    assert!(
        rt.elements().iter().any(|e| e
            .text
            .as_deref()
            .is_some_and(|text| text.ends_with(" · Unavailable"))),
        "a deleted document must say so in the list"
    );
    rt.click("gallery-/shots/sizes.csv");
    rt.frame(0.1);
    let read = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "projects.readFile")
        .unwrap();
    assert_eq!(
        read["params"]["input"],
        json!({"cwd":"/shots","relativePath":"sizes.csv"})
    );
    reply(
        &mut rt,
        &read,
        json!({"relativePath":"sizes.csv","contents":"width,fits\n","byteLength":11,"truncated":false}),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "width,fits"));

    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
            "id":"i4","runId":"r","ordinal":4,"type":"dynamic_tool","toolName":"Read","status":"completed",
            "viewedImagePath":"/shots/new.png","input":{}}}}),
    );
    rt.frame(0.3);
    assert!(
        !media_calls(&rx).is_empty(),
        "an image the agent views while the gallery is open must appear in it"
    );
}

pub(super) fn recording(name: &str, seconds: u32) -> std::path::PathBuf {
    const RATE: u32 = 8000;
    let samples = seconds * RATE;
    let mut wav = Vec::from(*b"RIFF");
    wav.extend((36 + samples).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16_u32.to_le_bytes());
    wav.extend([1_u16, 1].map(u16::to_le_bytes).concat());
    wav.extend([RATE, RATE].map(u32::to_le_bytes).concat());
    wav.extend([1_u16, 8].map(u16::to_le_bytes).concat());
    wav.extend(b"data");
    wav.extend(samples.to_le_bytes());
    wav.extend((0..samples).map(|at| if at % 40 < 20 { 90 } else { 166 }));
    let path = std::env::temp_dir().join(format!("unblock-{}-{name}", std::process::id()));
    std::fs::write(&path, wav).unwrap();
    path
}

#[test]
fn gallery_plays_a_recording_in_place_and_stops_it_when_left() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    let path = recording("tone.wav", 20);
    let mut entry = shown_file("tone.wav", "audio", "i1", json!(160_044));
    entry["path"] = json!(path);
    open_gallery(&mut rt, &rx, &[entry]);
    let tile = format!("gallery-{}", path.display());
    let text = |rt: &Runtime<Window>, key: &str| element(rt, key).text.unwrap_or_default();
    let button = |rt: &Runtime<Window>| element(rt, "player-toggle").label.unwrap_or_default();

    rt.click(&tile);
    rt.frame(0.3);
    assert_eq!(text(&rt, "player-length"), "0:20");
    rt.click("player-seek");
    rt.frame(0.3);
    assert_eq!(text(&rt, "player-elapsed"), "0:10");
    press(&mut rt, rune::Key::Right);
    rt.frame(0.3);
    assert_eq!(text(&rt, "player-elapsed"), "0:15");
    press(&mut rt, rune::Key::Left);
    rt.frame(0.3);
    assert_eq!(text(&rt, "player-elapsed"), "0:10");
    rt.click("player-toggle");
    rt.frame(0.3);
    assert_eq!(button(&rt), "Pause");
    assert!(element(&rt, "player-toggle").focused);

    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"thread.updated","payload":{"id":"t","title":"Renamed"}}}),
    );
    rt.frame(0.3);
    assert_eq!(
        button(&rt),
        "Pause",
        "a change in the thread must not stop it"
    );

    for leave in ["gallery-back", "right-panel"] {
        rt.click(leave);
        rt.frame(0.6);
        rt.click(if leave == "gallery-back" {
            tile.as_str()
        } else {
            leave
        });
        rt.frame(0.6);
        rt.frame(0.1);
        assert_eq!(button(&rt), "Play", "{leave} must stop it");
        assert_eq!(text(&rt, "player-elapsed"), "0:00");
        assert_eq!(text(&rt, "player-length"), "0:20");
        rt.click("player-toggle");
        rt.frame(0.3);
        assert_eq!(button(&rt), "Pause");
    }
    std::fs::remove_file(path).unwrap();
}

pub(super) fn temp_file(name: &str, bytes: impl AsRef<[u8]>) -> std::path::PathBuf {
    let path = std::env::temp_dir().join(format!("unblock-{}-{name}", std::process::id()));
    std::fs::write(&path, bytes).unwrap();
    path
}

/// A PDF of `count` pages, each a black square 100 points wide.
pub(super) fn black_pages(count: usize) -> String {
    let kids = (0..count).map(|page| format!("{} 0 R ", page + 4));
    let mut objects = vec![
        "<</Type/Catalog/Pages 2 0 R>>".to_owned(),
        format!(
            "<</Type/Pages/Count {count}/MediaBox[0 0 100 100]/Kids[{}]>>",
            kids.collect::<String>()
        ),
        "<</Length 16>>stream\n0 0 100 100 re f\nendstream".to_owned(),
    ];
    objects.extend((0..count).map(|_| "<</Type/Page/Parent 2 0 R/Contents 3 0 R>>".to_owned()));
    let mut pdf = "%PDF-1.4\n".to_owned();
    let mut table = format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1);
    for (index, object) in objects.iter().enumerate() {
        table += &format!("{:010} 00000 n \n", pdf.len());
        pdf += &format!("{} 0 obj\n{object}\nendobj\n", index + 1);
    }
    let (start, size) = (pdf.len(), objects.len() + 1);
    format!("{pdf}{table}trailer<</Root 1 0 R/Size {size}>>\nstartxref\n{start}\n%%EOF")
}

#[test]
fn gallery_shows_a_pdf_and_offers_to_open_what_it_cannot() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    let files = [
        ("torn.webm", "video", temp_file("torn.webm", "")),
        ("plan.pdf", "file", temp_file("plan.pdf", black_pages(12))),
        ("torn.pdf", "file", temp_file("torn.pdf", "%PDF-1.4\n")),
    ];
    let listed = files.each_ref().map(|(name, kind, path)| {
        let mut entry = shown_file(name, kind, "i1", json!(64));
        entry["path"] = json!(path);
        entry
    });
    open_gallery(&mut rt, &rx, &listed);
    let tiles = files
        .each_ref()
        .map(|(.., path)| format!("gallery-{}", path.display()));
    let middle = |rt: &mut Runtime<Window>, key: &str| {
        let (w, h, pixels) = rt.capture_subtree_pixels(key).unwrap().to_rgba().unwrap();
        let at = (h / 2 * w + w / 2) as usize * 4;
        [pixels[at], pixels[at + 1], pixels[at + 2]]
    };

    rt.click(&tiles[0]);
    super::terminal::until(&mut rt, "the broken video's way out", |rt| {
        rt.find("media-open").is_some()
    });
    rt.click("media-open");
    assert_eq!(rt.take_path_requests()[0].path, files[0].2);
    rt.click("gallery-back");
    rt.frame(0.6);

    rt.click("files");
    rt.frame(0.3);
    rt.click(&tiles[1]);
    rt.frame(0.3);
    rt.frame(0.1);
    let page = element(&rt, "pdf-page-1");
    assert_eq!(page.label.as_deref(), Some("Page 1 of 12"));
    assert_eq!(page.rect[2], page.rect[3]);
    assert_eq!(middle(&mut rt, "pdf-page-1"), [0, 0, 0]);
    let [x, y, w, h] = element(&rt, "pdf-view").rect;
    rt.wheel(x + w / 2., y + h / 2., -100_000.);
    rt.frame(0.3);
    rt.frame(0.1);
    assert_eq!(middle(&mut rt, "pdf-page-12"), [0, 0, 0]);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.6);

    rt.click(&tiles[2]);
    super::terminal::until(&mut rt, "the broken PDF's way out", |rt| {
        rt.find("media-open").is_some()
    });
    rt.click("media-open");
    assert_eq!(rt.take_path_requests()[0].path, files[2].2);
    for (.., path) in files {
        std::fs::remove_file(path).unwrap();
    }
}

fn open_gallery(rt: &mut Runtime<Window>, rx: &Receiver<Value>, listed: &[Value]) {
    open_surface(rt, "surface-image");
    list_media(rt, &media_calls(rx), listed);
    rt.frame(0.3);
}

#[test]
fn gallery_reads_on_as_it_scrolls_and_comes_back_there_after_a_search() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    open_surface(&mut rt, "surface-image");
    let page = |from: usize, to: usize| -> Vec<Value> {
        (from..to)
            .map(|index| shown_file(&format!("{index}.pdf"), "file", "i", json!(64)))
            .collect()
    };
    let more = |media: Vec<Value>, next: Value| json!({"media":media,"hasMore":!next.is_null(),"nextCursor":next});
    for call in media_calls(&rx) {
        let files = call["params"]["input"]["only"] == "files";
        let answer = if files {
            more(page(0, 200), json!("c1"))
        } else {
            more(vec![], Value::Null)
        };
        reply(&mut rt, &call, answer);
    }
    rt.frame(0.3);
    rt.click("files");
    rt.frame(0.3);
    assert!(media_calls(&rx).is_empty(), "it reads on before it is scrolled");
    let to_end = |rt: &mut Runtime<Window>| {
        let [x, y, w, h] = element(rt, "gallery-view").rect;
        rt.wheel(x + w / 2., y + h / 2., -100_000.);
        rt.frame(0.3);
        rt.frame(0.1);
    };
    to_end(&mut rt);
    let calls = media_calls(&rx);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["params"]["input"]["cursor"], "c1");
    assert_eq!(calls[0]["params"]["input"]["only"], "files");
    let edge = element(&rt, "gallery-/shots/199.pdf").rect;
    reply(&mut rt, &calls[0], more(page(200, 260), Value::Null));
    rt.frame(0.3);
    assert_eq!(element(&rt, "gallery-/shots/199.pdf").rect, edge);
    to_end(&mut rt);
    assert!(rt.find("gallery-/shots/259.pdf").is_some());
    let last = element(&rt, "gallery-/shots/259.pdf").rect;

    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
            "id":"i4","runId":"r","ordinal":4,"type":"dynamic_tool","toolName":"Read","status":"completed",
            "viewedImagePath":"/shots/new.png","input":{}}}}),
    );
    let calls = media_calls(&rx);
    let again = calls
        .iter()
        .find(|call| call["params"]["input"]["only"] == "files")
        .unwrap();
    assert_eq!(again["params"]["input"]["limit"], 260);
    assert!(again["params"]["input"]["cursor"].is_null());
    reply(&mut rt, again, more(page(0, 260), Value::Null));
    rt.frame(0.3);
    assert_eq!(element(&rt, "gallery-/shots/259.pdf").rect, last);

    rt.click("gallery-query-t-0");
    rt.paste("7");
    rt.frame(0.1);
    let calls = media_calls(&rx);
    assert_eq!(calls[0]["params"]["input"]["query"], "7");
    rt.paste("7");
    rt.frame(0.1);
    assert!(
        media_calls(&rx).is_empty(),
        "one search is on its way at a time"
    );
    reply(&mut rt, &calls[0], more(page(7, 8), Value::Null));
    rt.frame(0.1);
    assert!(
        rt.find("gallery-/shots/7.pdf").is_none(),
        "an answer to an earlier search shows"
    );
    let calls = media_calls(&rx);
    assert_eq!(calls[0]["params"]["input"]["query"], "77");
    reply(&mut rt, &calls[0], more(page(77, 78), Value::Null));
    rt.frame(0.3);
    assert!(rt.find("gallery-/shots/77.pdf").is_some());
    assert!(rt.find("gallery-/shots/259.pdf").is_none());
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    rt.frame(0.1);
    assert_eq!(element(&rt, "gallery-/shots/259.pdf").rect, last);
}

#[test]
fn files_read_a_large_folder_and_a_long_file_as_they_scroll() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-folder");
    let list = rx.try_recv().unwrap();
    let page = |from: usize, to: usize| -> Vec<Value> {
        (from..to)
            .map(|index| json!({"path":format!("log_{index:03}.txt"),"kind":"file"}))
            .collect()
    };
    reply(
        &mut rt,
        &list,
        json!({"entries":page(0, 200),"truncated":true,"nextCursor":"c1"}),
    );
    assert!(rx.try_recv().is_err(), "it reads on before it is scrolled");
    let to_end = |rt: &mut Runtime<Window>, view: &str| {
        let [x, y, w, h] = element(rt, view).rect;
        rt.wheel(x + w / 2., y + h / 2., -1_000_000.);
        rt.frame(0.3);
        rt.frame(0.1);
    };
    to_end(&mut rt, "files-view");
    let next = rx.try_recv().unwrap();
    assert_eq!(next["params"]["input"]["cursor"], "c1");
    reply(
        &mut rt,
        &next,
        json!({"entries":page(200, 260),"truncated":false}),
    );
    to_end(&mut rt, "files-view");
    rt.click("entry-log_259.txt");
    rt.frame(0.3);

    let lines = |from: usize, to: usize| -> String {
        (from..to).map(|index| format!("line {index}\n")).collect()
    };
    let part = |contents: String, at: u32, next: Value| json!({"relativePath":"log_259.txt","binary":false,"byteLength":3_000_000,
        "modifiedAt":at,"truncated":!next.is_null(),"nextOffset":next,"contents":contents});
    let read = next_call(&rx, "projects.readFile");
    assert!(read["params"]["input"]["offset"].is_null());
    reply(
        &mut rt,
        &read,
        part(lines(0, 500) + "li", 1, json!(1_048_576)),
    );
    rt.frame(0.3);
    assert!(rx.try_recv().is_err(), "it reads on before it is scrolled");
    to_end(&mut rt, "code-view");
    let read = next_call(&rx, "projects.readFile");
    assert_eq!(read["params"]["input"]["offset"], 1_048_576);
    reply(
        &mut rt,
        &read,
        part("ne 500\n".to_owned() + &lines(501, 900), 1, json!(2_097_152)),
    );
    to_end(&mut rt, "code-view");
    assert!(shows(&rt, "line 899") && shows(&rt, "Showing the first 2 MiB"));

    let read = next_call(&rx, "projects.readFile");
    reply(&mut rt, &read, part("mixed".to_owned(), 2, Value::Null));
    assert!(!shows(&rt, "mixed") && shows(&rt, "line 899"));
    let again = next_call(&rx, "projects.readFile");
    assert!(
        again["params"]["input"]["offset"].is_null(),
        "a changed file is read from its start"
    );
    reply(&mut rt, &again, part(lines(0, 1000), 2, json!(1_048_576)));
    assert!(shows(&rt, "line 899"));
    let read = next_call(&rx, "projects.readFile");
    assert_eq!(read["params"]["input"]["offset"], 1_048_576);
    reply(&mut rt, &read, part("the end".to_owned(), 2, Value::Null));
    to_end(&mut rt, "code-view");
    assert!(shows(&rt, "the end") && !shows(&rt, "Showing the first"));
    assert!(rt.find("line-number-1001").is_some());
}

#[test]
fn a_file_that_grows_while_it_is_read_goes_on_to_its_next_part() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-folder");
    let list = rx.try_recv().unwrap();
    reply(
        &mut rt,
        &list,
        json!({"entries":[{"path":"live.log","kind":"file"}],"truncated":false}),
    );
    rt.click("entry-live.log");
    rt.frame(0.3);
    let to_end = |rt: &mut Runtime<Window>| {
        let [x, y, w, h] = element(rt, "code-view").rect;
        rt.wheel(x + w / 2., y + h / 2., -1_000_000.);
        rt.frame(0.3);
        rt.frame(0.1);
    };
    let part = |from: usize, to: usize, size: u32, next: u32| {
        let contents: String = (from..to).map(|index| format!("line {index}\n")).collect();
        json!({"relativePath":"live.log","binary":false,"byteLength":size,"modifiedAt":size,
            "truncated":true,"nextOffset":next,"contents":contents})
    };
    let read = next_call(&rx, "projects.readFile");
    reply(&mut rt, &read, part(0, 500, 3_000_000, 1_048_576));
    to_end(&mut rt);
    let read = next_call(&rx, "projects.readFile");
    assert_eq!(read["params"]["input"]["offset"], 1_048_576);

    reply(&mut rt, &read, part(500, 900, 3_000_100, 2_097_152));
    let again = next_call(&rx, "projects.readFile");
    assert!(again["params"]["input"]["offset"].is_null());
    reply(&mut rt, &again, part(0, 500, 3_000_100, 1_048_576));
    to_end(&mut rt);
    let read = rx
        .try_recv()
        .expect("a file that grew is read past the part it had come to");
    assert_eq!(read["params"]["input"]["offset"], 1_048_576);
    reply(&mut rt, &read, part(500, 900, 3_000_100, 2_097_152));
    to_end(&mut rt);
    assert!(shows(&rt, "line 899") && shows(&rt, "Showing the first 2 MiB"));
}

#[test]
fn files_keep_their_place_while_a_return_reads_the_folders_again() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-folder");
    let answer = |rt: &mut Runtime<Window>, calls: Vec<Value>| {
        for call in calls {
            let input = &call["params"]["input"];
            let part = |from: usize, to: usize| -> Vec<Value> {
                (from..to)
                    .map(|index| json!({"path":format!("wide/part_{index:03}.txt"),"kind":"file"}))
                    .collect()
            };
            let page = if input["directoryPath"].is_null() {
                json!({"entries":[{"path":"wide","kind":"directory"},{"path":"notes.txt","kind":"file"}],"truncated":false})
            } else if input["cursor"].is_null() {
                json!({"entries":part(0, 120),"truncated":true,"nextCursor":"c1"})
            } else {
                json!({"entries":part(120, 200),"truncated":false})
            };
            reply(rt, &call, page);
            rt.frame(0.1);
        }
    };
    let to_end = |rt: &mut Runtime<Window>| {
        let [x, y, w, h] = element(rt, "files-view").rect;
        rt.wheel(x + w / 2., y + h / 2., -1_000_000.);
        rt.frame(0.3);
        rt.frame(0.1);
    };
    answer(&mut rt, rx.try_iter().collect());
    rt.click("entry-wide");
    rt.frame(0.3);
    answer(&mut rt, rx.try_iter().collect());
    to_end(&mut rt);
    answer(&mut rt, rx.try_iter().collect());
    to_end(&mut rt);
    assert!(rt.find("entry-wide/part_199.txt").is_some());
    let place = element(&rt, "entry-notes.txt").rect;

    rt.click("entry-notes.txt");
    rt.frame(0.3);
    let _ = next_call(&rx, "projects.readFile");
    rt.click("panel-tab-files");
    rt.frame(0.3);
    let stays = |rt: &Runtime<Window>, when: &str| {
        let notes = rt.find("entry-notes.txt").map(|_| element(rt, "entry-notes.txt").rect);
        assert_eq!(notes, Some(place), "{when}");
    };
    stays(&rt, "before the folders are read again");
    for _ in 0..2 {
        let again: Vec<Value> = rx.try_iter().collect();
        assert!(!again.is_empty(), "the folders are read again");
        answer(&mut rt, again);
        rt.frame(0.3);
        stays(&rt, "while the folders are read again");
    }
    assert!(rx.try_recv().is_err(), "it reads on past where it had come");

    rt.click("files-query-t-0");
    rt.paste("part");
    rt.frame(0.3);
    let found: Vec<Value> = (0..100)
        .map(|index| json!({"path":format!("wide/part_{index:03}.txt"),"kind":"file"}))
        .collect();
    let search = next_call(&rx, "projects.searchEntries");
    reply(&mut rt, &search, json!({"entries":found,"truncated":false}));
    to_end(&mut rt);
    let place = element(&rt, "entry-wide/part_099.txt").rect;
    rt.click("entry-wide/part_099.txt");
    rt.frame(0.3);
    rt.click("panel-tab-files");
    rt.frame(0.3);
    let last = rt.find("entry-wide/part_099.txt");
    assert!(last.is_some(), "before the search is read again");
    let search = next_call(&rx, "projects.searchEntries");
    reply(&mut rt, &search, json!({"entries":found,"truncated":false}));
    rt.frame(0.3);
    assert_eq!(element(&rt, "entry-wide/part_099.txt").rect, place);
}

#[test]
fn files_reveal_a_file_made_since_they_were_last_listed() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-folder");
    let list = next_call(&rx, "projects.listEntries");
    let old = json!({"path":"old.txt","kind":"file"});
    reply(&mut rt, &list, json!({"entries":[old],"truncated":false}));
    rt.paste("new");
    rt.frame(0.3);
    let search = next_call(&rx, "projects.searchEntries");
    reply(
        &mut rt,
        &search,
        json!({"entries":[{"path":"made/new.txt","kind":"file"}],"truncated":false}),
    );
    rt.click("entry-made/new.txt");
    rt.frame(0.3);
    let _ = next_call(&rx, "projects.readFile");
    rt.click("code-reveal");
    rt.frame(0.3);
    let list = next_call(&rx, "projects.listEntries");
    reply(
        &mut rt,
        &list,
        json!({"entries":[{"path":"made","kind":"directory"},old],"truncated":false}),
    );
    rt.frame(0.3);
    let list = next_call(&rx, "projects.listEntries");
    assert_eq!(list["params"]["input"]["directoryPath"], "made");
    let mut made: Vec<Value> = (0..200)
        .map(|index| json!({"path":format!("made/a_{index:03}.txt"),"kind":"file"}))
        .collect();
    made.push(json!({"path":"made/new.txt","kind":"file"}));
    reply(&mut rt, &list, json!({"entries":made,"truncated":false}));
    rt.frame(0.3);
    rt.frame(0.3);
    assert!(rt.find("entry-made/new.txt").is_some());
}

#[test]
fn gallery_lists_again_when_a_streamed_answer_ends_and_when_it_is_reopened() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[
            {"position":1,"visibility":"local","sourceThreadId":"t","sourceItemId":"a","item":{
                "id":"a","type":"assistant_message","messageId":"m","text":"See ","ordinal":1,"streaming":true}}]}}),
    );
    open_gallery(&mut rt, &rx, &[]);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"text-delta","target":"turn-item","id":"a","offset":4,"chunk":"[it](/shots/a.png)","done":true}),
    );
    let calls = media_calls(&rx);
    assert!(!calls.is_empty(), "a finished answer can link a file");
    list_media(&mut rt, &calls, &[]);
    rt.frame(0.3);

    rt.click("panel-new");
    rt.frame(0.3);
    rt.click("surface-folder");
    rt.frame(0.3);
    assert!(media_calls(&rx).is_empty());
    rt.click("panel-tab-gallery");
    rt.frame(0.3);
    assert!(
        !media_calls(&rx).is_empty(),
        "a file can change while another surface shows"
    );
}

#[test]
fn a_cited_message_in_older_history_is_read_until_it_shows() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let message = |id: &str, text: &str, ordinal: u32| {
        json!({"position":ordinal,"visibility":"local","sourceThreadId":"t","sourceItemId":id,
            "item":{"id":id,"type":"user_message","messageId":format!("m-{id}"),"text":text,"ordinal":ordinal,"attachments":[]}})
    };
    let cites = "[You](un-citation://v1/local/t/m-old?text=The%20oldest%20words&start=0&end=16&prefix=&suffix=)";
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","hasMoreHistory":true,"historyCursor":"c1","projection":{
            "thread":{"id":"t"},"runs":[],"visibleTurnItems":[message("new",cites,9)]}}),
    );
    rt.frame(0.3);
    rt.click("new-0");
    rt.frame(0.4);
    let history = |rx: &Receiver<Value>| {
        rx.try_iter()
            .find(|call| call["params"]["id"] == "threads.history")
            .expect("keeps reading until it reaches the message")
    };
    let call = history(&rx);
    reply(
        &mut rt,
        &call,
        json!({"items":[message("other","Another message",5)],"nextCursor":"c2","hasMoreHistory":true}),
    );
    rt.frame(0.1);
    let next = history(&rx);
    reply(
        &mut rt,
        &next,
        json!({"items":[message("old","The oldest words",1)],"nextCursor":null,"hasMoreHistory":false}),
    );
    rt.frame(0.4);
    assert!(shows(&rt, "The oldest words"));
}

#[test]
fn an_attached_image_shows_in_its_message_once_the_kernel_says_where_it_is() {
    let folder = crate::scratch_path("attached-image");
    std::fs::create_dir_all(&folder).unwrap();
    let path = folder.join("t-1-png.png");
    std::fs::write(
        &path,
        include_bytes!("../../../fixtures/project-icons/unblock.png"),
    )
    .unwrap();
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[
            {"position":1,"visibility":"local","sourceThreadId":"t","sourceItemId":"u","item":{
                "id":"u","type":"user_message","messageId":"m","text":"Look","ordinal":1,
                "attachments":[{"type":"image","id":"t-1-png","name":"screen.png","mimeType":"image/png","sizeBytes":9}]}}]}}),
    );
    assert!(
        rect(&rt, "media-user-att-u")[3] > 100.,
        "it has its place before it is here"
    );
    let call = media_call(&rx).expect("an attached image asks where its file is");
    reply(
        &mut rt,
        &call,
        json!({"media":[{"name":"screen.png","kind":"image","path":path,"attachmentId":"t-1-png",
            "from":"user","itemId":"u","at":"2026-12-18T10:00:00.000Z","sizeBytes":9,"modifiedAt":1}],"hasMore":false}),
    );
    let image = crate::images::resolve_image(&format!("{}?1", path.display()), folder.to_str())
        .expect("an image source");
    while !image.is_ready() {
        std::thread::yield_now();
    }
    rt.frame(1. / 60.);
    assert!(!shows(&rt, "screen.png"));
    assert!(media_call(&rx).is_none(), "one listing answers for it");
    std::fs::remove_dir_all(&folder).unwrap();
}
