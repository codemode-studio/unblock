fn project_settings(
    count: usize,
    default_model: Value,
) -> (Runtime<Window>, Receiver<Value>, Value) {
    project_settings_for_remote(count, default_model, "gitlab.com")
}

fn projects_page(default_model: Value) -> (Runtime<Window>, Receiver<Value>, Value) {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for (command, result) in [
        (
            "machines.status",
            json!({"machine":"local","name":"Studio"}),
        ),
        ("spaces.current", json!({"space":{"id":"personal","name":"Personal"}})),
        ("machines.links", json!({"links":[]})),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, command), result);
    }
    reply(
        &mut rt,
        &ui,
        json!({"pages":[
        {"id":"general","extensionId":"settings","title":"General","order":10},
        {"id":"projects","extensionId":"projects","title":"Projects","view":"projects.settings","order":105}
    ],"sections":[]}),
    );
    reply(
        &mut rt,
        &list,
        json!([{"id":"threads.defaultModel","extensionId":"threads","title":"Default model","ui":{"page":"providers","hidden":true},"value": default_model}]),
    );
    setup_click(&mut rt, "settings-nav-projects");
    let projects = next_page_rpc(&rx, "projects.list");
    (rt, rx, projects)
}

#[test]
fn projects_page_without_projects_offers_to_add_one_and_hides_search() {
    let (mut rt, _rx, list) = projects_page(Value::Null);
    reply(&mut rt, &list, json!({"projects":[]}));
    assert!(shows(&rt, "No projects yet"));
    assert!(rt.find("projects-add").is_some());
    assert!(rt.find("project-settings-search-search").is_none());
}

#[test]
fn thread_details_add_a_script_on_the_projects_scripts_tab() {
    let (mut rt, rx) = live_header();
    open_details(&mut rt);
    checkout_read(&rx, "/repo");
    setup_click(&mut rt, "details-add-script");
    assert!(rt.find("thread-details-menu").is_none());
    next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for command in ["machines.status", "spaces.current", "machines.links"] {
        next_page_rpc(&rx, command);
    }
    let project = json!({"id":"p","title":"unblock","workspaceRoot":"/repo","scripts":[]});
    reply(
        &mut rt,
        &ui,
        json!({"pages":[
            {"id":"projects","extensionId":"projects","title":"Projects","view":"projects.settings","order":105}
        ],"sections":[]}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "projects.list"),
        json!({"projects":[project]}),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "projects.get"),
        json!({"project":project,"threadCount":1,"repositories":[],"checkouts":[]}),
    );
    assert!(rt.find("project-script-add").is_some());
}

fn project_settings_for_remote(
    count: usize,
    default_model: Value,
    host: &str,
) -> (Runtime<Window>, Receiver<Value>, Value) {
    let (mut rt, rx, list) = projects_page(default_model);
    let project = json!({"id":"p","title":"unblock","workspaceRoot":"/repo","scripts":[]});
    reply(&mut rt, &list, json!({"projects":[project]}));
    assert_eq!(rect(&rt, "project-settings-0"), [470., 208., 722., 46.]);
    setup_click(&mut rt, "project-settings-0");
    assert!(!element(&rt, "project-remove").focusable);
    let detail = next_page_rpc(&rx, "projects.get");
    assert_eq!(detail["params"]["input"], json!({"projectId":"p"}));
    reply(
        &mut rt,
        &detail,
        json!({
            "project":project, "threadCount":count,
            "repository":{"name":"unblock","canonicalKey":format!("{host}/donnes/unblock")},
            "repositories":[], "checkouts":[{"path":"/repo","branch":"main"}]
        }),
    );
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        project_catalog(),
    );
    (rt, rx, project)
}

fn project_catalog() -> Value {
    json!([{"id":"agent","name":"Demo","driver":"codex","available":true,
    "models":[{"slug":"base","name":"Base model"},{"slug":"demo","name":"Demo model","capabilities":{"optionDescriptors":[
      {"id":"effort","type":"select","label":"Effort","options":[{"id":"low","label":"Low"},{"id":"high","label":"High"}]},
      {"id":"fastMode","type":"boolean","label":"Fast"}
    ]}}]}])
}

fn project_saved(
    rt: &mut Runtime<Window>,
    rx: &Receiver<Value>,
    request: Value,
    project: &mut Value,
) {
    let changes = &request["params"]["input"];
    assert_eq!(changes["projectId"], "p");
    for (k, v) in changes.as_object().unwrap() {
        if k != "projectId" {
            project[k] = v.clone();
        }
    }
    reply(rt, &request, json!({"project":project}));
    let refresh = rx.try_recv().expect("refresh the shell project picker");
    assert!(refresh["id"].as_str().unwrap().starts_with("shell:"));
    assert_eq!(refresh["params"]["id"], "projects.list");
    reply(rt, &refresh, json!({"projects":[project]}));
}

