use super::{
    linked::{linked_with_bots, there},
    panel::next_call,
    *,
};

const KEY: &str = "ed25519:studio";
const RADAR: &str = "studio/bot-radar";

fn bot(id: &str, name: &str) -> Value {
    json!({"id": id, "name": name, "avatar": {"color": "cyan"}, "accessMode": "auto",
        "instructions": "Watch CI.", "threadId": format!("t-{id}"), "createdAt": 1,
        "modelSelection": {"instanceId": "scripted", "model": "scripted-model"}})
}

struct Desk {
    rt: Runtime<Window>,
    rx: Receiver<Value>,
    /// The stream of the bots on `studio`.
    bots: String,
}

impl Desk {
    /// Radar here, Radar and Courier on `studio`.
    fn open() -> Self {
        let project = json!({"id": "p", "title": "Project", "workspaceRoot": "/repo"});
        let (mut rt, rx, _, [bots, links]) = linked_with_bots(project);
        deliver(
            &mut rt,
            BOTS_STREAM,
            json!({"_tag": "Snapshot", "documents": [bot("bot-radar", "Radar")]}),
        );
        let studio = json!({"name": "studio", "machine": KEY, "level": "full-access"});
        reply(&mut rt, &links, json!({"links": [studio]}));
        let mut desk = Desk::on(rt, rx, &bots);
        desk.studio(json!({"_tag": "Snapshot",
            "documents": [bot("bot-radar", "Radar"), bot("bot-courier", "Courier")]}));
        desk
    }

    fn on(rt: Runtime<Window>, rx: Receiver<Value>, bots: &Value) -> Self {
        let bots = bots["id"].as_str().unwrap().to_owned();
        Desk { rt, rx, bots }
    }

    fn studio(&mut self, item: Value) {
        let bots = self.bots.clone();
        deliver(&mut self.rt, &bots, json!({"item": item}));
        self.rt.frame(0.5);
    }

    fn away(&mut self) {
        let bots = self.bots.clone();
        deliver(
            &mut self.rt,
            &bots,
            json!({"away": "The connection ended."}),
        );
        self.rt.frame(0.5);
    }

    /// Opens Radar on `studio`, returning what that asked for.
    fn radar(&mut self) -> Vec<Value> {
        self.rt.click(RADAR);
        self.rt.frame(0.3);
        self.rx.try_iter().collect()
    }

    fn write(&mut self, text: &str) {
        self.rt.click(&format!("composer-{RADAR}"));
        self.rt.paste(text);
        self.rt.frame(0.2);
        self.rt.click("send");
        self.rt.frame(0.1);
    }

    fn row(&self, key: &str) -> String {
        let [_, top, _, height] = rect(&self.rt, key);
        let said =
            self.rt.elements().into_iter().filter(|e| {
                (top..top + height).contains(&e.rect[1]) && e.rect[0] < 280. && !e.exiting
            });
        said.filter_map(|e| e.text.map(|text| text.to_string()))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

fn asked<'a>(calls: &'a [Value], id: &str) -> &'a Value {
    calls
        .iter()
        .find(|call| {
            let input = &call["params"]["input"];
            input["command"] == id || input["stream"] == id || call["params"]["id"] == id
        })
        .unwrap_or_else(|| panic!("no {id} in {calls:?}"))
}

#[test]
fn a_bot_elsewhere_is_read_and_changed_where_it_lives() {
    let mut desk = Desk::open();
    let calls = desk.radar();
    for (id, input) in [
        ("bots.get", json!({"bot": "bot-radar"})),
        ("threads.providers", json!({})),
    ] {
        let call = asked(&calls, id);
        assert_eq!(call["params"]["input"]["machine"], "studio", "{id}");
        assert_eq!(call["params"]["input"]["input"], input);
    }
    let chat = asked(&calls, "threads.thread");
    assert_eq!(chat["params"]["input"]["machine"], "studio");
    assert_eq!(chat["params"]["input"]["input"]["threadId"], "t-bot-radar");

    desk.rt.click("bot-inspector-permissions");
    desk.rt.frame(0.3);
    desk.rt.click("bot-perm-full-access");
    desk.rt.frame(0.1);
    let update = there(&desk.rx, "bots.update");
    assert_eq!(update["params"]["input"]["machine"], "studio");
    assert_eq!(
        update["params"]["input"]["input"],
        json!({"bot": "bot-radar", "accessMode": "full-access"})
    );

    desk.studio(json!({"_tag": "Put", "document": bot("bot-radar", "Lookout")}));
    assert!(desk.row(RADAR).contains("Lookout"));
    assert!(desk.row("bot-radar").contains("Radar"));
    desk.studio(json!({"_tag": "Deleted", "key": "bot-radar"}));
    assert!(desk.rt.find(RADAR).is_none() && desk.rt.find("bot-radar").is_some());
}

