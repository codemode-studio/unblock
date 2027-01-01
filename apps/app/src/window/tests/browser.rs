use super::{
    panel::{browser_running, browser_tab, next_call},
    terminal::{Shell, app, input, stroke, types, until},
    *,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::{
    io::{BufRead, BufReader, Read, Write},
    os::unix::net::{UnixListener, UnixStream},
    sync::{Arc, Mutex},
};

const URL: &str = "http://127.0.0.1:4123/";

/// Stands in for the browser engine: loads any address at once and remembers what it was told.
struct Engine {
    socket: PathBuf,
    told: Receiver<Value>,
    app: Arc<Mutex<Option<UnixStream>>>,
    /// The call that ends once a person points at something.
    waits: Arc<Mutex<Option<Value>>>,
}

impl Drop for Engine {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.socket);
    }
}

/// Holds the lock for the whole line, since a line is many writes and two threads talk to the app.
fn say(app: &Mutex<Option<UnixStream>>, message: &Value) {
    let mut app = app.lock().unwrap();
    writeln!(app.as_mut().unwrap(), "{message}").unwrap();
}

fn shown(tab: u64, url: &str) -> Value {
    json!({"type": "tab_update", "tab": {"tab_id": tab, "url": url, "title": "Monodrive",
        "loading": false, "can_go_back": false, "can_go_forward": false, "zoom": 1.0,
        "cursor": "default", "document": 1}})
}

impl Engine {
    fn listen(rt: &Runtime<Window>) -> Self {
        Self::listen_at(rt.state.browser.host.engine_socket().unwrap())
    }

    fn listen_at(socket: PathBuf) -> Self {
        let _ = std::fs::remove_file(&socket);
        let listener = UnixListener::bind(&socket).unwrap();
        let (seen, told) = channel();
        let app = Arc::new(Mutex::new(None));
        let open = app.clone();
        let waits = Arc::new(Mutex::new(None));
        let pointing = waits.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                *open.lock().unwrap() = Some(stream.try_clone().unwrap());
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    let call: Value = serde_json::from_str(&line).unwrap();
                    let tab = call["tab_id"].as_u64().unwrap_or_default();
                    let reply = match call["type"].as_str().unwrap() {
                        "hello" => Some(json!({"type": "ready", "chromium_major": 158, "pid": 1,
                            "policy": true, "prompts": true, "find": true, "context_menu": true,
                            "partitions": true, "remote_proxy": true, "agent_tools": true,
                            "tab_lifecycle": true, "preview": true})),
                        "open_tab" | "navigate" => Some(shown(tab, call["url"].as_str().unwrap())),
                        // A test says what a person points at, and what the page looks like.
                        "cdp_call"
                            if call["params"]["awaitPromise"] == true
                                || call["method"] == "Page.captureScreenshot" =>
                        {
                            None
                        }
                        "cdp_call" => Some(json!({"type": "cdp_response", "tab_id": tab,
                            "request_id": call["request_id"], "ok": true,
                            "result": {"said": call["method"]}})),
                        _ => None,
                    };
                    if let Some(reply) = reply {
                        say(&open, &reply);
                    }
                    if call["params"]["awaitPromise"] == true {
                        *pointing.lock().unwrap() = Some(call.clone());
                    }
                    if seen.send(call).is_err() {
                        return;
                    }
                }
            }
        });
        Self {
            socket,
            told,
            app,
            waits,
        }
    }

    /// The page's answer to who waits for what a person points at.
    fn points(&self, rt: &mut Runtime<Window>, event: Value) {
        let mut waits = None;
        until(rt, "the wait for a person to point", |_| {
            waits = self.waits.lock().unwrap().take();
            waits.is_some()
        });
        let waits = waits.unwrap();
        self.says(
            json!({"type": "cdp_response", "tab_id": waits["tab_id"], "ok": true,
            "request_id": waits["request_id"], "result": {"result": {"value": event}}}),
        );
    }

    fn says(&self, message: Value) {
        say(&self.app, &message);
    }

    /// The next message of the kind `wanted`, past any others.
    fn hears(&self, rt: &mut Runtime<Window>, wanted: &str) -> Value {
        let mut found = None;
        until(rt, wanted, |_| {
            found = self.told.try_iter().find(|told| told["type"] == wanted);
            found.is_some()
        });
        found.unwrap()
    }
}

