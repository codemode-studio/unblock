use super::*;

fn queued_thread(held: bool, queued: usize) -> Value {
    let mut runs = vec![
        json!({"id": "r1", "ordinal": 1, "status": "completed", "userMessageId": "m1", "completedAt": "2026-12-15T10:00:00Z"}),
    ];
    let mut messages = vec![json!({"id": "m1", "role": "user", "text": "Initial task"})];
    for n in 2..queued + 2 {
        runs.push(json!({
            "id": format!("r{n}"), "ordinal": n, "status": "queued", "queuePosition": n - 1,
            "queueHeld": held && n == 2, "userMessageId": format!("m{n}"),
            "requestedAt": format!("2026-12-15T10:00:0{n}Z")
        }));
        messages
            .push(json!({"id": format!("m{n}"), "role": "user", "text": format!("Queued {n}")}));
    }
    json!({"kind": "snapshot", "projection": {
        "thread": {"id": "t"},
        "runs": runs,
        "messages": messages,
        "visibleTurnItems": [
            {"item": {"id": "u1", "messageId": "m1", "type": "user_message", "runId": "r1", "text": "Initial task"}},
            {"item": {"id": "a1", "messageId": "m-a1", "type": "assistant_message", "phase": "final_answer", "runId": "r1", "text": "Cache the session token in memory.", "status": "completed", "streaming": false, "completedAt": "2026-12-15T10:00:00Z"}}
        ]
    }})
}

fn inside(rt: &Runtime<Window>, parent: &str, child: &str) -> bool {
    element(rt, child)
        .path
        .starts_with(&format!("{}/", element(rt, parent).path))
}

#[test]
fn the_most_urgent_state_is_the_pill_and_the_rest_open_above_it() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, queued_thread(true, 1));
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();

    rt.click("reply-msg-a1");
    rt.frame(0.1);
    rt.click("attach");
    rt.frame(0.1);
    rt.resolve_file_dialog_files(Some(vec!["unused".into(); 101]))
        .unwrap();
    rt.frame(0.3);
    assert!(shows(&rt, "1 queued") && shows(&rt, "1 more"));
    assert!(rt.find("queue-paused").is_none(), "the pill shows one state");
    rt.click("island-toggle");
    rt.frame(0.3);
    rt.click("queue-cancel-r2");
    rt.frame(0.1);
    let cancel = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.cancelQueued")
        .expect("threads.cancelQueued");
    receive(
        &mut rt,
        Data::from_json(&json!({"id": cancel["id"], "error": {"message": "Queue locked"}})),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "Queue locked"), "a new error takes the pill");
    rt.click("island-toggle");
    rt.frame(0.5);

    let order = [
        "queue-tray",
        "queue-paused",
        "attachment-error",
        "queue-error",
        "composer-reply-bar",
        "composer",
    ];
    let tops = order.map(|key| rect(&rt, key)[1]);
    assert!(
        tops.windows(2).all(|pair| pair[0] < pair[1]),
        "the most urgent sits nearest the composer: {order:?} at {tops:?}"
    );
    for key in &order[..4] {
        assert!(inside(&rt, "island", key), "{key} must be in the island");
    }
    assert!(inside(&rt, "composer-dock", "composer-reply-bar"));

    rt.click("composer-reply-dismiss");
    rt.click("attachment-error-dismiss");
    rt.frame(0.3);
    assert!(rt.find("composer-reply-bar").is_none() && rt.find("attachment-error").is_none());
    for key in ["queue-tray", "queue-paused", "queue-error"] {
        assert!(inside(&rt, "island", key), "{key} must stay");
    }
}

#[test]
fn an_approval_opens_by_itself_and_folds_to_a_pill_that_still_says_so() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let request = |status: &str| {
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"waiting"}],
            "visibleTurnItems":[{"item":{"id":"ap","runId":"r","type":"approval_request","status":status,
                "requestId":"req","requestKind":"command","prompt":"Run `git push`?"}}]
        }})
    };
    deliver(&mut rt, &stream, request("waiting"));
    rt.frame(0.5);
    assert!(rt.find("decide-accept").is_some() && shows(&rt, "git push"));
    rt.click("island-toggle");
    rt.frame(0.5);
    assert!(rt.find("decide-accept").is_none() && shows(&rt, "Run this command?"));
    assert_eq!(rect(&rt, "island")[3], 36.);
    rt.click("request-req");
    rt.paste("Open a pull request instead");
    press(&mut rt, rune::Key::Enter);
    let refusal = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.respond")
        .expect("the composer still answers");
    assert_eq!(refusal["params"]["input"]["decision"], "decline");
}

