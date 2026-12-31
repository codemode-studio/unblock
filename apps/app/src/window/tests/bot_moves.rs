use super::{
    linked::{self, HERE},
    linked_bots::{Desk, KEY, RADAR, asked, bot},
    panel::next_call,
    *,
};

/// Opens the Radar that lives here, with only Courier on `studio`.
fn radar_here(desk: &mut Desk) -> Vec<Value> {
    desk.rt.click("bot-radar");
    desk.rt.frame(0.3);
    let calls: Vec<Value> = desk.rx.try_iter().collect();
    desk.studio(json!({"_tag": "Snapshot", "documents": [bot("bot-courier", "Courier")]}));
    calls
}

fn here(desk: &mut Desk, item: Value) {
    deliver(&mut desk.rt, BOTS_STREAM, item);
    desk.rt.frame(0.5);
}

/// Radar with `fields` added to it.
fn radar(fields: Value) -> Value {
    let mut radar = bot("bot-radar", "Radar");
    for (field, value) in fields.as_object().unwrap() {
        radar[field] = value.clone();
    }
    json!({"_tag": "Put", "document": radar})
}

fn moving(stage: &str) -> Value {
    radar(
        json!({"moving": {"moveId": "m", "to": {"machine": KEY, "label": "Studio"}, "stage": stage, "at": 1}}),
    )
}

fn said(at: &str, kind: &str, id: &str, text: &str) -> Value {
    json!({"item": {"id": id, "type": kind, "runId": "r", "messageId": id, "text": text,
        "status": "completed", "createdAt": at, "startedAt": at}})
}

/// What a chat says before and after 12:00 on one day.
fn chat() -> Value {
    json!({"item": {"kind": "snapshot", "projection": {"thread": {"id": "t-bot-radar"}, "runs": [],
        "visibleTurnItems": [
            said("2026-01-02T10:00:00Z", "user_message", "m1", "Is the nightly green?"),
            said("2026-01-02T14:00:00Z", "user_message", "m2", "And now?")]}}})
}

const NOON: i64 = 1_767_355_200_000;

fn top(rt: &Runtime<Window>, text: &str) -> f32 {
    let elements = rt.elements();
    let found = elements
        .iter()
        .find(|e| !e.exiting && e.rect[0] > 280. && e.text.as_deref() == Some(text));
    found.unwrap_or_else(|| panic!("no {text}")).rect[1]
}

#[test]
fn a_bot_is_moved_from_its_menu_and_says_what_changes() {
    let mut desk = Desk::open();
    radar_here(&mut desk);
    here(&mut desk, radar(json!({"routines": ["a1", "a2"]})));
    let all = next_call(&desk.rx, "automations.all");
    let routine = |id: &str, name: &str, kind: &str| json!({"id": id, "name": name, "enabled": true, "triggers": [{"kind": kind}]});
    deliver(
        &mut desk.rt,
        all["id"].as_str().unwrap(),
        json!({"_tag": "Snapshot", "documents": [
            routine("a1", "Nightly check", "schedule"), routine("a2", "Deploys", "webhook")]}),
    );
    desk.rt.click("bot-options");
    desk.rt.frame(0.3);
    desk.rt.click("bot-move");
    desk.rt.frame(0.3);
    assert!(desk.rt.find("bot-move-here").is_none());
    desk.rt.click("bot-move-studio");
    desk.rt.frame(0.4);
    assert!(shows(&desk.rt, "Move Radar to Studio?"));
    let says = "Its chat, memory and routines move too. “Deploys” arrives turned off, because its webhook address changes.";
    assert!(shows(&desk.rt, says));

    desk.rt.click("bot-move-dialog-confirm");
    let ask = next_call(&desk.rx, "bots.move");
    let input = json!({"machine": HERE, "bot": "bot-radar", "to": "studio"});
    assert_eq!(ask["params"]["input"], input);
    receive(
        &mut desk.rt,
        Data::from_json(&json!({"id": ask["id"], "error": {"message": "Radar is working."}})),
    );
    desk.rt.frame(0.3);
    assert!(shows(&desk.rt, "Radar is working."));

    desk.rt.click("bot-move-dialog-confirm");
    let again = next_call(&desk.rx, "bots.move");
    here(&mut desk, moving("sending"));
    reply(&mut desk.rt, &again, json!({"moveId": "m"}));
    desk.rt.frame(0.5);
    assert!(desk.rt.find("bot-move-dialog").is_none());
    assert!(shows(&desk.rt, "Moving to Studio"));
}

