use super::{
    pages::{next_page_rpc, standard_settings_ui},
    panel::next_call,
    *,
};
use std::{
    io::{BufRead, BufReader, Write},
    os::unix::net::{UnixListener, UnixStream},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const PERSON: rune::Mods = rune::Mods::NONE;

/// The kernel's end of the connection each terminal makes for itself.
pub(super) struct Shell {
    socket: PathBuf,
    calls: Receiver<Value>,
    terminal: Arc<Mutex<Option<UnixStream>>>,
}

impl Drop for Shell {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.socket);
        let _ = std::fs::remove_dir_all(self.socket.with_extension("browser"));
    }
}

fn name(call: &Value) -> &str {
    let input = &call["params"]["input"];
    [&input["command"], &input["stream"], &call["params"]["id"]]
        .into_iter()
        .find_map(Value::as_str)
        .unwrap_or_default()
}

impl Shell {
    pub(super) fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let socket = std::env::temp_dir().join(format!(
            "un-shell-{}-{}.sock",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let listener = UnixListener::bind(&socket).unwrap();
        let (seen, calls) = channel();
        let terminal = Arc::new(Mutex::new(None));
        let open = terminal.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
                if lines.next().is_none() {
                    continue;
                }
                let hello = json!({"id": "0", "result": {"protocol": 1, "version": "1",
                    "machine": {"id": "m"},
                    "caller": {"who": "person", "level": "full-access", "fenced": false}}});
                writeln!(stream, "{hello}").unwrap();
                *open.lock().unwrap() = Some(stream);
                for line in lines.map_while(Result::ok) {
                    let call: Value = serde_json::from_str(&line).unwrap();
                    if call["method"] != "@effect/rpc/Ack" && seen.send(call).is_err() {
                        return;
                    }
                }
                if seen.send(json!({"params": {"id": "closed"}})).is_err() {
                    return;
                }
            }
        });
        Self {
            socket,
            calls,
            terminal,
        }
    }

    pub(super) fn runtime(&self) -> (Runtime<Window>, Receiver<Value>) {
        runtime_on(self.socket.clone(), false)
    }

    /// Connects the window itself, which reads the kernel's replies from then on.
    pub(super) fn connect(&self, rt: &mut Runtime<Window>) {
        rt.update(|window, _| window.kernel.as_mut().unwrap().start(Arc::new(|| {})));
        until(rt, "the kernel", |rt| {
            let kernel = rt.state.kernel.as_ref().unwrap();
            kernel.connected_at.is_some()
        });
    }

    /// The next call of `wanted`, past any others, from a window that draws nothing meanwhile.
    pub(super) fn covered(&self, rt: &mut Runtime<Window>, wanted: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            rt.hidden_wake();
            match self.calls.recv_timeout(Duration::from_millis(1)) {
                Ok(call) if name(&call) == wanted => return call,
                _ => assert!(
                    Instant::now() < deadline,
                    "{wanted} waited for the window to draw"
                ),
            }
        }
    }

    pub(super) fn write(&self, frame: Value) {
        let mut terminal = self.terminal.lock().unwrap();
        writeln!(terminal.as_mut().unwrap(), "{frame}").unwrap();
    }

    pub(super) fn says(&self, item: Value) {
        self.write(
            json!({"id": "surface", "chunk": true, "result": [{"sequence": 1, "item": item}]}),
        );
    }

    fn prints(&self, text: &str) {
        self.says(json!({"type": "output", "data": STANDARD.encode(text)}));
    }

    pub(super) fn accepts(&self, call: &Value) {
        self.write(json!({"id": call["id"], "result": {}}));
    }

    pub(super) fn any(&self, rt: &mut Runtime<Window>) -> Value {
        let mut call = None;
        until(rt, "another call", |_| {
            call = self.calls.try_recv().ok();
            call.is_some()
        });
        call.unwrap()
    }

    /// The next call the terminal makes, which must be `wanted`.
    pub(super) fn next(&self, rt: &mut Runtime<Window>, wanted: &str) -> Value {
        let call = self.any(rt);
        assert_eq!(name(&call), wanted, "{call}");
        call
    }

    /// What reaches the shell until it adds up to `wanted`, one call at a time.
    fn hears(&self, rt: &mut Runtime<Window>, wanted: &str) {
        let mut heard = String::new();
        while heard.len() < wanted.len() {
            let call = self.next(rt, "terminal.write");
            heard += input(&call)["data"].as_str().unwrap();
            self.accepts(&call);
        }
        assert_eq!(heard, wanted);
    }

    fn silent(&self, rt: &mut Runtime<Window>) {
        for _ in 0..20 {
            rt.frame(0.016);
            std::thread::sleep(Duration::from_millis(2));
        }
        let call = self.calls.try_recv();
        assert!(call.is_err(), "{call:?}");
    }
}

