use super::*;

const START: &str = "2026-01-01T00:00:00.000Z";

fn task(id: &str, name: &str, command: &str) -> Value {
    json!({"taskId": id, "kind": "command", "command": command, "description": name, "itemId": format!("item-{id}")})
}

fn left_running(tasks: Value) -> (Runtime<Window>, std::sync::mpsc::Receiver<Value>, String) {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let items: Vec<_> = tasks
        .as_array()
        .unwrap()
        .iter()
        .map(|task| {
            json!({"item":{"id": task["itemId"], "type": "command_execution", "status": "running",
                "runId": "r", "input": task["command"], "startedAt": START}})
        })
        .chain([
            json!({"item":{"id": "m", "type": "assistant_message", "text": "Started",
            "status": "completed", "runId": "r"}}),
        ])
        .collect();
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs": [{"id":"r","ordinal":1,"status":"completed","startedAt":START,"completedAt":START}],
            "providerThreads": [{"id":"p","pendingBackgroundTasks":tasks}],
            "visibleTurnItems": items
        }}),
    );
    rt.frame(0.5);
    rt.frame(0.5);
    (rt, rx, stream)
}

fn three() -> Value {
    json!([
        task(
            "check",
            "Run the full check",
            "vp run check > check.log 2>&1; grep -nE 'FAILED|panicked|test result' check.log"
        ),
        task("types", "Check the types", "vp run typecheck"),
        task("server", "Dev server", "vp run dev"),
    ])
}

fn asked(rx: &std::sync::mpsc::Receiver<Value>, id: &str) -> Value {
    rx.try_iter()
        .find(|frame| frame["params"]["id"] == id)
        .unwrap_or_else(|| panic!("{id}"))
}

#[test]
fn opening_a_task_in_the_list_keeps_the_pill_in_place() {
    let mut tasks = three();
    for task in tasks.as_array_mut().unwrap() {
        task["awaited"] = json!(true);
        task["needsUserAction"] = json!(true);
    }
    let (mut rt, _rx, _) = left_running(tasks);
    assert!(shows(&rt, "Waiting on you"));
    rt.click("island-toggle");
    rt.frame(0.5);
    rt.frame(0.5);
    let pill = rect(&rt, "background-work");
    for (from, to) in [
        ("", "check"),
        ("check", "server"),
        ("server", "types"),
        ("types", "check"),
        ("check", "check"),
    ] {
        let row = format!("background-{to}-row");
        let before = rect(&rt, &row)[1];
        rt.click(&row);
        let mut tops = vec![before];
        for frame in 0..40 {
            rt.frame(1. / 60.);
            let now = rect(&rt, "background-work");
            assert!(
                now.iter()
                    .zip(pill)
                    .all(|(now, was)| (now - was).abs() < 0.5),
                "{from} to {to} frame {frame}: the pill moved from {pill:?} to {now:?}"
            );
            let island = rect(&rt, "island");
            assert!(
                (island[1] + island[3] - now[1] - now[3]).abs() < 0.5,
                "{from} to {to} frame {frame}: the pill left the card's bottom edge"
            );
            tops.push(rect(&rt, &row)[1]);
        }
        let end = *tops.last().unwrap();
        let longest = tops
            .windows(2)
            .map(|pair| (pair[1] - pair[0]).abs())
            .fold(0., f32::max);
        assert!(
            longest <= ((end - before).abs() * 0.35).max(8.),
            "{from} to {to}: the row jumped {longest}: {tops:?}"
        );
    }
}

#[test]
fn a_task_shows_what_it_prints_only_while_it_is_open() {
    let (mut rt, rx, _) = left_running(three());
    let _ = rx.try_iter().count();
    assert!(shows(&rt, "Running 3 commands") && rt.find("background-check-row").is_none());
    rt.click("island-toggle");
    rt.frame(0.5);
    assert!(
        rx.try_iter()
            .all(|frame| frame["params"]["id"] != "threads.commandOutput")
    );
    rt.click("background-check-row");
    rt.frame(0.5);
    let output = asked(&rx, "threads.commandOutput");
    assert_eq!(output["params"]["input"]["itemId"], "item-check");
    let id = output["id"].as_str().unwrap();
    receive(
        &mut rt,
        chunk(id, json!({"text":"ok 1\nok 2","running":true})),
    );
    rt.frame(0.5);
    assert!(shows(&rt, "ok 1") && shows(&rt, "ok 2"));
    rt.click("background-check-row");
    rt.frame(0.5);
    let interrupted = rx
        .try_iter()
        .find(|frame| frame["method"] == "@effect/rpc/Interrupt")
        .expect("closing the task stops reading its output");
    assert_eq!(interrupted["params"]["requestId"], id);
}

