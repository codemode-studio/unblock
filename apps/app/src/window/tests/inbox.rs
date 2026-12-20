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

fn inbox_choices(sorts: &[(&str, &str)], filters: Value) -> Value {
    let mut all = vec![json!({"id": "status", "title": "Status", "icon": "inbox", "default": "active", "values": [
        {"value": "active", "title": "Active"},
        {"value": "snoozed", "title": "Snoozed"},
        {"value": "done", "title": "Done"}
    ]})];
    all.push(json!({"id": "kind", "title": "Type", "icon": "pull-request", "values": [
        {"value": "pull_request", "title": "Pull request"},
        {"value": "issue", "title": "Issue"}
    ]}));
    all.extend(filters.as_array().cloned().unwrap_or_default());
    let mut listed = vec![
        json!({"id": "updated", "title": "Recently updated", "icon": "clock"}),
        json!({"id": "oldest", "title": "Least recently updated", "icon": "clock"}),
    ];
    listed.extend(
        sorts
            .iter()
            .map(|(id, title)| json!({"id": id, "title": title})),
    );
    json!({"sorts": listed, "filters": all})
}

fn inbox_session(rt: &mut Runtime<Window>) -> Value {
    let mut saved = Value::Null;
    rt.update(|s, _| {
        let Some(Ok(Data::String(session))) = s.shell.eval("session", &[]) else {
            panic!("missing session")
        };
        saved = serde_json::from_str(&session).unwrap();
    });
    saved
}

fn open_inbox(rt: &mut Runtime<Window>, rx: &Receiver<Value>, items: Value) -> Value {
    rt.click("Inbox");
    rt.frame(0.2);
    let filters = next_page_rpc(rx, "inbox.filters");
    assert_eq!(filters["params"]["input"], json!({}));
    let list = next_page_rpc(rx, "inbox.list");
    reply(rt, &filters, inbox_choices(&[], json!([])));
    reply(rt, &list, json!({"items": items, "unread": 0, "sources": []}));
    list
}