struct Browsing {
    /// The stream the conversation follows its thread on.
    thread: String,
    rt: Runtime<Window>,
    rx: Receiver<Value>,
    kernel: Shell,
    engine: Engine,
    /// The stream the panel follows its tabs on.
    tabs: String,
    window: String,
}

fn held(url: &str, revision: u32, window: &str) -> Value {
    let mut tab = browser_tab(url, revision, "loading", "127.0.0.1:4123");
    tab["window"] = json!(window);
    tab
}

/// The next call to `wanted` on the window's own connection, past any others.
fn next(kernel: &Shell, rt: &mut Runtime<Window>, wanted: &str) -> Value {
    loop {
        let call = kernel.any(rt);
        if call["params"]["id"] == wanted {
            return call;
        }
    }
}

/// A thread whose Browser shows a page this window has open.
fn browsing() -> Browsing {
    let kernel = Shell::new();
    let (mut rt, rx) = kernel.runtime();
    let stream = connect_thread(&mut rt, &rx);
    rt.frame(0.016);
    let engine = Engine::listen(&rt);
    let all = browser_running(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
    );
    deliver(&mut rt, &all, json!({"type":"snapshot","tabs":[]}));

    let attach = next(&kernel, &mut rt, "browser.window");
    let window = input(&attach)["window"].as_str().unwrap().to_owned();
    kernel.says(json!({"type": "attached", "epoch": "one", "tabs": []}));

    open_surface(&mut rt, "surface-globe");
    let watch = next_call(&rx, "browser.tabs");
    assert_eq!(watch["params"]["input"], json!({"threadId":"t"}));
    let tabs = watch["id"].as_str().unwrap().to_owned();
    deliver(&mut rt, &tabs, json!({"type":"snapshot","tabs":[]}));
    rt.click("browser-open");
    rt.frame(0.2);
    rt.paste("127.0.0.1:4123");
    press(&mut rt, rune::Key::Enter);
    let open = next_call(&rx, "browser.open");
    assert_eq!(
        open["params"]["input"],
        json!({"threadId":"t","url":"127.0.0.1:4123","reveal":false})
    );
    let mut tab = held(URL, 1, "");
    tab["window"] = Value::Null;
    reply(&mut rt, &open, json!({"tab": tab}));

    let hold = next(&kernel, &mut rt, "browser.hold");
    assert_eq!(
        input(&hold),
        &json!({"threadId":"t","tabId":"tab-1","window":window,"take":false})
    );
    kernel.accepts(&hold);
    deliver(
        &mut rt,
        &tabs,
        json!({"type":"updated","tab": held(URL, 1, &window)}),
    );
    assert_eq!(engine.hears(&mut rt, "open_tab")["url"], URL);
    let report = next(&kernel, &mut rt, "browser.reportStatus");
    assert_eq!(
        input(&report),
        &json!({"threadId":"t","tabId":"tab-1","revision":1,"status":"ready","url":URL,
            "title":"Monodrive","error":null,"canGoBack":false,"canGoForward":false})
    );
    Browsing {
        thread: stream,
        rt,
        rx,
        kernel,
        engine,
        tabs,
        window,
    }
}

