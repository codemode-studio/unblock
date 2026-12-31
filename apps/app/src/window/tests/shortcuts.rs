fn shortcut_snapshot(edit: impl FnOnce(&mut Vec<Value>)) -> Value {
    let mut snapshot: Value =
        serde_json::from_str(include_str!("../../../fixtures/shortcuts.bindings.json")).unwrap();
    edit(snapshot["bindings"].as_array_mut().unwrap());
    snapshot
}

fn rebound(command: &str, key: char) -> Value {
    shortcut_snapshot(|bindings| {
        let binding = bindings
            .iter_mut()
            .find(|binding| binding["command"] == command)
            .unwrap();
        binding["key"] = json!(format!("mod+{key}"));
        binding["shortcut"]["key"] = json!(key.to_string());
        binding["source"] = json!("custom");
    })
}

fn sidebar_width(rt: &mut Runtime<Window>) -> f32 {
    rt.frame(0.5);
    rect(rt, "sidebar-clip")[2].round()
}

fn finding(rt: &Runtime<Window>) -> bool {
    rt.elements()
        .iter()
        .any(|e| !e.exiting && e.key.as_deref().is_some_and(|key| key.starts_with("find-")))
}

#[test]
fn a_rebound_key_runs_its_command_and_the_old_key_stops() {
    let mut rt = desktop_runtime();
    chord(&mut rt, 'b', rune::Mods::default());
    assert_eq!(sidebar_width(&mut rt), 8., "the default key hides the sidebar");
    chord(&mut rt, 'b', rune::Mods::default());
    assert_eq!(sidebar_width(&mut rt), 280.);

    rt.update(|window, _| window.set_shortcuts(&rebound("sidebar.toggle", 'e')));
    rt.frame(0.016);
    chord(&mut rt, 'b', rune::Mods::default());
    assert_eq!(sidebar_width(&mut rt), 280., "the old key no longer runs it");
    chord(&mut rt, 'e', rune::Mods::default());
    assert_eq!(sidebar_width(&mut rt), 8., "the new key does");
}

/// The rows whose shortcut shows without a hover, from top to bottom.
fn hinted(rt: &Runtime<Window>) -> Vec<String> {
    let mut shown: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.opacity > 0.99)
        .filter_map(|e| {
            let key = e.key.as_deref()?;
            let row = key
                .strip_prefix("nav-shortcut-")
                .or_else(|| key.strip_prefix("thread-shortcut-"))?;
            Some((e.rect[1], row.to_owned()))
        })
        .collect();
    shown.sort_by(|a, b| a.0.total_cmp(&b.0));
    shown.into_iter().map(|(_, row)| row).collect()
}

fn hold(rt: &mut Runtime<Window>, mods: rune::Mods) {
    rt.update(|window, tx| modifiers(window, mods, tx));
    rt.frame(0.016);
}

#[test]
fn holding_the_modifier_shows_where_its_shortcuts_lead() {
    let mut rt = desktop_runtime();
    hold(&mut rt, rune::Mods::CMD);
    rt.frame(0.1);
    assert_eq!(hinted(&rt), [""; 0], "a quick shortcut never flashes them");
    rt.frame(0.1);
    rt.frame(0.016);
    let rows = hinted(&rt);
    assert_eq!(rows[..2], ["inbox", "automations"]);
    let threads = &rows[2..];
    assert_eq!(threads.len(), 6, "every thread on the list, and nothing else: {rows:?}");
    assert!(rt.find("inbox-count").is_none(), "the keys take the count's place");

    chord(&mut rt, '3', rune::Mods::default());
    rt.frame(0.1);
    let third = format!("selection-{}", threads[2]);
    assert!(rt.find(&third).is_some(), "the third row is the one its key opens");

    hold(&mut rt, rune::Mods::CMD | rune::Mods::SHIFT);
    assert_eq!(hinted(&rt), [""; 0], "another chord's modifiers lead elsewhere");
    hold(&mut rt, rune::Mods::CMD);
    assert_eq!(hinted(&rt), rows);
    hold(&mut rt, rune::Mods::NONE);
    assert_eq!(hinted(&rt), [""; 0]);
    assert!(rt.find("inbox-count").is_some());
}

#[test]
fn a_live_sidebar_follows_the_held_modifier() {
    let (mut rt, _rx, _) = active_thread();
    hold(&mut rt, rune::Mods::CMD);
    rt.frame(0.3);
    rt.frame(0.016);
    assert!(hinted(&rt).contains(&"t".to_owned()), "{:?}", hinted(&rt));
    hold(&mut rt, rune::Mods::NONE);
    assert_eq!(hinted(&rt), [""; 0]);
}

