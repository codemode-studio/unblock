fn inbox_pull_request() -> Value {
    json!({
        "id": "gh:donnes/unblock:pr:48",
        "source": "source-control",
        "account": "github.com/donnes",
        "kind": "pull_request",
        "number": 48,
        "title": "Tighten sidebar spacing",
        "url": "https://github.com/donnes/unblock/pull/48",
        "project": "p",
        "repository": "donnes/unblock",
        "state": "open",
        "reason": "review_requested",
        "updatedAt": "2026-12-15T10:00:00Z",
        "seenAt": null,
        "snoozedUntil": null,
        "doneAt": null,
        "goneAt": null,
        "ref": "unblock#48"
    })
}

#[test]
fn live_inbox_lists_marks_refreshes_and_starts_linked_threads() {
    let (mut rt, rx) = live_header();

    rt.click("Inbox");
    rt.frame(0.2);
    assert!(rt.find("page-inbox").is_some());
    let list = next_page_rpc(&rx, "inbox.list");
    assert_eq!(list["params"]["input"], json!({"limit": 50}));
    no_loading_text(&rt, "inbox initial read");

    let pr_item = inbox_pull_request();
    let linked_item = json!({
        "id": "gh:donnes/unblock:issue:12",
        "source": "source-control",
        "account": "github.com/donnes",
        "kind": "issue",
        "number": 12,
        "title": "Fix reconnect race",
        "url": "https://github.com/donnes/unblock/issues/12",
        "project": "p",
        "repository": "donnes/unblock",
        "state": "open",
        "reason": "assigned",
        "updatedAt": "2026-12-15T09:00:00Z",
        "seenAt": "2026-12-15T09:05:00Z",
        "snoozedUntil": null,
        "doneAt": null,
        "goneAt": null,
        "ref": "unblock#12",
        "threadId": "t-linked"
    });
    reply(
        &mut rt,
        &list,
        json!({
            "items": [pr_item, linked_item],
            "unread": 1,
            "next": null,
            "sources": [{"id": "s1", "source": "source-control", "account": "github.com/donnes", "readAt": "2026-12-15T10:00:00Z", "error": null, "triedAt": "2026-12-15T10:00:00Z"}]
        }),
    );

    assert!(shows(&rt, "Tighten sidebar spacing"));
    assert!(shows(&rt, "Pull request · donnes/unblock #48"));
    assert!(shows(&rt, "donnes/unblock"));
    assert!(shows(&rt, "#48"));
    assert!(shows(&rt, "GitHub · donnes"));
    assert!(shows(&rt, "In a thread"));
    assert!(
        rt.find("inbox-count").is_some(),
        "sidebar should show unread badge"
    );

    let page = rect(&rt, "page-inbox");
    assert_eq!(page, [280., 8., 1152., 884.]);

    let header = rect(&rt, "page-inbox-header");
    assert_eq!(header, [280., 8., 1152., 48.]);

    let title = rect(&rt, "inbox-header-title");
    let filter = rect(&rt, "inbox-filter");
    let active_tab = rect(&rt, "inbox-source-all");
    let status_filter = rect(&rt, "inbox-status-filter");
    let mark_all = rect(&rt, "inbox-mark-all-read");
    assert_eq!(rect(&rt, "inbox-refresh")[3], mark_all[3]);
    assert_eq!(filter[3], 28.);
    assert_eq!(active_tab[3], 24.);
    assert_eq!(status_filter[3], 28.);
    assert!(rt.find("inbox-source-github").is_some());
    assert!(rt.find("inbox-add-source").is_some());
    assert!(
        filter[0] >= title[0] + title[2] + 7. && filter[2] < 400.,
        "segmented source filter must sit beside title with natural width: {filter:?}"
    );
    assert_eq!(mark_all[3], 28.);
    assert!((mark_all[0] + mark_all[2] - (header[0] + header[2] - 12.)).abs() < 1.5);

    let list_pane = rect(&rt, "inbox-list");
    let divider = rect(&rt, "inbox-split-divider");
    let detail_pane = rect(&rt, "inbox-detail");
    assert_eq!(list_pane[2], 440.);
    assert_eq!(divider[0], list_pane[0] + 440.);
    assert_eq!(divider[2], 1.);
    assert_eq!(detail_pane[0], divider[0] + 1.);
    assert_eq!(detail_pane[2], 1152. - 441.);

    let row0 = rect(&rt, "inbox-item-0");
    let unread0 = rect(&rt, "inbox-item-unread-0");
    assert_eq!(row0[0], list_pane[0] + 10.);
    assert_eq!(row0[2], 420.);
    assert_eq!(unread0[2..], [6., 6.]);
    assert!(
        (unread0[0] + unread0[2] - (row0[0] + row0[2] - 12.)).abs() < 1.5,
        "unread dot must sit at the right edge of the inbox item row: row={row0:?} dot={unread0:?}"
    );

    let split_btn = rect(&rt, "inbox-start-split");
    let split_menu_btn = rect(&rt, "inbox-start-thread-menu");
    let snooze_btn = rect(&rt, "inbox-snooze");
    let done_btn = rect(&rt, "inbox-mark-done");
    let more_btn = rect(&rt, "inbox-more");
    assert_eq!(split_btn[3], 28.);
    assert_eq!(split_menu_btn[2..], [22., 28.]);
    assert_eq!(snooze_btn[2..], [28., 28.]);
    assert_eq!(done_btn[2..], [28., 28.]);
    assert_eq!(more_btn[2..], [28., 28.]);
    assert!((done_btn[0] - (snooze_btn[0] + snooze_btn[2]) - 4.).abs() < 1.);
    assert!((more_btn[0] - (done_btn[0] + done_btn[2]) - 4.).abs() < 1.);

    rt.click("toggle");
    rt.frame(1.0);
    let expanded = rect(&rt, "page-inbox");
    let toggle_rect = rect(&rt, "toggle");
    let shifted_title = rect(&rt, "inbox-header-title");
    assert!((expanded[0] - 8.).abs() < 0.5, "expanded={expanded:?}");
    assert!((expanded[2] - 1424.).abs() < 0.5, "expanded={expanded:?}");
    assert!(
        shifted_title[0] >= toggle_rect[0] + toggle_rect[2],
        "inbox header must clear the floating sidebar toggle: toggle={toggle_rect:?} title={shifted_title:?}"
    );
    rt.click("toggle");
    rt.frame(1.0);
    let restored = rect(&rt, "page-inbox");
    assert!((restored[0] - 280.).abs() < 0.5, "restored={restored:?}");
    assert!((restored[2] - 1152.).abs() < 0.5, "restored={restored:?}");

    rt.click("inbox-item-1");
    rt.frame(0.2);
    assert!(shows(&rt, "Issue · donnes/unblock #12"));
    assert!(shows(&rt, "#12"));
    assert!(rt.find("inbox-open-thread").is_some());
    rt.click("inbox-item-0");
    rt.frame(0.2);

    rt.click("inbox-refresh");
    rt.frame(0.2);
    let refresh = next_page_rpc(&rx, "inbox.refresh");
    assert_eq!(refresh["params"]["input"], json!({}));
    reply(&mut rt, &refresh, json!({"read": true, "sources": []}));
    let relist = next_page_rpc(&rx, "inbox.list");
    reply(
        &mut rt,
        &relist,
        json!({"items": [pr_item, linked_item], "unread": 1, "counts": {"active": 2, "snoozed": 0, "done": 1}, "next": null, "sources": []}),
    );

    rt.click("inbox-more");
    rt.frame(0.2);
    assert!(rt.find("inbox-more-menu").is_some());
    rt.click("inbox-mark-seen");
    rt.frame(0.2);
    let seen = next_page_rpc(&rx, "inbox.markSeen");
    assert_eq!(
        seen["params"]["input"],
        json!({"ids": ["gh:donnes/unblock:pr:48"]})
    );
    let mut seen_item = pr_item.clone();
    seen_item["seenAt"] = json!("2026-12-15T10:15:00Z");
    reply(&mut rt, &seen, json!({"items": [seen_item], "missing": []}));
    assert!(
        !element(&rt, "inbox-mark-all-read").focusable,
        "Mark all as read must disable once no unseen items remain"
    );

    rt.click("inbox-snooze");
    rt.frame(0.2);
    let snooze_menu = rect(&rt, "inbox-snooze-menu");
    assert!(snooze_menu[1] >= rect(&rt, "inbox-snooze")[1] + 28.);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(rt.find("inbox-snooze-menu").is_none());

    rt.click("inbox-status-filter");
    rt.frame(0.1);
    rt.click("inbox-filter-done");
    rt.frame(0.2);
    let done_list = next_page_rpc(&rx, "inbox.list");
    assert_eq!(
        done_list["params"]["input"],
        json!({"limit": 50, "done": true})
    );
    let mut done_item = pr_item.clone();
    done_item["doneAt"] = json!("2026-12-15T10:20:00Z");
    reply(
        &mut rt,
        &done_list,
        json!({"items": [done_item], "unread": 0, "counts": {"active": 2, "snoozed": 0, "done": 1}, "next": null, "sources": []}),
    );
    assert!(rt.find("inbox-reopen").is_some());
    assert!(rt.find("inbox-mark-done").is_none());
    rt.click("inbox-reopen");
    rt.frame(0.2);
    let reopen = next_page_rpc(&rx, "inbox.reopen");
    assert_eq!(
        reopen["params"]["input"],
        json!({"ids": ["gh:donnes/unblock:pr:48"]})
    );
    reply(
        &mut rt,
        &reopen,
        json!({"items": [seen_item], "missing": []}),
    );

    rt.click("inbox-status-filter");
    rt.frame(0.1);
    rt.click("inbox-filter-active");
    rt.frame(0.2);
    let active_again = next_page_rpc(&rx, "inbox.list");
    reply(
        &mut rt,
        &active_again,
        json!({"items": [seen_item, linked_item], "unread": 0, "next": null, "sources": []}),
    );

    rt.click("inbox-start-thread-menu");
    rt.frame(0.2);
    let start_menu = rect(&rt, "inbox-start-menu");
    let split_rect = rect(&rt, "inbox-start-split");
    assert_eq!(start_menu[2], 230.);
    assert!(
        start_menu[1] >= split_rect[1] + split_rect[3],
        "start thread menu must anchor below split button: split={split_rect:?} menu={start_menu:?}"
    );
    assert!(rt.find("inbox-menu-start-thread").is_none());
    rt.click("inbox-workspace-worktree");
    rt.frame(0.2);
    rt.click("inbox-start-thread");
    rt.frame(0.2);
    let start = next_page_rpc(&rx, "inbox.startThread");
    assert_eq!(
        start["params"]["input"],
        json!({
            "id": "gh:donnes/unblock:pr:48",
            "project": "p",
            "modelSelection": {"instanceId": "scripted", "model": "scripted-model"},
            "accessMode": "approval-required",
            "workspace": "worktree"
        })
    );
    no_loading_text(&rt, "inbox startThread in flight");

    reply(
        &mut rt,
        &start,
        json!({"threadId": "t-partial", "linkError": "GitHub rate limit"}),
    );
    assert!(
        rt.find("page-inbox").is_some(),
        "linkError should stay open so the user can retry or open the thread"
    );
    assert!(shows(&rt, "GitHub rate limit"));
    assert!(rt.find("inbox-retry-link").is_some());
    assert!(rt.find("inbox-open-linked").is_some());

    rt.click("inbox-retry-link");
    rt.frame(0.2);
    let link = next_page_rpc(&rx, "threads.linkPullRequest");
    assert_eq!(
        link["params"]["input"],
        json!({
            "threadId": "t-partial",
            "pullRequest": "https://github.com/donnes/unblock/pull/48"
        })
    );
    reply(&mut rt, &link, json!({"linked": true}));
    assert!(
        rt.find("page-inbox").is_none(),
        "successful link retry activates the created thread and closes inbox"
    );

    let mut opened_partial = false;
    for frame in rx.try_iter() {
        if frame["method"] == "stream.subscribe"
            && frame["params"]["id"] == "threads.thread"
            && frame["params"]["input"]["threadId"] == "t-partial"
        {
            opened_partial = true;
        }
    }
    assert!(
        opened_partial,
        "inbox startThread must select created thread"
    );
    rt.click("t");
    rt.frame(0.2);
    rx.try_iter().for_each(drop);

    rt.click("Inbox");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "inbox.list");
    reply(
        &mut rt,
        &list,
        json!({"items":[pr_item],"unread":1,"sources":[]}),
    );
    rt.click("inbox-mark-all-read");
    rt.frame(0.2);
    let batch_seen = next_page_rpc(&rx, "inbox.markSeen");
    assert_eq!(
        batch_seen["params"]["input"],
        json!({"ids": ["gh:donnes/unblock:pr:48"]})
    );
    reply(
        &mut rt,
        &batch_seen,
        json!({"items": [seen_item], "missing": []}),
    );

    rt.click("inbox-start-thread");
    rt.frame(0.2);
    let pending = next_page_rpc(&rx, "inbox.startThread");
    rt.click("Inbox");
    rt.frame(0.2);
    assert!(rt.find("page-inbox").is_none());
    reply(
        &mut rt,
        &pending,
        json!({"threadId":"late","linkError":null}),
    );
    assert!(
        !rx.try_iter()
            .any(|f| f["params"]["input"]["threadId"] == "late"),
        "late creation stole the selection"
    );
}

