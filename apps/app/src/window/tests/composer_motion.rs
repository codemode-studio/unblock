use super::*;

const START: &str = "2026-01-01T00:00:00.000Z";

fn event(rt: &mut Runtime<Window>, stream: &str, kind: &str, payload: Value) {
    rt.update(|s, tx| {
        s.thread_frame(chunk(
            stream,
            json!({"kind":"event","event":{"type":kind,"payload":payload}}),
        ))
        .unwrap();
        tx.animated();
    });
}

fn approval(status: &str) -> Value {
    json!({"id":"ap","runId":"run","type":"approval_request","status":status,
        "requestId":"req-1","requestKind":"command","prompt":"Run `touch a.txt`?"})
}

fn question(status: &str) -> Value {
    json!({"id":"q","runId":"run","type":"user_input_request","status":status,"requestId":"req-2","questions":[
        {"id":"engine","header":"Storage","question":"Which storage engine?","options":[
            {"label":"SQLite","description":"Relational and durable."},
            {"label":"IndexedDB","description":"Fits web clients."}]},
        {"id":"name","header":"Name","question":"What should the queue be called?","options":[]}]})
}

fn working_thread(reduced: bool) -> (Runtime<Window>, String) {
    working_since(|| START.to_owned(), reduced)
}

fn working_since(started: impl FnOnce() -> String, reduced: bool) -> (Runtime<Window>, String) {
    let (mut rt, rx) = live_runtime();
    rt.set_system_reduced_motion(reduced);
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"run","ordinal":1,"status":"running","startedAt":started()}],
            "visibleTurnItems":[{"item":{"id":"reply","type":"assistant_message","runId":"run",
                "text":"Scrolling transcript text. ".repeat(400)}}]
        }}),
    );
    rt.frame(0.5);
    rt.frame(0.5);
    (rt, stream)
}

/// Where the island and the composer start, as one block above the window's edge.
fn top(rt: &Runtime<Window>) -> f32 {
    rect(rt, rt.find("island").map_or("composer", |_| "island"))[1]
}

fn change(
    rt: &mut Runtime<Window>,
    label: &str,
    content: Option<&str>,
    reduced: bool,
    cause: impl FnOnce(&mut Runtime<Window>),
) {
    let bottom = |rt: &Runtime<Window>| {
        let [_, y, _, h] = rect(rt, "composer");
        y + h
    };
    let edge = bottom(rt);
    let mut tops = vec![top(rt)];
    cause(rt);
    let mut transcript = Vec::new();
    let mut opacity = Vec::new();
    for frame in 0..40 {
        rt.frame(1. / 60.);
        let leaving: Vec<_> = rt
            .elements()
            .into_iter()
            .filter(|e| e.exiting && e.path.contains("composer-area"))
            .map(|e| e.path)
            .collect();
        assert!(
            leaving.is_empty(),
            "{label} frame {frame}: the old state is still drawn over the new one: {leaving:?}"
        );
        assert!(
            (bottom(rt) - edge).abs() < 0.5,
            "{label} frame {frame}: the composer's bottom edge moved"
        );
        tops.push(top(rt));
        transcript.extend(rt.find("work-ap").map(|_| rect(rt, "work-ap")[1]));
        opacity.extend(content.map(|key| element(rt, key).opacity));
    }
    let (from, to) = (tops[0], *tops.last().unwrap());
    assert!((from - to).abs() > 20., "{label} must resize: {tops:?}");
    if reduced {
        assert!(
            tops[2..].iter().all(|y| *y == to) && opacity.iter().all(|o| *o == 1.),
            "{label} must land at once with reduced motion: {tops:?}"
        );
        return;
    }
    let direction = (to - from).signum();
    assert!(
        tops.windows(2).all(|w| (w[1] - w[0]) * direction > -0.5),
        "{label} must move one way: {tops:?}"
    );
    let longest = tops
        .windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0., f32::max);
    assert!(
        longest < (to - from).abs() * 0.3,
        "{label} jumped {longest} of {}: {tops:?}",
        to - from
    );
    assert!(
        transcript
            .windows(2)
            .all(|w| (w[1] - w[0]).abs() <= longest + 1.),
        "{label}: the transcript must move with the composer: {transcript:?}"
    );
    assert!(
        content.is_none()
            || opacity[0] < 0.5 && opacity.windows(2).all(|w| w[1] >= w[0]) && opacity[39] == 1.,
        "{label} must fade in: {opacity:?}"
    );
}

