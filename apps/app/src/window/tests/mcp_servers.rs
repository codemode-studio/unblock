fn mcp_server(name: &str, extra: Value) -> Value {
    let mut server = json!({
        "name":name,"args":[],"env":{},"headers":{},"readOnlyTools":[],"enabled":true,
        "projects":{},"version":format!("{name}-1")
    });
    server
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    server
}

/// Settings on Tools & MCP in the space in use, with the stream it follows its servers on.
fn mcp_settings(servers: Value) -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    let status = next_page_rpc(&rx, "machines.status");
    let space = next_page_rpc(&rx, "spaces.current");
    let links = next_page_rpc(&rx, "machines.links");
    let mut pages = standard_settings_ui();
    pages["pages"].as_array_mut().unwrap().push(json!({
        "id":"mcp-servers","extensionId":"mcp-servers","view":"mcp-servers.page",
        "title":"Tools & MCP","icon":"mcp","navGroup":"Workspace","order":30
    }));
    reply(&mut rt, &ui, pages.clone());
    reply(&mut rt, &status, json!({"machine":"local","name":"Studio"}));
    reply(
        &mut rt,
        &space,
        json!({"space":{"id":"personal","name":"Personal"}}),
    );
    reply(
        &mut rt,
        &links,
        json!({"links":[{"machine":"remote","name":"mini","label":"mini","level":"full-access"}]}),
    );
    reply(&mut rt, &list, json!([]));
    let remote = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &remote, json!({"machine":"remote","output":[]}));
    setup_click(&mut rt, "settings-nav-mcp-servers");
    let watch = sent_after(&rx, "stream.subscribe");
    assert_eq!(watch["params"]["id"], "mcp-servers.all");
    let stream = watch["id"].as_str().unwrap().to_owned();
    deliver(&mut rt, &stream, json!({"servers":servers}));
    let found = next_page_rpc(&rx, "mcp-servers.found");
    reply(&mut rt, &found, json!({"servers":found_servers()}));
    (rt, rx, stream)
}

fn found_servers() -> Value {
    json!([
        {"id":"a","agent":"Claude Code","name":"linear","origin":"https://mcp.linear.app"},
        {"id":"b","agent":"Claude Code","name":"docs","command":"npx -y docs","folder":"~/unblock",
         "imported":"docs"},
        {"id":"c","agent":"Codex","name":"old","problem":"Unblock doesn’t use SSE servers"}
    ])
}

fn sent_after(rx: &Receiver<Value>, method: &str) -> Value {
    rx.try_iter()
        .find(|frame| frame["method"] == method)
        .unwrap_or_else(|| panic!("expected {method}"))
}

fn mcp_command(rx: &Receiver<Value>, id: &str, input: Value) -> Value {
    let call = next_page_rpc(rx, id);
    assert_eq!(call["params"]["input"], input);
    call
}

#[test]
fn mcp_servers_match_paper_and_act_on_the_row_they_show() {
    let sentry = json!({"url":"https://mcp.sentry.dev/mcp","toolCount":3});
    let notes =
        json!({"command":"npx","args":["-y","notes"],"enabled":false,"needs":["NOTES_TOKEN"]});
    let (mut rt, rx, stream) = mcp_settings(json!([
        mcp_server("sentry", sentry.clone()),
        mcp_server("notes", notes)
    ]));
    assert!(shows(&rt, "Personal"), "servers belong to the space in use");
    for text in [
        "Configured",
        "sentry",
        "mcp.sentry.dev",
        "3 tools",
        "npx -y notes",
    ] {
        assert!(shows(&rt, text), "{text}");
    }
    assert!(shows(&rt, "Missing NOTES_TOKEN"));
    let [x, _, w, h] = rect(&rt, "mcp-server-sentry");
    assert_eq!([x, w, h], [470., 722., 60.]);
    let [x, _, w, h] = rect(&rt, "mcp-server-switch-sentry");
    assert_eq!([x + w, w, h], [1192., 34., 19.]);

    setup_click(&mut rt, "mcp-server-switch-notes");
    let offer = mcp_command(&rx, "mcp-servers.offer", json!({"name":"notes","on":true}));
    reply(&mut rt, &offer, json!({}));

    setup_click(&mut rt, "mcp-server-tools-sentry");
    let tools = mcp_command(&rx, "mcp-servers.tools", json!({"server":"sentry"}));
    reply(
        &mut rt,
        &tools,
        json!({"servers":[{"name":"sentry","toolCount":3,"tools":[
            {"name":"find_issues","description":"Finds issues.\nMore.","readOnly":true}
        ]}]}),
    );
    assert!(shows(&rt, "find_issues") && shows(&rt, "Finds issues."));

    setup_click(&mut rt, "mcp-server-options-sentry");
    assert!(!shows(&rt, "Sign out"), "nobody signed in to it");
    setup_click(&mut rt, "mcp-server-remove");
    assert!(rx.try_recv().is_err(), "removing asks first");
    setup_click(&mut rt, "mcp-server-remove-dialog-confirm");
    let remove = mcp_command(&rx, "mcp-servers.remove", json!({"name":"sentry"}));
    fail_page_rpc(&mut rt, &remove, "The disk is full.");
    assert!(mentions(&rt, "The disk is full."));
    setup_click(&mut rt, "mcp-server-remove-dialog-confirm");
    let _ = mcp_command(&rx, "mcp-servers.remove", json!({"name":"sentry"}));
    deliver(&mut rt, &stream, json!({"servers":[]}));
    assert!(shows(&rt, "No MCP servers"));
    assert!(rt.find("mcp-server-remove-dialog").is_none());
}

