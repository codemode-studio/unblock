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
         ]}},{"slug":"old","name":"Old","isLegacy":true}]},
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
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.nearby"),
        json!({"routes":[],"machines":[]}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.links"),
        json!({"links":[]}),
    );
    assert!(
        shows(&rt, "Studio"),
        "Setup should display the local machine name plainly"
    );
    let title = rt
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.text.as_deref() == Some("Welcome to Unblock"))
        .and_then(|e| e.text_style)
        .unwrap();
    assert_eq!(
        (title.size, title.line_height, title.weight),
        (19., 25., 600.)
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
    setup_click(&mut rt, "setup-cancel");
    assert!(rt.find("page-setup").is_none());
    assert!(
        rx.try_iter()
            .all(|rpc| rpc["params"]["id"] != "extensions.completeSetup"),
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
    next_page_rpc(&rx, "machines.nearby");
    next_page_rpc(&rx, "machines.links");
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
fn setup_offers_to_link_only_other_machines_that_run_unblock() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-setup");
    rt.frame(0.2);
    let space = next_page_rpc(&rx, "spaces.current");
    let machine = next_page_rpc(&rx, "machines.status");
    let nearby = next_page_rpc(&rx, "machines.nearby");
    let links = next_page_rpc(&rx, "machines.links");
    reply(
        &mut rt,
        &space,
        json!({"space":{"id":"default","name":"Lab"}}),
    );
    reply(&mut rt, &machine, json!({"name":"Studio"}));
    assert!(rt.find("setup-nearby").is_none());
    let peer = |name: &str, answers: &str| {
        json!({"route":"tailscale","name":name,"answers":answers,
               "addresses":[format!("ws://{name}:7300/ws")]})
    };
    reply(
        &mut rt,
        &nearby,
        json!({"routes":[{"id":"tailscale","title":"Tailscale","order":20,"status":{"_tag":"Off"}}],
               "machines":[peer("fsearch","none"), peer("sleeping","offline"), peer("vorea","unblock"), peer("bot-box","unblock")]}),
    );
    reply(
        &mut rt,
        &links,
        json!({"links":[{"machine":"b","name":"box","label":"bot-box","level":"read-only",
                         "addresses":[{"route":"direct","url":"ws://bot-box:7300/ws"}]}]}),
    );
    rt.frame(0.2);

    let chip = rect(&rt, "setup-this-machine");
    let name = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref() == Some("Studio"))
        .unwrap()
        .rect;
    assert_eq!(chip[1] + chip[3] / 2., name[1] + name[3] / 2.);
    assert!(shows(&rt, "bot-box") && shows(&rt, "Linked"));
    assert!(shows(&rt, "fsearch") && shows(&rt, "Unblock not found"));
    assert!(!shows(&rt, "sleeping"));
    let offered: Vec<_> = rt
        .elements()
        .into_iter()
        .filter_map(|e| e.key.filter(|key| key.starts_with("setup-link-")))
        .collect();
    assert_eq!(offered, ["setup-link-0"]);

    setup_click(&mut rt, "setup-link-0");
    assert!(rt.find("page-setup").is_none());
    let found = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "machines.nearby")
        .expect("Set up machine looks for computers");
    reply(
        &mut rt,
        &found,
        json!({"routes":[],"machines":[peer("bot-box","unblock"), peer("vorea","unblock")]}),
    );
    rt.frame(0.2);
    assert!(rt.find("machines-code-input").is_some());
    rt.click("machines-code-input");
    rt.paste("K7M4QX");
    rt.frame(0.2);
    let link = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "machines.link")
        .unwrap();
    assert_eq!(
        link["params"]["input"]["candidates"][0]["url"], "ws://vorea:7300/ws",
        "the machine picked in setup is the one the code goes to"
    );
}