#[test]
fn every_composer_state_changes_with_the_same_transition() {
    for reduced in [false, true] {
        let (mut rt, stream) = working_thread(reduced);
        change(
            &mut rt,
            "asking",
            Some("island-body"),
            reduced,
            |rt| event(rt, &stream, "turn-item.updated", approval("waiting")),
        );
        change(&mut rt, "approved", Some("working-pill"), reduced, |rt| {
            event(rt, &stream, "turn-item.updated", approval("completed"))
        });

        change(
            &mut rt,
            "question",
            Some("island-body"),
            reduced,
            |rt| event(rt, &stream, "turn-item.updated", question("waiting")),
        );
        rt.click("choice-1");
        rt.frame(0.3);
        change(&mut rt, "next question", None, reduced, |rt| {
            rt.click("request-next")
        });
        change(&mut rt, "answered", Some("working-pill"), reduced, |rt| {
            event(rt, &stream, "turn-item.updated", question("completed"))
        });

        event(
            &mut rt,
            &stream,
            "turn-item.updated",
            json!({"id":"plan","type":"todo_list","runId":"run","steps":[{"step":"Restore the filters","status":"in_progress"}]}),
        );
        rt.frame(0.5);
        change(&mut rt, "opened", Some("island-body"), reduced, |rt| {
            rt.click("island-toggle")
        });
        change(&mut rt, "closed", None, reduced, |rt| {
            rt.click("island-toggle")
        });
    }
}

#[test]
fn a_pill_with_nothing_left_to_say_leaves_with_its_words() {
    for reduced in [false, true] {
        let (mut rt, stream) = working_thread(reduced);
        assert!(shows(&rt, "Working"));
        event(
            &mut rt,
            &stream,
            "run.updated",
            json!({"id":"run","ordinal":1,"status":"interrupted","startedAt":START}),
        );
        let mut leaving = Vec::new();
        for _ in 0..40 {
            rt.frame(1. / 60.);
            let elements = rt.elements();
            let pill = elements
                .iter()
                .find(|e| e.key.as_deref() == Some("island") && e.opacity > 0.01);
            leaving.extend(pill.map(|pill| {
                let inside = format!("{}/", pill.path);
                let words = elements
                    .iter()
                    .any(|e| e.path.starts_with(&inside) && e.text.as_deref() == Some("Working"));
                (pill.opacity, words)
            }));
        }
        assert!(
            leaving.iter().all(|(_, words)| *words),
            "an empty pill stayed behind: {leaving:?}"
        );
        assert!(leaving.len() < 30, "the pill never left: {leaving:?}");
        assert_eq!(leaving.len() < 2, reduced, "{leaving:?}");
    }
}

#[test]
fn changing_questions_never_blanks_the_card_or_the_composer() {
    let (mut rt, stream) = working_thread(false);
    event(&mut rt, &stream, "turn-item.updated", question("waiting"));
    rt.frame(0.5);
    rt.frame(0.5);
    let edges = |rt: &Runtime<Window>| {
        let [_, y, _, h] = rect(rt, "island");
        let tabs = rect(rt, "request-steps")[1] - y;
        let [_, skip, _, skip_h] = rect(rt, "skip");
        (tabs, y + h - skip - skip_h)
    };
    let still = edges(&rt);
    for (tab, label, frames) in [
        ("request-step-1", "shorter", 40),
        ("request-step-0", "taller", 40),
        ("request-step-1", "interrupted", 4),
        ("request-step-0", "reversed", 40),
    ] {
        rt.click(tab);
        for frame in 0..frames {
            rt.frame(1. / 60.);
            let faded: Vec<_> = rt
                .elements()
                .into_iter()
                .filter(|e| e.path.contains("composer-area") && e.opacity < 1.)
                .map(|e| (e.path, e.opacity))
                .collect();
            assert!(faded.is_empty(), "{label} frame {frame}: {faded:?}");
            let now = edges(&rt);
            assert!(
                (now.0 - still.0).abs() < 1. && (now.1 - still.1).abs() < 1.,
                "{label} frame {frame}: the tabs or buttons left the card's edges: {still:?} {now:?}"
            );
        }
    }
}

