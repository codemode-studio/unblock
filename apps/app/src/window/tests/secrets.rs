use super::{panel::next_call, *};

const KEY: &str = "sk_test_51Nx8QeR2pT0yVh3uAbC";

/// A thread at work, and the stream its conversation follows it on.
fn working(items: Value) -> (Runtime<Window>, Receiver<Value>, String) {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},
            "runs":[{"id":"r","status":"running"}],"visibleTurnItems":items}}),
    );
    rt.frame(0.3);
    (rt, rx, stream)
}

fn request(status: &str, answered: &str) -> Value {
    json!({"id":"ask","runId":"r","type":"secret_request","status":status,"secretStatus":answered,
        "label":"STRIPE_SECRET_KEY","reason":"To place a test order.",
        "url":"https://dashboard.stripe.com/apikeys"})
}

#[test]
fn an_agents_request_for_a_secret_is_answered_beside_the_message_being_written() {
    let (mut rt, rx, stream) = working(json!([{"item": request("waiting", "pending")}]));
    assert!(shows(&rt, "STRIPE_SECRET_KEY"));
    rt.click("composer-t");
    rt.paste("My draft");
    rt.click("secret-field");
    rt.paste(KEY);
    rt.frame(0.1);
    assert!(!shows(&rt, KEY));
    rt.click("secret-save");
    let answer = next_call(&rx, "threads.answerSecret");
    assert_eq!(
        answer["params"]["input"],
        json!({"threadId":"t","requestId":"ask","value":KEY})
    );
    rt.frame(0.3);
    assert!(rt.find("secret-field").is_none());
    reply(&mut rt, &answer, json!({"status":"saved"}));
    rt.frame(0.3);
    assert!(rt.find("secret-field").is_none());
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"turn-item.updated","payload":request("completed", "saved")}}),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "STRIPE_SECRET_KEY"));
    assert_eq!(rt.state.text_fields["composer-t"].text, "My draft");
}

#[test]
fn a_pasted_key_goes_in_a_file_and_only_its_name_in_the_message() {
    let (mut rt, rx, _stream) = working(json!([]));
    rt.click("composer-t");
    rt.frame(0.1);
    rt.paste(KEY);
    rt.frame(0.1);
    let keep = next_call(&rx, "threads.keepSecret");
    assert_eq!(
        keep["params"]["input"],
        json!({"name":"STRIPE_SECRET_KEY","value":KEY})
    );
    reply(
        &mut rt,
        &keep,
        json!({"file":"/kept/a b/STRIPE_SECRET_KEY"}),
    );
    rt.frame(0.3);
    rt.frame(0.3);
    assert_eq!(
        crate::citation::message(&rt.state.text_fields["composer-t"]).trim(),
        "[STRIPE_SECRET_KEY](un-secret://v1/%2Fkept%2Fa%20b%2FSTRIPE_SECRET_KEY)"
    );
    rt.click("secret-as-text");
    rt.frame(0.3);
    rt.frame(0.3);
    assert_eq!(rt.state.text_fields["composer-t"].text.trim(), KEY);
}

#[test]
fn a_key_pasted_before_it_can_be_kept_is_refused() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    rt.frame(0.3);
    rt.click("composer-t");
    rt.frame(0.1);
    rt.paste(KEY);
    rt.frame(0.3);
    assert!(
        rx.try_iter()
            .all(|call| call["params"]["id"] != "threads.keepSecret")
    );
    let typed = rt.state.text_fields.get("composer-t");
    assert!(typed.is_none_or(|edit| edit.text.is_empty()));
    assert!(shows(&rt, "The key wasn’t pasted"));
}

const LINK: &str = "[STRIPE_SECRET_KEY](un-secret://v1/%2Fkept%2FSTRIPE_SECRET_KEY)";

/// A thread whose person pastes a key after `text`, and the call that puts it in a file.
fn pasting(text: &str) -> (Runtime<Window>, Receiver<Value>, Value) {
    let (mut rt, rx, _stream) = working(json!([]));
    rt.click("composer-t");
    rt.paste(text);
    let keep = paste_key(&mut rt, &rx);
    (rt, rx, keep)
}

