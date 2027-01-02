pub(super) fn standard_settings_ui() -> Value {
    json!({
        "pages": [
            {"id":"general","extensionId":"settings","title":"General","icon":"settings","order":10},
            {"id":"themes","extensionId":"themes","title":"Themes","icon":"theme","order":20},
            {"id":"threads","extensionId":"threads","title":"Threads","icon":"comment","navGroup":"Workspace","order":100},
            {"id":"bots","extensionId":"bots","title":"Bots","icon":"agent","navGroup":"Workspace","order":105},
            {"id":"providers","extensionId":"threads","view":"threads.settings.providers","title":"Providers","icon":"circuitry","navGroup":"Workspace","order":25},
            {"id":"source-control","extensionId":"source-control","title":"Source control","icon":"branch","navGroup":"Code","order":200},
            {"id":"machines","extensionId":"machines","title":"Machines","icon":"machines","navGroup":"Connections","order":310}
        ],
        "sections": [
            {
                "id":"bots.defaultModel",
                "extensionId":"bots",
                "page":"bots",
                "title":"New bots",
                "sectionOrder":10,
                "order":10,
                "view":"bots.settings.defaultModel",
                "settings":["bots.defaultModel"],
                "searchTerms":[{"title":"Default model","keywords":["model","bots"]}]
            },
            {
                "id":"threads.writer",
                "extensionId":"threads",
                "page":"providers",
                "title":"Text generation",
                "sectionOrder":20,
                "order":10,
                "view":"threads.settings.writer",
                "settings":["threads.writer"],
                "searchTerms":[{"title":"Text generation model","keywords":["writer","commit","pull request"]}]
            }
        ]
    })
}

fn assert_no_sensitive_leak(rt: &Runtime<Window>, secret: &str, context: &str) {
    for el in rt.elements() {
        if el.exiting {
            continue;
        }
        assert!(
            el.text.as_deref().is_none_or(|text| !text.contains(secret)),
            "sensitive text leaked in element text ({context}): {:?}",
            el.text
        );
        assert!(
            el.label
                .as_deref()
                .is_none_or(|label| !label.contains(secret)),
            "sensitive text leaked in element label ({context}): {:?}",
            el.label
        );
        assert!(
            el.key.as_deref().is_none_or(|key| !key.contains(secret)),
            "sensitive text leaked in element key ({context}): {:?}",
            el.key
        );
    }
}

#[test]
fn live_settings_opens_and_closes_with_motion() {
    let (mut rt, _rx) = live_header();
    let opacity = |rt: &Runtime<Window>| {
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some("page-settings"))
            .map_or(0., |e| e.opacity)
    };
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.04);
    let opening = opacity(&rt);
    rt.frame(0.2);
    assert!(opacity(&rt) > 0.99);
    rt.click("workspace-page-close");
    rt.frame(0.04);
    let closing = opacity(&rt);
    rt.frame(0.2);
    assert!(
        rt.elements()
            .iter()
            .all(|e| e.key.as_deref() != Some("page-settings"))
    );
    assert!(
        opening > 0. && opening < 0.99 && closing > 0. && closing < 0.99,
        "opening {opening}, closing {closing}"
    );

    rt.set_system_reduced_motion(true);
    rt.frame(0.3);
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.04);
    assert_eq!(
        element(&rt, "page-settings").visible,
        [212., 98., 1016., 704.]
    );
}

#[test]
fn a_narrow_settings_window_shows_each_page_title_whole() {
    let mut spec = spec();
    spec.size = (700., 900.);
    let mut rt = runtime_with_spec(live("unused.sock".into()), spec);
    let (tx, rx) = channel();
    rt.update(|window, _| {
        let kernel = window.kernel.as_mut().unwrap();
        kernel.writer = Some(tx);
        kernel.hello = Some(Default::default());
    });
    rt.frame(0.);
    deliver(
        &mut rt,
        "1",
        json!({"kind":"snapshot","rows":[],"projects":[],"olderSettled":[]}),
    );
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    for _ in 0..3 {
        for request in rx.try_iter().collect::<Vec<_>>() {
            let answer = match request["params"]["id"].as_str() {
                Some("settings.list") => json!([]),
                Some("settings.ui") => standard_settings_ui(),
                Some("machines.status") => json!({"name":"Studio"}),
                Some("spaces.current") => json!({"space":{"id":"personal","name":"Personal"}}),
                Some("machines.links") => json!({"links":[]}),
                _ => continue,
            };
            reply(&mut rt, &request, answer);
        }
    }
    assert!(rt.find("settings-space").is_some());
    for page in ["general", "providers"] {
        setup_click(&mut rt, &format!("settings-nav-{page}"));
        assert!(!element(&rt, "page-settings-title").text_cut, "{page}");
    }
}

fn machines_listen_setting() -> Value {
    json!({
        "id": "machines.listen",
        "extensionId": "machines",
        "title": "Listen for devices",
        "schema": {"type": "object", "properties": {"enabled": {"type": "boolean"}, "host": {"type": "string"}, "port": {"type": "integer"}}},
        "default": {"enabled": false, "host": "127.0.0.1", "port": 7300},
        "secrets": [],
        "value": {"enabled": false, "host": "127.0.0.1", "port": 7300},
        "layer": "default",
        "ui": {
            "page": "machines",
            "section": "This machine",
            "sectionOrder": 10,
            "order": 20,
            "label": "Listen for devices",
            "control": "fields",
            "fields": [
                {"key": "enabled", "label": "Enabled", "type": "boolean", "toggle": true},
                {"key": "host", "label": "Host", "type": "string", "placeholder": "127.0.0.1", "mono": true, "required": true},
                {"key": "port", "label": "Port", "type": "integer", "placeholder": "7300", "mono": true, "min": 0, "max": 65535}
            ],
            "summary": {"mode": "template", "template": "{{host}}:{{port}}"}
        }
    })
}

