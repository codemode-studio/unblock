use super::*;

pub(super) const START: &str = "2026-01-01T00:00:00.000Z";

/// Every request waiting to be answered, in order.
pub(super) fn sent(rx: &Receiver<Value>) -> Vec<Value> {
    rx.try_iter().collect()
}

pub(super) fn command(frames: &[Value], id: &str) -> Value {
    frames
        .iter()
        .find(|frame| frame["params"]["id"] == id)
        .unwrap_or_else(|| panic!("no {id} in {frames:#?}"))
        .clone()
}

/// The next request for `id`, which a window that keeps its session sends once it saved.
fn awaited(rx: &Receiver<Value>, id: &str) -> Value {
    loop {
        let frame = rx
            .recv_timeout(std::time::Duration::from_secs(3))
            .unwrap_or_else(|_| panic!("{id} never went out"));
        if frame["params"]["id"] == id {
            return frame;
        }
    }
}

pub(super) fn message(id: &str, kind: &str, run: &str, text: &str) -> Value {
    json!({"item":{"id":id,"messageId":id,"runId":run,"type":kind,"status":"completed",
        "text":text,"startedAt":START,"completedAt":START}})
}

pub(super) fn snapshot(thread: &str, title: &str, runs: Value, items: Value) -> Value {
    json!({"kind":"snapshot","projection":{
        "thread":{"id":thread,"title":title,"runtimeMode":"auto","branch":null,"worktreePath":null,
            "providerInstanceId":"agent","modelSelection":{"instanceId":"agent","model":"demo"}},
        "runs":runs,"visibleTurnItems":items}})
}

pub(super) fn answered(thread: &str, title: &str) -> Value {
    snapshot(
        thread,
        title,
        json!([{"id":format!("{thread}-run"),"ordinal":1,"status":"completed","startedAt":START,"completedAt":START}]),
        json!([
            message(
                &format!("{thread}-q"),
                "user_message",
                &format!("{thread}-run"),
                "A question"
            ),
            message(
                &format!("{thread}-a"),
                "assistant_message",
                &format!("{thread}-run"),
                &format!("The answer of {title}.")
            ),
        ]),
    )
}

pub(super) fn row(side_chats: Value) -> Value {
    json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","title":"Live","runtimeMode":"auto",
        "providerInstanceId":"agent","modelSelection":{"instanceId":"agent","model":"demo"},
        "section":"active","orderKey":"a","updatedAt":START,"sideChats":side_chats}})
}

/// A thread with an answered run, nothing left to answer.
pub(super) fn parent() -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    sidebar_change(&mut rt, row(json!([])));
    deliver(&mut rt, &stream, answered("t", "Live"));
    rt.frame(0.5);
    sent(&rx);
    (rt, rx)
}

fn started(rt: &mut Runtime<Window>, rx: &Receiver<Value>, start: &Value, chat: &str) -> String {
    reply(
        rt,
        start,
        json!({"threadId":chat,"sideChatOf":"t","sequence":1,"next":""}),
    );
    rt.frame(0.3);
    let follow = command(&sent(rx), "threads.thread");
    assert_eq!(follow["params"]["input"]["threadId"], chat);
    follow["id"].as_str().unwrap().to_owned()
}

fn open_from_panel(rt: &mut Runtime<Window>, rx: &Receiver<Value>, chat: &str) -> String {
    rt.click("right-panel");
    rt.frame(0.3);
    rt.click("surface-comment");
    rt.frame(0.3);
    let start = awaited(rx, "threads.sideChat");
    let stream = started(rt, rx, &start, chat);
    deliver(
        rt,
        &stream,
        snapshot(chat, "Side chat", json!([]), json!([])),
    );
    rt.frame(0.5);
    stream
}

/// Each key a view gives names one element, though two conversations are on screen.
pub(super) fn unique_keys(rt: &Runtime<Window>) {
    let mut seen = HashMap::new();
    for e in rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && !e.path.contains("/scroll-bar"))
    {
        if let Some(key) = e
            .key
            .filter(|k| !matches!(&**k, "contents" | "edge" | "scroll" | "spin-start") && !k.starts_with("swap-"))
            && let Some(other) = seen.insert(key.clone(), e.path.clone())
        {
            panic!("{key} names {other} and {}", e.path);
        }
    }
}

