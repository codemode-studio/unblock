use super::{terminal::Shell, *};

#[test]
fn instructions_sent_with_a_message_stay_folded_under_it() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let told = format!(
        "Use automations.create. {}/{}",
        "Ask when it should run. ".repeat(12),
        "folder".repeat(40)
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[
            {"item":{"id":"u","type":"user_message","runId":"r","text":"Set up a task: check CI","context":{"version":1,"records":[
                {"version":1,"contextId":"instructions","kind":"instructions","label":"Instructions","payload":told}
            ]}}},
            {"item":{"id":"plain","type":"user_message","runId":"r2","text":"Thanks"}}
        ]}}),
    );
    rt.frame(0.5);
    assert!(shows(&rt, "Set up a task: check CI") && shows(&rt, "Instructions"));
    assert!(!shows(&rt, &told));
    assert!(rt.find("instructions-plain").is_none());
    rt.click("instructions-u");
    rt.frame(0.5);
    assert!(shows(&rt, &told));
    let [x, _, width, height] = rect(&rt, "instructions-u-text");
    let text = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref() == Some(told.as_str()))
        .unwrap()
        .rect;
    assert!(width <= 460. && height > 80. && text[0] >= x && text[0] + text[2] <= x + width);
    rt.click("instructions-u");
    rt.frame(0.5);
    assert!(!shows(&rt, &told));
}

#[test]
fn pending_command_keeps_typed_approval_and_custom_answers_intact() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[
            {"item":{"id":"u","type":"user_message","runId":"r","text":"Check repo"}}
        ]}}),
    );
    rt.click("model");
    rt.frame(0.2);
    rt.click("model-demo");
    rt.frame(0.2);
    let set_model = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.setModel")
        .expect("pending setModel");
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"run.updated","payload":{"id":"r","ordinal":1,"status":"waiting"}}}),
    );

    let approval = json!({
        "id": "ask-1",
        "type": "approval_request",
        "requestId": "req-1",
        "requestKind": "command",
        "prompt": "Run `git status`?",
        "status": "waiting",
        "runId": "r"
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":approval}}),
    );
    assert!(rt.find("decide-accept").is_some());
    assert!(
        !element(&rt, "decide-accept").focusable,
        "approval action must be disabled while another command is pending"
    );
    assert!(
        !element(&rt, "decide-decline").focusable,
        "decline action must be disabled while another command is pending"
    );
    rt.click("request-req-1");
    rt.paste("Run git diff instead");
    press(&mut rt, rune::Key::Enter);
    assert!(rx.try_recv().is_err(), "must not dispatch while pending");
    assert_eq!(
        rt.state
            .text_fields
            .get("request-req-1")
            .map(|e| e.text.as_str()),
        Some("Run git diff instead"),
        "Rust cleared the typed approval redirect while pending"
    );
    press(&mut rt, rune::Key::Escape);
    assert!(rx.try_recv().is_err());
    assert_eq!(
        rt.state
            .text_fields
            .get("request-req-1")
            .map(|e| e.text.as_str()),
        Some("Run git diff instead")
    );

    reply(&mut rt, &set_model, json!({}));
    assert!(element(&rt, "decide-accept").focusable);
    rt.click("request-req-1");
    press(&mut rt, rune::Key::Enter);
    let respond = rx.try_recv().expect("submit preserved approval redirect");
    assert_eq!(
        respond["params"],
        json!({"id":"threads.respond","input":{"threadId":"t","requestId":"req-1","decision":"decline","feedback":"Run git diff instead"}})
    );

    let question = json!({
        "id": "ask-2",
        "type": "user_input_request",
        "requestId": "req-2",
        "status": "waiting",
        "runId": "r",
        "questions": [{
            "id": "target",
            "question": "Which file?",
            "header": "Choose",
            "options": [{"label": "Readme", "description": "Project readme", "value": "README.md"}]
        }]
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":question}}),
    );
    assert!(
        !element(&rt, "answer").focusable && !element(&rt, "skip").focusable,
        "question actions must be disabled while pending"
    );
    rt.click("request-req-2");
    rt.paste("src/main.rs");
    rt.click("answer");
    rt.frame(0.1);
    press(&mut rt, rune::Key::Enter);
    assert!(rx.try_recv().is_err());
    assert_eq!(
        rt.state
            .text_fields
            .get("request-req-2")
            .map(|e| e.text.as_str()),
        Some("src/main.rs"),
        "typed custom answer was dropped while pending"
    );

    receive(
        &mut rt,
        Data::from_json(&json!({"id":respond["id"],"error":{"message":"Approval expired"}})),
    );
    assert_local_feedback(&rt, "command-error", "Approval expired");
    assert!(
        rect(&rt, "command-error")[1] < rect(&rt, "choice-0")[1],
        "a refusal shows inside the question it refused"
    );
    assert!(rt.find("copy-unsent").is_some());
    assert!(element(&rt, "answer").focusable);
    rt.click("answer");
    rt.frame(0.1);
    let answered = rx.try_recv().expect("submit preserved custom answer");
    assert_eq!(
        answered["params"],
        json!({"id":"threads.respond","input":{"threadId":"t","requestId":"req-2","answers":{"target":"src/main.rs"}}})
    );
}

#[test]
fn a_new_threads_message_is_sent_while_the_window_is_covered() {
    let kernel = Shell::new();
    let (mut rt, _) = drafting(kernel.runtime());
    kernel.connect(&mut rt);
    rt.use_clipboard(&rune::clipboard::memory());
    let prompt = "Check the sync settings.";
    rt.click("composer-new");
    rt.paste(prompt);
    rt.click("send");
    rt.frame(0.1);
    let create = kernel.covered(&mut rt, "threads.create");
    kernel.write(json!({"id":create["id"],"result":{"threadId":"made","worktreePath":"/made"}}));

    let send = kernel.covered(&mut rt, "threads.send");
    assert_eq!(send["params"]["input"]["threadId"], "made");
    assert_eq!(send["params"]["input"]["text"], prompt);
}

#[test]
fn delayed_refusal_preserves_draft_across_new_thread_and_switches() {
    let (mut rt, rx) = live_draft();
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);

    let answer_draft_projects = |rt: &mut Runtime<Window>| {
        for list in rx.try_iter().filter(|f| f["params"]["id"] == "projects.list") {
            reply(
                rt,
                &list,
                json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
            );
        }
    };

    rt.click("composer-new");
    rt.paste("First new prompt");
    rt.click("send");
    rt.frame(0.1);
    let create_a = rx.try_recv().expect("threads.create A");
    assert_eq!(create_a["params"]["id"], "threads.create");
    rt.click("t");
    rt.frame(0.2);
    new_thread_in(&mut rt, "p");
    answer_draft_projects(&mut rt);
    receive(
        &mut rt,
        Data::from_json(&json!({"id":create_a["id"],"error":{"message":"Workspace unavailable"}})),
    );
    assert_eq!(drafts::composer(&rt), "", "refusal landed in another draft");
    assert!(rt.find("send-warning").is_none());
    drafts::open_draft(&mut rt, &rx, "First new prompt");
    assert!(
        shows(&rt, "Workspace unavailable") && rt.find("send-warning").is_some(),
        "delayed threads.create refusal disappeared after draftVersion changed"
    );
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-new")
            .map(|e| e.text.as_str()),
        Some("First new prompt"),
        "delayed threads.create refusal dropped the submitted draft"
    );

    rt.click("send");
    rt.frame(0.1);
    let create_b = rx.try_recv().expect("threads.create B");
    assert_eq!(create_b["params"]["id"], "threads.create");
    rt.click("t");
    rt.frame(0.2);
    let sending = drafts::row_key(&rt, "First new prompt");
    drafts::press_key(&mut rt, &rx, &sending);
    rt.click("composer-new");
    rt.paste("Brand new idea");
    rt.frame(0.1);
    receive(
        &mut rt,
        Data::from_json(&json!({"id":create_b["id"],"error":{"message":"Quota exceeded"}})),
    );
    assert!(shows(&rt, "Quota exceeded") && rt.find("copy-unsent").is_some());
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-new")
            .map(|e| e.text.as_str()),
        Some("Brand new idea"),
        "delayed refusal overwrote newer draft"
    );
    rt.click("copy-unsent");
    rt.frame(0.1);
    assert_eq!(clipboard.content().unwrap().text(), "First new prompt");
    assert!(rt.find("send-warning").is_none());

    rt.click("send");
    rt.frame(0.1);
    let create_c = rx.try_recv().expect("threads.create C");
    rt.click("t");
    rt.frame(0.2);
    receive(
        &mut rt,
        Data::from_json(&json!({"id":create_c["id"],"error":{"message":"Folder missing"}})),
    );
    drafts::open_draft(&mut rt, &rx, "Brand new idea");
    assert!(
        shows(&rt, "Folder missing") && rt.find("send-warning").is_some(),
        "returning to the draft wiped out the refusal notice"
    );

    rt.click("send");
    rt.frame(0.1);
    let create_d = rx.try_recv().expect("threads.create D");
    rt.click("t");
    rt.frame(0.2);
    rt.click("new-thread");
    rt.frame(0.2);
    answer_draft_projects(&mut rt);
    rt.click("composer-new");
    rt.paste("Keep in new draft");
    rt.frame(0.1);
    reply(&mut rt, &create_d, json!({"threadId":"fresh-d"}));
    let send_d = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.send")
        .expect("send submitted prompt to fresh-d");
    assert_send(
        &send_d,
        json!({"threadId":"fresh-d","text":"Brand new idea"}),
    );
    assert_eq!(
        drafts::composer(&rt),
        "Keep in new draft",
        "delayed create success stole the newer composer-new draft"
    );
}

fn next_upload(rt: &mut Runtime<Window>, rx: &Receiver<Value>, ready: &Receiver<()>) -> Value {
    loop {
        if let Ok(request) = rx.try_recv() {
            return request;
        }
        ready
            .recv_timeout(std::time::Duration::from_secs(3))
            .expect("file worker did not wake Rune");
        rt.frame(0.1);
    }
}

pub(super) fn attach_svg(rt: &mut Runtime<Window>, rx: &Receiver<Value>, ready: &Receiver<()>) {
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../assets/brands/github.svg");
    rt.click("attach");
    rt.frame(0.1);
    rt.resolve_file_dialog_files(Some(vec![file])).unwrap();
    rt.frame(0.1);
    let begin = next_upload(rt, rx, ready);
    reply(rt, &begin, json!({"attachmentId":"att-1","missing":[0]}));
    let chunk_req = next_upload(rt, rx, ready);
    reply(rt, &chunk_req, json!({"missing":0}));
    let finish = next_upload(rt, rx, ready);
    reply(
        rt,
        &finish,
        json!({"attachment":{"name":"github.svg","id":"att-1","type":"file"}}),
    );
    assert!(rt.find("attachment-0").is_some());
    assert!(element(rt, "remove-attachment-0").focusable);
}

#[test]
fn attachment_chips_stay_visible_while_busy() {
    use std::sync::Arc;
    let (mut rt, rx) = live_runtime();
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    attach_svg(&mut rt, &rx, &ready);
    rt.click("model");
    rt.frame(0.2);
    rt.click("model-demo");
    rt.frame(0.2);
    let set_model = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.setModel")
        .expect("setModel");
    assert!(
        rt.find("attachment-0").is_some(),
        "attachment chip vanished while setModel was pending"
    );
    assert!(
        !element(&rt, "remove-attachment-0").focusable,
        "remove button should be disabled while busy"
    );
    reply(&mut rt, &set_model, json!({}));
    assert!(rt.find("attachment-0").is_some());
    assert!(element(&rt, "remove-attachment-0").focusable);

    rt.click("attach");
    rt.frame(0.1);
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../assets/brands/github.svg");
    rt.resolve_file_dialog_files(Some(vec![file])).unwrap();
    rt.frame(0.1);
    let begin2 = next_upload(&mut rt, &rx, &ready);
    assert!(
        rt.find("attachment-0").is_some(),
        "existing attachment chip vanished while uploading another file"
    );
    assert!(element(&rt, "remove-attachment-0").focusable);
    reply(
        &mut rt,
        &begin2,
        json!({"attachmentId":"att-2","missing":[]}),
    );
    let finish2 = next_upload(&mut rt, &rx, &ready);
    reply(
        &mut rt,
        &finish2,
        json!({"attachment":{"name":"github.svg","id":"att-2","type":"file"}}),
    );
    assert!(rt.find("attachment-0").is_some() && rt.find("attachment-1").is_some());
}

#[test]
fn steer_and_queue_disable_when_composer_is_busy() {
    let (mut rt, rx, _) = active_thread();
    let primary = rune::Mods {
        cmd: true,
        ..Default::default()
    };
    rt.click("composer-t");
    rt.paste("First steer");
    press(&mut rt, rune::Key::Enter);
    let first = rx.try_recv().expect("first steer send");
    assert_send(&first, json!({"threadId":"t","text":"First steer"}));

    assert!(
        !element(&rt, "interrupt").focusable,
        "Stop must be disabled while another command is pending"
    );
    rt.click("interrupt");
    rt.frame(0.1);
    assert!(rx.try_recv().is_err());

    rt.click("composer-t");
    rt.paste("Second steer");
    rt.frame(0.1);
    assert!(
        rt.find("send").is_none(),
        "Steer button must not be active while pending"
    );
    let disabled_steer = element(&rt, "send-disabled");
    assert_eq!(disabled_steer.label.as_deref(), Some("Steer"));
    assert!(!disabled_steer.focusable);

    rt.update(|s, tx| modifiers(s, primary, tx));
    rt.frame(0.1);
    assert!(
        rt.find("send").is_none(),
        "Queue button must not be active while pending"
    );
    let disabled_queue = element(&rt, "send-disabled");
    assert_eq!(disabled_queue.label.as_deref(), Some("Queue"));
    assert!(!disabled_queue.focusable);

    press(&mut rt, rune::Key::Enter);
    rt.key(rune::KeyEvent {
        key: rune::Key::Enter,
        mods: primary,
    });
    rt.frame(0.1);
    assert!(rx.try_recv().is_err());
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-t")
            .map(|e| e.text.as_str()),
        Some("Second steer")
    );

    reply(
        &mut rt,
        &first,
        json!({"messageId":"m-1","delivery":"steered","runId":"run"}),
    );
    assert_eq!(element(&rt, "send").label.as_deref(), Some("Queue"));
    assert!(element(&rt, "send").focusable);
    rt.update(|s, tx| modifiers(s, rune::Mods::default(), tx));
    rt.frame(0.1);
    assert_eq!(element(&rt, "send").label.as_deref(), Some("Steer"));
    rt.click("send");
    rt.frame(0.1);
    let second = rx.try_recv().expect("second steer send");
    assert_send(&second, json!({"threadId":"t","text":"Second steer"}));
    reply(
        &mut rt,
        &second,
        json!({"messageId":"m-2","delivery":"steered","runId":"run"}),
    );

    use std::sync::Arc;
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../assets/brands/github.svg");
    rt.click("attach");
    rt.frame(0.1);
    rt.resolve_file_dialog_files(Some(vec![file])).unwrap();
    rt.frame(0.1);
    let begin = loop {
        if let Ok(req) = rx.try_recv() {
            break req;
        }
        ready
            .recv_timeout(std::time::Duration::from_secs(3))
            .expect("file worker did not wake Rune");
        rt.frame(0.1);
    };
    assert_eq!(begin["params"]["id"], "threads.attachmentBegin");
    assert!(
        element(&rt, "interrupt").focusable,
        "Stop should stay active while uploading with no command pending"
    );
    rt.click("composer-t");
    rt.paste("Uploading steer");
    rt.frame(0.1);
    assert!(
        rt.find("send").is_none() && !element(&rt, "send-disabled").focusable,
        "Steer must be disabled while attachment upload is in progress"
    );
    reply(
        &mut rt,
        &begin,
        json!({"attachmentId":"att-run","missing":[]}),
    );
    let finish = rx.try_recv().expect("attachmentFinish");
    reply(
        &mut rt,
        &finish,
        json!({"attachment":{"name":"github.svg","id":"att-run","type":"file"}}),
    );
    assert!(element(&rt, "send").focusable);
}

#[test]
fn provider_model_slug_collisions_stay_distinct_including_presets() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    rt.click("model");
    rt.frame(0.2);
    let providers_req = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.providers")
        .expect("refresh providers");
    reply(
        &mut rt,
        &providers_req,
        json!([
            {
                "id": "claude-direct",
                "name": "Claude Direct",
                "driver": "claudeAgent",
                "available": true,
                "models": [{"slug": "sonnet-5", "name": "Sonnet 5"}]
            },
            {
                "id": "claude-proxy",
                "name": "Claude Proxy",
                "driver": "claudeAgent",
                "available": true,
                "models": [{"slug": "sonnet-5", "name": "Sonnet 5"}]
            }
        ]),
    );
    rt.click("model-search-0");
    rt.paste("sonnet");
    rt.frame(0.2);
    let keys: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting)
        .filter_map(|e| e.key)
        .collect();
    let unique: std::collections::HashSet<_> = keys.iter().collect();
    assert_eq!(
        keys.len(),
        unique.len(),
        "duplicate element keys on screen for colliding provider model slugs: {keys:?}"
    );
    press(&mut rt, rune::Key::Down);
    assert_eq!(
        focused(&rt).as_deref(),
        Some("model-claude-direct:sonnet-5"),
        "Down from search should focus first disambiguated model"
    );
    rt.click("model-claude-proxy:sonnet-5");
    rt.frame(0.2);
    let chosen = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.setModel")
        .expect("setModel for second provider");
    assert_eq!(
        chosen["params"]["input"]["modelSelection"],
        json!({"instanceId":"claude-proxy","model":"sonnet-5"})
    );

    let mut session: Value =
        serde_json::from_str(include_str!("../../../fixtures/session.json")).unwrap();
    session["presets"] = json!([
        {"provider": "claudeAgent", "slug": "shared-model", "options": {}},
        {"provider": "codex", "slug": "shared-model", "options": {}}
    ]);
    let colliding_providers = Data::from_json(&json!([
        {
            "id": "claudeAgent",
            "name": "Claude",
            "driver": "claudeAgent",
            "available": true,
            "models": [{"slug": "shared-model", "name": "Shared Model"}]
        },
        {
            "id": "codex",
            "name": "Codex",
            "driver": "codex",
            "available": true,
            "models": [{"slug": "shared-model", "name": "Shared Model"}]
        }
    ]));
    let mut demo = runtime(Window::fixture(
        shell_sources(desktop()),
        serde_json::from_str(include_str!("../../../fixtures/threads.sidebar.json")).unwrap(),
        serde_json::from_str(include_str!("../../../fixtures/bots.list.json")).unwrap(),
        session,
        colliding_providers,
    ));
    demo.click("thread-003");
    demo.frame(0.3);
    demo.click("model");
    demo.frame(0.2);
    demo.click("presets-edit");
    demo.frame(0.2);
    demo.click("preset-1-model");
    demo.frame(0.2);
    let preset_menu_prefix = format!("{}/", element(&demo, "preset-1-model-menu").path);
    let preset_keys: Vec<_> = demo
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.path.starts_with(&preset_menu_prefix))
        .filter_map(|e| e.key)
        .collect();
    let unique_preset_keys: std::collections::HashSet<_> = preset_keys.iter().collect();
    assert_eq!(
        preset_keys.len(),
        unique_preset_keys.len(),
        "duplicate element keys in preset editor model dropdown: {preset_keys:?}"
    );
    assert!(preset_keys.contains(&"preset-1-model-claudeAgent:shared-model".to_string()));
    assert!(preset_keys.contains(&"preset-1-model-codex:shared-model".to_string()));
    demo.click("preset-1-model-codex:shared-model");
    demo.frame(0.2);
    demo.click("presets-back");
    demo.frame(0.2);
    demo.click("preset-1");
    demo.frame(0.2);
    assert!(demo.find("model-menu").is_none());
}

#[test]
fn composer_model_shows_effort_and_speed_once_its_agent_finishes_checking() {
    let (mut rt, rx) = live_runtime();
    let (stream, agents) = follow_thread(&mut rt, &rx);
    answer_projects(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    assert!(
        rt.find("model-effort").is_none(),
        "the agent is still being checked, so its model's effort is unknown"
    );
    let checked = json!([{
        "id":"scripted","name":"Scripted","driver":"scripted","available":true,
        "models":[{"slug":"scripted-model","name":"Scripted model","capabilities":{"optionDescriptors":[
          {"id":"reasoningEffort","type":"select","label":"Reasoning","currentValue":"medium","options":[
            {"id":"low","label":"Low"},{"id":"medium","label":"Medium","isDefault":true}
          ]},
          {"id":"serviceTier","type":"select","label":"Service Tier","currentValue":"default","options":[
            {"id":"default","label":"Standard","isDefault":true},{"id":"priority","label":"Fast"}
          ]}
        ]}}]
    }]);
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":agents,"chunk":true,"result":[{"sequence":2,"item":checked}]}),
        ),
    );
    assert_eq!(
        element(&rt, "model").label.as_deref(),
        Some("Model: Scripted model, Medium · Standard"),
        "the chip shows the default effort and speed as soon as the agent is checked"
    );
    assert_eq!(element(&rt, "model-effort").text.as_deref(), Some("Medium"));
    assert!(rt.find("model-mode-standard").is_some());
    assert!(
        rx.try_iter()
            .all(|call| call["params"]["id"] != "threads.providers"),
        "the chip does not wait for the picker to read the agents again"
    );
}

