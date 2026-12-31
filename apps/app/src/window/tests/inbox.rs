fn inbox_pull_request_in(number: u64, repo: &str, project: &str, title: &str) -> Value {
    let short = repo.rsplit('/').next().unwrap_or(repo);
    json!({
        "id": format!("gh:{repo}:pr:{number}"),
        "source": "source-control",
        "account": "github.com/donnes",
        "kind": "pull_request",
        "number": number,
        "title": title,
        "url": format!("https://github.com/{repo}/pull/{number}"),
        "project": project,
        "repository": repo,
        "state": "open",
        "reason": "review_requested",
        "updatedAt": "2026-12-15T10:00:00Z",
        "seenAt": null,
        "snoozedUntil": null,
        "doneAt": null,
        "goneAt": null,
        "ref": format!("{short}#{number}")
    })
}

fn inbox_pull_request() -> Value {
    inbox_pull_request_in(48, "donnes/unblock", "p", "Tighten sidebar spacing")
}

fn inbox_issue_in(number: u64, repo: &str, project: &str, title: &str) -> Value {
    let short = repo.rsplit('/').next().unwrap_or(repo);
    json!({
        "id": format!("gh:{repo}:issue:{number}"),
        "source": "source-control",
        "account": "github.com/donnes",
        "kind": "issue",
        "number": number,
        "title": title,
        "url": format!("https://github.com/{repo}/issues/{number}"),
        "project": project,
        "repository": repo,
        "state": "open",
        "reason": "assigned",
        "updatedAt": "2026-12-15T09:00:00Z",
        "seenAt": "2026-12-15T09:05:00Z",
        "snoozedUntil": null,
        "doneAt": null,
        "goneAt": null,
        "ref": format!("{short}#{number}")
    })
}

fn next_page_stream(rx: &Receiver<Value>, expected_stream: &str) -> Value {
    let call = rx
        .try_recv()
        .unwrap_or_else(|_| panic!("expected {expected_stream} stream"));
    assert!(
        call["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("pages:")),
        "expected pages: prefix, got {call:?}"
    );
    assert_eq!(call["method"], "stream.subscribe");
    assert_eq!(call["params"]["id"], expected_stream);
    call
}

fn next_interrupt(rx: &Receiver<Value>, request_id: &str) {
    let call = rx
        .try_recv()
        .unwrap_or_else(|_| panic!("expected interrupt for {request_id}"));
    assert_eq!(call["method"], "@effect/rpc/Interrupt");
    assert_eq!(call["params"]["requestId"], request_id);
}

fn pull_request_detail(url: &str, number: u64, title: &str, body: &str) -> Value {
    json!({
        "number": number,
        "title": title,
        "url": url,
        "state": "open",
        "isDraft": false,
        "headBranch": "feat/detail",
        "baseBranch": "main",
        "headSha": format!("sha-{number}"),
        "author": {"login": "donnes"},
        "body": body,
        "updatedAt": "2026-12-15T10:00:00Z",
        "additions": 18,
        "deletions": 4,
        "changedFiles": 2,
        "reviewDecision": "approved",
        "mergeBlocked": null,
        "labels": [{"name": "ui"}],
        "reviewers": [{"login": "alex"}],
        "checks": [{"name": "ci", "status": "success", "description": "Passed"}],
        "comments": [],
        "reviews": [],
        "reviewThreads": [],
        "viewerPermissions": {"comment": true, "resolve": true, "verdicts": ["comment", "approve", "request-changes"], "actions": ["ready", "draft"]}
    })
}

fn inbox_choices(sorts: &[(&str, &str)], filters: Value) -> Value {
    let mut all = vec![
        json!({"id": "status", "title": "Status", "icon": "inbox", "default": "active", "values": [
            {"value": "active", "title": "Active"},
            {"value": "snoozed", "title": "Hidden until a time"},
            {"value": "done", "title": "Hidden until it changes"}
        ]}),
    ];
    all.push(
        json!({"id": "kind", "title": "Type", "icon": "pull-request", "values": [
            {"value": "pull_request", "title": "Pull request"},
            {"value": "issue", "title": "Issue"}
        ]}),
    );
    all.extend(filters.as_array().cloned().unwrap_or_default());
    let mut listed = vec![
        json!({"id": "updated", "title": "Recently updated", "icon": "calendar-down"}),
        json!({"id": "oldest", "title": "Least recently updated", "icon": "calendar-up"}),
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
    reply(
        rt,
        &list,
        json!({"items": items, "unread": 0, "sources": []}),
    );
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
    let pr_stream = next_page_stream(&rx, "source-control.pullRequest");
    assert_eq!(
        pr_stream["params"]["input"],
        json!({"folder": "/repo", "number": 48, "url": "https://github.com/donnes/unblock/pull/48"})
    );

    assert!(shows(&rt, "Tighten sidebar spacing"));
    assert!(shows(&rt, "unblock"));
    assert!(shows(&rt, "#48"));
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
    let synced = rect(&rt, "inbox-last-sync");
    assert_eq!(filter[3], 32.);
    assert_eq!(active_tab[3], 26.);
    assert_eq!(sort[3], 32.);
    assert_eq!(filters[3], 32.);
    assert!((synced[0] + synced[2] + 8. - refresh[0]).abs() < 1.);
    assert_eq!(sort[0], refresh[0] + refresh[2] + 8.);
    assert_eq!(filters[0], sort[0] + sort[2] + 8.);
    assert!(rt.find("inbox-source-github").is_some());
    assert!(rt.find("inbox-add-source").is_some());
    assert!(
        filter[0] >= title[0] + title[2] + 7. && filter[2] < 400.,
        "segmented source filter must sit beside title with natural width: {filter:?}"
    );
    assert_eq!(refresh[2..], [32., 32.]);
    assert_eq!(
        element(&rt, "inbox-refresh").fill,
        element(&rt, "inbox-sort").fill,
        "a flat Refresh beside raised buttons makes even gaps look uneven"
    );
    assert!((filters[0] + filters[2] - (header[0] + header[2] - 12.)).abs() < 1.5);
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
    let unread0 = rect(&rt, "inbox-item-unread-gh:donnes/unblock:pr:48");
    assert_eq!(row0[0], list_pane[0] + 10.);
    assert_eq!(row0[2], 420.);
    assert_eq!(unread0[2..], [6., 6.]);

    assert_eq!(rect(&rt, "pr-actions")[2..], [28., 28.]);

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
    next_interrupt(&rx, pr_stream["id"].as_str().unwrap());
    let issue_read = next_page_rpc(&rx, "source-control.issue");
    assert_eq!(
        issue_read["params"]["input"],
        json!({"folder": "/repo", "issue": "https://github.com/donnes/unblock/issues/12"})
    );
    assert!(shows(&rt, "#12"));
    assert!(rt.find("inbox-open-thread").is_some());
    rt.click("inbox-item-0");
    rt.frame(0.2);
    next_page_rpc(&rx, "inbox.markSeen");
    let pr_stream = next_page_stream(&rx, "source-control.pullRequest");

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

    rt.click("inbox-mark-seen-gh:donnes/unblock:pr:48");
    rt.frame(0.2);
    let seen = next_page_rpc(&rx, "inbox.markSeen");
    assert_eq!(
        seen["params"]["input"],
        json!({"ids": ["gh:donnes/unblock:pr:48"]})
    );
    let mut seen_item = pr_item.clone();
    seen_item["seenAt"] = json!("2026-12-15T10:15:00Z");
    reply(&mut rt, &seen, json!({"items": [seen_item], "missing": []}));

    rt.click("inbox-hide-gh:donnes/unblock:issue:12");
    rt.frame(0.2);
    assert!(
        rect(&rt, "inbox-hide-menu")[1] >= rect(&rt, "inbox-item-1")[1],
        "the menu belongs to its own row"
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(rt.find("inbox-hide-menu").is_none());
    rt.click("inbox-hide-gh:donnes/unblock:issue:12");
    rt.frame(0.2);
    rt.click("inbox-hide-until-tomorrow-09:00");
    rt.frame(0.2);
    let hidden = next_page_rpc(&rx, "inbox.snooze");
    assert_eq!(
        hidden["params"]["input"]["ids"],
        json!(["gh:donnes/unblock:issue:12"]),
        "hiding a row acts on that row, not the open one"
    );
    reply(&mut rt, &hidden, json!({"items": [linked_item], "missing": []}));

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
    done_item["snoozedUntil"] = json!("2027-01-20T12:00:00Z");
    reply(
        &mut rt,
        &done_list,
        json!({"items": [done_item], "unread": 0, "counts": {"active": 2, "snoozed": 0, "done": 1}, "next": null, "sources": []}),
    );
    assert!(rt.find("inbox-hide-gh:donnes/unblock:pr:48").is_none());
    assert!(
        !rt.elements().iter().any(|e| e.text.as_deref().is_some_and(|text| text.contains("Jan 20"))),
        "a done item does not say when its snooze would have ended"
    );
    assert_eq!(
        element(&rt, "inbox-filters-count").text.as_deref(),
        Some("1")
    );
    rt.click("inbox-show-gh:donnes/unblock:pr:48");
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
    next_interrupt(&rx, pr_stream["id"].as_str().unwrap());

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
    let _pr_stream = next_page_stream(&rx, "source-control.pullRequest");

    rt.click("pr-actions");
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
            "workspace": "folder"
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
    let late_stream = next_page_stream(&rx, "source-control.pullRequest");

    rt.click("pr-actions");
    rt.frame(0.2);
    rt.click("inbox-start-thread");
    rt.frame(0.2);
    let pending = next_page_rpc(&rx, "inbox.startThread");
    rt.click("Inbox");
    rt.frame(0.2);
    assert!(rt.find("page-inbox").is_none());
    next_interrupt(&rx, late_stream["id"].as_str().unwrap());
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
        json!({"items":[inbox_issue_in(12, "donnes/unblock", "p", "Start here")],"sources":[],"unread":1}),
    );
    next_page_rpc(&rx, "source-control.issue");
    setup_click(&mut rt, "inbox-start-thread-options");
    let split = rect(&rt, "inbox-start-thread-split");
    assert!(rect(&rt, "inbox-start-menu")[1] >= split[1] + split[3]);
    setup_click(&mut rt, "inbox-workspace-worktree");
    setup_click(&mut rt, "inbox-start-thread");
    let start = next_page_rpc(&rx, "inbox.startThread");
    assert_eq!(start["params"]["input"]["modelSelection"], model);
    assert_eq!(start["params"]["input"]["workspace"], "worktree");
}

#[test]
fn adding_an_inbox_source_opens_extensions() {
    let (mut rt, rx) = live_header();
    open_inbox(&mut rt, &rx, json!([inbox_pull_request()]));
    next_page_stream(&rx, "source-control.pullRequest");
    rt.click("inbox-add-source");
    rt.frame(0.3);
    assert!(rt.find("page-extensions-header").is_some());
    assert!(rt.find("page-settings").is_none());
    assert!(rt.find("inbox-list").is_none());
}

fn empty_workspace() -> (Runtime<Window>, Receiver<Value>) {
    empty_workspace_with(json!([]))
}

fn empty_workspace_with(extensions: Value) -> (Runtime<Window>, Receiver<Value>) {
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
                    &json!({"id":call["id"],"chunk":true,"result":[{"_tag":"Snapshot","extensions":extensions}]}),
                ),
            );
            continue;
        }
        match call["params"]["id"].as_str() {
            Some("bots.all") => list_bots(&mut rt, call["id"].as_str().unwrap(), json!([])),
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
    assert!(rt.find("inbox-empty").is_none());
}