#[test]
fn bots_with_one_name_say_which_machine_each_is_on() {
    let mut desk = Desk::open();
    let _ = desk.radar();
    assert!(desk.row(RADAR).contains("Radar (Studio)"));
    assert!(!desk.row("studio/bot-courier").contains("Studio"));
    desk.studio(json!({"_tag": "Put", "document": bot("bot-radar", "Lookout")}));
    assert!(!desk.row(RADAR).contains("Studio"));
}

#[test]
fn a_message_to_a_bot_elsewhere_waits_here_until_its_machine_takes_it() {
    let mut desk = Desk::open();
    let calls = desk.radar();
    let waiting = asked(&calls, "bots.waiting")["id"].as_str().unwrap();
    deliver(
        &mut desk.rt,
        waiting,
        json!({"_tag": "Snapshot", "documents": []}),
    );
    let chat = asked(&calls, "threads.thread")["id"].as_str().unwrap();
    deliver(
        &mut desk.rt,
        chat,
        json!({"item": {"kind": "snapshot", "projection": {"thread": {"id": "t-bot-radar"}, "runs": [], "visibleTurnItems": []}}}),
    );
    desk.away();
    assert!(shows(&desk.rt, "Studio isn’t answering"));

    desk.write("Is the nightly green?");
    let sent = next_call(&desk.rx, "bots.enqueue");
    let input = &sent["params"]["input"];
    let message = input["messageId"].clone();
    assert_eq!(
        input,
        &json!({"machine": "studio", "bot": "bot-radar", "messageId": message, "text": "Is the nightly green?"})
    );
    let mut row = json!({"id": "w1", "machine": KEY, "bot": "bot-radar", "messageId": message,
        "text": "Is the nightly green?", "at": 1, "files": []});
    deliver(
        &mut desk.rt,
        waiting,
        json!({"_tag": "Put", "document": row}),
    );
    reply(&mut desk.rt, &sent, json!({"state": "waiting"}));
    desk.rt.frame(0.3);
    queue::unfold(&mut desk.rt);
    let key = format!("queue-row-{}", message.as_str().unwrap());
    assert!(desk.rt.find(&key).is_some());

    row["held"] = json!("Radar takes no files.");
    deliver(
        &mut desk.rt,
        waiting,
        json!({"_tag": "Put", "document": row}),
    );
    desk.rt.frame(0.3);
    assert!(shows(&desk.rt, "Radar takes no files"));
    desk.rt.click("queue-send-again");
    let again = next_call(&desk.rx, "bots.enqueue");
    assert_eq!(again["params"]["input"]["messageId"], message);
    desk.rt.click("queue-remove");
    let cancel = next_call(&desk.rx, "bots.cancelWaiting");
    assert_eq!(
        cancel["params"]["input"],
        json!({"machine": KEY, "bot": "bot-radar", "messageId": message})
    );
    deliver(
        &mut desk.rt,
        waiting,
        json!({"_tag": "Deleted", "key": "w1"}),
    );
    desk.rt.frame(0.5);
    assert!(desk.rt.find(&key).is_none());
}

#[test]
fn a_file_for_a_bot_elsewhere_is_shown_from_here_until_it_is_sent() {
    let mut desk = Desk::open();
    let calls = desk.radar();
    let chat = asked(&calls, "threads.thread")["id"].as_str().unwrap();
    deliver(
        &mut desk.rt,
        chat,
        json!({"item": {"kind": "snapshot", "projection": {"thread": {"id": "t-bot-radar"}, "runs": [], "visibleTurnItems": []}}}),
    );
    for (index, path) in ["README.md", "assets/brands/github.svg"].iter().enumerate() {
        bots::attach(&mut desk.rt, &desk.rx, &format!("att-{index}"), path);
    }
    desk.rt.click("attachment-preview-0");
    desk.rt.frame(0.3);
    assert!(desk.rt.find("file-preview").is_some());
    let asked: Vec<_> = desk
        .rx
        .try_iter()
        .filter(|call| call["params"]["input"]["machine"] == "studio")
        .collect();
    assert!(asked.is_empty(), "{asked:?}");
}