#[test]
fn save_current_as_preset_shows_only_when_no_preset_has_the_same_effort_and_speed() {
    let (mut rt, rx) = live_runtime();
    let (stream, agents) = follow_thread(&mut rt, &rx);
    let mut prefs = None;
    for call in rx.try_iter().collect::<Vec<_>>() {
        match call["params"]["id"].as_str() {
            Some("bots.all") => list_bots(&mut rt, call["id"].as_str().unwrap(), json!([])),
            Some("projects.list") => reply(
                &mut rt,
                &call,
                json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
            ),
            Some("settings.changes") => prefs = call["id"].as_str().map(str::to_owned),
            _ => {}
        }
    }
    let defaults = json!({"id":"defaults","instanceId":"scripted","model":"scripted-model","options":[
        {"id":"reasoningEffort","value":"medium"},{"id":"serviceTier","value":"default"},{"id":"fastMode","value":false}
    ]});
    deliver(
        &mut rt,
        &prefs.expect("settings.changes subscription"),
        json!({"_tag":"Snapshot","settings":[{"id":"threads.modelPresets","value":[defaults]}]}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    let catalog = json!([{
        "id":"scripted","name":"Scripted","driver":"scripted","available":true,
        "models":[{"slug":"scripted-model","name":"Scripted model","capabilities":{"optionDescriptors":[
          {"id":"reasoningEffort","type":"select","label":"Reasoning","currentValue":"medium","options":[
            {"id":"low","label":"Low"},{"id":"medium","label":"Medium","isDefault":true}
          ]},
          {"id":"serviceTier","type":"select","label":"Service Tier","currentValue":"default","options":[
            {"id":"default","label":"Standard","isDefault":true},{"id":"priority","label":"Fast"}
          ]},
          {"id":"fastMode","type":"boolean","label":"Fast"}
        ]}}]
    }]);
    deliver(&mut rt, &agents, catalog.clone());
    rt.click("model");
    rt.frame(0.2);
    let refresh = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.providers")
        .expect("refresh providers");
    reply(&mut rt, &refresh, catalog);
    let icons = |rt: &Runtime<Window>| {
        let row = element(rt, "defaults").path + "/";
        rt.elements()
            .iter()
            .filter(|e| !e.exiting && e.role == "icon" && e.path.starts_with(&row))
            .count()
    };
    let checked = icons(&rt);
    assert!(
        rt.find("presets-save-current").is_none(),
        "a thread left on the model's defaults is the preset that spells them out"
    );
    rt.click("effort");
    rt.frame(0.2);
    rt.click("effort-low");
    rt.frame(0.2);
    assert!(
        rt.find("presets-save-current").is_some(),
        "a different effort can be saved"
    );
    assert_eq!(icons(&rt), checked - 1, "the preset is no longer checked");
}

#[test]
fn live_presets_follow_settings_and_save_pick_reorder_and_remove_through_commands() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    let mut prefs = None;
    for call in rx.try_iter().collect::<Vec<_>>() {
        match call["params"]["id"].as_str() {
            Some("bots.all") => list_bots(&mut rt, call["id"].as_str().unwrap(), json!([])),
            Some("projects.list") => reply(
                &mut rt,
                &call,
                json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
            ),
            Some("settings.changes") => prefs = call["id"].as_str().map(str::to_owned),
            _ => {}
        }
    }
    let prefs = prefs.expect("settings.changes subscription");
    let deep = json!({"id":"deep","name":"Deep","instanceId":"agent","model":"demo","options":[{"id":"effort","value":"high"}]});
    let quick = json!({"id":"quick","instanceId":"agent","model":"demo","options":[{"id":"effort","value":"low"},{"id":"fastMode","value":true}]});
    deliver(
        &mut rt,
        &prefs,
        json!({"_tag":"Snapshot","settings":[{"id":"threads.modelPresets","value":[deep, quick]}]}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    let catalog = json!([{
        "id":"agent","name":"Demo","driver":"codex","available":true,
        "models":[{"slug":"demo","name":"Demo model","capabilities":{"optionDescriptors":[
          {"id":"effort","type":"select","label":"Effort","options":[{"id":"low","label":"Low"},{"id":"high","label":"High"}]},
          {"id":"fastMode","type":"boolean","label":"Fast"}
        ]}}]
    }]);
    let open = |rt: &mut Runtime<Window>| {
        rt.click("model");
        rt.frame(0.2);
        let refresh = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "threads.providers")
            .expect("refresh providers");
        reply(rt, &refresh, catalog.clone());
    };
    let top = |rt: &Runtime<Window>, key: &str| rect(rt, key)[1];

    open(&mut rt);
    assert!(
        top(&rt, "deep") < top(&rt, "quick"),
        "the picker opens on saved presets in their saved order"
    );
    assert!(shows(&rt, "Deep"), "a named preset shows its name");
    rt.click("quick");
    rt.frame(0.2);
    let set_model = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.setModel")
        .expect("picking a preset sets the thread's model");
    assert_eq!(
        set_model["params"]["input"]["modelSelection"],
        json!({"instanceId":"agent","model":"demo","options":[{"id":"effort","value":"low"},{"id":"fastMode","value":true}]})
    );
    assert!(rt.find("model-menu").is_none());

    open(&mut rt);
    rt.click("presets-edit");
    rt.frame(0.2);
    assert!(
        rt.find("presets-reset").is_none(),
        "inherited presets have no space override to reset"
    );
    let (x, y) = rt.find("deep-grip").unwrap();
    rt.pointer_down(x, y);
    for step in 1..=5 {
        rt.pointer_move(x, y + step as f32 * 10.);
        rt.frame(0.016);
    }
    rt.pointer_up(x, y + 50.);
    rt.frame(0.3);
    let reorder = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.reorderPresets")
        .expect("a drag saves the new order");
    assert_eq!(
        reorder["params"],
        json!({"id":"threads.reorderPresets","input":{"ids":["quick","deep"]}})
    );
    assert!(
        top(&rt, "quick-grip") < top(&rt, "deep-grip"),
        "the new order shows before the kernel answers"
    );
    receive(
        &mut rt,
        Data::from_json(&json!({"id":reorder["id"],"error":{"message":"Refused"}})),
    );
    assert!(
        top(&rt, "deep-grip") < top(&rt, "quick-grip"),
        "a refused reorder puts the saved order back"
    );

    let (x, y) = rt.find("deep-grip").unwrap();
    rt.pointer_down(x, y);
    for step in 1..=5 {
        rt.pointer_move(x, y + step as f32 * 10.);
        rt.frame(0.016);
    }
    rt.pointer_up(x, y + 50.);
    rt.frame(0.3);
    let reorder = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.reorderPresets")
        .expect("a second drag saves again");
    reply(&mut rt, &reorder, json!({"presets":[quick, deep]}));
    deliver(
        &mut rt,
        &prefs,
        json!({"_tag":"Changed","setting":{"id":"threads.modelPresets","value":[quick, deep],"layer":"space"}}),
    );
    assert!(top(&rt, "quick-grip") < top(&rt, "deep-grip"));
    rt.click("presets-reset");
    rt.frame(0.2);
    let reset = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.resetPresets")
        .expect("reset restores the inherited presets");
    assert_eq!(reset["params"]["input"], json!({}));
    assert!(
        rt.find("deep-grip").is_some(),
        "keep the list visible while reset is pending"
    );
    reply(&mut rt, &reset, json!({"presets":[deep, quick]}));
    deliver(
        &mut rt,
        &prefs,
        json!({"_tag":"Changed","setting":{"id":"threads.modelPresets","value":[deep, quick],"layer":"user"}}),
    );
    assert!(rt.find("presets-reset").is_none());
    assert!(top(&rt, "deep-grip") < top(&rt, "quick-grip"));

    rt.click("deep-delete");
    rt.frame(0.2);
    let remove = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.removePreset")
        .expect("delete removes the preset in the kernel");
    assert_eq!(remove["params"]["input"], json!({"id":"deep"}));
    assert!(rt.find("deep-grip").is_none());

    rt.click("presets-add");
    rt.frame(0.2);
    let save = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.savePreset")
        .expect("add saves the current choice as a preset");
    assert_eq!(
        save["params"]["input"],
        json!({"instanceId":"agent","model":"demo","options":[{"id":"effort","value":"low"},{"id":"fastMode","value":true}]})
    );
}

#[test]
fn hiding_models_updates_composer_picker_and_presets_editor_model_dropdown_in_real_time() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    let mut prefs = None;
    for call in rx.try_iter().collect::<Vec<_>>() {
        match call["params"]["id"].as_str() {
            Some("bots.all") => list_bots(&mut rt, call["id"].as_str().unwrap(), json!([])),
            Some("projects.list") => reply(
                &mut rt,
                &call,
                json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
            ),
            Some("settings.changes") => prefs = call["id"].as_str().map(str::to_owned),
            _ => {}
        }
    }
    let prefs = prefs.expect("settings.changes subscription");
    let deep = json!({"id":"deep","name":"Deep","instanceId":"agent","model":"demo"});
    deliver(
        &mut rt,
        &prefs,
        json!({"_tag":"Snapshot","settings":[
            {"id":"threads.modelPresets","value":[deep]},
            {"id":"threads.hiddenModels","value":{}}
        ]}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    let catalog = json!([{
        "id":"agent","name":"Demo","driver":"codex","available":true,
        "models":[
            {"slug":"demo","name":"Demo model"},
            {"slug":"hidden-one","name":"Hidden model"},
            {"slug":"old-one","name":"Old model","isLegacy":true}
        ]
    }]);

    rt.click("model");
    rt.frame(0.2);
    let refresh = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.providers")
        .expect("refresh providers");
    reply(&mut rt, &refresh, catalog);
    rt.click("rail-agent");
    rt.frame(0.2);
    assert!(rt.find("model-demo").is_some());
    assert!(rt.find("model-hidden-one").is_some());
    assert!(
        rt.find("model-old-one").is_none(),
        "legacy models start hidden"
    );

    // Live settings update hides hidden-one immediately while the picker is open.
    deliver(
        &mut rt,
        &prefs,
        json!({"_tag":"Changed","setting":{"id":"threads.hiddenModels","value":{"agent":["hidden-one","+old-one"]},"layer":"space"}}),
    );
    assert!(rt.find("model-demo").is_some());
    assert!(
        rt.find("model-hidden-one").is_none(),
        "hiding a model updates the open composer model picker immediately"
    );
    assert!(
        rt.find("model-old-one").is_some(),
        "showing a legacy model updates the open composer model picker immediately"
    );

    // Preset row model selector in Edit presets also shows only visible models.
    rt.click("rail-presets");
    rt.frame(0.2);
    rt.click("presets-edit");
    rt.frame(0.2);
    rt.click("deep-model");
    rt.frame(0.2);
    assert!(rt.find("deep-model-demo").is_some());
    assert!(
        rt.find("deep-model-hidden-one").is_none(),
        "preset row model dropdown omits hidden models"
    );
}

#[test]
fn send_recovery_clears_confirmed_ids_outside_bounded_history_without_flicker() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let empty = json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}});
    let bounded_items: Vec<Value> = (10..51)
        .map(|i| {
            json!({"item": {"id": format!("m{i}"), "messageId": format!("sent:m{i}"), "type": "user_message", "runId": format!("r{i}"), "text": if i == 50 { "Much later turn".into() } else { format!("Later turn {i}") }}})
        })
        .collect();
    let bounded = json!({
        "kind": "snapshot",
        "hasMoreHistory": true,
        "historyCursor": "older-cursor",
        "projection": {
            "runs": [],
            "visibleTurnItems": bounded_items
        }
    });
    deliver(&mut rt, &stream, empty.clone());

    rt.click("composer-t");
    rt.paste("Old confirmed prompt");
    press(&mut rt, rune::Key::Enter);
    let send_a = rx.try_recv().unwrap();
    assert!(rt.find("user-pending").is_some());
    offline(&mut rt);
    assert!(rt.find("user-pending").is_some());
    let stream = connect_thread(&mut rt, &rx);
    deliver(&mut rt, &stream, bounded.clone());
    let check_a = rx.try_recv().expect("checkSend on reconnect");
    answer_projects(&mut rt, &rx);
    assert_eq!(check_a["params"]["id"], "threads.checkSend");
    assert_eq!(
        check_a["params"]["input"]["messageId"],
        send_a["params"]["input"]["messageId"]
    );
    rt.click("composer-t");
    rt.paste("Newer draft A");
    rt.frame(0.1);
    reply(
        &mut rt,
        &check_a,
        json!({"messageId":"sent:old","recorded":true}),
    );
    assert!(
        rt.find("user-pending").is_none(),
        "send recovery stayed stuck on user-pending for confirmed ID outside bounded history"
    );
    assert!(rt.find("send-warning").is_none());
    assert!(shows(&rt, "Much later turn"));
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-t")
            .map(|e| e.text.as_str()),
        Some("Newer draft A"),
        "confirmed recovery lost newer draft"
    );
    offline(&mut rt);
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, bounded.clone());
    assert!(rx.try_recv().is_err());

    rt.update(|s, _| s.text_fields.get_mut("composer-t").unwrap().clear());
    rt.click("composer-t");
    rt.paste("Latest online prompt");
    press(&mut rt, rune::Key::Enter);
    let send_b = rx.try_recv().unwrap();
    reply(
        &mut rt,
        &send_b,
        json!({"messageId":"sent:latest","delivery":"started","runId":"r51"}),
    );
    assert!(
        rt.find("user-pending").is_some(),
        "online send flickered user-pending away on bounded thread before stream event arrived"
    );
    rt.click("composer-t");
    rt.paste("Newer draft B");
    offline(&mut rt);
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, bounded);
    assert!(
        rt.find("user-pending").is_none(),
        "confirmed submission stayed stuck after reconnect outside bounded history"
    );
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-t")
            .map(|e| e.text.as_str()),
        Some("Newer draft B")
    );
    assert!(rx.try_recv().is_err());

    rt.update(|s, _| s.text_fields.get_mut("composer-t").unwrap().clear());
    rt.click("composer-t");
    rt.paste("Reverse order prompt");
    press(&mut rt, rune::Key::Enter);
    let _send_c = rx.try_recv().unwrap();
    offline(&mut rt);
    let stream = connect_thread(&mut rt, &rx);
    let check_c = rx.try_recv().expect("checkSend before snapshot");
    answer_projects(&mut rt, &rx);
    rt.click("composer-t");
    rt.paste("Newer draft C");
    reply(
        &mut rt,
        &check_c,
        json!({"messageId":"sent:reverse","recorded":true}),
    );
    assert!(
        rt.find("user-pending").is_some(),
        "must not drop user-pending before snapshot loads"
    );
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "hasMoreHistory": true,
            "historyCursor": "older-cursor-2",
            "projection": { "runs": [], "visibleTurnItems": bounded_items }
        }),
    );
    assert!(
        rt.find("user-pending").is_none(),
        "must clear confirmed recovery once bounded snapshot arrives"
    );
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-t")
            .map(|e| e.text.as_str()),
        Some("Newer draft C")
    );
    assert!(rx.try_recv().is_err());
}

#[test]
fn find_reuses_entries_and_pages_and_skips_whitespace_waste() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","hasMoreHistory":true,"historyCursor":"cur-old","projection":{"runs":[],"visibleTurnItems":[
            {"item":{"id":"m1","messageId":"msg-1","type":"user_message","runId":"r1","text":"retry once and retry twice"}},
            {"item":{"id":"m2","messageId":"msg-2","type":"assistant_message","runId":"r1","text":"retry thrice"}}
        ]}}),
    );
    let _ = rx.try_iter().collect::<Vec<_>>();

    find_shortcut(&mut rt);
    rt.paste("retry");
    rt.frame(0.1);
    let search = rx.try_recv().expect("initial threads.find");
    assert_eq!(search["params"]["id"], "threads.find");
    reply(
        &mut rt,
        &search,
        json!({
            "snapshotSequence": 10,
            "totalMatches": 5,
            "activeIndex": 0,
            "match": {"entryId": "msg-1", "runId": "r1", "occurrence": 0, "position": 10},
            "entries": [
                {"entryId": "msg-old", "runId": "r0", "startIndex": 0, "count": 2, "position": 1, "historyCursor": "page-old"},
                {"entryId": "msg-1", "runId": "r1", "startIndex": 2, "count": 2, "position": 10},
                {"entryId": "msg-2", "runId": "r1", "startIndex": 4, "count": 1, "position": 11}
            ]
        }),
    );

    rt.paste(" ");
    rt.frame(0.1);
    assert!(
        rx.try_recv().is_err(),
        "trailing whitespace triggered a redundant threads.find request"
    );

    rt.click("thread-find-next");
    rt.frame(0.1);
    let hist = rx.try_recv().expect("fetch older page once");
    assert_eq!(
        hist["params"],
        json!({"id":"threads.history","input":{"threadId":"t","cursor":"page-old"}}),
        "expected threads.history without a redundant threads.find"
    );
    reply(
        &mut rt,
        &hist,
        json!({"items":[
            {"item":{"id":"old-1","messageId":"msg-old","type":"assistant_message","runId":"r0","text":"retry early and retry again"}}
        ]}),
    );
    assert_eq!(
        element(&rt, "thread-match-count").text.as_deref(),
        Some("2 / 5")
    );

    rt.click("thread-find-previous");
    rt.frame(0.1);
    assert!(
        rx.try_recv().is_err(),
        "stepping to another match on the same cached history page wasted an RPC"
    );
    assert_eq!(
        element(&rt, "thread-match-count").text.as_deref(),
        Some("1 / 5")
    );

    for expected in ["2 / 5", "3 / 5", "4 / 5", "5 / 5"] {
        rt.click("thread-find-next");
        rt.frame(0.1);
        assert!(
            rx.try_recv().is_err(),
            "stepping within cached entries sent a wasted RPC for {expected}"
        );
        assert_eq!(
            element(&rt, "thread-match-count").text.as_deref(),
            Some(expected)
        );
    }

    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
            "id":"m3","messageId":"msg-3","type":"assistant_message","runId":"r2","text":"retry updated"
        }}}),
    );
    rt.click("thread-find-next");
    rt.frame(0.1);
    let refreshed = rx
        .try_recv()
        .expect("stream change must invalidate cached entries and refresh threads.find");
    assert_eq!(refreshed["params"]["id"], "threads.find");
}

#[test]
fn text_delta_streams_incrementally_across_paragraphs() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut rows: Vec<Value> = (0..100)
        .flat_map(|i| {
            [
                json!({"item":{"id":format!("u{i}"),"runId":format!("r{i}"),"type":"user_message","text":format!("Question {i} about streaming performance")}}),
                json!({"item":{"id":format!("a{i}"),"runId":format!("r{i}"),"type":"assistant_message","phase":"final_answer","text":format!("Answer {i} paragraph one.\n\nAnswer {i} paragraph two with `code` and **bold**.")}}),
            ]
        })
        .collect();
    rows.push(json!({"item":{"id":"u-live","runId":"r-live","type":"user_message","text":"Stream a long answer"}}));
    rows.push(json!({"item":{"id":"a-live","runId":"r-live","type":"assistant_message","streaming":true,"status":"running","text":""}}));
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r-live","ordinal":101,"status":"running","startedAt":"2026-01-01T00:00:00.000Z"}],
            "visibleTurnItems": rows
        }}),
    );
    rt.frame(0.2);

    let chunks: Vec<String> = (0..120)
        .map(|i| match i {
            0 => "Intro".into(),
            40 => "\n".into(),
            41 => "\nSecond".into(),
            80 => "   \n\nThird paragraph".into(),
            _ => format!(" w{i}"),
        })
        .collect();

    let mut offset = 0usize;
    let mut expected = String::new();
    for chunk_text in &chunks {
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"text-delta","live":true,"target":"turn-item","id":"a-live","offset":offset,"chunk":chunk_text}),
        );
        offset += chunk_text.len();
        expected.push_str(chunk_text);
    }

    let expected_paras: Vec<&str> = expected
        .split("\n\n")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    assert_eq!(expected_paras.len(), 3);
    assert!(shows(&rt, expected_paras[2]));
    assert!(rt.find("working-pill").is_some());

    deliver(
        &mut rt,
        &stream,
        json!({"kind":"text-delta","live":true,"target":"turn-item","id":"a-live","offset":offset,"chunk":"!","done":true}),
    );
    let final_para = format!("{}!", expected_paras[2]);
    assert!(shows(&rt, &final_para));
}

#[test]
fn streamed_text_redraws_the_thread_without_its_header() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"running","startedAt":"2026-01-01T00:00:00.000Z"}],
            "visibleTurnItems":[
                {"item":{"id":"u","runId":"r","type":"user_message","text":"Stream an answer"}},
                {"item":{"id":"a","runId":"r","type":"assistant_message","streaming":true,"status":"running","text":"One"}}
            ]
        }}),
    );
    let drawn = rt.state.rows.drawn();
    let delta = |offset: usize, chunk: &str| json!({"kind":"text-delta","live":true,"target":"turn-item","id":"a","offset":offset,"chunk":chunk});
    deliver(&mut rt, &stream, delta(3, " two"));
    assert!(shows(&rt, "One two"));
    deliver(&mut rt, &stream, delta(7, " three"));
    assert!(shows(&rt, "One two three"));
    assert_eq!(rt.state.rows.drawn() - drawn, 2);

    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"node.updated","payload":{"id":"n","runId":"r"}}}),
    );
    assert_eq!(rt.state.rows.drawn() - drawn, 3);

    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"thread.metadata-updated","payload":{
            "id":"t","title":"Renamed","autoSettleDisabledAt":"2026-01-01T00:00:00.000Z"
        }}}),
    );
    assert_eq!(rt.state.rows.drawn() - drawn, 5);
    rt.click("composer-t");
    press(&mut rt, rune::Key::Text("x".into()));
    assert_eq!(element(&rt, "send").label.as_deref(), Some("Send"));
}

#[test]
fn a_work_row_update_keeps_the_header_and_the_composer_until_a_request_arrives() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let tool = |status: &str| json!({"id":"c","runId":"r","type":"command_execution","status":status,"title":"Run check","input":"vp run check"});
    let update = |payload: Value| json!({"kind":"event","event":{"type":"turn-item.updated","payload":payload}});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"running","startedAt":"2026-01-01T00:00:00.000Z"}],
            "visibleTurnItems":[
                {"item":{"id":"u","runId":"r","type":"user_message","text":"Check the upload"}},
                {"item":tool("running")}
            ]
        }}),
    );
    let drawn = rt.state.rows.drawn();
    deliver(&mut rt, &stream, update(tool("completed")));
    deliver(
        &mut rt,
        &stream,
        update(
            json!({"id":"a","runId":"r","type":"assistant_message","status":"completed","text":"The upload works."}),
        ),
    );
    assert!(shows(&rt, "The upload works."));
    assert_eq!(
        rt.state.rows.drawn() - drawn,
        2,
        "each work row redraws the thread alone"
    );
    rt.click("composer-t");
    press(&mut rt, rune::Key::Text("x".into()));
    assert_eq!(element(&rt, "send").label.as_deref(), Some("Send"));
    assert_eq!(
        rt.state.rows.drawn() - drawn,
        2,
        "typing redraws neither the thread nor its header"
    );

    deliver(
        &mut rt,
        &stream,
        update(json!({
            "id":"ask","runId":"r","type":"approval_request","status":"waiting",
            "requestId":"req","requestKind":"command","prompt":"Run `git status`?"
        })),
    );
    assert_eq!(rt.state.rows.drawn() - drawn, 4);
    assert!(rt.find("decide-accept").is_some());
}

#[test]
fn a_tool_update_redraws_its_row_and_no_settled_answer() {
    let redrawn = |answers: usize| {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let mut rows = vec![
            json!({"item":{"id":"u","runId":"r","type":"user_message","text":"Check the upload"}}),
        ];
        rows.extend((0..answers).map(|i| {
            json!({"item":{"id":format!("a{i}"),"runId":"r","type":"assistant_message","status":"completed","text":format!("Step {i} is done.")}})
        }));
        let tool = |status: &str| json!({"id":"c","runId":"r","type":"command_execution","status":status,"title":"Run check","input":"vp run check"});
        rows.push(json!({"item":tool("running")}));
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{
                "runs":[{"id":"r","ordinal":1,"status":"running","startedAt":"2026-01-01T00:00:00.000Z"}],
                "visibleTurnItems": rows
            }}),
        );
        assert!(shows(&rt, &format!("Step {} is done.", answers - 1)));
        let calls = rt.state.rows.script.metrics().vm_calls;
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":"turn-item.updated","payload":tool("completed")}}),
        );
        rt.state.rows.script.metrics().vm_calls - calls
    };
    assert_eq!(redrawn(1), redrawn(5));
}

#[test]
fn a_starting_turn_redraws_no_settled_answer() {
    let redrawn = |answers: usize| {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let mut rows = vec![
            json!({"item":{"id":"u","runId":"r","type":"user_message","text":"Check the upload"}}),
        ];
        rows.extend((0..answers).map(|i| {
            json!({"item":{"id":format!("a{i}"),"runId":"r","type":"assistant_message","status":"completed","text":format!("Step {i} is done.")}})
        }));
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{
                "runs":[{"id":"r","ordinal":1,"status":"completed","startedAt":"2026-01-01T00:00:00.000Z"}],
                "visibleTurnItems": rows
            }}),
        );
        assert!(shows(&rt, "Step 0 is done."));
        let calls = rt.state.rows.script.metrics().vm_calls;
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":"run.created","payload":{
                "id":"r2","ordinal":2,"status":"running","startedAt":"2026-01-01T00:01:00.000Z"
            }}}),
        );
        assert!(rt.find("working-pill").is_some());
        rt.state.rows.script.metrics().vm_calls - calls
    };
    assert_eq!(redrawn(1), redrawn(5));
}

#[test]
fn an_answer_drawn_while_a_command_is_pending_can_be_forked_after_it() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"completed","startedAt":"2026-01-01T00:00:00.000Z"}],
            "visibleTurnItems":[
                {"item":{"id":"u","runId":"r","type":"user_message","text":"Check the upload"}}
            ]
        }}),
    );
    rt.click("model");
    rt.frame(0.2);
    rt.click("model-demo");
    rt.frame(0.2);
    let set_model = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.setModel")
        .expect("pending setModel");
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
            "id":"a","runId":"r","type":"assistant_message","status":"completed","text":"The upload works."
        }}}),
    );
    reply(&mut rt, &set_model, json!({}));
    rt.click("fork-msg-a");
    assert!(
        rx.try_iter().any(|f| f["params"]["id"] == "threads.fork"),
        "the fork goes out once the model change is done"
    );
}

#[test]
fn a_long_answer_arrives_without_mounting_the_rows_far_above_it() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let answer = (0..120)
        .map(|i| format!("Paragraph {i} of a long answer."))
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut items: Vec<Value> = (0..30)
        .map(|i| {
            json!({"item":{
                "id":format!("m{i}"),"runId":"r","type":"user_message","text":format!("Turn {i}")
            }})
        })
        .collect();
    items.push(json!({"item":{"id":"a","runId":"r","type":"assistant_message","text":answer}}));
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"completed","startedAt":"2026-01-01T00:00:00.000Z"}],
            "visibleTurnItems":items
        }}),
    );
    assert!(shows(&rt, "Paragraph 119 of a long answer."));
    assert!(
        !shows(&rt, "Turn 15"),
        "the answer alone covers the viewport, so the turns far above it stay unmounted"
    );
}

fn long_answer(paragraphs: std::ops::RangeInclusive<usize>) -> String {
    paragraphs
        .map(|i| format!("Paragraph {i} of a long answer."))
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn deliver_answer(rt: &mut Runtime<Window>, stream: &str, text: String) {
    deliver(
        rt,
        stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"completed","startedAt":"2026-01-01T00:00:00.000Z"}],
            "visibleTurnItems":[
                {"item":{"id":"u","runId":"r","type":"user_message","text":"Answer at length"}},
                {"item":{"id":"a","messageId":"msg-a","runId":"r","type":"assistant_message","text":text}}
            ]
        }}),
    );
}

#[test]
fn a_long_answer_builds_only_the_blocks_near_the_viewport() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver_answer(&mut rt, &stream, long_answer(1..=140));
    assert!(shows(&rt, "Paragraph 140 of a long answer."));
    assert!(!shows(&rt, "Paragraph 1 of a long answer."));
    rt.update(|_, tx| tx.scroll_to_instant("transcript-t-viewport", 0., 0.));
    rt.frame(0.2);
    assert!(shows(&rt, "Paragraph 1 of a long answer."));
    assert!(!shows(&rt, "Paragraph 140 of a long answer."));
}

