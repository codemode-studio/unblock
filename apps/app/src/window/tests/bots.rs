use super::{panel::next_call, *};

fn radar(thread: Option<&str>) -> Value {
    json!({"id": "bot-radar", "name": "Radar", "avatar": {"color": "cyan"}, "accessMode": "auto",
        "modelSelection": {"instanceId": "scripted", "model": "mini"}, "threadId": thread})
}

/// Radar's page, with the calls opening it made left out.
fn open(projection: Value) -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_header();
    list_bots(&mut rt, BOTS_STREAM, json!([radar(Some("t-radar"))]));
    rt.click("bot-radar");
    rt.frame(0.2);
    let stream = follow(&rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind": "snapshot", "projection": projection}),
    );
    rt.frame(0.3);
    let _ = rx.try_iter().count();
    (rt, rx, stream)
}

fn follow(rx: &Receiver<Value>) -> String {
    let subscribed = rx
        .try_iter()
        .find(|call| {
            call["method"] == "stream.subscribe" && call["params"]["input"]["threadId"] == "t-radar"
        })
        .expect("the bot's thread is followed");
    subscribed["id"].as_str().unwrap().to_owned()
}

fn thread(status: &str) -> Value {
    json!({"thread": {"id": "t-radar"},
        "providerSessions": [{"id": "ps", "status": "ready",
            "capabilities": {"turns": {"supportsActiveSteering": true}}}],
        "runs": [{"id": "r1", "ordinal": 1, "status": status, "userMessageId": "m1"}],
        "messages": [{"id": "m1", "role": "user", "text": "Watch CI"}],
        "visibleTurnItems": [{"item": {"id": "u1", "messageId": "m1", "type": "user_message", "runId": "r1", "text": "Watch CI"}}]})
}

fn write(rt: &mut Runtime<Window>, text: &str) {
    rt.click("composer-bot-radar");
    rt.paste(text);
    rt.frame(0.2);
}

fn written(rt: &Runtime<Window>) -> Option<String> {
    element(rt, "composer-bot-radar").text
}

fn refuse(rt: &mut Runtime<Window>, call: &Value, message: &str) {
    receive(
        rt,
        Data::from_json(&json!({"id": call["id"], "error": {"message": message}})),
    );
    rt.frame(0.3);
}

/// Attaches the repository's file at `path` from "+", uploaded as `id`.
pub(super) fn attach(rt: &mut Runtime<Window>, rx: &Receiver<Value>, id: &str, path: &str) {
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(path);
    let name = path.rsplit('/').next().unwrap();
    rt.click("composer-add");
    rt.frame(0.2);
    rt.click("attach");
    rt.frame(0.1);
    rt.resolve_file_dialog_files(Some(vec![file.clone()]))
        .unwrap();
    let mut begin = None;
    terminal::until(rt, "the upload", |_| {
        begin = rx
            .try_iter()
            .find(|call| call["params"]["id"] == "threads.attachmentBegin");
        begin.is_some()
    });
    reply(
        rt,
        &begin.unwrap(),
        json!({"attachmentId": id, "missing": []}),
    );
    let finish = next_call(rx, "threads.attachmentFinish");
    reply(
        rt,
        &finish,
        json!({"attachment": {"id": id, "name": name, "type": "file"}, "path": file}),
    );
    rt.frame(0.2);
}

#[test]
fn a_bots_composer_is_one_line_that_grows_and_keeps_its_buttons_at_the_bottom() {
    let (mut rt, _rx, stream) = open(thread("completed"));
    let one_line = rect(&rt, "composer");
    assert_eq!(one_line[3], 44.);
    let add = rect(&rt, "composer-add");
    let field = rect(&rt, "composer-bot-radar");
    assert!(add[0] + add[2] <= field[0]);
    assert!(rt.find("model").is_none() && rt.find("access").is_none());

    write(&mut rt, "One\nTwo\nThree\nFour");
    let grown = rect(&rt, "composer");
    assert!(grown[3] > one_line[3]);
    assert_eq!(grown[1] + grown[3], one_line[1] + one_line[3]);
    assert_eq!(rect(&rt, "composer-add")[1], add[1]);
    let send = rect(&rt, "send");
    assert!(send[0] >= field[0] + field[2]);
    assert_eq!(element(&rt, "send").label.as_deref(), Some("Send"));

    deliver(
        &mut rt,
        &stream,
        json!({"kind": "event", "event": {"type": "run.updated",
            "payload": {"id": "r1", "ordinal": 1, "status": "running", "userMessageId": "m1"}}}),
    );
    rt.frame(0.3);
    assert_eq!(element(&rt, "send").label.as_deref(), Some("Steer"));
    assert!(rt.find("interrupt").is_none());
    rt.key(terminal::app('a', false));
    press(&mut rt, rune::Key::Backspace);
    rt.frame(0.3);
    assert!(rt.find("send").is_none());
    assert_eq!(rect(&rt, "interrupt")[1], send[1]);
}