#[test]
fn an_inbox_with_sources_but_no_projects_offers_to_add_one() {
    let (mut rt, rx) = empty_workspace();
    open_empty_inbox(
        &mut rt,
        &rx,
        json!([{"id": "source-control", "title": "Source control"}]),
    );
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
    next_page_stream(&rx, "source-control.pullRequest");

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
            &[
                ("readiness", "Merge readiness"),
                ("blocked", "Blocked on me"),
            ],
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
fn a_window_too_narrow_for_two_panes_shows_the_inbox_list_then_one_item() {
    let (mut rt, rx) = live_header();
    rt.set_viewport((820., 700.), 1.);
    rt.frame(0.2);
    open_inbox(&mut rt, &rx, json!([inbox_pull_request()]));
    rt.frame(0.2);
    let page = rect(&rt, "page-inbox");
    let inside = |rt: &Runtime<Window>, key: &str| {
        let [x, _, w, _] = rect(rt, key);
        x >= page[0] && x + w <= page[0] + page[2]
    };
    assert!(inside(&rt, "inbox-list") && inside(&rt, "inbox-refresh"));
    assert!(inside(&rt, "inbox-filters") && rt.find("inbox-last-sync").is_none());
    assert!(rt.find("inbox-detail").is_none());

    rt.click("inbox-item-0");
    rt.frame(0.2);
    next_page_rpc(&rx, "inbox.markSeen");
    next_page_stream(&rx, "source-control.pullRequest");
    assert!(rt.find("inbox-list").is_none());
    assert!(inside(&rt, "inbox-detail") && inside(&rt, "pr-actions"));

    rt.click("request-back");
    rt.frame(0.2);
    assert!(rt.find("inbox-detail").is_none());
    assert!(rt.find("inbox-item-0").is_some());
}

#[test]
fn dragging_the_inbox_split_resizes_the_list_down_to_its_minimum() {
    let (mut rt, rx) = live_header();
    open_inbox(&mut rt, &rx, json!([inbox_pull_request()]));
    next_page_stream(&rx, "source-control.pullRequest");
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

#[test]
fn inbox_renders_rich_pull_request_detail_and_keeps_same_number_repos_separate() {
    let (mut rt, rx) = live_header();
    rt.set_viewport((1480., 900.), 1.);
    add_source_project(&mut rt, &rx, "/second");

    let repo_url = "https://github.com/donnes/unblock/pull/12";
    let other_url = "https://github.com/donnes/monodrive/pull/12";
    let first_item = inbox_pull_request_in(12, "donnes/unblock", "p", "Use the system picker");
    let second_item = inbox_pull_request_in(
        12,
        "donnes/monodrive",
        "secondary",
        "Connect to the remote drive",
    );

    open_inbox(
        &mut rt,
        &rx,
        json!([first_item.clone(), second_item.clone()]),
    );
    let first_stream = next_page_stream(&rx, "source-control.pullRequest");
    assert_eq!(
        first_stream["params"]["input"],
        json!({"folder": "/repo", "number": 12, "url": repo_url})
    );
    deliver(
        &mut rt,
        first_stream["id"].as_str().unwrap(),
        json!({"_tag": "pullRequest", "pullRequest": pull_request_detail(repo_url, 12, "Use the system picker", "Replaces the custom picker with the native dialog.")}),
    );
    assert!(shows(
        &rt,
        "Replaces the custom picker with the native dialog."
    ));
    assert!(rt.find("request-tabs").is_some());
    assert!(rt.find("pr-compose").is_some());
    assert!(rt.find("merge").is_some());

    rt.click("inbox-item-1");
    rt.frame(0.2);
    next_interrupt(&rx, first_stream["id"].as_str().unwrap());
    next_page_rpc(&rx, "inbox.markSeen");
    let second_stream = next_page_stream(&rx, "source-control.pullRequest");
    assert_eq!(
        second_stream["params"]["input"],
        json!({"folder": "/second", "number": 12, "url": other_url})
    );

    deliver(
        &mut rt,
        first_stream["id"].as_str().unwrap(),
        json!({"_tag": "pullRequest", "pullRequest": pull_request_detail(repo_url, 12, "Stale PR title", "Stale description that must not overwrite")}),
    );
    assert!(
        !shows(&rt, "Stale description that must not overwrite"),
        "stale PR stream chunk must be ignored after switching rows"
    );

    deliver(
        &mut rt,
        second_stream["id"].as_str().unwrap(),
        json!({"_tag": "pullRequest", "pullRequest": pull_request_detail(other_url, 12, "Connect to the remote drive", "Mounts the remote drive over TLS.")}),
    );
    assert!(shows(&rt, "Mounts the remote drive over TLS."));

    rt.click("inbox-source-github");
    rt.frame(0.2);
    let gh_filters = next_page_rpc(&rx, "inbox.filters");
    let gh_list = next_page_rpc(&rx, "inbox.list");
    reply(&mut rt, &gh_filters, inbox_choices(&[], json!([])));
    reply(
        &mut rt,
        &gh_list,
        json!({"items": [first_item, second_item], "unread": 2, "sources": []}),
    );
    assert!(
        rx.try_recv().is_err(),
        "switching to GitHub tab with the same selected PR keeps its stream alive"
    );
    assert!(shows(&rt, "Mounts the remote drive over TLS."));
}

#[test]
fn inbox_issue_detail_retries_preserves_draft_on_escape_drops_stale_reads_and_drills_into_linked_pr()
 {
    let (mut rt, rx) = live_header();
    rt.set_viewport((1480., 900.), 1.);

    let url_53 = "https://github.com/donnes/unblock/issues/53";
    let url_54 = "https://github.com/donnes/unblock/issues/54";
    let pr_48 = "https://github.com/donnes/unblock/pull/48";
    let item_53 = inbox_issue_in(53, "donnes/unblock", "p", "Respect the network limit");
    let item_54 = inbox_issue_in(54, "donnes/unblock", "p", "Flush pending writes");

    open_inbox(&mut rt, &rx, json!([item_53, item_54]));
    let first_read = next_page_rpc(&rx, "source-control.issue");
    assert_eq!(
        first_read["params"]["input"],
        json!({"folder": "/repo", "issue": url_53})
    );
    fail_page_rpc(&mut rt, &first_read, "Connection dropped");
    assert!(rt.find("issue-comment-form").is_none());
    assert!(
        rt.find("issue-retry").is_some(),
        "failed issue detail should offer Retry"
    );

    rt.click("issue-retry");
    rt.frame(0.2);
    let retry = next_page_rpc(&rx, "source-control.issue");
    assert_eq!(
        retry["params"]["input"],
        json!({"folder": "/repo", "issue": url_53})
    );
    let issue_payload = json!({
        "url": url_53,
        "key": "53",
        "displayKey": "#53",
        "tracker": "github",
        "host": "github.com",
        "scope": "donnes/unblock",
        "state": {"category": "open", "name": "Open"},
        "states": [
            {"category": "open", "name": "Open"},
            {"category": "closed", "name": "Closed"}
        ],
        "title": "Respect the network limit",
        "body": "Enforce the configured cap before scheduling transfers.",
        "author": "donnes",
        "labels": ["network"],
        "assignees": ["donnes"],
        "updatedAt": "2026-12-18T12:00:00Z",
        "commentCount": 0,
        "comments": [],
        "linkedPullRequests": [{
            "url": pr_48,
            "number": 48,
            "title": "Tighten sidebar spacing",
            "state": "open",
            "isDraft": false,
            "closesIssue": true
        }]
    });
    reply(&mut rt, &retry, issue_payload.clone());
    assert!(shows(
        &rt,
        "Enforce the configured cap before scheduling transfers."
    ));
    assert!(rt.find("issue-pr-48").is_some());

    let field = format!("issue-comment-page-{url_53}");
    rt.click(&field);
    rt.paste("Reproduced offline.");
    rt.frame(0.2);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.2);
    assert!(
        rt.find("page-inbox").is_some()
            && rt.find(&field).is_some()
            && mentions(&rt, "Reproduced offline."),
        "Escape inside the issue comment field must preserve the draft and stay in Inbox"
    );

    rt.click("issue-pr-48");
    rt.frame(0.2);
    let linked_stream = next_page_stream(&rx, "source-control.pullRequest");
    assert_eq!(
        linked_stream["params"]["input"],
        json!({"folder": "/repo", "number": 48, "url": pr_48})
    );
    deliver(
        &mut rt,
        linked_stream["id"].as_str().unwrap(),
        json!({"_tag": "pullRequest", "pullRequest": pull_request_detail(pr_48, 48, "Tighten sidebar spacing", "Linked PR body from issue detail.")}),
    );
    assert!(shows(&rt, "Linked PR body from issue detail."));
    assert!(rt.find("request-back").is_some());

    rt.click("request-back");
    rt.frame(0.2);
    next_interrupt(&rx, linked_stream["id"].as_str().unwrap());
    let reread_53 = next_page_rpc(&rx, "source-control.issue");
    assert_eq!(
        reread_53["params"]["input"],
        json!({"folder": "/repo", "issue": url_53})
    );
    assert!(
        mentions(&rt, "Reproduced offline."),
        "returning from linked PR must preserve the issue comment draft"
    );

    rt.click("inbox-item-1");
    rt.frame(0.2);
    let read_54 = next_page_rpc(&rx, "source-control.issue");
    assert_eq!(
        read_54["params"]["input"],
        json!({"folder": "/repo", "issue": url_54})
    );

    reply(&mut rt, &reread_53, issue_payload);
    assert!(
        !shows(
            &rt,
            "Enforce the configured cap before scheduling transfers."
        ),
        "stale issue detail reply must not overwrite the newly selected issue"
    );

    reply(
        &mut rt,
        &read_54,
        json!({
            "url": url_54,
            "key": "54",
            "displayKey": "#54",
            "tracker": "github",
            "host": "github.com",
            "scope": "donnes/unblock",
            "state": {"category": "open", "name": "Open"},
            "title": "Flush pending writes",
            "body": "Drain the write queue before shutdown.",
            "author": "donnes",
            "labels": [],
            "assignees": [],
            "updatedAt": "2026-12-18T12:00:00Z",
            "commentCount": 0,
            "comments": []
        }),
    );
    assert!(shows(&rt, "Drain the write queue before shutdown."));
}

#[test]
fn inbox_falls_back_offline_and_resumes_live_detail_on_reconnect() {
    let (mut rt, rx) = live_header();
    rt.set_viewport((1480., 900.), 1.);

    let pr_item = inbox_pull_request();
    let pr_url = "https://github.com/donnes/unblock/pull/48";
    open_inbox(&mut rt, &rx, json!([pr_item.clone()]));
    let stream = next_page_stream(&rx, "source-control.pullRequest");
    deliver(
        &mut rt,
        stream["id"].as_str().unwrap(),
        json!({"_tag": "pullRequest", "pullRequest": pull_request_detail(pr_url, 48, "Tighten sidebar spacing", "Live PR description.")}),
    );
    assert!(shows(&rt, "Live PR description."));
    assert!(rt.find("merge").is_some());

    offline(&mut rt);
    assert!(rt.find("page-inbox").is_some());
    assert!(rt.find("inbox-detail-head").is_some());
    assert!(rt.find("inbox-detail-external").is_some());
    assert!(shows(&rt, "Offline"));
    assert!(rt.find("merge").is_none());
    assert!(rx.try_recv().is_err(), "offline inbox must not issue RPCs");

    receive(
        &mut rt,
        chunk(
            "1",
            json!({
                "kind": "snapshot",
                "rows": [{
                    "threadId": "t", "projectId": "p", "title": "Live",
                    "section": "active", "orderKey": "a", "updatedAt": "2026-12-15T10:10:00Z",
                    "providerInstanceId": "scripted", "modelSelection": {"instanceId": "scripted", "model": "scripted-model"}
                }],
                "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
                "olderSettled": []
            }),
        ),
    );
    let mut pr_resumed = false;
    for call in rx.try_iter() {
        if call["method"] == "command.invoke" && call["params"]["id"] == "projects.list" {
            reply(
                &mut rt,
                &call,
                json!({"projects": [{"id": "p", "title": "Project", "workspaceRoot": "/repo"}]}),
            );
        } else if call["method"] == "command.invoke" && call["params"]["id"] == "inbox.filters" {
            reply(&mut rt, &call, inbox_choices(&[], json!([])));
        } else if call["method"] == "command.invoke" && call["params"]["id"] == "inbox.list" {
            reply(
                &mut rt,
                &call,
                json!({"items": [pr_item.clone()], "unread": 1, "sources": []}),
            );
        } else if call["method"] == "stream.subscribe"
            && call["params"]["id"] == "source-control.pullRequest"
        {
            pr_resumed = true;
            deliver(
                &mut rt,
                call["id"].as_str().unwrap(),
                json!({"_tag": "pullRequest", "pullRequest": pull_request_detail(pr_url, 48, "Tighten sidebar spacing", "Resumed live PR description.")}),
            );
        }
    }
    assert!(pr_resumed, "reconnecting must resume the live PR stream");
    assert!(shows(&rt, "Resumed live PR description."));
}

#[test]
fn inbox_skeleton_cached_revisit_search_pagination_undo_and_unread() {
    let (mut rt, rx) = live_header();
    let pr_url = "https://github.com/donnes/unblock/pull/48";
    let issue_url = "https://github.com/donnes/unblock/issues/53";
    let third_url = "https://github.com/donnes/unblock/issues/54";
    let pr_item = inbox_pull_request();
    let issue_item = json!({
        "id": "source-control:github.com/donnes:issue:donnes/unblock#53",
        "source": "source-control",
        "account": "github.com/donnes",
        "kind": "issue",
        "number": 53,
        "ref": "donnes/unblock#53",
        "title": "Improve loading skeletons",
        "url": issue_url,
        "project": "p",
        "repository": "donnes/unblock",
        "state": "open",
        "reason": "assigned",
        "updatedAt": "2026-12-15T10:00:00Z",
        "seenAt": "2026-12-15T10:01:00Z",
        "snoozedUntil": null,
        "doneAt": null,
        "goneAt": null,
        "threadId": null
    });
    let third_item = json!({
        "id": "source-control:github.com/donnes:issue:donnes/unblock#54",
        "source": "source-control",
        "account": "github.com/donnes",
        "kind": "issue",
        "number": 54,
        "ref": "donnes/unblock#54",
        "title": "Third paged item",
        "url": third_url,
        "project": "p",
        "repository": "donnes/unblock",
        "state": "open",
        "reason": "mentioned",
        "updatedAt": "2026-12-15T09:00:00Z",
        "seenAt": null,
        "snoozedUntil": null,
        "doneAt": null,
        "goneAt": null,
        "threadId": null
    });

    rt.click("Inbox");
    rt.frame(0.2);
    reply(&mut rt, &next_page_rpc(&rx, "inbox.filters"), inbox_choices(&[], json!([])));
    reply(
        &mut rt,
        &next_page_rpc(&rx, "inbox.list"),
        json!({
            "items": [pr_item.clone(), issue_item.clone()],
            "unread": 1,
            "counts": {"active": 3, "snoozed": 0, "done": 0},
            "next": "cursor-2",
            "sources": [{"id": "s1", "source": "source-control", "account": "github.com/donnes", "readAt": "2026-12-15T10:00:00Z", "error": null, "triedAt": "2026-12-15T10:00:00Z"}]
        }),
    );

    // Cold PR load shows skeleton instead of an empty void.
    let pr_stream = next_page_stream(&rx, "source-control.pullRequest");
    assert!(
        rt.find("pr-loading-skeleton").is_some(),
        "cold PR load must render a loading skeleton"
    );
    deliver(
        &mut rt,
        pr_stream["id"].as_str().unwrap(),
        json!({"_tag": "pullRequest", "pullRequest": pull_request_detail(pr_url, 48, "Tighten sidebar spacing", "Cached PR body")}),
    );
    assert!(shows(&rt, "Cached PR body"));
    deliver(
        &mut rt,
        pr_stream["id"].as_str().unwrap(),
        json!({"_tag": "pullRequest", "pullRequest": pull_request_detail(pr_url, 48, "Tighten sidebar gaps", "Cached PR body")}),
    );
    assert!(
        rt.elements().iter().any(|e| e.label.as_deref() == Some("unblock#48 Tighten sidebar gaps")),
        "an edited pull request's row takes its new title"
    );

    // Switch to issue (cold load shows issue skeleton) then switch back to PR: instant from cache!
    rt.click("inbox-item-1");
    rt.frame(0.2);
    next_interrupt(&rx, pr_stream["id"].as_str().unwrap());
    let issue_read = next_page_rpc(&rx, "source-control.issue");
    assert!(
        rt.find("issue-loading-skeleton").is_some(),
        "cold issue load must render a loading skeleton"
    );
    reply(
        &mut rt,
        &issue_read,
        json!({
            "tracker":"github","host":"github.com","scope":"donnes/unblock","key":"53",
            "displayKey":"#53","title":"Improve loading skeletons","url":issue_url,
            "state":{"name":"Open","category":"open"},"states":[{"name":"Open","category":"open"}],
            "author":"donnes","assignees":[],"labels":[],"createdAt":"2026-12-15T09:00:00Z",
            "updatedAt":"2026-12-15T10:00:00Z","closedAt":null,"body":"Issue body",
            "commentCount":0,"comments":[],"commentsTruncated":false,"linkedPullRequests":[]
        }),
    );
    rt.click("inbox-item-0");
    rt.frame(0.2);
    next_page_rpc(&rx, "inbox.markSeen");
    let resub = next_page_stream(&rx, "source-control.pullRequest");
    assert!(
        shows(&rt, "Cached PR body"),
        "revisiting a PR must render its cached detail immediately before the stream replies"
    );

    // Load more lists the inbox again with a page more.
    rt.click("inbox-load-more");
    rt.frame(0.2);
    let more = next_page_rpc(&rx, "inbox.list");
    assert_eq!(more["params"]["input"], json!({"limit": 100}));
    reply(
        &mut rt,
        &more,
        json!({"items": [pr_item.clone(), issue_item.clone(), third_item.clone()], "unread": 2, "counts": {"active": 3, "snoozed": 0, "done": 0}, "next": null, "sources": []}),
    );
    assert!(shows(&rt, "Third paged item"));

    // Hiding shows an Undo banner that calls inbox.reopen.
    rt.click(&format!("inbox-hide-{}", pr_item["id"].as_str().unwrap()));
    rt.frame(0.2);
    rt.click("inbox-hide-until-changed");
    rt.frame(0.2);
    let done = next_page_rpc(&rx, "inbox.markDone");
    assert_eq!(done["params"]["input"]["ids"], json!([pr_item["id"]]));
    let mut done_pr = pr_item.clone();
    done_pr["doneAt"] = json!("2026-12-15T10:05:00Z");
    reply(&mut rt, &done, json!({"items": [done_pr], "missing": []}));
    next_interrupt(&rx, resub["id"].as_str().unwrap());
    next_page_rpc(&rx, "source-control.issue");
    assert!(rt.find("inbox-undo-banner").is_some());
    rt.click("inbox-undo-action");
    rt.frame(0.2);
    let undo = next_page_rpc(&rx, "inbox.reopen");
    assert_eq!(undo["params"]["input"]["ids"], json!([pr_item["id"]]));
    reply(&mut rt, &undo, json!({"items": [pr_item.clone()], "missing": []}));
    let relist = next_page_rpc(&rx, "inbox.list");
    reply(
        &mut rt,
        &relist,
        json!({
            "items": [pr_item, issue_item, third_item],
            "unread": 2,
            "counts": {"active": 3, "snoozed": 0, "done": 0},
            "next": null,
            "sources": []
        }),
    );
    assert!(shows(&rt, "Tighten sidebar spacing"));
    assert!(rt.find("inbox-undo-banner").is_none());
}

#[test]
fn inbox_lists_again_for_changes_that_arrive_while_it_lists_and_marks_all_that_match() {
    let (mut rt, rx) = empty_workspace_with(json!([{"id":"inbox","state":"active"}]));
    rx.try_iter().for_each(drop);
    rt.click("Inbox");
    rt.frame(0.2);
    let opened: Vec<_> = rx.try_iter().collect();
    let sent = |id: &str| {
        opened
            .iter()
            .find(|frame| frame["params"]["id"] == id)
            .unwrap_or_else(|| panic!("expected {id}"))
    };
    let changes = sent("inbox.all")["id"].as_str().unwrap().to_string();
    let items = json!([
        inbox_issue_in(1, "donnes/unblock", "p", "First"),
        inbox_issue_in(2, "donnes/unblock", "p", "Second")
    ]);
    let page = json!({"items": items, "unread": 70, "next": "cursor",
        "counts": {"active": 70, "snoozed": 0, "done": 0}, "sources": []});
    reply(&mut rt, sent("inbox.filters"), inbox_choices(&[], json!([])));
    deliver(&mut rt, &changes, json!({"_tag":"Snapshot","documents":[]}));
    deliver(&mut rt, &changes, json!({"_tag":"Put","document":{}}));
    let first = sent("inbox.list").clone();
    assert!(rx.try_iter().all(|frame| frame["params"]["id"] != "inbox.list"));
    reply(&mut rt, &first, page.clone());
    let again = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "inbox.list")
        .expect("a change that arrived during the read lists the inbox again");
    reply(&mut rt, &again, page.clone());

    rt.click("inbox-load-more");
    rt.frame(0.1);
    let longer = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "inbox.list")
        .unwrap();
    assert_eq!(longer["params"]["input"], json!({"limit": 100}));
    reply(&mut rt, &longer, page);
    deliver(&mut rt, &changes, json!({"_tag":"Put","document":{}}));
    let live = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "inbox.list")
        .expect("a longer list still follows changes");
    assert_eq!(live["params"]["input"], json!({"limit": 100}));

    rt.click("inbox-mark-all-read");
    rt.frame(0.1);
    let marked = rx
        .try_iter()
        .find(|frame| frame["params"]["id"] == "inbox.markAllSeen")
        .expect("Mark all read marks more than the loaded items");
    assert_eq!(marked["params"]["input"], json!({}));
}

