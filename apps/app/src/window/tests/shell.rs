use super::*;

#[test]
fn sidebar_project_with_more_than_thirty_groups_toggles_group_past_bitmask_limit() {
    let (mut rt, rx) = live_header();
    let mut rows = Vec::new();
    for i in 0..35 {
        rows.push(json!({
            "threadId": format!("t-{i:02}"),
            "projectId": "p",
            "title": format!("Thread {i:02}"),
            "section": "active",
            "orderKey": format!("{i:03}"),
            "updatedAt": "2026-12-15T10:10:00Z",
            "providerInstanceId": "scripted",
            "group": { "id": format!("g-{i:02}"), "name": format!("Group {i:02}") }
        }));
    }
    sidebar_change(
        &mut rt,
        json!({
            "kind": "snapshot",
            "rows": rows,
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    );
    workspace_action(&mut rt, "by-project");
    rt.frame(0.5);
    let list = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "projects.list")
        .unwrap();
    reply(
        &mut rt,
        &list,
        json!({"projects": [{"id": "p", "title": "Project", "workspaceRoot": "/repo"}]}),
    );
    rt.set_viewport((1440., 2200.), 1.);
    rt.frame(0.5);

    if rt.find("p-group-g-31").is_none() {
        rt.click("p");
        rt.frame(0.5);
    }
    assert!(rt.find("p-group-g-31").is_some(), "missing 32nd group row");
    assert!(rt.find("t-31").is_none(), "32nd group should start closed");

    rt.click("p-group-g-31");
    rt.frame(0.5);
    assert!(
        rt.find("t-31").is_some(),
        "toggling group at index 31 must re-render project card"
    );

    rt.click("p-group-g-31");
    rt.frame(0.5);
    assert!(
        rt.find("t-31").is_none(),
        "collapsing group at index 31 must hide its member"
    );

    rt.click("p-group-g-32");
    rt.frame(0.5);
    assert!(
        rt.find("t-32").is_some(),
        "toggling group at index 32 must not collide with index 0"
    );
}

#[test]
fn sidebar_ages_clamp_future_timestamps_and_hide_invalid_timestamps() {
    let (mut rt, _rx) = live_header();
    sidebar_change(
        &mut rt,
        json!({
            "kind": "snapshot",
            "rows": [
                {
                    "threadId": "future",
                    "projectId": "p",
                    "title": "Future thread",
                    "section": "active",
                    "orderKey": "a",
                    "updatedAt": "2099-01-01T00:00:00Z",
                    "providerInstanceId": "scripted"
                },
                {
                    "threadId": "invalid",
                    "projectId": "p",
                    "title": "Invalid timestamp",
                    "section": "active",
                    "orderKey": "b",
                    "updatedAt": "not-a-date",
                    "providerInstanceId": "scripted",
                    "group": { "id": "bad-age", "name": "Bad age group" }
                }
            ],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    );
    rt.frame(0.5);

    let texts: Vec<String> = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting)
        .filter_map(|e| e.text)
        .collect();
    assert!(
        !texts.iter().any(|t| t.contains("NaN")),
        "invalid timestamps must never render NaN: {texts:?}"
    );
    assert!(
        !texts.iter().any(|t| t.starts_with('-') && t.ends_with('m')),
        "future timestamps must never render negative ages: {texts:?}"
    );
    assert!(
        texts.iter().any(|t| t == "0m"),
        "future timestamp should clamp to 0m: {texts:?}"
    );
}

#[test]
fn dismissed_delete_refusals_stay_dismissed_when_the_sidebar_changes() {
    for change in ["remove", "page", "update", "reconnect"] {
        let (mut rt, rx) = live_header();
        header_action(&mut rt, "options-delete");
        let check = delete_check(&mut rt, &rx);
        reply(&mut rt, &check, json!({"allowed":true}));
        rt.click("delete-confirmed");
        rt.frame(0.3);
        let request = rx.try_recv().unwrap();
        refuse_shell_command(&mut rt, &request, "Still dirty.");
        assert_local_feedback(&rt, "delete-confirm", "Still dirty.");
        rt.click("delete-cancel");
        rt.frame(0.2);
        if matches!(change, "reconnect" | "page") {
            if change == "reconnect" {
                offline(&mut rt);
            }
            sidebar_change(
                &mut rt,
                json!({
                    "kind":"snapshot","rows":[],
                    "projects":[{"id":"p","workspaceRoot":"/repo","title":"Project"}],
                    "olderSettled":[{"projectId":"p","count":1}]
                }),
            );
        } else {
            if change == "update" {
                sidebar_change(
                    &mut rt,
                    json!({"kind":"row.updated","row":{
                        "threadId":"t","projectId":"p","title":"Renamed","section":"active",
                        "orderKey":"a","updatedAt":"2026-12-15T10:15:00Z"
                    }}),
                );
            }
            sidebar_change(&mut rt, json!({"kind":"row.removed","threadId":"t"}));
        }
        rt.frame(0.3);
        assert!(
            !shows(&rt, "Still dirty.") && rt.find("delete-error").is_none(),
            "{change}"
        );
    }
}

fn refuse_shell_command(rt: &mut Runtime<Window>, request: &Value, reason: &str) {
    receive(
        rt,
        Data::from_json(&json!({"id":request["id"],"error":{"message":reason}})),
    );
}

#[test]
fn recovery_toasts_stack_without_occluding_composer_or_shifting_transcript_and_stay_accessible() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({
            "kind": "snapshot",
            "projection": {
                "thread": {"id": "t"},
                "runs": [],
                "visibleTurnItems": [
                    {"item": {"id": "m1", "runId": "r1", "type": "user_message", "text": "Keep transcript steady"}},
                    {"item": {"id": "m2", "runId": "r1", "type": "assistant_message", "text": "Assistant reply"}}
                ]
            }
        }),
    );
    let _ = rx.try_iter().count();
    sidebar_change(
        &mut rt,
        json!({
            "kind": "row.updated",
            "row": {
                "threadId": "t",
                "projectId": "p",
                "title": "Live",
                "section": "active",
                "orderKey": "a",
                "updatedAt": "2026-12-15T10:10:00Z",
                "providerInstanceId": "scripted",
                "group": {"id": "g", "name": "Review"}
            }
        }),
    );
    let composer_before = rect(&rt, "composer");
    let transcript = |rt: &Runtime<Window>| {
        rt.elements()
            .into_iter()
            .filter(|e| !e.exiting && e.key.as_deref().is_some_and(|k| k.starts_with("row-")))
            .map(|e| (e.key.unwrap(), e.rect[1]))
            .collect::<Vec<_>>()
    };
    let transcript_before = transcript(&rt);
    assert!(!transcript_before.is_empty(), "expected transcript rows");

    rt.click("options-active-group-g");
    rt.frame(0.2);
    rt.click("group-ungroup");
    rt.frame(0.2);
    let group_call = rx.try_recv().unwrap();
    refuse_shell_command(&mut rt, &group_call, "Permission denied");

    workspace_action(&mut rt, "by-project");
    rt.frame(0.3);
    let list_call = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "projects.list")
        .unwrap();
    refuse_shell_command(&mut rt, &list_call, "Projects offline");

    rt.click("add-project");
    choose_project_in_files(&mut rt, &rx);
    rt.resolve_file_dialog(Some("/missing".into())).unwrap();
    rt.frame(0.2);
    let add_call = rx.try_recv().unwrap();
    refuse_shell_command(&mut rt, &add_call, "Missing folder");

    assert!(
        rt.find("recovery-toasts").is_some(),
        "missing shared recovery-toasts stack"
    );
    assert!(shows(&rt, "Permission denied"), "group toast hidden");
    assert!(shows(&rt, "Projects offline"), "projects toast hidden");
    assert!(shows(&rt, "Missing folder"), "project toast hidden");
    assert_eq!(
        rect(&rt, "composer"),
        composer_before,
        "toasts shifted composer"
    );
    assert_eq!(transcript(&rt), transcript_before);

    for key in ["group-error", "projects-error", "project-error"] {
        let toast = element(&rt, key);
        assert_eq!(toast.role, "alert");
        assert!(toast.label.is_some(), "{key} missing accessible label");
        assert_eq!(
            toast.rect[2], 356.,
            "{key} width should match Paper RecoveryToast"
        );
        assert_eq!(
            toast.radius, 12.,
            "{key} radius should match Paper RecoveryToast"
        );
    }

    rt.click("projects-error-action");
    rt.frame(0.2);
    let retry_list = rx.try_recv().unwrap();
    assert_eq!(retry_list["params"]["id"], "projects.list");
    reply(
        &mut rt,
        &retry_list,
        json!({"projects": [{"id": "p", "title": "Project", "workspaceRoot": "/repo"}]}),
    );
    rt.frame(0.3);
    assert!(rt.find("projects-error").is_none());
    assert!(rt.find("group-error").is_some());

    rt.click("toggle");
    rt.frame(0.5);
    assert!(rt.find("group-error").is_some());
    assert!(rt.find("header-t").is_some());

    rt.set_viewport((820., 480.), 1.);
    rt.frame(0.5);
    let stack = rect(&rt, "recovery-toasts");
    let composer = rect(&rt, "composer");
    assert!(
        stack[1] + stack[3] <= composer[1],
        "recovery toasts occluded composer at 820x480: stack={stack:?} composer={composer:?}"
    );
    assert!(
        rt.find("recovery-toasts-overflow").is_some(),
        "narrow height should queue extra toasts behind an overflow indicator"
    );

    rt.click("group-error-dismiss");
    rt.frame(0.3);
    assert!(rt.find("group-error").is_none());
    assert!(
        rt.find("project-error").is_some(),
        "queued toast should surface after dismiss"
    );
    rt.click("project-error-dismiss");
    rt.frame(0.3);
    assert!(rt.find("recovery-toasts").is_none());

    offline(&mut rt);
    assert!(rt.find("recovery-toasts").is_none() && rt.find("kernel-error").is_none());
}

