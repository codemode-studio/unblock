use super::*;

fn row(id: &str, section: &str, group: Value) -> Value {
    json!({
        "threadId": id, "projectId": "p", "title": format!("Thread {id}"), "section": section,
        "orderKey": id, "updatedAt": "2026-12-15T10:10:00Z", "providerInstanceId": "scripted",
        "group": group
    })
}

fn on_a_12_hour_clock() -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_runtime();
    rt.set_system_hour_cycle(rune::HourCycle::H12);
    rt.set_languages(["en-US"]);
    connect_thread(&mut rt, &rx);
    let settings = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "settings.changes")
        .expect("follow settings")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    (rt, rx, settings)
}

fn custom(rt: &mut Runtime<Window>) {
    rt.click("thread-options");
    rt.frame(0.3);
    rt.click("options-snooze");
    rt.frame(0.3);
    rt.click("snooze-custom");
    rt.frame(0.3);
    assert!(rt.find("custom-snooze").is_some());
}

fn retype(rt: &mut Runtime<Window>, field: &str, text: &str) {
    rt.click(field);
    chord(rt, 'a', rune::Mods::default());
    rt.paste(text);
    rt.frame(0.1);
}

fn snooze(rt: &mut Runtime<Window>) {
    rt.click("custom-snooze-submit");
    rt.frame(0.3);
}

fn asked(rx: &Receiver<Value>, command: &str) -> Vec<Value> {
    rx.try_iter()
        .filter(|call| call["params"]["id"] == command)
        .collect()
}

fn days_since_1970(year: i64, month: i64, day: i64) -> i64 {
    let (month, year) = if month > 2 {
        (month - 3, year)
    } else {
        (month + 9, year - 1)
    };
    365 * year + year / 4 - year / 100 + year / 400 + (153 * month + 2) / 5 + day - 719_469
}

/// The wake time a snooze asks for, in seconds since 1970.
fn until(call: &Value) -> f64 {
    let until = call["params"]["input"]["until"].as_str().unwrap();
    let part = |at: std::ops::Range<usize>| until[at].parse::<i64>().unwrap();
    let days = days_since_1970(part(0..4), part(5..7), part(8..10));
    (days * 86_400 + part(11..13) * 3600 + part(14..16) * 60 + part(17..19)) as f64
}

fn hours_away(call: &Value) -> f64 {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap();
    (until(call) - now.as_secs_f64()) / 3600.
}

fn day(key: &str) -> Vec<i64> {
    key.strip_prefix("snooze-calendar-")
        .unwrap_or_else(|| panic!("{key} is no day"))
        .split('-')
        .map(|part| part.parse().unwrap())
        .collect()
}

/// The day the calendar's focus is on.
fn reached(rt: &Runtime<Window>) -> i64 {
    let [year, month, day] = day(&focused(rt).unwrap())[..] else {
        panic!("a day has a year, a month and a number");
    };
    days_since_1970(year, month, day)
}

#[test]
fn a_custom_snooze_takes_a_day_from_the_keyboard_and_a_typed_time() {
    let (mut rt, rx, _) = on_a_12_hour_clock();
    custom(&mut rt);
    rt.click("snooze-date");
    rt.frame(0.3);
    let opened = focused(&rt).unwrap();
    for (key, days) in [
        (rune::Key::Right, 1),
        (rune::Key::Down, 7),
        (rune::Key::Up, -7),
        (rune::Key::Left, -1),
    ] {
        let before = reached(&rt);
        press(&mut rt, key);
        assert_eq!(reached(&rt), before + days);
    }
    assert_eq!(focused(&rt).unwrap(), opened, "there and back");
    press(&mut rt, rune::Key::PageDown);
    press(&mut rt, rune::Key::PageDown);
    rt.frame(0.1);
    let later = focused(&rt).unwrap();
    let months = |key: &str| day(key)[0] * 12 + day(key)[1];
    assert_eq!(months(&later), months(&opened) + 2);
    press(&mut rt, rune::Key::Home);
    let sunday = focused(&rt).unwrap();
    assert!(
        element(&rt, &sunday).label.unwrap().starts_with("Sunday, "),
        "a week starts on Sunday in the United States"
    );
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    assert!(rt.find("snooze-calendar").is_none(), "a day closes it");
    assert_eq!(focused(&rt).as_deref(), Some("snooze-date"));

    retype(&mut rt, "snooze-time", "9:05");
    snooze(&mut rt);
    assert!(shows(&rt, "Add AM or PM to the time."));
    assert!(asked(&rx, "threads.snooze").is_empty());
    retype(&mut rt, "snooze-time", "9:05 am");
    assert!(rt.find("custom-snooze-error").is_none());
    snooze(&mut rt);
    let call = asked(&rx, "threads.snooze").remove(0);
    assert_eq!(call["params"]["input"]["threadId"], "t");
    assert_eq!(
        until(&call) % 300.,
        0.,
        "the time as typed, with no seconds"
    );
    let days = hours_away(&call) / 24.;
    assert!((50.0..64.).contains(&days), "{days} days away");
    assert!(rt.find("custom-snooze").is_none());
}