#[test]
fn a_question_opens_one_side_chat_beside_its_thread_however_often_the_reply_is_lost() {
    let (mut rt, rx) = parent();
    rt.click("composer-t");
    rt.paste("/btw /btw Which port?");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    let frames = sent(&rx);
    let start = command(&frames, "threads.sideChat");
    assert_eq!(start["params"]["input"]["threadId"], "t");
    assert_eq!(start["params"]["input"]["text"], "Which port?");
    assert!(
        frames
            .iter()
            .all(|frame| frame["params"]["id"] != "threads.send")
    );
    assert_eq!(rt.state.text_fields["composer-t"].text, "");

    let id = start["id"].as_str().unwrap().to_owned();
    receive(&mut rt, interrupted(&id));
    rt.frame(0.3);
    let again = command(&sent(&rx), "threads.sideChat");
    assert_ne!(again["id"], start["id"]);
    assert_eq!(again["params"], start["params"]);

    let stream = started(&mut rt, &rx, &again, "thread:side");
    deliver(&mut rt, &stream, answered("thread:side", "Side"));
    rt.frame(0.5);
    assert!(shows(&rt, "The answer of Live."));
    assert!(shows(&rt, "The answer of Side."));
    assert_eq!(focused(&rt).as_deref(), Some("composer-t"));
    unique_keys(&rt);

    let clicked = rect(&rt, "side/model");
    rt.click("side/model");
    rt.frame(0.3);
    assert!(clicked[0] > rect(&rt, "model")[0]);
    unique_keys(&rt);
}

#[test]
fn a_side_chat_that_cannot_start_says_why_and_keeps_its_question() {
    let (mut rt, rx) = parent();
    rt.click("composer-t");
    rt.paste("/side Which port?");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    let start = command(&sent(&rx), "threads.sideChat");
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":start["id"],"error":{"message":"Its worktree is still being set up."}}),
        ),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "Its worktree is still being set up."));
    assert!(
        sent(&rx)
            .iter()
            .all(|frame| frame["params"]["id"] != "threads.sideChat")
    );
    rt.click("side/side-chat-retry");
    rt.frame(0.3);
    assert_eq!(
        command(&sent(&rx), "threads.sideChat")["params"],
        start["params"]
    );
}

#[test]
fn a_side_chat_opened_from_the_panel_takes_the_caret_once_and_closing_it_asks_the_kernel() {
    let (mut rt, rx) = parent();
    let stream = open_from_panel(&mut rt, &rx, "thread:side");
    assert_eq!(focused(&rt).as_deref(), Some("composer-thread:side"));
    rt.click("composer-t");
    rt.frame(0.1);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"thread.metadata-updated",
        "payload":{"id":"thread:side","title":"Ports","runtimeMode":"auto"}}}),
    );
    rt.frame(0.3);
    assert_eq!(focused(&rt).as_deref(), Some("composer-t"));

    rt.click("composer-thread:side");
    rt.paste("Which port?");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    let send = command(&sent(&rx), "threads.send");
    assert_eq!(send["params"]["input"]["threadId"], "thread:side");
    assert_eq!(send["params"]["input"]["text"], "Which port?");

    let tab = rt
        .elements()
        .into_iter()
        .filter_map(|e| e.key)
        .find(|key| key.starts_with("panel-close-side-chat-"))
        .unwrap();
    rt.click(&tab);
    rt.frame(0.5);
    let close = command(&sent(&rx), "threads.closeSideChat");
    assert_eq!(close["params"]["input"], json!({"threadId":"thread:side"}));
    assert!(rt.find("composer-thread:side").is_none());
}