#[test]
fn a_bot_that_is_moving_takes_nothing_until_it_arrives_or_the_move_is_cancelled() {
    let mut desk = Desk::open();
    let calls = radar_here(&mut desk);
    let thread = asked(&calls, "threads.thread")["id"].as_str().unwrap();
    deliver(&mut desk.rt, thread, chat()["item"].clone());
    here(&mut desk, moving("sending"));
    let _ = desk.rx.try_iter().count();
    desk.rt.click("composer-bot-radar");
    desk.rt.paste("Later");
    desk.rt.frame(0.2);
    press(&mut desk.rt, rune::Key::Enter);
    desk.rt.click("bot-inspector-permissions");
    desk.rt.frame(0.3);
    assert!(desk.rt.find("bot-permissions-menu").is_none());
    assert_eq!(desk.rx.try_iter().count(), 0);

    desk.rt.click("bot-move-cancel");
    let cancel = next_call(&desk.rx, "bots.cancelMove");
    assert_eq!(
        cancel["params"]["input"],
        json!({"machine": HERE, "bot": "bot-radar"})
    );
    receive(
        &mut desk.rt,
        Data::from_json(&json!({"id": cancel["id"], "error": {"message": "Studio is away."}})),
    );
    desk.rt.frame(0.3);
    queue::unfold(&mut desk.rt);
    assert!(shows(&desk.rt, "Studio is away"));

    here(&mut desk, radar(json!({})));
    eprintln!(
        "CALLS {:?} chat {}",
        desk.rx.try_iter().collect::<Vec<_>>(),
        shows(&desk.rt, "And now?")
    );
    desk.rt.click("send");
    next_call(&desk.rx, "bots.send");
}

#[test]
fn a_move_that_failed_says_why_until_it_is_dismissed() {
    let mut desk = Desk::open();
    radar_here(&mut desk);
    let failed =
        json!({"why": "The disk is full.", "to": {"machine": KEY, "label": "Studio"}, "at": 1});
    here(&mut desk, radar(json!({"moveFailed": failed})));
    assert!(shows(&desk.rt, "Couldn’t move to Studio"));
    assert!(shows(&desk.rt, "The disk is full"));
    desk.rt.click("bot-move-failed-dismiss");
    next_call(&desk.rx, "bots.cancelMove");
    here(&mut desk, radar(json!({})));
    assert!(!shows(&desk.rt, "Couldn’t move to Studio"));
}

#[test]
fn a_bot_is_taken_back_once_the_machine_it_was_going_to_is_unlinked() {
    let mut desk = Desk::open();
    radar_here(&mut desk);
    here(&mut desk, moving("confirming"));
    assert!(desk.rt.find("bot-move-cancel").is_some());
    desk.away();
    assert!(shows(&desk.rt, "It isn’t answering"));
    desk.unlink();
    assert!(desk.rt.find("bot-move-cancel").is_none());
    desk.rt.click("bot-move-restore");
    let restore = next_call(&desk.rx, "bots.restoreMove");
    assert_eq!(
        restore["params"]["input"],
        json!({"machine": HERE, "bot": "bot-radar"})
    );
}

#[test]
fn the_page_and_what_was_being_written_follow_a_bot_to_its_new_machine() {
    let mut desk = Desk::open();
    let calls = radar_here(&mut desk);
    let thread = asked(&calls, "threads.thread")["id"].as_str().unwrap();
    deliver(&mut desk.rt, thread, chat()["item"].clone());
    desk.rt.click("composer-bot-radar");
    desk.rt.paste("Not sent yet");
    desk.rt.frame(0.2);
    bots::attach(&mut desk.rt, &desk.rx, "att-0", "README.md");
    here(&mut desk, moving("confirming"));
    let _ = desk.rx.try_iter().count();

    here(&mut desk, json!({"_tag": "Deleted", "key": "bot-radar"}));
    let where_to = next_call(&desk.rx, "bots.whereabouts");
    assert_eq!(where_to["params"]["input"], json!({"bot": "bot-radar"}));
    assert!(desk.rt.find("composer-bot-radar").is_some());
    reply(
        &mut desk.rt,
        &where_to,
        json!({"state": "moved", "machine": KEY, "label": "Studio", "bot": "bot-radar"}),
    );
    desk.rt.frame(0.3);
    assert!(desk.rt.find("composer-bot-radar").is_some());
    let moved = json!([{"from": {"machine": HERE, "label": "Desk"}, "to": {"machine": KEY, "label": "Studio"}, "at": NOON}]);
    desk.studio(radar(json!({"moves": moved})));

    let composer = format!("composer-{RADAR}");
    assert!(desk.rt.find(&composer).is_some());
    desk.rt.update(|s, _| {
        assert_eq!(s.text_fields[&composer].text, "Not sent yet");
        assert!(!s.text_fields.contains_key("composer-bot-radar"));
    });
    assert!(desk.rt.find("attachment-preview-0").is_some());
    let calls: Vec<Value> = desk.rx.try_iter().collect();
    let chat_there = asked(&calls, "threads.thread");
    assert_eq!(chat_there["params"]["input"]["machine"], "studio");
    deliver(&mut desk.rt, chat_there["id"].as_str().unwrap(), chat());
    desk.rt.frame(0.5);
    let row = top(&desk.rt, "Moved from");
    assert!(top(&desk.rt, "Is the nightly green?") < row && row < top(&desk.rt, "And now?"));
}