#[test]
fn opening_an_inbox_item_marks_it_read_once() {
    let (mut rt, rx) = live_header();
    let unread = |number| {
        let mut item = inbox_issue_in(number, "donnes/unblock", "p", "Unread");
        item["seenAt"] = Value::Null;
        item
    };
    let read = inbox_issue_in(3, "donnes/unblock", "p", "Read");
    open_inbox(&mut rt, &rx, json!([unread(1), unread(2), read]));
    let marked = |rx: &Receiver<Value>| -> Vec<Value> {
        rx.try_iter()
            .filter(|call| call["params"]["id"] == "inbox.markSeen")
            .map(|call| call["params"]["input"]["ids"].clone())
            .collect()
    };
    assert_eq!(
        marked(&rx),
        Vec::<Value>::new(),
        "the item shown when the inbox opens stays unread"
    );
    rt.click("inbox-item-1");
    rt.frame(0.1);
    rt.click("inbox-item-0");
    rt.frame(0.1);
    rt.click("inbox-item-2");
    rt.frame(0.1);
    assert_eq!(marked(&rx), vec![json!([unread(2)["id"]]), json!([unread(1)["id"]])]);
}

#[test]
fn an_inbox_row_shows_who_opened_an_item_and_how_it_stands() {
    let (mut rt, rx) = live_header();
    let mut pull = inbox_pull_request();
    pull["author"] = json!({"login": "zoe", "avatarUrl": "https://avatars.githubusercontent.com/u/1?v=4"});
    pull["additions"] = json!(128_640);
    pull["deletions"] = json!(1_204);
    pull["checks"] = json!("failing");
    let mut issue = inbox_issue_in(12, "donnes/unblock", "p", "Fix reconnect race");
    issue["author"] = json!({"login": "zoe", "avatarUrl": "https://avatars.githubusercontent.com/u/1?v=4"});
    issue["threadId"] = json!("t-linked");
    let unsigned = inbox_issue_in(13, "donnes/unblock", "p", "Nobody signed this");
    open_inbox(&mut rt, &rx, json!([pull, issue, unsigned]));

    let within = |rt: &Runtime<Window>, key: &str| {
        let [x, y, w, h] = rect(rt, key);
        rt.elements()
            .iter()
            .filter(|e| {
                let [ex, ey, ew, eh] = e.rect;
                ex >= x && ey >= y && ex + ew <= x + w && ey + eh <= y + h
            })
            .filter_map(|e| e.text.clone())
            .collect::<Vec<_>>()
    };
    let first = within(&rt, "inbox-item-0");
    for text in ["z", "zoe", "unblock", "#48", "+129k", "−1,204"] {
        assert!(first.iter().any(|each| each == text), "{text} is missing from {first:?}");
    }
    let mut helps = |key: &str| {
        let [x, y, w, h] = rect(&rt, key);
        let mut seen = Vec::<String>::new();
        for across in (0..w as usize).step_by(5) {
            for down in [h / 2. - 9., h / 2. + 11.] {
                rt.pointer_move(x + across as f32, y + down);
                rt.frame(0.4);
                rt.frame(0.4);
                if let Some((text, _)) = rt.help_tooltip()
                    && !seen.iter().any(|each| each == text)
                {
                    seen.push(text.to_string());
                }
            }
        }
        seen
    };
    let of_pull = helps("inbox-item-0");
    for text in ["Open pull request", "donnes/unblock · GitHub · donnes", "Review requested", "Checks failing"] {
        assert!(of_pull.iter().any(|each| each == text), "{text} is missing from {of_pull:?}");
    }
    let of_issue = helps("inbox-item-1");
    for text in ["Open issue", "In a thread", "Assigned"] {
        assert!(of_issue.iter().any(|each| each == text), "{text} is missing from {of_issue:?}");
    }
    assert!(helps("inbox-item-2").iter().any(|each| each == "Open issue"));

    let asked: Vec<_> = rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "source-control.avatar")
        .collect();
    let [asked] = &asked[..] else {
        panic!("one picture is asked for once, got {asked:?}")
    };
    let picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEElEQVR42mNgOMGAHQ0tCQCJ5TIBgf2TMgAAAABJRU5ErkJggg==";
    let decoded = crate::images::revision();
    reply(&mut rt, asked, json!({"image": picture}));
    let image = crate::images::resolve_image_at(picture, None, Some(32.)).unwrap();
    while !image.is_ready() || crate::images::revision() == decoded {
        std::thread::yield_now();
    }
    rt.frame(1. / 60.);
    rt.frame(1. / 60.);
    for key in ["inbox-item-0", "inbox-item-1"] {
        assert!(
            !within(&rt, key).iter().any(|text| text == "z"),
            "the picture replaces the letter in {key}"
        );
    }
}

