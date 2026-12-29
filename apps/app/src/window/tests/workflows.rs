use super::*;

/// The Workflows tab with its page's calls answered as the kernel would.
struct Page {
    rt: Runtime<Window>,
    rx: Receiver<Value>,
    runs: String,
}

fn definition(name: &str, title: &str, fields: Value) -> Value {
    let mut definition = json!({
        "name": name, "title": title, "version": 1, "accessMode": "auto", "resumes": false,
        "extensionId": name, "project": "p",
        "outline": [
            {"name": "notes", "kind": "agent", "title": "Write the release notes"},
            {"name": "publish", "kind": "ask", "title": "Ask me to publish",
                "choices": ["Publish", "Not yet"], "stopsAt": "Not yet"}
        ]
    });
    for (key, value) in fields.as_object().unwrap() {
        definition[key] = value.clone();
    }
    definition
}

fn a_run(id: &str, workflow: &str, status: &str, fields: Value) -> Value {
    let mut run = json!({
        "runId": id, "workflow": workflow, "version": 1, "title": format!("Release {id}"),
        "named": true, "status": status, "detail": null, "result": null, "pauses": 0,
        "retired": false, "resumesAt": null, "parentRunId": null, "parentStep": null,
        "startedAt": "2026-12-20T10:00:00.000Z", "updatedAt": "2026-12-20T10:01:00.000Z",
        "endedAt": null
    });
    for (key, value) in fields.as_object().unwrap() {
        run[key] = value.clone();
    }
    run
}

fn a_step(name: &str, kind: &str, status: &str, title: &str, fields: Value) -> Value {
    let mut step = json!({
        "name": name, "kind": kind, "status": status, "attempts": 1, "detail": null,
        "threadId": null, "environmentId": null, "result": null, "said": null, "title": title,
        "text": null, "startedAt": "2026-12-20T10:00:00.000Z",
        "endedAt": if status == "running" { Value::Null } else { json!("2026-12-20T10:01:12.000Z") }
    });
    for (key, value) in fields.as_object().unwrap() {
        step[key] = value.clone();
    }
    step
}

fn question(run: &str) -> Value {
    json!({
        "runId": run, "name": "publish", "request": null, "askedAt": "2026-12-20T10:01:12.000Z",
        "thread": null, "title": "Publish 0.4.0?", "text": "- The Inbox opens at once",
        "choices": [{"value": "Publish"}, {"value": "Not yet"}, {"value": "Never", "needsReason": true}]
    })
}

fn notes() -> Value {
    a_step(
        "notes",
        "agent",
        "completed",
        "Wrote the release notes",
        json!({"threadId": "t", "text": "- The Inbox opens at once"}),
    )
}

fn asking(run: &Value) -> Value {
    json!({
        "run": run, "stepsLeftOut": 0, "startedBy": null,
        "steps": [notes(), a_step("publish", "ask", "running", "Ask me to publish", json!({}))],
        "questions": [question(run["runId"].as_str().unwrap())]
    })
}

fn starter(workflow: &str, fields: Value) -> Value {
    let mut automation = json!({
        "id": "automation-w", "name": "Starts it", "enabled": true, "prompt": "", "projectId": "p",
        "machine": "local", "accessMode": "auto", "workspace": "worktree", "threadMode": "new",
        "threadId": null, "missedGraceMinutes": 10, "createdAt": 1, "updatedAt": 1, "nextRuns": {},
        "nextRunAt": null, "lastRun": null,
        "action": {"kind": "command", "command": "workflows.start",
            "input": {"workflow": workflow}, "dataField": "input"},
        "triggers": [{"id": "t1", "kind": "schedule", "timeOfDay": "08:00", "weekdays": [1]}]
    });
    for (key, value) in fields.as_object().unwrap() {
        automation[key] = value.clone();
    }
    automation
}