#[test]
fn a_long_error_is_cut_to_a_narrow_composer_and_read_in_full_when_opened() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let why = "The agent stopped because its program could not be started from the folder this thread works in, which was moved while it ran";
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"failed"}],
            "visibleTurnItems":[
                {"item":{"id":"u","runId":"r","type":"user_message","text":"Go"}},
                {"item":{"id":"e","runId":"r","type":"error","status":"failed","failure":{"message":why}}}]
        }}),
    );
    for size in [(1440., 900.), (820., 600.), (1440., 900.)] {
        rt.set_viewport(size, 1.);
        for _ in 0..6 {
            rt.frame(0.2);
        }
        let (pill, composer) = (rect(&rt, "island"), rect(&rt, "composer"));
        assert!(
            pill[0] >= composer[0] - 0.5 && pill[0] + pill[2] <= composer[0] + composer[2] + 0.5,
            "{pill:?} leaves {composer:?} at {size:?}"
        );
        let dismiss = rect(&rt, "run-error-dismiss");
        assert!(dismiss[0] + dismiss[2] <= pill[0] + pill[2]);
    }
    rt.click("island-toggle");
    rt.frame(0.5);
    assert!(shows(&rt, &format!("The run failed. {why}")));
    rt.click("run-error-dismiss");
    rt.frame(0.5);
    assert!(rt.find("run-error").is_none());
}

#[test]
fn work_opens_to_its_step_and_every_queued_message() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut thread = queued_thread(false, 4);
    thread["projection"]["runs"][0]["status"] = json!("running");
    thread["projection"]["visibleTurnItems"] = json!([
        {"item":{"id":"plan","type":"todo_list","runId":"r1","steps":[
            {"step":"Read the routes","status":"completed"},{"step":"Restore the filters","status":"in_progress"}]}},
        {"item":{"id":"cmd","type":"command_execution","runId":"r1","status":"running","input":"vp test"}}
    ]);
    deliver(&mut rt, &stream, thread);
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();
    assert!(shows(&rt, "Working") && shows(&rt, "4 queued"));
    assert!(rt.find("queue-item-r2").is_none());

    rt.click("island-toggle");
    rt.frame(0.3);
    assert!(shows(&rt, "2 of 2 · Restore the filters") && rt.find("working-step").is_some());
    let listed = |rt: &Runtime<Window>| {
        ["r2", "r3", "r4", "r5"].map(|run| rt.find(&format!("queue-item-{run}")).is_some())
    };
    assert_eq!(listed(&rt), [true, true, false, false]);
    assert_eq!(rect(&rt, "queue-item-r2")[3], 28.);
    assert_eq!(
        element(&rt, "queue-expand").label.as_deref(),
        Some("Show 2 more")
    );
    rt.click("queue-expand");
    rt.frame(0.3);
    assert_eq!(listed(&rt), [true; 4]);
    rt.click("queue-expand");
    rt.frame(0.3);
    assert_eq!(listed(&rt), [true, true, false, false]);
}

#[test]
fn a_queued_message_with_only_files_is_listed_by_their_names() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut thread = queued_thread(false, 1);
    thread["projection"]["runs"][0]["status"] = json!("running");
    let messages = thread["projection"]["messages"].as_array_mut().unwrap();
    let queued = messages.last_mut().unwrap();
    queued["text"] = json!("");
    queued["attachments"] = json!([
        {"type":"image","id":"t-1-png","name":"screen.png","mimeType":"image/png","sizeBytes":9},
        {"type":"file","id":"t-2-mp4","name":"recording.mp4","mimeType":"video/mp4","sizeBytes":9}
    ]);
    deliver(&mut rt, &stream, thread);
    rt.frame(0.3);
    rt.click("island-toggle");
    rt.frame(0.3);
    assert!(rt.find("queue-item-r2").is_some());
    assert!(shows(&rt, "screen.png, recording.mp4"));
}