#[test]
fn the_scroll_thumb_beside_the_composer_drags_the_thread_to_its_start_and_back() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver_answer(&mut rt, &stream, long_answer(1..=140));
    let view = rect(&rt, "transcript-t-viewport");
    rt.pointer_move(view[0] + view[2] / 2., view[1] + view[3] / 3.);
    rt.frame(0.3);
    let end = element(&rt, "transcript-t").scrolled[1];
    let thumb = rect(&rt, "thumb");
    let composer = rect(&rt, "composer");
    assert!(end > view[3]);
    assert!(thumb[1] + thumb[3] > composer[1], "it rests by the composer");
    let x = thumb[0] + thumb[2] / 2.;
    let y = thumb[1] + thumb[3] / 2.;
    rt.pointer_move(x, y);
    rt.frame(0.3);
    rt.pointer_down(x, y);
    rt.pointer_move(x, view[1]);
    rt.frame(0.1);
    assert_eq!(element(&rt, "transcript-t").scrolled[1], 0.);
    assert!(shows(&rt, "Paragraph 1 of a long answer."));
    rt.pointer_move(x, view[1] + view[3]);
    rt.pointer_up(x, view[1] + view[3]);
    rt.frame(0.3);
    rt.frame(0.1);
    assert!(element(&rt, "transcript-t").scrolled[1] >= end - 1.);
    assert!(rt.find("scroll-to-end").is_none());
}

#[test]
fn find_reveals_a_match_in_a_block_of_a_long_answer_that_is_not_built() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let text = format!(
        "{}\n\nThe needle hides here.\n\n{}",
        long_answer(1..=20),
        long_answer(21..=140)
    );
    deliver_answer(&mut rt, &stream, text);
    assert!(!shows(&rt, "The needle hides here."));
    let _ = rx.try_iter().count();
    find_shortcut(&mut rt);
    rt.paste("needle");
    rt.frame(0.1);
    let search = rx.try_recv().expect("threads.find");
    reply(
        &mut rt,
        &search,
        json!({"totalMatches":1,"activeIndex":0,"match":{"entryId":"msg-a","runId":"r","occurrence":0}}),
    );
    rt.frame(0.5);
    let view = rect(&rt, "transcript-t-viewport");
    let matched = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref() == Some("The needle hides here."))
        .expect("the block with the match is built")
        .rect;
    assert!(matched[1] >= view[1] && matched[1] + matched[3] <= view[1] + view[3]);
    assert!(rt.find("thread-match").is_some());
}

#[test]
fn selecting_a_whole_long_answer_copies_the_blocks_that_are_not_built() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver_answer(&mut rt, &stream, long_answer(1..=140));
    assert!(!shows(&rt, "Paragraph 1 of a long answer."));
    rt.update(|_, tx| tx.select_all_text("md-root-a"));
    rt.frame(0.1);
    assert_eq!(rt.selected_text().unwrap_or_default(), long_answer(1..=140));
}

#[test]
fn a_numbered_list_in_a_long_answer_keeps_its_numbers_past_the_built_blocks() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let text = (1..=80)
        .map(|i| format!("{i}. Step {i}\n\n```\nrun {i}\n```"))
        .collect::<Vec<_>>()
        .join("\n\n");
    deliver_answer(&mut rt, &stream, text);
    assert!(shows(&rt, "Step 80") && !shows(&rt, "Step 1"));
    assert!(shows(&rt, "80."));
}

#[test]
fn a_streamed_long_answer_keeps_its_last_block_on_screen() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"running","startedAt":"2026-01-01T00:00:00.000Z"}],
            "visibleTurnItems":[
                {"item":{"id":"u","runId":"r","type":"user_message","text":"Stream a long answer"}},
                {"item":{"id":"a","runId":"r","type":"assistant_message","streaming":true,"status":"running","text":""}}
            ]
        }}),
    );
    let mut offset = 0;
    for i in 1..=140 {
        let chunk = format!("Paragraph {i} of a long answer.\n\n");
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"text-delta","live":true,"target":"turn-item","id":"a","offset":offset,"chunk":chunk}),
        );
        offset += chunk.len();
    }
    assert!(shows(&rt, "Paragraph 140 of a long answer."));
    assert!(!shows(&rt, "Paragraph 1 of a long answer."));
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"text-delta","live":true,"target":"turn-item","id":"a","offset":offset,"chunk":"Done.","done":true}),
    );
    assert!(shows(&rt, "Done."));
}

#[test]
fn a_long_answer_arriving_in_a_run_mounts_no_turn_above_the_ones_on_screen() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut items: Vec<Value> = (0..40)
        .flat_map(|i| {
            [
                json!({"item":{"id":format!("q{i}"),"runId":format!("r{i}"),"type":"user_message","text":format!("Turn {i}")}}),
                json!({"item":{"id":format!("m{i}"),"runId":format!("r{i}"),"type":"assistant_message","text":long_answer(1..=3)}}),
            ]
        })
        .collect();
    items.push(
        json!({"item":{"id":"u","runId":"r","type":"user_message","text":"Answer at length"}}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"running","startedAt":"2026-01-01T00:00:00.000Z"}],
            "visibleTurnItems":items
        }}),
    );
    rt.frame(0.5);
    let turns = |rt: &Runtime<Window>| {
        rt.elements()
            .into_iter()
            .filter_map(|e| e.key)
            .filter(|key| key.starts_with("row-user-q"))
            .collect::<Vec<_>>()
    };
    let on_screen = turns(&rt);
    assert!(!on_screen.is_empty() && on_screen.len() < 20);
    let answer = json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
        "id":"a","runId":"r","type":"assistant_message","text":long_answer(1..=140)
    }}});
    rt.update(|s, _| s.thread_frame(chunk(&stream, answer)).unwrap());
    rt.frame(1. / 60.);
    assert!(shows(&rt, "Paragraph 140 of a long answer."));
    assert!(turns(&rt).iter().all(|turn| on_screen.contains(turn)));
}

#[test]
fn lost_receipt_keeps_a_newer_attachment() {
    let (mut rt, rx) = live_runtime();
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(std::sync::Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    let snapshot = json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}});
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, snapshot.clone());
    rt.click("composer-t");
    rt.paste("Original");
    press(&mut rt, rune::Key::Enter);
    assert_eq!(rx.try_recv().unwrap()["params"]["id"], "threads.send");
    offline(&mut rt);
    let stream = connect_thread(&mut rt, &rx);
    deliver(&mut rt, &stream, snapshot);
    let check = rx.try_recv().unwrap();
    answer_projects(&mut rt, &rx);
    assert_eq!(check["params"]["id"], "threads.checkSend");
    rt.click("composer-t");
    rt.paste("New draft");
    attach_svg(&mut rt, &rx, &ready);
    reply(
        &mut rt,
        &check,
        json!({"recorded":false,"messageId":"sent:original"}),
    );
    rt.frame(0.3);
    assert!(rt.find("attachment-0").is_some(), "lost newer attachment");
    assert!(shows(&rt, "New draft"));
}
fn grouped_draft_runtime() -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_header();
    for id in ["a", "b"] {
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{
              "threadId":id,"projectId":"p","title":id,"section":"active","orderKey":id,
              "updatedAt":"2026-12-15T10:10:00Z","group":{"id":id,"name":id},
              "providerInstanceId":"agent","modelSelection":{"instanceId":"agent","model":"demo"}
            }}),
        );
    }
    (rt, rx)
}

fn open_group_draft(rt: &mut Runtime<Window>, rx: &Receiver<Value>, id: &str) {
    rt.click(&format!("options-active-group-{id}"));
    rt.frame(0.3);
    rt.click("group-new-thread");
    rt.frame(0.3);
    let list = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "projects.list")
        .unwrap();
    reply(
        rt,
        &list,
        json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
    );
}

#[test]
fn persistent_drafts_keep_groups_of_the_same_project_separate() {
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("grouped-drafts"),
        space: "test".into(),
        socket: "unused".into(),
    };
    std::fs::create_dir_all(workspace.home.join("spaces/test")).unwrap();
    let (mut rt, rx) = grouped_draft_runtime();
    rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
    open_group_draft(&mut rt, &rx, "a");
    rt.click("composer-new");
    rt.paste("Private to A");
    rt.frame(0.2);
    open_group_draft(&mut rt, &rx, "b");
    assert_eq!(drafts::composer(&rt), "");
    rt.click("composer-new");
    rt.paste("Private to B");
    rt.frame(0.2);
    drop(rt);
    for group in ["a", "b"] {
        let (mut rt, rx) = grouped_draft_runtime();
        rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
        rt.frame(0.3);
        let text = format!("Private to {}", group.to_uppercase());
        drafts::open_draft(&mut rt, &rx, &text);
        rt.click("send");
        rt.frame(0.1);
        let create = std::iter::from_fn(|| rx.recv_timeout(std::time::Duration::from_secs(3)).ok())
            .find(|f| f["params"]["id"] == "threads.create")
            .unwrap();
        assert_eq!(create["params"]["input"]["groupId"], group);
    }
    std::fs::remove_dir_all(&workspace.home).unwrap();
}

#[test]
fn create_refusal_does_not_cross_groups() {
    let (mut rt, rx) = grouped_draft_runtime();
    open_group_draft(&mut rt, &rx, "a");
    rt.click("composer-new");
    rt.paste("Private to A");
    rt.click("send");
    rt.frame(0.1);
    let create = rx.try_recv().unwrap();
    assert_eq!(create["params"]["input"]["groupId"], "a");
    open_group_draft(&mut rt, &rx, "b");
    receive(
        &mut rt,
        Data::from_json(&json!({"id":create["id"],"error":{"message":"Failed group A"}})),
    );
    assert!(
        drafts::composer(&rt).is_empty() && rt.find("send-warning").is_none(),
        "draft leaked from A"
    );
    let row = drafts::row_key(&rt, "Private to A");
    drafts::press_key(&mut rt, &rx, &row);
    assert_eq!(drafts::composer(&rt), "Private to A");
    assert!(rt.find("send-warning").is_some());
}

#[test]
fn multi_question_multiselect_required_custom_and_initial_answers() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "runs": [{"id": "r1", "ordinal": 1, "status": "waiting"}],
                "runtimeRequests": [{
                    "id": "req-multi",
                    "kind": "user_input",
                    "status": "pending",
                    "responseCapability": {"type": "live", "providerSessionId": "s1"}
                }],
                "visibleTurnItems": [{
                    "item": {
                        "id": "ask-multi",
                        "type": "user_input_request",
                        "requestId": "req-multi",
                        "status": "waiting",
                        "runId": "r1",
                        "questions": [
                            {
                                "id": "targets",
                                "header": "Targets",
                                "question": "Pick at least two targets",
                                "multiSelect": true,
                                "minSelections": 2,
                                "required": true,
                                "allowCustomAnswer": false,
                                "options": [
                                    {"label": "Linux", "description": "Linux desktop", "value": "linux"},
                                    {"label": "macOS", "description": "Apple desktop", "value": "macos"},
                                    {"label": "Web", "description": "Browser app", "value": "web"}
                                ]
                            },
                            {
                                "id": "version",
                                "header": "Version",
                                "question": "Release version?",
                                "initialAnswer": "v2.0.0",
                                "options": [
                                    {"label": "Next minor", "description": "Bump minor", "value": "v2.1.0"}
                                ]
                            },
                            {
                                "id": "notes",
                                "header": "Notes",
                                "question": "Optional release note?",
                                "required": false,
                                "options": [
                                    {"label": "Highlight fixes", "description": "Mention fixes", "value": "fixes"}
                                ]
                            }
                        ]
                    }
                }]
            }
        }),
    );

    assert!(
        !shows(&rt, "Answer this question in the CLI."),
        "multi-question request must render natively instead of CLI fallback"
    );
    assert!(rt.find("request-steps").is_some());
    assert!(
        rt.find("request-req-multi-0").is_none(),
        "allowCustomAnswer: false must hide the text field"
    );
    assert!(
        !element(&rt, "request-next").focusable,
        "Next must stay disabled until minSelections (2) are checked"
    );

    rt.click("choice-0");
    rt.frame(0.1);
    assert!(
        !element(&rt, "request-next").focusable,
        "1 of 2 selections must keep Next disabled"
    );

    rt.click("choice-2");
    rt.frame(0.1);
    assert!(
        element(&rt, "request-next").focusable,
        "2 selections must enable Next"
    );
    rt.click("request-next");
    rt.frame(0.1);

    assert_eq!(
        rt.state
            .text_fields
            .get("request-req-multi-1")
            .map(|e| e.text.as_str()),
        Some("v2.0.0"),
        "initialAnswer must prefill the question text field"
    );
    assert!(element(&rt, "request-next").focusable);
    rt.update(|s, _| {
        s.text_fields
            .get_mut("request-req-multi-1")
            .unwrap()
            .clear()
    });
    rt.click("request-req-multi-1");
    rt.paste("");
    rt.frame(0.1);
    rt.paste("v2.2.0");
    rt.frame(0.1);
    rt.click("request-next");
    rt.frame(0.1);

    assert!(
        element(&rt, "answer").focusable,
        "optional final question must allow submitting without a choice"
    );
    rt.click("answer");
    rt.frame(0.1);
    let respond = rx.try_recv().expect("submit multi-question response");
    assert_eq!(
        respond["params"],
        json!({
            "id": "threads.respond",
            "input": {
                "threadId": "t",
                "requestId": "req-multi",
                "answers": {
                    "targets": ["linux", "web"],
                    "version": "v2.2.0"
                }
            }
        })
    );
    reply(&mut rt, &respond, json!({}));

    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "event",
            "event": {
                "type": "turn-item.updated",
                "payload": {
                    "id": "ask-opt-multi",
                    "type": "user_input_request",
                    "requestId": "req-opt-multi",
                    "status": "waiting",
                    "runId": "r1",
                    "questions": [{
                        "id": "flags",
                        "header": "Flags",
                        "question": "Enable any extra flags?",
                        "multiSelect": true,
                        "allowCustomAnswer": false,
                        "options": [
                            {"label": "Verbose", "description": "Extra logs", "value": "verbose"}
                        ]
                    }]
                }
            }
        }),
    );
    assert!(
        element(&rt, "answer").focusable,
        "optional multiselect with zero checked options answers empty list"
    );
    rt.click("answer");
    rt.frame(0.1);
    let empty_multi = rx.try_recv().expect("submit empty optional multiselect");
    assert_eq!(
        empty_multi["params"],
        json!({
            "id": "threads.respond",
            "input": {
                "threadId": "t",
                "requestId": "req-opt-multi",
                "answers": {"flags": []}
            }
        })
    );
}

#[test]
fn message_mode_requests_and_approval_capabilities_follow_backend_contract() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "runs": [],
                "runtimeRequests": [{
                    "id": "req-msg",
                    "kind": "user_input",
                    "status": "pending",
                    "responseCapability": {"type": "message"}
                }],
                "visibleTurnItems": [{
                    "item": {
                        "id": "ask-msg",
                        "type": "user_input_request",
                        "requestId": "req-msg",
                        "responseMode": "message",
                        "status": "waiting",
                        "questions": [{
                            "id": "clarify",
                            "header": "Clarify",
                            "question": "What should change?",
                            "required": false,
                            "options": []
                        }]
                    }
                }]
            }
        }),
    );

    assert!(
        !shows(&rt, "Answer this question in the CLI."),
        "message-mode question must render natively"
    );
    assert!(
        !element(&rt, "answer").focusable,
        "message-mode question cannot submit an empty answer set"
    );
    rt.click("skip");
    rt.frame(0.1);
    let dismissed = rx.try_recv().expect("dismiss message-mode question");
    assert_eq!(
        dismissed["params"],
        json!({
            "id": "threads.respond",
            "input": {
                "threadId": "t",
                "requestId": "req-msg",
                "decision": "cancel"
            }
        })
    );
    reply(&mut rt, &dismissed, json!({}));

    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "runs": [{"id": "r2", "ordinal": 2, "status": "waiting"}],
                "runtimeRequests": [{
                    "id": "req-appr-nofb",
                    "kind": "command",
                    "status": "pending",
                    "responseCapability": {
                        "type": "live",
                        "providerSessionId": "s2",
                        "supportsFeedback": false
                    }
                }],
                "visibleTurnItems": [{
                    "item": {
                        "id": "appr-1",
                        "type": "approval_request",
                        "requestId": "req-appr-nofb",
                        "requestKind": "command",
                        "prompt": "Run `git push`?",
                        "fullAccessOverride": "ask_rule",
                        "pushHooks": {
                            "branch": "main",
                            "files": [".git/hooks/pre-push"],
                            "commands": [{"name": "pre-push", "command": "vp run check"}]
                        },
                        "options": [
                            {"decision": "decline", "label": "Decline"},
                            {"decision": "acceptAlways", "label": "Always allow"},
                            {"decision": "accept", "label": "Approve"}
                        ],
                        "status": "waiting",
                        "runId": "r2"
                    }
                }]
            }
        }),
    );
    assert!(
        rt.find("request-req-appr-nofb").is_none(),
        "supportsFeedback: false must not offer approval redirect text input"
    );
    assert!(shows(&rt, "vp run check"));
    rt.click("decide-acceptAlways");
    rt.frame(0.1);
    let always = rx.try_recv().expect("submit acceptAlways");
    assert_eq!(
        always["params"],
        json!({
            "id": "threads.respond",
            "input": {
                "threadId": "t",
                "requestId": "req-appr-nofb",
                "decision": "acceptAlways"
            }
        })
    );
    reply(&mut rt, &always, json!({}));

    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "runs": [{"id": "r3", "ordinal": 3, "status": "waiting"}],
                "runtimeRequests": [{
                    "id": "req-dead",
                    "kind": "command",
                    "status": "pending",
                    "responseCapability": {
                        "type": "not_resumable",
                        "reason": "Provider session ended before approval."
                    }
                }],
                "visibleTurnItems": [{
                    "item": {
                        "id": "appr-dead",
                        "type": "approval_request",
                        "requestId": "req-dead",
                        "requestKind": "command",
                        "prompt": "Run `rm -rf build`?",
                        "status": "waiting",
                        "runId": "r3"
                    }
                }]
            }
        }),
    );
    assert!(rt.find("request-not-resumable").is_some());
    assert!(shows(&rt, "Provider session ended before approval."));
    assert!(!element(&rt, "decide-accept").focusable);
}

#[test]
fn live_queue_visibility_actions_and_pause() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);

    let snapshot = json!({
        "kind": "snapshot",
        "projection": {
            "thread": {"id": "t"},
            "runs": [
                {"id": "r1", "ordinal": 1, "status": "running", "userMessageId": "m1", "startedAt": "2026-12-15T10:00:00Z"},
                {"id": "r-auto", "ordinal": 2, "status": "queued", "queuePosition": 1, "userMessageId": "m-auto", "requestedAt": "2026-12-15T10:00:01Z"},
                {"id": "r2", "ordinal": 3, "status": "queued", "queuePosition": 2, "userMessageId": "m2", "requestedAt": "2026-12-15T10:00:02Z"},
                {"id": "r3", "ordinal": 4, "status": "queued", "queuePosition": 3, "userMessageId": "m3", "requestedAt": "2026-12-15T10:00:03Z"},
                {"id": "r4", "ordinal": 5, "status": "queued", "queuePosition": 4, "userMessageId": "m4", "requestedAt": "2026-12-15T10:00:04Z"}
            ],
            "messages": [
                {"id": "m1", "role": "user", "text": "Initial task"},
                {"id": "m-auto", "role": "user", "text": "Delegated result", "delegatedCompletion": {"parentRunId": "r1", "taskIds": ["task-1"]}},
                {"id": "m2", "role": "user", "text": "Second queued"},
                {"id": "m3", "role": "user", "text": "Third queued"},
                {"id": "m4", "role": "user", "text": "Fourth queued"}
            ],
            "visibleTurnItems": [
                {"item": {"id": "u1", "type": "user_message", "runId": "r1", "messageId": "m1", "text": "Initial task", "status": "completed"}},
                {"item": {"id": "u2", "type": "user_message", "runId": "r2", "messageId": "m2", "text": "Second queued", "inputIntent": "queued_turn", "status": "pending"}}
            ]
        }
    });
    deliver(&mut rt, &stream, snapshot);
    let _ = rx.try_iter().collect::<Vec<_>>();

    assert!(
        rt.find("user-u2").is_none(),
        "pending queued_turn message must not duplicate in transcript"
    );
    super::queue::unfold(&mut rt);
    assert!(rt.find("queue-cancel-r-auto").is_some());
    assert!(
        rt.find("queue-edit-r-auto").is_none()
            && rt.find("queue-grip-r-auto").is_none()
            && rt.find("queue-send-r-auto").is_none(),
        "automatic completion runs must not expose edit/reorder/steer"
    );
    assert!(
        rt.find("queue-send-r2").is_none(),
        "Send now must stay hidden when the provider can't steer the active run"
    );

    assert!(rt.find("queue-cancel-r4").is_some());

    rt.click("queue-edit-r2");
    rt.frame(0.1);
    rt.paste(" updated");
    press(&mut rt, rune::Key::Enter);
    let edit_cmd = rx.try_recv().expect("threads.editQueued");
    receive(
        &mut rt,
        Data::from_json(&json!({"id": edit_cmd["id"], "error": {"message": "Queue locked"}})),
    );
    assert_local_feedback(&rt, "queue-error", "Queue locked");
    press(&mut rt, rune::Key::Enter);
    let edit_retry = rx.try_recv().expect("retry threads.editQueued");
    assert_eq!(
        edit_retry["params"],
        json!({"id": "threads.editQueued", "input": {"threadId": "t", "runId": "r2", "text": "Second queued updated"}}),
        "a refused edit keeps its text"
    );
    reply(&mut rt, &edit_retry, json!({}));
    deliver(
        &mut rt,
        &stream,
        json!({"kind": "event", "event": {"type": "message.updated", "payload": {"id": "m2", "role": "user", "text": "Second queued updated"}}}),
    );
    assert!(rt.find("queue-error").is_none());

    super::queue::alt_arrow(&mut rt, "queue-grip-r2", rune::Key::Down);
    let move_down = rx.try_recv().expect("threads.moveQueued down");
    assert_eq!(
        move_down["params"],
        json!({"id": "threads.moveQueued", "input": {"threadId": "t", "runId": "r2", "beforeRunId": "r4"}})
    );
    reply(&mut rt, &move_down, json!({}));

    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "event",
            "event": {
                "type": "provider-session.updated",
                "payload": {
                    "id": "ps-1",
                    "status": "ready",
                    "capabilities": {"turns": {"supportsActiveSteering": true}}
                }
            }
        }),
    );

    rt.click("queue-send-r2");
    rt.frame(0.1);
    let steer = rx.try_recv().expect("threads.steerQueued");
    assert_eq!(
        steer["params"],
        json!({"id": "threads.steerQueued", "input": {"threadId": "t", "runId": "r2", "targetRunId": "r1"}})
    );
    reply(&mut rt, &steer, json!({}));

    rt.click("queue-cancel-r4");
    rt.frame(0.1);
    let cancel = rx.try_recv().expect("threads.cancelQueued");
    assert_eq!(
        cancel["params"],
        json!({"id": "threads.cancelQueued", "input": {"threadId": "t", "runId": "r4"}})
    );
    reply(&mut rt, &cancel, json!({}));

    deliver(
        &mut rt,
        &stream,
        json!({"kind": "event", "event": {"type": "run.updated", "payload": {"id": "r4", "ordinal": 5, "status": "cancelled", "userMessageId": "m4"}}}),
    );
    assert!(
        rt.find("interrupt").is_some(),
        "cancelling a queued run must not clobber the active running run"
    );

    deliver(
        &mut rt,
        &stream,
        json!({"kind": "event", "event": {"type": "run.updated", "payload": {"id": "r1", "ordinal": 1, "status": "completed", "userMessageId": "m1"}}}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind": "event", "event": {"type": "run.updated", "payload": {"id": "r2", "ordinal": 3, "status": "cancelled", "userMessageId": "m2"}}}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind": "event", "event": {"type": "run.updated", "payload": {"id": "r3", "ordinal": 4, "status": "queued", "queueHeld": true, "queuePosition": 2, "userMessageId": "m3", "requestedAt": "2026-12-15T10:00:03Z"}}}),
    );
    let _ = rx.try_iter().collect::<Vec<_>>();

    assert!(
        rt.find("queue-paused").is_some(),
        "paused queue must be flagged"
    );
    assert!(element(&rt, "queue-resume").focusable);
    rt.click("queue-send-r3");
    rt.frame(0.1);
    let start_one = rx.try_recv().expect("threads.startQueued runId");
    assert_eq!(
        start_one["params"],
        json!({"id": "threads.startQueued", "input": {"threadId": "t", "runId": "r3"}})
    );
    reply(&mut rt, &start_one, json!({}));

    rt.click("queue-resume");
    rt.frame(0.1);
    let resume_all = rx.try_recv().expect("threads.startQueued resume");
    assert_eq!(
        resume_all["params"],
        json!({"id": "threads.startQueued", "input": {"threadId": "t"}})
    );
    reply(&mut rt, &resume_all, json!({}));

    deliver(
        &mut rt,
        &stream,
        json!({"kind": "event", "event": {"type": "run.updated", "payload": {"id": "r5", "ordinal": 6, "status": "queued", "queuePosition": 1, "userMessageId": "m5", "requestedAt": "2026-12-15T10:00:05Z"}}}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind": "event", "event": {"type": "message.updated", "payload": {"id": "m5", "role": "user", "text": "Fifth queued"}}}),
    );
    rt.click("queue-cancel-r5");
    rt.frame(0.1);
    let lost_cancel = rx.try_recv().expect("in-flight cancelQueued");
    assert_eq!(lost_cancel["params"]["id"], "threads.cancelQueued");
    offline(&mut rt);
    assert_local_feedback(&rt, "queue-error", "Connection lost");
    assert_local_feedback(&rt, "queue-error", "Check the thread before trying again");
    let _stream2 = connect(&mut rt, &rx);
    assert!(
        !rx.try_iter()
            .any(|f| f["params"]["id"] == "threads.cancelQueued"),
        "must never replay a lost queue command on reconnect"
    );
}