fn templates() -> Value {
    let model = |id: &str, title: &str, fields: Value| {
        let mut template = json!({
            "id": id, "category": "Releases", "title": title, "summary": "What it does.",
            "symbol": "globe", "accessMode": "auto", "choosesAccess": true, "models": ["Model"],
            "outline": [
                {"name": "notes", "kind": "agent", "title": "Write the release notes"},
                {"name": "publish", "kind": "ask", "title": "Ask me to publish",
                    "choices": ["Publish", "Not yet"], "stopsAt": "Not yet"}
            ]
        });
        for (key, value) in fields.as_object().unwrap() {
            template[key] = value.clone();
        }
        template
    };
    json!({"templates": [
        model("ship-release", "Ship a release", json!({})),
        model("fix-bug", "Fix a reported bug", json!({"trigger": {"kind": "github.issueOpened"}})),
        model("weekly-check", "Weekly check", json!({
            "category": "Maintenance",
            "trigger": {"kind": "schedule", "timeOfDay": "08:00", "weekdays": [1]}
        })),
        model("land-stack", "Land a stack", json!({
            "accessMode": "auto-accept-edits", "choosesAccess": false, "models": []
        })),
        model("second-opinion", "Second opinion", json!({
            "accessMode": "auto-accept-edits", "choosesAccess": false,
            "models": ["First reviewer", "Second reviewer"]
        }))
    ]})
}

impl Page {
    fn open(definitions: Value, runs: Value, questions: Value, automations: Value) -> Self {
        let (mut rt, rx) = live_header();
        rt.click("Automations");
        let mut page = Self {
            rt,
            rx,
            runs: String::new(),
        };
        page.settle();
        let calls: Vec<_> = page.rx.try_iter().collect();
        let asked = |id: &str| {
            calls
                .iter()
                .find(|call| call["params"]["id"] == id)
                .unwrap_or_else(|| panic!("expected {id}"))
                .clone()
        };
        assert!(
            !calls
                .iter()
                .any(|call| call["params"]["id"] == "workflows.all"),
            "Tasks follows no workflow runs"
        );
        reply(
            &mut page.rt,
            &asked("automations.triggers"),
            json!({"kinds": [{"kind": "schedule", "title": "On a schedule", "icon": "clock"},
                {"kind": "webhook", "title": "On a webhook", "icon": "link", "fields": []}
            ]}),
        );
        let stream = asked("automations.all")["id"].as_str().unwrap().to_owned();
        deliver(
            &mut page.rt,
            &stream,
            json!({"_tag": "Snapshot", "documents": automations}),
        );
        let started = automations.as_array().unwrap();
        let listed: Vec<_> = page
            .rx
            .try_iter()
            .filter(|call| call["params"]["id"] == "workflows.list")
            .collect();
        assert_eq!(
            listed.len(),
            usize::from(!started.is_empty()),
            "Tasks asks for the workflows once, only to place automations that start one"
        );
        for listed in listed {
            page.answer(
                &listed,
                json!({"workflows": definitions, "engine": "idle", "guide": "/guide.md"}),
            );
        }
        page.click("automations-area-workflows");
        let calls: Vec<_> = page.rx.try_iter().collect();
        for call in &calls {
            match call["params"]["id"].as_str() {
                Some("workflows.list") => reply(
                    &mut page.rt,
                    call,
                    json!({"workflows": definitions, "engine": "idle", "guide": "/guide.md"}),
                ),
                Some("threads.providers") => reply(
                    &mut page.rt,
                    call,
                    json!([{"id": "agent", "name": "Demo", "driver": "codex", "available": true,
                        "models": [{"slug": "demo", "name": "Demo model"}]}]),
                ),
                Some("workflows.templates") => reply(&mut page.rt, call, templates()),
                Some("workflows.all") => page.runs = call["id"].as_str().unwrap().to_owned(),
                _ => {}
            }
        }
        page.follow(json!({"_tag": "snapshot", "runs": runs, "questions": questions}));
        page
    }