#[test]
fn inbox_draws_only_what_a_change_shows() {
    let (mut rt, rx) = empty_workspace_with(json!([{"id":"inbox","state":"active"}]));
    rx.try_iter().for_each(drop);
    rt.click("Inbox");
    rt.frame(0.2);
    let opened: Vec<_> = rx.try_iter().collect();
    let sent = |calls: &[Value], id: &str| {
        calls
            .iter()
            .find(|call| call["params"]["id"] == id)
            .unwrap_or_else(|| panic!("expected {id}"))
            .clone()
    };
    let changes = sent(&opened, "inbox.all");
    assert_eq!(
        changes["params"]["input"],
        json!({"changesOnly": true}),
        "the list comes from inbox.list, not the stream's snapshot"
    );
    let changes = changes["id"].as_str().unwrap();
    let items: Vec<_> =
        (1..=8).map(|number| inbox_issue_in(number, "donnes/unblock", "p", "Stale entry")).collect();
    let page = json!({"items": items, "unread": 0, "sources": []});
    reply(&mut rt, &sent(&opened, "inbox.filters"), inbox_choices(&[], json!([])));
    reply(&mut rt, &sent(&opened, "inbox.list"), page.clone());
    deliver(&mut rt, changes, json!({"_tag":"Snapshot","documents":[]}));

    let mut open_sort = || {
        rt.click("inbox-sort");
        let redrawn = rt.frame_cache_counts().memo_misses;
        assert!(rt.find("inbox-sort-menu").is_some());
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.2);
        redrawn
    };
    let redrawn_unless_the_minute_turned = open_sort().min(open_sort());
    assert!(
        redrawn_unless_the_minute_turned < items.len() as u32,
        "opening a menu drew every row again"
    );

    rt.click("inbox-search");
    rt.frame(0.2);
    rx.try_iter().for_each(drop);
    let drawn = rt.state.shell.drawn();
    rt.paste("stale");
    rt.frame(0.1);
    let calls: Vec<_> = rx.try_iter().collect();
    let search = sent(&calls, "inbox.list");
    assert_eq!(search["params"]["input"]["query"], "stale");
    assert_eq!(rt.state.shell.drawn(), drawn, "the field draws its own text");
    reply(&mut rt, &search, page);
    assert!(rt.find("inbox-search-clear").is_some());

    let drawn = rt.state.shell.drawn();
    deliver(&mut rt, changes, json!({"_tag":"Put","document":{}}));
    let calls: Vec<_> = rx.try_iter().collect();
    sent(&calls, "inbox.list");
    assert_eq!(rt.state.shell.drawn(), drawn, "a change shows once the list is read again");
}

