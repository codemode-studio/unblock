fn setup_click(rt: &mut Runtime<Window>, key: &str) {
    assert!(rt.find(key).is_some(), "missing {key}");
    rt.click(key);
    rt.frame(0.2);
}

fn setup_catalog() -> Value {
    json!([
        {"id":"scripted","name":"Scripted","driver":"scripted","available":true},
        {"id":"opencode","name":"OpenCode","driver":"acpRegistry","available":false,"installed":true,"models":[]},
        {"id":"codex","name":"Codex","driver":"codex","version":"1.2.3","available":true,
         "auth":{"status":"authenticated","email":"private@example.test"},
         "models":[{"slug":"mini","name":"Mini"},{"slug":"large","name":"Large","capabilities":{"optionDescriptors":[
             {"id":"effort","type":"select","label":"Effort","options":[{"id":"low","label":"Low"},{"id":"high","label":"High"}]},
             {"id":"fastMode","type":"boolean","label":"Fast"}
         ]}}]},
        {"id":"claudeAgent","name":"Claude Code","driver":"claudeAgent","available":false,
         "installed":true,"auth":{"status":"unauthenticated"},"models":[]}
    ])
}

#[test]
fn setup_only_advances_after_saves_and_only_offers_optional_extensions() {
    let (mut rt, rx) = live_header();
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    workspace_action(&mut rt, "open-setup");
    rt.frame(0.2);
    let space = next_page_rpc(&rx, "spaces.current");
    let machine = next_page_rpc(&rx, "machines.status");
    reply(
        &mut rt,
        &space,
        json!({"space":{"id":"default","name":"Lab"}}),
    );
    reply(&mut rt, &machine, json!({"name":"Studio"}));
    assert!(
        shows(&rt, "Studio"),
        "Setup should display the local machine name plainly per Paper"
    );
    assert_eq!(rect(&rt, "page-setup")[2], 712.);
    assert!(rect(&rt, "page-setup")[3] >= 384.);
    assert_eq!(rect(&rt, "setup-steps")[2], 176.);
    rt.click("setup-space-name");
    rt.paste(" two");
    setup_click(&mut rt, "setup-continue");
    let rename = next_page_rpc(&rx, "spaces.update");
    let name = element(&rt, "setup-space-name").text.unwrap();
    assert_eq!(
        rename["params"]["input"],
        json!({"id":"default","name":name})
    );
    fail_page_rpc(&mut rt, &rename, "Refused");
    assert_eq!(element(&rt, "setup-space-name").text.as_ref(), Some(&name));
    assert!(rx.try_recv().is_err());
    setup_click(&mut rt, "setup-continue");
    let retry = next_page_rpc(&rx, "spaces.update");
    reply(
        &mut rt,
        &retry,
        json!({"space":{"id":"default","name":name}}),
    );
    let sources_req = next_page_rpc(&rx, "import.sources");
    reply(
        &mut rt,
        &sources_req,
        json!({"sources":[
            {"id":"t3code","title":"T3 Code","description":"Reads projects, threads and schedules from T3 Code."},
            {"id":"claude-code","title":"Claude Code","description":"Reads Claude Code sessions."}
        ]}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "import.syncs"),
        json!({"syncs":[]}),
    );
    assert!(rt.find("setup-import-preview-t3code").is_some());
    setup_click(&mut rt, "setup-import-preview-claude-code");
    let missing_preview = next_page_rpc(&rx, "import.preview");
    fail_page_rpc(
        &mut rt,
        &missing_preview,
        r#"[{"_tag":"Fail","error":{"_tag":"CommandFailed","id":"import.preview","reason":"No Claude Code sessions folder found at /tmp/claude/projects. Pass from with the path to ~/.claude or ~/.claude/projects."}}]"#,
    );
    assert!(
        !shows(&rt, "CommandFailed") && !shows(&rt, "Pass from"),
        "Import errors must unwrap Effect failure envelopes gracefully"
    );
    assert!(shows(
        &rt,
        "No Claude Code sessions folder found at /tmp/claude/projects."
    ));
    assert!(rt.find("setup-import-from-claude-code").is_some());
    rt.click("setup-import-from-claude-code");
    rt.paste("/custom/claude");
    setup_click(&mut rt, "setup-import-preview-claude-code");
    let retry_preview = next_page_rpc(&rx, "import.preview");
    assert_eq!(
        retry_preview["params"]["input"],
        json!({"source":"claude-code","from":"/custom/claude"})
    );
    reply(
        &mut rt,
        &retry_preview,
        json!({"source":"claude-code","preview":{
            "from":"/custom/claude",
            "projects":[],
            "threads":[],
            "schedules":[],
            "warnings":[]
        }}),
    );
    setup_click(&mut rt, "setup-import-preview-t3code");
    let preview_req = next_page_rpc(&rx, "import.preview");
    assert_eq!(preview_req["params"]["input"], json!({"source":"t3code"}));
    reply(
        &mut rt,
        &preview_req,
        json!({"source":"t3code","preview":{
            "from":"/tmp/t3code/statev2.sqlite",
            "projects":[{"sourceId":"p1","title":"Demo","folder":"/tmp/demo","pinned":false,"exists":true}],
            "threads":[],
            "schedules":[],
            "warnings":[]
        }}),
    );
    assert!(rt.find("setup-import-run-t3code").is_some());
    assert!(shows(&rt, "1 project"));
    setup_click(&mut rt, "setup-import-run-t3code");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "import.run"),
        json!({"source":"t3code","from":"/tmp/t3code/statev2.sqlite",
               "projects":{"imported":1,"existing":0,"skipped":0},
               "threads":{"imported":0,"existing":0,"skipped":0},
               "schedules":{"imported":0,"existing":0,"skipped":0},
               "messagesAppended":0,"threadIds":[],"automationIds":[],"warnings":[]}),
    );
    setup_click(&mut rt, "setup-import-sync-t3code");
    let sync_req = next_page_rpc(&rx, "import.keepSyncing");
    assert_eq!(
        sync_req["params"]["input"],
        json!({"source":"t3code","enabled":true})
    );
    reply(&mut rt, &sync_req, json!({"syncing":true}));
    assert!(shows(&rt, "Stop Syncing"));
    setup_click(&mut rt, "setup-continue");
    no_loading_text(&rt, "setup provider read");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    assert!(
        rect(&rt, "setup-provider-codex")[1] < rect(&rt, "setup-provider-opencode")[1],
        "ready providers with models belong above ACP Registry entries"
    );
    assert!(
        (rect(&rt, "setup-provider-codex")[2] - rect(&rt, "setup-provider-claudeAgent")[2]).abs()
            <= 1.,
        "provider cards in the two-column grid must keep equal column widths: codex={:?} claude={:?}",
        rect(&rt, "setup-provider-codex"),
        rect(&rt, "setup-provider-claudeAgent")
    );
    assert!(
        rt.find("setup-acp-search").is_some(),
        "ACP Registry search bar must be visible immediately during provider setup"
    );
    assert!(
        !shows(&rt, "You can switch providers in a thread."),
        "Provider step must show status inside grid cards rather than bottom hint text"
    );
    assert!(shows(&rt, "Signed in"));
    assert!(shows(&rt, "Sign in required"));
    let modal_box = rect(&rt, "page-setup");
    let acp_row = rect(&rt, "setup-provider-opencode");
    assert!(
        acp_row[1] + acp_row[3] < modal_box[1] + modal_box[3],
        "ACP row must not be cropped by Setup modal: modal={modal_box:?} row={acp_row:?}"
    );
    assert!(rt.find("setup-provider-scripted").is_none());
    setup_click(&mut rt, "setup-continue");
    assert!(
        element(&rt, "setting-model")
            .label
            .is_some_and(|l| l.contains("Codex, Mini")),
        "Setup should preselect Codex's first model"
    );
    setup_click(&mut rt, "setup-back");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    setup_click(&mut rt, "setup-connect-claudeAgent");
    setup_click(&mut rt, "provider-copy-command");
    assert_eq!(clipboard.content().unwrap().text(), "claude auth login");
    setup_click(&mut rt, "setup-connect-claudeAgent");
    let refresh = next_page_rpc(&rx, "agent-claude.refresh");
    reply(&mut rt, &refresh, setup_catalog()[3].clone());
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    assert!(shows(&rt, "Sign-in incomplete. Finish in the terminal."));
    setup_click(&mut rt, "setup-continue");
    setup_click(&mut rt, "setting-model");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    setup_click(&mut rt, "model-large");
    let save = next_page_rpc(&rx, "settings.set");
    let value = &save["params"]["input"]["value"];
    assert_eq!(save["params"]["input"]["id"], "threads.defaultModel");
    assert_eq!(value["instanceId"], "codex");
    assert_eq!(value["model"], "large");
    assert!(!element(&rt, "setup-continue").focusable);
    reply(
        &mut rt,
        &save,
        json!({"id":"threads.defaultModel","value":value}),
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(rt.find("page-setup").is_some());
    setup_click(&mut rt, "setup-continue");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "extensions.list"),
        json!([
            {"id":"github","enabled":false,"canDisable":true},
            {"id":"inbox","enabled":true,"canDisable":false}
        ]),
    );
    assert!(rt.find("setup-extension-inbox").is_none());
    setup_click(&mut rt, "setup-extension-github");
    let toggle = next_page_rpc(&rx, "extensions.setEnabled");
    assert_eq!(
        toggle["params"]["input"],
        json!({"id":"github","enabled":true})
    );
    assert!(!element(&rt, "setup-continue").focusable);
    reply(
        &mut rt,
        &toggle,
        json!({"id":"github","enabled":true,"canDisable":true}),
    );
    setup_click(&mut rt, "setup-copy-prompt");
    assert_eq!(
        clipboard.content().unwrap().text(),
        element(&rt, "setup-prompt").text.unwrap()
    );
    assert!(rx.try_recv().is_err());
    setup_click(&mut rt, "setup-continue");
    assert!(rt.find("page-setup").is_none());
    let complete = next_page_rpc(&rx, "extensions.completeSetup");
    reply(&mut rt, &complete, json!({"completed":true}));
    workspace_action(&mut rt, "open-setup");
    rt.frame(0.2);
    setup_click(&mut rt, "setup-back");
    assert!(rt.find("page-setup").is_none());
    assert!(
        rx.try_recv().is_err(),
        "cancel must not mark setup complete"
    );
}