#[test]
fn a_bot_that_moved_out_of_reach_says_where_it_went() {
    let mut desk = Desk::open();
    radar_here(&mut desk);
    let _ = desk.rx.try_iter().count();
    here(&mut desk, json!({"_tag": "Deleted", "key": "bot-radar"}));
    let where_to = next_call(&desk.rx, "bots.whereabouts");
    let elsewhere =
        json!({"state": "moved", "machine": "ed25519:attic", "label": "Attic", "bot": "bot-radar"});
    reply(&mut desk.rt, &where_to, elsewhere);
    desk.rt.frame(0.5);
    assert!(shows(&desk.rt, "Radar moved to Attic."));
    assert!(desk.rt.find("composer-studio/bot-courier").is_some());
}

#[test]
fn where_the_threads_of_a_bot_run_is_picked_in_its_panel() {
    let mut desk = Desk::open();
    radar_here(&mut desk);
    desk.rt.click("bot-inspector-threads");
    desk.rt.frame(0.3);
    desk.rt.click("bot-threads-auto");
    let update = next_call(&desk.rx, "bots.update");
    let input = json!({"bot": "bot-radar", "threadsOn": "auto"});
    assert_eq!(update["params"]["input"], input);
    let updated = radar(json!({"threadsOn": "auto"}))["document"].clone();
    reply(&mut desk.rt, &update, json!({"bot": updated}));
    desk.rt.frame(0.3);
    let row = element(&desk.rt, "bot-inspector-threads");
    assert_eq!(row.label.as_deref(), Some("Threads run on: Auto"));
}

/// Radar moves from here to `studio`, whose list then has it.
fn arrives(desk: &mut Desk) {
    here(desk, json!({"_tag": "Deleted", "key": "bot-radar"}));
    let where_to = next_call(&desk.rx, "bots.whereabouts");
    reply(&mut desk.rt, &where_to, whereabouts(KEY, "Studio"));
    desk.studio(radar(json!({})));
    let _ = desk.rx.try_iter().count();
}

/// What `studio` was asked to do for its Radar.
fn asked_there(desk: &Desk, command: &str) -> Value {
    let asked = linked::there(&desk.rx, command)["params"]["input"].take();
    assert_eq!(asked["machine"], "studio");
    asked["input"].clone()
}

#[test]
fn unsaved_instructions_follow_a_bot_and_are_saved_where_it_lives() {
    let mut desk = Desk::open();
    radar_here(&mut desk);
    desk.rt.click("bot-inspector-instructions");
    desk.rt.paste(" Never merge.");
    desk.rt.frame(0.2);
    here(&mut desk, moving("sending"));
    desk.rt.paste(" Ask first.");
    desk.rt.frame(0.2);

    arrives(&mut desk);
    assert!(desk.rt.find(&format!("composer-{RADAR}")).is_some());
    assert!(shows(&desk.rt, "Watch CI. Never merge. Ask first."));
    desk.rt.click("bot-instructions-save");
    assert_eq!(
        asked_there(&desk, "bots.update"),
        json!({"bot": "bot-radar", "instructions": "Watch CI. Never merge. Ask first."})
    );
}

#[test]
fn a_name_being_edited_is_saved_where_its_bot_moved() {
    let mut desk = Desk::open();
    radar_here(&mut desk);
    desk.rt.click("bot-inspector-identity");
    desk.rt.frame(0.3);
    desk.rt.paste(" two");
    desk.rt.frame(0.2);
    arrives(&mut desk);
    desk.rt.click("bot-identity-save");
    assert_eq!(asked_there(&desk, "bots.update")["name"], "Radar two");
}

#[test]
fn an_open_note_is_saved_where_its_bot_moved() {
    let mut desk = Desk::open();
    radar_here(&mut desk);
    desk.rt.click("bot-memory");
    desk.rt.frame(0.3);
    desk.rt.paste("Main is green.");
    desk.rt.frame(0.2);
    arrives(&mut desk);
    desk.rt.click("bot-memory-save");
    assert_eq!(
        asked_there(&desk, "bots.memoryWrite"),
        json!({"bot": "bot-radar", "path": "index.md", "content": "Main is green."})
    );
}

