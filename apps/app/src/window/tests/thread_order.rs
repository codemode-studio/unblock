use super::linked::{linked_with_bots, there};
use super::queue::drag_by;
use super::*;

const PROJECT: &str = "p";

fn row(id: &str, section: &str, order: &str) -> Value {
    json!({"threadId": id, "projectId": PROJECT, "title": format!("Thread {id}"),
        "section": section, "orderKey": order, "working": section == "working",
        "updatedAt": "2026-12-15T10:10:00Z", "providerInstanceId": "scripted",
        "modelSelection": {"instanceId": "scripted", "model": "scripted-model"}})
}

fn grouped(id: &str, section: &str, order: &str) -> Value {
    let mut row = row(id, section, order);
    row["group"] = json!({"id": "g", "name": "Review"});
    row
}

/// `rows` here and `far` on the linked machine `studio`, with the stream of the threads there.
fn threads(rows: &[Value], far: Value) -> (Runtime<Window>, Receiver<Value>, String) {
    let project = json!({"id": PROJECT, "title": "Project", "workspaceRoot": "/repo"});
    let (mut rt, rx, studio, _) = linked_with_bots(project);
    sidebar_change(&mut rt, json!({"kind": "row.removed", "threadId": "t"}));
    for row in rows {
        sidebar_change(&mut rt, json!({"kind": "row.updated", "row": row}));
    }
    deliver(
        &mut rt,
        &studio,
        json!({"item": {"kind": "row.updated", "row": far}}),
    );
    rt.frame(0.5);
    let _ = rx.try_iter().count();
    (rt, rx, studio)
}

fn top(rt: &Runtime<Window>, id: &str) -> f32 {
    rect(rt, id)[1]
}

fn listed<'a>(rt: &Runtime<Window>, ids: &[&'a str]) -> Vec<&'a str> {
    let mut ids = ids.to_vec();
    ids.sort_by(|a, b| top(rt, a).total_cmp(&top(rt, b)));
    ids
}

fn drop_on(rt: &mut Runtime<Window>, id: &str, onto: &str) {
    let distance = top(rt, onto) - top(rt, id);
    let [x, y] = drag_by(rt, id, distance);
    rt.pointer_up(x, y);
    rt.frame(0.5);
}

fn reorder(rx: &Receiver<Value>) -> Option<Value> {
    rx.try_iter()
        .find(|call| call["params"]["id"] == "threads.reorder")
}

#[test]
fn a_thread_goes_where_it_is_dragged_among_those_of_every_machine() {
    for (section, saved) in [("active", "active"), ("working", "active"), ("pinned", "pinned")] {
        let (mut rt, rx, studio) = threads(
            &[row("a", section, "b"), row("c", section, "f")],
            row("far", section, "d"),
        );
        let ids = ["a", "far", "c"];
        assert_eq!(listed(&rt, &ids), ids);
        let first = top(&rt, "a");

        let up = first - top(&rt, "c") - 200.;
        let [x, y] = drag_by(&mut rt, "c", up);
        assert!((top(&rt, "c") - first).abs() < 2., "it stays in its section");
        assert!(top(&rt, "a") > first + 20., "the others make room");
        rt.pointer_up(x, y);
        rt.frame(0.5);
        let call = reorder(&rx).expect("dropping places it");
        assert_eq!(
            call["params"]["input"],
            json!({"threadId": "c", "section": saved, "below": "b"})
        );
        assert_eq!(listed(&rt, &ids), ["c", "a", "far"], "it stays there at once");
        reply(&mut rt, &call, json!({"sequence": 2}));
        assert_eq!(listed(&rt, &ids), ["c", "a", "far"]);
        sidebar_change(
            &mut rt,
            json!({"kind": "row.updated", "row": row("c", section, "a")}),
        );
        rt.frame(0.5);
        assert_eq!(listed(&rt, &ids), ["c", "a", "far"]);

        drop_on(&mut rt, "far", "a");
        let call = there(&rx, "threads.reorder");
        assert_eq!(
            call["params"]["input"],
            json!({"machine": "studio", "command": "threads.reorder",
                "input": {"threadId": "far", "section": saved, "above": "a", "below": "b"}})
        );
        assert_eq!(listed(&rt, &ids), ["c", "far", "a"]);
        deliver(
            &mut rt,
            &studio,
            json!({"item": {"kind": "row.updated", "row": row("far", section, "an")}}),
        );
        rt.frame(0.5);
        assert_eq!(listed(&rt, &ids), ["c", "far", "a"]);

        drop_on(&mut rt, "a", "c");
        let call = reorder(&rx).expect("dropping places it");
        assert_eq!(listed(&rt, &ids), ["a", "c", "far"]);
        receive(
            &mut rt,
            Data::from_json(&json!({"id": call["id"], "error": {"message": "Refused"}})),
        );
        rt.frame(0.5);
        assert_eq!(listed(&rt, &ids), ["c", "far", "a"], "a refused move goes back");
        assert!(shows(&rt, "Refused"));
    }
}

