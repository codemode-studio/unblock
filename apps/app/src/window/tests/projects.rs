use super::*;

fn picker_runtime() -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_draft();
    workspace_action(&mut rt, "by-project");
    rt.frame(0.4);
    answer_projects(&mut rt, &rx);
    rt.frame(0.4);
    (rt, rx)
}

pub(super) fn press_primary(rt: &mut Runtime<Window>, key: rune::Key) {
    let event = rune::KeyEvent {
        key,
        mods: rune::Mods {
            cmd: true,
            ..Default::default()
        },
    };
    rt.key(event.clone());
    rt.key_up(event);
    rt.frame(0.05);
}

fn assert_no_loading_copy(rt: &Runtime<Window>) {
    for el in rt.elements().into_iter().filter(|e| !e.exiting) {
        if let Some(text) = el.text.as_deref() {
            assert!(
                !text.ends_with('…') && !text.to_ascii_lowercase().contains("loading"),
                "found loading text in dialog: {text:?}"
            );
        }
    }
}

fn open_local_folder(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> Value {
    rt.click("add-project");
    rt.frame(0.1);
    assert!(
        rt.find("add-project-dialog").is_some(),
        "Add project dialog did not open"
    );
    rt.click("add-project-source-local");
    rt.frame(0.1);
    let browse = rx.try_recv().expect("expected threads.browse RPC");
    assert!(
        browse["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("project-picker:")),
        "expected project-picker: id prefix, got {browse}"
    );
    assert_eq!(browse["params"]["id"], "threads.browse");
    browse
}

#[test]
fn add_project_shows_only_supported_sources_without_loading_text_and_escapes_to_trigger() {
    let (mut rt, rx) = picker_runtime();
    rt.click("composer-new");
    rt.paste("Keep my draft");
    rt.frame(0.05);

    rt.click("add-project");
    rt.frame(0.1);

    assert!(rt.find("add-project-dialog").is_some());
    assert_eq!(element(&rt, "add-project-dialog").role, "dialog");
    assert!(rt.find("add-project-source-new").is_some());
    assert!(rt.find("add-project-source-local").is_some());
    assert!(rt.find("add-project-source-git-url").is_some());
    assert!(
        !shows(&rt, "GitHub repo") && !shows(&rt, "GitHub repository"),
        "unsupported GitHub repo source must not appear"
    );
    assert!(
        !shows(&rt, "Environment") && !shows(&rt, "Environments"),
        "fake machine/environment selector must not appear"
    );
    assert_no_loading_copy(&rt);
    assert!(
        rx.try_recv().is_err(),
        "opening sources should not fire unsolicited RPCs"
    );
    assert_eq!(focused(&rt).as_deref(), Some("add-project-input"));

    press(&mut rt, rune::Key::Escape);
    rt.frame(0.1);
    assert!(rt.find("add-project-dialog").is_none());
    assert_eq!(focused(&rt).as_deref(), Some("add-project"));
    assert!(shows(&rt, "Keep my draft"));
    assert_eq!(
        element(&rt, "header-title").text.as_deref(),
        Some("New thread")
    );
}

#[test]
fn add_project_local_folder_keyboard_browse_arrows_enter_backspace_and_primary_enter() {
    let (mut rt, rx) = picker_runtime();
    rt.click("add-project");
    rt.frame(0.1);

    press(&mut rt, rune::Key::Down);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);

    let first_browse = rx.try_recv().expect("initial threads.browse");
    assert_eq!(
        first_browse["params"],
        json!({"id": "threads.browse", "input": {}})
    );
    assert_no_loading_copy(&rt);

    reply(
        &mut rt,
        &first_browse,
        json!({
            "path": "/home/ada",
            "parent": "/home",
            "entries": [
                {"name": "Work", "path": "/home/ada/Work", "isRepository": false},
                {"name": "monodrive", "path": "/home/ada/monodrive", "isRepository": true}
            ],
            "truncated": false,
            "recent": []
        }),
    );
    rt.frame(0.1);

    assert!(shows(&rt, "Work"));
    assert!(shows(&rt, "monodrive"));
    assert_eq!(focused(&rt).as_deref(), Some("add-project-input"));

    press(&mut rt, rune::Key::Down);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);

    let sub_browse = rx.try_recv().expect("subfolder threads.browse");
    assert_eq!(
        sub_browse["params"],
        json!({"id": "threads.browse", "input": {"path": "/home/ada/monodrive"}})
    );
    reply(
        &mut rt,
        &sub_browse,
        json!({
            "path": "/home/ada/monodrive",
            "parent": "/home/ada",
            "entries": [
                {"name": "packages", "path": "/home/ada/monodrive/packages", "isRepository": false}
            ],
            "truncated": false,
            "recent": []
        }),
    );
    rt.frame(0.1);
    assert!(shows(&rt, "packages"));

    press(&mut rt, rune::Key::Backspace);
    rt.frame(0.1);
    let up_browse = rx.try_recv().expect("parent threads.browse");
    assert_eq!(
        up_browse["params"],
        json!({"id": "threads.browse", "input": {"path": "/home/ada"}})
    );
    reply(
        &mut rt,
        &up_browse,
        json!({
            "path": "/home/ada",
            "parent": "/home",
            "entries": [
                {"name": "Work", "path": "/home/ada/Work", "isRepository": false},
                {"name": "monodrive", "path": "/home/ada/monodrive", "isRepository": true}
            ],
            "truncated": false,
            "recent": []
        }),
    );
    rt.frame(0.1);

    rt.paste("Work");
    rt.frame(0.05);
    assert!(shows(&rt, "Work") && !shows(&rt, "monodrive"));
    press(&mut rt, rune::Key::Backspace);
    rt.frame(0.05);
    assert!(
        rx.try_recv().is_err(),
        "backspace mid-filter should not trigger browse up"
    );
    assert!(shows(&rt, "Work"));

    for _ in 0..3 {
        press(&mut rt, rune::Key::Backspace);
    }
    rt.frame(0.05);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    let work_browse = rx.try_recv().expect("Work threads.browse");
    assert_eq!(
        work_browse["params"],
        json!({"id": "threads.browse", "input": {"path": "/home/ada/Work"}})
    );
    reply(
        &mut rt,
        &work_browse,
        json!({
            "path": "/home/ada/Work",
            "parent": "/home/ada",
            "entries": [
                {"name": "unblock", "path": "/home/ada/Work/unblock", "isRepository": true}
            ],
            "truncated": false,
            "recent": []
        }),
    );
    rt.frame(0.1);

    press_primary(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    assert!(rt.find("add-project-dialog").is_none());
    let add = rx.try_recv().expect("projects.add from Ctrl/Cmd+Enter");
    assert_eq!(
        add["params"],
        json!({"id": "projects.add", "input": {"folder": "/home/ada/Work"}})
    );

    let (mut rt, rx) = picker_runtime();
    let leaf_browse = open_local_folder(&mut rt, &rx);
    reply(
        &mut rt,
        &leaf_browse,
        json!({
            "path": "/home/ada/leaf",
            "parent": "/home/ada",
            "entries": [],
            "truncated": false,
            "recent": []
        }),
    );
    rt.frame(0.1);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    assert!(rt.find("add-project-dialog").is_none());
    let leaf_add = rx
        .try_recv()
        .expect("projects.add from plain Enter on leaf");
    assert_eq!(
        leaf_add["params"],
        json!({"id": "projects.add", "input": {"folder": "/home/ada/leaf"}})
    );
}

#[test]
fn add_project_local_folder_preserves_duplicates_selection_and_open_in_files() {
    let (mut rt, rx) = picker_runtime();
    rt.click("composer-new");
    rt.paste("Draft stays");
    rt.frame(0.05);

    let browse = open_local_folder(&mut rt, &rx);
    reply(
        &mut rt,
        &browse,
        json!({
            "path": "/repo",
            "parent": "/",
            "entries": [],
            "truncated": false,
            "recent": []
        }),
    );
    rt.frame(0.1);

    rt.click("add-project-submit");
    rt.frame(0.1);
    assert!(rt.find("add-project-dialog").is_none());
    assert!(
        rx.try_recv().is_err(),
        "duplicate folder must not call projects.add"
    );
    assert!(rt.find("p").is_some());
    assert!(shows(&rt, "Draft stays"));
    assert_eq!(
        element(&rt, "header-title").text.as_deref(),
        Some("New thread")
    );

    let browse2 = open_local_folder(&mut rt, &rx);
    reply(
        &mut rt,
        &browse2,
        json!({
            "path": "/home/ada",
            "parent": "/home",
            "entries": [],
            "truncated": false,
            "recent": []
        }),
    );
    rt.frame(0.1);

    rt.click("add-project-choose-folder");
    rt.frame(0.05);
    assert!(matches!(
        rt.file_dialog(),
        Some((rune::FileDialogKind::Folder, _))
    ));
    let later = rt.wall_time() + std::time::Duration::from_secs(3);
    rt.set_wall_time(later);
    rt.resolve_file_dialog(None).unwrap();
    rt.frame(0.1);
    assert!(
        rt.find("add-project-dialog").is_some(),
        "cancelling OS folder dialog should keep Add project open"
    );

    rt.click("add-project-choose-folder");
    rt.frame(0.05);
    rt.resolve_file_dialog(Some("/code/unblock".into()))
        .unwrap();
    rt.frame(0.1);
    assert!(rt.find("add-project-dialog").is_none());
    let add = rx.try_recv().expect("projects.add from the folder picker");
    assert_eq!(
        add["params"],
        json!({"id": "projects.add", "input": {"folder": "/code/unblock"}})
    );
}

#[test]
fn add_project_ignores_stale_browse_replies_and_handles_new_project_and_git_url() {
    let (mut rt, rx) = picker_runtime();
    let browse1 = open_local_folder(&mut rt, &rx);

    rt.paste("/tmp/target/");
    rt.frame(0.1);
    let browse2 = rx.try_recv().expect("typed path threads.browse");
    assert_eq!(
        browse2["params"],
        json!({"id": "threads.browse", "input": {"path": "/tmp/target"}})
    );

    reply(
        &mut rt,
        &browse1,
        json!({
            "path": "/stale",
            "parent": "/",
            "entries": [{"name": "StaleDir", "path": "/stale/StaleDir", "isRepository": false}],
            "truncated": false,
            "recent": []
        }),
    );
    rt.frame(0.1);
    assert!(!shows(&rt, "StaleDir"));

    reply(
        &mut rt,
        &browse2,
        json!({
            "path": "/tmp/target",
            "parent": "/tmp",
            "entries": [{"name": "FreshDir", "path": "/tmp/target/FreshDir", "isRepository": true}],
            "truncated": false,
            "recent": []
        }),
    );
    rt.frame(0.1);
    assert!(shows(&rt, "FreshDir"));

    press(&mut rt, rune::Key::Escape);
    rt.frame(0.1);
    rt.click("add-project");
    rt.frame(0.1);
    rt.click("add-project-source-new");
    rt.frame(0.1);
    let home_browse = rx.try_recv().expect("home browse for new project");
    reply(
        &mut rt,
        &home_browse,
        json!({
            "path": "/home/ada",
            "parent": "/home",
            "entries": [],
            "truncated": false,
            "recent": []
        }),
    );
    rt.frame(0.1);

    press(&mut rt, rune::Key::Backspace);
    rt.frame(0.1);
    assert!(rt.find("add-project-source-new").is_some());
    rt.click("add-project-source-new");
    rt.frame(0.1);

    rt.paste("vorea");
    rt.frame(0.05);
    rt.click("add-project-submit");
    rt.frame(0.1);
    let create = rx.try_recv().expect("projects.create RPC");
    assert!(
        create["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("project-picker:"))
    );
    assert_eq!(
        create["params"],
        json!({"id": "projects.create", "input": {"folder": "/home/ada/vorea"}})
    );
    assert_no_loading_copy(&rt);

    receive(
        &mut rt,
        Data::from_json(&json!({
            "id": create["id"],
            "error": {"message": "Folder already exists."}
        })),
    );
    assert!(rt.find("add-project-dialog").is_some());
    assert!(shows(&rt, "Folder already exists."));

    rt.click("add-project-submit");
    rt.frame(0.1);
    let create2 = rx.try_recv().expect("retry projects.create");
    reply(
        &mut rt,
        &create2,
        json!({
            "project": {
                "id": "vorea-id",
                "title": "vorea",
                "workspaceRoot": "/home/ada/vorea"
            }
        }),
    );
    rt.frame(0.1);
    assert!(rt.find("add-project-dialog").is_none());
    let refresh = rx.try_recv().expect("refresh created project");
    assert_eq!(
        refresh["params"]["id"], "projects.list",
        "projects.create already registers the folder"
    );
    reply(
        &mut rt,
        &refresh,
        json!({"projects":[{"id":"vorea-id","title":"vorea","workspaceRoot":"/home/ada/vorea"}]}),
    );
    rt.frame(0.3);
    assert!(rt.find("vorea-id").is_some());
    assert!(past_checkout(&rx).is_err());

    rt.click("add-project");
    rt.frame(0.1);
    rt.click("add-project-source-git-url");
    rt.frame(0.1);
    rt.paste("https://github.com/donnes/unblock.git");
    rt.frame(0.05);
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    let clone1 = rx.try_recv().expect("threads.clone RPC");
    assert!(
        clone1["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("project-picker:"))
    );
    assert_eq!(
        clone1["params"],
        json!({
            "id": "threads.clone",
            "input": {"url": "https://github.com/donnes/unblock.git"}
        })
    );
    reply(
        &mut rt,
        &clone1,
        json!({
            "clone": {
                "path": "/home/ada/unblock",
                "url": "https://github.com/donnes/unblock.git",
                "state": "cloning",
                "progress": {"stage": "receiving", "percent": 50}
            },
            "done": false,
            "next": "waiting"
        }),
    );
    rt.frame(0.1);
    assert_no_loading_copy(&rt);
    let clone2 = rx.try_recv().expect("continued threads.clone wait");
    assert_eq!(
        clone2["params"],
        json!({
            "id": "threads.clone",
            "input": {
                "url": "https://github.com/donnes/unblock.git",
                "folder": "/home/ada/unblock"
            }
        })
    );
    reply(
        &mut rt,
        &clone2,
        json!({
            "clone": {
                "path": "/home/ada/unblock",
                "url": "https://github.com/donnes/unblock.git",
                "state": "done"
            },
            "done": true,
            "next": "done"
        }),
    );
    rt.frame(0.1);
    assert!(rt.find("add-project-dialog").is_none());
    let cloned_add = rx.try_recv().expect("shell addProject after clone");
    assert_eq!(
        cloned_add["params"],
        json!({"id": "projects.add", "input": {"folder": "/home/ada/unblock"}})
    );

    let (mut rt, rx) = picker_runtime();
    rt.click("add-project");
    rt.frame(0.1);
    rt.click("add-project-source-git-url");
    rt.frame(0.1);
    rt.paste("https://github.com/donnes/monodrive.git");
    rt.frame(0.05);
    rt.click("add-project-submit");
    rt.frame(0.1);
    let cancel_clone = rx.try_recv().expect("threads.clone for cancel");
    reply(
        &mut rt,
        &cancel_clone,
        json!({
            "clone": {
                "path": "/home/ada/monodrive",
                "url": "https://github.com/donnes/monodrive.git",
                "state": "cloning",
                "progress": {"stage": "receiving", "percent": 20}
            },
            "done": false,
            "next": "waiting"
        }),
    );
    rt.frame(0.1);
    let _wait_clone = rx.try_recv().expect("wait threads.clone");
    rt.click("add-project-stop");
    rt.frame(0.1);
    let cancel_rpc = rx.try_recv().expect("threads.cloneCancel RPC");
    assert_eq!(
        cancel_rpc["params"],
        json!({"id": "threads.cloneCancel", "input": {"folder": "/home/ada/monodrive"}})
    );
    reply(
        &mut rt,
        &cancel_rpc,
        json!({"cancelled": true, "message": "Stopped."}),
    );
    rt.frame(0.1);
    assert!(rt.find("add-project-dialog").is_some());

    rt.click("add-project-submit");
    rt.frame(0.1);
    let cloning = rx.try_recv().expect("threads.clone after stopping");
    assert_eq!(cloning["params"]["id"], "threads.clone");
    rt.click("add-project-dismiss");
    rt.frame(0.1);
    assert!(rt.find("add-project-dialog").is_none());
    reply(
        &mut rt,
        &cloning,
        json!({"clone": {"path":"/home/ada/monodrive", "state":"done"}}),
    );
    assert!(
        rx.try_recv().is_err(),
        "closing while cloning must neither stop the clone nor add the project on a late reply"
    );
}

#[test]
fn add_project_disconnect_discards_inflight_answers_and_fits_small_viewport() {
    let (mut rt, rx) = picker_runtime();
    rt.set_viewport((820., 480.), 1.);
    rt.frame(0.05);

    let browse = open_local_folder(&mut rt, &rx);
    reply(
        &mut rt,
        &browse,
        json!({
            "path": "/home/ada",
            "parent": "/home",
            "entries": (0..25).map(|i| json!({
                "name": format!("folder-{i:02}"),
                "path": format!("/home/ada/folder-{i:02}"),
                "isRepository": i % 2 == 0
            })).collect::<Vec<_>>(),
            "truncated": false,
            "recent": []
        }),
    );
    rt.frame(0.1);

    let mut seen = std::collections::HashMap::new();
    for el in rt.elements().into_iter().filter(|e| !e.exiting) {
        if let Some(key) = el.key {
            assert!(
                seen.insert(key.clone(), el.path.clone()).is_none(),
                "duplicate key {key}"
            );
        }
    }
    let dialog = rect(&rt, "add-project-dialog");
    let submit = rect(&rt, "add-project-submit");
    assert!(dialog[0] >= 0. && dialog[0] + dialog[2] <= 820.);
    assert!(dialog[1] >= 0. && dialog[1] + dialog[3] <= 480.);
    assert!(
        submit[1] >= dialog[1] + dialog[3] - 52. && submit[1] + submit[3] <= dialog[1] + dialog[3],
        "Add should stay in the footer as folders scroll"
    );
    assert!(rt.find("add-project-open-files").is_some());

    rt.click("add-project-choose-folder");
    rt.frame(0.05);
    assert!(rt.file_dialog().is_some());
    offline(&mut rt);
    assert!(rt.find("add-project-dialog").is_none());
    rt.resolve_file_dialog(Some("/stale".into())).unwrap();
    rt.frame(0.1);
    assert!(
        rx.try_recv().is_err(),
        "stale OS picker result after disconnect must not fire projects.add"
    );
}

#[test]
fn the_palette_adds_a_project_while_the_sidebar_groups_by_status() {
    let (mut rt, rx) = live_header();
    assert!(rt.find("add-project").is_none(), "the sidebar groups by status");
    chord(&mut rt, 'k', rune::Mods::default());
    let listing = rx.try_recv().expect("list the kernel's commands");
    reply(&mut rt, &listing, json!([]));
    rt.paste(">new pro");
    rt.frame(0.2);
    assert!(shows(&rt, "Add project"));
    rt.click("palette-page-add-project");
    rt.frame(0.2);
    assert!(rt.find("page-palette").is_none());
    assert!(rt.find("add-project-dialog").is_some());

    choose_project_in_files(&mut rt, &rx);
    rt.resolve_file_dialog(Some("/work/monodrive".into())).unwrap();
    rt.frame(0.2);
    let add = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "projects.add")
        .expect("projects.add");
    assert_eq!(add["params"]["input"], json!({"folder": "/work/monodrive"}));
    let added = json!({"id": "monodrive", "title": "monodrive", "workspaceRoot": "/work/monodrive"});
    reply(&mut rt, &add, json!({"project": added}));
    rt.frame(0.2);
    let list = rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "projects.list")
        .last()
        .expect("read the projects again");
    reply(&mut rt, &list, json!({"projects": [added]}));
    rt.frame(0.2);
    assert_eq!(
        element(&rt, "header-title").text.as_deref(),
        Some("New thread")
    );
    assert_eq!(
        element(&rt, "draft-project").label.as_deref(),
        Some("monodrive"),
        "adding it opens a new thread there"
    );
}

#[test]
fn a_project_an_agent_added_shows_in_the_open_project_menu() {
    let (mut rt, rx) = live_draft();
    rt.click("composer-new");
    rt.paste("Keep my draft");
    let asked = open_projects(&mut rt, &rx);
    assert!(rt.find("draft-project-added").is_none());
    assert!(rt.find("send").is_some());
    reply(
        &mut rt,
        &asked,
        json!({"projects":[
            {"id":"p","title":"Unblock","workspaceRoot":"/repo"},
            {"id":"added","title":"Monodrive","workspaceRoot":"/work/monodrive"},
        ]}),
    );
    rt.frame(0.1);
    assert!(rt.find("draft-project-added").is_some());
}

#[test]
fn the_new_thread_project_menu_adds_a_project_and_keeps_the_draft() {
    let (mut rt, rx) = live_draft();
    rt.click("composer-new");
    rt.paste("Keep my draft");
    open_projects(&mut rt, &rx);
    rt.click("draft-add-project");
    rt.frame(0.3);
    assert!(rt.find("draft-project-menu").is_none());
    assert!(rt.find("add-project-dialog").is_some());
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    assert!(rt.find("add-project-dialog").is_none() && shows(&rt, "Keep my draft"));

    open_projects(&mut rt, &rx);
    rt.click("draft-add-project");
    choose_project_in_files(&mut rt, &rx);
    rt.resolve_file_dialog(Some("/work/monodrive".into())).unwrap();
    rt.frame(0.2);
    let add = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "projects.add")
        .expect("projects.add");
    let added = json!({"id": "monodrive", "title": "monodrive", "workspaceRoot": "/work/monodrive"});
    reply(&mut rt, &add, json!({"project": added}));
    rt.frame(0.3);
    assert_eq!(
        element(&rt, "draft-project").label.as_deref(),
        Some("monodrive")
    );
    assert!(shows(&rt, "Keep my draft"), "the draft moves to the added project");
}