#[test]
fn a_queued_row_over_the_conversation_shows_its_actions_wherever_the_pointer_is() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut thread = queued_thread(false, 2);
    thread["projection"]["runs"][0]["status"] = json!("running");
    thread["projection"]["visibleTurnItems"][1]["item"]["text"] =
        json!("Cache the session token in memory.\n\n".repeat(60));
    deliver(&mut rt, &stream, thread);
    rt.frame(0.3);
    rt.click("island-toggle");
    rt.frame(0.5);

    let [x, y, w, h] = rect(&rt, "queue-item-r2");
    for at in [0.05, 0.3, 0.6] {
        rt.pointer_move(1., 1.);
        rt.frame(0.3);
        assert_eq!(element(&rt, "queue-cancel-r2").opacity, 0.);
        rt.pointer_move(x + w * at, y + h / 2.);
        rt.frame(0.3);
        assert_eq!(
            ["queue-cancel-r2", "queue-cancel-r3"].map(|key| element(&rt, key).opacity),
            [1., 0.],
            "pointer at {at} of the row"
        );
    }

    rt.pointer_down(x + w * 0.1, y + h / 2.);
    rt.pointer_move(x + w * 0.6, y + h / 2.);
    rt.pointer_up(x + w * 0.6, y + h / 2.);
    assert_eq!(rt.selected_text().unwrap_or_default(), "");
}

#[test]
fn the_wheel_over_the_working_pill_scrolls_the_conversation() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let mut thread = queued_thread(false, 0);
    thread["projection"]["runs"][0]["status"] = json!("running");
    thread["projection"]["visibleTurnItems"][1]["item"]["text"] =
        json!("Cache the session token in memory.\n\n".repeat(60));
    deliver(&mut rt, &stream, thread);
    rt.frame(0.5);
    assert!(shows(&rt, "Working") && rt.find("scroll-to-end").is_none());

    let [x, y, w, h] = rect(&rt, "island");
    rt.wheel(x + w / 2., y + h / 2., 400.);
    rt.frame(0.5);
    assert!(rt.find("scroll-to-end").is_some());
}

#[test]
fn resolved_approvals_are_work_rows_and_an_interrupt_is_a_divider() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let approval = |id: &str, command: &str, status: &str| {
        json!({"item": {
            "id": id, "runId": "r", "type": "approval_request", "status": status,
            "requestId": format!("request:{id}"), "requestKind": "command",
            "prompt": format!("Run `{command}`?")
        }})
    };
    deliver(
        &mut rt,
        &stream,
        json!({"kind": "snapshot", "projection": {
            "runs": [{"id": "r", "status": "interrupted"}],
            "runtimeRequests": [
                {"id": "request:ran", "status": "resolved", "decision": "accept"},
                {"id": "request:declined", "status": "resolved", "decision": "decline"}
            ],
            "visibleTurnItems": [
                {"item": {"id": "u", "type": "user_message", "runId": "r", "text": "Check the edits"}},
                approval("ran", "git diff --check", "completed"),
                approval("declined", "rm -rf build/", "cancelled"),
                {"item": {"id": "stop", "type": "run_interrupt_result", "status": "interrupted", "title": "Interrupted", "message": "Stopped by user", "runId": "r"}}
            ]
        }}),
    );
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();

    for (id, verb, command) in [
        ("ran", "Ran", "git diff --check"),
        ("declined", "Declined", "rm -rf build/"),
    ] {
        let row = element(&rt, &format!("work-{id}"));
        assert_eq!(
            element(&rt, &format!("work-verb-{id}")).text.as_deref(),
            Some(verb)
        );
        assert_eq!(
            element(&rt, &format!("work-text-{id}")).text.as_deref(),
            Some(command)
        );
        assert!(
            row.fill.a == 0. && row.radius == 0.,
            "{id} must not be a card"
        );
        assert!(rt.find(&format!("tool-card-{id}")).is_none());
        assert_eq!(row.rect[3], 22.);
    }
    assert!(!shows(&rt, "Approved") && !shows(&rt, "Interrupted"));
    let ran = rect(&rt, "work-ran");
    assert_eq!(
        rect(&rt, "work-declined")[1] - (ran[1] + ran[3]),
        4.,
        "adjacent work rows stack as one log"
    );

    let divider = element(&rt, "interrupt-stop");
    assert!(divider.fill.a == 0. && rt.find("tool-card-stop").is_none());
    assert!(inside(&rt, "interrupt-stop", "interrupt-stop-label"));
    assert_eq!(
        element(&rt, "interrupt-stop-label").text.as_deref(),
        Some("Run interrupted")
    );
    assert!(shows(&rt, "· Stopped by user"));
    let hairlines: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| {
            !e.exiting
                && e.path.starts_with(&format!("{}/", divider.path))
                && e.rect[3] == 1.
                && e.fill.a > 0.
        })
        .collect();
    assert_eq!(hairlines.len(), 2, "a hairline on each side");
    assert!(hairlines[0].rect[0] < hairlines[1].rect[0]);
}
