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
fn dock_stacks_states_least_urgent_first_and_dismisses_one_row_at_a_time() {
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
    rt.frame(0.2);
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

    let order = [
        "composer-reply-bar",
        "queue-tray",
        "queue-paused",
        "attachment-error",
        "queue-error",
    ];
    let tops = order.map(|key| rect(&rt, key)[1]);
    assert!(
        tops.windows(2).all(|pair| pair[0] < pair[1]),
        "rows must stack least urgent first: {order:?} at {tops:?}"
    );
    for key in order {
        assert!(
            inside(&rt, "composer-dock", key),
            "{key} must be in the dock"
        );
    }
    assert!(shows(&rt, "Replying to") && shows(&rt, "1 queued"));
    assert!(shows(&rt, "Queue paused") && shows(&rt, "Queue locked"));

    let dock = rect(&rt, "composer-dock");
    let composer = rect(&rt, "composer");
    assert!(
        (composer[1] - (dock[1] + dock[3]) - 1.).abs() < 0.5,
        "the dock sits 1px above the composer: {dock:?} {composer:?}"
    );
    assert_eq!(dock[0], composer[0] + 20.);
    assert_eq!(dock[2], composer[2] - 40.);
    assert!(dock[3] <= 190., "the dock scrolls past 190px, got {dock:?}");
    let urgent = rect(&rt, "queue-error");
    assert!(
        (urgent[1] + urgent[3] - (dock[1] + dock[3])).abs() < 1.,
        "the dock opens on its most urgent row: {urgent:?} {dock:?}"
    );
    assert_eq!(rect(&rt, "composer-reply-bar")[3], 30.);

    let colors = &Theme::fixture().colors;
    let tone = |token: &str| rune::color::hex(&colors[token]);
    for (key, token) in [
        ("composer-reply-bar", "text-weak"),
        ("queue-paused", "status-warning"),
        ("attachment-error", "status-danger"),
        ("queue-error", "status-danger"),
    ] {
        assert_eq!(
            element(&rt, key).fill.a,
            0.,
            "{key} keeps the dock's surface"
        );
        assert_eq!(
            element(&rt, &format!("{key}-message")).text_color,
            tone(token)
        );
    }
    assert_eq!(
        element(&rt, "composer-reply-preview").text_color,
        tone("text-weak")
    );

    rt.click("composer-reply-dismiss");
    rt.frame(0.2);
    assert!(rt.find("composer-reply-bar").is_none());
    rt.click("attachment-error-dismiss");
    rt.frame(0.2);
    assert!(rt.find("attachment-error").is_none());
    for key in ["queue-tray", "queue-paused", "queue-error"] {
        assert!(inside(&rt, "composer-dock", key), "{key} must stay");
    }
}

#[test]
fn dock_queue_shows_two_messages_then_the_rest_on_request() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(&mut rt, &stream, queued_thread(false, 4));
    rt.frame(0.3);
    let _ = rx.try_iter().collect::<Vec<_>>();

    assert!(shows(&rt, "4 queued"));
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
    rt.frame(0.2);
    assert_eq!(listed(&rt), [true; 4]);
    assert_eq!(
        element(&rt, "queue-expand").label.as_deref(),
        Some("Show fewer")
    );

    rt.click("queue-expand");
    rt.frame(0.2);
    assert_eq!(listed(&rt), [true, true, false, false]);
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