#[test]
fn project_settings_save_project_model_options_and_reset_without_changing_the_global_setting() {
    let (mut rt, rx, mut project) =
        project_settings(3, json!({"instanceId":"agent","model":"base"}));
    assert!(shows(&rt, "Base model"));
    assert_eq!(rect(&rt, "project-settings-tabs")[1], 166.);
    setup_click(&mut rt, "project-model");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "threads.providers"),
        project_catalog(),
    );
    for (control, choice) in [
        (None, "model-base"),
        (None, "model-demo"),
        (Some("effort"), "effort-high"),
        (Some("speed"), "speed-menu-fast"),
    ] {
        if let Some(key) = control {
            setup_click(&mut rt, key);
        }
        setup_click(&mut rt, choice);
        let request = next_page_rpc(&rx, "projects.update");
        project_saved(&mut rt, &rx, request, &mut project);
        assert!(rt.find("model-menu").is_some());
    }
    let model = &project["defaultModelSelection"];
    assert_eq!(model["model"], "demo");
    assert!(
        model["options"]
            .as_array()
            .unwrap()
            .contains(&json!({"id":"effort","value":"high"}))
    );
    assert!(rt.find("project-model-mode-fast").is_some());
    press(&mut rt, rune::Key::Escape);
    setup_click(&mut rt, "project-model-reset");
    let request = next_page_rpc(&rx, "projects.update");
    assert_eq!(
        request["params"]["input"],
        json!({"projectId":"p","defaultModelSelection":null})
    );
    project_saved(&mut rt, &rx, request, &mut project);
    assert!(shows(&rt, "Base model"));
    setup_click(&mut rt, "project-workspace-worktree");
    let request = next_page_rpc(&rx, "projects.update");
    assert_eq!(
        request["params"]["input"],
        json!({"projectId":"p","defaultThreadEnvMode":"worktree"})
    );
}

#[test]
fn project_settings_inherit_the_provider_choice_without_a_project_override() {
    let (rt, _, _) = project_settings(1, Value::Null);
    assert!(shows(&rt, "Providers default"));
    assert!(rt.find("project-model-reset").is_none());
}

#[test]
fn project_settings_confirm_removal_and_keep_a_refusal_in_the_dialog() {
    let (mut rt, rx, _) = project_settings(0, Value::Null);
    setup_click(&mut rt, "project-remove");
    assert!(rx.try_recv().is_err());
    setup_click(&mut rt, "project-remove-dialog-confirm");
    let remove = next_page_rpc(&rx, "projects.remove");
    assert_eq!(remove["params"]["input"], json!({"projectId":"p"}));
    fail_page_rpc(&mut rt, &remove, "A new thread was added.");
    assert!(shows(&rt, "A new thread was added."));
    setup_click(&mut rt, "project-remove-dialog-cancel");
    assert!(rt.find("project-remove-dialog").is_none());
}

#[test]
fn removing_a_project_with_threads_names_what_is_lost_before_deleting_them() {
    let (mut rt, rx, project) = project_settings(5, Value::Null);
    let confirm = "project-remove-dialog-confirm";
    setup_click(&mut rt, "project-remove");
    assert!(shows(&rt, "Delete unblock and its threads?"));
    assert!(!element(&rt, confirm).focusable, "not before the threads are checked");
    let check = next_page_rpc(&rx, "projects.checkRemove");
    assert_eq!(check["params"]["input"], json!({"projectId":"p"}));
    reply(&mut rt, &check, json!({"losses":[]}));
    assert_eq!(element(&rt, confirm).label.as_deref(), Some("Delete project"));
    setup_click(&mut rt, confirm);
    let remove = next_page_rpc(&rx, "projects.remove");
    assert_eq!(remove["params"]["input"], json!({"projectId":"p","deleteThreads":true}));
    fail_page_rpc(&mut rt, &remove, "Nothing was deleted, because this loses work.");
    assert!(shows(&rt, "Nothing was deleted, because this loses work."));

    let detail = next_page_rpc(&rx, "projects.get");
    assert!(element(&rt, "project-remove-dialog-cancel").focusable && !element(&rt, confirm).focusable);
    reply(
        &mut rt,
        &detail,
        json!({"project":project,"threadCount":5,"repository":null,"repositories":[],"checkouts":[]}),
    );
    let losses = json!([{"threadId":"t","title":"One","reason":"Uncommitted changes."}]);
    reply(
        &mut rt,
        &next_page_rpc(&rx, "projects.checkRemove"),
        json!({"losses":losses}),
    );
    assert_eq!(element(&rt, confirm).label.as_deref(), Some("Delete anyway"));
    setup_click(&mut rt, confirm);
    let remove = next_page_rpc(&rx, "projects.remove");
    assert_eq!(
        remove["params"]["input"],
        json!({"projectId":"p","deleteThreads":true,"discardChanges":true})
    );
    reply(&mut rt, &remove, json!({"removed":true,"threadsDeleted":5}));
    assert!(rt.find("project-remove-dialog").is_none() && rt.find("projects-back").is_none());
}

