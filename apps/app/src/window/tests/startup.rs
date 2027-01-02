use super::side_chats::answered;
use super::*;
use crate::persistent::Session;

const INTERACTIVE: &str = "#ff8800";

fn asked<'a>(calls: &'a [Value], id: &str) -> &'a Value {
    calls
        .iter()
        .find(|call| call["params"]["id"] == id)
        .unwrap_or_else(|| panic!("never asked for {id}"))
}

fn stream<'a>(calls: &'a [Value], id: &str) -> &'a str {
    asked(calls, id)["id"].as_str().unwrap()
}

/// A window that keeps itself in `file` and shows thread `t`, its answer and a theme.
fn show(file: &Path) -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_runtime();
    rt.update(|window, _| window.restore_session(Session::open(file)).unwrap());
    restore_sidebar(&mut rt);
    let calls: Vec<Value> = rx.try_iter().collect();
    deliver(
        &mut rt,
        stream(&calls, "threads.thread"),
        answered("t", "Live"),
    );
    list_bots(
        &mut rt,
        stream(&calls, "bots.all"),
        json!([{"id":"radar","name":"Radar","createdAt":1}]),
    );
    reply(
        &mut rt,
        asked(&calls, "projects.list"),
        json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
    );
    deliver(
        &mut rt,
        stream(&calls, "settings.changes"),
        json!({"_tag":"Snapshot","settings":[
            {"id":"themes.selected","layer":"user","value":{"scheme":"dark","dark":"demo"}}
        ]}),
    );
    let calls: Vec<Value> = rx.try_iter().collect();
    deliver(
        &mut rt,
        stream(&calls, "themes.resolved"),
        json!({"id":"demo","colors":{"text-interactive":INTERACTIVE}}),
    );
    reply(
        &mut rt,
        asked(&calls, "spaces.list"),
        json!({"spaces":[{"id":"default","name":"Personal","current":true}]}),
    );
    (rt, rx)
}

fn close(mut rt: Runtime<Window>) {
    rt.update(|window, _| {
        window.dispatch();
        window.remember();
        window.session.take();
    });
}

fn reopen(file: &Path) -> Runtime<Window> {
    let kernel = Kernel::new("unused.sock".into());
    runtime(Window::opened(kernel, None, Some(Session::open(file))))
}

#[test]
fn a_window_goes_live_after_a_saved_one_it_cannot_read() {
    let folder = crate::scratch_path("unreadable-window");
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join("desktop.json");
    close(show(&file).0);
    let shown = folder.join("desktop-shown.json");
    let written: Value = serde_json::from_slice(&std::fs::read(&shown).unwrap()).unwrap();
    let without = |within: &str, field: &str| {
        let mut saved = written.clone();
        let holder = saved.pointer_mut(within).unwrap();
        assert!(holder.as_object_mut().unwrap().remove(field).is_some());
        saved.to_string()
    };
    for saved in [
        "".into(),
        "null".into(),
        "{}".into(),
        r#"{"shell":{},"rows":{}}"#.into(),
        without("/shell", "pages"),
        without("/shell/pages/bots", "bots"),
        without("/rows/thread", "runs"),
    ] {
        std::fs::write(&shown, &saved).unwrap();
        let mut rt = reopen(&file);
        assert!(
            rt.find("new-thread").is_some(),
            "no window after {saved:.40}"
        );
        let (writer, rx) = channel();
        rt.update(|window, _| window.connected(writer, Default::default()).unwrap());
        rt.update(|window, _| window.dispatch());
        restore_sidebar(&mut rt);
        let calls: Vec<Value> = rx.try_iter().collect();
        deliver(
            &mut rt,
            stream(&calls, "threads.thread"),
            answered("t", "Today"),
        );
        assert!(rt.find("t").is_some(), "no rows after {saved:.40}");
        assert!(
            shows(&rt, "The answer of Today."),
            "no thread after {saved:.40}"
        );
    }
    std::fs::remove_dir_all(folder).unwrap();
}

