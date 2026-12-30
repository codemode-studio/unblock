use super::*;

fn no_loading_text(rt: &Runtime<Window>, context: &str) {
    assert!(
        !rt.elements().iter().any(|e| {
            !e.exiting
                && e.text.as_deref().is_some_and(|t| {
                    t.ends_with('…')
                        || t.contains("Loading")
                        || t.contains("Searching")
                        || t.contains("Refreshing")
                })
        }),
        "loading text visible in {context}"
    );
}

fn fail_page_rpc(rt: &mut Runtime<Window>, request: &Value, reason: &str) {
    receive(
        rt,
        Data::from_json(&json!({
            "id": request["id"],
            "error": {"data": [{"_tag": "Fail", "error": {"_tag": "CommandFailed", "reason": reason}}]}
        })),
    );
}

fn next_page_rpc(rx: &Receiver<Value>, expected_command: &str) -> Value {
    let call = rx
        .try_recv()
        .unwrap_or_else(|_| panic!("expected {expected_command} RPC"));
    assert!(
        call["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("pages:")),
        "expected pages: prefix, got {call:?}"
    );
    assert_eq!(call["method"], "command.invoke");
    assert_eq!(call["params"]["id"], expected_command);
    call
}

/// Answers the inspector's reads of a bot's routines and returns the stream it follows them on.
fn answer_routines(
    rt: &mut Runtime<Window>,
    calls: impl IntoIterator<Item = Value>,
    automations: Value,
) -> String {
    let calls: Vec<_> = calls.into_iter().collect();
    let asked = |id: &str| {
        calls
            .iter()
            .find(|call| call["params"]["id"] == id)
            .unwrap_or_else(|| panic!("expected {id} for a bot with routines"))
    };
    reply(
        rt,
        asked("automations.triggers"),
        json!({"kinds": [{"kind": "schedule", "title": "On a schedule", "icon": "clock"}]}),
    );
    let stream = asked("automations.all")["id"].as_str().unwrap().to_owned();
    deliver(
        rt,
        &stream,
        json!({"_tag": "Snapshot", "documents": automations}),
    );
    stream
}

/// The next subscription to the selected theme, past the interrupt of the one before it.
fn next_theme(rx: &Receiver<Value>) -> Value {
    rx.try_iter()
        .find(|call| call["params"]["id"] == "themes.resolved")
        .expect("expected a themes.resolved subscription")
}

fn deliver_theme(rt: &mut Runtime<Window>, subscription: &Value, theme: Value) {
    deliver(rt, subscription["id"].as_str().unwrap(), theme);
}

#[test]
fn live_sidebar_exposes_only_real_surfaces_with_prefetched_bots() {
    let (mut rt, rx) = live_header();
    assert!(
        rt.find("search").is_some(),
        "live titlebar should show Search"
    );
    assert!(rt.find("Inbox").is_some(), "live sidebar should show Inbox");
    assert!(rt.find("Bots").is_some(), "live sidebar should show Bots");
    let inbox = rect(&rt, "Inbox");
    assert_eq!(
        rect(&rt, "Automations"),
        [inbox[0], inbox[1] + inbox[3] + 4., inbox[2], inbox[3]]
    );
    assert!(
        rt.find("Machines").is_none(),
        "Machines lives in the spaces menu, not as a standalone sidebar row"
    );
    assert!(
        rt.find("Pull requests").is_none(),
        "Pull requests live in Inbox, not as a standalone sidebar row"
    );
    assert!(
        rt.find("Issues").is_none(),
        "Issues live in Inbox, not as a standalone sidebar row"
    );
    assert!(rx.try_recv().is_err(), "startup must not repeat page reads");

    rt.click("spaces");
    rt.frame(0.2);
    assert!(
        rt.find("open-settings").is_some(),
        "spaces menu should offer Settings"
    );
    assert!(
        rt.find("open-handoff").is_none(),
        "handoff belongs to the selected thread"
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);

    workspace_action(&mut rt, "open-machines");
    rt.frame(0.2);
    assert!(rt.find("page-machines").is_some());
    next_page_rpc(&rx, "machines.status");

    let mut demo = desktop_runtime();
    assert!(demo.find("Inbox").is_some());
    assert!(demo.find("Automations").is_some());
    demo.click("spaces");
    demo.frame(0.2);
    assert!(demo.find("open-settings").is_none());
    assert!(demo.find("open-handoff").is_none());
}

#[test]
fn search_button_opens_palette_runs_threads_search_drops_stale_replies_and_selects_match() {
    let (mut rt, rx) = live_header();

    rt.click("search");
    rt.frame(0.2);
    assert!(rt.find("page-palette").is_some());
    assert!(rt.find("page-search").is_none());
    assert!(rt.find("palette-query").is_some());
    assert_eq!(focused(&rt).as_deref(), Some("palette-query"));
    let footer = rect(&rt, "palette-footer");
    let dialog = rect(&rt, "page-palette");
    assert_eq!(footer[1] + footer[3], dialog[1] + dialog[3]);
    assert!(shows(&rt, "Navigate") && shows(&rt, "Select") && shows(&rt, "Close"));
    let listing = rx.try_recv().expect("list kernel commands on palette open");
    assert_eq!(listing["method"], "command.list");
    reply(&mut rt, &listing, json!([]));
    assert!(
        !shows(&rt, "Open pull requests") && !shows(&rt, "Open issues"),
        "palette must not expose standalone Pull requests or Issues pages"
    );
    assert!(
        rx.try_recv().is_err(),
        "opening palette must not invoke threads.search on empty query"
    );
    no_loading_text(&rt, "palette open");

    rt.paste("a");
    rt.frame(0.2);
    assert!(
        rx.try_recv().is_err(),
        "single-character query must not invoke threads.search (min length 2)"
    );

    rt.paste("bc");
    rt.frame(0.2);
    let first = next_page_rpc(&rx, "threads.search");
    assert_eq!(
        first["params"]["input"],
        json!({"query": "abc", "limit": 20})
    );
    no_loading_text(&rt, "palette search in flight");

    rt.paste("d");
    rt.frame(0.2);
    let second = next_page_rpc(&rx, "threads.search");
    assert_eq!(
        second["params"]["input"],
        json!({"query": "abcd", "limit": 20})
    );

    reply(
        &mut rt,
        &first,
        json!({
            "matches": [{
                "threadId": "stale-thread",
                "projectId": "p",
                "title": "Stale Match",
                "matchedIn": "title",
                "excerpt": "Stale Match"
            }]
        }),
    );
    assert!(
        !shows(&rt, "Stale Match"),
        "stale search reply must not overwrite newer query"
    );

    reply(
        &mut rt,
        &second,
        json!({
            "matches": [{
                "threadId": "t-2",
                "projectId": "p",
                "title": "Upgrade Effect 4",
                "matchedIn": "message",
                "excerpt": "Found abcd in migration notes"
            }]
        }),
    );
    assert!(shows(&rt, "In messages"));
    assert!(shows(&rt, "Upgrade Effect 4"));
    assert!(shows(&rt, "Found abcd in migration notes"));

    rt.click("palette-message-t-2");
    rt.frame(0.2);
    assert!(
        rt.find("page-palette").is_none(),
        "selecting a message match closes the palette"
    );

    let mut subscribed = false;
    for frame in rx.try_iter() {
        if frame["method"] == "stream.subscribe"
            && frame["params"]["id"] == "threads.thread"
            && frame["params"]["input"]["threadId"] == "t-2"
        {
            subscribed = true;
        }
    }
    assert!(
        subscribed,
        "clicking a palette thread match must activate that thread"
    );

    rt.click("search");
    rt.frame(0.2);
    let listing = rx.try_recv().expect("refresh commands on reopen");
    assert_eq!(listing["method"], "command.list");
    reply(&mut rt, &listing, json!([]));
    rt.paste("err");
    rt.frame(0.2);
    let failed = next_page_rpc(&rx, "threads.search");
    fail_page_rpc(&mut rt, &failed, "Search index unavailable.");
    assert!(rt.find("palette-error").is_some());
    assert!(shows(&rt, "Search index unavailable."));
    rt.click("palette-retry");
    rt.frame(0.2);
    let retried = next_page_rpc(&rx, "threads.search");
    assert_eq!(retried["params"]["input"]["query"], "err");
}

#[test]
fn palette_finds_threads_and_projects_and_opens_the_pick_on_enter() {
    let (mut rt, rx) = live_header();
    for project in [
        json!({"id": "p", "title": "unblock", "workspaceRoot": "/home/dev/unblock"}),
        json!({"id": "p2", "title": "monodrive", "workspaceRoot": "/home/dev/monodrive"}),
    ] {
        sidebar_change(
            &mut rt,
            json!({"kind": "project.updated", "project": project}),
        );
    }
    for (id, title, updated) in [
        ("t", "Thread t", "2026-12-15T10:30:00Z"),
        ("t-auth", "Fix session refresh", "2026-12-15T10:15:00Z"),
        (
            "t-billing",
            "Billing invoice parser",
            "2026-12-15T10:20:00Z",
        ),
    ] {
        sidebar_change(
            &mut rt,
            json!({"kind": "row.updated", "row": {
                "threadId": id, "projectId": "p", "title": title, "section": "active",
                "orderKey": id, "updatedAt": updated, "needsYou": null
            }}),
        );
    }
    let list_projects = |rt: &mut Runtime<Window>| {
        for frame in rx.try_iter() {
            if frame["params"]["id"] == "projects.list" {
                reply(
                    rt,
                    &frame,
                    json!({"projects": [
                        {"id": "p", "title": "unblock", "workspaceRoot": "/home/dev/unblock"},
                        {"id": "p2", "title": "monodrive", "workspaceRoot": "/home/dev/monodrive"}
                    ]}),
                );
            }
        }
    };
    list_projects(&mut rt);

    let open = |rt: &mut Runtime<Window>| {
        rt.click("search");
        rt.frame(0.2);
        assert!(rt.find("page-palette").is_some());
        let listing = rx
            .try_iter()
            .find(|frame| frame["method"] == "command.list")
            .expect("the palette lists kernel commands");
        reply(rt, &listing, json!([]));
    };
    let searched = || {
        rx.try_iter()
            .find(|frame| frame["params"]["id"] == "threads.search")
            .expect("the query searches threads")
    };
    let opened = |expected: &str| {
        rx.try_iter().any(|frame| {
            frame["method"] == "stream.subscribe"
                && frame["params"]["id"] == "threads.thread"
                && frame["params"]["input"]["threadId"] == expected
        })
    };
    let title_match = |id: &str, title: &str| json!({"threadId": id, "projectId": "p", "title": title, "matchedIn": "title", "excerpt": title});

    open(&mut rt);
    assert!(shows(&rt, "Recent threads"));
    assert!(rt.find("palette-thread-t-billing").is_some());
    assert!(
        rt.find("palette-thread-t").is_none(),
        "the open thread is not a recent thread to jump to"
    );

    rt.paste("Billing invoice");
    rt.frame(0.2);
    let search = searched();
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    assert!(
        rt.find("page-palette").is_some(),
        "Enter before the search answers waits for its matches"
    );
    reply(
        &mut rt,
        &search,
        json!({"matches": [title_match("t-billing", "Billing invoice parser")]}),
    );
    rt.frame(0.3);
    assert!(rt.find("page-palette").is_none());
    assert!(
        opened("t-billing"),
        "Enter opens the thread whose title matched"
    );

    open(&mut rt);
    rt.paste("fix-auth");
    rt.frame(0.2);
    let search = searched();
    reply(
        &mut rt,
        &search,
        json!({"matches": [
            title_match("t-billing", "Billing invoice parser"),
            {"threadId": "t-auth", "projectId": "p", "title": "Fix session refresh", "matchedIn": "branch", "excerpt": "fix-auth"}
        ]}),
    );
    assert!(
        shows(&rt, "Branch: fix-auth"),
        "a match outside the title says where it matched"
    );
    let [_, open_row, _, _] = rect(&rt, "palette-thread-t-billing");
    let [_, auth_row, _, _] = rect(&rt, "palette-thread-t-auth");
    assert!(auth_row < open_row, "the open thread is listed last");
    press(&mut rt, rune::Key::Down);
    press(&mut rt, rune::Key::Up);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    assert!(
        opened("t-auth"),
        "the arrows move the pick and Enter opens it"
    );

    open(&mut rt);
    rt.paste("monodrive");
    rt.frame(0.2);
    let search = searched();
    reply(&mut rt, &search, json!({"matches": []}));
    assert!(shows(&rt, "Projects") && shows(&rt, "/home/dev/monodrive"));
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    assert!(rt.find("page-palette").is_none());
    assert!(
        element(&rt, "draft-project")
            .label
            .is_some_and(|label| label.contains("monodrive")),
        "a project without open threads starts a new thread in it"
    );

    open(&mut rt);
    rt.paste("unblock");
    rt.frame(0.2);
    let search = searched();
    reply(&mut rt, &search, json!({"matches": []}));
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    assert!(opened("t"), "a project opens its latest thread");

    open(&mut rt);
    rt.paste(">zzz");
    rt.frame(0.2);
    assert!(shows(&rt, "No matching actions."));
    assert!(
        rx.try_iter()
            .all(|frame| frame["params"]["id"] != "threads.search"),
        "an actions-only query does not search threads"
    );
    rt.click("palette-query-clear");
    rt.frame(0.2);
    rt.paste("zzz");
    rt.frame(0.2);
    assert!(!shows(&rt, "No matching commands, projects, or threads."));
    let search = searched();
    reply(&mut rt, &search, json!({"matches": []}));
    assert!(shows(&rt, "No matching commands, projects, or threads."));
}

include!("inbox.rs");

#[test]
fn a_bot_that_syncs_in_shows_changes_and_leaves_the_open_section_by_itself() {
    let (mut rt, _rx) = live_header();
    let bot = |name: &str| {
        json!({"id":"radar", "name":name, "accessMode":"auto", "avatar":{"color":"blue"}, "createdAt":1})
    };
    deliver(
        &mut rt,
        BOTS_STREAM,
        json!({"_tag":"Put","document":bot("Radar")}),
    );
    rt.frame(0.4);
    assert!(rt.find("radar").is_some());
    assert!(shows(&rt, "Radar"));
    deliver(
        &mut rt,
        BOTS_STREAM,
        json!({"_tag":"Put","document":bot("Lookout")}),
    );
    rt.frame(0.4);
    assert!(shows(&rt, "Lookout") && !shows(&rt, "Radar"));
    deliver(&mut rt, BOTS_STREAM, json!({"_tag":"Deleted","key":"radar"}));
    rt.frame(0.4);
    assert!(!shows(&rt, "Lookout"));
}

#[test]
fn stacked_bot_avatars_switch_bots_without_expanding_the_sidebar_section() {
    let (mut rt, rx) = live_header();
    list_bots(
        &mut rt,
        BOTS_STREAM,
        json!([
            {"id":"alpha", "name":"Alpha", "accessMode":"approval-required", "avatar":{"color":"blue"}},
            {"id":"beta", "name":"Beta", "accessMode":"approval-required", "avatar":{"color":"green"}}
        ]),
    );
    rt.frame(0.3);
    rt.click("Bots");
    rt.frame(0.4);
    for (initial, id, name) in [("B", "beta", "Beta"), ("A", "alpha", "Alpha")] {
        let [left, top, width, height] = rt
            .elements()
            .into_iter()
            .rfind(|e| e.text.as_deref() == Some(initial))
            .unwrap()
            .rect;
        let (x, y) = (left + width / 2., top + height / 2.);
        rt.pointer_move(x, y);
        rt.frame(0.);
        rt.frame(0.4);
        assert_eq!(rt.help_tooltip().map(|(text, _)| text), Some(name));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(0.3);
        assert!(
            rt.find("page-bots").is_some(),
            "stack click should open the bot"
        );
        assert_eq!(
            rect(&rt, "alpha")[1],
            rect(&rt, "beta")[1],
            "avatars must stay stacked"
        );
        let detail = rx
            .try_iter()
            .find(|r| r["params"]["id"] == "bots.get")
            .unwrap();
        assert_eq!(detail["params"]["input"]["bot"], id);
    }
}

#[test]
fn live_bots_lists_inspects_memory_sends_and_manages_bots() {
    let (mut rt, rx) = live_header();

    no_loading_text(&rt, "bots list read");

    let bot = json!({
        "id": "bot-radar",
        "name": "Radar",
        "avatar": {"color": "cyan"},
        "instructions": "Watch CI failures.",
        "modelSelection": {"instanceId": "scripted", "model": "scripted-model"},
        "accessMode": "auto-accept-edits",
        "machine": "ed25519:opaque-machine-key",
        "threadId": "t-radar",
        "memoryPath": "/mem/radar",
        "chainDepth": 0,
        "routines": ["auto-1"],
        "createdAt": 1,
        "updatedAt": 2
    });
    let mut second = bot.clone();
    second["id"] = json!("bot-checks");
    second["name"] = json!("Checks");
    second["machine"] = json!("ed25519:another-machine-key");
    list_bots(&mut rt, BOTS_STREAM, json!([bot, second]));
    rt.click("bot-radar");
    rt.frame(0.2);
    assert!(rt.find("page-bots").is_some());
    let subscription = rx
        .try_iter()
        .find(|f| f["method"] == "stream.subscribe")
        .unwrap();
    assert_eq!(subscription["params"]["input"]["threadId"], "t-radar");
    deliver(
        &mut rt,
        subscription["id"].as_str().unwrap(),
        json!({"kind":"snapshot","projection":{"thread":{"id":"t-radar"},"runs":[],"visibleTurnItems":[{"item":{"id":"u","type":"user_message","runId":"r","text":"<bot-instructions>\nWatch CI failures.\n</bot-instructions>\n\nWhat changed?"}}]}}),
    );
    let get = next_page_rpc(&rx, "bots.get");
    assert_eq!(get["params"]["input"], json!({"bot": "bot-radar"}));
    reply(
        &mut rt,
        &get,
        json!({"bot": bot, "index": "Tracks flaky suites.", "notes": ["ci-notes.md"]}),
    );

    assert!(
        !shows(&rt, "ed25519:opaque-machine-key"),
        "opaque machine identifier in the bot inspector"
    );
    let claims_connected = |rt: &Runtime<Window>| {
        let inspector = rect(rt, "bot-inspector");
        shows(rt, "Connected")
            || rt.elements().iter().any(|e| {
                !e.exiting
                    && e.role != "icon"
                    && e.fill.a > 0.
                    && e.rect[2] > 0.
                    && e.rect[2] <= 8.
                    && e.rect[3] <= 8.
                    && e.rect[0] >= inspector[0]
                    && e.rect[0] < inspector[0] + inspector[2]
            })
    };
    assert!(
        !claims_connected(&rt),
        "bot computer shown as connected before its machine is known"
    );
    let activity = next_page_rpc(&rx, "bots.activity");
    reply(
        &mut rt,
        &activity,
        json!({"botId": "bot-radar", "activities": []}),
    );
    let machine = next_page_rpc(&rx, "machines.status");
    reply(
        &mut rt,
        &machine,
        json!({"machine":"ed25519:opaque-machine-key","name":"Studio"}),
    );
    answer_routines(
        &mut rt,
        rx.try_iter(),
        json!([{"id":"auto-1","name":"Nightly check","enabled":true,"triggers":[]}]),
    );
    assert!(shows(&rt, "Studio"));
    assert!(shows(&rt, "Connected"));
    assert!(
        shows(&rt, "What changed?"),
        "machine instructions leaked into user text"
    );
    assert_eq!(rect(&rt, "bot-inspector")[2], 320.);
    assert_eq!(
        rect(&rt, "bot-inspector")[0] - rect(&rt, "page")[0] - rect(&rt, "page")[2],
        8.
    );
    assert!(shows(&rt, "Radar"));
    rt.set_viewport((820., 480.), 1.);
    rt.frame(0.3);
    assert!(rt.find("bot-inspector").is_some() && rt.find("sidebar-resize").is_none());
    rt.click("toggle");
    rt.frame(0.3);
    assert!(
        rt.find("bot-inspector").is_none() && rt.find("sidebar-resize").is_some(),
        "a narrow window has room for the sidebar or the panel, as with a thread"
    );
    rt.click("right-panel");
    rt.set_viewport((1440., 900.), 1.);
    rt.frame(0.3);
    assert!(rt.find("bot-inspector").is_some() && rt.find("sidebar-resize").is_some());
    let inspector_rect = rect(&rt, "bot-inspector");
    assert!(
        !rt.elements().iter().any(|e| {
            !e.exiting
                && e.text
                    .as_deref()
                    .is_some_and(|t| t.contains("scripted-model"))
                && e.rect[0] < inspector_rect[0]
        }),
        "the model belongs in the Computer card alone"
    );
    assert!(shows(&rt, "scripted-model"));

    rt.click("bot-memory");
    rt.frame(0.2);
    assert!(rt.find("modal-bot-memory").is_some());
    assert!(shows(&rt, "ci-notes.md"));
    let read_first = next_page_rpc(&rx, "bots.memoryRead");
    assert_eq!(
        read_first["params"]["input"],
        json!({"bot": "bot-radar", "path": "ci-notes.md"})
    );
    reply(
        &mut rt,
        &read_first,
        json!({"botId": "bot-radar", "notes": ["index.md", "ci-notes.md"], "path": "ci-notes.md", "content": "No flaky tests today."}),
    );
    assert!(shows(&rt, "No flaky tests today."));
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(rt.find("modal-bot-memory").is_none());

    rt.click("composer-bot-radar");
    rt.paste("Summarize CI");
    rt.frame(0.2);
    rt.click("send");
    rt.frame(0.2);
    let send = rx.try_recv().unwrap();
    assert_eq!(send["params"]["id"], "bots.send");
    assert_eq!(send["params"]["input"]["bot"], "bot-radar");
    assert_eq!(send["params"]["input"]["text"], "Summarize CI");
    assert!(send["params"]["input"]["messageId"].as_str().is_some());
    assert!(
        !element(&rt, "send-disabled").focusable,
        "bot-send must disable while send is in flight"
    );
    no_loading_text(&rt, "bots send in flight");
    rt.click("composer-bot-radar");
    rt.paste(" next");
    rt.frame(0.2);
    let draft = element(&rt, "composer-bot-radar").text.clone();
    rt.click("bot-checks");
    rt.frame(0.2);
    assert_ne!(
        element(&rt, "composer-bot-checks").text,
        draft,
        "another bot inherited the draft"
    );
    assert!(
        !claims_connected(&rt),
        "a bot on another machine shown as connected"
    );

    reply(
        &mut rt,
        &send,
        json!({"botId": "bot-radar", "threadId": "t-radar", "messageId": "sent:1", "runId": "run-1", "delivery": "started", "sequence": 1, "depth": 0}),
    );
    rt.click("bot-radar");
    rt.frame(0.2);
    assert_eq!(element(&rt, "composer-bot-radar").text, draft);
    let bubbles: Vec<_> = rt
        .elements()
        .into_iter()
        .filter_map(|e| e.key.filter(|key| key.starts_with("user-bubble-")))
        .collect();
    assert_eq!(
        bubbles,
        ["user-bubble-u", "user-bubble-user-pending"],
        "the bot view adds the sent message and invents nothing else"
    );
    assert!(shows(&rt, "Summarize CI"));
    rt.click("bot-options");
    rt.frame(0.2);

    rt.click("bot-delete");
    rt.frame(0.2);
    assert!(rt.find("bot-delete-confirm").is_some());
    rt.click("bot-delete-cancel");
    rt.frame(0.2);
    assert!(rt.find("bot-delete-confirm").is_none());

    rt.click("bot-options");
    rt.frame(0.2);
    rt.click("bot-open-thread");
    rt.frame(0.2);
    assert!(rt.find("page-bots").is_none());
    assert!(rt.find("composer-t-radar").is_some());
}

#[test]
fn a_message_to_a_bot_shows_with_its_work_at_once_and_lands_in_place() {
    let bot = |id: &str, thread: Value| {
        json!({"id":id,"name":id,"avatar":{"color":"cyan"},"accessMode":"approval-required",
            "modelSelection":{"instanceId":"scripted","model":"scripted-model"},"threadId":thread})
    };
    let (mut rt, rx) = live_header();
    list_bots(
        &mut rt,
        BOTS_STREAM,
        json!([bot("radar", json!("t-radar")), bot("fresh", Value::Null)]),
    );
    let bubbles = |rt: &Runtime<Window>| {
        rt.elements()
            .iter()
            .filter(|e| {
                !e.exiting
                    && e.text.as_deref() == Some("Summarize CI")
                    && !e
                        .key
                        .as_deref()
                        .is_some_and(|key| key.starts_with("composer-"))
            })
            .count()
    };
    let next = |method: &str| {
        rx.try_iter()
            .find(|f| f["method"] == method || f["params"]["id"] == method)
            .unwrap_or_else(|| panic!("missing {method}"))
    };
    let send = |rt: &mut Runtime<Window>, id: &str| {
        rt.click(&format!("composer-{id}"));
        if element(rt, &format!("composer-{id}")).text.as_deref() != Some("Summarize CI") {
            rt.paste("Summarize CI");
        }
        let warned = rt.find("send-warning").is_some();
        rt.click("send");
        rt.frame(1. / 60.);
        assert_eq!(bubbles(rt), 1, "{id}");
        assert!(rt.find("bot-working").is_some(), "{id}");
        let [status, composer] =
            ["bot-working", "composer"].map(|key| rt.presented(key).unwrap().0);
        assert!(
            warned || (status[1] + status[3] + 4. - composer[1]).abs() < 0.5,
            "{id}: the status left the composer: {status:?} {composer:?}"
        );
        assert!(shows(rt, "Starting scripted"), "{id}");
        next("bots.send")
    };
    let answer = |thread: &str| json!({"botId":"b","threadId":thread,"messageId":"sent:hashed","runId":"run","delivery":"started","sequence":1,"depth":0});
    let landed = json!({"id":"m","messageId":"sent:hashed","type":"user_message","runId":"run",
        "text":"<bot-instructions>\nWatch CI.\n</bot-instructions>\n\nSummarize CI"});
    let run = json!({"id":"run","ordinal":1,"status":"running","providerInstanceId":"scripted","userMessageId":"sent:hashed"});

    rt.click("radar");
    rt.frame(0.2);
    let stream = next("stream.subscribe")["id"].as_str().unwrap().to_owned();
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t-radar","modelSelection":{"instanceId":"scripted","model":"scripted-model"}},"runs":[],"visibleTurnItems":[]}}),
    );
    let refused = send(&mut rt, "radar");
    receive(
        &mut rt,
        Data::from_json(&json!({"id":refused["id"],"error":{"message":"Radar is paused."}})),
    );
    rt.frame(0.3);
    assert_eq!(bubbles(&rt), 0);
    assert!(rt.find("bot-working").is_none());
    assert!(shows(&rt, "Radar is paused"));
    let sent = send(&mut rt, "radar");
    let timer = element(&rt, "bot-working").target;
    reply(&mut rt, &sent, answer("t-radar"));
    for (kind, payload) in [("turn-item.updated", &landed), ("run.created", &run)] {
        assert_eq!(bubbles(&rt), 1, "before {kind}");
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":kind,"payload":payload}}),
        );
        assert_eq!(bubbles(&rt), 1, "after {kind}");
        assert_eq!(
            element(&rt, "bot-working").target[..2],
            timer[..2],
            "after {kind}"
        );
    }
    assert!(rt.find("user-bubble-m").is_some());
    assert!(shows(&rt, "Starting scripted"));
    rt.frame(0.5);
    let composer = rect(&rt, "composer");
    let status = rect(&rt, "bot-working");
    assert_eq!(status[1] + status[3] + 4., composer[1]);
    let bubble = rect(&rt, "user-bubble-m");
    assert_eq!(bubble[0] + bubble[2], composer[0] + composer[2]);
    assert!(rt.find("working-indicator").is_none());
    for (kind, payload) in [
        (
            "provider-session.attached",
            json!({"id":"s","providerInstanceId":"scripted","status":"ready"}),
        ),
        (
            "turn-item.updated",
            json!({"id":"think","type":"reasoning","runId":"run","status":"running","text":"Private thought"}),
        ),
        (
            "turn-item.updated",
            json!({"id":"tool","type":"command_execution","runId":"run","status":"running","input":"git status"}),
        ),
    ] {
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":kind,"payload":payload}}),
        );
        for hidden in ["Starting scripted", "Private thought", "git status"] {
            assert!(!shows(&rt, hidden), "{hidden} after {kind}");
        }
        assert!(shows(&rt, "Thinking"));
    }
    for streaming in [true, false] {
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
                "id":"a","type":"assistant_message","runId":"run","streaming":streaming,"text":"Two failures"}}}),
        );
        assert!(
            rt.find("bot-working").is_none(),
            "back after the answer, streaming: {streaming}"
        );
        assert_eq!(rect(&rt, "bot-bubble-a-0")[0], composer[0]);
    }
    let mut change = |kind: &str, payload: Value| {
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":kind,"payload":payload}}),
        );
        rt.find("bot-working").is_some()
    };
    assert!(
        change(
            "turn-item.updated",
            json!({"id":"more","type":"command_execution","runId":"run","status":"running","input":"git log"}),
        ),
        "hidden while the bot works on after a message"
    );
    assert!(!change(
        "turn-item.updated",
        json!({"id":"b","type":"assistant_message","runId":"run","text":"Both are old"}),
    ));
    assert!(!change(
        "run.updated",
        json!({"id":"run","ordinal":1,"status":"completed","providerInstanceId":"scripted"}),
    ));
    rt.click("composer-radar");
    rt.paste("And now?");
    rt.click("send");
    rt.frame(1. / 60.);
    assert!(
        rt.find("bot-working").is_some(),
        "hidden after a new message"
    );
    next("bots.send");

    rt.click("fresh");
    rt.frame(0.2);
    assert_eq!(bubbles(&rt), 0, "another bot shows the message");
    let sent = send(&mut rt, "fresh");
    reply(&mut rt, &sent, answer("t-fresh"));
    rt.frame(0.2);
    assert_eq!(bubbles(&rt), 1, "while its new thread loads");
    assert!(rt.find("bot-working").is_some());
    let stream = next("stream.subscribe")["id"].as_str().unwrap().to_owned();
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t-fresh"},"runs":[run],"visibleTurnItems":[{"item":landed}]}}),
    );
    assert_eq!(bubbles(&rt), 1);
    assert!(rt.find("user-bubble-m").is_some() && rt.find("bot-working").is_some());
}

