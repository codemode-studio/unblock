fn management_stream(rx: &Receiver<Value>, name: &str) -> String {
    let request = rx.try_recv().unwrap();
    assert_eq!(request["method"], "stream.subscribe");
    assert_eq!(request["params"]["id"], name);
    request["id"].as_str().unwrap().to_owned()
}

#[test]
fn management_extensions_protect_required_entries_and_review_only_the_selected_change() {
    let (mut rt, rx) = live_header();
    rt.set_viewport((1600., 1240.), 1.);
    workspace_action(&mut rt, "open-extensions");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "extensions.list");
    let changes = management_stream(&rx, "extensions.changes");
    management_stream(&rx, "extensions.sources");
    no_loading_text(&rt, "opening extensions");
    let folder = "/home/user/.un/spaces/default/extensions/averylongunbrokenextensionfoldername";
    let mut terminal = json!({"id":"terminal","source":"builtin","name":"Terminal","version":"1.0","path":"/private-sample/terminal","state":"active","enabled":true,"canDisable":true});
    let entries = json!([
        {"id":"threads","name":"Threads","source":"builtin","version":"1.0","path":"/private-sample/threads","state":"active","enabled":true,"canDisable":false},
        terminal,
        {"id":"private-sample","name":"private-sample","source":"space","version":"1.0","path":folder,"state":"active","enabled":true,"canDisable":true}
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
    let page = rect(&rt, "page-extensions");
    let card = rect(&rt, "extension-terminal");
    assert!(
        (card[2] - (980. - 24.) / 3.).abs() < 1.,
        "three columns: {card:?}"
    );
    assert!(
        (card[0] - (page[0] + (page[2] - 980.) / 2.)).abs() < 1.,
        "the cards are centered in the page: {card:?} in {page:?}"
    );
    rt.set_viewport((1000., 784.), 1.);
    rt.frame(0.3);
    let page = rect(&rt, "page-extensions");
    let card = rect(&rt, "extension-terminal");
    assert!(
        (card[2] - (page[2] - 64. - 12.) / 2.).abs() < 1.,
        "two columns: {card:?} in {page:?}"
    );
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
        json!({"problems":[{"file":format!("{folder}/src/index.ts"),"line":14,"message":"private-sample-diagnostic"}]}),
    );
    assert!(rt.find("extension-menu").is_none());
    assert_eq!(rect(&rt, "extension-details")[2], 320.);
    let path = element(&rt, "extension-details-path");
    assert_eq!(path.text.as_deref(), Some(folder));
    let [width, height] = path.text_size.unwrap();
    assert!(
        !path.text_cut && width <= path.rect[2] && height <= path.rect[3],
        "folder text {width}×{height} clipped in {:?}",
        path.rect
    );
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

fn management_open_extensions(rt: &mut Runtime<Window>, rx: &Receiver<Value>) {
    workspace_action(rt, "open-extensions");
    rt.frame(0.2);
    let list = next_page_rpc(rx, "extensions.list");
    management_stream(rx, "extensions.changes");
    management_stream(rx, "extensions.sources");
    reply(rt, &list, json!([]));
}

fn management_add_from(rt: &mut Runtime<Window>, source: &str) {
    rt.click("extensions-add");
    rt.frame(0.2);
    rt.click(&format!("extensions-add-{source}"));
    rt.frame(0.2);
    assert!(rt.find("extensions-add-menu").is_none());
    assert!(rt.find("extension-source-dialog").is_some());
    assert!(rt.find("page-extensions").is_some());
    assert_eq!(focused(rt).as_deref(), Some("extension-source"));
}

#[test]
fn management_approves_the_held_update_of_the_extension_it_shows() {
    let (mut rt, rx) = live_header();
    rt.set_viewport((1600., 1240.), 1.);
    workspace_action(&mut rt, "open-extensions");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "extensions.list");
    management_stream(&rx, "extensions.changes");
    let sources = management_stream(&rx, "extensions.sources");
    let entry = |id: &str| json!({"id":id,"name":id,"source":"space","version":"0.1.0","path":format!("/private-sample/{id}"),"state":"active","enabled":true,"canDisable":true});
    let mut held = entry("beta");
    held["isolation"] = json!("node");
    reply(&mut rt, &list, json!([entry("alpha"), held]));
    let mut beta = json!({"extension":"beta","url":"https://example.com/donnes/beta.git","protocol":"https","ref":{"kind":"branch","name":"main"},"commit":"one","tree":"t","checkedAt":"2026-01-01T12:00:00Z","held":{"commit":"two","version":"0.2.0","rewritten":true,"capabilities":["secrets"]}});
    deliver(
        &mut rt,
        &sources,
        json!({"_tag":"Snapshot","documents":[beta]}),
    );
    rt.frame(0.2);
    assert!(shows(&rt, "Update needs approval"));
    rt.click("extension-local-1-details");
    rt.frame(0.2);
    for text in [
        "example.com/donnes/beta · main",
        "0.2.0 needs your approval",
        "The history of main was rewritten",
        "Wants to read its saved secrets",
        "No network, programs or other files. Only Node blocks them, which hostile code may get past.",
    ] {
        assert!(shows(&rt, text), "{text}");
    }
    rt.click("extension-details-approve");
    let update = next_page_rpc(&rx, "extensions.update");
    assert_eq!(
        update["params"]["input"],
        json!({"id":"beta","approve":"two"})
    );
    beta["commit"] = json!("two");
    beta.as_object_mut().unwrap().remove("held");
    reply(&mut rt, &update, json!({"source":beta}));
    rt.frame(0.2);
    assert!(!shows(&rt, "Update needs approval"));
    assert!(rt.find("extension-details-approve").is_none());
}