#[test]
fn holding_the_modifier_in_a_terminal_shows_no_shortcuts() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.frame(0.5);
    chord(&mut rt, 'j', rune::Mods::default());
    rt.frame(0.1);
    assert!(focused(&rt).is_some_and(|key| key.starts_with("terminal-screen-")));
    hold(&mut rt, rune::Mods::CMD);
    rt.frame(0.3);
    rt.frame(0.016);
    assert_eq!(hinted(&rt), [""; 0]);
}

#[test]
fn a_condition_keeps_find_out_of_a_focused_terminal() {
    let mut rt = desktop_runtime();
    rt.click("thread-003");
    rt.frame(0.5);
    chord(&mut rt, 'j', rune::Mods::default());
    assert!(
        rt.find("terminal-view").is_some(),
        "the terminal key opens the terminal"
    );
    rt.frame(0.1);
    assert!(focused(&rt).is_some_and(|key| key.starts_with("terminal-screen-")));
    chord(&mut rt, 'f', rune::Mods::default());
    rt.frame(0.1);
    let own = cfg!(target_os = "macos");
    assert_eq!(finding(&rt), own, "Ctrl+F is the shell's, ⌘F finds in it");
    if own {
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
    }

    rt.update(|_, tx| tx.focus("composer-thread-003", false));
    rt.frame(0.016);
    chord(&mut rt, 'f', rune::Mods::default());
    assert!(finding(&rt), "outside the prompt the same key opens Find");

    chord(&mut rt, 'j', rune::Mods::default());
    assert!(rt.find("terminal-view").is_none(), "and its key closes it");
}

#[test]
fn the_palette_lists_what_can_run_now_filters_and_runs_it() {
    let (mut rt, rx) = live_header();
    chord(&mut rt, 'k', rune::Mods::default());
    assert!(rt.find("page-palette").is_some());
    let [_, top, _, unfiltered] = rect(&rt, "page-palette");
    let fields = rt
        .elements()
        .into_iter()
        .filter(|e| {
            let ours = e.key.as_deref().is_some_and(|key| key.starts_with("palette-"));
            !e.exiting && e.role == "textbox" && ours
        })
        .map(|e| e.rect[1] - top)
        .collect::<Vec<_>>();
    assert!(
        matches!(fields[..], [offset] if offset < 48.),
        "the palette is one search field in its first row: {fields:?}"
    );
    assert!(focused(&rt).is_some_and(|key| key == "palette-query"));
    assert!(!shows(&rt, "Commands"), "with no title row above it");
    assert!(unfiltered <= 460.);
    let listing = rx.try_recv().expect("list the kernel's commands");
    assert_eq!(listing["method"], "command.list");
    assert_eq!(listing["params"], json!({"schemas": "input", "expose": "palette"}));
    let entry = |id: &str, title: &str, access: &str, required: Value| {
        json!({
            "id": id, "extensionId": "x", "title": title, "access": access,
            "expose": ["palette", "cli"],
            "input": {"type": "object", "properties": {}, "required": required}
        })
    };
    reply(
        &mut rt,
        &listing,
        json!([
            entry("inbox.refresh", "Refresh the inbox", "write", json!([])),
            entry("threads.send", "Send a message", "write", json!(["threadId", "text"])),
            entry("settings.list", "List settings", "read", json!([])),
        ]),
    );
    assert!(rt.find("palette-inbox.refresh").is_some());
    assert!(
        rt.find("palette-threads.send").is_none() && rt.find("palette-settings.list").is_none(),
        "only actions whose inputs are satisfied are listed"
    );
    assert!(rt.find("palette-commandPalette.toggle").is_none());
    assert!(rt.find("palette-projectSearch.toggle").is_none());
    let rows = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.role == "menuitem")
        .filter_map(|e| e.key.filter(|key| key.starts_with("palette-")))
        .collect::<Vec<_>>();
    assert_eq!(
        rows.first().map(String::as_str),
        Some("palette-chat.new"),
        "the most useful action leads: {rows:?}"
    );
    assert!(
        !rows.iter().any(|key| key.contains(".jump.")),
        "numbered jumps stay on their keys: {rows:?}"
    );
    assert_eq!(
        rows.last().map(String::as_str),
        Some("palette-inbox.refresh"),
        "the kernel's commands follow the desktop's: {rows:?}"
    );
    assert!(
        rt.find("palette-preview.refresh").is_none(),
        "an action no view on screen handles is not offered"
    );

    rt.paste("sidebar");
    rt.frame(0.2);
    let search = next_page_rpc(&rx, "threads.search");
    assert!(rt.find("palette-sidebar.toggle").is_some() && rt.find("palette-chat.new").is_none());
    let height = rect(&rt, "page-palette")[3];
    let [_, row_top, _, row_height] = rect(&rt, "palette-sidebar.toggle");
    let footer_top = rect(&rt, "palette-footer")[1];
    assert!(
        height < unfiltered && footer_top - 1. - (row_top + row_height) <= 8.,
        "the list ends where its results do, above the footer"
    );
    assert!(shows(&rt, if cfg!(target_os = "macos") { "⌘B" } else { "Ctrl B" }));
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    assert!(rt.find("page-palette").is_some(), "Enter waits for the thread matches");
    reply(&mut rt, &search, json!({"matches": []}));
    rt.frame(0.5);
    assert!(rt.find("page-palette").is_none());
    assert_eq!(sidebar_width(&mut rt), 8., "Enter ran the first match");

    chord(&mut rt, 'b', rune::Mods::default());
    chord(&mut rt, 'k', rune::Mods::default());
    assert!(rx.try_recv().is_ok_and(|call| call["method"] == "command.list"));
    rt.paste("refresh");
    rt.frame(0.2);
    let _ = next_page_rpc(&rx, "threads.search");
    rt.click("palette-inbox.refresh");
    rt.frame(0.2);
    let refresh = next_page_rpc(&rx, "inbox.refresh");
    assert_eq!(refresh["params"]["input"], json!({}));
    assert!(rt.find("page-palette").is_some(), "it stays until the kernel answers");
    fail_page_rpc(&mut rt, &refresh, "No code host is signed in.");
    assert!(shows(&rt, "No code host is signed in."));
    rt.frame(0.2);
    let failed = rect(&rt, "page-palette");
    rt.click("palette-inbox.refresh");
    rt.frame(0.2);
    let again = next_page_rpc(&rx, "inbox.refresh");
    assert!(
        shows(&rt, "No code host is signed in.") && rect(&rt, "page-palette") == failed,
        "running it again keeps the last error in place until the kernel answers"
    );
    reply(&mut rt, &again, json!({}));
    assert!(rt.find("page-palette").is_none());
}