include!("settings.rs");
include!("shortcuts.rs");
include!("mcp_servers.rs");

#[test]
fn live_handoff_inspects_targets_moves_cancels_and_never_replays_on_disconnect() {
    let (mut rt, rx) = live_header();

    header_action(&mut rt, "options-handoff");
    menu_check(&rx, "t");
    rt.frame(0.2);
    assert!(rt.find("page-handoff").is_some());
    let [x, y, _, h] = rect(&rt, "thread-options");
    let [left, top, w, _] = rect(&rt, "page-handoff");
    assert_eq!([left, top, w], [x - 15., y + h + 6., 320.]);
    let opts = next_page_rpc(&rx, "threads.handoffOptions");
    assert_eq!(opts["params"]["input"], json!({"threadId": "t"}));
    no_loading_text(&rt, "handoff initial read");

    reply(
        &mut rt,
        &opts,
        json!({
            "options": [
                {
                    "machine": "bot-box",
                    "label": "bot-box",
                    "level": "full-access",
                    "usable": true,
                    "targets": [],
                    "sends": "Sends conversation and uncommitted changes.",
                    "stays": "Local copy becomes read-only."
                },
                {
                    "machine": "laptop",
                    "label": "laptop",
                    "level": "auto-accept-edits",
                    "usable": false,
                    "reason": "laptop has no checkout of Project.",
                    "targets": [],
                    "sends": "",
                    "stays": ""
                }
            ]
        }),
    );

    assert!(shows(&rt, "bot-box"));
    assert!(shows(&rt, "laptop has no checkout of Project."));
    assert!(shows(&rt, "Sends conversation and uncommitted changes."));
    assert!(
        !element(&rt, "handoff-machine-laptop").focusable,
        "unusable machine must be disabled"
    );

    rt.click("handoff-machine-bot-box");
    rt.frame(0.2);
    let check_targets = next_page_rpc(&rx, "threads.handoffOptions");
    assert_eq!(
        check_targets["params"]["input"],
        json!({"threadId": "t", "machine": "bot-box"})
    );
    reply(
        &mut rt,
        &check_targets,
        json!({
            "options": [{
                "machine": "bot-box",
                "label": "bot-box",
                "level": "full-access",
                "usable": true,
                "targets": [
                    {"projectId": "remote-p1", "folder": "/srv/project", "title": "Project"}
                ],
                "sends": "Sends conversation and uncommitted changes.",
                "stays": "Local copy becomes read-only."
            }]
        }),
    );

    rt.click("handoff-move");
    rt.frame(0.2);
    let move_call = next_page_rpc(&rx, "threads.handoff");
    assert_eq!(
        move_call["params"]["input"],
        json!({"threadId": "t", "machine": "bot-box", "project": "remote-p1"})
    );
    assert!(
        !element(&rt, "handoff-move").focusable,
        "handoff-move must disable while move is in flight"
    );
    no_loading_text(&rt, "handoff move in flight");

    reply(
        &mut rt,
        &move_call,
        json!({
            "handoff": {"state": "moving", "machine": "bot-box"},
            "done": false,
            "next": "Move continues in the background.",
            "sends": "Sends conversation and uncommitted changes."
        }),
    );
    assert!(shows(&rt, "Move continues in the background."));
    assert!(rt.find("handoff-cancel-move").is_some());

    rt.click("handoff-cancel-move");
    rt.frame(0.2);
    let cancel_call = next_page_rpc(&rx, "threads.handoffCancel");
    assert_eq!(cancel_call["params"]["input"], json!({"threadId": "t"}));

    offline(&mut rt);
    assert!(shows(
        &rt,
        "Connection lost. Check the thread before trying again."
    ));
    connect(&mut rt, &rx);
    assert!(
        rx.try_recv().is_err(),
        "disconnect/reconnect must never replay an interrupted handoff cancel"
    );
}

