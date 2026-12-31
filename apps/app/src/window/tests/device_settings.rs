/// Settings on Devices with one linked machine, and the stream of what each machine has by its id.
fn device_settings() -> (Runtime<Window>, Receiver<Value>, String, String) {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    let status = next_page_rpc(&rx, "machines.status");
    let space = next_page_rpc(&rx, "spaces.current");
    let links = next_page_rpc(&rx, "machines.links");
    let mut settings = standard_settings_ui();
    settings["pages"].as_array_mut().unwrap().push(json!({
        "id":"devices","extensionId":"device","title":"Devices","icon":"phone",
        "navGroup":"Workspace","order":115
    }));
    settings["sections"].as_array_mut().unwrap().push(json!({
        "id":"device.machines","extensionId":"device","page":"devices","title":"Machines",
        "sectionOrder":20,"order":10,"view":"device.settings.machines"
    }));
    reply(&mut rt, &ui, settings);
    reply(&mut rt, &status, json!({"machine":"local","name":"Studio"}));
    reply(
        &mut rt,
        &space,
        json!({"space":{"id":"personal","name":"Personal"}}),
    );
    reply(
        &mut rt,
        &links,
        json!({"links":[
            {"machine":"remote","name":"mini","label":"mini","level":"full-access"},
            {"machine":"other","name":"shared","label":"shared","level":"read-only"}
        ]}),
    );
    reply(
        &mut rt,
        &list,
        json!([{
            "id":"device.agents","extensionId":"device","title":"Agents can use devices",
            "schema":{"type":"boolean"},"default":true,"value":true,"layer":"default",
            "ui":{"page":"devices","section":"Devices","sectionOrder":10,"order":10,
                "label":"Agents can use devices","control":"switch"}
        }]),
    );
    let remote = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &remote, json!({"machine":"remote","output":[]}));
    setup_click(&mut rt, "settings-nav-devices");
    let watches: Vec<_> = rx
        .try_iter()
        .filter(|frame| frame["method"] == "stream.subscribe")
        .collect();
    let of = |id: &str| {
        let watch = watches.iter().find(|frame| frame["params"]["id"] == id);
        watch.unwrap_or_else(|| panic!("nobody follows {id}: {watches:?}"))["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    assert_eq!(
        watches.len(),
        2,
        "one that is linked with less is not asked"
    );
    let (here, there) = (of("device.sources"), of("machines.watch"));
    (rt, rx, here, there)
}

#[test]
fn device_settings_say_what_each_machine_has_and_lead_to_setting_one_up() {
    let (mut rt, rx, here, there) = device_settings();
    let missing = json!([{"platform":"ios","needs":"x86sim"},{"platform":"android","needs":"Android Studio"}]);
    deliver(&mut rt, &here, json!({"ready":[],"missing":missing}));
    deliver(
        &mut rt,
        &there,
        json!({"item":{"ready":["iOS Simulators"],"missing":[]}}),
    );
    rt.frame(0.1);
    for text in [
        "Studio",
        "Needs x86sim or Android Studio",
        "mini",
        "iOS Simulators",
        "Link it with full access to use its devices",
    ] {
        assert!(shows(&rt, text), "{text}");
    }
    assert!(
        rt.find("settings-group-heading-devices-Devices").is_none(),
        "the page already has that title"
    );
    deliver(
        &mut rt,
        &here,
        json!({"ready":["x86sim","Android Emulators"],"missing":[]}),
    );
    deliver(&mut rt, &there, json!({"away":"It is asleep."}));
    rt.frame(0.1);
    assert!(shows(&rt, "x86sim, Android Emulators"));
    assert!(shows(&rt, "Can’t reach it"));

    setup_click(&mut rt, "device-settings-set-up-machine");
    let ended: Vec<_> = rx
        .try_iter()
        .filter(|frame| frame["method"] == "@effect/rpc/Interrupt")
        .map(|frame| frame["params"]["requestId"].clone())
        .collect();
    assert!(ended.contains(&json!(here)) && ended.contains(&json!(there)));
    assert!(rt.find("page-settings").is_none());
}