#[test]
fn palette_binds_active_thread_context_confirms_destructive_commands_and_opens_submenus() {
    let (mut rt, rx) = live_header();
    chord(&mut rt, 'k', rune::Mods::default());
    let listing = rx.try_recv().expect("list kernel commands");
    let entry = |id: &str, title: &str, access: &str, required: Value, properties: Value| {
        json!({
            "id": id, "extensionId": "threads", "title": title, "access": access,
            "expose": ["palette", "cli"],
            "input": {"type": "object", "properties": properties, "required": required}
        })
    };
    reply(
        &mut rt,
        &listing,
        json!([
            entry("threads.adopt", "Adopt moved thread", "write", json!(["threadId"]), json!({"threadId": {"type": "string"}})),
            entry("threads.startQueued", "Send a queued message now", "write", json!([]), json!({"threadId": {"type": "string"}})),
            entry("threads.cleanup", "Clean up storage", "admin", json!(["threadId"]), json!({"threadId": {"type": "string"}})),
            entry("threads.send", "Send a message", "write", json!(["threadId", "text"]), json!({"threadId": {"type": "string"}, "text": {"type": "string"}})),
        ]),
    );

    assert!(
        rt.find("palette-threads.adopt").is_some(),
        "thread-scoped command must be listed when a thread is active"
    );
    assert!(
        rt.find("palette-threads.pin").is_some(),
        "contextual Pin thread action must be listed"
    );
    assert!(rt.find("palette-threads.send").is_none());

    // Clicking a context-bound write command injects threadId automatically.
    rt.paste(">adopt");
    rt.frame(0.2);
    rt.click("palette-threads.adopt");
    rt.frame(0.2);
    let adopt = next_page_rpc(&rx, "threads.adopt");
    assert_eq!(adopt["params"]["input"], json!({"threadId": "t"}));
    reply(&mut rt, &adopt, json!({}));
    assert!(rt.find("page-palette").is_none());

    chord(&mut rt, 'k', rune::Mods::default());
    let _ = rx.try_recv();
    rt.paste(">clean");
    rt.frame(0.2);
    rt.click("palette-threads.cleanup");
    rt.frame(0.2);
    assert!(
        rx.try_recv().is_err(),
        "destructive command must not invoke before confirmation"
    );
    assert!(rt.find("palette-confirm-threads.cleanup").is_some());
    assert_eq!(focused(&rt).as_deref(), Some("palette-cancel-threads.cleanup"));
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    assert!(rx.try_recv().is_err(), "Enter must not confirm destructive cleanup");
    assert!(rt.find("page-palette").is_some());
    assert!(rt.find("palette-confirm-threads.cleanup").is_none());

    // Confirming invokes the destructive command with bound context.
    rt.paste(">clean");
    rt.frame(0.2);
    rt.click("palette-threads.cleanup");
    rt.frame(0.2);
    rt.click("palette-confirm-threads.cleanup");
    rt.frame(0.2);
    let cleanup = next_page_rpc(&rx, "threads.cleanup");
    assert_eq!(cleanup["params"]["input"], json!({"threadId": "t"}));
    reply(&mut rt, &cleanup, json!({}));
    assert!(rt.find("page-palette").is_none());

    // 2-step submenu: Snooze thread -> For 1 hour invokes threads.snooze with threadId and until.
    chord(&mut rt, 'k', rune::Mods::default());
    let _ = rx.try_recv();
    rt.paste(">snooze");
    rt.frame(0.2);
    rt.click("palette-threads.snooze");
    rt.frame(0.2);
    assert!(rt.find("palette-snooze-1h").is_some());
    rt.click("palette-snooze-1h");
    rt.frame(0.2);
    let snooze = next_page_rpc(&rx, "threads.snooze");
    assert_eq!(snooze["params"]["input"]["threadId"], "t");
    assert!(snooze["params"]["input"]["until"].is_string());
    reply(&mut rt, &snooze, json!({}));
    assert!(rt.find("page-palette").is_none());

    // Optional threadId properties (OwnThreadId) also receive active threadId from the desktop caller.
    chord(&mut rt, 'k', rune::Mods::default());
    let _ = rx.try_recv();
    rt.paste(">queued");
    rt.frame(0.2);
    rt.click("palette-threads.startQueued");
    rt.frame(0.2);
    let queued = next_page_rpc(&rx, "threads.startQueued");
    assert_eq!(queued["params"]["input"], json!({"threadId": "t"}));
    reply(&mut rt, &queued, json!({}));
    assert!(rt.find("page-palette").is_none());

    // Switch appearance writes themes.selected with scheme preserved alongside light/dark.
    chord(&mut rt, 'k', rune::Mods::default());
    let _ = rx.try_recv();
    rt.paste(">appearance");
    rt.frame(0.2);
    rt.click("palette-themes.appearance");
    rt.frame(0.2);
    rt.click("palette-appearance-dark");
    rt.frame(0.2);
    let appearance = next_page_rpc(&rx, "settings.set");
    assert_eq!(appearance["params"]["input"]["id"], "themes.selected");
    assert_eq!(appearance["params"]["input"]["value"]["scheme"], "dark");
    assert_eq!(appearance["params"]["input"]["value"]["light"], "themes.unblock");
    assert_eq!(appearance["params"]["input"]["value"]["dark"], "themes.unblock");
    reply(&mut rt, &appearance, json!({}));
    assert!(rt.find("page-palette").is_none());

    // Pinned, settled, and snoozed sidebar sections expose real unpin/unsettle/unsnooze commands.
    for (section, filter, expected_cmd) in [
        ("pinned", ">unpin", "threads.unpin"),
        ("settled", ">unsettle", "threads.unsettle"),
        ("snoozed", ">wake", "threads.unsnooze"),
    ] {
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{
                "threadId":"t","projectId":"p","title":"Live","section":section,
                "orderKey":"a","updatedAt":"2026-12-15T10:12:00Z"
            }}),
        );
        chord(&mut rt, 'k', rune::Mods::default());
        let _ = rx.try_recv();
        rt.paste(filter);
        rt.frame(0.2);
        let key = format!("palette-{expected_cmd}");
        assert!(
            rt.find(&key).is_some(),
            "section {section} must offer {expected_cmd}"
        );
        rt.click(&key);
        rt.frame(0.2);
        let call = next_page_rpc(&rx, expected_cmd);
        assert_eq!(call["params"]["input"], json!({"threadId": "t"}));
        reply(&mut rt, &call, json!({}));
    }
}