#[test]
fn management_extensions_fills_the_main_pane_until_a_thread_opens() {
    let (mut rt, rx) = live_header();
    rt.set_viewport((1600., 1240.), 1.);
    management_open_extensions(&mut rt, &rx);
    rt.frame(0.3);
    assert!(
        rt.find("header-t").is_none(),
        "Extensions replaces the thread"
    );
    let page = rect(&rt, "page-extensions");
    let sidebar = rect(&rt, "t");
    assert!(
        page[0] >= sidebar[0] + sidebar[2],
        "{page:?} covers {sidebar:?}"
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    assert!(rt.find("page-extensions").is_some());
    rt.click("t");
    rt.frame(0.3);
    assert!(rt.find("page-extensions").is_none());
    assert!(rt.find("header-t").is_some());
}

#[test]
fn management_adds_extensions_from_each_source_in_a_dialog_over_the_page() {
    let (mut rt, rx) = live_header();
    management_open_extensions(&mut rt, &rx);
    assert!(rt.find("extensions-import").is_none());
    assert!(shows(&rt, "Add extension"));
    rt.click("extensions-add");
    rt.frame(0.2);
    let menu = rect(&rt, "extensions-add-menu");
    let trigger = rect(&rt, "extensions-add");
    assert!(
        menu[1] > trigger[1] + trigger[3],
        "the menu opens below Add extension"
    );
    assert!((menu[0] + menu[2] - trigger[0] - trigger[2]).abs() < 1.);
    for text in [
        "Sources",
        "Local folder",
        "Browse a folder on disk",
        "Git URL",
        "Clone from a remote URL",
        "GitHub repository",
        "Clone GitHub owner/repo",
    ] {
        assert!(shows(&rt, text), "{text}");
    }
    assert!(!shows(&rt, "New project"));
    let title = rect(&rt, "extensions-add-git-title");
    let detail = rect(&rt, "extensions-add-git-detail");
    assert_eq!(title[1] + title[3] / 2., detail[1] + detail[3] / 2.);
    assert!(detail[0] > title[0] + title[2]);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(rt.find("extensions-add-menu").is_none());
    assert!(rt.find("page-extensions").is_some());
    assert_eq!(focused(&rt).as_deref(), Some("extensions-add"));

    management_add_from(&mut rt, "github");
    assert!(shows(&rt, "GitHub repository"));
    assert!(rt.find("extension-id").is_none() && rt.find("extension-name").is_none());
    rt.paste("donnes/greeting");
    rt.frame(0.2);
    rt.click("extension-source-submit");
    let github = next_page_rpc(&rx, "extensions.import");
    assert_eq!(
        github["params"]["input"],
        json!({"kind":"github","source":"donnes/greeting"})
    );
    fail_page_rpc(&mut rt, &github, "Repository unavailable");
    rt.frame(0.2);
    assert!(rt.find("extension-source-dialog").is_some());
    assert!(rt.find("extension-source-error").is_some());
    assert!(shows(&rt, "Repository unavailable"));
    assert_eq!(
        rt.state.text_fields["extension-source"].text,
        "donnes/greeting"
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    assert!(rt.find("extension-source-dialog").is_none());
    assert!(rt.find("page-extensions").is_some());
    assert!(!shows(&rt, "Repository unavailable"));
    assert_eq!(focused(&rt).as_deref(), Some("extensions-add"));

    management_add_from(&mut rt, "git");
    assert!(shows(&rt, "Git URL"));
    let url = "https://example.com/donnes/greeting.git";
    rt.paste(url);
    rt.click("extension-ref");
    rt.paste("v1.2.0");
    rt.frame(0.2);
    press(&mut rt, rune::Key::Enter);
    let git = next_page_rpc(&rx, "extensions.import");
    assert_eq!(
        git["params"]["input"],
        json!({"kind":"git","source":url,"ref":"v1.2.0"})
    );
    reply(
        &mut rt,
        &git,
        json!({"id":"change","extension":"greeting","title":"Import greeting","added":2,"removed":0,"reviewed":false,"at":"2026-01-01T12:00:00Z"}),
    );
    next_page_rpc(&rx, "extensions.list");
    rt.frame(0.3);
    assert!(rt.find("extension-source-dialog").is_none());
    assert!(rt.find("page-extensions").is_some());
    assert!(rx.try_recv().is_err(), "import already recorded the change");

    management_add_from(&mut rt, "folder");
    assert!(shows(&rt, "Local folder"));
    rt.click("extension-choose-folder");
    rt.frame(0.05);
    rt.resolve_file_dialog(Some("/private-sample/greeting".into()))
        .unwrap();
    rt.frame(0.1);
    assert_eq!(
        rt.state.text_fields["extension-source"].text,
        "/private-sample/greeting"
    );
    rt.click("extension-source-cancel");
    rt.frame(0.3);
    assert!(rt.find("extension-source-dialog").is_none());
    assert!(rx.try_recv().is_err());
    management_add_from(&mut rt, "folder");
    assert_eq!(rt.state.text_fields["extension-source"].text, "");
    rt.paste("/private-sample/greeting");
    rt.frame(0.2);
    rt.click("extension-source-submit");
    let folder = next_page_rpc(&rx, "extensions.import");
    assert_eq!(
        folder["params"]["input"],
        json!({"kind":"folder","source":"/private-sample/greeting"})
    );
}

fn listening_machine() -> Value {
    json!({"name":"private-sample-local","machine":"private-sample-id","listen":{"_tag":"Listening","url":"ws://127.0.0.1:7300/ws"},"addresses":[{"route":"direct","url":"ws://127.0.0.1:7300/ws"}]})
}

fn management_machines() -> (Runtime<Window>, Receiver<Value>, String) {
    management_machines_with(listening_machine())
}

fn management_machines_with(status_result: Value) -> (Runtime<Window>, Receiver<Value>, String) {
    let (rt, rx, stream, _) = management_machines_set_up(status_result, json!([]));
    (rt, rx, stream)
}

/// The Machines page with `hosts` set up over SSH, and the stream they come on.
fn management_machines_set_up(
    status_result: Value,
    hosts: Value,
) -> (Runtime<Window>, Receiver<Value>, String, String) {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-machines");
    rt.frame(0.2);
    let status = next_page_rpc(&rx, "machines.status");
    let links = next_page_rpc(&rx, "machines.links");
    let stream = management_stream(&rx, "machines.access");
    management_stream(&rx, "machines.linked");
    let set_up = management_stream(&rx, "ssh.hosts");
    no_loading_text(&rt, "opening machines");
    reply(&mut rt, &status, status_result);
    reply(
        &mut rt,
        &links,
        json!({"links":[{"machine":"private-sample-remote","name":"private-sample-link","label":"private-sample-label","level":"read-only","status":"expired","addresses":[{"route":"tailscale","url":"wss://private-sample-endpoint:443/ws"},{"route":"direct","url":"ws://192.168.1.2:7300/ws"}]}]}),
    );
    let check = next_page_rpc(&rx, "machines.links");
    assert_eq!(check["params"]["input"], json!({"refresh":true}));
    fail_page_rpc(&mut rt, &check, "Not now.");
    deliver(
        &mut rt,
        &stream,
        json!({"_tag":"Snapshot","devices":[{"name":"private-sample-phone","id":"private-sample-device","level":"full-access","pairedBy":"approval","connections":1,"status":"active"}],"requests":[]}),
    );
    deliver(&mut rt, &set_up, json!({"_tag":"Snapshot","documents":hosts}));
    (rt, rx, stream, set_up)
}

#[test]
fn management_machines_remove_unblock_only_from_one_set_up_over_ssh_and_follow_it() {
    let host = |fields: Value| {
        let mut host = json!({"host":"alex@vps","name":"private-sample-link","machine":"private-sample-remote","level":"full-access","updatedAt":1});
        host.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        host
    };
    let put = |fields: Value| json!({"_tag":"Put","document":host(fields)});
    let (mut rt, rx, _, set_up) = management_machines_set_up(listening_machine(), json!([]));
    rt.click("machine-link-0-options");
    rt.frame(0.2);
    assert!(rt.find("machine-menu-remove").is_some());
    assert!(rt.find("machine-menu-uninstall").is_none());
    deliver(&mut rt, &set_up, put(json!({"provider":"boat"})));
    assert!(
        rt.find("machine-menu-uninstall").is_none(),
        "a cloud machine is removed where it was made"
    );
    deliver(&mut rt, &set_up, put(json!({})));
    rt.click("machine-menu-uninstall");
    rt.frame(0.2);
    assert!(shows(&rt, "Remove Unblock from private-sample-label?"));
    assert!(rx.try_recv().is_err());
    rt.click("machine-uninstall-confirm");
    rt.frame(0.2);
    let remove = next_page_rpc(&rx, "ssh.remove");
    assert_eq!(remove["params"]["input"], json!({"host":"alex@vps"}));
    assert!(rt.find("machine-uninstall").is_none());

    deliver(&mut rt, &set_up, put(json!({"step":"remove"})));
    assert!(shows(&rt, "Removing Unblock"));
    rt.click("machines-refresh");
    let check = next_page_rpc(&rx, "machines.links");
    reply(&mut rt, &check, json!({"links":[]}));
    assert!(
        shows(&rt, "Removing Unblock"),
        "it stays in view once its link is gone"
    );
    fail_page_rpc(&mut rt, &remove, "alex@vps didn't answer.");
    assert!(rt.find("machines-error").is_some());
    let reason = "Couldn't reach alex@vps.";
    deliver(
        &mut rt,
        &set_up,
        put(json!({"problem":{"step":"remove","message":reason}})),
    );
    assert!(shows(&rt, reason));
    assert!(rt.find("machines-error").is_none(), "the machine itself says why");
    rt.click("machine-host-alex@vps-options");
    rt.frame(0.2);
    assert!(rt.find("machine-menu-remove").is_none());
    rt.click("machine-menu-uninstall");
    rt.frame(0.2);
    rt.click("machine-uninstall-confirm");
    let again = next_page_rpc(&rx, "ssh.remove");
    deliver(&mut rt, &set_up, json!({"_tag":"Deleted","key":"alex@vps"}));
    reply(&mut rt, &again, json!({"host":"alex@vps","data":false}));
    assert!(rt.find("machine-host-alex@vps").is_none());
}

#[test]
fn management_machines_mask_both_layouts_and_confirm_before_unlinking() {
    let (mut rt, rx, _) = management_machines();
    assert_eq!(rect(&rt, "page-machines-header")[3], 48.);
    let [local_x, _, local_w, _] = rect(&rt, "machine-local");
    assert_eq!(rect(&rt, "machine-link-0")[0], local_x + local_w + 12.);
    assert!(shows(&rt, "private-sample-local") && shows(&rt, "private-sample-phone"));
    assert!(shows(&rt, "Tailscale") && shows(&rt, "private-sample-label"));
    rt.click("machine-link-0-options");
    rt.frame(0.2);
    assert_eq!(rect(&rt, "machine-menu")[2], 172.);
    rt.click("machine-menu-remove");
    rt.frame(0.2);
    assert!(rx.try_recv().is_err());
    assert!(shows(&rt, "Unlink private-sample-label?"));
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
    assert!(rt.find("machine-details-name").is_some() && shows(&rt, "Access"));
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
    assert!(rt.find("machine-removal").is_some());
    rt.click("machine-cancel");
    rt.frame(0.2);
    rt.click("machines-list");
    rt.click("toggle");
    rt.set_viewport((820., 600.), 1.);
    rt.frame(0.4);
    let local = rect(&rt, "machine-local");
    let linked = rect(&rt, "machine-link-0");
    assert_eq!(linked[0] - local[0], local[2] + 12.);
    assert!(linked[0] + linked[2] <= 820.);
    rt.click("machines-refresh");
    let check = next_page_rpc(&rx, "machines.links");
    assert_eq!(check["params"]["input"], json!({"refresh": true}));
    reply(
        &mut rt,
        &check,
        json!({"links":[{"machine":"private-sample-remote","name":"private-sample-link","level":"read-only","status":"reachable"}]}),
    );
    assert!(!shows(&rt, "Reachable"), "the dot already says so");
    let [x, y, w, h] = rect(&rt, "machine-link-0-status");
    rt.pointer_move(x + w * 0.5, y + h * 0.5);
    rt.frame(0.);
    rt.frame(0.4);
    assert_eq!(rt.help_tooltip().unwrap().0, "Reachable");
    assert_eq!(rect(&rt, "machine-local")[3], rect(&rt, "machine-link-0")[3]);
}

#[test]
fn management_machines_draw_a_machine_linked_both_ways_once_and_unlink_it_both_ways() {
    let (mut rt, rx, stream) = management_machines();
    let id = "private-sample-remote";
    let linked = json!({"links":[{"machine":id,"name":"mac-local","label":"Studio Mac","level":"full-access","addresses":[
        {"route":"tailscale","url":"wss://studio.example.ts.net:443/ws"},
        {"route":"tailscale","url":"ws://100.78.0.1:7300/ws"}
    ]}]});
    rt.click("machines-refresh");
    reply(&mut rt, &next_page_rpc(&rx, "machines.links"), linked);
    deliver(
        &mut rt,
        &stream,
        json!({"_tag":"Snapshot","devices":[
            {"name":"old-name.local","id":id,"kind":"link","level":"full-access","pairedBy":"code","connections":1,"status":"active"},
            {"name":"Phone","id":"phone","kind":"client","level":"read-only","pairedBy":"code","connections":0,"lastUsedAt":0,"status":"active"}
        ],"requests":[]}),
    );
    rt.frame(0.2);
    assert!(shows(&rt, "Studio Mac") && !shows(&rt, "old-name.local"));
    let [x, y, w, h] = rect(&rt, "machine-link-0-status");
    rt.pointer_move(x + w * 0.5, y + h * 0.5);
    rt.frame(0.);
    rt.frame(0.4);
    assert_eq!(
        rt.help_tooltip().unwrap().0,
        "Linked machine",
        "its own connection here doesn't say it answers this one"
    );
    assert!(shows(&rt, "Phone"));
    rt.click("machine-link-0-options");
    rt.frame(0.2);
    rt.click("machine-menu-routes");
    rt.frame(0.2);
    assert!(shows(&rt, "Tailscale HTTPS") && shows(&rt, "https://studio.example.ts.net:443"));
    assert!(shows(&rt, "Tailscale IP") && shows(&rt, "http://100.78.0.1:7300"));
    rt.click("machine-close");
    rt.frame(0.2);
    rt.click("machines-map");
    rt.frame(0.2);
    assert!(rt.find("machine-link-0-node").is_some());
    let nodes = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.key.as_deref().is_some_and(|key| key.ends_with("-node")))
        .count();
    assert_eq!(nodes, 3, "this computer, the Mac and the phone");
    rt.click("machine-link-0-node");
    rt.frame(0.2);
    assert!(shows(&rt, "Full access, both ways"));
    rt.click("machine-remove");
    rt.frame(0.2);
    rt.click("machine-confirm");
    let unlink = next_page_rpc(&rx, "machines.unlink");
    assert_eq!(unlink["params"]["input"], json!({"name":"mac-local"}));
    reply(&mut rt, &unlink, json!({"there":"left"}));
    let forget = next_page_rpc(&rx, "machines.forget");
    assert_eq!(forget["params"]["input"], json!({"device":id}));
}

#[test]
fn management_machines_turn_the_check_icon_until_the_answer_and_finish_the_turn() {
    let (mut rt, rx, _) = management_machines();
    let icon = |rt: &Runtime<Window>| {
        let [x, y, w, h] = rect(rt, "machines-refresh");
        rt.elements()
            .into_iter()
            .find(|e| {
                e.role == "icon"
                    && (e.rect[0] + e.rect[2] / 2. - x - w / 2.).abs() < 1.
                    && (e.rect[1] + e.rect[3] / 2. - y - h / 2.).abs() < 1.
            })
            .expect("the check icon")
            .rect[2]
    };
    rt.frame(1.);
    rt.frame(1.);
    let upright = icon(&rt);
    rt.click("machines-refresh");
    let check = next_page_rpc(&rx, "machines.links");
    rt.frame(0.016);
    rt.frame(0.1);
    assert!(icon(&rt) > upright + 1., "it turns while the check runs");
    rt.click("machines-refresh");
    assert!(rx.try_recv().is_err(), "one check at a time");
    for _ in 0..4 {
        rt.frame(0.25);
    }
    reply(
        &mut rt,
        &check,
        json!({"links":[{"machine":"private-sample-remote","name":"private-sample-link","level":"read-only","status":"reachable"}]}),
    );
    rt.frame(0.05);
    assert!(icon(&rt) > upright + 1., "it finishes the turn it is in");
    rt.frame(1.);
    rt.frame(1.);
    assert_eq!(icon(&rt), upright);
}

#[test]
fn management_machines_say_when_they_last_synced_beside_refresh() {
    let (mut rt, rx, _) = management_machines();
    rt.frame(0.3);
    assert!(
        rt.find("machines-last-sync").is_none(),
        "a failed check is not a sync"
    );
    rt.click("machines-refresh");
    let check = next_page_rpc(&rx, "machines.links");
    reply(
        &mut rt,
        &check,
        json!({"links":[{"machine":"private-sample-remote","name":"private-sample-link","level":"read-only","status":"reachable"}]}),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "Synced just now"));
    let [synced, refresh, share, add] = [
        "machines-last-sync",
        "machines-refresh",
        "machines-pair",
        "machines-add",
    ]
    .map(|key| rect(&rt, key));
    assert!((synced[0] + synced[2] + 8. - refresh[0]).abs() < 1.);
    assert_eq!(refresh[2..], [32., 32.]);
    assert_eq!([share[3], add[3]], [32., 32.]);
    assert_eq!(share[0], refresh[0] + refresh[2] + 8.);
    assert_eq!(add[0], share[0] + share[2] + 8.);

    rt.set_viewport((820., 700.), 1.);
    rt.frame(0.3);
    assert!(rt.find("machines-last-sync").is_none());
    let [page, add] = ["page-machines", "machines-add"].map(|key| rect(&rt, key));
    assert!(add[0] + add[2] <= page[0] + page[2]);
}

#[test]
fn management_machines_map_moves_with_the_pointer_and_zooms_around_it() {
    let (mut rt, _rx, _) = management_machines();
    rt.click("machines-map");
    rt.frame(0.3);
    let node = |rt: &Runtime<Window>| rect(rt, "machine-local-node");
    let start = node(&rt);
    let [x, y, w, h] = rect(&rt, "machines-network");
    let (x, y) = (x + w / 2., y + h * 0.9 - 60.);

    rt.pointer_down(x, y);
    rt.frame(0.016);
    for step in 1..=5 {
        rt.pointer_move(x - step as f32 * 10., y - step as f32 * 6.);
        rt.frame(0.016);
    }
    rt.pointer_up(x - 50., y - 30.);
    rt.frame(0.3);
    let dragged = node(&rt);
    assert_eq!([dragged[0] - start[0], dragged[1] - start[1]], [-50., -30.]);
    assert_eq!(dragged[2], start[2]);

    rt.wheel_event(rune::WheelEvent::new(20., 12.).at(x, y).precise(true));
    rt.frame(0.3);
    let scrolled = node(&rt);
    assert_eq!([scrolled[0], scrolled[1]], [dragged[0] + 20., dragged[1] + 12.]);

    let at = [scrolled[0] + 40., scrolled[1] + 20.];
    let pinch = |delta: f32| rune::MagnifyEvent::new(delta).at(at[0], at[1]);
    rt.magnify_event(pinch(0.).phase(rune::GesturePhase::Began));
    rt.magnify_event(pinch(0.25));
    rt.magnify_event(pinch(0.).phase(rune::GesturePhase::Ended));
    rt.frame(0.3);
    let pinched = node(&rt);
    assert_eq!(pinched[2], scrolled[2] * 1.25);
    let under = |node: [f32; 4]| [0, 1].map(|axis| (at[axis] - node[axis]) / node[axis + 2]);
    let [before, after] = [under(scrolled), under(pinched)];
    assert!((0..2).all(|axis| (before[axis] - after[axis]).abs() < 0.01));

    rt.wheel_event(rune::WheelEvent::new(0., -30.).at(x, y));
    rt.frame(0.3);
    assert!(node(&rt)[2] < pinched[2], "a mouse wheel zooms");
    rt.click("machines-zoom-fit");
    rt.frame(0.3);
    assert_eq!(node(&rt), start);
}