/// The Devices page with one pool, whose connection is `setting`, and the stream of settings.
fn pool_settings(id: &str, setting: Value) -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let stream = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "settings.changes")
        .expect("follow settings")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let section = json!({
        "id":format!("{id}.pool"),"extensionId":id,"page":"devices","title":"Device pools",
        "sectionOrder":30,"order":10,"view":format!("{id}.settings"),"settings":[setting["id"]]
    });
    deliver(
        &mut rt,
        &stream,
        json!({"_tag":"Snapshot","settings":[setting],"sections":[section],
            "pages":[{"id":"devices","extensionId":"device","title":"Devices","icon":"phone","order":115}]}),
    );
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    setup_click(&mut rt, "settings-nav-devices");
    assert!(shows(&rt, "Device pools"));
    (rt, rx, stream)
}

fn asked(rx: &Receiver<Value>, id: &str) -> Value {
    rx.try_iter()
        .find(|call| call["params"]["id"] == id)
        .unwrap_or_else(|| panic!("nobody asked for {id}"))
}

fn simlock_gateway(value: Value) -> Value {
    json!({
        "id":"simlock.gateway","extensionId":"simlock","title":"Simlock gateway","secrets":["token"],
        "schema":{"type":"object"},"default":{"url":"","most":2,"minutes":60},"value":value,
        "layer":"user","ui":{"page":"devices","hidden":true}
    })
}

#[test]
fn a_simlock_gateway_is_connected_from_its_dialog_changed_and_disconnected() {
    let (mut rt, rx, stream) = pool_settings(
        "simlock",
        simlock_gateway(json!({"url":"","most":2,"minutes":60})),
    );
    assert!(rt.find("simlock-disconnect").is_none());
    setup_click(&mut rt, "simlock-connect");
    setup_click(&mut rt, "simlock-form-save");
    assert!(shows(&rt, "Enter an address that starts with https://."));
    fill(&mut rt, "simlock-form-url", "https://pool.example.com");
    assert!(shows(&rt, "Enter the agent token."));
    fill(&mut rt, "simlock-form-token", "slk_hidden");
    assert!(!mentions(&rt, "slk_hidden"), "a secret is not drawn");
    setup_click(&mut rt, "simlock-form-save");
    let connect = asked(&rx, "simlock.connect");
    assert_eq!(
        connect["params"]["input"],
        json!({"url":"https://pool.example.com","token":"slk_hidden","most":2,"minutes":60,"layer":"user"})
    );
    let turn_on = "simlock config set capabilities.input.enabled true";
    reply(
        &mut rt,
        &connect,
        json!({"connected":false,"turnOn":{"gateway":[],"workers":[turn_on]}}),
    );
    assert!(shows(&rt, turn_on) && shows(&rt, "On its workers"));
    assert!(!shows(&rt, "On the gateway"));

    setup_click(&mut rt, "simlock-form-save");
    let connect = asked(&rx, "simlock.connect");
    reply(
        &mut rt,
        &connect,
        json!({"connected":true,"turnOn":{"gateway":[],"workers":[]}}),
    );
    let saved = json!({"url":"https://pool.example.com","token":"stored","most":2,"minutes":60});
    deliver(
        &mut rt,
        &stream,
        json!({"_tag":"Changed","setting":simlock_gateway(saved)}),
    );
    rt.frame(0.3);
    assert!(rt.find("simlock-form").is_none());
    assert!(shows(&rt, "pool.example.com"));

    setup_click(&mut rt, "simlock-connect");
    setup_click(&mut rt, "simlock-form-most-minus");
    setup_click(&mut rt, "simlock-form-most-minus");
    setup_click(&mut rt, "simlock-form-minutes-plus");
    setup_click(&mut rt, "simlock-form-save");
    let edit = asked(&rx, "simlock.connect");
    assert_eq!(
        edit["params"]["input"],
        json!({"url":"https://pool.example.com","most":1,"minutes":65,"layer":"user"}),
        "the saved token is kept"
    );
    fail_page_rpc(&mut rt, &edit, "pool.example.com can't be reached.");
    assert!(shows(&rt, "pool.example.com can't be reached."));
    setup_click(&mut rt, "simlock-form-cancel");
    setup_click(&mut rt, "simlock-disconnect");
    let disconnect = asked(&rx, "simlock.disconnect");
    assert_eq!(disconnect["params"]["input"], json!({"layer":"user"}));
}

