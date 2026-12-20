fn management_stream(rx: &Receiver<Value>, name: &str) -> String {
    let request = rx.try_recv().unwrap();
    assert_eq!(request["method"], "stream.subscribe");
    assert_eq!(request["params"]["id"], name);
    request["id"].as_str().unwrap().to_owned()
}

#[test]
fn management_extensions_protect_required_entries_and_review_only_the_selected_change() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-extensions");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "extensions.list");
    let changes = management_stream(&rx, "extensions.changes");
    no_loading_text(&rt, "opening extensions");
    let mut terminal = json!({"id":"terminal","source":"builtin","name":"Terminal","version":"1.0","path":"/private-sample/terminal","state":"active","enabled":true,"canDisable":true});
    let entries = json!([
        {"id":"threads","name":"Threads","source":"builtin","version":"1.0","path":"/private-sample/threads","state":"active","enabled":true,"canDisable":false},
        terminal,
        {"id":"private-sample","name":"private-sample","source":"space","version":"1.0","path":"/private-sample/local","state":"active","enabled":true,"canDisable":true}
    ]);
    reply(&mut rt, &list, entries);
    let mut change = json!({"id":"private-sample-change","title":"private-sample-title","extension":"private-sample","added":8,"removed":1,"reviewed":false,"at":"2026-01-01T12:00:00Z"});
    deliver(
        &mut rt,
        &changes,
        json!({"_tag":"Snapshot","documents":[change]}),
    );
    assert_eq!(rect(&rt, "page-extensions-header")[3], 48.);
    assert_eq!(rect(&rt, "extension-terminal")[3], 56.);
    assert!((rect(&rt, "extension-terminal")[2] - 319.).abs() < 1.);
    assert_eq!(rect(&rt, "extension-terminal-toggle")[2..], [26., 16.]);
    assert!(rt.find("extension-threads-toggle").is_none());
    assert!(shows(&rt, "private-sample"));
    rt.click("extension-local-0-options");
    rt.frame(0.2);
    assert_eq!(rect(&rt, "extension-menu")[2], 196.);
    rt.click("extension-check");
    let check = next_page_rpc(&rx, "extensions.check");
    assert_eq!(check["params"]["input"], json!({"id":"private-sample"}));
    reply(
        &mut rt,
        &check,
        json!({"problems":[{"file":"/private-sample/local/src/index.ts","line":14,"message":"private-sample-diagnostic"}]}),
    );
    assert!(rt.find("extension-menu").is_none());
    assert_eq!(rect(&rt, "extension-details")[2], 320.);
    assert!(shows(&rt, "/private-sample/local"));
    assert!(shows(&rt, "src/index.ts:14 · private-sample-diagnostic"));
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    rt.click("extension-local-0-options");
    rt.frame(0.2);
    rt.click("extension-remove");
    rt.frame(0.2);
    assert!(rx.try_recv().is_err());
    assert!(shows(&rt, "Remove private-sample?"));
    rt.click("extension-removal-confirm");
    let remove = next_page_rpc(&rx, "extensions.remove");
    assert_eq!(remove["params"]["input"], json!({"id":"private-sample"}));
    reply(
        &mut rt,
        &remove,
        json!({"id":"private-sample-removal","title":"Remove private-sample","extension":"private-sample","added":0,"removed":9,"reviewed":false,"at":"2025-12-31T12:00:00Z"}),
    );
    rt.frame(0.2);
    assert!(rt.find("extension-local-0").is_none());
    assert!(rt.find("extension-removal").is_none());
    rt.click("extension-terminal-toggle");
    let toggle = next_page_rpc(&rx, "extensions.setEnabled");
    assert_eq!(
        toggle["params"]["input"],
        json!({"id":"terminal","enabled":false})
    );
    terminal["enabled"] = json!(false);
    reply(&mut rt, &toggle, terminal);
    rt.click("extension-terminal-toggle");
    let enable = next_page_rpc(&rx, "extensions.setEnabled");
    assert_eq!(enable["params"]["input"]["enabled"], true);
    fail_page_rpc(&mut rt, &enable, "private-sample-error");
    rt.click("extensions-changes");
    rt.frame(0.2);
    assert!(shows(&rt, "private-sample-title"));
    rt.click("extension-change-1-reveal");
    let diff = next_page_rpc(&rx, "extensions.diff");
    assert_eq!(
        diff["params"]["input"],
        json!({"change":"private-sample-change"})
    );
    reply(&mut rt, &diff, json!({"diff":"+private-sample-diff"}));
    assert!(shows(&rt, "+private-sample-diff"));
    rt.click("extension-undo");
    rt.frame(0.2);
    assert!(rx.try_recv().is_err());
    rt.click("extension-undo-cancel");
    rt.frame(0.2);
    rt.click("extension-keep");
    let keep = next_page_rpc(&rx, "extensions.keep");
    assert_eq!(keep["params"]["input"], diff["params"]["input"]);
    change["reviewed"] = json!(true);
    reply(&mut rt, &keep, change);
    rt.frame(0.2);
}

