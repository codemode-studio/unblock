const BOARD: &str = r#"
const ui = require("@rune/ui");
const { run } = require("@unblock/extension");
let taps = 0;
module.exports = {
  render(_view, { title, item, thread }) {
    if (item?.broken) throw new Error("no board today");
    return ui.col({ gap: 8 }, [
      ui.text(title + " in " + (thread?.threadId ?? "a page"), { size: 14, lineHeight: 18, color: "text-strong" }),
      ui.text("Notes " + (item ? item.notes : "none"), { size: 14, lineHeight: 18 }),
      ui.text("Tapped " + taps, { size: 14, lineHeight: 18 }),
      ui.row({ key: "board-clear", role: "button", h: 32, w: 80, onPress() { taps++; run("board.clear", { all: true }); } }, [ui.text("Clear", { size: 13, lineHeight: 16 })]),
      ui.row({ key: "board-stray", role: "button", h: 32, w: 80, onPress: () => run("threads.delete", {}) }, [ui.text("Stray", { size: 13, lineHeight: 16 })]),
    ]);
  },
};
"#;

struct Boards {
    rt: Runtime<Window>,
    rx: Receiver<Value>,
    watch: String,
}

impl Boards {
    fn open(source: &str) -> Self {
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
            .as_str()
            .unwrap()
            .to_owned();
        let mut boards = Self { rt, rx, watch };
        boards.status("active");
        let views = next_page_rpc(&boards.rx, "extensions.views");
        reply(&mut boards.rt, &views, Self::views(source));
        boards.rt.frame(0.3);
        while boards.rx.try_recv().is_ok() {}
        boards
    }

    fn views(source: &str) -> Value {
        json!({"views":[
            {"id":"board.page","extensionId":"board","slot":"page","entry":"views/board.js","title":"Team board","icon":"grid","stream":"board.notes","source":source,"revision":"r1"},
            {"id":"board.panel","extensionId":"board","slot":"panel","title":"Board tab","icon":"grid","source":source}
        ]})
    }

    fn status(&mut self, state: &str) {
        let views = json!(["board.page", "board.panel"]);
        let status = json!({"id":"board","source":"space","path":"/board","generation":1,"state":state,"enabled":state == "active","views":if state == "active" { views } else { json!([]) }});
        receive(
            &mut self.rt,
            Data::from_json(
                &json!({"id":self.watch,"chunk":true,"result":[{"_tag":"Updated","status":status}]}),
            ),
        );
        self.rt.frame(0.3);
    }

    fn shows(&self, text: &str) -> bool {
        shows(&self.rt, text)
    }
}

#[test]
fn an_extension_page_draws_its_stream_acts_through_its_commands_and_leaves_with_it() {
    let mut boards = Boards::open(BOARD);
    boards.rt.click("view:board.page");
    boards.rt.frame(0.3);
    assert_eq!(rect(&boards.rt, "page-extension-view-header")[3], 48.);
    assert!(boards.shows("Team board in a page") && boards.shows("Notes none"));
    let stream = boards.rx.try_recv().expect("follow the page's stream");
    assert_eq!(stream["params"], json!({"id":"board.notes","input":{}}));
    let stream_id = stream["id"].as_str().unwrap().to_owned();
    deliver(&mut boards.rt, &stream_id, json!({"notes":3}));
    boards.rt.frame(0.2);
    assert!(boards.shows("Notes 3"));

    boards.rt.click("board-clear");
    boards.rt.frame(0.2);
    assert!(
        boards.shows("Tapped 1"),
        "the view redraws after its own event"
    );
    let clear = next_page_rpc(&boards.rx, "board.clear");
    assert_eq!(clear["params"]["input"], json!({"all":true}));
    fail_page_rpc(&mut boards.rt, &clear, "The board is locked.");
    boards.rt.frame(0.2);
    assert!(boards.shows("The board is locked."));

    boards.rt.click("board-stray");
    boards.rt.frame(0.2);
    assert!(boards.rx.try_recv().is_err(), "another extension's command");
    assert!(boards.shows("This view can only run commands of its own extension."));

    deliver(&mut boards.rt, &stream_id, json!({"broken":true}));
    boards.rt.frame(0.2);
    assert!(boards.rt.find("extension-view-failed").is_some());
    assert!(boards.rt.elements().iter().any(|e| {
        e.text
            .as_deref()
            .is_some_and(|t| t.contains("no board today") && t.contains("views/board.js:"))
    }));
    assert!(boards.rt.find("t").is_some() && boards.rt.find("spaces").is_some());
    let told = next_page_rpc(&boards.rx, "extensions.reportView");
    assert_eq!(told["params"]["input"]["view"], "board.page");
    let why = told["params"]["input"]["error"].as_str().unwrap();
    assert!(why.contains("no board today") && why.contains("views/board.js:"));
    assert_eq!(told["params"]["input"]["revision"], "r1");
    reply(&mut boards.rt, &told, json!({}));
    for _ in 0..3 {
        deliver(&mut boards.rt, &stream_id, json!({"broken":true}));
        boards.rt.frame(0.1);
    }
    assert!(boards.rx.try_recv().is_err(), "a failure is told once");
    deliver(&mut boards.rt, &stream_id, json!({"notes":4}));
    boards.rt.frame(0.2);
    let told = next_page_rpc(&boards.rx, "extensions.reportView");
    assert_eq!(told["params"]["input"], json!({"view":"board.page","revision":"r1","error":null}));
    reply(&mut boards.rt, &told, json!({}));
    assert!(boards.shows("Notes 4") && boards.rt.find("extension-view-failed").is_none());

    receive(
        &mut boards.rt,
        Data::from_json(&json!({"id":stream_id,"done":true})),
    );
    for _ in 0..3 {
        boards.rt.frame(0.1);
    }
    assert!(
        boards.rx.try_recv().is_err(),
        "a stream that ended is left ended"
    );
    assert!(boards.shows("Notes 4"));
    boards.status("active");
    let views = next_page_rpc(&boards.rx, "extensions.views");
    let stream = boards.rx.try_recv().expect("follow the reloaded extension");
    assert_eq!(stream["params"]["id"], "board.notes");
    reply(&mut boards.rt, &views, Boards::views(BOARD));
    boards.rt.frame(0.2);

    boards.status("disabled");
    assert!(boards.rt.find("page-extension-view").is_none());
    assert!(boards.rt.find("view:board.page").is_none());
    assert!(boards.rt.find("header-t").is_some(), "back to the thread");
    boards.rt.frame(0.2);
    let stop = boards.rx.try_iter().find(|call| {
        call["method"] == "@effect/rpc/Interrupt" && call["params"]["requestId"] == stream["id"]
    });
    assert!(stop.is_some(), "the page's stream ends with it");
}