#[test]
fn live_inbox_lists_marks_refreshes_and_starts_linked_threads() {
    let (mut rt, rx) = live_header();

    rt.click("Inbox");
    rt.frame(0.2);
    assert!(rt.find("page-inbox").is_some());
    let choices = next_page_rpc(&rx, "inbox.filters");
    assert_eq!(choices["params"]["input"], json!({}));
    let list = next_page_rpc(&rx, "inbox.list");
    assert_eq!(list["params"]["input"], json!({"limit": 50}));
    no_loading_text(&rt, "inbox initial read");
    reply(&mut rt, &choices, inbox_choices(&[], json!([])));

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
    let sort = rect(&rt, "inbox-sort");
    let filters = rect(&rt, "inbox-filters");
    let refresh = rect(&rt, "inbox-refresh");
    assert_eq!(filter[3], 28.);
    assert_eq!(active_tab[3], 24.);
    assert_eq!(sort[3], 28.);
    assert_eq!(filters[3], 28.);
    assert!((filters[0] - (sort[0] + sort[2]) - 6.).abs() < 1.);
    assert!(rt.find("inbox-source-github").is_some());
    assert!(rt.find("inbox-add-source").is_some());
    assert!(
        filter[0] >= title[0] + title[2] + 7. && filter[2] < 400.,
        "segmented source filter must sit beside title with natural width: {filter:?}"
    );
    assert_eq!(refresh[3], 28.);
    assert!((refresh[0] + refresh[2] - (header[0] + header[2] - 12.)).abs() < 1.5);
    assert!(rt.find("inbox-mark-all-read").is_none());

    let list_pane = rect(&rt, "inbox-list");
    let handle = rect(&rt, "inbox-split-resize");
    let divider = rect(&rt, "inbox-split-divider");
    let detail_pane = rect(&rt, "inbox-detail");
    assert_eq!(list_pane[2], 440.);
    assert_eq!(handle[0], list_pane[0] + 440.);
    assert_eq!(divider[0], handle[0] + 4.);
    assert_eq!(divider[2], 1.);
    assert_eq!(detail_pane[0], handle[0] + handle[2]);
    assert_eq!(detail_pane[2], 1152. - 440. - handle[2]);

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
    let rechoose = next_page_rpc(&rx, "inbox.filters");
    reply(&mut rt, &rechoose, inbox_choices(&[], json!([])));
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

    rt.click("inbox-snooze");
    rt.frame(0.2);
    let snooze_menu = rect(&rt, "inbox-snooze-menu");
    assert!(snooze_menu[1] >= rect(&rt, "inbox-snooze")[1] + 28.);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(rt.find("inbox-snooze-menu").is_none());

    rt.click("inbox-filters");
    rt.frame(0.1);
    rt.click("inbox-filter-status");
    rt.frame(0.2);
    assert!(rt.find("inbox-filter-status-menu").is_some());
    assert!(rt.find("inbox-filter-status-all").is_none());
    rt.click("inbox-filter-status-done");
    rt.frame(0.2);
    let done_list = next_page_rpc(&rx, "inbox.list");
    assert_eq!(
        done_list["params"]["input"],
        json!({"limit": 50, "filters": {"status": "done"}})
    );
    assert!(rt.find("inbox-filters-menu").is_none());
    let mut done_item = pr_item.clone();
    done_item["doneAt"] = json!("2026-12-15T10:20:00Z");
    reply(
        &mut rt,
        &done_list,
        json!({"items": [done_item], "unread": 0, "counts": {"active": 2, "snoozed": 0, "done": 1}, "next": null, "sources": []}),
    );
    assert!(rt.find("inbox-reopen").is_some());
    assert!(rt.find("inbox-mark-done").is_none());
    assert_eq!(
        element(&rt, "inbox-filters-count").text.as_deref(),
        Some("1")
    );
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

    rt.click("inbox-filters");
    rt.frame(0.1);
    rt.click("inbox-filter-status");
    rt.frame(0.2);
    rt.click("inbox-filter-status-active");
    rt.frame(0.2);
    let active_again = next_page_rpc(&rx, "inbox.list");
    assert_eq!(active_again["params"]["input"], json!({"limit": 50}));
    assert!(rt.find("inbox-filters-count").is_none());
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

    open_inbox(&mut rt, &rx, json!([pr_item]));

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
    open_inbox(&mut rt, &rx, json!([inbox_pull_request()]));
    rt.click("inbox-add-source");
    rt.frame(0.3);
    assert!(rt.find("page-extensions-header").is_some());
    assert!(rt.find("page-settings").is_none());
}

fn empty_workspace() -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_runtime();
    sidebar_change(
        &mut rt,
        json!({"kind":"snapshot","rows":[],"projects":[],"olderSettled":[]}),
    );
    rt.frame(0.3);
    for call in rx.try_iter() {
        if call["method"] == "extension.watch" {
            receive(
                &mut rt,
                Data::from_json(
                    &json!({"id":call["id"],"chunk":true,"result":[{"_tag":"Snapshot","extensions":[]}]}),
                ),
            );
            continue;
        }
        match call["params"]["id"].as_str() {
            Some("bots.list") => reply(&mut rt, &call, json!({"bots":[]})),
            Some("projects.list") => reply(&mut rt, &call, json!({"projects":[]})),
            Some("settings.changes") => deliver(
                &mut rt,
                call["id"].as_str().unwrap(),
                json!({"_tag":"Snapshot","settings":[]}),
            ),
            _ => {}
        }
    }
    (rt, rx)
}

fn open_empty_inbox(rt: &mut Runtime<Window>, rx: &Receiver<Value>, sources: Value) {
    rt.click("Inbox");
    rt.frame(0.2);
    let filters = next_page_rpc(rx, "inbox.filters");
    let list = next_page_rpc(rx, "inbox.list");
    let mut choices = inbox_choices(&[], json!([]));
    choices["sources"] = sources;
    reply(rt, &filters, choices);
    reply(rt, &list, json!({"items": [], "unread": 0, "sources": []}));
}