#[test]
fn a_window_opens_on_what_the_last_one_showed_and_asks_for_it_again_at_once() {
    let folder = crate::scratch_path("reopened-window");
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join("desktop.json");
    close(show(&file).0);

    let mut rt = reopen(&file);
    let assert_drawn = |rt: &Runtime<Window>, when: &str| {
        assert!(shows(rt, "The answer of Live."), "no thread {when}");
        assert!(rt.find("t").is_some(), "no rows {when}");
        assert!(rt.find("radar").is_some(), "no bots {when}");
        assert_eq!(
            element(rt, "header-project").text.as_deref(),
            Some("Project")
        );
        assert_eq!(element(rt, "header-title").text.as_deref(), Some("Live"));
        assert_eq!(
            element(rt, "spaces").label.as_deref(),
            Some("Switch space (Personal)")
        );
        assert_eq!(
            rt.state.lightbox_palette["text-interactive"],
            rune::color::hex(INTERACTIVE).unwrap()
        );
    };
    assert_drawn(&rt, "in the first frame");

    let (writer, rx) = channel();
    rt.update(|window, _| window.connected(writer, Default::default()).unwrap());
    rt.update(|window, _| window.dispatch());
    let calls: Vec<Value> = rx.try_iter().collect();
    assert_eq!(calls[0]["params"]["id"], "threads.sidebar");
    let thread = asked(&calls, "threads.thread");
    assert_eq!(thread["params"]["input"]["threadId"], "t");
    rt.frame(0.016);
    assert_drawn(&rt, "once connected");

    restore_sidebar(&mut rt);
    assert_drawn(&rt, "once the threads are listed");
    assert!(
        !rx.try_iter()
            .any(|call| call["params"]["id"] == "threads.thread"),
        "the open thread is asked for twice"
    );
    deliver(
        &mut rt,
        thread["id"].as_str().unwrap(),
        answered("t", "Today"),
    );
    assert!(shows(&rt, "The answer of Today."));
    assert!(!shows(&rt, "The answer of Live."));
    drop(rt);
    std::fs::remove_dir_all(folder).unwrap();
}

#[test]
fn a_page_opens_on_what_it_last_listed() {
    let folder = crate::scratch_path("reopened-page");
    let answers = [
        (
            "Inbox",
            "inbox.list",
            json!({"items": [{
                "id": "gh:donnes/unblock:pr:48", "source": "source-control",
                "account": "github.com/donnes", "kind": "pull_request", "number": 48,
                "title": "Tighten sidebar spacing", "project": "p", "repository": "donnes/unblock",
                "url": "https://github.com/donnes/unblock/pull/48", "state": "open",
                "reason": "review_requested", "updatedAt": "2026-12-15T10:00:00Z",
                "ref": "unblock#48"
            }], "unread": 1, "sources": []}),
            "Tighten sidebar spacing",
        ),
        (
            "Automations",
            "automations.all",
            json!({"_tag": "Snapshot", "documents": [{
                "id": "nightly", "name": "Nightly checks", "enabled": true,
                "prompt": "Check the build.", "projectId": "p", "machine": "local",
                "modelSelection": {"instanceId": "agent", "model": "demo"},
                "accessMode": "auto", "workspace": "worktree", "threadMode": "new",
                "threadId": null, "missedGraceMinutes": 360, "createdAt": 1, "updatedAt": 1,
                "nextRuns": {}, "nextRunAt": null, "lastRun": null, "triggers": [
                    {"id": "t1", "kind": "schedule", "timeOfDay": "02:00", "timezone": "UTC"}
                ]
            }]}),
            "Nightly checks",
        ),
    ];
    for (page, asks, answer, listed) in answers {
        let file = folder.join(page).join("desktop.json");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let (mut rt, rx) = show(&file);
        rt.click(page);
        rt.frame(0.2);
        let calls: Vec<Value> = rx.try_iter().collect();
        let call = asked(&calls, asks);
        if call["method"] == "stream.subscribe" {
            deliver(&mut rt, call["id"].as_str().unwrap(), answer);
        } else {
            reply(&mut rt, call, answer);
        }
        rt.frame(0.2);
        assert!(shows(&rt, listed), "{page} never listed it");
        close(rt);
        assert!(shows(&reopen(&file), listed), "{page} opened without it");
    }
    std::fs::remove_dir_all(folder).unwrap();
}

#[test]
fn a_window_keeps_its_size_from_before_full_screen_even_when_it_says_it_is_maximized() {
    use crate::persistent::WindowSize;
    let folder = crate::scratch_path("window-size");
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join("desktop.json");
    let mut window = Window::opened(Kernel::new("unused.sock".into()), None, None);
    window.size = Some(WindowSize::beside(&file));
    for (pixels, full_screen) in [
        ((1800, 1125), false),
        ((1250, 875), false),
        ((3200, 1800), true),
    ] {
        window.resized(rune::WindowGeometry::from_parts(
            pixels,
            1.25,
            true,
            true,
            full_screen,
        ));
    }
    window.save_size();
    let kept = WindowSize::beside(&file).kept().unwrap();
    assert_eq!((kept.width, kept.height), (1000., 700.));
    std::fs::remove_dir_all(folder).unwrap();
}
