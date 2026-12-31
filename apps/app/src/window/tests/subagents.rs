use super::side_chats::{START, answered, command, kept_in, message, sent, unique_keys};
use super::*;

const AUDIT: &str = "thread:audit";
const LATER: &str = "2026-01-01T01:00:00.000Z";

fn task(id: &str, title: &str, child: &str, status: &str) -> Value {
    json!({"id":id,"childThreadId":child,"origin":"app_owned","driver":"codex","providerInstanceId":"codex",
        "threadId":"t","runId":"t-run","title":title,"prompt":title,"model":"gpt-5.6-sol","status":status,"result":null,
        "startedAt":START,"completedAt":if status == "running" { Value::Null } else { json!(START) },
        "updatedAt":START})
}

fn item(task: &Value) -> Value {
    json!({"item":{"id":format!("item-{}", task["id"].as_str().unwrap()),"type":"subagent","runId":"t-run",
        "subagentId":task["id"],"origin":task["origin"],"driver":task["driver"],
        "providerInstanceId":task["providerInstanceId"],"childThreadId":task["childThreadId"],
        "title":task["title"],"prompt":task["prompt"],"status":task["status"],
        "startedAt":task["startedAt"],"completedAt":task["completedAt"]}})
}

fn child(thread: &str, title: &str, source: &str) -> Value {
    let mut shown = answered(thread, title);
    let record = &mut shown["projection"]["thread"];
    record["lineage"] = json!({"parentThreadId":"t","relationshipToParent":"subagent"});
    record["creationSource"] = json!(source);
    shown
}

fn stream_of(frames: &[Value], thread: &str) -> String {
    frames
        .iter()
        .find(|frame| {
            frame["params"]["id"] == "threads.thread"
                && frame["params"]["input"]["threadId"] == thread
        })
        .unwrap_or_else(|| panic!("nothing follows {thread} in {frames:#?}"))["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// The thread `t` with a subagent at work, and one its first page of history doesn't hold.
fn delegated() -> (Runtime<Window>, Receiver<Value>, String) {
    let (rt, rx, stream, _) = delegated_with_family();
    (rt, rx, stream)
}

/// `delegated`, with the stream of everything under `t` too.
fn delegated_with_family() -> (Runtime<Window>, Receiver<Value>, String, String) {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    sidebar_change(&mut rt, super::side_chats::row(json!([])));
    sent(&rx);
    let audit = task("audit", "Audit the parser", AUDIT, "running");
    let mut shown = answered("t", "Live");
    shown["projection"]["subagents"] = json!([audit]);
    let items = shown["projection"]["visibleTurnItems"]
        .as_array_mut()
        .unwrap();
    items.insert(1, item(&audit));
    deliver(&mut rt, &stream, shown);
    rt.frame(0.3);
    let family = command(&sent(&rx), "threads.subagents");
    assert_eq!(family["params"]["input"]["threadId"], "t");
    let family = family["id"].as_str().unwrap().to_owned();
    let older = task("docs", "Write the docs", "thread:docs", "failed");
    deliver(
        &mut rt,
        &family,
        json!({"parents":[],"subagents":[stoppable(audit), older]}),
    );
    rt.frame(0.3);
    (rt, rx, stream, family)
}

fn stoppable(mut task: Value) -> Value {
    task["stoppable"] = json!(true);
    task
}

/// A subagent the audit started in turn.
fn nested(status: &str) -> Value {
    let mut lexer = stoppable(task("lexer", "Check the lexer", "thread:lexer", status));
    lexer["threadId"] = json!(AUDIT);
    lexer["stoppable"] = json!(status == "running");
    lexer
}

#[test]
fn a_subagent_opens_beside_its_thread_and_back_leads_to_all_of_them() {
    let (mut rt, rx, _) = delegated();
    rt.click("subagent-item-audit");
    rt.frame(0.5);
    let stream = stream_of(&sent(&rx), AUDIT);
    deliver(&mut rt, &stream, child(AUDIT, "Audit the parser", "mcp"));
    rt.frame(0.5);
    assert!(shows(&rt, "The answer of Live."), "the thread stays");
    assert!(shows(&rt, "The answer of Audit the parser."));
    assert!(rt.find("composer-t").is_some() && rt.find("composer-thread:audit").is_some());
    unique_keys(&rt);

    rt.click("subagent-back");
    rt.frame(0.5);
    let [running, failed] = ["subagents-audit", "subagents-docs"].map(|row| rect(&rt, row));
    assert!(running[1] < failed[1], "those at work come first");
    assert!(shows(&rt, "Failed"));
    rt.click("subagents-docs");
    rt.frame(0.5);
    stream_of(&sent(&rx), "thread:docs");
    let tabs = rt
        .elements()
        .into_iter()
        .filter_map(|e| e.key)
        .filter(|key| key.starts_with("panel-tab-"))
        .count();
    assert_eq!(tabs, 1, "each subagent takes the same tab");
}

#[test]
fn a_subagent_that_ends_says_so_in_the_open_list_at_once() {
    let (mut rt, _rx, stream) = delegated();
    rt.click("subagent-item-audit");
    rt.frame(0.3);
    rt.click("subagent-back");
    rt.frame(0.3);
    let mut ended = task("audit", "Audit the parser", AUDIT, "failed");
    ended["updatedAt"] = json!("2026-01-01T00:01:00.000Z");
    ended["completedAt"] = json!("2026-01-01T00:01:00.000Z");
    let count = |rt: &Runtime<Window>| {
        rt.elements()
            .into_iter()
            .filter(|e| !e.exiting && e.text.as_deref() == Some("Failed"))
            .count()
    };
    let before = count(&rt);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"subagent.updated","payload":ended}}),
    );
    rt.frame(0.3);
    assert_eq!(count(&rt), before + 1);
}