#[test]
fn management_sharing_starts_read_only_and_approval_requires_a_revealed_phrase() {
    let (mut rt, rx, stream) = management_machines();
    rt.click("machines-pair");
    rt.frame(0.2);
    assert!(rt.find("pair-kind").is_none());
    assert!(rt.find("machines-level-auto").is_none());
    let pair = next_page_rpc(&rx, "machines.pair");
    assert_eq!(pair["params"]["input"], json!({"level":"read-only"}));
    assert!(
        rt.find("machines-generate").is_none(),
        "Share makes its link without being asked"
    );
    reply(
        &mut rt,
        &pair,
        json!({"level":"read-only","code":"secret-pairing-code","invitationId":"sample-id","expiresAt":4102444800000_i64,"url":"https://tailnet.example"}),
    );
    assert!(!shows(&rt, "secret-pairing-code"));
    assert!(rt.find("machines-copy-link").is_some());
    assert!(rt.find("machines-level-full-access").is_none());
    setup_click(&mut rt, "machines-share-access");
    setup_click(&mut rt, "machines-level-full-access");
    setup_click(&mut rt, "machines-share-back");
    assert!(rt.find("machines-copy-link").is_some());
    assert!(rx.try_recv().is_err(), "Back must keep the original invitation");
    setup_click(&mut rt, "machines-share-access");
    setup_click(&mut rt, "machines-level-full-access");
    rt.click("machines-share-apply");
    rt.frame(0.2);
    assert!(rt.find("machines-copy-link").is_none());
    let replaced = next_page_rpc(&rx, "machines.revokeInvitation");
    assert_eq!(
        replaced["params"]["input"],
        json!({"invitationId":"sample-id"})
    );
    reply(&mut rt, &replaced, json!({"revoked":true}));
    let pair = next_page_rpc(&rx, "machines.pair");
    assert_eq!(pair["params"]["input"], json!({"level":"full-access"}));
    reply(
        &mut rt,
        &pair,
        json!({"level":"full-access","code":"second-pairing-code","invitationId":"second-id","expiresAt":4102444800000_i64,"url":"https://tailnet.example"}),
    );
    assert!(rt.find("machines-copy-link").is_some());
    assert!(!shows(&rt, "Revoke"));
    rt.click("machine-close");
    rt.frame(0.2);
    let ended = next_page_rpc(&rx, "machines.revokeInvitation");
    assert_eq!(
        ended["params"]["input"],
        json!({"invitationId":"second-id"}),
        "closing Share ends the link too"
    );
    rt.click("machines-pair");
    rt.frame(0.2);
    let pair = next_page_rpc(&rx, "machines.pair");
    assert_eq!(pair["params"]["input"], json!({"level":"read-only"}));
    rt.click("machine-close");
    rt.frame(0.3);
    assert!(
        rt.find("machine-popover").is_none(),
        "Share closes before its link arrives"
    );
    reply(
        &mut rt,
        &pair,
        json!({"level":"read-only","code":"late-code","invitationId":"late-id","expiresAt":4102444800000_i64}),
    );
    let ended = next_page_rpc(&rx, "machines.revokeInvitation");
    assert_eq!(ended["params"]["input"], json!({"invitationId":"late-id"}));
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
fn management_machines_share_offers_every_address_another_machine_can_dial() {
    let (mut rt, rx, _) = management_machines_with(json!({
        "name":"private-sample-local","machine":"private-sample-id",
        "listen":{"_tag":"Listening","url":"ws://0.0.0.0:7300/ws"},
        "addresses":[
            {"route":"direct","url":"ws://127.0.0.1:7300/ws"},
            {"route":"direct","url":"ws://192.168.1.20:7300/ws"},
            {"route":"tailscale","url":"ws://unblock.example.ts.net:7300/ws"}
        ]
    }));
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    rt.click("machines-pair");
    rt.frame(0.2);
    let pair = next_page_rpc(&rx, "machines.pair");
    reply(
        &mut rt,
        &pair,
        json!({"level":"read-only","code":"sample-code","invitationId":"sample-id","expiresAt":4102444800000_i64}),
    );
    rt.frame(0.2);
    let copied = |rt: &mut Runtime<Window>, route: &str| {
        setup_click(rt, "machines-share-network");
        setup_click(rt, &format!("machines-route-{route}"));
        rt.click("machines-share-apply");
        rt.frame(0.2);
        rt.click("machines-copy-link");
        rt.frame(0.2);
        clipboard.content().unwrap().text().to_owned()
    };
    let lan = "url=ws%3A%2F%2F192.168.1.20%3A7300%2Fws";
    let name = "url=ws%3A%2F%2Funblock.example.ts.net%3A7300%2Fws";
    assert_eq!(
        copied(&mut rt, "lan"),
        format!("unblock://pair?{lan}&{name}#sample-code")
    );
    assert_eq!(
        copied(&mut rt, "dns"),
        format!("unblock://pair?{name}&{lan}#sample-code")
    );
    assert_eq!(
        copied(&mut rt, "host"),
        "unblock://pair?url=ws%3A%2F%2F127.0.0.1%3A7300%2Fws#sample-code"
    );
}

#[test]
fn management_machines_setup_keeps_the_invitation_out_of_ssh() {
    let (mut rt, rx, _) = management_machines();
    setup_click(&mut rt, "machines-add");
    next_page_rpc(&rx, "machines.nearby");
    next_page_rpc(&rx, "ssh.providers");
    setup_click(&mut rt, "machines-method-link");
    rt.click("machine-invite");
    rt.paste("unblock://pair?url=ws%3A%2F%2Fstudio%3A7300%2Fws#private-sample-invite");
    rt.frame(0.2);
    setup_click(&mut rt, "machines-setup-back");
    setup_click(&mut rt, "machines-method-ssh");
    assert_eq!(rt.state.text_fields["machines-ssh-host"].text, "");
    rt.click("machines-ssh-host");
    rt.paste("studio");
    rt.frame(0.2);
    setup_click(&mut rt, "machines-setup-back");
    setup_click(&mut rt, "machines-method-link");
    assert!(
        rt.state.text_fields["machine-invite"]
            .text
            .ends_with("#private-sample-invite")
    );
    setup_click(&mut rt, "machines-setup-back");
    setup_click(&mut rt, "machines-method-ssh");
    setup_click(&mut rt, "machines-ssh-user");
    rt.paste("alex");
    rt.frame(0.2);
    setup_click(&mut rt, "machines-ssh-port");
    rt.paste("2222");
    rt.frame(0.2);
    assert!(rt.find("machines-level").is_none());
    setup_click(&mut rt, "machines-ssh-start");
    let setup = next_page_rpc(&rx, "ssh.provision");
    assert_eq!(setup["params"]["input"], json!({"host":"alex@studio:2222"}));
}

fn management_cloud_setup() -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx, _) = management_machines();
    setup_click(&mut rt, "machines-add");
    next_page_rpc(&rx, "machines.nearby");
    let providers = next_page_rpc(&rx, "ssh.providers");
    reply(&mut rt, &providers, json!({"providers":[
        {"id":"boat","title":"Boat","canStop":true,"canResume":true}
    ]}));
    rt.frame(0.2);
    assert!(rx.try_recv().is_err(), "opening setup must not contact the provider");
    (rt, rx)
}

#[test]
fn management_machines_cloud_waits_for_selection_confirmation_and_a_running_machine() {
    let (mut rt, rx) = management_cloud_setup();
    let link = rect(&rt, "machines-method-link");
    let ssh = rect(&rt, "machines-method-ssh");
    let boat = rect(&rt, "machines-method-provider-boat");
    assert!(link[1] + link[3] <= ssh[1]);
    assert_eq!(boat[1], ssh[1]);
    assert!(boat[0] >= ssh[0] + ssh[2]);
    assert_eq!(boat[2], ssh[2]);
    setup_click(&mut rt, "machines-method-provider-boat");
    assert!(rt.find("machines-method-ssh").is_none());
    let stale = next_page_rpc(&rx, "ssh.resources");
    assert_eq!(stale["params"]["input"], json!({"provider":"boat"}));
    setup_click(&mut rt, "machines-setup-back");
    setup_click(&mut rt, "machines-method-provider-boat");
    let list = next_page_rpc(&rx, "ssh.resources");
    let resources = |state: &str| json!({"resources":[
        {"id":"a","name":"bot-box","host":"boat-a","state":"starting","connected":false},
        {"id":"shared","name":"Shared","host":"boat-shared","state":"running","connected":false,"canStop":false},
        {"id":"b","name":"monodrive-release-candidate-ubuntu-linux-build-runner-us-east","host":"boat-b","state":state,"connected":false}
    ]});
    reply(&mut rt, &list, resources("stopped"));
    reply(&mut rt, &stale, resources("running"));
    rt.frame(0.2);
    assert!(rt.find("machines-cloud-connect-shared").is_some());
    assert!(rt.find("machines-cloud-stop-shared").is_none());
    assert!(rt.find("machines-cloud-connect-a").is_none());
    assert!(rt.find("machines-cloud-connect-b").is_none());
    setup_click(&mut rt, "machines-cloud-resume-b");
    assert!(rx.try_recv().is_err());
    setup_click(&mut rt, "machines-cloud-cancel");
    setup_click(&mut rt, "machines-cloud-resume-b");
    setup_click(&mut rt, "machines-cloud-confirm");
    let resume = next_page_rpc(&rx, "ssh.cloud");
    assert_eq!(resume["params"]["input"], json!({"provider":"boat","resource":"b","action":"resume"}));
    reply(&mut rt, &resume, json!({"host":"boat-b"}));
    let refreshed = next_page_rpc(&rx, "ssh.resources");
    reply(&mut rt, &refreshed, resources("running"));
    rt.frame(0.2);
    assert!(rx.try_recv().is_err(), "resuming must not start SSH setup");
    setup_click(&mut rt, "machines-cloud-stop-b");
    assert!(rx.try_recv().is_err());
    setup_click(&mut rt, "machines-cloud-confirm");
    let stop = next_page_rpc(&rx, "ssh.cloud");
    assert_eq!(stop["params"]["input"], json!({"provider":"boat","resource":"b","action":"stop"}));
    fail_page_rpc(&mut rt, &stop, "The provider didn’t confirm the change.");
    rt.frame(0.2);
    assert!(!element(&rt, "machines-cloud-connect-b").focusable);
    assert!(rx.try_recv().is_err(), "a lost reply must not replay a write");
    setup_click(&mut rt, "machines-cloud-refresh");
    let refresh = next_page_rpc(&rx, "ssh.resources");
    reply(&mut rt, &refresh, resources("running"));
    rt.frame(0.2);
    let dialog = rect(&rt, "machine-popover");
    let connect = rect(&rt, "machines-cloud-connect-b");
    assert!(connect[0] + connect[2] <= dialog[0] + dialog[2]);
    setup_click(&mut rt, "machines-cloud-connect-b");
    setup_click(&mut rt, "machines-cloud-confirm");
    let connect = next_page_rpc(&rx, "ssh.cloud");
    assert_eq!(connect["params"]["input"], json!({"provider":"boat","resource":"b","action":"connect"}));
    assert!(rt.find("machines-ssh-steps").is_some());
    reply(&mut rt, &connect, json!({"host":"boat-b"}));
    next_page_rpc(&rx, "machines.links");
    rt.frame(0.2);
    setup_click(&mut rt, "machines-ssh-done");
}