#[test]
fn an_extension_panel_opens_beside_a_thread_and_closes_in_every_thread_when_its_extension_goes() {
    let mut boards = Boards::open(BOARD);
    boards.rt.click("right-panel");
    boards.rt.frame(0.45);
    boards.rt.click("surface-view:board.panel");
    boards.rt.frame(0.3);
    assert!(boards.rt.find("panel-tab-view:board.panel").is_some());
    assert!(boards.shows("Board tab in t"));
    boards.status("disabled");
    boards.rt.frame(0.45);
    assert!(boards.rt.find("panel-tab-view:board.panel").is_none());
    assert!(
        boards.rt.find("panel-tabs").is_none(),
        "an empty panel closes"
    );
    boards.rt.click("right-panel");
    boards.rt.frame(0.45);
    assert!(boards.rt.find("surface-list").is_some());
    assert!(boards.rt.find("surface-view:board.panel").is_none());
}

#[test]
fn a_view_that_never_parses_or_never_ends_leaves_the_window_working() {
    for source in [
        "module.exports = {",
        "exports.render = () => { for (;;) {} };",
    ] {
        let mut boards = Boards::open(source);
        boards.rt.click("view:board.page");
        boards.rt.frame(0.3);
        assert!(
            boards.rt.find("extension-view-failed").is_some(),
            "{source}"
        );
        boards.rt.click("t");
        boards.rt.frame(0.3);
        assert!(boards.rt.find("header-t").is_some());
    }
}

#[test]
fn a_restored_panel_whose_extension_is_gone_closes_and_an_offline_click_never_runs_later() {
    let (mut rt, rx) = live_runtime();
    let saved = json!({"panels":{"t":{"visible":true,"activeId":"view:board.panel","tabs":[
        {"id":"view:board.panel","kind":"view:board.panel","title":"Board tab","symbol":"grid"}
    ]}}});
    rt.state
        .shell
        .script
        .call("restore", [Data::from_json(&saved)])
        .unwrap();
    connect_thread(&mut rt, &rx);
    rt.frame(0.3);
    assert!(rt.find("panel-tab-view:board.panel").is_some());
    let mut follow = |method: &str, id: &str, item: Value| {
        let call = rx
            .try_iter()
            .find(|call| call["method"] == method && (id.is_empty() || call["params"]["id"] == id))
            .unwrap();
        let result = if id.is_empty() {
            item
        } else {
            json!({"sequence":1,"item":item})
        };
        receive(
            &mut rt,
            Data::from_json(&json!({"id":call["id"],"chunk":true,"result":[result]})),
        );
    };
    follow(
        "stream.subscribe",
        "settings.changes",
        json!({"_tag":"Snapshot","settings":[]}),
    );
    follow(
        "extension.watch",
        "",
        json!({"_tag":"Snapshot","extensions":[]}),
    );
    rt.frame(0.45);
    assert!(rt.find("panel-tab-view:board.panel").is_none());

    let mut boards = Boards::open(BOARD);
    boards.rt.click("view:board.page");
    boards.rt.frame(0.3);
    offline(&mut boards.rt);
    boards.rt.click("board-clear");
    boards.rt.frame(0.2);
    assert!(boards.shows("Reconnect before trying this."));
    sidebar_change(
        &mut boards.rt,
        json!({"kind":"snapshot","rows":[],"projects":[],"olderSettled":[]}),
    );
    boards.rt.frame(0.2);
    assert!(
        boards
            .rx
            .try_iter()
            .all(|call| call["params"]["id"] != "board.clear")
    );
}