#[test]
fn live_settings_matches_paper_geometry_and_handles_real_settings() {
    let (mut rt, rx) = live_header();

    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    assert!(rt.find("page-settings").is_some());
    let list = next_page_rpc(&rx, "settings.list");
    assert_eq!(list["params"]["input"], json!({}));
    let ui = next_page_rpc(&rx, "settings.ui");
    assert_eq!(ui["params"]["input"], json!({}));
    no_loading_text(&rt, "settings initial read");

    assert_eq!(rect(&rt, "page-settings"), [212., 98., 1016., 704.]);
    assert_eq!(rect(&rt, "settings-nav"), [212., 98., 222., 704.]);
    let filter_box = rect(&rt, "settings-filter-search");
    assert_eq!(
        [filter_box[0], filter_box[2], filter_box[3]],
        [224., 198., 32.]
    );
    assert_eq!(rect(&rt, "settings-main"), [434., 98., 794., 704.]);
    assert_eq!(rect(&rt, "page-settings-header"), [470., 98., 722., 68.]);
    let close_btn = rect(&rt, "workspace-page-close");
    assert_eq!([close_btn[2], close_btn[3]], [32., 32.]);
    assert_eq!(close_btn[0] + close_btn[2], 1192.);
    assert!(
        rt.find("settings-layer").is_none() && !shows(&rt, "User") && !shows(&rt, "Space"),
        "storage layers must not be Settings tabs"
    );
    let machine = next_page_rpc(&rx, "machines.status");
    let space = next_page_rpc(&rx, "spaces.current");
    reply(&mut rt, &machine, json!({"name":"Studio"}));
    reply(
        &mut rt,
        &space,
        json!({"space":{"id":"personal","name":"Personal"}}),
    );
    assert!(shows(&rt, "All machines"));
    let links = next_page_rpc(&rx, "machines.links");
    reply(&mut rt, &links, json!({"links":[]}));
    assert!(shows(&rt, "All machines"));
    let machine_rect = rect(&rt, "settings-machine");
    assert_eq!(machine_rect[0] + machine_rect[2] + 8., close_btn[0]);
    assert_eq!(machine_rect[3], 32.);
    let space_rect = rect(&rt, "settings-space");
    assert_eq!(space_rect[0] + space_rect[2] + 8., machine_rect[0]);
    assert_eq!(space_rect[3], 32.);
    assert!(shows(&rt, "All spaces"));
    setup_click(&mut rt, "settings-machine");
    setup_click(&mut rt, "settings-machine-local");
    assert!(shows(&rt, "Studio") && shows(&rt, "All spaces"));
    setup_click(&mut rt, "settings-machine");
    setup_click(&mut rt, "settings-machine-all");
    assert!(shows(&rt, "All machines") && shows(&rt, "All spaces"));
    assert!(rt.find("settings-target-local").is_none());

    reply(&mut rt, &ui, standard_settings_ui());

    let terminal_shell = json!({
        "id": "terminal.shell",
        "extensionId": "terminal",
        "title": "Terminal shell",
        "description": "The program a new terminal runs.",
        "schema": {"type": "string"},
        "default": "",
        "secrets": [],
        "value": "",
        "layer": "space",
        "ui": {
            "page": "threads",
            "section": "Terminal",
            "sectionOrder": 10,
            "order": 10,
            "label": "Default shell",
            "hint": "Leave blank to use the system shell for new sessions.",
            "placeholder": "System default",
            "mono": true,
            "sensitive": true,
            "sensitiveLabel": "Hidden path"
        }
    });
    let sidebar_grouping = json!({
        "id": "threads.sidebarGrouping",
        "extensionId": "threads",
        "title": "Group threads by",
        "schema": {"type": "string", "enum": ["by-status", "by-project"]},
        "default": "by-status",
        "secrets": [],
        "value": "by-status",
        "layer": "default",
        "ui": {
            "page": "general",
            "section": "Sidebar",
            "sectionOrder": 10,
            "order": 10,
            "label": "Group threads by",
            "control": "segmented",
            "options": [
                {"value": "by-status", "label": "Status"},
                {"value": "by-project", "label": "Project"}
            ]
        }
    });
    let inbox_poll = json!({
        "id": "inbox.pollInterval",
        "extensionId": "inbox",
        "title": "Read the inbox in the background every (seconds)",
        "description": "0 reads only while open.",
        "schema": {"type": "integer", "minimum": 0, "maximum": 86400},
        "default": 300,
        "secrets": [],
        "value": 60,
        "layer": "user",
        "ui": {
            "page": "general",
            "section": "Inbox",
            "sectionOrder": 30,
            "order": 10,
            "label": "Background refresh",
            "hint": "When off, Inbox refreshes only while open or when you refresh it.",
            "control": "select",
            "options": [
                {"value": 0, "label": "Off"},
                {"value": 60, "label": "Every minute"},
                {"value": 300, "label": "Every 5 minutes"}
            ],
            "allowCustom": "integer",
            "unit": "seconds",
            "zeroLabel": "Off"
        }
    });
    let themes_selected = json!({
        "id": "themes.selected",
        "extensionId": "themes",
        "title": "Theme",
        "schema": {"type": "object", "properties": {"light": {"type": "string"}, "dark": {"type": "string"}}},
        "default": {"light": "dark", "dark": "dark"},
        "secrets": [],
        "value": {"light": "dark", "dark": "dark"},
        "layer": "default",
        "ui": {
            "page": "themes",
            "section": "Appearance",
            "sectionOrder": 10,
            "order": 10,
            "label": "Theme",
            "control": "fields",
            "fields": [
                {"key": "light", "label": "Light", "type": "string", "placeholder": "dark", "mono": true, "required": true},
                {"key": "dark", "label": "Dark", "type": "string", "placeholder": "dark", "mono": true, "required": true}
            ],
            "summary": {"mode": "pair", "keys": ["light", "dark"], "titleCase": true}
        }
    });
    let response_streaming = json!({
        "id": "threads.responseStreaming",
        "extensionId": "threads",
        "title": "How an agent's answer streams in",
        "schema": {"type": "string", "enum": ["turn", "paragraph"]},
        "default": "paragraph",
        "secrets": [],
        "value": "paragraph",
        "layer": "default",
        "ui": {
            "page": "threads",
            "section": "Conversation",
            "sectionOrder": 20,
            "order": 10,
            "label": "Show responses",
            "hint": "Show each paragraph as it arrives or wait for the full reply.",
            "control": "select",
            "options": [
                {"value": "paragraph", "label": "By paragraph"},
                {"value": "turn", "label": "Whole turn"}
            ]
        }
    });
    let continue_restart = json!({
        "id": "threads.continueAfterRestart",
        "extensionId": "threads",
        "title": "Continue threads after the kernel restarts",
        "schema": {"type": "boolean"},
        "default": true,
        "secrets": [],
        "value": true,
        "layer": "default",
        "ui": {
            "page": "threads",
            "section": "Conversation",
            "sectionOrder": 20,
            "order": 20,
            "label": "Resume interrupted runs after restart",
            "hint": "Agents can continue working without a new message from you.",
            "control": "switch"
        }
    });
    let writer = json!({
        "id": "threads.writer",
        "extensionId": "threads",
        "title": "Agent that writes commit messages, pull requests and branch names",
        "schema": {"type": "object", "properties": {"agent": {"type": "string"}, "model": {"type": "string"}}},
        "default": {"agent": "claudeAgent"},
        "secrets": [],
        "value": {"agent": "claudeAgent"},
        "layer": "default",
        "ui": {
            "page": "providers",
            "section": "Text generation",
            "sectionOrder": 20,
            "order": 10,
            "label": "Model",
            "hint": "Used for commit messages, pull requests and branch names.",
            "searchTitle": "Text generation model",
            "hidden": true
        }
    });
    let auto_settle = json!({
        "id": "threads.autoSettleAfterDays",
        "extensionId": "threads",
        "title": "Settle threads after days without activity",
        "schema": {"anyOf": [{"type": "number", "enum": [0]}, {"type": "number"}]},
        "default": 7,
        "secrets": [],
        "value": 7,
        "layer": "default",
        "ui": {
            "page": "threads",
            "section": "Lifecycle",
            "sectionOrder": 30,
            "order": 10,
            "label": "Settle inactive threads after",
            "hint": "Skips pinned, snoozed and running threads, and those waiting for you.",
            "control": "select",
            "options": [
                {"value": 0, "label": "Never"},
                {"value": 7, "label": "7 days"}
            ],
            "allowCustom": "integer",
            "min": 0,
            "max": 90,
            "unit": "days",
            "zeroLabel": "Never"
        }
    });
    let submodules = json!({
        "id": "threads.worktreeSubmodules",
        "extensionId": "threads",
        "title": "Submodules in a thread's worktree",
        "schema": {"type": "string", "enum": ["none", "top-level", "recursive"]},
        "default": "recursive",
        "secrets": [],
        "value": "recursive",
        "layer": "default",
        "ui": {
            "page": "threads",
            "section": "Worktrees",
            "sectionOrder": 10,
            "order": 10,
            "label": "Set up submodules",
            "control": "select",
            "options": [
                {"value": "none", "label": "None"},
                {"value": "top-level", "label": "Top-level"},
                {"value": "recursive", "label": "Recursive"}
            ]
        }
    });
    let link_folders = json!({
        "id": "threads.linkFolders",
        "extensionId": "threads",
        "title": "Folders linked machines may work in",
        "schema": {"type": "array", "items": {"type": "string"}},
        "default": [],
        "secrets": [],
        "value": [],
        "layer": "default",
        "ui": {
            "page": "machines",
            "section": "Linked machines",
            "sectionOrder": 20,
            "order": 10,
            "label": "Allowed folders",
            "control": "string-list",
            "emptyLabel": "None",
            "countOne": "{{count}} folder",
            "countOther": "{{count}} folders",
            "sensitive": true,
            "sensitiveLabel": "Hidden paths"
        }
    });
    let git_fetch = json!({
        "id": "git.fetchInterval",
        "extensionId": "git",
        "title": "Fetch in the background every (seconds)",
        "schema": {"type": "integer", "minimum": 0, "maximum": 86400},
        "default": 30,
        "secrets": [],
        "value": 30,
        "layer": "default",
        "ui": {
            "page": "source-control",
            "section": "Git",
            "sectionOrder": 10,
            "order": 10,
            "label": "Fetch in the background",
            "control": "select",
            "options": [
                {"value": 0, "label": "Off"},
                {"value": 30, "label": "Every 30 seconds"}
            ],
            "allowCustom": "integer",
            "unit": "seconds",
            "zeroLabel": "Off"
        }
    });
    let accounts = json!({
        "id": "source-control.accounts",
        "extensionId": "source-control",
        "title": "Account on each code host",
        "schema": {"type": "object", "additionalProperties": {"type": "string"}},
        "default": {},
        "secrets": [],
        "value": {},
        "layer": "default",
        "ui": {
            "page": "source-control",
            "section": "Source control",
            "sectionOrder": 10,
            "order": 20,
            "label": "Account on each code host",
            "control": "string-record",
            "emptyLabel": "Default",
            "countOne": "{{count}} host",
            "countOther": "{{count}} hosts",
            "sensitive": true,
            "sensitiveLabel": "Hidden accounts"
        }
    });
    let secret_token = json!({
        "id": "source-control.token",
        "extensionId": "source-control",
        "title": "Saved token",
        "schema": {"type": "object"},
        "default": {"host": "github.com", "login": ""},
        "secrets": ["token"],
        "value": {"host": "github.com", "login": "donnes"},
        "layer": "user"
    });
    let machines_listen = machines_listen_setting();
    let custom_ext_mode = json!({
        "id": "demo-ext.mode",
        "extensionId": "demo-ext",
        "title": "Review depth",
        "schema": {"type": "string", "enum": ["fast", "deep"]},
        "default": "fast",
        "secrets": [],
        "value": "fast",
        "layer": "default"
    });

    let mut user_terminal_shell = terminal_shell.clone();
    user_terminal_shell["layer"] = json!("default");
    let user_settings = json!([
        user_terminal_shell,
        sidebar_grouping,
        inbox_poll,
        themes_selected,
        response_streaming,
        continue_restart,
        writer,
        auto_settle,
        submodules,
        link_folders,
        git_fetch,
        accounts,
        secret_token,
        machines_listen,
        custom_ext_mode
    ]);
    reply(
        &mut rt,
        &list,
        json!([
            terminal_shell,
            sidebar_grouping,
            inbox_poll,
            themes_selected,
            response_streaming,
            continue_restart,
            writer,
            auto_settle,
            submodules,
            link_folders,
            git_fetch,
            accounts,
            secret_token,
            machines_listen,
            custom_ext_mode
        ]),
    );

    let user_list = next_page_rpc(&rx, "settings.list");
    assert_eq!(user_list["params"]["input"], json!({"layer":"user"}));
    reply(&mut rt, &user_list, user_settings);

    let initial = next_theme(&rx);
    assert_eq!(initial["params"]["input"]["id"], "dark");
    deliver_theme(&mut rt, &initial, json!({"colors":{}}));
    assert!(rt.find("settings-nav-shortcuts").is_none());
    assert!(rt.find("settings-nav-notifications").is_none());
    assert!(rt.find("settings-nav-settings-sync").is_none());

    let nav_general = rect(&rt, "settings-nav-general");
    assert_eq!(rect(&rt,"settings-nav-themes")[1]-nav_general[1]-nav_general[3],2.);
    assert_eq!(
        [nav_general[0], nav_general[2], nav_general[3]],
        [224., 198., 32.]
    );
    assert_eq!(rect(&rt, "settings-nav-group-Workspace")[3], 30.);
    assert!(rt.find("settings-nav-group-Agents").is_none());
    assert!(rt.find("settings-nav-threads").is_some());
    assert!(rt.find("settings-nav-source-control").is_some());
    assert!(rt.find("settings-nav-providers").is_some());
    assert!(
        rect(&rt, "settings-nav-spaces")[1] < rect(&rt, "settings-nav-providers")[1]
            && rect(&rt, "settings-nav-providers")[1] < rect(&rt, "settings-nav-threads")[1],
        "Providers must sit directly below Spaces in Workspace"
    );
    assert!(rt.find("settings-nav-machines").is_some());
    assert!(rt.find("settings-nav-demo-ext").is_some());

    assert!(shows(&rt, "Group threads by"));
    setup_click(&mut rt, "setting-choice-threads.sidebarGrouping-by-status");
    assert!(rt.find("setting-reset-threads.sidebarGrouping").is_none());
    assert!(
        rx.try_recv().is_err(),
        "reselecting the default sent a write"
    );
    rt.click("setting-choice-threads.sidebarGrouping-by-project");
    rt.frame(0.2);
    let layout = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        layout["params"]["input"],
        json!({"id":"threads.sidebarGrouping","layer":"user","value":"by-project"})
    );
    let mut updated_grouping = sidebar_grouping.clone();
    updated_grouping["value"] = json!("by-project");
    updated_grouping["layer"] = json!("user");
    let initial=rect(&rt,"selection-setting-choice-threads.sidebarGrouping")[0];
    rt.update(|s, _| s.thread_frame(Data::from_json(&json!({"id":layout["id"],"result":updated_grouping}))).unwrap());
    rt.frame(0.04);
    let moving=element(&rt,"selection-setting-choice-threads.sidebarGrouping");
    assert!(moving.rect[0]>initial && moving.rect[0]<moving.target[0],"{initial} {:?} {:?}",moving.rect,moving.target);
    rt.frame(0.3);
    assert!(rt.find("add-project").is_some());
    assert!(
        rt.find("setting-row-terminal.shell").is_none(),
        "General exposed a shell executable"
    );
    rt.click("settings-nav-threads");
    rt.frame(0.2);
    assert!(shows(&rt, "Default shell"));
    assert!(!shows(&rt, "terminal.shell"));
    assert!(!shows(&rt, "inbox.pollInterval"));
    assert!(!shows(&rt, "Saved token"));

    let term_group = rect(&rt, "settings-group-heading-threads-Terminal");
    assert_eq!(
        [term_group[0], term_group[2], term_group[3]],
        [470., 722., 35.]
    );
    let shell_row = rect(&rt, "setting-row-terminal.shell");
    assert_eq!(
        [shell_row[0], shell_row[2], shell_row[3]],
        [470., 722., 54.]
    );
    assert!(
        rt.find("setting-reset-terminal.shell").is_none(),
        "inherited space settings must not be erased"
    );
    let shell_input = rect(&rt, "setting-edit-terminal.shell");
    assert_eq!(shell_input[3], 32.);
    assert_eq!(shell_input[0] + shell_input[2], 1192.);

    let field = rect(&rt, "setting-input-terminal.shell");
    rt.click("setting-input-terminal.shell");
    rt.paste("discard");
    rt.frame(0.2);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(rt.find("page-settings").is_some());
    rt.update(|s, _| assert_eq!(s.text_fields["setting-input-terminal.shell"].text, ""));
    assert!(rx.try_recv().is_err());
    rt.paste("/bin/zsh");
    rt.frame(0.2);
    assert_eq!(rect(&rt, "setting-edit-terminal.shell"), shell_input);
    assert_eq!(rect(&rt, "setting-input-terminal.shell")[0], field[0]);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let set_shell = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        set_shell["params"]["input"],
        json!({"id": "terminal.shell", "value": "/bin/zsh", "layer": "user"})
    );
    let mut updated_shell = terminal_shell.clone();
    updated_shell["value"] = json!("/bin/zsh");
    updated_shell["layer"] = json!("user");
    rt.paste("-next");
    rt.frame(0.2);
    reply(&mut rt, &set_shell, updated_shell);
    assert!(
        rt.find("setting-input-terminal.shell").is_some(),
        "a late save must leave a newer edit open"
    );
    rt.update(|s, _| {
        assert_eq!(
            s.text_fields["setting-input-terminal.shell"].text,
            "/bin/zsh-next"
        )
    });
    rt.click("setting-cancel-terminal.shell");
    rt.frame(0.2);
    assert_no_sensitive_leak(&rt, "/bin/zsh", "sensitive shell path hidden after save");
    rt.click("setting-reveal-terminal.shell");
    rt.frame(0.2);
    assert!(shows(&rt, "/bin/zsh"));
    rt.click("setting-reveal-terminal.shell");
    rt.frame(0.2);
    assert_no_sensitive_leak(&rt, "/bin/zsh", "sensitive shell path re-hidden");

    rt.click("settings-nav-general");
    rt.frame(0.2);
    let poll_select = rect(&rt, "setting-select-inbox.pollInterval");
    assert_eq!(poll_select[3], 32.);
    assert_eq!(poll_select[0] + poll_select[2], 1192.);
    let poll_reset = rect(&rt, "setting-reset-inbox.pollInterval");
    assert_eq!([poll_reset[2], poll_reset[3]], [32., 32.]);
    assert_eq!(poll_reset[0] + poll_reset[2] + 8., poll_select[0]);

    rt.click("setting-select-inbox.pollInterval");
    rt.frame(0.2);
    assert!(rt.find("setting-select-inbox.pollInterval-menu").is_some());
    rt.click("setting-select-inbox.pollInterval-option-custom");
    rt.frame(0.2);
    assert!(rt.find("setting-input-inbox.pollInterval").is_some());
    rt.click("setting-input-inbox.pollInterval");
    rt.paste("bad");
    rt.frame(0.2);
    rt.click("setting-save-inbox.pollInterval");
    rt.frame(0.2);
    assert!(
        rx.try_recv().is_err(),
        "invalid integer must fail validation locally before calling settings.set"
    );
    assert!(rt.find("settings-error").is_some());

    rt.click("setting-cancel-inbox.pollInterval");
    rt.frame(0.2);
    rt.click("setting-select-inbox.pollInterval");
    rt.frame(0.2);
    rt.click("setting-select-inbox.pollInterval-option-custom");
    rt.frame(0.2);
    rt.click("setting-input-inbox.pollInterval");
    press(&mut rt, rune::Key::Backspace);
    press(&mut rt, rune::Key::Backspace);
    rt.paste("120");
    rt.frame(0.2);
    rt.click("setting-save-inbox.pollInterval");
    rt.frame(0.2);
    let set_int = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        set_int["params"]["input"],
        json!({"id": "inbox.pollInterval", "value": 120, "layer": "user"})
    );
    let mut updated_int = inbox_poll.clone();
    updated_int["value"] = json!(120);
    updated_int["layer"] = json!("user");
    reply(&mut rt, &set_int, updated_int);

    rt.click("setting-reset-inbox.pollInterval");
    rt.frame(0.2);
    let reset = next_page_rpc(&rx, "settings.reset");
    assert_eq!(
        reset["params"]["input"],
        json!({"id": "inbox.pollInterval", "layer": "user"})
    );
    let mut reset_int = inbox_poll.clone();
    reset_int["value"] = json!(300);
    reset_int["layer"] = json!("default");
    reply(&mut rt, &reset, reset_int);
    assert!(rt.find("setting-reset-inbox.pollInterval").is_none());

    rt.click("settings-nav-threads");
    rt.frame(0.2);
    assert!(shows(&rt, "Show responses"));
    assert!(shows(&rt, "By paragraph"));
    assert!(shows(&rt, "Resume interrupted runs after restart"));
    assert!(rt.find("setting-row-threads.writer").is_none());
    assert!(shows(&rt, "7 days"));
    assert!(
        !shows(&rt, "{"),
        "raw JSON object must never appear in list"
    );

    let toggle = rect(&rt, "setting-toggle-threads.continueAfterRestart");
    assert_eq!([toggle[2], toggle[3]], [34., 19.]);
    assert_eq!(toggle[0] + toggle[2], 1192.);
    rt.click("setting-toggle-threads.continueAfterRestart");
    rt.frame(0.2);
    let set_bool = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        set_bool["params"]["input"],
        json!({"id": "threads.continueAfterRestart", "value": false, "layer": "user"})
    );
    let mut updated_bool = continue_restart.clone();
    updated_bool["value"] = json!(false);
    updated_bool["layer"] = json!("user");
    reply(&mut rt, &set_bool, updated_bool);

    rt.click("setting-select-threads.responseStreaming");
    rt.frame(0.2);
    rt.click("setting-select-threads.responseStreaming-option-turn");
    rt.frame(0.2);
    let set_stream = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        set_stream["params"]["input"],
        json!({"id": "threads.responseStreaming", "value": "turn", "layer": "user"})
    );
    let mut updated_stream = response_streaming.clone();
    updated_stream["value"] = json!("turn");
    updated_stream["layer"] = json!("user");
    reply(&mut rt, &set_stream, updated_stream);
    assert!(shows(&rt, "Whole turn"));
    rt.click("setting-select-threads.responseStreaming");
    rt.frame(0.2);
    rt.click("setting-select-threads.responseStreaming-option-paragraph");
    rt.frame(0.2);
    let back = next_page_rpc(&rx, "settings.reset");
    assert_eq!(
        back["params"]["input"],
        json!({"id": "threads.responseStreaming", "layer": "user"}),
        "choosing the default again clears the override, so Reset goes away"
    );
    reply(&mut rt, &back, response_streaming.clone());
    assert!(rt.find("setting-reset-threads.responseStreaming").is_none());

    rt.click("settings-nav-threads");
    rt.frame(0.2);
    assert!(shows(&rt, "Recursive"));
    assert!(!shows(&rt, "Allowed folders"));

    rt.click("settings-nav-machines");
    rt.frame(0.2);
    assert!(!shows(&rt, "[") && !shows(&rt, "{"));
    rt.click("setting-input-threads.linkFolders");
    rt.paste("/srv/a, /srv/b");
    rt.frame(0.2);
    rt.click("setting-save-threads.linkFolders");
    rt.frame(0.2);
    let set_folders = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        set_folders["params"]["input"],
        json!({"id": "threads.linkFolders", "value": ["/srv/a", "/srv/b"], "layer": "user"})
    );
    let mut updated_folders = link_folders.clone();
    updated_folders["value"] = json!(["/srv/a", "/srv/b"]);
    updated_folders["layer"] = json!("user");
    reply(&mut rt, &set_folders, updated_folders);
    assert_no_sensitive_leak(&rt, "/srv/a", "link folders hidden by default");
    rt.click("setting-reveal-threads.linkFolders");
    rt.frame(0.2);
    assert!(shows(&rt, "2 folders"));
    assert!(!shows(&rt, "["));

    rt.click("settings-nav-source-control");
    rt.frame(0.2);
    assert!(!shows(&rt, "{"));
    rt.click("setting-input-source-control.accounts");
    rt.paste("github.com=donnes");
    rt.frame(0.2);
    rt.click("setting-save-source-control.accounts");
    rt.frame(0.2);
    let set_accounts = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        set_accounts["params"]["input"],
        json!({"id": "source-control.accounts", "value": {"github.com": "donnes"}, "layer": "user"})
    );
    let mut updated_accounts = accounts.clone();
    updated_accounts["value"] = json!({"github.com": "donnes"});
    updated_accounts["layer"] = json!("user");
    reply(&mut rt, &set_accounts, updated_accounts);
    assert_no_sensitive_leak(&rt, "donnes", "source-control.accounts hidden by default");
    rt.click("setting-reveal-source-control.accounts");
    rt.frame(0.2);
    assert!(shows(&rt, "github.com: donnes"));
    assert!(!shows(&rt, "{"));

    rt.click("settings-nav-machines");
    rt.frame(0.2);
    assert!(!shows(&rt, "{"));
    assert!(shows(&rt,"127.0.0.1:7300"));
    let listen_toggle = rect(&rt, "setting-toggle-machines.listen");
    assert_eq!([listen_toggle[2], listen_toggle[3]], [34., 19.]);
    rt.click("setting-toggle-machines.listen");
    rt.frame(0.2);
    let set_listen = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        set_listen["params"]["input"],
        json!({"id": "machines.listen", "value": {"enabled": true, "host": "127.0.0.1", "port": 7300}, "layer": "user"})
    );
    let mut updated_listen = machines_listen.clone();
    updated_listen["value"]["enabled"] = json!(true);
    updated_listen["layer"] = json!("user");
    reply(&mut rt, &set_listen, updated_listen);

    rt.click("settings-nav-themes");
    rt.frame(0.2);
    assert!(shows(&rt, "Dark"));
    assert!(!shows(&rt, "{"));

    rt.click("settings-nav-demo-ext");
    rt.frame(0.2);
    assert_eq!(rect(&rt, "setting-choice-demo-ext.mode")[3], 32.);
    rt.click("setting-choice-demo-ext.mode-deep");
    rt.frame(0.2);
    let set_ext = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        set_ext["params"]["input"],
        json!({"id": "demo-ext.mode", "value": "deep", "layer": "user"})
    );
    let mut updated_ext = custom_ext_mode.clone();
    updated_ext["value"] = json!("deep");
    updated_ext["layer"] = json!("user");
    reply(&mut rt, &set_ext, updated_ext);

    rt.click("settings-filter");
    rt.paste("git");
    rt.frame(0.2);
    assert!(shows(&rt, "Search"));
    assert!(shows(&rt, "In settings"));
    assert!(shows(&rt, "Fetch in the background"));
    assert!(!shows(&rt, "Saved token"));
    assert!(rt.find("settings-layer").is_none());
    rt.click("settings-search-result-git.fetchInterval");
    rt.frame(0.2);
    assert!(shows(&rt, "Source control"));
    assert!(shows(&rt, "Every 30 seconds"));
    no_loading_text(&rt, "settings after navigation");
}

#[test]
fn settings_scope_follows_the_header_without_switching_the_thread() {
    let (mut rt, rx) = live_header();
    rt.click("composer-t");
    rt.paste("Unsent draft");
    let local = json!({"current":true,"id":"personal","name":"Personal","running":true});
    let other = json!({"id":"lab","name":"Lab","running":true,"path":"/home/spaces/lab"});
    open_spaces(&mut rt, &rx, json!([local, other]));
    setup_click(&mut rt, "settings-nav-general");
    setup_click(&mut rt, "settings-space");
    let list = next_page_rpc(&rx, "spaces.list");
    reply(&mut rt, &list, json!({"current":"personal","spaces":[local,other]}));
    setup_click(&mut rt, "settings-space-lab");
    let watch = rx.try_recv().unwrap();
    assert_eq!(watch["method"], "stream.subscribe");
    assert_eq!(watch["params"]["id"], "settings.changes");
    assert_eq!(watch["space"], json!({"current":"personal","id":"lab","path":other["path"]}));
    let id = "threads.settleOnMerge";
    let mut setting = json!({
        "id":id,"extensionId":"threads","title":"Settle on merge","value":true,
        "default":false,"layer":"user","ui":{"page":"general","scopes":["user","space"]}
    });
    let mut snapshot = standard_settings_ui();
    snapshot["_tag"] = json!("Snapshot");
    snapshot["settings"] = json!([setting]);
    deliver(&mut rt, watch["id"].as_str().unwrap(), snapshot.clone());
    assert!(shows(&rt, "Lab"));
    assert!(rt.find("setting-reset-threads.settleOnMerge").is_none());
    setup_click(&mut rt, "setting-toggle-threads.settleOnMerge");
    let write = next_page_rpc(&rx, "settings.set");
    assert_eq!(write["space"], watch["id"]);
    assert_eq!(write["params"]["input"], json!({"id":id,"layer":"space","value":false}));
    setting["layer"] = json!("space");
    setting["value"] = json!(false);
    reply(&mut rt, &write, setting.clone());
    assert!(rt.find("setting-reset-threads.settleOnMerge").is_some());
    setup_click(&mut rt, "settings-space");
    let _ = next_page_rpc(&rx, "spaces.list");
    setup_click(&mut rt, "settings-machine-defaults");
    let stop = rx.try_recv().unwrap();
    assert_eq!(stop["params"]["requestId"], watch["id"]);
    assert_eq!(stop["space"], watch["id"]);
    let read = next_page_rpc(&rx, "settings.list");
    assert!(read.get("space").is_none());
    assert_eq!(read["params"]["input"], json!({"layer":"user"}));
    reply(&mut rt, &read, snapshot["settings"].clone());
    deliver(&mut rt, watch["id"].as_str().unwrap(), json!({"_tag":"Changed","setting":setting}));
    assert!(shows(&rt, "All spaces"));
    setup_click(&mut rt, "setting-reset-threads.settleOnMerge");
    let reset = next_page_rpc(&rx, "settings.reset");
    assert!(reset.get("space").is_none());
    assert_eq!(reset["params"]["input"], json!({"id":id,"layer":"user"}));
    setup_click(&mut rt, "workspace-page-close");
    assert!(mentions(&rt, "Unsent draft"));
}