#[test]
fn setup_keeps_model_choices_in_the_space_that_overrode_them() {
    let (mut rt, rx) = live_runtime();
    let _stream = connect_thread(&mut rt, &rx);
    let bots = rx.try_recv().unwrap();
    assert_eq!(bots["params"]["id"], "bots.all");
    list_bots(&mut rt, bots["id"].as_str().unwrap(), json!([]));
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
    let user_list = next_page_rpc(&rx, "settings.list");
    assert_eq!(user_list["params"]["input"], json!({"layer":"user"}));
    reply(
        &mut rt,
        &user_list,
        json!([
          {"id":"threads.defaultModel","extensionId":"threads","title":"Default model","value":null,"layer":"default","ui":{"page":"providers","scopes":["user","space"]}},
          {"id":"threads.fallbackModel","extensionId":"threads","title":"Fallback model","value":null,"layer":"default","ui":{"page":"providers","scopes":["user","space"]}},
          {"id":"threads.hiddenModels","extensionId":"threads","value":{"opencode":["base"]},"layer":"user","ui":{"page":"providers","scopes":["user","space"],"hidden":true}},
          {"id":"threads.modelPresets","extensionId":"threads","value":[],"layer":"default","ui":{"page":"providers","scopes":["user","space"],"hidden":true}},
          {"id":"agent-codex.program","extensionId":"agent-codex","title":"Executable","schema":{"type":"string"},"default":"codex","value":"codex","layer":"default","ui":{"page":"providers","mono":true}},
          {"id":"agent-codex.launchArguments","extensionId":"agent-codex","title":"Launch arguments","schema":{"type":"string"},"default":"","value":"","layer":"default","ui":{"page":"providers","mono":true}},
          {"id":"agent-claude.program","extensionId":"agent-claude","title":"Executable","schema":{"type":"string"},"default":"claude","value":"claude","layer":"default","ui":{"page":"providers","scopes":["user","space"],"mono":true}},
          {"id":"agent-claude.instances","extensionId":"agent-claude","value":[],"layer":"default","ui":{"page":"providers","scopes":["user","space"],"hidden":true}},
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
fn the_only_space_edits_the_shared_values_without_a_space_to_pick() {
    let (mut rt, rx) = open_provider_settings();
    let personal = json!({"id":"default","name":"Personal","running":true,"current":true,"path":"/home/spaces/default"});
    let lab = json!({"id":"lab","name":"Lab","running":true,"path":"/home/spaces/lab"});
    setup_click(&mut rt, "settings-space");
    reply(&mut rt, &next_page_rpc(&rx, "spaces.list"), json!({"current":"default","spaces":[personal]}));
    rt.frame(0.3);
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), setup_catalog());
    assert!(rt.find("settings-space").is_none() && rt.find("settings-space-menu").is_none());
    assert!(rt.find("provider-reveal-account").is_some(), "the account stays, as in its space");

    rt.click("provider-model-toggle-mini");
    assert_eq!(next_page_rpc(&rx, "settings.set")["params"]["input"]["layer"], "user");

    setup_click(&mut rt, "settings-nav-spaces");
    reply(&mut rt, &next_page_rpc(&rx, "spaces.list"), json!({"current":"default","spaces":[personal, lab]}));
    setup_click(&mut rt, "settings-nav-providers");
    assert_eq!(element(&rt, "settings-space").label.as_deref(), Some("Space: Personal"));
}

#[test]
fn an_agents_settings_say_whether_usage_counts_its_history() {
    let (mut rt, rx) = live_runtime();
    sidebar_change(
        &mut rt,
        json!({"kind":"snapshot","rows":[],"projects":[],"olderSettled":[]}),
    );
    let next = |name: &str| {
        rx.try_iter()
            .find(|call| call["method"] == name || call["params"]["id"] == name)
            .unwrap_or_else(|| panic!("no {name}"))
    };
    let mut settings = standard_settings_ui();
    settings["_tag"] = json!("Snapshot");
    settings["settings"] = json!([
        {"id":"threads.defaultModel","extensionId":"threads","title":"Default model","value":null,"layer":"default","ui":{"page":"providers","scopes":["user","space"]}}
    ]);
    deliver(&mut rt, next("settings.changes")["id"].as_str().unwrap(), settings);
    receive(
        &mut rt,
        Data::from_json(&json!({"id":next("extension.watch")["id"],"chunk":true,"result":[
            {"_tag":"Snapshot","extensions":[{"id":"usage","state":"active"}]}
        ]})),
    );
    workspace_action(&mut rt, "open-settings");
    reply(
        &mut rt,
        &next("spaces.current"),
        json!({"space":{"id":"personal","name":"Personal"}}),
    );
    setup_click(&mut rt, "settings-nav-providers");
    let calls: Vec<Value> = rx.try_iter().collect();
    let asked = |name: &str| calls.iter().find(|call| call["params"]["id"] == name).unwrap();
    reply(&mut rt, asked("threads.providers"), setup_catalog());
    let stream = asked("usage.agents");
    let id = stream["id"].as_str().unwrap();
    let saved = |allowed: Value| {
        json!({"timeZone":"UTC","agents":[
            {"agent":"claudeAgent","folders":["~/.claude/projects"],"allowed":allowed}
        ]})
    };
    deliver(&mut rt, id, saved(json!(false)));
    setup_click(&mut rt, "provider-codex");
    assert!(rt.find("provider-history").is_none(), "Codex saved no sessions here");
    setup_click(&mut rt, "provider-claudeAgent");
    assert!(shows(&rt, "~/.claude/projects"));

    setup_click(&mut rt, "provider-history-toggle");
    let allow = next_page_rpc(&rx, "usage.allow");
    assert_eq!(
        allow["params"]["input"],
        json!({"agents":["claudeAgent"],"allowed":true})
    );
    reply(&mut rt, &allow, json!({}));
    deliver(&mut rt, id, saved(json!(true)));
    setup_click(&mut rt, "provider-history-toggle");
    assert_eq!(next_page_rpc(&rx, "usage.allow")["params"]["input"]["allowed"], false);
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
    reply(&mut rt, &next_page_rpc(&rx, "threads.signIns"), json!([]));
    assert!(rt.find("setting-input-agent-codex.program").is_some());
    assert!(rt.find("provider-sign-out").is_none());
    assert!(rt.find("provider-reveal-account").is_none());
    setup_click(&mut rt, "provider-claudeAgent");
    assert!(rt.find("provider-copy-command").is_none());
    setup_click(&mut rt, "provider-add");
    assert!(rt.find("add-provider-card-codex").is_some());
    assert!(rt.elements().iter().all(|e| {
        !e.path.contains("add-provider-card")
            || !matches!(e.text.as_deref(), Some("Signed in" | "Sign in required"))
    }));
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
    let user_list = next_page_rpc(&rx, "settings.list");
    assert_eq!(user_list["params"]["input"], json!({"layer":"user"}));
    reply(
        &mut rt,
        &user_list,
        json!([
          {"id":"agent-claude.program","extensionId":"agent-claude","title":"Executable","schema":{"type":"string"},"default":"claude","value":"claude","layer":"default","ui":{"page":"providers","scopes":["user","space","machine"],"mono":true}},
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
    assert!(shows(&rt, "Personal") && shows(&rt, "All machines"));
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

/// Where the hidden models' heading is, and each drawn copy of Mini's row with its opacity.
fn model_sections(rt: &Runtime<Window>) -> (f32, Vec<(f32, f32)>) {
    let elements = rt.elements();
    let heading = elements
        .iter()
        .find(|e| !e.exiting && e.text.as_deref() == Some("Hidden from picker"))
        .map(|e| e.rect[1])
        .expect("the heading of the hidden models");
    let rows = elements
        .iter()
        .filter(|e| e.key.as_deref() == Some("provider-model-mini"))
        .map(|e| (e.rect[1], e.opacity))
        .collect();
    (heading, rows)
}

#[test]
fn all_spaces_show_each_sign_in_with_its_plan_and_the_spaces_that_use_it() {
    let (mut rt, rx) = open_provider_settings();
    let space = |id: &str, name: &str| {
        json!({"id":id,"name":name,"running":true,"current":id == "default","path":format!("/home/spaces/{id}")})
    };
    let long = "Aleksandra Wiśniewska-Kowalczyk Consulting";
    let spaces = json!([
        space("default", "Personal"), space("work", long), space("lab", "Lab"),
        space("jo", "Jo"), space("client", "Client")
    ]);
    setup_click(&mut rt, "settings-space");
    next_page_rpc(&rx, "spaces.list");
    setup_click(&mut rt, "settings-machine-defaults");
    reply(&mut rt, &next_page_rpc(&rx, "settings.list"), json!([]));
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), setup_catalog());
    let sign_in = |id: &str, name: &str, label: &str, folder: &str, own: bool, spaces: &[&str]| {
        json!({"id":id,"name":name,"driver":id,"version":"2.1.0","available":true,"hasModels":true,
            "auth":{"status":"authenticated","label":label},"signIn":{"folder":folder,"own":own},"spaces":spaces})
    };
    let listed = next_page_rpc(&rx, "threads.signIns");
    assert!(element(&rt, "provider-codex").inert, "the last list stays until the spaces are known");
    reply(&mut rt, &listed, json!([
        sign_in("codex", "Codex", "ChatGPT Pro 200 Subscription", "", false, &["default", "work", "lab", "jo", "client"]),
        sign_in("claudeAgent", "Claude Code", "Claude Max", "", false, &["default", "lab"]),
        sign_in("claudeAgent", "Claude Code", "Claude Team", "~/.claude-work", true, &["work"]),
    ]));
    reply(&mut rt, &next_page_rpc(&rx, "spaces.list"), json!({"current":"default","spaces":spaces}));

    let text_in = |rt: &Runtime<Window>, key: &str, text: &str| {
        let row = format!("/{key}/");
        rt.elements().iter().any(|e| !e.exiting && e.path.contains(&row) && e.text.as_deref() == Some(text))
    };
    assert!(text_in(&rt, "provider-codex", "ChatGPT Pro 200") && text_in(&rt, "provider-codex", "+3"));
    assert!(text_in(&rt, "provider-claudeAgent", "Claude Max"));
    assert!(text_in(&rt, "provider-claudeAgent@work", "Claude Team"));
    assert_eq!(
        element(&rt, "provider-claudeAgent").label.as_deref(),
        Some("Claude Code, Personal, Lab")
    );
    let (shared, own) = (rect(&rt, "provider-claudeAgent"), rect(&rt, "provider-claudeAgent@work"));
    assert_eq!((own[1], own[3]), (shared[1] + shared[3] + 2., shared[3]));

    setup_click(&mut rt, "provider-claudeAgent@work");
    assert!(shows(&rt, "~/.claude-work") && shows(&rt, long));
    let (pane, edit) = (rect(&rt, "provider-panes"), rect(&rt, "provider-edit-in-work"));
    assert!(edit[0] + edit[2] <= pane[0] + pane[2] - 20., "a long name leaves the button in view");
    setup_click(&mut rt, "provider-edit-in-work");
    let watch = rx.try_recv().unwrap();
    assert_eq!(watch["params"]["id"], "settings.changes");
    assert_eq!(watch["space"]["id"], "work");
}

#[test]
fn a_model_changes_sections_in_one_step_and_stays_there_while_it_saves() {
    let (mut rt, rx) = open_provider_settings();
    let shared = |hidden: Value| {
        json!([{"id":"threads.hiddenModels","extensionId":"threads","value":hidden,"layer":"user",
            "ui":{"page":"providers","scopes":["user","space"],"hidden":true}}])
    };
    setup_click(&mut rt, "settings-space");
    next_page_rpc(&rx, "spaces.list");
    setup_click(&mut rt, "settings-machine-defaults");
    reply(&mut rt, &next_page_rpc(&rx, "settings.list"), shared(json!({})));
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), setup_catalog());
    reply(&mut rt, &next_page_rpc(&rx, "threads.signIns"), json!([]));
    let before = model_sections(&rt);
    rt.click("provider-model-toggle-mini");
    let hide = next_page_rpc(&rx, "settings.set");
    assert_eq!(hide["params"]["input"]["layer"], "user");
    let mut seen = vec![];
    for frame in 0..40 {
        if frame == 3 {
            reply(
                &mut rt,
                &hide,
                json!({"id":"threads.hiddenModels","layer":"space","value":{"opencode":["base"]}}),
            );
        }
        if frame == 6 {
            let reread = next_page_rpc(&rx, "settings.list");
            reply(&mut rt, &reread, shared(hide["params"]["input"]["value"].clone()));
        }
        rt.frame(0.008);
        seen.push(model_sections(&rt));
    }
    let settled = seen.last().unwrap().clone();
    assert_ne!(settled, before);
    assert!(
        seen.iter().all(|each| *each == settled),
        "the row and the heading land at once, without a second copy or a way back: {seen:?}"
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
        json!({"instanceId":"codex","modelOrder":["large","mini","old"]})
    );
    assert!(
        rect(&rt, "provider-model-grip-large")[1] < rect(&rt, "provider-model-grip-mini")[1],
        "the dragged order shows before the kernel answers"
    );
    reply(
        &mut rt,
        &reorder,
        json!({"instanceId":"codex","modelOrder":["large","mini","old"]}),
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
    assert_eq!(
        element(&rt, "provider-model-toggle-old").label.as_deref(),
        Some("Show Old in picker"),
        "legacy models start hidden"
    );
    for value in [
        json!({"opencode":["base"], "codex": ["mini", "+old"]}),
        json!({"opencode":["base"], "codex": ["mini"]}),
    ] {
        setup_click(&mut rt, "provider-model-toggle-old");
        let toggle = next_page_rpc(&rx, "settings.set");
        assert_eq!(toggle["params"]["input"]["value"], value);
        reply(
            &mut rt,
            &toggle,
            json!({"id":"threads.hiddenModels","layer":"space","value":value}),
        );
    }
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
    setup_click(&mut rt, "provider-preset-local-model");
    assert!(
        rt.find("provider-preset-local-model-mini").is_none(),
        "hidden models do not show in preset row model dropdown"
    );
    assert!(
        rt.find("provider-preset-local-model-large").is_some(),
        "visible models show in preset row model dropdown"
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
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
    assert!(
        rt.find("model-mini").is_none(),
        "hidden model is immediately absent from settings model picker"
    );
    setup_click(&mut rt, "model-large");
    let save = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        save["params"]["input"],
        json!({
            "id":"threads.defaultModel","layer":"space","value":{"instanceId":"codex","model":"large","options":[{"id":"effort","value":"low"}]}
        })
    );
    reply(
        &mut rt,
        &save,
        json!({"id":"threads.defaultModel","layer":"space","value":save["params"]["input"]["value"]}),
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    // Scroll back up, unhide Mini, and confirm the picker reflects it immediately before reply.
    rt.wheel(x + 500., y + 300., 6000.);
    rt.frame(0.2);
    setup_click(&mut rt, "provider-model-toggle-mini");
    let unhide = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        unhide["params"]["input"],
        json!({
            "id": "threads.hiddenModels",
            "layer": "space",
            "value": {"opencode":["base"]}
        })
    );
    rt.wheel(x + 500., y + 300., -6000.);
    rt.frame(0.2);
    setup_click(&mut rt, "setting-model");
    assert!(
        rt.find("model-mini").is_some(),
        "unhidden model reappears immediately in settings model picker"
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        setup_catalog(),
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    reply(
        &mut rt,
        &unhide,
        json!({"id":"threads.hiddenModels","layer":"space","value":unhide["params"]["input"]["value"]}),
    );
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
    let card_rect = rect(&rt, "add-provider-card-claudeAgent");
    let scroll_body = rt
        .elements()
        .into_iter()
        .find(|el| {
            el.clips
                && el.rect[0] <= card_rect[0]
                && el.rect[1] <= card_rect[1]
                && el.rect[0] + el.rect[2] >= card_rect[0] + card_rect[2]
                && el.rect[1] + el.rect[3] >= card_rect[1] + card_rect[3]
                && el.key.as_deref() != Some("add-provider-modal")
                && el.rect[3] < rect(&rt, "add-provider-modal")[3]
        })
        .expect("scrollable Add Provider body");
    assert!(
        card_rect[1] - scroll_body.rect[1] >= 2.0,
        "Add Provider top card shadow must not clip against the scroll viewport: card={card_rect:?} body={:?}",
        scroll_body.rect
    );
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
    assert!(
        rt.find("provider-codex").is_some()
            && rt.find("provider-claude-work").is_some()
            && rt.find("provider-details-claude-work").is_some(),
        "Newly added provider must appear and select immediately while probing"
    );
    assert!(!shows(&rt, "Unavailable"));
    let refresh_claude = next_page_rpc(&rx, "agent-claude.refresh");
    assert_eq!(
        refresh_claude["params"]["input"],
        json!({"onlyChanged": true})
    );
    reply(&mut rt, &refresh_claude, json!({}));
    assert!(
        rt.find("provider-codex").is_some()
            && rt.find("provider-claude-work").is_some()
            && rt.find("provider-details-claude-work").is_some(),
        "Providers panes must stay populated while reloading catalog after adding an instance"
    );
    let refresh_catalog = next_page_rpc(&rx, "threads.providers");
    let mut added_catalog = setup_catalog();
    added_catalog.as_array_mut().unwrap().push(json!({
        "id": "claude-work",
        "driver": "claudeAgent",
        "name": "Claude Code (Work)",
        "accentColor": "blue",
        "available": true,
        "installed": true,
        "auth": {"status": "authenticated"},
        "models": [{"slug": "sonnet", "name": "Sonnet", "isDefault": true}]
    }));
    reply(&mut rt, &refresh_catalog, added_catalog);
    assert!(rt.find("add-provider-modal").is_none());
    assert!(rt.find("provider-details-claude-work").is_some());
    let [sx, sy, _, _] = rect(&rt, "page-settings");
    rt.wheel(sx + 500., sy + 300., 6000.);
    rt.frame(0.2);
    setup_click(&mut rt, "provider-remove-identity");
    let remove_instance = next_page_rpc(&rx, "settings.set");
    reply(
        &mut rt,
        &remove_instance,
        json!({"id":"agent-claude.instances","value":remove_instance["params"]["input"]["value"]}),
    );
    assert!(
        rt.find("provider-codex").is_some()
            && rt.find("provider-claudeAgent").is_some()
            && rt.find("provider-details-claudeAgent").is_some(),
        "Providers panes must stay populated while probing after removing an instance"
    );
    let refresh_after_remove = next_page_rpc(&rx, "agent-claude.refresh");
    reply(&mut rt, &refresh_after_remove, json!({}));
    let catalog_after_remove = next_page_rpc(&rx, "threads.providers");
    reply(&mut rt, &catalog_after_remove, setup_catalog());
    setup_click(&mut rt, "provider-codex");
    rt.wheel(sx + 500., sy + 300., -6000.);
    rt.frame(0.2);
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

fn grok_program(value: &str, layer: &str) -> Value {
    json!({
        "id":"agent-grok.program","extensionId":"agent-grok","title":"Executable",
        "schema":{"type":"string"},"default":"grok","value":value,"layer":layer,
        "ui":{"page":"providers","scopes":["user","space"],"mono":true}
    })
}

fn open_account_settings() -> (Runtime<Window>, Receiver<Value>) {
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
            json!({"space":{"id":"personal","name":"Personal"}}),
        ),
        ("machines.links", json!({"links":[]})),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, name), value);
    }
    reply(&mut rt, &list, json!([grok_program("grok", "default")]));
    reply(&mut rt, &ui, standard_settings_ui());
    setup_click(&mut rt, "settings-nav-providers");
    (rt, rx)
}

#[test]
fn provider_change_account_and_logout_ignore_stale_auth_callbacks_and_clear_stale_quota() {
    let (mut rt, rx) = open_account_settings();
    let future = "2099-12-18T01:00:00.000Z";
    let account = |email: &str, used: u8| {
        json!({
            "id": "codex",
            "name": "Codex",
            "driver": "codex",
            "installed": true,
            "available": true,
            "version": "1.2.3",
            "auth": {"status": "authenticated", "email": email},
            "canAuthenticate": true,
            "canLogout": true,
            "authMethods": [
                {"id": "chatgpt", "name": "ChatGPT account", "description": null, "type": "agent"}
            ],
            "usageLimits": {
                "checkedAt": "2026-12-17T20:00:00.000Z",
                "windows": [{"id": "primary", "kind": "session", "label": "Session", "usedPercent": used, "resetsAt": future}]
            },
            "models": [{"slug": "mini", "name": "Mini"}]
        })
    };
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        json!([account("alice@example.test", 95)]),
    );
    assert!(rt.find("provider-usage").is_some());
    assert!(shows(&rt, "95%"));
    setup_click(&mut rt, "provider-reveal-account");
    assert!(shows(&rt, "alice@example.test"));

    setup_click(&mut rt, "provider-change-account");
    let sub = rx.try_recv().expect("threads.providerAuth subscribe");
    assert_eq!(sub["params"]["id"], "threads.providerAuth");
    let start = next_page_rpc(&rx, "threads.providerAuthStart");
    deliver(
        &mut rt,
        sub["id"].as_str().unwrap(),
        json!({
            "instanceId": "codex",
            "phase": "succeeded",
            "flowId": "flow-old",
            "authorizationUrl": null,
            "expiresAt": null,
            "message": "Sign-in complete.",
            "interaction": null
        }),
    );
    assert!(
        rx.try_recv().is_err(),
        "stale pre-start succeeded snapshot must not trigger a premature threads.providers refresh"
    );

    reply(
        &mut rt,
        &start,
        json!({
            "instanceId": "codex",
            "phase": "starting",
            "flowId": "flow-new",
            "authorizationUrl": null,
            "expiresAt": null,
            "message": "Starting sign-in.",
            "interaction": null
        }),
    );
    deliver(
        &mut rt,
        sub["id"].as_str().unwrap(),
        json!({
            "instanceId": "codex",
            "phase": "waiting",
            "flowId": "flow-new",
            "authorizationUrl": "https://auth.example.test/login",
            "expiresAt": null,
            "message": "Complete sign-in to continue.",
            "interaction": {
                "type": "browser",
                "id": "flow-new",
                "url": "https://auth.example.test/login",
                "requiresConsent": false,
                "acceptsCallback": true
            }
        }),
    );
    assert!(rt.find("provider-auth-callback-codex").is_some());

    deliver(
        &mut rt,
        sub["id"].as_str().unwrap(),
        json!({
            "instanceId": "codex",
            "phase": "failed",
            "flowId": "flow-old",
            "authorizationUrl": null,
            "expiresAt": null,
            "message": "Old sign-in expired.",
            "interaction": null
        }),
    );
    assert!(
        rt.find("provider-auth-callback-codex").is_some() && !shows(&rt, "Old sign-in expired."),
        "stale terminal event from an older flow must not overwrite the active flow"
    );

    rt.click("provider-auth-callback-codex");
    rt.paste("sample-code");
    rt.frame(0.1);
    setup_click(&mut rt, "provider-auth-continue");
    let complete = next_page_rpc(&rx, "threads.providerAuthComplete");
    reply(
        &mut rt,
        &complete,
        json!({
            "instanceId": "codex",
            "phase": "verifying",
            "flowId": "flow-new",
            "authorizationUrl": null,
            "expiresAt": null,
            "message": "Checking provider sign-in.",
            "interaction": null
        }),
    );
    assert!(rt.find("provider-auth-callback-codex").is_none());

    deliver(
        &mut rt,
        sub["id"].as_str().unwrap(),
        json!({
            "instanceId": "codex",
            "phase": "waiting",
            "flowId": "flow-new",
            "authorizationUrl": "https://auth.example.test/login",
            "expiresAt": null,
            "message": "Complete sign-in to continue.",
            "interaction": {
                "type": "browser",
                "id": "flow-new",
                "url": "https://auth.example.test/login",
                "requiresConsent": false,
                "acceptsCallback": true
            }
        }),
    );
    assert!(
        rt.find("provider-auth-callback-codex").is_none(),
        "stale waiting chunk must not regress verifying state"
    );

    deliver(
        &mut rt,
        sub["id"].as_str().unwrap(),
        json!({
            "instanceId": "codex",
            "phase": "succeeded",
            "flowId": "flow-new",
            "authorizationUrl": null,
            "expiresAt": null,
            "message": "Sign-in complete.",
            "interaction": null
        }),
    );
    assert!(
        !shows(&rt, "95%") && !shows(&rt, "alice@example.test"),
        "account change completion must clear old quota and email before refreshed catalog arrives"
    );
    let after_change = next_page_rpc(&rx, "threads.providers");
    let codex_bob = account("bob@example.test", 10);
    reply(&mut rt, &after_change, json!([codex_bob]));
    assert!(shows(&rt, "10%") && !shows(&rt, "95%"));

    setup_click(&mut rt, "provider-refresh");
    let probe = next_page_rpc(&rx, "agent-codex.refresh");
    reply(&mut rt, &probe, json!({}));
    let stale_catalog = next_page_rpc(&rx, "threads.providers");

    setup_click(&mut rt, "provider-sign-out");
    setup_click(&mut rt, "provider-logout-confirm");
    let logout = next_page_rpc(&rx, "threads.providerAuthLogout");
    reply(
        &mut rt,
        &logout,
        json!({"instanceId": "codex", "phase": "idle", "message": "Signed out."}),
    );
    assert!(
        rt.find("provider-usage").is_none() && rt.find("provider-sign-in").is_some(),
        "logout must immediately clear usage bars and show Sign in even before catalog returns"
    );

    reply(&mut rt, &stale_catalog, json!([codex_bob]));
    assert!(
        rt.find("provider-usage").is_none() && rt.find("provider-sign-in").is_some(),
        "stale pre-logout catalog response must not restore signed-in state or quota"
    );
    let fresh_after_logout = next_page_rpc(&rx, "threads.providers");
    let mut signed_out = codex_bob.clone();
    signed_out["available"] = json!(false);
    signed_out["auth"] = json!({"status":"unauthenticated"});
    reply(&mut rt, &fresh_after_logout, json!([signed_out]));
    assert!(
        rt.find("provider-usage").is_none(),
        "unauthenticated provider must never render stale usage bars"
    );

    setup_click(&mut rt, "provider-refresh");
    let reload_probe = next_page_rpc(&rx, "agent-codex.refresh");
    reply(&mut rt, &reload_probe, json!({}));
    let reload_catalog = next_page_rpc(&rx, "threads.providers");
    let mut other = signed_in("antigravity", "Antigravity", "antigravity", "gemini-4-neon");
    other["canLogout"] = json!(true);
    other["canAuthenticate"] = json!(true);
    reply(&mut rt, &reload_catalog, json!([codex_bob, other]));
    setup_click(&mut rt, "provider-sign-out");
    setup_click(&mut rt, "provider-logout-confirm");
    let bg_logout = next_page_rpc(&rx, "threads.providerAuthLogout");
    setup_click(&mut rt, "provider-antigravity");
    let _interrupt = rx
        .try_recv()
        .expect("switching away interrupts codex providerAuth stream");
    reply(
        &mut rt,
        &bg_logout,
        json!({"instanceId": "codex", "phase": "idle", "message": "Signed out."}),
    );
    let bg_refresh = next_page_rpc(&rx, "threads.providers");
    reply(&mut rt, &bg_refresh, json!([signed_out, other]));
    assert!(
        rt.find("provider-details-antigravity").is_some() && rt.find("provider-sign-out").is_some(),
        "background logout for Codex must keep Antigravity selected and signed in"
    );
    setup_click(&mut rt, "provider-codex");
    assert!(
        rt.find("provider-sign-in").is_some(),
        "Codex must reflect signed-out state after background logout refreshed the catalog"
    );
}

