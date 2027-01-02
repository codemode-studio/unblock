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
    assert_eq!(rect(&rt, "space-row-0")[3], 46.);
    rt.click("space-create");
    rt.frame(0.2);
    assert_eq!(element(&rt, "space-editor").role, "dialog");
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
    setup_click(&mut rt, "space-row-1");
    assert!(
        rx.try_recv().is_err(),
        "opening a stopped space's page must not start it"
    );
    assert_eq!(
        element(&rt, "space-start").label.as_deref(),
        Some("Copy start command")
    );
    rt.click("space-name");
    assert!(rt.find("space-name-save").is_none());
    rt.paste(" two");
    rt.frame(0.2);
    setup_click(&mut rt, "space-name-save");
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
    assert!(!mentions(&rt, "Experiments"));
    for index in [0, 2] {
        setup_click(&mut rt, &format!("space-row-{index}"));
        if let Some(stream) = rx
            .try_iter()
            .find(|call| call["params"]["id"] == "settings.changes")
        {
            deliver(
                &mut rt,
                stream["id"].as_str().unwrap(),
                json!({"_tag":"Snapshot","settings":[],"pages":[],"sections":[]}),
            );
            rt.frame(0.2);
        }
        if index == 0 {
            assert!(rt.find("space-remove").is_none());
        } else {
            assert!(!element(&rt, "space-remove").focusable);
        }
        setup_click(&mut rt, "spaces-back");
        while rx.try_recv().is_ok() {}
    }

    setup_click(&mut rt, "space-row-1");
    assert!(!mentions(&rt, "Experiments"));
    rt.click("space-name");
    rt.paste(" two");
    rt.frame(0.2);
    setup_click(&mut rt, "space-name-save");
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

    rt.click("space-remove");
    rt.frame(0.2);
    assert!(rt.find("space-removal").is_some());
    assert!(rx.try_recv().is_err(), "removal waits for confirmation");
    rt.click("space-removal-cancel");
    rt.frame(0.2);
    assert!(rt.find("space-removal").is_none());
    assert!(rx.try_recv().is_err());

    rt.click("space-remove");
    rt.frame(0.2);
    rt.click("space-removal-confirm");
    rt.frame(0.2);
    let refused = next_page_rpc(&rx, "spaces.remove");
    assert_eq!(refused["params"]["input"], json!({"id":"lab"}));
    fail_page_rpc(&mut rt, &refused, "Space \"lab\" has a running kernel.");
    rt.frame(0.2);
    assert!(rt.find("space-removal").is_some());
    assert!(!element(&rt, "space-removal-confirm").focusable);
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
    rt.click("space-removal-cancel");
    rt.frame(0.2);
    assert!(shows(&rt, "Lab two"));

    setup_click(&mut rt, "spaces-back");
    while rx.try_recv().is_ok() {}
    setup_click(&mut rt, "space-row-3");
    rt.click("space-remove");
    rt.frame(0.2);
    rt.click("space-removal-confirm");
    rt.frame(0.2);
    let removed = next_page_rpc(&rx, "spaces.remove");
    assert_eq!(removed["params"]["input"], json!({"id":"old"}));
    reply(&mut rt, &removed, json!({"removed":true}));
    rt.frame(0.2);
    assert!(!shows(&rt, "Old"));
    assert!(rt.find("space-error").is_none());
    assert!(
        rt.find("space-row-1").is_some(),
        "deleting returns to the list"
    );
    while rx.try_recv().is_ok() {}
    setup_click(&mut rt, "space-row-1");

    rt.click("space-remove");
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