#[test]
fn the_thread_details_list_its_subagents() {
    let (mut rt, rx, _) = delegated();
    rt.click("thread-details");
    rt.frame(0.3);
    assert!(rt.find("details-subagent-audit").is_some());
    rt.click("details-subagent-docs");
    rt.frame(0.5);
    stream_of(&sent(&rx), "thread:docs");
    assert!(rt.find("thread-details-menu").is_none());
    assert!(rt.find("subagent-strip").is_some());
}

/// The subagent in the main view, once its thread and what is above it are read.
fn in_the_main_view(source: &str) -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx, _) = delegated();
    rt.click("subagent-item-audit");
    rt.frame(0.5);
    sent(&rx);
    rt.click("subagent-open-main");
    rt.frame(0.5);
    let frames = sent(&rx);
    let stream = stream_of(&frames, AUDIT);
    deliver(&mut rt, &stream, child(AUDIT, "Audit the parser", source));
    rt.frame(0.5);
    (rt, rx)
}

#[test]
fn a_subagent_in_the_main_view_leads_back_to_its_parent() {
    let (mut rt, rx) = in_the_main_view("mcp");
    let header = rect(&rt, "header-parent");
    let title = rect(&rt, "header-title");
    assert!(header[0] + header[2] <= title[0], "{header:?} {title:?}");
    assert!(shows(&rt, "The answer of Audit the parser."));
    assert!(rt.find("composer-thread:audit").is_some());
    sidebar_change(&mut rt, {
        let mut renamed = super::side_chats::row(json!([]));
        renamed["row"]["title"] = json!("Parser work");
        renamed
    });
    rt.frame(0.3);
    assert_eq!(
        element(&rt, "header-parent").label.as_deref(),
        Some("Open parent thread · Parser work")
    );
    rt.click("header-parent");
    rt.frame(0.5);
    stream_of(&sent(&rx), "t");
    assert!(rt.find("header-parent").is_none());
    assert!(shows(&rt, "The answer of Live."));
}

#[test]
fn a_subagent_its_provider_runs_takes_no_message() {
    let (rt, _rx) = in_the_main_view("provider");
    assert!(shows(&rt, "The answer of Audit the parser."));
    assert!(rt.find("composer-thread:audit").is_none());
}

#[test]
fn the_prompt_another_agent_wrote_stays_folded_until_asked_for() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut shown = answered("t", "Live");
    let prompt = &mut shown["projection"]["visibleTurnItems"][0]["item"];
    prompt["createdBy"] = json!("agent");
    prompt["text"] = json!("Audit the parser.\n\nStart with the lexer.");
    deliver(&mut rt, &stream, shown);
    rt.frame(0.3);
    assert!(shows(&rt, "Audit the parser."));
    assert!(!shows(&rt, "Start with the lexer."));
    rt.click("prompt-t-q");
    rt.frame(0.3);
    assert!(shows(&rt, "Start with the lexer."));
}

#[test]
fn a_wake_names_each_subagent_that_ended_and_opens_it() {
    let (mut rt, rx, stream) = delegated();
    let wake = json!({"id":"wake","type":"notification","runId":"wake-run","status":"completed","outcome":"failed",
        "source":{"kind":"delegated_task","taskIds":["docs"]},"summary":"Delegated task failed: Write the docs"});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":wake}}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated",
            "payload":message("done", "assistant_message", "wake-run", "Looking.")["item"]}}),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "Write the docs"));
    assert!(!shows(&rt, "Delegated task failed: Write the docs"));
    rt.click("event-wake-docs");
    rt.frame(0.5);
    stream_of(&sent(&rx), "thread:docs");
}

