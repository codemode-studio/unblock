fn open_spaces(rt: &mut Runtime<Window>, rx: &Receiver<Value>, spaces: Value) {
    workspace_action(rt, "open-spaces");
    rt.frame(0.2);
    let list = next_page_rpc(rx, "spaces.list");
    let settings = next_page_rpc(rx, "settings.list");
    let ui = next_page_rpc(rx, "settings.ui");
    reply(rt, &ui, json!({"pages":[],"sections":[]}));
    let machine = next_page_rpc(rx, "machines.status");
    let links = next_page_rpc(rx, "machines.links");
    reply(rt, &settings, json!([]));
    reply(rt, &machine, json!({"name":"Studio"}));
    reply(rt, &links, json!({"links":[]}));
    reply(rt, &list, json!({"current":"default","spaces":spaces}));
}

fn mentions(rt: &Runtime<Window>, needle: &str) -> bool {
    rt.elements()
        .iter()
        .any(|e| !e.exiting && e.text.as_deref().is_some_and(|t| t.contains(needle)))
}

#[test]
fn spaces_preserve_edits_and_keep_the_current_window_on_the_original_thread() {
    let (mut rt, rx) = live_header();
    rt.click("composer-t");
    rt.paste("Still writing");
    open_spaces(
        &mut rt,
        &rx,
        json!([
            {"current":true,"id":"default","name":"Personal","running":true,"path":"/sandbox/spaces/default"},
            {"current":false,"id":"lab","name":"Lab","running":false,"path":"/sandbox/spaces/lab"}
        ]),
    );
    assert_eq!(rect(&rt, "space-row-0")[3], 54.);
    assert!(rt.find("space-start-1").is_some());
    rt.click("space-create");
    rt.frame(0.2);
    assert!(rt.find("space-id").is_none());
    assert!(rt.find("space-description").is_none());
    assert!(!mentions(&rt, "ID"));
    rt.click("space-name");
    rt.paste("Design lab");
    rt.click("space-save");
    rt.frame(0.2);
    let create = next_page_rpc(&rx, "spaces.create");
    assert_eq!(create["params"]["input"], json!({"name":"Design lab"}));
    fail_page_rpc(&mut rt, &create, "Permission denied");
    assert_eq!(
        element(&rt, "space-name").text.as_deref(),
        Some("Design lab")
    );
    assert!(rt.find("space-error").is_some());
    rt.click("space-cancel");
    rt.frame(0.2);
    rt.click("space-edit-lab");
    rt.frame(0.2);
    rt.click("space-name");
    assert!(!element(&rt, "space-save").focusable);
    rt.paste(" two");
    rt.click("space-save");
    rt.frame(0.2);
    let update = next_page_rpc(&rx, "spaces.update");
    assert_eq!(update["params"]["input"]["id"], "lab");
    offline(&mut rt);
    reply(&mut rt, &update, json!({"space":{"name":"Stale"}}));
    assert!(!shows(&rt, "Stale"));
    assert!(rx.try_recv().is_err());
    rt.click("workspace-page-close");
    rt.frame(0.2);
    assert_eq!(
        element(&rt, "composer-t").text.as_deref(),
        Some("Still writing")
    );
}

#[test]
fn setup_only_auto_opens_for_an_unconfigured_space_before_navigation() {
    for (completed, navigate) in [(true, false), (false, true), (false, false)] {
        let (mut rt, rx) = live_runtime();
        receive(
            &mut rt,
            chunk(
                "1",
                json!({"kind":"snapshot","rows":[],"projects":[],"olderSettled":[]}),
            ),
        );
        for frame in rx.try_iter().collect::<Vec<_>>() {
            match frame["params"]["id"].as_str() {
                Some("projects.list") => reply(&mut rt, &frame, json!({"projects":[]})),
                Some("settings.changes") => deliver(
                    &mut rt,
                    frame["id"].as_str().unwrap(),
                    json!({"_tag":"Snapshot","settings":[]}),
                ),
                _ => {}
            }
        }
        let check = rx
            .try_iter()
            .find(|r| r["params"]["id"] == "extensions.setupStatus")
            .expect("check the initial empty space once");
        if navigate {
            rt.click("new-thread");
            rt.frame(0.2);
        }
        reply(&mut rt, &check, json!({"completed":completed}));
        assert_eq!(rt.find("page-setup").is_some(), !completed && !navigate);
        if !completed && !navigate {
            press(&mut rt, rune::Key::Escape);
            rt.frame(0.2);
        }
        assert!(
            rt.find("composer-new").is_some(),
            "a fresh space must open an editable No project draft"
        );
    }
}

