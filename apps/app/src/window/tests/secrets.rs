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