#[test]
fn settings_machine_picker_scopes_reads_and_writes_and_discards_late_replies() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    let status = next_page_rpc(&rx, "machines.status");
    let space = next_page_rpc(&rx, "spaces.current");
    let links = next_page_rpc(&rx, "machines.links");
    let shell = json!({
        "id":"terminal.shell",
        "extensionId":"terminal",
        "title":"Default shell",
        "schema":{"type":"string"},
        "default":"",
        "layer":"user",
        "value":"/local",
        "ui":{"page":"threads","section":"Terminal","label":"Default shell","sensitive":true,"sensitiveLabel":"Hidden path"}
    });
    let mut local_ui = standard_settings_ui();
    local_ui["pages"].as_array_mut().unwrap().push(json!({
        "id":"shortcuts","extensionId":"shortcuts","title":"Shortcuts","icon":"keyboard","order":30,"view":"shortcuts.page"
    }));
    reply(&mut rt, &ui, local_ui);
    reply(&mut rt, &status, json!({"machine":"local","name":"Studio"}));
    reply(&mut rt, &space, json!({"space":{"id":"personal","name":"Personal"}}));
    reply(
        &mut rt,
        &links,
        json!({"links":[{"machine":"remote","name":"mbp","label":"MacBook Pro","level":"full-access"},{"machine":"limited","label":"Lab","level":"read-only"}]}),
    );
    reply(&mut rt, &list, json!([shell]));
    let prefetch = next_page_rpc(&rx, "machines.call");
    assert_eq!(
        prefetch["params"]["input"],
        json!({"machine":"remote","command":"settings.list","input":{"layer":"user"}})
    );
    assert!(
        shows(&rt, "All spaces") && shows(&rt, "All machines"),
        "default scope is All spaces + All machines with space picker visible"
    );
    assert!(rt.find("settings-target-local").is_none());
    rt.click("settings-machine");
    rt.frame(0.2);
    assert!(rt.find("settings-machine-menu").is_some());
    assert!(shows(&rt, "Studio") && shows(&rt, "MacBook Pro") && shows(&rt, "Lab"));
    assert!(!shows(&rt, "Use"));
    assert!(rect(&rt, "settings-machine-1")[2] > 200.);
    assert!(!element(&rt, "settings-machine-2").focusable);
    rt.click("settings-machine-1");
    rt.frame(0.2);
    let read_ui = next_page_rpc(&rx, "machines.call");
    assert_eq!(
        read_ui["params"]["input"],
        json!({"machine":"remote","command":"settings.ui","input":{}})
    );
    rt.click("settings-machine");
    rt.frame(0.2);
    rt.click("settings-machine-local");
    rt.frame(0.2);
    let mut other = shell.clone();
    other["value"] = json!("/remote");
    let mut remote_ui = standard_settings_ui();
    remote_ui["pages"].as_array_mut().unwrap().push(json!({
        "id":"shortcuts","extensionId":"shortcuts","title":"Shortcuts","icon":"keyboard","order":30,"view":"shortcuts.page"
    }));
    remote_ui["sections"].as_array_mut().unwrap().push(json!({
        "id":"github.accounts","extensionId":"github","page":"source-control","title":"Accounts",
        "sectionOrder":30,"order":10,"view":"github.settings.accounts"
    }));
    let hidden = json!({"id":"threads.hiddenModels","extensionId":"threads","value":{},"layer":"user","ui":{"page":"providers","hidden":true}});
    reply(&mut rt, &prefetch, json!({"machine":"remote","output":[other, hidden.clone()]}));
    reply(
        &mut rt,
        &read_ui,
        json!({"machine":"remote","output": remote_ui}),
    );
    rt.click("settings-nav-threads");
    rt.frame(0.2);
    assert!(shows(&rt, "All machines"), "machine scope is per page");
    setup_click(&mut rt, "settings-machine");
    setup_click(&mut rt, "settings-machine-local");
    assert!(shows(&rt, "Studio"));
    assert_no_sensitive_leak(&rt, "/local", "local sensitive setting hidden by default");
    rt.click("setting-reveal-terminal.shell");
    rt.frame(0.2);
    assert!(shows(&rt, "/local"));
    rt.click("settings-machine");
    rt.frame(0.2);
    rt.click("settings-machine-1");
    rt.frame(0.2);
    assert!(shows(&rt, "MacBook Pro"));
    assert_no_sensitive_leak(
        &rt,
        "/remote",
        "switching machines re-hides sensitive settings",
    );
    assert_no_sensitive_leak(&rt, "/local", "previous machine value cleared");
    rt.click("setting-reveal-terminal.shell");
    rt.frame(0.2);
    assert!(shows(&rt, "/remote") && !shows(&rt, "/local"));
    // Now switch to shortcuts on MacBook Pro and verify remote shortcuts + providers scoping.
    setup_click(&mut rt, "settings-nav-shortcuts");
    assert!(shows(&rt, "All machines"), "switching page uses that page's own scope");
    let local_keys = next_page_rpc(&rx, "shortcuts.list");
    assert_eq!(local_keys["params"]["input"], json!({"layer":"user"}));
    reply(&mut rt, &local_keys, shortcut_snapshot(|_| {}));
    setup_click(&mut rt, "settings-machine");
    setup_click(&mut rt, "settings-machine-1");
    let read_keys = next_page_rpc(&rx, "machines.call");
    assert_eq!(read_keys["params"]["input"],json!({"machine":"remote","command":"shortcuts.list","input":{"layer":"user"}}));
    reply(&mut rt,&read_keys,json!({"machine":"remote","output":rebound("sidebar.toggle",'u')}));
    setup_click(&mut rt,"shortcut-sidebar.toggle-reset");
    let save_keys = next_page_rpc(&rx, "machines.call");
    assert_eq!(save_keys["params"]["input"],json!({"machine":"remote","command":"shortcuts.reset","input":{"command":"sidebar.toggle","layer":"user"}}));
    reply(&mut rt,&save_keys,json!({"machine":"remote","output":rebound("sidebar.toggle",'x')}));
    let reread = next_page_rpc(&rx, "machines.call");
    assert_eq!(reread["params"],read_keys["params"]);
    reply(&mut rt,&reread,json!({"machine":"remote","output":shortcut_snapshot(|_| {})}));
    assert!(rt.find("shortcut-sidebar.toggle-reset").is_none());
    setup_click(&mut rt,"settings-nav-providers");
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), setup_catalog());
    setup_click(&mut rt, "settings-machine");
    setup_click(&mut rt, "settings-machine-1");
    let providers = next_page_rpc(&rx, "machines.call");
    assert_eq!(providers["params"]["input"]["command"], "threads.providers");
    reply(&mut rt, &providers, json!({"machine":"remote","output":setup_catalog()}));
    let sign_ins = next_page_rpc(&rx, "machines.call");
    assert_eq!(sign_ins["params"]["input"]["command"], "threads.signIns");
    let updates = next_linked_updates(&rx, "remote");
    fail_page_rpc(&mut rt, &sign_ins, "no command named threads.signIns");
    assert!(shows(&rt, "v1.2.3"));
    deliver(
        &mut rt,
        updates["id"].as_str().unwrap(),
        json!({"item":[{"id":"codex","name":"Codex","version":"1.3.0","canUpdate":false}]}),
    );
    rt.frame(0.2);
    assert!(
        shows(&rt, "v1.3.0") && !shows(&rt, "v1.2.3"),
        "the list shows an updated agent's new version while the page stays open"
    );
    assert!(shows(&rt, "Signed in"), "a machine on an older version still shows its own");
    assert!(rt.find("provider-details-codex").is_some());
    assert!(rt.find("provider-reveal-account").is_none());
    setup_click(&mut rt, "provider-model-toggle-mini");
    let hide = next_page_rpc(&rx, "machines.call");
    assert_eq!(hide["params"]["input"]["input"]["value"], json!({"codex":["mini"]}));
    let hidden = json!({"id":"threads.hiddenModels","extensionId":"threads","value":{},"layer":"user","ui":{"page":"providers","hidden":true}});
    reply(&mut rt, &hide, json!({"machine":"remote","output":{"id":"threads.hiddenModels","extensionId":"threads","layer":"user","value":{"codex":["mini"]},"ui":{"page":"providers","hidden":true}}}));
    setup_click(&mut rt, "provider-model-toggle-mini");
    let show = next_page_rpc(&rx, "machines.call");
    assert_eq!(show["params"]["input"]["input"]["value"], json!({}));
    reply(&mut rt, &show, json!({"machine":"remote","output":hidden}));
    setup_click(&mut rt, "provider-model-toggle-mini");
    let hide_again = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &hide_again, json!({"machine":"remote","output":{"id":"threads.hiddenModels","layer":"space","value":{"codex":["large"]}}}));
    let masked = next_page_rpc(&rx, "machines.call");
    assert_eq!(masked["params"]["input"]["command"], "settings.list");
    fail_page_rpc(&mut rt, &masked, "Connection lost");
    assert!(shows(&rt, "Connection lost"));
    rt.click("settings-machine");
    rt.frame(0.2);
    rt.click("settings-machine-all");
    rt.frame(0.2);
    assert!(shows(&rt, "All machines") && !shows(&rt, "/remote"));
}

#[test]
fn choosing_a_default_that_can_change_saves_it() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let watch = rx
        .try_iter()
        .find(|r| r["params"]["id"] == "settings.changes")
        .unwrap();
    let switch = |id: &str, ui: Value| {
        json!({
            "id":id,"extensionId":"settings","title":id,"schema":{"type":"boolean"},
            "layer":"user","value":true,"default":false,"ui":ui
        })
    };
    let settings = json!([
        switch("settings.fixed", json!({"page":"general"})),
        switch("settings.following", json!({"page":"general","defaultChanges":true})),
    ]);
    let mut snapshot = standard_settings_ui();
    snapshot["_tag"] = json!("Snapshot");
    snapshot["settings"] = settings.clone();
    deliver(&mut rt, watch["id"].as_str().unwrap(), snapshot);
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    while rx.try_recv().is_ok() {}

    setup_click(&mut rt, "setting-toggle-settings.fixed");
    let reset = next_page_rpc(&rx, "settings.reset");
    let mut fixed = settings[0].clone();
    fixed["value"] = json!(false);
    fixed["layer"] = json!("default");
    reply(&mut rt, &reset, fixed);

    setup_click(&mut rt, "setting-toggle-settings.following");
    let set = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        set["params"]["input"],
        json!({"id":"settings.following","layer":"user","value":false})
    );
}

#[test]
fn settings_keep_other_switches_lit_while_refreshing_defaults() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let watch = rx
        .try_iter()
        .find(|r| r["params"]["id"] == "settings.changes")
        .unwrap();
    let stream = watch["id"].as_str().unwrap();
    let toggle = json!({
        "id":"settings.developerTools","extensionId":"settings","title":"Show developer tools",
        "schema":{"type":"boolean"},"layer":"user","value":true,"default":false,
        "ui":{"page":"general","section":"Developer"}
    });
    let mut grouping = json!({
        "id":"threads.sidebarGrouping","extensionId":"threads","title":"Group threads by",
        "schema":{"type":"string","enum":["by-status","by-project"]},
        "layer":"default","value":"by-status","default":"by-status","ui":{"page":"general"}
    });
    let shell = json!({"id":"terminal.shell","value":"zsh","layer":"space"});
    let mut snapshot = standard_settings_ui();
    snapshot["_tag"] = json!("Snapshot");
    snapshot["settings"] = json!([toggle, grouping, shell]);
    deliver(&mut rt, stream, snapshot);
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let requests: Vec<_> = rx.try_iter().collect();
    let read = requests
        .iter()
        .find(|r| r["params"]["id"] == "settings.list")
        .unwrap();
    let defaults = json!([toggle, grouping]);
    reply(&mut rt, read, defaults.clone());
    let switch = "setting-toggle-settings.developerTools";
    assert_eq!(element(&rt, switch).opacity, 1.);
    deliver(&mut rt, stream, json!({"_tag":"Changed","setting":shell}));
    let pending = next_page_rpc(&rx, "settings.list");
    assert_eq!(element(&rt, switch).opacity, 1.);
    grouping["value"] = json!("by-project");
    grouping["layer"] = json!("user");
    deliver(
        &mut rt,
        stream,
        json!({"_tag":"Changed","setting":grouping}),
    );
    assert_eq!(
        element(&rt, switch).opacity,
        1.,
        "a grouping change dimmed Developer tools"
    );
    let reset = "setting-reset-threads.sidebarGrouping";
    assert!(rt.find(reset).is_some());
    reply(&mut rt, &pending, defaults);
    assert!(
        rt.find(reset).is_some(),
        "a stale read reverted the grouping"
    );
}

#[test]
fn saved_preferences_apply_before_settings_opens_and_updates_keep_the_draft() {
    let (mut rt, rx) = live_runtime();
    assert!(rt.find("developer").is_none());
    let _stream = connect_thread(&mut rt, &rx);
    let requests: Vec<_> = rx.try_iter().collect();
    let watch = requests
        .iter()
        .find(|c| c["params"]["id"] == "settings.changes")
        .expect("watch desktop preferences on connection");
    assert_eq!(watch["method"], "stream.subscribe");
    let id = watch["id"].as_str().unwrap();
    let listing = requests
        .iter()
        .find(|c| c["params"]["id"] == "projects.list")
        .unwrap();
    let projects = json!({"projects":[{"id":"p","title":"Zeta","workspaceRoot":"/repo"},{"id":"q","title":"Alpha","workspaceRoot":"/other"},{"id":"pin","title":"Zebra","workspaceRoot":"/pinned","pinnedAt":"2026-12-15"}]});
    reply(&mut rt, listing, projects.clone());
    deliver(
        &mut rt,
        id,
        json!({"_tag":"Snapshot","settings":[
            {"id":"settings.developerTools","value":true},
            {"id":"threads.sidebarGrouping","value":"by-project"},
            {"id":"threads.projectOrder","value":"name"},
            {"id":"threads.defaultModel","value":{"instanceId":"agent","model":"demo"}},
            {"id":"threads.defaultPermissions","value":"auto-accept-edits"},
            {"id":"threads.defaultWorkspace","value":"worktree"}
        ]}),
    );
    assert_eq!(
        element(&rt, "developer").label.as_deref(),
        Some("Developer tools")
    );
    rt.click("developer");
    rt.frame(0.3);
    assert!(rt.find("developer-menu").is_some());
    rt.click("dev-perf-hud");
    rt.frame(0.1);
    assert!(rt.find("perf-hud").is_some());
    deliver(
        &mut rt,
        id,
        json!({"_tag":"Changed","setting":{"id":"settings.developerTools","value":false}}),
    );
    for key in ["developer", "developer-menu", "perf-hud"] {
        assert!(rt.find(key).is_none(), "{key} stayed visible");
    }
    assert!(rect(&rt, "pin")[1] < rect(&rt, "q")[1] && rect(&rt, "q")[1] < rect(&rt, "p")[1]);
    new_thread_in(&mut rt, "p");
    for read in rx.try_iter() {
        if read["params"]["id"] == "projects.list" {
            reply(&mut rt, &read, projects.clone());
        }
    }
    assert!(shows(&rt, "Demo model"));
    assert_eq!(
        element(&rt, "draft-workspace").label.as_deref(),
        Some("New worktree")
    );
    rt.click("composer-new");
    rt.paste("Use my defaults");
    deliver(
        &mut rt,
        id,
        json!({"_tag":"Changed","setting":{"id":"threads.sidebarGrouping","value":"by-status"}}),
    );
    assert!(rt.find("add-project").is_none());
    workspace_action(&mut rt, "by-project");
    rt.frame(0.2);
    let save = rx
        .try_iter()
        .find(|c| c["params"]["id"] == "settings.set")
        .expect("the Spaces shortcut should save the same preference as General");
    assert_eq!(
        save["params"]["input"],
        json!({"id":"threads.sidebarGrouping","value":"by-project","layer":"user"})
    );
    reply(
        &mut rt,
        &save,
        json!({"id":"threads.sidebarGrouping","value":"by-project","layer":"user"}),
    );
    assert!(rt.find("add-project").is_some());
    let refresh = rx.try_recv().unwrap();
    assert_eq!(refresh["params"]["id"], "projects.list");
    reply(&mut rt, &refresh, projects);
    rt.click("send");
    rt.frame(0.1);
    let create = rx
        .try_iter()
        .find(|c| c["params"]["id"] == "threads.create")
        .unwrap();
    let input = &create["params"]["input"];
    assert_eq!(input["accessMode"], "auto-accept-edits");
    assert_eq!(input["modelSelection"]["model"], "demo");
    assert!(input.get("workspace").is_none());
}