#[test]
fn an_inbox_without_sources_offers_extensions_instead_of_empty_controls() {
    let (mut rt, rx) = live_header();
    open_empty_inbox(&mut rt, &rx, json!([]));
    assert!(rt.find("inbox-empty").is_some());
    for key in [
        "inbox-sort",
        "inbox-filters",
        "inbox-refresh",
        "inbox-add-source",
        "inbox-list",
    ] {
        assert!(rt.find(key).is_none(), "{key} shows with no inbox source");
    }
    rt.click("inbox-browse-extensions");
    rt.frame(0.3);
    assert!(rt.find("page-extensions-header").is_some());
}

#[test]
fn an_inbox_with_sources_but_no_projects_offers_to_add_one() {
    let (mut rt, rx) = empty_workspace();
    open_empty_inbox(&mut rt, &rx, json!([{"id": "source-control", "title": "Source control"}]));
    assert!(rt.find("inbox-browse-extensions").is_none());
    assert!(shows(&rt, "No projects yet"));
    assert!(rt.find("inbox-sort").is_none());
}

#[test]
fn an_older_kernel_still_says_when_there_are_no_projects() {
    let (mut rt, rx) = empty_workspace();
    open_inbox(&mut rt, &rx, json!([]));
    assert!(shows(&rt, "No projects yet"));
    assert!(rt.find("inbox-sort").is_none());
    rt.click("inbox-add-project");
    rt.frame(0.2);
    assert!(
        rt.find("add-project-dialog").is_some(),
        "Add project works while the sidebar groups by status"
    );
}