#[test]
fn an_answer_goes_into_the_threads_composer_unsent_beside_what_was_typed() {
    let (mut rt, rx) = parent();
    rt.click("composer-t");
    rt.paste("Use this:");
    let stream = open_from_panel(&mut rt, &rx, "thread:side");
    deliver(&mut rt, &stream, answered("thread:side", "Side"));
    rt.frame(0.5);
    sent(&rx);
    rt.click("add-to-chat-thread:side-a");
    rt.frame(0.3);
    assert!(shows(&rt, "From side chat"));
    assert!(
        sent(&rx)
            .iter()
            .all(|frame| frame["params"]["id"] != "threads.send")
    );
    assert_eq!(focused(&rt).as_deref(), Some("composer-t"));
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    assert_eq!(
        command(&sent(&rx), "threads.send")["params"]["input"]["text"],
        "From a side chat:\n\n> The answer of Side.\n\nUse this:"
    );
}

#[test]
fn a_threads_details_list_its_side_chats_and_open_each_in_one_tab() {
    let (mut rt, rx) = parent();
    let chats: Vec<_> = (0..30)
        .map(|n| json!({"threadId":format!("thread:c{n}"),"title":format!("Question {n} {}", "long ".repeat(20)),
            "needsYou":if n == 29 { json!("approval") } else { Value::Null },"working":n == 28}))
        .collect();
    sidebar_change(&mut rt, row(json!(chats)));
    rt.click("thread-details");
    rt.frame(0.3);
    let menu = rect(&rt, "thread-details-menu");
    assert!(menu[1] + menu[3] <= 900., "{menu:?}");
    for _ in 0..2 {
        if rt.find("side-chat-thread:c29").is_none() {
            rt.click("thread-details");
            rt.frame(0.3);
        }
        rt.click("side-chat-thread:c29");
        rt.frame(0.5);
    }
    let tabs = rt
        .elements()
        .into_iter()
        .filter_map(|e| e.key)
        .filter(|key| key.starts_with("panel-tab-side-chat-"))
        .count();
    assert_eq!(tabs, 1);
    let follow = command(&sent(&rx), "threads.thread");
    assert_eq!(follow["params"]["input"]["threadId"], "thread:c29");
}

#[test]
fn a_passage_selected_in_an_answer_opens_a_side_chat_that_quotes_it_and_sends_nothing() {
    let (mut rt, rx) = parent();
    let passage = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref() == Some("The answer of Live."))
        .unwrap()
        .rect;
    let [x, y, _, h] = passage;
    rt.pointer_down(x + 1., y + h / 2.);
    rt.frame(0.016);
    rt.pointer_move(x + 300., y + h / 2.);
    rt.frame(0.016);
    assert!(rt.find("ask-in-side-chat").is_none(), "still selecting");
    rt.pointer_up(x + 300., y + h / 2.);
    rt.frame(0.1);
    rt.click("ask-in-side-chat");
    rt.frame(0.3);
    let start = command(&sent(&rx), "threads.sideChat");
    assert_eq!(start["params"]["input"]["text"], Value::Null);
    let stream = started(&mut rt, &rx, &start, "thread:side");
    deliver(
        &mut rt,
        &stream,
        snapshot("thread:side", "Side chat", json!([]), json!([])),
    );
    rt.frame(0.5);
    assert!(rt.find("ask-in-side-chat").is_none());
    assert!(rt.find("side/composer-reply-bar").is_some());
    assert_eq!(focused(&rt).as_deref(), Some("composer-thread:side"));
    assert!(
        sent(&rx)
            .iter()
            .all(|frame| frame["params"]["id"] != "threads.send")
    );
}

#[test]
fn a_side_chat_out_of_sight_stops_following_its_thread_and_comes_back() {
    let (mut rt, rx) = parent();
    let stream = open_from_panel(&mut rt, &rx, "thread:side");
    deliver(&mut rt, &stream, answered("thread:side", "Side"));
    rt.frame(0.3);
    sent(&rx);
    rt.click("right-panel");
    rt.frame(1.);
    rt.frame(0.1);
    assert!(
        sent(&rx)
            .iter()
            .any(|frame| frame["method"] == "@effect/rpc/Interrupt"
                && frame["params"]["requestId"] == stream),
        "still following {stream}"
    );
    rt.click("right-panel");
    rt.frame(0.5);
    let again = command(&sent(&rx), "threads.thread");
    assert_eq!(again["params"]["input"]["threadId"], "thread:side");
    assert!(
        shows(&rt, "The answer of Side."),
        "kept while it catches up"
    );
}

