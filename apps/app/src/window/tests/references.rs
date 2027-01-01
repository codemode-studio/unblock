use super::{
    panel::next_call,
    terminal::{types, until},
    *,
};

fn message(rt: &Runtime<Window>) -> String {
    crate::citation::message(&rt.state.text_fields["composer-t"]).into_owned()
}

/// A thread in `/repo` whose composer has the keyboard.
fn composing() -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    rt.frame(0.3);
    rt.click("composer-t");
    (rt, rx)
}

fn listed(id: &str, title: &str) -> Value {
    json!({"threadId":id,"projectId":"p","title":title,"section":"active","orderKey":id,
        "needsYou":null,"working":false,"workingSince":null,"updatedAt":"2026-12-11T14:58:00.000Z"})
}

fn list_threads(rt: &mut Runtime<Window>, watch: &Value, threads: &[(&str, &str)]) {
    let rows: Vec<_> = threads
        .iter()
        .map(|(id, title)| listed(id, title))
        .collect();
    deliver(
        rt,
        watch["id"].as_str().unwrap(),
        json!({"kind":"snapshot","rows":rows,"olderSettled":[],
            "projects":[{"id":"p","title":"unblock","workspaceRoot":"/repo"}]}),
    );
}

pub(super) fn answer_files(rt: &mut Runtime<Window>, rx: &Receiver<Value>, paths: &[&str]) {
    let entries: Vec<_> = paths
        .iter()
        .map(|path| json!({"path": path, "kind": "file"}))
        .collect();
    let calls: Vec<_> = rx.try_iter().collect();
    for call in calls {
        match call["params"]["id"].as_str() {
            Some("projects.searchEntries") => {
                reply(rt, &call, json!({"entries": entries, "truncated": false}));
            }
            Some("threads.sidebar") => {
                list_threads(
                    rt,
                    &call,
                    &[("t", "This one"), ("thread:2", "Queue [draft]")],
                );
            }
            _ => {}
        }
    }
}

#[test]
fn what_is_picked_from_the_menu_at_the_caret_goes_into_the_text() {
    let (mut rt, rx) = composing();
    types(&mut rt, "Is @que");
    answer_files(&mut rt, &rx, &["src/queue.ts", "test/queue.ts"]);
    until(&mut rt, "the menu", |rt| rt.find("references").is_some());
    let field = rect(&rt, "composer-t");
    let [_, y, _, h] = rect(&rt, "references");
    assert!(h > 60. && y + h <= field[1], "the menu covers the text");
    assert_eq!(focused(&rt).as_deref(), Some("composer-t"));

    press(&mut rt, rune::Key::Down);
    press(&mut rt, rune::Key::Enter);
    until(&mut rt, "the file", |rt| {
        message(rt).contains("](test/queue.ts) ")
    });
    assert!(rt.find("references").is_none());
    assert_eq!(focused(&rt).as_deref(), Some("composer-t"));

    types(&mut rt, "in @queue");
    answer_files(&mut rt, &rx, &[]);
    until(&mut rt, "the threads", |rt| {
        rt.find("reference-0").is_some()
    });
    rt.click("reference-0");
    until(&mut rt, "the thread", |rt| message(rt).contains("thread:2"));
    assert_eq!(
        message(&rt),
        r"Is [queue.ts](test/queue.ts) in [Queue \[draft\]](unblock://thread/thread:2) "
    );
    press(&mut rt, rune::Key::Enter);
    let sent = next_call(&rx, "threads.send");
    assert_eq!(
        sent["params"]["input"]["text"],
        r"Is [queue.ts](test/queue.ts) in [Queue \[draft\]](unblock://thread/thread:2) "
    );
}

#[test]
fn a_press_that_lasts_picks_from_the_menu_and_leaves_the_keyboard_in_the_text() {
    let (mut rt, rx) = composing();
    types(&mut rt, "Is @que");
    answer_files(&mut rt, &rx, &["src/queue.ts", "test/queue.ts"]);
    until(&mut rt, "the menu", |rt| rt.find("reference-1").is_some());
    let [x, y, w, h] = rect(&rt, "reference-1");
    let (x, y) = (x + w / 2., y + h / 2.);
    rt.pointer_move(x, y);
    rt.frame(0.1);
    rt.pointer_down(x, y);
    for _ in 0..6 {
        rt.frame(0.016);
    }
    rt.pointer_up(x, y);
    until(&mut rt, "the file", |rt| {
        message(rt) == "Is [queue.ts](test/queue.ts) "
    });
    assert_eq!(focused(&rt).as_deref(), Some("composer-t"));
}

