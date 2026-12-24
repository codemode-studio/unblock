use super::*;

fn kinds() -> Value {
    json!({"kinds": [
        {"kind": "schedule", "title": "On a schedule", "icon": "clock"},
        {"kind": "webhook", "title": "On a webhook", "icon": "link", "fields": [
            {"name": "idempotencyHeader", "label": "Idempotency header", "kind": "text"}
        ]}
    ]})
}

fn automation(id: &str, name: &str, fields: Value) -> Value {
    let mut automation = json!({
        "id": id, "name": name, "enabled": true, "prompt": "Check the build.", "projectId": "p",
        "machine": "local", "modelSelection": {"instanceId": "agent", "model": "demo"},
        "accessMode": "auto", "workspace": "worktree", "threadMode": "new", "threadId": null,
        "missedGraceMinutes": 360, "createdAt": 1, "updatedAt": 1, "nextRuns": {},
        "nextRunAt": null, "lastRun": null,
        "triggers": [{"id": "t1", "kind": "schedule", "timeOfDay": "02:00", "timezone": "UTC"}]
    });
    for (key, value) in fields.as_object().unwrap() {
        automation[key] = value.clone();
    }
    automation
}

fn run(id: &str, fields: Value) -> Value {
    let mut run = json!({
        "id": id, "triggerId": "t1", "triggerKind": "webhook", "status": "succeeded",
        "createdAt": 1000, "startedAt": 1000, "finishedAt": 9000, "scheduledFor": null,
        "threadId": null, "error": null, "eventKey": null, "depth": 0
    });
    for (key, value) in fields.as_object().unwrap() {
        run[key] = value.clone();
    }
    run
}

/// The newest call of `command` among everything asked so far.
fn call(rx: &Receiver<Value>, command: &str) -> Value {
    rx.try_iter()
        .filter(|call| call["params"]["id"] == command)
        .last()
        .unwrap_or_else(|| panic!("expected {command}"))
}

fn refuse(rt: &mut Runtime<Window>, call: &Value, reason: &str) {
    receive(
        rt,
        Data::from_json(&json!({"id": call["id"], "error": {"data": [
            {"_tag": "Fail", "error": {"_tag": "CommandFailed", "reason": reason}}
        ]}})),
    );
}

fn click(rt: &mut Runtime<Window>, key: &str) {
    rt.click(key);
    settle(rt);
}

/// Draws the frames the page spreads an opening over.
fn settle(rt: &mut Runtime<Window>) {
    for _ in 0..4 {
        rt.frame(0.1);
    }
}

/// The key a versioned field has now.
pub(super) fn field(rt: &Runtime<Window>, prefix: &str) -> String {
    rt.elements()
        .into_iter()
        .filter(|e| !e.exiting)
        .filter_map(|e| e.key)
        .find(|key| key.starts_with(prefix) && !key.ends_with("-field") && !key.ends_with("-box"))
        .unwrap_or_else(|| panic!("no field {prefix}"))
}

/// Opens the page on `automations` and returns the stream it follows.
fn open(rt: &mut Runtime<Window>, rx: &Receiver<Value>, automations: Value) -> String {
    click(rt, "Automations");
    let calls: Vec<_> = rx.try_iter().collect();
    let asked = |id: &str| {
        calls
            .iter()
            .find(|call| call["params"]["id"] == id)
            .unwrap_or_else(|| panic!("expected {id}"))
            .clone()
    };
    reply(rt, &asked("automations.triggers"), kinds());
    reply(rt, &asked("bots.list"), json!({"bots": []}));
    let stream = asked("automations.all")["id"].as_str().unwrap().to_owned();
    deliver(
        rt,
        &stream,
        json!({"_tag": "Snapshot", "documents": automations}),
    );
    settle(rt);
    stream
}

/// Answers the models the page asks for once it has opened.
fn answer_providers(rt: &mut Runtime<Window>, rx: &Receiver<Value>) {
    reply(
        rt,
        &call(rx, "threads.providers"),
        json!([{"id": "agent", "name": "Demo", "driver": "codex", "available": true,
            "models": [{"slug": "demo", "name": "Demo model"}]}]),
    );
    settle(rt);
}