#[test]
fn sidebar_icons_share_a_line_down_each_side() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let (updates, _) = follow_updates(&mut rt, &rx);
    deliver(
        &mut rt,
        &updates,
        json!({"phase":"idle","track":"stable","available":{"version":"0.2.0","tag":"v0.2.0","commit":"a24f01efa215"}}),
    );
    let center = |[x, _, w, _]: [f32; 4]| x + w / 2.;
    let row = rect(&rt, "Inbox");
    let (icon, title) = icon_and_title(&rt.elements(), &element(&rt, "Inbox"));
    let half_slot = 11.;
    assert_eq!(center(rect(&rt, "toggle")), icon);
    assert_eq!(
        title - icon - half_slot,
        icon - half_slot - row[0],
        "the gap after a row's icon must match the row's left padding"
    );
    assert_eq!(rect(&rt, "spaces")[0], row[0]);
    assert_eq!(center(rect(&rt, "update")), center(rect(&rt, "new-thread")));
    workspace_action(&mut rt, "by-project");
    rt.frame(0.2);
    let compose = rect(&rt, "new-thread");
    let bots_plus = rect(&rt, "bot-new");
    let projects_plus = rect(&rt, "add-project");
    assert_eq!(bots_plus[2..], [22., 22.]);
    assert_eq!(projects_plus[2..], [22., 22.]);
    let compose_cx = compose[0] + compose[2] / 2.;
    assert_eq!(
        bots_plus[0] + bots_plus[2] / 2.,
        compose_cx,
        "Bots + must center-align with New thread"
    );
    assert_eq!(
        projects_plus[0] + projects_plus[2] / 2.,
        compose_cx,
        "Projects + must center-align with New thread"
    );
}

