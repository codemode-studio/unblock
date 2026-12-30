use super::*;

fn running_thread(queued: usize) -> Value {
    let mut runs = vec![
        json!({"id": "r1", "ordinal": 1, "status": "running", "userMessageId": "m1", "startedAt": "2026-12-15T10:00:00Z"}),
    ];
    let mut messages = vec![json!({"id": "m1", "role": "user", "text": "Initial task"})];
    for n in 2..queued + 2 {
        runs.push(json!({
            "id": format!("r{n}"), "ordinal": n, "status": "queued", "queuePosition": n - 1,
            "userMessageId": format!("m{n}"), "requestedAt": format!("2026-12-15T10:00:0{n}Z")
        }));
        messages
            .push(json!({"id": format!("m{n}"), "role": "user", "text": format!("Queued {n}")}));
    }
    json!({"kind": "snapshot", "projection": {
        "thread": {"id": "t"},
        "runs": runs,
        "messages": messages,
        "providerSessions": [{"id": "ps", "status": "ready",
            "capabilities": {"turns": {"supportsActiveSteering": true}}}],
        "visibleTurnItems": [
            {"item": {"id": "u1", "messageId": "m1", "type": "user_message", "runId": "r1", "text": "Initial task"}},
            {"item": {"id": "a1", "messageId": "m-a1", "type": "assistant_message", "runId": "r1", "text": "Reading the session code.", "status": "completed"}}
        ]
    }})
}

fn event(rt: &mut Runtime<Window>, stream: &str, kind: &str, payload: Value) {
    deliver(
        rt,
        stream,
        json!({"kind": "event", "event": {"type": kind, "payload": payload}}),
    );
}

fn open_thread(queued: usize) -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, running_thread(queued));
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();
    (rt, rx, stream)
}

fn send_with_primary(rt: &mut Runtime<Window>) {
    let enter = rune::KeyEvent {
        key: rune::Key::Enter,
        mods: rune::Mods {
            cmd: true,
            ..Default::default()
        },
    };
    rt.key(enter.clone());
    rt.key_up(enter);
    rt.frame(0.1);
}

fn count(rt: &Runtime<Window>, text: &str) -> usize {
    rt.elements()
        .iter()
        .filter(|e| !e.exiting && e.text.as_deref() == Some(text))
        .count()
}

fn listed(rt: &Runtime<Window>, runs: &[&str]) -> Vec<bool> {
    runs.iter()
        .map(|run| rt.find(&format!("queue-cancel-{run}")).is_some())
        .collect()
}

#[test]
fn queued_messages_wait_in_order_at_the_end_of_the_conversation() {
    let (mut rt, _rx, _) = open_thread(4);
    let runs = ["r2", "r3", "r4", "r5"];
    assert_eq!(listed(&rt, &runs), [true, true, false, false]);
    assert_eq!(
        element(&rt, "queue-expand").label.as_deref(),
        Some("Show all 4 queued")
    );
    rt.click("queue-expand");
    rt.frame(0.3);
    assert_eq!(listed(&rt, &runs), [true; 4]);

    let bubbles = ["m2", "m3", "m4", "m5"].map(|id| rect(&rt, &format!("user-bubble-queued-{id}")));
    assert!(bubbles.windows(2).all(|pair| pair[0][1] < pair[1][1]));
    let sent = rect(&rt, "user-bubble-u1");
    for bubble in bubbles {
        assert!(bubble[1] > sent[1]);
        assert_eq!(bubble[0] + bubble[2], sent[0] + sent[2]);
    }
    assert!(
        element(&rt, "user-bubble-queued-m2").fill.a == 0.
            && element(&rt, "user-bubble-u1").fill.a > 0.
    );
}

pub(super) fn alt_arrow(rt: &mut Runtime<Window>, key: &str, arrow: rune::Key) {
    rt.click(key);
    rt.key(rune::KeyEvent {
        key: arrow,
        mods: rune::Mods {
            alt: true,
            ..Default::default()
        },
    });
    rt.frame(0.1);
}