#[test]
fn a_file_of_a_queued_message_is_shown_from_the_machine_the_bot_is_on() {
    let mut desk = Desk::open();
    let calls = desk.radar();
    let chat = asked(&calls, "threads.thread")["id"].as_str().unwrap();
    let mut thread = queue::running_thread(1);
    thread["projection"]["messages"][1]["attachments"] = json!([{"type": "file", "id": "log",
        "name": "log.txt", "mimeType": "text/plain", "sizeBytes": 9}]);
    deliver(&mut desk.rt, chat, json!({"item": thread}));
    desk.rt.frame(0.3);
    queue::unfold(&mut desk.rt);
    reply(
        &mut desk.rt,
        &there(&desk.rx, "threads.media"),
        json!({"machine": KEY, "output": {"hasMore": false, "media": [], "queued": [{"name": "log.txt",
            "kind": "file", "path": "/there/log.txt", "attachmentId": "log", "sizeBytes": 9, "modifiedAt": 1}]}}),
    );
    desk.rt.frame(0.1);
    desk.rt.click("queue-edit-r2");
    desk.rt.frame(0.2);
    desk.rt.click("attachment-preview-0");
    desk.rt.frame(0.3);
    assert!(shows(&desk.rt, "Copying from studio…"));
}

#[test]
fn a_message_that_was_kept_before_its_reply_was_lost_is_not_sent_again() {
    let mut desk = Desk::open();
    let _ = desk.radar();
    desk.write("Is the nightly green?");
    let message = next_call(&desk.rx, "bots.enqueue")["params"]["input"]["messageId"].clone();
    offline(&mut desk.rt);
    let sidebar = json!({"kind": "snapshot", "rows": [], "projects": [], "olderSettled": []});
    receive(&mut desk.rt, chunk("1", sidebar));
    desk.rt.frame(0.3);
    let calls: Vec<_> = desk.rx.try_iter().collect();
    let kept = json!({"id": "w1", "machine": KEY, "bot": "bot-radar", "messageId": message,
        "text": "Is the nightly green?", "at": 1, "files": []});
    deliver(
        &mut desk.rt,
        asked(&calls, "bots.waiting")["id"].as_str().unwrap(),
        json!({"_tag": "Snapshot", "documents": [kept]}),
    );
    desk.rt.frame(0.3);
    queue::unfold(&mut desk.rt);
    let key = format!("queue-row-{}", message.as_str().unwrap());
    assert!(desk.rt.find(&key).is_some() && desk.rt.find("send-warning").is_none());
    let later: Vec<_> = desk.rx.try_iter().collect();
    assert!(
        calls
            .iter()
            .chain(&later)
            .all(|call| call["params"]["id"] != "bots.enqueue")
    );
}

#[test]
fn a_bot_on_a_machine_that_is_off_stays_listed_after_a_relaunch() {
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("linked-bots"),
        space: "test".into(),
        socket: "unused".into(),
    };
    std::fs::create_dir_all(workspace.home.join("spaces/test")).unwrap();
    let mut desk = Desk::open();
    desk.rt
        .update(|s, _| s.restore_session(workspace.session()).unwrap());
    desk.away();
    assert!(desk.row(RADAR).contains("Away"));
    let _ = desk.radar();
    drop(desk);

    let project = json!({"id": "p", "title": "Project", "workspaceRoot": "/repo"});
    let (mut rt, rx, _, [bots, _]) = linked_with_bots(project);
    rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
    restore_sidebar(&mut rt);
    let mut desk = Desk::on(rt, rx, &bots);
    desk.away();
    assert!(desk.row(RADAR).contains("Away"));
    let calls = desk.radar();
    assert!(desk.rt.find("composer-studio/bot-radar").is_some());
    assert!(
        calls
            .iter()
            .all(|call| call["params"]["input"]["command"] != "bots.get"),
        "what only its machine knows waits until it is back"
    );
    projects_are_listed_here(&mut desk);
    drop(desk);
    std::fs::remove_dir_all(&workspace.home).unwrap();
}