#[test]
fn new_bot_cards_keep_their_edges_inside_the_scroll_clip() {
    let (mut rt, rx) = live_header();
    rt.click("bot-new");
    rt.frame(0.2);
    let providers = next_page_rpc(&rx, "threads.providers");
    reply(&mut rt, &providers, setup_catalog());
    for tab in ["general", "instructions", "memory"] {
        rt.click(&format!("new-bot-nav-{tab}"));
        rt.frame(0.3);
        let [x, y, w, h] = rect(&rt, "new-bot-scroll");
        rt.wheel(x + w / 2., y + h / 2., -6000.);
        rt.frame(0.5);
        let [bx, by, bw, bh] = rect(&rt, &format!("new-bot-body-{tab}"));
        assert!(
            bx >= x + 1. && bx + bw <= x + w - 1. && by + bh <= y + h - 1.,
            "{tab}: the scroll clip {:?} cuts the cards' edges in {:?}",
            [x, y, w, h],
            [bx, by, bw, bh]
        );
    }
}

#[test]
fn new_bot_modal_creates_bot_without_leaving_the_current_view() {
    let (mut rt, rx) = live_header();
    rt.click("bot-new");
    rt.frame(0.2);
    assert!(
        rt.find("modal-new-bot").is_some(),
        "New bot must open as a floating modal"
    );
    assert!(
        rt.find("page-bots").is_none(),
        "Opening New bot must not navigate away to a new page"
    );
    let providers = next_page_rpc(&rx, "threads.providers");
    reply(&mut rt, &providers, setup_catalog());
    rt.click("bot-create-character-sprout");
    rt.frame(0.2);
    rt.click("bot-create-style-soft-matte");
    rt.frame(0.2);
    rt.click("bot-create-color-green");
    rt.frame(0.2);
    rt.click("bot-create-name");
    rt.paste("Reviewer");
    rt.frame(0.2);
    rt.click("bot-create-model");
    rt.frame(0.2);
    rt.click("model-large");
    rt.frame(0.2);
    rt.click("effort");
    rt.frame(0.2);
    rt.click("effort-high");
    rt.frame(0.2);
    press(&mut rt, rune::Key::Escape);
    assert!(
        rt.find("modal-new-bot").is_some(),
        "Escape should close the model dropdown without dismissing the New bot modal"
    );
    rt.click("bot-create-access");
    rt.frame(0.2);
    rt.click("bot-create-access-auto");
    rt.frame(0.2);
    rt.click("new-bot-nav-instructions");
    rt.frame(0.2);
    rt.click("bot-create-instructions");
    rt.paste("Review open PRs daily.");
    rt.frame(0.2);
    rt.click("new-bot-nav-memory");
    rt.frame(0.2);
    rt.click("bot-create-daily-memory");
    rt.frame(0.2);
    rt.click("bot-create-submit");
    rt.frame(0.2);
    let create = next_page_rpc(&rx, "bots.create");
    let input = &create["params"]["input"];
    assert_eq!(input["name"], "Reviewer");
    assert_eq!(
        input["avatar"],
        json!({"color":"green","face":{"style":"soft-matte","character":"sprout"}})
    );
    assert_eq!(input["instructions"], "Review open PRs daily.");
    assert_eq!(input["accessMode"], "auto");
    assert_eq!(input["dailyMemory"], true);
    assert_eq!(input["dailyMemoryTime"], "03:00");
    assert_eq!(input["modelSelection"]["instanceId"], "codex");
    assert_eq!(input["modelSelection"]["model"], "large");
    assert!(
        input["modelSelection"]["options"]
            .as_array()
            .unwrap()
            .contains(&json!({"id":"effort","value":"high"}))
    );
    reply(
        &mut rt,
        &create,
        json!({"bot": {
            "id": "bot-reviewer",
            "name": "Reviewer",
            "avatar": input["avatar"],
            "instructions": "Review open PRs daily.",
            "modelSelection": input["modelSelection"],
            "accessMode": "auto",
            "machine": "local",
            "threadId": null,
            "memoryPath": "/tmp/bot-reviewer",
            "chainDepth": 0,
            "routines": [],
            "createdAt": 1,
            "updatedAt": 1
        }}),
    );
    assert!(
        rt.find("modal-new-bot").is_none(),
        "Modal must close after bot creation"
    );
    assert!(
        rt.find("page-bots").is_some(),
        "Creating a bot should open the new bot view"
    );
    let get = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "bots.get")
        .expect("expected bots.get after creation");
    assert_eq!(get["params"]["input"], json!({"bot": "bot-reviewer"}));

    rt.click("bot-new");
    rt.frame(0.2);
    rt.click("bot-create-style-dither");
    rt.frame(0.2);
    rt.click("bot-create-cancel");
    rt.frame(0.3);
    rt.click("bot-new");
    rt.frame(0.2);
    rt.click("bot-create-name");
    rt.paste("Scout");
    rt.frame(0.2);
    rt.click("bot-create-submit");
    rt.frame(0.2);
    let next = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "bots.create")
        .expect("expected a second bots.create after cancelling");
    assert_eq!(
        next["params"]["input"]["avatar"]["face"]["style"],
        "soft-matte"
    );
}