#[test]
fn composer_centers_in_empty_draft_and_empty_thread_and_pins_bottom_after_first_message() {
    let (rt, _rx) = live_draft();
    let pane = rect(&rt, "draft");
    let draft_composer = rect(&rt, "composer");
    let draft_mid = draft_composer[1] + draft_composer[3] / 2.;
    let pane_mid = pane[1] + pane[3] / 2.;
    assert!(
        (draft_mid - pane_mid).abs() < 48.,
        "empty draft composer must be vertically centered: composer={draft_composer:?}, pane={pane:?}"
    );

    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind": "snapshot", "projection": {"thread": {"id": "t"}, "runs": [], "visibleTurnItems": []}}),
    );
    let _ = rx.try_iter().collect::<Vec<_>>();
    let thread_pane = rect(&rt, "thread-t");
    let empty_composer = rect(&rt, "composer");
    let empty_mid = empty_composer[1] + empty_composer[3] / 2.;
    let thread_mid = thread_pane[1] + thread_pane[3] / 2.;
    assert!(
        (empty_mid - thread_mid).abs() < 48.,
        "empty thread composer must be vertically centered: composer={empty_composer:?}, pane={thread_pane:?}"
    );

    rt.click("composer-t");
    rt.paste("First message");
    press(&mut rt, rune::Key::Enter);
    let send = rx.try_recv().expect("threads.send first message");
    rt.frame(0.5);
    let pending_composer = rect(&rt, "composer");
    let bottom_gap =
        (thread_pane[1] + thread_pane[3]) - (pending_composer[1] + pending_composer[3]);
    assert!(
        bottom_gap <= 24. && pending_composer[1] > empty_composer[1] + 100.,
        "first message must pin composer to bottom: composer={pending_composer:?}, pane={thread_pane:?}"
    );

    reply(
        &mut rt,
        &send,
        json!({"messageId": "m-first", "delivery": "started", "runId": "r-first"}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind": "event", "event": {"type": "turn-item.updated", "payload": {
            "id": "u-first", "messageId": "m-first", "type": "user_message", "runId": "r-first", "text": "First message"
        }}}),
    );

    offline(&mut rt);
    let offline_composer = rect(&rt, "composer");
    let offline_gap =
        (thread_pane[1] + thread_pane[3]) - (offline_composer[1] + offline_composer[3]);
    assert!(
        offline_gap <= 24.,
        "composer must stay pinned to bottom while disconnected: composer={offline_composer:?}, pane={thread_pane:?}"
    );

    let stream2 = connect(&mut rt, &rx);
    let reconnecting_composer = rect(&rt, "composer");
    let reconnecting_gap =
        (thread_pane[1] + thread_pane[3]) - (reconnecting_composer[1] + reconnecting_composer[3]);
    assert!(
        reconnecting_gap <= 24.,
        "composer must stay pinned to bottom while reconnecting: composer={reconnecting_composer:?}"
    );
    deliver(
        &mut rt,
        &stream2,
        json!({"kind": "snapshot", "projection": {"thread": {"id": "t"}, "runs": [], "visibleTurnItems": [
            {"item": {"id": "u-first", "messageId": "m-first", "type": "user_message", "runId": "r-first", "text": "First message"}}
        ]}}),
    );
    let restored_composer = rect(&rt, "composer");
    let restored_gap =
        (thread_pane[1] + thread_pane[3]) - (restored_composer[1] + restored_composer[3]);
    assert!(
        restored_gap <= 24.,
        "composer must stay pinned to bottom after reconnect snapshot: composer={restored_composer:?}"
    );
}

#[test]
fn rich_markdown_code_blocks_tables_alerts_plans_and_expandable_tools() {
    let (mut rt, _rx, stream) = active_thread();
    let rich_md = "\
### Architecture summary

| Layer | Engine |
|---|---|
| Markdown | Native Rune |
| Diagrams | Mermaid |

> [!NOTE]
> All rendering uses Unblock theme tokens.

```rust
fn main() {
    println!(\"hello unblock\");
}
```

```mermaid
flowchart LR
  A[Kernel] --> B[Rune]
```
";
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": { "id": "t" },
                "runs": [{ "id": "r1", "status": "completed", "startedAt": "2026-01-01T00:00:00.000Z", "completedAt": "2026-01-01T00:00:05.000Z" }],
                "visibleTurnItems": [
                    { "item": { "id": "u1", "messageId": "m-u1", "type": "user_message", "runId": "r1", "text": "Show rich rendering" } },
                    { "item": { "id": "cmd1", "type": "command_execution", "runId": "r1", "status": "completed", "input": "cargo test", "output": "test result: ok. 42 passed", "exitCode": 0 } },
                    { "item": { "id": "todo1", "type": "todo_list", "runId": "r1", "planId": "p1", "status": "completed", "steps": [
                        { "step": "Wire rune-kit markdown", "status": "completed" },
                        { "step": "Add 3D previews", "status": "in_progress" }
                    ] } },
                    { "item": { "id": "plan1", "type": "proposed_plan", "runId": "r1", "planId": "plan-1", "markdown": "## Rollout Plan\n\n- Step one\n- Step two", "streaming": false } },
                    { "item": { "id": "a1", "messageId": "m-a1", "type": "assistant_message", "phase": "final_answer", "runId": "r1", "text": rich_md, "streaming": false } }
                ]
            }
        }),
    );
    for _ in 0..20 {
        rt.frame(0.05);
    }

    // Rich markdown heading, table cells, alert, code card, mermaid card
    assert!(shows(&rt, "Architecture summary"));
    assert!(shows(&rt, "Native Rune"));
    assert!(shows(&rt, "Note"));
    let wrap = rect(&rt, "a1-wrap-0");
    let copy = rect(&rt, "a1-copy-code-0");
    assert_eq!(copy[0] - wrap[0] - wrap[2], 4.);
    assert!(
        rt.find("a1-copy-diagram-1").is_some(),
        "expected mermaid diagram copy control"
    );

    // Toggle Wrap and Copy on the code block
    rt.click("a1-wrap-0");
    rt.frame(0.1);
    assert_eq!(element(&rt, "a1-wrap-0").label.as_deref(), Some("Wrapped"));
    assert_eq!(rect(&rt, "a1-wrap-0"), wrap);

    rt.click("a1-copy-code-0");
    rt.frame(0.1);
    assert_eq!(
        element(&rt, "a1-copy-code-0").label.as_deref(),
        Some("Copied")
    );
    assert_eq!(rect(&rt, "a1-copy-code-0"), copy);

    // Proposed Plan card surfaces directly in the main timeline (never hidden inside Work fold)
    assert!(
        rt.find("plan-card-plan1").is_some(),
        "proposed_plan must render its own card"
    );
    assert!(shows(&rt, "Rollout Plan"));

    // Collapse and re-expand the plan card
    rt.click("plan-toggle-plan1");
    rt.frame(0.1);
    assert!(!shows(&rt, "Rollout Plan"));
    rt.click("plan-toggle-plan1");
    rt.frame(0.1);
    assert!(shows(&rt, "Rollout Plan"));

    // Expand folded work section and verify expandable tool rows
    rt.click("fold-r1");
    rt.frame(0.3);

    // Expand command_execution and todo_list rows
    rt.click("tools-cmd1");
    rt.frame(0.3);
    rt.click("tool-cmd1");
    rt.frame(0.4);
    assert!(
        rt.find("tool-cmd-cmd1-copy-code-0").is_some(),
        "clicking tool-cmd1 must open command output drawer"
    );
    assert!(
        rt.elements().iter().any(|e| {
            !e.exiting
                && e.text
                    .as_deref()
                    .is_some_and(|t| t.contains("test result: ok. 42 passed"))
        }),
        "command output drawer must show command output"
    );

    rt.click("tool-todo1");
    rt.frame(0.4);
    assert!(shows(&rt, "Wire rune-kit markdown"));
}

#[test]
fn every_table_in_a_reply_is_as_wide_as_the_reply() {
    let (mut rt, _rx, stream) = active_thread();
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": { "id": "t" },
                "runs": [{ "id": "r1", "status": "completed" }],
                "visibleTurnItems": [
                    { "item": { "id": "u1", "messageId": "m-u1", "type": "user_message", "runId": "r1", "text": "How did it go?" } },
                    { "item": {
                        "id": "a1",
                        "messageId": "m-a1",
                        "type": "assistant_message",
                        "phase": "final_answer",
                        "runId": "r1",
                        "text": "| Check | Runs |\n|---|---|\n| Passed | 38 |\n\nThen:\n\n| Item | Status | Left |\n|---|---|---|\n| Page checks without Chrome installed | Built | Release |",
                        "streaming": false
                    } }
                ]
            }
        }),
    );
    rt.frame(0.3);

    let reply = rect(&rt, "md-root-a1");
    let tables: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.role == "table")
        .map(|e| (e.rect[0], e.rect[2]))
        .collect();
    assert_eq!(tables, [(reply[0], reply[2]); 2]);
}

#[test]
fn html_in_a_code_block_opens_as_a_page_on_a_click() {
    let (mut rt, _rx, stream) = active_thread();
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": { "id": "t" },
                "runs": [{ "id": "r1", "status": "completed" }],
                "visibleTurnItems": [
                    { "item": { "id": "u1", "messageId": "m-u1", "type": "user_message", "runId": "r1", "text": "Render interactive preview" } },
                    { "item": {
                        "id": "a1",
                        "messageId": "m-a1",
                        "type": "assistant_message",
                        "phase": "final_answer",
                        "runId": "r1",
                        "text": "Here is an HTML snippet:\n\n```html\n<button>Click me</button>\n```",
                        "streaming": false
                    } }
                ]
            }
        }),
    );
    rt.frame(0.3);

    assert!(rt.find("html-page-frame-fence-a1-0").is_none());
    rt.click("a1-preview-0");
    rt.frame(0.2);
    assert!(rt.find("html-page-frame-fence-a1-0").is_some());
}

#[test]
fn user_message_renders_selectable_markdown_context_pills_and_attachment_previews() {
    let tall_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAABACAAAAAD+ekKcAAAADElEQVR42mNgGFgAAACAAAHK7zm1AAAAAElFTkSuQmCC";
    let tiny_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    let (mut rt, _rx, stream) = active_thread();
    let user_md = format!(
        "### Inspect build\n\nCheck **fast** path with `cargo test` and [src/lib.rs](t3-context://file/src/lib.rs).\n\n- Verify list rendering\n\n```rust\nlet ready = true;\n```\n\n![Inline diagram]({tiny_png})"
    );
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": { "id": "t" },
                "runs": [{ "id": "r1", "status": "completed" }],
                "visibleTurnItems": [
                    {
                        "item": {
                            "id": "u1",
                            "messageId": "m-u1",
                            "type": "user_message",
                            "runId": "r1",
                            "text": user_md,
                            "attachments": [
                                {
                                    "type": "image",
                                    "id": "att-img-1",
                                    "name": "shot-a.png",
                                    "mimeType": "image/png",
                                    "sizeBytes": 1024,
                                    "dataUrl": tiny_png
                                },
                                {
                                    "type": "image",
                                    "id": "att-img-2",
                                    "name": "shot-b.png",
                                    "mimeType": "image/png",
                                    "sizeBytes": 2048,
                                    "dataUrl": tall_png
                                },
                                {
                                    "type": "file",
                                    "id": "att-file-1",
                                    "name": "trace.log",
                                    "mimeType": "text/plain",
                                    "sizeBytes": 4096
                                }
                            ]
                        }
                    },
                    {
                        "item": {
                            "id": "u2",
                            "messageId": "m-u2",
                            "type": "user_message",
                            "runId": "r2",
                            "text": "Hi"
                        }
                    }
                ]
            }
        }),
    );
    for _ in 0..20 {
        rt.frame(0.05);
    }
    decoded(&mut rt, tiny_png);
    decoded(&mut rt, tall_png);

    // Markdown elements rendered inside the user bubble
    assert!(
        rt.find("md-root-u1").is_some(),
        "user message must render via markdown host node"
    );
    assert!(shows(&rt, "Inspect build"));
    assert!(shows(&rt, "Verify list rendering"));
    assert!(
        rt.find("u1-copy-code-0").is_some(),
        "fenced code block in user message must render copy button"
    );
    assert!(
        rt.find("u1-wrap-0").is_some(),
        "fenced code block in user message must render wrap button"
    );
    assert!(
        rt.elements().iter().any(|e| !e.exiting
            && e.role == "link"
            && e.key.as_deref() == Some("t3-context://file/src/lib.rs")),
        "t3-context:// link must render as an interactive markdown link"
    );

    // User message text is natively selectable
    rt.update(|_, tx| tx.select_all_text("md-root-u1"));
    rt.frame(1.0 / 60.0);
    let selected = rt.selected_text().unwrap_or_default();
    assert!(
        selected.contains("Inspect build") && selected.contains("cargo test"),
        "expected selectable user message markdown text, got: {selected:?}"
    );

    // Image preview grid sits above the user message bubble, and non-image file renders as a chip
    let img_grid = rect(&rt, "media-user-att-u1");
    let bubble = rect(&rt, "user-bubble-u1");
    assert!(
        img_grid[1] + img_grid[3] <= bubble[1] + 0.5,
        "image preview grid ({img_grid:?}) must sit above user bubble ({bubble:?})"
    );
    assert!(rt.find("user-att-img-u1-0").is_some());
    assert!(rt.find("user-att-img-u1-1").is_some());
    assert!(rt.find("user-att-file-u1-0").is_some());
    assert!(shows(&rt, "trace.log"));
    assert!(shows(&rt, "4 KB"));

    // Clicking anywhere on an attached image's tile opens it over the thread and closing dismisses it
    let tile = rect(&rt, "user-att-img-u1-0");
    let previews = rt
        .elements()
        .into_iter()
        .filter(|e| e.label.as_deref() == Some("Open shot-a.png"))
        .map(|e| e.rect)
        .collect::<Vec<_>>();
    assert_eq!(previews, [tile], "the whole tile opens the image");
    rt.click("user-att-img-u1-0");
    rt.frame(0.1);
    assert!(rt.find("file-preview").is_some() && shows(&rt, "shot-a.png"));
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    assert!(rt.find("file-preview").is_none());

    // Short user message bubble shrink-wraps tightly instead of stretching to maxW
    let short_bubble = rect(&rt, "user-bubble-u2");
    assert!(
        short_bubble[2] < 120.0,
        "short user message bubble should shrink-wrap, got width {}",
        short_bubble[2]
    );
}

#[test]
fn user_message_footer_shows_local_time_copy_and_copy_link_with_feedback() {
    let (mut rt, _rx, stream) = active_thread();
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": { "id": "t" },
                "runs": [{ "id": "r1", "status": "completed" }],
                "messages": [
                    {
                        "id": "msg-user-1",
                        "role": "user",
                        "text": "Review the diff carefully",
                        "createdAt": "2026-12-17T15:48:00.000Z"
                    }
                ],
                "visibleTurnItems": [
                    {
                        "item": {
                            "id": "u1",
                            "messageId": "msg-user-1",
                            "type": "user_message",
                            "runId": "r1",
                            "text": "Review the diff carefully",
                            "createdAt": "2026-12-17T15:48:00.000Z"
                        }
                    }
                ]
            }
        }),
    );
    rt.frame(0.3);

    let bubble = rect(&rt, "user-bubble-u1");
    let footer = rect(&rt, "user-footer-u1");
    assert!(
        footer[1] >= bubble[1] + bubble[3] - 0.5,
        "user footer ({footer:?}) must sit beneath user bubble ({bubble:?})"
    );
    assert!(
        element(&rt, "user-footer-u1").opacity < 0.01,
        "user footer (time + buttons) must stay hidden at rest"
    );

    // Hover user bubble to reveal time + action buttons without layout shift
    let (bx, by) = rt.find("user-bubble-u1").unwrap();
    rt.pointer_move(bx, by);
    rt.frame(0.2);
    assert_eq!(rect(&rt, "user-bubble-u1"), bubble);
    assert_eq!(rect(&rt, "user-footer-u1"), footer);
    assert!(
        element(&rt, "user-footer-u1").opacity > 0.99,
        "user footer (time + buttons) must fade in on hover"
    );
    let time_text = element(&rt, "user-time-u1").text.unwrap_or_default();
    assert!(
        time_text.ends_with(" AM") || time_text.ends_with(" PM"),
        "expected formatted local time label, got: {time_text:?}"
    );
    assert_eq!(
        element(&rt, "copy-user-u1").label.as_deref(),
        Some("Copy message")
    );
    assert_eq!(
        element(&rt, "copy-link-user-u1").label.as_deref(),
        Some("Copy message link")
    );

    // Copy message copies text and briefly switches to copied state
    rt.click("copy-user-u1");
    rt.frame(0.1);
    assert_eq!(
        clipboard.content().unwrap().text(),
        "Review the diff carefully"
    );
    assert_eq!(
        element(&rt, "copy-user-u1").label.as_deref(),
        Some("Copied")
    );
    rt.frame(1.7);
    assert_eq!(
        element(&rt, "copy-user-u1").label.as_deref(),
        Some("Copy message")
    );

    // Copy message link copies unblock://thread/<threadId>#<messageId>
    rt.click("copy-link-user-u1");
    rt.frame(0.1);
    assert_eq!(
        clipboard.content().unwrap().text(),
        "unblock://thread/t#msg-user-1"
    );
    assert_eq!(
        element(&rt, "copy-link-user-u1").label.as_deref(),
        Some("Copied link")
    );
    rt.frame(1.7);
    assert_eq!(
        element(&rt, "copy-link-user-u1").label.as_deref(),
        Some("Copy message link")
    );

    // Moving pointer off the message hides the footer again
    rt.pointer_move(4., 4.);
    rt.frame(0.2);
    assert!(
        element(&rt, "user-footer-u1").opacity < 0.01,
        "user footer must hide again when unhovered"
    );
}

#[test]
fn a_bare_compact_command_is_hidden_whoever_sent_it_while_one_with_a_focus_stays() {
    let (mut rt, _rx, stream) = active_thread();
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": { "id": "t" },
                "runs": [],
                "messages": [
                    {
                        "id": "m-auto-1",
                        "role": "user",
                        "text": "/compact",
                        "createdBy": "user",
                        "creationSource": "server",
                        "idleCompaction": "afterIdle",
                        "attachments": []
                    },
                    {
                        "id": "m-auto-2",
                        "role": "user",
                        "text": "/compact",
                        "createdBy": "agent",
                        "creationSource": "server",
                        "attachments": []
                    },
                    {
                        "id": "m-explicit",
                        "role": "user",
                        "text": "/compact",
                        "createdBy": "user",
                        "creationSource": "web",
                        "attachments": []
                    },
                    {
                        "id": "m-focus",
                        "role": "user",
                        "text": "/compact keep the plan",
                        "createdBy": "user",
                        "creationSource": "web",
                        "attachments": []
                    }
                ],
                "visibleTurnItems": [
                    {
                        "item": {
                            "id": "u-auto-1",
                            "messageId": "m-auto-1",
                            "type": "user_message",
                            "runId": "r1",
                            "text": "/compact",
                            "idleCompaction": "afterIdle"
                        }
                    },
                    {
                        "item": {
                            "id": "u-auto-2",
                            "messageId": "m-auto-2",
                            "type": "user_message",
                            "runId": "r2",
                            "text": "/compact",
                            "createdBy": "agent",
                            "creationSource": "server"
                        }
                    },
                    {
                        "item": {
                            "id": "u-explicit",
                            "messageId": "m-explicit",
                            "type": "user_message",
                            "runId": "r3",
                            "text": "/compact",
                            "createdBy": "user",
                            "creationSource": "web"
                        }
                    },
                    {
                        "item": {
                            "id": "u-focus",
                            "messageId": "m-focus",
                            "type": "user_message",
                            "runId": "r4",
                            "text": "/compact keep the plan",
                            "createdBy": "user",
                            "creationSource": "web"
                        }
                    }
                ]
            }
        }),
    );
    rt.frame(0.3);

    assert!(
        rt.find("user-bubble-u-auto-1").is_none(),
        "idleCompaction /compact message must not render in transcript"
    );
    assert!(
        rt.find("user-bubble-u-auto-2").is_none(),
        "server/agent auto-compaction /compact message must not render in transcript"
    );
    assert!(
        rt.find("user-bubble-u-explicit").is_none(),
        "/compact sent by a person must not render in transcript"
    );
    assert!(
        rt.find("user-bubble-u-focus").is_some(),
        "/compact with a focus must stay visible in transcript"
    );
}

#[test]
fn assistant_message_footer_copy_fork_navigation_and_streaming_visibility() {
    let (mut rt, rx, stream) = active_thread();
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": { "id": "t" },
                "runs": [
                    { "id": "r1", "status": "running", "startedAt": "2026-12-17T15:40:00.000Z" }
                ],
                "visibleTurnItems": [
                    { "item": { "id": "u1", "messageId": "m-u1", "type": "user_message", "runId": "r1", "text": "Explain layers" } },
                    { "item": { "id": "a1", "messageId": "m-a1", "type": "assistant_message", "phase": "final_answer", "runId": "r1", "text": "Drafting answer...", "status": "running", "streaming": true } }
                ]
            }
        }),
    );
    rt.frame(0.2);

    // Assistant footer must stay hidden while actively streaming
    assert!(
        rt.find("assistant-footer-a1").is_none(),
        "assistant footer must be hidden while streaming"
    );

    // Complete run r1 and assistant message a1, plus add a failed run r2 to verify Fork hides for incomplete runs
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": { "id": "t" },
                "runs": [
                    { "id": "r1", "status": "completed", "startedAt": "2026-12-17T15:40:00.000Z", "completedAt": "2026-12-17T15:43:00.000Z" },
                    { "id": "r2", "status": "failed", "startedAt": "2026-12-17T15:44:00.000Z" }
                ],
                "visibleTurnItems": [
                    { "item": { "id": "u1", "messageId": "m-u1", "type": "user_message", "runId": "r1", "text": "Explain layers" } },
                    { "item": { "id": "a1", "messageId": "m-a1", "type": "assistant_message", "phase": "final_answer", "runId": "r1", "text": "Use Effect layers at the boundary.", "status": "completed", "streaming": false, "completedAt": "2026-12-17T15:43:00.000Z" } },
                    { "item": { "id": "u2", "messageId": "m-u2", "type": "user_message", "runId": "r2", "text": "Try again" } },
                    { "item": { "id": "a2", "messageId": "m-a2", "type": "assistant_message", "phase": "final_answer", "runId": "r2", "text": "Partial failure output.", "status": "completed", "streaming": false, "completedAt": "2026-12-17T15:45:00.000Z" } }
                ]
            }
        }),
    );
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();

    // Completed run r1 has footer hidden at rest, revealed on hover with Copy, Fork, Reply, and local time
    assert!(rt.find("assistant-footer-a1").is_some());
    assert!(
        element(&rt, "assistant-footer-a1").opacity < 0.01,
        "assistant footer (buttons + time) must stay hidden at rest"
    );
    let footer_before = rect(&rt, "assistant-footer-a1");
    let (ax, ay) = rt.find("assistant-msg-a1").unwrap();
    rt.pointer_move(ax, ay);
    rt.frame(0.2);
    assert_eq!(rect(&rt, "assistant-footer-a1"), footer_before);
    assert!(
        element(&rt, "assistant-footer-a1").opacity > 0.99,
        "assistant footer (buttons + time) must fade in on hover"
    );
    assert_eq!(
        element(&rt, "copy-msg-a1").label.as_deref(),
        Some("Copy message")
    );
    assert_eq!(
        element(&rt, "fork-msg-a1").label.as_deref(),
        Some("Fork from this response")
    );
    assert_eq!(
        element(&rt, "reply-msg-a1").label.as_deref(),
        Some("Reply to this response")
    );
    let time_text = element(&rt, "msg-time-a1").text.unwrap_or_default();
    assert!(
        time_text.ends_with(" AM") || time_text.ends_with(" PM"),
        "expected formatted assistant local time label, got: {time_text:?}"
    );
    // Failed run r2 has Copy & Reply but NOT Fork
    assert!(rt.find("assistant-footer-a2").is_some());
    assert!(rt.find("fork-msg-a2").is_none());

    // Copy assistant response
    rt.click("copy-msg-a1");
    rt.frame(0.1);
    assert_eq!(
        clipboard.content().unwrap().text(),
        "Use Effect layers at the boundary."
    );
    assert_eq!(element(&rt, "copy-msg-a1").label.as_deref(), Some("Copied"));
    rt.frame(1.7);
    assert_eq!(
        element(&rt, "copy-msg-a1").label.as_deref(),
        Some("Copy message")
    );

    // Fork invokes threads.fork with { threadId, runId } and navigates to returned forked threadId
    rt.click("fork-msg-a1");
    rt.frame(0.1);
    let fork_req = rx.try_recv().expect("expected threads.fork RPC");
    assert_eq!(
        fork_req["params"],
        json!({ "id": "threads.fork", "input": { "threadId": "t", "runId": "r1" } })
    );
    reply(
        &mut rt,
        &fork_req,
        json!({
            "threadId": "t-forked",
            "sequence": 1,
            "forkOf": { "threadId": "t", "runId": "r1" },
            "worktreePath": null,
            "branch": null,
            "agentFolder": "/repo",
            "submodules": null,
            "next": "Continue in t-forked"
        }),
    );
    rt.frame(0.2);

    let calls: Vec<_> = rx.try_iter().collect();
    assert!(
        calls.iter().any(|c| {
            c["method"] == "stream.subscribe"
                && c["params"]["id"] == "threads.thread"
                && c["params"]["input"]["threadId"] == "t-forked"
        }),
        "expected navigation to subscribe to forked thread t-forked, got: {calls:?}"
    );
}

