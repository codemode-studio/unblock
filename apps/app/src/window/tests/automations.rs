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
    open_with(rt, rx, automations, kinds())
}

fn open_with(
    rt: &mut Runtime<Window>,
    rx: &Receiver<Value>,
    automations: Value,
    kinds: Value,
) -> String {
    let (stream, triggers) = enter(rt, rx);
    reply(rt, &triggers, kinds);
    deliver(
        rt,
        &stream,
        json!({"_tag": "Snapshot", "documents": automations}),
    );
    settle(rt);
    stream
}

fn enter(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> (String, Value) {
    click(rt, "Automations");
    let calls: Vec<_> = rx.try_iter().collect();
    let asked = |id: &str| {
        calls
            .iter()
            .find(|call| call["params"]["id"] == id)
            .unwrap_or_else(|| panic!("expected {id}"))
            .clone()
    };
    let stream = asked("automations.all")["id"].as_str().unwrap().to_owned();
    (stream, asked("automations.triggers"))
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
fn a_tab_with_no_tasks_is_where_the_first_is_made() {
    let (mut rt, rx) = live_header();
    let (stream, triggers) = enter(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"_tag": "Snapshot", "documents": []}),
    );
    settle(&mut rt);
    let card = element(&rt, "automation-scratch").path;
    assert!(rt.find("automation-categories").is_none());
    reply(&mut rt, &triggers, kinds());
    settle(&mut rt);
    assert!(rt.find("automation-categories").is_some());
    assert_eq!(element(&rt, "automation-scratch").path, card);
    let scratch = rect(&rt, "automation-scratch");
    answer_providers(&mut rt, &rx);
    assert!(rt.find("automation-describe-create").is_some());
    assert_eq!(rect(&rt, "automation-scratch"), scratch, "the cards stay put");
    let on_the_tab = |rt: &Runtime<Window>| {
        rt.find("automations-area-tasks").is_some()
            && rt.find("automation-scratch").is_some()
            && rt.find("automations-parent").is_none()
            && rt.find("automation-new").is_none()
    };
    assert!(on_the_tab(&rt));

    click(&mut rt, "automation-scratch");
    assert!(rt.find("automations-parent").is_some() && rt.find("automation-scratch").is_none());
    click(&mut rt, "automation-cancel");
    assert!(on_the_tab(&rt), "cancelling goes back to the tab");

    deliver(
        &mut rt,
        &stream,
        json!({"_tag": "Put", "document": automation("automation-a", "Watch", json!({}))}),
    );
    settle(&mut rt);
    assert!(rt.find("automation-scratch").is_none() && rt.find("automation-title").is_some());
    click(&mut rt, "automation-new");
    assert!(rt.find("automation-scratch").is_some() && rt.find("automations-parent").is_some());
}

#[test]
fn a_new_automation_leaves_the_time_zone_to_the_machine_it_runs_on() {
    let (mut rt, rx) = live_header();
    open(&mut rt, &rx, json!([]));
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
    for open in [false, true] {
        chord(&mut rt, 'u', rune::Mods::default());
        settle(&mut rt);
        assert!(rt.find("automation-scratch").is_none(), "nothing until the tasks are read");
        if open {
            let stream = call(&rx, "automations.all");
            deliver(
                &mut rt,
                stream["id"].as_str().unwrap(),
                json!({"_tag": "Snapshot", "documents": []}),
            );
            settle(&mut rt);
            assert!(rt.find("automation-scratch").is_some());
        }
    }
}