#[test]
fn an_agent_and_the_person_use_the_one_page_the_window_has_open() {
    let Browsing {
        mut rt,
        rx: _rx,
        kernel,
        engine,
        ..
    } = browsing();
    let ask = |id: u32, ask: Value| {
        kernel.says(
            json!({"type": "ask", "id": id, "ask": ask, "tab": {"threadId": "t",
            "tabId": "tab-1", "url": URL, "revision": 1, "openedBy": "person"}}),
        );
    };
    ask(1, json!({"do": "settle"}));
    let settled = next(&kernel, &mut rt, "browser.answer");
    assert_eq!(input(&settled)["id"], 1);
    assert_eq!(input(&settled)["result"]["title"], "Monodrive");
    ask(
        2,
        json!({"do": "send", "method": "Runtime.evaluate", "params": {"expression": "1"}}),
    );
    let said = next(&kernel, &mut rt, "browser.answer");
    assert_eq!(input(&said)["result"], json!({"said": "Runtime.evaluate"}));
    ask(
        3,
        json!({"do": "send", "method": "Page.navigate", "params": {"url": "file:///etc"}}),
    );
    let refused = next(&kernel, &mut rt, "browser.answer");
    assert!(
        input(&refused)["error"]
            .as_str()
            .unwrap()
            .contains("not permitted")
    );

    let [x, y, ..] = rect(&rt, "browser-body");
    rt.pointer_move(x + 40., y + 30.);
    rt.pointer_down(x + 40., y + 30.);
    rt.pointer_up(x + 40., y + 30.);
    let press = engine.hears(&mut rt, "mouse_button");
    assert_eq!(
        (press["x"].as_f64(), press["y"].as_f64()),
        (Some(40.), Some(30.))
    );
    types(&mut rt, "h");
    assert_eq!(engine.hears(&mut rt, "key")["text"], "h");
    stroke(&mut rt, app('l', false));
    until(&mut rt, "the address", |rt| {
        rt.find("browser-edit").is_some()
    });
}

#[test]
fn a_hidden_page_stays_open_and_follows_its_tab() {
    let Browsing {
        mut rt,
        rx: _rx,
        kernel,
        engine,
        ..
    } = browsing();
    // Closing the last page would end the engine.
    rt.state.browser.host.set_keep_engine(true);
    rt.click("right-panel");
    rt.frame(0.5);
    rt.click("browser-float-close");
    rt.frame(0.5);
    until(&mut rt, "the page out of sight", |rt| {
        rt.state.browser.host.visible_tabs().is_empty()
    });
    rt.click("right-panel");
    rt.frame(0.5);
    until(&mut rt, "the page again", |rt| {
        rt.state.browser.host.visible_tabs().len() == 1
    });
    let all: Vec<_> = engine.told.try_iter().collect();
    let kinds = |kind: &str| all.iter().filter(|told| told["type"] == kind).count();
    assert_eq!((kinds("open_tab"), kinds("close_tab")), (0, 0));

    let next_url = "http://127.0.0.1:4123/next";
    kernel.says(
        json!({"type": "ask", "id": 9, "ask": {"do": "sync"}, "tab": {"threadId": "t",
        "tabId": "tab-1", "url": next_url, "revision": 2, "openedBy": "person"}}),
    );
    assert_eq!(engine.hears(&mut rt, "navigate")["url"], next_url);
    until(&mut rt, "the next page", |rt| {
        rt.state.browser.host.tabs()[0].url == next_url
    });
    kernel.says(
        json!({"type": "ask", "id": 10, "ask": {"do": "sync"}, "tab": {"threadId": "t",
        "tabId": "tab-1", "url": next_url, "revision": 3, "openedBy": "person"}}),
    );
    engine.hears(&mut rt, "reload");
    kernel.says(json!({"type": "release", "threadId": "t", "tabId": "tab-1"}));
    engine.hears(&mut rt, "close_tab");
}