#[test]
fn bot_inspector_settings_routines_memory_and_chat_bubbles_work_end_to_end() {
    let (mut rt, rx) = live_header();
    let bot = json!({
        "id": "bot-chief",
        "name": "Chief of Staff",
        "avatar": {"color": "green"},
        "instructions": "Keep dependencies current.",
        "modelSelection": {"instanceId": "codex", "model": "mini"},
        "accessMode": "auto-accept-edits",
        "machine": "local",
        "threadId": "t-chief",
        "memoryPath": "/tmp/chief/memory",
        "chainDepth": 0,
        "routines": ["auto-1"],
        "createdAt": 1,
        "updatedAt": 1
    });
    list_bots(&mut rt, BOTS_STREAM, json!([bot]));
    rt.click("bot-chief");
    rt.frame(0.2);

    // Deliver bot chat with assistant reply, ordinary tool call (must stay hidden),
    // bots.startThread (must render thread card), and bots.send (must render peer note).
    let subscription = rx
        .try_iter()
        .find(|f| f["method"] == "stream.subscribe")
        .unwrap();
    deliver(
        &mut rt,
        subscription["id"].as_str().unwrap(),
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": {"id": "t-chief"},
                "runs": [{"id": "r1", "status": "completed"}],
                "visibleTurnItems": [
                    {"item": {"id": "u1", "type": "user_message", "runId": "r1", "text": "<bot-instructions>\nKeep dependencies current.\n</bot-instructions>\n\nCheck repos"}},
                    {"item": {"id": "c1", "type": "command_execution", "runId": "r1", "command": "secret-shell-cmd", "status": "completed", "exitCode": 0}},
                    {"item": {"id": "m1", "type": "mcp_tool_call", "runId": "r1", "toolName": "unblock_bots_send", "status": "completed", "input": {"bot": "Shipwright", "text": "watch #212"}}},
                    {"item": {"id": "m2", "type": "mcp_tool_call", "runId": "r1", "toolName": "unblock_bots_startThread", "status": "completed", "input": {"title": "Effect 4 upgrade"}, "output": {"threadId": "t-upgrade"}}},
                    {"item": {"id": "a1", "type": "assistant_message", "runId": "r1", "phase": "final_answer", "text": "Morning! Opened upgrade thread."}}
                ]
            }
        }),
    );

    let get = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "bots.get")
        .expect("expected bots.get");
    reply(
        &mut rt,
        &get,
        json!({"bot": bot, "index": "Tracks repos.", "notes": ["deps.md"]}),
    );
    let sweep = json!({
        "id": "auto-1",
        "name": "Dependency sweep",
        "machine": "studio",
        "enabled": true,
        "missedGraceMinutes": 360,
        "action": {"kind": "command", "command": "bots.send", "input": {"bot": "bot-chief", "text": "Sweep deps"}},
        "triggers": [{"id": "tr-1", "kind": "schedule", "timeOfDay": "08:00", "weekdays": [1]}]
    });
    let routines = answer_routines(&mut rt, rx.try_iter(), json!([sweep]));
    for _ in rx.try_iter() {}

    // Chat bubbles + artifacts check
    assert!(shows(&rt, "Morning! Opened upgrade thread."));
    assert!(
        rt.find("bot-bubble-a1-0").is_some(),
        "Bot assistant messages must render inside a bot bubble"
    );
    for (bubble, footer) in [
        ("user-bubble-u1", "user-footer-u1"),
        ("bot-bubble-a1-0", "assistant-footer-a1"),
    ] {
        let [_, y, _, height] = rect(&rt, bubble);
        let top = rect(&rt, footer)[1];
        assert!(
            top >= y + height && top <= y + height + 8.,
            "{footer} at {top} must sit just under {bubble}, which ends at {}",
            y + height
        );
    }
    assert!(
        !shows(&rt, "secret-shell-cmd") && !shows(&rt, "tool call"),
        "Bot chat must hide ordinary coding tool calls"
    );
    assert!(
        rt.find("bot-note-m1").is_some(),
        "bots.send should render a peer-bot note"
    );
    assert!(
        rt.find("bot-thread-t-upgrade").is_some(),
        "bots.startThread should render a clickable thread card"
    );

    // A running bots.startThread card must update to the clickable thread card once it completes.
    deliver(
        &mut rt,
        subscription["id"].as_str().unwrap(),
        json!({
            "kind": "event",
            "event": {
                "type": "turn-item.updated",
                "payload": {
                    "id": "m3",
                    "type": "mcp_tool_call",
                    "runId": "r2",
                    "toolName": "unblock_bots_startThread",
                    "status": "running",
                    "input": {"title": "Follow-up thread"}
                }
            }
        }),
    );
    assert!(rt.find("bot-thread-m3").is_some());
    deliver(
        &mut rt,
        subscription["id"].as_str().unwrap(),
        json!({
            "kind": "event",
            "event": {
                "type": "turn-item.updated",
                "payload": {
                    "id": "m3",
                    "type": "mcp_tool_call",
                    "runId": "r2",
                    "toolName": "unblock_bots_startThread",
                    "status": "completed",
                    "input": {"title": "Follow-up thread"},
                    "output": {"threadId": "t-followup"}
                }
            }
        }),
    );
    assert!(
        rt.find("bot-thread-t-followup").is_some(),
        "completing bots.startThread must invalidate the cached tool row and render the clickable thread card"
    );

    // Inspector routines: toggle + add + run
    assert!(shows(&rt, "Dependency sweep"));
    assert!(shows(&rt, "Mondays at 8:00"));
    rt.click("bot-routine-toggle-auto-1");
    rt.frame(0.2);
    let toggle = next_page_rpc(&rx, "automations.setEnabled");
    assert_eq!(
        toggle["params"]["input"],
        json!({"automationId": "auto-1", "enabled": false})
    );
    let mut sweep = sweep;
    sweep["enabled"] = false.into();
    reply(&mut rt, &toggle, json!({"automation": sweep}));
    deliver(
        &mut rt,
        &routines,
        json!({"_tag": "Put", "document": sweep}),
    );

    // Add routine via Routine modal
    rt.click("bot-routine-add");
    rt.frame(0.2);
    let triggers_1 = next_page_rpc(&rx, "automations.triggers");
    reply(&mut rt, &triggers_1, json!({"kinds": []}));
    rt.frame(0.2);
    assert!(rt.find("modal-bot-routine").is_some());
    rt.click("routine-name-1");
    rt.paste("Nightly check");
    rt.click("routine-prompt-1");
    rt.paste("Check CI status");
    rt.frame(0.2);
    rt.click("routine-submit");
    rt.frame(0.2);
    let add_routine = next_page_rpc(&rx, "bots.addRoutine");
    assert_eq!(add_routine["params"]["input"]["bot"], "bot-chief");
    assert_eq!(add_routine["params"]["input"]["name"], "Nightly check");
    assert_eq!(add_routine["params"]["input"]["prompt"], "Check CI status");
    assert_eq!(add_routine["params"]["input"]["missedGraceMinutes"], 360);
    reply(
        &mut rt,
        &add_routine,
        json!({"botId": "bot-chief", "automationId": "auto-2", "routines": ["auto-1", "auto-2"]}),
    );
    for req in rx.try_iter() {
        if req["params"]["id"] == "bots.get" {
            reply(
                &mut rt,
                &req,
                json!({"bot": bot, "index": "Tracks repos.", "notes": ["index.md", "deps.md"]}),
            );
        }
    }

    // Open existing routine in Routine modal (Settings + Runs + Delete button in footer)
    rt.click("bot-routine-auto-1");
    rt.frame(0.2);
    let triggers_2 = next_page_rpc(&rx, "automations.triggers");
    reply(&mut rt, &triggers_2, json!({"kinds": []}));
    let scheduling = next_page_rpc(&rx, "automations.scheduling");
    let enabled = element(&rt, "routine-enabled").path;
    reply(
        &mut rt,
        &scheduling,
        json!({"machine":"studio","name":"Studio","local":false,"synced":true,"targets":[]}),
    );
    rt.frame(0.2);
    assert!(rt.find("modal-bot-routine").is_some());
    assert!(rt.find("routine-delete").is_some());
    assert!(shows(&rt, "Scheduled by Studio"));
    assert_eq!(element(&rt, "routine-enabled").path, enabled);
    assert!(!element(&rt, "routine-run-now").focusable);
    assert!(rt.find("routine-move").is_some());
    let runs_req = next_page_rpc(&rx, "automations.runs");
    rt.click("routine-tab-runs");
    rt.frame(0.2);
    assert_eq!(runs_req["params"]["input"]["automationId"], "auto-1");
    reply(
        &mut rt,
        &runs_req,
        json!({"runs": [{"id": "run-1", "automationId": "auto-1", "triggerId": "tr-1", "triggerKind": "schedule", "status": "succeeded", "createdAt": 1700000000000_i64, "scheduledFor": null, "startedAt": 1700000000000_i64, "finishedAt": 1700000045000_i64, "threadId": null, "error": null, "eventKey": null, "depth": 0}]}),
    );
    assert!(shows(&rt, "Passed"));

    // A run that fails while the modal is open shows without reopening it.
    sweep["lastRun"] = json!({"id": "run-2", "status": "failed", "createdAt": 1700000100000_i64});
    deliver(
        &mut rt,
        &routines,
        json!({"_tag": "Put", "document": sweep}),
    );
    let runs_again = next_page_rpc(&rx, "automations.runs");
    reply(
        &mut rt,
        &runs_again,
        json!({"runs": [{"id": "run-2", "automationId": "auto-1", "triggerId": "tr-1", "triggerKind": "schedule", "status": "failed", "createdAt": 1700000100000_i64, "startedAt": 1700000100000_i64, "finishedAt": 1700000101000_i64, "threadId": null, "error": "Chief of Staff is not available.", "eventKey": null, "depth": 0}]}),
    );
    assert!(shows(&rt, "Chief of Staff is not available."));
    rt.click("routine-tab-settings");
    rt.frame(0.2);
    rt.click("routine-submit");
    rt.frame(0.2);
    let refused = next_page_rpc(&rx, "automations.update");
    fail_page_rpc(&mut rt, &refused, "This caller has read-only.");
    assert!(shows(&rt, "This caller has read-only."));
    rt.click("routine-tab-runs");
    rt.frame(0.2);
    rt.click("routine-done");
    rt.frame(0.2);
    assert!(rt.find("modal-bot-routine").is_none());

    // Inline instructions save
    rt.click("bot-inspector-instructions");
    rt.paste(" Never merge.");
    rt.frame(0.2);
    rt.click("bot-instructions-save");
    rt.frame(0.2);
    let upd = next_page_rpc(&rx, "bots.update");
    assert_eq!(upd["params"]["input"]["bot"], "bot-chief");
    assert!(
        upd["params"]["input"]["instructions"]
            .as_str()
            .unwrap()
            .contains("Never merge.")
    );
    reply(&mut rt, &upd, json!({"bot": bot}));

    rt.click("bot-inspector-identity");
    rt.frame(0.2);
    assert!(rt.find("bot-identity-dialog").is_some());
    rt.click("bot-identity-style-soft-matte");
    rt.frame(0.2);
    rt.click("bot-identity-character-bun");
    rt.frame(0.2);
    rt.click("bot-identity-color-purple");
    rt.frame(0.2);
    rt.click("bot-identity-save");
    rt.frame(0.2);
    let save_id = next_page_rpc(&rx, "bots.update");
    assert_eq!(save_id["params"]["input"]["bot"], "bot-chief");
    assert_eq!(
        save_id["params"]["input"]["avatar"],
        json!({"color":"purple","face":{"style":"soft-matte","character":"bun"}})
    );
    reply(&mut rt, &save_id, json!({"bot": bot}));
    assert!(rt.find("bot-identity-dialog").is_none());

    // Inline Computer permissions popover
    rt.click("bot-inspector-permissions");
    rt.frame(0.2);
    assert!(rt.find("bot-permissions-menu").is_some());
    rt.click("bot-perm-full-access");
    rt.frame(0.2);
    let save_perm = next_page_rpc(&rx, "bots.update");
    assert_eq!(save_perm["params"]["input"]["bot"], "bot-chief");
    assert_eq!(save_perm["params"]["input"]["accessMode"], "full-access");
    reply(&mut rt, &save_perm, json!({"bot": bot}));

    rt.click("bot-memory");
    rt.frame(0.2);
    assert!(rt.find("modal-bot-memory").is_some());
    assert!(
        rt.find("bot-memory-delete").is_none(),
        "index.md must not show a Delete button"
    );
    let footer_button = rect(&rt, "bot-memory-consolidate");
    rt.click("bot-memory-consolidate");
    rt.frame(0.2);
    let cons = next_page_rpc(&rx, "bots.consolidate");
    assert_eq!(
        cons["params"]["input"],
        json!({"bot": "bot-chief", "force": true})
    );
    reply(
        &mut rt,
        &cons,
        json!({"botId": "bot-chief", "consolidated": true, "reason": null, "messageCount": 3, "threadId": "t-chief", "runId": "r2"}),
    );
    assert_local_feedback(&rt, "bot-memory-toast", "Review started for 3 messages.");
    let [x, y, width, _] = rect(&rt, "bot-memory-toast");
    assert_eq!([spec().size.0 - x - width, y], [12., 61.]);
    assert_eq!(
        rect(&rt, "bot-memory-consolidate"),
        footer_button,
        "the consolidation status must not push the button toward the modal edge"
    );
    let refresh_after_cons = next_page_rpc(&rx, "bots.get");
    reply(
        &mut rt,
        &refresh_after_cons,
        json!({"bot": bot, "index": "Tracks repos.", "notes": ["index.md", "deps.md"]}),
    );
    for req in rx.try_iter() {
        if req["params"]["id"] == "bots.activity" {
            reply(
                &mut rt,
                &req,
                json!({"botId": "bot-chief", "activities": []}),
            );
        }
    }
    rt.click("bot-memory-toast-dismiss");
    rt.frame(0.2);
    assert!(rt.find("bot-memory-toast").is_none());
    assert!(rt.find("modal-bot-memory").is_some());
    rt.click("bot-memory-note-1");
    rt.frame(0.2);
    let read_note = next_page_rpc(&rx, "bots.memoryRead");
    assert_eq!(read_note["params"]["input"]["path"], "deps.md");
    reply(
        &mut rt,
        &read_note,
        json!({"botId": "bot-chief", "notes": ["index.md", "deps.md"], "path": "deps.md", "content": "# Deps"}),
    );
    assert!(
        rt.find("bot-memory-delete").is_some(),
        "non-index notes must show Delete button in footer"
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(rt.find("modal-bot-memory").is_none());

    // Header menu has no duplicate Bot settings entry
    rt.click("bot-options");
    rt.frame(0.2);
    assert!(rt.find("bot-settings").is_none());
    assert!(rt.find("bot-delete").is_some());
}