fn open_setup_providers(catalog: Value) -> (Runtime<Window>, Receiver<Value>) {
    advance_to_providers(live_header(), catalog)
}

fn advance_to_providers(
    (mut rt, rx): (Runtime<Window>, Receiver<Value>),
    catalog: Value,
) -> (Runtime<Window>, Receiver<Value>) {
    workspace_action(&mut rt, "open-setup");
    rt.frame(0.2);
    let space = next_page_rpc(&rx, "spaces.current");
    let machine = next_page_rpc(&rx, "machines.status");
    reply(
        &mut rt,
        &space,
        json!({"space":{"id":"default","name":"Lab"}}),
    );
    reply(&mut rt, &machine, json!({"name":"Studio"}));
    setup_click(&mut rt, "setup-continue");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "import.sources"),
        json!({"sources":[]}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "import.syncs"),
        json!({"syncs":[]}),
    );
    setup_click(&mut rt, "setup-continue");
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), catalog);
    (rt, rx)
}

#[test]
fn setup_keeps_model_choices_in_the_space_that_overrode_them() {
    let (mut rt, rx) = live_runtime();
    let _stream = connect_thread(&mut rt, &rx);
    reply(
        &mut rt,
        &next_page_rpc(&rx, "bots.list"),
        json!({"bots":[]}),
    );
    let prefs = rx.try_recv().unwrap();
    assert_eq!(prefs["params"]["id"], "settings.changes");
    answer_projects(&mut rt, &rx);
    deliver(
        &mut rt,
        prefs["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[
            {"id":"threads.defaultModel","value":null,"layer":"space"},
            {"id":"threads.fallbackModel","value":null,"layer":"space"}
        ]}),
    );
    while rx.try_recv().is_ok() {}
    let catalog = json!([setup_catalog()[2]]);
    let (mut rt, rx) = advance_to_providers((rt, rx), catalog.clone());
    setup_click(&mut rt, "setup-continue");
    setup_click(&mut rt, "setting-fallback-model");
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), catalog);
    setup_click(&mut rt, "model-large");
    let fallback = next_page_rpc(&rx, "settings.set");
    let input = &fallback["params"]["input"];
    assert_eq!(input["id"], "threads.fallbackModel");
    assert_eq!(input["layer"], "space");
    reply(&mut rt, &fallback, input.clone());
    if rt.find("model-menu").is_some() {
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.2);
    }
    setup_click(&mut rt, "setup-continue");
    let suggested = next_page_rpc(&rx, "settings.set");
    let input = &suggested["params"]["input"];
    assert_eq!(input["id"], "threads.defaultModel");
    assert_eq!(input["layer"], "space");
    assert_eq!(input["value"]["instanceId"], "codex");
}

