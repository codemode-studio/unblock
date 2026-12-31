use super::*;

fn thread(projection: Value) -> Runtime<Window> {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":projection}),
    );
    rt.frame(0.1);
    rt
}

fn labelled(rt: &Runtime<Window>, label: &str) -> bool {
    rt.elements()
        .iter()
        .any(|e| !e.exiting && e.label.as_deref() == Some(label))
}

#[test]
fn a_run_cut_short_by_a_restart_says_so() {
    let rt = thread(json!({
        "runs":[{"id":"r","ordinal":1,"status":"cancelled","startedAt":"2026-12-24T14:36:00.000Z"}],
        "visibleTurnItems":[
            {"item":{"id":"u","type":"user_message","text":"Run the suite","runId":"r"}},
            {"item":{"id":"c","type":"command_execution","input":"vp test","status":"cancelled","runId":"r"}},
            {"item":{"id":"n","type":"system_notice","title":"Server shut down","status":"completed","runId":"r",
                "message":"Cancelled because the server shut down before the provider work completed."}}
        ]
    }));
    assert!(labelled(&rt, "Run interrupted. Unblock shut down"));
    assert!(shows(&rt, "Stopped 1 command"));
    assert!(!shows(&rt, "Ran 1 command"));
}

#[test]
fn a_finished_background_command_and_a_compaction_name_themselves() {
    let rt = thread(json!({
        "runs":[
            {"id":"r","ordinal":1,"status":"completed","startedAt":"2026-12-24T14:36:00.000Z","completedAt":"2026-12-24T14:36:10.000Z"},
            {"id":"wake","ordinal":2,"status":"completed","startedAt":"2026-12-24T14:37:00.000Z","completedAt":"2026-12-24T14:37:00.000Z"}
        ],
        "visibleTurnItems":[
            {"item":{"id":"u","type":"user_message","text":"/compact","runId":"r"}},
            {"item":{"id":"c","type":"compaction","title":"Context compacted","status":"completed","runId":"r",
                "beforeTokenCount":58971,"afterTokenCount":16515}},
            {"item":{"id":"n","type":"notification","status":"completed","runId":"wake","outcome":"completed",
                "source":{"kind":"background_command"},"summary":"Command \"vp test\" finished"}}
        ]
    }));
    assert!(shows(&rt, "Context compacted") && shows(&rt, "59K → 16.5K"));
    assert!(shows(&rt, "Command \"vp test\" finished"));
    assert!(!rt.elements().iter().any(|e| {
        e.text
            .as_deref()
            .is_some_and(|text| text.starts_with("Worked for"))
    }));
}

#[test]
fn switching_agents_shows_the_handoff_before_and_after_the_message() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let demo = json!({"instanceId":"scripted","model":"scripted-model"});
    let earlier = json!({"instanceId":"claudeAgent","model":"claude-haiku-5-5"});
    let mut projection = json!({
        "thread":{"id":"t","title":"Offline sync","modelSelection":demo},
        "runs":[{"id":"r","ordinal":1,"status":"completed","startedAt":"2026-12-24T14:36:00.000Z","modelSelection":earlier}],
        "visibleTurnItems":[
            {"item":{"id":"u","type":"user_message","text":"Start","runId":"r"}},
            {"item":{"id":"m","type":"assistant_message","text":"Done","status":"completed","runId":"r"}}
        ]
    });
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":projection}),
    );
    assert!(shows(&rt, "Context handoff pending"));
    assert!(shows(&rt, "claude-haiku-5-5") && rt.find("event-pending-handoff").is_some());

    projection["runs"].as_array_mut().unwrap().push(
        json!({"id":"r2","ordinal":2,"status":"running","startedAt":"2026-12-24T14:37:00.000Z","modelSelection":demo}),
    );
    projection["visibleTurnItems"]
        .as_array_mut()
        .unwrap()
        .extend([
            json!({"item":{"id":"h","type":"handoff","status":"completed","runId":"r2",
            "fromModelSelections":[earlier],"fromProviderInstanceIds":["claudeAgent"],
            "toProviderInstanceId":"scripted","toModel":"scripted-model","strategy":"full_thread_summary"}}),
            json!({"item":{"id":"u2","type":"user_message","text":"Carry on","runId":"r2"}}),
        ]);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":projection}),
    );
    rt.frame(0.3);
    assert!(rt.find("event-pending-handoff").is_none());
    assert!(shows(&rt, "Context handoff") && !shows(&rt, "Context handoff pending"));
    assert!(element(&rt, "event-h").rect[1] < element(&rt, "row-user-u2").rect[1]);
}