#[test]
fn a_thread_in_the_menu_has_the_title_and_status_the_sidebar_shows() {
    let (mut rt, rx) = composing();
    types(&mut rt, "Is @que");
    let watch = next_call(&rx, "threads.sidebar");
    list_threads(&mut rt, &watch, &[("thread:2", "Queue one")]);
    let says = |rt: &Runtime<Window>, label: &str| {
        rt.elements()
            .iter()
            .any(|e| e.key.as_deref() == Some("reference-0") && e.label.as_deref() == Some(label))
    };
    until(&mut rt, "the thread", |rt| says(rt, "Queue one"));

    let mut row = listed("thread:2", "Queue renamed");
    row["working"] = json!(true);
    row["workingSince"] = json!("2026-12-11T14:58:00.000Z");
    let stream = watch["id"].as_str().unwrap();
    deliver(&mut rt, stream, json!({"kind":"row.updated","row":row}));
    until(&mut rt, "the work", |rt| says(rt, "Queue renamed, Working"));
    assert!(rt.find("reference-elapsed-thread:2").is_some());
    row["needsYou"] = json!("input");
    deliver(&mut rt, stream, json!({"kind":"row.updated","row":row}));
    until(&mut rt, "the question", |rt| {
        says(rt, "Queue renamed, Needs attention")
    });

    press(&mut rt, rune::Key::Enter);
    until(&mut rt, "the title", |rt| {
        message(rt) == "Is [Queue renamed](unblock://thread/thread:2) "
    });
    assert!(
        rx.try_iter()
            .any(|frame| frame["params"]["requestId"] == stream),
        "the menu closed and went on following the threads"
    );
}

#[test]
fn return_sends_when_nothing_matches_and_escape_only_closes_the_menu() {
    let (mut rt, rx) = composing();
    types(&mut rt, "Ask @que");
    answer_files(&mut rt, &rx, &["src/queue.ts"]);
    until(&mut rt, "the menu", |rt| rt.find("reference-0").is_some());
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.1);
    assert!(rt.find("references").is_none());
    types(&mut rt, "u");
    answer_files(&mut rt, &rx, &["src/queue.ts"]);
    rt.frame(0.1);
    assert!(rt.find("references").is_none(), "it opened again");
    types(&mut rt, " @ana");
    answer_files(&mut rt, &rx, &[]);
    rt.frame(0.1);
    press(&mut rt, rune::Key::Enter);
    let sent = next_call(&rx, "threads.send");
    assert_eq!(sent["params"]["input"]["text"], "Ask @queu @ana");
}

#[test]
fn one_key_opens_the_menu_of_commands() {
    let (mut rt, rx) = composing();
    types(&mut rt, "/");
    until(&mut rt, "the commands", |rt| {
        rt.find("reference-0").is_some()
    });
    let _ = rx;
    types(&mut rt, "mod");
    rt.frame(0.1);
    press(&mut rt, rune::Key::Enter);
    until(&mut rt, "the model picker", |rt| {
        rt.find("model-menu").is_some() || rt.find("model-search").is_some()
    });
    assert_eq!(message(&rt), "");
}

#[test]
fn the_menu_comes_back_with_the_keyboard() {
    let (mut rt, rx) = composing();
    types(&mut rt, "Is @que");
    answer_files(&mut rt, &rx, &["src/queue.ts"]);
    until(&mut rt, "the menu", |rt| rt.find("reference-0").is_some());
    rt.update(|_, tx| tx.blur());
    until(&mut rt, "it closed", |rt| rt.find("references").is_none());
    rt.click("composer-t");
    answer_files(&mut rt, &rx, &["src/queue.ts"]);
    until(&mut rt, "it again", |rt| rt.find("reference-0").is_some());
}

#[test]
fn what_comes_late_leaves_the_highlight_where_it_was_put() {
    let (mut rt, rx) = composing();
    types(&mut rt, "Is @que");
    let calls: Vec<_> = rx.try_iter().collect();
    let asked = |id: &str| {
        calls
            .iter()
            .rev()
            .find(|call| call["params"]["id"] == id)
            .unwrap()
    };
    list_threads(
        &mut rt,
        asked("threads.sidebar"),
        &[("thread:2", "Queue one"), ("thread:3", "Queue two")],
    );
    until(&mut rt, "the threads", |rt| {
        rt.find("reference-1").is_some()
    });
    press(&mut rt, rune::Key::Down);
    reply(
        &mut rt,
        asked("projects.searchEntries"),
        json!({"entries":[{"path":"src/queue.ts","kind":"file"}],"truncated":false}),
    );
    until(&mut rt, "the file", |rt| rt.find("reference-2").is_some());
    press(&mut rt, rune::Key::Enter);
    until(&mut rt, "the thread", |rt| message(rt).contains("thread:3"));
}