#[test]
fn new_bot_model_saves_effort_and_speed_and_resets_to_provider_default() {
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
        ("machines.links", json!({"links":[]})),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, name), value);
    }
    reply(&mut rt, &ui, standard_settings_ui());
    let mut model = json!({
        "id":"bots.defaultModel",
        "extensionId":"bots",
        "title":"Default model for new bots",
        "default":null,
        "value":null,
        "layer":"default",
        "schema":{"type":"object"},
        "secrets":[],
        "ui":{"page":"bots","section":"New bots","sectionOrder":10,"order":10,"label":"Default model","hidden":true}
    });
    reply(
        &mut rt,
        &list,
        json!([model, {"id":"threads.defaultModel","value":{"instanceId":"agent","model":"base"}}]),
    );
    rt.click("settings-nav-bots");
    rt.frame(0.2);
    let catalog = json!([{"id":"agent","name":"Demo","driver":"codex","available":true,
    "unattended":{"allowed":true,"notice":"Use an API key."},
    "models":[{"slug":"base","name":"Base model"},{"slug":"demo","name":"Demo model","capabilities":{"optionDescriptors":[
      {"id":"effort","type":"select","label":"Effort","options":[{"id":"low","label":"Low"},{"id":"high","label":"High"}]},
      {"id":"fastMode","type":"boolean","label":"Fast"}
    ]}}]}]);
    let initial_providers = next_page_rpc(&rx, "threads.providers");
    reply(&mut rt, &initial_providers, catalog.clone());
    assert!(shows(&rt, "Base model"));
    assert!(shows(&rt, "Use an API key."));
    rt.click("setting-model");
    rt.frame(0.2);
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        catalog.clone(),
    );

    assert!(rx.try_recv().is_err());
    for (control, choice) in [
        (None, "model-base"),
        (None, "model-demo"),
        (Some("effort"), "effort-high"),
        (Some("speed"), "speed-menu-fast"),
    ] {
        if let Some(control) = control {
            rt.click(control);
            rt.frame(0.2);
            if control == "effort" {
                assert_eq!(rect(&rt, "effort-high")[1] - rect(&rt, "effort-low")[1], 30.);
            }
        }
        rt.click(choice);
        rt.frame(0.2);
        let save = next_page_rpc(&rx, "settings.set");
        assert!(rt.find("model-menu").is_some(),"picker closed on {choice}");
        let input = &save["params"]["input"];
        assert_eq!(input["id"], model["id"]);
        model["value"] = input["value"].clone();
        model["layer"] = json!("user");
        reply(&mut rt, &save, model.clone());
    }
    let value = &model["value"];
    assert_eq!(value["instanceId"], "agent");
    assert_eq!(value["model"], "demo");
    assert!(
        element(&rt, "setting-model")
            .label
            .unwrap()
            .contains("High · Fast")
    );
    assert_eq!(
        element(&rt, "setting-model-effort").text.as_deref(),
        Some("High"),
        "default model trigger keeps effort text"
    );
    assert!(
        rt.find("setting-model-mode-fast").is_some(),
        "default model trigger renders speed as icon"
    );
    assert!(
        !shows(&rt, "High · Fast"),
        "default model trigger must not render speed text alongside the icon"
    );
    let options = value["options"].as_array().unwrap();
    assert!(options.contains(&json!({"id":"effort","value":"high"})));
    assert!(options.contains(&json!({"id":"fastMode","value":true})));
    press(&mut rt, rune::Key::Escape);
    rt.click("setting-reset-bots.defaultModel");
    rt.frame(0.2);
    let reset = next_page_rpc(&rx, "settings.reset");
    assert_eq!(
        reset["params"]["input"],
        json!({"id":"bots.defaultModel","layer":"user"})
    );
    model["value"] = Value::Null;
    model["layer"] = json!("default");
    reply(&mut rt, &reset, model);
    assert!(shows(&rt, "Base model"));
}

#[test]
fn settings_model_picker_picks_the_composer_presets() {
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
        ("machines.links", json!({"links":[]})),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, name), value);
    }
    reply(&mut rt, &ui, standard_settings_ui());
    let mut model = json!({
        "id":"bots.defaultModel",
        "extensionId":"bots",
        "title":"Default model for new bots",
        "default":null,
        "value":null,
        "layer":"default",
        "schema":{"type":"object"},
        "secrets":[],
        "ui":{"page":"bots","section":"New bots","sectionOrder":10,"order":10,"label":"Default model","hidden":true}
    });
    let quick = json!({"id":"quick","instanceId":"agent","model":"demo","options":[{"id":"effort","value":"low"},{"id":"fastMode","value":true}]});
    let deep = json!({"id":"deep","name":"Deep","instanceId":"agent","model":"demo","options":[{"id":"effort","value":"high"}]});
    reply(
        &mut rt,
        &list,
        json!([
            model,
            {"id":"threads.defaultModel","value":{"instanceId":"agent","model":"base"}},
            {"id":"threads.modelPresets","value":[quick, deep],"layer":"user"}
        ]),
    );
    rt.click("settings-nav-bots");
    rt.frame(0.2);
    let catalog = json!([{"id":"agent","name":"Demo","driver":"codex","available":true,
    "models":[{"slug":"base","name":"Base model"},{"slug":"demo","name":"Demo model","capabilities":{"optionDescriptors":[
      {"id":"effort","type":"select","label":"Effort","options":[{"id":"low","label":"Low"},{"id":"high","label":"High"}]},
      {"id":"fastMode","type":"boolean","label":"Fast"}
    ]}}]}]);
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), catalog.clone());
    let open = |rt: &mut Runtime<Window>| {
        rt.click("setting-model");
        rt.frame(0.2);
        reply(rt, &next_page_rpc(&rx, "threads.providers"), catalog.clone());
    };

    let icons = |rt: &Runtime<Window>, key: &str| {
        let row = element(rt, key).path + "/";
        rt.elements()
            .iter()
            .filter(|e| !e.exiting && e.role == "icon" && e.path.starts_with(&row))
            .count()
    };
    open(&mut rt);
    assert!(
        rt.find("rail-presets").is_some() && shows(&rt, "Deep"),
        "the picker opens on the presets, as the composer's does"
    );
    assert!(
        rt.find("presets-save-current").is_none() && rt.find("presets-edit").is_none(),
        "presets are made and edited in the composer and under Providers"
    );
    rt.click("deep");
    rt.frame(0.2);
    let save = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        save["params"]["input"]["value"],
        json!({"instanceId":"agent","model":"demo","options":[{"id":"effort","value":"high"}]})
    );
    assert!(rt.find("model-menu").is_none(), "picking a preset closes the picker");
    model["value"] = save["params"]["input"]["value"].clone();
    model["layer"] = json!("user");
    reply(&mut rt, &save, model.clone());
    assert_eq!(
        element(&rt, "setting-model-effort").text.as_deref(),
        Some("High")
    );

    open(&mut rt);
    assert_eq!(
        icons(&rt, "deep"),
        icons(&rt, "quick") + 1,
        "the saved choice is checked as the Deep preset"
    );
    chord(&mut rt, '1', rune::Mods::default());
    let save = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        save["params"]["input"]["value"],
        json!({"instanceId":"agent","model":"demo","options":[{"id":"effort","value":"low"},{"id":"fastMode","value":true}]}),
        "the first preset's shortcut picks it"
    );
}

#[test]
fn github_settings_account_picker_redacts_logins_chooses_resets_and_handles_signed_out() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.status"),
        json!({"machine":"local","name":"Studio"}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "spaces.current"),
        json!({"space":{"name":"Personal"}}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.links"),
        json!({"links":[]}),
    );
    reply(
        &mut rt,
        &ui,
        json!({
            "pages": [
                {"id":"general","extensionId":"settings","title":"General","icon":"settings","order":10},
                {"id":"source-control","extensionId":"source-control","title":"Source control","icon":"branch","navGroup":"Code","order":200}
            ],
            "sections": [
                {
                    "id":"github.accounts",
                    "extensionId":"github",
                    "page":"source-control",
                    "title":"Accounts",
                    "sectionOrder":30,
                    "order":10,
                    "view":"github.settings.accounts",
                    "props":{"host":"github.com"}
                }
            ]
        }),
    );
    let host_accounts = json!({
        "id": "source-control.accounts",
        "extensionId": "source-control",
        "title": "Account on each code host",
        "schema": {"type": "object", "additionalProperties": {"type": "string"}},
        "default": {},
        "secrets": [],
        "value": {},
        "layer": "default",
        "ui": {
            "page": "source-control",
            "section": "Source control",
            "sectionOrder": 10,
            "order": 20,
            "label": "Account on each code host",
            "control": "string-record",
            "sensitive": true,
            "sensitiveLabel": "Hidden accounts"
        }
    });
    let project_accounts = json!({
        "id": "source-control.projectAccounts",
        "extensionId": "source-control",
        "title": "Account for a repository",
        "schema": {"type": "object", "additionalProperties": {"type": "string"}},
        "default": {},
        "secrets": [],
        "value": {"github.com/donnes/monodrive": "fake-repo-user"},
        "layer": "user",
        "ui": {
            "page": "source-control",
            "section": "Source control",
            "sectionOrder": 10,
            "order": 30,
            "label": "Account for a repository",
            "control": "string-record",
            "sensitive": true,
            "sensitiveLabel": "Hidden accounts"
        }
    });
    reply(&mut rt, &list, json!([host_accounts, project_accounts]));

    rt.click("settings-nav-source-control");
    rt.frame(0.2);
    let accounts_call = next_page_rpc(&rx, "source-control.accounts");
    assert_eq!(
        accounts_call["params"]["input"],
        json!({"host": "github.com", "layer": "user"})
    );
    reply(
        &mut rt,
        &accounts_call,
        json!({
            "host": "github.com",
            "accounts": [
                {"login": "alpha-personal", "source": "command", "active": true},
                {"login": "beta-saved", "source": "saved", "active": false}
            ],
            "chosen": {"login": "alpha-personal", "source": "command", "by": "command"}
        }),
    );

    assert!(shows(&rt, "GitHub"));
    assert!(shows(
        &rt,
        "Repository account overrides take priority over this host default."
    ));
    assert_no_sensitive_leak(
        &rt,
        "alpha-personal",
        "GitHub accounts row hidden by default",
    );
    assert_no_sensitive_leak(&rt, "beta-saved", "GitHub saved login hidden by default");
    assert_no_sensitive_leak(&rt, "fake-repo-user", "repo account hidden by default");

    rt.click("github-account-select");
    rt.frame(0.2);
    assert!(rt.find("github-account-select-menu").is_some());
    assert_no_sensitive_leak(
        &rt,
        "alpha-personal",
        "GitHub account dropdown menu hidden by default",
    );
    assert_no_sensitive_leak(&rt, "beta-saved", "GitHub saved option hidden in menu");

    rt.click("github-account-name-1");
    rt.frame(0.2);
    assert!(shows(&rt, "@beta-saved"));
    assert_no_sensitive_leak(
        &rt,
        "alpha-personal",
        "only the requested account is revealed",
    );
    assert!(
        rx.try_recv().is_err(),
        "revealing a name must not change accounts"
    );
    rt.click("github-account-option-1");
    rt.frame(0.2);
    let choose = next_page_rpc(&rx, "source-control.chooseAccount");
    assert_eq!(
        choose["params"]["input"],
        json!({"host": "github.com", "login": "beta-saved", "layer": "user"})
    );
    reply(&mut rt, &choose, json!({}));
    let refreshed = next_page_rpc(&rx, "source-control.accounts");
    reply(
        &mut rt,
        &refreshed,
        json!({
            "host": "github.com",
            "accounts": [
                {"login": "alpha-personal", "source": "command", "active": true},
                {"login": "beta-saved", "source": "saved", "active": false}
            ],
            "chosen": {"login": "beta-saved", "source": "saved", "by": "host"}
        }),
    );
    assert_no_sensitive_leak(
        &rt,
        "beta-saved",
        "chosen GitHub login stays hidden until revealed",
    );

    rt.click("github-accounts-reveal");
    rt.frame(0.2);
    assert!(shows(&rt, "@beta-saved"));

    rt.click("settings-nav-general");
    rt.frame(0.2);
    rt.click("settings-nav-source-control");
    rt.frame(0.2);
    assert!(rt.find("github-account-row").is_some());
    assert_no_sensitive_leak(
        &rt,
        "beta-saved",
        "returning to Source control stays hidden",
    );

    rt.click("github-accounts-refresh");
    rt.frame(0.2);
    let signed_out_call = next_page_rpc(&rx, "source-control.accounts");
    reply(
        &mut rt,
        &signed_out_call,
        json!({
            "host": "github.com",
            "accounts": [],
            "chosen": null
        }),
    );
    assert!(rt.find("github-copy-login").is_some());
    assert!(shows(
        &rt,
        "Run the copied command in a terminal, then refresh."
    ));
}

#[test]
fn clicking_one_settings_input_preserves_all_settings_inputs() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.016);
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for (name, value) in [
        ("machines.status", json!({"machine":"local","name":"donnes-pc"})),
        ("spaces.current", json!({"space":{"id":"default","name":"Personal"}})),
        ("machines.links", json!({"links":[]})),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, name), value);
    }
    reply(&mut rt, &ui, standard_settings_ui());
    reply(
        &mut rt,
        &list,
        json!([
            {
                "id": "machines.name",
                "extensionId": "machines",
                "title": "Machine name",
                "schema": {"type": "string"},
                "default": "donnes-pc",
                "secrets": [],
                "value": "donnes-pc",
                "layer": "default",
                "ui": {"page": "machines", "section": "This machine", "sectionOrder": 10, "order": 10}
            },
            {
                "id": "tailscale.program",
                "extensionId": "tailscale",
                "title": "Tailscale program",
                "schema": {"type": "string"},
                "default": "tailscale",
                "secrets": [],
                "value": "tailscale",
                "layer": "default",
                "ui": {"page": "machines", "section": "Tailscale", "sectionOrder": 20, "order": 20, "mono": true}
            }
        ]),
    );
    rt.click("settings-nav-machines");
    rt.frame(0.016);
    rt.frame(0.016);
    rt.frame(0.2);

    assert!(shows(&rt, "donnes-pc"), "machines.name should show donnes-pc before click");
    assert!(shows(&rt, "tailscale"), "tailscale.program should show tailscale before click");

    // Click machines.name
    rt.click("setting-input-machines.name");
    rt.frame(0.016);
    rt.frame(0.2);

    assert!(shows(&rt, "donnes-pc"), "after click 1, machines.name must still show donnes-pc");
    assert!(shows(&rt, "tailscale"), "after click 1, tailscale.program must still show tailscale");
    assert_eq!(
        rt.state.text_fields.get("setting-input-machines.name").map(|e| e.text.as_str()),
        Some("donnes-pc"),
        "clicking machines.name must keep its text"
    );
    assert_eq!(
        rt.state.text_fields.get("setting-input-tailscale.program").map(|e| e.text.as_str()),
        Some("tailscale"),
        "clicking machines.name must keep tailscale.program text"
    );

    // Type one character and click second input
    rt.paste("2");
    rt.frame(0.016);
    rt.frame(0.2);
    assert!(shows(&rt, "donnes-pc2"), "after typing, machines.name must show donnes-pc2");
    assert!(shows(&rt, "tailscale"), "after typing in machines.name, tailscale.program must still show tailscale");

    // Click tailscale.program
    rt.click("setting-input-tailscale.program");
    rt.frame(0.016);
    rt.frame(0.2);
    assert!(shows(&rt, "donnes-pc2"), "clicking tailscale.program must keep donnes-pc2");
    assert!(shows(&rt, "tailscale"), "clicking tailscale.program must keep tailscale");
    assert_eq!(
        rt.state.text_fields.get("setting-input-machines.name").map(|e| e.text.as_str()),
        Some("donnes-pc2")
    );
    assert_eq!(
        rt.state.text_fields.get("setting-input-tailscale.program").map(|e| e.text.as_str()),
        Some("tailscale")
    );

    // Switch pages and come back: re-mounting inputs in the same frame that
    // previously-unmounted fields are evicted must not let poll wipe text_fields.
    rt.click("settings-nav-general");
    rt.frame(0.016);
    rt.frame(0.2);
    rt.click("settings-nav-machines");
    rt.frame(0.016);
    rt.frame(0.2);
    assert!(shows(&rt, "donnes-pc"), "after switching back, machines.name must show donnes-pc");
    assert!(shows(&rt, "tailscale"), "after switching back, tailscale.program must show tailscale");
    rt.click("setting-input-machines.name");
    rt.frame(0.016);
    rt.frame(0.2);
    assert!(shows(&rt, "donnes-pc"), "after click post-switch, machines.name must show donnes-pc");
    assert!(shows(&rt, "tailscale"), "after click post-switch, tailscale.program must show tailscale");
}

