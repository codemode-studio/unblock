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

fn queued(status: &str) -> Value {
    json!({"id":"next","ordinal":2,"status":status,"queuePosition":1,"userMessageId":"mq","requestedAt":START})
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
            "messages":[{"id":"mq","role":"user","text":"Then write the tests"}],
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
        tops.windows(2).all(|w| (w[1] - w[0]) * direction >= 0.),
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
        change(
            &mut rt,
            "next question",
            Some("island-body"),
            reduced,
            |rt| rt.click("request-next"),
        );
        change(&mut rt, "answered", Some("working-pill"), reduced, |rt| {
            event(rt, &stream, "turn-item.updated", question("completed"))
        });

        event(&mut rt, &stream, "run.updated", queued("queued"));
        rt.frame(0.5);
        change(&mut rt, "opened", Some("island-body"), reduced, |rt| {
            rt.click("island-toggle")
        });
        change(&mut rt, "queue emptied", None, reduced, |rt| {
            event(rt, &stream, "run.updated", queued("cancelled"))
        });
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