#[test]
fn the_palette_offers_thread_actions_only_where_they_apply_and_opens_the_fork() {
    let (mut rt, rx) = live_header();
    let row = |extra: Value| {
        let mut row = json!({
            "threadId":"t","projectId":"p","title":"Live","section":"active",
            "orderKey":"a","updatedAt":"2026-12-15T10:12:00Z"
        });
        row.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        json!({"kind":"row.updated","row":row})
    };
    let gated = [
        ("threads.interrupt", json!({"working": true})),
        ("threads.visit", json!({"unread": true})),
        ("threads.mergeBack", json!({"forkOf": {"threadId": "source"}})),
        ("threads.adopt", json!({"arrived": {"from": "Studio", "fenced": true}})),
    ];
    chord(&mut rt, 'k', rune::Mods::default());
    let listing = rx.try_recv().expect("list the kernel's commands");
    reply(&mut rt, &listing, json!([]));
    rt.paste(">");
    rt.frame(0.2);
    for (id, _) in &gated {
        assert!(rt.find(&format!("palette-{id}")).is_none(), "{id} has nothing to act on");
    }
    for (id, extra) in &gated {
        sidebar_change(&mut rt, row(extra.clone()));
        rt.frame(0.2);
        assert!(rt.find(&format!("palette-{id}")).is_some(), "{id} applies");
    }

    rt.paste("adopt");
    rt.frame(0.2);
    rt.click("palette-threads.adopt");
    rt.frame(0.2);
    assert!(
        !rx.try_iter().any(|call| call["params"]["id"] == "threads.adopt"),
        "adopting asks first"
    );
    rt.click("palette-confirm-threads.adopt");
    rt.frame(0.2);
    let adopt = next_page_rpc(&rx, "threads.adopt");
    assert_eq!(adopt["params"]["input"], json!({"threadId": "t"}));
    reply(&mut rt, &adopt, json!({"adopted": true}));
    assert!(rt.find("page-palette").is_none());

    chord(&mut rt, 'k', rune::Mods::default());
    let _ = rx.try_recv();
    rt.paste(">fork thread");
    rt.frame(0.2);
    rt.click("palette-threads.fork");
    rt.frame(0.2);
    let fork = next_page_rpc(&rx, "threads.fork");
    assert_eq!(fork["params"]["input"], json!({"threadId": "t"}));
    reply(&mut rt, &fork, json!({"threadId": "forked"}));
    rt.frame(0.2);
    assert!(rt.find("page-palette").is_none());
    assert!(
        rx.try_iter().any(|call| call["method"] == "stream.subscribe"
            && call["params"]["id"] == "threads.thread"
            && call["params"]["input"]["threadId"] == "forked"),
        "the fork opens"
    );
}