/// What a call asks of the machine the thread is on.
pub(super) fn input(call: &Value) -> &Value {
    let input = &call["params"]["input"];
    input.get("input").unwrap_or(input)
}

/// Draws frames until `done`, since the terminal works on threads of its own.
pub(super) fn until(
    rt: &mut Runtime<Window>,
    what: &str,
    mut done: impl FnMut(&mut Runtime<Window>) -> bool,
) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !done(rt) {
        assert!(Instant::now() < deadline, "never saw {what}");
        rt.frame(0.016);
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn session(id: u32) -> Value {
    json!({"terminalId": id, "threadId": "t", "cwd": "/repo", "title": "me@pc:~/repo", "cols": 80,
        "rows": 24, "status": "running", "openedBy": "person"})
}

fn snapshot(session: &Value, role: Option<&str>, screen: &str) -> Value {
    let mut item = json!({"type": "snapshot", "terminal": session, "attachmentId": "ours",
        "screen": STANDARD.encode(screen)});
    if let Some(role) = role {
        item["role"] = json!(role);
    }
    item
}

fn ctrl(letter: char, shift: bool) -> rune::KeyEvent {
    let mac = cfg!(target_os = "macos");
    rune::KeyEvent {
        key: match mac {
            true => rune::Key::Text(letter.to_string()),
            false => rune::Key::Command(letter),
        },
        mods: rune::Mods {
            ctrl: true,
            cmd: !mac,
            shift,
            ..PERSON
        },
    }
}

/// The app's own shortcut on a letter.
pub(super) fn app(letter: char, shift: bool) -> rune::KeyEvent {
    let mac = cfg!(target_os = "macos");
    rune::KeyEvent {
        key: rune::Key::Command(letter),
        mods: rune::Mods {
            cmd: true,
            ctrl: !mac,
            shift: shift && !mac,
            ..PERSON
        },
    }
}

pub(super) fn stroke(rt: &mut Runtime<Window>, event: rune::KeyEvent) {
    rt.key(event.clone());
    rt.key_up(event);
    rt.frame(0.016);
}

pub(super) fn types(rt: &mut Runtime<Window>, text: &str) {
    for letter in text.chars() {
        stroke(
            rt,
            rune::KeyEvent {
                key: rune::Key::Text(letter.to_string()),
                mods: PERSON,
            },
        );
    }
}

/// Waits until the screen shows what the shell printed, which leaves its cursor at `column`.
fn until_cursor_at(rt: &mut Runtime<Window>, column: usize) {
    until(rt, "what the shell printed", |rt| {
        rt.find("terminal-cursor").is_some() && {
            let [left, ..] = rect(rt, "terminal-grid");
            let [cursor, _, cell, _] = rect(rt, "terminal-cursor");
            ((cursor - left) / cell).round() == column as f32
        }
    });
}

fn on_terminal(rt: &Runtime<Window>) -> bool {
    focused(rt).is_some_and(|key| key.starts_with("terminal-screen-"))
}

/// What the screen shows, as copying all of it gives.
fn screen(rt: &mut Runtime<Window>) -> String {
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    menu(rt);
    rt.click("terminal-selectAll");
    let mut text = String::new();
    until(rt, "a selection to copy", |rt| {
        menu(rt);
        if element(rt, "terminal-copy").disabled {
            press(rt, rune::Key::Escape);
            return false;
        }
        rt.click("terminal-copy");
        rt.frame(0.016);
        text = clipboard
            .content()
            .map(|content| content.text().to_owned())
            .unwrap_or_default();
        !text.is_empty()
    });
    text
}

fn menu(rt: &mut Runtime<Window>) {
    let [left, top, _, h] = rect(rt, "terminal-body");
    let (right_of_quote_bar, y) = (left + 200., top + h / 2.);
    rt.pointer_move(right_of_quote_bar, y);
    rt.secondary_down(right_of_quote_bar, y);
    rt.secondary_up(right_of_quote_bar, y);
    until(rt, "the terminal's menu", |rt| {
        rt.find("terminal-copy").is_some()
    });
}

/// A thread whose empty Terminal tab just started a shell that is ready to type in.
fn started() -> (Runtime<Window>, Receiver<Value>, Shell) {
    let shell = Shell::new();
    let (mut rt, rx) = header_on(shell.runtime());
    open_surface(&mut rt, "surface-terminal");
    let list = rx.try_recv().unwrap();
    reply(&mut rt, &list, json!({"terminals": []}));
    let open = rx.try_recv().expect("an empty thread starts a shell");
    assert_eq!(open["params"]["id"], "terminal.open");
    assert!(rx.try_recv().is_err());
    reply(&mut rt, &open, session(17));
    let stream = shell.next(&mut rt, "terminal.output");
    assert_eq!(
        stream["params"]["input"],
        json!({"threadId": "t", "terminalId": 17, "claimIfFree": true})
    );
    until(&mut rt, "the keyboard in the terminal", |rt| {
        on_terminal(rt)
    });
    shell.says(snapshot(&session(17), Some("controller"), "$ "));
    let resize = shell.next(&mut rt, "terminal.resize");
    let size = &resize["params"]["input"];
    assert!(size["cols"].as_u64() > Some(20) && size["rows"].as_u64() > Some(10));
    shell.accepts(&resize);
    (rt, rx, shell)
}

#[test]
fn keys_reach_the_shell_in_order_and_take_none_of_the_apps_shortcuts() {
    let (mut rt, _rx, shell) = started();
    types(&mut rt, "l");
    let first = shell.next(&mut rt, "terminal.write");
    assert_eq!(first["params"]["input"]["data"], "l");
    types(&mut rt, "s");
    press(&mut rt, rune::Key::Enter);
    shell.silent(&mut rt);
    shell.accepts(&first);
    shell.hears(&mut rt, "s\r");

    let sidebar = rt.find("sidebar-resize").is_some();
    for (letter, sent) in [
        ('c', "\u{3}"),
        ('b', "\u{2}"),
        ('w', "\u{17}"),
        ('r', "\u{12}"),
    ] {
        stroke(&mut rt, ctrl(letter, false));
        shell.hears(&mut rt, sent);
    }
    assert_eq!(rt.find("sidebar-resize").is_some(), sidebar);
    press(&mut rt, rune::Key::Tab);
    press(&mut rt, rune::Key::Escape);
    press(&mut rt, rune::Key::Up);
    shell.hears(&mut rt, "\t\u{1b}\u{1b}[A");
    assert!(on_terminal(&rt));

    rt.ime(rune::Ime::Preedit("~".into(), Some((1, 1)), vec![]));
    rt.frame(0.016);
    rt.ime(rune::Ime::Commit("ã".into()));
    shell.hears(&mut rt, "ã");

    stroke(&mut rt, app('j', false));
    rt.frame(0.5);
    assert!(rt.find("terminal-view").is_none(), "its own key closes it");
    shell.next(&mut rt, "closed");
}

#[test]
fn output_draws_scrolls_back_and_is_found_and_copied() {
    let (mut rt, _rx, shell) = started();
    assert!(rt.find("terminal-scrollbar-thumb").is_none());
    let lines: String = (1..=300).map(|line| format!("line {line}\r\n")).collect();
    shell.prints(&lines);
    until(&mut rt, "the scrollbar", |rt| {
        rt.find("terminal-scrollbar-thumb").is_some()
    });
    let bottom = rect(&rt, "terminal-scrollbar-thumb")[1];
    let page_up = rune::KeyEvent {
        key: rune::Key::PageUp,
        mods: rune::Mods {
            shift: true,
            ..PERSON
        },
    };
    stroke(&mut rt, page_up);
    until(&mut rt, "older output", |rt| {
        rect(rt, "terminal-scrollbar-thumb")[1] < bottom - 1.
    });
    shell.silent(&mut rt);

    stroke(&mut rt, app('f', true));
    until(&mut rt, "Find", |rt| rt.find("terminal-find-bar").is_some());
    let field = focused(&rt).unwrap();
    rt.paste("line 137");
    until(&mut rt, "the match", |rt| shows(rt, "1 / 1"));
    assert!(rt.find("terminal-hit-0").is_some());
    assert_eq!(focused(&rt), Some(field));
    press(&mut rt, rune::Key::Escape);
    until(&mut rt, "the keyboard back in the terminal", |rt| {
        on_terminal(rt)
    });
    assert!(rt.find("terminal-find-bar").is_none());
    let copied = screen(&mut rt);
    assert!(copied.contains("line 1\n") && copied.contains("line 300"));
}

#[cfg(not(target_os = "macos"))]
#[test]
fn ctrl_c_copies_a_selection_and_ctrl_v_pastes_and_otherwise_both_reach_the_shell() {
    let (mut rt, _rx, shell) = started();
    shell.prints("copy me");
    until_cursor_at(&mut rt, "$ copy me".len());
    let copied = screen(&mut rt);
    assert!(copied.contains("$ copy me"));
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    stroke(&mut rt, ctrl('c', false));
    shell.silent(&mut rt);
    assert_eq!(clipboard.content().unwrap().text(), copied);
    stroke(&mut rt, ctrl('c', false));
    shell.hears(&mut rt, "\u{3}");

    rt.update(|_, tx| tx.copy("echo pasted"));
    stroke(&mut rt, ctrl('v', false));
    shell.hears(&mut rt, "echo pasted");
    rt.use_clipboard(&rune::clipboard::memory());
    stroke(&mut rt, ctrl('v', false));
    shell.hears(&mut rt, "\u{16}");
}

#[test]
fn the_menu_opens_at_the_pointer() {
    let (mut rt, _rx, _shell) = started();
    let [x, y, w, h] = rect(&rt, "terminal-body");
    for (x, y) in [(x + 60., y + 60.), (x + w - 260., y + h / 2.)] {
        rt.pointer_move(x, y);
        rt.secondary_down(x, y);
        rt.secondary_up(x, y);
        until(&mut rt, "the terminal's menu", |rt| {
            rt.find("terminal-actions").is_some()
        });
        rt.frame(0.3);
        let [left, top, ..] = rect(&rt, "terminal-actions");
        assert!(
            (left - x).abs() < 2. && (top - y).abs() < 2.,
            "it is at {left}, {top}, not {x}, {y}"
        );
        press(&mut rt, rune::Key::Escape);
        until(&mut rt, "the menu gone", |rt| {
            rt.find("terminal-actions").is_none()
        });
    }
    menu(&mut rt);
    rt.click("terminal-find");
    until(&mut rt, "Find", |rt| rt.find("terminal-find-bar").is_some());
}

#[test]
fn what_the_shell_printed_is_quoted_in_the_message() {
    let (mut rt, rx, shell) = started();
    shell.prints("error: (1 + 1)");
    until_cursor_at(&mut rt, "$ error: (1 + 1)".len());
    menu(&mut rt);
    assert!(element(&rt, "terminal-quote").disabled);
    press(&mut rt, rune::Key::Escape);
    let cell = rect(&rt, "terminal-cursor");
    let grid = rect(&rt, "terminal-grid");
    let line = grid[1] + cell[3] / 2.;
    let from = grid[0] + 2.2 * cell[2];
    rt.pointer_down(from, line);
    rt.frame(0.016);
    rt.pointer_move(from + 20. * cell[2], line);
    until(&mut rt, "the selection", |rt| {
        rt.elements().iter().any(|e| {
            e.key
                .as_deref()
                .is_some_and(|key| key.starts_with("terminal-selection-"))
        })
    });
    for _ in 0..10 {
        rt.frame(0.016);
    }
    assert!(rt.find("terminal-quote-bar").is_none(), "still selecting");
    rt.pointer_up(from + 20. * cell[2], line);
    until(&mut rt, "Quote", |rt| {
        rt.find("terminal-quote-bar").is_some()
    });
    rt.frame(0.1);
    let bar = rect(&rt, "terminal-quote-bar");
    let below = bar[1] - (grid[1] + cell[3]);
    assert!((0. ..12.).contains(&below), "it is {below} under the line");
    assert!((bar[0] - from).abs() < cell[2], "{bar:?} is not at {from}");

    rt.click("terminal-quote-selection");
    until(&mut rt, "the quote", |rt| {
        rt.state
            .text_fields
            .get("composer-t")
            .is_some_and(|edit| edit.text.contains("error: (1 + 1)"))
    });
    until(&mut rt, "the bar gone", |rt| {
        rt.find("terminal-quote-bar").is_none()
    });
    assert_eq!(focused(&rt).as_deref(), Some("composer-t"));
    rt.paste("Fix it");
    rt.frame(0.1);
    rt.click("composer-t-citation-0");
    until(&mut rt, "the comment box", |rt| {
        rt.find("citation-editor").is_some()
    });
    rt.paste("Why?");
    rt.click("citation-save");
    rt.frame(0.1);
    rt.click("send");
    let send = next_call(&rx, "threads.send");
    assert_eq!(
        send["params"]["input"]["text"],
        "[Terminal quote](un-terminal://v1/?text=error%3A%20%281%20%2B%201%29&comment=Why%3F) Fix it"
    );
}

#[test]
fn a_drag_held_at_an_edge_selects_what_is_past_it() {
    let (mut rt, _rx, shell) = started();
    let lines: Vec<_> = (1..=60).map(|n| format!("line {n}.")).collect();
    shell.prints(&lines.join("\r\n"));
    until_cursor_at(&mut rt, "line 60.".len());
    let cell = rect(&rt, "terminal-cursor");
    let grid = rect(&rt, "terminal-grid");
    let end = grid[0] + 7.5 * cell[2];
    rt.pointer_down(end, cell[1] + cell[3] / 2.);
    rt.frame(0.016);
    rt.pointer_move(end, grid[1] + cell[3] / 2.);
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    until(&mut rt, "the first line selected", |rt| {
        stroke(rt, app('c', true));
        let copied = clipboard.content();
        copied.is_some_and(|content| content.text().contains("line 1.\n"))
    });
}

#[test]
fn a_subagents_terminal_offers_quote_only_when_it_takes_messages() {
    for (source, takes_messages) in [("mcp", true), ("provider", false)] {
        let shell = Shell::new();
        let (mut rt, rx) = shell.runtime();
        let thread = connect(&mut rt, &rx);
        let subagent = json!({"id": "t", "creationSource": source,
            "modelSelection": {"instanceId": "agent", "model": "demo"},
            "lineage": {"parentThreadId": "parent", "relationshipToParent": "subagent"}});
        deliver(
            &mut rt,
            &thread,
            json!({"kind": "snapshot", "projection": {"thread": subagent, "runs": [], "visibleTurnItems": []}}),
        );
        open_surface(&mut rt, "surface-terminal");
        let list = next_call(&rx, "terminal.list");
        reply(&mut rt, &list, json!({"terminals": [session(17)]}));
        menu(&mut rt);
        assert_eq!(rt.find("composer-t").is_some(), takes_messages, "{source}");
        assert_eq!(
            rt.find("terminal-quote").is_some(),
            takes_messages,
            "{source}"
        );
    }
}

#[test]
fn quote_is_gone_while_the_terminal_covers_the_message() {
    let (mut rt, _rx, shell) = started();
    shell.prints("copy me");
    rt.click("panel-expand");
    until(&mut rt, "the terminal over the thread", |rt| {
        rt.find("composer-t").is_none() && rt.find("terminal-cursor").is_some()
    });
    menu(&mut rt);
    rt.click("terminal-selectAll");
    until(&mut rt, "the menu to close", |rt| {
        rt.find("terminal-copy").is_none()
    });
    menu(&mut rt);
    until(&mut rt, "the selection", |rt| {
        !element(rt, "terminal-copy").disabled
    });
    assert!(rt.find("terminal-quote").is_none());
    assert!(rt.find("terminal-quote-bar").is_none());
}

#[test]
fn a_watcher_types_only_after_taking_control_and_stops_when_it_loses_it() {
    let shell = Shell::new();
    let (mut rt, rx) = header_on(shell.runtime());
    open_surface(&mut rt, "surface-terminal");
    let mut agents = session(42);
    agents["openedBy"] = json!("agent");
    reply(
        &mut rt,
        &rx.try_recv().unwrap(),
        json!({"terminals": [agents]}),
    );
    let stream = shell.next(&mut rt, "terminal.output");
    assert_eq!(
        stream["params"]["input"],
        json!({"threadId": "t", "terminalId": 42})
    );
    shell.says(snapshot(&agents, None, "agent at work"));
    until(&mut rt, "Take control", |rt| {
        rt.find("terminal-control").is_some()
    });
    rt.click("terminal-body");
    types(&mut rt, "rm");
    shell.silent(&mut rt);

    rt.click("terminal-control");
    let control = shell.next(&mut rt, "terminal.control");
    assert_eq!(control["params"]["input"]["attachmentId"], "ours");
    assert!(control["params"]["input"]["cols"].as_u64().is_some());
    shell.accepts(&control);
    shell.says(json!({"type": "controller", "attachmentId": "ours"}));
    until(&mut rt, "control", |rt| {
        rt.find("terminal-control").is_none() && on_terminal(rt)
    });
    types(&mut rt, "a");
    shell.hears(&mut rt, "a");

    shell.says(json!({"type": "controller", "attachmentId": "theirs"}));
    until(&mut rt, "who took it", |rt| shows(rt, "In use elsewhere"));
    types(&mut rt, "b");
    shell.silent(&mut rt);
}

#[test]
fn a_paste_of_several_lines_asks_before_the_shell_runs_them() {
    let (mut rt, _rx, shell) = started();
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    rt.update(|_, tx| tx.copy("echo one\necho two\n"));
    let ask = |rt: &mut Runtime<Window>| {
        stroke(rt, app('v', true));
        until(rt, "the question", |rt| {
            rt.find("terminal-paste-dialog-confirm").is_some()
        });
        assert!(shows(rt, "Paste 2 lines?") && shows(rt, "echo two"));
    };
    ask(&mut rt);
    rt.click("terminal-paste-dialog-cancel");
    until(&mut rt, "the question gone", |rt| {
        rt.find("terminal-paste-dialog-confirm").is_none() && on_terminal(rt)
    });
    shell.silent(&mut rt);
    ask(&mut rt);
    rt.click("terminal-paste-dialog-confirm");
    shell.hears(&mut rt, "echo one\recho two");

    shell.prints("\u{1b}[?2004h");
    rt.update(|_, tx| tx.copy("a\nb"));
    until(&mut rt, "a paste the program asked to have whole", |rt| {
        stroke(rt, app('v', true));
        let asked = rt.find("terminal-paste-dialog-cancel").is_some();
        if asked {
            rt.click("terminal-paste-dialog-cancel");
            rt.frame(0.3);
        }
        !asked
            && shell.calls.try_recv().is_ok_and(|call| {
                let pasted = input(&call)["data"].as_str() == Some("\u{1b}[200~a\nb\u{1b}[201~");
                shell.accepts(&call);
                pasted
            })
    });
}

/// Opens another terminal from the tabs' menu. `running` is what the kernel then says runs.
fn another(rt: &mut Runtime<Window>, rx: &Receiver<Value>, running: &[Value]) {
    rt.click("panel-new");
    rt.frame(0.2);
    assert!(
        rt.find("terminal-view").is_some(),
        "the menu opens over the tab"
    );
    rt.click("surface-terminal");
    let list = rx.try_recv().unwrap();
    assert_eq!(list["params"]["id"], "terminal.list");
    reply(rt, &list, json!({ "terminals": running }));
}

/// Presses the × of a tab and answers what its shell is doing.
fn close_tab(rt: &mut Runtime<Window>, rx: &Receiver<Value>, tab: &str, shell: Value) {
    rt.click(&format!("panel-close-{tab}"));
    let list = rx.try_recv().unwrap();
    assert_eq!(list["params"]["id"], "terminal.list");
    reply(rt, &list, json!({"terminals": [shell]}));
    rt.frame(0.2);
}

fn doing(id: u32, busy: bool) -> Value {
    let mut session = session(id);
    session["busy"] = json!(busy);
    session
}

#[test]
fn closing_a_tab_ends_its_shell_and_asks_only_while_a_command_runs() {
    let (mut rt, rx, shell) = started();
    close_tab(&mut rt, &rx, "terminal-1", doing(17, true));
    assert!(rt.find("terminal-end-dialog").is_some() && rx.try_recv().is_err());
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(rt.find("terminal-end-confirm").is_none() && rx.try_recv().is_err());
    until(&mut rt, "the keyboard back in the terminal", |rt| {
        on_terminal(rt)
    });

    shell.says(json!({"type": "exited", "exitCode": 3}));
    until(&mut rt, "how it ended", |rt| {
        shows(rt, "Session ended with code 3")
    });
    rt.click("terminal-restart");
    rt.frame(0.2);
    let open = rx.try_recv().unwrap();
    assert_eq!(open["params"]["id"], "terminal.open");
    reply(&mut rt, &open, session(18));
    shell.next(&mut rt, "closed");
    let stream = shell.next(&mut rt, "terminal.output");
    assert_eq!(stream["params"]["input"]["terminalId"], 18);
    assert!(rt.find("panel-tab-terminal-2").is_none());

    let ends = |rt: &mut Runtime<Window>, id: u32| {
        let close = rx.try_recv().unwrap();
        assert_eq!(
            close["params"],
            json!({"id": "terminal.close", "input": {"threadId": "t", "terminalId": id}})
        );
        reply(rt, &close, json!({}));
        rt.frame(0.4);
    };
    another(&mut rt, &rx, &[session(18)]);
    let open = rx.try_recv().unwrap();
    reply(&mut rt, &open, session(19));
    rt.frame(0.2);
    rx.try_iter().for_each(drop);
    close_tab(&mut rt, &rx, "terminal-1", doing(18, false));
    assert!(rt.find("terminal-end-dialog").is_none());
    ends(&mut rt, 18);
    assert!(rt.find("panel-tab-terminal-1").is_none());
    assert!(rt.find("panel-tab-terminal-2").is_some());

    close_tab(&mut rt, &rx, "terminal-2", doing(19, true));
    rt.click("terminal-end-confirm");
    rt.frame(0.2);
    ends(&mut rt, 19);
    assert!(rt.find("panel").is_none());
}

#[test]
fn a_new_terminal_starts_a_shell_unless_one_runs_that_no_tab_shows() {
    let (mut rt, rx, shell) = started();
    another(&mut rt, &rx, &[session(17)]);
    let open = rx.try_recv().unwrap();
    assert_eq!(open["params"]["id"], "terminal.open");
    reply(&mut rt, &open, session(23));
    shell.next(&mut rt, "closed");
    let stream = shell.next(&mut rt, "terminal.output");
    assert_eq!(stream["params"]["input"]["terminalId"], 23);
    types(&mut rt, "ls");
    shell.silent(&mut rt);
    shell.says(snapshot(&session(23), Some("controller"), ""));
    let resize = shell.next(&mut rt, "terminal.resize");
    shell.accepts(&resize);
    shell.hears(&mut rt, "ls");

    let mut agents = session(42);
    agents["openedBy"] = json!("agent");
    another(&mut rt, &rx, &[session(17), session(23), agents]);
    assert!(rx.try_recv().is_err(), "it shows the agent's shell");
    shell.next(&mut rt, "closed");
    let stream = shell.next(&mut rt, "terminal.output");
    assert_eq!(stream["params"]["input"]["terminalId"], 42);
    assert!(rt.find("panel-tab-terminal-3").is_some());
}

/// How far the cursor is into its line, on the only terminal in the window.
fn cursor_at(rt: &Runtime<Window>) -> Option<f32> {
    let elements = rt.elements();
    let found = |key: &str| -> Vec<f32> {
        elements
            .iter()
            .filter(|e| e.key.as_deref() == Some(key))
            .map(|e| e.rect[0])
            .collect()
    };
    let one = |key: &str| {
        let all = found(key);
        assert_eq!(all.len(), 1, "{key}");
        all[0]
    };
    one("terminal-view");
    let left = one("terminal-grid");
    found("terminal-cursor").first().map(|x| x - left)
}

#[test]
fn a_tab_comes_back_without_an_empty_frame() {
    let (mut rt, rx, shell) = started();
    let typed = |rt: &mut Runtime<Window>| cursor_at(rt).is_some_and(|x| x > 10.);
    until(&mut rt, "the first prompt", typed);
    another(&mut rt, &rx, &[session(17)]);
    let open = rx.try_recv().unwrap();
    let mut new = session(23);
    new["title"] = json!("bash");
    reply(&mut rt, &open, new.clone());
    shell.next(&mut rt, "closed");
    shell.next(&mut rt, "terminal.output");
    shell.says(snapshot(&new, Some("controller"), "second "));
    until(&mut rt, "the second prompt", |rt| {
        cursor_at(rt).is_some_and(|x| x > 40.)
    });

    rt.click("panel-tab-terminal-1");
    rt.frame(0.016);
    assert!(typed(&mut rt), "it came back empty");
}

#[test]
fn a_recorded_terminal_answers_what_is_typed() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.click("right-panel");
    rt.frame(0.45);
    rt.click("surface-terminal");
    until(&mut rt, "the keyboard in the terminal", |rt| {
        on_terminal(rt)
    });
    types(&mut rt, "echo hallo");
    press(&mut rt, rune::Key::Enter);
    until(&mut rt, "the answer", |rt| {
        let text = screen(rt);
        text.contains("$ echo hallo\nhallo")
    });
}