fn paste_key(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> Value {
    rt.paste(KEY);
    rt.frame(0.1);
    next_call(rx, "threads.keepSecret")
}

fn keep_it(rt: &mut Runtime<Window>, keep: &Value) {
    reply(rt, keep, json!({"file":"/kept/STRIPE_SECRET_KEY"}));
}

fn refuse(rt: &mut Runtime<Window>, keep: &Value) {
    receive(
        rt,
        Data::from_json(
            &json!({"id":keep["id"],"error":{"data":[{"_tag":"Fail","error":{
                "_tag":"CommandFailed","reason":"The disk is full."
            }}]}}),
        ),
    );
}

/// The texts sent since the last look, none of which may hold the key.
fn sent(rx: &Receiver<Value>) -> Vec<String> {
    let texts: Vec<_> = rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "threads.send")
        .map(|call| {
            call["params"]["input"]["text"]
                .as_str()
                .unwrap()
                .trim()
                .to_owned()
        })
        .collect();
    assert!(texts.iter().all(|text| !text.contains(KEY)), "{texts:?}");
    texts
}

fn written(rt: &Runtime<Window>, field: &str) -> String {
    rt.state
        .text_fields
        .get(field)
        .map_or_else(String::new, |edit| {
            crate::citation::message(edit).trim().to_owned()
        })
}

fn open_other(rt: &mut Runtime<Window>) {
    sidebar_change(
        rt,
        json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p","title":"Other",
          "section":"active","orderKey":"b","modelSelection":{"instanceId":"agent","model":"demo"},
          "updatedAt":"2026-12-15T10:10:00Z"}}),
    );
    rt.click("other");
    rt.frame(0.3);
}

#[test]
fn a_message_sent_before_its_key_is_kept_waits_and_names_it_where_it_was_pasted() {
    let (mut rt, rx, keep) = pasting("Use for the order");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    assert!(sent(&rx).is_empty(), "sent without its key");
    assert!(written(&rt, "composer-t").is_empty() && shows(&rt, "1 queued"));
    open_other(&mut rt);
    keep_it(&mut rt, &keep);
    assert_eq!(sent(&rx), [format!("Use for the order {LINK}")]);
    assert!(written(&rt, "composer-t").is_empty() && written(&rt, "composer-other").is_empty());
}

#[test]
fn an_edit_of_a_queued_message_takes_its_key_and_waits_for_it() {
    let (mut rt, rx, _stream) = queue::open_thread(1);
    rt.click("queue-edit-r2");
    rt.frame(0.1);
    rt.paste(" with");
    let keep = paste_key(&mut rt, &rx);
    press(&mut rt, rune::Key::Enter);
    assert!(rx.try_recv().is_err(), "saved without its key");
    keep_it(&mut rt, &keep);
    rt.frame(0.1);
    press(&mut rt, rune::Key::Enter);
    let edit = next_call(&rx, "threads.editQueued");
    assert_eq!(
        edit["params"]["input"]["text"],
        format!("Queued 2 with {LINK}")
    );
    assert!(written(&rt, "composer-t").is_empty());
}

#[test]
fn a_key_alone_can_be_sent_before_it_is_kept() {
    let (mut rt, rx, keep) = pasting("");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    keep_it(&mut rt, &keep);
    assert_eq!(sent(&rx), [LINK]);
}

#[test]
fn a_message_whose_key_could_not_be_kept_comes_back_unsent() {
    let (mut rt, rx, keep) = pasting("Use this");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    refuse(&mut rt, &keep);
    assert!(sent(&rx).is_empty());
    assert_eq!(written(&rt, "composer-t"), "Use this");
    assert!(shows(&rt, "The disk is full"));

    rt.click("composer-t");
    paste_key(&mut rt, &rx);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    offline(&mut rt);
    assert!(sent(&rx).is_empty());
    assert_eq!(written(&rt, "composer-t"), "Use this");
}

/// A new thread sent with a key pasted after "Use", and the call that puts the key in a file.
fn starting() -> (Runtime<Window>, Receiver<Value>, Value) {
    let (mut rt, rx) = live_header();
    drafts::write_draft(&mut rt, &rx, "Use");
    let keep = paste_key(&mut rt, &rx);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    (rt, rx, keep)
}