#[test]
fn a_shortcut_reaches_the_subagent_the_caret_is_in() {
    let (mut rt, rx, _) = delegated();
    rt.click("subagent-item-audit");
    rt.frame(0.5);
    let stream = stream_of(&sent(&rx), AUDIT);
    deliver(&mut rt, &stream, child(AUDIT, "Audit the parser", "mcp"));
    rt.frame(0.5);
    rt.click("composer-thread:audit");
    rt.update(|window, tx| {
        assert!(window.run_command("modelPicker.toggle", Reach::Screen, tx));
    });
    rt.frame(0.3);
    assert!(rt.find("side/model-query").is_some() && rt.find("model-query").is_none());
}

#[test]
fn a_follow_up_to_a_finished_subagent_shows_it_at_work_again() {
    let (mut rt, _rx, stream) = delegated();
    rt.click("subagent-item-audit");
    rt.frame(0.3);
    let mut change = |at: &str, id: &str, status: &str| {
        let mut record = task(id, "Audit the parser", AUDIT, status);
        record["startedAt"] = json!(at);
        record["updatedAt"] = json!(at);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":"subagent.updated","payload":record}}),
        );
        rt.frame(0.3);
        rt.find("subagent-strip-time").is_some()
    };
    assert!(!change("2026-01-01T00:01:00.000Z", "audit", "completed"));
    assert!(change("2026-01-01T00:02:00.000Z", "again", "running"));
}

#[test]
fn a_subagent_of_a_subagent_stands_under_it_and_stays_current() {
    let (mut rt, rx, _, family) = delegated_with_family();
    let mut run_by_docs = task(
        "spelling",
        "Check the spelling",
        "thread:spelling",
        "failed",
    );
    run_by_docs["origin"] = json!("provider_native");
    run_by_docs["parentNodeId"] = json!("docs");
    deliver(
        &mut rt,
        &family,
        json!({"subagents":[nested("running"), run_by_docs]}),
    );
    rt.click("subagent-item-audit");
    rt.frame(0.3);
    rt.click("subagent-back");
    rt.frame(0.5);
    let [audit, lexer, docs, spelling] = ["audit", "lexer", "docs", "spelling"]
        .map(|id| rect(&rt, &format!("subagents-{id}")))
        .map(|[_, top, ..]| top);
    assert!(audit < lexer && lexer < docs && docs < spelling);
    let left = |text: &str| {
        rt.elements()
            .into_iter()
            .find(|e| !e.exiting && e.text.as_deref() == Some(text) && e.rect[1] >= lexer)
            .unwrap_or_else(|| panic!("no {text}"))
            .rect[0]
    };
    assert!(left("Check the lexer") > left("Write the docs"));
    assert_eq!(left("Check the spelling"), left("Check the lexer"));
    rt.click("subagents-lexer");
    rt.frame(0.5);
    stream_of(&sent(&rx), "thread:lexer");
    assert!(rt.find("subagent-strip-time").is_some());
    deliver(&mut rt, &family, json!({"subagents":[nested("failed")]}));
    rt.frame(0.3);
    assert!(rt.find("subagent-strip-time").is_none());
    rt.click("subagent-back");
    rt.frame(0.3);
    rt.click("thread-details");
    rt.frame(0.3);
    assert!(rt.find("details-subagent-audit").is_some());
    assert!(rt.find("details-subagent-lexer").is_none());
    assert!(shows(&rt, "Show all 4"));
}

#[test]
fn a_thread_come_back_to_follows_the_subagents_it_starts_from_then_on() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    sidebar_change(&mut rt, super::side_chats::row(json!([])));
    let mut other = super::side_chats::row(json!([]));
    other["row"]["threadId"] = json!("t2");
    sidebar_change(&mut rt, other);
    deliver(&mut rt, &stream, answered("t", "Live"));
    rt.frame(0.3);
    rt.click("right-panel");
    rt.frame(0.45);
    rt.click("surface-agent");
    rt.frame(0.3);
    let family = command(&sent(&rx), "threads.subagents");
    deliver(
        &mut rt,
        family["id"].as_str().unwrap(),
        json!({"parents":[],"subagents":[]}),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "No subagents yet"));
    rt.click("t2");
    rt.frame(0.3);
    sent(&rx);
    rt.click("t");
    rt.frame(0.3);
    let family = command(&sent(&rx), "threads.subagents");
    assert_eq!(family["params"]["input"]["threadId"], "t");
}

#[test]
fn a_rewound_turn_takes_its_subagents_along_once_they_ended() {
    let (mut rt, rx, _, family) = delegated_with_family();
    let mut undone = task("audit", "Audit the parser", AUDIT, "completed");
    undone["undone"] = json!(true);
    deliver(
        &mut rt,
        &family,
        json!({"subagents":[undone, nested("running")]}),
    );
    rt.click("subagent-item-audit");
    rt.frame(0.3);
    rt.click("subagent-back");
    rt.frame(0.5);
    sent(&rx);
    assert!(rt.find("subagents-lexer").is_some(), "still at work");
    assert!(rt.find("subagents-audit").is_some(), "leads to it");
    let changed = task("audit", "Audit the parser", AUDIT, "completed");
    deliver(
        &mut rt,
        &family,
        json!({"subagents":[changed, nested("completed")]}),
    );
    rt.frame(0.5);
    assert!(rt.find("subagents-lexer").is_none());
    assert!(rt.find("subagents-audit").is_none());
    assert!(rt.find("subagents-docs").is_some());
    rt.click("thread-details");
    rt.frame(0.3);
    assert!(rt.find("details-subagent-audit").is_none());
    assert!(rt.find("details-subagent-docs").is_some());
}