#[test]
fn a_page_another_window_has_is_offered_and_its_questions_are_asked_here() {
    let Browsing {
        mut rt,
        rx,
        kernel,
        engine,
        tabs,
        window,
        ..
    } = browsing();
    // Closing the last page would end the engine.
    rt.state.browser.host.set_keep_engine(true);
    let tab = rt.state.browser.host.tabs()[0].id;
    engine.says(
        json!({"type": "dialog", "tab_id": tab, "dialog": {"id": 5, "kind": "confirm",
        "origin": URL, "message": "Delete the order?"}}),
    );
    until(&mut rt, "the page's question", |rt| {
        shows(rt, "Delete the order?")
    });
    rt.frame(0.3);
    rt.click("browser-dialog-confirm");
    let answer = engine.hears(&mut rt, "answer_dialog");
    assert_eq!(
        (&answer["id"], &answer["accept"]),
        (&json!(5), &json!(true))
    );

    engine.says(
        json!({"type": "popup_open", "tab_id": tab, "url": "http://127.0.0.1:4123/more",
        "background": false}),
    );
    let open = next(&kernel, &mut rt, "browser.open");
    assert_eq!(
        input(&open),
        &json!({"threadId":"t","url":"http://127.0.0.1:4123/more","reuseExistingTab":false,
            "reveal":true})
    );

    kernel.says(json!({"type": "release", "threadId": "t", "tabId": "tab-1"}));
    deliver(
        &mut rt,
        &tabs,
        json!({"type":"updated","tab": held(URL, 1, "another-window")}),
    );
    engine.hears(&mut rt, "close_tab");
    until(&mut rt, "where the page is", |rt| {
        rt.find("browser-take").is_some()
    });
    rt.frame(0.3);
    rt.click("browser-take");
    let hold = next(&kernel, &mut rt, "browser.hold");
    assert_eq!(input(&hold)["take"], true);
    kernel.accepts(&hold);
    deliver(
        &mut rt,
        &tabs,
        json!({"type":"updated","tab": held(URL, 1, &window)}),
    );
    engine.hears(&mut rt, "open_tab");

    let close = rt
        .elements()
        .into_iter()
        .filter_map(|e| e.key)
        .find(|key| key.starts_with("panel-close-browser-"))
        .expect("the browser tab can close");
    rt.click(&close);
    rt.frame(0.3);
    let close = next_call(&rx, "browser.close");
    assert_eq!(
        close["params"]["input"],
        json!({"threadId":"t","tabId":"tab-1"})
    );
}

/// Has the kernel take one file, and returns what it was told of it.
fn upload(rt: &mut Runtime<Window>, rx: &Receiver<Value>, id: &str) -> Value {
    let said = |rt: &mut Runtime<Window>, wanted: &str| {
        let mut found = None;
        until(rt, wanted, |_| {
            found = rx.try_iter().find(|call| call["params"]["id"] == wanted);
            found.is_some()
        });
        found.unwrap()
    };
    let begin = said(rt, "threads.attachmentBegin");
    let input = begin["params"]["input"].clone();
    reply(rt, &begin, json!({"attachmentId": id, "missing": []}));
    let finish = said(rt, "threads.attachmentFinish");
    let file = json!({"id": id, "name": input["name"], "type": "image"});
    reply(
        rt,
        &finish,
        json!({"attachment": file, "path": "/files/note.png"}),
    );
    input
}

#[test]
fn comments_on_a_page_go_into_the_message_and_only_those_left_in_it_are_sent() {
    let Browsing {
        mut rt, rx, engine, ..
    } = browsing();
    rt.state.browser.host.set_keep_engine(true);
    until(&mut rt, "the button", |rt| {
        rt.find("browser-comment").is_some()
    });
    rt.click("browser-comment");
    let pick = |name: &str| {
        json!({"type": "pick", "name": name, "selector": "main > button",
            "rect": {"x": 40, "y": 60, "width": 120, "height": 30},
            "clip": {"x": 0, "y": 0, "width": 1, "height": 1}})
    };
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    for (name, id) in [("Upgrade button", "one"), ("Pricing heading", "two")] {
        // A page can say it as it likes: half an emoji can't be in a link.
        let mut event = pick(name);
        event["html"] = json!("x".repeat(999) + "🎈");
        engine.points(&mut rt, event);
        until(&mut rt, "the box", |rt| {
            rt.find("page-comment-editor").is_some()
        });
        let mut asked = Value::Null;
        until(&mut rt, "the picture", |_| {
            let pictures = |told: &Value| told["method"] == "Page.captureScreenshot";
            asked = engine.told.try_iter().find(pictures).unwrap_or_default();
            !asked.is_null()
        });
        assert!(
            asked["params"]["clip"].is_null(),
            "the engine moves the page on screen to picture a part of it"
        );
        press(&mut rt, rune::Key::Enter);
        until(&mut rt, "the box gone", |rt| {
            rt.find("page-comment-editor").is_none()
        });
        engine.says(
            json!({"type": "cdp_response", "tab_id": asked["tab_id"], "ok": true,
            "request_id": asked["request_id"], "result": {"data": png}}),
        );
        let file = upload(&mut rt, &rx, id);
        assert!(file["name"].as_str().unwrap().starts_with("page-note-"));
        until(&mut rt, "the comment", |rt| {
            rt.state.text_fields["composer-t"].text.contains(name)
        });
        assert!(rt.find("attachment-0").is_none());
    }

    let edit = rt.state.text_fields.get_mut("composer-t").unwrap();
    let (first, _) = edit.pills().next().unwrap();
    edit.set_selection(first.start, first.end);
    edit.insert("");
    rt.click("composer-t");
    press(&mut rt, rune::Key::Enter);
    let send = next_call(&rx, "threads.send");
    let input = &send["params"]["input"];
    let text = input["text"].as_str().unwrap();
    assert!(text.contains("name=Pricing%20heading") && !text.contains("Upgrade"));
    assert_eq!(input["attachments"], json!(["two"]));
}