#[test]
fn project_settings_preserve_script_options_and_hide_commands_outside_the_editor() {
    let (mut rt, rx, mut project) = project_settings(1, Value::Null);
    setup_click(&mut rt, "project-settings-tabs-scripts");
    setup_click(&mut rt, "project-script-add");
    assert_eq!(rect(&rt, "project-script-dialog")[2], 536.);
    assert!(!element(&rt, "project-script-save").focusable);
    setup_click(&mut rt, "project-script-name");
    rt.paste("Start server");
    setup_click(&mut rt, "project-script-command");
    rt.paste("vp dev");
    setup_click(&mut rt, "project-script-preview");
    rt.paste("http://localhost:5173");
    rt.frame(0.2);
    setup_click(&mut rt, "project-script-save");
    let create = next_page_rpc(&rx, "projects.update");
    project_saved(&mut rt, &rx, create, &mut project);
    assert!(!shows(&rt, "vp dev"));
    let script = &project["scripts"][0];
    assert_eq!(script["name"], "Start server");
    assert_eq!(script["command"], "vp dev");
    assert_eq!(script["previewUrl"], "http://localhost:5173");
    assert_eq!(script["runOnWorktreeCreate"], false);
    let id = script["id"].as_str().unwrap();
    assert!((1..=24).contains(&id.len()));
    setup_click(&mut rt, "project-script-edit-0");
    setup_click(&mut rt, "project-script-icon");
    setup_click(&mut rt, "project-script-icon-build");
    setup_click(&mut rt, "project-script-save");
    let update = next_page_rpc(&rx, "projects.update");
    let mut expected = script.clone();
    expected["icon"] = json!("build");
    assert_eq!(update["params"]["input"]["scripts"], json!([expected]));
    project_saved(&mut rt, &rx, update, &mut project);
    setup_click(&mut rt, "project-script-edit-0");
    setup_click(&mut rt, "project-script-delete");
    assert!(rx.try_recv().is_err(), "deleting a script waits for confirmation");
    setup_click(&mut rt, "project-script-removal-cancel");
    assert!(rt.find("project-script-dialog").is_some());
    setup_click(&mut rt, "project-script-delete");
    setup_click(&mut rt, "project-script-removal-confirm");
    assert_eq!(
        next_page_rpc(&rx, "projects.update")["params"]["input"],
        json!({"projectId":"p","scripts":[]})
    );
}

#[test]
fn project_settings_do_not_offer_github_logins_for_gitlab() {
    let (rt, _, _) = project_settings(1, Value::Null);
    assert!(rt.find("project-overrides").is_none());
    assert!(rt.find("github-account-select").is_none());
}

#[test]
fn project_settings_show_paths_and_scope_account_changes_to_the_repository() {
    let (mut rt, rx, _) = project_settings_for_remote(1, Value::Null, "github.com");
    assert!(rt.find("project-overrides").is_none());
    let accounts = next_page_rpc(&rx, "source-control.accounts");
    assert_eq!(accounts["params"]["input"]["folder"], "/repo");
    assert_eq!(accounts["params"]["input"]["layer"], "user");
    reply(
        &mut rt,
        &accounts,
        json!({"host":"github.com","repository":"github.com/donnes/unblock",
        "accounts":[{"login":"private","source":"command","active":true}],"chosen":null}),
    );
    setup_click(&mut rt, "github-account-select");
    assert!(!shows(&rt, "@private"));
    setup_click(&mut rt, "github-account-option-0");
    assert_eq!(
        next_page_rpc(&rx, "source-control.chooseAccount")["params"]["input"],
        json!({"folder":"/repo","host":"github.com","login":"private","layer":"user"})
    );
    setup_click(&mut rt, "project-settings-tabs-folders");
    assert!(shows(&rt, "main"));
    assert!(shows(&rt, "/repo"));
}

#[test]
fn project_settings_preserve_existing_folders_and_only_send_the_changed_fields() {
    let (mut rt, rx, mut project) = project_settings(1, Value::Null);
    setup_click(&mut rt, "project-icon");
    setup_click(&mut rt, "project-icon-branch");
    let update = next_page_rpc(&rx, "projects.update");
    assert_eq!(
        update["params"]["input"],
        json!({"projectId":"p","projectIcon":{"kind":"lucide","name":"branch","color":"blue"}})
    );
    project_saved(&mut rt, &rx, update, &mut project);
    setup_click(&mut rt, "project-name");
    press(&mut rt, rune::Key::End);
    rt.paste(" desktop");
    rt.frame(0.2);
    setup_click(&mut rt, "project-name-save");
    let rename = next_page_rpc(&rx, "projects.update");
    assert_eq!(
        rename["params"]["input"],
        json!({"projectId":"p","title":"unblock desktop"})
    );
    project["trackedFolders"] = json!([{"name":"vorea","path":"/vorea"},{"name":"tools","path":"/repo/tools","discovered":true}]);
    project_saved(&mut rt, &rx, rename, &mut project);
    setup_click(&mut rt, "project-settings-tabs-folders");
    setup_click(&mut rt, "project-folder-add");
    rt.resolve_file_dialog(Some("/monodrive".into())).unwrap();
    rt.frame(0.2);
    assert_eq!(
        next_page_rpc(&rx, "projects.update")["params"]["input"],
        json!({"projectId":"p","addedFolders":[{"name":"vorea","path":"/vorea"},{"name":"monodrive","path":"/monodrive"}]})
    );
}