#[test]
fn an_item_you_are_reading_stays_put_when_another_arrives_above_it() {
    let (mut rt, rx) = live_header();
    let mut items: Vec<_> =
        (1..=50).map(|number| inbox_issue_in(number, "donnes/unblock", "p", "Older")).collect();
    let page = |items: &[Value]| json!({"items": items, "unread": 0, "next": "more", "sources": []});
    let list = open_inbox(&mut rt, &rx, json!([]));
    assert_eq!(list["params"]["input"], json!({"limit": 50}));
    let refresh = |rt: &mut Runtime<Window>, items: &[Value]| {
        rt.click("inbox-refresh");
        let sent = |id: &str| {
            rx.try_iter().find(|call| call["params"]["id"] == id).unwrap_or_else(|| panic!("expected {id}"))
        };
        let read = sent("inbox.refresh");
        reply(rt, &read, json!({"read": true, "sources": []}));
        let list = sent("inbox.list");
        reply(rt, &list, page(items));
    };
    refresh(&mut rt, &items);
    let at = |rt: &Runtime<Window>, label: &str| {
        rt.elements().iter().find(|e| e.label.as_deref() == Some(label)).map(|e| e.rect[1])
    };
    let [x, y, ..] = rect(&rt, "inbox-item-0");
    rt.wheel(x + 200., y + 200., -1100.);
    rt.frame(1.);
    let reading = "unblock#22 Older";
    let before = at(&rt, reading).expect("the item is on screen");

    items.insert(0, inbox_issue_in(51, "donnes/unblock", "p", "Newer"));
    items.pop();
    refresh(&mut rt, &items);
    rt.frame(1.);
    assert_eq!(at(&rt, reading), Some(before));
}