#[test]
fn management_create_records_the_generated_extension_and_refreshes_the_list() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-extensions");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "extensions.list");
    management_stream(&rx, "extensions.changes");
    reply(&mut rt, &list, json!([]));
    rt.click("extensions-new");
    rt.frame(0.2);
    rt.click("extension-id");
    rt.paste("hello");
    rt.frame(0.2);
    rt.click("extension-create");
    let create = next_page_rpc(&rx, "extensions.create");
    assert_eq!(create["params"]["input"], json!({"id":"hello"}));
    reply(
        &mut rt,
        &create,
        json!({"id":"hello","path":"/private-sample/hello"}),
    );
    let record = next_page_rpc(&rx, "extensions.commit");
    assert_eq!(record["params"]["input"], json!({"id":"hello"}));
    reply(
        &mut rt,
        &record,
        json!({"id":"change","extension":"hello","title":"Add hello","added":2,"removed":0,"reviewed":false,"at":"2026-01-01T12:00:00Z"}),
    );
    next_page_rpc(&rx, "extensions.list");
    assert!(rt.find("extension-form").is_none());
}

fn management_machines() -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-machines");
    rt.frame(0.2);
    let status = next_page_rpc(&rx, "machines.status");
    let links = next_page_rpc(&rx, "machines.links");
    let stream = management_stream(&rx, "machines.access");
    no_loading_text(&rt, "opening machines");
    reply(
        &mut rt,
        &status,
        json!({"name":"private-sample-local","machine":"private-sample-id","listen":{"_tag":"Listening","url":"private-sample-url"},"addresses":[{"route":"direct","url":"private-sample-url"}]}),
    );
    reply(
        &mut rt,
        &links,
        json!({"links":[{"machine":"private-sample-remote","name":"private-sample-link","label":"private-sample-label","level":"read-only","status":"expired","addresses":[{"route":"tailscale","url":"private-sample-endpoint"}]}]}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"_tag":"Snapshot","devices":[{"name":"private-sample-phone","id":"private-sample-device","level":"full-access","pairedBy":"approval","connections":1,"status":"active"}],"requests":[]}),
    );
    (rt, rx, stream)
}

#[test]
fn management_machines_mask_both_layouts_and_confirm_before_unlinking() {
    let (mut rt, rx, _) = management_machines();
    assert_eq!(rect(&rt, "page-machines-header")[3], 48.);
    assert_eq!(rect(&rt, "machine-local")[2..], [318., 94.]);
    assert_eq!(
        rect(&rt, "machine-link-0")[0] - rect(&rt, "machine-local")[0],
        330.
    );
    assert!(shows(&rt, "private-sample-local") && shows(&rt, "private-sample-phone"));
    rt.click("machine-link-0-options");
    rt.frame(0.2);
    assert_eq!(rect(&rt, "machine-menu")[2], 172.);
    rt.click("machine-menu-remove");
    rt.frame(0.2);
    assert!(rx.try_recv().is_err());
    assert!(shows(&rt, "Unlink private-sample-link?"));
    rt.click("machine-cancel");
    rt.frame(0.2);
    rt.click("machines-map");
    rt.frame(0.2);
    assert_eq!(rect(&rt, "machine-local-node")[2..], [220., 56.]);
    assert_eq!(
        rect(&rt, "machine-link-0-node")[0],
        rect(&rt, "machine-device-0-node")[0]
    );
    rt.click("machine-link-0-edge");
    rt.frame(0.2);
    assert!(shows(&rt, "private-sample-link") && shows(&rt, "private-sample-endpoint"));
    rt.click("machine-remove");
    rt.frame(0.2);
    assert!(rx.try_recv().is_err());
    rt.click("machine-confirm");
    let unlink = next_page_rpc(&rx, "machines.unlink");
    assert_eq!(
        unlink["params"]["input"],
        json!({"name":"private-sample-link"})
    );
    fail_page_rpc(&mut rt, &unlink, "private-sample-error");
    rt.frame(0.2);
    rt.click("machines-list");
    rt.click("toggle");
    rt.set_viewport((820., 600.), 1.);
    rt.frame(0.4);
    let local = rect(&rt, "machine-local");
    let linked = rect(&rt, "machine-link-0");
    assert_eq!(linked[0] - local[0], local[2] + 12.);
    assert!(linked[0] + linked[2] <= 820.);
}