fn signed_in(id: &str, name: &str, driver: &str, slug: &str) -> Value {
    json!({"id":id,"name":name,"driver":driver,"available":true,"installed":true,
           "auth":{"status":"authenticated"},"textGeneration":true,"textFromCode":driver == "claudeAgent",
           "models":[{"slug":slug,"name":slug}]})
}

#[test]
fn setup_connects_several_providers_and_selects_none() {
    let antigravity_signed_out = json!({"id":"antigravity","name":"Antigravity","driver":"antigravity",
        "installed":true,"available":false,"auth":{"status":"unauthenticated"},"canAuthenticate":true,
        "authMethods":[{"id":"oauth-personal","name":"Google account","type":"agent"}],"models":[]});
    let claude_signed_out = setup_catalog()[3].clone();
    let codex_missing = json!({"id":"codex","name":"Codex","driver":"codex","installed":false,
        "available":false,"models":[]});
    let (mut rt, rx) = open_setup_providers(json!([
        antigravity_signed_out,
        claude_signed_out,
        codex_missing
    ]));
    assert!(shows(&rt, "Connect your providers"));
    assert!(
        rt.find("setup-manage-providers").is_none(),
        "the settings gear beside the provider list is gone"
    );
    assert!(shows(&rt, "Not installed"));
    assert_eq!(
        element(&rt, "setup-connect-codex").label.as_deref(),
        Some("Refresh")
    );
    assert!(
        !element(&rt, "setup-continue").focusable,
        "Continue waits for a usable provider"
    );

    setup_click(&mut rt, "setup-connect-antigravity");
    let sub = rx.try_recv().expect("threads.providerAuth subscribe");
    assert_eq!(sub["params"]["id"], "threads.providerAuth");
    let start = next_page_rpc(&rx, "threads.providerAuthStart");
    assert_eq!(start["params"]["input"]["instanceId"], "antigravity");
    reply(
        &mut rt,
        &start,
        json!({"instanceId":"antigravity","phase":"succeeded","message":"Signed in.","interaction":null}),
    );
    let antigravity = signed_in("antigravity", "Antigravity", "antigravity", "gemini");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        json!([antigravity, setup_catalog()[3], codex_missing]),
    );
    assert!(rt.find("setup-connect-antigravity").is_none());
    assert!(element(&rt, "setup-continue").focusable);

    setup_click(&mut rt, "setup-connect-claudeAgent");
    assert_eq!(
        rx.try_recv().expect("end the Antigravity sign-in stream")["method"],
        "@effect/rpc/Interrupt"
    );
    assert!(rt.find("provider-copy-command").is_some());
    assert_eq!(
        element(&rt, "setup-connect-claudeAgent").label.as_deref(),
        Some("Check sign-in")
    );
    setup_click(&mut rt, "setup-connect-claudeAgent");
    let probe = next_page_rpc(&rx, "agent-claude.refresh");
    reply(&mut rt, &probe, json!({}));
    let claude = signed_in("claudeAgent", "Claude Code", "claudeAgent", "sonnet");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        json!([antigravity, claude, codex_missing]),
    );
    assert!(rt.find("setup-connect-claudeAgent").is_none());
    assert!(rt.find("provider-copy-command").is_none());
    for id in ["antigravity", "claudeAgent", "codex"] {
        let card = element(&rt, &format!("setup-provider-{id}"));
        assert!(
            card.border_color.is_none()
                && !rt.elements().iter().any(|e| !e.exiting
                    && e.path.starts_with(&card.path)
                    && (e.role == "radio"
                        || e.item_selected
                        || (e.role == "icon" && e.rect[0] > card.rect[0] + card.rect[2] - 40.))),
            "{id} must not look selected"
        );
    }
}

#[test]
fn setup_model_step_saves_the_default_fallback_and_text_generation_models() {
    let codex = setup_catalog()[2].clone();
    let claude = signed_in("claudeAgent", "Claude Code", "claudeAgent", "sonnet");
    let catalog = json!([codex, claude]);
    let (mut rt, rx) = open_setup_providers(catalog.clone());
    setup_click(&mut rt, "setup-continue");
    let rows = [
        ("provider-default-model-row", "setting-model"),
        ("provider-fallback-model-row", "setting-fallback-model"),
        ("provider-writer-row", "setting-writer"),
    ];
    for (row, trigger) in rows {
        let line = rect(&rt, row);
        let face = rect(&rt, trigger);
        assert_eq!(line[3], 43., "{row} keeps the Providers page row height");
        assert!(
            (face[0] + face[2] - line[0] - line[2]).abs() <= 1.,
            "{trigger} sits at the right of {row}"
        );
    }
    assert!(
        rect(&rt, "provider-new-threads-heading")[1] < rect(&rt, "provider-default-model-row")[1]
    );
    assert!(
        rect(&rt, "provider-text-generation-heading")[1]
            > rect(&rt, "provider-fallback-model-row")[1]
    );
    assert!(rt.find("setup-model-search").is_none());

    for (trigger, pick, id, value) in [
        (
            "setting-fallback-model",
            "model-mini",
            "threads.fallbackModel",
            json!({"instanceId":"codex","model":"mini"}),
        ),
        (
            "setting-writer",
            "model-sonnet",
            "threads.writer",
            json!({"agent":"claudeAgent","model":"sonnet"}),
        ),
        (
            "setting-model",
            "model-large",
            "threads.defaultModel",
            json!({"instanceId":"codex","model":"large"}),
        ),
    ] {
        setup_click(&mut rt, trigger);
        reply(
            &mut rt,
            &next_page_rpc(&rx, "threads.providers"),
            catalog.clone(),
        );
        if trigger == "setting-writer" {
            assert!(
                rt.find("rail-codex").is_none(),
                "the writer offers only agents that write without running commands"
            );
        }
        setup_click(&mut rt, pick);
        let save = next_page_rpc(&rx, "settings.set");
        assert_eq!(save["params"]["input"]["id"], id);
        assert_eq!(save["params"]["input"]["layer"], "user");
        let saved = &save["params"]["input"]["value"];
        for (field, expected) in value.as_object().unwrap() {
            assert_eq!(&saved[field], expected, "{id}.{field}");
        }
        reply(&mut rt, &save, json!({"id":id,"value":saved}));
        if rt.find("model-menu").is_some() {
            press(&mut rt, rune::Key::Escape);
            rt.frame(0.2);
        }
        assert!(rt.find("page-setup").is_some());
    }
    setup_click(&mut rt, "setup-continue");
    next_page_rpc(&rx, "extensions.list");
}

