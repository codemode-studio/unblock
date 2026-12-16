#[test]
fn spaces_preserve_edits_and_keep_the_current_window_on_the_original_thread() {
    let (mut rt, rx) = live_header();
    rt.click("composer-t");
    rt.paste("Still writing");
    workspace_action(&mut rt, "open-spaces");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "spaces.list");
    let settings = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    reply(&mut rt, &ui, json!({"pages":[],"sections":[]}));
    let machine = next_page_rpc(&rx, "machines.status");
    let links = next_page_rpc(&rx, "machines.links");
    reply(&mut rt, &settings, json!([]));
    reply(&mut rt, &machine, json!({"name":"Studio"}));
    reply(&mut rt, &links, json!({"links":[]}));
    let spaces = json!({"current":"default","spaces":[
        {"current":true,"id":"default","name":"Personal","running":true,"path":"/sandbox/spaces/default"},
        {"current":false,"id":"lab","name":"Lab","running":false,"path":"/sandbox/spaces/lab"}
    ]});
    reply(&mut rt, &list, spaces.clone());
    assert_eq!(rect(&rt, "space-row-0")[3], 54.);
    assert!(rt.find("space-start-1").is_some());
    rt.click("space-create");
    rt.frame(0.2);
    rt.click("space-name");
    rt.paste("Design lab");
    rt.click("space-save");
    rt.frame(0.2);
    let create = next_page_rpc(&rx, "spaces.create");
    assert_eq!(
        create["params"]["input"],
        json!({"id":"design-lab","name":"Design lab"})
    );
    fail_page_rpc(&mut rt, &create, "Permission denied");
    assert_eq!(
        element(&rt, "space-name").text.as_deref(),
        Some("Design lab")
    );
    assert!(rt.find("space-error").is_some());
    rt.click("space-cancel");
    rt.frame(0.2);
    rt.click("space-rename-1");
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