#[test]
fn switching_to_an_invalid_space_keeps_the_thread_and_draft() {
    let (mut rt, rx) = live_header();
    let spaces = json!([
        {"current":false,"id":"lab","name":"Lab","running":true,"path":"/other/spaces/lab"},
        {"current":true,"id":"default","name":"Personal","running":true,"path":"/sandbox/spaces/default"}
    ]);
    rt.click("composer-t");
    rt.paste("Keep this draft");
    open_spaces(&mut rt, &rx, spaces.clone());
    rt.click("workspace-page-close");
    rt.frame(0.2);
    let [x, y, w, h] = rect(&rt, "spaces");
    rt.pointer_move(x + w / 2., y + h / 2.);
    rt.frame(0.);
    rt.frame(0.4);
    assert_eq!(rt.help_tooltip().map(|(text, _)| text), Some("Personal"));
    rt.click("spaces");
    rt.frame(0.2);
    assert!(shows(&rt, "Switch space"));
    rt.click("space-0");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "spaces.list");
    reply(&mut rt, &list, json!({"current":"default","spaces":spaces}));
    assert!(rt.find("space-error").is_some());
    rt.click("workspace-page-close");
    rt.frame(0.2);
    assert_eq!(
        element(&rt, "composer-t").text.as_deref(),
        Some("Keep this draft")
    );
}

#[test]
fn settings_spaces_preserves_explicit_open_in_new_window_action() {
    let (mut rt, rx) = live_header();
    rt.click("composer-t");
    rt.paste("Stay in this window");
    let spaces = json!([
        {"current": true, "id": "default", "name": "Personal", "running": true, "path": "/sandbox/spaces/default"},
        {"current": false, "id": "lab", "name": "Lab", "running": true, "path": "/sandbox/spaces/lab"}
    ]);
    open_spaces(&mut rt, &rx, spaces.clone());
    setup_click(&mut rt, "space-row-1");
    while rx.try_recv().is_ok() {}
    assert!(shows(&rt, "Open in new window"));
    rt.click("space-launch");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "spaces.list");
    let mut result = Data::Nil;
    rt.update(|w, _| {
        result = w
            .shell
            .script
            .query(
                "receive",
                [Data::from_json(&json!({
                    "id": list["id"],
                    "result": {"current": "default", "spaces": spaces}
                }))],
            )
            .unwrap();
    });
    assert_eq!(result.get("openSpace").get("id").as_str(), Some("lab"));
    assert_eq!(
        result.get("openSpace").get("current").as_str(),
        Some("default")
    );
    assert!(
        matches!(result.get("switchSpace"), Data::Nil),
        "Settings Open in new window must emit openSpace, not switchSpace"
    );
    rt.click("workspace-page-close");
    rt.frame(0.2);
    assert_eq!(
        element(&rt, "composer-t").text.as_deref(),
        Some("Stay in this window")
    );
}