#[test]
fn an_agents_own_sign_in_runs_over_settings_and_rechecks_the_agent_however_it_ends() {
    let shell = Shell::new();
    let (mut rt, rx) = header_on(shell.runtime());
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for (name, value) in [
        (
            "machines.status",
            json!({"machine":"local","name":"Studio"}),
        ),
        ("spaces.current", json!({"space":{"name":"Personal"}})),
        ("machines.links", json!({"links":[]})),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, name), value);
    }
    reply(&mut rt, &list, json!([]));
    reply(&mut rt, &ui, standard_settings_ui());
    let click = |rt: &mut Runtime<Window>, key: &str| {
        rt.click(key);
        rt.frame(0.2);
    };
    click(&mut rt, "settings-nav-providers");
    let signed_out = json!([{"id": "claudeAgent", "name": "Claude Code", "driver": "claudeAgent",
        "installed": true, "available": false, "auth": {"status": "unauthenticated"},
        "terminalSignIn": true, "canLogout": true, "models": [],
        "authMethods": [
            {"id": "claudeai", "name": "Claude subscription", "type": "agent"},
            {"id": "console", "name": "Anthropic Console", "type": "agent"}]}]);
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        signed_out.clone(),
    );
    assert!(rt.find("provider-copy-command").is_none());

    let sign_in = |rt: &mut Runtime<Window>, id: u32| {
        let open = next_page_rpc(&rx, "terminal.openSignIn");
        assert_eq!(input(&open)["instanceId"], "claudeAgent");
        assert_eq!(input(&open)["methodId"], "claudeai");
        let mut terminal = session(id);
        terminal["threadId"] = json!("sign-in:claudeAgent");
        reply(rt, &open, terminal.clone());
        until(rt, "the sign-in's output", |rt| {
            rt.frame(0.016);
            shell
                .calls
                .try_recv()
                .is_ok_and(|call| name(&call) == "terminal.output")
        });
        shell.says(snapshot(&terminal, Some("controller"), "Paste code here"));
    };
    click(&mut rt, "provider-sign-in");
    sign_in(&mut rt, 5);
    until(&mut rt, "the keyboard in the sign-in", |rt| on_terminal(rt));
    shell.says(json!({"type": "exited", "exitCode": 1}));
    until(&mut rt, "a way to try again", |rt| shows(rt, "Try again"));
    let recheck = next_page_rpc(&rx, "agent-claude.refresh");
    reply(&mut rt, &recheck, json!([]));
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), signed_out);
    assert!(rt.find("provider-sign-in-terminal").is_some());

    click(&mut rt, "terminal-restart");
    let close = next_page_rpc(&rx, "terminal.close");
    assert_eq!(
        *input(&close),
        json!({"threadId": "sign-in:claudeAgent", "terminalId": 5})
    );
    sign_in(&mut rt, 6);
    shell.says(json!({"type": "exited", "exitCode": 0}));
    until(&mut rt, "the sign-in to close", |rt| {
        rt.find("provider-sign-in-terminal").is_none()
    });
    next_page_rpc(&rx, "terminal.close");
    assert_eq!(
        *input(&next_page_rpc(&rx, "agent-claude.refresh")),
        json!({}),
        "no setting changed, so only a full check finds the new sign-in"
    );
}