#[test]
fn bot_mentions_pair_chat_and_event_topic_routine_work_end_to_end() {
    let (mut rt, rx) = live_header();
    // Seed a coding thread so @thread autocomplete has a thread target
    deliver(
        &mut rt,
        "threads-sidebar",
        json!({
            "kind": "snapshot",
            "projects": [{"id": "p-vorea", "title": "vorea", "workspaceRoot": "/tmp/vorea"}],
            "rows": [{
                "threadId": "t-checkout",
                "projectId": "p-vorea",
                "title": "Fix checkout crash on resume",
                "updatedAt": 100
            }]
        }),
    );
    rt.frame(0.1);

    let chief = json!({
        "id": "bot-chief",
        "name": "Chief of Staff",
        "avatar": {"color": "green"},
        "instructions": "Coordinate fixes.",
        "modelSelection": {"instanceId": "codex", "model": "mini"},
        "accessMode": "auto-accept-edits",
        "machine": "local",
        "threadId": "t-chief",
        "memoryPath": "/tmp/chief/memory",
        "chainDepth": 0,
        "routines": ["auto-ev"],
        "createdAt": 1,
        "updatedAt": 1
    });
    let shipwright = json!({
        "id": "bot-ship",
        "name": "Shipwright",
        "avatar": {"color": "blue"},
        "instructions": "Open PRs.",
        "modelSelection": {"instanceId": "codex", "model": "mini"},
        "accessMode": "auto-accept-edits",
        "machine": "local",
        "threadId": "t-ship",
        "memoryPath": "/tmp/ship/memory",
        "chainDepth": 0,
        "routines": [],
        "createdAt": 2,
        "updatedAt": 2
    });
    list_bots(&mut rt, BOTS_STREAM, json!([chief, shipwright]));
    rt.click("bot-chief");
    rt.frame(0.2);

    // Reply to bots.get, bots.activity, the routines and threads.thread snapshot
    let mut thread_sub = None;
    let mut routine_calls = Vec::new();
    for req in rx.try_iter() {
        if req["method"] == "stream.subscribe" && req["params"]["id"] == "threads.thread" {
            thread_sub = req["id"].as_str().map(str::to_string);
        } else if req["params"]["id"] == "bots.get" {
            reply(
                &mut rt,
                &req,
                json!({"bot": chief, "index": "Tracks repos.", "notes": ["index.md"]}),
            );
        } else if req["params"]["id"] == "bots.activity" {
            reply(
                &mut rt,
                &req,
                json!({
                    "botId": "bot-chief",
                    "activities": [
                        {
                            "id": "act-1",
                            "botId": "bot-chief",
                            "kind": "message_from",
                            "peerBotId": "bot-ship",
                            "peerBotName": "Shipwright",
                            "peerAvatar": {"color": "blue"},
                            "pairKey": "bot-chief:bot-ship",
                            "createdAt": 1734180240000_i64
                        },
                        {
                            "id": "act-2",
                            "botId": "bot-chief",
                            "kind": "routine_created",
                            "routineId": "auto-ev",
                            "routineName": "Triage CI failures",
                            "createdAt": 1734180300000_i64
                        }
                    ]
                }),
            );
        } else {
            routine_calls.push(req);
        }
    }
    answer_routines(
        &mut rt,
        routine_calls,
        json!([{
            "id": "auto-ev",
            "name": "Triage CI failures",
            "enabled": true,
            "triggers": [{"id": "tr-ev", "kind": "events.topic", "topic": "ci.failed", "match": {"repo": "donnes/monodrive"}}]
        }]),
    );
    if let Some(sub_id) = &thread_sub {
        deliver(
            &mut rt,
            sub_id,
            json!({
                "kind": "snapshot",
                "projection": {
                    "thread": {"id": "t-chief"},
                    "runs": [{"id": "r1", "status": "completed"}],
                    "visibleTurnItems": [
                        {
                            "item": {
                                "id": "u1",
                                "type": "user_message",
                                "runId": "r1",
                                "text": "<bot-mentions>[{\"kind\":\"thread\",\"threadId\":\"t-checkout\",\"title\":\"Fix checkout crash on resume\"},{\"kind\":\"bot\",\"id\":\"bot-ship\",\"name\":\"Shipwright\",\"color\":\"blue\"}]</bot-mentions>\n\nCheck what broke CI here."
                            }
                        }
                    ]
                }
            }),
        );
    }
    rt.frame(0.2);

    // 1. Centered activity lines and inline mentions in user bubble render cleanly
    assert!(
        rt.find("bot-activity-btn-act-1").is_some(),
        "expected Message from Shipwright activity row"
    );
    assert!(
        rt.find("bot-activity-btn-act-2").is_some(),
        "expected Created routine activity row"
    );
    assert!(
        rt.find("mention-thread-0").is_some(),
        "expected inline thread mention in bubble"
    );
    assert!(
        rt.find("mention-bot-1").is_some(),
        "expected inline bot mention in bubble"
    );
    assert!(shows(&rt, "Check what broke CI here."));
    assert!(
        !shows(&rt, "<bot-mentions>"),
        "raw metadata tag must be stripped"
    );

    // 2. "+" starts a mention at the caret, whose menu lists bots and routines before threads.
    rt.click("composer-bot-chief");
    rt.paste("Look with");
    rt.click("composer-add");
    rt.frame(0.2);
    rt.click("composer-mention");
    rt.frame(0.2);
    assert_eq!(
        element(&rt, "composer-bot-chief").text.as_deref(),
        Some("Look with @")
    );
    let named: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| {
            e.key
                .as_deref()
                .is_some_and(|key| key.starts_with("reference-"))
        })
        .filter_map(|e| e.label)
        .collect();
    assert_eq!(named[0], "Shipwright");
    assert!(named[1].starts_with("Triage CI failures"), "{named:?}");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    rt.paste("please");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let sent = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "bots.send")
        .expect("expected bots.send with mentions");
    assert_eq!(sent["params"]["input"]["bot"], "bot-chief");
    assert_eq!(
        sent["params"]["input"]["text"],
        "Look with [Shipwright](unblock://bot/bot-ship) please"
    );
    assert_eq!(
        sent["params"]["input"]["mentions"],
        json!([{"kind": "bot", "id": "bot-ship", "name": "Shipwright"}])
    );
    reply(
        &mut rt,
        &sent,
        json!({"botId": "bot-chief", "threadId": "t-chief", "messageId": "sent:2", "runId": "r2", "delivery": "started", "sequence": 2, "depth": 0}),
    );

    let stream = thread_sub.expect("the bot's thread is open");
    let running = json!({"id": "r2", "status": "running", "providerInstanceId": "before"});
    deliver(
        &mut rt,
        &stream,
        json!({"kind": "event", "event": {"type": "run.updated", "payload": running}}),
    );
    rt.frame(0.2);
    rt.click("composer-bot-chief");
    rt.paste("Then tidy up");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let waiting = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "bots.send")
        .expect("a message for the bot's new agent");
    assert_eq!(
        waiting["params"]["input"]["mode"], "queue",
        "it must not restart the run of the agent before"
    );
    reply(
        &mut rt,
        &waiting,
        json!({"botId": "bot-chief", "threadId": "t-chief", "messageId": "sent:3", "runId": "r3", "delivery": "queued", "sequence": 3, "depth": 0}),
    );

    // 3. Click 'Message from Shipwright' -> opens Bot ↔ Bot pair chat view!
    rt.click("bot-activity-btn-act-1");
    rt.frame(0.2);
    assert!(
        rt.find("pair-header-pill").is_some(),
        "expected Bot <-> Bot header pill"
    );
    let pair_req = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "bots.pairMessages")
        .expect("expected bots.pairMessages");
    assert_eq!(pair_req["params"]["input"]["botA"], "bot-chief");
    assert_eq!(pair_req["params"]["input"]["botB"], "bot-ship");
    reply(
        &mut rt,
        &pair_req,
        json!({
            "pairKey": "bot-chief:bot-ship",
            "botA": {"id": "bot-chief", "name": "Chief of Staff", "avatar": {"color": "green"}},
            "botB": {"id": "bot-ship", "name": "Shipwright", "avatar": {"color": "blue"}},
            "messages": [{
                "id": "pm-1",
                "pairKey": "bot-chief:bot-ship",
                "fromBotId": "bot-ship",
                "fromBotName": "Shipwright",
                "fromAvatar": {"color": "blue"},
                "toBotId": "bot-chief",
                "toBotName": "Chief of Staff",
                "text": "CI failed on donnes/monodrive twice this morning.",
                "createdAt": 1734180240000_i64
            }]
        }),
    );
    assert!(shows(
        &rt,
        "CI failed on donnes/monodrive twice this morning."
    ));
    rt.click("pair-close-chat");
    rt.frame(0.2);
    assert!(
        rt.find("pair-header-pill").is_none(),
        "Close chat must return to bot DM"
    );

    // 4. Add an Event topic routine via Routine modal
    rt.click("bot-routine-add");
    rt.frame(0.2);
    let initial_triggers = next_page_rpc(&rx, "automations.triggers");
    assert!(
        !element(&rt, "routine-add-trigger").focusable,
        "Only installed trigger kinds may be offered while the catalog loads"
    );
    reply(
        &mut rt,
        &initial_triggers,
        json!({"kinds": [
          {"kind":"schedule", "title":"Schedule"},
          {"kind":"events.topic","title":"Event topic","fields":[
            {"name":"topic","label":"Topic","kind":"text","required":true},
            {"name":"match","label":"Match","kind":"key-value"}
          ]}
        ]}),
    );
    rt.frame(0.2);
    rt.click("routine-add-trigger");
    rt.frame(0.2);
    rt.click("routine-add-events.topic");
    rt.frame(0.2);
    let name_field = automations::field(&rt, "routine-name-");
    rt.click(&name_field);
    rt.paste("Watch deploy");
    let topic_field = automations::field(&rt, "routine-field-1-topic-");
    rt.click(&topic_field);
    rt.paste("deploy.failed");
    let match_field = automations::field(&rt, "routine-field-1-match-");
    rt.click(&match_field);
    rt.paste("repo=donnes/monodrive");
    let prompt_field = automations::field(&rt, "routine-prompt-");
    rt.click(&prompt_field);
    rt.paste("Alert on failed deploy");
    rt.frame(0.2);
    rt.click("routine-submit");
    rt.frame(0.2);
    let add_ev = next_page_rpc(&rx, "bots.addRoutine");
    assert_eq!(
        add_ev["params"]["input"]["triggers"][1]["kind"],
        "events.topic"
    );
    assert_eq!(
        add_ev["params"]["input"]["triggers"][1]["topic"],
        "deploy.failed"
    );
    assert_eq!(
        add_ev["params"]["input"]["triggers"][1]["match"],
        json!({"repo": "donnes/monodrive"})
    );
    reply(
        &mut rt,
        &add_ev,
        json!({"automation": {"id": "auto-ev", "name": "Watch deploy", "enabled": true, "triggers": add_ev["params"]["input"]["triggers"]}}),
    );
    rt.frame(0.2);
    for _ in rx.try_iter() {}

    // 5. Extension-driven trigger kinds (GitHub live repo picker + custom Linear extension trigger)
    rt.click("bot-routine-add");
    rt.frame(0.2);
    let triggers_req = next_page_rpc(&rx, "automations.triggers");
    reply(
        &mut rt,
        &triggers_req,
        json!({
            "kinds": [
                {"kind": "schedule", "title": "Schedule", "description": "On a schedule", "icon": "clock"},
                {
                    "kind": "inbox.item",
                    "title": "GitHub / Inbox item",
                    "description": "When a PR or issue arrives",
                    "icon": "github",
                    "fields": [
                        {"name": "itemKind", "label": "Type", "kind": "select", "emptyLabel": "Any", "options": [{"value": "pull_request", "label": "Pull request"}, {"value": "issue", "label": "Issue"}]},
                        {"name": "repository", "label": "Repository", "kind": "select", "emptyLabel": "Any repository", "placeholder": "Search repositories", "dynamicOptions": true, "allowCustom": true}
                    ]
                },
                {
                    "kind": "linear.issue",
                    "title": "Linear issue",
                    "description": "When a Linear issue matches",
                    "icon": "linear",
                    "fields": [
                        {"name": "team", "label": "Team", "kind": "select", "required": true, "emptyLabel": "Choose team", "dynamicOptions": true}
                    ]
                }
            ]
        }),
    );
    rt.frame(0.2);
    rt.click("routine-add-trigger");
    rt.frame(0.2);
    assert!(
        rt.find("routine-add-linear.issue").is_some(),
        "custom extension trigger kind from automations.triggers must appear in Add trigger menu"
    );
    rt.click("routine-add-inbox.item");
    rt.frame(0.2);
    rt.click("routine-field-select-1-repository");
    rt.frame(0.2);
    let repo_opts = next_page_rpc(&rx, "automations.triggerOptions");
    assert_eq!(repo_opts["params"]["input"]["kind"], "inbox.item");
    assert_eq!(repo_opts["params"]["input"]["field"], "repository");
    reply(
        &mut rt,
        &repo_opts,
        json!({
            "options": [
                {"value": "donnes/monodrive", "label": "donnes/monodrive", "description": "Private"},
                {"value": "donnes/unblock", "label": "donnes/unblock", "description": "Public"}
            ]
        }),
    );
    rt.frame(0.2);
    assert!(shows(&rt, "donnes/monodrive"));
    rt.click("routine-field-opt-0");
    rt.frame(0.2);
    assert!(
        rt.find("routine-field-menu").is_none(),
        "selecting a live repository option must close the dropdown menu"
    );
    let name_field_key = rt
        .elements()
        .iter()
        .find_map(|el| {
            el.key
                .as_deref()
                .filter(|k| k.starts_with("routine-name-") && !k.ends_with("-field"))
                .map(str::to_string)
        })
        .expect("routine name input");
    let prompt_field_key = rt
        .elements()
        .iter()
        .find_map(|el| {
            el.key
                .as_deref()
                .filter(|k| k.starts_with("routine-prompt-") && !k.ends_with("-field"))
                .map(str::to_string)
        })
        .expect("routine prompt input");
    rt.click(&name_field_key);
    rt.frame(0.1);
    rt.paste("Watch Monodrive PRs");
    rt.frame(0.1);
    rt.click(&prompt_field_key);
    rt.frame(0.1);
    rt.paste("Review incoming PRs on monodrive");
    rt.frame(0.2);
    let submit_el = rt
        .elements()
        .into_iter()
        .find(|el| el.key.as_deref() == Some("routine-submit"))
        .expect("routine-submit");
    assert!(
        submit_el.focusable,
        "routine-submit should be enabled (name={name_field_key}, prompt={prompt_field_key}, err={:?})",
        rt.elements()
            .iter()
            .find(|el| el.key.as_deref() == Some("routine-error"))
            .and_then(|e| e.text.clone())
    );
    rt.click("routine-submit");
    rt.frame(0.2);
    let add_gh = next_page_rpc(&rx, "bots.addRoutine");
    assert_eq!(
        add_gh["params"]["input"]["triggers"][1]["kind"],
        "inbox.item"
    );
    assert_eq!(
        add_gh["params"]["input"]["triggers"][1]["repository"],
        "donnes/monodrive"
    );
}
include!("writer.rs");
include!("spaces.rs");
include!("setup.rs");
include!("management.rs");
include!("extension_views.rs");