fn started(rx: &Receiver<Value>) -> Option<Value> {
    rx.try_iter()
        .find(|call| call["params"]["id"] == "threads.create")
}

#[test]
fn a_new_thread_starts_once_the_key_in_its_first_message_is_kept() {
    let (mut rt, rx, keep) = starting();
    assert!(started(&rx).is_none(), "started without its key");
    keep_it(&mut rt, &keep);
    let create = started(&rx).expect("threads.create");
    reply(&mut rt, &create, json!({"threadId":"made"}));
    assert_eq!(sent(&rx), [format!("Use {LINK}")]);
}

#[test]
fn a_new_thread_whose_key_could_not_be_kept_stays_a_draft() {
    let (mut rt, rx, keep) = starting();
    refuse(&mut rt, &keep);
    rt.frame(0.1);
    assert!(started(&rx).is_none(), "started without its key");
    assert_eq!(drafts::composer(&rt).trim(), "Use");
    assert!(shows(&rt, "The disk is full"));

    press(&mut rt, rune::Key::Enter);
    let create = started(&rx).expect("threads.create");
    reply(&mut rt, &create, json!({"threadId":"made"}));
    assert_eq!(sent(&rx), ["Use"]);
}

#[test]
fn a_key_kept_while_another_thread_is_open_waits_in_its_own_draft() {
    let (mut rt, _rx, keep) = pasting("Use");
    open_other(&mut rt);
    keep_it(&mut rt, &keep);
    rt.click("t");
    rt.frame(0.3);
    rt.frame(0.3);
    assert_eq!(written(&rt, "composer-t"), format!("Use {LINK}"));
    assert!(written(&rt, "composer-other").is_empty());
}

#[test]
fn a_key_for_a_linked_thread_is_kept_on_its_machine_before_the_message_goes() {
    let (mut rt, rx) = live_runtime();
    connect(&mut rt, &rx);
    sidebar_change(
        &mut rt,
        json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p","title":"Other",
          "machine":"laptop","section":"active","orderKey":"b",
          "modelSelection":{"instanceId":"agent","model":"demo"},"updatedAt":"2026-12-15T10:10:00Z"}}),
    );
    rt.click("other");
    rt.frame(0.3);
    let watch = next_call(&rx, "machines.watch");
    deliver(
        &mut rt,
        watch["id"].as_str().unwrap(),
        json!({"item":{"kind":"snapshot","projection":{"thread":{"id":"other"},"runs":[],"visibleTurnItems":[]}}}),
    );
    rt.click("composer-other");
    rt.paste("Use");
    rt.paste(KEY);
    rt.frame(0.1);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    let asked: Vec<_> = rx.try_iter().collect();
    let on_laptop = |calls: &[Value], command: &str| {
        calls
            .iter()
            .find(|call| {
                call["params"]["input"]["machine"] == "laptop"
                    && call["params"]["input"]["command"] == command
            })
            .cloned()
    };
    assert!(on_laptop(&asked, "threads.send").is_none(), "sent early");
    let keep = on_laptop(&asked, "threads.keepSecret").expect("kept where the thread runs");
    reply(
        &mut rt,
        &keep,
        json!({"machine":"laptop","output":{"file":"/kept/STRIPE_SECRET_KEY"}}),
    );
    let send = on_laptop(&rx.try_iter().collect::<Vec<_>>(), "threads.send").expect("sent");
    let text = send["params"]["input"]["input"]["text"].as_str().unwrap();
    assert_eq!(text.trim(), format!("Use {LINK}"));
}

#[test]
fn a_side_chat_asked_before_its_key_is_kept_opens_with_it() {
    let (mut rt, rx, keep) = pasting("/btw Try");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    assert!(sent(&rx).is_empty() && rt.find("side-chat-composer").is_none());
    keep_it(&mut rt, &keep);
    rt.frame(0.3);
    let asked = next_call(&rx, "threads.sideChat");
    let text = asked["params"]["input"]["text"].as_str().unwrap();
    assert_eq!(text.trim(), format!("Try {LINK}"));
}