fn reply_thread() -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx, stream) = active_thread();
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": { "id": "t" },
                "runs": [
                    { "id": "r0", "status": "completed", "completedAt": "2026-12-17T15:42:00.000Z" },
                    { "id": "r1", "status": "completed", "completedAt": "2026-12-17T15:43:00.000Z" }
                ],
                "visibleTurnItems": [
                    { "item": { "id": "a0", "messageId": "m-a0", "type": "assistant_message", "phase": "final_answer", "runId": "r0", "text": "Start with the command.", "status": "completed" } },
                    { "item": { "id": "u1", "messageId": "m-u1", "type": "user_message", "runId": "r1", "text": "How should we wire services?" } },
                    { "item": { "id": "a1", "messageId": "m-a1", "type": "assistant_message", "phase": "final_answer", "runId": "r1", "text": "Use Effect 4 layers for service wiring.\nKeep platform adapters at the boundary.", "status": "completed", "streaming": false, "completedAt": "2026-12-17T15:43:00.000Z" } }
                ]
            }
        }),
    );
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();
    (rt, rx)
}

#[test]
fn assistant_reply_quote_bar_prepends_excerpt_and_supports_dismiss() {
    let (mut rt, rx) = reply_thread();

    // Click Reply to attach quote bar above the composer
    rt.click("reply-msg-a1");
    rt.frame(0.1);
    let reply_bar = rect(&rt, "composer-reply-bar");
    let composer_rect = rect(&rt, "composer");
    assert!(
        reply_bar[1] + reply_bar[3] <= composer_rect[1] + 0.5,
        "reply quote bar ({reply_bar:?}) must sit above composer ({composer_rect:?})"
    );
    assert!(
        element(&rt, "composer-reply-preview")
            .text
            .as_deref()
            .is_some_and(|t| t.contains("Use Effect 4 layers for service wiring.")),
        "reply quote bar must preview assistant response"
    );

    // Dismissing clears the reply quote bar
    rt.click("composer-reply-dismiss");
    rt.frame(0.1);
    assert!(
        rt.find("composer-reply-bar").is_none(),
        "dismiss button must clear the reply quote bar"
    );

    let send_req = send_reply(&mut rt, &rx);
    assert!(
        rt.find("composer-reply-bar").is_none(),
        "sending a reply must clear the reply target"
    );
    assert_eq!(
        send_req["params"]["input"]["text"],
        "> Use Effect 4 layers for service wiring.\n> Keep platform adapters at the boundary.\n\nCan you show an example?"
    );
}

fn send_reply(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> Value {
    rt.click("reply-msg-a1");
    rt.frame(0.1);
    assert!(rt.find("composer-reply-bar").is_some());
    rt.click("composer-t");
    rt.paste("Can you show an example?");
    rt.frame(0.1);
    rt.click("send");
    rt.frame(0.1);
    let send = rx.recv_timeout(std::time::Duration::from_secs(3)).unwrap();
    assert_eq!(send["params"]["id"], "threads.send");
    send
}

#[test]
fn a_refused_reply_restores_its_draft_and_reply_bar_without_overwriting_newer_input() {
    let (mut rt, rx) = reply_thread();
    let refuse = |rt: &mut Runtime<Window>, send: &Value| {
        receive(
            rt,
            Data::from_json(&json!({"id": send["id"], "error": {"message": "Agent unavailable"}})),
        );
        rt.frame(0.1);
    };

    let first = send_reply(&mut rt, &rx);
    refuse(&mut rt, &first);
    assert!(shows(&rt, "Agent unavailable"));
    assert_eq!(
        rt.state.text_fields["composer-t"].text,
        "Can you show an example?"
    );
    assert!(rt.find("composer-reply-bar").is_some());

    rt.click("send");
    rt.frame(0.1);
    let retry = rx.try_recv().expect("retried threads.send");
    assert_eq!(retry["params"]["id"], "threads.send");
    assert_eq!(
        retry["params"]["input"]["text"],
        first["params"]["input"]["text"]
    );

    rt.click("composer-t");
    rt.paste("A newer thought");
    rt.frame(0.1);
    refuse(&mut rt, &retry);
    assert_eq!(rt.state.text_fields["composer-t"].text, "A newer thought");
    assert!(rt.find("composer-reply-bar").is_none());
    assert!(rt.find("copy-unsent").is_some());

    let (mut rt, rx) = reply_thread();
    let pending = send_reply(&mut rt, &rx);
    rt.click("reply-msg-a0");
    rt.frame(0.1);
    refuse(&mut rt, &pending);
    assert!(rt.state.text_fields["composer-t"].text.is_empty());
    assert_eq!(
        element(&rt, "composer-reply-preview").text.as_deref(),
        Some("Start with the command.")
    );
    assert!(rt.find("copy-unsent").is_some());
}

#[test]
fn a_reply_interrupted_by_reopening_keeps_its_quote_separate_from_the_draft() {
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("interrupted-reply"),
        space: "test".into(),
        socket: "unused".into(),
    };
    std::fs::create_dir_all(workspace.home.join("spaces/test")).unwrap();
    let (mut rt, rx) = reply_thread();
    rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
    let send = send_reply(&mut rt, &rx);
    drop(rt);

    let (mut rt, rx) = live_runtime();
    rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
    let stream = connect_thread(&mut rt, &rx);
    let check = rx.try_recv().unwrap();
    assert_eq!(check["params"]["id"], "threads.checkSend");
    answer_projects(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    reply(
        &mut rt,
        &check,
        json!({"recorded":false,"messageId":"sent:missing"}),
    );
    assert_eq!(
        rt.state.text_fields["composer-t"].text,
        "Can you show an example?"
    );
    assert!(rt.find("composer-reply-bar").is_some());
    rt.click("send");
    rt.frame(0.1);
    let retry = rx.recv_timeout(std::time::Duration::from_secs(3)).unwrap();
    assert_eq!(
        retry["params"]["input"]["text"],
        send["params"]["input"]["text"]
    );
    drop(rt);
    std::fs::remove_dir_all(workspace.home).unwrap();
}

#[test]
fn composer_live_markdown_styles_and_submits_cleanly() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    let body = "# Plan\n- Update **composer** with `spans` and [docs](https://unblock.dev)\n> Keep it *fast*\n```rust\nfn main() {}\n```";
    rt.click("composer-t");
    rt.paste(body);
    rt.frame(0.016);

    let (spans, fills) = rt
        .state
        .rows
        .field_markdown_stats("composer-t")
        .expect("composer-t should build live markdown decorations");
    assert!(spans > 8, "expected styled markdown spans, got {spans}");
    assert_eq!(fills, 2, "expected the bar of the quote and the code block");
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-t")
            .map(|e| e.text.as_str()),
        Some(body)
    );

    press(&mut rt, rune::Key::Enter);
    let sent = rx
        .try_recv()
        .expect("enter submits closed markdown message");
    assert_send(&sent, json!({"threadId":"t","text":body}));
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-t")
            .map(|e| e.text.as_str()),
        Some("")
    );
    assert!(
        rt.state.rows.field_markdown_stats("composer-t").is_none(),
        "empty composer should clear cached markdown decorations"
    );
}

#[test]
fn composer_unclosed_code_fence_enter_inserts_newline_and_primary_enter_submits() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );

    rt.click("composer-t");
    rt.paste("```rust\nfn main() {");
    rt.frame(0.016);

    let (spans, fills) = rt
        .state
        .rows
        .field_markdown_stats("composer-t")
        .expect("unclosed fence should still style live");
    assert!(spans > 0 && fills == 1);

    press(&mut rt, rune::Key::Enter);
    assert!(
        rx.try_recv().is_err(),
        "Enter inside an unclosed code fence must insert a newline instead of submitting"
    );
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-t")
            .map(|e| e.text.as_str()),
        Some("```rust\nfn main() {\n")
    );

    rt.paste("    let x = 1;");
    press(&mut rt, rune::Key::Enter);
    assert!(rx.try_recv().is_err());
    rt.paste("}\n```");
    rt.frame(0.016);

    let closed_body = "```rust\nfn main() {\n    let x = 1;\n}\n```";
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-t")
            .map(|e| e.text.as_str()),
        Some(closed_body)
    );
    press(&mut rt, rune::Key::Enter);
    let sent = rx.try_recv().expect("Enter submits once fence is closed");
    assert_send(&sent, json!({"threadId":"t","text":closed_body}));
    reply(&mut rt, &sent, json!({"delivery":"started"}));

    rt.click("composer-t");
    rt.paste("```py\nprint(1)");
    rt.frame(0.016);
    let primary_enter = rune::KeyEvent {
        key: rune::Key::Enter,
        mods: rune::Mods {
            cmd: true,
            ..Default::default()
        },
    };
    rt.key(primary_enter.clone());
    rt.key_up(primary_enter);
    rt.frame(0.016);
    let sent_primary = rx
        .try_recv()
        .expect("Cmd/Ctrl+Enter must still submit inside an unclosed code fence");
    assert_send(
        &sent_primary,
        json!({"threadId":"t","text":"```py\nprint(1)"}),
    );
}

#[test]
fn draft_composer_live_markdown_works_and_plain_fields_stay_unstyled() {
    let (mut rt, rx) = live_runtime();
    let _stream = connect(&mut rt, &rx);

    find_shortcut(&mut rt);
    let find_id = focused(&rt).expect("find search input should focus");
    rt.paste("**not markdown**");
    rt.frame(0.016);
    assert_eq!(
        rt.state.text_fields.get(&find_id).map(|e| e.text.as_str()),
        Some("**not markdown**")
    );
    assert!(
        rt.state.rows.field_markdown_stats(&find_id).is_none(),
        "search inputs must stay plain text without markdown styling"
    );
    let _ = rx.try_iter().collect::<Vec<_>>();

    rt.click("new-thread");
    rt.frame(0.2);
    if let Some(list) = rx.try_iter().find(|f| f["params"]["id"] == "projects.list") {
        reply(
            &mut rt,
            &list,
            json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
        );
    }
    let _ = rx.try_iter().collect::<Vec<_>>();

    rt.click("composer-new");
    rt.paste("# Draft\n```ts\nconst x = 1;");
    rt.frame(0.016);
    let (spans, fills) = rt
        .state
        .rows
        .field_markdown_stats("composer-new")
        .expect("draft composer should render live markdown");
    assert!(spans > 0 && fills == 1);

    press(&mut rt, rune::Key::Enter);
    assert!(
        rx.try_recv().is_err(),
        "Enter inside an unclosed fence in draft composer must insert newline"
    );
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-new")
            .map(|e| e.text.as_str()),
        Some("# Draft\n```ts\nconst x = 1;\n")
    );

    rt.paste("```");
    rt.frame(0.016);
    press(&mut rt, rune::Key::Enter);
    let create = rx
        .try_recv()
        .expect("Enter submits draft once code fence is closed");
    assert_eq!(create["params"]["id"], "threads.create");
}

#[test]
fn the_island_becomes_the_way_back_to_the_end_while_scrolled_up()
{
    let (mut rt, _rx, stream) = active_thread();
    let mut items = Vec::new();
    for i in 0..24 {
        items.push(json!({
            "item": {
                "id": format!("u{i}"),
                "messageId": format!("mu{i}"),
                "type": "user_message",
                "runId": format!("r{i}"),
                "text": format!("Question number {i} with enough text to fill height cleanly.")
            }
        }));
        items.push(json!({
            "item": {
                "id": format!("a{i}"),
                "messageId": format!("ma{i}"),
                "type": "assistant_message",
                "phase": "final_answer",
                "runId": format!("r{i}"),
                "text": format!("Detailed response {i}.\n\nSecond paragraph for response {i} to make the thread scrollable."),
                "status": "completed",
                "streaming": false
            }
        }));
    }
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": { "id": "t" },
                "runs": [],
                "visibleTurnItems": items
            }
        }),
    );
    rt.frame(0.5);

    assert!(
        rt.find("scroll-to-end").is_none(),
        "the way back must stay hidden when already at the end"
    );

    // Scroll up away from the bottom with a real wheel gesture
    rt.wheel(800., 400., 800.);
    rt.frame(0.05);
    rt.frame(0.5);

    let pill = rect(&rt, "scroll-to-end");
    let composer = rect(&rt, "composer");
    assert!(
        ((pill[0] + pill[2] / 2.) - (composer[0] + composer[2] / 2.)).abs() < 0.5,
        "{pill:?} must be centered over {composer:?}"
    );
    assert!(
        (composer[1] - pill[1] - pill[3] - 10.).abs() < 0.5,
        "{pill:?} must float 10px above {composer:?}"
    );

    rt.click("scroll-to-end");
    rt.frame(0.5);
    rt.frame(0.5);
    assert!(
        rt.find("scroll-to-end").is_none(),
        "the way back must go once at the end"
    );
}

#[test]
fn scroll_to_bottom_mid_stream_hides_button_and_resumes_following_without_bouncing() {
    let (mut rt, _rx, stream) = active_thread();
    let update = |rt: &mut Runtime<Window>, count: usize| {
        let text = (1..=count)
            .map(|n| {
                format!(
                    "Paragraph {n}. {}",
                    "Streaming details arrive continuously. ".repeat(5)
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        deliver(
            rt,
            &stream,
            json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
                "id":"reply","runId":"run","type":"assistant_message","text":text,"streaming":true,"status":"running"
            }}}),
        );
    };
    for i in 1..=25 {
        update(&mut rt, i);
    }
    for _ in 0..10 {
        rt.frame(0.04);
    }
    rt.wheel(800., 400., 800.);
    for _ in 0..10 {
        rt.frame(0.04);
    }
    assert!(
        rt.find("scroll-to-end").is_some() && rt.find("working-pill").is_none(),
        "the way back must replace the work pill while scrolled up"
    );

    let btn_rect = rect(&rt, "scroll-to-end");
    let (bx, by) = (
        btn_rect[0] + btn_rect[2] * 0.5,
        btn_rect[1] + btn_rect[3] * 0.5,
    );
    rt.pointer_down(bx, by);
    rt.pointer_up(bx, by);
    // Stream chunks arriving every ~112 ms at real 60 Hz frame steps (without click()'s synthetic settle).
    let mut paragraphs = 25;
    let mut max_dip = 0.0_f32;
    let mut offered = false;
    for step in 0..15 {
        paragraphs += 3;
        let text = (1..=paragraphs)
            .map(|n| {
                format!(
                    "Paragraph {n}. {}",
                    "Streaming details arrive continuously. ".repeat(5)
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        let event = chunk(
            &stream,
            json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
                "id":"reply","runId":"run","type":"assistant_message","text":text,"streaming":true,"status":"running"
            }}}),
        );
        rt.update(|s, _| s.thread_frame(event).unwrap());
        for _ in 0..7 {
            rt.frame(0.016);
            if step >= 4 {
                let composer = rect(&rt, "composer");
                let reply = element(&rt, "row-msg-reply");
                let dip = (reply.rect[1] + reply.rect[3]) - composer[1];
                max_dip = max_dip.max(dip);
                offered |= rt.find("scroll-to-end").is_some();
            }
        }
    }
    assert!(
        max_dip < 4.0,
        "viewport bounced {max_dip:.1}px behind the composer during streaming after Jump to bottom"
    );
    assert!(
        !offered,
        "the way back flickered on while following the end"
    );

    // Scrolling up mid-glide must cancel the return and leave the reader where they scrolled.
    rt.wheel(800., 400., 900.);
    rt.frame(0.05);
    rt.frame(0.5);
    assert!(rt.find("scroll-to-end").is_some());
    let btn_rect = rect(&rt, "scroll-to-end");
    let (bx, by) = (
        btn_rect[0] + btn_rect[2] * 0.5,
        btn_rect[1] + btn_rect[3] * 0.5,
    );
    rt.pointer_down(bx, by);
    rt.pointer_up(bx, by);
    rt.frame(0.016);
    rt.wheel(800., 400., 600.);
    for _ in 0..20 {
        rt.frame(0.04);
    }
    assert!(
        rt.find("scroll-to-end").is_some(),
        "wheeling up mid-glide must cancel the jump"
    );
}

#[test]
fn switching_away_from_a_following_thread_and_returning_stays_at_the_bottom() {
    let (mut rt, rx) = live_runtime();
    let sidebar = chunk(
        "1",
        json!({
            "kind": "snapshot",
            "rows": [
                {
                    "threadId": "t", "projectId": "p", "title": "First",
                    "section": "active", "orderKey": "a", "updatedAt": "2026-12-15T10:10:00Z",
                    "providerInstanceId": "scripted", "modelSelection": {"instanceId": "scripted", "model": "scripted-model"}
                },
                {
                    "threadId": "t2", "projectId": "p", "title": "Second",
                    "section": "active", "orderKey": "b", "updatedAt": "2026-12-15T10:10:01Z",
                    "providerInstanceId": "scripted", "modelSelection": {"instanceId": "scripted", "model": "scripted-model"}
                }
            ],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    );
    rt.update(|s, _| s.thread_frame(sidebar).unwrap());
    rt.frame(0.2);
    let stream1 = rx
        .try_iter()
        .find(|f| f["method"] == "stream.subscribe" && f["params"]["input"]["threadId"] == "t")
        .expect("subscribe t")["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let make_items = |count: usize| -> Vec<Value> {
        (0..count)
            .flat_map(|i| {
                [
                    json!({"item":{"id":format!("u{i}"),"messageId":format!("mu{i}"),"type":"user_message","runId":format!("r{i}"),"text":format!("Question {i}")}}),
                    json!({"item":{"id":format!("a{i}"),"messageId":format!("ma{i}"),"type":"assistant_message","phase":"final_answer","runId":format!("r{i}"),"text":format!("Answer {i}.\n\nMore detail for answer {i}."), "status":"completed","streaming":false}}),
                ]
            })
            .collect()
    };
    deliver(
        &mut rt,
        &stream1,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":make_items(20)}}),
    );
    rt.frame(0.3);
    // Scroll up and return to the bottom so on_scroll_offset has recorded a nonzero offset.
    rt.wheel(800., 400., 400.);
    rt.frame(0.1);
    rt.wheel(800., 400., -800.);
    rt.frame(0.05);
    rt.frame(0.5);
    assert!(rt.find("scroll-to-end").is_none());
    assert!(shows(&rt, "Answer 19."));

    // Switch to t2 so t's virtual list unmounts and Motion::tick runs.
    rt.click("t2");
    rt.frame(0.1);
    rt.frame(0.1);
    let stream2 = rx
        .try_iter()
        .find(|f| f["method"] == "stream.subscribe" && f["params"]["input"]["threadId"] == "t2")
        .expect("subscribe t2")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    deliver(
        &mut rt,
        &stream2,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t2"},"runs":[],"visibleTurnItems":[]}}),
    );
    rt.frame(0.1);

    // Return to t, which got 10 more turns while away.
    deliver(
        &mut rt,
        &stream1,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":make_items(30)}}),
    );
    rt.click("t");
    rt.frame(0.3);
    assert!(
        shows(&rt, "Answer 29."),
        "returning to a thread that was following the bottom must show the newest message"
    );
    assert!(
        rt.find("scroll-to-end").is_none(),
        "returning to a following thread must stay at the bottom"
    );

    // Converse: if the user scrolled up in t, switching to t2 and back must preserve that offset.
    rt.wheel(800., 400., 900.);
    rt.frame(0.05);
    rt.frame(0.5);
    let scrolled_y = element(&rt, "transcript-t").scrolled[1];
    assert!(scrolled_y > 0.);
    assert!(rt.find("scroll-to-end").is_some());
    motion_audit::tap(&mut rt, "t2");
    rt.frame(0.1);
    rt.frame(0.1);
    motion_audit::tap(&mut rt, "t");
    rt.frame(0.3);
    let restored_y = element(&rt, "transcript-t").scrolled[1];
    assert!(
        (restored_y - scrolled_y).abs() < 4.,
        "returning to a scrolled-up thread must preserve its offset (was {scrolled_y}, got {restored_y})"
    );
}

#[test]
fn composer_shift_enter_turns_a_plain_fence_into_an_editable_code_block() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    let shift_enter = rune::KeyEvent {
        key: rune::Key::Enter,
        mods: rune::Mods {
            shift: true,
            ..Default::default()
        },
    };
    rt.click("composer-t");
    rt.paste("```");
    rt.frame(0.016);
    assert_eq!(
        rt.state.rows.field_markdown_stats("composer-t"),
        Some((0, 0)),
        "the opening line should still look like ordinary text"
    );
    rt.key(shift_enter.clone());
    rt.key_up(shift_enter.clone());
    rt.frame(0.016);
    assert!(shows(&rt, "Plain text"));
    assert!(rx.try_recv().is_err());
    press(&mut rt, rune::Key::Backspace);
    assert_eq!(rt.state.text_fields["composer-t"].text, "");
    rt.paste("```");
    rt.key(shift_enter.clone());
    rt.key_up(shift_enter);
    rt.frame(0.016);
    for c in "fn main() {}".chars() {
        press(&mut rt, rune::Key::Text(c.into()));
    }
    rt.frame(0.016);
    assert_eq!(
        rt.state.text_fields["composer-t"].text,
        "```\nfn main() {}\n```"
    );
    rt.click("composer-t-language-trigger");
    let [x, y, ..] = element(&rt, "composer-t-language-option-bash").rect;
    rt.wheel(x + 10., y + 10., -180.);
    rt.frame(0.3);
    rt.click("composer-t-language-option-rust");
    rt.frame(0.2);
    assert!(shows(&rt, "Rust"));
    press(&mut rt, rune::Key::Enter);
    press(&mut rt, rune::Key::Text("//".into()));
    rt.click("send");
    let sent = rx.try_recv().expect("the fenced draft is sent once");
    assert_send(
        &sent,
        json!({"threadId":"t","text":"```rust\nfn main() {}\n//\n```"}),
    );
}

#[test]
fn composer_formats_a_list_as_it_grows_and_sends_what_was_typed() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    let next_line = |rt: &mut Runtime<Window>| {
        let key = rune::KeyEvent {
            key: rune::Key::Enter,
            mods: rune::Mods {
                shift: true,
                ..Default::default()
            },
        };
        rt.key(key.clone());
        rt.key_up(key);
        rt.frame(0.016);
    };
    rt.click("composer-t");
    rt.paste("1. Build it");
    next_line(&mut rt);
    rt.paste("Try it");
    next_line(&mut rt);
    next_line(&mut rt);
    rt.paste("- **Then** stop");
    rt.frame(0.016);
    assert_eq!(
        element(&rt, "composer-t").text.as_deref(),
        Some("1. Build it\n2. Try it\n• Then stop")
    );
    press(&mut rt, rune::Key::Enter);
    assert_send(
        &rx.try_recv().expect("the list is sent once"),
        json!({"threadId":"t","text":"1. Build it\n2. Try it\n- **Then** stop"}),
    );
}