#[test]
fn a_file_goes_to_a_bot_and_comes_back_when_the_message_is_refused() {
    let (mut rt, rx, _) = open(thread("completed"));
    attach(&mut rt, &rx, "att-1", "assets/brands/github.svg");
    let tile = rect(&rt, "attachment-0");
    assert!(tile[1] + tile[3] <= rect(&rt, "composer-bot-radar")[1]);
    write(&mut rt, "Read this");
    rt.click("send");
    rt.frame(0.1);
    let send = next_call(&rx, "bots.send");
    let input = &send["params"]["input"];
    assert_eq!(input["bot"], "bot-radar");
    assert_eq!(input["text"], "Read this");
    assert_eq!(input["attachments"], json!(["att-1"]));
    assert!(rt.find("attachment-0").is_none());

    refuse(&mut rt, &send, "Radar is paused.");
    assert_eq!(written(&rt).as_deref(), Some("Read this"));
    assert!(rt.find("attachment-0").is_some());
    rt.click("send");
    rt.frame(0.1);
    let again = next_call(&rx, "bots.send");
    assert_eq!(again["params"]["input"]["attachments"], json!(["att-1"]));
}

#[test]
fn a_reply_reaches_only_the_bots_its_own_text_names() {
    let mut projection = thread("completed");
    projection["visibleTurnItems"].as_array_mut().unwrap().push(
        json!({"item": {"id": "a1", "messageId": "a1", "type": "assistant_message", "runId": "r1",
            "text": "Ask [Courier](unblock://bot/bot-courier) for the notes"}}),
    );
    let (mut rt, rx, _) = open(projection);
    let mut answer = |text: &str| {
        rt.click("reply-msg-a1");
        rt.frame(0.2);
        write(&mut rt, text);
        rt.click("send");
        rt.frame(0.1);
        let send = next_call(&rx, "bots.send");
        reply(
            &mut rt,
            &send,
            json!({"threadId": "t-radar", "runId": "r1", "delivery": "steered"}),
        );
        rt.frame(0.3);
        send["params"]["input"].clone()
    };

    let quoting = answer("No need, I have them");
    let text = quoting["text"].as_str().unwrap();
    assert!(text.contains("unblock://bot/bot-courier"), "{text}");
    assert_eq!(quoting["mentions"], Value::Null);

    let naming = answer("Ask [Scout](unblock://bot/bot-scout) too");
    assert_eq!(
        naming["mentions"],
        json!([{"kind": "bot", "id": "bot-scout", "name": "Scout"}])
    );
}

#[test]
fn a_waiting_message_to_a_bot_is_edited_without_what_the_bot_was_told_with_it() {
    let told = "<bot-instructions>\nWatch CI.\n</bot-instructions>\n\n";
    let mut projection = thread("running");
    projection["runs"].as_array_mut().unwrap().push(
        json!({"id": "r2", "ordinal": 2, "status": "queued", "queuePosition": 1, "userMessageId": "m2"}),
    );
    projection["messages"].as_array_mut().unwrap().push(
        json!({"id": "m2", "role": "user", "text": format!("{told}Then the docs"),
            "attachments": [{"type": "file", "id": "att-1", "name": "log.txt", "mimeType": "text/plain", "sizeBytes": 9}]}),
    );
    let (mut rt, rx, _) = open(projection);
    queue::unfold(&mut rt);
    assert!(shows(&rt, "Then the docs") && !shows(&rt, "Watch CI."));
    rt.click("queue-edit-r2");
    rt.frame(0.2);
    assert!(shows(&rt, "log.txt"));
    rt.paste(" and tests");
    press(&mut rt, rune::Key::Enter);
    assert_eq!(
        next_call(&rx, "threads.editQueued")["params"]["input"],
        json!({"threadId": "t-radar", "runId": "r2", "text": format!("{told}Then the docs and tests")}),
        "files that were not touched are left out, which keeps them"
    );
}

