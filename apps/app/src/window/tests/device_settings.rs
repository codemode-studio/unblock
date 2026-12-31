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