#[test]
fn inbox_offers_each_sources_sorts_and_filters_and_keeps_them_per_source() {
    let (mut rt, rx) = live_header();
    open_inbox(&mut rt, &rx, json!([inbox_pull_request()]));

    rt.click("inbox-sort");
    rt.frame(0.2);
    assert!(rt.find("inbox-sort-updated").is_some());
    assert!(rt.find("inbox-sort-readiness").is_none());
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);

    rt.click("inbox-source-github");
    rt.frame(0.2);
    let github = json!({"source": "source-control", "account": "github.com"});
    let choices = next_page_rpc(&rx, "inbox.filters");
    assert_eq!(choices["params"]["input"], github);
    let list = next_page_rpc(&rx, "inbox.list");
    assert_eq!(
        list["params"]["input"],
        json!({"limit": 50, "source": "source-control", "account": "github.com"})
    );
    reply(
        &mut rt,
        &choices,
        inbox_choices(
            &[("readiness", "Merge readiness"), ("blocked", "Blocked on me")],
            json!([{"id": "author", "title": "Author", "icon": "account", "values": [
                {"value": "donnes", "title": "donnes"},
                {"value": "donnes-work", "title": "donnes-work"}
            ]}]),
        ),
    );
    reply(
        &mut rt,
        &list,
        json!({"items": [inbox_pull_request()], "unread": 1, "sources": []}),
    );

    rt.click("inbox-sort");
    rt.frame(0.2);
    rt.click("inbox-sort-readiness");
    rt.frame(0.2);
    let sorted = next_page_rpc(&rx, "inbox.list");
    assert_eq!(
        sorted["params"]["input"],
        json!({"limit": 50, "source": "source-control", "account": "github.com", "sort": "readiness"})
    );

    rt.click("inbox-filters");
    rt.frame(0.2);
    assert!(shows(&rt, "Author"));
    rt.click("inbox-filter-author");
    rt.frame(0.2);
    assert!(rt.find("inbox-filter-author-menu").is_some());
    rt.click("inbox-filter-author-donnes-work");
    rt.frame(0.2);
    let filtered = next_page_rpc(&rx, "inbox.list");
    assert_eq!(
        filtered["params"]["input"],
        json!({
            "limit": 50, "source": "source-control", "account": "github.com",
            "sort": "readiness", "filters": {"author": "donnes-work"}
        })
    );

    rt.click("inbox-source-all");
    rt.frame(0.2);
    let all_choices = next_page_rpc(&rx, "inbox.filters");
    assert_eq!(all_choices["params"]["input"], json!({}));
    let all = next_page_rpc(&rx, "inbox.list");
    reply(&mut rt, &all_choices, inbox_choices(&[], json!([])));
    assert_eq!(all["params"]["input"], json!({"limit": 50}));
    assert!(rx.try_recv().is_err(), "the All tab keeps its own choices");

    let session = inbox_session(&mut rt);
    assert_eq!(session["inbox"]["source"], "all");
    assert_eq!(
        session["inbox"]["views"]["github"],
        json!({"sort": "readiness", "filters": {"author": "donnes-work"}})
    );

    let (mut rt, rx) = live_runtime();
    rt.update(|s, _| {
        s.shell
            .script
            .call(
                "restore",
                [Data::from_json(&json!({
                    "inbox": {"source": "github", "views": session["inbox"]["views"]}
                }))],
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
    rx.try_iter().for_each(drop);
    rt.click("Inbox");
    rt.frame(0.2);
    let restored = next_page_rpc(&rx, "inbox.filters");
    assert_eq!(restored["params"]["input"], github);
    let first = next_page_rpc(&rx, "inbox.list");
    reply(
        &mut rt,
        &restored,
        inbox_choices(
            &[("readiness", "Merge readiness")],
            json!([{"id": "author", "title": "Author", "values": [{"value": "donnes-work", "title": "donnes-work"}]}]),
        ),
    );
    reply(
        &mut rt,
        &first,
        json!({"items": [inbox_pull_request()], "unread": 1, "sources": []}),
    );
    let relisted = rx
        .try_iter()
        .find(|rpc| rpc["params"]["id"] == "inbox.list")
        .expect("the restored choices list again");
    assert_eq!(
        relisted["params"]["input"],
        json!({
            "limit": 50, "source": "source-control", "account": "github.com",
            "sort": "readiness", "filters": {"author": "donnes-work"}
        })
    );
}

#[test]
fn dragging_the_inbox_split_resizes_the_list_down_to_its_minimum() {
    let (mut rt, rx) = live_header();
    open_inbox(&mut rt, &rx, json!([inbox_pull_request()]));
    let width = |rt: &Runtime<Window>| rect(rt, "inbox-list")[2];
    let drag = |rt: &mut Runtime<Window>, dx: f32| {
        let [x, y, w, h] = rect(rt, "inbox-split-resize");
        let (x, y) = (x + w / 2., y + h / 2.);
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_move(x + dx / 2., y);
        rt.pointer_move(x + dx, y);
        rt.pointer_up(x + dx, y);
        rt.frame(0.2);
    };
    assert_eq!(width(&rt), 440.);
    drag(&mut rt, 60.);
    assert_eq!(width(&rt), 500.);
    drag(&mut rt, -400.);
    assert_eq!(width(&rt), 320.);
    assert!(rect(&rt, "inbox-detail")[2] >= 400.);
    rt.click("inbox-split-resize");
    rt.frame(0.1);
    let resize = rune::KeyEvent {
        key: rune::Key::Right,
        mods: rune::Mods {
            alt: true,
            ..Default::default()
        },
    };
    rt.key(resize.clone());
    rt.key_up(resize);
    rt.frame(0.2);
    assert_eq!(width(&rt), 336.);
    let session = inbox_session(&mut rt);
    assert_eq!(session["inbox"]["listWidth"], 336);
}

#[test]
fn a_window_restored_on_the_inbox_lists_it_once_on_the_first_connection() {
    let (mut rt, rx) = live_runtime();
    rt.update(|s, _| {
        s.shell
            .script
            .call("restore", [Data::from_json(&json!({"page": "inbox"}))])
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
    let lists: Vec<Value> = rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "inbox.list")
        .collect();
    assert_eq!(lists.len(), 1, "the restored inbox lists once");
    reply(
        &mut rt,
        &lists[0],
        json!({"items": [inbox_pull_request()], "unread": 1, "sources": []}),
    );
    assert!(shows(&rt, "Tighten sidebar spacing"));
}
