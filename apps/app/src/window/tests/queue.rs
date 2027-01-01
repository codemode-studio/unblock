use super::*;

pub(super) fn running_thread(queued: usize) -> Value {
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

pub(super) fn open_thread(queued: usize) -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, running_thread(queued));
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();
    if queued > 0 {
        unfold(&mut rt);
    }
    (rt, rx, stream)
}

pub(super) fn unfold(rt: &mut Runtime<Window>) {
    rt.click("island-toggle");
    rt.frame(0.5);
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

#[test]
fn the_working_pill_counts_the_queue_and_opens_to_it_in_order() {
    let (mut rt, _rx, stream) = open_thread(0);
    deliver(&mut rt, &stream, running_thread(6));
    rt.frame(0.5);
    assert!(shows(&rt, "Working") && shows(&rt, "6 queued"));
    assert!(rt.find("queue-list").is_none());
    assert_eq!(
        count(&rt, "Queued 2"),
        0,
        "nothing waits in the conversation"
    );

    unfold(&mut rt);
    let rows = [2, 3, 4, 5, 6, 7].map(|n| rect(&rt, &format!("queue-row-r{n}")));
    assert!(rows.windows(2).all(|pair| pair[0][1] + 34. == pair[1][1]));
    let (list, line) = (rect(&rt, "queue-list"), rect(&rt, "working-pill"));
    assert!(list[3] < rows.len() as f32 * 34., "a long queue scrolls");
    assert!(list[1] + list[3] <= line[1] && line[2] == 440.);

    for n in 2..8 {
        event(
            &mut rt,
            &stream,
            "run.updated",
            json!({"id": format!("r{n}"), "ordinal": n, "status": "cancelled", "userMessageId": format!("m{n}")}),
        );
    }
    rt.frame(0.5);
    assert!(rt.find("island-body").is_none(), "an empty queue folds");
    assert_eq!(rect(&rt, "island")[3], 36.);
    event(
        &mut rt,
        &stream,
        "run.updated",
        json!({"id": "r2", "ordinal": 2, "status": "queued", "queuePosition": 1, "userMessageId": "m2"}),
    );
    rt.frame(0.5);
    assert!(shows(&rt, "1 queued") && rt.find("queue-list").is_none());
}

#[test]
fn an_approval_folds_the_open_queue() {
    let (mut rt, _rx, stream) = open_thread(2);
    let approval = |status: &str| {
        json!({"id":"ap","runId":"r1","type":"approval_request","status":status,
            "requestId":"req","requestKind":"command","prompt":"Run `git push`?"})
    };
    event(&mut rt, &stream, "turn-item.updated", approval("waiting"));
    rt.frame(0.5);
    assert!(rt.find("decide-accept").is_some() && shows(&rt, "2 queued"));
    assert!(rt.find("queue-list").is_none());
    event(&mut rt, &stream, "turn-item.updated", approval("completed"));
    rt.frame(0.5);
    assert!(shows(&rt, "2 queued") && rt.find("queue-list").is_none());
}

#[test]
fn a_row_shows_its_actions_wherever_the_pointer_is() {
    let (mut rt, _rx, _) = open_thread(2);
    let [x, y, w, h] = rect(&rt, "queue-row-r3");
    for at in [0.05, 0.3, 0.6] {
        rt.pointer_move(1., 1.);
        rt.frame(0.3);
        assert_eq!(element(&rt, "queue-cancel-r3").opacity, 0.);
        rt.pointer_move(x + w * at, y + h / 2.);
        rt.frame(0.3);
        assert_eq!(
            ["queue-cancel-r2", "queue-cancel-r3"].map(|key| element(&rt, key).opacity),
            [0., 1.],
            "pointer at {at} of the row"
        );
    }
    for run in ["r2", "r3"] {
        let [edit, cancel, send] =
            ["edit", "cancel", "send"].map(|action| rect(&rt, &format!("queue-{action}-{run}")));
        let gaps = [cancel[0] - edit[0] - edit[2], send[0] - cancel[0] - cancel[2]];
        assert_eq!(gaps, [4., 4.], "the actions of {run}");
    }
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

pub(super) fn drag_by(rt: &mut Runtime<Window>, key: &str, distance: f32) -> [f32; 2] {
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
    let tops = ids.map(|id| rect(rt, &format!("queue-row-{id}"))[1]);
    tops.is_sorted()
}

#[test]
fn a_queued_message_drops_where_it_is_dragged() {
    let (mut rt, rx, stream) = open_thread(3);
    let top = |rt: &Runtime<Window>, id: &str| rect(rt, &format!("queue-row-{id}"))[1];
    let (first, second, last) = (top(&rt, "r2"), top(&rt, "r3"), top(&rt, "r4"));

    let [x, y] = drag_by(&mut rt, "queue-grip-r4", second - last - 10.);
    assert!((top(&rt, "r4") - (second - 10.)).abs() < 2.);
    assert!((top(&rt, "r3") - last).abs() < 20.);
    assert!((top(&rt, "r2") - first).abs() < 1.);
    rt.pointer_up(x, y);
    rt.frame(0.5);
    let call = moved(&rx).expect("dropping moves it");
    assert_eq!(
        call["params"]["input"],
        json!({"threadId": "t", "runId": "r4", "beforeRunId": "r3"})
    );
    assert!(in_order(&rt, ["r2", "r4", "r3"]));
    receive(
        &mut rt,
        Data::from_json(&json!({"id": call["id"], "error": {"message": "Refused"}})),
    );
    rt.frame(0.5);
    assert!(in_order(&rt, ["r2", "r3", "r4"]));

    let [x, y] = drag_by(&mut rt, "queue-grip-r2", 2000.);
    assert!(top(&rt, "r2") < last + 20.);
    rt.pointer_up(x, y);
    rt.frame(0.5);
    let call = moved(&rx).expect("dropping moves it");
    assert_eq!(
        call["params"]["input"],
        json!({"threadId": "t", "runId": "r2", "beforeRunId": null})
    );
    assert!(in_order(&rt, ["r3", "r4", "r2"]));
    reply(&mut rt, &call, json!({}));
    rt.frame(0.1);
    assert!(in_order(&rt, ["r3", "r4", "r2"]));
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
    assert!(in_order(&rt, ["r3", "r4", "r2"]));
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
    assert!(rect(&rt, "queue-row-r3")[1] < rect(&rt, "queue-row-r4")[1]);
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
    unfold(&mut rt);
    let place = rect(&rt, "queue-image-r2-0");
    let folder = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/project-icons");
    let shot = format!("{folder}/monodrive.png");
    assert!(rt.find("queue-image-empty-r2-0").is_some());
    let list = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "threads.media")
        .expect("queued files are located");
    reply(
        &mut rt,
        &list,
        json!({"hasMore": false, "media": [], "queued": [{"name": "screen.png", "kind": "image",
            "path": shot, "attachmentId": "shot", "sizeBytes": 12, "modifiedAt": 1}]}),
    );
    rt.frame(0.1);
    let image =
        crate::images::resolve_image(&format!("{shot}?1"), Some(folder)).expect("an image source");
    while !image.is_ready() {
        std::thread::yield_now();
    }
    rt.frame(0.1);
    rt.frame(0.1);
    assert!(rt.find("queue-image-empty-r2-0").is_none());
    assert_eq!(rect(&rt, "queue-image-r2-0"), place);
    assert!(shows(&rt, "Queued 2"));

    rt.click("queue-edit-r2");
    rt.frame(0.1);
    rt.frame(0.1);
    assert!(rt.find("attachment-preview-0").is_some());
    assert_eq!(
        count(&rt, "screen.png"),
        0,
        "the picture stands for its name"
    );
}

#[test]
fn a_message_sent_to_the_queue_holds_its_place_until_it_runs() {
    let (mut rt, rx, stream) = open_thread(0);
    rt.click("composer-t");
    rt.paste("Then write the tests");
    send_with_primary(&mut rt);
    let send = rx.try_recv().unwrap();
    let id = "sent:1";
    rt.frame(0.5);
    assert!(shows(&rt, "1 queued"));
    unfold(&mut rt);
    let waiting = |rt: &Runtime<Window>| {
        let rows: Vec<_> = rt
            .elements()
            .into_iter()
            .filter(|e| {
                !e.exiting
                    && e.key
                        .as_deref()
                        .is_some_and(|key| key.starts_with("queue-row-"))
            })
            .map(|e| e.rect)
            .collect();
        assert!(rows.len() < 2, "{rows:?}");
        rows.first().copied()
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
    unfold(&mut rt);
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

fn field_text(rt: &Runtime<Window>) -> String {
    let (_, edit) = rt
        .state
        .text_fields
        .iter()
        .find(|(key, _)| key.starts_with("queued-edit-"))
        .expect("the composer holds the queued message");
    edit.text.clone()
}

fn draft_text(rt: &Runtime<Window>) -> Option<&str> {
    let draft = rt.state.text_fields.get("composer-t");
    draft.map(|edit| edit.text.as_str())
}

#[test]
fn a_queued_message_is_edited_in_the_composer_and_the_draft_comes_back() {
    let (mut rt, rx, stream) = open_thread(2);
    rt.click("composer-t");
    rt.paste("My next idea");
    rt.click("queue-edit-r2");
    rt.frame(0.1);
    assert!(shows(&rt, "Editing queued message"));
    assert_eq!(field_text(&rt), "Queued 2");
    assert!(rt.find("queue-cancel-r2").is_none() && rt.find("queue-cancel-r3").is_some());
    rt.paste(" with cookies");
    rt.frame(0.1);
    press(&mut rt, rune::Key::Enter);
    let edit = rx.try_recv().unwrap();
    assert_eq!(
        edit["params"],
        json!({"id": "threads.editQueued",
            "input": {"threadId": "t", "runId": "r2", "text": "Queued 2 with cookies"}})
    );
    reply(&mut rt, &edit, json!({}));
    rt.frame(0.1);
    event(
        &mut rt,
        &stream,
        "message.updated",
        json!({"id": "m2", "role": "user", "text": "Queued 2 with cookies"}),
    );
    rt.frame(0.1);
    assert!(rt.find("queued-edit-bar").is_none());
    assert_eq!(count(&rt, "Queued 2 with cookies"), 1);
    assert_eq!(draft_text(&rt), Some("My next idea"));

    rt.click("queue-edit-r2");
    rt.frame(0.1);
    rt.paste(" and more");
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.1);
    rt.frame(0.1);
    assert!(rt.find("queued-edit-bar").is_none());
    assert_eq!(count(&rt, "Queued 2 with cookies"), 1);
    rt.paste(", or two");
    rt.frame(0.1);
    assert_eq!(draft_text(&rt), Some("My next idea, or two"));
    assert!(rx.try_recv().is_err());
}

#[test]
fn a_file_is_picked_from_the_menu_into_a_queued_message() {
    let (mut rt, rx, _) = open_thread(1);
    rt.click("queue-edit-r2");
    rt.frame(0.1);
    terminal::types(&mut rt, " in @que");
    references::answer_files(&mut rt, &rx, &["src/queue.ts"]);
    terminal::until(&mut rt, "the menu", |rt| rt.find("reference-0").is_some());
    press(&mut rt, rune::Key::Enter);
    terminal::until(&mut rt, "the file", |rt| {
        field_text(rt) == "Queued 2 in queue.ts "
    });
    press(&mut rt, rune::Key::Enter);
    let edit = panel::next_call(&rx, "threads.editQueued");
    assert_eq!(
        edit["params"]["input"]["text"],
        "Queued 2 in [queue.ts](src/queue.ts)"
    );
}

fn file(id: &str) -> Value {
    json!({"type": "file", "id": id, "name": format!("{id}.txt"), "mimeType": "text/plain", "sizeBytes": 9})
}

/// A queued message that says `text`, being edited after the first of its two files came off.
fn file_taken_off(text: &str) -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut thread = running_thread(1);
    let message = &mut thread["projection"]["messages"][1];
    message["text"] = json!(text);
    message["attachments"] = json!([file("first"), file("second")]);
    deliver(&mut rt, &stream, thread);
    rt.frame(0.3);
    unfold(&mut rt);
    let _ = rx.try_iter().collect::<Vec<_>>();
    rt.click("queue-edit-r2");
    rt.frame(0.1);
    rt.click("remove-attachment-0");
    rt.frame(0.1);
    (rt, rx, stream)
}

#[test]
fn files_come_off_a_queued_message_in_the_composer() {
    let (mut rt, rx, _) = file_taken_off("Queued 2");
    assert!(rt.find("attachment-1").is_none() && shows(&rt, "second.txt"));
    rt.click("composer-t");

    press(&mut rt, rune::Key::Enter);
    let edit = rx.try_recv().unwrap();
    assert_eq!(
        edit["params"]["input"],
        json!({"threadId": "t", "runId": "r2", "text": "Queued 2", "attachments": ["second"]})
    );
    receive(
        &mut rt,
        Data::from_json(&json!({"id": edit["id"], "error": {"message": "Refused"}})),
    );
    rt.frame(0.1);
    assert!(rt.find("queued-edit-bar").is_some() && shows(&rt, "second.txt"));

    offline(&mut rt);
    let stream = connect(&mut rt, &rx);
    let mut thread = running_thread(1);
    thread["projection"]["messages"][1]["attachments"] = json!([file("first"), file("second")]);
    deliver(&mut rt, &stream, thread);
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();
    press(&mut rt, rune::Key::Enter);
    let edit = rx.try_recv().unwrap();
    assert_eq!(edit["params"]["input"]["attachments"], json!(["second"]));
    reply(&mut rt, &edit, json!({}));
    event(
        &mut rt,
        &stream,
        "message.updated",
        json!({"id": "m2", "role": "user", "text": "Queued 2", "attachments": [file("second")]}),
    );
    rt.frame(0.1);
    assert!(rt.find("queued-edit-bar").is_none() && rt.find("attachment-0").is_none());
}

#[test]
fn taking_a_file_off_leaves_the_text_as_it_was() {
    let text = "    let queue = 2;\n\n";
    let (mut rt, rx, _) = file_taken_off(text);
    rt.click("composer-t");
    press(&mut rt, rune::Key::Enter);
    let edit = panel::next_call(&rx, "threads.editQueued");
    assert_eq!(
        edit["params"]["input"],
        json!({"threadId": "t", "runId": "r2", "text": text, "attachments": ["second"]})
    );
}

#[test]
fn a_refused_edit_stays_when_someone_else_changes_the_files() {
    let (mut rt, rx, stream) = file_taken_off("Queued 2");
    rt.click("composer-t");
    press(&mut rt, rune::Key::Enter);
    let edit = panel::next_call(&rx, "threads.editQueued");
    receive(
        &mut rt,
        Data::from_json(&json!({"id": edit["id"], "error": {"message": "Refused"}})),
    );
    event(
        &mut rt,
        &stream,
        "message.updated",
        json!({"id": "m2", "role": "user", "text": "Queued 2", "attachments": [file("first")]}),
    );
    rt.frame(0.1);
    assert!(shows(&rt, "Changed while you were editing"));
    assert!(rt.find("attachment-0").is_some() && shows(&rt, "second.txt"));
}

#[test]
fn a_reply_picked_during_an_edit_goes_when_it_is_cancelled() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, dock::queued_thread(false, 1));
    rt.frame(0.3);
    unfold(&mut rt);
    rt.click("queue-edit-r2");
    rt.frame(0.1);
    rt.click("reply-msg-a1");
    rt.frame(0.3);
    assert!(rt.find("composer-reply-bar").is_some());
    rt.click("composer-t");
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    assert!(rt.find("queued-edit-bar").is_none() && rt.find("composer-reply-bar").is_none());
}