#[test]
fn load_more_reached_while_a_search_runs_works_once_the_answer_is_in() {
    let (mut rt, rx) = live_header();
    let items: Vec<_> =
        (1..=50).map(|number| inbox_issue_in(number, "donnes/unblock", "p", "Older")).collect();
    let page = json!({"items": items, "unread": 0, "next": "more", "sources": []});
    open_inbox(&mut rt, &rx, json!([]));
    rt.click("inbox-refresh");
    let read = next_page_rpc(&rx, "inbox.refresh");
    reply(&mut rt, &read, json!({"read": true, "sources": []}));
    let sent_list = || rx.try_iter().find(|call| call["params"]["id"] == "inbox.list");
    reply(&mut rt, &sent_list().unwrap(), page.clone());

    rt.click("inbox-search");
    rt.paste("older");
    rt.frame(0.1);
    let search = sent_list().unwrap();
    let [x, y, ..] = rect(&rt, "inbox-item-0");
    rt.wheel(x + 200., y + 200., -20_000.);
    rt.frame(1.);
    assert!(rt.find("inbox-load-more").is_some());
    reply(&mut rt, &search, page);
    rt.frame(0.2);

    rt.click("inbox-load-more");
    let more = sent_list().expect("Load more lists a page more");
    assert_eq!(more["params"]["input"]["limit"], 100);
}