#[test]
fn persistent_drafts_validate_uploads_and_reconcile_sends_after_reopening() {
    use std::{fs, os::unix::fs::PermissionsExt, sync::Arc};
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("drafts"),
        space: "test".into(),
        socket: "unused".into(),
    };
    let root = workspace.home.join("spaces/test");
    fs::create_dir_all(&root).unwrap();
    let open = || {
        let (mut rt, rx) = live_runtime();
        rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
        (rt, rx)
    };
    let snapshot = json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}});
    let (mut rt, rx) = open();
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, snapshot.clone());
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    attach_svg(&mut rt, &rx, &ready);
    rt.click("composer-t");
    rt.paste("Review these files");
    rt.frame(0.1);
    assert!(shows(&rt, "Review these files"));
    drop(rt);
    let path = root.join("desktop-drafts.json");
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let (mut rt, rx) = open();
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, snapshot.clone());
    assert!(shows(&rt, "Review these files"));
    let check = rx.try_recv().unwrap();
    assert_eq!(
        check["params"],
        json!({"id":"threads.attachmentFinish","input":{"attachmentId":"att-1"}})
    );
    assert!(rt.find("send").is_none());
    reply(
        &mut rt,
        &check,
        json!({"attachment":{"name":"github.svg","id":"att-1","type":"file"}}),
    );
    assert!(rt.find("attachment-0").is_some());
    rt.click("send");
    rt.frame(0.1);
    let send = rx.recv_timeout(std::time::Duration::from_secs(3)).unwrap();
    assert_send(
        &send,
        json!({"threadId":"t","text":"Review these files","attachments":["att-1"]}),
    );
    rt.click("composer-t");
    rt.paste("Newer edit");
    rt.frame(0.1);
    drop(rt);
    let (mut rt, rx) = open();
    let stream = connect_thread(&mut rt, &rx);
    let receipt = rx.try_recv().unwrap();
    assert_eq!(
        receipt["params"],
        json!({"id":"threads.checkSend","input":{"threadId":"t","messageId":send["params"]["input"]["messageId"]}})
    );
    answer_projects(&mut rt, &rx);
    reply(
        &mut rt,
        &receipt,
        json!({"recorded":true,"messageId":"sent:one"}),
    );
    deliver(&mut rt, &stream, snapshot.clone());
    assert!(shows(&rt, "Newer edit"));
    assert!(rx.try_recv().is_err());
    drop(rt);
    let (mut rt, rx) = open();
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, snapshot);
    assert!(shows(&rt, "Newer edit") && !shows(&rt, "Review these files"));
    assert!(rt.find("attachment-0").is_none() && rx.try_recv().is_err());
    drop(rt);
    fs::remove_dir_all(workspace.home).unwrap();
}

#[test]
fn a_persistent_send_the_writer_refuses_after_saving_takes_the_window_offline() {
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("refused-send"),
        space: "test".into(),
        socket: "unused".into(),
    };
    std::fs::create_dir_all(workspace.home.join("spaces/test")).unwrap();
    let (mut rt, rx) = live_runtime();
    rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    rt.click("composer-t");
    rt.paste("Check these edits");
    rt.frame(0.1);
    assert!(rt.state.kernel.as_ref().unwrap().writer.is_some());
    drop(rx);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    rt.update(|s, _| s.session = None);
    rt.frame(0.2);
    let offline = rt.state.kernel.as_ref().unwrap().writer.is_none();
    std::fs::remove_dir_all(workspace.home).unwrap();
    assert!(
        offline,
        "the window still counts on a writer that refused the saved send"
    );
}

#[test]
fn persistent_drafts_stay_separate_and_require_reattaching_expired_files() {
    use std::fs;
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("project-drafts"),
        space: "test".into(),
        socket: "unused".into(),
    };
    let root = workspace.home.join("spaces/test");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("desktop-drafts.json"), b"{").unwrap();
    let (mut rt, rx) = live_runtime();
    rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    rt.click("new-thread");
    rt.frame(0.3);
    let list = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "projects.list")
        .unwrap();
    reply(
        &mut rt,
        &list,
        json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
    );
    rt.click("composer-new");
    rt.paste("Project notes");
    rt.frame(0.1);
    rt.click("draft-project");
    rt.frame(0.3);
    rt.click("draft-project-none");
    rt.frame(0.3);
    assert_eq!(drafts::composer(&rt), "Project notes");
    rt.click("draft-project");
    rt.frame(0.3);
    rt.click("draft-project-p");
    rt.frame(0.3);
    drafts::write_draft(&mut rt, &rx, "Other notes");
    drafts::open_draft(&mut rt, &rx, "Project notes");
    drop(rt);
    let mut data: Value =
        serde_json::from_slice(&fs::read(root.join("desktop-drafts.json")).unwrap()).unwrap();
    data["pending"]["files"] =
        json!([{"threadId":"new","list":[{"id":"lost","name":"report.txt"}]}]);
    fs::write(
        root.join("desktop-drafts.json"),
        serde_json::to_vec(&data).unwrap(),
    )
    .unwrap();
    let (mut rt, rx) = live_runtime();
    rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
    deliver(
        &mut rt,
        "1",
        json!({"kind":"snapshot","projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}],"rows":[],"olderSettled":[]}),
    );
    let asked: Vec<_> = rx.try_iter().collect();
    let request = |id: &str| asked.iter().find(|f| f["params"]["id"] == id).unwrap();
    reply(
        &mut rt,
        request("projects.list"),
        json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
    );
    let validate = request("threads.attachmentFinish");
    receive(
        &mut rt,
        Data::from_json(&json!({"id":validate["id"],"error":{"message":"expired"}})),
    );
    assert_eq!(drafts::composer(&rt), "Project notes");
    assert!(shows(&rt, "Attach report.txt again") && rt.find("attachment-0").is_none());
    assert!(rt.find("send").is_none());
    drop(rt);
    fs::remove_dir_all(workspace.home).unwrap();
}

#[test]
fn uncertain_upload_blocks_send_until_explicitly_dismissed() {
    let (mut rt, rx) = live_runtime();
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(std::sync::Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    let empty = json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}});
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, empty.clone());
    attach_svg(&mut rt, &rx, &ready);
    rt.click("composer-t");
    rt.paste("Read this file");
    press(&mut rt, rune::Key::Enter);
    let send = rx.try_recv().unwrap();
    assert_eq!(send["params"]["input"]["attachments"], json!(["att-1"]));
    offline(&mut rt);
    let stream = connect_thread(&mut rt, &rx);
    let receipt = rx.try_recv().unwrap();
    answer_projects(&mut rt, &rx);
    deliver(&mut rt, &stream, empty);
    reply(
        &mut rt,
        &receipt,
        json!({"recorded":false,"messageId":"sent:one"}),
    );
    refuse_resend(&mut rt, &rx, &send);
    assert!(shows(&rt, "Read this file"));
    rt.click("composer-t");
    press(&mut rt, rune::Key::Enter);
    assert!(
        rx.try_recv().is_err(),
        "sent without the missing attachment"
    );
    rt.click("island-toggle");
    rt.frame(0.3);
    rt.click("attachment-error-dismiss");
    rt.frame(0.2);
    rt.click("send");
    rt.frame(0.2);
    assert_send(
        &rx.try_recv().unwrap(),
        json!({"threadId":"t","text":"Read this file"}),
    );
}

#[test]
fn interrupted_upload_validation_keeps_the_draft_for_reconnect() {
    let (mut rt, rx) = live_runtime();
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(std::sync::Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    let empty = json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}});
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, empty.clone());
    attach_svg(&mut rt, &rx, &ready);
    offline(&mut rt);
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, empty.clone());
    let check = rx.try_recv().unwrap();
    assert_eq!(check["params"]["id"], "threads.attachmentFinish");
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":check["id"],"error":{"data":[{"_tag":"Fail","error":{"_tag":"KernelStopping"}}]}}),
        ),
    );
    offline(&mut rt);
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, empty);
    let retry = rx
        .try_recv()
        .expect("revalidate the existing file after disconnect");
    assert_eq!(check["params"], retry["params"]);
    reply(
        &mut rt,
        &check,
        json!({"attachment":{"name":"wrong.svg","id":"att-1"}}),
    );
    assert!(rt.find("send").is_none());
    reply(
        &mut rt,
        &retry,
        json!({"attachment":{"name":"github.svg","id":"att-1"}}),
    );
    assert!(rt.find("attachment-0").is_some() && rt.find("send").is_some());
}

#[test]
fn recorded_queued_send_replaces_its_preview_without_a_turn_item() {
    reconnect_queued_send("queued");
    reconnect_queued_send("cancelled");
}

fn reconnect_queued_send(status: &str) {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[{"id":"r","ordinal":1,"status":"running"}],"visibleTurnItems":[]}}),
    );
    rt.click("composer-t");
    rt.paste("Handle this next");
    press(&mut rt, rune::Key::Enter);
    assert_eq!(rx.try_recv().unwrap()["params"]["id"], "threads.send");
    offline(&mut rt);
    let stream = connect_thread(&mut rt, &rx);
    let receipt = rx.try_recv().unwrap();
    answer_projects(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"running"},{"id":"q","ordinal":2,"status":status,"userMessageId":"sent:q","queuePosition":1}],
            "messages":[{"id":"sent:q","role":"user","text":"Handle this next"}],"visibleTurnItems":[]
        }}),
    );
    reply(
        &mut rt,
        &receipt,
        json!({"recorded":true,"messageId":"sent:q"}),
    );
    assert!(
        rt.find("user-pending").is_none(),
        "still showing a preview for a {status} send"
    );
    assert_eq!(shows(&rt, "1 queued"), status == "queued");
}

#[test]
fn concurrent_desktop_sessions_preserve_other_threads() {
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("concurrent-drafts"),
        space: "test".into(),
        socket: "unused".into(),
    };
    std::fs::create_dir_all(workspace.home.join("spaces/test")).unwrap();
    let first = workspace.session();
    let second = workspace.session();
    first.edit("composer-a", "A");
    first.update(|state| {
        state.pending = json!({"files":[{"threadId":"a","list":[{"id":"file-a","name":"Readme.md"}]}],"sends":[]});
        true
    });
    drop(first);
    second.edit("composer-b", "B");
    second.update(|state| {
        state.pending =
            json!({"files":[],"sends":[{"key":"b","text":"Earlier","clientId":"receipt-b"}]});
        true
    });
    drop(second);
    let reopened = workspace.session();
    let drafts = reopened.saved.borrow();
    assert_eq!(drafts.text.get("composer-a").map(String::as_str), Some("A"));
    assert_eq!(drafts.text.get("composer-b").map(String::as_str), Some("B"));
    assert_eq!(drafts.pending["files"][0]["threadId"], "a");
    assert_eq!(drafts.pending["sends"][0]["clientId"], "receipt-b");
    std::fs::remove_dir_all(&workspace.home).unwrap();
}

#[test]
fn a_bots_unsent_message_returns_after_a_relaunch_and_is_no_thread_draft() {
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("bot-drafts"),
        space: "test".into(),
        socket: "unused".into(),
    };
    let root = workspace.home.join("spaces/test");
    std::fs::create_dir_all(&root).unwrap();
    let open = || {
        let (mut rt, _rx) = live_header();
        rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
        list_bots(
            &mut rt,
            BOTS_STREAM,
            json!([{"id":"bot-radar","name":"Radar","accessMode":"auto","machine":"local","instructions":"Watch CI.","avatar":{"color":"cyan"},"modelSelection":{"instanceId":"scripted","model":"mini"}}]),
        );
        rt.frame(0.2);
        rt
    };
    let mut rt = open();
    rt.click("bot-radar");
    rt.frame(0.2);
    rt.click("composer-bot-radar");
    rt.paste("Private bot note");
    rt.frame(0.2);
    drop(rt);
    let mut rt = open();
    if rt.find("page-bots").is_some() {
        rt.click("t");
        rt.frame(0.2);
    }
    assert!(
        !shows(&rt, "Private bot note"),
        "a bot's message is listed among the drafts"
    );
    rt.click("bot-radar");
    rt.frame(0.2);
    assert_eq!(
        element(&rt, "composer-bot-radar").text.as_deref(),
        Some("Private bot note")
    );
    drop(rt);
    std::fs::remove_dir_all(&workspace.home).unwrap();
}

fn rewind_snapshot(rolled_back: bool) -> Value {
    let second = if rolled_back {
        "rolled_back"
    } else {
        "completed"
    };
    json!({
        "kind": "snapshot",
        "projection": {
            "thread": {
                "id": "t",
                "worktreePath": "/repo/.worktrees/t",
                "activeProviderThreadId": "pt1",
                "providerInstanceId": "p1"
            },
            "providerThreads": [{
                "id": "pt1",
                "appThreadId": "t",
                "providerInstanceId": "p1",
                "updatedAt": "2026-12-23T12:00:00Z",
                "contextUsage": { "usedTokens": 120000, "maxTokens": 200000 }
            }],
            "runs": [
                { "id": "r1", "ordinal": 1, "status": "completed" },
                { "id": "r2", "ordinal": 2, "status": second }
            ],
            "visibleTurnItems": [
                { "item": { "id": "u1", "type": "user_message", "runId": "r1", "text": "Write notes" } },
                { "item": { "id": "a1", "type": "assistant_message", "phase": "final_answer", "runId": "r1", "text": "Wrote notes.", "status": "completed" } },
                { "item": { "id": "u2", "type": "user_message", "runId": "r2", "text": "Rewrite them" } },
                { "item": { "id": "a2", "type": "assistant_message", "phase": "final_answer", "runId": "r2", "text": "Rewrote notes.", "status": "completed" } }
            ],
            "checkpointScopes": [{ "id": "root", "kind": "root_run" }],
            "checkpoints": [
                { "id": "c0", "scopeId": "root", "runId": null, "ordinalWithinScope": 0, "appRunOrdinal": null, "status": "ready", "files": [] },
                { "id": "c1", "scopeId": "root", "runId": "r1", "ordinalWithinScope": 1, "appRunOrdinal": 1, "status": "ready",
                  "files": [{ "path": "notes.txt", "kind": "added", "additions": 2, "deletions": 0 }] },
                { "id": "c2", "scopeId": "root", "runId": "r2", "ordinalWithinScope": 2, "appRunOrdinal": 2, "status": if rolled_back { "stale" } else { "ready" },
                  "files": [{ "path": "notes.txt", "kind": "modified", "additions": 1, "deletions": 1 }] }
            ]
        }
    })
}

#[test]
fn a_turn_shows_its_changes_and_edit_from_here_confirms_before_rewinding() {
    let (mut rt, rx, stream) = active_thread();
    deliver(&mut rt, &stream, rewind_snapshot(false));
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();

    assert!(
        rt.find("checkpoint-diff-r1").is_none() && rt.find("checkpoint-diff-r2").is_none(),
        "turn changes belong in the header, not the transcript"
    );
    let header_diff = element(&rt, "header-diff");
    assert_eq!(header_diff.label.as_deref(), Some("View Turn 2 diff"));
    assert!(!header_diff.raised, "header diff button must be ghosted");
    assert!(!shows(&rt, "1 file changed"));
    assert!(shows(&rt, "+1") && shows(&rt, "−1"));
    let diff = rect(&rt, "header-diff");
    let context = rect(&rt, "context");
    let details = rect(&rt, "thread-details");
    let panel = rect(&rt, "right-panel");
    assert_eq!(diff[3], 28.);
    let context_gap = diff[0] - (context[0] + context[2]);
    let diff_gap = details[0] - (diff[0] + diff[2]);
    let button_gap = panel[0] - (details[0] + details[2]);
    assert!(
        (context_gap - button_gap).abs() < 0.5 && (diff_gap - button_gap).abs() < 0.5,
        "header spacing should match the buttons ({button_gap}): context={context_gap}, diff={diff_gap}"
    );

    rt.click("rewind-u2");
    rt.frame(0.2);
    assert!(
        rx.try_recv().is_err(),
        "opening the dialog must not roll back"
    );
    assert!(element(&rt, "rollback-files").focusable);
    assert_eq!(focused(&rt).as_deref(), Some("rollback-cancel"));
    let [left, _, width, _] = rect(&rt, "rollback-files");
    assert!(left + width < rect(&rt, "rollback-cancel")[0]);
    assert!(shows(
        &rt,
        "Rewinds the conversation to before this message, removing 1 turn. Your prompt returns to the composer. Rewinding files also undoes all file changes since that message."
    ));

    rt.click("rollback-keep-files");
    rt.frame(0.1);
    let refused = rx.try_recv().expect("threads.rollback");
    assert_eq!(
        refused["params"],
        json!({"id": "threads.rollback", "input": {"threadId": "t", "turn": 1, "restoreFiles": false}})
    );
    receive(
        &mut rt,
        Data::from_json(&json!({"id": refused["id"], "error": {"message": "Stop the run first."}})),
    );
    assert_eq!(
        element(&rt, "rollback-error").text.as_deref(),
        Some("Stop the run first.")
    );
    assert!(
        rt.find("user-bubble-u2").is_some(),
        "a refused rewind keeps the conversation"
    );

    rt.click("rollback-files");
    rt.frame(0.1);
    let confirmed = rx.try_recv().expect("threads.rollback");
    assert_eq!(
        confirmed["params"],
        json!({"id": "threads.rollback", "input": {"threadId": "t", "turn": 1, "restoreFiles": true}})
    );
    reply(
        &mut rt,
        &confirmed,
        json!({"sequence": 9, "beforeRollback": "refs/unblock/before-rollback/t"}),
    );
    assert!(
        rt.find("rollback-confirm").is_some() && rt.find("rollback-notice").is_none(),
        "the rewind is done only when the kernel rolls the turn back"
    );
    deliver(&mut rt, &stream, rewind_snapshot(true));
    rt.frame(0.3);

    assert!(rt.find("rollback-confirm").is_none());
    assert!(rt.find("user-bubble-u2").is_none() && !shows(&rt, "Rewrote notes."));
    assert!(shows(&rt, "Wrote notes."));
    assert_eq!(
        element(&rt, "header-diff").label.as_deref(),
        Some("View Turn 1 diff")
    );
    assert!(shows(&rt, "+2"));
    assert_eq!(
        element(&rt, "rollback-notice").label.as_deref(),
        Some("Rewound to Turn 1. Files restored")
    );
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-t")
            .map(|e| e.text.as_str()),
        Some("Rewrite them")
    );

    let _ = rx.try_iter().collect::<Vec<_>>();
    rt.click("rollback-undo-files");
    rt.frame(0.1);
    let undo = rx.try_recv().expect("threads.rollback");
    assert_eq!(
        undo["params"],
        json!({"id": "threads.rollback", "input": {"threadId": "t", "turn": "beforeRollback"}})
    );
    reply(
        &mut rt,
        &undo,
        json!({"beforeRollback": "refs/unblock/before-rollback/t"}),
    );
    assert_eq!(
        element(&rt, "rollback-notice").label.as_deref(),
        Some("Put back the files from before the rewind")
    );

    rt.set_viewport((1280., 800.), 1.);
    rt.click("right-panel");
    rt.frame(0.5);
    assert!(
        rt.find("context").is_none() && rt.find("header-diff").is_some(),
        "the changes stay one press away in the narrow header beside a panel"
    );
}

#[test]
fn live_work_keeps_progress_visible_and_scrolls_with_the_transcript() {
    let (mut rt, _rx, stream) = active_thread();
    let mut items: Vec<_> = (0..14).map(|i| json!({"item":{"id":format!("prior{i}"),"type":"assistant_message","runId":format!("old{i}"),"text":"Previous answer."}})).collect();
    items.extend([
        json!({"item":{"id":"u","type":"user_message","runId":"r","text":"Check the project"}}),
        json!({"item":{"id":"a","type":"assistant_message","runId":"r","text":"I’ll check the build."}}),
        json!({"item":{"id":"old","type":"reasoning","runId":"r","text":"Earlier thought"}}),
    ]);
    for i in 0..12 {
        items.push(json!({"item":{"id":format!("cmd{i}"),"type":"command_execution","runId":"r","input":format!("cat file{i}"),"status":"completed"}}));
    }
    items.extend([
        json!({"item":{"id":"new","type":"reasoning","runId":"r","text":"Checking dependencies"}}),
        json!({"item":{"id":"test","type":"command_execution","runId":"r","input":"vp test","status":"running","startedAt":"2026-01-01T00:00:00Z"}}),
    ]);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[{"id":"r","status":"running","startedAt":"2026-01-01T00:00:00Z"}],"visibleTurnItems":items}}),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "I’ll check the build."));
    assert!(!shows(&rt, "Earlier thought"));
    assert!(shows(&rt, "Checking dependencies"));
    assert!(shows(&rt, "Running · vp test"));
    rt.click("working-indicator");
    rt.frame(0.2);
    let log = rect(&rt, "work-log-working-r");
    let composer = rect(&rt, "composer-area");
    assert!(log[3] > 300.);
    rt.wheel(log[0] + 50., composer[1] - 60., -2000.);
    rt.frame(0.3);
    let last = rect(&rt, "tool-test");
    assert!(last[1] + last[3] <= composer[1]);
    let heading = rect(&rt, "working-indicator");
    rt.wheel(log[0] + 50., composer[1] - 60., 200.);
    rt.frame(0.3);
    let offset = rect(&rt, "working-indicator")[1] - heading[1];
    assert!(offset > 5.);
    assert!((rect(&rt, "tool-test")[1] - last[1] - offset).abs() < 1.);
    assert!(rect(&rt, "tool-test")[1] > composer[1]);
    assert_eq!(rect(&rt, "composer-area"), composer);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":{"id":"test","type":"command_execution","runId":"r","input":"vp test","exitCode":1,"status":"completed","output":"test failed"}}}),
    );
    rt.frame(0.2);
    assert!(rt.find("work-log-working-r").is_some());
    rt.click("working-indicator");
    rt.frame(0.2);
    assert!(rt.find("tool-test").is_none());
    assert!(rt.find("tool-cmd0").is_none());
    rt.click("working-indicator");
    rt.frame(0.2);
    assert!(rt.find("tool-test").is_some());
    assert!(shows(&rt, "exit 1"));
}

#[test]
fn live_work_leaves_each_finished_batch_between_the_messages_around_it() {
    let (mut rt, _rx, stream) = active_thread();
    let items = [
        json!({"item":{"id":"u","type":"user_message","runId":"r","text":"Fix the drop"}}),
        json!({"item":{"id":"a","type":"assistant_message","runId":"r","text":"First note."}}),
        json!({"item":{"id":"one","type":"command_execution","runId":"r","input":"cat one","status":"completed"}}),
        json!({"item":{"id":"two","type":"command_execution","runId":"r","input":"cat two","status":"completed"}}),
        json!({"item":{"id":"why","type":"reasoning","runId":"r","text":"Weighing the two"}}),
        json!({"item":{"id":"b","type":"assistant_message","runId":"r","text":"Second note."}}),
        json!({"item":{"id":"three","type":"command_execution","runId":"r","input":"vp test","status":"running","startedAt":"2026-01-01T00:00:00Z"}}),
    ];
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[{"id":"r","status":"running","startedAt":"2026-01-01T00:00:00Z"}],"visibleTurnItems":items}}),
    );
    rt.frame(0.3);
    let top = |rt: &Runtime<Window>, text: &str| {
        let found = rt.elements().into_iter().find(|e| e.text.as_deref() == Some(text));
        found.unwrap_or_else(|| panic!("{text} is not shown")).rect[1]
    };
    let batch = rect(&rt, "segment-one")[1];
    let live = rect(&rt, "working-indicator")[1];
    let (first, second) = (top(&rt, "First note."), top(&rt, "Second note."));
    assert!(
        first < batch && batch < second && second < live,
        "{first} {batch} {second} {live}"
    );
    assert!(shows(&rt, "Ran 2 commands") && shows(&rt, "Running · vp test"));
    assert!(!shows(&rt, "Weighing the two"));

    rt.click("segment-one");
    rt.frame(0.2);
    assert!(rt.find("tool-one").is_some() && rt.find("tool-two").is_some());
    assert!(shows(&rt, "Weighing the two"));
    assert!(rt.find("tool-three").is_none());

    let update = |rt: &mut Runtime<Window>, payload: Value| {
        let event = json!({"type":"turn-item.updated","payload":payload});
        deliver(rt, &stream, json!({"kind":"event","event":event}));
        rt.frame(0.2);
    };
    update(
        &mut rt,
        json!({"id":"c","type":"assistant_message","runId":"r","text":"Third note."}),
    );
    assert!(top(&rt, "Third note.") < rect(&rt, "working-indicator")[1]);
    assert!(shows(&rt, "Running · vp test"));
    update(
        &mut rt,
        json!({"id":"three","type":"command_execution","runId":"r","input":"vp test","status":"completed"}),
    );
    assert!(rect(&rt, "segment-three")[1] < top(&rt, "Third note."));
    assert!(rt.find("working-indicator").is_none());
    assert!(rt.find("tool-one").is_some(), "an opened batch stays open");
}