#[test]
fn sidebar_adjacent_row_and_layout_switch_close_stale_menus_and_avoid_wrap() {
    let (rt, _rx) = live_header();
    let missing = rt
        .state
        .shell
        .script
        .query(
            "adjacentRow",
            [Data::String("nonexistent".into()), Data::Number(1.)],
        )
        .unwrap();
    assert!(
        !matches!(missing, Data::String(_)),
        "unknown id in live adjacentRow must return null instead of wrapping to index 0, got {missing:?}"
    );

    let mut demo = desktop_runtime();
    demo.click("options-active-group-rune-client");
    demo.frame(0.3);
    demo.click("group-rename");
    demo.frame(0.3);
    assert!(demo.find("rename-active-group-rune-client").is_some());
    workspace_action(&mut demo, "by-project");
    demo.frame(0.5);
    workspace_action(&mut demo, "by-status");
    demo.frame(0.5);
    assert!(
        demo.find("rename-active-group-rune-client").is_none(),
        "layout switch in fixture mode left a stale group rename open"
    );
}

#[test]
fn settled_retry_shows_the_latest_error() {
    let (mut rt, rx) = live_header();
    let counts = |count| json!([{"projectId": "p", "count": count}]);
    sidebar_change(
        &mut rt,
        json!({"kind": "olderSettled", "olderSettled": counts(5)}),
    );
    rt.click("settled");
    rt.frame(0.3);
    let first = rx.try_recv().unwrap();
    refuse_shell_command(&mut rt, &first, "First timeout");
    assert!(shows(&rt, "First timeout"));

    rt.click("settled-more");
    rt.frame(0.2);
    let second = rx.try_recv().unwrap();
    refuse_shell_command(&mut rt, &second, "Second refusal");
    assert!(
        shows(&rt, "Second refusal") && !shows(&rt, "First timeout"),
        "settled-more row must update when settledError message changes"
    );
}