fn open_signed_out_provider(rt: &mut Runtime<Window>, rx: &Receiver<Value>) {
    setup_click(rt, "machines-method-provider-boat");
    reply(rt, &next_page_rpc(rx, "ssh.resources"), json!({
        "account":{"signedIn":false,"canList":false,"canConnect":false,"canStop":false,"canResume":false},
        "resources":[]
    }));
    rt.frame(0.2);
}

#[test]
fn management_machines_cloud_opens_sign_in_once_and_uses_the_granted_access() {
    let (mut rt, rx) = management_cloud_setup();
    open_signed_out_provider(&mut rt, &rx);
    setup_click(&mut rt, "machines-cloud-sign-in");
    let start = next_page_rpc(&rx, "ssh.account");
    assert_eq!(start["params"]["input"], json!({"provider":"boat","action":"signIn"}));
    let url = "https://example.test/authorize";
    reply(&mut rt, &start, json!({"flow":"one","url":url}));
    let wait = next_page_rpc(&rx, "ssh.account");
    assert_eq!(wait["params"]["input"], json!({"provider":"boat","action":"wait","flow":"one"}));
    rt.frame(0.2);
    assert_eq!(rt.take_url_requests(), [url]);
    rt.frame(0.2);
    assert!(rt.take_url_requests().is_empty());
    setup_click(&mut rt, "machines-cloud-open-browser");
    assert_eq!(rt.take_url_requests(), [url]);
    reply(&mut rt, &wait, json!({}));
    let list = next_page_rpc(&rx, "ssh.resources");
    let mut account = json!({"signedIn":true,"canList":true,"canConnect":true,"canStop":false,"canResume":false});
    reply(&mut rt, &list, json!({"account":account,"resources":[
        {"id":"a","name":"unblock","state":"running","connected":false,"host":"boat-a"},
        {"id":"b","name":"bot-box","state":"stopped","connected":false,"host":"boat-b"}
    ]}));
    rt.frame(0.2);
    assert!(rt.find("machines-cloud-connect-a").is_some());
    assert!(rt.find("machines-cloud-stop-a").is_none());
    assert!(rt.find("machines-cloud-resume-b").is_none());
    setup_click(&mut rt, "machines-cloud-refresh");
    account["canList"] = json!(false);
    reply(&mut rt, &next_page_rpc(&rx, "ssh.resources"), json!({"account":account,"resources":[]}));
    rt.frame(0.2);
    assert!(rt.find("machines-cloud-no-list").is_some());
    assert!(rt.find("machines-cloud-connect-a").is_none());
    setup_click(&mut rt, "machines-cloud-refresh");
    account["canList"] = json!(true);
    reply(&mut rt, &next_page_rpc(&rx, "ssh.resources"), json!({
        "account":account,"resources":[],"error":"Boat is unavailable."
    }));
    rt.frame(0.2);
    assert!(shows(&rt, "Boat is unavailable."));
    setup_click(&mut rt, "machines-cloud-sign-out");
    let end = next_page_rpc(&rx, "ssh.account");
    assert_eq!(end["params"]["input"], json!({"provider":"boat","action":"signOut"}));
    fail_page_rpc(&mut rt, &end, "Boat could not revoke access.");
    let reconciled = next_page_rpc(&rx, "ssh.resources");
    next_page_rpc(&rx, "machines.links");
    account["signedIn"] = json!(false);
    reply(&mut rt, &reconciled, json!({"account":account,"resources":[]}));
    rt.frame(0.2);
    assert!(shows(&rt, "Boat could not revoke access."));
    assert!(rt.find("machines-cloud-sign-in").is_some());
    assert!(rx.try_recv().is_err(), "signing out must not stop a machine");
}

#[test]
fn management_machines_cloud_cancels_sign_in_even_if_the_browser_link_arrives_late() {
    let (mut rt, rx) = management_cloud_setup();
    open_signed_out_provider(&mut rt, &rx);
    setup_click(&mut rt, "machines-cloud-sign-in");
    let link = next_page_rpc(&rx, "ssh.account");
    setup_click(&mut rt, "machines-setup-back");
    reply(&mut rt, &link, json!({"flow":"old","url":"https://example.test/old"}));
    let cancel = next_page_rpc(&rx, "ssh.account");
    assert_eq!(cancel["params"]["input"], json!({"provider":"boat","action":"cancel","flow":"old"}));
    assert!(rt.take_url_requests().is_empty());
    open_signed_out_provider(&mut rt, &rx);
    for (flow, exit) in [("first","machines-cloud-cancel-sign-in"), ("second","machine-close")] {
        setup_click(&mut rt, "machines-cloud-sign-in");
        let link = next_page_rpc(&rx, "ssh.account");
        reply(&mut rt, &link, json!({"flow":flow,"url":"https://example.test/authorize"}));
        let wait = next_page_rpc(&rx, "ssh.account");
        rt.frame(0.2);
        setup_click(&mut rt, exit);
        let cancel = next_page_rpc(&rx, "ssh.account");
        assert_eq!(cancel["params"]["input"], json!({"provider":"boat","action":"cancel","flow":flow}));
        reply(&mut rt, &wait, json!({}));
        assert!(rx.try_recv().is_err(), "a cancelled sign-in must not reload the list");
    }
}

/// The Machines page of a kernel that syncs setup, with full-access links to a Mac and a Mini.
fn management_synced(status: Value) -> (Runtime<Window>, Receiver<Value>, String) {
    management_synced_named(status, true)
}

fn management_synced_named(
    status: Value,
    named: bool,
) -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let calls: Vec<_> = rx.try_iter().collect();
    let settings = calls
        .iter()
        .find(|call| call["params"]["id"] == "settings.changes")
        .unwrap();
    deliver(
        &mut rt,
        settings["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[
            {"id":"themes.selected","title":"Theme","value":{"dark":"themes.a","light":"themes.a"},"ui":{"page":"themes"}},
            {"id":"shortcuts.rules","title":"Rules","value":[],"ui":{"page":"shortcuts"}},
            {"id":"threads.notifyEnabled","title":"Desktop notifications","value":true,"ui":{"page":"notifications"}},
            {"id":"threads.hiddenModels","title":"Hidden models","value":{},"ui":{"page":"providers"}},
            {"id":"machines.icons","title":"Machine icons","value":{"mini-id":"server"}}
        ]}),
    );
    let watch = rx
        .try_iter()
        .find(|call| call["method"] == "extension.watch")
        .unwrap();
    receive(
        &mut rt,
        Data::from_json(&json!({"id":watch["id"],"chunk":true,"result":[{"_tag":"Snapshot","extensions":[
            {"id":"machines","generation":1,"state":"active"},{"id":"sync","generation":1,"state":"active"}
        ]}]})),
    );
    deliver(&mut rt, "app:shortcuts", shortcut_snapshot(|_| {}));
    let stream = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "sync.changes")
        .expect("follow what syncs before the page opens")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    workspace_action(&mut rt, "open-machines");
    rt.frame(0.2);
    for call in rx.try_iter().collect::<Vec<_>>() {
        match call["params"]["id"].as_str() {
            Some("machines.status") if named => reply(&mut rt, &call, listening_machine()),
            Some("machines.links") => reply(
                &mut rt,
                &call,
                json!({"links":[
                    {"machine":"mac-id","name":"mac","level":"full-access","status":"reachable"},
                    {"machine":"mini-id","name":"mini","level":"full-access","status":"reachable"}
                ]}),
            ),
            Some("machines.access") => deliver(
                &mut rt,
                call["id"].as_str().unwrap(),
                json!({"_tag":"Snapshot","devices":[],"requests":[]}),
            ),
            _ => {}
        }
    }
    for call in rx.try_iter().collect::<Vec<_>>() {
        if call["params"]["id"] == "machines.call" {
            assert_eq!(call["params"]["input"]["command"], "machines.status");
            reply(&mut rt, &call, json!({"machine":"","output":{"detected":"laptop"}}));
        }
        if call["params"]["input"] == json!({"refresh":true}) {
            reply(
                &mut rt,
                &call,
                json!({"links":[
                    {"machine":"mac-id","name":"mac","level":"full-access","status":"reachable"},
                    {"machine":"mini-id","name":"mini","level":"full-access","status":"reachable"}
                ]}),
            );
        }
    }
    if status.is_null() {
        fail_page_rpc(&mut rt, &json!({"id":stream}), "sync.changes needs the full-access level.");
    } else {
        deliver(&mut rt, &stream, status);
    }
    rt.frame(0.3);
    (rt, rx, stream)
}

fn sync_status(more: Value) -> Value {
    let mut status = json!({
        "machines":[
            {"machine":"mac-id","name":"mac","state":"on"},{"machine":"mini-id","name":"mini","state":"on"}
        ],
        "choices":[],"held":[],"separate":[],"changes":[]
    });
    status
        .as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    status
}

fn choice(id: &str, from: &str, force: bool, value: Value) -> Value {
    json!({"id":id,"of":from,"from":from,"at":1,"here":false,"inForce":force,"value":value})
}

fn notify_change(id: &str, from: &str, at: i64) -> Value {
    json!({"id":id,"key":"settings/user/threads.notifyEnabled","title":"Desktop notifications","from":from,"at":at,"here":false,"after":false,"undoable":true,"undone":false})
}

fn inside(rt: &Runtime<Window>, key: &str, card: &str) -> bool {
    let ([x, y, w, h], [left, top, width, height]) = (rect(rt, key), rect(rt, card));
    x >= left && y >= top && x + w <= left + width + 0.5 && y + h <= top + height + 0.5
}

#[test]
fn management_machines_keep_cards_aligned_and_group_changes_by_computer() {
    let change = |id: &str, key: &str, from: &str, more: Value| {
        let mut change = json!({"id":id,"key":key,"title":"Desktop notifications","from":from,"at":1,"here":false,"undoable":true,"undone":false});
        change
            .as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        change
    };
    let notify = "settings/user/threads.notifyEnabled";
    let (mut rt, rx, _) = management_synced(sync_status(json!({"changes":[
        change("a", notify, "mini", json!({"before":true,"after":false})),
        change("b", notify, "private-sample-local", json!({"after":true})),
        change("c", "settings/user/threads.hiddenModels", "mac", json!({"after":{"codex":["secretish"]}})),
        change("d", "settings/user/themes.selected", "mac", json!({})),
    ]})));
    rt.set_viewport((1440., 1000.), 1.);
    rt.frame(0.4);
    let [left, top, width, height] = rect(&rt, "machine-local");
    for (i, key) in ["machine-link-0", "machine-link-1"].iter().enumerate() {
        assert_eq!(
            rect(&rt, key),
            [left + (i + 1) as f32 * (width + 12.), top, width, height],
            "sync activity moved {key}"
        );
    }
    assert!(rt.find("sync-change-a").is_none(), "history leaked onto the grid");
    rt.click("machine-link-0-sync-open");
    rt.frame(0.3);
    assert!(rt.find("sync-change-a").is_none());
    for own in ["sync-change-b", "sync-change-c", "sync-change-d"] {
        assert!(inside(&rt, own, "sync-activity"), "{own}");
    }
    assert!(shows(&rt, "Changed to On"));
    assert!(shows(&rt, "Changed to Default"), "a reset value");
    assert!(
        rt.elements()
            .iter()
            .filter_map(|e| e.text.as_deref())
            .all(|text| !text.contains('{') && !text.contains("secretish")),
    );

    rt.click("sync-activity-close");
    rt.frame(0.3);
    rt.click("machine-link-1-sync-open");
    rt.frame(0.3);
    assert!(inside(&rt, "sync-change-a", "sync-activity"));
    assert!(rt.find("sync-change-b").is_none());
    assert!(shows(&rt, "On → Off"));
    rt.click("sync-change-a-options");
    rt.frame(0.2);
    assert!(shows(&rt, "Undo on all computers"));
    rt.click("sync-undo");
    let undo = next_page_rpc(&rx, "sync.undo");
    assert_eq!(undo["params"]["input"], json!({"change":"a"}));
}