#[test]
fn a_custom_snooze_refuses_what_has_passed_and_counts_a_duration_from_the_press() {
    let (mut rt, rx, _) = on_a_12_hour_clock();
    custom(&mut rt);
    rt.click("snooze-date");
    rt.frame(0.3);
    for _ in 0..3 {
        press(&mut rt, rune::Key::PageUp);
    }
    let today = focused(&rt).unwrap();
    press(&mut rt, rune::Key::Left);
    assert_eq!(
        focused(&rt).as_deref(),
        Some(&*today),
        "no day before today"
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    assert!(rt.find("snooze-calendar").is_none());
    assert!(
        rt.find("custom-snooze").is_some(),
        "Escape closes only the calendar"
    );
    rt.click("snooze-date");
    rt.frame(0.3);
    press(&mut rt, rune::Key::PageUp);
    rt.frame(0.1);
    rt.click(&today);
    rt.frame(0.3);
    retype(&mut rt, "snooze-time", "12:00 AM");
    snooze(&mut rt);
    assert!(shows(&rt, "That time has passed. Choose a later one."));

    rt.click("snooze-mode-after");
    rt.frame(0.3);
    assert!(rt.find("custom-snooze-error").is_none());
    rt.click("snooze-amount-plus");
    rt.frame(0.1);
    rt.click("snooze-amount");
    press(&mut rt, rune::Key::Up);
    assert_eq!(rt.state.text_fields["snooze-amount"].text, "4");
    rt.click("snooze-unit");
    rt.frame(0.3);
    rt.click("snooze-unit-d");
    rt.frame(0.3);
    retype(&mut rt, "snooze-amount", "0");
    snooze(&mut rt);
    assert!(shows(
        &rt,
        "Enter a duration between 1 minute and 9,999 days."
    ));
    retype(&mut rt, "snooze-amount", "1.5");
    snooze(&mut rt);
    let away = hours_away(&asked(&rx, "threads.snooze").remove(0));
    assert!((35.9..36.1).contains(&away), "{away} hours away");
}

#[test]
fn enter_in_a_custom_snooze_snoozes_for_what_was_typed() {
    let (mut rt, rx, _) = on_a_12_hour_clock();
    custom(&mut rt);
    rt.click("snooze-mode-after");
    rt.frame(0.3);
    retype(&mut rt, "snooze-amount", "5");
    press(&mut rt, rune::Key::Up);
    assert_eq!(rt.state.text_fields["snooze-amount"].text, "6");
    press(&mut rt, rune::Key::Down);
    assert_eq!(rt.state.text_fields["snooze-amount"].text, "5");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    let call = asked(&rx, "threads.snooze").remove(0);
    let away = hours_away(&call);
    assert!((4.9..5.1).contains(&away), "{away} hours away");
    reply(&mut rt, &call, json!({}));
    assert!(rt.find("custom-snooze").is_none());

    custom(&mut rt);
    retype(&mut rt, "snooze-time", "soon");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    assert!(shows(&rt, "Enter a time such as 6:30 PM."));
    assert_eq!(rt.state.text_fields["snooze-time"].text, "soon");
    rt.click("snooze-date");
    rt.frame(0.3);
    press(&mut rt, rune::Key::PageDown);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    retype(&mut rt, "snooze-time", "9:05 am");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    assert_eq!(asked(&rx, "threads.snooze").len(), 1);
    assert!(rt.find("custom-snooze").is_none());
}

#[test]
fn every_snooze_menu_follows_the_options_while_it_is_open() {
    let (mut rt, rx, settings) = on_a_12_hour_clock();
    let set = |rt: &mut Runtime<Window>, minutes: u32| {
        deliver(
            rt,
            &settings,
            json!({"_tag":"Changed","setting":{"id":"threads.snoozePresets","value":[
                {"kind":"after","minutes":minutes}
            ]}}),
        );
        rt.frame(0.1);
    };
    deliver(
        &mut rt,
        &settings,
        json!({"_tag":"Snapshot","settings":[{"id":"threads.snoozePresets","value":[
            {"kind":"after","minutes":180}
        ]}]}),
    );

    rt.click("thread-options");
    rt.frame(0.3);
    rt.click("options-snooze");
    rt.frame(0.3);
    assert!(rt.find("snooze-3h").is_some());
    set(&mut rt, 20);
    assert!(rt.find("snooze-3h").is_none());
    assert!(shows(&rt, "In 20 minutes"));
    press(&mut rt, rune::Key::Escape);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);

    let (x, y) = rt.find("t").unwrap();
    rt.pointer_move(x, y);
    rt.frame(0.2);
    rt.click("thread-snooze-t");
    rt.frame(0.2);
    assert!(rt.find("thread-snooze-time-20m").is_some());
    set(&mut rt, 2880);
    rt.click("thread-snooze-time-2d");
    rt.frame(0.3);
    let call = asked(&rx, "threads.snooze").remove(0);
    assert!((47.9..48.1).contains(&hours_away(&call)));
    reply(&mut rt, &call, json!({}));

    chord(&mut rt, 'k', rune::Mods::default());
    rt.paste(">snooze");
    rt.frame(0.2);
    rt.click("palette-threads.snooze");
    rt.frame(0.2);
    assert!(rt.find("palette-snooze-2d").is_some());
    set(&mut rt, 45);
    assert!(rt.find("palette-snooze-45m").is_some());
    rt.click("palette-snooze-custom");
    rt.frame(0.3);
    assert!(rt.find("page-palette").is_none());
    rt.click("custom-snooze-options");
    rt.frame(0.3);
    assert!(rt.find("custom-snooze").is_none());
    assert!(rt.find("page-settings").is_some());
}