#[test]
fn about_shows_health_and_persists_the_update_track_without_opening_setup() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for (command, result) in [
        ("machines.status", json!({"name":"Studio"})),
        ("spaces.current", json!({"space":{"name":"Personal"}})),
        (
            "machines.links",
            json!({"links":[{"machine":"second","name":"Other"}]}),
        ),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, command), result);
    }
    let mut track = json!({
        "id":"settings.updateTrack","extensionId":"settings","title":"Update track",
        "value":"stable","default":"stable","layer":"default",
        "ui":{"page":"about","control":"segmented","options":[
            {"value":"stable","label":"Stable"},{"value":"nightly","label":"Nightly"}
        ]}
    });
    reply(&mut rt, &list, json!([track]));
    reply(
        &mut rt,
        &ui,
        json!({
            "pages":[{
                "id":"about", "extensionId":"settings", "title":"About",
                "view":"settings.about", "icon":"info", "keywords":["version","licenses"]
            }],
            "sections":[]
        }),
    );
    rt.click("settings-filter");
    rt.paste("version");
    rt.frame(0.2);
    assert!(rt.find("settings-search-result-page-about").is_some());
    rt.click("settings-search-result-page-about");
    rt.frame(0.2);
    assert!(rt.find("settings-machine").is_none());
    assert!(shows(&rt, env!("CARGO_PKG_VERSION")));
    assert_eq!(rect(&rt, "about-copy")[3], 32.);
    assert!(!shows(&rt, "App") && rt.find("about-setup").is_none());
    let status = rx.try_recv().expect("About reads kernel health");
    assert_eq!(status["method"], "kernel.status");
    assert!(status.get("params").is_none());
    reply(
        &mut rt,
        &status,
        json!({"mcp":{"listening":true,"version":"2.3.1","protocols":["2025-11-25"]}}),
    );
    assert!(shows(&rt, "Connected") && shows(&rt, "2.3.1 · Protocol 2025-11-25"));
    assert!(shows(&rt, "Running"));
    let nightly = "setting-choice-settings.updateTrack-nightly";
    let marker = "selection-setting-choice-settings.updateTrack";
    assert_eq!(
        rect(&rt, marker)[0],
        rect(&rt, "setting-choice-settings.updateTrack-stable")[0]
    );
    rt.click(nightly);
    rt.frame(0.2);
    let save = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        save["params"]["input"],
        json!({"id":"settings.updateTrack","value":"nightly","layer":"user"})
    );
    track["value"] = json!("nightly");
    track["layer"] = json!("user");
    reply(&mut rt, &save, track);
    assert_eq!(rect(&rt, marker)[0], rect(&rt, nightly)[0]);
    rt.click("about-licenses");
    rt.frame(0.2);
    assert!(shows(&rt, "MIT License"));
    rt.click("about-license-geist");
    rt.frame(0.2);
    assert!(shows(&rt, "SIL Open Font License"));
    rt.click("settings-nav-general");
    rt.frame(0.2);
    rt.click("settings-nav-about");
    rt.frame(0.2);
    assert!(rt.find("about-license-geist").is_none());
    let refresh = rx.try_recv().expect("About refreshes MCP status on reopen");
    assert_eq!(refresh["method"], "kernel.status");
    reply(
        &mut rt,
        &refresh,
        json!({"mcp":{"listening":false,"version":"2.3.1","protocols":["2025-11-25"]}}),
    );
    assert!(shows(&rt, "Connected") && shows(&rt, "Down") && !shows(&rt, "Running"));
    assert_eq!(rect(&rt, marker)[0], rect(&rt, nightly)[0]);
}

#[test]
fn the_update_button_downloads_and_restarts_in_place() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let preferences = rx
        .try_iter()
        .find(|v| v["params"]["id"] == "settings.changes")
        .unwrap();
    deliver(
        &mut rt,
        preferences["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[],"pages":[
            {"id":"general","extensionId":"settings","title":"General","icon":"settings","order":10},
            {"id":"about","extensionId":"settings","title":"About","view":"settings.about","icon":"info"}
        ],"sections":[]}),
    );
    let watch = rx
        .try_iter()
        .find(|v| v["method"] == "extension.watch")
        .unwrap();
    receive(
        &mut rt,
        Data::from_json(&json!({"id":watch["id"],"chunk":true,"result":[
            {"_tag":"Snapshot","extensions":[{"id":"updater","state":"active"}]}
        ]})),
    );
    let follow = rx
        .try_iter()
        .find(|v| v["params"]["id"] == "updater.state")
        .expect("the shell follows the updater once it is active");
    assert_eq!(follow["method"], "stream.subscribe");
    let updates = follow["id"].as_str().unwrap().to_owned();
    let mut state = json!({
        "phase":"idle","track":"nightly",
        "current":{"version":"0.1.0","commit":"7d0842275e05b5e3"},
        "available":{"version":"0.2.0-nightly.1","tag":"v0.2.0-nightly.1","commit":"a24f01efa215"}
    });
    deliver(&mut rt, &updates, state.clone());
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    rt.click("settings-nav-about");
    rt.frame(0.2);
    assert!(shows(&rt, "0.1.0") && shows(&rt, "Version 0.2.0-nightly.1 is available."));
    assert!(!shows(&rt, env!("CARGO_PKG_VERSION")));
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    let updater_call = |rx: &Receiver<Value>| {
        rx.try_iter()
            .filter(|v| v["method"] != "stream.subscribe")
            .find(|v| v["params"]["id"].as_str().is_some_and(|id| id.starts_with("updater.")))
            .unwrap()
    };
    assert_eq!(element(&rt, "update").label.as_deref(), Some("Download version 0.2.0-nightly.1"));
    chord(&mut rt, 'k', rune::Mods::default());
    rt.paste(">version");
    rt.frame(0.2);
    rt.click("palette-page-update");
    rt.frame(0.2);
    assert!(rt.find("page-settings").is_none(), "the update button acts in place");
    let prepare = updater_call(&rx);
    assert_eq!(
        prepare["params"],
        json!({"id":"updater.prepare","input":{}})
    );
    state["phase"] = json!("preparing");
    state["step"] = json!("build");
    reply(&mut rt, &prepare, state.clone());
    deliver(&mut rt, &updates, state.clone());
    assert_eq!(element(&rt, "update").label.as_deref(), Some("Downloading update"));
    rt.click("update");
    rt.frame(0.2);
    assert!(rx.try_iter().all(|v| v["params"]["id"].as_str().is_none_or(|id| !id.starts_with("updater."))));
    state["phase"] = json!("ready");
    state.as_object_mut().unwrap().remove("step");
    state["notes"] = json!([
        {"version":"0.2.0-nightly.1","stats":"76 changes from 24 contributors",
         "url":"https://github.com/codemode-studio/unblock/releases/tag/v0.2.0-nightly.1",
         "items":[{"label":"Faster threads","text":"Long threads open at once."}],
         "footer":"Plus 67 more bug fixes and performance improvements."},
        {"version":"0.2.0-nightly.0","items":[{"text":"Side chats keep their drafts."}]}
    ]);
    deliver(&mut rt, &updates, state.clone());
    assert_eq!(element(&rt, "update").label.as_deref(), Some("Restart to update"));
    assert_eq!(rt.take_shell_request(), None);
    let [x, y, w, h] = rect(&rt, "update");
    rt.pointer_move(x + w / 2., y + h / 2.);
    rt.frame(0.1);
    assert!(!shows(&rt, "Update ready to install"), "passing over it opens nothing");
    rt.frame(0.6);
    rt.frame(0.1);
    assert!(shows(&rt, "Update ready to install"));
    assert!(shows(&rt, "76 changes from 24 contributors"));
    assert!(shows(&rt, "0.2.0-nightly.0"), "the card goes on to the releases before it");
    rt.click("update");
    rt.frame(0.3);
    assert!(rt.find("update-notes").is_none(), "the card gives way to the dialog");
    assert!(shows(&rt, "Install update 0.2.0-nightly.1 and restart Unblock?"));
    assert!(shows(&rt, "Plus 67 more bug fixes and performance improvements."));
    let check = updater_call(&rx);
    assert_eq!(check["params"]["id"], "updater.checkMachines");
    rt.click("update-confirm");
    rt.frame(0.2);
    let restart = updater_call(&rx);
    assert_eq!(restart["params"], json!({"id":"updater.restart","input":{}}));
    state["phase"] = json!("restarting");
    deliver(&mut rt, &updates, state.clone());
    assert_eq!(rt.take_shell_request(), None);
    state["window"] = json!(true);
    deliver(&mut rt, &updates, state);
    assert_eq!(
        rt.take_shell_request(),
        Some(rune::Shell::Quit),
        "the window closes for the restart, which opens the new version's"
    );
}

fn now_ms() -> u64 {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    since.unwrap().as_millis() as u64
}

#[test]
fn updating_every_machine_counts_down_in_the_footer() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let (updates, machines) = follow_updates(&mut rt, &rx);
    let ready = json!({
        "phase":"ready","track":"stable","notes":[],
        "current":{"version":"0.1.0","commit":"7d0842275e05b5e3"},
        "available":{"version":"0.2.0","tag":"v0.2.0","commit":"a24f01efa215"}
    });
    deliver(&mut rt, &updates, ready.clone());
    let mut every = json!({
        "checking":true,"here":"desk-linux",
        "machines":[
            {"name":"studio","label":"Studio Mac","version":"0.2.0"},
            {"name":"box","label":"Build box","skipped":"Set up over SSH."}
        ]
    });
    deliver(&mut rt, &machines, every.clone());
    assert_eq!(element(&rt, "update").label.as_deref(), Some("Update 2 machines"));
    for id in ["t", "t2"] {
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":id,"projectId":"p","title":"Fix","section":"working","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z","working":true}}),
        );
    }
    rt.click("update");
    rt.frame(0.3);
    assert!(shows(&rt, "Update 2 machines?"));
    let warning = "2 running threads will be interrupted and can resume after the restart.";
    let [x, _, w, h] = rt.elements().into_iter().find(|e| e.text.as_deref() == Some(warning)).unwrap().rect;
    let [cancel_x, ..] = rect(&rt, "update-cancel");
    assert!(x + w > cancel_x - 8. && h <= 32., "the warning has the room up to Cancel: {w}x{h}");
    assert!(shows(&rt, "desk-linux") && shows(&rt, "Studio Mac") && shows(&rt, "restarts last"));
    assert!(!shows(&rt, "Set up over SSH."));
    rt.click("update-skipped");
    rt.frame(0.2);
    assert!(shows(&rt, "Set up over SSH."));
    let _ = rx.try_iter().count();
    rt.click("update-confirm");
    rt.frame(0.3);
    let update = next_page_rpc(&rx, "updater.update");
    assert_eq!(update["params"]["input"], json!({}));
    reply(&mut rt, &update, json!({}));
    every["run"] = json!({"active":true,"version":"0.2.0","machines":[
        {"name":"studio","label":"Studio Mac","status":"downloading","startedAt":now_ms(),"percent":40}
    ]});
    deliver(&mut rt, &machines, every.clone());
    let says = |rt: &Runtime<Window>| element(rt, "update-details").label.unwrap();
    assert!(shows(&rt, "Studio Mac"));
    assert_eq!(says(&rt), "Updating Studio Mac, 40%", "the progress is that of the machine it names");
    let [x, _, w, _] = rect(&rt, "update");
    let [track_x, _, track_w, _] = rect(&rt, "footer");
    assert!((x + w - track_x - track_w).abs() < 1., "it ends where the button did");
    let [usage_x, _, usage_w, _] = rect(&rt, "usage");
    assert!(x > usage_x + usage_w + 8., "it is as wide as what it says");
    rt.click("update-details");
    rt.frame(0.3);
    assert!(shows(&rt, "downloading 40%") && shows(&rt, "This app"));
    every["run"]["machines"][0]["status"] = json!("restarting");
    deliver(&mut rt, &machines, every.clone());
    assert_eq!(says(&rt), "Restarting Studio Mac");
    assert!(!shows(&rt, "Restarting Studio Mac"), "the spinner says that it restarts");
    every["run"]["machines"][0]["status"] = json!("done");
    every["run"]["restartAt"] = json!(now_ms() + 60_000);
    deliver(&mut rt, &machines, every.clone());
    assert!(says(&rt).starts_with("Restart in "));
    rt.click("update-details");
    rt.frame(0.2);
    let restart = next_page_rpc(&rx, "updater.restart");
    assert_eq!(restart["params"]["input"], json!({}));
    assert!(rt.find("update-run").is_none());
    reply(&mut rt, &restart, ready);
    rt.click("update-action");
    rt.frame(0.2);
    let _ = next_page_rpc(&rx, "updater.dismiss");
    every.as_object_mut().unwrap().remove("run");
    every["machines"] = json!([]);
    deliver(&mut rt, &machines, every);
    assert_eq!(
        element(&rt, "update").label.as_deref(),
        Some("Restart to update"),
        "Later keeps the update ready"
    );
}

#[test]
fn about_says_why_an_update_cannot_be_installed() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let preferences = rx
        .try_iter()
        .find(|v| v["params"]["id"] == "settings.changes")
        .unwrap();
    deliver(
        &mut rt,
        preferences["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[{
            "id":"settings.updateTrack","extensionId":"settings","title":"Update track",
            "value":"stable","default":"stable","layer":"default",
            "ui":{"page":"about","control":"segmented","options":[
                {"value":"stable","label":"Stable"},{"value":"nightly","label":"Nightly"}
            ]}
        }],"pages":[
            {"id":"general","extensionId":"settings","title":"General","icon":"settings","order":10},
            {"id":"about","extensionId":"settings","title":"About","view":"settings.about","icon":"info"}
        ],"sections":[]}),
    );
    let watch = rx
        .try_iter()
        .find(|v| v["method"] == "extension.watch")
        .unwrap();
    receive(
        &mut rt,
        Data::from_json(&json!({"id":watch["id"],"chunk":true,"result":[
            {"_tag":"Snapshot","extensions":[{"id":"updater","state":"active"}]}
        ]})),
    );
    let updates = rx
        .try_iter()
        .find(|v| v["params"]["id"] == "updater.state")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    deliver(
        &mut rt,
        &updates,
        json!({"phase":"unsupported","track":"stable","reason":"This kernel didn’t start from the stable checkout."}),
    );
    assert!(rt.find("update").is_none(), "nothing here can be updated");
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    rt.click("settings-nav-about");
    rt.frame(0.2);
    let reason = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref() == Some("This kernel didn’t start from the stable checkout."))
        .unwrap();
    assert_eq!(
        reason.text_color,
        rune::color::hex(&Theme::fixture().colors["text-weak"]),
        "a line with no color of its own takes its style's"
    );
    assert!(rt.find("about-update").is_none());
    assert!(shows(&rt, "Update track"));
    deliver(
        &mut rt,
        &updates,
        json!({
            "phase":"unsupported","track":"stable","package":"unblock-nightly-bin",
            "reason":"Installed as the package unblock-nightly-bin.",
            "current":{"version":"0.1.0-nightly.1","commit":"7d0842275e05b5e3"}
        }),
    );
    assert!(shows(&rt, "Installed as the package unblock-nightly-bin."));
    assert!(shows(&rt, "0.1.0-nightly.1"));
    assert!(!shows(&rt, "Update track"), "a package has no track to choose");
    deliver(
        &mut rt,
        &updates,
        json!({
            "phase":"ready","track":"stable",
            "current":{"version":"0.1.0","commit":"7d0842275e05b5e3"},
            "available":{"version":"0.2.0","tag":"v0.2.0","commit":"a24f01efa215"},
            "failed":{"version":"0.2.0","commit":"a24f01efa215","reason":"The kernel didn't start."}
        }),
    );
    assert!(shows(
        &rt,
        "Version 0.2.0 didn’t start, so Unblock kept 0.1.0. The kernel didn't start."
    ));
    assert!(shows(&rt, "Restart to update"));
}

#[test]
fn a_settings_page_keeps_its_inset_on_every_side_when_scrolled_to_the_end() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    reply(&mut rt, &list, json!([]));
    reply(
        &mut rt,
        &ui,
        json!({"pages":[{"id":"about","extensionId":"settings","title":"About","view":"settings.about","icon":"info"}],"sections":[]}),
    );
    rt.click("settings-nav-about");
    rt.frame(0.2);
    rt.click("about-licenses");
    rt.frame(0.2);
    let clip = rect(&rt, "settings-list");
    let page = rect(&rt, "settings-page-about");
    assert!(page[1] >= clip[1] + 1., "the clip cuts the top edge of the page");
    rt.wheel(clip[0] + 300., clip[1] + 300., -6000.);
    rt.frame(0.5);
    let page = rect(&rt, "settings-page-about");
    let [x, y, w, h] = rect(&rt, "settings-main");
    let side = page[0] - x;
    assert_eq!(x + w - (page[0] + page[2]), side);
    assert_eq!(y + h - (page[1] + page[3]), side);
}