fn expo_account(value: Value) -> Value {
    json!({
        "id":"expo-simulators.account","extensionId":"expo-simulators","title":"Expo account",
        "secrets":["token"],"schema":{"type":"object"},
        "default":{"most":2,"minutes":30,"idle":10},"value":value,
        "layer":"user","ui":{"page":"devices","hidden":true}
    })
}

#[test]
fn an_expo_account_is_connected_with_a_project_of_the_token_just_typed() {
    let (mut rt, rx, stream) = pool_settings(
        "expo-simulators",
        expo_account(json!({"most":2,"minutes":30,"idle":10})),
    );
    setup_click(&mut rt, "expo-simulators-connect");
    setup_click(&mut rt, "expo-simulators-form-save");
    assert!(shows(&rt, "Enter an access token."));
    fill(&mut rt, "expo-simulators-form-token", "expo_hidden");
    assert!(!mentions(&rt, "expo_hidden"), "a secret is not drawn");
    setup_click(&mut rt, "expo-simulators-form-project");
    let projects = asked(&rx, "expo-simulators.projects");
    assert_eq!(projects["params"]["input"], json!({"token":"expo_hidden"}));
    assert!(shows(&rt, "Loading projects…"));
    let project = json!({"id":"p1","name":"donnes/unblock"});
    reply(&mut rt, &projects, json!({"projects":[project]}));
    setup_click(&mut rt, "expo-simulators-form-project-p1");
    assert!(shows(&rt, "donnes/unblock"));

    for _ in 0..5 {
        setup_click(&mut rt, "expo-simulators-form-minutes-minus");
    }
    setup_click(&mut rt, "expo-simulators-form-save");
    assert!(shows(&rt, "Enter 5 or less."));
    setup_click(&mut rt, "expo-simulators-form-idle-minus");
    setup_click(&mut rt, "expo-simulators-form-save");
    let connect = asked(&rx, "expo-simulators.connect");
    assert_eq!(
        connect["params"]["input"],
        json!({"token":"expo_hidden","project":project,"minutes":5,"idle":5,"layer":"user"})
    );
    reply(&mut rt, &connect, json!({}));
    let saved = json!({"token":"stored","project":project,"most":2,"minutes":5,"idle":5});
    deliver(
        &mut rt,
        &stream,
        json!({"_tag":"Changed","setting":expo_account(saved)}),
    );
    rt.frame(0.3);
    assert!(rt.find("expo-simulators-form").is_none());
    assert!(shows(&rt, "donnes/unblock"));

    setup_click(&mut rt, "expo-simulators-connect");
    setup_click(&mut rt, "expo-simulators-form-project");
    let projects = asked(&rx, "expo-simulators.projects");
    assert_eq!(projects["params"]["input"], json!({}), "the saved token");
    fail_page_rpc(&mut rt, &projects, "Expo can't be reached.");
    assert!(shows(&rt, "Expo can't be reached."));
    setup_click(&mut rt, "expo-simulators-form-project-thread");
    setup_click(&mut rt, "expo-simulators-form-save");
    let edit = asked(&rx, "expo-simulators.connect");
    assert_eq!(
        edit["params"]["input"],
        json!({"project":null,"minutes":5,"idle":5,"layer":"user"})
    );
}