#[test]
fn an_issue_or_a_pull_request_goes_in_by_its_number() {
    let (mut rt, rx) = composing();
    types(&mut rt, "Fix #");
    let calls: Vec<_> = rx.try_iter().collect();
    for call in calls {
        match call["params"]["id"].as_str() {
            Some("source-control.issues") => reply(
                &mut rt,
                &call,
                json!({"issues":[{"displayKey":"#1601","title":"Newer","state":"open",
                    "url":"https://github.com/donnes/monodrive/issues/1601"},
                    {"displayKey":"#154","title":"Crash on launch","state":"open",
                    "url":"https://github.com/donnes/monodrive/issues/154"}]}),
            ),
            Some("source-control.list") => reply(
                &mut rt,
                &call,
                json!({"pullRequests":[{"number":160,"title":"Keep edits","state":"open",
                    "url":"https://github.com/donnes/monodrive/pull/160"}]}),
            ),
            _ => {}
        }
    }
    until(&mut rt, "both", |rt| rt.find("reference-1").is_some());
    types(&mut rt, "160");
    rt.frame(0.1);
    press(&mut rt, rune::Key::Enter);
    until(&mut rt, "the pull request", |rt| {
        message(rt).contains("pull/160")
    });
    assert_eq!(rt.state.text_fields["composer-t"].text, "Fix #160 ");
    assert_eq!(
        message(&rt),
        "Fix [#160 Keep edits](https://github.com/donnes/monodrive/pull/160) "
    );
}

#[test]
fn a_right_click_on_a_link_offers_where_to_open_it_and_what_to_copy() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let item = |id: &str, text: &str| json!({"item":{"id":id,"messageId":id,"type":"assistant_message","runId":"r1","text":text}});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},
            "runs":[{"id":"r1","ordinal":1,"status":"completed"}],"visibleTurnItems":[
            item("web", "[The docs](https://unblock.dev/docs)"),
            item("file", "[The queue](src/my%20queue.ts:12)")]}}),
    );
    rt.frame(0.3);
    let asked = |rt: &mut Runtime<Window>, text: &str| -> Vec<String> {
        let at = rt
            .elements()
            .iter()
            .find(|e| e.text.as_deref() == Some(text))
            .unwrap_or_else(|| panic!("no {text}"))
            .rect;
        rt.secondary_down(at[0] + 10., at[1] + 8.);
        rt.secondary_up(at[0] + 10., at[1] + 8.);
        rt.frame(0.016);
        let menu = format!("{:?}", rt.popup_menu().expect("a menu"));
        [
            "Open in Unblock",
            "Open in default browser",
            "Copy link",
            "Copy path",
        ]
        .into_iter()
        .filter(|title| menu.contains(title))
        .map(str::to_owned)
        .collect()
    };
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);

    assert_eq!(asked(&mut rt, "The queue"), ["Copy path"]);
    rt.resolve_popup(Some("copy")).unwrap();
    rt.frame(0.1);
    let copied = clipboard.content().map(|content| content.text().to_owned());
    assert_eq!(copied.as_deref(), Some("src/my queue.ts"));

    assert_eq!(
        asked(&mut rt, "The docs"),
        ["Open in Unblock", "Open in default browser", "Copy link"]
    );
    rt.resolve_popup(Some("here")).unwrap();
    until(&mut rt, "the page beside the thread", |rt| {
        rt.elements().iter().any(|e| {
            e.key
                .as_deref()
                .is_some_and(|key| key.starts_with("panel-tab-browser"))
        })
    });
}