#[test]
fn an_agent_whose_terms_rule_out_automations_is_never_offered_to_one() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let preferences = call(&rx, "settings.changes");
    let kimi = json!({"instanceId": "kimi", "model": "k2"});
    deliver(
        &mut rt,
        preferences["id"].as_str().unwrap(),
        json!({"_tag": "Snapshot", "settings": [{"id": "threads.defaultModel", "value": kimi}]}),
    );
    let existing = automation("a1", "Nightly", json!({"modelSelection": kimi}));
    open(&mut rt, &rx, json!([existing]));
    let agent = |id: &str, slug: &str, allowed: bool, notice: &str| {
        json!({"id": id, "name": id, "driver": "acpRegistry", "available": true,
            "models": [{"slug": slug, "name": slug}],
            "unattended": {"allowed": allowed, "notice": notice}})
    };
    reply(
        &mut rt,
        &call(&rx, "threads.providers"),
        json!([
            agent("kimi", "k2", false, "Only interactive use."),
            agent("qwen", "coder", true, "Use an API key.")
        ]),
    );
    settle(&mut rt);
    assert!(shows(&rt, "Only interactive use."));
    click(&mut rt, "automation-model");
    assert!(rt.find("model-coder").is_some() && rt.find("model-k2").is_none());
    press(&mut rt, rune::Key::Escape);
    settle(&mut rt);

    click(&mut rt, "automation-new");
    click(&mut rt, "automation-scratch");
    assert!(shows(&rt, "Use an API key.") && !shows(&rt, "Only interactive use."));

    click(&mut rt, "automation-cancel");
    click(&mut rt, "automation-describe-0");
    rt.paste("Sweep every night");
    settle(&mut rt);
    click(&mut rt, "automation-describe-create");
    assert_eq!(
        call(&rx, "threads.create")["params"]["input"]["modelSelection"],
        kimi,
        "writing one is a chat with the person who asked"
    );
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
fn scheduling_checks_online_destinations_and_tracks_the_owner_separately_from_the_worker() {
    let (mut rt, rx) = live_header();
    let failed = run(
        "r",
        json!({"triggerKind":"schedule","status":"failed","machine":"laptop","machineName":"Notebook"}),
    );
    let mut task = automation(
        "task",
        "Sweep",
        json!({"machine":"desktop","lastRun":failed}),
    );
    let stream = open(&mut rt, &rx, json!([task]));
    let requests: Vec<_> = rx.try_iter().collect();
    let asked = |id: &str| requests.iter().find(|r| r["params"]["id"] == id).unwrap();
    let here = json!({"machine":"desktop","name":"Studio","local":true,"synced":true,"targets":[]});
    reply(&mut rt, asked("automations.scheduling"), here.clone());
    reply(&mut rt, asked("automations.runs"), json!({"runs":[failed]}));
    assert!(shows(&rt, "Scheduled here"));
    assert!(shows(&rt, "Failed · Notebook"));
    let run_row = element(&rt, "automation-run-r").path;
    click(&mut rt, "automation-move");
    let check = call(&rx, "automations.scheduling");
    assert_eq!(
        check["params"]["input"],
        json!({"automationId":"task","inspect":true})
    );
    let mut away = here.clone();
    away["reason"] = "Notebook is offline.".into();
    reply(&mut rt, &check, away);
    assert!(shows(&rt, "Notebook is offline."));
    click(&mut rt, "automation-move");
    let mut online = here;
    online["targets"] =
        json!([{"machine":"laptop","name":"Alexandria’s MacBook Pro — development and testing"}]);
    reply(&mut rt, &call(&rx, "automations.scheduling"), online);
    click(&mut rt, "automation-move-menu-laptop");
    let moved = call(&rx, "automations.moveSchedule");
    assert_eq!(
        moved["params"]["input"],
        json!({"automationId":"task","machine":"laptop"})
    );
    task["machine"] = "laptop".into();
    deliver(&mut rt, &stream, json!({"_tag":"Put","document":task}));
    reply(&mut rt, &moved, json!({"automation":task}));
    assert_eq!(element(&rt, "automation-run-r").path, run_row);
    let refresh = call(&rx, "automations.scheduling");
    reply(
        &mut rt,
        &refresh,
        json!({"machine":"laptop","name":"Notebook","local":false,"synced":true,"targets":[]}),
    );
    assert!(shows(&rt, "Scheduled by Notebook"));
    assert!(!element(&rt, "automation-run").focusable);
    assert!(!element(&rt, "automation-run-again-r").focusable);
    click(&mut rt, "automation-move");
    let late = call(&rx, "automations.scheduling");
    let other = automation("other", "Other", json!({"createdAt": 2}));
    deliver(&mut rt, &stream, json!({"_tag":"Put","document":other}));
    click(&mut rt, "other");
    reply(
        &mut rt,
        &late,
        json!({"machine":"laptop","name":"Notebook","local":false,"synced":true,
        "targets":[{"machine":"desktop","name":"This computer"}]}),
    );
    assert!(rt.find("automation-move-menu-desktop").is_none());
}