#[test]
fn sidebar_project_settings_open_the_local_project_with_linked_machines() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "by-project");
    answer_projects(&mut rt, &rx);
    rt.frame(0.5);
    setup_click(&mut rt, "options-p");
    setup_click(&mut rt, "project-settings");
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    let status = next_page_rpc(&rx, "machines.status");
    let space = next_page_rpc(&rx, "spaces.current");
    let links = next_page_rpc(&rx, "machines.links");
    reply(
        &mut rt,
        &links,
        json!({"links":[{"machine":"remote","name":"Lab","level":"full-access"}]}),
    );
    reply(&mut rt, &space, json!({"space":{"name":"Default"}}));
    reply(
        &mut rt,
        &ui,
        json!({"pages":[{"id":"projects","extensionId":"projects","title":"Projects","view":"projects.settings"}],"sections":[]}),
    );
    reply(&mut rt, &list, json!([]));
    reply(&mut rt, &status, json!({"machine":"local","name":"Studio"}));
    next_page_rpc(&rx, "projects.list");
    assert_eq!(
        next_page_rpc(&rx, "projects.get")["params"]["input"],
        json!({"projectId":"p"})
    );
}

#[test]
fn the_projects_page_says_which_machine_needs_an_update_and_retries_only_one_that_did_not_answer() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for (command, result) in [
        ("machines.status", json!({"machine":"local","name":"Studio"})),
        ("spaces.current", json!({"space":{"id":"personal","name":"Personal"}})),
        (
            "machines.links",
            json!({"links":[
                {"machine":"old","name":"mbp","label":"MacBook Pro","level":"full-access"},
                {"machine":"away","name":"lab","label":"Lab","level":"full-access"}
            ]}),
        ),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, command), result);
    }
    reply(
        &mut rt,
        &ui,
        json!({"pages":[
            {"id":"general","extensionId":"settings","title":"General","order":10},
            {"id":"projects","extensionId":"projects","title":"Projects","view":"projects.settings","order":105}
        ],"sections":[]}),
    );
    reply(&mut rt, &list, json!([]));
    while rx.try_recv().is_ok() {}
    setup_click(&mut rt, "settings-nav-projects");
    let local = next_page_rpc(&rx, "projects.list");
    reply(
        &mut rt,
        &local,
        json!({"projects":[{"id":"p","title":"unblock","workspaceRoot":"/repo","scripts":[]}]}),
    );
    let [old, away] = ["old", "away"].map(|machine| {
        let call = next_page_rpc(&rx, "machines.call");
        assert_eq!(call["params"]["input"]["machine"], machine);
        call
    });
    fail_page_rpc(
        &mut rt,
        &old,
        "machines.call failed: mbp refused projects.list: projects.list is not available to agents.",
    );
    fail_page_rpc(&mut rt, &away, "Nothing was sent to lab: it can't be reached.");
    rt.frame(0.2);
    assert!(shows(&rt, "Update Unblock on MacBook Pro to see its projects here."));
    assert!(shows(&rt, "Couldn’t read projects on Lab."));
    let notice = rect(&rt, "project-settings-remote-unavailable");
    let search = rect(&rt, "project-settings-search-search");
    assert!(search[1] - notice[1] - notice[3] >= 12.);
    setup_click(&mut rt, "project-settings-remote-retry");
    let again = next_page_rpc(&rx, "machines.call");
    assert_eq!(again["params"]["input"]["machine"], "away");
    assert!(rx.try_recv().is_err());
    reply(&mut rt, &again, json!({"machine":"away","output":{"projects":[]}}));
    assert!(rt.find("project-settings-remote-unavailable").is_none());
}