#[test]
fn search_shortcut_opens_and_closes_the_palette() {
    let (mut rt, rx) = live_header();
    let shift = rune::Mods {
        shift: true,
        ..Default::default()
    };
    chord(&mut rt, 'f', shift);
    assert!(rt.find("page-palette").is_some());
    assert!(rt.find("page-search").is_none());
    assert!(focused(&rt).is_some_and(|key| key == "palette-query"));
    assert!(rx.try_recv().is_ok_and(|call| call["method"] == "command.list"));
    assert!(rx.try_recv().is_err(), "opening the palette must not query threads.search");
    chord(&mut rt, 'f', shift);
    rt.frame(0.2);
    assert!(rt.find("page-palette").is_none());
}

fn open_shortcut_settings_with(snapshot: Value) -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    let machine = next_page_rpc(&rx, "machines.status");
    let space = next_page_rpc(&rx, "spaces.current");
    reply(&mut rt, &machine, json!({"name":"Studio"}));
    reply(
        &mut rt,
        &space,
        json!({"space":{"id":"personal","name":"Personal"}}),
    );
    let links = next_page_rpc(&rx, "machines.links");
    reply(&mut rt, &links, json!({"links":[]}));
    reply(&mut rt, &list, json!([]));
    reply(
        &mut rt,
        &ui,
        json!({
            "pages": [
                {"id":"general","extensionId":"settings","title":"General","icon":"settings","order":10},
                {"id":"shortcuts","extensionId":"shortcuts","title":"Shortcuts","icon":"keyboard","order":30,"view":"shortcuts.page"}
            ],
            "sections": []
        }),
    );
    rt.click("settings-nav-shortcuts");
    rt.frame(0.3);
    let user_keys = next_page_rpc(&rx, "shortcuts.list");
    assert_eq!(user_keys["params"]["input"], json!({"layer":"user"}));
    reply(&mut rt, &user_keys, snapshot);
    (rt, rx)
}

fn open_shortcut_settings() -> (Runtime<Window>, Receiver<Value>) {
    open_shortcut_settings_with(shortcut_snapshot(|_| {}))
}