#[test]
fn github_settings_account_picker_honors_space_all_spaces_other_space_and_project_scope() {
    let (mut rt, rx) = live_header();
    let local = json!({"current":true,"id":"personal","name":"Personal","running":true});
    let other = json!({"id":"lab","name":"Lab","running":true,"path":"/home/spaces/lab"});
    let sc_ui = json!({
        "pages": [
            {"id":"general","extensionId":"settings","title":"General","icon":"settings","order":10},
            {"id":"projects","extensionId":"projects","title":"Projects","view":"projects.settings","order":105},
            {"id":"source-control","extensionId":"source-control","title":"Source control","icon":"branch","navGroup":"Code","order":200}
        ],
        "sections": [
            {
                "id":"github.accounts",
                "extensionId":"github",
                "page":"source-control",
                "title":"Accounts",
                "sectionOrder":30,
                "order":10,
                "scopes":["user","space","machine"],
                "view":"github.settings.accounts",
                "props":{"host":"github.com"}
            }
        ]
    });
    let host_user = json!({
        "id": "source-control.accounts",
        "extensionId": "source-control",
        "title": "Account on each code host",
        "schema": {"type": "object", "additionalProperties": {"type": "string"}},
        "default": {},
        "secrets": [],
        "value": {"github.com": "alpha-shared"},
        "layer": "user",
        "ui": {"page": "source-control", "scopes": ["user", "space"], "hidden": true}
    });
    let project_user = json!({
        "id": "source-control.projectAccounts",
        "extensionId": "source-control",
        "title": "Account for a repository",
        "schema": {"type": "object", "additionalProperties": {"type": "string"}},
        "default": {},
        "secrets": [],
        "value": {},
        "layer": "default",
        "ui": {"page": "source-control", "scopes": ["user", "space", "project"], "hidden": true}
    });

    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.status"),
        json!({"machine":"local","name":"Studio"}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "spaces.current"),
        json!({"space": local}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.links"),
        json!({"links":[]}),
    );
    reply(&mut rt, &ui, sc_ui.clone());
    reply(&mut rt, &list, json!([host_user.clone(), project_user.clone()]));

    let accounts_payload = |chosen: Value, overridden: Option<bool>| {
        let mut obj = json!({
            "host": "github.com",
            "accounts": [
                {"login": "alpha-shared", "source": "command", "active": true},
                {"login": "beta-work", "source": "saved", "active": false}
            ],
            "chosen": chosen
        });
        if let Some(flag) = overridden {
            obj["overridden"] = json!(flag);
        }
        obj
    };

    setup_click(&mut rt, "settings-nav-source-control");
    let read_default_all = next_page_rpc(&rx, "source-control.accounts");
    assert_eq!(
        read_default_all["params"]["input"],
        json!({"host": "github.com", "layer": "user"})
    );
    reply(
        &mut rt,
        &read_default_all,
        accounts_payload(
            json!({"login": "alpha-shared", "source": "command", "by": "host"}),
            None,
        ),
    );
    setup_click(&mut rt, "settings-space");
    let spaces_list0 = next_page_rpc(&rx, "spaces.list");
    reply(
        &mut rt,
        &spaces_list0,
        json!({"current": "personal", "spaces": [local.clone(), other.clone()]}),
    );
    setup_click(&mut rt, "settings-space-personal");
    let read_personal = next_page_rpc(&rx, "source-control.accounts");
    assert_eq!(read_personal["params"]["input"], json!({"host": "github.com"}));
    reply(
        &mut rt,
        &read_personal,
        accounts_payload(
            json!({"login": "alpha-shared", "source": "command", "by": "host"}),
            Some(false),
        ),
    );
    assert!(
        rt.find("github-account-reset").is_none(),
        "inherited account in space should not show reset until overridden"
    );

    setup_click(&mut rt, "github-account-select");
    setup_click(&mut rt, "github-account-option-1");
    let choose_personal = next_page_rpc(&rx, "source-control.chooseAccount");
    assert_eq!(
        choose_personal["params"]["input"],
        json!({"host": "github.com", "login": "beta-work", "layer": "space"})
    );
    reply(&mut rt, &choose_personal, json!({}));
    reply(
        &mut rt,
        &next_page_rpc(&rx, "source-control.accounts"),
        accounts_payload(
            json!({"login": "beta-work", "source": "saved", "by": "host"}),
            Some(true),
        ),
    );
    assert_eq!(
        element(&rt, "github-account-reset").label.as_deref(),
        Some("Inherit from All spaces")
    );

    setup_click(&mut rt, "github-account-select");
    setup_click(&mut rt, "github-account-option-active");
    let mask_personal = next_page_rpc(&rx, "source-control.chooseAccount");
    assert_eq!(
        mask_personal["params"]["input"],
        json!({"host": "github.com", "login": null, "layer": "space"})
    );
    reply(&mut rt, &mask_personal, json!({}));
    reply(
        &mut rt,
        &next_page_rpc(&rx, "source-control.accounts"),
        accounts_payload(
            json!({"login": "alpha-shared", "source": "command", "by": "command"}),
            Some(true),
        ),
    );
    assert_eq!(
        element(&rt, "github-account-reset").label.as_deref(),
        Some("Inherit from All spaces")
    );

    setup_click(&mut rt, "github-account-reset");
    let inherit_personal = next_page_rpc(&rx, "source-control.chooseAccount");
    assert_eq!(
        inherit_personal["params"]["input"],
        json!({"host": "github.com", "login": null, "layer": "space", "inherit": true})
    );
    reply(&mut rt, &inherit_personal, json!({}));
    reply(
        &mut rt,
        &next_page_rpc(&rx, "source-control.accounts"),
        accounts_payload(
            json!({"login": "alpha-shared", "source": "command", "by": "host"}),
            Some(false),
        ),
    );
    assert!(rt.find("github-account-reset").is_none());

    setup_click(&mut rt, "settings-space");
    let spaces_list = next_page_rpc(&rx, "spaces.list");
    reply(
        &mut rt,
        &spaces_list,
        json!({"current": "personal", "spaces": [local.clone(), other.clone()]}),
    );
    setup_click(&mut rt, "settings-space-lab");
    let watch = rx.try_recv().unwrap();
    assert_eq!(watch["method"], "stream.subscribe");
    assert_eq!(watch["space"]["id"], "lab");
    let mut lab_snapshot = sc_ui.clone();
    lab_snapshot["_tag"] = json!("Snapshot");
    let mut lab_host = host_user.clone();
    lab_host["layer"] = json!("space");
    lab_host["value"] = json!({"github.com": "beta-work"});
    lab_snapshot["settings"] = json!([lab_host, project_user.clone()]);
    deliver(&mut rt, watch["id"].as_str().unwrap(), lab_snapshot);
    let read_lab = next_page_rpc(&rx, "source-control.accounts");
    assert_eq!(read_lab["space"], watch["id"]);
    assert_eq!(read_lab["params"]["input"], json!({"host": "github.com"}));
    reply(
        &mut rt,
        &read_lab,
        accounts_payload(
            json!({"login": "beta-work", "source": "saved", "by": "host"}),
            Some(true),
        ),
    );
    deliver(
        &mut rt,
        watch["id"].as_str().unwrap(),
        json!({"_tag":"Changed","setting":host_user.clone()}),
    );
    let changed = next_page_rpc(&rx, "source-control.accounts");
    assert_eq!(changed["space"], watch["id"]);
    reply(
        &mut rt,
        &changed,
        accounts_payload(
            json!({"login": "alpha-shared", "source": "command", "by": "host"}),
            Some(false),
        ),
    );
    assert!(rt.find("github-account-reset").is_none());
    setup_click(&mut rt, "github-account-select");
    setup_click(&mut rt, "github-account-option-0");
    let choose_lab = next_page_rpc(&rx, "source-control.chooseAccount");
    assert_eq!(choose_lab["space"], watch["id"]);
    assert_eq!(
        choose_lab["params"]["input"],
        json!({"host": "github.com", "login": "alpha-shared", "layer": "space"})
    );
    reply(&mut rt, &choose_lab, json!({}));
    let refresh_lab = next_page_rpc(&rx, "source-control.accounts");
    assert_eq!(refresh_lab["space"], watch["id"]);
    reply(
        &mut rt,
        &refresh_lab,
        accounts_payload(
            json!({"login": "alpha-shared", "source": "command", "by": "host"}),
            Some(true),
        ),
    );

    setup_click(&mut rt, "settings-space");
    let spaces_list2 = next_page_rpc(&rx, "spaces.list");
    reply(
        &mut rt,
        &spaces_list2,
        json!({"current": "personal", "spaces": [local.clone(), other.clone()]}),
    );
    setup_click(&mut rt, "settings-machine-defaults");
    let stop = rx.try_recv().unwrap();
    assert_eq!(stop["params"]["requestId"], watch["id"]);
    assert_eq!(stop["space"], watch["id"]);
    let read_all_settings = next_page_rpc(&rx, "settings.list");
    assert_eq!(read_all_settings["params"]["input"], json!({"layer": "user"}));
    reply(
        &mut rt,
        &read_all_settings,
        json!([host_user.clone(), project_user.clone()]),
    );
    // Returning to All spaces reuses the cached accounts without flashing or re-fetching.
    assert_eq!(
        element(&rt, "github-account-reset").label.as_deref(),
        Some("Use automatic GitHub account")
    );
    setup_click(&mut rt, "github-account-reset");
    let clear_all = next_page_rpc(&rx, "source-control.chooseAccount");
    assert!(clear_all.get("space").is_none());
    assert_eq!(
        clear_all["params"]["input"],
        json!({"host": "github.com", "login": null, "layer": "user"})
    );
    reply(&mut rt, &clear_all, json!({}));
    let refresh_all = next_page_rpc(&rx, "source-control.accounts");
    assert_eq!(
        refresh_all["params"]["input"],
        json!({"host": "github.com", "layer": "user"})
    );
    reply(
        &mut rt,
        &refresh_all,
        accounts_payload(
            json!({"login": "alpha-shared", "source": "command", "by": "command"}),
            None,
        ),
    );
    assert!(rt.find("github-account-reset").is_none());

    setup_click(&mut rt, "settings-space");
    let spaces_list3 = next_page_rpc(&rx, "spaces.list");
    reply(
        &mut rt,
        &spaces_list3,
        json!({"current": "personal", "spaces": [local.clone(), other.clone()]}),
    );
    setup_click(&mut rt, "settings-space-personal");
    setup_click(&mut rt, "settings-nav-projects");
    let project = json!({"id":"p","title":"unblock","workspaceRoot":"/repo","scripts":[]});
    let projects = next_page_rpc(&rx, "projects.list");
    reply(&mut rt, &projects, json!({"projects":[project.clone()]}));
    setup_click(&mut rt, "settings-space");
    let spaces_list4 = next_page_rpc(&rx, "spaces.list");
    reply(
        &mut rt,
        &spaces_list4,
        json!({"current": "personal", "spaces": [local.clone(), other.clone()]}),
    );
    setup_click(&mut rt, "settings-space-personal");
    setup_click(&mut rt, "project-settings-0");
    let detail = next_page_rpc(&rx, "projects.get");
    reply(
        &mut rt,
        &detail,
        json!({
            "project": project,
            "threadCount": 0,
            "repository": {"name": "unblock", "canonicalKey": "github.com/donnes/unblock"},
            "repositories": [],
            "checkouts": [{"path": "/repo", "branch": "main"}]
        }),
    );
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), json!([]));
    let read_project = next_page_rpc(&rx, "source-control.accounts");
    assert_eq!(
        read_project["params"]["input"],
        json!({"host": "github.com", "folder": "/repo"})
    );
    reply(
        &mut rt,
        &read_project,
        json!({
            "host": "github.com",
            "repository": "github.com/donnes/unblock",
            "accounts": [
                {"login": "alpha-shared", "source": "command", "active": true},
                {"login": "beta-work", "source": "saved", "active": false}
            ],
            "chosen": {"login": "alpha-shared", "source": "command", "by": "host"},
            "overridden": false
        }),
    );
    setup_click(&mut rt, "github-account-select");
    setup_click(&mut rt, "github-account-option-1");
    let choose_project = next_page_rpc(&rx, "source-control.chooseAccount");
    assert_eq!(
        choose_project["params"]["input"],
        json!({"host": "github.com", "folder": "/repo", "login": "beta-work", "layer": "space"})
    );
    reply(&mut rt, &choose_project, json!({"repository": "github.com/donnes/unblock"}));
    reply(
        &mut rt,
        &next_page_rpc(&rx, "source-control.accounts"),
        json!({
            "host": "github.com",
            "repository": "github.com/donnes/unblock",
            "accounts": [
                {"login": "alpha-shared", "source": "command", "active": true},
                {"login": "beta-work", "source": "saved", "active": false}
            ],
            "chosen": {"login": "beta-work", "source": "saved", "by": "project"},
            "overridden": true
        }),
    );
    assert_eq!(
        element(&rt, "github-account-reset").label.as_deref(),
        Some("Inherit from All spaces")
    );
    setup_click(&mut rt, "github-account-reset");
    let inherit_project = next_page_rpc(&rx, "source-control.chooseAccount");
    assert_eq!(
        inherit_project["params"]["input"],
        json!({"host": "github.com", "folder": "/repo", "login": null, "layer": "space", "inherit": true})
    );
}

#[test]
fn settings_all_machines_shows_mixed_and_machine_diff_popover_and_isolates_page_scopes() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.status"),
        json!({"machine":"local","name":"Studio"}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "spaces.current"),
        json!({"space":{"id":"personal","name":"Personal"}}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.links"),
        json!({"links":[{"machine":"remote","name":"mbp","label":"MacBook Pro","level":"full-access"}]}),
    );
    reply(&mut rt, &ui, standard_settings_ui());
    let local_stream = json!({
        "id": "threads.responseStreaming",
        "extensionId": "threads",
        "title": "Show responses",
        "schema": {"type": "string", "enum": ["paragraph", "turn"]},
        "default": "paragraph",
        "value": "paragraph",
        "layer": "user",
        "ui": {
            "page": "threads",
            "section": "Conversation",
            "label": "Show responses",
            "control": "select",
            "options": [
                {"value": "paragraph", "label": "By paragraph"},
                {"value": "turn", "label": "Whole turn"}
            ]
        }
    });
    let mut remote_stream = local_stream.clone();
    remote_stream["value"] = json!("turn");
    let workspace = json!({
        "id":"threads.defaultWorkspace","extensionId":"threads","title":"Workspace",
        "schema":{"type":"string","enum":["local","worktree"]},
        "default":"worktree","value":"worktree","layer":"default",
        "ui":{"page":"threads","section":"New threads","control":"segmented","scopes":["user","space"],
              "hint":"A new worktree keeps changes separate. Projects can override this.",
              "options":[{"value":"local","label":"Current checkout"},{"value":"worktree","label":"New worktree"}]}
    });
    let mut checkout = workspace.clone();
    checkout["value"] = json!("local");
    checkout["layer"] = json!("user");
    let mut masked = checkout.clone();
    masked["layer"] = json!("space");
    reply(&mut rt, &list, json!([local_stream, checkout]));
    let remote_read = next_page_rpc(&rx, "machines.call");
    setup_click(&mut rt, "settings-nav-threads");
    assert!(shows(&rt, "All machines") && shows(&rt, "All spaces"));
    setup_click(&mut rt, "setting-reset-threads.defaultWorkspace");
    let local = next_page_rpc(&rx, "settings.reset");
    let remote = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &local, workspace.clone());
    reply(&mut rt, &remote, json!({"machine":"remote","output":masked}));
    reply(&mut rt, &remote_read, json!({"machine":"remote","output":[remote_stream, checkout]}));
    assert!(rt.find("setting-mixed-threads.defaultWorkspace").is_none(), "stale initial read flashed Mixed");
    let refresh = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &refresh, json!({"machine":"remote","output":[remote_stream, workspace]}));
    assert!(shows(&rt, "Mixed"), "differing machine values show Mixed");
    assert!(rt.find("setting-mixed-threads.responseStreaming").is_some());
    setup_click(&mut rt, "setting-mixed-threads.responseStreaming");
    assert!(rt.find("setting-mixed-threads.responseStreaming-menu").is_some());
    assert!(shows(&rt, "Studio") && shows(&rt, "By paragraph"));
    assert!(shows(&rt, "MacBook Pro") && shows(&rt, "Whole turn"));
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);

    let row = "setting-row-threads.defaultWorkspace";
    let marker = "selection-setting-choice-threads.defaultWorkspace";
    let bounds = rect(&rt, row);
    let worktree_x = rect(&rt, marker)[0];
    setup_click(&mut rt, "setting-choice-threads.defaultWorkspace-local");
    let local = next_page_rpc(&rx, "settings.set");
    let remote = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &local, checkout.clone());
    assert!(rt.find("setting-mixed-threads.defaultWorkspace").is_none(), "local reply flashed Mixed");
    assert_eq!(rect(&rt, row), bounds);
    assert!(rect(&rt, marker)[0] < worktree_x);
    assert!(rt.find("setting-mixed-threads.responseStreaming").is_some());
    reply(&mut rt, &remote, json!({"machine":"remote","output":checkout}));

    setup_click(&mut rt, "setting-choice-threads.defaultWorkspace-worktree");
    let local = next_page_rpc(&rx, "settings.reset");
    let remote = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &remote, json!({"machine":"remote","output":workspace}));
    assert!(rt.find("setting-mixed-threads.defaultWorkspace").is_none(), "remote reply flashed Mixed");
    assert_eq!(rect(&rt, row), bounds);
    assert_eq!(rect(&rt, marker)[0], worktree_x);
    reply(&mut rt, &local, workspace.clone());
    assert!(rt.find("setting-reset-threads.defaultWorkspace").is_none());

    setup_click(&mut rt, "setting-choice-threads.defaultWorkspace-local");
    let local = next_page_rpc(&rx, "settings.set");
    let earlier = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &local, checkout.clone());
    setup_click(&mut rt, "setting-reset-threads.defaultWorkspace");
    let reset = next_page_rpc(&rx, "settings.reset");
    let latest = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &reset, workspace.clone());
    reply(&mut rt, &latest, json!({"machine":"remote","output":workspace}));
    reply(&mut rt, &earlier, json!({"machine":"remote","output":checkout}));
    assert!(rt.find("setting-mixed-threads.defaultWorkspace").is_none(), "late reply revived an older choice");

    setup_click(&mut rt, "setting-choice-threads.defaultWorkspace-local");
    let local = next_page_rpc(&rx, "settings.set");
    let remote = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &local, checkout.clone());
    let mut masked = workspace.clone();
    masked["layer"] = json!("space");
    reply(&mut rt, &remote, json!({"machine":"remote","output":masked}));
    let refresh = next_page_rpc(&rx, "machines.call");
    assert!(rt.find("setting-mixed-threads.defaultWorkspace").is_none(), "space override flashed Mixed during refresh");
    reply(&mut rt, &refresh, json!({"machine":"remote","output":[remote_stream, checkout]}));

    // Changing scope on Threads to Studio does not affect General.
    setup_click(&mut rt, "settings-machine");
    setup_click(&mut rt, "settings-machine-local");
    assert!(shows(&rt, "Studio"));
    assert!(!shows(&rt, "Mixed") && shows(&rt, "By paragraph"));
    setup_click(&mut rt, "settings-nav-general");
    assert!(shows(&rt, "All machines"), "General keeps its own All machines scope");
    setup_click(&mut rt, "settings-nav-threads");
    assert!(shows(&rt, "Studio"), "Threads remembers Studio");
}