#[test]
fn nothing_a_person_presses_reaches_a_page_they_comment_on() {
    let Browsing {
        mut rt,
        rx: _rx,
        engine,
        ..
    } = browsing();
    rt.state.browser.host.set_keep_engine(true);
    until(&mut rt, "the button", |rt| {
        rt.find("browser-comment").is_some()
    });
    let press_page = |rt: &mut Runtime<Window>| {
        let [x, y, ..] = rect(rt, "browser-body");
        rt.pointer_move(x + 40., y + 30.);
        rt.pointer_down(x + 40., y + 30.);
        rt.pointer_up(x + 40., y + 30.);
    };
    let tab = rt.state.browser.host.tabs()[0].id;
    rt.click("browser-comment");
    rt.frame(0.016);
    for (loading, failed) in [(false, false), (true, false), (false, true), (false, false)] {
        let mut page = shown(tab, URL);
        page["tab"]["loading"] = json!(loading);
        if failed {
            page["tab"]["load_error"] = json!("ERR_CONNECTION_REFUSED");
        }
        engine.says(page);
        until(&mut rt, "what the page does", |rt| {
            let tab = rt.state.browser.host.tab(tab).unwrap();
            tab.loading == loading && tab.load_error.is_some() == failed
        });
        let shows = !loading && !failed;
        let mut told = Vec::new();
        let hears = |rt: &mut Runtime<Window>, told: &mut Vec<Value>, what: &str| {
            until(rt, what, |_| {
                told.extend(engine.told.try_iter());
                told.iter().any(|call| {
                    let script = call["params"]["expression"].as_str().unwrap_or_default();
                    call["text"] == what || script.contains(what)
                })
            });
        };
        if shows {
            hears(&mut rt, &mut told, "\"on\":true");
        }
        if !failed {
            press_page(&mut rt);
            press(&mut rt, rune::Key::Enter);
            types(&mut rt, " h");
            hears(&mut rt, &mut told, "h");
        }
        let pressed: Vec<_> = told
            .iter()
            .filter(|call| {
                call["type"] == "mouse_button"
                    || call["type"] == "key" && call["down"] == true && call["text"] != "h"
            })
            .collect();
        assert!(pressed.is_empty(), "{pressed:?}");
        if shows {
            hears(&mut rt, &mut told, "pick(40, 30)");
        }
    }
    rt.click("browser-comment");
    rt.frame(0.016);
    press_page(&mut rt);
    engine.hears(&mut rt, "mouse_button");
}

#[test]
fn a_page_takes_no_comments_while_a_request_stands_in_for_the_composer() {
    let Browsing {
        mut rt,
        rx: _rx,
        thread,
        ..
    } = browsing();
    rt.state.browser.host.set_keep_engine(true);
    until(&mut rt, "the button", |rt| {
        rt.find("browser-comment").is_some()
    });
    deliver(
        &mut rt,
        &thread,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},
            "runs":[{"id":"r","status":"waiting"}],"visibleTurnItems":[{"item":{
            "id":"ask","runId":"r","type":"approval_request","status":"waiting",
            "requestId":"req","requestKind":"command","prompt":"Run `git status`?"}}]}}),
    );
    until(&mut rt, "the request", |rt| {
        rt.find("decide-accept").is_some()
    });
    assert!(rt.find("browser-comment").is_none());
}