#[test]
fn a_command_that_starts_with_btw_reaches_a_side_chats_agent_as_typed() {
    let (mut rt, rx) = parent();
    open_from_panel(&mut rt, &rx, "thread:side");
    rt.click("composer-thread:side");
    rt.paste("/btw which port?");
    press(&mut rt, rune::Key::Enter);
    let send = awaited(&rx, "threads.send");
    assert_eq!(send["params"]["input"]["threadId"], "thread:side");
    assert_eq!(send["params"]["input"]["text"], "/btw which port?");
}

#[test]
fn the_side_chats_model_shortcut_reaches_the_conversation_the_caret_is_in() {
    let (mut rt, rx) = parent();
    open_from_panel(&mut rt, &rx, "thread:side");
    let toggle = |rt: &mut Runtime<Window>| {
        rt.update(|window, tx| {
            assert!(window.run_command("modelPicker.toggle", Reach::Screen, tx));
        });
        rt.frame(0.3);
    };
    toggle(&mut rt);
    assert!(rt.find("side/model-query").is_some());
    toggle(&mut rt);
    assert!(rt.find("side/model-query").is_none() && rt.find("model-query").is_none());
}

/// A window that keeps its session in `file`, as the installed app does.
pub(super) fn kept_in(file: &Path) -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_runtime();
    rt.update(|window, _| {
        window
            .restore_session(crate::persistent::Session::open(file))
            .unwrap();
    });
    let stream = connect(&mut rt, &rx);
    sidebar_change(&mut rt, row(json!([])));
    deliver(&mut rt, &stream, answered("t", "Live"));
    rt.frame(0.5);
    (rt, rx)
}

#[test]
fn a_message_lost_on_its_way_to_a_side_chat_is_checked_there_after_a_restart() {
    let folder = crate::scratch_path("side-chat-lost-send");
    std::fs::create_dir_all(&folder).unwrap();
    let (mut rt, rx) = kept_in(&folder.join("desktop.json"));
    sent(&rx);
    open_from_panel(&mut rt, &rx, "thread:side");
    rt.click("composer-thread:side");
    rt.paste("Which port?");
    press(&mut rt, rune::Key::Enter);
    let send = awaited(&rx, "threads.send");
    rt.frame(0.3);
    drop(rt);

    let (rt, rx) = kept_in(&folder.join("desktop.json"));
    let check = command(&sent(&rx), "threads.checkSend");
    assert_eq!(
        check["params"]["input"],
        json!({"threadId":"thread:side","messageId":send["params"]["input"]["messageId"]})
    );
    assert!(check["id"].as_str().unwrap().starts_with(SIDE_REQUEST));
    drop(rt);
    std::fs::remove_dir_all(folder).unwrap();
}