#[test]
fn the_live_row_keeps_naming_a_command_until_the_next_one_is_written() {
    let (mut rt, _rx, stream) = active_thread();
    let command = |id: &str, input: &str, status: &str| json!({"id":id,"type":"command_execution","runId":"r","input":input,"status":status,"startedAt":"2026-01-01T00:00:00Z"});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[{"id":"r","status":"running","startedAt":"2026-01-01T00:00:00Z"}],"visibleTurnItems":[
            {"item":{"id":"u","type":"user_message","runId":"r","text":"Fix the drop"}},
            {"item":command("one", "vp test", "running")}
        ]}}),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "Running · vp test"));
    let live_row = |rt: &Runtime<Window>| {
        let row = rect(rt, "working-indicator");
        rt.elements()
            .into_iter()
            .filter(|e| !e.exiting && e.rect[1] >= row[1] && e.rect[1] < row[1] + row[3])
            .find_map(|e| e.text.filter(|text| text.contains('·')))
    };
    for (item, text) in [
        (command("one", "vp test", "completed"), "Ran · vp test"),
        (command("two", "", "running"), "Ran · vp test"),
        (command("two", "vp check", "running"), "Running · vp check"),
    ] {
        let event = json!({"type":"turn-item.updated","payload":item});
        deliver(&mut rt, &stream, json!({"kind":"event","event":event}));
        rt.frame(0.2);
        assert_eq!(live_row(&rt).as_deref(), Some(text));
    }
}

#[test]
fn work_summaries_count_each_file_once_and_name_the_call_that_runs() {
    let (mut rt, _rx, stream) = active_thread();
    let edit = |id: &str, file: &str, status: &str| json!({"item":{"id":id,"type":"file_change","runId":"r","fileName":file,"status":status}});
    let note = |id: &str| json!({"item":{"id":id,"type":"assistant_message","runId":"r","text":id}});
    let items = [
        json!({"item":{"id":"u","type":"user_message","runId":"r","text":"Fix the drop"}}),
        edit("one", "src/drop.ts", "completed"),
        edit("two", "src/drop.ts", "completed"),
        edit("three", "src/index.ts", "failed"),
        note("First note."),
        edit("four", "src/index.ts", "failed"),
        note("Second note."),
        json!({"item":{"id":"run","type":"command_execution","runId":"r","input":"vp test","status":"running","startedAt":"2026-01-01T00:00:00Z"}}),
        json!({"item":{"id":"read","type":"dynamic_tool","runId":"r","title":"Read README.md","input":{"file_path":"README.md"},"status":"running","startedAt":"2026-01-01T00:00:00Z"}}),
    ];
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[{"id":"r","status":"running","startedAt":"2026-01-01T00:00:00Z"}],"visibleTurnItems":items}}),
    );
    rt.frame(0.3);
    for text in ["Edited 1 file", "Tried to edit 1 file", "Running · vp test"] {
        assert!(shows(&rt, text), "{text} is not shown");
    }
}

#[test]
fn live_subagent_updates_and_opens_its_child_thread() {
    let (mut rt, rx, stream) = active_thread();
    let mut agent = json!({"id":"agent","type":"subagent","runId":"r","subagentId":"review","status":"running","prompt":"Review the changes","childThreadId":null});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[{"id":"r","status":"running","startedAt":"2026-01-01T00:00:00Z"}],"visibleTurnItems":[{"item":agent}]}}),
    );
    rt.frame(0.2);
    assert!(!element(&rt, "subagent-agent").focusable);
    agent["childThreadId"] = json!("child");
    agent["status"] = json!("waiting");
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":agent}}),
    );
    rt.frame(0.2);
    assert!(shows(&rt, "Waiting"));
    rt.click("subagent-agent");
    rt.frame(0.1);
    rt.frame(0.1);
    assert!(
        rx.try_iter()
            .any(|f| f["method"] == "stream.subscribe"
                && f["params"]["input"]["threadId"] == "child")
    );
}

#[test]
fn a_finished_run_folds_its_work_and_shows_thoughts_outside_tool_cards() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    let item = |id: &str, kind: &str, more: Value| {
        let mut item = json!({"id":id,"type":kind,"runId":"r","status":"completed"});
        item.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        json!({"item":item})
    };
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","status":"completed","startedAt":"2026-12-21T10:00:00Z","completedAt":"2026-12-21T10:00:17Z"}],
            "runtimeRequests":[{"id":"q","decision":"decline"},{"id":"q3","decision":"decline"}],
            "visibleTurnItems":[
                item("ask","user_message",json!({"text":"Explain this project"})),
                item("t1","reasoning",json!({"title":"Thinking","text":"Read the docs first."})),
                item("m1","assistant_message",json!({"text":"Reading the main docs."})),
                item("c1","command_execution",json!({"input":"cat README.md","output":"# Unblock"})),
                item("c2","dynamic_tool",json!({"title":"Read ARCHITECTURE.md","input":{"file_path":"ARCHITECTURE.md"}})),
                item("n1","system_notice",json!({"message":"Reconnected to the server."})),
                item("no","approval_request",json!({"requestId":"q","requestKind":"command","prompt":"Run `rm -rf dist`?"})),
                item("c3","command_execution",json!({"input":"rm -rf build","providerTurnId":"turn","nativeItemRef":{"driver":"claude","nativeId":"c3","strength":"strong"}})),
                item("a3","approval_request",json!({"requestId":"q3","requestKind":"command","prompt":"Run `rm -rf build`?","providerTurnId":"turn","nativeItemRef":{"driver":"claude","nativeId":"c3","strength":"strong"}})),
                item("bad","command_execution",json!({"input":"vp lint","exitCode":1,"output":"lint failed"})),
                item("bad-read","dynamic_tool",json!({"title":"Read MISSING.md","status":"failed","input":{"file_path":"MISSING.md"}})),
                item("t2","reasoning",json!({"title":"Thinking","text":"Keep it brief.\n\nThen mention the phone app."})),
                item("m2","assistant_message",json!({"text":"Unblock is a development environment."}))
            ]
        }}),
    );
    rt.frame(0.5);
    assert!(shows(&rt, "Worked for 17s"));
    assert!(shows(&rt, "Unblock is a development environment."));
    assert!(!shows(&rt, "Reading the main docs."));
    assert!(
        rt.find("tool-bad").is_none() && rt.find("tool-bad-read").is_none(),
        "failed commands and tool calls fold inside Worked for"
    );
    for (id, command) in [("no", "rm -rf dist"), ("c3", "rm -rf build")] {
        assert_eq!(
            element(&rt, &format!("work-verb-{id}")).text.as_deref(),
            Some("Declined"),
            "a declined command stays in view when its run folds"
        );
        assert_eq!(
            element(&rt, &format!("work-text-{id}")).text.as_deref(),
            Some(command)
        );
    }
    let closed = rect(&rt, "m2-0");

    rt.click("fold-r");
    rt.frame(0.5);
    assert!(shows(&rt, "Reading the main docs."));
    assert!(
        rt.elements()
            .iter()
            .all(|e| !e.path.contains("/tool-card-") || !e.path.contains("thought-")),
        "a thought sits outside the tool card"
    );
    assert!(shows(&rt, "Ran 2 commands and read 2 files"));
    assert!(shows(&rt, "Read the docs first."));
    let icon_and_text = |row: &str| {
        let inside = format!("/{row}/");
        let mut parts: Vec<_> = rt
            .elements()
            .into_iter()
            .filter(|e| e.path.contains(&inside) && (e.role == "icon" || e.text.is_some()))
            .map(|e| (e.rect[0], e.rect[2]))
            .collect();
        parts.sort_by(|a, b| a.0.total_cmp(&b.0));
        (parts[0].0, parts[1].0 - parts[0].0 - parts[0].1)
    };
    for line in ["work-no", "tools-c1"] {
        assert_eq!(icon_and_text(line), icon_and_text("thought-t1"), "{line}");
    }
    rt.click("tools-c1");
    rt.frame(0.5);
    assert!(
        rt.find("tool-c1").is_some()
            && rt.find("tool-c2").is_some()
            && rt.find("tool-bad").is_some()
            && rt.find("tool-bad-read").is_some()
    );
    assert!(shows(&rt, "exit 1"));
    assert!(!shows(&rt, "Then mention the phone app."));
    rt.click("thought-t2");
    rt.frame(0.5);
    assert!(shows(&rt, "Then mention the phone app."));

    rt.click("fold-r");
    rt.frame(1. / 60.);
    assert_eq!(rect(&rt, "m2-0"), closed);
    let ghosts: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| e.path.contains("/row-fold-r/") && e.path.contains("/contents/"))
        .filter(|e| e.text.is_some() && e.opacity > 0.01 && e.visible[3] > 0.)
        .filter_map(|e| e.text)
        .collect();
    assert!(
        ghosts.is_empty(),
        "closed work covers the answer: {ghosts:?}"
    );
}

#[test]
fn the_effort_menu_names_the_models_default() {
    let mut rt = desktop_runtime();
    rt.click("new-thread");
    rt.frame(0.3);
    rt.click("model");
    rt.frame(0.3);
    rt.click("effort");
    rt.frame(0.3);
    let tagged: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| e.text.as_deref() == Some("Default") && e.path.contains("/effort-menu/"))
        .map(|e| e.path)
        .collect();
    assert_eq!(tagged.len(), 1);
    assert!(tagged[0].contains("/effort-medium/"), "{tagged:?}");
}

fn other_thread(rt: &mut Runtime<Window>) {
    sidebar_change(
        rt,
        json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p","title":"Other",
          "section":"active","orderKey":"b","modelSelection":{"instanceId":"agent","model":"demo"},
          "updatedAt":"2026-12-15T10:10:00Z"}}),
    );
}

fn transcript(items: Value) -> Value {
    json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":items}})
}

#[test]
fn a_send_lost_with_the_connection_goes_out_again_and_shows_once() {
    let (mut rt, rx) = live_runtime();
    let mut stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, transcript(json!([])));
    rt.click("composer-t");
    rt.paste("Run the tests");
    press(&mut rt, rune::Key::Enter);
    let send = rx.try_recv().unwrap();
    for _ in 0..2 {
        offline(&mut rt);
        stream = connect_thread(&mut rt, &rx);
        let check = rx.try_recv().expect("ask whether the send arrived");
        answer_projects(&mut rt, &rx);
        deliver(&mut rt, &stream, transcript(json!([])));
        reply(
            &mut rt,
            &check,
            json!({"recorded":false,"messageId":"sent:tests"}),
        );
        let again = rx.try_recv().expect("the send goes out again");
        assert_eq!(again["params"], send["params"]);
        assert!(rt.find("user-pending").is_some() && rt.find("send-warning").is_none());
    }
    offline(&mut rt);
    stream = connect_thread(&mut rt, &rx);
    let check = rx.try_recv().unwrap();
    answer_projects(&mut rt, &rx);
    deliver(&mut rt, &stream, transcript(json!([])));
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
            "type":"user_message","id":"u","messageId":"sent:tests","text":"Run the tests"
        }}}),
    );
    reply(
        &mut rt,
        &check,
        json!({"recorded":true,"messageId":"sent:tests"}),
    );
    assert!(rt.find("user-pending").is_none() && rt.find("send-warning").is_none());
    assert_eq!(
        rt.elements()
            .iter()
            .filter(|e| !e.exiting && e.text.as_deref() == Some("Run the tests"))
            .count(),
        1
    );
    assert!(rx.try_recv().is_err());
}

#[test]
fn a_send_waiting_in_one_thread_leaves_the_others_free() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, transcript(json!([])));
    other_thread(&mut rt);
    rt.click("composer-t");
    rt.paste("Slow one");
    press(&mut rt, rune::Key::Enter);
    let slow = rx.try_recv().unwrap();
    assert_send(&slow, json!({"threadId":"t","text":"Slow one"}));
    rt.click("other");
    rt.frame(0.3);
    let subscribed = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "threads.thread")
        .unwrap();
    deliver(
        &mut rt,
        subscribed["id"].as_str().unwrap(),
        transcript(json!([])),
    );
    rx.try_iter().for_each(drop);
    rt.click("composer-other");
    rt.paste("Quick one");
    press(&mut rt, rune::Key::Enter);
    let quick = rx.try_recv().expect("the other thread sends at once");
    assert_send(&quick, json!({"threadId":"other","text":"Quick one"}));
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":slow["id"],"error":{"data":[{"_tag":"Fail","error":{
                "_tag":"CommandFailed","reason":"Slow one refused"
            }}]}}),
        ),
    );
    assert!(rt.find("user-pending").is_some() && !shows(&rt, "Slow one refused"));
    rt.click("t");
    rt.frame(0.3);
    assert!(shows(&rt, "Slow one refused") && shows(&rt, "Slow one"));
}

#[test]
fn returning_to_a_thread_shows_it_at_once_and_resumes_after_its_last_event() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    other_thread(&mut rt);
    let reply_item =
        |text: &str| json!({"id":"a","type":"assistant_message","runId":"r","text":text});
    receive(
        &mut rt,
        Data::from_json(&json!({"id":stream,"chunk":true,"result":[
            {"sequence":7,"item":transcript(json!([{"item":reply_item("First answer")}]))},
            {"sequence":9,"item":{"kind":"event","event":{"type":"turn-item.updated","payload":reply_item("Second answer")}}}
        ]})),
    );
    assert!(shows(&rt, "Second answer"));
    let subscription = |rt: &mut Runtime<Window>, thread: &str| {
        rx.try_iter().for_each(drop);
        rt.click(thread);
        rt.frame(0.3);
        rx.try_iter()
            .find(|frame| frame["params"]["id"] == "threads.thread")
            .unwrap()
    };
    let other = subscription(&mut rt, "other");
    assert!(other["params"]["after"].is_null());
    assert!(!shows(&rt, "Second answer"));
    receive(
        &mut rt,
        Data::from_json(&json!({"id":stream,"error":{"message":"gone"}})),
    );
    let resumed = subscription(&mut rt, "t");
    assert_eq!(resumed["params"]["after"], 9);
    assert!(shows(&rt, "Second answer"));
    receive(
        &mut rt,
        Data::from_json(&json!({"id":resumed["id"],"chunk":true,"result":[
            {"sequence":10,"item":{"kind":"event","event":{"type":"turn-item.updated","payload":reply_item("Third answer")}}}
        ]})),
    );
    assert!(shows(&rt, "Third answer") && !shows(&rt, "Second answer"));
}

#[test]
fn long_threads_stay_readable_while_the_ones_before_are_kept() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    other_thread(&mut rt);
    let long = |answer: &str| {
        let mut items: Vec<_> = (0..200)
            .map(|n| {
                json!({"item":{"id":format!("c{n}"),"type":"command_execution","runId":"r",
                    "input":"cat log","output":format!("{n:05}").repeat(5_000),"status":"completed"}})
            })
            .collect();
        items.push(json!({"item":{"id":"a","type":"assistant_message","runId":"r","text":answer}}));
        transcript(json!(items))
    };
    deliver(&mut rt, &stream, long("First answer"));
    assert!(shows(&rt, "First answer"));
    rt.click("other");
    rt.frame(0.3);
    let other = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "threads.thread")
        .unwrap();
    deliver(&mut rt, other["id"].as_str().unwrap(), long("Second answer"));
    assert!(shows(&rt, "Second answer"));
    rt.click("t");
    rt.frame(0.3);
    assert!(shows(&rt, "First answer"));
}

#[test]
fn a_reopened_thread_lands_on_its_latest_state_at_once() {
    let start = "2026-01-01T00:00:00.000Z";
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    other_thread(&mut rt);
    let reply = |id: &str, text: String| json!({"id":id,"type":"assistant_message","runId":id,"text":text});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"run","ordinal":1,"status":"completed","startedAt":start,"completedAt":start}],
            "visibleTurnItems":[{"item":reply("run", "What it said before. ".repeat(400))}]
        }}),
    );
    rt.click("other");
    rt.frame(0.5);
    receive(
        &mut rt,
        Data::from_json(&json!({"id":stream,"error":{"message":"gone"}})),
    );
    rx.try_iter().for_each(drop);
    rt.click("t");
    rt.frame(0.01);
    let resumed = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "threads.thread")
        .unwrap();
    let missed = json!([
        {"sequence":2,"item":{"kind":"event","event":{"type":"run.created",
            "payload":{"id":"next","ordinal":2,"status":"running","startedAt":start}}}},
        {"sequence":3,"item":{"kind":"event","event":{"type":"turn-item.updated",
            "payload":reply("next", "What you missed. ".repeat(100))}}},
        {"sequence":4,"item":{"kind":"event","event":{"type":"turn-item.updated","payload":{
            "id":"ap","runId":"next","type":"approval_request","status":"waiting","requestId":"req",
            "requestKind":"command","prompt":"Run `touch a.txt`?"}}}}
    ]);
    rt.update(|s, tx| {
        s.thread_frame(Data::from_json(
            &json!({"id":resumed["id"],"chunk":true,"result":missed}),
        ))
        .unwrap();
        tx.animated();
    });
    let mut drawn = Vec::new();
    for _ in 0..30 {
        rt.frame(1. / 60.);
        let missed = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.text.as_ref().is_some_and(|text| text.contains("What you missed")))
            .expect("the reply it missed");
        drawn.push((
            rect(&rt, "island"),
            element(&rt, "island-body").opacity,
            missed.rect[1],
        ));
    }
    assert!(
        drawn[1..].iter().all(|frame| *frame == drawn[29]),
        "{drawn:?}"
    );
}

#[test]
fn the_island_keeps_its_width_when_a_reopened_thread_catches_up_to_the_same_pill() {
    let start = "2099-01-01T00:00:00.000Z";
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    other_thread(&mut rt);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"run","ordinal":1,"status":"running","startedAt":start}],
            "visibleTurnItems":[{"item":{"id":"a","runId":"run","type":"assistant_message","text":"Started"}}]
        }}),
    );
    rt.frame(1.);
    let pill = rect(&rt, "island");
    rt.click("other");
    rt.frame(0.5);
    receive(
        &mut rt,
        Data::from_json(&json!({"id":stream,"error":{"message":"gone"}})),
    );
    rx.try_iter().for_each(drop);
    rt.click("t");
    rt.frame(0.5);
    assert_eq!(rect(&rt, "island"), pill);
    let resumed = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "threads.thread")
        .unwrap();
    receive(
        &mut rt,
        Data::from_json(&json!({"id":resumed["id"],"chunk":true,"result":[
            {"sequence":2,"item":{"kind":"event","event":{"type":"turn-item.updated",
                "payload":{"id":"b","runId":"run","type":"assistant_message","text":"Missed"}}}}]})),
    );
    for _ in 0..3 {
        rt.update(|s, _| s.rows.motion.invalidate());
        rt.frame(0.5);
        assert_eq!(rect(&rt, "island"), pill);
    }
}

#[test]
fn a_reopened_thread_is_whole_and_in_place_from_its_first_frame() {
    let start = "2099-01-01T00:00:00.000Z";
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    other_thread(&mut rt);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"run","ordinal":1,"status":"running","startedAt":start}],
            "visibleTurnItems":[
                {"item":{"id":"a","runId":"run","type":"assistant_message","text":"What it said. ".repeat(400)}},
                {"item":{"id":"u","runId":"run","type":"user_message","messageId":"m","text":"Look",
                    "attachments":[{"id":"shot","type":"image","name":"shot.png","mimeType":"image/png","sizeBytes":12}]}}
            ]
        }}),
    );
    let located = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "threads.media")
        .expect("the picture is located");
    let shot = json!({"name":"shot.png","kind":"image","path":"/files/shot.png","attachmentId":"shot",
        "from":"user","itemId":"u","at":start,"sizeBytes":12,"modifiedAt":1});
    reply(&mut rt, &located, json!({"hasMore":false,"media":[shot]}));
    rt.frame(1.);
    let drawn = |rt: &Runtime<Window>| {
        let look = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.text.as_deref() == Some("Look"));
        (
            look.map(|e| e.rect[1]),
            rt.find("island").map(|_| (rect(rt, "island"), element(rt, "island").opacity)),
            rt.find("user-att-file-u-0").is_none(),
        )
    };
    let reopened = |rt: &mut Runtime<Window>| {
        motion_audit::tap(rt, "t");
        let mut frames = Vec::new();
        for _ in 0..20 {
            rt.frame(1. / 60.);
            frames.push(drawn(rt));
        }
        assert!(frames.iter().all(|frame| *frame == frames[19]), "{frames:?}");
        frames[19]
    };
    let before = drawn(&rt);
    rt.click("other");
    rt.frame(1.);
    assert_eq!(reopened(&mut rt), before);

    rt.click("other");
    rt.frame(1.);
    let live = |offset: usize, chunk: &str| json!({"kind":"text-delta","target":"turn-item","id":"b","offset":offset,"chunk":chunk,"live":true});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
            "id":"b","runId":"run","type":"assistant_message","text":"What ","streaming":true}}}),
    );
    deliver(&mut rt, &stream, live(5, "you "));
    deliver(&mut rt, &stream, live(9, "missed"));
    reopened(&mut rt);
    assert!(shows(&rt, "What you missed"));
    assert!(
        rx.try_iter()
            .filter(|call| call["params"]["id"] == "threads.thread")
            .all(|call| call["params"]["input"]["threadId"] != "t"),
        "it was followed all along"
    );
}

#[test]
fn a_thread_started_as_the_connection_drops_is_asked_for_again_by_the_same_request() {
    let (mut rt, rx) = live_draft();
    rt.click("composer-new");
    rt.paste("Start here");
    rx.try_iter().for_each(drop);
    press(&mut rt, rune::Key::Enter);
    let create = rx.try_recv().unwrap();
    assert_eq!(create["params"]["id"], "threads.create");
    offline(&mut rt);
    assert!(shows(&rt, "Start here") && rt.find("send-warning").is_none());
    restore_sidebar(&mut rt);
    let again = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "threads.create")
        .expect("ask for the same thread");
    assert_eq!(again["params"], create["params"]);
    reply(&mut rt, &again, json!({"threadId":"made"}));
    let send = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "threads.send")
        .unwrap();
    assert_send(&send, json!({"threadId":"made","text":"Start here"}));
}

#[test]
fn a_diff_cut_at_its_limit_loads_the_files_it_left_out() {
    let patch = |path: &str, text: &str| {
        format!(
            "diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n@@ -1 +1 @@\n-old\n+{text}\n"
        )
    };
    let file = |path: &str| json!({"path":path,"previousPath":null,"changeType":"change","additions":1,"deletions":1});
    let cut = json!({"sources":[{
        "id":"working-tree","kind":"working-tree","title":"Uncommitted","baseRef":null,"truncated":true,
        "diff":patch("a.ts", "first") + &patch("b.ts", "sec"),
        "files":[file("a.ts"),file("b.ts"),file("c.ts")]
    }]});
    let source = |path: &str, text: &str| json!({"id":path,"kind":"working-tree","title":"Uncommitted","truncated":false,"diff":patch(path, text)});
    for answered in [true, false] {
        let (mut rt, rx) = live_header();
        open_surface(&mut rt, "surface-diff");
        let read = rx.try_recv().unwrap();
        assert_eq!(rx.try_recv().unwrap()["params"]["id"], "git.edits");
        reply(&mut rt, &read, cut.clone());
        rt.frame(0.3);
        let rest = rx.try_recv().expect("read the files left out");
        assert_eq!(rest["params"]["id"], "git.diff");
        assert_eq!(
            rest["params"]["input"]["files"],
            json!([
                {"path":"b.ts","previousPath":null,"sourceKind":"working-tree","changeType":"change"},
                {"path":"c.ts","previousPath":null,"sourceKind":"working-tree","changeType":"change"}
            ])
        );
        if answered {
            reply(
                &mut rt,
                &rest,
                json!({"sources":[source("b.ts", "second")]}),
            );
            rt.frame(0.3);
            let last = rx
                .try_recv()
                .expect("ask again for the file that did not fit");
            assert_eq!(
                last["params"]["input"]["files"],
                json!([{"path":"c.ts","previousPath":null,"sourceKind":"working-tree","changeType":"change"}])
            );
            reply(&mut rt, &last, json!({"sources":[source("c.ts", "third")]}));
        } else {
            receive(
                &mut rt,
                Data::from_json(&json!({"id":rest["id"],"error":{"message":"Git stopped"}})),
            );
        }
        rt.frame(0.3);
        assert!(shows(&rt, "first"));
        assert_eq!(shows(&rt, "sec"), !answered);
        assert_eq!(shows(&rt, "second") && shows(&rt, "third"), answered);
        assert_eq!(shows(&rt, "This diff was truncated."), !answered);
        assert!(rx.try_recv().is_err());
    }
}