#[test]
fn a_threads_pages_open_by_themselves_near_the_screen_and_close_when_it_leaves() {
    let kernel = Shell::new();
    let (mut rt, rx) = kernel.runtime();
    let thread = connect_thread(&mut rt, &rx);
    rt.frame(0.016);
    let browser = Engine::listen(&rt);
    let pages = rt.state.browser.shown_pages.host();
    let engine = Engine::listen_at(pages.engine_socket().unwrap());
    let open_pages = |rt: &mut Runtime<Window>| rt.state.browser.shown_pages.host().tabs().len();
    let pages: Vec<_> = (0..12)
        .map(|at| {
            json!({"item": {"id": format!("page-{at}"), "type": "dynamic_tool", "runId": "r",
                "status": "completed", "toolName": "mcp__un__threads_renderHtml",
                "output": {"html": "<p>98 ms</p>",
                    "htmlRender": {"attachmentId": "a", "title": "Latency", "height": 240}}}})
        })
        .collect();
    deliver(
        &mut rt,
        &thread,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},
            "runs":[{"id":"r","status":"completed"}],"visibleTurnItems":pages}}),
    );
    let open = engine.hears(&mut rt, "open_tab");
    let page = document(&open);
    assert!(page.contains("<p>98 ms</p>") && page.contains("--background:"));
    engine.points(&mut rt, json!({"height": 300, "drawn": true}));
    until(&mut rt, "a page as tall as it says it is", |rt| {
        (0..12).any(|at| {
            let page = format!("html-page-tool-surface-page-{at}");
            rt.find(&page).is_some() && rect(rt, &page)[3] == 300.
        })
    });
    assert!(!shows(&rt, "Latency"), "a page has no header");
    let open = open_pages(&mut rt);
    assert!((1..12).contains(&open), "{open} pages are open");
    let shared = browser
        .told
        .try_iter()
        .any(|told| told["type"] == "open_tab");
    assert!(!shared, "a page opened where the Browser's sign-ins are");

    rt.click("new-thread");
    for _ in 0..30 {
        rt.frame(1.);
    }
    let tabs = |rt: &mut Runtime<Window>| -> Vec<u64> {
        let host = rt.state.browser.shown_pages.host();
        host.tabs().iter().map(|tab| tab.id).collect()
    };
    let kept = tabs(&mut rt);
    assert!(kept.len() > 1, "only {kept:?} wait for the person");
    rt.click("t");
    rt.frame(0.5);
    let back = tabs(&mut rt);
    assert!(
        kept.iter().all(|tab| back.contains(tab)),
        "a page that was kept opened again"
    );

    rt.click("new-thread");
    for _ in 0..310 {
        rt.frame(1.);
    }
    assert_eq!(open_pages(&mut rt), 0);

    rt.click("t");
    until(&mut rt, "the pages open again", |rt| open_pages(rt) > 0);
}

#[test]
fn a_page_in_the_files_panel_fills_it_and_is_drawn_from_the_whole_file() {
    let folder = crate::scratch_path("files-page");
    std::fs::create_dir_all(&folder).unwrap();
    let start = "<h1>Long</h1>";
    std::fs::write(folder.join("long.html"), format!("{start}<p>The end</p>")).unwrap();
    let kernel = Shell::new();
    let (mut rt, rx) = kernel.runtime();
    let _thread = connect(&mut rt, &rx);
    let pages = rt.state.browser.shown_pages.host();
    let engine = Engine::listen_at(pages.engine_socket().unwrap());
    sidebar_change(
        &mut rt,
        json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","title":"Live",
            "section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z",
            "worktreePath":folder.to_string_lossy(),"branch":"un/test"}}),
    );
    rt.update(|window, _| {
        let open = json!({"t":{"openPanel":{"kind":"code","path":"long.html"}}});
        let script = &window.shell.script;
        script.call("patch", [Data::from_json(&open)]).unwrap();
    });
    rt.frame(0.4);
    let answer = |rt: &mut Runtime<Window>| {
        let read = next_call(&rx, "projects.readFile");
        let file = json!({"relativePath":"long.html","binary":false,"contents":start,
            "byteLength":2_000_000,"truncated":true});
        reply(rt, &read, file);
    };
    answer(&mut rt);
    let open = engine.hears(&mut rt, "open_tab");
    assert!(document(&open).contains("<p>The end</p>"));

    let page = "html-page-frame-code-html-source-t-long.html-new";
    rt.frame(1.);
    let before = rect(&rt, page);
    engine.points(&mut rt, json!({"height": 9000, "drawn": true}));
    until(&mut rt, "the page heard", |_| {
        engine.waits.lock().unwrap().is_some()
    });
    rt.frame(0.1);
    assert_eq!(rect(&rt, page), before, "a page outgrew its panel");

    rt.click("code-reload");
    rt.frame(0.1);
    answer(&mut rt);
    engine.hears(&mut rt, "reload");
    std::fs::remove_dir_all(folder).unwrap();
}