#[test]
fn cleanup_toasts_survive_reconnect_and_open_their_own_folder() {
    let (mut rt, rx) = live_header();
    sidebar_change(
        &mut rt,
        json!({
            "kind": "row.updated",
            "row": {
                "threadId": "t",
                "projectId": "p",
                "title": "Live",
                "section": "active",
                "orderKey": "a",
                "updatedAt": "2026-12-15T10:10:00Z",
                "branch": "un/keep-me",
                "worktreePath": "/repo/wt-keep"
            }
        }),
    );
    let prefetch = menu_check(&rx, "t");
    checkout_read(&rx, "/repo/wt-keep");
    reply(&mut rt, &prefetch, json!({"allowed": true}));
    header_action(&mut rt, "options-delete");
    let check = delete_check(&mut rt, &rx);
    reply(&mut rt, &check, json!({"allowed": true}));
    rt.click("delete-confirmed");
    rt.frame(0.3);
    let del = rx.try_recv().unwrap();
    sidebar_change(&mut rt, json!({"kind": "row.removed", "threadId": "t"}));
    let reason =
        "Thread t is deleted, but Could not remove the worktree of thread t. Git said: locked.";
    receive(
        &mut rt,
        Data::from_json(&json!({
            "id": del["id"],
            "error": {"data": [{"_tag": "Fail", "error": {"_tag": "CommandFailed", "reason": reason}}]}
        })),
    );
    assert!(rt.find("delete-error").is_some() && rt.find("delete-open-folder").is_some());

    assert!(rt.find("composer-new").is_some());
    assert!(rx.try_iter().all(|r| r["method"] == "@effect/rpc/Interrupt"
        || matches!(
            r["params"]["id"].as_str(),
            Some("threads.providers" | "projects.list" | "threads.exists")
        )));
    offline(&mut rt);
    sidebar_change(
        &mut rt,
        json!({"kind":"snapshot","rows":[],"projects":[],"olderSettled":[]}),
    );
    assert!(
        rt.find("delete-error").is_some() && rt.find("delete-open-folder").is_some(),
        "needed worktree cleanup recovery toast must survive transient disconnect/reconnect"
    );

    rt.click("toggle");
    rt.frame(0.5);
    rt.update(|s, _| {
        s.shell
            .script
            .call("rejected", [Data::String("Protocol mismatch.".into())])
            .unwrap();
    });
    rt.frame(0.3);
    assert!(rt.find("kernel-error").is_some() && shows(&rt, "Protocol mismatch."));
    assert!(
        rt.find("header-new").is_some(),
        "kernel-error toast must not wipe out the draft header when sidebar is collapsed"
    );
    rt.click("kernel-error-dismiss");
    rt.frame(0.3);
    assert!(rt.find("kernel-error").is_none());

    rt.update(|s, _| {
        s.shell
            .script
            .call(
                "patch",
                [Data::from_json(&json!({
                    "gone-2": {
                        "deleteError": {
                            "title": "Second",
                            "error": "cleanup failed",
                            "branch": "un/second",
                            "folder": "/repo/wt-second"
                        }
                    }
                }))],
            )
            .unwrap();
    });
    rt.frame(0.3);
    assert!(rt.find("delete-error").is_some() && rt.find("delete-error-gone-2").is_some());
    assert!(
        rt.find("delete-open-folder").is_some() && rt.find("delete-open-folder-gone-2").is_some()
    );
    rt.click("delete-open-folder-gone-2");
    rt.frame(0.2);
    let open = rt.take_path_requests();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].path, std::path::Path::new("/repo/wt-second"));
    rt.click("delete-error-dismiss");
    rt.frame(0.3);
    assert!(shows(&rt, "Couldn’t remove worktree un/second."));
}