#[test]
fn source_control_github_accounts_stay_cached_across_unrelated_settings_and_scope_switches() {
    let (mut rt, rx) = live_header();
    let local = json!({"current":true,"id":"personal","name":"Personal","running":true});
    let other = json!({"id":"lab","name":"Lab","running":true,"path":"/home/spaces/lab"});
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    reply(&mut rt, &next_page_rpc(&rx, "machines.status"), json!({"machine":"local","name":"Studio"}));
    reply(&mut rt, &next_page_rpc(&rx, "spaces.current"), json!({"space": local.clone()}));
    reply(&mut rt, &next_page_rpc(&rx, "machines.links"), json!({"links":[]}));
    reply(
        &mut rt,
        &ui,
        json!({
            "pages": [
                {"id":"general","extensionId":"settings","title":"General","icon":"settings","order":10},
                {"id":"source-control","extensionId":"source-control","title":"Source control","icon":"branch","navGroup":"Code","order":200}
            ],
            "sections": [{
                "id":"github.accounts","extensionId":"github","page":"source-control","title":"Accounts",
                "sectionOrder":30,"order":10,"scopes":["user","space","machine"],
                "view":"github.settings.accounts","props":{"host":"github.com"}
            }]
        }),
    );
    let git_fetch = json!({
        "id": "git.fetchInterval",
        "extensionId": "git",
        "title": "Fetch in the background",
        "schema": {"type": "integer"},
        "default": 30,
        "value": 30,
        "layer": "default",
        "ui": {
            "page": "source-control",
            "section": "Git",
            "label": "Fetch in the background",
            "control": "select",
            "options": [{"value": 0, "label": "Off"}, {"value": 30, "label": "Every 30 seconds"}]
        }
    });
    reply(&mut rt, &list, json!([git_fetch.clone()]));
    setup_click(&mut rt, "settings-nav-source-control");
    let read_accounts = next_page_rpc(&rx, "source-control.accounts");
    reply(
        &mut rt,
        &read_accounts,
        json!({
            "host": "github.com",
            "accounts": [
                {"login": "donnes", "source": "command", "active": true},
                {"login": "work", "source": "saved", "active": false}
            ],
            "chosen": {"login": "donnes", "source": "command", "by": "command"}
        }),
    );
    assert!(rt.find("github-account-select").is_some());

    // Changing an unrelated setting (git.fetchInterval) must NOT reload GitHub accounts.
    setup_click(&mut rt, "setting-select-git.fetchInterval");
    setup_click(&mut rt, "setting-select-git.fetchInterval-option-0");
    let set_fetch = next_page_rpc(&rx, "settings.set");
    let mut updated = git_fetch;
    updated["value"] = json!(0);
    updated["layer"] = json!("user");
    reply(&mut rt, &set_fetch, updated);
    assert!(
        rx.try_recv().is_err(),
        "unrelated setting change must not trigger source-control.accounts reload"
    );
    assert!(rt.find("github-account-select").is_some());

    // Switching space to Personal and back to All spaces must reuse cached GitHub data without flashing empty.
    setup_click(&mut rt, "settings-space");
    reply(&mut rt, &next_page_rpc(&rx, "spaces.list"), json!({"current":"personal","spaces":[local.clone(), other.clone()]}));
    setup_click(&mut rt, "settings-space-personal");
    // Prior data stays rendered while Personal loads (no flash).
    assert!(rt.find("github-account-select").is_some());
    let read_personal = next_page_rpc(&rx, "source-control.accounts");
    reply(
        &mut rt,
        &read_personal,
        json!({
            "host": "github.com",
            "accounts": [
                {"login": "donnes", "source": "command", "active": true},
                {"login": "work", "source": "saved", "active": false}
            ],
            "chosen": {"login": "donnes", "source": "command", "by": "command"}
        }),
    );
    setup_click(&mut rt, "settings-space");
    reply(&mut rt, &next_page_rpc(&rx, "spaces.list"), json!({"current":"personal","spaces":[local, other]}));
    setup_click(&mut rt, "settings-machine-defaults");
    let list_user = next_page_rpc(&rx, "settings.list");
    reply(&mut rt, &list_user, json!([]));
    assert!(
        rx.try_recv().is_err(),
        "returning to already-cached All spaces must not re-fetch source-control.accounts"
    );
    assert!(rt.find("github-account-select").is_some());
}

#[test]
fn notifications_page_sits_below_shortcuts_and_terminal_shell_uses_select() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    reply(&mut rt, &next_page_rpc(&rx, "machines.status"), json!({"machine":"local","name":"Studio"}));
    reply(&mut rt, &next_page_rpc(&rx, "spaces.current"), json!({"space":{"id":"personal","name":"Personal"}}));
    reply(&mut rt, &next_page_rpc(&rx, "machines.links"), json!({"links":[]}));
    reply(
        &mut rt,
        &ui,
        json!({
            "pages": [
                {"id":"general","extensionId":"settings","title":"General","icon":"settings","order":10},
                {"id":"themes","extensionId":"themes","title":"Appearance","icon":"palette","order":20},
                {"id":"shortcuts","extensionId":"shortcuts","title":"Shortcuts","icon":"keyboard","order":30,"view":"shortcuts.page"},
                {"id":"notifications","extensionId":"threads","title":"Notifications","icon":"bell","order":40},
                {"id":"threads","extensionId":"threads","title":"Threads","icon":"chat","navGroup":"Workspace","order":120}
            ],
            "sections": []
        }),
    );
    let notify_enabled = json!({
        "id": "threads.notifications.enabled",
        "extensionId": "threads",
        "title": "Desktop notifications",
        "schema": {"type": "boolean"},
        "default": true,
        "value": true,
        "layer": "default",
        "ui": {"page": "notifications", "section": "Desktop notifications", "label": "Enable notifications", "control": "switch"}
    });
    let shell_select = json!({
        "id": "terminal.shell",
        "extensionId": "terminal",
        "title": "Default shell",
        "schema": {"type": "string"},
        "default": "",
        "value": "",
        "layer": "default",
        "ui": {
            "page": "threads",
            "section": "Terminal",
            "label": "Default shell",
            "control": "select",
            "allowCustom": "string",
            "options": [
                {"value": "", "label": "System default"},
                {"value": "/bin/zsh", "label": "zsh (/bin/zsh)"},
                {"value": "/bin/bash", "label": "bash (/bin/bash)"}
            ]
        }
    });
    reply(&mut rt, &list, json!([notify_enabled, shell_select.clone()]));

    assert!(
        rect(&rt, "settings-nav-shortcuts")[1] < rect(&rt, "settings-nav-notifications")[1]
            && rect(&rt, "settings-nav-notifications")[1] < rect(&rt, "settings-nav-group-Workspace")[1],
        "Notifications must sit directly below Shortcuts and above Workspace"
    );
    setup_click(&mut rt, "settings-nav-notifications");
    assert!(shows(&rt, "Enable notifications"));

    setup_click(&mut rt, "settings-nav-threads");
    assert!(rt.find("setting-select-terminal.shell").is_some());
    setup_click(&mut rt, "setting-select-terminal.shell");
    assert!(shows(&rt, "zsh (/bin/zsh)") && shows(&rt, "bash (/bin/bash)"));
    setup_click(&mut rt, "setting-select-terminal.shell-option-/bin/zsh");
    let save = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        save["params"]["input"],
        json!({"id":"terminal.shell","value":"/bin/zsh","layer":"user"})
    );
}

#[test]
fn picking_a_sound_beside_its_switch_plays_it_and_keeps_the_menu_open() {
    let sink = Rc::new(crate::notifications::RecordingSink::default());
    let (mut rt, rx) = live_header();
    rt.state.notifications = sink.clone();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    reply(&mut rt, &next_page_rpc(&rx, "machines.status"), json!({"machine":"local","name":"Studio"}));
    reply(&mut rt, &next_page_rpc(&rx, "spaces.current"), json!({"space":{"id":"personal","name":"Personal"}}));
    reply(&mut rt, &next_page_rpc(&rx, "machines.links"), json!({"links":[]}));
    reply(
        &mut rt,
        &ui,
        json!({"pages":[{"id":"notifications","extensionId":"threads","title":"Notifications","icon":"bell","order":40}],"sections":[]}),
    );
    let failed = json!({
        "id":"threads.notifyFailed","extensionId":"threads","title":"Notify when runs fail",
        "schema":{"type":"boolean"},"default":true,"value":true,"layer":"default",
        "ui":{"page":"notifications","section":"Notifications","label":"Failed runs","control":"switch"}
    });
    let sound = json!({
        "id":"threads.notifyFailedSound","extensionId":"threads","title":"Sound for failed runs",
        "schema":{"type":"string"},"default":"denied","value":"denied","layer":"default",
        "ui":{"page":"notifications","section":"Notifications","label":"Sound for failed runs",
            "control":"sound","beside":"threads.notifyFailed","options":[
                {"value":"none","label":"None"},{"value":"denied","label":"Denied"},{"value":"wilt","label":"Wilt"}
            ]}
    });
    reply(&mut rt, &list, json!([failed.clone(), sound.clone()]));
    setup_click(&mut rt, "settings-nav-notifications");

    let select = "setting-select-threads.notifyFailedSound";
    assert!(rt.find("setting-row-threads.notifyFailedSound").is_none());
    let (picker, switch) = (rect(&rt, select), rect(&rt, "setting-toggle-threads.notifyFailed"));
    assert!(picker[0] + picker[2] < switch[0], "the sound sits before its switch");
    assert_eq!(picker[1] + picker[3] / 2., switch[1] + switch[3] / 2.);

    setup_click(&mut rt, select);
    setup_click(&mut rt, &format!("{select}-option-denied"));
    assert!(rx.try_recv().is_err(), "hearing the current sound again wrote it");
    setup_click(&mut rt, &format!("{select}-option-wilt"));
    let save = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        save["params"]["input"],
        json!({"id":"threads.notifyFailedSound","value":"wilt","layer":"user"})
    );
    let mut wilt = sound.clone();
    wilt["value"] = json!("wilt");
    wilt["layer"] = json!("user");
    reply(&mut rt, &save, wilt);
    assert!(rt.find(&format!("{select}-menu")).is_some(), "the menu closed on a pick");
    setup_click(&mut rt, &format!("{select}-option-none"));
    assert_eq!(sink.previewed.borrow().as_slice(), &["denied", "wilt"]);
    let mut none = sound;
    none["value"] = json!("none");
    none["layer"] = json!("user");
    reply(&mut rt, &next_page_rpc(&rx, "settings.set"), none);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);

    setup_click(&mut rt, "setting-toggle-threads.notifyFailed");
    let mut off = failed;
    off["value"] = json!(false);
    off["layer"] = json!("user");
    reply(&mut rt, &next_page_rpc(&rx, "settings.set"), off);
    rt.frame(0.2);
    assert!(rt.find(select).is_none(), "a switch that is off still offered its sound");
}

#[test]
fn settings_space_scope_all_machines_isolation_remote_error_and_failed_other_space() {
    let (mut rt, rx) = live_header();
    let personal = json!({"current":true,"id":"personal","name":"Personal","running":true});
    let work = json!({"current":false,"id":"work","name":"Work","path":"/spaces/work","running":true});
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.status"),
        json!({"machine":"local","name":"Studio"}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "spaces.current"),
        json!({"space": personal.clone()}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.links"),
        json!({"links":[{"machine":"remote","name":"mbp","label":"MacBook Pro","level":"full-access"}]}),
    );
    reply(&mut rt, &ui, standard_settings_ui());

    let space_stream = json!({
        "id": "threads.responseStreaming",
        "extensionId": "threads",
        "title": "Show responses",
        "schema": {"type": "string", "enum": ["paragraph", "turn"]},
        "default": "paragraph",
        "value": "turn",
        "layer": "space",
        "ui": {
            "page": "threads",
            "section": "Conversation",
            "label": "Show responses",
            "control": "select",
            "scopes": ["user", "space"],
            "options": [
                {"value": "paragraph", "label": "By paragraph"},
                {"value": "turn", "label": "Whole turn"}
            ]
        }
    });
    let mut user_stream = space_stream.clone();
    user_stream["value"] = json!("paragraph");
    user_stream["layer"] = json!("user");
    let remote_stream = user_stream.clone();

    // Local effective snapshot has a space override on Threads while General is active (A10).
    reply(&mut rt, &list, json!([space_stream.clone()]));
    let mut saw_user_list = false;
    let mut saw_remote_list = false;
    while !saw_user_list || !saw_remote_list {
        let call = rx.try_recv().expect("expected user settings.list and remote prefetch");
        match call["params"]["id"].as_str() {
            Some("settings.list") => {
                assert_eq!(call["params"]["input"], json!({"layer":"user"}));
                reply(&mut rt, &call, json!([user_stream.clone()]));
                saw_user_list = true;
            }
            Some("machines.call") => {
                assert_eq!(
                    call["params"]["input"],
                    json!({"machine":"remote","command":"settings.list","input":{"layer":"user"}})
                );
                reply(&mut rt, &call, json!({"machine":"remote","output":[remote_stream.clone()]}));
                saw_remote_list = true;
            }
            other => panic!("unexpected rpc {other:?}"),
        }
    }

    // Threads opens in All spaces + All machines using user layer (not poisoned by space override).
    setup_click(&mut rt, "settings-nav-threads");
    assert!(shows(&rt, "All spaces") && shows(&rt, "All machines"));
    assert!(!shows(&rt, "Mixed") && shows(&rt, "By paragraph"));

    // Selecting Personal space under All machines must not mix local space override with remote user value
    // and must NOT broadcast layer:"user" writes to remote machines (A2).
    setup_click(&mut rt, "settings-space");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "spaces.list"),
        json!({"current":"personal","spaces":[personal.clone(), work.clone()]}),
    );
    setup_click(&mut rt, "settings-space-personal");
    assert!(shows(&rt, "Personal") && shows(&rt, "All machines"));
    assert!(
        rt.find("setting-mixed-threads.responseStreaming").is_none(),
        "space-scoped view must not mix local space value with remote user value"
    );
    setup_click(&mut rt, "setting-select-threads.responseStreaming");
    setup_click(&mut rt, "setting-select-threads.responseStreaming-option-paragraph");
    let space_write = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        space_write["params"]["input"],
        json!({"id":"threads.responseStreaming","layer":"space","value":"paragraph"})
    );
    assert!(
        rx.try_recv().is_err(),
        "space-scoped write under All machines must not broadcast to remote machines"
    );
    let mut updated_space = space_stream.clone();
    updated_space["value"] = json!("paragraph");
    reply(&mut rt, &space_write, updated_space);

    // Switching back to All spaces + All machines and writing broadcasts to remote;
    // failing the remote write surfaces a partial error (A9).
    setup_click(&mut rt, "settings-space");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "spaces.list"),
        json!({"current":"personal","spaces":[personal.clone(), work.clone()]}),
    );
    setup_click(&mut rt, "settings-machine-defaults");
    let reread_user = next_page_rpc(&rx, "settings.list");
    reply(&mut rt, &reread_user, json!([user_stream.clone()]));
    setup_click(&mut rt, "setting-select-threads.responseStreaming");
    setup_click(&mut rt, "setting-select-threads.responseStreaming-option-turn");
    let local_write = next_page_rpc(&rx, "settings.set");
    let remote_write = next_page_rpc(&rx, "machines.call");
    assert_eq!(
        remote_write["params"]["input"],
        json!({"machine":"remote","command":"settings.set","input":{"id":"threads.responseStreaming","layer":"user","value":"turn"}})
    );
    let mut updated_user = user_stream.clone();
    updated_user["value"] = json!("turn");
    // Deliver remote failure BEFORE local success to verify partial failure survives (A9).
    fail_page_rpc(&mut rt, &remote_write, "Remote machine offline");
    reply(&mut rt, &local_write, updated_user);
    assert!(
        shows(&rt, "Couldn’t update MacBook Pro: Remote machine offline"),
        "failed remote all-machine write must remain visible even when local success arrives last"
    );

    // Switching to an uncached remote blocks declarative writes while pending (R2-2),
    // and failing the initial remote read reverts pageScopes so space switches do not retry it (R2-7).
    let (mut rt3, rx3) = live_header();
    workspace_action(&mut rt3, "open-settings");
    rt3.frame(0.2);
    let list3 = next_page_rpc(&rx3, "settings.list");
    let ui3 = next_page_rpc(&rx3, "settings.ui");
    reply(&mut rt3, &next_page_rpc(&rx3, "machines.status"), json!({"machine":"local","name":"Studio"}));
    reply(&mut rt3, &next_page_rpc(&rx3, "spaces.current"), json!({"space": personal.clone()}));
    reply(
        &mut rt3,
        &next_page_rpc(&rx3, "machines.links"),
        json!({"links":[{"machine":"remote-b","name":"mini","label":"Mac mini","level":"full-access"}]}),
    );
    let mut ui3_val = standard_settings_ui();
    ui3_val["pages"].as_array_mut().unwrap().push(json!({
        "id":"shortcuts","extensionId":"shortcuts","title":"Shortcuts","icon":"keyboard","order":30,"view":"shortcuts.page"
    }));
    reply(&mut rt3, &ui3, ui3_val);
    reply(&mut rt3, &list3, json!([user_stream.clone()]));
    let prefetch_b = next_page_rpc(&rx3, "machines.call");
    setup_click(&mut rt3, "settings-nav-threads");
    setup_click(&mut rt3, "settings-machine");
    setup_click(&mut rt3, "settings-machine-1");
    let ui_b = next_page_rpc(&rx3, "machines.call");
    assert_eq!(ui_b["params"]["input"]["command"], "settings.ui");
    assert!(
        !element(&rt3, "setting-select-threads.responseStreaming").focusable,
        "pending uncached remote selection must disable declarative controls"
    );
    fail_page_rpc(&mut rt3, &prefetch_b, "Host unreachable");
    fail_page_rpc(&mut rt3, &ui_b, "Host unreachable");
    assert!(shows(&rt3, "Host unreachable"));
    // Choosing a space now must NOT re-request the failed remote-b.
    setup_click(&mut rt3, "settings-space");
    reply(
        &mut rt3,
        &next_page_rpc(&rx3, "spaces.list"),
        json!({"current":"personal","spaces":[personal.clone(), work.clone()]}),
    );
    setup_click(&mut rt3, "settings-space-personal");
    assert!(shows(&rt3, "Personal") && shows(&rt3, "All machines"));
    assert!(
        rx3.try_recv().is_err(),
        "failed initial remote switch must revert pageScopes instead of re-requesting on space change"
    );

    // Failed shortcuts.list in All spaces must not leave current-space bindings editable (N1).
    setup_click(&mut rt3, "settings-nav-shortcuts");
    let failed_keys = next_page_rpc(&rx3, "shortcuts.list");
    fail_page_rpc(&mut rt3, &failed_keys, "Unable to read shortcuts");
    assert!(shows(&rt3, "Unable to read shortcuts"));
    assert!(
        rt3.find("shortcut-sidebar.toggle-keys").is_none(),
        "failed All spaces shortcut read must not fall back to editable current-space bindings"
    );

    // Switching from another space (Work) to an unreachable remote restores Work's stream (R2-7).
    setup_click(&mut rt3, "settings-nav-threads");
    setup_click(&mut rt3, "settings-space");
    reply(
        &mut rt3,
        &next_page_rpc(&rx3, "spaces.list"),
        json!({"current":"personal","spaces":[personal.clone(), work.clone()]}),
    );
    setup_click(&mut rt3, "settings-space-work");
    let work_sub1 = rx3.try_recv().expect("work space stream.subscribe");
    assert_eq!(work_sub1["method"], "stream.subscribe");
    rt3.update(|s, _| {
        s.thread_frame(Data::from_json(&json!({
            "id": work_sub1["id"],
            "chunk": true,
            "result": [{"item": {"_tag": "Snapshot", "settings": [user_stream.clone()], "pages": [], "sections": []}}]
        })))
        .unwrap();
    });
    rt3.frame(0.2);
    setup_click(&mut rt3, "settings-machine");
    setup_click(&mut rt3, "settings-machine-1");
    let mut remote_calls = Vec::new();
    while let Ok(frame) = rx3.try_recv() {
        if frame["params"]["id"] == "machines.call" {
            remote_calls.push(frame);
        }
    }
    assert!(!remote_calls.is_empty());
    for call in &remote_calls {
        fail_page_rpc(&mut rt3, call, "Mac mini offline");
    }
    let work_resub = rx3.try_recv().expect("restored Work space must re-subscribe stream");
    assert_eq!(work_resub["method"], "stream.subscribe");
    assert!(shows(&rt3, "Mac mini offline"));

    // Switching to another space whose stream fails after snapshot must block writes
    // and never route an unscoped write to the active space (A3 / N2).
    setup_click(&mut rt, "settings-space");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "spaces.list"),
        json!({"current":"personal","spaces":[personal, work]}),
    );
    setup_click(&mut rt, "settings-space-work");
    let sub = rx.try_recv().expect("other space stream.subscribe");
    assert_eq!(sub["method"], "stream.subscribe");
    let sub_id = sub["id"].clone();
    rt.update(|s, _| {
        s.thread_frame(Data::from_json(&json!({
            "id": sub_id,
            "chunk": true,
            "result": [{"item": {"_tag": "Snapshot", "settings": [user_stream.clone()], "pages": [], "sections": []}}]
        })))
        .unwrap();
    });
    rt.frame(0.2);
    // Drop the other-space stream with an error while cached items remain visible.
    rt.update(|s, _| {
        s.thread_frame(Data::from_json(&json!({
            "id": sub["id"],
            "error": {"code": "disconnected", "message": "Space stopped"}
        })))
        .unwrap();
    });
    rt.frame(0.2);
    assert!(shows(&rt, "Space stopped"));
    assert!(
        !element(&rt, "setting-select-threads.responseStreaming").focusable,
        "setting controls must be disabled when other-space stream disconnects"
    );
    assert!(rx.try_recv().is_err(), "no unscoped writes may be sent to active space");
}