#[test]
fn a_skill_with_a_file_opens_it_and_a_command_stays_text() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let item = |id: &str, text: &str| json!({"item":{"id":id,"messageId":id,"type":"user_message","runId":"r1","text":text}});
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},
            "runs":[{"id":"r1","ordinal":1,"status":"completed"}],"visibleTurnItems":[
            item("one", "/goal with $verify, $release: and $unread"),
            item("two", "$release it")]}}),
    );
    let mut asked = None;
    until(&mut rt, "the skills are asked for", |_| {
        asked = rx
            .try_iter()
            .find(|call| call["params"]["id"] == "threads.skills");
        asked.is_some()
    });
    let asked = asked.unwrap();
    let drawn = |rt: &Runtime<Window>| {
        rt.elements()
            .into_iter()
            .filter_map(|e| e.text.map(|text| text.to_string()))
            .find(|text| text.contains("with"))
            .unwrap()
    };
    assert!(drawn(&rt).contains("$verify"));
    reply(
        &mut rt,
        &asked,
        json!({"commands":[{"name":"goal"}],"skills":[
            {"name":"verify","path":"/repo/.claude/skills/verify/SKILL.md"},
            {"name":"release","path":"/home/ada/.claude/skills/release/SKILL.md"},
            {"name":"unread"}]}),
    );
    rt.frame(0.3);
    let text = drawn(&rt);
    assert!(
        text.starts_with("/goal with") && text.contains("$unread"),
        "{text}"
    );
    assert!(
        !text.contains("$verify") && !text.contains("$release"),
        "{text}"
    );
    click_words(&mut rt, "\u{2068}release\u{2069} it");
    rt.frame(0.5);
    let read = next_call(&rx, "projects.readFile");
    assert_eq!(
        read["params"]["input"]["cwd"],
        "/home/ada/.claude/skills/release"
    );
    assert_eq!(read["params"]["input"]["relativePath"], "SKILL.md");
}

#[test]
fn up_brings_back_what_was_sent_latest_first_and_down_returns_to_the_draft() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let sent = |n: u32, by: &str, text: &str| {
        json!({"position":n,"item":{"id":format!("i{n}"),"messageId":format!("m{n}"),"runId":format!("r{n}"),
            "type":"user_message","createdBy":by,"status":"completed","text":text}})
    };
    let linked = "Look at [src/main.rs](src/main.rs)";
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","hasMoreHistory":true,"historyCursor":"c1",
            "projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[
                sent(2, "user", linked), sent(3, "user", "/review\nboth files"),
                sent(4, "agent", "A task ended"), sent(5, "user", "/review")]}}),
    );
    rt.frame(0.3);
    rt.click("composer-t");
    types(&mut rt, "a draft");

    press(&mut rt, rune::Key::Up);
    assert_eq!(message(&rt), "a draft", "the caret goes to the start first");
    press(&mut rt, rune::Key::Up);
    assert_eq!(message(&rt), "/review");
    assert!(rt.find("references").is_none(), "no menu takes the arrows");
    press(&mut rt, rune::Key::Up);
    assert_eq!(
        message(&rt),
        "/review\nboth files",
        "an agent's message is not mine"
    );
    types(&mut rt, " again");
    press(&mut rt, rune::Key::Up);
    assert_eq!(
        message(&rt),
        "/review\nboth files again",
        "an edited one is text to move in"
    );
    press(&mut rt, rune::Key::Up);
    press(&mut rt, rune::Key::Up);
    assert_eq!(message(&rt), linked);

    let calls: Vec<_> = rx.try_iter().collect();
    let earlier = calls
        .iter()
        .find(|call| call["params"]["id"] == "threads.history")
        .expect("the messages before the loaded ones are asked for");
    reply(
        &mut rt,
        earlier,
        json!({"items":[sent(1, "user", "The first one")],"hasMoreHistory":false,"nextCursor":null}),
    );
    press(&mut rt, rune::Key::Up);
    assert_eq!(message(&rt), "The first one");
    press(&mut rt, rune::Key::Up);
    assert_eq!(message(&rt), "The first one");

    for text in [
        linked,
        "/review\nboth files again",
        "/review",
        "a draft",
        "a draft",
    ] {
        press(&mut rt, rune::Key::Down);
        assert_eq!(message(&rt), text);
    }
}

const OPUS: &str =
    "[Opus 5 Extra High](unblock://model/claude/claudeAgent/claude-opus-5?effort=xhigh)";