#[test]
fn provider_sign_in_resumes_after_tab_switch_isolates_space_switches_and_setup_cancel() {
    let (mut rt, rx) = open_account_settings();
    let future = "2099-12-18T01:00:00.000Z";
    let agy_signed_out = json!({
        "id": "antigravity",
        "name": "Antigravity",
        "driver": "antigravity",
        "installed": true,
        "available": false,
        "auth": {"status": "unauthenticated"},
        "canAuthenticate": true,
        "canLogout": true,
        "authMethods": [{"id": "oauth-personal", "name": "Google account", "description": null, "type": "agent"}],
        "models": []
    });
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        json!([agy_signed_out.clone()]),
    );

    setup_click(&mut rt, "provider-sign-in");
    let sub1 = rx.try_recv().expect("initial providerAuth subscribe");
    assert_eq!(sub1["params"]["id"], "threads.providerAuth");
    let start1 = next_page_rpc(&rx, "threads.providerAuthStart");
    reply(
        &mut rt,
        &start1,
        json!({
            "instanceId": "antigravity",
            "phase": "waiting",
            "flowId": "flow-tab-1",
            "authorizationUrl": "https://accounts.google.com/o/oauth2/auth?state=tab",
            "expiresAt": null,
            "message": "Complete sign-in to continue.",
            "interaction": {
                "type": "browser",
                "id": "flow-tab-1",
                "url": "https://accounts.google.com/o/oauth2/auth?state=tab",
                "requiresConsent": false,
                "acceptsCallback": false
            }
        }),
    );
    setup_click(&mut rt, "settings-nav-general");
    let interrupt = rx.try_recv().expect("interrupt providerAuth on hide");
    assert_eq!(interrupt["method"], "@effect/rpc/Interrupt");

    setup_click(&mut rt, "settings-nav-providers");
    let sub2 = rx
        .try_recv()
        .expect("revisiting Providers with active sign-in must resubscribe threads.providerAuth");
    assert_eq!(sub2["method"], "stream.subscribe");
    assert_eq!(sub2["params"]["id"], "threads.providerAuth");

    deliver(
        &mut rt,
        sub2["id"].as_str().unwrap(),
        json!({
            "instanceId": "antigravity",
            "phase": "succeeded",
            "flowId": "flow-tab-1",
            "authorizationUrl": null,
            "expiresAt": null,
            "message": "Sign-in complete.",
            "interaction": null
        }),
    );
    let agy_personal = json!({
        "id": "antigravity",
        "name": "Antigravity",
        "driver": "antigravity",
        "installed": true,
        "available": true,
        "auth": {"status": "authenticated", "email": "personal@example.test"},
        "canAuthenticate": true,
        "canLogout": true,
        "authMethods": [{"id": "oauth-personal", "name": "Google account", "description": null, "type": "agent"}],
        "usageLimits": {
            "checkedAt": "2026-12-17T20:00:00.000Z",
            "windows": [{"id": "gemini-5h", "kind": "session", "label": "Gemini · 5-hour", "usedPercent": 88, "resetsAt": future}]
        },
        "models": [{"slug": "gemini-4-neon", "name": "Gemini 4 Neon"}]
    });
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        json!([agy_personal]),
    );
    assert!(shows(&rt, "88%"));

    setup_click(&mut rt, "provider-change-account");
    let fast_start = next_page_rpc(&rx, "threads.providerAuthStart");
    let fast_flow = json!({"instanceId":"antigravity","flowId":"fast","phase":"succeeded"});
    deliver(&mut rt, sub2["id"].as_str().unwrap(), fast_flow);
    reply(
        &mut rt,
        &fast_start,
        json!({"instanceId":"antigravity","flowId":"fast","phase":"starting"}),
    );
    let fast_refresh = rx
        .try_recv()
        .expect("completion before start reply must refresh the account");
    assert_eq!(fast_refresh["params"]["id"], "threads.providers");
    reply(&mut rt, &fast_refresh, json!([agy_personal]));
    assert!(shows(&rt, "88%"));

    setup_click(&mut rt, "provider-change-account");
    let start_personal = next_page_rpc(&rx, "threads.providerAuthStart");
    reply(
        &mut rt,
        &start_personal,
        json!({
            "instanceId": "antigravity",
            "phase": "waiting",
            "flowId": "flow-personal",
            "authorizationUrl": "https://accounts.google.com/o/oauth2/auth?state=personal",
            "expiresAt": null,
            "message": "Complete sign-in to continue.",
            "interaction": {
                "type": "browser",
                "id": "flow-personal",
                "url": "https://accounts.google.com/o/oauth2/auth?state=personal",
                "requiresConsent": false,
                "acceptsCallback": false
            }
        }),
    );
    setup_click(&mut rt, "settings-space");
    let spaces_list = next_page_rpc(&rx, "spaces.list");
    reply(
        &mut rt,
        &spaces_list,
        json!({
            "current": "personal",
            "spaces": [
                {"id": "personal", "name": "Personal", "path": "/tmp/personal", "current": true, "running": true},
                {"id": "work", "name": "Work", "path": "/tmp/work", "current": false, "running": true}
            ]
        }),
    );
    setup_click(&mut rt, "settings-space-work");
    let mut interrupted_auth = false;
    let mut work_watch = None;
    for msg in rx.try_iter() {
        if msg["method"] == "@effect/rpc/Interrupt" && msg["params"]["requestId"] == sub2["id"] {
            interrupted_auth = true;
        }
        if msg["method"] == "stream.subscribe" && msg["params"]["id"] == "settings.changes" {
            work_watch = Some(msg);
        }
    }
    assert!(
        interrupted_auth,
        "switching spaces must interrupt the previous space's providerAuth stream"
    );
    let work_watch = work_watch.expect("work space settings.changes subscribe");
    let mut work_snapshot = standard_settings_ui();
    work_snapshot["_tag"] = json!("Snapshot");
    work_snapshot["settings"] = json!([]);
    deliver(&mut rt, work_watch["id"].as_str().unwrap(), work_snapshot);
    let work_providers = next_page_rpc(&rx, "threads.providers");
    assert_eq!(work_providers["space"], work_watch["id"]);
    let mut work = agy_personal;
    work["auth"]["email"] = json!("work@example.test");
    work["usageLimits"]["windows"][0]["usedPercent"] = json!(15);
    reply(&mut rt, &work_providers, json!([work]));
    assert!(
        shows(&rt, "15%") && !shows(&rt, "88%") && rt.find("provider-auth-cancel").is_none(),
        "Work space must show its own quota and no leaked sign-in flow from Personal"
    );

    let (mut setup_rt, setup_rx) = open_setup_providers(json!([agy_signed_out]));
    setup_click(&mut setup_rt, "setup-connect-antigravity");
    let _setup_sub = setup_rx.try_recv().expect("setup providerAuth subscribe");
    let setup_start = next_page_rpc(&setup_rx, "threads.providerAuthStart");
    reply(
        &mut setup_rt,
        &setup_start,
        json!({
            "instanceId": "antigravity",
            "phase": "waiting",
            "flowId": "flow-setup-1",
            "authorizationUrl": "https://accounts.google.com/o/oauth2/auth?state=setup",
            "expiresAt": null,
            "message": "Complete sign-in to continue.",
            "interaction": {
                "type": "browser",
                "id": "flow-setup-1",
                "url": "https://accounts.google.com/o/oauth2/auth?state=setup",
                "requiresConsent": false,
                "acceptsCallback": false
            }
        }),
    );
    setup_click(&mut setup_rt, "provider-auth-cancel");
    let setup_cancel = next_page_rpc(&setup_rx, "threads.providerAuthCancel");
    reply(
        &mut setup_rt,
        &setup_cancel,
        json!({
            "instanceId": "antigravity",
            "phase": "cancelled",
            "flowId": "flow-setup-1",
            "authorizationUrl": null,
            "expiresAt": null,
            "message": "Sign-in cancelled.",
            "interaction": null
        }),
    );
    assert_eq!(
        element(&setup_rt, "setup-connect-antigravity")
            .label
            .as_deref(),
        Some("Sign in"),
        "cancelling OAuth sign-in in Setup must return the card button to Sign in, not Check sign-in"
    );
    setup_click(&mut setup_rt, "setup-connect-antigravity");
    let restart = next_page_rpc(&setup_rx, "threads.providerAuthStart");
    assert_eq!(restart["params"]["input"]["instanceId"], "antigravity");
}