#[test]
fn an_open_routine_is_saved_where_its_bot_moved() {
    let mut desk = Desk::open();
    radar_here(&mut desk);
    desk.rt.click("bot-routine-add");
    desk.rt.frame(0.3);
    desk.rt.paste("Nightly");
    let prompt = automations::field(&desk.rt, "routine-prompt-");
    desk.rt.click(&prompt);
    desk.rt.paste("Check CI.");
    desk.rt.frame(0.2);
    arrives(&mut desk);
    desk.rt.click("routine-submit");
    let added = asked_there(&desk, "bots.addRoutine");
    assert_eq!(added["bot"], "bot-radar");
    assert_eq!(added["name"], "Nightly");
    assert_eq!(added["prompt"], "Check CI.");
}

fn whereabouts(machine: &str, label: &str) -> Value {
    json!({"state": "moved", "machine": machine, "label": label, "bot": "bot-radar"})
}

/// What is written to the bot `id`, whichever page is open.
fn written(desk: &Desk, id: &str) -> Option<String> {
    let edit = desk.rt.state.text_fields.get(&format!("composer-{id}"))?;
    Some(edit.text.to_string())
}

#[test]
fn a_draft_follows_its_bot_while_another_page_is_open() {
    let mut desk = Desk::open();
    radar_here(&mut desk);
    desk.rt.click("composer-bot-radar");
    desk.rt.paste("Not sent yet");
    desk.rt.frame(0.2);
    desk.rt.click("studio/bot-courier");
    desk.rt.frame(0.3);
    let _ = desk.rx.try_iter().count();

    here(&mut desk, json!({"_tag": "Deleted", "key": "bot-radar"}));
    desk.studio(radar(json!({})));
    let calls: Vec<Value> = desk.rx.try_iter().collect();
    for call in &calls {
        if call["params"]["id"] == "bots.whereabouts" {
            reply(&mut desk.rt, call, whereabouts(KEY, "Studio"));
        }
    }
    desk.rt.frame(0.3);
    assert!(desk.rt.find("composer-studio/bot-courier").is_some());
    assert_eq!(written(&desk, RADAR).as_deref(), Some("Not sent yet"));
    assert_eq!(written(&desk, "bot-radar"), None);
}

#[test]
fn a_draft_follows_a_bot_that_moved_while_the_window_was_closed() {
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("bot-moves"),
        space: "test".into(),
        socket: "unused".into(),
    };
    std::fs::create_dir_all(workspace.home.join("spaces/test")).unwrap();
    let mut desk = Desk::open();
    desk.rt
        .update(|s, _| s.restore_session(workspace.session()).unwrap());
    let _ = desk.radar();
    desk.rt.click(&format!("composer-{RADAR}"));
    desk.rt.paste("Not sent yet");
    desk.rt.frame(0.2);
    drop(desk);

    let mut desk = Desk::launched();
    desk.rt
        .update(|s, _| s.restore_session(workspace.session()).unwrap());
    assert_eq!(written(&desk, RADAR).as_deref(), Some("Not sent yet"));
    let radar = radar(json!({}))["document"].take();
    here(&mut desk, json!({"_tag": "Snapshot", "documents": [radar]}));
    let _ = desk.rx.try_iter().count();
    desk.studio(json!({"_tag": "Snapshot", "documents": [bot("bot-courier", "Courier")]}));
    let calls: Vec<Value> = desk.rx.try_iter().collect();
    for call in &calls {
        if call["params"]["input"]["command"] == "bots.whereabouts" {
            let output = whereabouts(HERE, "Desk");
            reply(
                &mut desk.rt,
                call,
                json!({"machine": KEY, "output": output}),
            );
        }
    }
    desk.rt.frame(0.3);
    assert_eq!(written(&desk, "bot-radar").as_deref(), Some("Not sent yet"));
    assert_eq!(written(&desk, RADAR), None);
    drop(desk);
    std::fs::remove_dir_all(&workspace.home).unwrap();
}

#[test]
fn the_composer_of_a_bot_with_routines_stays_in_place_while_its_page_loads() {
    let mut desk = Desk::open();
    let fresh = json!({"threadId": null, "routines": ["r"]});
    here(&mut desk, radar(fresh));
    let _ = desk.rx.try_iter().count();
    desk.rt.click("bot-radar");
    desk.rt.frame(1.0);
    let activity = next_call(&desk.rx, "bots.activity");
    let before = rect(&desk.rt, "composer-bot-radar");
    let created = json!({"id": "a", "kind": "routine", "routineId": "r", "routineName": "Nightly", "createdAt": 1});
    reply(
        &mut desk.rt,
        &activity,
        json!({"botId": "bot-radar", "activities": [created]}),
    );
    desk.rt.frame(0.5);
    assert!(shows(&desk.rt, "Nightly"));
    assert_eq!(rect(&desk.rt, "composer-bot-radar"), before);
}