    fn lose_connection(&mut self) {
        offline(&mut self.rt);
        self.settle();
    }

    fn reconnect(&mut self) {
        let sidebar = json!({
            "kind": "snapshot",
            "rows": [{
                "threadId": "t", "projectId": "p", "title": "Live", "section": "active",
                "orderKey": "a", "updatedAt": "2026-12-15T10:10:00Z"
            }],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        });
        deliver(&mut self.rt, "1", sidebar);
        self.settle();
    }

    fn settle(&mut self) {
        for _ in 0..4 {
            self.rt.frame(0.1);
        }
    }

    fn click(&mut self, key: &str) {
        self.rt.click(key);
        self.settle();
    }

    fn answer(&mut self, call: &Value, result: Value) {
        reply(&mut self.rt, call, result);
        self.settle();
    }

    fn refuse(&mut self, call: &Value, reason: &str) {
        receive(
            &mut self.rt,
            Data::from_json(&json!({"id": call["id"], "error": {"data": [
                {"_tag": "Fail", "error": {"_tag": "CommandFailed", "reason": reason}}
            ]}})),
        );
        self.settle();
    }

    fn follow(&mut self, item: Value) {
        deliver(&mut self.rt, &self.runs, item);
        self.settle();
    }

    /// The newest call of `command` among everything asked so far.
    fn call(&self, command: &str) -> Value {
        self.rx
            .try_iter()
            .filter(|call| call["params"]["id"] == command)
            .last()
            .unwrap_or_else(|| panic!("expected {command}"))
    }

    fn shows(&self, text: &str) -> bool {
        shows(&self.rt, text)
    }
}

#[test]
fn a_tab_with_no_workflows_is_where_the_first_is_made() {
    let page = Page::open(json!([]), json!([]), json!([]), json!([]));
    for key in [
        "automations-area-workflows",
        "workflow-describe-create",
        "workflow-template-ship-release",
    ] {
        assert!(page.rt.find(key).is_some(), "{key}");
    }
    assert!(page.rt.find("workflow-new").is_none());
    assert!(page.rt.find("automations-parent").is_none());
}

#[test]
fn a_run_that_waits_opens_itself_and_only_its_choices_answer_it() {
    let run = a_run("0.4.0", "ship", "waiting", json!({"at": "Publish 0.4.0?"}));
    let done = a_run(
        "0.3.9",
        "ship",
        "completed",
        json!({"startedAt": "2026-12-19T10:00:00.000Z", "endedAt": "2026-12-19T10:09:00.000Z"}),
    );
    let mut page = Page::open(
        json!([
            definition("bug", "Fix a reported bug", json!({})),
            definition("ship", "Ship a release", json!({}))
        ]),
        json!([run, done]),
        json!([{"runId": "0.4.0", "name": "publish", "request": {}, "askedAt": "", "thread": null}]),
        json!([]),
    );
    let read = page.call("workflows.get");
    assert_eq!(
        read["params"]["input"],
        json!({"runId": "0.4.0", "readable": true})
    );
    page.answer(&read, asking(&run));
    assert!(page.shows("Publish 0.4.0?") && page.shows("Waiting for you"));
    assert!(page.shows("Wrote the release notes"));
    assert!(
        page.shows("The Inbox opens at once"),
        "the question shows what it decides on"
    );
    assert!(!page.shows("publish") && !page.shows("notes"));

    page.click("workflow-choice-2");
    assert!(
        !page
            .rx
            .try_iter()
            .any(|call| call["params"]["id"] == "workflows.answer"),
        "a choice that takes a reason asks for it first"
    );
    page.rt.click("workflow-reason-publish");
    page.rt.paste("Too risky");
    page.settle();
    page.click("workflow-step-notes");
    page.click("workflow-reason-send");
    let answered = page.call("workflows.answer");
    assert_eq!(
        answered["params"]["input"],
        json!({"runId": "0.4.0", "name": "publish", "choice": "Never", "reason": "Too risky"}),
        "opening another step keeps what was typed"
    );
    page.refuse(&answered, "Answering needs the auto level.");
    let read = page.call("workflows.get");
    page.answer(&read, asking(&run));
    page.click("workflow-choice-0");
    let answered = page.call("workflows.answer");
    assert_eq!(
        answered["params"]["input"],
        json!({"runId": "0.4.0", "name": "publish", "choice": "Publish"})
    );
    page.click("workflow-choice-1");
    assert!(
        !page
            .rx
            .try_iter()
            .any(|call| call["params"]["id"] == "workflows.answer"),
        "a second choice waits for the first answer"
    );
    page.answer(&answered, json!({}));
    let over = a_run(
        "0.4.0",
        "ship",
        "completed",
        json!({"endedAt": "2026-12-20T10:03:00.000Z"}),
    );
    let ended = |fields: Value| {
        json!({"run": over, "stepsLeftOut": 0, "startedBy": null, "questions": [], "steps": [
            notes(), a_step("publish", "ask", "completed", "Ask me to publish", fields)
        ]})
    };
    let read = page.call("workflows.get");
    page.answer(&read, ended(json!({})));
    page.follow(json!({"_tag": "run", "run": over, "questions": []}));
    let read = page.call("workflows.get");
    page.answer(&read, ended(json!({"choice": "Publish"})));
    assert!(page.shows("You chose Publish") && page.shows("Done"));
    assert!(page.shows("1m 12s"));
    page.click("workflow-run-back");
    assert!(page.rt.find("workflow-run-0.3.9").is_some());
}