#[test]
fn work_left_in_the_background_shows_once_the_run_ends() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"completed","startedAt":"2026-12-24T14:36:00.000Z"}],
            "providerThreads":[{"id":"p","pendingBackgroundTasks":[
                {"taskId":"b","kind":"command","command":"vp test","description":"Run the suite"}]}],
            "visibleTurnItems":[{"item":{"id":"m","type":"assistant_message","text":"Started","status":"completed","runId":"r"}}]
        }}),
    );
    assert!(shows(&rt, "Running") && shows(&rt, "Run the suite"));
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"provider-thread.updated","payload":{"id":"p","pendingBackgroundTasks":[]}}}),
    );
    assert!(rt.find("background-work").is_none());
}

#[test]
fn editing_from_a_message_counts_the_runs_a_restart_cut_short() {
    let mut rt = thread(json!({
        "runs":[
            {"id":"r1","ordinal":1,"status":"completed","startedAt":"2026-12-24T14:36:00.000Z"},
            {"id":"r2","ordinal":2,"status":"cancelled","startedAt":"2026-12-24T14:37:00.000Z"},
            {"id":"r3","ordinal":3,"status":"completed","startedAt":"2026-12-24T14:38:00.000Z"}
        ],
        "checkpointScopes":[{"id":"root","kind":"root_run"}],
        "checkpoints":[{"id":"c1","scopeId":"root","runId":"r1","appRunOrdinal":1,"status":"ready","files":[]}],
        "visibleTurnItems":[
            {"item":{"id":"u2","type":"user_message","text":"Run the suite","runId":"r2"}},
            {"item":{"id":"u3","type":"user_message","text":"What happened?","runId":"r3"}}
        ]
    }));
    rt.click("rewind-u3");
    rt.frame(0.3);
    assert!(rt.elements().iter().any(|e| {
        e.text
            .as_deref()
            .is_some_and(|text| text.contains("removing 2 turns"))
    }));
}

#[test]
fn a_question_does_not_also_show_as_a_running_tool() {
    let rt = thread(json!({
        "runs":[{"id":"r","ordinal":1,"status":"running","startedAt":"2026-12-24T14:36:00.000Z"}],
        "visibleTurnItems":[
            {"item":{"id":"u","type":"user_message","text":"Ask me","runId":"r"}},
            {"item":{"id":"q","type":"dynamic_tool","toolName":"AskUserQuestion","status":"running","runId":"r"}},
            {"item":{"id":"ask","type":"user_input_request","requestId":"ask","status":"waiting","runId":"r","questions":[
                {"id":"engine","question":"Which engine?","header":"Storage","options":[{"label":"SQLite","value":"sqlite"}]}]}}
        ]
    }));
    assert!(shows(&rt, "Which engine?"));
    assert!(!shows(&rt, "Running · AskUserQuestion"));
}

#[test]
fn only_the_response_that_ends_the_work_has_actions() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let run = |id: &str, ordinal: u32, status: &str| json!({"id":id,"ordinal":ordinal,"status":status,"startedAt":"2026-12-24T14:36:00.000Z"});
    let says = |id: &str, run: &str| json!({"item":{"id":id,"type":"assistant_message","text":id,"status":"completed","runId":run}});
    let asks =
        |id: &str, run: &str| json!({"item":{"id":id,"type":"user_message","text":id,"runId":run}});
    let mut projection = json!({
        "runs":[run("r1", 1, "completed"), run("r2", 2, "completed")],
        "providerThreads":[{"id":"p","pendingBackgroundTasks":[
            {"taskId":"b","kind":"command","command":"vp test","description":"Run the suite","awaited":true}]}],
        "visibleTurnItems":[
            asks("u1", "r1"), says("answered", "r1"), asks("u2", "r2"), says("waiting", "r2")
        ]
    });
    let mut show = |projection: &Value| {
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":projection}),
        );
        rt.frame(0.3);
        ["answered", "waiting", "woken"]
            .into_iter()
            .filter(|id| rt.find(&format!("assistant-footer-{id}")).is_some())
            .collect::<Vec<_>>()
    };
    assert_eq!(show(&projection), ["answered"]);

    projection["providerThreads"][0]["pendingBackgroundTasks"][0]["awaited"] = json!(false);
    assert_eq!(show(&projection), ["answered", "waiting"]);

    projection["providerThreads"] = json!([]);
    projection["runs"]
        .as_array_mut()
        .unwrap()
        .push(run("wake", 3, "running"));
    projection["visibleTurnItems"].as_array_mut().unwrap().push(
        json!({"item":{"id":"n","type":"notification","status":"completed","runId":"wake","outcome":"completed",
            "source":{"kind":"background_command"},"summary":"Command \"vp test\" finished"}}),
    );
    assert_eq!(show(&projection), ["answered"]);

    projection["runs"][2]["status"] = json!("completed");
    projection["visibleTurnItems"]
        .as_array_mut()
        .unwrap()
        .push(says("woken", "wake"));
    assert_eq!(show(&projection), ["answered", "woken"]);
}