#[test]
fn a_file_attached_to_an_unsent_side_chat_message_comes_back_after_a_restart() {
    let folder = crate::scratch_path("side-chat-attachment");
    std::fs::create_dir_all(&folder).unwrap();
    let attachment = json!({"attachment":{"name":"github.svg","id":"upload-svg","type":"file"}});
    let (mut rt, rx) = kept_in(&folder.join("desktop.json"));
    sent(&rx);
    open_from_panel(&mut rt, &rx, "thread:side");
    let (wake, ready) = channel();
    rt.update(|window, _| {
        let side = window.side.view.get().unwrap();
        side.script.set_waker(Arc::new(move || {
            let _ = wake.send(());
        }));
    });
    rt.click("composer-thread:side");
    rt.paste("What is this?");
    rt.click("side/attach");
    rt.frame(0.1);
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/brands/github.svg");
    rt.resolve_file_dialog_files(Some(vec![file.parent().unwrap().into(), file]))
        .unwrap();
    rt.frame(0.1);
    let begin = loop {
        let waiting = sent(&rx);
        if let Some(begin) = waiting
            .iter()
            .find(|frame| frame["params"]["id"] == "threads.attachmentBegin")
        {
            break begin.clone();
        }
        ready
            .recv_timeout(std::time::Duration::from_secs(3))
            .expect("the file worker wakes the side chat");
        rt.frame(0.1);
    };
    reply(&mut rt, &begin, attachment.clone());
    rt.frame(0.3);
    assert!(rt.find("side/attachment-0").is_some());
    drop(rt);

    let (mut rt, rx) = kept_in(&folder.join("desktop.json"));
    let stream = awaited(&rx, "threads.thread")["id"].clone();
    let empty = snapshot("thread:side", "Side chat", json!([]), json!([]));
    deliver(&mut rt, stream.as_str().unwrap(), empty);
    rt.frame(0.3);
    let claim = command(&sent(&rx), "threads.attachmentFinish");
    assert_eq!(claim["params"]["input"]["attachmentId"], "upload-svg");
    assert!(claim["id"].as_str().unwrap().starts_with(SIDE_REQUEST));
    reply(&mut rt, &claim, attachment);
    rt.frame(0.3);
    assert!(rt.find("side/attachment-0").is_some());
    rt.click("composer-thread:side");
    press(&mut rt, rune::Key::Enter);
    let send = awaited(&rx, "threads.send");
    assert_eq!(send["params"]["input"]["threadId"], "thread:side");
    assert_eq!(send["params"]["input"]["text"], "What is this?");
    assert_eq!(
        send["params"]["input"]["attachments"],
        json!(["upload-svg"])
    );
    drop(rt);
    std::fs::remove_dir_all(folder).unwrap();
}

/// Selects the thread's answer and gives where it is.
fn select_answer(rt: &mut Runtime<Window>) -> [f32; 4] {
    let answer = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref() == Some("The answer of Live."))
        .unwrap()
        .rect;
    let [x, y, _, h] = answer;
    rt.pointer_down(x + 1., y + h / 2.);
    rt.frame(0.016);
    rt.pointer_move(x + 300., y + h / 2.);
    rt.frame(0.016);
    rt.pointer_up(x + 300., y + h / 2.);
    rt.frame(0.1);
    answer
}

/// Fails unless what floats under `key` sits right above or below the text at `text`.
fn beside(rt: &Runtime<Window>, key: &str, text: [f32; 4]) {
    let [x, y, _, h] = rect(rt, key);
    let gap = (text[1] - y - h).max(y - text[1] - text[3]);
    assert!(
        (x - text[0]).abs() < 4. && (0. ..12.).contains(&gap),
        "{key} is at {x}, {y}, {gap} away"
    );
}

/// The answer of `parent` as a citation in a message, `rest` after its place in the answer.
fn cited(rest: &str) -> String {
    format!(
        "[Assistant quote](un-citation://v1/local/t/t-a?text=The%20answer%20of%20Live.&start=0&end=19&prefix=&suffix={rest})"
    )
}