#[test]
fn an_mcp_server_is_signed_in_to_and_out_of_from_its_row() {
    let url = json!({"url":"https://mcp.linear.app/mcp","auth":"needed"});
    let with = |auth: &str| {
        let mut server = url.clone();
        server["auth"] = json!(auth);
        json!({"servers":[mcp_server("linear", server)]})
    };
    let (mut rt, rx, stream) = mcp_settings(json!([mcp_server("linear", url.clone())]));
    assert!(rx.try_recv().is_err(), "its tools wait for a sign-in");

    setup_click(&mut rt, "mcp-server-sign-in-linear");
    let sign_in = mcp_command(&rx, "mcp-servers.signIn", json!({"name":"linear"}));
    deliver(&mut rt, &stream, with("signing-in"));
    reply(
        &mut rt,
        &sign_in,
        json!({"url":"https://linear.example.com/authorize"}),
    );
    assert!(rt.find("mcp-server-open-browser-linear").is_some());
    setup_click(&mut rt, "mcp-server-cancel-sign-in-linear");
    let cancel = mcp_command(&rx, "mcp-servers.cancelSignIn", json!({"name":"linear"}));
    reply(&mut rt, &cancel, json!({}));

    deliver(&mut rt, &stream, with("signed-in"));
    assert!(rt.find("mcp-server-open-browser-linear").is_none());
    let tools = mcp_command(&rx, "mcp-servers.tools", json!({"server":"linear"}));
    reply(&mut rt, &tools, json!({"servers":[]}));
    setup_click(&mut rt, "mcp-server-options-linear");
    setup_click(&mut rt, "mcp-server-sign-out");
    let _ = mcp_command(&rx, "mcp-servers.signOut", json!({"name":"linear"}));
}

#[test]
fn a_linked_machines_mcp_servers_are_its_own_and_signed_in_to_there() {
    let (mut rt, rx, stream) = mcp_settings(json!([mcp_server("here", json!({"enabled":false}))]));
    setup_click(&mut rt, "settings-machine");
    setup_click(&mut rt, "settings-machine-1");
    let frames: Vec<Value> = rx.try_iter().collect();
    let ui = frames
        .iter()
        .find(|call| call["params"]["input"]["command"] == "settings.ui")
        .expect("the other machine's pages");
    let mut pages = standard_settings_ui();
    pages["pages"].as_array_mut().unwrap().push(json!({
        "id":"mcp-servers","extensionId":"mcp-servers","view":"mcp-servers.page",
        "title":"Tools & MCP","icon":"mcp","navGroup":"Workspace","order":30
    }));
    reply(&mut rt, ui, json!({"machine":"remote","output":pages}));
    let frames: Vec<Value> = frames.into_iter().chain(rx.try_iter()).collect();
    assert!(
        frames
            .iter()
            .any(|frame| frame["params"]["requestId"] == stream)
    );
    let watch = frames
        .iter()
        .find(|frame| frame["params"]["id"] == "machines.watch")
        .expect("the other machine's stream");
    assert_eq!(
        watch["params"]["input"],
        json!({"machine":"remote","stream":"mcp-servers.all","input":{}})
    );
    let server = mcp_server(
        "there",
        json!({"url":"https://notes.example.com/mcp","auth":"needed"}),
    );
    deliver(
        &mut rt,
        watch["id"].as_str().unwrap(),
        json!({"item":{"servers":[server]}}),
    );
    assert!(shows(&rt, "there") && !shows(&rt, "here"));
    assert!(
        !mentions(&rt, "Discovered"),
        "its agents' files are read there"
    );
    assert!(shows(&rt, "Sign in on mini"));
    assert!(rt.find("mcp-server-sign-in-there").is_none());
    setup_click(&mut rt, "mcp-server-switch-there");
    let offer = next_page_rpc(&rx, "machines.call");
    assert_eq!(
        offer["params"]["input"],
        json!({"machine":"remote","command":"mcp-servers.offer","input":{"name":"there","on":false}})
    );

    setup_click(&mut rt, "settings-machine");
    setup_click(&mut rt, "settings-machine-local");
    setup_click(&mut rt, "settings-space");
    setup_click(&mut rt, "settings-space-personal");
    let followed: Vec<Value> = rx
        .try_iter()
        .filter(|frame| frame["method"] == "stream.subscribe")
        .collect();
    assert_eq!(
        followed
            .iter()
            .map(|frame| &frame["params"]["id"])
            .collect::<Vec<_>>(),
        ["mcp-servers.all"]
    );
    deliver(
        &mut rt,
        followed[0]["id"].as_str().unwrap(),
        json!({"servers":[mcp_server("here", json!({"enabled":false}))]}),
    );
    assert!(shows(&rt, "here") && !shows(&rt, "there"));
    setup_click(&mut rt, "mcp-server-switch-here");
    let sent: Vec<Value> = rx.try_iter().collect();
    assert!(
        sent.iter()
            .any(|frame| frame["params"]["id"] == "mcp-servers.offer")
    );
}