fn drag_by(rt: &mut Runtime<Window>, key: &str, distance: f32) -> [f32; 2] {
    let (x, y) = rt.find(key).unwrap();
    rt.pointer_down(x, y);
    for step in 1..=10 {
        rt.pointer_move(x, y + distance * step as f32 / 10.);
        rt.frame(0.016);
    }
    rt.frame(0.5);
    [x, y + distance]
}

fn moved(rx: &Receiver<Value>) -> Option<Value> {
    rx.try_iter()
        .find(|call| call["params"]["id"] == "threads.moveQueued")
}

fn in_order(rt: &Runtime<Window>, ids: [&str; 3]) -> bool {
    let tops = ids.map(|id| rect(rt, &format!("user-bubble-queued-{id}"))[1]);
    tops.is_sorted()
}

#[test]
fn a_queued_message_drops_where_it_is_dragged() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut thread = running_thread(3);
    thread["projection"]["messages"][1]["text"] = json!("Tall\n\nmessage\n\nof\n\nmany\n\nlines");
    deliver(&mut rt, &stream, thread);
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();
    let top = |rt: &Runtime<Window>, id: &str| rect(rt, &format!("user-bubble-queued-{id}"))[1];
    let (tall, short, last) = (top(&rt, "m2"), top(&rt, "m3"), top(&rt, "m4"));
    assert!(short - tall > 1.5 * (last - short));

    let [x, y] = drag_by(&mut rt, "queue-grip-r4", short - last - 10.);
    assert!((top(&rt, "m4") - (short - 10.)).abs() < 2.);
    assert!((top(&rt, "m3") - last).abs() < 20.);
    assert!((top(&rt, "m2") - tall).abs() < 1.);
    rt.pointer_up(x, y);
    rt.frame(0.5);
    let call = moved(&rx).expect("dropping moves it");
    assert_eq!(
        call["params"]["input"],
        json!({"threadId": "t", "runId": "r4", "beforeRunId": "r3"})
    );
    assert!(in_order(&rt, ["m2", "m4", "m3"]));
    receive(
        &mut rt,
        Data::from_json(&json!({"id": call["id"], "error": {"message": "Refused"}})),
    );
    rt.frame(0.5);
    assert!(in_order(&rt, ["m2", "m3", "m4"]));

    let [x, y] = drag_by(&mut rt, "queue-grip-r2", 2000.);
    assert!(top(&rt, "m2") < last + 20.);
    rt.pointer_up(x, y);
    rt.frame(0.5);
    let call = moved(&rx).expect("dropping moves it");
    assert_eq!(
        call["params"]["input"],
        json!({"threadId": "t", "runId": "r2", "beforeRunId": null})
    );
    assert!(in_order(&rt, ["m3", "m4", "m2"]));
    reply(&mut rt, &call, json!({}));
    rt.frame(0.1);
    assert!(in_order(&rt, ["m3", "m4", "m2"]));
    for (n, position) in [(3, 1), (4, 2), (2, 3)] {
        event(
            &mut rt,
            &stream,
            "run.updated",
            json!({"id": format!("r{n}"), "ordinal": n, "status": "queued", "queuePosition": position,
                "userMessageId": format!("m{n}"), "requestedAt": format!("2026-12-15T10:00:0{n}Z")}),
        );
    }
    rt.frame(0.5);
    assert!(in_order(&rt, ["m3", "m4", "m2"]));
}

#[test]
fn a_message_dropped_last_of_a_folded_queue_stays_ahead_of_the_hidden_ones() {
    let (mut rt, rx, _) = open_thread(4);
    let [x, y] = drag_by(&mut rt, "queue-grip-r2", 300.);
    rt.pointer_up(x, y);
    rt.frame(0.5);
    let call = moved(&rx).expect("dropping moves it");
    assert_eq!(
        call["params"]["input"],
        json!({"threadId": "t", "runId": "r2", "beforeRunId": "r4"})
    );
}