#[test]
fn cleanup_before_removal_survives_disconnect_and_fullscreen() {
    let (mut rt, _rx) = live_header();
    rt.update(|s,_| {
        s.shell.script.call("patch",[Data::from_json(&json!({"t":{"deleteError":{"title":"Live","error":"cleanup failed","folder":"/repo/wt"}}}))]).unwrap();
    });
    offline(&mut rt);
    sidebar_change(
        &mut rt,
        json!({"kind":"snapshot","rows":[],"projects":[],"olderSettled":[]}),
    );
    rt.frame(0.3);
    assert!(
        rt.find("delete-open-folder").is_some(),
        "lost recovery on reconnect"
    );
    restore_sidebar(&mut rt);
    open_surface(&mut rt, "surface-terminal");
    rt.click("panel-expand");
    rt.frame(0.5);
    assert!(
        rt.find("page").is_none() && rt.find("delete-open-folder").is_some(),
        "hidden recovery in fullscreen"
    );
}

#[test]
fn live_deleted_thread_moves_unsent_text_to_no_project_only_after_confirmation() {
    let (mut rt, rx) = live_header();
    rt.click("composer-t");
    rt.paste("Keep my text");
    rt.frame(0.1);
    sidebar_change(&mut rt, json!({"kind":"row.removed","threadId":"t"}));
    assert!(
        rt.find("composer-t").is_some(),
        "paging must not close the selected thread"
    );
    let check = rx.try_recv().unwrap();
    assert_eq!(
        check["params"],
        json!({"id":"threads.exists","input":{"threadId":"t"}})
    );
    reply(&mut rt, &check, json!({"exists":true}));
    assert!(shows(&rt, "Keep my text") && rt.find("header-t").is_some());
    offline(&mut rt);
    assert!(shows(&rt, "Keep my text"));
    sidebar_change(
        &mut rt,
        json!({"kind":"snapshot","projects":[],"rows":[],"olderSettled":[]}),
    );
    let check = rx
        .try_iter()
        .find(|r| r["params"]["id"] == "threads.exists")
        .unwrap();
    assert_eq!(
        element(&rt, "header-project").text.as_deref(),
        Some("Project"),
        "the project must remain visible until deletion is confirmed"
    );
    reply(&mut rt, &check, json!({"exists":false}));
    assert!(shows(&rt, "Keep my text") && rt.find("composer-new").is_some());
    assert_eq!(
        element(&rt, "header-project").text.as_deref(),
        Some("No project")
    );
    assert!(rt.find("thread-options").is_none() && rt.find("draft-workspace").is_none());
    assert!(rx.try_iter().all(|r| !matches!(
        r["params"]["id"].as_str(),
        Some("threads.send" | "threads.create")
    )));
}