fn open_provider_settings() -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    no_loading_text(&rt, "providers read");
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for (name, value) in [
        (
            "machines.status",
            json!({"machine":"local","name":"Studio"}),
        ),
        (
            "spaces.current",
            json!({"space":{"id":"personal","name":"Personal"}}),
        ),
        ("machines.links", json!({"links":[]})),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, name), value);
    }
    reply(
        &mut rt,
        &list,
        json!([
          {"id":"threads.defaultModel","extensionId":"threads","title":"Default model","value":null,"layer":"default","ui":{"page":"providers","scopes":["user","space"]}},
          {"id":"threads.fallbackModel","extensionId":"threads","title":"Fallback model","value":null,"layer":"default","ui":{"page":"providers","scopes":["user","space"]}},
          {"id":"threads.hiddenModels","extensionId":"threads","value":{"opencode":["base"]},"layer":"user","ui":{"page":"providers","scopes":["user","space"],"hidden":true}},
          {"id":"threads.modelPresets","extensionId":"threads","value":[{"id":"local","instanceId":"scripted","model":"scripted-model"}],"layer":"space","ui":{"page":"providers","scopes":["user","space"],"hidden":true}},
          {"id":"agent-codex.program","extensionId":"agent-codex","title":"Executable","schema":{"type":"string"},"default":"codex","value":"codex","layer":"default","ui":{"page":"providers","mono":true}},
          {"id":"agent-codex.launchArguments","extensionId":"agent-codex","title":"Launch arguments","schema":{"type":"string"},"default":"","value":"","layer":"default","ui":{"page":"providers","mono":true}},
          {"id":"agent-claude.program","extensionId":"agent-claude","title":"Executable","schema":{"type":"string"},"default":"claude","value":"claude","layer":"default","ui":{"page":"providers","scopes":["user","space"],"mono":true}},
          {"id":"agent-claude.instances","extensionId":"agent-claude","value":[{"id":"claudeAgent","name":"Claude Code","home":"~/Work profile","program":"~/bin/claude-dev"}],"layer":"space","ui":{"page":"providers","scopes":["user","space"],"hidden":true}},
        ]),
    );
    reply(&mut rt, &ui, standard_settings_ui());
    assert!(
        rt.find("settings-nav").is_some(),
        "providers should open inside Settings"
    );
    rt.click("settings-filter");
    rt.paste("model");
    rt.frame(0.2);
    assert!(
        rt.find("settings-search-result-threads.fallbackModel")
            .is_some()
    );
    setup_click(&mut rt, "settings-search-result-threads.defaultModel");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    (rt, rx)
}

#[test]
fn provider_accounts_require_a_specific_space() {
    let (mut rt, rx) = open_provider_settings();
    assert!(rt.find("provider-reveal-account").is_some());
    setup_click(&mut rt, "settings-space");
    let _ = next_page_rpc(&rx, "spaces.list");
    setup_click(&mut rt, "settings-machine-defaults");
    let read = next_page_rpc(&rx, "settings.list");
    reply(
        &mut rt,
        &read,
        json!([
            {"id":"agent-codex.program","extensionId":"agent-codex","title":"Executable","schema":{"type":"string"},"default":"codex","value":"codex","layer":"user","ui":{"page":"providers","mono":true}},
            {"id":"agent-codex.instances","extensionId":"agent-codex","title":"Instances","default":[],"value":[{"id":"codex-work","name":"Office","home":"/existing"}],"layer":"user"}
        ]),
    );
    let mut catalog = setup_catalog();
    catalog[2]["canAuthenticate"] = json!(true);
    catalog[2]["canLogout"] = json!(true);
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), catalog);
    assert!(rt.find("setting-input-agent-codex.program").is_some());
    assert!(rt.find("provider-sign-out").is_none());
    assert!(rt.find("provider-reveal-account").is_none());
    setup_click(&mut rt, "provider-claudeAgent");
    assert!(rt.find("provider-copy-command").is_none());
    setup_click(&mut rt, "provider-add");
    assert!(rt.find("add-provider-card-codex").is_some());
    assert!(!shows(&rt, "Signed in") && !shows(&rt, "Sign in required"));
    setup_click(&mut rt, "add-provider-card-codex");
    setup_click(&mut rt, "add-identity-save");
    let save = next_page_rpc(&rx, "settings.set");
    let list = &save["params"]["input"]["value"];
    assert_eq!(list[0]["home"], "/existing");
    assert_eq!(list[1]["id"], "codex-work-2");
}

#[test]
fn provider_launch_changes_hide_the_previous_account_until_rechecked() {
    let (mut rt, rx) = open_provider_settings();
    setup_click(&mut rt, "provider-reveal-account");
    assert!(shows(&rt, "private@example.test"));
    rt.click("setting-input-agent-codex.program");
    rt.paste("-other");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let write = next_page_rpc(&rx, "settings.set");
    reply(
        &mut rt,
        &write,
        json!({
            "id":"agent-codex.program","extensionId":"agent-codex","title":"Executable","schema":{"type":"string"},"default":"codex","value":"codex-other","layer":"space","ui":{"page":"providers","mono":true}
        }),
    );
    assert!(rt.find("provider-reveal-account").is_none());
    let probe = next_page_rpc(&rx, "agent-codex.refresh");
    reply(&mut rt, &probe, json!({}));
    assert!(rt.find("provider-reveal-account").is_none());
    let mut catalog = setup_catalog();
    catalog[2]["auth"]["email"] = json!("other@example.test");
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), catalog);
    assert!(!shows(&rt, "other@example.test"));
    setup_click(&mut rt, "provider-reveal-account");
    assert!(shows(&rt, "other@example.test"));
}

#[test]
fn provider_login_uses_the_selected_spaces_executable_and_account_folder() {
    let (mut rt, rx) = open_provider_settings();
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    setup_click(&mut rt, "provider-claudeAgent");
    setup_click(&mut rt, "provider-copy-command");
    assert_eq!(
        clipboard.content().unwrap().text(),
        r#"CLAUDE_CONFIG_DIR="$HOME"/'Work profile' "$HOME"/bin/claude-dev auth login"#
    );
    rt.click("setting-input-agent-claude.program");
    press(&mut rt, rune::Key::End);
    rt.paste("-new");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let write = next_page_rpc(&rx, "settings.set");
    assert_eq!(write["params"]["input"], json!({
        "id":"agent-claude.instances","layer":"space",
        "value":[{"id":"claudeAgent","name":"Claude Code","home":"~/Work profile","program":"~/bin/claude-dev-new"}]
    }));
}