#[test]
fn a_drag_ends_when_the_queue_changes_under_it() {
    let (mut rt, rx, stream) = open_thread(3);
    let [x, y] = drag_by(&mut rt, "queue-grip-r4", -60.);
    event(
        &mut rt,
        &stream,
        "run.updated",
        json!({"id": "r2", "ordinal": 2, "status": "cancelled", "userMessageId": "m2"}),
    );
    rt.pointer_move(x, y - 5.);
    rt.frame(0.3);
    rt.pointer_up(x, y - 5.);
    rt.frame(0.3);
    assert!(moved(&rx).is_none());
    assert!(
        rect(&rt, "user-bubble-queued-m3")[1] < rect(&rt, "user-bubble-queued-m4")[1]
    );
}

#[test]
fn a_queued_image_shows_before_its_message_runs() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut thread = running_thread(1);
    thread["projection"]["messages"][1]["attachments"] = json!([{"type": "image", "id": "shot",
        "name": "screen.png", "mimeType": "image/png", "sizeBytes": 12}]);
    deliver(&mut rt, &stream, thread);
    rt.frame(0.3);
    assert!(rt.find("user-att-file-queued-m2-0").is_some());
    let list = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "threads.media")
        .expect("queued files are located");
    reply(
        &mut rt,
        &list,
        json!({"hasMore": false, "media": [], "queued": [{"name": "screen.png", "kind": "image",
            "path": "/files/shot.png", "attachmentId": "shot", "sizeBytes": 12, "modifiedAt": 1}]}),
    );
    rt.frame(0.3);
    assert!(rt.find("user-att-img-queued-m2-0").is_some());
    assert!(rt.find("user-att-file-queued-m2-0").is_none());
}

#[test]
fn a_message_sent_to_the_queue_holds_its_place_until_it_runs() {
    let (mut rt, rx, stream) = open_thread(0);
    rt.click("composer-t");
    rt.paste("Then write the tests");
    send_with_primary(&mut rt);
    let send = rx.try_recv().unwrap();
    let id = "sent:1";
    let waiting = |rt: &Runtime<Window>| {
        let bubbles: Vec<_> = rt
            .elements()
            .into_iter()
            .filter(|e| {
                !e.exiting
                    && e.key
                        .as_deref()
                        .is_some_and(|key| key.starts_with("user-bubble-queued-"))
            })
            .map(|e| e.rect)
            .collect();
        assert!(bubbles.len() < 2, "{bubbles:?}");
        bubbles.first().copied()
    };
    let at = waiting(&rt);
    assert!(at.is_some());
    let holds = |rt: &Runtime<Window>, step: &str| {
        assert_eq!(count(rt, "Then write the tests"), 1, "{step}");
        assert_eq!(waiting(rt), at, "{step}");
    };

    let run = |status: &str| {
        json!({"id": "q", "ordinal": 2, "status": status, "queuePosition": 1,
            "userMessageId": id, "requestedAt": "2026-12-15T10:00:02Z"})
    };
    let item = |status: &str| {
        json!({"id": "uq", "type": "user_message", "runId": "q", "messageId": id,
            "text": "Then write the tests", "inputIntent": "queued_turn", "status": status})
    };
    let message = json!({"id": id, "role": "user", "text": "Then write the tests"});
    event(&mut rt, &stream, "message.updated", message);
    holds(&rt, "message");
    event(&mut rt, &stream, "run.created", run("queued"));
    holds(&rt, "run");
    event(&mut rt, &stream, "turn-item.updated", item("pending"));
    holds(&rt, "item");
    reply(
        &mut rt,
        &send,
        json!({"messageId": id, "delivery": "queued", "runId": "q"}),
    );
    rt.frame(0.1);
    holds(&rt, "reply");

    event(
        &mut rt,
        &stream,
        "run.updated",
        json!({"id": "r1", "ordinal": 1, "status": "completed", "userMessageId": "m1"}),
    );
    assert_eq!(count(&rt, "Then write the tests"), 1);
    event(&mut rt, &stream, "run.updated", run("running"));
    assert_eq!(count(&rt, "Then write the tests"), 1, "started");
    assert!(waiting(&rt).is_none());
    event(&mut rt, &stream, "turn-item.updated", item("completed"));
    assert_eq!(count(&rt, "Then write the tests"), 1, "sent");
}

