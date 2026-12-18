fn project_settings(
    count: usize,
    default_model: Value,
) -> (Runtime<Window>, Receiver<Value>, Value) {
    project_settings_for_remote(count, default_model, "gitlab.com")
}

fn project_settings_for_remote(
    count: usize,
    default_model: Value,
    host: &str,
) -> (Runtime<Window>, Receiver<Value>, Value) {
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
        ("spaces.current", json!({"space":{"name":"Personal"}})),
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
    let project = json!({"id":"p","title":"unblock","workspaceRoot":"/repo","scripts":[]});
    let active = next_page_rpc(&rx, "projects.list");
    let archived = next_page_rpc(&rx, "projects.list");
    assert_eq!(archived["params"]["input"], json!({"archived":true}));
    reply(&mut rt, &archived, json!({"projects":[]}));
    reply(&mut rt, &active, json!({"projects":[project]}));
    assert_eq!(rect(&rt, "project-settings-0"), [470., 242., 722., 46.]);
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
    assert!(!element(&rt, "project-remove").focusable);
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
    assert_eq!(
        next_page_rpc(&rx, "projects.update")["params"]["input"],
        json!({"projectId":"p","scripts":[]})
    );
}

#[test]
fn project_settings_do_not_offer_github_logins_for_gitlab() {
    let (rt, _, _) = project_settings(1, Value::Null);
    assert!(rt.find("project-overrides").is_none());
}

#[test]
fn project_settings_redact_paths_and_scope_account_changes_to_the_repository() {
    let (mut rt, rx, _) = project_settings_for_remote(1, Value::Null, "github.com");
    setup_click(&mut rt, "project-settings-tabs-folders");
    assert!(shows(&rt, "main"));
    assert!(!shows(&rt, "/repo"));
    setup_click(&mut rt, "project-folder-0-path");
    assert!(shows(&rt, "/repo"));
    setup_click(&mut rt, "project-settings-tabs-overview");
    setup_click(&mut rt, "project-settings-tabs-folders");
    assert!(!shows(&rt, "/repo"));
    setup_click(&mut rt, "project-overrides");
    let accounts = next_page_rpc(&rx, "source-control.accounts");
    assert_eq!(accounts["params"]["input"]["folder"], "/repo");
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
        json!({"folder":"/repo","host":"github.com","login":"private"})
    );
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
    next_page_rpc(&rx, "projects.list");
    assert_eq!(
        next_page_rpc(&rx, "projects.get")["params"]["input"],
        json!({"projectId":"p"})
    );
}