#[test]
fn a_reply_of_many_models_draws_only_those_on_the_screen() {
    let kernel = Shell::new();
    let (mut rt, rx) = kernel.runtime();
    let thread = connect_thread(&mut rt, &rx);
    rt.frame(0.016);
    let pages = rt.state.browser.shown_pages.host();
    let engine = Engine::listen_at(pages.engine_socket().unwrap());
    let open_pages = |rt: &mut Runtime<Window>| {
        let tabs = rt.state.browser.shown_pages.host().tabs();
        tabs.iter().map(|tab| tab.id).collect::<Vec<_>>()
    };
    let text: String = (0..12)
        .map(|at| format!("Model {at}\n\n![Crate](/tmp/crate-{at}.glb)\n\n"))
        .collect();
    deliver(
        &mut rt,
        &thread,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[
            {"item":{"id":"a","type":"assistant_message","messageId":"m","text":text}}]}}),
    );
    rt.frame(0.3);
    let asked: Vec<_> = rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "threads.file")
        .collect();
    assert_eq!(asked.len(), 12);
    for call in asked {
        let path = call["params"]["input"]["path"].clone();
        reply(
            &mut rt,
            &call,
            json!({"path":path,"sizeBytes":9,"modifiedAt":1}),
        );
    }
    engine.hears(&mut rt, "open_tab");
    for _ in 0..20 {
        rt.frame(0.1);
    }
    let last = open_pages(&mut rt);
    assert!((1..4).contains(&last.len()), "{last:?} are open");

    rt.update(|_, tx| tx.scroll_to_instant("transcript-t-viewport", 0., 0.));
    until(&mut rt, "the first models instead of the last", |rt| {
        rt.frame(0.5);
        let open = open_pages(rt);
        !open.is_empty() && open.iter().all(|tab| !last.contains(tab))
    });
}

/// A thread whose reply is `text` and the engine of the pages it shows.
fn reading(text: &str, turn: Value) -> (Shell, Runtime<Window>, Receiver<Value>, Engine) {
    let kernel = Shell::new();
    let (mut rt, rx) = kernel.runtime();
    let thread = connect_thread(&mut rt, &rx);
    rt.frame(0.016);
    let pages = rt.state.browser.shown_pages.host();
    let engine = Engine::listen_at(pages.engine_socket().unwrap());
    let reply = json!({"item":{"id":"a","type":"assistant_message","messageId":"m","text":text}});
    let items: Vec<_> = [reply, turn]
        .into_iter()
        .filter(|item| item.is_object())
        .collect();
    deliver(
        &mut rt,
        &thread,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},
            "runs":[{"id":"r","status":"completed"}],"visibleTurnItems":items}}),
    );
    rt.frame(0.3);
    (kernel, rt, rx, engine)
}

/// What the engine's page at `address` is, as the engine gets it.
fn document(open: &Value) -> String {
    let proxy = &open["context"]["proxy"];
    let sign_in = STANDARD.encode(format!(
        "{}:{}",
        proxy["username"].as_str().unwrap(),
        proxy["password"].as_str().unwrap()
    ));
    let port = proxy["port"].as_u64().unwrap() as u16;
    let address = open["url"].as_str().unwrap();
    let mut near = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(
        near,
        "GET {address} HTTP/1.1\r\nProxy-Authorization: Basic {sign_in}\r\n\r\n"
    )
    .unwrap();
    let mut page = String::new();
    near.read_to_string(&mut page).unwrap();
    page
}