#[test]
fn project_settings_all_machines_shows_machine_icons_filters_by_machine_and_shows_mixed() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for (command, result) in [
        ("machines.status", json!({"machine":"local","name":"Studio"})),
        ("spaces.current", json!({"space":{"id":"personal","name":"Personal"}})),
        (
            "machines.links",
            json!({"links":[{"machine":"remote","name":"mbp","label":"MacBook Pro","level":"full-access"}]}),
        ),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, command), result);
    }
    reply(
        &mut rt,
        &ui,
        json!({"pages":[
            {"id":"general","extensionId":"settings","title":"General","order":10},
            {"id":"projects","extensionId":"projects","title":"Projects","view":"projects.settings","order":105}
        ],"sections":[]}),
    );
    reply(&mut rt, &list, json!([]));
    // General prefetches remote settings on All machines; drain that if sent.
    while let Ok(frame) = rx.try_recv() {
        if frame["params"]["id"] == "machines.call" {
            reply(&mut rt, &frame, json!({"machine":"remote","output":[]}));
        }
    }

    setup_click(&mut rt, "settings-nav-projects");
    let local_projects = next_page_rpc(&rx, "projects.list");
    let remote_projects = next_page_rpc(&rx, "machines.call");
    assert_eq!(remote_projects["params"]["input"]["command"], "projects.list");

    let local_project = json!({
        "id": "p-local",
        "title": "unblock",
        "workspaceRoot": "/local/unblock",
        "repositoryIdentity": {"canonicalKey": "github.com/donnes/unblock"},
        "defaultThreadEnvMode": "worktree",
        "scripts": []
    });
    let remote_project = json!({
        "id": "p-remote",
        "title": "unblock",
        "workspaceRoot": "/remote/unblock",
        "repositoryIdentity": {"canonicalKey": "github.com/donnes/unblock"},
        "defaultThreadEnvMode": "local",
        "scripts": []
    });
    let remote_only = json!({
        "id": "p-only",
        "title": "monodrive",
        "workspaceRoot": "/remote/monodrive",
        "repositoryIdentity": {"canonicalKey": "github.com/donnes/monodrive"},
        "scripts": []
    });

    reply(&mut rt, &local_projects, json!({"projects":[local_project.clone()]}));
    reply(&mut rt, &remote_projects, json!({"machine":"remote","output":{"projects":[remote_project.clone(), remote_only.clone()]}}));

    // All machines shows both projects and renders machine icons on rows (without redundant heading).
    assert!(shows(&rt, "All machines"));
    assert!(shows(&rt, "unblock") && shows(&rt, "monodrive"));
    assert!(rt.find("project-machine-0-0").is_some());
    assert!(rt.find("project-machine-0-1").is_some());

    // Entering the shared project on All machines shows Mixed for workspace and opens machine diff popover.
    setup_click(&mut rt, "project-settings-0");
    let detail = next_page_rpc(&rx, "projects.get");
    reply(
        &mut rt,
        &detail,
        json!({
            "project": local_project,
            "threadCount": 0,
            "repository": {"name":"unblock","canonicalKey":"gitlab.com/donnes/unblock"},
            "repositories": [],
            "checkouts": [{"path":"/local/unblock","branch":"main"}]
        }),
    );
    reply(&mut rt, &next_page_rpc(&rx, "threads.providers"), project_catalog());
    assert!(rt.find("project-workspace-mixed").is_some());
    setup_click(&mut rt, "project-workspace-mixed");
    assert!(rt.find("project-workspace-mixed-menu").is_some());
    assert!(shows(&rt, "Studio") && shows(&rt, "MacBook Pro"));
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);

    // Back button returns to the project list without leaving Settings.
    setup_click(&mut rt, "projects-back");
    assert!(rt.find("project-settings-0").is_some());

    // Filtering to Studio shows only Studio's project and omits row machine icons.
    setup_click(&mut rt, "settings-machine");
    setup_click(&mut rt, "settings-machine-local");
    assert!(shows(&rt, "Studio"));
    assert!(shows(&rt, "unblock") && !shows(&rt, "monodrive"));
    assert!(rt.find("project-machine-0-0").is_none());

    // Opening the project on Studio alone, then switching to All machines rebuilds the group (R3-1).
    setup_click(&mut rt, "project-settings-0");
    reply(
        &mut rt,
        &next_page_rpc(&rx, "projects.get"),
        json!({
            "project": local_project,
            "threadCount": 0,
            "repository": {"name":"unblock","canonicalKey":"gitlab.com/donnes/unblock"},
            "repositories": [],
            "checkouts": [{"path":"/local/unblock","branch":"main"}]
        }),
    );
    assert!(rt.find("project-workspace-mixed").is_none());
    setup_click(&mut rt, "settings-machine");
    setup_click(&mut rt, "settings-machine-all");
    assert!(
        rt.find("project-workspace-mixed").is_some(),
        "switching single machine -> All machines must rebuild the grouped project instances"
    );

    let mut other = remote_project;
    other["defaultThreadEnvMode"] = json!("worktree");
    setup_click(&mut rt, "project-workspace-worktree");
    let local = next_page_rpc(&rx, "projects.update");
    let remote = next_page_rpc(&rx, "machines.call");
    reply(&mut rt, &local, json!({"project":local_project}));
    answer_projects(&mut rt, &rx);
    reply(&mut rt, &remote, json!({"machine":"remote","output":{"project":other}}));
    assert!(rt.find("project-workspace-mixed").is_none());

    setup_click(&mut rt, "project-workspace-reset");
    let local = next_page_rpc(&rx, "projects.update");
    let remote = next_page_rpc(&rx, "machines.call");
    other["defaultThreadEnvMode"] = Value::Null;
    reply(&mut rt, &remote, json!({"machine":"remote","output":{"project":other}}));
    assert!(rt.find("project-workspace-mixed").is_none(), "project reset flashed Mixed");
    fail_page_rpc(&mut rt, &local, "Update refused");
    assert!(rt.find("project-workspace-mixed").is_some());
    assert!(shows(&rt, "Update refused"));
}