#[test]
fn provider_login_prefers_space_home_and_program_over_inherited_user_instance() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for (name, value) in [
        (
            "machines.status",
            json!({"machine":"local","name":"Studio"}),
        ),
        (
            "spaces.current",
            json!({"space":{"id":"work","name":"Work"}}),
        ),
        ("machines.links", json!({"links":[]})),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, name), value);
    }
    reply(
        &mut rt,
        &list,
        json!([
          {"id":"agent-claude.program","extensionId":"agent-claude","title":"Executable","schema":{"type":"string"},"default":"claude","value":"~/bin/claude-space","layer":"space","ui":{"page":"providers","scopes":["user","space","machine"],"mono":true}},
          {"id":"agent-claude.home","extensionId":"agent-claude","title":"Config folder","schema":{"type":"string"},"default":"","value":"~/User profile-space","layer":"user","ui":{"page":"providers","scopes":["user","space","machine"],"mono":true}},
          {"id":"agent-claude.instances","extensionId":"agent-claude","value":[{"id":"claudeAgent","name":"Claude Code","home":"~/User profile","program":"~/bin/claude-user"}],"layer":"user","ui":{"page":"providers","scopes":["user","space","machine"],"hidden":true}},
        ]),
    );
    reply(&mut rt, &ui, standard_settings_ui());
    setup_click(&mut rt, "settings-nav-providers");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    setup_click(&mut rt, "provider-claudeAgent");
    setup_click(&mut rt, "provider-copy-command");
    assert_eq!(
        clipboard.content().unwrap().text(),
        r#"CLAUDE_CONFIG_DIR="$HOME"/'User profile' "$HOME"/bin/claude-space auth login"#
    );
    rt.click("setting-input-agent-claude.home");
    press(&mut rt, rune::Key::End);
    rt.paste("-space");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let write = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        write["params"]["input"],
        json!({"id":"agent-claude.home","layer":"space","value":"~/User profile-space"})
    );
    reply(
        &mut rt,
        &write,
        json!({
            "id":"agent-claude.home","extensionId":"agent-claude","title":"Config folder","schema":{"type":"string"},"default":"","value":"~/User profile-space","layer":"space","ui":{"page":"providers","mono":true}
        }),
    );
    reply(&mut rt, &next_page_rpc(&rx, "agent-claude.refresh"), json!({}));
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    setup_click(&mut rt, "provider-claudeAgent");
    setup_click(&mut rt, "provider-copy-command");
    assert_eq!(
        clipboard.content().unwrap().text(),
        r#"CLAUDE_CONFIG_DIR="$HOME"/'User profile-space' "$HOME"/bin/claude-space auth login"#
    );
    setup_click(&mut rt, "provider-add");
    setup_click(&mut rt, "add-provider-card-claudeAgent");
    setup_click(&mut rt, "add-identity-save");
    let add = next_page_rpc(&rx, "settings.set");
    let value = &add["params"]["input"]["value"];
    assert_eq!(value[0], json!({"id":"claudeAgent","name":"Claude Code"}));
    assert_eq!(value[1]["id"], "claude-work");
}

#[test]
fn providers_write_to_the_space_in_the_header_and_revert_to_the_machine_default() {
    let (mut rt, rx) = open_provider_settings();
    let [x, y, _, _] = rect(&rt, "page-settings");
    rt.wheel(x + 500., y + 300., -6000.);
    rt.frame(0.2);
    let id = "threads.defaultModel";
    assert!(shows(&rt, "Personal") && shows(&rt, "Studio"));
    assert!(rt.find("provider-default-model-row-space").is_none());
    assert!(rt.find("provider-reset-model").is_none());
    setup_click(&mut rt, "setting-model");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    setup_click(&mut rt, "model-mini");
    let save = next_page_rpc(&rx, "settings.set");
    let local = json!({"id":id,"layer":"space","value":{"instanceId":"codex","model":"mini"}});
    assert_eq!(save["params"]["input"], local);
    reply(&mut rt, &save, local);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    setup_click(&mut rt, "provider-reset-model");
    let restore = next_page_rpc(&rx, "settings.reset");
    assert_eq!(restore["params"]["input"], json!({"id":id,"layer":"space"}));
    reply(
        &mut rt,
        &restore,
        json!({"id":id,"layer":"user","value":{"instanceId":"codex","model":"large"}}),
    );
    assert!(
        element(&rt, "setting-model")
            .label
            .unwrap()
            .contains("Large")
    );
}