#[test]
fn settings_and_search_keep_the_selected_bot_and_its_draft_mounted() {
    let (mut rt, _rx) = live_header();
    list_bots(
        &mut rt,
        BOTS_STREAM,
        json!([{
            "id": "bot-radar",
            "name": "Radar",
            "accessMode": "auto",
            "machine": "local",
            "instructions": "Watch CI.",
            "avatar": {"color": "cyan"},
            "modelSelection": {"instanceId": "scripted", "model": "mini"}
        }]),
    );
    rt.click("bot-radar");
    rt.frame(0.2);
    rt.click("composer-bot-radar");
    rt.paste("Check CI");
    rt.frame(0.2);
    let assert_bot = |rt: &Runtime<Window>| {
        assert!(rt.find("page-bots").is_some());
        assert!(rt.find("bot-inspector").is_some());
        assert_eq!(
            element(rt, "composer-bot-radar").text.as_deref(),
            Some("Check CI")
        );
    };
    assert_bot(&rt);
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    assert!(rt.find("page-settings").is_some());
    assert_bot(&rt);
    rt.click("workspace-page-close");
    rt.frame(0.2);
    assert!(rt.find("page-settings").is_none());
    assert_bot(&rt);
    rt.click("search");
    rt.frame(0.2);
    assert!(rt.find("page-palette").is_some());
    assert_bot(&rt);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(rt.find("page-palette").is_none());
    assert_bot(&rt);
}