#[test]
fn settings_record_clear_and_reset_a_shortcut_and_warn_about_a_shared_key() {
    let (mut rt, rx) = open_shortcut_settings();
    let keys = "shortcut-sidebar.toggle-keys";
    let answer = |rt: &mut Runtime<Window>, call: &Value| {
        reply(rt, call, shortcut_snapshot(|_| {}));
        let reread = next_page_rpc(&rx, "shortcuts.list");
        assert_eq!(reread["params"]["input"], json!({"layer":"user"}));
        reply(rt, &reread, shortcut_snapshot(|_| {}));
    };
    assert!(shows(&rt, "Toggle sidebar") && shows(&rt, "No conflicts"));
    assert_eq!(rect(&rt, "shortcut-sidebar.toggle")[3], 43.);
    assert_eq!(rect(&rt, keys)[3], 32.);
    assert!(rt.find("shortcut-sidebar.toggle-reset").is_none());
    let new_thread = rt
        .elements()
        .into_iter()
        .filter(|e| {
            !e.exiting
                && e.key.as_deref().is_some_and(|key| {
                    key.starts_with("shortcut-chat.new-keys")
                })
        })
        .map(|e| e.label.unwrap_or_default())
        .collect::<Vec<_>>();
    assert_eq!(
        new_thread,
        if cfg!(target_os = "macos") {
            ["New thread: ⌘ N", "New thread: ⇧ ⌘ O"]
        } else {
            ["New thread: Ctrl N", "New thread: Ctrl Shift O"]
        },
        "each of a command's keys can be pressed on its own"
    );
    rt.click("shortcut-chat.new-keys");
    rt.frame(0.2);
    chord(&mut rt, 'y', rune::Mods::default());
    let set = next_page_rpc(&rx, "shortcuts.set");
    assert_eq!(
        set["params"]["input"],
        json!({"command":"chat.new","key":"mod+y","when":"!terminalFocus","replace":{"key":"mod+n","when":"!terminalFocus"},"layer":"user"}),
        "a recorded key takes the place of the one pressed"
    );
    answer(&mut rt, &set);
    rt.click("shortcut-chat.new-add");
    rt.frame(0.2);
    assert!(
        rt.find("shortcut-chat.new-keys").is_some() && rt.find("shortcut-chat.new-keys-2").is_some(),
        "the keys stay in view while another is recorded"
    );
    chord(&mut rt, 'y', rune::Mods::default());
    let set = next_page_rpc(&rx, "shortcuts.set");
    assert_eq!(
        set["params"]["input"],
        json!({"command":"chat.new","key":"mod+y","when":"!terminalFocus","layer":"user"}),
        "the plus button records a key beside the others"
    );
    answer(&mut rt, &set);
    rt.click("shortcut-chat.new-add");
    rt.frame(0.2);
    press(&mut rt, rune::Key::Backspace);
    rt.frame(0.2);
    assert!(!shows(&rt, "Record key"));
    assert!(rx.try_recv().is_err(), "Backspace has no key to clear while adding one");
    rt.click("shortcut-chat.new-keys-2");
    rt.frame(0.2);
    press(&mut rt, rune::Key::Backspace);
    rt.frame(0.2);
    let remove = next_page_rpc(&rx, "shortcuts.remove");
    assert_eq!(
        remove["params"]["input"],
        json!({"command":"chat.new","key":"mod+shift+o","when":"!terminalFocus","layer":"user"})
    );
    answer(&mut rt, &remove);

    rt.click(keys);
    rt.frame(0.2);
    assert!(shows(&rt, "Record key") && rt.find(keys).is_none());
    assert_eq!(rect(&rt, "shortcut-sidebar.toggle-recorder")[3], 32.);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(
        !shows(&rt, "Record key") && rt.find("page-settings").is_some(),
        "Escape ends the recording and leaves Settings open"
    );
    assert!(rx.try_recv().is_err());

    rt.click(keys);
    rt.frame(0.2);
    chord(&mut rt, 'b', rune::Mods::default());
    let set = next_page_rpc(&rx, "shortcuts.set");
    assert_eq!(
        set["params"]["input"],
        json!({"command":"sidebar.toggle","key":"mod+b","replace":{"key":"mod+b"},"layer":"user"}),
        "a key pressed while recording is recorded, not run"
    );
    assert_eq!(sidebar_width(&mut rt), 280.);
    assert!(!shows(&rt, "Record key"));
    fail_page_rpc(&mut rt, &set, "Only 256 shortcut rules can be saved.");
    assert!(shows(&rt, "Only 256 shortcut rules can be saved."));

    rt.click(keys);
    rt.frame(0.2);
    chord(&mut rt, 'k', rune::Mods::default());
    let set = next_page_rpc(&rx, "shortcuts.set");
    assert_eq!(set["params"]["input"]["key"], "mod+k");
    let shared = shortcut_snapshot(|bindings| {
        for binding in bindings.iter_mut() {
            let other = match binding["command"].as_str() {
                Some("sidebar.toggle") => "commandPalette.toggle",
                Some("commandPalette.toggle") => "sidebar.toggle",
                _ => continue,
            };
            binding["conflicts"] = json!([other]);
            if other == "commandPalette.toggle" {
                binding["key"] = json!("mod+k");
                binding["shortcut"]["key"] = json!("k");
                binding["source"] = json!("custom");
            }
        }
    });
    reply(&mut rt, &set, shared.clone());
    let reread = next_page_rpc(&rx, "shortcuts.list");
    assert_eq!(reread["params"]["input"], json!({"layer":"user"}));
    reply(&mut rt, &reread, shared.clone());
    deliver(&mut rt, "app:shortcuts", shared);
    assert!(shows(&rt, "Also bound to Open command palette"));
    assert!(shows(&rt, "Also bound to Toggle sidebar") && shows(&rt, "2 shortcuts conflict"));

    rt.click("shortcut-sidebar.toggle-reset");
    rt.frame(0.2);
    let reset = next_page_rpc(&rx, "shortcuts.reset");
    assert_eq!(reset["params"]["input"], json!({"command":"sidebar.toggle","layer":"user"}));
    reply(&mut rt, &reset, shortcut_snapshot(|_| {}));
    let reread = next_page_rpc(&rx, "shortcuts.list");
    assert_eq!(reread["params"]["input"], json!({"layer":"user"}));
    reply(&mut rt, &reread, shortcut_snapshot(|_| {}));
    deliver(&mut rt, "app:shortcuts", shortcut_snapshot(|_| {}));
    assert!(shows(&rt, "No conflicts"));

    rt.click(keys);
    rt.frame(0.2);
    press(&mut rt, rune::Key::Backspace);
    rt.frame(0.2);
    let remove = next_page_rpc(&rx, "shortcuts.remove");
    assert_eq!(
        remove["params"]["input"],
        json!({"command":"sidebar.toggle","key":"mod+b","layer":"user"})
    );
    let unassigned = shortcut_snapshot(|bindings| {
        let binding = bindings
            .iter_mut()
            .find(|binding| binding["command"] == "sidebar.toggle")
            .unwrap();
        binding["when"] = json!("false");
        binding["whenAst"] = json!({"type":"identifier","name":"false"});
        binding["source"] = json!("custom");
        binding["unassigned"] = json!(true);
    });
    reply(&mut rt, &remove, unassigned.clone());
    let reread = next_page_rpc(&rx, "shortcuts.list");
    assert_eq!(reread["params"]["input"], json!({"layer":"user"}));
    reply(&mut rt, &reread, unassigned.clone());
    deliver(&mut rt, "app:shortcuts", unassigned);
    assert_eq!(
        element(&rt, keys).label.as_deref(),
        Some("Set shortcut"),
        "a command without a key offers to set one"
    );
    rt.click("workspace-page-close");
    rt.frame(0.3);
    chord(&mut rt, 'b', rune::Mods::default());
    assert_eq!(sidebar_width(&mut rt), 280., "and its old key does nothing");
}