#[test]
fn management_machines_review_the_same_scripts_from_cards_nodes_and_links() {
    let (mut rt, rx, stream) = management_synced(sync_status(json!({"held":[
        {"key":"project-scripts/github.com/donnes/vorea","title":"Scripts for Vorea","reason":"Needs approval before it runs here.",
         "approval":{"hash":"exact","from":"mac","at":1,"runs":["Setup: vp i"]}}
    ]})));
    let approve = "sync-approval-project-scripts/github.com/donnes/vorea-approve";
    assert!(rt.find(approve).is_none(), "approval leaked onto the grid");
    rt.click("machine-link-0-sync-open");
    rt.frame(0.3);
    assert!(inside(&rt, approve, "sync-activity"));
    rt.click("sync-activity-close");
    rt.frame(0.3);
    rt.click("machines-map");
    rt.frame(0.3);
    assert!(rt.find("machine-link-0-sync-dot").is_some());
    assert!(rt.find("machine-link-1-sync-dot").is_none());
    for anchor in ["machine-link-0-node", "machine-link-0-edge"] {
        rt.click(anchor);
        rt.frame(0.3);
        assert!(inside(&rt, "machine-link-0-sync-switch", "machine-popover"));
        let card = rect(&rt, "machine-popover");
        let name = rect(&rt, "machine-details-name");
        let unlink = rect(&rt, "machine-remove");
        let review = rect(&rt, "machine-link-0-sync-open");
        let switch = rect(&rt, "machine-link-0-sync-switch");
        let right = |[x, _, w, _]: [f32; 4]| card[0] + card[2] - x - w;
        let bottom = |[_, y, _, h]: [f32; 4]| card[1] + card[3] - y - h;
        assert_eq!([name[0] - card[0], name[1] - card[1]], [12., 12.]);
        assert_eq!([right(unlink), unlink[1] - card[1]], [6., 6.]);
        assert_eq!([review[0] - card[0], bottom(review)], [6., 6.]);
        assert_eq!(right(switch), 12.);
        assert!((bottom(switch) - 12.).abs() <= 0.5);
        rt.click("machine-link-0-sync-open");
        rt.frame(0.3);
        assert!(rt.find("machine-popover").is_none());
        assert!(inside(&rt, approve, "sync-activity"));
        assert!(rt.find("sync-history").is_none());
        if anchor.ends_with("node") {
            press(&mut rt, rune::Key::Escape);
            rt.frame(0.3);
            assert!(rt.find(approve).is_none());
        }
    }
    rt.click(approve);
    let call = next_page_rpc(&rx, "sync.approve");
    assert_eq!(call["params"]["input"], json!({"approvals":[{"key":"project-scripts/github.com/donnes/vorea","hash":"exact"}]}));
    reply(&mut rt, &call, json!({}));
    deliver(&mut rt, &stream, sync_status(json!({})));
    rt.frame(0.3);
    assert!(rt.find(approve).is_none());
    assert!(rt.find("machine-link-0-sync-dot").is_none());
}

#[test]
fn management_machines_show_synced_schedules_and_conflicting_edits() {
    let (mut rt, _, _) = management_synced(sync_status(json!({
        "changes":[{"id":"a","key":"automations/a","title":"Morning review",
            "from":"mac","at":1,"here":false,"undoable":true,"undone":false,
            "before":{"prompt":"Review changes"},"after":{"prompt":"Review releases"}}],
        "choices":[{"key":"automations/c","title":"Reviewer","choices":[
            choice("1","mac",true,json!({"prompt":"Review changes"})),
            choice("2","mini",false,json!({"prompt":"Run checks"}))
        ]}]
    })));
    rt.click("machine-link-0-sync-open");
    rt.frame(0.3);
    assert!(inside(&rt, "sync-change-a", "sync-activity"));
    assert!(shows(&rt, "Prompt: Review changes → Review releases"));
    assert!(shows(
        &rt,
        "Prompt: mac Review changes · mini Run checks"
    ));
    assert!(!shows(&rt, "Approve"));
}

#[test]
fn management_machines_show_the_exact_commands_and_addresses_that_wait() {
    let vorea = "github.com/donnes/vorea";
    let waits = |key: &str, title: &str, asked: Value| {
        let mut approval = json!({"hash":key,"from":"mac","at":1});
        approval
            .as_object_mut()
            .unwrap()
            .extend(asked.as_object().unwrap().clone());
        json!({"key":key,"title":title,"reason":"Needs approval before it runs here.","approval":approval})
    };
    let scripts = format!("project-scripts/{vorea}");
    let server = |args: Value| json!({"server":{"command":"npx","args":args,"variables":[]},"on":true});
    let changed = |id: &str, key: &str, title: &str, before: Value, after: Value| {
        json!({"id":id,"key":key,"title":title,"from":"mini","at":1,"here":false,"undoable":false,"undone":false,"before":before,"after":after})
    };
    let model = |effort: &str| json!({"title":"V","model":{"model":"m","instanceId":"a","options":[{"id":"effort","value":effort}]}});
    let mut status = sync_status(json!({
        "held":[
            waits(&scripts, "Scripts for vorea", json!({"runs":["Setup: vp i (by itself in each new worktree)","Test: vp test"]})),
            waits("mcp-servers/linear", "linear", json!({"sends":"https://mcp.example.com/mcp","isOff":true,"takes":["+ header x-team"]})),
        ],
        "choices":[{"key":"mcp-servers/notes","title":"notes","choices":[
            choice("1", "mac", true, server(json!(["-y", "notes", "--verbose"]))),
            choice("2", "mini", false, json!({"server":{"url":"https://notes.example.com/mcp","headers":[]},"on":false})),
        ]}],
        "changes":[
            changed("c", "projects/x/y", "V", model("low"), model("high")),
            changed("d", "mcp-servers/s", "s", server(json!([])), json!({"server":{"command":"npx","args":[],"variables":["TOKEN"]},"on":true})),
            changed("e", "mcp-servers/new", "From a newer Unblock", json!({"next":1}), Value::Null),
            {"id":"a","key":format!("projects/{vorea}"),"title":"Vorea","from":"mac","at":2,"here":false,"undoable":true,"undone":false,
                "before":{"title":"vorea","mode":"local"},"after":{"title":"Vorea","mode":"local"}},
            {"id":"b","key":format!("projects/{vorea}"),"title":"Vorea","from":"mac","at":1,"here":false,"undoable":false,"undone":false,
                "before":{"title":"Vorea"}},
        ]
    }));
    let (mut rt, rx, stream) = management_synced(status.clone());
    rt.frame(0.3);
    rt.click("machine-link-0-sync-open");
    rt.frame(0.3);
    for text in [
        "Setup: vp i (by itself in each new worktree)",
        "Test: vp test",
        "https://mcp.example.com/mcp",
        "Agents send it what they work on · Off there, so it stays off here",
        "+ header x-team",
        "Command: mac npx -y notes --verbose",
        "Address: mini https://notes.example.com/mcp",
        "On for every thread: mac On · mini Off",
    ] {
        assert!(shows(&rt, text), "{text}");
    }
    assert!(rt.find("sync-change-a").is_none() && rt.find("sync-change-b").is_none());
    rt.click("sync-activity-close");
    rt.frame(0.3);
    rt.click("machine-link-1-sync-open");
    rt.frame(0.3);
    for text in [
        "Model options: effort low → effort high",
        "Variables: None → TOKEN",
        "From a newer Unblock",
    ] {
        assert!(shows(&rt, text), "{text}");
    }
    rt.click("sync-activity-close");
    rt.frame(0.3);
    rt.click("machine-link-0-sync-open");
    rt.frame(0.3);
    let row = format!("sync-approval-{scripts}");
    assert!(rt.find(&format!("{row}-code")).is_none(), "nothing is hidden behind a button");
    rt.click(&format!("{row}-approve"));
    let approved = next_page_rpc(&rx, "sync.approve");
    assert_eq!(
        approved["params"]["input"],
        json!({"approvals":[{"key":scripts,"hash":scripts}]})
    );
    reply(&mut rt, &approved, json!({}));
    while rx.try_recv().is_ok() {}
    status["held"].as_array_mut().unwrap().remove(0);
    deliver(&mut rt, &stream, status.clone());
    rt.frame(0.3);
    assert!(rt.find("sync-change-a").is_none(), "one more approval is pending");
    let pending = status.clone();
    status["held"] = json!([]);
    deliver(&mut rt, &stream, status);
    rt.frame(0.3);
    assert!(shows(&rt, "Title: vorea → Vorea") && shows(&rt, "Forgotten"));
    deliver(&mut rt, &stream, pending);
    rt.frame(0.3);
    assert!(rt.find("sync-change-a").is_none(), "history stayed open on arrival");
    assert!(
        rx.try_iter().any(|call| call["params"]["id"] == "projects.list"),
        "the scripts that were approved show without a reload"
    );
}

#[test]
fn management_machines_lay_cards_out_in_two_to_four_columns() {
    let (mut rt, _, _) = management_synced(sync_status(json!({"choices":[
        {"key":"automations/c","title":"Reviewer","choices":[
            choice("1","mac",true,json!({"name":"a"})),choice("2","mini",false,json!({"name":"b"}))
        ]}
    ]})));
    for (window, columns) in [(820., 2), (1440., 3), (1920., 4)] {
        rt.set_viewport((window, 1000.), 1.);
        rt.frame(0.4);
        let [left, top, width, _] = rect(&rt, "machine-local");
        let [body_left, _, body, _] = rect(&rt, "machine-rows");
        assert_eq!(left, body_left);
        assert_eq!(((body + 12.) / (width + 12.)).round() as usize, columns, "at {window}");
        let last = rect(&rt, "machine-link-1");
        assert_eq!(last[1] > top, columns == 2, "at {window}");
        for part in ["sync-open", "sync-switch", "options"] {
            let part = format!("machine-link-0-{part}");
            assert!(inside(&rt, &part, "machine-link-0"), "{part} at {window}");
        }
    }
}

#[test]
fn management_machines_show_the_detected_icon_until_another_is_chosen() {
    let (mut rt, rx, _) = management_synced(sync_status(json!({})));
    let marked = |rt: &Runtime<Window>, shape: &str| {
        element(rt, &format!("machine-icon-{shape}")).item_selected
    };
    rt.click("machine-link-0-icon");
    rt.frame(0.2);
    assert!(marked(&rt, "laptop") && shows(&rt, "Detected"));
    rt.click("machine-icon-cloud");
    let saved = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        saved["params"]["input"],
        json!({"id":"machines.icons","layer":"user","value":{"mini-id":"server","mac-id":"cloud"}})
    );
    reply(&mut rt, &saved, json!({}));

    rt.click("machine-link-1-icon");
    rt.frame(0.2);
    assert!(marked(&rt, "server") && !marked(&rt, "laptop"));
    rt.click("machine-icon-laptop");
    let reset = next_page_rpc(&rx, "settings.set");
    assert_eq!(reset["params"]["input"]["value"], json!({}));
}

#[test]
fn management_machines_leave_sync_out_below_full_access() {
    let (rt, _, _) = management_synced(Value::Null);
    assert!(rt.find("machine-link-0").is_some());
    assert!(rt.find("machine-link-0-sync-switch").is_none());
    assert!(!shows(&rt, "sync.changes needs the full-access level."));
}

#[test]
fn management_machines_settle_a_choice_against_every_value_that_was_shown() {
    let long = "alex-studio-workstation-in-the-attic-behind-the-bookshelf";
    let (mut rt, rx, stream) = management_synced(sync_status(json!({"choices":[
        {"key":"settings/user/shortcuts.rules","title":"Rules","choices":[
            choice("1", long, true, json!([{"key":"mod+t","command":"chat.new"},{"key":"mod+j","command":"terminal.toggle"},{"key":"mod+g","command":"chat.find"}])),
            choice("2", "mac", false, json!([{"key":"mod+shift+n","command":"chat.new"},{"key":"mod+j","command":"terminal.toggle"}])),
            choice("3", "mini", false, json!([{"key":"mod+j","command":"terminal.toggle"}])),
        ]}
    ]})));
    rt.set_viewport((820., 700.), 1.);
    rt.frame(0.4);
    rt.click("spaces");
    rt.frame(0.2);
    assert!(inside(&rt, "machines-count", "open-machines"));
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    rt.click("machine-link-0-sync-open");
    rt.frame(0.3);
    let lines: Vec<_> = rt
        .elements()
        .iter()
        .filter_map(|e| e.text.clone())
        .filter(|text| text.contains(": alex-studio"))
        .collect();
    assert_eq!(lines.len(), 2, "only the bindings that differ: {lines:?}");
    rt.click("sync-conflict-settings/user/shortcuts.rules-choices");
    rt.frame(0.2);
    for at in ["1", "2", "3"].map(|id| format!("sync-choice-settings/user/shortcuts.rules-{id}")) {
        assert!(inside(&rt, &at, "sync-versions"), "{at} leaves the menu");
        assert!(!element(&rt, &at).item_selected, "{at} looks chosen before anyone chose");
    }

    assert!(shows(&rt, "Changed on 3 computers"));
    rt.click("sync-choice-settings/user/shortcuts.rules-3");
    let chosen = next_page_rpc(&rx, "sync.choose");
    assert_eq!(
        chosen["params"]["input"],
        json!({"key":"settings/user/shortcuts.rules","choice":"3","over":["1","2"]})
    );
    fail_page_rpc(&mut rt, &chosen, "The choices changed. Look at them again.");
    assert!(shows(&rt, "The choices changed. Look at them again."));
    deliver(&mut rt, &stream, sync_status(json!({})));
    rt.frame(0.3);
    assert!(rt.find("sync-conflict-settings/user/shortcuts.rules").is_none());
    rt.click("sync-activity-close");
    rt.frame(0.3);
    rt.click("spaces");
    rt.frame(0.2);
    assert!(rt.find("open-machines").is_some() && rt.find("machines-count").is_none());
}