#[test]
fn a_right_click_in_a_page_offers_what_can_be_done_there() {
    let page = json!({"item": {"id": "page", "type": "dynamic_tool", "runId": "r",
        "status": "completed", "toolName": "mcp__un__threads_renderHtml",
        "output": {"html": "<p>98 ms</p>",
            "htmlRender": {"attachmentId": "a", "title": "Latency", "height": 240}}}});
    let (_kernel, mut rt, _rx, engine) = reading("Here it is.", page);
    let tab = engine.hears(&mut rt, "open_tab")["tab_id"].clone();
    engine.points(&mut rt, json!({"height": 240, "drawn": true}));
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    let asks = |id: u64, menu: Value| {
        let mut said = json!({"type": "context_menu", "tab_id": tab,
            "menu": {"id": id, "x": 12, "y": 30}});
        said["menu"]
            .as_object_mut()
            .unwrap()
            .extend(menu.as_object().unwrap().clone());
        engine.says(said);
    };

    asks(1, json!({"selection_text": "98 ms", "can_copy": true}));
    until(&mut rt, "the menu of the selected text", |rt| {
        rt.popup_menu().is_some()
    });
    let menu = format!("{:?}", rt.popup_menu().unwrap());
    assert!(menu.contains("Copy") && menu.contains("Select all") && !menu.contains("Paste"));
    rt.resolve_popup(Some("copy-text")).unwrap();
    let ran = engine.hears(&mut rt, "context_menu_action");
    assert_eq!(ran["action"]["kind"], "copy_to_host");

    asks(2, json!({"link_url": "https://unblock.dev/docs"}));
    until(&mut rt, "the menu of the link", |rt| {
        rt.popup_menu().is_some()
    });
    rt.resolve_popup(Some("copy")).unwrap();
    let copied = clipboard.content().map(|content| content.text().to_owned());
    assert_eq!(copied.as_deref(), Some("https://unblock.dev/docs"));
    assert_eq!(
        engine.hears(&mut rt, "context_menu_action")["action"],
        Value::Null
    );

    asks(3, json!({}));
    assert_eq!(engine.hears(&mut rt, "context_menu_action")["id"], 3);
    assert!(rt.popup_menu().is_none(), "there is nothing to do there");
}

#[test]
fn a_model_that_closed_off_screen_comes_back_as_it_was_turned() {
    let below = (0..80)
        .map(|at| format!("Line {at}\n\n"))
        .collect::<String>();
    let text = format!("![Crate](/tmp/crate.glb)\n\n{below}![Boat](/tmp/boat.glb)");
    let (_kernel, mut rt, rx, engine) = reading(&text, Value::Null);
    for call in rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "threads.file")
    {
        let path = call["params"]["input"]["path"].clone();
        let file = json!({"path":path,"sizeBytes":9,"modifiedAt":1});
        reply(&mut rt, &call, file);
    }
    engine.hears(&mut rt, "open_tab");
    until(&mut rt, "the last model listened to", |_| {
        engine.waits.lock().unwrap().take().is_some()
    });
    let top = |rt: &mut Runtime<Window>| {
        rt.update(|_, tx| tx.scroll_to_instant("transcript-t-viewport", 0., 0.));
    };
    top(&mut rt);
    let open = engine.hears(&mut rt, "open_tab");
    assert!(!document(&open).contains("data-view"));
    engine.points(
        &mut rt,
        json!({"view": [[0.5, 0.25, 1.0], [0.0, 0.1, 0.0]]}),
    );
    until(&mut rt, "the page heard", |_| {
        engine.waits.lock().unwrap().is_some()
    });

    rt.update(|_, tx| tx.scroll_to_instant("transcript-t-viewport", 0., 1e6));
    until(&mut rt, "the model closed", |rt| {
        rt.frame(1.);
        let mut tabs = rt.state.browser.shown_pages.host().tabs().iter();
        tabs.all(|tab| tab.id != open["tab_id"])
    });
    top(&mut rt);
    let again = engine.hears(&mut rt, "open_tab");
    assert!(document(&again).contains("data-view=\"[[0.5, 0.25, 1.0], [0.0, 0.1, 0.0]]\""));
}