#[test]
fn providers_hide_account_details_again_when_selection_changes_and_use_the_live_model_picker() {
    let (mut rt, rx) = open_provider_settings();
    assert_eq!(rect(&rt, "page-settings"), [212., 98., 1016., 704.]);
    assert!(rt.find("setting-input-agent-codex.program").is_some());
    assert!(
        rt.find("setting-input-agent-codex.launchArguments")
            .is_some()
    );
    assert!(
        rt.find("setting-input-agent-claude.program").is_none(),
        "selected provider pane must not leak other providers' settings"
    );
    assert!(rt.find("setting-row-threads.defaultModel").is_none());
    assert!(rt.find("setting-row-threads.fallbackModel").is_none());
    let panes = rect(&rt, "provider-panes");
    assert!(panes[3] >= 304.);
    assert!(rect(&rt, "provider-new-threads-heading")[1] - panes[1] - panes[3] >= 16.);
    assert_eq!(rect(&rt, "provider-list")[2], 222.);
    // Switching away and back must keep provider catalog cached without blinking empty
    setup_click(&mut rt, "settings-nav-general");
    setup_click(&mut rt, "settings-nav-providers");
    assert!(rt.find("provider-codex").is_some());
    assert!(
        rx.try_recv().is_err(),
        "revisiting Providers should reuse cached catalog"
    );
    assert!(rt.find("provider-model-toggle-mini").is_some());
    assert_eq!(
        element(&rt, "provider-model-toggle-mini").label.as_deref(),
        Some("Hide Mini in picker")
    );
    let (x, y) = rt.find("provider-model-grip-mini").unwrap();
    rt.pointer_down(x, y);
    for step in 1..=5 {
        rt.pointer_move(x, y + step as f32 * 8.);
        rt.frame(0.016);
    }
    rt.pointer_up(x, y + 40.);
    rt.frame(0.3);
    let reorder = next_page_rpc(&rx, "threads.reorderModels");
    assert_eq!(
        reorder["params"]["input"],
        json!({"instanceId":"codex","modelOrder":["large","mini"]})
    );
    assert!(
        rect(&rt, "provider-model-grip-large")[1] < rect(&rt, "provider-model-grip-mini")[1],
        "the dragged order shows before the kernel answers"
    );
    reply(
        &mut rt,
        &reorder,
        json!({"instanceId":"codex","modelOrder":["large","mini"]}),
    );
    setup_click(&mut rt, "provider-model-toggle-mini");
    let hide = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        hide["params"]["input"],
        json!({
            "id": "threads.hiddenModels",
            "layer": "space",
            "value": {"opencode":["base"], "codex": ["mini"]}
        })
    );
    assert_eq!(
        element(&rt, "provider-model-toggle-mini").label.as_deref(),
        Some("Show Mini in picker")
    );
    reply(
        &mut rt,
        &hide,
        json!({"id":"threads.hiddenModels","layer":"space","value":hide["params"]["input"]["value"]}),
    );
    let email = "private@example.test";
    assert!(!shows(&rt, email));
    setup_click(&mut rt, "provider-reveal-account");
    assert!(shows(&rt, email));
    setup_click(&mut rt, "provider-claudeAgent");
    setup_click(&mut rt, "provider-codex");
    assert!(!shows(&rt, email));
    let [x, y, _, _] = rect(&rt, "page-settings");
    rt.wheel(x + 500., y + 300., -6000.);
    rt.frame(0.2);
    assert!(rt.find("provider-preset-local-model").is_some());
    setup_click(&mut rt, "provider-presets-reset");
    let reset_presets = next_page_rpc(&rx, "threads.resetPresets");
    assert_eq!(reset_presets["params"]["input"], json!({"layer":"space"}));
    reply(&mut rt, &reset_presets, json!({"presets":[]}));
    assert!(rt.find("provider-presets-empty").is_some());
    setup_click(&mut rt, "setting-model");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    assert!(rt.find("rail-claudeAgent").is_none());
    setup_click(&mut rt, "model-mini");
    let save = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        save["params"]["input"],
        json!({
            "id":"threads.defaultModel","layer":"space","value":{"instanceId":"codex","model":"mini"}
        })
    );
    reply(
        &mut rt,
        &save,
        json!({"id":"threads.defaultModel","layer":"space","value":{"instanceId":"codex","model":"mini"}}),
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    setup_click(&mut rt, "provider-reset-model");
    let reset = next_page_rpc(&rx, "settings.reset");
    assert_eq!(
        reset["params"]["input"],
        json!({"id":"threads.defaultModel","layer":"space"})
    );
    reply(
        &mut rt,
        &reset,
        json!({"id":"threads.defaultModel","value":null}),
    );
    // Add Provider modal opens with always-visible ACP search and Identity step
    setup_click(&mut rt, "provider-add");
    assert!(rt.find("add-provider-modal").is_some());
    assert!(rt.find("add-provider-cancel").is_none());
    assert!(rt.find("add-provider-acp-search").is_some());
    setup_click(&mut rt, "add-provider-card-claudeAgent");
    assert!(rt.find("add-identity-label").is_some());
    assert!(rt.find("add-identity-id").is_some());
    assert!(rt.find("add-identity-path").is_some());
    setup_click(&mut rt, "add-identity-color-blue");
    setup_click(&mut rt, "add-identity-save");
    let save_instance = next_page_rpc(&rx, "settings.set");
    assert_eq!(save_instance["params"]["input"]["layer"], "space");
    assert_eq!(
        save_instance["params"]["input"]["id"],
        "agent-claude.instances"
    );
    assert_eq!(
        save_instance["params"]["input"]["value"][1]["accentColor"],
        "blue"
    );
    reply(
        &mut rt,
        &save_instance,
        json!({"id":"agent-claude.instances","value":save_instance["params"]["input"]["value"]}),
    );
    let refresh_claude = next_page_rpc(&rx, "agent-claude.refresh");
    reply(&mut rt, &refresh_claude, json!({}));
    let refresh_catalog = next_page_rpc(&rx, "threads.providers");
    reply(&mut rt, &refresh_catalog, setup_catalog());
    assert!(rt.find("add-provider-modal").is_none());
    // Fallback model picker saves and clears threads.fallbackModel
    assert!(rt.find("setting-fallback-model").is_some());
    setup_click(&mut rt, "setting-fallback-model");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    setup_click(&mut rt, "model-mini");
    let save_fb = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        save_fb["params"]["input"],
        json!({
            "id":"threads.fallbackModel","layer":"space","value":{"instanceId":"codex","model":"mini"}
        })
    );
    reply(
        &mut rt,
        &save_fb,
        json!({"id":"threads.fallbackModel","layer":"space","value":{"instanceId":"codex","model":"mini"}}),
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    setup_click(&mut rt, "provider-reset-fallback-model");
    let reset_fb = next_page_rpc(&rx, "settings.reset");
    assert_eq!(
        reset_fb["params"]["input"],
        json!({"id":"threads.fallbackModel","layer":"space"})
    );
    reply(
        &mut rt,
        &reset_fb,
        json!({"id":"threads.fallbackModel","layer":"user","value":{"instanceId":"codex","model":"large"}}),
    );
    setup_click(&mut rt, "setting-fallback-model");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    setup_click(&mut rt, "model-none");
    let no_fallback = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        no_fallback["params"]["input"],
        json!({"id":"threads.fallbackModel","layer":"space","value":null})
    );
    reply(
        &mut rt,
        &no_fallback,
        json!({"id":"threads.fallbackModel","layer":"space","value":null}),
    );
    offline(&mut rt);
    assert!(rx.try_recv().is_err());
}