fn machine_catalog(provider: &str, model: &str) -> Value {
    json!([
        {"id":"codex","name":"Codex","driver":"codex","version":"1.2.3","available":true,
         "auth":{"status":"authenticated"},"models":[{"slug":"mini","name":"Mini"}]},
        {"id":"claudeAgent","name":provider,"driver":"claudeAgent","available":true,
         "auth":{"status":"authenticated"},"models":[{"slug":"opus","name":model}]}
    ])
}

fn preset_setting(provider: &str, slug: &str) -> Value {
    json!({"id":"threads.modelPresets","extensionId":"threads","layer":"user","default":[],
        "value":[{"id":"one","instanceId":provider,"model":slug,"options":[]}],
        "ui":{"page":"providers","hidden":true}})
}

/// The very next frame after `call` is answered, before anything had time to animate.
fn answer(rt: &mut Runtime<Window>, call: &Value, output: Value) {
    let frame = json!({"id":call["id"],"result":{"machine":"remote","output":output}});
    rt.update(|s, _| s.thread_frame(Data::from_json(&frame)).unwrap());
    rt.frame(1. / 60.);
}

/// The frame just drawn shows `there` and nothing of `gone`, not even fading out.
fn swapped(rt: &Runtime<Window>, there: &[&str], gone: &[&str]) {
    let elements = rt.elements();
    for text in there {
        assert!(
            elements.iter().any(|e| !e.exiting && e.opacity > 0.99 && e.text.as_deref() == Some(*text)),
            "{text} is not fully drawn"
        );
    }
    for text in gone {
        assert!(
            elements.iter().all(|e| e.text.as_deref() != Some(*text)),
            "{text} is still on screen"
        );
    }
}

#[test]
fn switching_machines_keeps_the_page_drawn_until_the_other_one_answers() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    reply(&mut rt, &next_page_rpc(&rx, "settings.ui"), standard_settings_ui());
    reply(&mut rt, &next_page_rpc(&rx, "machines.status"), json!({"machine":"local","name":"Studio"}));
    reply(&mut rt, &next_page_rpc(&rx, "spaces.current"), json!({"space":{"id":"personal","name":"Personal"}}));
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.links"),
        json!({"links":[{"machine":"remote","name":"mbp","label":"MacBook Pro","level":"full-access"}]}),
    );
    reply(&mut rt, &list, json!([preset_setting("codex", "mini")]));
    let prefetch = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &prefetch, json!({"machine":"remote","output":[preset_setting("claudeAgent", "opus")]}));
    setup_click(&mut rt, "settings-nav-providers");
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), machine_catalog("Claude here", "Opus here"));
    rt.click("provider-claudeAgent");
    rt.frame(0.5);
    swapped(&rt, &["Claude here", "Opus here", "Mini"], &["Claude there"]);
    assert!(rt.find("provider-details-claudeAgent").is_some());

    rt.click("settings-machine");
    rt.frame(0.3);
    rt.click("settings-machine-1");
    for _ in 0..6 {
        rt.frame(1. / 60.);
        swapped(&rt, &["MacBook Pro", "Claude here", "Opus here", "Mini"], &[]);
    }
    let read_ui = next_page_rpc(&rx, "machines.call");
    let catalog = next_page_rpc(&rx, "machines.call");
    assert_eq!(catalog["params"]["input"]["command"], "threads.providers");
    let sign_ins = next_page_rpc(&rx, "machines.call");
    assert_eq!(sign_ins["params"]["input"]["command"], "threads.signIns");
    let updates = next_linked_updates(&rx, "remote");
    rt.click("provider-codex");
    rt.frame(1. / 60.);
    assert!(
        rt.find("provider-details-claudeAgent").is_some(),
        "a page waiting for another machine takes no input"
    );
    answer(&mut rt, &read_ui, standard_settings_ui());
    swapped(&rt, &["Claude here", "Opus here", "Mini"], &[]);
    answer(&mut rt, &sign_ins, json!([]));
    swapped(&rt, &["Claude here", "Opus here", "Mini"], &[]);
    answer(&mut rt, &catalog, machine_catalog("Claude there", "Opus there"));
    swapped(&rt, &["Claude there", "Opus there"], &["Claude here", "Opus here", "Mini"]);
    assert!(rt.find("provider-details-claudeAgent").is_some());

    rt.click("settings-machine");
    rt.frame(0.3);
    rt.click("settings-machine-local");
    rt.frame(1. / 60.);
    swapped(&rt, &["Studio", "Claude there", "Opus there"], &[]);
    let ended = rx.try_recv().expect("expected the machine's agent updates to end");
    assert_eq!(ended["method"], "@effect/rpc/Interrupt");
    assert_eq!(ended["params"]["requestId"], updates["id"]);
    next_page_rpc(&rx, "threads.providers");
    let sign_ins = next_page_rpc(&rx, "threads.signIns");
    let frame = json!({"id":sign_ins["id"],"result":[]});
    rt.update(|s, _| s.thread_frame(Data::from_json(&frame)).unwrap());
    rt.frame(1. / 60.);
    swapped(&rt, &["Studio", "Claude here", "Opus here"], &["Claude there", "Opus there"]);

    rt.click("settings-machine");
    rt.frame(0.3);
    rt.click("settings-machine-1");
    rt.frame(1. / 60.);
    swapped(&rt, &["MacBook Pro", "Claude there", "Opus there"], &["Claude here", "Opus here"]);
}

#[test]
fn a_settings_page_waiting_for_another_machine_lets_go_when_it_fails() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let mut ui = standard_settings_ui();
    ui["pages"].as_array_mut().unwrap().push(json!({
        "id":"shortcuts","extensionId":"shortcuts","title":"Shortcuts","icon":"keyboard","order":30,"view":"shortcuts.page"
    }));
    reply(&mut rt, &next_page_rpc(&rx, "settings.ui"), ui);
    reply(&mut rt, &next_page_rpc(&rx, "machines.status"), json!({"machine":"local","name":"Studio"}));
    reply(&mut rt, &next_page_rpc(&rx, "spaces.current"), json!({"space":{"id":"personal","name":"Personal"}}));
    reply(
        &mut rt,
        &next_page_rpc(&rx, "machines.links"),
        json!({"links":[{"machine":"remote","name":"mbp","label":"MacBook Pro","level":"full-access"}]}),
    );
    reply(&mut rt, &list, json!([preset_setting("codex", "mini")]));
    let prefetch = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &prefetch, json!({"machine":"remote","output":[preset_setting("codex", "mini")]}));
    setup_click(&mut rt, "settings-nav-shortcuts");
    reply(&mut rt, &next_page_rpc(&rx, "shortcuts.list"), shortcut_snapshot(|_| {}));
    let row = "shortcut-sidebar.toggle-keys";
    assert!(rt.find(row).is_some());

    setup_click(&mut rt, "settings-machine");
    setup_click(&mut rt, "settings-machine-1");
    let _ui = next_page_rpc(&rx, "machines.call");
    let read = next_page_rpc(&rx, "machines.call");
    assert_eq!(read["params"]["input"]["command"], "shortcuts.list");
    assert!(rt.find(row).is_some(), "the shortcuts stay drawn while the other machine answers");
    let held = element(&rt, row);
    assert!(held.inert && held.opacity == 1., "a quick switch never dims");
    rt.frame(1.);
    rt.frame(0.1);
    assert_eq!(element(&rt, row).opacity, 0.5, "a slow one shows it is waiting");
    fail_page_rpc(&mut rt, &read, "Offline");
    assert!(shows(&rt, "Offline"));
    assert!(rt.find(row).is_none(), "another machine's shortcuts never stay as this one's");
}

#[test]
fn snooze_options_save_one_change_at_a_time_and_go_back_when_refused() {
    let (mut rt, rx) = live_header();
    rt.set_system_hour_cycle(rune::HourCycle::H12);
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    let status = next_page_rpc(&rx, "machines.status");
    let space = next_page_rpc(&rx, "spaces.current");
    let links = next_page_rpc(&rx, "machines.links");
    let mut pages = standard_settings_ui();
    pages["sections"].as_array_mut().unwrap().push(json!({
        "id":"threads.snoozePresets","extensionId":"threads","page":"threads","title":"Lifecycle",
        "sectionOrder":30,"order":30,"scopes":["user","space"],
        "view":"threads.settings.snoozePresets","settings":["threads.snoozePresets"]
    }));
    let saved = |value: Value| {
        json!({
            "id":"threads.snoozePresets","title":"Snooze options","extensionId":"threads",
            "layer":"user","default":[],"value":value,
            "ui":{"page":"threads","scopes":["user","space"],"hidden":true,"label":"Snooze options"}
        })
    };
    let hour = json!({"kind":"after","minutes":60});
    let tomorrow = json!({"kind":"at","day":"tomorrow","time":"09:00"});
    reply(&mut rt, &ui, pages);
    reply(&mut rt, &status, json!({"machine":"local","name":"Studio"}));
    reply(&mut rt, &space, json!({"space":{"id":"personal","name":"Personal"}}));
    reply(&mut rt, &links, json!({"links":[]}));
    reply(&mut rt, &list, json!([saved(json!([hour, tomorrow]))]));
    setup_click(&mut rt, "settings-nav-threads");
    assert!(shows(&rt, "In 1 hour") && shows(&rt, "Tomorrow"));
    let written = |rx: &Receiver<Value>| {
        rx.try_iter()
            .find(|call| call["params"]["id"] == "settings.set")
            .map(|call| (call["params"]["input"]["value"].clone(), call))
    };

    rt.click("snooze-option-1-amount-plus");
    rt.frame(0.1);
    let (value, first) = written(&rx).expect("a step saves at once");
    assert_eq!(value, json!([{"kind":"after","minutes":120}, tomorrow]));
    rt.click("snooze-option-1-amount-plus");
    rt.frame(0.1);
    rt.click("snooze-option-1-amount-plus");
    rt.frame(0.1);
    assert!(written(&rx).is_none(), "one save at a time");
    let two_hours = json!({"kind":"after","minutes":120});
    reply(&mut rt, &first, saved(json!([two_hours, tomorrow])));
    rt.frame(0.1);
    let (value, second) = written(&rx).expect("then what changed since");
    let four_hours = json!({"kind":"after","minutes":240});
    assert_eq!(value, json!([four_hours, tomorrow]));
    reply(&mut rt, &second, saved(value));

    rt.click("snooze-option-2-time");
    chord(&mut rt, 'a', rune::Mods::default());
    rt.paste("7:30 pm");
    rt.click("snooze-option-2-when");
    rt.frame(0.3);
    rt.click("snooze-option-2-when-friday");
    rt.frame(0.3);
    let (value, third) = written(&rx).expect("a day saves with the time typed before it");
    assert_eq!(
        value,
        json!([four_hours, {"kind":"at","day":"friday","time":"19:30"}])
    );
    fail_page_rpc(&mut rt, &third, "The disk is full.");
    rt.frame(0.1);
    assert!(shows(&rt, "The disk is full."));
    assert!(shows(&rt, "Tomorrow"), "a refused change goes back");

    rt.click("snooze-options-add");
    rt.frame(0.1);
    let (value, fourth) = written(&rx).unwrap();
    assert_eq!(value, json!([four_hours, tomorrow, hour]));
    reply(&mut rt, &fourth, saved(value));

    let amount = "snooze-option-3-amount";
    rt.click(amount);
    chord(&mut rt, 'a', rune::Mods::default());
    rt.paste("5");
    press(&mut rt, rune::Key::Enter);
    assert_eq!(rt.state.text_fields[amount].text, "5");
    rt.click("snooze-option-5-remove");
    rt.frame(0.1);
    let (value, fifth) = written(&rx).expect("the number typed before Enter");
    assert_eq!(value, json!([{"kind":"after","minutes":300}, tomorrow]));
    reply(&mut rt, &fifth, saved(value));
    rt.click(amount);
    press(&mut rt, rune::Key::Up);
    let (value, _) = written(&rx).expect("Up steps");
    assert_eq!(value[0], json!({"kind":"after","minutes":360}));
}