#[test]
fn a_full_access_automation_picks_where_it_runs_as_a_new_thread_does() {
    let (mut rt, rx) = live_header();
    let task = automation("task", "Sweep", json!({}));
    let stream = open(&mut rt, &rx, json!([task]));
    let asked: Vec<_> = rx.try_iter().collect();
    let first = |id: &str| asked.iter().find(|r| r["params"]["id"] == id).unwrap();
    reply(
        &mut rt,
        first("machines.status"),
        json!({"machine":"local","name":"Gaming PC"}),
    );
    reply(
        &mut rt,
        first("machines.links"),
        json!({"links":[
            {"machine":"m3","name":"macbook","label":"MacBook Pro M3","level":"full-access"},
            {"machine":"old","name":"old","label":"Old","level":"full-access","ended":{"reason":"expired","at":1}}
        ]}),
    );
    settle(&mut rt);
    let look = call(&rx, "threads.placeOptions");
    assert_eq!(look["params"]["input"]["accessMode"], "auto");
    let picked = |rt: &Runtime<Window>| element(rt, "automation-machine").label.clone();
    assert_eq!(picked(&rt).as_deref(), Some("Runs on: Auto"));
    let options = json!({"auto":"macbook","candidates":[
        {"machine":"here","label":"PC","weight":"normal","eligible":true,"reason":"0 of 24 busy"},
        {"machine":"macbook","label":"MacBook Pro M3","weight":"normal","eligible":true,"reason":"0 of 11 busy"}
    ]});
    reply(&mut rt, &look, options.clone());
    click(&mut rt, "automation-machine");
    assert!(shows(&rt, "0 of 24 busy") && shows(&rt, "Needs full access"));
    assert!(!element(&rt, "automation-machine-macbook").focusable);
    assert!(rt.find("automation-machine-old").is_none());
    click(&mut rt, "automation-machine");

    let mut full = task.clone();
    full["accessMode"] = "full-access".into();
    full["runsOn"] = Value::Null;
    deliver(&mut rt, &stream, json!({"_tag":"Put","document":full}));
    settle(&mut rt);
    reply(&mut rt, &call(&rx, "threads.placeOptions"), options);
    assert_eq!(picked(&rt).as_deref(), Some("Runs on: Auto"));
    click(&mut rt, "automation-machine");
    assert!(shows(&rt, "0 of 11 busy"));
    click(&mut rt, "automation-machine-macbook");
    assert_eq!(picked(&rt).as_deref(), Some("Runs on: MacBook Pro M3"));
    click(&mut rt, "automation-save");
    let saved = call(&rx, "automations.update");
    assert_eq!(
        saved["params"]["input"],
        json!({"automationId":"task","runsOn":"m3"})
    );
    full["runsOn"] = "m3".into();
    full["updatedAt"] = 2.into();
    reply(&mut rt, &saved, json!({"automation": full}));
    settle(&mut rt);
    assert!(rt.find("automation-save").is_none());
    click(&mut rt, "automation-machine");
    click(&mut rt, "automation-machine-auto");
    click(&mut rt, "automation-save");
    let saved = call(&rx, "automations.update");
    assert_eq!(
        saved["params"]["input"],
        json!({"automationId":"task","runsOn":"auto"})
    );
    full["runsOn"] = Value::Null;
    full["updatedAt"] = 3.into();
    reply(&mut rt, &saved, json!({"automation": full}));
    settle(&mut rt);
    click(&mut rt, "automation-machine");
    click(&mut rt, "automation-machine-macbook");
    click(&mut rt, "automation-machine");
    click(&mut rt, "automation-machine-auto");
    assert!(rt.find("automation-save").is_none());
}