#[test]
fn a_lost_message_refused_after_a_newer_one_was_sent_keeps_its_text() {
    let (mut rt, rx) = live_runtime();
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    let empty = json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}});
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, empty.clone());
    rt.click("composer-t");
    rt.paste("First message");
    press(&mut rt, rune::Key::Enter);
    let first = rx.try_recv().unwrap();
    offline(&mut rt);
    let stream = connect_thread(&mut rt, &rx);
    deliver(&mut rt, &stream, empty.clone());
    let check = rx.try_recv().unwrap();
    answer_projects(&mut rt, &rx);
    reply(
        &mut rt,
        &check,
        json!({"messageId":"sent:first","recorded":false}),
    );
    let again = rx.try_recv().expect("the first message goes out again");
    assert_eq!(again["params"], first["params"]);

    rt.click("composer-t");
    rt.paste("Second message");
    rt.frame(0.05);
    press(&mut rt, rune::Key::Enter);
    let second = rx.try_recv().expect("the second message goes out too");
    assert_eq!(second["params"]["input"]["text"], "Second message");
    offline(&mut rt);
    let stream = connect_thread(&mut rt, &rx);
    deliver(&mut rt, &stream, empty);
    let checks: Vec<Value> = rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "threads.checkSend")
        .collect();
    assert_eq!(checks.len(), 2, "both lost messages are looked for");
    let check_of = |send: &Value| {
        checks
            .iter()
            .find(|check| {
                check["params"]["input"]["messageId"] == send["params"]["input"]["messageId"]
            })
            .unwrap()
    };
    reply(
        &mut rt,
        check_of(&second),
        json!({"messageId":"sent:second","recorded":true}),
    );
    reply(
        &mut rt,
        check_of(&first),
        json!({"messageId":"sent:first","recorded":false}),
    );
    refuse_resend(&mut rt, &rx, &first);
    rt.frame(0.1);
    assert_local_feedback(&rt, "send-warning", "Send refused again");
    rt.click("copy-unsent");
    rt.frame(0.1);
    assert_eq!(clipboard.content().unwrap().text(), "First message");
    assert!(rt.find("send-warning").is_none());
}

fn finish_upload(
    rt: &mut Runtime<Window>,
    rx: &Receiver<Value>,
    ready: &Receiver<()>,
    id: &str,
    expected_name: &str,
    expected_mime: &str,
    expected_bytes: &[u8],
) {
    use base64::Engine;
    let kind = if expected_mime.starts_with("image/") {
        "image"
    } else {
        "file"
    };
    let begin = next_upload(rt, rx, ready);
    assert_eq!(begin["params"]["id"], "threads.attachmentBegin");
    let name = begin["params"]["input"]["name"].as_str().unwrap();
    match expected_name.strip_suffix("-….png") {
        Some(stem) => assert!(
            name.starts_with(stem) && name.len() == stem.len() + 24,
            "{name}"
        ),
        None => assert_eq!(name, expected_name),
    }
    assert_eq!(begin["params"]["input"]["mimeType"], expected_mime);
    assert_eq!(
        begin["params"]["input"]["size"].as_u64(),
        Some(expected_bytes.len() as u64)
    );
    reply(rt, &begin, json!({"attachmentId":id,"missing":[0]}));
    let chunk_req = next_upload(rt, rx, ready);
    assert_eq!(chunk_req["params"]["id"], "threads.attachmentChunk");
    assert_eq!(
        chunk_req["params"]["input"]["data"],
        base64::engine::general_purpose::STANDARD.encode(expected_bytes)
    );
    reply(rt, &chunk_req, json!({"missing":0}));
    let finish = next_upload(rt, rx, ready);
    assert_eq!(finish["params"]["id"], "threads.attachmentFinish");
    reply(
        rt,
        &finish,
        json!({"attachment":{"name":expected_name,"id":id,"type":kind,"mimeType":expected_mime},"path":UPLOADED}),
    );
}

#[test]
fn a_file_that_fails_to_upload_is_tried_again_alone_and_the_next_one_still_goes_up() {
    let (mut rt, rx) = live_runtime();
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    let brand = |name: &str| {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/brands")
            .join(name)
    };
    let uploads = |rt: &mut Runtime<Window>, name: &str, id: &str| {
        let bytes = std::fs::read(brand(name)).unwrap();
        finish_upload(
            rt,
            &rx,
            &ready,
            id,
            name,
            "application/octet-stream",
            &bytes,
        );
        rt.frame(0.1);
    };
    rt.click("attach");
    rt.frame(0.1);
    rt.resolve_file_dialog_files(Some(vec![brand("github.svg"), brand("linear.svg")]))
        .unwrap();
    rt.frame(0.1);
    let begin = next_upload(&mut rt, &rx, &ready);
    receive(
        &mut rt,
        Data::from_json(&json!({"id":begin["id"],"error":{"message":"The disk is full."}})),
    );
    uploads(&mut rt, "linear.svg", "att-linear");
    assert!(rt.find("attachment-1").is_some() && rt.find("retry-attachment-1").is_none());
    assert_local_feedback(&rt, "attachment-error", "github.svg wasn’t attached");
    rt.click("composer-t");
    rt.paste("Both of these");
    rt.frame(0.1);
    assert!(
        rt.find("send").is_none(),
        "it left without the file that failed"
    );

    rt.click("retry-attachment-0");
    rt.frame(0.1);
    uploads(&mut rt, "github.svg", "att-github");
    assert!(rt.find("attachment-error").is_none() && rt.find("retry-attachment-0").is_none());
    rt.click("send");
    rt.frame(0.1);
    let send = rx.try_iter().find(|f| f["params"]["id"] == "threads.send");
    assert_eq!(
        send.unwrap()["params"]["input"]["attachments"],
        json!(["att-github", "att-linear"])
    );
}

#[test]
fn a_sent_file_opens_over_the_thread() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let sent = |id: &str, name: &str| json!({"type":"file","id":id,"name":name,"mimeType":"application/octet-stream","sizeBytes":12});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[
            {"position":1,"visibility":"local","sourceThreadId":"t","sourceItemId":"u","item":{
                "id":"u","type":"user_message","messageId":"m","text":"Look","ordinal":1,
                "attachments":[sent("log", "trace.log"), sent("doc", "plan.pdf"), sent("zip", "all.zip")]}}]}}),
    );
    let list = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "threads.media")
        .expect("sent files are located");
    let stored = |id: &str, name: &str, path: &str| {
        json!({"name":name,"kind":"file","path":path,"attachmentId":id,"from":"user","itemId":"u",
            "at":"2026-12-18T10:00:00.000Z","sizeBytes":12,"modifiedAt":1})
    };
    reply(
        &mut rt,
        &list,
        json!({"hasMore":false,"media":[
            stored("log", "trace.log", "/files/a1.log"),
            stored("doc", "plan.pdf", "/files/b2.pdf"),
            stored("zip", "all.zip", "/files/c3.zip"),
        ]}),
    );
    rt.frame(0.3);

    rt.click("user-att-file-u-0");
    rt.frame(0.1);
    let read = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "projects.readFile")
        .unwrap();
    assert_eq!(
        read["params"]["input"],
        json!({"cwd":"/files","relativePath":"a1.log"})
    );
    reply(
        &mut rt,
        &read,
        json!({"relativePath":"a1.log","contents":"it broke here\n","byteLength":14,"truncated":false}),
    );
    rt.frame(0.3);
    assert!(rt.find("file-preview").is_some() && shows(&rt, "it broke here"));
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    assert!(rt.find("file-preview").is_none());
    assert!(element(&rt, "user-att-file-u-0").focused);

    rt.click("user-att-file-u-1");
    rt.frame(0.3);
    assert!(rt.find("pdf-view").is_some());
    rt.click("file-preview-open");
    assert_eq!(
        rt.take_path_requests()[0].path,
        std::path::Path::new("/files/b2.pdf")
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    assert!(!element(&rt, "user-att-file-u-2").focusable);
}

fn image_calls(rx: &Receiver<Value>) -> Vec<Value> {
    rx.try_iter()
        .filter(|call| call["params"]["id"] == "threads.file")
        .collect()
}

#[test]
fn an_image_from_the_web_loads_in_its_place_only_when_the_person_asks() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let badge = "https://img.example.com/badge.png?a=1&b=2";
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[
            {"item":{"id":"a","type":"assistant_message","messageId":"m","text":format!(
                "[![Build]({badge})](https://example.com)\n\n`![Code](https://code.example.com/a.png)`")}}]}}),
    );
    rt.frame(0.3);
    let loads = |rx: &Receiver<Value>| {
        rx.try_iter()
            .filter(|call| call["params"]["id"] == "threads.webImage")
            .collect::<Vec<_>>()
    };
    assert!(shows(&rt, "Load image from img.example.com"));
    let texts: Vec<_> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    assert!(
        texts.iter().any(|text| text.contains("![Code](https://code.example.com/a.png)")),
        "{texts:?}"
    );
    assert!(loads(&rx).is_empty(), "showing it must not tell its site");

    click_words(&mut rt, "Load image from img.example.com");
    rt.frame(0.1);
    let asked = loads(&rx);
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["params"]["input"], json!({"url":badge}));
    assert!(shows(&rt, "Loading image from img.example.com…"));

    receive(
        &mut rt,
        Data::from_json(&json!({"id":asked[0]["id"],"error":{"message":"No"}})),
    );
    rt.frame(0.6);
    click_words(&mut rt, "Try image from img.example.com again");
    rt.frame(0.1);
    let asked = loads(&rx);
    assert_eq!(asked.len(), 1);
    reply(
        &mut rt,
        &asked[0],
        json!({"path":UPLOADED,"sizeBytes":9,"modifiedAt":0}),
    );
    rt.frame(0.1);
    let folder = std::path::Path::new(UPLOADED).parent().unwrap();
    let image = crate::images::resolve_image(&format!("{UPLOADED}?0"), folder.to_str()).unwrap();
    while !image.is_ready() {
        std::thread::yield_now();
    }
    rt.frame(0.1);
    rt.frame(0.1);
    assert!(!shows(&rt, "img.example.com"));
}

#[test]
fn a_reply_shows_an_image_from_outside_the_threads_folder_once_its_file_is_there() {
    let folder = crate::scratch_path("reply-image");
    std::fs::create_dir_all(&folder).unwrap();
    let folder = std::fs::canonicalize(folder).unwrap();
    let path = folder.join("shot.png");
    std::fs::copy(UPLOADED, &path).unwrap();
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let run = |status: &str| json!({"id":"r","threadId":"t","ordinal":1,"status":status,"requestedAt":"2026-12-29T10:00:00.000Z"});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[run("running")],"visibleTurnItems":[
            {"item":{"id":"a","type":"assistant_message","messageId":"m","runId":"r","text":format!(
                "Here:\n\n![The shot]({})\n\n![Far](https://example.com/far.png)", path.display())}}]}}),
    );
    rt.frame(0.3);
    let asked = image_calls(&rx);
    assert_eq!(
        asked.len(),
        1,
        "only the file is the kernel's to find: {asked:?}"
    );
    assert_eq!(
        asked[0]["params"]["input"],
        json!({"threadId":"t","path":path})
    );
    receive(
        &mut rt,
        Data::from_json(&json!({"id":asked[0]["id"],"error":{"message":"There is no image"}})),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "The shot") && shows(&rt, "Unavailable"));
    assert!(image_calls(&rx).is_empty());

    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"run.updated","payload":run("completed")}}),
    );
    rt.frame(0.3);
    let again = image_calls(&rx);
    assert_eq!(again.len(), 1, "a finished run can have written it");
    reply(
        &mut rt,
        &again[0],
        json!({"path":path,"sizeBytes":9,"modifiedAt":1}),
    );
    rt.frame(0.1);
    let image = crate::images::resolve_image(&format!("{}?1", path.display()), folder.to_str())
        .expect("an image source");
    while !image.is_ready() {
        std::thread::yield_now();
    }
    rt.frame(0.1);
    rt.frame(0.1);
    rt.click("media-a-0");
    rt.frame(0.3);
    assert!(rt.find("file-preview").is_some());
    assert!(shows(&rt, "Load image from example.com"));
    std::fs::remove_dir_all(&folder).unwrap();
}

const UPLOADED: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/fixtures/project-icons/monodrive.png"
);

#[test]
fn live_pasted_files_and_images_upload_from_focused_and_unfocused_composer() {
    let (mut rt, rx) = live_runtime();
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../assets/brands/github.svg");
    let file_bytes = std::fs::read(&file).unwrap();

    rt.click("composer-t");
    rt.frame(0.1);
    rt.paste_content(rune::ClipboardContent::new("github.svg").with_files([file.clone()]));
    rt.frame(0.1);
    finish_upload(
        &mut rt,
        &rx,
        &ready,
        "att-file",
        "github.svg",
        "application/octet-stream",
        &file_bytes,
    );
    assert!(rt.find("attachment-0").is_some());
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-t")
            .map(|e| e.text.as_str())
            .unwrap_or(""),
        "",
        "pasting a file must not paste its filename text"
    );

    rt.paste_content(rune::ClipboardContent::new("Please inspect these"));
    rt.frame(0.1);
    assert_eq!(
        rt.state
            .text_fields
            .get("composer-t")
            .map(|e| e.text.as_str()),
        Some("Please inspect these")
    );

    let png = rune::ClipboardImage::from_rgba(
        2,
        2,
        &[
            255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255,
        ],
    )
    .unwrap();
    rt.paste_content(rune::ClipboardContent::new("").with_image(png.clone()));
    rt.frame(0.1);
    finish_upload(
        &mut rt,
        &rx,
        &ready,
        "att-img",
        "pasted-image-….png",
        "image/png",
        png.png(),
    );
    let tiles = [rect(&rt, "attachment-0"), rect(&rt, "attachment-1")];
    assert!(tiles.iter().all(|[.., w, h]| (*w, *h) == (64., 64.)));
    assert_eq!(tiles[0][1], tiles[1][1], "attachments share a row");
    decoded(&mut rt, UPLOADED);
    let preview = rt
        .elements()
        .into_iter()
        .find(|e| e.label.as_deref() == Some("Preview pasted-image-….png"))
        .expect("an image shows itself");
    assert!(preview.focusable && preview.rect[2] == 64. && preview.rect[3] == 64.);
    rt.click("attachment-preview-1");
    rt.frame(0.1);
    assert!(rt.find("image-lightbox").is_some());
    rt.click("lightbox-close");
    rt.frame(0.1);

    let notes = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("rust-toolchain.toml");
    let notes_bytes = std::fs::read(&notes).unwrap();
    rt.click("composer-t");
    rt.paste_content(rune::ClipboardContent::new("").with_files([notes]));
    rt.frame(0.1);
    finish_upload(
        &mut rt,
        &rx,
        &ready,
        "att-notes",
        "rust-toolchain.toml",
        "application/octet-stream",
        &notes_bytes,
    );
    rt.click("attachment-preview-2");
    rt.frame(0.1);
    let read = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "projects.readFile")
        .expect("a text file opens over the composer");
    assert_eq!(read["params"]["input"]["relativePath"], "monodrive.png");
    reply(
        &mut rt,
        &read,
        json!({"relativePath":"monodrive.png","contents":"channel\n","byteLength":8,"truncated":false}),
    );
    rt.frame(0.3);
    assert!(rt.find("file-preview").is_some() && shows(&rt, "channel"));
    rt.click("file-preview-close");
    rt.frame(0.3);
    assert!(rt.find("file-preview").is_none());
    rt.click("remove-attachment-2");
    rt.frame(0.1);
    rt.click("composer-t");

    // Unfocused paste while viewing the thread attaches to the composer and focuses it.
    rt.click("thread-options");
    rt.frame(0.1);
    rt.key(rune::Key::Escape.into());
    rt.frame(0.1);
    rt.update(|_, tx| tx.blur());
    rt.frame(0.1);
    rt.paste_content(rune::ClipboardContent::new("").with_files([file.clone()]));
    rt.frame(0.1);
    finish_upload(
        &mut rt,
        &rx,
        &ready,
        "att-unfocused",
        "github.svg",
        "application/octet-stream",
        &file_bytes,
    );
    assert!(rt.find("attachment-2").is_some());

    // Plain-text paste while unfocused does not hijack paste or call attachmentBegin.
    rt.update(|_, tx| tx.blur());
    rt.frame(0.1);
    rt.paste_content(rune::ClipboardContent::new("stray text"));
    rt.frame(0.1);
    assert!(rx.try_recv().is_err());

    // Open a modal (Settings): root paste must not attach files behind the modal.
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    rx.try_iter().for_each(drop);
    rt.update(|_, tx| tx.blur());
    rt.frame(0.1);
    rt.paste_content(rune::ClipboardContent::new("").with_files([file]));
    rt.frame(0.1);
    assert!(
        rx.try_recv().is_err(),
        "modal must block unfocused file paste"
    );
    rt.key(rune::Key::Escape.into());
    rt.frame(0.2);

    rt.click("send");
    rt.frame(0.1);
    let send = rx.try_recv().unwrap();
    assert_eq!(send["params"]["id"], "threads.send");
    assert_eq!(send["params"]["input"]["text"], "Please inspect these");
    assert_eq!(
        send["params"]["input"]["attachments"],
        json!(["att-file", "att-img", "att-unfocused"])
    );
}

#[test]
fn live_drag_and_drop_files_shows_overlay_and_attaches_on_draft_and_thread() {
    let (mut rt, rx) = live_draft();
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    rt.frame(0.016);
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../assets/brands/github.svg");
    let file_bytes = std::fs::read(&file).unwrap();
    let dir = file.parent().unwrap().to_path_buf();

    let [dx, dy, dw, dh] = rect(&rt, "draft");
    let draft_center = Some((dx + dw * 0.5, dy + dh * 0.5));
    rt.drag_files(vec![file.clone()], draft_center);
    rt.frame(0.1);
    assert!(
        rt.find("file-drop-overlay").is_some() && shows(&rt, "Drop files to attach"),
        "dragging files over draft should show drop overlay"
    );
    rt.drag_files_leave();
    rt.frame(0.1);
    assert!(
        rt.find("file-drop-overlay").is_none(),
        "leaving window should hide drop overlay"
    );

    rt.drag_files(vec![file.clone()], draft_center);
    rt.frame(0.1);
    assert!(rt.find("file-drop-overlay").is_some());
    rt.drop_files(vec![file.clone()], draft_center);
    rt.frame(0.1);
    assert!(
        rt.find("file-drop-overlay").is_none(),
        "dropping files should hide drop overlay"
    );
    finish_upload(
        &mut rt,
        &rx,
        &ready,
        "att-draft",
        "github.svg",
        "application/octet-stream",
        &file_bytes,
    );
    assert!(rt.find("attachment-0").is_some());

    // Switch to existing live thread and drop a folder + valid file together.
    rt.click("t");
    rt.frame(0.3);
    let opened = rx
        .try_iter()
        .find(|v| v["method"] == "stream.subscribe")
        .unwrap();
    checkout_read(&rx, "/repo");
    deliver(
        &mut rt,
        opened["id"].as_str().unwrap(),
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    let [tx, ty, tw, th] = rect(&rt, "thread-t");
    let thread_center = Some((tx + tw * 0.5, ty + th * 0.5));
    let offered = rune::DragOperations::COPY | rune::DragOperations::MOVE;
    rt.drag_files_with(
        vec![dir.clone(), file.clone()],
        thread_center,
        rune::Mods::default(),
        offered,
    );
    rt.frame(0.1);
    assert!(rt.find("file-drop-overlay").is_some());
    let feedback = rt.drop_feedback().expect("the thread takes files");
    assert_eq!(feedback.operation(), Some(rune::DragOperation::Copy));
    assert_eq!(
        feedback.accepted_operations(),
        offered,
        "Hyprland picks a move once and never asks again"
    );
    rt.drop_files(vec![dir, file.clone()], thread_center);
    rt.frame(0.1);
    assert!(rt.find("file-drop-overlay").is_none());
    finish_upload(
        &mut rt,
        &rx,
        &ready,
        "att-thread",
        "github.svg",
        "application/octet-stream",
        &file_bytes,
    );
    assert!(rt.find("attachment-0").is_some());
    assert_local_feedback(
        &rt,
        "attachment-error",
        "Choose a regular file instead of brands",
    );

    // Dropping > 100 files reports an error in the dock and preserves existing attachments.
    rt.drop_files(vec![file.clone(); 101], thread_center);
    rt.frame(0.1);
    assert_local_feedback(&rt, "attachment-error", "Choose up to 100 files at a time");
    assert!(rt.find("attachment-0").is_some());

    // A pending approval request replaces the composer and refuses drops.
    let stream_id = opened["id"].as_str().unwrap();
    deliver(
        &mut rt,
        stream_id,
        json!({"kind":"event","event":{"type":"run.updated","payload":{"id":"r","ordinal":1,"status":"waiting"}}}),
    );
    deliver(
        &mut rt,
        stream_id,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
            "id":"ask-1",
            "type":"approval_request",
            "requestId":"req-1",
            "requestKind":"command",
            "prompt":"Run `git status`?",
            "status":"waiting",
            "runId":"r"
        }}}),
    );
    assert!(rt.find("decide-accept").is_some());
    rt.drag_files(vec![file.clone()], thread_center);
    rt.frame(0.1);
    assert!(rt.find("file-drop-overlay").is_none());
    rt.drop_files(vec![file], thread_center);
    rt.frame(0.1);
    assert!(rx.try_recv().is_err());
}

#[test]
fn an_extension_change_stays_under_the_run_that_made_it_until_the_user_decides() {
    let (mut rt, rx) = live_runtime();
    restore_sidebar(&mut rt);
    let calls: Vec<Value> = rx.try_iter().collect();
    let followed = |id: &str| {
        let call = calls.iter().find(|call| call["params"]["id"] == id);
        call.unwrap()["id"].as_str().unwrap().to_owned()
    };
    let (stream, changes) = (followed("threads.thread"), followed("extensions.changes"));
    let turn = |run: &str, text: &str| json!({"item":{"type":"assistant_message","id":format!("answer-{run}"),"messageId":run,"runId":run,"text":text}});
    let run = |id: &str, ordinal: u8| json!({"id":id,"ordinal":ordinal,"status":"completed","startedAt":format!("2026-01-01T12:0{ordinal}:00Z"),"completedAt":format!("2026-01-01T12:0{ordinal}:30Z")});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[run("one", 1), run("two", 2)],"visibleTurnItems":[turn("one", "Added it."), turn("two", "Anything else?")]}}),
    );
    let change = |id: &str, thread: &str| json!({"id":id,"extension":"costs","title":"Show costs","by":{"level":"full-access","who":"agent","thread":thread},"at":"2026-01-01T12:01:20Z","added":18,"removed":2,"reviewed":false});
    while rx.try_recv().is_ok() {}
    deliver(
        &mut rt,
        &changes,
        json!({"_tag":"Snapshot","documents":[change("aaa", "t"), change("bbb", "other")]}),
    );
    let watch = rx.try_recv().expect("follow the extension's state");
    assert_eq!(watch["method"], "extension.watch");
    receive(
        &mut rt,
        Data::from_json(&json!({"id":watch["id"],"chunk":true,"result":[
            {"_tag":"Snapshot","extensions":[{"id":"costs","name":"Thread costs","state":"active","enabled":true}]}
        ]})),
    );
    rt.frame(0.3);
    assert!(rt.find("change-bbb").is_none(), "another thread's change");
    let top = |text: &str| {
        let shown = rt.elements();
        let found = shown.iter().find(|e| e.text.as_deref() == Some(text));
        found.unwrap_or_else(|| panic!("missing {text}")).rect[1]
    };
    let card = rect(&rt, "change-aaa")[1];
    assert!(top("Added it.") < card && card < top("Anything else?"));
    for text in ["Thread costs", "+18", "−2", "Live"] {
        assert!(shows(&rt, text), "{text}");
    }

    rt.click("change-aaa-undo");
    rt.frame(0.2);
    assert!(rx.try_recv().is_err(), "Undo must wait for confirmation");
    assert_eq!(focused(&rt).as_deref(), Some("extension-undo-cancel"));
    rt.click("extension-undo-confirm");
    let undo = rx.try_recv().unwrap();
    assert_eq!(
        undo["params"],
        json!({"id":"extensions.undo","input":{"change":"aaa"}})
    );
    rt.click("change-aaa-keep");
    assert!(rx.try_recv().is_err(), "one decision at a time");
    receive(
        &mut rt,
        Data::from_json(&json!({"id":undo["id"],"error":{"data":[
            {"_tag":"Fail","error":{"_tag":"CommandFailed","reason":"A later change edits the same lines."}}
        ]}})),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "A later change edits the same lines."));
    rt.click("extension-undo-cancel");
    rt.frame(0.2);
    rt.click("change-aaa-keep");
    let keep = rx.try_recv().unwrap();
    assert_eq!(keep["params"]["id"], "extensions.keep");
    let mut kept = change("aaa", "t");
    kept["reviewed"] = json!(true);
    reply(&mut rt, &keep, kept);
    rt.frame(0.3);
    assert!(rt.find("change-aaa").is_some());
    assert!(rt.find("change-aaa-keep").is_none() && rt.find("change-aaa-undo").is_none());
    deliver(&mut rt, &changes, json!({"_tag":"Deleted","key":"aaa"}));
    rt.frame(0.6);
    assert!(rt.find("change-aaa").is_none());
}