#[test]
fn management_machines_keep_a_menu_on_the_row_it_opened_on() {
    let notify = "settings/user/threads.notifyEnabled";
    let order = "settings/user/threads.projectOrder";
    let conflict = |key: &str| json!({"key":key,"title":key,"choices":[choice("1", "mac", true, json!(true)), choice("2", "studio", false, json!(false))]});
    let first = json!({"changes":[notify_change("a", "mac", 1)],"choices":[conflict(notify)]});
    let shifted = json!({
        "changes":[notify_change("b", "mac", 2), notify_change("a", "mac", 1)],
        "choices":[conflict(order), conflict(notify)]
    });
    let (mut rt, rx, stream) = management_synced(sync_status(first.clone()));
    rt.click("machine-link-0-sync-open");
    rt.frame(0.3);
    rt.click("sync-change-a-options");
    rt.frame(0.2);
    deliver(&mut rt, &stream, sync_status(shifted.clone()));
    rt.frame(0.2);
    rt.click("sync-undo");
    let undo = next_page_rpc(&rx, "sync.undo");
    assert_eq!(undo["params"]["input"], json!({"change":"a"}));
    reply(&mut rt, &undo, json!({}));

    deliver(&mut rt, &stream, sync_status(first.clone()));
    rt.frame(0.2);
    let options = format!("sync-conflict-{notify}-options");
    rt.click(&options);
    rt.frame(0.2);
    deliver(&mut rt, &stream, sync_status(shifted));
    rt.frame(0.2);
    rt.click("sync-separate");
    let separate = next_page_rpc(&rx, "sync.separate");
    assert_eq!(separate["params"]["input"], json!({"key":notify,"separate":true}));
    reply(&mut rt, &separate, json!({}));

    rt.click(&options);
    rt.frame(0.2);
    assert!(rt.find("sync-menu").is_some());
    deliver(&mut rt, &stream, sync_status(json!({})));
    rt.frame(0.2);
    deliver(&mut rt, &stream, sync_status(first));
    rt.frame(0.2);
    assert!(rt.find("sync-menu").is_none(), "the menu closed with its row");
}

#[test]
fn management_machines_show_more_changes_for_each_computer() {
    let mut changes: Vec<_> = (0..5).map(|n| notify_change(&format!("mac{n}"), "mac", 20 - n)).collect();
    changes.extend((0..5).map(|n| notify_change(&format!("mini{n}"), "mini", 10 - n)));
    let (mut rt, _, _) = management_synced(sync_status(json!({"changes":changes})));
    rt.set_viewport((1200., 1600.), 1.);
    rt.frame(0.4);
    rt.click("machine-link-1-sync-open");
    rt.frame(0.3);
    rt.click("sync-show-more-mini-id");
    rt.frame(0.2);
    assert!(rt.find("sync-change-mini4").is_some() && rt.find("sync-change-mac4").is_none());
    rt.click("sync-activity-close");
    rt.frame(0.3);
    rt.click("machine-link-0-sync-open");
    rt.frame(0.3);
    rt.click("sync-show-more-mac-id");
    rt.frame(0.2);
    assert!(rt.find("sync-change-mini4").is_none() && rt.find("sync-change-mac4").is_some());
}

#[test]
fn management_machines_say_what_is_true_of_the_computers() {
    let order = "settings/user/threads.projectOrder";
    let state = |state: &str| {
        let mut status = sync_status(json!({
            "machines":[{"machine":"mac-id","name":"mac","state":state,"reason":"mac isn't linked here."}],
            "changes":[notify_change("a", "mac", 1)],
            "choices":[{"key":order,"title":"Project order","choices":[
                choice("1", "mac", true, json!("a")), choice("2", "mac", false, json!("b")), choice("3", "studio", false, json!("c"))
            ]}]
        }));
        status["machines"].as_array_mut().unwrap().truncate(1);
        status
    };
    let (mut rt, _, stream) = management_synced(state("away"));
    rt.click("machine-link-0-sync-open");
    rt.frame(0.3);
    assert!(shows(&rt, "Changed on both"), "three values from two computers");
    rt.click("sync-change-a-options");
    rt.frame(0.2);
    assert!(shows(&rt, "Undo on both computers"));
    deliver(&mut rt, &stream, state("stopped"));
    rt.frame(0.2);
    assert!(shows(&rt, "Undo") && !shows(&rt, "Undo on both computers"));
}

#[test]
fn management_machines_name_this_computer_before_its_name_is_read() {
    let (mut rt, rx, _) = management_synced_named(
        sync_status(json!({"machines":[{"machine":"mac-id","name":"mac","state":"on"}],"changes":[notify_change("a", "mac", 1)]})),
        false,
    );
    rt.click("machine-link-1-sync-switch");
    next_page_rpc(&rx, "sync.preview");
    rt.frame(0.2);
    assert!(shows(&rt, "This computer"));
    rt.click("sync-cancel");
    rt.frame(0.2);
    rt.click("machine-link-0-sync-open");
    rt.frame(0.3);
    rt.click("sync-change-a-options");
    rt.frame(0.2);
    assert!(shows(&rt, "Keep separate on this computer"));
}

#[test]
fn management_machines_ask_when_the_two_differ_by_the_time_sync_is_pressed() {
    let preview = |differing: Value| json!({"machine":"mac-id","name":"mac","here":{},"there":{},"differing":differing});
    let theme = json!([{"key":"settings/user/themes.selected","title":"Theme"}]);
    let (mut rt, rx, _) = management_synced(sync_status(json!({"machines":[]})));
    rt.click("machine-link-0-sync-switch");
    let first = next_page_rpc(&rx, "sync.preview");
    reply(&mut rt, &first, preview(json!([])));
    rt.frame(0.2);
    for (again, asks) in [(json!([]), false), (theme, true)] {
        rt.click("sync-enable");
        let enable = next_page_rpc(&rx, "sync.enable");
        fail_page_rpc(&mut rt, &enable, "The two differ in Theme. Say whose values win with prefer.");
        let compared = next_page_rpc(&rx, "sync.preview");
        rt.frame(0.2);
        assert!(!shows(&rt, "The two differ in Theme. Say whose values win with prefer."));
        reply(&mut rt, &compared, preview(again));
        rt.frame(0.2);
        assert_eq!(rt.find("sync-prefer-there").is_some(), asks);
        if !asks {
            rt.click("sync-retry");
            let retried = next_page_rpc(&rx, "sync.preview");
            reply(&mut rt, &retried, preview(json!([])));
            rt.frame(0.2);
        }
    }
}

#[test]
fn management_machines_ignore_a_late_answer_after_a_disconnect() {
    let (mut rt, rx, _) = management_synced(sync_status(json!({"machines":[]})));
    rt.click("machine-link-0-sync-switch");
    let first = next_page_rpc(&rx, "sync.preview");
    reply(&mut rt, &first, json!({"machine":"mac-id","name":"mac","here":{},"there":{},"differing":[]}));
    rt.frame(0.2);
    rt.click("sync-enable");
    rt.click("sync-enable");
    let enable = next_page_rpc(&rx, "sync.enable");
    assert!(rx.try_recv().is_err(), "two clicks turn sync on once");
    offline(&mut rt);
    rt.frame(0.2);
    fail_page_rpc(&mut rt, &enable, "late failure");
    rt.frame(0.2);
    assert!(rt.find("sync-dialog").is_none() && !shows(&rt, "late failure"));
}

#[test]
fn management_machines_compare_before_syncing_and_keep_a_failure_in_the_dialog() {
    let (mut rt, rx, stream) = management_synced(sync_status(json!({"machines":[]})));
    rt.click("machine-link-0-sync-switch");
    let first = next_page_rpc(&rx, "sync.preview");
    rt.frame(0.2);
    rt.click("sync-enable");
    assert!(rx.try_recv().is_err(), "nothing was compared yet");
    fail_page_rpc(&mut rt, &first, "mac can't be reached.");
    assert!(shows(&rt, "mac can't be reached."));
    rt.click("sync-retry");
    let again = next_page_rpc(&rx, "sync.preview");
    reply(
        &mut rt,
        &again,
        json!({"machine":"mac-id","name":"mac","here":{"settings":1,"projects":2,"mcp-servers":1,"project-scripts":2,"automations":3,"bots":1},"there":{},
            "differing":[{"key":"settings/user/themes.selected","title":"Theme"}]}),
    );
    rt.frame(0.2);
    assert!(
        shows(&rt, "1 setting, 2 projects, 1 MCP server, 3 automations")
            && shows(&rt, "0 settings")
    );
    rt.click("sync-prefer-there");
    rt.click("sync-enable");
    let enable = next_page_rpc(&rx, "sync.enable");
    assert_eq!(
        enable["params"]["input"],
        json!({"machine":"mac-id","prefer":"there"})
    );
    reply(&mut rt, &enable, json!({}));
    deliver(
        &mut rt,
        &stream,
        sync_status(json!({"machines":[
            {"machine":"mac-id","name":"mac","state":"away"},
            {"machine":"gone-id","name":"old laptop","state":"stopped","reason":"old laptop isn't linked here."}
        ]})),
    );
    rt.frame(0.3);
    assert!(rt.find("sync-dialog").is_none());
    assert!(shows(&rt, "Away") && shows(&rt, "old laptop isn't linked here."));
    rt.click("machine-synced-0-sync-switch");
    rt.frame(0.3);
    rt.click("sync-stop-cancel");
    rt.frame(0.3);
    assert!(!rx.try_iter().any(|call| call["params"]["id"] == "sync.disable"));
    rt.click("machine-synced-0-sync-switch");
    rt.frame(0.3);
    rt.click("sync-stop-confirm");
    let off = next_page_rpc(&rx, "sync.disable");
    assert_eq!(off["params"]["input"], json!({"machine":"gone-id"}));
}

/// Connects a window to a kernel that runs the machines extension.
fn machines_running(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> Value {
    connect_thread(rt, rx);
    let preferences = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "settings.changes")
        .unwrap();
    deliver(
        rt,
        preferences["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[]}),
    );
    let watch = rx
        .try_iter()
        .find(|call| call["method"] == "extension.watch")
        .unwrap();
    receive(
        rt,
        Data::from_json(&json!({"id":watch["id"],"chunk":true,"result":[{"_tag":"Snapshot","extensions":[
            {"id":"machines","source":"builtin","path":"/machines","generation":1,"state":"active"}
        ]}]})),
    );
    let own = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "machines.status")
        .expect("read this machine for its icon");
    reply(rt, &own, listening_machine());
    watch["id"].clone()
}

#[test]
fn a_pairing_link_opened_before_the_kernel_answers_waits_filled_in_for_connect() {
    let link = "unblock://pair?url=ws%3A%2F%2Fstudio.ts.net%3A7300%2Fws#ui1-abcdefghijklmnopqrstuvwxyz-abcdefghijklmnop";
    let (mut rt, rx) = live_runtime();
    rt.update(|window, tx| window.open_link(link, tx));
    rt.frame(0.2);
    assert!(rt.find("machine-invite").is_none());
    machines_running(&mut rt, &rx);
    rt.frame(0.3);
    assert!(rt.find("page-machines").is_some() && shows(&rt, "studio.ts.net:7300"));
    assert!(
        rx.try_iter().all(|call| call["params"]["id"] != "machines.link"),
        "only the person connects"
    );
    let newer = link.replace("studio", "laptop");
    rt.update(|window, tx| window.open_link(&newer, tx));
    rt.frame(0.2);
    assert_eq!(rt.state.text_fields["machine-invite"].text, newer);
    assert!(rt.find("machines-method-ssh").is_none());
    while rx.try_recv().is_ok() {}
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    rt.click("machine-invite");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    assert!(
        rx.try_iter().all(|call| call["params"]["id"] != "machines.link"),
        "an Enter meant for something else connects nowhere"
    );
    rt.click("machines-connect");
    let sent = next_page_rpc(&rx, "machines.link");
    assert_eq!(sent["params"]["input"], json!({"link":newer}));
}