#[test]
fn a_list_that_stopped_updating_says_so_and_goes_on_when_asked() {
    let (mut rt, rx, _, family) = delegated_with_family();
    rt.click("subagent-item-audit");
    rt.frame(0.3);
    rt.click("subagent-back");
    rt.frame(0.5);
    sent(&rx);
    assert!(rt.find("subagents-retry").is_none());
    let failed = Data::from_json(&json!({"id":family,"error":{"data":[
        {"_tag":"Fail","error":{"_tag":"StreamFailed","reason":"The disk is full."}}]}}));
    rt.update(|window, _| window.thread_frame(failed).unwrap());
    rt.frame(0.3);
    assert!(shows(&rt, "The disk is full."));
    assert!(rt.find("subagents-audit").is_some());
    rt.click("subagents-retry");
    rt.frame(0.3);
    let again = command(&sent(&rx), "threads.subagents");
    deliver(
        &mut rt,
        again["id"].as_str().unwrap(),
        json!({"parents":[],"subagents":[nested("running")]}),
    );
    rt.frame(0.3);
    assert!(rt.find("subagents-retry").is_none());
    assert!(rt.find("subagents-lexer").is_some());
}

#[test]
fn the_line_over_a_subagent_opened_again_shows_its_status_and_stop() {
    let folder = crate::scratch_path("subagent-line");
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join("desktop.json");
    let (mut rt, rx) = kept_in(&file);
    rt.click("right-panel");
    rt.frame(0.45);
    rt.click("surface-agent");
    rt.frame(0.3);
    let family = command(&sent(&rx), "threads.subagents");
    let audit = stoppable(task("audit", "Audit the parser", AUDIT, "running"));
    deliver(
        &mut rt,
        family["id"].as_str().unwrap(),
        json!({"parents":[],"subagents":[audit]}),
    );
    rt.frame(0.3);
    rt.click("subagents-audit");
    rt.frame(0.5);
    drop(rt);

    let (mut rt, rx) = kept_in(&file);
    assert!(rt.find("subagent-strip-stop").is_none());
    let family = command(&sent(&rx), "threads.subagents");
    deliver(
        &mut rt,
        family["id"].as_str().unwrap(),
        json!({"parents":[],"subagents":[audit]}),
    );
    rt.frame(0.3);
    assert!(rt.find("subagent-strip-stop").is_some());
    drop(rt);
    std::fs::remove_dir_all(folder).unwrap();
}

#[test]
fn a_subagent_is_stopped_from_its_row_or_its_own_line() {
    let (mut rt, rx, _, family) = delegated_with_family();
    let mut fixed = task("fixed", "Follow a workflow", "thread:fixed", "running");
    fixed["stoppable"] = json!(false);
    deliver(
        &mut rt,
        &family,
        json!({"subagents":[nested("running"), fixed]}),
    );
    rt.click("subagent-item-audit");
    rt.frame(0.5);
    sent(&rx);
    rt.click("subagent-strip-stop");
    rt.frame(0.1);
    let asked = command(&sent(&rx), "threads.stopBackground");
    assert_eq!(
        asked["params"]["input"],
        json!({"threadId":"t","taskId":"audit"})
    );
    rt.click("subagent-back");
    rt.frame(0.5);
    assert!(rt.find("subagents-docs-stop").is_none());
    assert!(rt.find("subagents-fixed-stop").is_none());
    assert_eq!(
        element(&rt, "subagents-audit-stop").label.as_deref(),
        Some("Stopping")
    );
    rt.click("subagents-lexer-stop");
    rt.frame(0.3);
    let frames = sent(&rx);
    let asked = command(&frames, "threads.stopBackground");
    assert_eq!(
        asked["params"]["input"],
        json!({"threadId":AUDIT,"taskId":"lexer"})
    );
    assert!(rt.find("subagents").is_some(), "the row didn't open");
}