#[test]
fn items_that_stay_in_the_list_keep_their_rows_when_others_leave_it() {
    let (mut rt, rx) = live_header();
    let mut items: Vec<_> =
        (1..=8).map(|number| inbox_issue_in(number, "donnes/unblock", "p", "Kept")).collect();
    items.iter_mut().for_each(|item| item["seenAt"] = Value::Null);
    open_inbox(&mut rt, &rx, json!(items));
    rt.click("inbox-item-5");
    rt.frame(0.2);
    rx.try_iter().for_each(drop);

    let mut rows_reused = |items: &[Value]| {
        rt.click("inbox-search");
        rt.paste("k");
        rt.frame(0.1);
        let search = rx.try_iter().find(|call| call["params"]["id"] == "inbox.list").unwrap();
        reply(&mut rt, &search, json!({"items": items, "unread": 0, "sources": []}));
        rt.frame_cache_counts().memo_hits
    };
    let all_changed: Vec<_> =
        (1..=8).map(|number| inbox_issue_in(number, "donnes/unblock", "p", "Changed")).collect();
    let none = rows_reused(&all_changed);
    rows_reused(&items);
    let after_the_first_left = rows_reused(&items[1..]);
    let after_the_second_left = rows_reused(&items[2..]);
    let kept_unless_the_minute_turned = after_the_first_left.max(after_the_second_left);
    assert!(kept_unless_the_minute_turned >= none + 6, "rows that stayed were drawn again");

    rt.click("inbox-item-0");
    rt.frame(0.2);
    let seen = next_page_rpc(&rx, "inbox.markSeen");
    assert_eq!(seen["params"]["input"]["ids"], json!(["gh:donnes/unblock:issue:3"]));
}

#[test]
fn inbox_menus_and_answers_redraw_the_page_and_nothing_around_it() {
    let (mut rt, rx) = live_header();
    let items = json!([
        inbox_issue_in(1, "donnes/unblock", "p", "First"),
        inbox_issue_in(2, "donnes/unblock", "p", "Second")
    ]);
    open_inbox(&mut rt, &rx, items);
    rx.try_iter().for_each(drop);
    let around = |rt: &Runtime<Window>| rt.state.shell.around_page();
    let drawn = |rt: &Runtime<Window>| rt.state.shell.drawn();

    let (before, draws) = (around(&rt), drawn(&rt));
    rt.click("inbox-filters");
    rt.click("inbox-filter-kind");
    rt.click("inbox-filter-kind-issue");
    let list = next_page_rpc(&rx, "inbox.list");
    let first = json!([inbox_issue_in(1, "donnes/unblock", "p", "Renamed")]);
    reply(&mut rt, &list, json!({"items": first, "unread": 0, "sources": []}));
    assert!(shows(&rt, "Renamed") && !shows(&rt, "Second"));
    assert!(drawn(&rt) > draws);
    assert_eq!(around(&rt), before);

    rt.click("issue-actions");
    assert!(rt.find("issue-menu").is_some());
    assert_ne!(around(&rt), before, "any other change draws the whole window");
}

