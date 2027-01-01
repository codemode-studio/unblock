use super::{
    linked::{linked_with_bots, there},
    panel::next_call,
    *,
};

pub(super) const KEY: &str = "ed25519:studio";
pub(super) const RADAR: &str = "studio/bot-radar";

pub(super) fn bot(id: &str, name: &str) -> Value {
    json!({"id": id, "name": name, "avatar": {"color": "cyan"}, "accessMode": "auto",
        "instructions": "Watch CI.", "threadId": format!("t-{id}"), "createdAt": 1,
        "modelSelection": {"instanceId": "scripted", "model": "scripted-model"}})
}

pub(super) struct Desk {
    pub(super) rt: Runtime<Window>,
    pub(super) rx: Receiver<Value>,
    /// The stream of the bots on `studio`.
    bots: String,
    /// The stream of the machines this one links to.
    linked: String,
}

impl Desk {
    /// A window linked to `studio` that no machine has told its bots yet.
    pub(super) fn launched() -> Self {
        let project = json!({"id": "p", "title": "Project", "workspaceRoot": "/repo"});
        let (mut rt, rx, _, [bots, links, linked]) = linked_with_bots(project);
        let studio = json!({"name": "studio", "machine": KEY, "level": "full-access"});
        reply(&mut rt, &links, json!({"links": [studio]}));
        Desk::on(rt, rx, &bots, &linked)
    }

    /// Radar here, Radar and Courier on `studio`.
    pub(super) fn open() -> Self {
        let mut desk = Desk::launched();
        deliver(
            &mut desk.rt,
            BOTS_STREAM,
            json!({"_tag": "Snapshot", "documents": [bot("bot-radar", "Radar")]}),
        );
        desk.studio(json!({"_tag": "Snapshot",
            "documents": [bot("bot-radar", "Radar"), bot("bot-courier", "Courier")]}));
        desk
    }

    fn on(rt: Runtime<Window>, rx: Receiver<Value>, bots: &Value, linked: &Value) -> Self {
        let [bots, linked] = [bots, linked].map(|call| call["id"].as_str().unwrap().to_owned());
        Desk {
            rt,
            rx,
            bots,
            linked,
        }
    }

    pub(super) fn unlink(&mut self) {
        let linked = self.linked.clone();
        deliver(&mut self.rt, &linked, json!({"links": []}));
        let links = panel::next_call(&self.rx, "machines.links");
        reply(&mut self.rt, &links, json!({"links": []}));
        self.rt.frame(0.5);
    }

    pub(super) fn studio(&mut self, item: Value) {
        let bots = self.bots.clone();
        deliver(&mut self.rt, &bots, json!({"item": item}));
        self.rt.frame(0.5);
    }

    pub(super) fn away(&mut self) {
        let bots = self.bots.clone();
        deliver(
            &mut self.rt,
            &bots,
            json!({"away": "The connection ended."}),
        );
        self.rt.frame(0.5);
    }

    /// Opens Radar on `studio`, returning what that asked for.
    pub(super) fn radar(&mut self) -> Vec<Value> {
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

pub(super) fn asked<'a>(calls: &'a [Value], id: &str) -> &'a Value {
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
    assert!(shows(&desk.rt, "Copying from Studio…"));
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
    let (mut rt, rx, _, [bots, _, linked]) = linked_with_bots(project);
    rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
    restore_sidebar(&mut rt);
    let mut desk = Desk::on(rt, rx, &bots, &linked);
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