#[test]
fn a_timer_gaining_a_digit_lets_the_island_finish_moving() {
    for shown in [8.2, 8.25, 8.3] {
        let started = || {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs_f64();
            format!("2026-01-01T00:00:{:06.3}Z", (now - shown) % 60.)
        };
        let (mut rt, stream) = working_since(started, false);
        change(&mut rt, "asking", Some("island-body"), false, |rt| {
            event(rt, &stream, "turn-item.updated", approval("waiting"))
        });
        change(&mut rt, "approved", Some("working-pill"), false, |rt| {
            event(rt, &stream, "turn-item.updated", approval("completed"))
        });
    }
}

#[test]
fn a_typed_line_grows_the_composer_at_once() {
    let (mut rt, stream) = working_thread(false);
    event(&mut rt, &stream, "turn-item.updated", approval("waiting"));
    rt.frame(0.5);
    event(&mut rt, &stream, "turn-item.updated", approval("completed"));
    rt.frame(0.5);
    rt.frame(0.5);
    let before = rect(&rt, "composer")[3];
    rt.click("composer-t");
    rt.paste("one\ntwo\nthree");
    rt.frame(1. / 60.);
    rt.frame(1. / 60.);
    let typed = rect(&rt, "composer")[3];
    assert!(typed > before + 30., "{before} -> {typed}");
    rt.frame(0.5);
    assert_eq!(rect(&rt, "composer")[3], typed);
}

#[test]
fn a_tall_question_stays_inside_a_short_window() {
    let (mut rt, stream) = working_thread(false);
    let size = rt.viewport();
    let options: Vec<_> = (1..=6)
        .map(|n| json!({"label": format!("Engine {n}"), "description": "Relational and durable. ".repeat(12)}))
        .collect();
    let long = json!({"id":"q","runId":"run","type":"user_input_request","status":"waiting","requestId":"req-2",
        "questions":[{"id":"engine","header":"Storage","question":"Which storage engine?","options":options}]});
    event(&mut rt, &stream, "turn-item.updated", long);
    rt.frame(0.5);
    rt.frame(0.5);
    let natural = rect(&rt, "island")[3];

    rt.set_viewport((820., 480.), 1.);
    for _ in 0..3 {
        rt.frame(0.3);
    }
    let [x, y, w, h] = rect(&rt, "island");
    let header = rect(&rt, "page-header");
    assert!(h < natural);
    assert!(
        y >= header[1] + header[3],
        "the card covers the header: {y} {header:?}"
    );
    let inside = |rt: &Runtime<Window>, key: &str| {
        let row = rect(rt, key);
        row[1] >= y && row[1] + row[3] <= y + h
    };
    assert!(inside(&rt, "answer") && inside(&rt, "skip"));
    assert!(inside(&rt, "choice-0") && !inside(&rt, "choice-5"));
    let over = rect(&rt, "choice-0")[1] + 10.;
    rt.wheel(x + w / 2., over, -2000.);
    rt.frame(0.3);
    rt.frame(0.3);
    assert!(inside(&rt, "choice-5"), "the last option scrolls into view");

    rt.set_viewport(size, 1.);
    for _ in 0..3 {
        rt.frame(0.3);
    }
    assert_eq!(rect(&rt, "island")[3], natural);
}