#[test]
fn stop_ends_one_task_or_all_of_them() {
    let (mut rt, rx, stream) = left_running(three());
    rt.click("island-toggle");
    rt.frame(0.5);
    rt.frame(0.5);
    let _ = rx.try_iter().count();
    let [x, y, _, h] = rect(&rt, "background-server-row");
    rt.pointer_move(x + 20., y + h / 2.);
    rt.frame(0.3);
    rt.click("background-server-stop");
    let one = asked(&rx, "threads.stopBackground");
    assert_eq!(one["params"]["input"]["taskId"], "server");
    let left = three().as_array().unwrap()[..1].to_vec();
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"provider-thread.updated","payload":{"id":"p","pendingBackgroundTasks":left}}}),
    );
    rt.frame(0.5);
    assert!(shows(&rt, "Running") && shows(&rt, "Run the full check"));
    rt.click("background-stop");
    let all = asked(&rx, "threads.interrupt");
    assert_eq!(all["params"]["input"], json!({"threadId": "t"}));
}

#[test]
fn a_thread_its_agent_holds_open_says_waiting_on_the_island() {
    let waits = |id: &str, name: &str| {
        let mut task = task(id, name, "vp run check");
        task["awaited"] = json!(true);
        task
    };
    let server = || task("server", "Dev server", "vp run dev");
    let pill = |rt: &Runtime<Window>| element(rt, "background-work").label;
    let named = Some("Run the full check".to_owned());
    let check = || waits("check", "Run the full check");
    let (rt, _rx, _) = left_running(json!([check()]));
    assert_eq!(pill(&rt), named);
    let (rt, _rx, _) = left_running(json!([check(), server()]));
    assert_eq!(
        pill(&rt),
        named,
        "what runs beside the wait doesn't name it"
    );
    let (rt, _rx, _) = left_running(json!([
        check(),
        waits("types", "Check the types"),
        server()
    ]));
    assert_eq!(pill(&rt).as_deref(), Some("Waiting on 2 commands"));
    let command = "cd repo; vp run check > check.log 2>&1";
    for said in [json!(null), json!(command), json!("cd repo; vp run che…")] {
        let mut bare = waits("check", "");
        bare["command"] = json!(command);
        bare["description"] = said;
        let (rt, _rx, _) = left_running(json!([bare]));
        assert_eq!(pill(&rt).as_deref(), Some("Waiting on 1 command"));
    }
}

#[test]
fn a_wait_counts_on_from_the_start_of_the_work() {
    let mut check = task("check", "Run the full check", "vp run check");
    check["awaited"] = json!(true);
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let woken = "2099-01-01T00:00:00.000Z";
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs": [{"id":"r","ordinal":1,"status":"completed","workStartedAt":START,"startedAt":woken,"completedAt":woken}],
            "providerThreads": [{"id":"p","pendingBackgroundTasks":[check]}],
            "visibleTurnItems": []
        }}),
    );
    rt.frame(0.5);
    assert!(rt.find("island-spinner").is_some());
    let time = element(&rt, "background-time").text;
    assert_ne!(
        time.as_deref(),
        Some("0s"),
        "counts from the run it woke in"
    );
}

#[test]
fn an_open_island_folds_each_time_its_state_changes() {
    let mut check = task("check", "Run the full check", "vp run check");
    check["awaited"] = json!(true);
    let (mut rt, _rx, stream) = left_running(json!([check]));
    let run = |rt: &mut Runtime<Window>, status: &str| {
        deliver(
            rt,
            &stream,
            json!({"kind":"event","event":{"type":"run.updated","payload":
                {"id":"r2","ordinal":2,"status":status,"startedAt":START,"completedAt":(status == "completed").then_some(START)}}}),
        );
        deliver(
            rt,
            &stream,
            json!({"kind":"event","event":{"type":"turn-item.updated","payload":
                {"id":"plan","type":"todo_list","runId":"r2","steps":[{"step":"Read the log","status":"in_progress"}]}}}),
        );
        rt.frame(0.5);
        rt.frame(0.5);
    };
    for (status, pill) in [
        ("running", "working-pill"),
        ("completed", "background-work"),
    ] {
        rt.click("island-toggle");
        rt.frame(0.5);
        assert!(rt.find("island-body").is_some(), "opens before {pill}");
        run(&mut rt, status);
        assert!(rt.find(pill).is_some(), "{pill} takes over");
        assert!(rt.find("island-body").is_none(), "{pill} starts folded");
    }
}