fn open_thread(rt: &Runtime<Window>) -> Option<String> {
    rt.elements().into_iter().find_map(|e| {
        let key = e.key.filter(|_| !e.exiting)?;
        key.strip_prefix("thread-thread-").map(|id| format!("thread-{id}"))
    })
}

#[test]
fn thread_keys_reach_rows_outside_groups_in_both_layouts() {
    let shift = rune::Mods {
        shift: true,
        ..Default::default()
    };
    let mut rt = desktop_runtime();
    assert_eq!(open_thread(&rt).as_deref(), Some("thread-001"));
    chord(&mut rt, '5', rune::Mods::default());
    rt.frame(0.3);
    assert_eq!(
        open_thread(&rt).as_deref(),
        Some("thread-003"),
        "the fifth row by status is a thread outside any group"
    );
    chord(&mut rt, ']', shift);
    rt.frame(0.3);
    assert_eq!(open_thread(&rt).as_deref(), Some("thread-007"));
    chord(&mut rt, '[', shift);
    chord(&mut rt, '[', shift);
    rt.frame(0.3);
    assert_eq!(open_thread(&rt).as_deref(), Some("thread-005"));
    chord(&mut rt, '1', rune::Mods::default());
    rt.frame(0.3);
    assert_eq!(open_thread(&rt).as_deref(), Some("thread-001"));

    workspace_action(&mut rt, "by-project");
    rt.frame(0.5);
    rt.click("entry-snoozed");
    rt.frame(0.5);
    let shelf = rect(&rt, "entry-snoozed")[1];
    let snoozed = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.role == "button" && e.rect[1] > shelf)
        .filter_map(|e| e.key.filter(|key| key.starts_with("thread-0")))
        .next()
        .expect("a snoozed thread under its shelf");
    chord(&mut rt, '7', rune::Mods::default());
    rt.frame(0.3);
    assert_eq!(
        open_thread(&rt),
        Some(snoozed),
        "the seventh row by project is the first snoozed thread, after six in projects"
    );
    chord(&mut rt, '[', shift);
    rt.frame(0.3);
    assert_eq!(open_thread(&rt).as_deref(), Some("thread-007"));
}

#[test]
fn an_open_modal_keeps_keys_from_the_views_behind_it() {
    let (mut rt, _rx) = open_shortcut_settings();
    chord(&mut rt, 'n', rune::Mods::default());
    rt.frame(0.5);
    assert!(
        rt.find("page-settings").is_some(),
        "the new thread key does not reach the sidebar behind Settings"
    );
    chord(&mut rt, 'b', rune::Mods::default());
    assert_eq!(sidebar_width(&mut rt), 280., "nor does the sidebar key");
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.5);
    assert!(rt.find("page-settings").is_none(), "Escape still closes it");
    chord(&mut rt, 'b', rune::Mods::default());
    assert_eq!(sidebar_width(&mut rt), 8., "and the key works again");
    chord(&mut rt, 'b', rune::Mods::default());

    chord(&mut rt, 'k', rune::Mods::default());
    assert!(rt.find("page-palette").is_some());
    chord(&mut rt, 'b', rune::Mods::default());
    assert_eq!(sidebar_width(&mut rt), 280.);
    chord(&mut rt, 'k', rune::Mods::default());
    rt.frame(0.5);
    assert!(
        rt.find("page-palette").is_none(),
        "the palette hears its own key from inside the modal"
    );
    let shift = rune::Mods {
        shift: true,
        ..Default::default()
    };
    chord(&mut rt, 'f', shift);
    assert!(rt.find("page-palette").is_some());
    chord(&mut rt, 'f', shift);
    rt.frame(0.5);
    assert!(rt.find("page-palette").is_none(), "and so does the search shortcut");
}

