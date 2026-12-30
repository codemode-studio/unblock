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
    (rt, rx, stream)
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
    assert!(shows(&rt, "Sign in on mini"));
    assert!(rt.find("mcp-server-sign-in-there").is_none());
    setup_click(&mut rt, "mcp-server-switch-there");
    let offer = next_page_rpc(&rx, "machines.call");
    assert_eq!(
        offer["params"]["input"],
        json!({"machine":"remote","command":"mcp-servers.offer","input":{"name":"there","on":false}})
    );
}