    desk.rt.key(rune::Key::Escape.into());
    desk.rt.frame(0.3);
    let _ = desk.radar();
    let lives_on = element(&desk.rt, "bot-inspector-home").path;
    desk.studio(json!({"_tag": "Snapshot", "documents": [bot("bot-radar", "Radar")]}));
    assert!(desk.rt.find("bot-memory").is_some());
    assert_eq!(
        element(&desk.rt, "bot-inspector-home").path,
        lives_on,
        "the panel's sections stay themselves when the machine is back"
    );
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
    desk.rt.click("bot-create-threads");
    desk.rt.frame(0.3);
    desk.rt.click("bot-create-threads-home");
    desk.rt.frame(0.3);
    desk.rt.click("bot-create-submit");
    let create = there(&desk.rx, "bots.create");
    assert_eq!(create["params"]["input"]["machine"], "studio");
    assert_eq!(
        create["params"]["input"]["input"]["modelSelection"],
        json!({"instanceId": "claude", "model": "opus"})
    );
    assert_eq!(create["params"]["input"]["input"]["threadsOn"], "home");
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
    desk.rt.frame(0.3);
    assert!(shows(&desk.rt, "This starts compute charges."));
    desk.rt.click("machine-start-dialog-cancel");
    desk.rt.frame(0.3);
    assert!(desk.rx.try_iter().all(|call| call["params"]["id"] != "ssh.cloud"));
    desk.rt.click("machine-start");
    desk.rt.frame(0.3);
    desk.rt.click("machine-start-dialog-confirm");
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

#[test]
fn the_chat_of_a_bot_elsewhere_opens_as_the_bot_from_an_alert() {
    let sink = Rc::new(crate::notifications::RecordingSink::default());
    let mut desk = Desk::launched();
    desk.rt.state.notifications = sink.clone();
    sink.push_click("t-bot-radar");
    desk.rt.frame(0.3);
    assert!(
        desk.rt.find("composer-t-bot-radar").is_some(),
        "nothing says yet that it is a bot's"
    );
    desk.studio(json!({"_tag": "Snapshot", "documents": [bot("bot-radar", "Radar")]}));
    assert!(desk.rt.find(&format!("composer-{RADAR}")).is_some());
    assert!(desk.rt.find("composer-t-bot-radar").is_none());

    desk.rt.click("Inbox");
    desk.rt.frame(0.3);
    assert!(desk.rt.find(&format!("composer-{RADAR}")).is_none());
    sink.push_click("t-bot-radar");
    desk.rt.frame(0.3);
    assert!(desk.rt.find(&format!("composer-{RADAR}")).is_some());
    assert!(desk.rt.find("composer-t-bot-radar").is_none());
}

/// The stream of settings that the shell of `Desk::launched` follows.
const SETTINGS_STREAM: &str = "pages:2";
const SCOUT: &str = "bot-scout";
const COURIER: &str = "studio/bot-courier";

/// Scout here, Courier and Radar on `studio`, in no order anyone chose.
fn three_bots() -> Desk {
    let mut desk = Desk::launched();
    deliver(
        &mut desk.rt,
        SETTINGS_STREAM,
        json!({"_tag": "Snapshot", "settings": [{"id": "bots.order", "value": []}]}),
    );
    deliver(
        &mut desk.rt,
        BOTS_STREAM,
        json!({"_tag": "Snapshot", "documents": [bot(SCOUT, "Scout")]}),
    );
    desk.studio(json!({"_tag": "Snapshot",
        "documents": [bot("bot-radar", "Radar"), bot("bot-courier", "Courier")]}));
    let _ = desk.rx.try_iter().count();
    desk
}

fn listed(desk: &Desk) -> [&'static str; 3] {
    let mut bots = [SCOUT, COURIER, RADAR];
    bots.sort_by(|a, b| rect(&desk.rt, a)[1].total_cmp(&rect(&desk.rt, b)[1]));
    bots
}

fn reordered(desk: &Desk) -> Option<Value> {
    desk.rx
        .try_iter()
        .find(|call| call["params"]["id"] == "bots.reorder")
}

#[test]
fn bots_go_where_they_are_dragged_whichever_machine_they_live_on() {
    let mut desk = three_bots();
    assert_eq!(listed(&desk), [SCOUT, COURIER, RADAR]);
    let top = |desk: &Desk, id: &str| rect(&desk.rt, id)[1];
    let (first, last) = (top(&desk, SCOUT), top(&desk, RADAR));

    let [x, y] = queue::drag_by(&mut desk.rt, RADAR, first - last - 200.);
    assert!((top(&desk, RADAR) - first).abs() < 2., "it stays in the list");
    assert!(top(&desk, SCOUT) > first + 20., "the others make room");
    desk.rt.pointer_up(x, y);
    desk.rt.frame(0.5);
    let call = reordered(&desk).expect("dropping saves the order");
    assert_eq!(
        call["params"]["input"],
        json!({"ids": ["bot-radar", SCOUT, "bot-courier"]})
    );
    assert_eq!(listed(&desk), [RADAR, SCOUT, COURIER]);
    assert!(
        desk.rt.find("composer-studio/bot-radar").is_none(),
        "a drag opens nothing"
    );
    receive(
        &mut desk.rt,
        Data::from_json(&json!({"id": call["id"], "error": {"message": "Refused"}})),
    );
    desk.rt.frame(0.5);
    assert_eq!(listed(&desk), [SCOUT, COURIER, RADAR]);
    assert!(shows(&desk.rt, "Couldn’t reorder bots"));

    let step = top(&desk, COURIER) - first;
    let [x, y] = queue::drag_by(&mut desk.rt, SCOUT, step);
    desk.rt.pointer_up(x, y);
    desk.rt.frame(0.5);
    let call = reordered(&desk).expect("dropping saves the order");
    let order = json!(["bot-courier", SCOUT, "bot-radar"]);
    assert_eq!(call["params"]["input"], json!({"ids": order}));
    reply(&mut desk.rt, &call, json!({"order": order}));
    assert_eq!(listed(&desk), [COURIER, SCOUT, RADAR]);

    let order = json!(["bot-radar", "bot-courier", SCOUT]);
    deliver(
        &mut desk.rt,
        SETTINGS_STREAM,
        json!({"_tag": "Changed", "setting": {"id": "bots.order", "value": order}}),
    );
    desk.rt.frame(0.5);
    assert_eq!(
        listed(&desk),
        [RADAR, COURIER, SCOUT],
        "an order from another computer shows at once"
    );

    desk.rt.click(COURIER);
    desk.rt.frame(0.3);
    assert!(desk.rt.find("composer-studio/bot-courier").is_some());
    assert!(reordered(&desk).is_none(), "a press moves nothing");
    desk.rt.update(|_, tx| tx.focus(COURIER, false));
    desk.rt.frame(0.1);
    desk.rt.key(rune::KeyEvent {
        key: rune::Key::Down,
        mods: rune::Mods::ALT,
    });
    desk.rt.frame(0.5);
    assert_eq!(listed(&desk), [RADAR, SCOUT, COURIER]);
}