#[test]
fn inbox_starts_with_the_provider_default_before_the_open_threads_model() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let watch = rx
        .try_iter()
        .find(|rpc| rpc["params"]["id"] == "settings.changes")
        .unwrap();
    answer_projects(&mut rt, &rx);
    let model =
        json!({"instanceId":"agent","model":"default","options":[{"id":"effort","value":"high"}]});
    deliver(
        &mut rt,
        watch["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[{"id":"threads.defaultModel","value":model}]}),
    );
    setup_click(&mut rt, "Inbox");
    let list = rx
        .try_iter()
        .find(|rpc| rpc["params"]["id"] == "inbox.list")
        .unwrap();
    reply(
        &mut rt,
        &list,
        json!({"items":[inbox_pull_request()],"sources":[],"unread":1}),
    );
    setup_click(&mut rt, "inbox-start-thread");
    assert_eq!(
        next_page_rpc(&rx, "inbox.startThread")["params"]["input"]["modelSelection"],
        model
    );
}

#[test]
fn adding_an_inbox_source_opens_extensions() {
    let (mut rt, rx) = live_header();
    rt.click("Inbox");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "inbox.list");
    reply(&mut rt, &list, json!({"items": [], "unread": 0}));
    rt.click("inbox-add-source");
    rt.frame(0.3);
    assert!(rt.find("page-extensions-header").is_some());
    assert!(rt.find("page-settings").is_none());
}