#[test]
fn a_thread_that_waits_keeps_its_subagents_in_reach_at_its_end() {
    let (mut rt, rx, stream, family) = delegated_with_family();
    let audit = task("audit", "Audit the parser", AUDIT, "running");
    let lexer = task("lexer", "Check the lexer", "thread:lexer", "running");
    let snapshot = |later: Value, status: &str| {
        let mut shown = answered("t", "Live");
        let projection = &mut shown["projection"];
        projection["subagents"] = json!([audit, lexer]);
        projection["runs"].as_array_mut().unwrap().push(
            json!({"id":"later","ordinal":2,"status":status,"startedAt":START,
                "completedAt":if status == "running" { Value::Null } else { json!(START) }}),
        );
        projection["providerThreads"] = json!([{"id":"p","pendingBackgroundTasks":[
            {"taskId":"server","kind":"command","command":"vp run dev","description":"Dev server"}]}]);
        let items = projection["visibleTurnItems"].as_array_mut().unwrap();
        items.insert(1, item(&audit));
        items.insert(2, item(&lexer));
        items.extend(later.as_array().unwrap().clone());
        shown
    };
    let asked = message("ask", "user_message", "later", "Meanwhile");
    let reply = message("reply", "assistant_message", "later", "Here you go.");
    let top = |rt: &Runtime<Window>, key: &str| rect(rt, key)[1];
    let said = |rt: &Runtime<Window>, text: &str| {
        rt.elements()
            .into_iter()
            .find(|e| !e.exiting && e.text.as_deref() == Some(text))
            .unwrap_or_else(|| panic!("{text} is not shown"))
            .rect[1]
    };
    deliver(
        &mut rt,
        &family,
        json!({"subagents":[stoppable(audit.clone()), stoppable(lexer.clone())]}),
    );

    deliver(&mut rt, &stream, snapshot(json!([asked]), "running"));
    rt.frame(0.5);
    assert!(rt.find("background-work").is_none());
    assert!(said(&rt, "The answer of Live.") < top(&rt, "subagent-item-audit"));
    assert!(top(&rt, "subagent-item-lexer") < said(&rt, "Meanwhile"));

    let mut resumed = snapshot(json!([asked]), "running");
    resumed["projection"]["visibleTurnItems"][2]["item"]["runId"] = json!("later");
    deliver(&mut rt, &stream, resumed);
    rt.frame(0.5);
    let answer = said(&rt, "The answer of Live.");
    assert!(answer < top(&rt, "subagent-item-audit"));
    assert!(answer < top(&rt, "subagent-item-lexer"));
    unique_keys(&rt);

    deliver(
        &mut rt,
        &stream,
        snapshot(json!([asked, reply]), "completed"),
    );
    rt.frame(0.5);
    assert!(said(&rt, "Here you go.") < top(&rt, "subagent-item-audit"));
    assert!(shows(&rt, "Waiting on 2 subagents") && !shows(&rt, "Done"));
    unique_keys(&rt);

    rt.click("island-toggle");
    rt.frame(0.5);
    assert!(rt.find("background-server-row").is_some());
    assert!(
        rt.find("background-lexer-row").is_none(),
        "its row is in the thread"
    );
    rt.click("island-toggle");
    rt.frame(0.5);

    sent(&rx);
    rt.click("subagent-item-lexer-stop");
    rt.frame(0.3);
    let stop = command(&sent(&rx), "threads.stopBackground");
    assert_eq!(
        stop["params"]["input"],
        json!({"threadId":"t","taskId":"lexer"})
    );
    let stopping = |key: &str| element(&rt, key).label.unwrap();
    assert_eq!(stopping("subagent-item-lexer-stop"), "Stopping");
    assert_eq!(stopping("subagent-item-audit-stop"), "Stop");
    assert!(rt.find("subagent-back").is_none(), "the row didn't open");

    let mut ended = snapshot(json!([asked, reply]), "completed");
    ended["projection"]["visibleTurnItems"][2]["item"]["status"] = json!("interrupted");
    deliver(&mut rt, &stream, ended);
    rt.frame(0.5);
    assert!(shows(&rt, "Waiting on 1 subagent"));
    assert!(top(&rt, "subagent-item-lexer") < said(&rt, "The answer of Live."));
    assert!(said(&rt, "Here you go.") < top(&rt, "subagent-item-audit"));
}

fn placed(mut item: Value, ordinal: u32) -> Value {
    item["item"]["ordinal"] = json!(ordinal);
    item
}

/// A thread that opens with the last `items` of its 14th run, over history still to load.
fn opened_with(audit: &Value, status: &str, items: Value) -> Value {
    let mut shown = answered("t", "Live");
    shown["hasMoreHistory"] = json!(true);
    shown["historyCursor"] = json!("earlier");
    let projection = &mut shown["projection"];
    projection["subagents"] = json!([audit]);
    projection["runs"] = json!([{"id":"later","ordinal":14,"status":status,"startedAt":LATER,
        "completedAt":if status == "running" { Value::Null } else { json!(LATER) }}]);
    projection["visibleTurnItems"] = items;
    shown
}