#[test]
fn management_pairing_starts_read_only_and_requires_a_separate_reveal_for_codes_and_requests() {
    let (mut rt, rx, stream) = management_machines();
    rt.click("machines-pair");
    rt.frame(0.2);
    let pair_track = rect(&rt, "pair-kind");
    let device_tab = rect(&rt, "pair-kind-pair-client");
    let machine_tab = rect(&rt, "pair-kind-pair-link");
    assert!(
        (device_tab[2] - machine_tab[2]).abs() <= 1.
            && (device_tab[2] + machine_tab[2] + 6. - pair_track[2]).abs() <= 2.,
        "pair kind segments must fill the full track width: track={pair_track:?} device={device_tab:?} machine={machine_tab:?}"
    );
    assert!(rx.try_recv().is_err());
    rt.click("machines-generate");
    let pair = next_page_rpc(&rx, "machines.pair");
    assert_eq!(
        pair["params"]["input"],
        json!({"level":"read-only","kind":"client"})
    );
    reply(
        &mut rt,
        &pair,
        json!({"level":"read-only","code":"secret-pairing-code","expiresAt":4102444800000_i64,"url":"https://tailnet.example"}),
    );
    assert!(!shows(&rt, "secret-pairing-code"));
    assert!(rt.find("machines-copy-code").is_none());
    rt.click("machines-reveal-code");
    rt.frame(0.2);
    assert!(shows(&rt, "secret-pairing-code"));
    rt.click("machines-reveal-code");
    rt.frame(0.2);
    assert!(!shows(&rt, "secret-pairing-code"));
    rt.click("machine-close");
    rt.frame(0.2);
    deliver(
        &mut rt,
        &stream,
        json!({"_tag":"RequestAdded","request":{"name":"iPhone 17","id":"req-1","phrase":"secret-verify-phrase"}}),
    );
    rt.click("machine-request-0-review");
    rt.frame(0.2);
    assert!(!shows(&rt, "secret-verify-phrase"));
    assert!(!element(&rt, "machine-approve").focusable);
    rt.click("machine-reveal-phrase");
    rt.frame(0.2);
    assert!(shows(&rt, "secret-verify-phrase"));
    rt.click("machines-level");
    rt.frame(0.2);
    rt.click("machines-level-auto-accept-edits");
    rt.frame(0.2);
    assert!(rt.find("machines-level-menu").is_none());
    rt.click("machine-approve");
    let approve = next_page_rpc(&rx, "machines.approve");
    assert_eq!(
        approve["params"]["input"],
        json!({"request":"req-1","level":"auto-accept-edits"})
    );
    deliver(
        &mut rt,
        &stream,
        json!({"_tag":"RequestEnded","id":"req-1","outcome":"approved"}),
    );
    reply(&mut rt, &approve, json!({}));
    rt.frame(0.2);
    assert!(rt.find("machine-request-0").is_none());
}

