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
            "{key} width should match the other recovery toasts"
        );
        assert_eq!(
            toast.radius, 12.,
            "{key} radius should match the other recovery toasts"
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
    connect(&mut rt, &rx);
    drafts::write_draft(&mut rt, &rx, "Earlier draft");
    rt.click("t");
    rt.frame(0.3);
    let opened = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.thread")
        .unwrap();
    let stream = opened["id"].as_str().unwrap();
    rt.click("composer-t");
    rt.paste("Unsent reply");
    rt.frame(0.1);
    deliver(
        &mut rt,
        stream,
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
    assert_eq!(drafts::composer(&rt), "Unsent reply");
    assert_eq!(drafts::rows(&rt), ["Earlier draft"]);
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

fn right_click(rt: &mut Runtime<Window>, key: &str) {
    let (x, y) = rt
        .find(key)
        .unwrap_or_else(|| panic!("missing element {key:?} to right-click"));
    rt.secondary_down(x, y);
    rt.secondary_up(x, y);
    rt.frame(0.2);
}

#[test]
fn sidebar_thread_hover_quick_actions_snooze_settle_and_unsettle_without_layout_shift() {
    let (mut rt, rx) = live_header();
    sidebar_change(
        &mut rt,
        json!({
            "kind": "snapshot",
            "rows": [
                {
                    "threadId": "t",
                    "projectId": "p",
                    "title": "Active thread with a long title for hover check",
                    "section": "active",
                    "orderKey": "a",
                    "updatedAt": "2026-12-15T10:10:00Z",
                    "providerInstanceId": "scripted"
                },
                {
                    "threadId": "s",
                    "projectId": "p",
                    "title": "Settled thread",
                    "section": "settled",
                    "orderKey": "b",
                    "updatedAt": "2026-12-14T10:10:00Z",
                    "settledAt": "2026-12-14T11:00:00Z",
                    "providerInstanceId": "scripted"
                }
            ],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    );
    rt.frame(0.4);
    let _ = rx.try_iter().count();

    let row_before = rect(&rt, "t");
    let title_before = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref() == Some("Active thread with a long title for hover check"))
        .expect("missing active thread title")
        .rect;
    assert!(
        rt.find("thread-actions-t").is_none(),
        "hover quick actions must stay hidden at rest"
    );

    let (hx, hy) = rt.find("t").unwrap();
    rt.pointer_move(hx, hy);
    rt.frame(0.2);

    let row_after = rect(&rt, "t");
    let title_after = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref() == Some("Active thread with a long title for hover check"))
        .expect("missing active thread title after hover")
        .rect;
    let actions_rect = rect(&rt, "thread-actions-t");
    assert_eq!(
        row_after, row_before,
        "hovering row must not shift row bounds"
    );
    assert_eq!(
        (title_after[0], title_after[1], title_after[3]),
        (title_before[0], title_before[1], title_before[3]),
        "hovering row must not shift title origin or height"
    );
    assert!(
        title_after[0] + title_after[2] <= actions_rect[0] + 0.5,
        "title ({title_after:?}) must truncate before quick actions ({actions_rect:?}) with zero overlap"
    );
    assert!(
        element(&rt, "thread-actions-t").opacity > 0.99,
        "hover quick actions must appear on hover"
    );

    let snooze_el = element(&rt, "thread-snooze-t");
    let settle_el = element(&rt, "thread-settle-t");
    assert_eq!(snooze_el.label.as_deref(), Some("Snooze"));
    assert_eq!(settle_el.label.as_deref(), Some("Settle"));
    assert_eq!(
        settle_el.rect[0],
        snooze_el.rect[0] + snooze_el.rect[2] + 4.
    );

    rt.click("thread-snooze-t");
    rt.frame(0.2);
    assert!(
        rt.find("thread-snooze-menu").is_some(),
        "clicking Snooze quick action must open the Snooze time submenu"
    );
    let snooze_choice = rt
        .elements()
        .into_iter()
        .find_map(|e| e.key.filter(|k| k.starts_with("thread-snooze-time-")))
        .expect("missing snooze time option");
    rt.click(&snooze_choice);
    rt.frame(0.2);
    let snooze_rpc = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.snooze")
        .expect("expected threads.snooze command");
    assert_eq!(snooze_rpc["params"]["input"]["threadId"], "t");
    assert!(snooze_rpc["params"]["input"]["until"].is_string());
    reply(&mut rt, &snooze_rpc, json!({}));

    rt.pointer_move(hx, hy);
    rt.frame(0.2);
    rt.click("thread-settle-t");
    rt.frame(0.2);
    let settle_rpc = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.settle")
        .expect("expected threads.settle command");
    assert_eq!(settle_rpc["params"]["input"], json!({"threadId": "t"}));
    reply(&mut rt, &settle_rpc, json!({}));

    rt.click("settled");
    rt.frame(0.5);
    let (sx, sy) = rt.find("s").unwrap();
    rt.pointer_move(sx, sy);
    rt.frame(0.2);
    assert_eq!(
        element(&rt, "thread-settle-s").label.as_deref(),
        Some("Unsettle")
    );
    rt.click("thread-settle-s");
    rt.frame(0.2);
    let unsettle_rpc = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.unsettle")
        .expect("expected threads.unsettle command for the settled thread");
    assert_eq!(unsettle_rpc["params"]["input"], json!({"threadId": "s"}));
    reply(&mut rt, &unsettle_rpc, json!({}));
}

#[test]
fn a_thread_settling_leaves_the_shelf_collapsed_with_only_the_open_thread_listed() {
    let (mut rt, _rx) = live_header();
    let row = |id: &str, section: &str| {
        json!({
            "threadId": id,
            "projectId": "p",
            "title": format!("Thread {id}"),
            "section": section,
            "working": section == "working",
            "orderKey": id,
            "updatedAt": "2026-12-15T10:10:00Z",
            "providerInstanceId": "scripted"
        })
    };
    sidebar_change(
        &mut rt,
        json!({
            "kind": "snapshot",
            "rows": [row("t", "active"), row("u", "active"), row("w", "working"), row("s", "settled")],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    );
    let top = |rt: &Runtime<Window>, key: &str| rect(rt, key)[1];
    assert!(top(&rt, "u") < top(&rt, "working"));
    assert!(
        top(&rt, "working") - top(&rt, "u") < 60.,
        "Working follows Active instead of sitting at the bottom"
    );
    assert!(rt.find("s").is_none());

    sidebar_change(
        &mut rt,
        json!({"kind": "row.updated", "row": row("t", "settled")}),
    );
    assert!(
        top(&rt, "t") > top(&rt, "settled"),
        "the open thread stays listed under Settled"
    );
    assert!(rt.find("s").is_none(), "Settled opened by itself");

    rt.click("u");
    rt.frame(0.5);
    assert!(rt.find("t").is_none(), "only the open thread stays listed");

    rt.click("settled");
    rt.frame(0.5);
    assert!(rt.find("t").is_some() && rt.find("s").is_some());
}

#[test]
fn sidebar_thread_right_click_opens_exact_header_thread_options_menu() {
    let mut fixture = desktop_runtime();
    fixture.click("thread-003");
    fixture.frame(0.5);
    fixture.click("thread-options");
    fixture.frame(0.3);
    let header_items: Vec<(String, Option<String>)> = fixture
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.role == "menuitem")
        .map(|e| (e.key.unwrap_or_default(), e.label))
        .collect();
    assert!(!header_items.is_empty());
    press(&mut fixture, rune::Key::Escape);
    fixture.frame(0.2);
    assert!(fixture.find("thread-options-menu").is_none());

    right_click(&mut fixture, "thread-003");
    assert!(
        fixture.find("thread-options-menu").is_some(),
        "right-clicking sidebar thread row must open thread-options-menu"
    );
    let context_items: Vec<(String, Option<String>)> = fixture
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.role == "menuitem")
        .map(|e| (e.key.unwrap_or_default(), e.label))
        .collect();
    assert_eq!(
        context_items, header_items,
        "sidebar right-click menu items must exactly match header thread options menu"
    );
    press(&mut fixture, rune::Key::Escape);
    fixture.frame(0.2);
    assert!(fixture.find("thread-options-menu").is_none());

    let (mut rt, rx) = live_header();
    sidebar_change(
        &mut rt,
        json!({
            "kind": "snapshot",
            "rows": [
                {
                    "threadId": "t",
                    "projectId": "p",
                    "title": "Selected thread",
                    "section": "active",
                    "orderKey": "a",
                    "updatedAt": "2026-12-15T10:10:00Z",
                    "providerInstanceId": "scripted"
                },
                {
                    "threadId": "other",
                    "projectId": "p",
                    "title": "Background thread",
                    "section": "active",
                    "orderKey": "b",
                    "branch": "feat/context-menu",
                    "worktreePath": "/repo/.un/worktrees/other",
                    "updatedAt": "2026-12-15T10:00:00Z",
                    "providerInstanceId": "scripted"
                }
            ],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    );
    rt.frame(0.4);
    let _ = rx.try_iter().count();

    right_click(&mut rt, "other");
    assert!(rt.find("thread-options-menu").is_some());
    let (mx, my) = rt.find("options-copy").unwrap();
    rt.pointer_move(mx, my);
    rt.frame(0.2);
    assert!(
        element(&rt, "highlight-other").opacity > 0.99,
        "thread row must keep hover highlight while its context menu is open"
    );
    assert!(
        rt.find("selection-t").is_some(),
        "right-clicking background thread must not change active selection"
    );
    for key in [
        "options-find",
        "options-pin",
        "options-settle",
        "options-snooze",
        "options-unread",
        "options-rename",
        "options-handoff",
        "options-auto-settle",
        "options-copy",
        "options-delete",
    ] {
        assert!(rt.find(key).is_some(), "missing context menu item {key}");
    }

    rt.click("options-copy");
    rt.frame(0.2);
    assert!(rt.find("options-copy-menu").is_some());
    assert!(rt.find("copy-path").is_some());
    assert!(rt.find("copy-branch").is_some());
    assert!(rt.find("copy-thread-id").is_some());
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(rt.find("options-copy-menu").is_none());
    assert!(rt.find("thread-options-menu").is_some());

    rt.click("options-pin");
    rt.frame(0.2);
    let pin_rpc = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.pin")
        .expect("expected threads.pin from sidebar context menu");
    assert_eq!(pin_rpc["params"]["input"], json!({"threadId": "other"}));
    reply(&mut rt, &pin_rpc, json!({}));

    right_click(&mut rt, "other");
    rt.click("options-rename");
    rt.frame(0.2);
    assert_eq!(focused(&rt).as_deref(), Some("rename-other"));
    let line = rect(&rt, "rename-other")[3];
    rt.paste("A long title ".repeat(12));
    rt.frame(0.2);
    assert_eq!(
        rect(&rt, "rename-other")[3],
        line,
        "a long title stays on one line"
    );
    chord(&mut rt, 'a', rune::Mods::default());
    rt.paste("Renamed from menu");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let rename_rpc = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.rename")
        .expect("expected threads.rename from sidebar context menu");
    assert_eq!(
        rename_rpc["params"]["input"],
        json!({"threadId": "other", "title": "Renamed from menu"})
    );
}

#[test]
fn right_clicking_a_thread_before_its_preview_opens_draws_the_menu_at_once() {
    let mut rt = desktop_runtime();
    rt.frame(0.5);
    let (x, y) = rt.find("thread-003").unwrap();
    rt.pointer_move(x, y);
    rt.frame(0.1);
    rt.secondary_down(x, y);
    rt.frame(0.08);
    rt.secondary_up(x, y);
    rt.frame(0.02);
    assert!(rt.find("thread-options-menu").is_some());
}

#[test]
fn deleting_from_the_sidebar_hides_the_row_at_once_and_a_refusal_brings_it_back_with_the_reason() {
    for refused in [true, false] {
        let (mut rt, rx) = live_header();
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p","title":"Other","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        right_click(&mut rt, "other");
        let check = menu_check(&rx, "other");
        reply(&mut rt, &check, json!({"allowed":true}));
        rt.click("options-delete");
        rt.frame(0.3);
        rt.click("delete-confirmed");
        rt.frame(0.5);
        let request = rx
            .try_iter()
            .find(|call| call["params"]["id"] == "threads.delete")
            .unwrap();
        assert!(rt.find("other").is_none() && rt.find("delete-confirm").is_none());
        assert!(rt.find("t").is_some() && rt.find("header-t").is_some());
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p","title":"Other","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:11:00Z"}}),
        );
        assert!(rt.find("other").is_none());
        if refused {
            refuse_shell_command(&mut rt, &request, "Still dirty.");
            rt.frame(0.5);
            assert!(rt.find("other").is_some() && rt.find("thread-options-menu").is_none());
            assert!(rt.find("delete-error").is_some() && shows(&rt, "Still dirty."));
        } else {
            reply(&mut rt, &request, json!({"threadId":"other"}));
            assert!(rt.find("other").is_none());
            sidebar_change(&mut rt, json!({"kind":"row.removed","threadId":"other"}));
            assert!(rt.find("other").is_none() && rt.find("delete-error").is_none());
        }
    }
}

#[test]
fn sidebar_project_card_header_and_rows_have_symmetrical_left_and_right_padding() {
    let (mut rt, rx) = live_header();
    sidebar_change(
        &mut rt,
        json!({
            "kind": "snapshot",
            "rows": [
                {
                    "threadId": "t1",
                    "projectId": "ade",
                    "title": "First ade thread",
                    "section": "active",
                    "orderKey": "a",
                    "updatedAt": "2026-12-15T10:10:00Z",
                    "providerInstanceId": "scripted"
                },
                {
                    "threadId": "t2",
                    "projectId": "ade",
                    "title": "Second ade thread",
                    "section": "active",
                    "orderKey": "b",
                    "updatedAt": "2026-12-15T08:00:00Z",
                    "providerInstanceId": "scripted"
                }
            ],
            "projects": [{"id": "ade", "workspaceRoot": "/repo/ade", "title": "ade"}],
            "olderSettled": []
        }),
    );
    workspace_action(&mut rt, "by-project");
    rt.frame(0.4);
    let list = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "projects.list")
        .unwrap();
    reply(
        &mut rt,
        &list,
        json!({"projects": [{"id": "ade", "title": "ade", "workspaceRoot": "/repo/ade"}]}),
    );
    rt.frame(0.4);
    if rt.find("t1").is_none() {
        rt.click("ade");
        rt.frame(0.4);
    }
    rt.pointer_move(600., 400.);
    rt.frame(0.2);

    let elements = rt.elements();
    let card = elements
        .iter()
        .find(|e| e.radius == 10. && e.path.contains("/sidebar-rows/project-row-ade"))
        .expect("missing open ade project card");
    let card_left = card.rect[0];
    let card_right = card.rect[0] + card.rect[2];

    let header_face = element(&rt, "highlight-ade");
    assert_eq!(
        header_face.rect[0] - card_left,
        card_right - (header_face.rect[0] + header_face.rect[2]),
        "project header highlight face must be inset symmetrically"
    );

    let header_el = element(&rt, "ade");
    let header_prefix = format!("{}/", header_el.path);
    let header_title = elements
        .iter()
        .find(|e| e.path.starts_with(&header_prefix) && e.text.as_deref() == Some("ade"))
        .expect("missing project header title");
    let header_leading_left = elements
        .iter()
        .filter(|e| {
            e.path.starts_with(&header_prefix)
                && e.opacity > 0.01
                && e.rect[2] > 0.
                && e.rect[0] + e.rect[2] <= header_title.rect[0]
        })
        .map(|e| e.rect[0])
        .fold(f32::INFINITY, f32::min);
    let header_trailing_right = elements
        .iter()
        .filter(|e| {
            e.path.starts_with(&header_prefix)
                && e.opacity > 0.01
                && e.rect[2] > 0.
                && e.rect[0] >= header_title.rect[0] + header_title.rect[2]
                && (e.text.is_some() || e.role == "icon" || e.fill.a > 0.)
        })
        .map(|e| e.rect[0] + e.rect[2])
        .fold(f32::NEG_INFINITY, f32::max);
    assert!(
        ((header_leading_left - card_left) - (card_right - header_trailing_right)).abs() < 0.01,
        "project card header left pad ({}) != right pad ({})",
        header_leading_left - card_left,
        card_right - header_trailing_right
    );

    let (ax, ay) = rt.find("ade").unwrap();
    rt.pointer_move(ax, ay);
    rt.frame(0.2);
    let ade_more = element(&rt, "options-ade");
    let ade_more_right_pad = card_right - (ade_more.rect[0] + ade_more.rect[2]);
    assert!(
        (ade_more_right_pad - (header_leading_left - card_left)).abs() < 0.01,
        "hovered project card header button right pad ({ade_more_right_pad}) != left pad ({})",
        header_leading_left - card_left
    );
    rt.pointer_move(600., 400.);
    rt.frame(0.2);

    for tid in ["t1", "t2"] {
        let row_face = element(&rt, &format!("highlight-{tid}"));
        assert_eq!(
            row_face.rect[0] - card_left,
            card_right - (row_face.rect[0] + row_face.rect[2]),
            "thread {tid} highlight face must be inset symmetrically"
        );
        let content = element(&rt, &format!("content-{tid}"));
        let left_pad = content.rect[0] - card_left;
        let right_pad = card_right - (content.rect[0] + content.rect[2]);
        assert!(
            (left_pad - right_pad).abs() < 0.01,
            "thread {tid} left pad ({left_pad}) != right pad ({right_pad})"
        );
        assert!(
            (left_pad - (header_leading_left - card_left)).abs() < 0.01,
            "thread {tid} left pad ({left_pad}) must match header left pad ({})",
            header_leading_left - card_left
        );
    }

    let (x, y) = rt.find("t1").unwrap();
    rt.pointer_move(x, y);
    rt.frame(0.2);
    let actions = element(&rt, "thread-actions-t1");
    let actions_right_pad = card_right - (actions.rect[0] + actions.rect[2]);
    let content_left_pad = element(&rt, "content-t1").rect[0] - card_left;
    assert!(
        (actions_right_pad - content_left_pad).abs() < 0.01,
        "hovered quick actions right pad ({actions_right_pad}) != row left pad ({content_left_pad})"
    );
}

#[test]
fn a_selected_bot_row_draws_its_whole_outline() {
    let (mut rt, _rx) = live_header();
    list_bots(
        &mut rt,
        BOTS_STREAM,
        json!([
            {"id": "b1", "name": "Chief of Staff", "avatar": {"color": "blue"}, "accessMode": "full-access"},
            {"id": "b2", "name": "Shipwright", "avatar": {"color": "green"}, "accessMode": "full-access"}
        ]),
    );
    rt.frame(0.5);

    let mut bottom_edge = |id: &str| {
        rt.click(id);
        rt.pointer_move(1., 1.);
        rt.frame(0.5);
        let list = rect(&rt, "sidebar-rows-viewport");
        let row = rect(&rt, &format!("selection-{id}"));
        let (w, _, pixels) = rt
            .capture_subtree_pixels("sidebar-rows-viewport")
            .unwrap()
            .to_rgba()
            .unwrap();
        let scale = w as f32 / list[2];
        let x = ((row[0] + row[2] / 2. - list[0]) * scale) as usize;
        let bottom = ((row[1] + row[3] - list[1]) * scale).round() as usize;
        (bottom - 1..=bottom)
            .map(|y| {
                let at = (y * w as usize + x) * 4;
                [pixels[at], pixels[at + 1], pixels[at + 2]]
            })
            .collect::<Vec<_>>()
    };
    let thread = bottom_edge("t");
    assert_ne!(thread[0], thread[1]);
    assert_eq!(bottom_edge("b1"), thread, "a bot above another");
    assert_eq!(bottom_edge("b2"), thread, "the last bot");
}

#[test]
fn sidebar_bots_and_settled_collapse_and_expand_smoothly_without_jumping() {
    let (mut rt, rx) = live_header();
    list_bots(
        &mut rt,
        BOTS_STREAM,
        json!([
            {"id": "b1", "name": "Chief of Staff", "avatar": {"color": "blue"}},
            {"id": "b2", "name": "Shipwright", "avatar": {"color": "green"}},
            {"id": "b3", "name": "Courier", "avatar": {"color": "purple"}}
        ]),
    );
    sidebar_change(
        &mut rt,
        json!({
            "kind": "snapshot",
            "rows": [
                {
                    "threadId": "t1",
                    "projectId": "p",
                    "title": "Active 1",
                    "section": "active",
                    "orderKey": "a",
                    "updatedAt": "2026-12-15T10:10:00Z",
                    "providerInstanceId": "scripted"
                },
                {
                    "threadId": "t2",
                    "projectId": "p",
                    "title": "Active 2",
                    "section": "active",
                    "orderKey": "b",
                    "updatedAt": "2026-12-15T10:05:00Z",
                    "providerInstanceId": "scripted"
                },
                {
                    "threadId": "s1",
                    "projectId": "p",
                    "title": "Settled 1",
                    "section": "settled",
                    "orderKey": "c",
                    "updatedAt": "2026-12-14T10:00:00Z",
                    "settledAt": "2026-12-14T11:00:00Z",
                    "providerInstanceId": "scripted"
                },
                {
                    "threadId": "s2",
                    "projectId": "p",
                    "title": "Settled 2",
                    "section": "settled",
                    "orderKey": "d",
                    "updatedAt": "2026-12-13T10:00:00Z",
                    "settledAt": "2026-12-13T11:00:00Z",
                    "providerInstanceId": "scripted"
                }
            ],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    );
    rt.frame(0.5);

    let settled_rest_y = rect(&rt, "settled")[1];
    let active_open_y = rect(&rt, "active")[1];
    let list_bottom = rect(&rt, "sidebar-rows")[1] + rect(&rt, "sidebar-rows")[3];
    let view_bottom = rect(&rt, "sidebar-rows-viewport")[1] + rect(&rt, "sidebar-rows-viewport")[3];
    assert!(
        (list_bottom - view_bottom).abs() < 1.0,
        "sidebar-rows bottom ({list_bottom}) must align with viewport bottom ({view_bottom})"
    );

    // Collapse Bots: Active glides smoothly upward while Settled stays anchored at bottom.
    rt.click("Bots");
    let mut mid_active_ys = Vec::new();
    for _ in 0..18 {
        rt.frame(1. / 60.);
        let settled_y = rect(&rt, "settled")[1];
        assert!(
            (settled_y - settled_rest_y).abs() < 1.5,
            "Settled jumped during Bots collapse: expected ~{settled_rest_y}, got {settled_y}"
        );
        mid_active_ys.push(rect(&rt, "active")[1]);
    }
    rt.frame(0.5);
    let active_closed_y = rect(&rt, "active")[1];
    assert!(
        active_closed_y < active_open_y - 30.,
        "collapsing Bots must move Active upward"
    );
    assert!(
        mid_active_ys
            .iter()
            .any(|&y| y > active_closed_y + 5. && y < active_open_y - 5.),
        "Bots collapse must animate smoothly instead of snapping: {mid_active_ys:?}"
    );

    // Expand Bots back: Settled stays anchored with no jump.
    rt.click("Bots");
    for _ in 0..18 {
        rt.frame(1. / 60.);
        let settled_y = rect(&rt, "settled")[1];
        assert!(
            (settled_y - settled_rest_y).abs() < 1.5,
            "Settled jumped during Bots expand: expected ~{settled_rest_y}, got {settled_y}"
        );
    }
    rt.frame(0.5);

    // Collapse and expand Active: Settled stays steady on every frame.
    rt.click("active");
    for _ in 0..18 {
        rt.frame(1. / 60.);
        let settled_y = rect(&rt, "settled")[1];
        assert!(
            (settled_y - settled_rest_y).abs() < 1.5,
            "Settled jumped during Active collapse: expected ~{settled_rest_y}, got {settled_y}"
        );
    }
    rt.frame(0.5);
    rt.click("active");
    for _ in 0..18 {
        rt.frame(1. / 60.);
        let settled_y = rect(&rt, "settled")[1];
        assert!(
            (settled_y - settled_rest_y).abs() < 1.5,
            "Settled jumped during Active expand: expected ~{settled_rest_y}, got {settled_y}"
        );
    }
    rt.frame(0.5);

    // Expand and collapse Settled: moves smoothly (monotonic, no sudden snap/jump).
    rt.click("settled");
    let mut settled_expand_ys = Vec::new();
    for _ in 0..18 {
        rt.frame(1. / 60.);
        settled_expand_ys.push(rect(&rt, "settled")[1]);
    }
    rt.frame(0.5);
    let settled_open_y = rect(&rt, "settled")[1];
    assert!(
        settled_open_y < settled_rest_y - 40.,
        "expanding Settled must lift Settled header above its rows"
    );
    assert!(
        settled_expand_ys
            .iter()
            .any(|&y| y > settled_open_y + 5. && y < settled_rest_y - 5.),
        "Settled expand must glide smoothly: {settled_expand_ys:?}"
    );
    for pair in settled_expand_ys.windows(2) {
        assert!(
            pair[1] <= pair[0] + 0.5,
            "Settled expand must move monotonically upward without bouncing: {settled_expand_ys:?}"
        );
    }

    // Collapse Settled back down: moves smoothly and monotonically back to rest.
    rt.click("settled");
    let mut settled_collapse_ys = Vec::new();
    for _ in 0..18 {
        rt.frame(1. / 60.);
        settled_collapse_ys.push(rect(&rt, "settled")[1]);
    }
    rt.frame(0.5);
    assert!(
        (rect(&rt, "settled")[1] - settled_rest_y).abs() < 1.0,
        "Settled collapse must return to bottom rest position"
    );
    assert!(
        settled_collapse_ys
            .iter()
            .any(|&y| y > settled_open_y + 5. && y < settled_rest_y - 5.),
        "Settled collapse must glide smoothly: {settled_collapse_ys:?}"
    );
    for pair in settled_collapse_ys.windows(2) {
        assert!(
            pair[1] >= pair[0] - 0.5,
            "Settled collapse must move monotonically downward without bouncing: {settled_collapse_ys:?}"
        );
    }

    // Switch to by-project and collapse/expand project card: Settled stays steady.
    workspace_action(&mut rt, "by-project");
    rt.frame(0.4);
    let list = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "projects.list")
        .unwrap();
    reply(
        &mut rt,
        &list,
        json!({"projects": [{"id": "p", "title": "Project", "workspaceRoot": "/repo"}]}),
    );
    rt.frame(0.5);
    if rt.find("t1").is_none() {
        rt.click("p");
        rt.frame(0.5);
    }
    let settled_project_y = rect(&rt, "settled")[1];
    rt.click("p");
    for _ in 0..18 {
        rt.frame(1. / 60.);
        let settled_y = rect(&rt, "settled")[1];
        assert!(
            (settled_y - settled_project_y).abs() < 1.5,
            "Settled jumped during project card collapse: expected ~{settled_project_y}, got {settled_y}"
        );
    }
    rt.frame(0.5);
    rt.click("p");
    for _ in 0..18 {
        rt.frame(1. / 60.);
        let settled_y = rect(&rt, "settled")[1];
        assert!(
            (settled_y - settled_project_y).abs() < 1.5,
            "Settled jumped during project card expand: expected ~{settled_project_y}, got {settled_y}"
        );
    }
}

#[test]
fn sidebar_settled_does_not_jump_when_collapsing_large_active_list() {
    let (mut rt, _rx) = live_header();
    rt.set_viewport((1280., 1400.), 1.);
    let mut rows: Vec<Value> = (0..12)
        .map(|i| {
            json!({
                "threadId": format!("a{i}"),
                "projectId": "p",
                "title": format!("Active thread {i}"),
                "section": "active",
                "orderKey": format!("{i:02}"),
                "updatedAt": "2026-12-15T10:10:00Z",
                "providerInstanceId": "scripted"
            })
        })
        .collect();
    rows.push(json!({
        "threadId": "s1",
        "projectId": "p",
        "title": "Settled 1",
        "section": "settled",
        "orderKey": "z",
        "updatedAt": "2026-12-14T10:00:00Z",
        "settledAt": "2026-12-14T11:00:00Z",
        "providerInstanceId": "scripted"
    }));
    sidebar_change(
        &mut rt,
        json!({
            "kind": "snapshot",
            "rows": rows,
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    );
    rt.frame(0.5);

    let settled_rest_y = rect(&rt, "settled")[1];

    rt.click("active");
    let mut ys = Vec::new();
    for _ in 0..24 {
        rt.frame(1. / 60.);
        ys.push(rect(&rt, "settled")[1]);
    }
    for &y in &ys {
        assert!(
            (y - settled_rest_y).abs() < 1.5,
            "Settled jumped during large Active collapse (rest={settled_rest_y}): {ys:?}"
        );
    }
    rt.frame(0.5);

    rt.click("active");
    let mut expand_ys = Vec::new();
    for _ in 0..24 {
        rt.frame(1. / 60.);
        expand_ys.push(rect(&rt, "settled")[1]);
    }
    for &y in &expand_ys {
        assert!(
            (y - settled_rest_y).abs() < 1.5,
            "Settled jumped during large Active expand (rest={settled_rest_y}): {expand_ys:?}"
        );
    }
}

#[test]
fn persistent_draft_uses_the_known_project_before_listing_finishes() {
    let (mut rt, _) = live_runtime();
    rt.update(|s, _| {
        s.shell
            .script
            .call(
                "restore",
                [Data::from_json(&json!({"selection":"new","project":"p"}))],
            )
            .unwrap()
    });
    restore_sidebar(&mut rt);
    assert_eq!(
        element(&rt, "header-project").text.as_deref(),
        Some("Project")
    );
}

#[test]
fn persistent_inbox_stays_open_when_the_background_thread_has_disappeared() {
    let (mut rt, rx) = live_runtime();
    rt.update(|s, _| {
        s.shell
            .script
            .call(
                "restore",
                [Data::from_json(&json!({"selection":"gone","page":"inbox"}))],
            )
            .unwrap()
    });
    receive(
        &mut rt,
        chunk(
            "1",
            json!({"kind":"snapshot","rows":[],"projects":[],"olderSettled":[]}),
        ),
    );
    rt.frame(0.3);
    assert!(rt.find("page-inbox").is_some());
    let check = rx
        .try_iter()
        .find(|f| f["params"]["id"] == "threads.exists")
        .unwrap();
    reply(&mut rt, &check, json!({"exists":false}));
    rt.frame(0.3);
    assert!(rt.find("page-inbox").is_some());
}

#[test]
fn persistent_launch_preserves_a_draft_and_sidebar_toggled_before_restore() {
    let (mut rt, _) = live_runtime();
    rt.frame(0.2);
    rt.click("new-thread");
    rt.frame(0.2);
    assert!(rt.find("composer-new").is_some());
    rt.click("toggle");
    rt.frame(0.3);
    rt.update(|s, _| {
        s.shell
            .script
            .call(
                "restore",
                [Data::from_json(
                    &json!({"selection":"t","showSidebar":true}),
                )],
            )
            .unwrap()
    });
    receive(
        &mut rt,
        chunk(
            "1",
            json!({"kind":"snapshot","rows":[],"projects":[],"olderSettled":[]}),
        ),
    );
    rt.frame(0.3);
    assert!(
        rt.find("composer-new").is_some(),
        "restore displaced the new draft"
    );
    assert!(
        rt.find("new-thread").is_none(),
        "restore reopened the sidebar"
    );
}

#[test]
fn persistent_group_draft_restores_only_in_its_project() {
    for (project, expected) in [("p", json!("review")), ("elsewhere", Value::Null)] {
        let (mut rt, _rx) = live_runtime();
        rt.update(|s, _| {
            s.shell
                .script
                .call(
                    "restore",
                    [Data::from_json(&json!({
                        "selection":"new","project":project,"group":"review","draftDetached":true
                    }))],
                )
                .unwrap()
        });
        receive(
            &mut rt,
            chunk(
                "1",
                json!({
                    "kind":"snapshot", "rows":[{
                        "threadId":"t","projectId":"p","title":"Review","section":"active",
                        "orderKey":"a","updatedAt":"2026-12-15T10:10:00Z",
                        "group":{"id":"review","name":"Reviews"},
                        "providerInstanceId":"scripted","modelSelection":{"instanceId":"scripted","model":"scripted-model"}
                    }],"projects":[{"id":"p","workspaceRoot":"/repo","title":"Project"}],"olderSettled":[]
                }),
            ),
        );
        rt.frame(0.2);
        rt.update(|s, _| {
            let Some(Ok(Data::String(session))) = s.shell.eval("session", &[]) else {
                panic!("missing session")
            };
            let saved: Value = serde_json::from_str(&session).unwrap();
            assert_eq!(saved["group"], expected);
            assert_eq!(saved["draftDetached"] == true, project == "p");
        });
    }
}

#[test]
fn opening_a_group_menu_keeps_the_hovered_title_width() {
    let (mut rt, _rx) = live_header();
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
                "group": {"id": "g", "name": "Automate Real Estate SPE Management"}
            }
        }),
    );
    let title = |rt: &Runtime<Window>| {
        rt.elements()
            .into_iter()
            .find(|e| {
                !e.exiting && e.text.as_deref() == Some("Automate Real Estate SPE Management")
            })
            .expect("group title")
            .rect[2]
    };
    let [x, y, w, h] = rect(&rt, "active-group-g");
    rt.pointer_move(x + w / 2., y + h / 2.);
    rt.frame(0.3);
    let hovered = title(&rt);
    rt.click("options-active-group-g");
    rt.frame(0.3);
    assert!(rt.find("group-options-menu").is_some());
    assert_eq!(
        title(&rt),
        hovered,
        "the title widened when its menu opened"
    );
}

#[test]
fn native_notifications_gate_on_focus_post_dismiss_and_select_thread_on_click() {
    let sink = Rc::new(crate::notifications::RecordingSink::default());
    let (mut rt, rx) = live_runtime();
    rt.state.notifications = sink.clone();

    let sidebar = chunk(
        "1",
        json!({
            "kind": "snapshot",
            "rows": [
                {
                    "threadId": "t", "projectId": "p", "title": "First thread",
                    "section": "active", "orderKey": "a", "updatedAt": "2026-12-15T10:10:00Z",
                    "providerInstanceId": "scripted", "modelSelection": {"instanceId": "scripted", "model": "scripted-model"}
                },
                {
                    "threadId": "t2", "projectId": "p", "title": "Second thread",
                    "section": "active", "orderKey": "b", "updatedAt": "2026-12-15T10:10:01Z",
                    "providerInstanceId": "scripted", "modelSelection": {"instanceId": "scripted", "model": "scripted-model"}
                }
            ],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    );
    rt.update(|s, _| s.thread_frame(sidebar).unwrap());
    rt.frame(0.1);

    let preferences = rx
        .try_iter()
        .find(|f| f["method"] == "stream.subscribe" && f["params"]["id"] == "settings.changes")
        .expect("subscribe settings.changes");
    deliver(
        &mut rt,
        preferences["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[]}),
    );
    let ext_watch = rx
        .try_iter()
        .find(|f| f["method"] == "extension.watch")
        .expect("subscribe extension.watch");
    receive(
        &mut rt,
        Data::from_json(&json!({"id":ext_watch["id"],"chunk":true,"result":[
            {"_tag":"Snapshot","extensions":[{"id":"threads","state":"active"}]}
        ]})),
    );
    rt.frame(0.1);

    let notify_stream = rx
        .try_iter()
        .find(|f| f["method"] == "stream.subscribe" && f["params"]["id"] == "threads.notifications")
        .expect("shell must subscribe to threads.notifications once threads is active")["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // While focused, onlyWhenUnfocused notifications are suppressed.
    rt.window_focus(true);
    rt.frame(0.1);
    deliver(
        &mut rt,
        &notify_stream,
        json!({
            "kind":"notify","id":"approval:t2","category":"approval","threadId":"t2",
            "title":"Second thread","body":"Waiting for your approval",
            "urgency":"time-sensitive","sound":true,"onlyWhenUnfocused":true
        }),
    );
    rt.frame(0.1);
    assert!(
        sink.posted.borrow().is_empty(),
        "focused window must suppress onlyWhenUnfocused alerts"
    );

    // Unfocusing allows notifications through to the OS sink.
    rt.window_focus(false);
    rt.frame(0.1);
    deliver(
        &mut rt,
        &notify_stream,
        json!({
            "kind":"notify","id":"approval:t2","category":"approval","threadId":"t2",
            "title":"Second thread","body":"Waiting for your approval",
            "urgency":"time-sensitive","sound":true,"tone":"rise","onlyWhenUnfocused":true
        }),
    );
    rt.frame(0.1);
    assert_eq!(sink.posted.borrow().len(), 1);
    assert_eq!(sink.posted.borrow()[0].id, "approval:t2");
    assert_eq!(sink.posted.borrow()[0].thread_id, "t2");
    assert!(sink.posted.borrow()[0].time_sensitive);
    assert_eq!(sink.posted.borrow()[0].sound.as_deref(), Some("rise"));

    // Dismiss removes the notification from the OS sink.
    deliver(
        &mut rt,
        &notify_stream,
        json!({"kind":"dismiss","id":"approval:t2","threadId":"t2"}),
    );
    rt.frame(0.1);
    assert_eq!(sink.dismissed.borrow().as_slice(), &["approval:t2"]);

    // Regaining window focus immediately drains dismissGroup for the active thread on that frame.
    sink.dismissed_groups.borrow_mut().clear();
    rt.window_focus(true);
    rt.frame(0.1);
    assert_eq!(
        sink.dismissed_groups.borrow().as_slice(),
        &["t"],
        "regaining focus must immediately drain dismissGroup for the active thread"
    );

    // Clicking a notification focuses the window, selects its thread, and drains dismissGroup.
    sink.dismissed_groups.borrow_mut().clear();
    sink.push_click("t2");
    rt.frame(0.1);
    let subscribed_t2 = rx
        .try_iter()
        .any(|f| f["method"] == "stream.subscribe" && f["params"]["input"]["threadId"] == "t2");
    assert!(
        subscribed_t2,
        "clicking a native notification must select its thread"
    );
    assert_eq!(
        sink.dismissed_groups.borrow().as_slice(),
        &["t2"],
        "clicking a notification while focused must immediately dismiss that thread's group"
    );
}

#[test]
fn sidebar_bot_avatar_does_not_jump_when_navigating_between_pages() {
    let (mut rt, _rx) = live_header();
    list_bots(
        &mut rt,
        BOTS_STREAM,
        json!([
            {"id": "b1", "name": "Sentinel", "accessMode": "auto", "avatar": {"color": "green"}}
        ]),
    );
    rt.frame(0.5);

    let avatar_x = |rt: &Runtime<Window>| -> f32 {
        let row = rect(rt, "b1");
        rt.elements()
            .into_iter()
            .find(|e| {
                !e.exiting
                    && e.text.as_deref() == Some("S")
                    && e.rect[1] >= row[1] - 4.
                    && e.rect[1] + e.rect[3] <= row[1] + row[3] + 4.
            })
            .expect("Missing bot avatar letter inside b1 row")
            .rect[0]
    };

    let rest_x = avatar_x(&rt);

    for target in ["b1", "Inbox", "b1", "Automations", "b1", "Inbox"] {
        rt.click(target);
        for step in 0..18 {
            rt.frame(1. / 60.);
            let x = avatar_x(&rt);
            assert!(
                (x - rest_x).abs() < 1.0,
                "Bot avatar jumped on step {step} after clicking {target}: expected ~{rest_x}, got {x}"
            );
        }
        rt.frame(0.5);
    }
}

#[test]
fn sidebar_group_options_dismiss_does_not_flash_rest_metadata() {
    let (mut rt, _rx) = live_header();
    sidebar_change(
        &mut rt,
        json!({
            "kind": "snapshot",
            "rows": [
                {
                    "threadId": "t1",
                    "projectId": "p",
                    "title": "Thread in group",
                    "section": "active",
                    "orderKey": "a",
                    "updatedAt": "2026-12-15T10:10:00Z",
                    "group": {"id": "g1", "name": "Automate Real Estate"},
                    "providerInstanceId": "scripted"
                }
            ],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    );
    rt.frame(0.5);

    let group_key = "active-group-g1";
    let btn_key = format!("options-{group_key}");
    let [gx, gy, gw, gh] = rect(&rt, group_key);
    rt.pointer_move(gx + gw * 0.5, gy + gh * 0.5);
    rt.frame(0.2);

    // Click the ... button to open the group options menu.
    let [bx, by, bw, bh] = rect(&rt, &btn_key);
    rt.pointer_move(bx + bw * 0.5, by + bh * 0.5);
    rt.frame(0.1);
    rt.click(&btn_key);
    rt.frame(0.2);
    assert!(
        rt.find("group-options-menu").is_some(),
        "clicking ... must open group options menu"
    );

    // Click the ... button again while hovering it: menu closes without flashing the hidden age/count text.
    rt.pointer_down(bx + bw * 0.5, by + bh * 0.5);
    rt.pointer_up(bx + bw * 0.5, by + bh * 0.5);
    let mut trace = Vec::new();
    for step in 0..10 {
        rt.frame(1. / 60.);
        let [rx, ry, rw, rh] = rect(&rt, group_key);
        let one_op = rt
            .elements()
            .into_iter()
            .find(|e| {
                !e.exiting
                    && e.text.as_deref() == Some("1")
                    && e.rect[0] >= rx
                    && e.rect[0] + e.rect[2] <= rx + rw
                    && e.rect[1] >= ry - 2.
                    && e.rect[1] + e.rect[3] <= ry + rh + 2.
            })
            .map(|e| e.opacity);
        let btn_op = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some(btn_key.as_str()))
            .map(|e| e.opacity);
        trace.push((step, one_op, btn_op));
    }
    assert!(
        trace
            .iter()
            .all(|(_, one, btn)| one.unwrap_or(0.) <= 0.05 && btn.unwrap_or(0.) >= 0.95),
        "Group metadata flashed or ... button dipped after dismissing ... menu: {trace:?}"
    );

    // Reopen and dismiss by clicking outside the row: metadata restores cleanly and ... hides.
    rt.click(&btn_key);
    rt.frame(0.2);
    assert!(rt.find("group-options-menu").is_some());
    rt.pointer_move(gx + gw + 120., gy + gh + 120.);
    rt.pointer_down(gx + gw + 120., gy + gh + 120.);
    rt.pointer_up(gx + gw + 120., gy + gh + 120.);
    rt.frame(1. / 60.);
    rt.frame(1. / 60.);
    rt.frame(0.2);
    assert!(rt.find("group-options-menu").is_none());
    let [rx, ry, rw, rh] = rect(&rt, group_key);
    let restored_one = rt
        .elements()
        .into_iter()
        .find(|e| {
            !e.exiting
                && e.text.as_deref() == Some("1")
                && e.rect[0] >= rx
                && e.rect[0] + e.rect[2] <= rx + rw
                && e.rect[1] >= ry - 2.
                && e.rect[1] + e.rect[3] <= ry + rh + 2.
        })
        .map(|e| e.opacity);
    assert_eq!(
        restored_one,
        Some(1.0),
        "Dismissing outside the row must restore the group count metadata"
    );
}

#[test]
fn tooltips_use_shadcn_look_auto_flip_and_cover_composer_and_header_buttons() {
    let (mut rt, _rx) = live_header();
    let palette = crate::theme::Theme::fixture().palette();
    let look = crate::theme::help_look(&palette);
    assert_eq!(look.fill, palette["surface-inverse"]);
    assert_eq!(look.ink, palette["text-on-inverse"]);
    assert_eq!(look.radius, palette.radius.md);
    assert_eq!(look.side, rune::Side::Top);
    assert!(look.arrow > 0.);
    assert!(look.skip > 0.);

    // Composer icon-only buttons show their tooltip above the trigger (shadcn default Side::Top).
    let [ax, ay, aw, ah] = rect(&rt, "access");
    rt.pointer_move(ax + aw / 2., ay + ah / 2.);
    rt.frame(0.);
    rt.frame(0.4);
    let (access_text, access_tip) = rt
        .help_tooltip()
        .expect("composer access button must show tooltip");
    assert!(access_text.starts_with("Access: "), "got {access_text}");
    assert!(
        access_tip[1] + access_tip[3] <= ay,
        "composer tooltip should open above the trigger ({access_tip:?} vs y={ay})"
    );

    // Moving to Send within skip_delay shows its tooltip immediately.
    let [sx, sy, sw, sh] = rect(&rt, "send");
    rt.pointer_move(sx + sw / 2., sy + sh / 2.);
    rt.frame(0.05);
    let (send_text, send_tip) = rt
        .help_tooltip()
        .expect("composer send button must show tooltip");
    assert_eq!(send_text, "Send");
    assert!(
        send_tip[1] + send_tip[3] <= sy,
        "send tooltip should open above the trigger ({send_tip:?} vs y={sy})"
    );

    // Titlebar buttons near the top edge auto-flip below the trigger instead of clipping off-screen.
    let [nx, ny, nw, nh] = rect(&rt, "new-thread");
    rt.pointer_move(nx + nw / 2., ny + nh / 2.);
    rt.frame(0.05);
    let (new_text, new_tip) = rt
        .help_tooltip()
        .expect("titlebar new-thread button must show tooltip");
    assert_eq!(new_text, "New thread");
    assert!(
        new_tip[1] >= ny + nh,
        "titlebar tooltip near top edge must auto-flip below ({new_tip:?} vs bottom={})",
        ny + nh
    );
}

#[test]
fn sidebar_hover_brightens_text_and_icons_and_shows_navigation_shortcuts_only() {
    let mut rt = desktop_runtime();
    let palette = crate::theme::Theme::fixture().palette();
    let strong = palette["text-strong"];
    let weak = palette["text-weak"];
    let icon_base = palette["icon-base"];
    let child_color = |rt: &Runtime<Window>, parent: &str, role: &str| {
        let needle = format!("/{parent}/");
        rt.elements()
            .into_iter()
            .find(|e| e.path.contains(&needle) && e.role == role && e.text_color.is_some())
            .and_then(|e| e.text_color)
    };

    // At rest: muted text & icons, Inbox count visible, shortcut keycaps hidden.
    assert_eq!(child_color(&rt, "Inbox", "text"), Some(weak));
    assert_eq!(child_color(&rt, "Inbox", "icon"), Some(icon_base));
    assert!(element(&rt, "inbox-count").opacity > 0.99);
    assert!(element(&rt, "nav-shortcut-inbox").opacity < 0.01);
    assert!(element(&rt, "nav-shortcut-automations").opacity < 0.01);

    // Hovering Inbox brightens icon + text, hides unread count, and shows its shortcut.
    let [ix, iy, iw, ih] = rect(&rt, "Inbox");
    rt.pointer_move(ix + iw * 0.5, iy + ih * 0.5);
    rt.frame(0.2);
    assert_eq!(child_color(&rt, "Inbox", "text"), Some(strong));
    assert_eq!(child_color(&rt, "Inbox", "icon"), Some(strong));
    assert!(element(&rt, "inbox-count").opacity < 0.01);
    assert!(element(&rt, "nav-shortcut-inbox").opacity > 0.99);

    // Hovering Automations brightens icon + text and reveals its shortcut; Inbox resets.
    let [mx, my, mw, mh] = rect(&rt, "Automations");
    rt.pointer_move(mx + mw * 0.5, my + mh * 0.5);
    rt.frame(0.2);
    assert_eq!(child_color(&rt, "Automations", "text"), Some(strong));
    assert_eq!(child_color(&rt, "Automations", "icon"), Some(strong));
    assert!(element(&rt, "nav-shortcut-automations").opacity > 0.99);
    assert!(element(&rt, "inbox-count").opacity > 0.99);
    assert!(element(&rt, "nav-shortcut-inbox").opacity < 0.01);

    // Hovering a thread row brightens its title without showing shortcut keycaps.
    let [tx, ty, tw, th] = rect(&rt, "thread-003");
    rt.pointer_move(tx + tw * 0.5, ty + th * 0.5);
    rt.frame(0.2);
    assert_eq!(child_color(&rt, "thread-003", "text"), Some(strong));
    assert!(
        rt.elements()
            .into_iter()
            .all(|e| !e.path.contains("/thread-003/") || !e.path.contains("nav-shortcut-")),
        "thread rows must not show shortcut keycaps"
    );
    assert!(
        rt.elements()
            .into_iter()
            .all(|e| !e.path.contains("/footer/") || !e.path.contains("nav-shortcut-")),
        "sidebar footer must not show shortcut keycaps"
    );

    // Pressing the Inbox shortcut opens Inbox.
    chord(&mut rt, 'i', rune::Mods::default());
    rt.frame(0.2);
    assert!(rt.find("selection-Inbox").is_some());
}

fn list_threads(rt: &mut Runtime<Window>, rx: &Receiver<Value>, rows: Value) {
    sidebar_change(
        rt,
        json!({
            "kind": "snapshot", "rows": rows, "olderSettled": [],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}]
        }),
    );
    rt.frame(0.4);
    let _ = rx.try_iter().count();
}

/// The icons a row shows, one more when it is the one marked.
pub(super) fn icons_in(rt: &Runtime<Window>, key: &str) -> usize {
    let within = format!("{}/", element(rt, key).path);
    rt.elements()
        .iter()
        .filter(|e| !e.exiting && e.role == "icon" && e.path.starts_with(&within))
        .count()
}

fn thread_row(id: &str, fields: Value) -> Value {
    let mut row = json!({
        "threadId": id, "projectId": "p", "title": format!("Thread {id}"),
        "section": "active", "orderKey": id, "updatedAt": "2026-12-15T10:10:00Z"
    });
    for (key, value) in fields.as_object().unwrap() {
        row[key] = value.clone();
    }
    row
}

fn choose(rt: &mut Runtime<Window>, submenu: &str, key: &str) {
    rt.click(submenu);
    rt.frame(0.3);
    rt.click(key);
    rt.frame(0.3);
}

#[test]
fn thread_details_switch_the_checkout_to_another_branch_or_a_new_one() {
    let (mut rt, rx) = live_header();
    let refs = json!({"isRepo":true,"hasPrimaryRemote":true,"nextCursor":null,"totalCount":2,"refs":[
        {"name":"main","current":true,"isDefault":true,"worktreePath":"/repo"},
        {"name":"offline-queue","current":false,"isDefault":false,"worktreePath":null}
    ]});
    let branches = |rt: &mut Runtime<Window>| {
        open_details(rt);
        let git = checkout_read(&rx, "/repo");
        reply(rt, &git, json!({"isRepo":true,"refName":"main"}));
        rt.click("details-branch");
        rt.frame(0.3);
        let asked = super::panel::next_call(&rx, "git.refs");
        assert_eq!(
            asked["params"]["input"],
            json!({"folder":"/repo","limit":50})
        );
        reply(rt, &asked, refs.clone());
    };

    branches(&mut rt);
    rt.click("branch-offline-queue");
    rt.frame(0.3);
    let switch = super::panel::next_call(&rx, "git.switch");
    assert_eq!(
        switch["params"]["input"],
        json!({"folder":"/repo","name":"offline-queue"})
    );
    let busy = "Another thread is running in this checkout.";
    refuse_shell_command(&mut rt, &switch, busy);
    assert_local_feedback(&rt, "header-t", busy);

    branches(&mut rt);
    super::terminal::types(&mut rt, "retry");
    rt.frame(0.1);
    let late: Vec<_> = rx.try_iter().collect();
    assert_eq!(
        late.last().unwrap()["params"]["input"],
        json!({"folder":"/repo","limit":50,"query":"retry"})
    );
    for found in &late {
        assert!(rt.find("branch-create").is_none(), "it may exist already");
        reply(&mut rt, found, json!({"isRepo":true,"refs":[]}));
    }
    rt.click("branch-create");
    rt.frame(0.3);
    let create = super::panel::next_call(&rx, "git.createBranch");
    assert_eq!(
        create["params"]["input"],
        json!({"folder":"/repo","name":"retry","switch":true})
    );
    reply(&mut rt, &create, json!({"refName":"retry"}));
    let again = checkout_read(&rx, "/repo");
    reply(&mut rt, &again, json!({"isRepo":true,"refName":"retry"}));
    open_details(&mut rt);
    assert!(shows(&rt, "retry"));
}

#[test]
fn another_branch_rereads_the_open_file_and_the_open_changes() {
    let (mut rt, rx) = live_header();
    let calls_after_switch = |rt: &mut Runtime<Window>, name: &str| {
        rx.try_iter().count();
        open_details(rt);
        reply(
            rt,
            &checkout_read(&rx, "/repo"),
            json!({"isRepo":true,"refName":"main"}),
        );
        rt.click("details-branch");
        rt.frame(0.3);
        reply(
            rt,
            &super::panel::next_call(&rx, "git.refs"),
            json!({"isRepo":true,"nextCursor":null,"totalCount":1,"refs":[
                {"name":name,"current":false,"isDefault":false,"worktreePath":null}]}),
        );
        rt.click(&format!("branch-{name}"));
        rt.frame(0.3);
        let switched = super::panel::next_call(&rx, "git.switch");
        reply(rt, &switched, json!({"refName":name}));
        rt.frame(0.3);
        let calls: Vec<_> = rx.try_iter().collect();
        for call in calls
            .iter()
            .filter(|call| call["params"]["id"] == "git.refresh")
        {
            reply(rt, call, json!({"isRepo":true,"refName":name}));
        }
        calls
    };
    let open_panel = |rt: &mut Runtime<Window>, panel: Value| {
        rt.update(|state, _| {
            let opened = Data::from_json(&json!({"t":{"openPanel":panel}}));
            state.shell.script.call("patch", [opened]).unwrap();
        });
        rt.frame(0.5);
    };
    let asks = |calls: &[Value], id: &str| calls.iter().any(|call| call["params"]["id"] == id);

    open_panel(&mut rt, json!({"kind":"code","path":"src/queue.ts"}));
    let read = super::panel::next_call(&rx, "projects.readFile");
    reply(
        &mut rt,
        &read,
        json!({"relativePath":"src/queue.ts","byteLength":3,"binary":false,"truncated":false,"contents":"old"}),
    );
    let calls = calls_after_switch(&mut rt, "offline-queue");
    assert!(
        asks(&calls, "projects.readFile"),
        "the file is the old branch's"
    );

    open_panel(&mut rt, json!("diff"));
    let read = super::panel::next_call(&rx, "git.diff");
    reply(&mut rt, &read, json!({"sources":[],"truncated":false}));
    let calls = calls_after_switch(&mut rt, "retry");
    assert!(asks(&calls, "git.diff"), "the changes are the old branch's");
}

#[test]
fn a_thread_moves_between_groups_of_its_machine_and_names_the_one_it_starts() {
    let (mut rt, rx) = live_header();
    let sync = json!({"id":"g","name":"Sync"});
    list_threads(
        &mut rt,
        &rx,
        json!([
            thread_row("t", json!({})),
            thread_row("other", json!({"group": sync})),
        ]),
    );
    header_action(&mut rt, "options-group");
    assert_eq!(
        (icons_in(&rt, "group-none"), icons_in(&rt, "group-g")),
        (1, 1)
    );
    rt.click("group-g");
    rt.frame(0.3);
    let joined = super::panel::next_call(&rx, "threads.group");
    assert_eq!(
        joined["params"]["input"],
        json!({"threadId":"t","group":{"id":"g"}})
    );
    reply(&mut rt, &joined, json!({"group": sync}));

    right_click(&mut rt, "t");
    choose(&mut rt, "options-group", "group-new");
    let started = super::panel::next_call(&rx, "threads.group");
    assert_eq!(
        started["params"]["input"],
        json!({"threadId":"t","group":{"name":"New group"}})
    );
    let group = json!({"id":"n","name":"New group"});
    reply(&mut rt, &started, json!({"group": group}));
    assert!(rt.find("group-editor").is_none());
    sidebar_change(
        &mut rt,
        json!({"kind":"row.updated","row":thread_row("t", json!({"group": group}))}),
    );
    assert!(rt.find("group-editor").is_some(), "the name is not asked");
    super::terminal::types(&mut rt, "Queue");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.3);
    let named = super::panel::next_call(&rx, "threads.editGroup");
    assert_eq!(
        named["params"]["input"],
        json!({"groupId":"n","name":"Queue"})
    );

    click_words(&mut rt, "Sync");
    rt.frame(0.5);
    right_click(&mut rt, "other");
    choose(&mut rt, "options-group", "group-none");
    let left = super::panel::next_call(&rx, "threads.group");
    assert_eq!(
        left["params"]["input"],
        json!({"threadId":"other","group":null})
    );
    refuse_shell_command(&mut rt, &left, "This thread moved to studio.");
    assert!(shows(&rt, "This thread moved to studio."));
    assert!(shows(&rt, "“Thread other”"));
}

#[test]
fn a_title_that_could_not_be_written_again_says_why() {
    let (mut rt, rx) = live_header();
    let failure =
        |request: &str, reason: &str| json!({"titleFailure":{"requestId":request,"reason":reason}});
    list_threads(
        &mut rt,
        &rx,
        json!([
            thread_row("t", json!({})),
            thread_row("other", failure("command:1", "An old failure")),
        ]),
    );
    right_click(&mut rt, "other");
    rt.click("options-regenerate");
    rt.frame(0.3);
    let asked = super::panel::next_call(&rx, "threads.rename");
    assert_eq!(
        asked["params"]["input"],
        json!({"threadId":"other","regenerate":true})
    );
    reply(&mut rt, &asked, json!({"sequence":4}));
    assert!(!shows(&rt, "An old failure"));
    let row = thread_row("other", failure("command:2", "Usage limit reached"));
    sidebar_change(&mut rt, json!({"kind":"row.updated","row":row}));
    assert!(shows(&rt, "Usage limit reached") && shows(&rt, "“Thread other”"));
}