fn update_audit(rt: &mut Runtime<Window>, stream: &str, audit: &Value, place: &Value) {
    for (kind, payload) in [
        ("subagent.updated", audit),
        ("turn-item.updated", &place["item"]),
    ] {
        deliver(
            rt,
            stream,
            json!({"kind":"event","event":{"type":kind,"payload":payload}}),
        );
    }
    rt.frame(0.5);
}

fn load_earlier(rt: &mut Runtime<Window>, rx: &Receiver<Value>, items: Value) {
    rt.wheel(800., 300., 4000.);
    rt.frame(0.5);
    let asked = command(&sent(rx), "threads.history");
    reply(rt, &asked, json!({"items":items}));
    rt.frame(0.5);
}

/// The top of the one row that says `text`.
fn top_of(rt: &Runtime<Window>, text: &str) -> f32 {
    let found: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.text.as_deref() == Some(text))
        .collect();
    assert_eq!(found.len(), 1, "one row says {text}");
    found[0].rect[1]
}

#[test]
fn a_subagent_from_before_the_loaded_page_stays_in_reach_until_it_ends() {
    let (mut rt, rx, stream, _) = delegated_with_family();
    let mut audit = task("audit", "Audit the parser", AUDIT, "running");
    let asked = message("ask", "user_message", "later", "Meanwhile");
    let said = message("reply", "assistant_message", "later", "Here you go.");
    deliver(
        &mut rt,
        &stream,
        opened_with(
            &audit,
            "completed",
            json!([placed(asked, 14_000_000), placed(said, 14_000_001)]),
        ),
    );
    rt.frame(0.5);
    let waits = |rt: &Runtime<Window>| {
        assert!(shows(rt, "Waiting on 1 subagent") && !shows(rt, "Done"));
        assert!(top_of(rt, "Here you go.") < top_of(rt, "Audit the parser"));
    };
    waits(&rt);

    audit["progress"] = json!("Reading the lexer");
    let place = |audit: &Value| placed(item(audit), 1_000_001);
    update_audit(&mut rt, &stream, &audit, &place(&audit));
    waits(&rt);

    let first = message("first", "user_message", "t-run", "Make it faster");
    let begun = message(
        "begun",
        "assistant_message",
        "t-run",
        "An audit runs beside this.",
    );
    load_earlier(
        &mut rt,
        &rx,
        json!([
            placed(first, 1_000_000),
            place(&audit),
            placed(begun, 1_000_002)
        ]),
    );
    waits(&rt);

    sent(&rx);
    rt.click("subagent-item-audit-stop");
    let stop = command(&sent(&rx), "threads.stopBackground");
    assert_eq!(
        stop["params"]["input"],
        json!({"threadId":"t","taskId":"audit"})
    );

    audit["status"] = json!("completed");
    audit["completedAt"] = json!(LATER);
    update_audit(&mut rt, &stream, &audit, &place(&audit));
    assert!(rt.find("background-work").is_none());
    let row = top_of(&rt, "Audit the parser");
    assert!(top_of(&rt, "Make it faster") < row && row < top_of(&rt, "Meanwhile"));
}

#[test]
fn a_subagent_a_long_run_started_before_the_loaded_page_stays_at_its_end_until_it_ends() {
    for ends_first in [false, true] {
        let (mut rt, rx, stream, _) = delegated_with_family();
        let of_later = |id: &str, title: &str| {
            let mut started = task(id, title, &format!("thread:{id}"), "running");
            started["runId"] = json!("later");
            started
        };
        let place = |started: &Value, ordinal: u32| {
            let mut item = placed(item(started), ordinal);
            item["item"]["runId"] = json!("later");
            item["item"]["updatedAt"] = started["updatedAt"].clone();
            item
        };
        let mut audit = of_later("audit", "Audit the parser");
        let lexer = of_later("lexer", "Time the lexer");
        let at_work = place(&audit, 14_000_001);
        let said = |id: &str, text: &str, ordinal: u32| {
            placed(message(id, "assistant_message", "later", text), ordinal)
        };
        let mut shown = opened_with(
            &audit,
            "running",
            json!([
                said("read", "Reading the queue.", 14_000_600),
                place(&lexer, 14_000_601),
                said("compare", "Comparing both.", 14_000_602)
            ]),
        );
        shown["projection"]["subagents"] = json!([audit, lexer]);
        deliver(&mut rt, &stream, shown);
        rt.frame(0.5);
        let at_the_end = |rt: &Runtime<Window>| {
            assert!(top_of(rt, "Time the lexer") < top_of(rt, "Comparing both."));
            assert!(top_of(rt, "Comparing both.") < top_of(rt, "Audit the parser"));
        };
        at_the_end(&rt);
        assert!(rt.find("subagent-audit-stop").is_some());
        update_audit(&mut rt, &stream, &audit, &at_work);
        at_the_end(&rt);

        let mut end = |rt: &mut Runtime<Window>| {
            for ended in ["completedAt", "updatedAt"] {
                audit[ended] = json!(LATER);
            }
            audit["status"] = json!("completed");
            update_audit(rt, &stream, &audit, &place(&audit, 14_000_001));
        };
        if ends_first {
            end(&mut rt);
            assert!(!shows(&rt, "Audit the parser"));
        }
        let asked = placed(
            message("ask", "user_message", "later", "Meanwhile"),
            14_000_000,
        );
        load_earlier(&mut rt, &rx, json!([asked, at_work]));
        if !ends_first {
            at_the_end(&rt);
            assert!(rt.find("subagent-item-audit-stop").is_some());
            end(&mut rt);
        }
        let row = top_of(&rt, "Audit the parser");
        assert!(top_of(&rt, "Meanwhile") < row && row < top_of(&rt, "Reading the queue."));
        assert!(rt.find("subagent-item-audit-stop").is_none());
    }
}