#[test]
fn a_cited_passage_waits_in_the_text_at_the_caret_and_opens_again_from_there() {
    let (mut rt, rx) = parent();
    rt.click("composer-t");
    rt.paste("Then ship it.");

    let answer = select_answer(&mut rt);
    beside(&rt, "passage-toolbar", answer);
    rt.click("cite");
    rt.frame(0.1);
    beside(&rt, "citation-editor", answer);
    assert_eq!(focused(&rt).as_deref(), Some("citation-comment-t"));
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.1);
    assert!(rt.find("citation-editor").is_none());
    assert_eq!(rt.state.text_fields["composer-t"].text, "Then ship it.");

    rt.state
        .text_fields
        .get_mut("composer-t")
        .unwrap()
        .set_caret(4);
    select_answer(&mut rt);
    rt.click("cite");
    rt.frame(0.1);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    rt.frame(0.1);
    assert!(rt.find("citation-editor").is_none());
    assert_eq!(focused(&rt).as_deref(), Some("composer-t"));
    let text = |rt: &Runtime<Window>| {
        let text = &rt.state.text_fields["composer-t"].text;
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    };
    assert_eq!(text(&rt), "Then The answer of Live. ship it.");

    let token = rect(&rt, "composer-t-citation-0");
    let pencil = rect(&rt, "composer-t-citation-0-edit");
    assert!(pencil[0] > token[0] && pencil[0] + pencil[2] <= token[0] + token[2] + 1.);
    for at in [token[0] + 4., pencil[0] + pencil[2] / 2.] {
        rt.pointer_down(at, token[1] + token[3] / 2.);
        rt.pointer_up(at, token[1] + token[3] / 2.);
        rt.frame(0.1);
        beside(&rt, "citation-editor", token);
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.1);
    }
    rt.pointer_down(token[0] + 4., token[1] + token[3] / 2.);
    rt.pointer_up(token[0] + 4., token[1] + token[3] / 2.);
    rt.frame(0.1);
    rt.paste("Why this one?");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    rt.frame(0.1);
    assert_eq!(text(&rt), "Then Why this one? ship it.");
    assert!(
        sent(&rx)
            .iter()
            .all(|frame| frame["params"]["id"] != "threads.send"),
        "saving sends nothing"
    );

    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    assert_eq!(
        command(&sent(&rx), "threads.send")["params"]["input"]["text"],
        format!("Then {} ship it.", cited("&comment=Why%20this%20one%3F"))
    );
}

#[test]
fn sending_from_the_citation_takes_what_the_composer_holds_along() {
    for (typed, send) in [
        (
            "",
            (|rt| rt.click("citation-send")) as fn(&mut Runtime<Window>),
        ),
        ("See", |rt| {
            super::projects::press_primary(rt, rune::Key::Enter)
        }),
    ] {
        let (mut rt, rx) = parent();
        rt.click("composer-t");
        rt.paste(typed);
        select_answer(&mut rt);
        rt.click("cite");
        rt.frame(0.1);
        send(&mut rt);
        rt.frame(0.1);
        rt.frame(0.3);
        let text = command(&sent(&rx), "threads.send")["params"]["input"]["text"].clone();
        assert_eq!(
            text.as_str().unwrap().trim(),
            [typed, &cited("")].join(" ").trim()
        );
        assert_eq!(rt.state.text_fields["composer-t"].text, "");
    }
}

#[test]
fn a_sent_citation_shows_the_passage_in_its_context_over_the_words_beside_it() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    sidebar_change(&mut rt, row(json!([])));
    let passage = "The answer of Live, which goes on for longer than one line of the bubble has room for.";
    let text = format!(
        "Before\n\n{} After",
        cited("%20It%20holds%20for%20as%20long&comment=Why%3F")
            .replace("prefix=", "prefix=So%20")
            .replace("The%20answer%20of%20Live.", &passage.replace(' ', "%20"))
    );
    let runs =
        json!([{"id":"r","ordinal":1,"status":"completed","startedAt":START,"completedAt":START}]);
    let items = json!([
        message("q", "user_message", "r", &text),
        message("a", "assistant_message", "r", "Done.")
    ]);
    deliver(&mut rt, &stream, snapshot("t", "Live", runs, items));
    rt.frame(0.5);
    let card = format!("…So {passage} It holds for as long…");
    let shown = |text: &str| {
        let elements = rt.elements();
        let found = elements.iter().find(|e| e.text.as_deref() == Some(text));
        found.unwrap_or_else(|| panic!("{text} is missing")).rect
    };
    let order @ [_, [x, _, w, h], ..] = [
        shown("Before"),
        shown(&card),
        shown("Why?"),
        shown("After"),
    ];
    assert!(order.is_sorted_by(|a, b| a[1] < b[1]), "{order:?}");
    let [left, _, width, _] = rect(&rt, "user-bubble-q");
    assert!(x > left && x + w < left + width && h == 40., "{order:?}");
}