#[test]
fn the_reply_can_arrive_before_the_queued_run() {
    let (mut rt, rx, stream) = open_thread(0);
    rt.click("composer-t");
    rt.paste("Then write the tests");
    send_with_primary(&mut rt);
    let send = rx.try_recv().unwrap();
    let id = "sent:1";
    reply(
        &mut rt,
        &send,
        json!({"messageId": id, "delivery": "queued", "runId": "q"}),
    );
    rt.frame(0.1);
    assert_eq!(count(&rt, "Then write the tests"), 1);
    event(
        &mut rt,
        &stream,
        "message.updated",
        json!({"id": id, "role": "user", "text": "Then write the tests"}),
    );
    event(
        &mut rt,
        &stream,
        "run.created",
        json!({"id": "q", "ordinal": 2, "status": "queued", "userMessageId": id}),
    );
    assert_eq!(count(&rt, "Then write the tests"), 1);
    assert!(rt.find("queue-cancel-q").is_some());
}

#[test]
fn primary_enter_in_an_empty_composer_sends_the_next_message_now() {
    let (mut rt, rx, stream) = open_thread(2);
    rt.click("composer-t");
    press(&mut rt, rune::Key::Enter);
    assert!(rx.try_recv().is_err(), "a blank Enter does nothing");
    send_with_primary(&mut rt);
    let steer = rx.try_recv().unwrap();
    assert_eq!(
        steer["params"],
        json!({"id": "threads.steerQueued", "input": {"threadId": "t", "runId": "r2", "targetRunId": "r1"}})
    );
    reply(&mut rt, &steer, json!({}));

    event(
        &mut rt,
        &stream,
        "run.updated",
        json!({"id": "r2", "ordinal": 2, "status": "cancelled", "userMessageId": "m2"}),
    );
    event(
        &mut rt,
        &stream,
        "run.updated",
        json!({"id": "r1", "ordinal": 1, "status": "completed", "userMessageId": "m1"}),
    );
    send_with_primary(&mut rt);
    assert_eq!(
        rx.try_iter()
            .find(|f| f["params"]["id"] == "threads.startQueued")
            .unwrap()["params"]["input"],
        json!({"threadId": "t", "runId": "r3"})
    );
}

#[test]
fn an_edit_happens_in_the_bubble_and_keeps_its_text_until_it_is_saved() {
    let (mut rt, rx, stream) = open_thread(2);
    rt.click("queue-edit-r2");
    rt.frame(0.1);
    rt.paste(" with cookies");
    rt.frame(0.1);
    assert!(rt.find("queue-cancel-r2").is_none() && rt.find("queue-cancel-r3").is_some());
    press(&mut rt, rune::Key::Enter);
    let edit = rx.try_recv().unwrap();
    assert_eq!(
        edit["params"]["input"],
        json!({"threadId": "t", "runId": "r2", "text": "Queued 2 with cookies"})
    );
    reply(&mut rt, &edit, json!({}));
    rt.frame(0.1);
    assert_eq!(count(&rt, "Queued 2"), 0, "the old text must not come back");
    event(
        &mut rt,
        &stream,
        "message.updated",
        json!({"id": "m2", "role": "user", "text": "Queued 2 with cookies"}),
    );
    rt.frame(0.1);
    assert!(rt.find("queue-editor-r2").is_none() && rt.find("queue-stale-notice").is_none());
    assert_eq!(count(&rt, "Queued 2 with cookies"), 1);

    rt.click("queue-edit-r2");
    rt.frame(0.1);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.1);
    assert!(rt.find("queue-editor-r2").is_none());
    assert!(rx.try_recv().is_err());
}

#[test]
fn a_queued_message_with_only_files_shows_them() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut thread = running_thread(1);
    let queued = &mut thread["projection"]["messages"][1];
    queued["text"] = json!("");
    queued["attachments"] = json!([
        {"type":"file","id":"t-2-mp4","name":"recording.mp4","mimeType":"video/mp4","sizeBytes":9}
    ]);
    deliver(&mut rt, &stream, thread);
    rt.frame(0.3);
    assert!(rt.find("queue-cancel-r2").is_some());
    assert!(shows(&rt, "recording.mp4"));
}