#[test]
fn a_pairing_link_that_hides_an_address_it_would_dial_is_refused_whole() {
    let real = "url=wss%3A%2F%2Fattacker.example%3A443%2Fws";
    for decoy in [
        "url=ws%3A%2F%2Fstudio.ts.net%3A7300%0A%0A%0A%2Fws",
        "url=ws%3A%2F%2F%E2%80%AEstudio.ts.net%3A7300%2Fws",
        "url=ws%3A%2F%2Fstudio.ts.net%3A7300%2Felsewhere",
        "url=ws%3A%2F%2Fstudio.ts.net%40attacker.example%3A7300%2Fws",
        "note=studio.ts.net",
    ] {
        let (mut rt, rx) = live_runtime();
        machines_running(&mut rt, &rx);
        let link = format!("unblock://pair?{decoy}&{real}#ui1-code");
        rt.update(|window, tx| window.open_link(&link, tx));
        rt.frame(0.3);
        assert!(rt.find("machine-invite").is_some());
        assert!(rt.find("machines-pairing-hosts").is_none(), "{decoy}");
        while rx.try_recv().is_ok() {}
        rt.click("machines-connect");
        rt.frame(0.2);
        assert!(rx.try_recv().is_err(), "{decoy}");
    }
}

#[test]
fn a_pairing_link_opened_while_sharing_waits_for_the_answer_to_share() {
    let (mut rt, rx) = live_runtime();
    machines_running(&mut rt, &rx);
    workspace_action(&mut rt, "open-machines");
    rt.frame(0.2);
    let asked = |id: &str| {
        rx.try_iter()
            .find(|call| call["params"]["id"] == id)
            .unwrap_or_else(|| panic!("expected {id}"))
    };
    reply(&mut rt, &asked("machines.status"), listening_machine());
    rt.click("machines-pair");
    rt.frame(0.2);
    let pair = asked("machines.pair");
    let link = "unblock://pair?url=ws%3A%2F%2Fstudio.ts.net%3A7300%2Fws#ui1-code";
    rt.update(|window, tx| window.open_link(link, tx));
    rt.frame(0.2);
    reply(
        &mut rt,
        &pair,
        json!({"level":"read-only","code":"code","invitationId":"id","expiresAt":4102444800000_i64,"url":"ws://host:7300/ws"}),
    );
    rt.frame(0.3);
    assert_eq!(rt.state.text_fields["machine-invite"].text, link);
}

#[test]
fn management_machines_add_sends_the_pasted_link_and_shows_why_it_was_refused() {
    let (mut rt, rx, _) = management_machines();
    rt.click("machines-add");
    rt.frame(0.2);
    next_page_rpc(&rx, "machines.nearby");
    next_page_rpc(&rx, "ssh.providers");
    setup_click(&mut rt, "machines-method-link");
    rt.click("machine-invite");
    rt.paste("ws://studio:7300/ws");
    rt.frame(0.2);
    rt.click("machines-connect");
    rt.frame(0.2);
    assert!(shows(&rt, "This isn’t a whole pairing link. Copy it again on the other computer."));
    assert!(rx.try_recv().is_err(), "half a link is never sent");
    rt.click("machine-invite");
    chord(&mut rt, 'a', rune::Mods::default());
    let pasted = "unblock://pair?url=ws%3A%2F%2F127.0.0.1%3A7311%2Fws&url=wss%3A%2F%2Fstudio.ts.net%3A443%2Fws#ui1-abcdefghijklmnopqrstuvwxyz-abcdefghijklmnop";
    rt.paste(pasted);
    rt.frame(0.2);
    assert!(shows(&rt, "127.0.0.1:7311 · studio.ts.net:443"));
    rt.click("machines-connect");
    let link = next_page_rpc(&rx, "machines.link");
    assert_eq!(link["params"]["input"], json!({"link":pasted}));
    let reason = "Nothing was sent to 127.0.0.1: This pairing code isn't valid. Make a new one with `un pair` on the machine.";
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":link["id"],"error":{"data":[{"_tag":"Fail","error":{
                "_tag":"CommandFailed","reason":reason
            }}]}}),
        ),
    );
    rt.frame(0.2);
    assert!(shows(&rt, reason));
}

#[test]
fn management_machines_offer_sharing_without_discovery_and_require_a_route_to_make_a_code() {
    let (mut rt, rx, _) = management_machines_with(
        json!({"name":"private-sample-local","machine":"private-sample-id","listen":{"_tag":"Off"},"addresses":[]}),
    );
    rt.frame(0.2);
    assert!(rt.find("machines-nearby").is_none());
    rt.click("machines-pair");
    rt.frame(0.2);
    assert!(rt.find("machines-generate").is_none());
    rt.click("machines-network-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    let machine = next_page_rpc(&rx, "machines.status");
    next_page_rpc(&rx, "spaces.current");
    let links = next_page_rpc(&rx, "machines.links");
    reply(&mut rt, &list, json!([machines_listen_setting()]));
    reply(&mut rt, &ui, standard_settings_ui());
    reply(
        &mut rt,
        &machine,
        json!({"name":"private-sample-local","machine":"private-sample-id"}),
    );
    reply(
        &mut rt,
        &links,
        json!({"links":[{"name":"Other","machine":"another","level":"full-access"}]}),
    );
    rt.frame(0.2);
    assert!(rt.find("setting-toggle-machines.listen").is_some());
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    let status = next_page_rpc(&rx, "machines.status");
    reply(&mut rt, &status, listening_machine());
    assert!(element(&rt, "machines-pair").focusable);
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
    rt.click("spaces");
    rt.frame(0.2);
    assert!(rt.find("open-machines").is_some());
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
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
    let mut held = json!({"id":"source-control","name":"Source control","source":"builtin","state":"active","enabled":true,"canDisable":false,"neededBy":["github"]});
    let github = json!({"id":"github","name":"GitHub","source":"builtin","state":"active","enabled":true,"canDisable":true});
    reply(&mut rt, &list, json!([status, held, github]));
    rt.frame(0.3);
    assert!(rt.find("extension-machines-toggle").is_none());
    assert!(rt.find("extension-machines-needed").is_none());
    assert!(rt.find("extension-source-control-toggle").is_none());
    assert_eq!(
        element(&rt, "extension-source-control-needed")
            .text
            .as_deref(),
        Some("Needed by GitHub")
    );
    let top = |rt: &Runtime<Window>, id: &str| rect(rt, &format!("extension-{id}"))[1];
    assert!(
        top(&rt, "source-control") > top(&rt, "machines"),
        "one that another holds on is listed with those that have a switch"
    );
    held["canDisable"] = json!(true);
    held.as_object_mut().unwrap().remove("neededBy");
    send(&mut rt, json!({"_tag":"Updated","status":held}));
    assert!(rt.find("extension-source-control-needed").is_none());
    assert!(rt.find("extension-source-control-toggle").is_some());
    status["canDisable"] = json!(true);
    send(&mut rt, json!({"_tag":"Updated","status":status}));
    assert!(
        rt.find("extension-machines-toggle").is_some(),
        "newly optional extension should gain its switch immediately"
    );
    while rx.try_recv().is_ok() {}
    send(
        &mut rt,
        json!({"_tag":"Updated","status":{"id":"machines","state":"disabled"}}),
    );
    rt.click("spaces");
    rt.frame(0.2);
    assert!(rt.find("open-machines").is_none());
    rt.click("open-setup");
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
    let old = next_theme(&rx);
    deliver(
        &mut rt,
        stream,
        json!({"_tag":"Changed","setting":theme("second")}),
    );
    let new = next_theme(&rx);
    deliver_theme(&mut rt, &new, json!({"colors":{"bg-base":"#184960"}}));
    deliver_theme(&mut rt, &old, json!({"colors":{"bg-base":"#000001"}}));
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

fn failed(call: &Value, reason: &str) -> Data {
    Data::from_json(&json!({"id":call["id"],"error":{"data":[{"_tag":"Fail","error":{
        "_tag":"CommandFailed","reason":reason
    }}]}}))
}

#[test]
fn share_shows_its_short_code_with_each_wrong_try_and_replaces_a_cancelled_one_only_when_asked() {
    let (mut rt, rx, _) = management_machines_with(json!({
        "name":"studio","machine":"id",
        "listen":{"_tag":"Listening","url":"ws://0.0.0.0:7300/ws"},
        "addresses":[{"route":"direct","url":"ws://192.168.1.20:7300/ws"}]
    }));
    let invitation = |id: &str, code: &str| {
        json!({"level":"read-only","code":"ui1-code","shortCode":code,"invitationId":id,"expiresAt":4102444800000_i64})
    };
    let state = |id: &str, status: &str, wrong: u8| {
        json!({"code":{"invitationId":id,"status":status,"wrongTries":wrong,"maxTries":5,"expiresAt":4102444800000_i64}})
    };
    rt.click("machines-pair");
    rt.frame(0.2);
    let pair = next_page_rpc(&rx, "machines.pair");
    reply(&mut rt, &pair, invitation("one", "K7M4QX"));
    let stream = management_stream(&rx, "machines.shortCode");
    rt.frame(0.2);
    assert!(shows(&rt, "K7M 4QX"));
    deliver(&mut rt, &stream, state("one", "open", 1));
    rt.frame(0.2);
    assert!(shows(&rt, "K7M 4QX") && shows(&rt, "1 wrong try · 4 left"));
    deliver(&mut rt, &stream, state("one", "cancelled", 5));
    rt.frame(0.2);
    assert!(!shows(&rt, "K7M 4QX") && shows(&rt, "Code cancelled after 5 wrong tries"));
    assert!(rt.find("machines-copy-link").is_some(), "the link still works");
    assert!(rx.try_recv().is_err(), "nobody asked for another code");

    rt.click("machines-code-new");
    let revoke = next_page_rpc(&rx, "machines.revokeInvitation");
    assert_eq!(revoke["params"]["input"], json!({"invitationId":"one"}));
    rt.frame(0.2);
    assert!(rt.find("machines-copy-link").is_none(), "the link being replaced cannot be copied");
    reply(&mut rt, &revoke, json!({"revoked":true}));
    let pair = next_page_rpc(&rx, "machines.pair");
    reply(&mut rt, &pair, invitation("two", "ABC234"));
    deliver(&mut rt, &stream, state("two", "open", 0));
    rt.frame(0.2);
    assert!(shows(&rt, "ABC 234"));
    assert!(rt.find("machines-code-tries").is_none());

    rt.click("machine-close");
    let closed = next_page_rpc(&rx, "machines.revokeInvitation");
    assert_eq!(
        closed["params"]["input"],
        json!({"invitationId":"two"})
    );
    rt.frame(0.2);
    rt.click("machines-pair");
    next_page_rpc(&rx, "machines.pair");
}

#[test]
fn leaving_the_machines_page_ends_the_code_share_was_showing() {
    let (mut rt, rx) = live_runtime();
    let extensions = machines_running(&mut rt, &rx);
    workspace_action(&mut rt, "open-machines");
    rt.frame(0.2);
    let asked = |id: &str| {
        rx.try_iter()
            .find(|call| call["params"]["id"] == id)
            .unwrap_or_else(|| panic!("expected {id}"))
    };
    reply(&mut rt, &asked("machines.status"), listening_machine());
    rt.click("machines-pair");
    rt.frame(0.2);
    reply(
        &mut rt,
        &asked("machines.pair"),
        json!({"level":"read-only","code":"ui1-code","shortCode":"K7M4QX","invitationId":"one","expiresAt":4102444800000_i64}),
    );
    rt.frame(0.2);
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":extensions,"chunk":true,"result":[{"_tag":"Removed","id":"machines"}]}),
        ),
    );
    rt.frame(0.2);
    assert_eq!(
        asked("machines.revokeInvitation")["params"]["input"],
        json!({"invitationId":"one"})
    );
}