fn sign_in_catalog(antigravity: bool, grok: bool) -> Value {
    let provider = |id: &str, name: &str, signed_in_now: bool| {
        json!({
            "id": id,
            "name": name,
            "driver": id,
            "installed": true,
            "available": signed_in_now,
            "auth": {"status": if signed_in_now { "authenticated" } else { "unauthenticated" }},
            "canAuthenticate": true,
            "canLogout": true,
            "authMethods": [{"id": "default", "name": "Account", "type": "agent"}],
            "models": if signed_in_now { json!([{"slug": "m1", "name": "M1"}]) } else { json!([]) }
        })
    };
    json!([
        provider("antigravity", "Antigravity", antigravity),
        provider("grok", "Grok Build", grok)
    ])
}

#[test]
fn provider_sign_in_ignores_late_callback_and_credential_replies() {
    let (mut rt, rx) = open_account_settings();
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        sign_in_catalog(false, false),
    );

    setup_click(&mut rt, "provider-sign-in");
    let agy_sub = rx.try_recv().expect("antigravity providerAuth subscribe");
    let agy_start = next_page_rpc(&rx, "threads.providerAuthStart");
    reply(
        &mut rt,
        &agy_start,
        json!({
            "instanceId": "antigravity",
            "phase": "waiting",
            "flowId": "flow-agy-ret",
            "authorizationUrl": "https://accounts.google.com/o/oauth2/auth?state=ret",
            "interaction": {
                "type": "browser",
                "id": "flow-agy-ret",
                "url": "https://accounts.google.com/o/oauth2/auth?state=ret",
                "requiresConsent": false,
                "acceptsCallback": true
            }
        }),
    );
    rt.click("provider-auth-callback-antigravity");
    rt.paste("ret-code");
    rt.frame(0.1);
    setup_click(&mut rt, "provider-auth-continue");
    let complete = next_page_rpc(&rx, "threads.providerAuthComplete");

    deliver(
        &mut rt,
        agy_sub["id"].as_str().unwrap(),
        json!({"instanceId": "antigravity", "phase": "succeeded", "flowId": "flow-agy-ret", "interaction": null}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        sign_in_catalog(true, false),
    );
    receive(
        &mut rt,
        Data::from_json(&json!({"id": agy_sub["id"], "done": true})),
    );

    reply(
        &mut rt,
        &complete,
        json!({"instanceId": "antigravity", "phase": "verifying", "flowId": "flow-agy-ret", "interaction": null}),
    );
    assert!(
        rt.find("provider-auth-cancel").is_none() && rt.find("provider-sign-out").is_some(),
        "delayed providerAuthComplete verifying reply must not overwrite completed state"
    );
    assert_eq!(
        rx.try_recv().ok(),
        None,
        "delayed providerAuthComplete for retired flow must not rewatch providerAuth"
    );

    setup_click(&mut rt, "provider-grok");
    setup_click(&mut rt, "provider-sign-in");
    let grok_sub = rx.try_recv().expect("grok providerAuth subscribe");
    let grok_start = next_page_rpc(&rx, "threads.providerAuthStart");
    let cred_interaction = json!({
        "type": "credentials",
        "id": "cred-ret-1",
        "fields": [{"name": "apiKey", "label": "API key"}]
    });
    reply(
        &mut rt,
        &grok_start,
        json!({
            "instanceId": "grok",
            "phase": "waiting",
            "flowId": "flow-grok-ret",
            "interaction": cred_interaction
        }),
    );
    let connect = element(&rt, "provider-auth-connect").rect;
    let cancel = element(&rt, "provider-auth-cancel").rect;
    assert_eq!(
        [cancel[0], cancel[1]],
        [connect[0] + connect[2] + 8., connect[1]],
        "Cancel belongs immediately to the right of Connect"
    );
    rt.click("provider-auth-cred-input-grok-apiKey");
    rt.paste("secret-key");
    rt.frame(0.1);
    setup_click(&mut rt, "provider-auth-connect");
    let respond = next_page_rpc(&rx, "threads.providerAuthRespond");

    deliver(
        &mut rt,
        grok_sub["id"].as_str().unwrap(),
        json!({"instanceId": "grok", "phase": "succeeded", "flowId": "flow-grok-ret", "interaction": null}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        sign_in_catalog(true, true),
    );
    receive(
        &mut rt,
        Data::from_json(&json!({"id": grok_sub["id"], "done": true})),
    );

    reply(
        &mut rt,
        &respond,
        json!({
            "instanceId": "grok",
            "phase": "waiting",
            "flowId": "flow-grok-ret",
            "interaction": cred_interaction
        }),
    );
    assert!(
        rt.find("provider-auth-cred-input-grok-apiKey").is_none()
            && rt.find("provider-auth-cancel").is_none()
            && rt.find("provider-sign-out").is_some(),
        "delayed providerAuthRespond waiting reply must not overwrite completed state"
    );
    assert_eq!(
        rx.try_recv().ok(),
        None,
        "delayed providerAuthRespond for retired flow must not rewatch providerAuth"
    );
}

#[test]
fn provider_sign_in_resumes_per_provider_and_clears_on_space_switch() {
    let (mut rt, rx) = open_account_settings();
    let catalog = sign_in_catalog(false, false);
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        catalog.clone(),
    );

    setup_click(&mut rt, "provider-sign-in");
    let sub1 = rx
        .try_recv()
        .expect("initial antigravity providerAuth subscribe");
    let start1 = next_page_rpc(&rx, "threads.providerAuthStart");
    reply(
        &mut rt,
        &start1,
        json!({
            "instanceId": "antigravity",
            "phase": "waiting",
            "flowId": "flow-agy-1",
            "authorizationUrl": "https://accounts.google.com/o/oauth2/auth?state=1",
            "interaction": {
                "type": "browser",
                "id": "flow-agy-1",
                "url": "https://accounts.google.com/o/oauth2/auth?state=1",
                "requiresConsent": false,
                "acceptsCallback": true
            }
        }),
    );
    setup_click(&mut rt, "provider-grok");
    let interrupt1 = rx.try_recv().expect("interrupt antigravity stream");
    assert_eq!(interrupt1["method"], "@effect/rpc/Interrupt");
    assert_eq!(interrupt1["params"]["requestId"], sub1["id"]);
    assert!(rt.find("provider-auth-cancel").is_none());

    setup_click(&mut rt, "setting-input-agent-grok.program");
    press(&mut rt, rune::Key::End);
    rt.paste("-dev");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let write = next_page_rpc(&rx, "settings.set");
    reply(&mut rt, &write, grok_program("grok-dev", "space"));
    reply(
        &mut rt,
        &next_page_rpc(&rx, "agent-grok.refresh"),
        json!({}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        catalog.clone(),
    );

    setup_click(&mut rt, "provider-antigravity");
    let sub2 = rx
        .try_recv()
        .expect("returning to antigravity must resubscribe providerAuth");
    assert_eq!(sub2["method"], "stream.subscribe");
    assert_eq!(sub2["params"]["id"], "threads.providerAuth");
    assert_eq!(
        sub2["params"]["input"],
        json!({"instanceId": "antigravity"})
    );
    assert!(
        rt.find("provider-auth-cancel").is_some()
            && rt.find("provider-auth-callback-antigravity").is_some()
    );

    setup_click(&mut rt, "provider-auth-cancel");
    let cancel = next_page_rpc(&rx, "threads.providerAuthCancel");
    assert_eq!(
        cancel["params"]["input"],
        json!({"instanceId": "antigravity", "flowId": "flow-agy-1"})
    );
    let cancelled = json!({"instanceId": "antigravity", "phase": "cancelled", "flowId": "flow-agy-1", "interaction": null});
    deliver(&mut rt, sub2["id"].as_str().unwrap(), cancelled.clone());
    setup_click(&mut rt, "provider-sign-in");
    assert!(
        rx.try_recv().is_err(),
        "retry must wait for cancellation cleanup"
    );
    reply(&mut rt, &cancel, cancelled);
    assert!(rt.find("provider-sign-in").is_some());

    setup_click(&mut rt, "provider-sign-in");
    let late_start = next_page_rpc(&rx, "threads.providerAuthStart");
    setup_click(&mut rt, "provider-grok");
    assert_eq!(
        rx.try_recv()
            .expect("interrupt antigravity stream before late start")["method"],
        "@effect/rpc/Interrupt"
    );

    setup_click(&mut rt, "provider-sign-in");
    let grok_sub = rx.try_recv().expect("grok providerAuth subscribe");
    let grok_start = next_page_rpc(&rx, "threads.providerAuthStart");
    reply(
        &mut rt,
        &grok_start,
        json!({
            "instanceId": "grok",
            "phase": "waiting",
            "flowId": "flow-grok-1",
            "interaction": {
                "type": "credentials",
                "id": "cred-grok-1",
                "fields": [{"name": "apiKey", "label": "API key"}]
            }
        }),
    );
    rt.click("provider-auth-cred-input-grok-apiKey");
    rt.paste("grok-only-secret");
    rt.frame(0.1);

    reply(
        &mut rt,
        &late_start,
        json!({
            "instanceId": "antigravity",
            "phase": "waiting",
            "flowId": "flow-agy-late",
            "interaction": {
                "type": "credentials",
                "id": "cred-agy-late",
                "fields": [{"name": "apiKey", "label": "API key"}]
            }
        }),
    );
    assert_eq!(
        element(&rt, "provider-auth-cred-input-grok-apiKey")
            .text
            .as_deref(),
        Some("grok-only-secret"),
        "late start response for another provider must not clear active provider credentials"
    );
    assert!(
        rx.try_recv().is_err(),
        "late start response for background provider must not subscribe while another provider is selected"
    );

    setup_click(&mut rt, "provider-antigravity");
    let mut interrupted_grok = false;
    let mut resub_agy = None;
    for msg in rx.try_iter() {
        if msg["method"] == "@effect/rpc/Interrupt" && msg["params"]["requestId"] == grok_sub["id"]
        {
            interrupted_grok = true;
        }
        if msg["method"] == "stream.subscribe" && msg["params"]["id"] == "threads.providerAuth" {
            resub_agy = Some(msg);
        }
    }
    assert!(
        interrupted_grok,
        "switching back to antigravity must interrupt grok stream"
    );
    let resub_agy = resub_agy.expect("returning to antigravity after late start must resubscribe");
    assert_eq!(
        resub_agy["params"]["input"],
        json!({"instanceId": "antigravity"})
    );
    assert!(rt.find("provider-auth-cancel").is_some());
    assert_eq!(
        element(&rt, "provider-auth-cred-input-antigravity-apiKey")
            .text
            .as_deref(),
        Some(""),
        "credentials typed on another provider must never leak into antigravity"
    );

    setup_click(&mut rt, "settings-space");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "spaces.list"),
        json!({
            "current": "personal",
            "spaces": [
                {"id": "personal", "name": "Personal", "path": "/tmp/personal", "current": true, "running": true},
                {"id": "work", "name": "Work", "path": "/tmp/work", "current": false, "running": true}
            ]
        }),
    );
    setup_click(&mut rt, "settings-space-work");
    let mut interrupted_agy = false;
    let mut work_watch = None;
    for msg in rx.try_iter() {
        if msg["method"] == "@effect/rpc/Interrupt" && msg["params"]["requestId"] == resub_agy["id"]
        {
            interrupted_agy = true;
        }
        if msg["method"] == "stream.subscribe" && msg["params"]["id"] == "settings.changes" {
            work_watch = Some(msg);
        }
    }
    assert!(
        interrupted_agy,
        "switching spaces must interrupt active providerAuth stream"
    );
    let work_watch = work_watch.unwrap();
    let mut work_snapshot = standard_settings_ui();
    work_snapshot["_tag"] = json!("Snapshot");
    work_snapshot["settings"] = json!([]);
    deliver(&mut rt, work_watch["id"].as_str().unwrap(), work_snapshot);
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), catalog);
    let work_updates = rx.try_recv().expect("the other space's agent updates");
    assert_eq!(work_updates["params"]["id"], "threads.providerUpdates");
    assert_eq!(work_updates["space"], work_watch["id"]);
    assert!(rt.find("provider-auth-cancel").is_none());
    setup_click(&mut rt, "provider-grok");
    assert!(
        rt.find("provider-auth-cancel").is_none() && rx.try_recv().is_err(),
        "background active flow from Personal space must never leak into Work space"
    );
}