#[test]
fn a_group_snoozes_every_thread_it_holds_and_wakes_them_again() {
    let (mut rt, rx, _) = on_a_12_hour_clock();
    let group = json!({"id": "g", "name": "Release"});
    let rows = |section: &str| {
        json!({
            "kind": "snapshot",
            "rows": [
                row("a", section, group.clone()),
                row("b", section, group.clone()),
                row("t", "active", Value::Null)
            ],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        })
    };
    sidebar_change(&mut rt, rows("active"));
    rt.click("options-active-group-g");
    rt.frame(0.3);
    rt.click("group-snooze");
    rt.frame(0.3);
    rt.click("group-snooze-custom");
    rt.frame(0.3);
    rt.click("snooze-mode-after");
    rt.frame(0.3);
    snooze(&mut rt);
    let calls = asked(&rx, "threads.snooze");
    let ids: Vec<_> = calls
        .iter()
        .map(|call| &call["params"]["input"]["threadId"])
        .collect();
    assert_eq!(ids, ["a", "b"]);
    assert_eq!(until(&calls[0]), until(&calls[1]));
    for call in &calls {
        reply(&mut rt, call, json!({}));
    }

    sidebar_change(&mut rt, rows("snoozed"));
    rt.click("snoozed");
    rt.frame(0.5);
    rt.click("options-snoozed-group-g");
    rt.frame(0.3);
    assert!(rt.find("group-snooze").is_none());
    rt.click("group-wake");
    rt.frame(0.3);
    assert_eq!(asked(&rx, "threads.unsnooze").len(), 2);
}