#[test]
fn a_thread_dragged_under_its_project_stays_with_those_active_or_working() {
    let (mut rt, rx, _) = threads(
        &[
            grouped("g1", "active", " c g1 c"),
            row("a1", "active", "b"),
            row("a2", "active", "d"),
            row("w1", "working", "a"),
            row("w2", "working", "c"),
        ],
        row("far", "settled", "a"),
    );
    workspace_action(&mut rt, "by-project");
    rt.frame(0.5);
    let ids = ["a1", "a2", "w1", "w2"];
    assert_eq!(listed(&rt, &ids), ids);
    let tops = ids.map(|id| top(&rt, id));

    let [x, y] = drag_by(&mut rt, "a1", 400.);
    for (id, at) in [("a1", tops[1]), ("a2", tops[0]), ("w1", tops[2])] {
        assert!((top(&rt, id) - at).abs() < 1.5, "{id} at {} not {at}", top(&rt, id));
    }
    rt.pointer_up(x, y);
    rt.frame(0.5);
    let call = reorder(&rx).expect("dropping places it");
    assert_eq!(
        call["params"]["input"],
        json!({"threadId": "a1", "section": "active", "above": "d"})
    );
    assert_eq!(listed(&rt, &ids), ["a2", "a1", "w1", "w2"]);
    sidebar_change(
        &mut rt,
        json!({"kind": "row.updated", "row": row("a1", "active", "e")}),
    );
    rt.frame(0.5);

    drop_on(&mut rt, "w2", "w1");
    let call = reorder(&rx).expect("dropping places it");
    assert_eq!(
        call["params"]["input"],
        json!({"threadId": "w2", "section": "active", "below": "a"})
    );
    let after = ["a2", "a1", "w2", "w1"];
    assert_eq!(listed(&rt, &ids), after);
    for (id, at) in after.iter().zip(tops) {
        assert!((top(&rt, id) - at).abs() < 1.5, "{id} rests out of place");
    }
}

#[test]
fn a_pin_passes_a_group_whole_and_a_drag_ends_when_the_list_changes() {
    let (mut rt, rx, _) = threads(
        &[
            row("one", "pinned", "b "),
            grouped("g1", "pinned", "d g1 d"),
            grouped("g2", "pinned", "d g1 f"),
            row("two", "pinned", "h "),
        ],
        row("far", "settled", "a"),
    );
    let ids = ["one", "pinned-group-g", "two"];
    assert_eq!(listed(&rt, &ids), ids);
    drop_on(&mut rt, "two", "pinned-group-g");
    let call = reorder(&rx).expect("dropping places it");
    assert_eq!(
        call["params"]["input"],
        json!({"threadId": "two", "section": "pinned", "above": "b ", "below": "d g1 d"})
    );
    assert_eq!(listed(&rt, &ids), ["one", "two", "pinned-group-g"]);
    sidebar_change(
        &mut rt,
        json!({"kind": "row.updated", "row": row("two", "pinned", "c")}),
    );
    rt.frame(0.5);

    let first = top(&rt, "one");
    let up = first - top(&rt, "two");
    let [x, y] = drag_by(&mut rt, "two", up);
    sidebar_change(&mut rt, json!({"kind": "row.removed", "threadId": "one"}));
    rt.frame(0.5);
    rt.pointer_up(x, y);
    rt.frame(0.5);
    assert!(reorder(&rx).is_none());
    assert!((top(&rt, "two") - first).abs() < 1.5);
}