#[test]
fn a_linked_machines_agent_signs_in_there() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for (name, value) in [
        (
            "machines.status",
            json!({"machine":"local","name":"Studio"}),
        ),
        ("spaces.current", json!({"space":{"name":"Personal"}})),
        (
            "machines.links",
            json!({"links":[{"machine":"remote","name":"mini","label":"mini","level":"full-access"}]}),
        ),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, name), value);
    }
    reply(&mut rt, &list, json!([]));
    reply(&mut rt, &ui, standard_settings_ui());
    let there = |rt: &mut Runtime<Window>, command: &str, output: Value| {
        let call = rx
            .try_iter()
            .find(|call| name(call) == command)
            .unwrap_or_else(|| panic!("expected {command} there"));
        reply(rt, &call, json!({"machine":"remote","output":output}));
        input(&call).clone()
    };
    there(&mut rt, "settings.list", json!([]));
    for key in [
        "settings-nav-providers",
        "settings-machine",
        "settings-machine-1",
    ] {
        rt.click(key);
        rt.frame(0.2);
    }
    there(&mut rt, "settings.ui", standard_settings_ui());
    there(
        &mut rt,
        "threads.providers",
        json!([{"id": "claudeAgent", "name": "Claude Code", "driver": "claudeAgent",
            "installed": true, "available": true, "auth": {"status": "authenticated"},
            "terminalSignIn": true, "canLogout": true, "models": []}]),
    );
    there(&mut rt, "threads.signIns", json!([]));
    rt.frame(0.2);
    assert!(
        rt.find("provider-sign-out").is_none(),
        "a link can't sign an account out"
    );
    rt.click("provider-change-account");
    rt.frame(0.2);
    assert_eq!(
        there(&mut rt, "terminal.openSignIn", session(5))["instanceId"],
        "claudeAgent"
    );
}