fn fill(rt: &mut Runtime<Window>, field: &str, text: &str) {
    setup_click(rt, field);
    rt.paste(text);
    rt.frame(0.1);
}

#[test]
fn a_server_is_added_from_the_form_which_stays_open_when_it_is_refused() {
    let (mut rt, rx, stream) = mcp_settings(json!([mcp_server("notes", json!({"enabled":false}))]));
    setup_click(&mut rt, "mcp-server-add");
    setup_click(&mut rt, "mcp-form-save");
    assert!(shows(
        &rt,
        "Use lowercase letters, digits, - and _, starting with a letter."
    ));
    fill(&mut rt, "mcp-form-name", "notes");
    assert!(shows(&rt, "You already have a server with this name."));
    fill(&mut rt, "mcp-form-name", "-work");
    setup_click(&mut rt, "mcp-form-kind-url");
    fill(&mut rt, "mcp-form-url", "https://notes.example.com/mcp");
    setup_click(&mut rt, "mcp-form-add-header");
    fill(&mut rt, "mcp-form-name-1", "X-Team");
    setup_click(&mut rt, "mcp-form-secret-1");
    fill(&mut rt, "mcp-form-value-1", "docs");
    setup_click(&mut rt, "mcp-form-add-header");
    fill(&mut rt, "mcp-form-name-2", "X-Key");
    setup_click(&mut rt, "mcp-form-save");
    assert!(shows(&rt, "Enter its value."));
    fill(&mut rt, "mcp-form-secret-value-2", "hidden-key");
    assert!(!mentions(&rt, "hidden-key"), "a secret is not drawn");
    setup_click(&mut rt, "mcp-form-registration-manual");
    fill(&mut rt, "mcp-form-client-id", "unblock");
    fill(&mut rt, "mcp-form-client-secret", "hidden-client");
    assert!(rx.try_recv().is_err(), "nothing was saved yet");
    let input = json!({
        "name":"notes-work","enabled":true,"url":"https://notes.example.com/mcp",
        "headers":{"X-Team":"docs","X-Key":{"secret":"hidden-key"}},
        "clientId":"unblock","clientSecret":{"secret":"hidden-client"}
    });
    setup_click(&mut rt, "mcp-form-save");
    let set = mcp_command(&rx, "mcp-servers.set", input.clone());
    fail_page_rpc(&mut rt, &set, "The disk is full.");
    assert!(shows(&rt, "The disk is full."));
    setup_click(&mut rt, "mcp-form-save");
    let set = mcp_command(&rx, "mcp-servers.set", input);
    deliver(
        &mut rt,
        &stream,
        json!({"servers":[mcp_server("notes-work", json!({"url":"https://notes.example.com/mcp","toolCount":1}))]}),
    );
    reply(&mut rt, &set, json!({}));
    assert!(rt.find("mcp-server-form").is_none());
    assert!(shows(&rt, "notes-work"));
}

