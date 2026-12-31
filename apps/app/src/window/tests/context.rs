use super::*;

fn context_calls(rx: &Receiver<Value>) -> Vec<Value> {
    rx.try_iter()
        .filter(|call| call["params"]["id"] == "threads.context")
        .collect()
}

fn thread_using(tokens: u32, status: &str) -> Value {
    json!({"kind":"snapshot","projection":{
        "thread":{"id":"t","activeProviderThreadId":"main",
            "modelSelection":{"instanceId":"scripted","model":"scripted-model"}},
        "providerThreads":[{"id":"main","appThreadId":"t","updatedAt":"2026-12-15T16:27:01.650Z",
            "contextUsage":{"usedTokens":tokens,"maxTokens":200_000}}],
        "runs":[{"id":"r","status":status}],
        "visibleTurnItems":[{"position":1,"visibility":"local","sourceThreadId":"t","sourceItemId":"asked","item":{
            "id":"asked","type":"user_message","messageId":"m","text":"Resume the upload","ordinal":1,"attachments":[]}}]
    }})
}

fn filled(tool: u32) -> Value {
    json!({"usedTokens":tool + 12_000,"maxTokens":200_000,"cacheExpiresAt":"2020-01-01T00:00:00.000Z",
        "turns":[{"runId":"r","itemId":"asked","text":"Resume the upload","usedTokens":tool + 12_000,
            "addedTokens":tool + 12_000,"inputTokens":100_000,"cachedTokens":93_900}],
        "parts":[
            {"id":"tool:Bash","group":"tools","name":"Bash","tokens":tool},
            {"id":"skills","group":"setup","name":"Skills","tokens":12_000,"items":[
                {"name":"verify","tokens":8_000,"path":"/skills/verify/SKILL.md"},
                {"name":"Names and descriptions","tokens":4_000}]}]})
}

fn open_context(status: &str) -> (Runtime<Window>, Receiver<Value>, String, String) {
    let (mut rt, rx) = live_runtime();
    let (stream, agents) = follow_thread(&mut rt, &rx);
    answer_projects(&mut rt, &rx);
    deliver(&mut rt, &stream, thread_using(32_000, status));
    deliver(
        &mut rt,
        &agents,
        json!([{"id":"scripted","driver":"scripted","available":true,"compactsContext":true}]),
    );
    context_calls(&rx);
    rt.click("context");
    rt.frame(0.5);
    (rt, rx, stream, agents)
}

#[test]
fn the_context_meter_opens_what_fills_the_context_and_reads_it_again_as_it_grows() {
    let (mut rt, rx, stream, _) = open_context("completed");
    let calls = context_calls(&rx);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["params"]["input"], json!({"threadId":"t"}));
    assert!(
        shows(&rt, "16%"),
        "the last known fill shows while it reads"
    );
    reply(&mut rt, &calls[0], filled(20_000));
    rt.frame(0.3);
    for text in ["93%", "Expired", "Bash", "verify", "Names and descriptions"] {
        assert!(shows(&rt, text), "missing {text}");
    }
    assert!(
        rt.find("context-tile-tool:Bash").is_some() && rt.find("context-tile-skills").is_some()
    );

    rt.click("context-part-skills");
    rt.frame(0.3);
    assert!(!shows(&rt, "verify"));
    rt.click("context-part-skills");
    rt.frame(0.3);

    deliver(&mut rt, &stream, thread_using(62_000, "completed"));
    let again = context_calls(&rx);
    assert_eq!(again.len(), 1, "a fuller context is read again");
    reply(&mut rt, &again[0], filled(50_000));
    rt.frame(0.3);
    assert!(shows(&rt, "31%") && shows(&rt, "50K"));

    rt.click("context-part-skills-0");
    rt.frame(0.3);
    let read = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "projects.readFile")
        .expect("a skill opens its file");
    assert_eq!(
        read["params"]["input"],
        json!({"cwd":"/skills/verify","relativePath":"SKILL.md"})
    );
}