#[test]
fn management_navigation_follows_extension_availability_without_a_restart() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let preferences = rx
        .try_iter()
        .find(|v| v["params"]["id"] == "settings.changes")
        .unwrap();
    deliver(
        &mut rt,
        preferences["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[]}),
    );
    let stream = rx
        .try_iter()
        .find(|v| v["method"] == "extension.watch")
        .expect("track which extension actions are available");
    let send = |rt: &mut Runtime<Window>, event: Value| {
        receive(
            rt,
            Data::from_json(&json!({"id":stream["id"],"chunk":true,"result":[event]})),
        )
    };
    send(
        &mut rt,
        json!({"_tag":"Snapshot","extensions":[{"id":"terminal","state":"disabled"},{"id":"bots","state":"active"},{"id":"inbox","state":"disabled"}]}),
    );
    assert!(rt.find("Inbox").is_none() && rt.find("Bots").is_some());
    assert!(rt.find("Machines").is_some());
    rt.click("right-panel");
    rt.frame(0.45);
    assert!(rt.find("surface-terminal").is_none() && rt.find("surface-folder").is_some());
    send(
        &mut rt,
        json!({"_tag":"Updated","status":{"id":"terminal","state":"active"}}),
    );
    send(
        &mut rt,
        json!({"_tag":"Updated","status":{"id":"inbox","state":"active"}}),
    );
    send(&mut rt, json!({"_tag":"Removed","id":"bots"}));
    assert!(rt.find("Inbox").is_some() && rt.find("Bots").is_none());
    assert!(rt.find("surface-terminal").is_some());
    rt.click("right-panel");
    rt.frame(0.45);
    workspace_action(&mut rt, "open-extensions");
    rt.frame(0.2);
    let list = rx
        .try_iter()
        .find(|r| r["params"]["id"] == "extensions.list")
        .unwrap();
    let mut status = json!({"id":"machines","name":"Machines","source":"builtin","state":"active","enabled":true,"canDisable":false});
    reply(&mut rt, &list, json!([status]));
    assert!(rt.find("extension-machines-toggle").is_none());
    status["canDisable"] = json!(true);
    send(&mut rt, json!({"_tag":"Updated","status":status}));
    assert!(
        rt.find("extension-machines-toggle").is_some(),
        "newly optional extension should gain its switch immediately"
    );
    send(
        &mut rt,
        json!({"_tag":"Updated","status":{"id":"machines","state":"disabled"}}),
    );
    assert!(rt.find("Machines").is_none());
    workspace_action(&mut rt, "open-setup");
    rt.frame(0.2);
    assert!(rt.find("page-setup").is_some());
    assert!(rt.find("setup-link-machine").is_none());
    assert!(
        rx.try_iter()
            .all(|rpc| rpc["params"]["id"] != "machines.status")
    );
    send(
        &mut rt,
        json!({"_tag":"Updated","status":{"id":"shortcuts","state":"disabled"}}),
    );
    assert!(rx.try_recv().is_err());
    send(
        &mut rt,
        json!({"_tag":"Updated","status":{"id":"shortcuts","state":"active"}}),
    );
    assert_eq!(
        rx.try_recv().unwrap(),
        json!({"id":"app:shortcuts","method":"stream.subscribe","params":{"id":"shortcuts.bindings","input":{}}}),
        "a returning extension's shortcuts are followed again"
    );
}

#[test]
fn space_views_unload_and_late_theme_replies_cannot_revert_the_window() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let settings = rx
        .try_iter()
        .find(|v| v["params"]["id"] == "settings.changes")
        .unwrap();
    let stream = settings["id"].as_str().unwrap();
    let theme = |name: &str| json!({"id":"themes.selected","value":{"dark":name,"scheme":"dark"}});
    deliver(
        &mut rt,
        stream,
        json!({"_tag":"Snapshot","settings":[theme("first")],"pages":[{"id":"demo","title":"Demo","icon":"demo/missing","extensionId":"demo","view":"demo.header"}]}),
    );
    let watch = rx
        .try_iter()
        .find(|rpc| rpc["method"] == "extension.watch")
        .unwrap();
    let old = next_page_rpc(&rx, "themes.resolve");
    deliver(
        &mut rt,
        stream,
        json!({"_tag":"Changed","setting":theme("second")}),
    );
    let new = next_page_rpc(&rx, "themes.resolve");
    reply(&mut rt, &new, json!({"colors":{"bg-base":"#184960"}}));
    reply(&mut rt, &old, json!({"colors":{"bg-base":"#000001"}}));
    let event = |rt: &mut Runtime<Window>, status: Value| {
        receive(
            rt,
            Data::from_json(&json!({"id":watch["id"],"chunk":true,"result":[status]})),
        )
    };
    event(
        &mut rt,
        json!({"_tag":"Updated","status":{"id":"demo","state":"active","views":["demo.header"]}}),
    );
    let views = next_page_rpc(&rx, "extensions.views");
    reply(
        &mut rt,
        &views,
        json!({"views":[{"id":"demo.header","extensionId":"demo","source":"module.exports={render:()=>require('@rune/ui').text('Custom content',{size:14})}"}]}),
    );
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.3);
    assert_eq!(
        element(&rt, "settings-nav").fill,
        rune::color::hex("#184960").unwrap()
    );
    rt.click("settings-nav-demo");
    rt.frame(0.3);
    assert!(shows(&rt, "Custom content"));
    event(&mut rt, json!({"_tag":"Removed","id":"demo"}));
    rt.frame(0.3);
    assert!(!shows(&rt, "Custom content"));
}