fn claude_and_codex() -> Value {
    json!([
        {"id":"claudeAgent","name":"Claude Code","driver":"claudeAgent","available":true,
            "models":[{"slug":"old","name":"Old"},{"slug":"new","name":"New"}]},
        {"id":"codex","name":"Codex","driver":"codex","available":true,
            "models":[{"slug":"astra","name":"Astra"}]}
    ])
}

fn answer_catalogs(rt: &mut Runtime<Window>, rx: &Receiver<Value>, project: &Value) {
    for call in rx.try_iter().collect::<Vec<_>>() {
        match call["params"]["id"].as_str() {
            Some("threads.providers") => reply(rt, &call, claude_and_codex()),
            Some("projects.list") => reply(rt, &call, json!({"projects":[project]})),
            _ => {}
        }
    }
    rt.frame(0.2);
}

#[test]
fn a_new_thread_starts_on_the_model_last_picked_until_its_default_changes() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let project = |model: &str| {
        json!({"id":"p","title":"Project","workspaceRoot":"/repo",
            "defaultModelSelection":{"instanceId":"claudeAgent","model":model}})
    };
    let open = |rt: &mut Runtime<Window>, project: &Value| {
        answer_catalogs(rt, &rx, project);
        setup_click(rt, "t");
        setup_click(rt, "new-thread");
        answer_catalogs(rt, &rx, project);
    };
    let shown = |rt: &Runtime<Window>| element(rt, "model").label.clone();
    let start = |rt: &mut Runtime<Window>, id: &str| {
        rt.click("composer-new");
        rt.paste("Go");
        rx.try_iter().for_each(drop);
        setup_click(rt, "send");
        let create = rx
            .try_iter()
            .find(|call| call["params"]["id"] == "threads.create")
            .expect("threads.create");
        reply(rt, &create, json!({"threadId":id}));
        create["params"]["input"]["modelSelection"]["model"].clone()
    };

    open(&mut rt, &project("old"));
    assert_eq!(shown(&rt).as_deref(), Some("Model: Old"));
    setup_click(&mut rt, "model");
    answer_catalogs(&mut rt, &rx, &project("old"));
    setup_click(&mut rt, "rail-claudeAgent");
    setup_click(&mut rt, "model-new");
    assert_eq!(start(&mut rt, "first"), "new");

    open(&mut rt, &project("old"));
    assert_eq!(
        shown(&rt).as_deref(),
        Some("Model: New"),
        "the next new thread went back to the default model"
    );
    assert_eq!(start(&mut rt, "second"), "new");

    open(&mut rt, &project("old"));
    assert_eq!(shown(&rt).as_deref(), Some("Model: New"));

    open(&mut rt, &project("astra"));
    assert_ne!(
        shown(&rt).as_deref(),
        Some("Model: New"),
        "a default chosen after the pick has to win"
    );
}