#[test]
fn the_text_being_read_stays_put_when_a_run_leaves_a_subagent_at_work() {
    let (mut rt, _rx, stream, family) = delegated_with_family();
    let audit = task("audit", "Audit the parser", AUDIT, "running");
    deliver(
        &mut rt,
        &family,
        json!({"subagents":[stoppable(audit.clone())]}),
    );
    let snapshot = |status: &str| {
        let mut shown = answered("t", "Live");
        let projection = &mut shown["projection"];
        let run = &mut projection["runs"][0];
        run["status"] = json!(status);
        run["completedAt"] = if status == "running" {
            Value::Null
        } else {
            json!(START)
        };
        let id = run["id"].as_str().unwrap().to_owned();
        let lines: Vec<_> = (0..80).map(|line| format!("Line {line}")).collect();
        let mut answer = message("long", "assistant_message", &id, &lines.join("\n\n"));
        answer["item"]["status"] = json!(status);
        let items = projection["visibleTurnItems"].as_array_mut().unwrap();
        items.push(item(&audit));
        items.push(answer);
        shown
    };
    let read = |rt: &Runtime<Window>| {
        rt.elements()
            .into_iter()
            .find(|e| !e.exiting && e.text.as_deref() == Some("Line 40"))
            .map(|e| e.rect[1])
    };
    deliver(&mut rt, &stream, snapshot("running"));
    for _ in 0..30 {
        rt.frame(1. / 60.);
    }
    for _ in 0..40 {
        if read(&rt).is_some_and(|y| y > 200.) {
            break;
        }
        rt.wheel(800., 400., 60.);
        rt.frame(1. / 60.);
    }
    let before = read(&rt).expect("scrolled up to line 40");
    deliver(&mut rt, &stream, snapshot("completed"));
    for _ in 0..30 {
        rt.frame(1. / 60.);
    }
    let after = read(&rt);
    assert!(
        after.is_some_and(|after| (after - before).abs() < 1.),
        "line 40 went from {before} to {after:?}"
    );
}

#[test]
fn a_wake_names_each_of_the_agents_own_subagents() {
    let (mut rt, rx, stream, family) = delegated_with_family();
    let mut tests = task("tests", "Run the tests", "thread:tests", "completed");
    tests["origin"] = json!("provider_native");
    tests["result"] = json!("VERDICT: approve\nNothing left to fix.");
    deliver(&mut rt, &family, json!({"subagents":[tests]}));
    let wake = json!({"id":"wake","type":"notification","runId":"wake-run","status":"completed","outcome":"failed",
        "source":{"kind":"subagent"},"summary":"2 subagents finished","startedAt":START,
        "threads":[{"threadId":"thread:docs","title":"Write the docs"},{"threadId":"thread:tests"}]});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":wake}}),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated",
            "payload":message("done", "assistant_message", "wake-run", "Looking.")["item"]}}),
    );
    rt.frame(0.3);
    assert!(!shows(&rt, "2 subagents finished"));
    assert!(shows(&rt, "Failed") && shows(&rt, "Finished"));
    assert!(shows(&rt, "VERDICT: approve") && !shows(&rt, "Nothing left to fix."));
    let mut stopped = task("tests", "Run the tests", "thread:tests", "interrupted");
    stopped["origin"] = json!("provider_native");
    deliver(&mut rt, &family, json!({"subagents":[stopped]}));
    rt.frame(0.3);
    assert!(shows(&rt, "Stopped") && !shows(&rt, "Finished"));
    rt.click("event-wake-tests");
    rt.frame(0.5);
    stream_of(&sent(&rx), "thread:tests");
}