#[test]
fn saving_leaves_triggers_nobody_edited_exactly_as_they_were() {
    let (mut rt, rx) = live_header();
    let webhook =
        json!({"id": "hook", "kind": "webhook", "match": {"action": "opened", "draft": false}});
    let gone = json!({"id": "old", "kind": "sentry.error", "level": 3});
    open(
        &mut rt,
        &rx,
        json!([automation(
            "automation-a",
            "Watch",
            json!({"triggers": [webhook, gone]})
        )]),
    );
    assert!(shows(
        &rt,
        "The extension that adds this trigger is off or was removed."
    ));
    click(&mut rt, "automation-grace");
    click(&mut rt, "automation-grace-menu-60");
    click(&mut rt, "automation-save");
    let saved = call(&rx, "automations.update");
    assert_eq!(
        saved["params"]["input"],
        json!({"automationId": "automation-a", "missedGraceMinutes": 60}),
        "only what changed is sent, so nothing an agent changed meanwhile is overwritten"
    );
    refuse(
        &mut rt,
        &saved,
        "Changing Watch, which works at auto, needs that level.",
    );
    assert!(shows(
        &rt,
        "Changing Watch, which works at auto, needs that level."
    ));

    click(&mut rt, "automation-trigger-row-0");
    let header = field(&rt, "automation-field-0-idempotencyHeader-");
    rt.click(&header);
    rt.paste("X-Delivery-Id");
    rt.frame(0.2);
    click(&mut rt, "automation-save");
    assert_eq!(
        call(&rx, "automations.update")["params"]["input"]["triggers"],
        json!([
            {"id": "hook", "kind": "webhook", "match": {"action": "opened", "draft": false}, "idempotencyHeader": "X-Delivery-Id"},
            gone
        ])
    );
}

#[test]
fn a_new_automation_leaves_the_time_zone_to_the_machine_it_runs_on() {
    let (mut rt, rx) = live_header();
    open(&mut rt, &rx, json!([]));
    click(&mut rt, "automation-new");
    answer_providers(&mut rt, &rx);
    click(&mut rt, "automation-scratch");
    rt.click("automation-new-name");
    rt.paste("Morning check");
    let prompt = field(&rt, "automation-prompt-new-");
    rt.click(&prompt);
    rt.paste("Check the build.");
    rt.frame(0.2);
    click(&mut rt, "automation-save");
    let created = call(&rx, "automations.create");
    assert_eq!(
        created["params"]["input"]["triggers"],
        json!([{"kind": "schedule", "timeOfDay": "09:00", "weekdays": [1, 2, 3, 4, 5]}])
    );
    reply(
        &mut rt,
        &created,
        json!({"automation": automation("automation-n", "Morning check", json!({}))}),
    );
    settle(&mut rt);
    assert_eq!(
        element(&rt, "automation-title").text.as_deref(),
        Some("Morning check")
    );
}

#[test]
fn a_new_automation_gets_full_access_only_when_someone_picks_it() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let preferences = call(&rx, "settings.changes");
    let id = preferences["id"].as_str().unwrap();
    let access = |rt: &mut Runtime<Window>, level: &str| {
        deliver(
            rt,
            id,
            json!({"_tag":"Snapshot","settings":[{"id":"threads.defaultPermissions","value":level}]}),
        );
    };
    open(&mut rt, &rx, json!([]));
    click(&mut rt, "automation-new");
    answer_providers(&mut rt, &rx);
    for (level, shown) in [
        ("full-access", "Approve for me"),
        ("approval-required", "Ask for approval"),
    ] {
        access(&mut rt, level);
        click(&mut rt, "automation-scratch");
        assert!(shows(&rt, shown), "{level}");
        click(&mut rt, "automation-cancel");
    }
    let shortcuts =
        serde_json::from_str(include_str!("../../../fixtures/shortcuts.bindings.json")).unwrap();
    rt.update(|window, _| window.set_shortcuts(&shortcuts));
    let alt = rune::Mods {
        alt: true,
        ..Default::default()
    };
    for open in [false, true] {
        chord(&mut rt, 'a', alt);
        settle(&mut rt);
        assert_eq!(rt.find("automation-scratch").is_some(), open);
    }
}

#[test]
fn a_late_history_never_shows_under_another_automation() {
    let (mut rt, rx) = live_header();
    open(
        &mut rt,
        &rx,
        json!([
            automation("automation-a", "First", json!({})),
            automation("automation-b", "Second", json!({"createdAt": 2})),
        ]),
    );
    let late = call(&rx, "automations.runs");
    click(&mut rt, "automation-b");
    click(&mut rt, "automation-tab-runs");
    let second = call(&rx, "automations.runs");
    assert_eq!(second["params"]["input"]["automationId"], "automation-b");
    reply(&mut rt, &second, json!({"runs": [run("run-b", json!({}))]}));
    reply(&mut rt, &late, json!({"runs": [run("run-a", json!({}))]}));
    assert!(rt.find("automation-run-run-a").is_none());
    assert!(
        !element(&rt, "automation-run-run-b").focusable,
        "a run without a thread opens nothing"
    );
    assert!(shows(&rt, "Passed · On a webhook"));
    assert!(shows(&rt, "8s"));
}