#[test]
fn a_duplicate_opens_unless_another_automation_was_picked_meanwhile() {
    let (mut rt, rx) = live_header();
    let duplicate = |rt: &mut Runtime<Window>| {
        click(rt, "automation-options");
        click(rt, "automation-duplicate");
        let asked = call(&rx, "automations.duplicate");
        assert_eq!(asked["params"]["input"], json!({"automationId": "automation-a"}));
        asked
    };
    let copy = |id: &str| json!({"automation": automation(id, "Watch copy", json!({"enabled": false}))});
    open(
        &mut rt,
        &rx,
        json!([
            automation("automation-a", "Watch", json!({})),
            automation("automation-b", "Other", json!({"createdAt": 2}))
        ]),
    );
    let title = |rt: &Runtime<Window>| element(rt, "automation-title").text.clone();
    click(&mut rt, "automation-a");
    let asked = duplicate(&mut rt);
    reply(&mut rt, &asked, copy("automation-c"));
    settle(&mut rt);
    assert_eq!(title(&rt).as_deref(), Some("Watch copy"));

    click(&mut rt, "automation-a");
    let asked = duplicate(&mut rt);
    click(&mut rt, "automation-b");
    reply(&mut rt, &asked, copy("automation-d"));
    settle(&mut rt);
    assert_eq!(title(&rt).as_deref(), Some("Other"));
    assert!(rt.find("automation-d").is_some());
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
    let task = element(&rt, "automation-thread").path;
    click(&mut rt, "automation-switch-automation-a");
    assert!(shows(&rt, "Off"));
    let toggled = call(&rx, "automations.setEnabled");
    refuse(&mut rt, &toggled, "Turning off Watch needs that level.");
    assert!(!shows(&rt, "Off"));
    assert!(shows(&rt, "Turning off Watch needs that level."));
    assert_eq!(element(&rt, "automation-thread").path, task);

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

fn github_kinds(connected: bool) -> Value {
    let source = json!({"id": "github", "title": "GitHub", "icon": "github", "settingsPage": "source-control"});
    let repository = json!({"name": "repository", "label": "Repository", "kind": "select", "required": true,
        "emptyLabel": "Choose a repository", "dynamicOptions": true, "projectRepositoryOn": "github.com"});
    json!({"kinds": [
        {"kind": "schedule", "title": "Schedule", "icon": "clock"},
        {"kind": "manual", "title": "Called with", "typed": "un run", "icon": "play", "fields": []},
        {"kind": "github.issueOpened", "title": "Issue opened", "when": "When an issue is opened",
            "icon": "github", "source": source, "connected": connected, "fields": [repository]},
        {"kind": "github.pullRequestLabeled", "title": "Pull request labeled",
            "named": "Pull request labeled {label}", "when": "When a pull request is labeled {label}",
            "icon": "github", "source": source, "connected": connected, "fields": [repository,
                {"name": "label", "label": "Label", "kind": "select", "required": true, "dynamicOptions": true, "allowCustom": true}]}
    ]})
}

/// Opens New automation with GitHub's kinds.
fn new_with_github(rt: &mut Runtime<Window>, rx: &Receiver<Value>, connected: bool) {
    open_with(rt, rx, json!([]), github_kinds(connected));
    answer_providers(rt, rx);
}

#[test]
fn a_github_trigger_is_added_from_its_submenu_on_the_projects_repository() {
    let (mut rt, rx) = live_header();
    new_with_github(&mut rt, &rx, true);
    click(&mut rt, "automation-scratch");
    click(&mut rt, "automation-add-trigger");
    assert!(rt.find("automation-add-github.issueOpened").is_none());
    click(&mut rt, "automation-add-from-github");
    let source = rect(&rt, "automation-add-from-github");
    let events = rect(&rt, "automation-add-from-github-menu");
    assert!(events[0] >= source[0] + source[2]);
    click(&mut rt, "automation-add-github.pullRequestLabeled");
    assert!(rt.find("automation-add-trigger-menu").is_none());
    click(&mut rt, "automation-field-select-1-label");
    let choices = call(&rx, "automations.triggerOptions");
    assert_eq!(
        choices["params"]["input"]["values"],
        json!({"repository": "donnes/monodrive"})
    );
    reply(
        &mut rt,
        &choices,
        json!({"options": [{"value": "e2e", "label": "e2e"}]}),
    );
    settle(&mut rt);
    click(&mut rt, "automation-field-opt-0");
    click(&mut rt, "automation-trigger-collapse-1");
    let row = element(&rt, "automation-trigger-row-1");
    assert_eq!(row.label.as_deref(), Some("Pull request labeled e2e"));
    assert!(shows(&rt, "donnes/monodrive"));
}

#[test]
fn a_source_without_an_account_offers_to_connect_it() {
    let (mut rt, rx) = live_header();
    new_with_github(&mut rt, &rx, false);
    assert!(rt.find("automation-template-triage-issues").is_none());
    click(&mut rt, "automation-scratch");
    click(&mut rt, "automation-add-trigger");
    assert!(shows(&rt, "Connect"));
    click(&mut rt, "automation-add-from-github");
    assert!(rt.find("automation-add-from-github-menu").is_none());
    assert!(rt.find("page-settings").is_some());
}

#[test]
fn a_row_says_what_fired_it_and_where_unless_its_project_says_so() {
    let (mut rt, rx) = live_header();
    let watch = |id: &str, repository: &str, created: u32| {
        automation(
            id,
            id,
            json!({"createdAt": created,
            "triggers": [{"id": "t1", "kind": "github.issueOpened", "repository": repository}]}),
        )
    };
    open_with(
        &mut rt,
        &rx,
        json!([
            watch("here", "donnes/project", 1),
            watch("there", "donnes/monodrive", 2)
        ]),
        github_kinds(true),
    );
    let runs = call(&rx, "automations.runs");
    assert!(shows(&rt, "When an issue is opened · Project"));
    assert!(shows(
        &rt,
        "When an issue is opened in donnes/monodrive · Project"
    ));
    click(&mut rt, "automation-tab-runs");
    reply(
        &mut rt,
        &runs,
        json!({"runs": [
            run("r1", json!({"triggerKind": "github.pullRequestLabeled", "cause": "#154 labeled e2e", "finishedAt": 303_000})),
            run("r2", json!({"triggerKind": "schedule"})),
            run("r3", json!({"status": "failed", "threadId": "t", "error": "2 tests failed"}))
        ]}),
    );
    settle(&mut rt);
    assert!(shows(&rt, "Passed · #154 labeled e2e"));
    assert!(shows(&rt, "5m 02s"));
    assert!(shows(&rt, "Passed"));
    assert!(shows(&rt, "Open thread"));
    sidebar_change(
        &mut rt,
        json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","title":"Fix","section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z","working":true}}),
    );
    assert!(shows(&rt, "Fixing in a thread"));
}

#[test]
fn events_have_a_limit_to_set_and_say_why_they_wait_or_started_nothing() {
    let (mut rt, rx) = live_header();
    let mut kinds = github_kinds(true);
    for kind in kinds["kinds"].as_array_mut().unwrap().iter_mut().skip(2) {
        kind["events"] = json!(true);
    }
    let pending = run(
        "held",
        json!({"status": "pending", "startedAt": null, "finishedAt": null, "fromEvent": true,
            "triggerKind": "github.issueOpened", "cause": "#12 opened"}),
    );
    let issues =
        json!([{"id": "t1", "kind": "github.issueOpened", "repository": "donnes/project"}]);
    open_with(
        &mut rt,
        &rx,
        json!([
            automation(
                "limited",
                "Triage",
                json!({"triggers": issues, "waiting": {"events": 2, "until": 1}, "lastRun": pending})
            ),
            automation("timed", "Nightly", json!({"createdAt": 2}))
        ]),
        kinds,
    );
    assert!(shows(&rt, "Waiting: 10 runs this hour"));
    assert!(element(&rt, "automation-run").focusable);
    let [start, options] = ["automation-run", "automation-options"].map(|key| rect(&rt, key));
    assert_eq!(options[0], start[0] + start[2] + 8.);
    click(&mut rt, "automation-limit");
    click(&mut rt, "automation-limit-menu-25");
    assert!(shows(&rt, "25 runs an hour"));
    click(&mut rt, "automation-save");
    assert_eq!(
        call(&rx, "automations.update")["params"]["input"],
        json!({"automationId": "limited", "eventRunsPerHour": 25})
    );
    click(&mut rt, "timed");
    assert!(rt.find("automation-limit").is_none());
    click(&mut rt, "limited");
    click(&mut rt, "automation-tab-runs");
    let mut traced = pending.clone();
    traced["id"] = json!("traced");
    traced["trace"] = json!({"at": 1, "act": true});
    reply(
        &mut rt,
        &call(&rx, "automations.runs"),
        json!({"runs": [pending, traced,
            run("loop", json!({"status": "skipped", "error": "An automation's own run caused this, so it started nothing."}))]}),
    );
    settle(&mut rt);
    assert!(shows(&rt, "Waiting: 10 runs this hour · #12 opened"));
    assert!(shows(&rt, "Checking what caused it · #12 opened"));
    assert!(shows(
        &rt,
        "An automation's own run caused this, so it started nothing."
    ));
}

#[test]
fn a_press_on_runs_lands_when_the_run_fails_while_the_automation_opens() {
    let (mut rt, rx) = live_header();
    let going = run("r", json!({"status": "running", "finishedAt": null}));
    let failed = run("r", json!({"status": "failed", "error": "Tests failed"}));
    let stream = open(
        &mut rt,
        &rx,
        json!([
            automation("a", "Nightly", json!({"createdAt": 1})),
            automation("b", "Weekly", json!({"createdAt": 2, "lastRun": going}))
        ]),
    );
    settle(&mut rt);
    rt.click("b");
    let (x, y) = rt.find("automation-tab-runs").unwrap();
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    deliver(
        &mut rt,
        &stream,
        json!({"_tag": "Put", "document":
            automation("b", "Weekly", json!({"createdAt": 2, "lastRun": failed}))}),
    );
    settle(&mut rt);
    rt.pointer_up(x, y);
    settle(&mut rt);
    assert_eq!(element(&rt, "automation-title").text.as_deref(), Some("Weekly"));
    assert!(rt.find("automation-runs-b").is_some());
}