#[test]
fn new_bot_uses_the_bot_model_then_the_provider_default_after_reset() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let watch = rx
        .try_iter()
        .find(|request| request["params"]["id"] == "settings.changes")
        .unwrap();
    let id = watch["id"].as_str().unwrap();
    deliver(
        &mut rt,
        id,
        json!({"_tag":"Snapshot","settings":[
            {"id":"threads.defaultModel","value":{"instanceId":"codex","model":"mini"}},
            {"id":"bots.defaultModel","value":{"instanceId":"codex","model":"large"}}
        ]}),
    );
    rt.click("bot-new");
    rt.frame(0.2);
    let providers = rx
        .try_iter()
        .find(|request| request["params"]["id"] == "threads.providers")
        .unwrap();
    reply(&mut rt, &providers, setup_catalog());
    assert!(shows(&rt, "Large"));
    rt.click("bot-create-close");
    rt.frame(0.2);
    deliver(
        &mut rt,
        id,
        json!({"_tag":"Changed","setting":{"id":"bots.defaultModel","value":null}}),
    );
    rt.click("bot-new");
    rt.frame(0.2);
    assert!(shows(&rt, "Mini"));
}
include!("themes.rs");
include!("project_settings.rs");

#[test]
fn bot_composer_docks_its_errors_at_the_narrower_width() {
    let (mut rt, rx) = live_header();
    list_bots(
        &mut rt,
        BOTS_STREAM,
        json!([{"id": "bot-radar", "name": "Radar", "avatar": {"color": "cyan"}, "accessMode": "approval-required", "threadId": "t-radar"}]),
    );
    rt.click("bot-radar");
    rt.frame(0.2);
    let subscription = rx
        .try_iter()
        .find(|f| f["method"] == "stream.subscribe")
        .unwrap();
    deliver(
        &mut rt,
        subscription["id"].as_str().unwrap(),
        json!({"kind":"snapshot","projection":{"thread":{"id":"t-radar"},"runs":[],"visibleTurnItems":[]}}),
    );
    rt.click("composer-bot-radar");
    rt.paste("Summarize CI");
    rt.frame(0.2);
    rt.click("send");
    rt.frame(0.2);
    let send = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "bots.send")
        .unwrap();
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id": send["id"], "error": {"message": "Radar is paused. Resume it in Settings."}}),
        ),
    );
    rt.frame(0.3);

    let pill = rect(&rt, "send-warning");
    let composer = rect(&rt, "composer");
    assert_eq!(composer[2], 640.);
    assert!(pill[0] >= composer[0] && pill[0] + pill[2] <= composer[0] + composer[2]);
    assert!(shows(&rt, "Radar is paused") && shows(&rt, "Resume it in Settings"));
    assert_eq!(
        element(&rt, "composer-bot-radar").text.as_deref(),
        Some("Summarize CI"),
        "the message is back to be sent again"
    );

    rt.click("send");
    rt.frame(0.2);
    let again = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "bots.send")
        .unwrap();
    let long = "threads.create failed: the scripted agent is not available because it was signed out on this machine. Sign in again from Settings.";
    receive(
        &mut rt,
        Data::from_json(&json!({"id": again["id"], "error": {"message": long}})),
    );
    rt.frame(0.3);
    let message = rect(&rt, "send-warning-message");
    let composer = rect(&rt, "composer");
    assert!(
        message[0] + message[2] <= composer[0] + composer[2],
        "a long message leaves the composer's width: {message:?}"
    );
}

#[test]
fn bot_inspector_resizes_within_its_limits_and_keeps_its_width() {
    let (mut rt, _rx) = live_header();
    rt.set_viewport((1440., 900.), 1.);
    list_bots(
        &mut rt,
        BOTS_STREAM,
        json!([{"id": "bot-radar", "name": "Radar", "avatar": {"color": "cyan"}, "accessMode": "auto", "threadId": "t-radar"}]),
    );
    rt.click("bot-radar");
    rt.frame(0.3);
    let width = |rt: &Runtime<Window>| rect(rt, "bot-inspector")[2];
    let chat = |rt: &Runtime<Window>| rect(rt, "page")[2];
    assert_eq!(width(&rt), 320.);
    let handle = rect(&rt, "panel-resize");
    let page = rect(&rt, "page");
    assert_eq!(handle[0], page[0] + page[2]);
    assert_eq!(handle[2], 8.);
    assert_eq!(rect(&rt, "bot-inspector")[0], handle[0] + 8.);
    let drag = |rt: &mut Runtime<Window>, dx: f32| {
        let [x, y, w, h] = rect(rt, "panel-resize");
        let (x, y) = (x + w / 2., y + h / 2.);
        rt.pointer_move(x, y);
        rt.frame(0.1);
        assert_eq!(rt.cursor(), rune::Cursor::ResizeColumn);
        rt.pointer_down(x, y);
        rt.pointer_move(x + dx / 2., y);
        rt.pointer_move(x + dx, y);
        rt.pointer_up(x + dx, y);
        rt.frame(0.3);
    };
    drag(&mut rt, -100.);
    assert_eq!(width(&rt), 420.);
    drag(&mut rt, 400.);
    assert_eq!(width(&rt), 280., "the inspector stops at its minimum");
    drag(&mut rt, -600.);
    assert_eq!(width(&rt), 560., "and at its maximum");

    rt.set_viewport((1100., 800.), 1.);
    rt.frame(0.6);
    assert!(
        chat(&rt) >= 400. && width(&rt) < 560.,
        "a narrower window keeps room for the chat"
    );
    rt.set_viewport((1440., 900.), 1.);
    rt.frame(0.6);
    assert_eq!(width(&rt), 560., "the dragged width returns with the room");

    rt.click("t");
    rt.frame(0.3);
    assert!(rt.find("bot-inspector").is_none());
    rt.click("bot-radar");
    rt.frame(0.3);
    assert_eq!(width(&rt), 560., "switching views keeps the dragged width");
}

#[test]
fn usage_reads_fresh_limits_on_open_and_never_shows_stale_amounts() {
    let (mut rt, rx) = live_header();
    let providers = json!([
        {"id":"scripted","name":"Scripted","driver":"scripted","available":true,
         "usageLimits":{"checkedAt":"2026-12-19T10:00:00.000Z","windows":[
            {"id":"session","kind":"session","label":"Session","usedPercent":76,"resetsAt":"2099-12-18T01:00:00.000Z"},
            {"id":"weekly","kind":"weekly","label":"Weekly","usedPercent":99,"resetsAt":"2020-12-18T01:00:00.000Z"}
         ]}},
        {"id":"codex","name":"Codex","driver":"codex","available":true},
        {"id":"claude","name":"Claude","driver":"claudeAgent","available":true,
         "usageLimits":{"checkedAt":"2026-12-19T10:00:00.000Z","windows":[],"needsUsageAccess":true}},
        {"id":"work","name":"Work","driver":"codex","available":true,
         "auth":{"status":"unauthenticated"},
         "usageLimits":{"windows":[{"id":"session","label":"Session","usedPercent":94}]}},
        {"id":"grokBuild","name":"Grok Build","driver":"grokBuild","available":false}
    ]);

    rt.click("usage");
    rt.frame(0.2);
    let read = next_page_rpc(&rx, "threads.providers");
    assert!(rx.try_recv().is_err());
    no_loading_text(&rt, "usage");
    reply(&mut rt, &read, providers.clone());
    assert!(shows(&rt, "76%") && shows(&rt, "Session"));
    assert!(!shows(&rt, "99%"), "the weekly limit has already reset");
    assert!(shows(&rt, "Scripted") && shows(&rt, "Codex") && !shows(&rt, "Grok Build"));
    assert!(
        rt.find("usage-work").is_none(),
        "signed-out accounts stay out of Usage"
    );
    assert!(shows(&rt, "No usage reported"));
    assert!(shows(&rt, "Usage access required"));
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(!shows(&rt, "76%"));
    assert!(rx.try_recv().is_err(), "closing must not read again");

    rt.click("usage");
    rt.frame(0.2);
    let read = next_page_rpc(&rx, "threads.providers");
    assert!(
        !shows(&rt, "76%"),
        "a new read must not show the last amounts"
    );
    assert!(shows(&rt, "Scripted"));
    fail_page_rpc(&mut rt, &read, "Agent unreachable");
    assert!(shows(&rt, "Agent unreachable") && !shows(&rt, "76%"));
    rt.click("usage");
    rt.frame(0.2);

    rt.click("usage");
    rt.frame(0.2);
    let read = next_page_rpc(&rx, "threads.providers");
    reply(&mut rt, &read, providers);
    assert!(shows(&rt, "76%"));
    rt.click("usage-provider-settings");
    rt.frame(0.3);
    assert!(rt.find("page-settings").is_some());
    assert!(!shows(&rt, "76%"));
    rt.click("workspace-page-close");
    rt.frame(0.3);
    while rx.try_recv().is_ok() {}

    offline(&mut rt);
    rt.click("usage");
    rt.frame(0.2);
    assert!(rx.try_recv().is_err(), "offline must not read");
    assert!(!shows(&rt, "76%"));
    assert!(rt.find("usage-error").is_some());
    restore_sidebar(&mut rt);
    let reads: Vec<_> = rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "threads.providers")
        .collect();
    assert_eq!(reads.len(), 1, "an open Usage menu refreshes on reconnect");
    reply(
        &mut rt,
        &reads[0],
        json!([{"id":"codex","name":"Codex","driver":"codex","available":true}]),
    );
    assert!(rt.find("usage-codex").is_some() && rt.find("usage-scripted").is_none());
    assert!(rt.find("usage-error").is_none());
}

#[test]
fn clicking_empty_area_of_textarea_focuses_the_field() {
    let (mut rt, rx) = live_header();
    rt.click("bot-new");
    rt.frame(0.2);
    let providers = next_page_rpc(&rx, "threads.providers");
    reply(&mut rt, &providers, setup_catalog());
    rt.click("new-bot-nav-instructions");
    rt.frame(0.2);

    let [fx, fy, fw, _] = rect(&rt, "bot-create-instructions");
    let x = fx + (fw * 0.5).min(40.);
    let y = fy + 150.;
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(0.1);
    rt.paste("Clicked lower area.");
    rt.frame(0.1);
    assert_eq!(
        rt.state
            .text_fields
            .get("bot-create-instructions")
            .map(|e| e.text.as_str()),
        Some("Clicked lower area."),
        "clicking empty area below line 1 must focus the textarea"
    );
}