#[test]
fn a_failed_run_says_why_and_runs_again_as_itself() {
    let (mut rt, rx) = live_header();
    let failed = run(
        "run-1",
        json!({"status": "failed", "error": "Usage limit reached.", "threadId": "t"}),
    );
    open(
        &mut rt,
        &rx,
        json!([automation(
            "automation-a",
            "Watch",
            json!({"lastRun": failed})
        )]),
    );
    let history = call(&rx, "automations.runs");
    reply(&mut rt, &history, json!({"runs": [failed]}));
    assert!(
        shows(&rt, "Usage limit reached."),
        "an automation whose last run failed opens on its runs"
    );
    click(&mut rt, "automation-run-again-run-1");
    let retry = call(&rx, "automations.retry");
    assert_eq!(
        retry["params"]["input"],
        json!({"automationId": "automation-a", "runId": "run-1"})
    );
    refuse(&mut rt, &retry, "Automation automation-a is turned off.");
    assert!(shows(&rt, "Automation automation-a is turned off."));
    click(&mut rt, "automation-run-run-1");
    assert!(rt.find("page-automations").is_none());
    assert!(rt.find("header-t").is_some());
}

#[test]
fn an_unsaved_change_outlives_a_lost_connection_and_a_refused_switch_goes_back() {
    let (mut rt, rx) = live_header();
    let stream = open(
        &mut rt,
        &rx,
        json!([automation("automation-a", "Watch", json!({}))]),
    );
    click(&mut rt, "automation-switch-automation-a");
    assert!(shows(&rt, "Off"));
    let toggled = call(&rx, "automations.setEnabled");
    refuse(&mut rt, &toggled, "Turning off Watch needs that level.");
    assert!(!shows(&rt, "Off"));
    assert!(shows(&rt, "Turning off Watch needs that level."));

    click(&mut rt, "automation-thread");
    click(&mut rt, "automation-thread-menu-continue");
    deliver(
        &mut rt,
        &stream,
        json!({"_tag": "Put", "document":
            automation("automation-a", "Renamed by an agent", json!({"updatedAt": 2}))}),
    );
    assert!(shows(&rt, "Renamed by an agent"));
    assert!(shows(&rt, "Same thread"), "the user's own edit stays");
    click(&mut rt, "automation-save");
    offline(&mut rt);
    assert!(shows(&rt, "Same thread"));
    assert!(shows(
        &rt,
        "Connection lost. Check the automation before trying again."
    ));
    assert!(!element(&rt, "automation-save").focusable);
}

#[test]
fn cancel_puts_back_the_prompt_on_screen() {
    let (mut rt, rx) = live_header();
    open(
        &mut rt,
        &rx,
        json!([automation("automation-a", "Watch", json!({}))]),
    );
    let prompt = field(&rt, "automation-prompt-automation-a-");
    rt.click(&prompt);
    rt.paste(" Then deploy it.");
    rt.frame(0.2);
    assert!(shows(&rt, "Check the build. Then deploy it."));
    click(&mut rt, "automation-cancel");
    assert!(shows(&rt, "Check the build."));
    assert!(rt.find("automation-save-bar").is_none());
}

#[test]
fn scrolled_automations_reopen_where_they_were_left() {
    let (mut rt, rx) = live_header();
    let listed: Vec<_> = (0..40)
        .map(|n| {
            automation(
                &format!("a{n}"),
                &format!("Automation {n}"),
                json!({"createdAt": n}),
            )
        })
        .collect();
    open(&mut rt, &rx, json!(listed));
    settle(&mut rt);
    let (x, y) = rt.find("a2").unwrap();
    rt.wheel(x, y, -1500.);
    settle(&mut rt);
    let left = rect(&rt, "a20");
    click(&mut rt, "t");
    assert!(rt.find("a20").is_none());
    rx.try_iter().for_each(drop);
    open(&mut rt, &rx, json!(listed));
    settle(&mut rt);
    assert_eq!(rect(&rt, "a20"), left);
}

#[test]
fn answers_and_choices_on_the_automations_page_redraw_nothing_around_it() {
    let (mut rt, rx) = live_header();
    open(
        &mut rt,
        &rx,
        json!([
            automation("a", "Nightly", json!({"createdAt": 1})),
            automation("b", "Weekly", json!({"createdAt": 2}))
        ]),
    );
    settle(&mut rt);
    let around = rt.state.shell.around_page();
    let drawn = rt.state.shell.drawn();
    click(&mut rt, "b");
    let runs = call(&rx, "automations.runs");
    reply(&mut rt, &runs, json!({"runs": [], "next": null}));
    settle(&mut rt);
    assert!(rt.state.shell.drawn() > drawn);
    assert_eq!(rt.state.shell.around_page(), around);
}

#[test]
fn choosing_an_automation_that_opens_on_its_runs_repaints_only_what_changes() {
    let (mut rt, rx) = live_header();
    let failed = run("r", json!({"status": "failed", "error": "Tests failed"}));
    open(
        &mut rt,
        &rx,
        json!([
            automation("a", "Nightly", json!({"createdAt": 1})),
            automation("b", "Weekly", json!({"createdAt": 2, "lastRun": failed}))
        ]),
    );
    settle(&mut rt);
    rt.click("b");
    for _ in 0..6 {
        rt.frame(1. / 60.);
        assert!(
            rt.frame_cache_counts().paint_hits > 0,
            "the whole window was painted again"
        );
    }
    assert!(rt.find("automation-runs-b").is_some());
}