#[test]
fn a_running_threads_picker_offers_every_agents_presets_and_leaves_no_room_for_missing_ones() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    let calls = rx.try_iter().collect::<Vec<_>>();
    let prefs = calls
        .iter()
        .find(|call| call["params"]["id"] == "settings.changes")
        .and_then(|call| call["id"].as_str())
        .unwrap()
        .to_owned();
    let mut presets = vec![
        json!({"id":"mine","instanceId":"claudeAgent","model":"new"}),
        json!({"id":"other","instanceId":"codex","model":"astra"}),
    ];
    presets.extend(
        (0..5).map(|n| json!({"id":format!("gone-{n}"),"instanceId":"gone","model":"astra"})),
    );
    deliver(
        &mut rt,
        &prefs,
        json!({"_tag":"Snapshot","settings":[{"id":"threads.modelPresets","value":presets}]}),
    );
    rt.update(|s, _| {
        s.shell
            .script
            .call(
                "sidebar",
                [chunk(
                    "1",
                    json!({"kind":"row.updated","row":{
                        "threadId":"t","projectId":"p","title":"Live","section":"active",
                        "orderKey":"a","updatedAt":"2026-12-17T20:00:00.000Z",
                        "providerInstanceId":"claudeAgent",
                        "modelSelection":{"instanceId":"claudeAgent","model":"old"}
                    }}),
                )],
            )
            .unwrap()
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[{"id":"run","status":"running"}],"visibleTurnItems":[]}}),
    );
    let project = json!({"id":"p","title":"Project","workspaceRoot":"/repo"});
    setup_click(&mut rt, "model");
    answer_catalogs(&mut rt, &rx, &project);
    setup_click(&mut rt, "rail-presets");
    assert!(rt.find("mine").is_some() && rt.find("other").is_some());
    assert!(rt.find("gone-0").is_none());
    let list = rect(&rt, "model-list-presets");
    let last = rect(&rt, "presets-edit");
    let gap = list[1] + list[3] - last[1] - last[3];
    assert!(gap < 31., "{gap}px of empty rows under the last one");
}