#[test]
fn live_deleted_thread_event_preserves_both_drafts_before_sidebar_update() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    rt.update(|s, _| {
        s.text_fields
            .entry("composer-new".into())
            .or_default()
            .replace_text("Earlier draft")
    });
    rt.click("composer-t");
    rt.paste("Unsent reply");
    rt.frame(0.1);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"event","event":{"type":"thread.deleted","payload":{"id":"t","deletedAt":"2026-12-15T11:30:00Z"}}}),
    );
    assert!(
        rt.find("composer-new").is_some(),
        "confirmed deletion must exit the missing thread"
    );
    assert_eq!(
        element(&rt, "header-project").text.as_deref(),
        Some("No project")
    );
    sidebar_change(&mut rt, json!({"kind":"row.removed","threadId":"t"}));
    rt.update(|s, _| {
        assert_eq!(
            s.text_fields["composer-new"].text,
            "Earlier draft\n\nUnsent reply"
        )
    });
    assert!(rx.try_iter().all(|r| !matches!(
        r["params"]["id"].as_str(),
        Some("threads.send" | "threads.create" | "threads.exists")
    )));
}

#[test]
fn opening_an_unlisted_thread_uses_its_snapshot_without_losing_the_current_draft() {
    let (mut rt, rx) = live_header();
    rt.click("composer-t");
    rt.paste("Keep this draft");
    rt.frame(0.1);
    rt.update(|s, _| {
        s.shell
            .script
            .call("select", [Data::String("older".to_owned())])
            .unwrap()
    });
    rt.frame(0.3);
    let request = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.thread")
        .unwrap();
    let stream = request["id"].as_str().unwrap();
    deliver(
        &mut rt,
        stream,
        json!({"kind":"snapshot","projection":{"thread":{
        "id":"older","projectId":"p","title":"Old review","settledAt":"2026-01-03T20:00:00Z",
        "modelSelection":{"instanceId":"agent","model":"demo"}
    },"runs":[],"visibleTurnItems":[]}}),
    );
    rt.frame(0.3);
    assert_eq!(
        element(&rt, "header-title").text.as_deref(),
        Some("Old review")
    );
    assert_eq!(
        element(&rt, "header-project").text.as_deref(),
        Some("Project")
    );
    assert!(shows(&rt, "Demo model"));
    rt.click("t");
    rt.frame(0.3);
    assert_eq!(
        element(&rt, "composer-t").text.as_deref(),
        Some("Keep this draft")
    );
}