#[test]
fn a_run_read_late_never_shows_under_another_workflow() {
    let first = a_run("a", "ship", "waiting", json!({}));
    let second = a_run("b", "bug", "waiting", json!({}));
    let open = |id: &str| json!({"runId": id, "name": "publish", "request": {}, "askedAt": "", "thread": null});
    let mut page = Page::open(
        json!([
            definition("bug", "Fix a reported bug", json!({})),
            definition("ship", "Ship a release", json!({}))
        ]),
        json!([first, second]),
        json!([open("a"), open("b")]),
        json!([]),
    );
    let late = page.call("workflows.get");
    assert_eq!(late["params"]["input"]["runId"], "b");
    page.click("workflow-ship");
    let read = page.call("workflows.get");
    assert_eq!(read["params"]["input"]["runId"], "a");
    let mut wrong = asking(&second);
    wrong["questions"][0]["title"] = json!("Merge the fix?");
    page.answer(&late, wrong);
    assert!(!page.shows("Merge the fix?"));
    page.answer(&read, asking(&first));
    page.click("workflow-choice-0");
    assert_eq!(
        page.call("workflows.answer")["params"]["input"]["runId"],
        "a"
    );
}

#[test]
fn an_answer_lost_with_the_connection_is_asked_for_again() {
    let run = a_run("0.4.0", "ship", "waiting", json!({}));
    let questions = json!([{"runId": "0.4.0", "name": "publish", "request": {}, "askedAt": "", "thread": null}]);
    let definitions = json!([definition("ship", "Ship a release", json!({}))]);
    let mut page = Page::open(definitions, json!([run]), questions, json!([]));
    let read = page.call("workflows.get");
    page.answer(&read, asking(&run));
    page.click("workflow-choice-0");
    page.call("workflows.answer");
    page.lose_connection();
    assert!(!element(&page.rt, "workflow-choice-0").focusable);
    page.reconnect();
    let calls: Vec<_> = page.rx.try_iter().collect();
    assert!(
        !calls
            .iter()
            .any(|call| call["params"]["id"] == "workflows.answer"),
        "an answer is never sent again by itself"
    );
    let read = calls
        .iter()
        .rfind(|call| call["params"]["id"] == "workflows.get")
        .expect("the run is read again");
    page.answer(read, asking(&run));
    assert!(page.shows("The connection was lost before your answer arrived. Choose again."));
    assert!(element(&page.rt, "workflow-choice-0").focusable);
}