#[test]
fn a_context_that_cannot_be_read_says_why_and_is_read_again_on_request() {
    let (mut rt, rx, ..) = open_context("completed");
    let call = context_calls(&rx).remove(0);
    receive(
        &mut rt,
        Data::from_json(&json!({"id":call["id"],"error":{"message":"The kernel is busy."}})),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "The kernel is busy.") && shows(&rt, "16%"));
    rt.click("context-retry");
    let call = context_calls(&rx).remove(0);
    reply(&mut rt, &call, filled(20_000));
    rt.frame(0.3);
    assert!(!shows(&rt, "The kernel is busy.") && shows(&rt, "Bash"));
}

#[test]
fn the_context_tab_compacts_an_idle_thread_and_says_what_that_does() {
    let (mut rt, rx, stream, _) = open_context("completed");
    let call = context_calls(&rx).remove(0);
    reply(&mut rt, &call, filled(20_000));
    rt.frame(0.3);
    let [x, y, w, h] = rect(&rt, "context-compact");
    rt.pointer_move(x + w / 2., y + h / 2.);
    rt.frame(0.);
    rt.frame(0.6);
    assert_eq!(
        rt.help_tooltip().map(|(text, _)| text),
        Some("Replace the conversation so far with a summary")
    );
    rt.click("context-compact");
    let sent = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "threads.send")
        .expect("compact the thread");
    assert_eq!(sent["params"]["input"]["text"], "/compact");
    reply(&mut rt, &sent, json!({"runId":"r2"}));
    deliver(&mut rt, &stream, thread_using(32_000, "running"));
    rt.frame(0.3);
    assert!(!element(&rt, "context-compact").focusable);
}

fn happened(kind: &str, payload: Value) -> Value {
    json!({"kind":"event","event":{"type":kind,"payload":payload}})
}

#[test]
fn the_context_tab_reads_a_turns_totals_once_it_ends() {
    let (mut rt, rx, stream, _) = open_context("completed");
    let call = context_calls(&rx).remove(0);
    reply(&mut rt, &call, filled(20_000));
    deliver(
        &mut rt,
        &stream,
        happened(
            "provider-turn.updated",
            json!({"id":"turn","providerThreadId":"main","nodeId":"root","runAttemptId":"attempt",
                "status":"completed","turnTokenUsage":{"inputTokens":100_000,"cachedInputTokens":50_000}}),
        ),
    );
    let call = context_calls(&rx).remove(0);
    let mut ended = filled(20_000);
    ended["turns"][0]["cachedTokens"] = json!(50_000);
    reply(&mut rt, &call, ended);
    rt.frame(0.3);
    assert!(shows(&rt, "50%") && !shows(&rt, "93%"));
}

#[test]
fn an_agent_that_only_says_what_its_turns_cached_keeps_them_through_a_compaction() {
    let (mut rt, rx, stream, _) = open_context("completed");
    let call = context_calls(&rx).remove(0);
    let turn = json!({"runId":"r","itemId":"asked","text":"Resume the upload",
        "inputTokens":100_000,"cachedTokens":93_900});
    let held = json!({"usedTokens":32_000,"maxTokens":200_000,"turns":[turn],"parts":null});
    reply(&mut rt, &call, held);
    rt.frame(0.3);
    assert!(shows(&rt, "16%") && shows(&rt, "93%") && shows(&rt, "Cache hit by turn"));
    assert!(rt.find("context-chart-kind").is_none());

    let at = "2026-12-15T16:30:00.000Z";
    deliver(
        &mut rt,
        &stream,
        happened(
            "turn-item.updated",
            json!({"id":"c","runId":"r","ordinal":9,"type":"compaction","status":"completed",
                "providerThreadId":"main","completedAt":at,"updatedAt":at}),
        ),
    );
    rt.frame(0.3);
    assert!(!shows(&rt, "16%"), "how full it is isn't known any more");
    assert!(rt.find("context-turn-r").is_some() && rt.find("context-compact").is_some());
}