#[test]
fn an_edit_saved_as_the_connection_drops_closes_on_reconnect() {
    let (mut rt, rx, _) = open_thread(1);
    rt.click("queue-edit-r2");
    rt.frame(0.1);
    rt.paste(" with cookies");
    press(&mut rt, rune::Key::Enter);
    assert_eq!(rx.try_recv().unwrap()["params"]["id"], "threads.editQueued");
    offline(&mut rt);
    rt.frame(0.1);
    assert!(rt.find("queued-edit-bar").is_some());
    let stream = connect(&mut rt, &rx);
    let mut thread = running_thread(1);
    thread["projection"]["messages"][1]["text"] = json!("Queued 2 with cookies");
    deliver(&mut rt, &stream, thread);
    rt.frame(0.3);
    assert!(rt.find("queued-edit-bar").is_none());
    assert_eq!(count(&rt, "Queued 2 with cookies"), 1);
}

#[test]
fn what_is_typed_after_a_save_stays_and_is_saved_next() {
    let (mut rt, rx) = live_runtime();
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(std::sync::Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, running_thread(1));
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();
    unfold(&mut rt);
    rt.click("queue-edit-r2");
    rt.frame(0.1);
    conversation::attach_svg(&mut rt, &rx, &ready);
    rt.click("composer-t");
    rt.paste(" with cookies");
    press(&mut rt, rune::Key::Enter);
    let save = panel::next_call(&rx, "threads.editQueued");
    assert_eq!(save["params"]["input"]["attachments"], json!(["att-1"]));
    rt.paste(" and tea");
    rt.frame(0.1);
    event(
        &mut rt,
        &stream,
        "message.updated",
        json!({"id": "m2", "role": "user", "text": "Queued 2 with cookies", "attachments": [
            {"type": "file", "id": "t-att-1", "name": "github.svg", "mimeType": "image/svg+xml", "sizeBytes": 9}
        ]}),
    );
    reply(&mut rt, &save, json!({}));
    rt.frame(0.1);
    assert!(shows(&rt, "Editing queued message"));
    assert_eq!(field_text(&rt), "Queued 2 with cookies and tea");
    press(&mut rt, rune::Key::Enter);
    let save = panel::next_call(&rx, "threads.editQueued");
    assert_eq!(
        save["params"]["input"],
        json!({"threadId": "t", "runId": "r2", "text": "Queued 2 with cookies and tea"})
    );
}