#[test]
fn a_running_workflow_step_visibly_advances_while_waiting() {
    let run = a_run("0.3.9", "ship", "running", json!({}));
    let mut page = Page::open(
        json!([definition("ship", "Ship a release", json!({}))]),
        json!([run]),
        json!([]),
        json!([]),
    );
    page.click("workflow-tab-runs");
    page.click("workflow-run-0.3.9");
    let read = page.call("workflows.get");
    page.answer(
        &read,
        json!({"run": run, "stepsLeftOut": 0, "startedBy": null, "questions": [], "steps": [
            a_step("ci", "wait", "running", "Waiting for CI", json!({}))
        ]}),
    );
    page.settle();
    let pixels = |rt: &mut Runtime<Window>| {
        rt.capture_subtree_pixels("workflow-step-ci")
            .unwrap()
            .to_rgba()
            .unwrap()
            .2
    };
    let before = pixels(&mut page.rt);
    assert!(
        (0..12).any(|_| {
            page.rt.frame(0.1);
            pixels(&mut page.rt) != before
        }),
        "the running step kept requesting frames without changing its pixels"
    );
}

#[test]
fn a_failed_step_says_why_and_offers_to_try_again_or_stop() {
    let run = a_run(
        "0.3.9",
        "ship",
        "paused",
        json!({"at": "CI failed on macOS", "detail": "wait-ci: CI failed on macOS"}),
    );
    let read_run = json!({"run": run, "stepsLeftOut": 0, "startedBy": null, "questions": [], "steps": [
        notes(),
        a_step("wait-ci", "step", "failed", "Wait for CI", json!({"text": "CI failed on macOS"}))
    ]});
    let mut page = Page::open(
        json!([definition("ship", "Ship a release", json!({}))]),
        json!([run]),
        json!([]),
        json!([]),
    );
    page.click("workflow-run-0.3.9");
    let read = page.call("workflows.get");
    page.answer(&read, read_run.clone());
    assert!(page.shows("Wait for CI") && page.shows("CI failed on macOS"));
    assert!(!page.shows("wait-ci: CI failed on macOS"));
    page.click("workflow-try-again");
    let resumed = page.call("workflows.resume");
    page.refuse(&resumed, "Resuming needs the auto level.");
    assert!(page.shows("Resuming needs the auto level."));
    let read = page.call("workflows.get");
    page.answer(&read, read_run);
    page.click("workflow-stop");
    assert_eq!(
        page.call("workflows.cancel")["params"]["input"],
        json!({"runId": "0.3.9"})
    );
}

#[test]
fn what_starts_a_workflow_is_edited_there_and_left_out_of_the_tasks() {
    let started = starter("ship", json!({}));
    let orphan = starter(
        "gone",
        json!({"id": "automation-o", "name": "Starts nothing", "createdAt": 2}),
    );
    let mut page = Page::open(
        json!([
            definition("ship", "Ship a release", json!({})),
            definition(
                "wide",
                "Update everything",
                json!({"accessMode": "full-access"})
            )
        ]),
        json!([]),
        json!([]),
        json!([started, orphan]),
    );
    assert!(page.shows("Mondays at 8:00 · Project"));
    assert!(page.shows("Started by you · Project"));
    let asked = page.call("automations.scheduling");
    assert_eq!(
        asked["params"]["input"],
        json!({"automationId":"automation-w"})
    );
    page.answer(
        &asked,
        json!({"machine":"desktop","name":"Studio","local":false,"synced":true,"targets":[]}),
    );
    assert!(page.shows("Scheduled by Studio"));
    assert!(page.rt.find("workflow-move").is_some());
    page.click("workflow-switch-ship");
    assert_eq!(
        page.call("automations.setEnabled")["params"]["input"],
        json!({"automationId": "automation-w", "enabled": false})
    );
    page.click("automations-area-tasks");
    assert!(page.rt.find("automation-w").is_none());
    assert!(
        page.rt.find("automation-o").is_some(),
        "one whose workflow is gone stays in reach"
    );

    page.click("automations-area-workflows");
    page.click("workflow-ship");
    page.click("workflow-trigger-remove-0");
    page.click("workflow-save");
    assert_eq!(
        page.call("automations.remove")["params"]["input"],
        json!({"automationId": "automation-w"})
    );

    page.click("workflow-wide");
    page.click("workflow-add-trigger");
    page.click("workflow-add-schedule");
    page.click("workflow-save");
    assert!(
        !page
            .rx
            .try_iter()
            .any(|call| call["params"]["id"] == "automations.create"),
        "full access is a person's pick"
    );
    page.click("workflow-allow-confirm");
    let created = page.call("automations.create");
    let input = &created["params"]["input"];
    assert_eq!(input["accessMode"], "full-access");
    assert_eq!(input["projectId"], "p");
    assert_eq!(
        input["action"],
        json!({"kind": "command", "command": "workflows.start",
            "input": {"workflow": "wide"}, "dataField": "input"})
    );
}