#[test]
fn spaces_rename_by_name_only_and_remove_only_stopped_secondary_spaces_after_confirmation() {
    let (mut rt, rx) = live_header();
    open_spaces(
        &mut rt,
        &rx,
        json!([
            {"current":true,"id":"default","name":"Personal","description":"","running":true,"path":"/sandbox/spaces/default"},
            {"current":false,"id":"lab","name":"Lab","description":"Experiments","running":false,"path":"/sandbox/spaces/lab"},
            {"current":false,"id":"live","name":"Live","description":"","running":true,"path":"/sandbox/spaces/live"},
            {"current":false,"id":"old","name":"Old","description":"","running":false,"path":"/sandbox/spaces/old"}
        ]),
    );
    assert!(shows(&rt, "Stopped"));
    assert!(!mentions(&rt, "Experiments"));
    assert!(!mentions(&rt, "lab"));
    assert!(rt.find("space-remove-lab").is_some());
    assert!(rt.find("space-remove-default").is_none());
    assert!(rt.find("space-remove-live").is_none());

    rt.click("space-edit-lab");
    rt.frame(0.2);
    assert!(rt.find("space-description").is_none());
    assert!(rt.find("space-id").is_none());
    assert!(!mentions(&rt, "Experiments"));
    rt.click("space-name");
    rt.paste(" two");
    rt.click("space-save");
    rt.frame(0.2);
    let update = next_page_rpc(&rx, "spaces.update");
    assert_eq!(
        update["params"]["input"],
        json!({"id":"lab","name":"Lab two"})
    );
    reply(
        &mut rt,
        &update,
        json!({"space":{"current":false,"id":"lab","name":"Lab two","description":"Experiments","running":false,"path":"/sandbox/spaces/lab"}}),
    );
    let _ = next_page_rpc(&rx, "spaces.list");
    assert!(shows(&rt, "Lab two"));
    assert!(!mentions(&rt, "Experiments"));

    rt.click("space-remove-lab");
    rt.frame(0.2);
    assert!(rt.find("space-removal").is_some());
    assert!(rx.try_recv().is_err(), "removal waits for confirmation");
    rt.click("space-removal-cancel");
    rt.frame(0.2);
    assert!(rt.find("space-removal").is_none());
    assert!(rx.try_recv().is_err());

    rt.click("space-remove-lab");
    rt.frame(0.2);
    rt.click("space-removal-confirm");
    rt.frame(0.2);
    let refused = next_page_rpc(&rx, "spaces.remove");
    assert_eq!(refused["params"]["input"], json!({"id":"lab"}));
    fail_page_rpc(&mut rt, &refused, "Space \"lab\" has a running kernel.");
    rt.frame(0.2);
    assert!(rt.find("space-removal").is_none());
    assert!(shows(&rt, "Space \"lab\" has a running kernel."));
    let recheck = next_page_rpc(&rx, "spaces.list");
    reply(
        &mut rt,
        &recheck,
        json!({"current":"default","spaces":[
            {"current":true,"id":"default","name":"Personal","description":"","running":true,"path":"/sandbox/spaces/default"},
            {"current":false,"id":"lab","name":"Lab two","description":"","running":false,"path":"/sandbox/spaces/lab"},
            {"current":false,"id":"live","name":"Live","description":"","running":true,"path":"/sandbox/spaces/live"},
            {"current":false,"id":"old","name":"Old","description":"","running":false,"path":"/sandbox/spaces/old"}
        ]}),
    );
    assert!(shows(&rt, "Space \"lab\" has a running kernel."));
    assert!(shows(&rt, "Lab two"));

    rt.click("space-remove-old");
    rt.frame(0.2);
    rt.click("space-removal-confirm");
    rt.frame(0.2);
    let removed = next_page_rpc(&rx, "spaces.remove");
    assert_eq!(removed["params"]["input"], json!({"id":"old"}));
    reply(&mut rt, &removed, json!({"removed":true}));
    rt.frame(0.2);
    assert!(!shows(&rt, "Old"));
    assert!(rt.find("space-error").is_none());
    let _ = next_page_rpc(&rx, "spaces.list");

    rt.click("space-remove-lab");
    rt.frame(0.2);
    rt.click("space-removal-confirm");
    rt.frame(0.2);
    let lost = next_page_rpc(&rx, "spaces.remove");
    offline(&mut rt);
    assert!(rt.find("space-removal").is_none());
    assert!(rt.find("space-error").is_some());
    reply(&mut rt, &lost, json!({"removed":true}));
    assert!(shows(&rt, "Lab two"));
}