#[test]
fn an_edit_keeps_the_secrets_nobody_typed_again() {
    let server = json!({
        "command":"npx","args":["-y","notes"],"enabled":false,"readOnlyTools":["find"],
        "env":{"MODE":{"value":"fast"},"NOTES_TOKEN":{"secret":"stored"},"NOTES_KEY":{"secret":"stored"}},
        "needs":["NOTES_KEY"]
    });
    let (mut rt, rx, stream) = mcp_settings(json!([mcp_server("notes", server)]));
    setup_click(&mut rt, "mcp-server-options-notes");
    setup_click(&mut rt, "mcp-server-edit");
    assert!(shows(&rt, "Edit notes"));
    assert!(
        element(&rt, "mcp-form-secret-5").disabled,
        "a saved value has nothing to show"
    );
    setup_click(&mut rt, "mcp-form-remove-1");
    fill(&mut rt, "mcp-form-arg-2", "-app");
    setup_click(&mut rt, "mcp-form-save");
    assert!(shows(&rt, "Enter its value."), "one that is missing here");
    fill(&mut rt, "mcp-form-secret-value-4", "given");
    setup_click(&mut rt, "mcp-form-save");
    let set = mcp_command(
        &rx,
        "mcp-servers.set",
        json!({
            "name":"notes","readOnlyTools":["find"],"command":"npx","args":["notes-app"],
            "env":{"MODE":{"value":"fast"},"NOTES_TOKEN":{"secret":"stored"},"NOTES_KEY":{"secret":"given"}}
        }),
    );
    fail_page_rpc(&mut rt, &set, "The disk is full.");
    deliver(&mut rt, &stream, json!({"servers":[]}));
    assert!(shows(&rt, "This server was removed."));
    setup_click(&mut rt, "mcp-form-save");
    assert!(
        rx.try_iter()
            .all(|frame| frame["params"]["id"] != "mcp-servers.set"),
        "a removed server is not saved again"
    );
}

#[test]
fn a_saved_header_is_asked_for_again_once_the_server_is_at_another_host() {
    let server = json!({
        "url":"https://notes.example.com/mcp","enabled":false,
        "headers":{"x-key":{"secret":"stored"}}
    });
    let (mut rt, rx, _) = mcp_settings(json!([mcp_server("notes", server)]));
    setup_click(&mut rt, "mcp-server-options-notes");
    setup_click(&mut rt, "mcp-server-edit");
    let retype = |rt: &mut Runtime<Window>, url: &str| {
        setup_click(rt, "mcp-form-url");
        super::projects::press_primary(rt, rune::Key::Text("a".into()));
        rt.paste(url);
        rt.frame(0.1);
    };
    retype(&mut rt, "https://notes.example.com/v2/mcp");
    assert!(element(&rt, "mcp-form-secret-1").disabled, "it is kept");
    retype(&mut rt, "https://other.example.com/mcp");
    assert!(!element(&rt, "mcp-form-secret-1").disabled);
    setup_click(&mut rt, "mcp-form-save");
    assert!(shows(&rt, "Enter its value."));
    assert!(
        rx.try_iter().next().is_none(),
        "nothing is saved without it"
    );
    fill(&mut rt, "mcp-form-secret-value-1", "given");
    setup_click(&mut rt, "mcp-form-save");
    mcp_command(
        &rx,
        "mcp-servers.set",
        json!({
            "name":"notes","readOnlyTools":[],"url":"https://other.example.com/mcp",
            "headers":{"x-key":{"secret":"given"}}
        }),
    );
}

#[test]
fn servers_of_other_agents_are_imported_from_their_section() {
    let (mut rt, rx, stream) = mcp_settings(json!([]));
    for text in [
        "Discovered in Claude Code",
        "Discovered in Codex",
        "mcp.linear.app",
        "Only for ~/unblock",
        "Imported",
        "Unblock doesn’t use SSE servers",
    ] {
        assert!(shows(&rt, text), "{text}");
    }
    assert!(rt.find("mcp-found-2-import").is_none());
    setup_click(&mut rt, "mcp-found-0-import");
    let import = mcp_command(&rx, "mcp-servers.import", json!({"id":"a"}));
    let linear = json!({"url":"https://mcp.linear.app/mcp","toolCount":2});
    deliver(
        &mut rt,
        &stream,
        json!({"servers":[mcp_server("linear", linear)]}),
    );
    let found = next_page_rpc(&rx, "mcp-servers.found");
    let mut servers = found_servers();
    servers[0]["imported"] = json!("linear");
    reply(&mut rt, &found, json!({"servers":servers}));
    reply(&mut rt, &import, json!({}));
    assert!(rt.find("mcp-found-0-import").is_none());
    assert!(rt.find("mcp-found-0-imported").is_some());
}