#[test]
fn a_view_written_before_commands_still_hears_its_keys() {
    let shell_src = r#"
        const { col, label, shortcuts } = require("./view");
        let pressed = "nothing pressed";
        module.exports = {
            render() {
                return shortcuts(
                    {
                        keys: ["mod+e", "mod+shift+g"],
                        onPress: ({ index }) => {
                            pressed = "pressed key " + index;
                        },
                    },
                    [col({ w: "full", h: "full" }, [label(pressed, "body", { key: "pressed" })])],
                );
            },
        };
    "#;
    let rows_src = "module.exports = { changes() { return null; } };";
    let theme = Theme::fixture();
    let rows = Rc::new(View::load("threads", Sources::single(rows_src), theme, None));
    let slot = HostNode::new("slot", |_| Ok(rune::el()));
    let shell = View::load("shell", Sources::single(shell_src), theme, Some(slot));
    let s = spec();
    let mut rt = Runtime::new(
        Window::from_views(shell, rows, None),
        s.view,
        (800., 400.),
        Env::new(false, 1.),
    );
    rt.poll = s.poll;
    rt.on_key = s.on_key;
    rt.frame(0.);
    assert!(shows(&rt, "nothing pressed"));

    chord(&mut rt, 'e', rune::Mods::default());
    rt.frame(0.1);
    assert!(shows(&rt, "pressed key 0"));
    chord(&mut rt, 'g', rune::Mods::default());
    rt.frame(0.1);
    assert!(shows(&rt, "pressed key 0"), "the second key needs Shift");
    chord(
        &mut rt,
        'g',
        rune::Mods {
            shift: true,
            ..Default::default()
        },
    );
    rt.frame(0.1);
    assert!(shows(&rt, "pressed key 1"));
}

#[test]
fn reset_all_is_offered_when_only_an_unreadable_rule_is_saved() {
    let mut unreadable = shortcut_snapshot(|_| {});
    unreadable["issues"] = json!(["\"mod+\" is not a shortcut."]);
    let (mut rt, rx) = open_shortcut_settings_with(unreadable.clone());
    deliver(&mut rt, "app:shortcuts", unreadable);
    let [x, y, _, _] = rect(&rt, "page-settings");
    rt.wheel(x + 500., y + 300., -6000.);
    rt.frame(0.3);
    assert!(shows(&rt, "\"mod+\" is not a shortcut."));
    rt.click("shortcuts-reset");
    rt.frame(0.2);
    let reset = next_page_rpc(&rx, "shortcuts.reset");
    assert_eq!(reset["params"]["input"], json!({"layer":"user"}));
}

fn keys_stay_behind(rt: &mut Runtime<Window>, preview: &str) {
    assert!(rt.find(preview).is_some());
    chord(rt, 'b', rune::Mods::default());
    assert_eq!(
        sidebar_width(rt),
        280.,
        "the sidebar key does not reach the shell behind it"
    );
    press(rt, rune::Key::Escape);
    rt.frame(0.5);
    assert!(rt.find(preview).is_none(), "Escape closes it");
    chord(rt, 'b', rune::Mods::default());
    assert_eq!(
        sidebar_width(rt),
        8.,
        "and the key works again"
    );
}

#[test]
fn an_open_image_preview_keeps_keys_from_the_views_behind_it() {
    let tiny_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    let (mut rt, _rx, stream) = active_thread();
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": { "id": "t" },
                "runs": [{ "id": "r1", "status": "completed" }],
                "visibleTurnItems": [{ "item": {
                    "id": "u1",
                    "messageId": "m-u1",
                    "type": "user_message",
                    "runId": "r1",
                    "text": "A screenshot",
                    "attachments": [{
                        "type": "image",
                        "id": "att-img-1",
                        "name": "shot.png",
                        "mimeType": "image/png",
                        "sizeBytes": 1024,
                        "dataUrl": tiny_png
                    }]
                } }]
            }
        }),
    );
    decoded(&mut rt, tiny_png);
    rt.click("user-att-img-u1-0");
    rt.frame(0.1);
    keys_stay_behind(&mut rt, "file-preview");
}