#[test]
fn a_mention_taken_out_of_a_waiting_message_is_not_told_to_the_bot() {
    let mention = |id: &str, title: &str| json!({"kind": "thread", "threadId": id, "title": title});
    let context = |id: &str, title: &str| {
        format!(
            "<referenced-thread id=\"{id}\" title=\"{title}\" project=\"p\">\nuser: {title} notes\n</referenced-thread>\n\n"
        )
    };
    let told = "<bot-instructions>\nWatch CI.\n</bot-instructions>\n\n";
    let (named, unnamed) = (mention("t-docs", "Docs"), mention("t-ci", "CI"));
    let sent = format!(
        "{told}<bot-mentions>{}</bot-mentions>\n\n<referenced-routine id=\"daily\" name=\"Daily\" />\n\n{}{}[Docs](unblock://thread/t-docs) and [Daily](unblock://routine/daily)",
        json!([named, unnamed, {"kind": "routine", "automationId": "daily", "name": "Daily"}]),
        context("t-docs", "Docs"),
        context("t-ci", "CI"),
    );
    let mut projection = thread("running");
    projection["runs"].as_array_mut().unwrap().push(
        json!({"id": "r2", "ordinal": 2, "status": "queued", "queuePosition": 1, "userMessageId": "m2"}),
    );
    let messages = projection["messages"].as_array_mut().unwrap();
    messages.push(json!({"id": "m2", "role": "user", "text": sent}));
    let (mut rt, rx, _) = open(projection);
    queue::unfold(&mut rt);
    rt.click("queue-edit-r2");
    rt.frame(0.2);
    projects::press_primary(&mut rt, rune::Key::Text("a".into()));
    rt.paste("Never mind");
    press(&mut rt, rune::Key::Enter);
    let saved = next_call(&rx, "threads.editQueued")["params"]["input"]["text"].clone();
    let (head, rest) = saved
        .as_str()
        .unwrap()
        .split_once("</bot-mentions>")
        .unwrap();
    let mentions = head.strip_prefix(&format!("{told}<bot-mentions>")).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(mentions).unwrap(),
        json!([unnamed]),
        "what the text never named stays"
    );
    assert_eq!(rest, format!("\n\n{}Never mind", context("t-ci", "CI")));
}

#[test]
fn a_skill_named_to_a_bot_opens_over_its_page() {
    let mut projection = thread("completed");
    projection["visibleTurnItems"][0]["item"]["text"] = json!("$release it");
    let (mut rt, rx) = live_header();
    list_bots(&mut rt, BOTS_STREAM, json!([radar(Some("t-radar"))]));
    rt.click("bot-radar");
    rt.frame(0.2);
    let stream = follow(&rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind": "snapshot", "projection": projection}),
    );
    rt.frame(0.3);
    reply(
        &mut rt,
        &next_call(&rx, "threads.skills"),
        json!({"commands": [], "skills": [
            {"name": "release", "path": "/home/ada/.claude/skills/release/SKILL.md"}]}),
    );
    rt.frame(0.3);
    click_words(&mut rt, "\u{2068}release\u{2069} it");
    rt.frame(0.5);
    let read = next_call(&rx, "projects.readFile");
    assert_eq!(
        read["params"]["input"]["cwd"],
        "/home/ada/.claude/skills/release"
    );
    assert!(rt.find("file-preview").is_some());
}

