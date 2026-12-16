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

#[test]
fn live_sidebar_exposes_only_real_surfaces_with_prefetched_bots() {
    let (mut rt, rx) = live_header();
    assert!(
        rt.find("search").is_some(),
        "live titlebar should show Search"
    );
    assert!(rt.find("Inbox").is_some(), "live sidebar should show Inbox");
    assert!(rt.find("Bots").is_some(), "live sidebar should show Bots");
    assert!(
        rt.find("Automations").is_none(),
        "unwired Automations must not appear in live sidebar"
    );
    assert!(
        rt.find("Machines").is_none(),
        "unwired Machines must not appear in live sidebar"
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

    let mut demo = desktop_runtime();
    assert!(demo.find("Inbox").is_some());
    assert!(demo.find("Automations").is_some());
    demo.click("spaces");
    demo.frame(0.2);
    assert!(demo.find("open-settings").is_none());
    assert!(demo.find("open-handoff").is_none());
}

#[test]
fn live_thread_search_runs_threads_search_drops_stale_replies_and_selects_match() {
    let (mut rt, rx) = live_header();

    rt.click("search");
    rt.frame(0.2);
    assert!(rt.find("page-search").is_some());
    assert!(rt.find("search-query").is_some());
    assert!(rect(&rt, "search-query-search")[3] <= 32.);
    assert!(
        rx.try_recv().is_err(),
        "opening search must not query empty string"
    );
    no_loading_text(&rt, "search open");

    rt.click("search-query");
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
    no_loading_text(&rt, "search in flight");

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
    assert!(shows(&rt, "Upgrade Effect 4"));
    assert!(shows(&rt, "Found abcd in migration notes"));

    rt.click("search-result-0");
    rt.frame(0.2);
    assert!(
        rt.find("page-search").is_none(),
        "selecting a result closes search"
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
        "clicking search match must activate that thread"
    );

    rt.click("search");
    rt.frame(0.2);
    rt.click("search-query");
    rt.paste("err");
    rt.frame(0.2);
    let failed = next_page_rpc(&rx, "threads.search");
    fail_page_rpc(&mut rt, &failed, "Search index unavailable.");
    assert!(rt.find("search-error").is_some());
    assert!(shows(&rt, "Search index unavailable."));
    rt.click("search-retry");
    rt.frame(0.2);
    let retried = next_page_rpc(&rx, "threads.search");
    assert_eq!(retried["params"]["input"]["query"], "err");
}

include!("inbox.rs");

#[test]
fn live_bots_lists_inspects_memory_sends_and_manages_bots_without_showing_model() {
    let (mut rt, rx) = live_header();

    rt.click("Bots");
    rt.frame(0.2);
    rt.click("Bots");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "bots.list");
    no_loading_text(&rt, "bots list read");

    let bot = json!({
        "id": "bot-radar",
        "name": "Radar",
        "avatar": {"color": "cyan"},
        "instructions": "Watch CI failures.",
        "modelSelection": {"instanceId": "scripted", "model": "secret-model-name"},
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
    reply(&mut rt, &list, json!({"bots": [bot, second]}));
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
    let machine = next_page_rpc(&rx, "machines.status");
    reply(
        &mut rt,
        &machine,
        json!({"machine":"ed25519:opaque-machine-key","name":"Studio"}),
    );
    assert!(shows(&rt, "Studio"));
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
    assert!(
        rt.find("bot-inspector").is_none(),
        "narrow window must keep sidebar accessible"
    );
    rt.click("toggle");
    rt.frame(0.3);
    assert!(rt.find("bot-inspector").is_some());
    rt.click("toggle");
    rt.set_viewport((1440., 900.), 1.);
    rt.frame(0.3);
    rt.click("bot-memory");
    rt.frame(0.2);
    assert!(shows(&rt, "Tracks flaky suites."));
    assert!(shows(&rt, "ci-notes.md"));
    assert!(
        !shows(&rt, "secret-model-name"),
        "bot inspector must not display the model per DESIGN.md"
    );

    rt.click("bot-note-0");
    rt.frame(0.2);
    let mem = next_page_rpc(&rx, "bots.memoryRead");
    assert_eq!(
        mem["params"]["input"],
        json!({"bot": "bot-radar", "path": "ci-notes.md"})
    );
    reply(
        &mut rt,
        &mem,
        json!({"botId": "bot-radar", "notes": ["ci-notes.md"], "path": "ci-notes.md", "content": "No flaky tests today."}),
    );
    assert!(shows(&rt, "No flaky tests today."));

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

    reply(
        &mut rt,
        &send,
        json!({"botId": "bot-radar", "threadId": "t-radar", "runId": "run-1", "sequence": 1, "depth": 0}),
    );
    rt.click("bot-radar");
    rt.frame(0.2);
    assert_eq!(element(&rt, "composer-bot-radar").text, draft);
    assert!(
        !shows(&rt, "Summarize CI"),
        "the bot view must not invent a transcript"
    );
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

include!("settings.rs");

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
fn sidebar_plus_buttons_align_and_match_size() {
    let (mut rt, _rx) = live_header();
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
    assert_eq!(input["avatar"]["color"], "green");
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
            "avatar": {"color": "green"},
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
}
include!("writer.rs");
include!("spaces.rs");
include!("setup.rs");
include!("management.rs");