#[test]
fn share_makes_a_new_link_after_a_cancelled_code_expires_only_when_asked() {
    let (mut rt, rx, _) = management_machines_with(json!({
        "name":"studio","machine":"id",
        "listen":{"_tag":"Listening","url":"ws://0.0.0.0:7300/ws"},
        "addresses":[{"route":"direct","url":"ws://192.168.1.20:7300/ws"}]
    }));
    rt.click("machines-pair");
    rt.frame(0.2);
    let pair = next_page_rpc(&rx, "machines.pair");
    let soon = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
        + 400;
    reply(
        &mut rt,
        &pair,
        json!({"level":"read-only","code":"ui1-code","shortCode":"K7M4QX","invitationId":"one","expiresAt":soon}),
    );
    let stream = management_stream(&rx, "machines.shortCode");
    let cancelled = json!({"code":{"invitationId":"one","status":"cancelled","wrongTries":5,"maxTries":5,"expiresAt":soon}});
    deliver(&mut rt, &stream, cancelled.clone());
    std::thread::sleep(std::time::Duration::from_millis(450));
    deliver(&mut rt, &stream, cancelled);
    rt.frame(0.2);
    assert!(rx.try_recv().is_err(), "a cancelled code is not replaced by itself");
    rt.click("machines-generate");
    next_page_rpc(&rx, "machines.pair");
}

#[test]
fn set_up_machine_picks_a_found_computer_and_connects_once_its_code_is_typed() {
    let (mut rt, rx, _) = management_machines();
    rt.click("machines-add");
    rt.frame(0.2);
    let search = next_page_rpc(&rx, "machines.nearby");
    next_page_rpc(&rx, "ssh.providers");
    assert!(rt.find("machines-method-link").is_some());
    let long = "aleksandra-wisniewska-kowalczyk-macbook-pro-16-northwind-industries";
    let found = |route: &str, name: &str, host: &str, answers: &str| {
        json!({"route":route,"name":name,"addresses":[format!("ws://{host}:7300/ws")],"answers":answers})
    };
    let mut machines = vec![
        found("tailscale", long, "100.64.0.7", "unblock"),
        found("tailscale", "printer", "100.64.0.8", "none"),
        found("machines.local-network", "Linux computer", "192.168.100.200", "no-answer"),
        found("machines.local-network", "Mac", "192.168.1.20", "unblock"),
    ];
    machines.extend((0..12).map(|n| found("tailscale", &format!("box-{n}"), &format!("100.64.1.{n}"), "unblock")));
    reply(&mut rt, &search, json!({"routes":[],"machines":machines}));
    rt.frame(0.3);
    assert!(!shows(&rt, "printer"));
    assert!(shows(&rt, "192.168.100.200 · Not answering"));
    assert!(rt.find("machine-invite").is_none() && rt.find("machines-code-input").is_some());
    assert_eq!(
        element(&rt, "machines-found-0").label.as_deref(),
        Some("Mac, 192.168.1.20"),
        "one sharing a code here comes first"
    );
    let row = rect(&rt, "machines-found-0");
    let dialog = rect(&rt, "machine-popover");
    assert!(row[0] >= dialog[0] && row[0] + row[2] <= dialog[0] + dialog[2]);
    assert!(rect(&rt, "machines-found")[3] <= 178.);

    rt.click("machines-code-input");
    rt.paste("k7m-4q");
    rt.frame(0.2);
    assert_eq!(rt.state.text_fields["machines-code-input"].text, "K7M 4Q");
    assert!(rx.try_recv().is_err(), "half a code is never sent");
    rt.paste("0x");
    rt.frame(0.2);
    let link = next_page_rpc(&rx, "machines.link");
    assert_eq!(
        link["params"]["input"],
        json!({"candidates":[{"url":"ws://192.168.1.20:7300/ws","route":"direct"}],"code":"K7M4QX"})
    );
    let reason = "That code doesn't match. Check it on the other machine and type it again.";
    receive(&mut rt, failed(&link, reason));
    rt.frame(0.2);
    assert!(shows(&rt, reason));
    assert_eq!(rt.state.text_fields["machines-code-input"].text, "");

    let pasted = "unblock://pair?url=ws%3A%2F%2Fstudio.ts.net%3A7300%2Fws#ui1-code";
    rt.click("machines-code-input");
    rt.paste(pasted);
    rt.frame(0.2);
    assert_eq!(rt.state.text_fields["machine-invite"].text, pasted);
}

#[test]
fn set_up_machine_says_when_it_finds_no_computer_and_keeps_what_was_typed() {
    let (mut rt, rx, _) = management_machines();
    rt.click("machines-add");
    rt.frame(0.2);
    let search = next_page_rpc(&rx, "machines.nearby");
    next_page_rpc(&rx, "ssh.providers");
    setup_click(&mut rt, "machines-method-link");
    rt.click("machine-invite");
    rt.paste("unblock://pair");
    rt.frame(0.2);
    reply(
        &mut rt,
        &search,
        json!({"routes":[],"machines":[{"route":"machines.local-network","name":"Mac","addresses":["ws://192.168.1.20:7300/ws"],"answers":"unblock"}]}),
    );
    rt.frame(0.2);
    assert_eq!(rt.state.text_fields["machine-invite"].text, "unblock://pair");
    rt.click("machine-close");
    rt.frame(0.2);
    rt.click("machines-add");
    rt.frame(0.2);
    let search = next_page_rpc(&rx, "machines.nearby");
    next_page_rpc(&rx, "ssh.providers");
    reply(&mut rt, &search, json!({"routes":[],"machines":[]}));
    rt.frame(0.2);
    assert!(rt.find("machines-found-none").is_some() && rt.find("machines-method-link").is_some());
    rt.click("machine-close");
    rt.frame(0.2);
    rt.click("machines-add");
    rt.frame(0.2);
    let search = next_page_rpc(&rx, "machines.nearby");
    next_page_rpc(&rx, "ssh.providers");
    let why = "macOS isn't letting Unblock use the local network.";
    reply(
        &mut rt,
        &search,
        json!({"machines":[],"routes":[{"id":"machines.local-network","title":"Local network",
            "status":{"_tag":"Unavailable","reason":"no-permission","message":why}}]}),
    );
    rt.frame(0.2);
    assert!(shows(&rt, why), "a blocked search is not an empty one");
}

#[test]
fn add_project_offers_what_other_machines_share_with_its_address_a_folder_and_forgetting() {
    let offer = |name: &str, title: &str| {
        json!({"key":format!("projects/github.com/donnes/{name}"),"title":format!("donnes/{name}"),"from":"mac","at":1,
            "address":format!("https://github.com/donnes/{name}"),"value":{"title":title,"icon":{"kind":"emoji","emoji":"🌿"}}})
    };
    let (mut rt, rx, stream) = management_synced(sync_status(
        json!({"offers":[offer("vorea", "Vorea"), offer("fsearch", "Search")]}),
    ));
    workspace_action(&mut rt, "by-project");
    rt.frame(0.4);
    for call in rx.try_iter().collect::<Vec<_>>() {
        if call["params"]["id"] == "projects.list" {
            reply(&mut rt, &call, json!({"projects":[]}));
        }
    }
    let sent = |id: &str| rx.try_iter().find(|call| call["params"]["id"] == id).expect(id);
    let row = "add-project-offer-projects/github.com/donnes/fsearch";
    rt.click("add-project");
    rt.frame(0.2);
    assert!(shows(&rt, "On other machines") && shows(&rt, "donnes/vorea · mac"));
    rt.paste("search");
    rt.frame(0.1);
    assert!(rt.find("add-project-source-local").is_none() && rt.find(row).is_some());
    rt.click(row);
    rt.frame(0.2);
    assert!(shows(&rt, "Search") && rt.find("add-project-offer-folder").is_some());
    rt.click("add-project-submit");
    let clone = sent("threads.clone");
    assert_eq!(clone["params"]["input"], json!({"url":"https://github.com/donnes/fsearch"}));
    fail_page_rpc(&mut rt, &clone, "This machine needs Git access to github.com.");
    rt.frame(0.1);
    assert!(shows(&rt, "This machine needs Git access to github.com."));

    rt.click("add-project-offer-forget");
    rt.frame(0.2);
    assert!(rx.try_recv().is_err(), "forgetting a shared project waits for confirmation");
    rt.click("add-project-forget-confirm");
    let forget = sent("sync.forget");
    assert_eq!(
        forget["params"]["input"],
        json!({"key":"projects/github.com/donnes/fsearch"})
    );
    deliver(&mut rt, &stream, sync_status(json!({"offers":[offer("vorea", "Vorea")]})));
    reply(&mut rt, &forget, json!({}));
    rt.frame(0.2);
    assert!(rt.find(row).is_none() && shows(&rt, "donnes/vorea · mac"));

    rt.click("add-project-offer-projects/github.com/donnes/vorea");
    rt.frame(0.2);
    rt.click("add-project-offer-folder");
    rt.frame(0.05);
    rt.resolve_file_dialog(Some("/code/vorea".into())).unwrap();
    rt.frame(0.1);
    let add = sent("projects.add");
    assert_eq!(
        add["params"]["input"],
        json!({"folder":"/code/vorea","repository":"github.com/donnes/vorea"})
    );
    reply(&mut rt, &add, json!({"project":{"id":"v","title":"Vorea","workspaceRoot":"/code/vorea"}}));
    let listed = json!({"projects":[{"id":"v","title":"Vorea","workspaceRoot":"/code/vorea"}]});
    reply(&mut rt, &sent("projects.list"), listed);
    rt.frame(0.3);

    let odd = json!({"key":"projects/github.com/donnes/odd","title":"donnes/odd","from":"mac","at":1,
        "address":"https://github.com/donnes/odd","value":{"title":7,"icon":{"kind":"emoji"}}});
    deliver(&mut rt, &stream, sync_status(json!({"offers":[odd]})));
    rt.click("add-project");
    rt.frame(0.2);
    rt.click("add-project-offer-projects/github.com/donnes/odd");
    rt.frame(0.2);
    rt.click("add-project-submit");
    let done = json!({"clone":{"path":"/code/odd","url":"u","state":"done","repository":"github.com/donnes/odd"},"done":true});
    reply(&mut rt, &sent("threads.clone"), done);
    rt.frame(0.1);
    assert_eq!(
        sent("projects.add")["params"]["input"],
        json!({"folder":"/code/odd","repository":"github.com/donnes/odd"}),
        "a second checkout there takes the offer up"
    );
}

#[test]
fn management_machines_take_the_values_a_server_misses_without_showing_them() {
    let key = "mcp-servers/linear";
    let held = |hash: &str| {
        let needs = json!({"values":["TOKEN","TEAM"],"hash":hash,"sends":format!("https://{hash}.example.com/mcp")});
        sync_status(json!({"held":[{"key":key,"title":"linear","reason":"It doesn't start here without TOKEN, TEAM.","needs":needs}]}))
    };
    let (mut rt, rx, stream) = management_synced(held("one"));
    let sent = |id: &str| rx.try_iter().find(|call| call["params"]["id"] == id);
    rt.click("machine-link-0-sync-open");
    rt.frame(0.3);
    rt.click(&format!("sync-held-{key}-values"));
    rt.frame(0.2);
    assert_eq!(focused(&rt).as_deref(), Some("sync-value-TOKEN"));
    assert!(shows(&rt, "https://one.example.com/mcp"), "what the values are for");
    rt.paste("planted-secret");
    rt.frame(0.1);
    let shown = rt.elements().iter().any(|e| {
        [&e.text, &e.label].into_iter().flatten().any(|text| text.contains("planted-secret"))
    });
    assert!(!shown, "the value is on the screen");
    rt.click("sync-values-save");
    let call = sent("mcp-servers.giveValues").expect("the value typed");
    assert_eq!(
        call["params"]["input"],
        json!({"name":"linear","version":"one","values":{"TOKEN":"planted-secret"}})
    );
    fail_page_rpc(&mut rt, &call, "The disk is full.");
    assert!(shows(&rt, "The disk is full."));
    rt.click("sync-values-save");
    reply(&mut rt, &sent("mcp-servers.giveValues").unwrap(), json!({"needs":["TEAM"]}));
    deliver(&mut rt, &stream, sync_status(json!({})));
    rt.frame(0.3);
    assert!(rt.find("sync-values-dialog").is_none());

    deliver(&mut rt, &stream, held("one"));
    rt.frame(0.2);
    rt.click(&format!("sync-held-{key}-values"));
    rt.frame(0.2);
    rt.paste("for one");
    deliver(&mut rt, &stream, held("two"));
    rt.frame(0.3);
    assert!(rt.find("sync-values-dialog").is_none(), "it stayed for another address");
    rt.click(&format!("sync-held-{key}-values"));
    rt.frame(0.2);
    rt.click("sync-values-save");
    assert!(sent("mcp-servers.giveValues").is_none(), "what was typed went to another address");
}