#[test]
fn a_long_command_opens_whole_over_the_pill() {
    let name = "Run the full check on every file this change touches and the ones that read them";
    let mut check = task("check", name, &"vp run check && ".repeat(120));
    check["awaited"] = json!(true);
    let (mut rt, _rx, _) = left_running(json!([check]));
    rt.click("island-toggle");
    rt.frame(0.5);
    rt.frame(0.5);
    let [_, top, _, height] = rect(&rt, "background-check-details");
    let (island, pill) = (rect(&rt, "island"), rect(&rt, "background-work"));
    assert!(height > 160., "the command shows");
    assert!(
        island[1] <= top && top + height <= pill[1],
        "{top}+{height} leaves the card between {island:?} and {pill:?}"
    );
    let card = rect(&rt, "island-body");
    assert!(
        pill[2] <= card[2],
        "its name draws {pill:?} wider than {card:?}"
    );
}

#[test]
fn a_thread_that_moved_away_still_stops_what_it_left_running_here() {
    let (mut rt, rx, _) = left_running(json!([task("server", "Dev server", "vp run dev")]));
    let sidebar = chunk(
        "1",
        json!({
            "kind": "snapshot",
            "rows": [{
                "threadId": "t", "projectId": "p", "title": "Live",
                "section": "active", "orderKey": "a", "updatedAt": START,
                "move": {"state": "departed", "machine": "studio"}
            }],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    );
    rt.update(|s, _| s.thread_frame(sidebar).unwrap());
    rt.frame(0.5);
    rt.frame(0.5);
    assert!(shows(&rt, "This thread continues on studio") && shows(&rt, "Dev server"));
    rt.click("background-stop");
    asked(&rx, "threads.interrupt");
}

#[test]
fn a_command_shows_as_left_running_until_it_or_its_run_is_stopped() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let snapshot = |status: &str| {
        json!({"kind":"snapshot","projection":{
            "runs": [{"id":"r","ordinal":1,"status":status,"startedAt":START}],
            "visibleTurnItems": [{"item":{"id":"c","type":"command_execution","status":"running",
                "runId":"r","input":"vp test","startedAt":START}}]
        }})
    };
    let ended = json!({"kind":"event","event":{"type":"turn-item.updated","payload":{"id":"c",
        "type":"command_execution","status":"completed","runId":"r","input":"vp test"}}});
    deliver(&mut rt, &stream, snapshot("completed"));
    rt.frame(0.5);
    assert!(rt.find("background-work").is_some());
    deliver(&mut rt, &stream, ended);
    rt.frame(0.5);
    assert!(rt.find("background-work").is_none());
    deliver(&mut rt, &stream, snapshot("interrupted"));
    rt.frame(0.5);
    assert!(rt.find("background-work").is_none());
}

#[test]
fn the_island_has_the_color_of_the_composer_below_it() {
    let (mut rt, _rx, _) = left_running(
        json!([{"taskId":"server","kind":"command","description":"Dev server","itemId":"item-server","awaited":true,"needsUserAction":true}]),
    );
    let mut color = |key: &str, x: usize| {
        let pixels = rt.capture_subtree_pixels(key).unwrap();
        let (width, height, rgba) = pixels.to_rgba().unwrap();
        let at = (height as usize / 2 * width as usize + x) * 4;
        [rgba[at], rgba[at + 1], rgba[at + 2]]
    };
    let (island, composer) = (color("island", 8), color("composer", 8));
    assert!(
        island.iter().zip(composer).all(|(a, b)| a.abs_diff(b) <= 2),
        "the island is {island:?} over a composer of {composer:?}"
    );
}