#[test]
fn a_running_space_edits_its_own_settings_and_shows_what_its_projects_override() {
    let (mut rt, rx) = live_header();
    open_spaces(
        &mut rt,
        &rx,
        json!([
            {"current":true,"id":"default","name":"Personal","running":true,"path":"/sandbox/spaces/default"},
            {"current":false,"id":"work","name":"Work","running":true,"path":"/sandbox/spaces/work"}
        ]),
    );
    while rx.try_recv().is_ok() {}
    setup_click(&mut rt, "space-row-1");
    let stream = rx.try_recv().expect("follow the space's settings");
    assert_eq!(stream["params"]["id"], "settings.changes");
    assert!(rt.find("setting-row-source-control.mergeMethod").is_none());
    let scoped = json!(["user", "space"]);
    deliver(
        &mut rt,
        stream["id"].as_str().unwrap(),
        json!({
            "_tag":"Snapshot",
            "pages":[
                {"id":"source-control","title":"Source control","order":200},
                {"id":"projects","title":"Projects","view":"projects.settings","order":50}
            ],
            "sections":[],
            "settings":[
                {"id":"source-control.mergeMethod","title":"Preferred","layer":"user","value":"rebase","default":null,
                 "ui":{"page":"source-control","hidden":true,"scopes":scoped}},
                {"id":"source-control.projectAccounts","title":"Accounts","layer":"space",
                 "value":{"github.com/donnes/vorea":"donnes-personal"},"default":{},
                 "ui":{"page":"source-control","hidden":true,"scopes":scoped}},
                {"id":"browser.agentProjects","title":"Browser","layer":"user","value":{"u":false},"default":{},
                 "ui":{"page":"browser","hidden":true,"scopes":["user"]}}
            ]
        }),
    );
    rt.frame(0.2);
    let calls: Vec<_> = rx.try_iter().collect();
    let projects = calls
        .iter()
        .find(|call| call["params"]["id"] == "projects.list")
        .expect("read the space's projects");
    assert_eq!(projects["space"], stream["id"]);
    reply(
        &mut rt,
        projects,
        json!({"projects":[
            {"id":"u","title":"unblock","workspaceRoot":"/work/unblock","repositoryIdentity":{"canonicalKey":"github.com/donnes/unblock"}},
            {"id":"v","title":"vorea","workspaceRoot":"/work/vorea","repositoryIdentity":{"canonicalKey":"github.com/donnes/vorea"}}
        ]}),
    );

    assert!(
        rt.find("setting-reset-source-control.mergeMethod")
            .is_none(),
        "an inherited value has nothing to reset"
    );
    setup_click(&mut rt, "setting-select-source-control.mergeMethod");
    setup_click(
        &mut rt,
        "setting-select-source-control.mergeMethod-option-squash",
    );
    let write = next_page_rpc(&rx, "settings.set");
    assert_eq!(write["space"], stream["id"]);
    assert_eq!(
        write["params"]["input"],
        json!({"id":"source-control.mergeMethod","layer":"space","value":"squash"})
    );
    reply(
        &mut rt,
        &write,
        json!({"id":"source-control.mergeMethod","title":"Preferred","layer":"space","value":"squash","default":null,
               "ui":{"page":"source-control","hidden":true,"scopes":["user","space"]}}),
    );
    assert!(
        rt.find("setting-reset-source-control.mergeMethod")
            .is_some()
    );

    setup_click(&mut rt, "space-tabs-projects");
    assert_eq!(
        element(&rt, "space-project-overrides-0").text.as_deref(),
        Some("Browser access")
    );
    assert_eq!(
        element(&rt, "space-project-overrides-1").text.as_deref(),
        Some("GitHub account")
    );
    setup_click(&mut rt, "space-project-1");
    let calls: Vec<_> = rx.try_iter().collect();
    let opened = calls
        .iter()
        .find(|call| call["params"]["id"] == "projects.get")
        .expect("open the project");
    assert_eq!(opened["params"]["input"], json!({"projectId":"v"}));
    assert_eq!(opened["space"], stream["id"]);
    setup_click(&mut rt, "settings-nav-back");
    assert_eq!(element(&rt, "space-title").text.as_deref(), Some("Work"));
    assert!(rt.find("space-project-0").is_none() && rt.find("space-remove").is_none());
}

#[test]
fn a_space_that_stops_elsewhere_can_be_deleted_and_opens_without_starting() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let spaces = |running: bool| {
        json!([
            {"current":true,"id":"default","name":"Personal","running":true,"path":"/sandbox/spaces/default"},
            {"current":false,"id":"work","name":"Work","running":running,"path":"/sandbox/spaces/work"}
        ])
    };
    let next = |found: &dyn Fn(&Value) -> bool| rx.try_iter().find(|call| found(call)).unwrap();
    let preferences = next(&|call| call["params"]["id"] == "settings.changes");
    deliver(
        &mut rt,
        preferences["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[]}),
    );
    let list = next(&|call| call["params"]["id"] == "spaces.list");
    let watch = next(&|call| call["method"] == "extension.watch");
    reply(&mut rt, &list, json!({"spaces":spaces(true)}));
    receive(
        &mut rt,
        Data::from_json(&json!({"id":watch["id"],"chunk":true,"result":[
            {"_tag":"Snapshot","extensions":[{"id":"spaces","generation":1,"state":"active"}]}
        ]})),
    );
    rt.frame(0.2);
    let changes = next(&|call| call["params"]["id"] == "spaces.all");
    workspace_action(&mut rt, "open-spaces");
    rt.frame(0.2);
    while rx.try_recv().is_ok() {}
    deliver(
        &mut rt,
        changes["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","documents":spaces(false)}),
    );
    rt.frame(0.2);
    setup_click(&mut rt, "space-row-1");
    assert!(
        rx.try_iter()
            .all(|call| call["params"]["id"] != "settings.changes"),
        "a space that stopped must not start again"
    );
    assert!(element(&rt, "space-remove").focusable);
}