#[test]
fn a_thread_its_provider_runs_says_what_it_is_and_leads_to_its_parent() {
    let (mut rt, rx) = in_the_main_view("provider");
    let family = command(&sent(&rx), "threads.subagents");
    let mut own = stoppable(task("audit", "Audit the parser", AUDIT, "running"));
    own["origin"] = json!("provider_native");
    deliver(
        &mut rt,
        family["id"].as_str().unwrap(),
        json!({"parents":[{"threadId":"t","title":"Live"}],"subagents":[own]}),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "Runs on its own"));
    assert!(rt.find("subagent-bar-time").is_some());
    rt.click("subagent-bar-stop");
    rt.frame(0.1);
    let asked = command(&sent(&rx), "threads.stopBackground");
    assert_eq!(
        asked["params"]["input"],
        json!({"threadId":"t","taskId":"audit"})
    );
    rt.click("subagent-bar-parent");
    rt.frame(0.5);
    stream_of(&sent(&rx), "t");
    assert!(shows(&rt, "The answer of Live."));
}

#[test]
fn a_file_a_subagent_names_opens_from_its_own_worktree() {
    let (mut rt, rx, _) = delegated();
    rt.click("subagent-item-audit");
    rt.frame(0.5);
    let stream = stream_of(&sent(&rx), AUDIT);
    let mut shown = child(AUDIT, "Audit the parser", "mcp");
    shown["projection"]["thread"]["worktreePath"] = json!("/worktrees/audit");
    shown["projection"]["thread"]["branch"] = json!("audit");
    shown["projection"]["visibleTurnItems"][1]["item"]["text"] =
        json!("[The parser](/worktrees/audit/src/parser.ts)");
    deliver(&mut rt, &stream, shown);
    rt.frame(0.5);
    sent(&rx);
    click_words(&mut rt, "The parser");
    rt.frame(0.5);
    let read = command(&sent(&rx), "projects.readFile");
    assert_eq!(read["params"]["input"]["cwd"], "/worktrees/audit");
}

#[test]
fn a_file_opens_beside_the_thread_on_screen_when_two_show_its_subagent() {
    let (mut rt, rx, _, family) = delegated_with_family();
    rt.click("subagent-item-audit");
    rt.frame(0.5);
    rt.click("subagent-back");
    rt.frame(0.5);
    deliver(&mut rt, &family, json!({"subagents":[nested("running")]}));
    rt.frame(0.3);
    rt.click("subagents-lexer");
    rt.frame(0.5);
    sent(&rx);
    rt.click("subagent-open-main");
    rt.frame(0.5);
    let mut lexer = child("thread:lexer", "Check the lexer", "mcp");
    lexer["projection"]["thread"]["lineage"]["parentThreadId"] = json!(AUDIT);
    lexer["projection"]["thread"]["worktreePath"] = json!("/worktrees/lexer");
    lexer["projection"]["visibleTurnItems"][1]["item"]["text"] =
        json!("[The lexer](/worktrees/lexer/src/lexer.ts)");
    let frames = sent(&rx);
    deliver(&mut rt, &stream_of(&frames, "thread:lexer"), lexer.clone());
    rt.frame(0.5);
    let family = command(&sent(&rx), "threads.subagents");
    deliver(
        &mut rt,
        family["id"].as_str().unwrap(),
        json!({"parents":[{"threadId":"t","title":"Live"},{"threadId":AUDIT,"title":"Audit the parser"}],"subagents":[]}),
    );
    rt.frame(0.3);
    rt.click("header-parent");
    rt.frame(0.5);
    let stream = stream_of(&sent(&rx), AUDIT);
    deliver(&mut rt, &stream, child(AUDIT, "Audit the parser", "mcp"));
    rt.frame(0.5);
    let family = command(&sent(&rx), "threads.subagents");
    rt.click("right-panel");
    rt.frame(0.45);
    rt.click("surface-agent");
    rt.frame(0.3);
    deliver(
        &mut rt,
        family["id"].as_str().unwrap(),
        json!({"parents":[{"threadId":"t","title":"Live"}],"subagents":[nested("running")]}),
    );
    rt.frame(0.3);
    rt.click("subagents-lexer");
    rt.frame(0.5);
    let stream = stream_of(&sent(&rx), "thread:lexer");
    deliver(&mut rt, &stream, lexer);
    rt.frame(0.5);
    sent(&rx);
    click_words(&mut rt, "The lexer");
    rt.frame(0.5);
    let read = command(&sent(&rx), "projects.readFile");
    assert_eq!(read["params"]["input"]["cwd"], "/worktrees/lexer");
}

#[test]
fn a_subagent_on_a_model_its_agent_lists_shows_that_models_name_and_effort() {
    let (mut rt, _rx, stream) = delegated();
    let mut picked = task("picked", "Pick a model", "thread:picked", "running");
    picked["providerInstanceId"] = json!("agent");
    picked["modelSelection"] =
        json!({"instanceId":"agent","model":"demo","options":[{"id":"effort","value":"high"}]});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"subagent.updated","payload":picked}}),
    );
    rt.click("subagent-item-audit");
    rt.frame(0.3);
    rt.click("subagent-back");
    rt.frame(0.3);
    assert!(shows(&rt, "Demo model · High"));
}