#[test]
fn the_inbox_opens_with_the_list_it_read_while_it_was_closed() {
    let (mut rt, rx) = live_runtime();
    sidebar_change(
        &mut rt,
        json!({"kind":"snapshot","rows":[],"projects":[],"olderSettled":[]}),
    );
    rt.frame(0.3);
    let settings = rx.try_iter().find(|call| call["params"]["id"] == "settings.changes").unwrap();
    deliver(&mut rt, settings["id"].as_str().unwrap(), json!({"_tag":"Snapshot","settings":[]}));
    let watch = rx.try_iter().find(|call| call["method"] == "extension.watch").unwrap();
    receive(
        &mut rt,
        Data::from_json(&json!({"id":watch["id"],"chunk":true,"result":[
            {"_tag":"Snapshot","extensions":[{"id":"inbox","state":"active"}]}]})),
    );
    let sent = |rx: &Receiver<Value>, id: &str| {
        rx.try_iter().filter(|call| call["params"]["id"] == id).last().unwrap_or_else(|| panic!("expected {id}"))
    };
    let unread = sent(&rx, "inbox.unread");
    let unread = unread["id"].as_str().unwrap();
    let page = |title: &str| {
        json!({"items": [inbox_issue_in(1, "donnes/unblock", "p", title)], "unread": 2, "sources": []})
    };
    deliver(&mut rt, unread, json!({"count": 0}));
    let list = sent(&rx, "inbox.list");
    reply(&mut rt, &list, page("Read ahead"));
    deliver(&mut rt, unread, json!({"count": 1}));
    let list = sent(&rx, "inbox.list");
    let drawn = rt.state.shell.drawn();
    reply(&mut rt, &list, page("Changed since"));
    assert_eq!(rt.state.shell.drawn(), drawn, "a list nobody sees draws nothing");
    deliver(&mut rt, unread, json!({"count": 2}));
    let elements = rt.elements();
    let badge = elements.iter().find(|e| e.path.contains("/inbox-count/") && e.text.is_some());
    assert_eq!(badge.and_then(|e| e.text.as_deref()), Some("2"));

    rt.click("Inbox");
    assert!(shows(&rt, "Changed since"), "the first frame shows the list");
    rt.frame(1. / 120.);
    rt.frame(1. / 120.);
    assert!(rt.find("inbox-detail").is_some(), "the item follows");
}

#[test]
fn a_scrolled_inbox_reopens_where_it_was_left() {
    let (mut rt, rx) = live_header();
    let items: Vec<_> = (1..=40)
        .map(|n| inbox_issue_in(n, "donnes/unblock", "p", &format!("Issue {n}")))
        .collect();
    open_inbox(&mut rt, &rx, json!(items));
    rt.frame(1.);
    let (x, y) = rt.find("inbox-item-2").unwrap();
    rt.wheel(x, y, -1000.);
    rt.frame(1.);
    let place = |rt: &Runtime<Window>| rect(rt, "inbox-item-20");
    let left = place(&rt);
    rt.click("t");
    rt.frame(1.);
    assert!(rt.find("inbox-item-20").is_none());
    rt.click("Inbox");
    for _ in 0..12 {
        rt.frame(1. / 60.);
    }
    assert_eq!(place(&rt), left);
}

#[test]
fn an_opening_inbox_draws_a_few_rows_a_frame_from_the_top() {
    let (mut rt, rx) = live_header();
    let items: Vec<_> = (1..=40)
        .map(|n| inbox_issue_in(n, "donnes/unblock", "p", &format!("Issue {n}")))
        .collect();
    open_inbox(&mut rt, &rx, json!(items));
    rt.frame(1.);
    let shown = |rt: &Runtime<Window>| {
        (0..40).take_while(|n| rt.find(&format!("inbox-item-{n}")).is_some()).count()
    };
    let all = shown(&rt);
    rt.click("t");
    rt.frame(1.);
    rx.try_iter().for_each(drop);

    rt.click("Inbox");
    let mut drawn = shown(&rt);
    assert!((1..=3).contains(&drawn), "the first frame drew {drawn} rows");
    assert!(
        !rx.try_iter().any(|call| call["params"]["id"] == "inbox.list"),
        "the list on screen is read again once it is drawn"
    );
    for _ in 0..8 {
        rt.frame(1. / 60.);
        let now = shown(&rt);
        assert!(now >= drawn && now - drawn <= 10, "a frame drew {} rows", now - drawn);
        drawn = now;
    }
    assert_eq!(drawn, all);
    assert!(rt.find("issue-header").is_some());
    assert!(rx.try_iter().any(|call| call["params"]["id"] == "inbox.list"));
}

#[test]
fn an_inbox_whose_only_source_cannot_be_read_says_why_and_where_to_fix_it() {
    let (mut rt, rx) = live_header();
    rt.click("Inbox");
    rt.frame(0.2);
    let filters = next_page_rpc(&rx, "inbox.filters");
    let list = next_page_rpc(&rx, "inbox.list");
    reply(&mut rt, &filters, inbox_choices(&[], json!([])));
    reply(
        &mut rt,
        &list,
        json!({"items": [], "unread": 0, "sources": [{
            "id": "source-control:github.com", "source": "source-control", "account": "github.com",
            "readAt": null, "error": "No account is signed in on github.com.", "unread": []
        }]}),
    );
    rt.frame(0.2);
    assert!(shows(&rt, "Can’t read GitHub"));
    assert!(shows(&rt, "No account is signed in on github.com."));
    assert!(rt.find("inbox-search").is_none());
    rt.click("inbox-source-control");
    rt.frame(0.2);
    assert!(rt.find("settings-nav-general").is_some());
}

#[test]
fn a_caught_up_inbox_says_so_and_a_search_without_matches_offers_to_clear_it() {
    let (mut rt, rx) = live_header();
    let answer = |rt: &mut Runtime<Window>, list: &Value, items: Value| {
        reply(
            rt,
            list,
            json!({"items": items, "unread": 0, "sources": [{
                "id": "source-control:github.com/donnes", "source": "source-control",
                "account": "github.com/donnes", "readAt": "2026-12-15T10:00:00Z", "error": null,
                "unread": []
            }]}),
        );
        rt.frame(0.2);
    };
    rt.click("Inbox");
    rt.frame(0.2);
    let filters = next_page_rpc(&rx, "inbox.filters");
    let list = next_page_rpc(&rx, "inbox.list");
    reply(&mut rt, &filters, inbox_choices(&[], json!([])));
    assert!(!shows(&rt, "All clear"), "nothing is known before the first answer");
    answer(&mut rt, &list, json!([]));
    assert!(shows(&rt, "All clear"));
    assert!(rt.find("inbox-search").is_none(), "there is nothing to search");
    assert!(rt.find("inbox-filters").is_some(), "hidden items stay in reach");

    rt.click("inbox-filters");
    rt.click("inbox-filter-status");
    rt.click("inbox-filter-status-done");
    let done = next_page_rpc(&rx, "inbox.list");
    assert!(!shows(&rt, "All clear") && !shows(&rt, "No matching items"));
    answer(&mut rt, &done, json!([]));
    assert!(shows(&rt, "No matching items"));

    rt.click("inbox-clear-filters");
    let all = next_page_rpc(&rx, "inbox.list");
    assert!(!shows(&rt, "All clear"), "an answer to the filter says nothing about the rest");
    answer(&mut rt, &all, json!([inbox_pull_request()]));
    assert!(shows(&rt, "Tighten sidebar spacing"));
}