fn projects_are_listed_here(desk: &mut Desk) {
    let _ = desk.rx.try_iter().count();
    desk.rt.click("new-thread");
    desk.rt.frame(0.5);
    desk.rt.click("draft-project");
    desk.rt.frame(0.5);
    let calls: Vec<_> = desk.rx.try_iter().collect();
    let list = json!({"id": "projects.list", "input": {}});
    assert_eq!(asked(&calls, "projects.list")["params"], list);
}

#[test]
fn projects_are_listed_here_while_a_bot_elsewhere_has_no_chat() {
    let mut desk = Desk::open();
    let mut without_a_chat = bot("bot-courier", "Courier");
    without_a_chat["threadId"] = Value::Null;
    desk.studio(json!({"_tag": "Snapshot", "documents": [without_a_chat]}));
    projects_are_listed_here(&mut desk);
}

#[test]
fn a_new_bot_is_made_on_the_machine_picked_for_it() {
    let mut desk = Desk::open();
    desk.rt.click("bot-new");
    desk.rt.frame(0.4);
    let _ = desk.rx.try_iter().count();
    desk.rt.click("bot-create-home");
    desk.rt.frame(0.3);
    desk.rt.click("bot-create-home-studio");
    desk.rt.frame(0.3);
    reply(
        &mut desk.rt,
        &there(&desk.rx, "threads.providers"),
        json!({"machine": KEY, "output": [{"id": "claude", "displayName": "Claude", "installed": true,
            "models": [{"slug": "opus", "name": "Opus"}]}]}),
    );
    desk.rt.frame(0.3);
    desk.rt.click("bot-create-name");
    desk.rt.paste("Shipwright");
    desk.rt.frame(0.1);
    desk.rt.click("bot-create-submit");
    let create = there(&desk.rx, "bots.create");
    assert_eq!(create["params"]["input"]["machine"], "studio");
    assert_eq!(
        create["params"]["input"]["input"]["modelSelection"],
        json!({"instanceId": "claude", "model": "opus"})
    );
    reply(
        &mut desk.rt,
        &create,
        json!({"machine": KEY, "output": {"bot": bot("bot-ship", "Shipwright")}}),
    );
    desk.rt.frame(0.5);
    assert!(desk.rt.find("composer-studio/bot-ship").is_some());
}

#[test]
fn a_stopped_cloud_machine_starts_from_the_bot_that_lives_on_it() {
    let mut desk = Desk::open();
    desk.away();
    let calls = desk.radar();
    let hosts = asked(&calls, "ssh.hosts")["id"].as_str().unwrap();
    assert!(desk.rt.find("machine-start").is_none());
    let host = json!({"host": "un-studio.example", "name": "studio", "provider": "fake"});
    deliver(
        &mut desk.rt,
        hosts,
        json!({"_tag": "Snapshot", "documents": [host]}),
    );
    desk.rt.frame(0.2);
    let providers = next_call(&desk.rx, "ssh.providers");
    reply(
        &mut desk.rt,
        &providers,
        json!({"providers": [{"id": "fake", "canResume": true}]}),
    );
    let resources = |state: &str| json!({"account": {}, "resources": [{"id": "vm", "host": "un-studio.example", "state": state}]});
    let look = next_call(&desk.rx, "ssh.resources");
    reply(&mut desk.rt, &look, resources("stopped"));
    desk.rt.frame(0.3);
    desk.rt.click("machine-start");
    let resume = next_call(&desk.rx, "ssh.cloud");
    assert_eq!(
        resume["params"]["input"],
        json!({"provider": "fake", "resource": "vm", "action": "resume"})
    );
    desk.rt.frame(0.2);
    assert!(shows(&desk.rt, "Starting…"));
    receive(
        &mut desk.rt,
        Data::from_json(&json!({"id": resume["id"], "error": {"message": "No capacity left."}})),
    );
    desk.rt.frame(0.3);
    assert!(shows(&desk.rt, "No capacity left"));
}