#[test]
fn a_first_message_whose_reply_was_lost_is_looked_for_before_it_is_sent_again() {
    let (mut rt, rx) = live_header();
    list_bots(&mut rt, BOTS_STREAM, json!([radar(None)]));
    rt.click("bot-radar");
    rt.frame(0.2);
    write(&mut rt, "Start watching");
    rt.click("send");
    rt.frame(0.1);
    let send = next_call(&rx, "bots.send");
    let message = send["params"]["input"]["messageId"].clone();

    offline(&mut rt);
    let sidebar = json!({"kind": "snapshot", "rows": [], "projects": [], "olderSettled": []});
    rt.update(|s, _| s.thread_frame(chunk("1", sidebar)).unwrap());
    rt.frame(0.2);
    let calls: Vec<_> = rx.try_iter().collect();
    assert!(calls.iter().all(|call| call["params"]["id"] != "bots.send"));
    let asked = calls
        .iter()
        .rfind(|call| call["params"]["id"] == "bots.get")
        .expect("the bot is asked for its thread");
    for asked in calls
        .iter()
        .filter(|call| call["params"]["id"] == "bots.get")
    {
        reply(
            &mut rt,
            asked,
            json!({"bot": radar(Some("t-radar")), "index": "", "notes": []}),
        );
    }
    assert_eq!(asked["params"]["input"], json!({"bot": "bot-radar"}));
    let check = next_call(&rx, "threads.checkSend");
    assert_eq!(
        check["params"]["input"],
        json!({"threadId": "t-radar", "messageId": message})
    );
    reply(&mut rt, &check, json!({"recorded": false}));
    let again = next_call(&rx, "bots.send");
    assert_eq!(again["params"]["input"], send["params"]["input"]);
}

#[test]
fn a_bots_panel_collapses_and_reopens_as_it_was_after_a_relaunch() {
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("bot-panel"),
        space: "test".into(),
        socket: "unused".into(),
    };
    std::fs::create_dir_all(workspace.home.join("spaces/test")).unwrap();
    let launch = || {
        let (mut rt, rx) = live_header();
        rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
        rt.set_viewport((1440., 900.), 1.);
        list_bots(&mut rt, BOTS_STREAM, json!([radar(Some("t-radar"))]));
        rt.frame(0.5);
        (rt, rx)
    };
    let centered = |rt: &Runtime<Window>| {
        let [page, composer] = ["page", "composer"].map(|key| rect(rt, key));
        (page[0] + page[2] / 2. - composer[0] - composer[2] / 2.).abs() < 1.
    };
    let toggle = |rt: &mut Runtime<Window>| {
        rt.click("right-panel");
        rt.frame(0.5);
    };

    let (mut rt, _rx) = launch();
    rt.click("bot-radar");
    rt.frame(0.5);
    let [x, y, w, h] = rect(&rt, "panel-resize");
    rt.pointer_down(x + w / 2., y + h / 2.);
    rt.pointer_move(x + w / 2. - 100., y + h / 2.);
    rt.pointer_up(x + w / 2. - 100., y + h / 2.);
    rt.frame(0.5);
    assert_eq!(rect(&rt, "bot-inspector")[2], 420.);
    assert!(centered(&rt));
    let button = rect(&rt, "right-panel");
    let name = rect(&rt, "bot-inspector-identity");
    assert!(
        name[0] + name[2] <= button[0],
        "the toggle covers the bot's name"
    );

    toggle(&mut rt);
    assert!(rt.find("bot-inspector").is_none() && rt.find("panel-resize").is_none());
    assert_eq!(rect(&rt, "right-panel"), button);
    let options = rect(&rt, "bot-options");
    assert!(options[0] + options[2] <= button[0]);
    assert!(centered(&rt));
    drop(rt);

    let (mut rt, _rx) = launch();
    rt.click("bot-radar");
    rt.frame(0.5);
    assert!(rt.find("bot-inspector").is_none());
    toggle(&mut rt);
    assert_eq!(rect(&rt, "bot-inspector")[2], 420.);
    drop(rt);

    let (mut rt, _rx) = launch();
    rt.click("bot-radar");
    rt.frame(0.5);
    assert!(rt.find("bot-inspector").is_some());
    rt.click("t");
    rt.frame(0.5);
    assert!(rt.find("bot-inspector").is_none());
    drop(rt);
    std::fs::remove_dir_all(&workspace.home).unwrap();
}

#[test]
fn a_change_refused_while_the_panel_is_hidden_is_said_on_the_page() {
    let (mut rt, rx, _) = open(thread("completed"));
    rt.click("bot-inspector-permissions");
    rt.frame(0.3);
    rt.click("bot-perm-full-access");
    rt.frame(0.1);
    let update = next_call(&rx, "bots.update");
    rt.click("right-panel");
    rt.frame(0.5);
    refuse(&mut rt, &update, "Only a person gives full access.");
    assert!(shows(&rt, "Only a person gives full access."));
    rt.click("right-panel");
    rt.frame(0.5);
    assert!(rt.find("bot-permissions-menu").is_none());
    assert!(rt.find("bot-inspector-error").is_some());
    assert!(rt.find("bot-hidden-panel-error").is_none());
}
