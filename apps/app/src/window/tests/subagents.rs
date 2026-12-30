use super::side_chats::{START, answered, command, message, sent, unique_keys};
use super::*;

const AUDIT: &str = "thread:audit";

fn task(id: &str, title: &str, child: &str, status: &str) -> Value {
    json!({"id":id,"childThreadId":child,"origin":"app_owned","driver":"codex","providerInstanceId":"codex",
        "title":title,"prompt":title,"model":"gpt-5.6-sol","status":status,"result":null,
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
    let read = command(&sent(&rx), "threads.lineage");
    assert_eq!(read["params"]["input"]["threadId"], "t");
    let older = task("docs", "Write the docs", "thread:docs", "failed");
    reply(
        &mut rt,
        &read,
        json!({"parents":[],"subagents":[audit, older],"total":2}),
    );
    rt.frame(0.3);
    (rt, rx, stream)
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
