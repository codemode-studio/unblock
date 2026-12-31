use super::drafts::{press_key, rows, write_draft};
use super::*;

pub(super) fn hover(rt: &mut Runtime<Window>, key: &str) {
    let [x, y, w, h] = rect(rt, key);
    rt.pointer_move(x + w / 2., y + h / 2.);
    rt.frame(0.1);
    rt.frame(0.5);
}

/// Discards a draft and returns what its toast ends its keys with.
fn discard(rt: &mut Runtime<Window>, rx: &Receiver<Value>, text: &str) -> String {
    write_draft(rt, rx, text);
    press_key(rt, rx, "t");
    let row = row_key(rt, text);
    press_key(rt, rx, &format!("discard-{row}"));
    rt.pointer_move(400., 60.);
    rt.frame(0.5);
    row.replace("draft:", "")
}

fn row_key(rt: &Runtime<Window>, title: &str) -> String {
    rt.elements()
        .into_iter()
        .filter(|e| !e.exiting && e.label.as_deref() == Some(title))
        .find_map(|e| e.key.filter(|key| key.starts_with("draft:")))
        .unwrap()
}

#[test]
fn several_discarded_drafts_each_keep_their_own_undo() {
    let (mut rt, rx) = live_header();
    let first = discard(&mut rt, &rx, "First idea");
    let second = discard(&mut rt, &rx, "Second idea");
    hover(&mut rt, &format!("discarded-{second}"));
    press_key(&mut rt, &rx, &format!("undo-{first}"));
    assert_eq!(rows(&rt), ["First idea"]);
    rt.update(|s, _| {
        let field = &s.text_fields[&format!("composer-{first}")];
        assert_eq!(field.text, "First idea");
    });
    press_key(&mut rt, &rx, &format!("undo-{second}"));
    assert_eq!(rows(&rt).len(), 2);
}

#[test]
fn a_toast_waits_under_the_pointer_and_closes_once_left() {
    let (mut rt, rx) = live_header();
    let id = discard(&mut rt, &rx, "Worth keeping");
    let toast = format!("discarded-{id}");
    hover(&mut rt, &toast);
    rt.frame(20.);
    rt.frame(0.1);
    assert!(rt.find(&toast).is_some(), "it closed under the pointer");
    rt.pointer_move(400., 60.);
    rt.frame(0.1);
    rt.frame(9.);
    rt.frame(0.1);
    assert!(rt.find(&toast).is_none(), "it never closed");
    rt.frame(1.);
    assert!(rows(&rt).is_empty());
}

#[test]
fn a_toast_leaves_with_a_swipe_out_and_returns_from_one_inward() {
    let (mut rt, rx) = live_header();
    let id = discard(&mut rt, &rx, "Worth keeping");
    let toast = format!("discarded-{id}");
    let swipe = |rt: &mut Runtime<Window>, dx: f32| {
        let [x, y, _, h] = rect(rt, &toast);
        let (x, y) = (x + 40., y + h / 2.);
        rt.pointer_move(x, y);
        rt.frame(0.1);
        rt.pointer_down(x, y);
        rt.pointer_move(x + dx / 2., y);
        rt.frame(0.1);
        rt.pointer_move(x + dx, y);
        rt.frame(0.1);
        let held = rect(rt, &toast)[0];
        rt.pointer_up(x + dx, y);
        rt.frame(0.1);
        rt.frame(0.5);
        held
    };
    let at = rect(&rt, &toast)[0];
    let held = swipe(&mut rt, -120.);
    assert!(held < at && held > at - 20., "pulled from {at} to {held}");
    assert_eq!(rect(&rt, &toast)[0], at, "it did not return");
    let held = swipe(&mut rt, 60.);
    assert!((held - at - 60.).abs() < 1., "it left the pointer: {held}");
    assert!(rt.find(&toast).is_none());
}

#[test]
fn toasts_move_when_their_position_changes() {
    let (mut rt, rx) = live_runtime();
    let _stream = connect_thread(&mut rt, &rx);
    let watch = rx
        .try_iter()
        .find(|c| c["params"]["id"] == "settings.changes")
        .unwrap();
    let watch = watch["id"].as_str().unwrap();
    let settings = |value: &str| json!({"_tag":"Snapshot","settings":[{"id":"threads.toastPosition","value":value}]});
    let id = discard(&mut rt, &rx, "Worth keeping");
    let toast = format!("discarded-{id}");
    let mut place = |value: &str| {
        deliver(&mut rt, watch, settings(value));
        rt.frame(0.1);
        rt.frame(0.5);
        let [x, y, _, _] = rect(&rt, &toast);
        (x, y)
    };
    let (left, top) = place("top-left");
    let (center, _) = place("top-center");
    let (right, bottom) = place("bottom-right");
    assert_eq!(top, 61.);
    assert!(left < center && center < right && bottom > top);
    assert_eq!(center - left, right - center);
}