/// `composing` with two presets of Claude's, the linked machine `studio` and `attic`, which is away.
fn naming() -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_runtime();
    let (stream, agents) = follow_thread(&mut rt, &rx);
    let mut calls: Vec<Value> = rx.try_iter().collect();
    let preset = |effort: &str| {
        json!({"id":effort,"instanceId":"claudeAgent","model":"claude-opus-5",
            "options":[{"id":"effort","value":effort}]})
    };
    let presets = json!([preset("high"), preset("xhigh")]);
    let of = |calls: &[Value], id: &str| {
        let call = calls.iter().find(|f| f["params"]["id"] == id);
        call.unwrap_or_else(|| panic!("no {id}"))["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let settings = of(&calls, "settings.changes");
    deliver(
        &mut rt,
        &settings,
        json!({"_tag":"Snapshot","settings":[{"id":"threads.modelPresets","value":presets}]}),
    );
    calls.extend(rx.try_iter());
    let extensions = calls.iter().find(|f| f["method"] == "extension.watch");
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":extensions.unwrap()["id"],"chunk":true,"result":[
                {"_tag":"Snapshot","extensions":[
                    {"id":"threads","state":"active"},{"id":"machines","state":"active"}
                ]}
            ]}),
        ),
    );
    calls.extend(rx.try_iter());
    let project = json!({"id":"p","title":"unblock","workspaceRoot":"/repo"});
    for call in calls
        .iter()
        .filter(|f| f["params"]["id"] == "projects.list")
    {
        reply(&mut rt, call, json!({"projects":[project]}));
    }
    let link = |name: &str, label: &str| json!({"name":name,"label":label,"level":"full-access","ended":false});
    let linked = of(&calls, "machines.linked");
    deliver(
        &mut rt,
        &linked,
        json!({"links":[link("attic","Attic"), link("studio","Studio Mac")]}),
    );
    let follows: Vec<Value> = rx.try_iter().collect();
    for (name, item) in [
        (
            "studio",
            json!({"item":{"kind":"snapshot","projects":[],"rows":[],"olderSettled":[]}}),
        ),
        ("attic", json!({"away":"It does not answer."})),
    ] {
        let follow = follows.iter().find(|f| {
            f["params"]["input"]["machine"] == name
                && f["params"]["input"]["stream"] == "threads.sidebar"
        });
        deliver(&mut rt, follow.unwrap()["id"].as_str().unwrap(), item);
    }
    let effort = |id: &str, label: &str| json!({"id":id,"label":label});
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":agents,"chunk":true,"result":[{"sequence":2,"item":[{
            "id":"claudeAgent","name":"Claude","driver":"claudeAgent","available":true,
            "models":[{"slug":"claude-opus-5","name":"Claude Opus 5","capabilities":{"optionDescriptors":[
                {"id":"effort","type":"select","label":"Effort","currentValue":"high","options":[
                    effort("high","High"), effort("xhigh","Extra high")]}
            ]}}]}]}]}),
        ),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    rt.frame(0.5);
    (rt, rx, stream)
}

#[test]
fn a_model_and_a_machine_go_into_the_text_by_name_and_one_that_is_away_does_not() {
    let (mut rt, rx, _) = naming();
    rt.click("composer-t");
    types(&mut rt, "Have @opus-ex");
    until(&mut rt, "the models", |rt| rt.find("reference-0").is_some());
    assert!(rt.find("reference-1").is_none(), "one preset is extra high");
    press(&mut rt, rune::Key::Enter);
    until(&mut rt, "the model", |rt| message(rt).contains("model/"));

    types(&mut rt, "build it on @");
    until(&mut rt, "the machines", |rt| {
        rt.find("reference-away-Attic").is_some()
    });
    rt.click("reference-away-Attic");
    rt.frame(0.1);
    assert!(
        rt.find("references").is_some(),
        "a machine that is away was taken"
    );
    types(&mut rt, "stu");
    until(&mut rt, "one machine", |rt| {
        rt.find("reference-1").is_none()
    });
    press(&mut rt, rune::Key::Enter);
    until(&mut rt, "the machine", |rt| {
        message(rt).contains("machine/")
    });
    press(&mut rt, rune::Key::Enter);
    let sent = next_call(&rx, "threads.send");
    assert_eq!(
        sent["params"]["input"]["text"],
        format!("Have {OPUS} build it on [Studio Mac](unblock://machine/machines/studio) ")
    );
}