#[test]
fn fallback_model_strip_activates_when_default_provider_is_out_of_usage() {
    let (mut rt, rx) = live_runtime();
    let _stream = connect_thread(&mut rt, &rx);
    let requests: Vec<_> = rx.try_iter().collect();
    let watch = requests
        .iter()
        .find(|c| c["params"]["id"] == "settings.changes")
        .expect("settings.changes subscription");
    let prefs_id = watch["id"].as_str().unwrap();
    let future = "2099-12-18T01:00:00.000Z";
    let providers = json!([
        {
            "id": "claudeAgent",
            "name": "Claude Code",
            "driver": "claudeAgent",
            "available": true,
            "installed": true,
            "auth": {"status": "authenticated"},
            "models": [{"slug": "claude-opus-5-5", "name": "Opus 5.5"}],
            "usageLimits": {
                "checkedAt": "2026-12-17T20:00:00.000Z",
                "windows": [{"id": "five_hour", "kind": "session", "label": "Session", "usedPercent": 100, "resetsAt": future}]
            }
        },
        {
            "id": "codex",
            "name": "Codex",
            "driver": "codex",
            "available": true,
            "installed": true,
            "auth": {"status": "authenticated"},
            "models": [{"slug": "gpt-6.3-astra", "name": "GPT-6.3 Astra"}],
            "usageLimits": {
                "checkedAt": "2026-12-17T20:00:00.000Z",
                "windows": [{"id": "primary", "kind": "session", "label": "Session", "usedPercent": 10, "resetsAt": future}]
            }
        }
    ]);
    if let Some(list_providers) = requests
        .iter()
        .find(|c| c["params"]["id"] == "threads.providers")
    {
        reply(&mut rt, list_providers, providers.clone());
    }
    if let Some(listing) = requests
        .iter()
        .find(|c| c["params"]["id"] == "projects.list")
    {
        reply(
            &mut rt,
            listing,
            json!({"projects":[{"id":"p","title":"unblock","workspaceRoot":"/repo"}]}),
        );
    }
    deliver(
        &mut rt,
        prefs_id,
        json!({
            "_tag": "Snapshot",
            "settings": [
                {"id": "threads.defaultModel", "value": {"instanceId": "claudeAgent", "model": "claude-opus-5-5"}},
                {"id": "threads.fallbackModel", "value": {"instanceId": "codex", "model": "gpt-6.3-astra"}}
            ]
        }),
    );
    rt.click("new-thread");
    rt.frame(0.25);
    for read in rx.try_iter() {
        if read["params"]["id"] == "threads.providers" {
            reply(&mut rt, &read, providers.clone());
        } else if read["params"]["id"] == "projects.list" {
            reply(
                &mut rt,
                &read,
                json!({"projects":[{"id":"p","title":"unblock","workspaceRoot":"/repo"}]}),
            );
        }
    }
    rt.frame(0.2);
    assert!(
        rt.find("fallback-model-notice").is_some(),
        "fallback model strip should appear when default provider is out of usage"
    );
    assert!(shows(&rt, "Using GPT-6.3 Astra"));
    assert!(rt.find("fallback-use-default").is_some());
    setup_click(&mut rt, "fallback-use-default");
    assert!(
        rt.find("fallback-model-notice").is_none(),
        "switching back to default model hides the fallback strip"
    );

    rt.update(|s, _| {
        s.shell
            .script
            .call(
                "sidebar",
                [chunk(
                    "1",
                    json!({"kind": "row.updated", "row": {
                        "threadId": "t", "projectId": "p", "title": "Live",
                        "section": "active", "orderKey": "a", "updatedAt": "2026-12-17T20:00:00.000Z",
                        "providerInstanceId": "codex", "modelSelection": {"instanceId": "codex", "model": "gpt-6.3-astra"}
                    }}),
                )],
            )
            .unwrap()
    });
    setup_click(&mut rt, "t");
    let _ = rx.try_iter().collect::<Vec<_>>();
    let strip = rect(&rt, "fallback-model-notice");
    let composer = rect(&rt, "composer");
    assert!(
        strip[1] >= composer[1] + composer[3],
        "a live thread on the fallback model shows the strip below its composer"
    );
    assert!(shows(&rt, "Using GPT-6.3 Astra") && rt.find("composer-dock").is_none());
    setup_click(&mut rt, "fallback-use-default");
    let switched = rx
        .try_iter()
        .find(|c| c["params"]["id"] == "threads.setModel")
        .expect("threads.setModel");
    assert_eq!(
        switched["params"]["input"]["modelSelection"],
        json!({"instanceId": "claudeAgent", "model": "claude-opus-5-5"})
    );
    assert!(rt.find("fallback-model-notice").is_none());
}