#[test]
fn an_edit_whose_message_already_ran_is_sent_as_a_new_one() {
    let (mut rt, rx, stream) = open_thread(2);
    let started = |id: &str, n: u8| json!({"id": id, "ordinal": n, "status": "running", "userMessageId": format!("m{n}")});
    rt.click("queue-edit-r2");
    rt.frame(0.1);
    event(&mut rt, &stream, "run.updated", started("r2", 2));
    rt.frame(0.1);
    assert!(rt.find("queued-edit-bar").is_none(), "nothing was changed");

    rt.click("queue-edit-r3");
    rt.frame(0.1);
    rt.paste(" and the docs");
    rt.frame(0.1);
    event(&mut rt, &stream, "run.updated", started("r3", 3));
    rt.frame(0.1);
    assert!(shows(&rt, "No longer in the queue"));
    assert_eq!(field_text(&rt), "Queued 3 and the docs");
    press(&mut rt, rune::Key::Enter);
    let send = rx.try_recv().unwrap();
    assert_eq!(send["params"]["id"], "threads.send");
    assert_eq!(send["params"]["input"]["text"], "Queued 3 and the docs");
    rt.frame(0.1);
    assert!(rt.find("queued-edit-bar").is_none());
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
    unfold(&mut rt);
    assert!(rt.find("queue-cancel-r2").is_some());
    assert!(shows(&rt, "recording.mp4"));
}