#[test]
fn a_trigger_saved_as_the_connection_drops_is_not_made_twice() {
    let mut page = Page::open(
        json!([definition("ship", "Ship a release", json!({}))]),
        json!([]),
        json!([]),
        json!([]),
    );
    page.click("workflow-add-trigger");
    page.click("workflow-add-schedule");
    page.click("workflow-save");
    page.call("automations.create");
    page.lose_connection();
    page.reconnect();
    let stream = page.call("automations.all")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    deliver(
        &mut page.rt,
        &stream,
        json!({"_tag": "Snapshot", "documents": [starter("ship", json!({}))]}),
    );
    page.settle();
    assert!(page.shows("Connection lost. Check the workflow before trying again."));
    assert!(page.rt.find("workflow-save").is_none());
    assert!(element(&page.rt, "workflow-trigger-row-0").focusable);
}

#[test]
fn a_first_webhook_shows_its_address_and_a_refused_removal_can_be_repeated() {
    let mut page = Page::open(
        json!([definition("ship", "Ship a release", json!({}))]),
        json!([]),
        json!([]),
        json!([]),
    );
    page.click("workflow-add-trigger");
    page.click("workflow-add-webhook");
    page.click("workflow-save");
    let created = page.call("automations.create");
    let hook = starter(
        "ship",
        json!({"triggers": [{"id": "h", "kind": "webhook"}]}),
    );
    page.answer(&created, json!({"automation": hook}));
    assert_eq!(
        page.call("automations.webhook")["params"]["input"],
        json!({"automationId": "automation-w", "triggerId": "h"})
    );

    page.click("workflow-trigger-remove-0");
    page.click("workflow-save");
    let removal = page.call("automations.remove");
    page.refuse(&removal, "Deleting needs the auto level.");
    assert!(page.shows("Deleting needs the auto level."));
    page.click("workflow-save");
    let removal = page.call("automations.remove");
    page.answer(&removal, json!({"removed": true}));
    assert!(!page.shows("Deleting needs the auto level."));
    assert!(page.rt.find("workflow-save").is_none());
    assert!(element(&page.rt, "workflow-add-trigger").focusable);
}