#[test]
fn add_project_stays_in_view_below_a_long_project_menu() {
    let (mut rt, rx) = live_header();
    rt.click("new-thread");
    rt.frame(0.3);
    let list = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "projects.list")
        .expect("projects.list");
    let projects = (0..60)
        .map(|n| json!({"id": format!("p{n}"), "title": format!("Project {n}"), "workspaceRoot": format!("/work/{n}")}))
        .collect::<Vec<_>>();
    reply(&mut rt, &list, json!({"projects": projects}));
    rt.frame(0.3);
    rt.click("draft-project");
    rt.frame(0.3);
    let [_, top, _, height] = rect(&rt, "draft-project-menu");
    let [_, add_top, _, add_height] = rect(&rt, "draft-add-project");
    assert!(top >= 0. && add_top + add_height <= top + height);
    assert!(rect(&rt, "draft-project-p59")[1] >= add_top, "the projects scroll above it");
}

#[test]
fn new_thread_asks_which_project_once_there_is_a_choice() {
    let (mut rt, rx) = live_header();
    let list = |pinned: bool| {
        let pinned_at = pinned.then_some("2026-12-15T10:30:00Z");
        json!({"projects": [
            {"id": "a", "title": "monodrive", "workspaceRoot": "/work/monodrive", "pinnedAt": "2026-12-15T10:30:00Z"},
            {"id": "p", "title": "unblock", "workspaceRoot": "/work/unblock"},
            {"id": "b", "title": "configs", "workspaceRoot": "/work/configs", "pinnedAt": pinned_at},
        ]})
    };
    let changed = |rt: &mut Runtime<Window>, pinned: bool| {
        sidebar_change(
            rt,
            json!({"kind": "project.updated", "project": {"id": "p", "title": "unblock", "workspaceRoot": "/work/unblock"}}),
        );
        let asked = rx
            .try_iter()
            .filter(|call| call["params"]["id"] == "projects.list")
            .last()
            .expect("projects.list");
        reply(rt, &asked, list(pinned));
        rt.frame(0.3);
    };
    let rows = |rt: &Runtime<Window>| {
        let mut rows = rt
            .elements()
            .into_iter()
            .filter(|e| !e.exiting && e.role == "menuitem")
            .filter_map(|e| {
                let key = e.key?;
                let id = key.strip_prefix("palette-new-thread-")?.to_owned();
                Some((e.rect[1], id))
            })
            .collect::<Vec<_>>();
        rows.sort_by(|left, right| left.0.total_cmp(&right.0));
        rows.into_iter().map(|(_, id)| id).collect::<Vec<_>>()
    };
    let drafted = |rt: &Runtime<Window>| element(rt, "draft-project").label;
    changed(&mut rt, false);

    rt.click("new-thread");
    rt.frame(0.3);
    assert_eq!(
        rows(&rt),
        ["a", "p", "none", "b"],
        "pinned projects lead, then the open one"
    );
    assert!(shows(&rt, "Current · /work/unblock") && rt.find("draft-toolbar").is_none());
    assert_eq!(focused(&rt).as_deref(), Some("palette-query"));
    rt.pointer_down(4., 4.);
    rt.pointer_up(4., 4.);
    rt.frame(0.3);
    assert!(rt.find("page-palette").is_none());
    assert_eq!(
        focused(&rt).as_deref(),
        Some("new-thread"),
        "leaving the list goes back to the button that opened it"
    );
    rt.click("new-thread");
    rt.frame(0.3);

    rt.click("palette-new-thread-b-pin");
    rt.frame(0.1);
    let pin = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "projects.update")
        .expect("projects.update");
    assert_eq!(
        pin["params"]["input"],
        json!({"projectId": "b", "pinned": true})
    );
    reply(&mut rt, &pin, json!({"project": {"id": "b"}}));
    changed(&mut rt, true);
    assert_eq!(
        rows(&rt),
        ["a", "p", "none", "b"],
        "a pin keeps the rows and their numbers in place"
    );

    rt.paste("config");
    rt.frame(0.2);
    assert_eq!(rows(&rt), ["b"]);
    chord(&mut rt, '1', rune::Mods::default());
    assert!(rt.find("page-palette").is_none());
    assert_eq!(
        drafted(&rt).as_deref(),
        Some("configs"),
        "1 is the first match shown"
    );
    rt.click("composer-new");
    rt.paste("Keep my draft");

    chord(&mut rt, 'n', rune::Mods::default());
    assert_eq!(
        rows(&rt),
        ["a", "b", "none", "p"],
        "pinned projects keep their order whichever is open"
    );
    let reread = rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "projects.list")
        .last()
        .expect("projects.list");
    let mut found = list(true);
    found["projects"].as_array_mut().unwrap().push(json!({
        "id": "agent", "title": "notes", "workspaceRoot": "/work/notes"
    }));
    reply(&mut rt, &reread, found);
    assert_eq!(
        rows(&rt),
        ["a", "b", "none", "p", "agent"],
        "a project an agent added joins the open list"
    );
    press(&mut rt, rune::Key::Backspace);
    rt.frame(0.2);
    assert!(rows(&rt).is_empty() && rt.find("palette-chat.new").is_some());
    rt.click("palette-chat.new");
    rt.frame(0.3);
    rt.click("palette-new-thread-a");
    rt.frame(0.3);
    assert_eq!(drafted(&rt).as_deref(), Some("monodrive"));
    assert!(shows(&rt, "Keep my draft"));

    let alt = rune::Mods {
        alt: true,
        ..Default::default()
    };
    chord(&mut rt, 'n', alt);
    assert_eq!(drafted(&rt).as_deref(), Some("No project"));
    assert!(rt.find("page-palette").is_none());
}