#[test]
fn project_settings_back_button_space_menu_icon_file_picker_and_workspace_reset() {
    let (mut rt, rx, mut project) = project_settings(1, Value::Null);
    assert!(rt.find("projects-back").is_some());
    assert!(rt.find("project-overrides").is_none());

    // Picking a file inside the project sends relative faviconPath via projects.update.
    setup_click(&mut rt, "project-icon-file");
    rt.resolve_file_dialog(Some("/repo/assets/logo.png".into())).unwrap();
    rt.frame(0.2);
    let icon_update = next_page_rpc(&rx, "projects.update");
    assert_eq!(
        icon_update["params"]["input"],
        json!({"projectId":"p","faviconPath":"assets/logo.png","projectIcon":null})
    );
    project_saved(&mut rt, &rx, icon_update, &mut project);
    assert!(shows(&rt, "assets/logo.png"));

    // Workspace reset is hidden when matching the inherited default, appears on override,
    // and clears back to null when choosing the inherited default again.
    assert!(rt.find("project-workspace-reset").is_none());
    setup_click(&mut rt, "project-workspace-worktree");
    let ws_override = next_page_rpc(&rx, "projects.update");
    assert_eq!(
        ws_override["params"]["input"],
        json!({"projectId":"p","defaultThreadEnvMode":"worktree"})
    );
    project_saved(&mut rt, &rx, ws_override, &mut project);
    assert!(rt.find("project-workspace-reset").is_some());
    setup_click(&mut rt, "project-workspace-local");
    let ws_default = next_page_rpc(&rx, "projects.update");
    assert_eq!(
        ws_default["params"]["input"],
        json!({"projectId":"p","defaultThreadEnvMode":null})
    );
    project_saved(&mut rt, &rx, ws_default, &mut project);
    assert!(rt.find("project-workspace-reset").is_none());

    // Clicking Space opens an inline dropdown menu instead of jumping straight to Spaces.
    setup_click(&mut rt, "project-space");
    assert!(rt.find("project-space-menu").is_some());
    assert!(rt.find("project-space-manage").is_some());
    setup_click(&mut rt, "project-space-manage");
    assert!(rt.find("settings-nav-back").is_some());
    setup_click(&mut rt, "settings-nav-back");
    assert!(rt.find("project-settings-0").is_some() || rt.find("projects-back").is_some());
}