#[test]
fn an_open_question_counts_beside_automations_and_marks_the_tab() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let preferences = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "settings.changes")
        .unwrap();
    deliver(
        &mut rt,
        preferences["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[]}),
    );
    let watch = rx
        .try_iter()
        .find(|call| call["method"] == "extension.watch")
        .unwrap()["id"]
        .clone();
    let tell = |rt: &mut Runtime<Window>, state: &str, generation: u32| {
        let status = json!({
            "id": "workflows", "source": "built-in", "path": "/w", "generation": generation,
            "state": state, "enabled": true
        });
        receive(
            rt,
            Data::from_json(
                &json!({"id":watch,"chunk":true,"result":[{"_tag":"Updated","status":status}]}),
            ),
        );
        rt.frame(0.3);
    };
    tell(&mut rt, "active", 1);
    let calls: Vec<_> = rx.try_iter().collect();
    let waiting = calls
        .iter()
        .find(|call| call["params"]["id"] == "workflows.waiting")
        .expect("follow the open questions");
    assert!(
        !calls
            .iter()
            .any(|call| call["params"]["id"] == "workflows.all"),
        "the badge needs only their count"
    );
    let id = waiting["id"].as_str().unwrap();
    assert!(rt.find("automations-count").is_none());
    deliver(&mut rt, id, json!({"count": 2}));
    rt.frame(0.3);
    assert!(rt.find("automations-count").is_some());
    let width = |rt: &mut Runtime<Window>, count: u32| {
        deliver(rt, id, json!({"count": count}));
        rt.frame(0.3);
        rect(rt, "automations-area-workflows")[2]
    };
    rt.click("Automations");
    rt.frame(0.3);
    assert!(
        width(&mut rt, 1) > width(&mut rt, 0),
        "the tab has a dot while a question is open"
    );
    width(&mut rt, 1);
    rx.try_iter().for_each(drop);
    tell(&mut rt, "active", 2);
    assert!(
        rx.try_iter()
            .any(|call| call["params"]["id"] == "workflows.waiting"),
        "a reloaded extension is followed again, as its streams end with it"
    );
    tell(&mut rt, "failed", 2);
    assert!(rt.find("automations-count").is_none());
}

#[test]
fn saving_a_trigger_stays_in_reach_in_the_smallest_window() {
    let mut page = Page::open(
        json!([definition("ship", "Ship a release", json!({}))]),
        json!([]),
        json!([]),
        json!([]),
    );
    page.rt.set_viewport((820., 480.), 1.);
    page.settle();
    page.click("workflow-ship");
    page.click("workflow-add-trigger");
    page.click("workflow-add-schedule");
    let bar = rect(&page.rt, "workflow-save-bar");
    let around = rect(&page.rt, "page-automations");
    assert!(
        bar[1] + bar[3] <= around[1] + around[3] + 0.5,
        "{bar:?} ends below {around:?}"
    );
}

#[test]
fn a_template_is_set_up_and_added_as_it_is_without_an_agent() {
    let mut page = Page::open(json!([]), json!([]), json!([]), json!([]));
    assert!(
        page.rt.find("workflow-template-fix-bug").is_none(),
        "a template whose source isn’t connected stays hidden"
    );
    page.click("workflow-template-weekly-check");
    assert!(page.shows("Mondays at 8:00") && page.shows("Write the release notes"));
    assert!(page.shows("Stops at “Not yet”") && page.shows("Demo model"));
    assert!(
        page.shows("Approve for me"),
        "more than that is a person’s pick"
    );
    assert!(page.rt.find("automations-parent").is_some());
    page.rx.try_iter().for_each(drop);
    page.click("workflow-setup-add");
    let added = page.call("workflows.add");
    let mut input = added["params"]["input"].clone();
    let key = input.as_object_mut().unwrap().remove("key").unwrap();
    assert_eq!(
        input,
        json!({
            "template": "weekly-check", "project": "p", "title": "Weekly check",
            "models": [{"instanceId": "agent", "model": "demo"}], "accessMode": "auto",
            "triggers": [{"kind": "schedule", "timeOfDay": "08:00", "weekdays": [1]}]
        })
    );

    page.refuse(&added, "There is no project p.");
    assert!(page.shows("There is no project p."));
    page.click("workflow-setup-trigger-remove-0");
    page.click("workflow-setup-add");
    page.call("workflows.add");
    page.lose_connection();
    page.reconnect();
    let listed = page.call("workflows.list");
    page.answer(&listed, json!({"workflows": [], "engine": "idle"}));
    assert!(page.shows("Connection lost. Try again."));
    page.click("workflow-setup-add");
    let again = page.call("workflows.add");
    assert_eq!(again["params"]["input"]["triggers"], json!([]));
    assert_eq!(
        again["params"]["input"]["key"], key,
        "one page adds one workflow, however often it is sent"
    );

    page.answer(
        &again,
        json!({"workflow": "update-p", "title": "Weekly check", "change": "c"}),
    );
    let listed = page.call("workflows.list");
    assert!(
        page.rt.find("workflow-setup").is_some(),
        "the page stays until the workflow is there to show"
    );
    page.answer(
        &listed,
        json!({"workflows": [
            definition("other", "Another", json!({})),
            definition("update-p", "Weekly check", json!({}))
        ], "engine": "idle"}),
    );
    assert!(page.rt.find("workflow-setup").is_none());
    assert!(
        element(&page.rt, "workflow-title").text.as_deref() == Some("Weekly check"),
        "it opens on what was added"
    );
}