#[test]
fn a_model_in_a_sent_message_shows_and_opens_the_delegate_it_went_to() {
    let (mut rt, rx, stream) = naming();
    let started = "2026-01-01T00:00:00.000Z";
    let delegate = |id: &str, effort: &str, status: &str| {
        json!({"id":id,"childThreadId":format!("thread:{id}"),"origin":"app_owned","threadId":"t",
            "runId":"r1","driver":"claudeAgent","providerInstanceId":"claudeAgent","title":id,"prompt":id,
            "modelSelection":{"instanceId":"claudeAgent","model":"claude-opus-5",
                "options":[{"id":"effort","value":effort}]},
            "status":status,"startedAt":started,"updatedAt":started,
            "completedAt":if status == "running" { Value::Null } else { json!("2026-01-01T00:01:04.000Z") }})
    };
    let shown = |status: &str| {
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},
            "runs":[{"id":"r1","ordinal":1,"status":"completed"}],
            "subagents":[delegate("other", "high", "running"), delegate("review", "xhigh", status)],
            "visibleTurnItems":[{"item":{"id":"ask","messageId":"ask","type":"user_message",
                "runId":"r1","text":format!("Have {OPUS} review this")}}]}})
    };
    let says = |rt: &Runtime<Window>, label: &str| {
        rt.elements()
            .iter()
            .any(|e| !e.exiting && e.label.as_deref() == Some(label))
    };
    deliver(&mut rt, &stream, shown("running"));
    until(&mut rt, "the work", |rt| says(rt, "review, Running"));
    assert!(rt.find("tag-ask-0-spin").is_some() || rt.find("tag-ask-0-time").is_some());

    deliver(&mut rt, &stream, shown("completed"));
    until(&mut rt, "the end", |rt| says(rt, "review, Done"));
    let took = element(&rt, "tag-ask-0-took");
    assert_eq!(took.text.as_deref(), Some("1m 4s"));
    let tag = element(&rt, "tag-ask-0");
    let mark = element(&rt, "tag-ask-0-mark");
    assert!(
        mark.rect[0] + mark.rect[2] <= tag.rect[0] + tag.rect[2] + 0.5,
        "{mark:?} {tag:?}"
    );

    rx.try_iter().count();
    rt.click("unblock://model/claude/claudeAgent/claude-opus-5?effort=xhigh#0");
    rt.frame(0.5);
    let opened = next_call(&rx, "threads.thread");
    assert_eq!(opened["params"]["input"]["threadId"], "thread:review");
}

#[test]
fn a_link_opens_where_the_settings_say() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    let mut prefs = None;
    for call in rx.try_iter().collect::<Vec<_>>() {
        match call["params"]["id"].as_str() {
            Some("projects.list") => reply(
                &mut rt,
                &call,
                json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo",
                    "repositoryIdentity":{"canonicalKey":"github.com/donnes/monodrive"}}]}),
            ),
            Some("settings.changes") => prefs = call["id"].as_str().map(str::to_owned),
            _ => {}
        }
    }
    let prefs = prefs.expect("the settings");
    let links = [
        ("The fix", "https://github.com/donnes/monodrive/pull/160"),
        ("The other", "https://github.com/donnes/elsewhere/issues/7"),
        ("The docs", "https://unblock.dev/docs"),
    ];
    let items: Vec<_> = links
        .iter()
        .map(|(title, url)| {
            json!({"item":{"id":title,"messageId":title,"type":"assistant_message","runId":"r1",
                "text":format!("[{title}]({url})")}})
        })
        .collect();
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},
            "runs":[{"id":"r1","ordinal":1,"status":"completed"}],"visibleTurnItems":items}}),
    );
    rt.frame(0.3);
    let follow = |rt: &mut Runtime<Window>, title: &str| {
        let at = rt
            .elements()
            .iter()
            .find(|e| e.text.as_deref() == Some(title))
            .unwrap_or_else(|| panic!("no {title}"))
            .rect;
        rt.pointer_down(at[0] + 10., at[1] + 8.);
        rt.pointer_up(at[0] + 10., at[1] + 8.);
        rt.frame(0.3);
        rt.take_url_requests()
    };
    let tab = |rt: &mut Runtime<Window>, kind: &str| {
        let key = format!("panel-tab-{kind}");
        until(rt, kind, |rt| {
            let of = |e: &rune::ElementInfo| e.key.as_deref().is_some_and(|e| e.starts_with(&key));
            rt.elements().iter().any(of)
        });
    };

    assert_eq!(follow(&mut rt, "The docs"), [links[2].1]);
    assert!(follow(&mut rt, "The fix").is_empty());
    tab(&mut rt, "request-");
    assert!(follow(&mut rt, "The other").is_empty());
    tab(&mut rt, "browser");

    deliver(
        &mut rt,
        &prefs,
        json!({"_tag":"Snapshot","settings":[
            {"id":"browser.openItemsIn","value":"default-browser"},
            {"id":"browser.openLinksIn","value":"unblock"}]}),
    );
    assert_eq!(follow(&mut rt, "The fix"), [links[0].1]);
    assert!(follow(&mut rt, "The docs").is_empty());
}