fn offered(rx: &Receiver<Value>, rt: &mut Runtime<Window>) {
    let asked = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "threads.providers")
        .expect("the picker reads the agents again");
    let model = |slug: &str, name: &str| json!([{"slug":slug,"name":name,"capabilities":{"optionDescriptors":[]}}]);
    reply(
        rt,
        &asked,
        json!([
            {"id":"agent","name":"Demo","driver":"codex","available":true,"models":model("demo", "Demo model")},
            {"id":"other","name":"Other","driver":"claudeAgent","available":true,"models":model("other-model", "Other model")}
        ]),
    );
    rt.frame(0.3);
}

fn open_picker(rt: &mut Runtime<Window>, rx: &Receiver<Value>) {
    rx.try_iter().count();
    rt.click("model");
    rt.frame(0.3);
    offered(rx, rt);
    assert!(rt.find("model-menu").is_some());
}

#[test]
fn the_model_picker_stays_closed_once_its_composer_has_left_the_screen() {
    let (mut rt, rx, stream) = active_thread();
    open_picker(&mut rt, &rx);
    event(&mut rt, &stream, "turn-item.updated", question("waiting"));
    rt.frame(0.5);
    event(&mut rt, &stream, "turn-item.updated", question("completed"));
    rt.frame(0.5);
    assert!(rt.find("composer-t").is_some());
    assert!(rt.find("model-menu").is_none(), "after a question");

    open_picker(&mut rt, &rx);
    for shown in [false, true] {
        rt.update(|window, tx| assert!(window.run_command("inbox.toggle", Reach::Screen, tx)));
        rt.frame(0.5);
        assert_eq!(rt.find("composer-t").is_some(), shown);
    }
    assert!(rt.find("model-menu").is_none(), "after the inbox");
}

#[test]
fn another_agent_picked_during_a_run_takes_the_next_message() {
    let (mut rt, rx, _stream) = active_thread();
    open_picker(&mut rt, &rx);
    rt.click("rail-other");
    rt.frame(0.3);
    rt.click("model-other-model");
    rt.frame(0.3);
    assert!(
        !rx.try_iter()
            .any(|frame| frame["params"]["id"] == "threads.setModel"),
        "the kernel refuses to change the agent of a run in progress"
    );
    assert_eq!(
        element(&rt, "model").label.as_deref(),
        Some("Model: Other model")
    );
    rt.click("composer-t");
    rt.paste("Take over");
    press(&mut rt, rune::Key::Enter);
    let send = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "threads.send")
        .expect("the message goes out");
    let input = &send["params"]["input"];
    assert_eq!(input["mode"], "queue");
    assert_eq!(
        input["modelSelection"],
        json!({"instanceId":"other","model":"other-model"})
    );
}

#[test]
fn a_file_dialog_that_never_opened_says_so_and_a_cancelled_one_does_not() {
    use std::time::{Duration, UNIX_EPOCH};
    let (mut rt, _rx, _stream) = active_thread();
    let clicked = UNIX_EPOCH + Duration::from_secs(1_800_000_000);
    for (after, failed) in [(3000, false), (20, true)] {
        rt.set_wall_time(clicked);
        rt.click("attach");
        rt.frame(0.1);
        rt.set_wall_time(clicked + Duration::from_millis(after));
        rt.resolve_file_dialog_files(None).unwrap();
        rt.frame(0.2);
        assert_eq!(
            rt.find("attachment-error").is_some(),
            failed,
            "closed after {after} ms"
        );
    }
}

#[test]
fn files_can_be_attached_while_a_message_is_on_its_way() {
    let (mut rt, rx, _stream) = active_thread();
    rx.try_iter().count();
    rt.click("composer-t");
    rt.paste("First");
    press(&mut rt, rune::Key::Enter);
    assert!(
        rx.try_iter()
            .any(|frame| frame["params"]["id"] == "threads.send")
    );
    rt.click("attach");
    rt.frame(0.1);
    assert!(rt.file_dialog().is_some());
}