#[test]
fn a_second_copy_is_named_after_its_project_and_two_reviewers_never_share_a_model() {
    let mut page = Page::open(
        json!([definition("ship", "Ship a release", json!({}))]),
        json!([]),
        json!([]),
        json!([]),
    );
    page.click("workflow-new");
    page.click("workflow-template-ship-release");
    page.click("workflow-setup-add");
    assert_eq!(
        page.call("workflows.add")["params"]["input"]["title"],
        "Ship a release in Project"
    );
    page.lose_connection();
    page.reconnect();
    page.click("workflow-setup-cancel");
    page.click("workflow-template-second-opinion");
    assert!(page.rt.find("workflow-setup-access").is_none());
    page.click("workflow-setup-add");
    assert!(page.shows("Choose a model for the second reviewer."));
    assert!(
        !page
            .rx
            .try_iter()
            .any(|call| call["params"]["id"] == "workflows.add"),
        "only one model is ready, and it takes two"
    );
    page.click("workflow-setup-cancel");
    assert!(page.rt.find("workflow-template-second-opinion").is_some());
}

#[test]
fn a_template_is_set_up_in_the_smallest_window() {
    let mut page = Page::open(json!([]), json!([]), json!([]), json!([]));
    page.rt.set_viewport((820., 480.), 1.);
    page.settle();
    page.click("workflow-template-ship-release");
    let bar = rect(&page.rt, "workflow-setup-bar");
    let around = rect(&page.rt, "page-automations");
    assert!(
        bar[1] + bar[3] <= around[1] + around[3] + 0.5,
        "{bar:?} ends below {around:?}"
    );
}

#[test]
fn a_template_without_a_choice_of_access_never_gets_more_than_it_needs() {
    let mut page = Page::open(json!([]), json!([]), json!([]), json!([]));
    page.lose_connection();
    page.reconnect();
    let calls: Vec<_> = page.rx.try_iter().collect();
    let asked = |id: &str| {
        let found = calls.iter().rfind(|call| call["params"]["id"] == id);
        found.unwrap_or_else(|| panic!("expected {id}")).clone()
    };
    deliver(
        &mut page.rt,
        asked("settings.changes")["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[
            {"id":"threads.defaultPermissions","value":"full-access"}
        ]}),
    );
    page.answer(
        &asked("workflows.list"),
        json!({"workflows": [], "engine": "idle"}),
    );
    page.click("workflow-template-land-stack");
    page.click("workflow-setup-add");
    let added = page.call("workflows.add");
    assert_eq!(added["params"]["input"]["accessMode"], "auto-accept-edits");
    page.answer(
        &added,
        json!({"workflow": "gone", "title": "Land", "change": "c"}),
    );
    let listed = page.call("workflows.list");
    page.refuse(&listed, "The kernel is busy.");
    assert!(page.shows("The kernel is busy."));
    assert!(
        page.rt.find("workflow-setup").is_none(),
        "a list that can’t be read never leaves the page locked"
    );
}