#[test]
fn provider_oauth_sign_in_and_sign_out_flow_works_in_settings() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for (name, value) in [
        (
            "machines.status",
            json!({"machine":"local","name":"Studio"}),
        ),
        ("spaces.current", json!({"space":{"name":"Personal"}})),
        ("machines.links", json!({"links":[]})),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, name), value);
    }
    reply(&mut rt, &list, json!([]));
    reply(&mut rt, &ui, standard_settings_ui());
    setup_click(&mut rt, "settings-nav-providers");

    let catalog = json!([
        {
            "id": "antigravity",
            "name": "Antigravity",
            "driver": "antigravity",
            "installed": true,
            "available": false,
            "version": "1.5.0",
            "auth": {"status": "unauthenticated"},
            "canAuthenticate": true,
            "canLogout": true,
            "authMethods": [
                {"id": "oauth-personal", "name": "Google account", "description": "Sign in with your Google account.", "type": "agent"}
            ],
            "models": []
        },
        {
            "id": "grok",
            "name": "Grok Build",
            "driver": "grok",
            "installed": true,
            "available": true,
            "version": "0.9.0",
            "auth": {"status": "authenticated", "label": "Grok"},
            "canAuthenticate": true,
            "canLogout": true,
            "authMethods": [
                {"id": "oauth", "name": "Browser sign-in", "description": "Sign in to Grok Build in your browser.", "type": "agent"},
                {"id": "device", "name": "Device code", "description": "Enter a one-time device code in your browser.", "type": "agent"}
            ],
            "models": [{"slug": "grok-code", "name": "Grok Code"}]
        }
    ]);
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), catalog);

    // Select unauthenticated Antigravity -> shows primary Sign in button, no terminal command fallback
    setup_click(&mut rt, "provider-antigravity");
    assert!(
        rt.find("provider-sign-in").is_some(),
        "Sign in button must be visible for Antigravity"
    );
    assert!(
        rt.find("provider-copy-command").is_none(),
        "in-app OAuth provider must not show copy terminal command"
    );

    setup_click(&mut rt, "provider-sign-in");
    let sub = rx
        .try_recv()
        .expect("threads.providerAuth stream subscribe");
    assert_eq!(sub["method"], "stream.subscribe");
    assert_eq!(sub["params"]["id"], "threads.providerAuth");
    assert_eq!(sub["params"]["input"], json!({"instanceId": "antigravity"}));
    let start = next_page_rpc(&rx, "threads.providerAuthStart");
    assert_eq!(
        start["params"]["input"],
        json!({"instanceId": "antigravity", "methodId": "oauth-personal", "callbackMode": "server"})
    );

    // Deliver starting reply, then waiting browser + code-paste interaction via stream
    reply(
        &mut rt,
        &start,
        json!({
            "instanceId": "antigravity",
            "phase": "starting",
            "flowId": "flow-agy-1",
            "authorizationUrl": null,
            "expiresAt": null,
            "message": "Starting sign-in.",
            "interaction": null
        }),
    );
    assert!(rt.find("provider-auth-cancel").is_some());

    deliver(
        &mut rt,
        sub["id"].as_str().unwrap(),
        json!({
            "instanceId": "antigravity",
            "phase": "waiting",
            "flowId": "flow-agy-1",
            "authorizationUrl": "https://accounts.google.com/o/oauth2/auth?state=abc",
            "expiresAt": null,
            "message": "Complete sign-in to continue.",
            "interaction": {
                "type": "browser",
                "id": "flow-agy-1",
                "url": "https://accounts.google.com/o/oauth2/auth?state=abc",
                "requiresConsent": false,
                "acceptsCallback": true
            }
        }),
    );
    assert!(rt.find("provider-auth-open-browser").is_some());
    assert!(rt.find("provider-auth-copy-url").is_some());
    assert!(rt.find("provider-auth-callback-antigravity").is_some());

    // Paste code and click Continue
    rt.click("provider-auth-callback-antigravity");
    rt.paste("4/0A-sample-code");
    rt.frame(0.1);
    setup_click(&mut rt, "provider-auth-continue");
    let complete = next_page_rpc(&rx, "threads.providerAuthComplete");
    assert_eq!(
        complete["params"]["input"],
        json!({
            "instanceId": "antigravity",
            "flowId": "flow-agy-1",
            "callbackUrl": "4/0A-sample-code"
        })
    );
    reply(
        &mut rt,
        &complete,
        json!({
            "instanceId": "antigravity",
            "phase": "succeeded",
            "flowId": null,
            "authorizationUrl": null,
            "expiresAt": null,
            "message": "Signed in.",
            "interaction": null
        }),
    );
    // Succeeded triggers automatic provider refresh
    let refreshed = next_page_rpc(&rx, "threads.providers");
    reply(
        &mut rt,
        &refreshed,
        json!([
            {
                "id": "antigravity",
                "name": "Antigravity",
                "driver": "antigravity",
                "installed": true,
                "available": true,
                "auth": {"status": "authenticated"},
                "canAuthenticate": true,
                "canLogout": true,
                "models": [{"slug": "gemini-4-neon", "name": "Gemini 4 Neon"}]
            },
            {
                "id": "grok",
                "name": "Grok Build",
                "driver": "grok",
                "installed": true,
                "available": true,
                "auth": {"status": "authenticated", "label": "Grok API Key"},
                "canAuthenticate": true,
                "canLogout": true,
                "authMethods": [
                    {"id": "oauth", "name": "Browser sign-in", "description": "Sign in to Grok Build in your browser.", "type": "agent"},
                    {"id": "device", "name": "Device code", "description": "Enter a one-time device code in your browser.", "type": "agent"}
                ],
                "models": [{"slug": "grok-code", "name": "Grok Code"}]
            }
        ]),
    );
    let assert_single_line = |rt: &Runtime<Window>, text: &str| {
        let status = rt
            .elements()
            .into_iter()
            .find(|e| {
                !e.exiting
                    && e.path.contains("provider-details-")
                    && e.text.as_deref() == Some(text)
            })
            .unwrap_or_else(|| panic!("missing single-line account status {text}"));
        assert!(
            status.rect[2] > 0. && status.rect[3] <= 18.,
            "{text} should fit on one line, got {:?}",
            status.rect
        );
    };
    assert_single_line(&rt, "Signed in");
    let assert_account_layout = |rt: &Runtime<Window>| {
        let change = rect(rt, "provider-change-account");
        let sign_out = rect(rt, "provider-sign-out");
        let refresh = rect(rt, "provider-refresh");
        assert!(change[1] >= refresh[1] + refresh[3] + 8.);
        assert_eq!(change[1], sign_out[1]);
        assert_eq!(change[0] + change[2] + 8., sign_out[0]);
    };
    assert_account_layout(&rt);

    // Switch to Grok Build -> interrupts previous auth stream; already signed in hides method picker
    setup_click(&mut rt, "provider-grok");
    assert_single_line(&rt, "Grok API Key");
    rt.set_viewport((820., 600.), 1.);
    rt.frame(0.4);
    assert_single_line(&rt, "Grok API Key");
    assert_account_layout(&rt);
    rt.set_viewport((1440., 900.), 1.);
    rt.frame(0.4);
    let interrupt = rx
        .try_recv()
        .expect("interrupt previous providerAuth stream");
    assert_eq!(interrupt["method"], "@effect/rpc/Interrupt");
    assert!(
        rt.find("provider-auth-method-grok").is_none(),
        "signed-in provider should not show sign-in method dropdown"
    );
    setup_click(&mut rt, "provider-sign-out");
    assert!(rt.find("provider-logout-confirm").is_some());
    setup_click(&mut rt, "provider-logout-confirm");
    let grok_sub = rx.try_recv().expect("grok providerAuth stream subscribe");
    assert_eq!(grok_sub["method"], "stream.subscribe");
    assert_eq!(grok_sub["params"]["id"], "threads.providerAuth");
    let logout = next_page_rpc(&rx, "threads.providerAuthLogout");
    assert_eq!(logout["params"]["input"], json!({"instanceId": "grok"}));
    reply(
        &mut rt,
        &logout,
        json!({"instanceId": "grok", "phase": "idle", "message": "Signed out."}),
    );
    let after_logout = next_page_rpc(&rx, "threads.providers");
    reply(
        &mut rt,
        &after_logout,
        json!([
            {
                "id": "grok",
                "name": "Grok Build",
                "driver": "grok",
                "available": false,
                "installed": true,
                "canAuthenticate": true,
                "canLogout": true,
                "authMethods": [
                    {"id": "oauth", "name": "Browser sign-in", "type": "agent"},
                    {"id": "device", "name": "Device code", "type": "agent"}
                ],
                "auth": {"status": "unauthenticated"},
                "models": [{"slug": "grok-code", "name": "Grok Code"}]
            },
            {
                "id": "opencode",
                "name": "OpenCode",
                "driver": "acpRegistry",
                "available": false,
                "installed": true,
                "models": []
            }
        ]),
    );
    assert!(
        rt.find("provider-auth-method-grok").is_some(),
        "signed-out multi-method provider should show sign-in method dropdown"
    );
    assert!(
        rt.find("provider-opencode").is_none(),
        "unenabled ACP provider should not appear in configured Providers sidebar"
    );
}