#[test]
fn project_settings_back_remote_failure_local_folders_late_reply_and_space_switch() {
    let (mut rt, rx) = live_header();
    let personal = json!({"current":true,"id":"personal","name":"Personal","running":true});
    let work = json!({"current":false,"id":"work","name":"Work","path":"/spaces/work","running":true});
    workspace_action(&mut rt, "by-project");
    answer_projects(&mut rt, &rx);
    rt.frame(0.5);
    setup_click(&mut rt, "options-p");
    setup_click(&mut rt, "project-settings");

    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    let status = next_page_rpc(&rx, "machines.status");
    let space = next_page_rpc(&rx, "spaces.current");
    let links = next_page_rpc(&rx, "machines.links");
    reply(
        &mut rt,
        &links,
        json!({"links":[{"machine":"remote","name":"mbp","label":"MacBook Pro","level":"full-access"}]}),
    );
    reply(&mut rt, &space, json!({"space": personal.clone()}));
    reply(
        &mut rt,
        &ui,
        json!({"pages":[
            {"id":"general","extensionId":"settings","title":"General","order":10},
            {"id":"projects","extensionId":"projects","title":"Projects","view":"projects.settings","order":105}
        ],"sections":[]}),
    );
    reply(&mut rt, &list, json!([]));
    reply(&mut rt, &status, json!({"machine":"local","name":"Studio"}));

    let local_projects = next_page_rpc(&rx, "projects.list");
    let initial_get = next_page_rpc(&rx, "projects.get");
    let providers = next_page_rpc(&rx, "threads.providers");
    let remote_projects = next_page_rpc(&rx, "machines.call");

    let local_project = json!({
        "id": "p",
        "title": "unblock",
        "workspaceRoot": "/local/unblock",
        "repositoryIdentity": {"canonicalKey": "github.com/donnes/unblock"},
        "trackedFolders": [{"name":"vorea","path":"/vorea"}],
        "scripts": []
    });
    let remote_project = json!({
        "id": "p-remote",
        "title": "unblock",
        "workspaceRoot": "/remote/unblock",
        "repositoryIdentity": {"canonicalKey": "github.com/donnes/unblock"},
        "trackedFolders": [{"name":"mac-only","path":"/Users/donnes/mac-only"}],
        "scripts": []
    });
    reply(&mut rt, &local_projects, json!({"projects":[local_project.clone()]}));
    reply(&mut rt, &providers, project_catalog());
    // Fail the remote project list once and confirm subsequent renders do not retry in a loop (A8).
    fail_page_rpc(&mut rt, &remote_projects, "Remote unavailable");
    reply(
        &mut rt,
        &initial_get,
        json!({
            "project": local_project.clone(),
            "threadCount": 0,
            "repository": {"name":"unblock","canonicalKey":"gitlab.com/donnes/unblock"},
            "repositories": [],
            "checkouts": [{"path":"/local/unblock","branch":"main"}]
        }),
    );
    rt.frame(0.2);
    assert!(
        rx.try_recv().is_err(),
        "failed remote projects.list must not re-request in a loop on subsequent renders"
    );

    // Pressing Back after opening via initialProjectId must stay on the list and not reopen (A6).
    setup_click(&mut rt, "projects-back");
    assert!(rt.find("project-settings-0").is_some());
    assert!(rx.try_recv().is_err(), "Back must not re-invoke projects.get from stale initialProjectId");

    // Now test grouped project folder edit does NOT broadcast addedFolders to remote (A4),
    // and a late projects.update reply after navigating away does not crash (A7).
    let (mut rt2, rx2) = live_header();
    workspace_action(&mut rt2, "open-settings");
    rt2.frame(0.2);
    let list2 = next_page_rpc(&rx2, "settings.list");
    let ui2 = next_page_rpc(&rx2, "settings.ui");
    reply(&mut rt2, &next_page_rpc(&rx2, "machines.status"), json!({"machine":"local","name":"Studio"}));
    reply(&mut rt2, &next_page_rpc(&rx2, "spaces.current"), json!({"space": personal.clone()}));
    reply(
        &mut rt2,
        &next_page_rpc(&rx2, "machines.links"),
        json!({"links":[{"machine":"remote","name":"mbp","label":"MacBook Pro","level":"full-access"}]}),
    );
    reply(
        &mut rt2,
        &ui2,
        json!({"pages":[
            {"id":"general","extensionId":"settings","title":"General","order":10},
            {"id":"projects","extensionId":"projects","title":"Projects","view":"projects.settings","order":105}
        ],"sections":[]}),
    );
    reply(&mut rt2, &list2, json!([]));
    while let Ok(frame) = rx2.try_recv() {
        if frame["params"]["id"] == "machines.call" {
            reply(&mut rt2, &frame, json!({"machine":"remote","output":[]}));
        }
    }
    setup_click(&mut rt2, "settings-nav-projects");
    reply(&mut rt2, &next_page_rpc(&rx2, "projects.list"), json!({"projects":[local_project.clone()]}));
    reply(&mut rt2, &next_page_rpc(&rx2, "machines.call"), json!({"machine":"remote","output":{"projects":[remote_project]}}));

    setup_click(&mut rt2, "project-settings-0");
    reply(
        &mut rt2,
        &next_page_rpc(&rx2, "projects.get"),
        json!({
            "project": local_project.clone(),
            "threadCount": 0,
            "repository": {"name":"unblock","canonicalKey":"gitlab.com/donnes/unblock"},
            "repositories": [],
            "checkouts": [{"path":"/local/unblock","branch":"main"}]
        }),
    );
    reply(&mut rt2, &next_page_rpc(&rx2, "threads.providers"), project_catalog());

    setup_click(&mut rt2, "project-settings-tabs-folders");
    setup_click(&mut rt2, "project-folder-add");
    rt2.resolve_file_dialog(Some("/monodrive".into())).unwrap();
    rt2.frame(0.2);
    let folder_update = next_page_rpc(&rx2, "projects.update");
    assert_eq!(
        folder_update["params"]["input"],
        json!({"projectId":"p","addedFolders":[{"name":"vorea","path":"/vorea"},{"name":"monodrive","path":"/monodrive"}]})
    );
    assert!(
        rx2.try_recv().is_err(),
        "editing addedFolders on a grouped project must not broadcast to secondary machines"
    );

    // Navigate away while projects.update is still in flight, then deliver the late reply (A7).
    setup_click(&mut rt2, "settings-nav-general");
    let mut saved_project = local_project.clone();
    saved_project["trackedFolders"] = json!([{"name":"vorea","path":"/vorea"},{"name":"monodrive","path":"/monodrive"}]);
    reply(&mut rt2, &folder_update, json!({"project": saved_project}));
    while let Ok(frame) = rx2.try_recv() {
        assert!(frame["id"].as_str().is_some_and(|id| id.starts_with("shell:")));
    }
    assert!(rt2.find("page-settings").is_some());

    // Re-open the project, rename it (with update returning repositoryIdentity: null) and verify
    // it stays grouped as a single row instead of splitting (R2-5), then switch machine remote -> All
    // and switch space to Work -> clears previous space's project detail/group (R2-1).
    setup_click(&mut rt2, "settings-nav-projects");
    setup_click(&mut rt2, "project-settings-0");
    reply(
        &mut rt2,
        &next_page_rpc(&rx2, "projects.get"),
        json!({
            "project": local_project.clone(),
            "threadCount": 0,
            "repository": {"name":"unblock","canonicalKey":"gitlab.com/donnes/unblock"},
            "repositories": [],
            "checkouts": [{"path":"/local/unblock","branch":"main"}]
        }),
    );
    setup_click(&mut rt2, "project-name");
    press(&mut rt2, rune::Key::End);
    rt2.paste(" app");
    rt2.frame(0.2);
    setup_click(&mut rt2, "project-name-save");
    let rename_local = next_page_rpc(&rx2, "projects.update");
    let rename_remote = next_page_rpc(&rx2, "machines.call");
    let mut renamed_local = local_project.clone();
    renamed_local["title"] = json!("unblock app");
    renamed_local["repositoryIdentity"] = Value::Null;
    let mut renamed_remote = json!({
        "id": "p-remote",
        "title": "unblock app",
        "workspaceRoot": "/remote/unblock",
        "repositoryIdentity": null,
        "scripts": []
    });
    reply(&mut rt2, &rename_local, json!({"project": renamed_local}));
    while let Ok(frame) = rx2.try_recv() {
        assert!(frame["id"].as_str().is_some_and(|id| id.starts_with("shell:")));
    }
    reply(
        &mut rt2,
        &rename_remote,
        json!({"machine":"remote","output":{"project": renamed_remote.take()}}),
    );
    setup_click(&mut rt2, "projects-back");
    assert!(
        rt2.find("project-settings-0").is_some() && rt2.find("project-settings-1").is_none(),
        "grouped project must remain a single row when projects.update omits repositoryIdentity"
    );

    // Select grouped project, switch to remote machine, return to All machines, then switch to Work space.
    setup_click(&mut rt2, "project-settings-0");
    reply(
        &mut rt2,
        &next_page_rpc(&rx2, "projects.get"),
        json!({
            "project": local_project,
            "threadCount": 0,
            "repository": {"name":"unblock","canonicalKey":"gitlab.com/donnes/unblock"},
            "repositories": [],
            "checkouts": [{"path":"/local/unblock","branch":"main"}]
        }),
    );
    setup_click(&mut rt2, "settings-machine");
    setup_click(&mut rt2, "settings-machine-1");
    let remote_ui_call = next_page_rpc(&rx2, "machines.call");
    reply(
        &mut rt2,
        &remote_ui_call,
        json!({"machine":"remote","output":{"pages":[
            {"id":"general","extensionId":"settings","title":"General","order":10},
            {"id":"projects","extensionId":"projects","title":"Projects","view":"projects.settings","order":105}
        ],"sections":[]}}),
    );
    let remote_get = next_page_rpc(&rx2, "machines.call");
    let remote_providers = next_page_rpc(&rx2, "machines.call");
    reply(
        &mut rt2,
        &remote_get,
        json!({"machine":"remote","output":{
            "project": {"id":"p-remote","title":"unblock app","workspaceRoot":"/remote/unblock","scripts":[]},
            "threadCount": 0,
            "repository": {"name":"unblock","canonicalKey":"github.com/donnes/unblock"},
            "repositories": [],
            "checkouts": [{"path":"/remote/unblock","branch":"main"}]
        }}),
    );
    reply(&mut rt2, &remote_providers, json!({"machine":"remote","output": project_catalog()}));
    setup_click(&mut rt2, "settings-machine");
    setup_click(&mut rt2, "settings-machine-all");
    setup_click(&mut rt2, "settings-space");
    reply(
        &mut rt2,
        &next_page_rpc(&rx2, "spaces.list"),
        json!({"current":"personal","spaces":[personal, work]}),
    );
    setup_click(&mut rt2, "settings-space-work");
    let sub = rx2.try_recv().expect("work space stream.subscribe");
    assert_eq!(sub["method"], "stream.subscribe");
    rt2.update(|s, _| {
        s.thread_frame(Data::from_json(&json!({
            "id": sub["id"],
            "chunk": true,
            "result": [{"item": {
                "_tag": "Snapshot",
                "settings": [],
                "pages": [
                    {"id":"general","extensionId":"settings","title":"General","order":10},
                    {"id":"projects","extensionId":"projects","title":"Projects","view":"projects.settings","order":105}
                ],
                "sections": []
            }}]
        })))
        .unwrap();
    });
    rt2.frame(0.2);
    assert!(
        rt2.find("projects-back").is_none(),
        "changing space must clear the previous space's project detail selection"
    );
    let work_active = next_page_rpc(&rx2, "projects.list");
    assert_eq!(work_active["space"], sub["id"]);
}
