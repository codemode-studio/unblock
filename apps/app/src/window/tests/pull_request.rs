use super::*;

fn detail(number: u32, fields: Value) -> Value {
    let mut pull = json!({
        "number": number, "title": "Sync folders faster",
        "url": format!("https://github.com/donnes/monodrive/pull/{number}"),
        "state": "open", "isDraft": false, "author": null,
        "headBranch": "un/sync", "baseBranch": "main", "updatedAt": "2026-12-15T10:00:00Z",
        "body": "", "headSha": "abc123", "mergeability": "mergeable",
        "additions": 12, "deletions": 3, "changedFiles": 2,
        "createdAt": "2026-12-15T09:00:00Z", "mergedAt": null, "closedAt": null,
        "labels": [], "reviewers": [], "checks": [], "reviews": [], "comments": [],
        "reviewThreads": [], "commentCount": 0,
        "viewerPermissions": {
            "actions": ["merge", "ready", "draft"], "comment": true, "resolve": true,
            "verdicts": ["comment", "approve", "request-changes"], "requestReviewers": true
        }
    });
    for (key, value) in fields.as_object().unwrap() {
        pull[key] = value.clone();
    }
    json!({"_tag": "pullRequest", "pullRequest": pull})
}

fn open_pull_request(rt: &mut Runtime<Window>) {
    open_surface(rt, "surface-pull-request");
}

fn linked_row(rt: &mut Runtime<Window>, number: u32) {
    sidebar_change(
        rt,
        json!({"kind":"row.updated","row":{
            "threadId":"t","projectId":"p","title":"Live","section":"active","orderKey":"a",
            "updatedAt":"2026-12-15T10:10:00Z",
            "pullRequest":{"host":"github.com","repository":"donnes/monodrive","number":number,
              "url":format!("https://github.com/donnes/monodrive/pull/{number}"),
              "state":"open","title":"Sync folders faster","isDraft":false}
        }}),
    );
}

fn followed(rx: &Receiver<Value>, number: u32) -> String {
    let subscribe = rx.try_recv().expect("follow the thread's pull request");
    assert_eq!(subscribe["method"], "stream.subscribe");
    assert_eq!(
        subscribe["params"],
        json!({"id":"source-control.pullRequest","input":{"folder":"/repo","number":number}})
    );
    subscribe["id"].as_str().unwrap().to_string()
}

fn invoked(rx: &Receiver<Value>, command: &str) -> Value {
    let call = rx
        .try_recv()
        .unwrap_or_else(|_| panic!("expected {command}"));
    assert_eq!(call["params"]["id"], command);
    call
}

#[test]
fn live_pull_request_creates_one_from_the_thread_and_follows_it() {
    let (mut rt, rx) = live_header();
    rt.click("right-panel");
    rt.frame(0.45);
    assert!(
        !element(&rt, "surface-pull-request").focusable,
        "Pull request must be disabled when no PR is linked"
    );
    assert!(
        !element(&rt, "surface-link").focusable,
        "Linked items must be disabled when no item is linked"
    );
    rt.click("surface-pull-request");
    rt.click("surface-link");
    press(&mut rt, rune::Key::Text("p".into()));
    press(&mut rt, rune::Key::Text("l".into()));
    rt.frame(0.1);
    assert!(
        rt.find("surface-picker").is_some(),
        "disabled PR and linked surfaces must not open"
    );
    rt.update(|s, _| {
        s.shell
            .script
            .call(
                "patch",
                [Data::from_json(
                    &json!({"t": {"openPanel": "pull-request"}}),
                )],
            )
            .unwrap();
    });
    rt.frame(0.4);
    assert!(shows(&rt, "No pull request for this branch"));
    assert!(
        rx.try_recv().is_err(),
        "no pull request means nothing to follow"
    );

    rt.click("pr-create-open");
    rt.frame(0.3);
    let status = invoked(&rx, "git.refresh");
    reply(
        &mut rt,
        &status,
        json!({"isRepo":true,"refName":"un/sync","hasUpstream":false,"aheadCount":0,
               "branchChanges":{"baseRef":"main"}}),
    );
    assert!(shows(&rt, "un/sync"));
    assert!(rt.find("pr-push-branch").is_some());

    rt.click("pr-generate");
    rt.frame(0.2);
    let written = invoked(&rx, "source-control.writePullRequest");
    assert_eq!(written["params"]["input"], json!({"folder":"/repo"}));
    reply(
        &mut rt,
        &written,
        json!({"title":"Sync folders faster","body":"Skips unchanged folders.",
               "baseBranch":"main","headBranch":"un/sync",
               "writtenBy":{"agent":"scripted","model":"scripted-model"}}),
    );
    assert!(shows(&rt, "Sync folders faster"));

    rt.click("pr-push-branch");
    rt.frame(0.2);
    let push = invoked(&rx, "git.push");
    assert_eq!(push["params"]["input"], json!({"folder":"/repo"}));
    reply(&mut rt, &push, json!({}));
    let again = invoked(&rx, "git.refresh");
    reply(
        &mut rt,
        &again,
        json!({"isRepo":true,"refName":"un/sync","hasUpstream":true,"aheadCount":0,
               "branchChanges":{"baseRef":"main"}}),
    );
    assert!(rt.find("pr-push-branch").is_none());

    rt.click("pr-create-body");
    press(&mut rt, rune::Key::End);
    press(&mut rt, rune::Key::Enter);
    rt.paste("Twice.");
    rt.frame(0.1);
    rt.click("pr-create-submit");
    rt.frame(0.2);
    let create = invoked(&rx, "source-control.create");
    assert_eq!(
        create["params"]["input"],
        json!({"folder":"/repo","title":"Sync folders faster","threadId":"t",
               "body":"Skips unchanged folders.\nTwice.","base":"main"})
    );
    reply(
        &mut rt,
        &create,
        json!({"created":true,"pullRequest":{"number":7,"title":"Sync folders faster",
               "url":"https://github.com/donnes/monodrive/pull/7","state":"open","isDraft":false,
               "headBranch":"un/sync","baseBranch":"main"}}),
    );
    let stream = followed(&rx, 7);
    assert!(rt.find("pr-create-form").is_none());
    deliver(&mut rt, &stream, detail(7, json!({})));
    assert!(shows(&rt, "Open") && shows(&rt, "#7"));

    linked_row(&mut rt, 7);
    assert!(
        rx.try_recv().is_err(),
        "the row naming the same pull request must not follow it twice"
    );
}

#[test]
fn live_pull_request_shows_running_and_failed_checks_with_their_log() {
    let (mut rt, rx) = live_header();
    linked_row(&mut rt, 7);
    open_pull_request(&mut rt);
    let stream = followed(&rx, 7);
    assert!(
        rt.find("request-view").is_none(),
        "nothing to draw before the first read"
    );

    deliver(
        &mut rt,
        &stream,
        detail(
            7,
            json!({"checksState":"pending","mergeBlocked":"Checks in progress","checks":[
                {"name":"test","status":"pending","description":"In progress","url":null}
            ]}),
        ),
    );
    let (x, y) = rt.find("merge").unwrap();
    rt.pointer_move(x, y);
    rt.frame(0.);
    rt.frame(0.4);
    assert_eq!(rt.help_tooltip().unwrap().0, "Checks in progress");
    rt.click("merge");
    rt.frame(0.2);
    assert!(rt.find("merge-confirm").is_none());
    assert!(rx.try_recv().is_err(), "a blocked merge must not run");

    deliver(
        &mut rt,
        &stream,
        detail(
            7,
            json!({"checksState":"failing","mergeBlocked":"Checks failed","checks":[
                {"name":"test","status":"failure","description":"Failed","url":"https://github.com/donnes/monodrive/actions/runs/1"}
            ]}),
        ),
    );
    rt.click("check-0");
    rt.frame(0.3);
    let logs = invoked(&rx, "source-control.checkLogs");
    assert_eq!(
        logs["params"]["input"],
        json!({"folder":"/repo","number":7,"check":"test"})
    );
    reply(
        &mut rt,
        &logs,
        json!([{"name":"test","url":null,"log":"expected 2, got 3","truncated":true,"detail":null}]),
    );
    assert!(shows(&rt, "expected 2, got 3"));
    assert!(shows(&rt, "Showing the last lines"));

    rt.click("check-rerun-0");
    rt.frame(0.2);
    let rerun = invoked(&rx, "source-control.rerunChecks");
    assert_eq!(
        rerun["params"]["input"],
        json!({"folder":"/repo","number":7,"check":"test"})
    );
    receive(
        &mut rt,
        Data::from_json(
            &json!({"id":rerun["id"],"error":{"message":"GitHub refused the re-run."}}),
        ),
    );
    assert!(shows(&rt, "GitHub refused the re-run."));
}

#[test]
fn live_pull_request_replies_resolves_and_reviews() {
    let (mut rt, rx) = live_header();
    linked_row(&mut rt, 7);
    open_pull_request(&mut rt);
    let stream = followed(&rx, 7);
    let thread = json!({"id":"T_1","path":"src/sync.ts","line":12,"side":"right",
        "isResolved":false,"isOutdated":false,"canResolve":true,
        "comments":[{"id":"C_1","kind":"review-comment","author":{"login":"donnes-work","name":null,"avatarUrl":null},
          "body":"Check the empty folder case.","createdAt":"2026-12-15T09:30:00Z","url":null,"reviewState":null}]});
    deliver(
        &mut rt,
        &stream,
        detail(
            7,
            json!({"mergeBlocked":"Unresolved comments","reviewThreads":[thread.clone()]}),
        ),
    );
    assert!(shows(&rt, "Check the empty folder case."));

    rt.click("reply-0");
    rt.frame(0.3);
    rt.paste("Handled in the last commit.");
    rt.click("send-reply");
    rt.frame(0.2);
    let respond = invoked(&rx, "source-control.respond");
    assert_eq!(
        respond["params"]["input"],
        json!({"folder":"/repo","number":7,"reviewThreadId":"T_1","body":"Handled in the last commit."})
    );
    assert!(
        rt.find("reply-editor").is_some(),
        "the reply stays until the kernel takes it"
    );
    rt.click("reply-t-T_1");
    rt.paste(" Still testing.");
    rt.frame(0.2);
    reply(&mut rt, &respond, json!({"replied":true,"resolved":null}));
    assert!(
        rt.find("reply-editor").is_some()
            && rt.elements().iter().any(|element| !element.exiting
                && element
                    .text
                    .as_deref()
                    .is_some_and(|text| text.contains("Still testing."))),
        "a response must not discard a newer edit"
    );
    rt.click("cancel-reply");
    rt.frame(0.2);
    assert!(rt.find("reply-editor").is_none());

    rt.click("resolve-0");
    rt.frame(0.2);
    let resolve = invoked(&rx, "source-control.respond");
    assert_eq!(
        resolve["params"]["input"],
        json!({"folder":"/repo","number":7,"reviewThreadId":"T_1","resolved":true})
    );
    reply(&mut rt, &resolve, json!({"replied":false,"resolved":true}));

    rt.click("pr-compose");
    rt.frame(0.2);
    rt.click("pr-review-open");
    rt.frame(0.3);
    rt.click("pr-verdict-request-changes");
    rt.frame(0.2);
    rt.click("pr-review-body-t-https://github.com/donnes/monodrive/pull/7");
    rt.paste("Cover the empty folder.");
    rt.frame(0.1);
    rt.click("pr-review-submit");
    rt.frame(0.2);
    let review = invoked(&rx, "source-control.review");
    assert_eq!(
        review["params"]["input"],
        json!({"folder":"/repo","number":7,"verdict":"request-changes","body":"Cover the empty folder."})
    );
    reply(&mut rt, &review, json!({"number":7}));
    assert!(rt.find("pr-review-form").is_none());
}

#[test]
fn live_pull_request_marks_ready_and_shows_merged_without_actions() {
    let (mut rt, rx) = live_header();
    linked_row(&mut rt, 7);
    open_pull_request(&mut rt);
    let stream = followed(&rx, 7);
    deliver(
        &mut rt,
        &stream,
        detail(7, json!({"isDraft":true,"mergeBlocked":"Draft"})),
    );
    rt.click("pr-ready");
    rt.frame(0.2);
    let ready = invoked(&rx, "source-control.update");
    assert_eq!(
        ready["params"]["input"],
        json!({"folder":"/repo","number":7,"ready":true})
    );
    reply(&mut rt, &ready, json!({}));

    deliver(
        &mut rt,
        &stream,
        detail(
            7,
            json!({"state":"merged","mergedAt":"2026-12-15T11:00:00Z","mergeBlocked":"Merged"}),
        ),
    );
    assert!(shows(&rt, "Merged"));
    assert!(rt.find("merge").is_none());
    assert!(rt.find("pr-review-open").is_none());
}

#[test]
fn pull_request_tabs_and_verdicts_show_whole_names_down_to_the_narrowest_panel() {
    let (mut rt, rx) = live_header();
    linked_row(&mut rt, 7);
    open_pull_request(&mut rt);
    let stream = followed(&rx, 7);
    let checks: Vec<_> = (0..12)
        .map(|i| json!({"name": format!("Check {i}"), "status": "success", "url": null}))
        .collect();
    let url = "https://github.com/donnes-personal/monodrive-desktop/pull/7";
    deliver(&mut rt, &stream, detail(7, json!({ "checks": checks, "url": url })));
    rt.click("pr-compose");
    rt.frame(0.3);
    rt.click("pr-review-open");
    rt.frame(0.3);

    let whole = |rt: &Runtime<Window>, names: &[&str]| {
        let width = rect(rt, "panel")[2];
        for name in names {
            let shown = rt.elements();
            let label = shown.iter().find(|e| e.text.as_deref() == Some(name));
            let label = label.unwrap_or_else(|| panic!("{name} is missing at {width}"));
            assert!(!label.text_cut, "{name} is cut in a {width} wide panel");
        }
    };
    let tabs = ["Summary", "Timeline", "Code", "Artifacts"];
    let verdicts = ["Approve", "Request changes"];
    for width in [520., 460., 340.] {
        let (x, y) = rt.find("panel-resize").unwrap();
        let by = rect(&rt, "panel")[2] - width;
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_move(x + by, y);
        rt.frame(0.016);
        rt.pointer_up(x + by, y);
        rt.frame(0.4);
        assert_eq!(rect(&rt, "panel")[2], width);
        let [panel, actions] = ["panel", "pr-actions"].map(|key| rect(&rt, key));
        assert!(
            actions[0] + actions[2] <= panel[0] + panel[2] - 12.,
            "the actions leave a {width} wide panel"
        );
        whole(&rt, &tabs);
        if rt.find("pr-verdict").is_none() {
            rt.click("pr-compose");
            rt.frame(0.3);
        }
        whole(&rt, &verdicts);
        rt.click("pr-composer-close");
        rt.frame(0.3);

        rt.click("pr-tab-artifacts");
        rt.frame(0.4);
        let [x, _, w, _] = rect(&rt, "pr-tab-artifacts");
        let checks = rect(&rt, "request-checks-summary");
        assert!(
            x + w <= checks[0] && checks[0] + checks[2] <= rect(&rt, "panel")[0] + width,
            "the open tab runs under the checks in a {width} wide panel"
        );
        rt.click("pr-tab-summary");
        rt.frame(0.4);
    }
}

#[test]
fn live_pull_request_inline_review_checks_edit_merge_method_and_ci_artifacts() {
    let (mut rt, rx) = live_header();
    linked_row(&mut rt, 7);
    open_pull_request(&mut rt);
    let stream = followed(&rx, 7);
    deliver(
        &mut rt,
        &stream,
        detail(
            7,
            json!({"viewerPermissions": {"comment": true, "resolve": false, "verdicts": ["comment", "approve", "request-changes"], "actions": []}}),
        ),
    );
    assert!(
        rt.find("pr-edit-title-start").is_none() && rt.find("pr-edit-body-start").is_none(),
        "someone who may not update a pull request is not offered to edit it"
    );
    deliver(
        &mut rt,
        &stream,
        detail(
            7,
            json!({
                "headSha": "abc123",
                "mergeCapabilities": {"merge": true, "squash": true, "rebase": false},
                "viewerPermissions": {"comment": true, "resolve": true, "verdicts": ["comment", "approve", "request-changes"], "actions": ["merge", "ready", "draft"]},
                "checks": [
                    {"name": "CI", "status": "failure", "required": true, "description": "failed", "url": "https://github.com/donnes/monodrive/runs/1"},
                    {"name": "Lint", "status": "success", "description": "ok", "url": "https://github.com/donnes/monodrive/runs/2"}
                ]
            }),
        ),
    );

    // The title and the description are edited apart, and each saves only itself.
    rt.click("pr-edit-title-start");
    rt.frame(0.1);
    let one_line = rect(&rt, "pr-edit-title-field")[3];
    rt.paste(" and a title that goes on".repeat(12));
    rt.frame(0.1);
    assert_eq!(
        rect(&rt, "pr-edit-title-field")[3],
        one_line,
        "a long title stays on one line"
    );
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.1);
    assert!(rt.find("pr-edit-title-field").is_none());
    assert!(shows(&rt, "Sync folders faster"));
    rt.click("pr-edit-title-start");
    rt.frame(0.1);
    rt.paste(", twice");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let edit = invoked(&rx, "source-control.update");
    assert_eq!(
        edit["params"]["input"],
        json!({"folder": "/repo", "number": 7, "title": "Sync folders faster, twice"})
    );
    receive(
        &mut rt,
        Data::from_json(&json!({"id": edit["id"], "error": {"message": "No answer"}})),
    );
    rt.click("pr-edit-title-save");
    rt.frame(0.2);
    let edit = invoked(&rx, "source-control.update");
    assert_eq!(
        edit["params"]["input"]["title"], "Sync folders faster, twice",
        "a refused title is still there to save again"
    );
    reply(&mut rt, &edit, json!({}));
    assert!(rt.find("pr-edit-title-field").is_none());

    rt.click("pr-edit-body-start");
    rt.frame(0.1);
    rt.paste("Skips **unchanged** folders.");
    press(&mut rt, rune::Key::Enter);
    rt.paste("Twice.");
    rt.frame(0.1);
    rt.click("pr-edit-body-mode-preview");
    rt.frame(0.2);
    assert!(rt.find("pr-edit-body-field").is_none());
    rt.click("pr-edit-body-mode-write");
    rt.frame(0.2);
    let mac = cfg!(target_os = "macos");
    rt.key(rune::KeyEvent {
        key: rune::Key::Enter,
        mods: rune::Mods {
            cmd: mac,
            ctrl: !mac,
            ..Default::default()
        },
    });
    rt.frame(0.2);
    let edit = invoked(&rx, "source-control.update");
    assert_eq!(
        edit["params"]["input"],
        json!({"folder": "/repo", "number": 7, "body": "Skips **unchanged** folders.\nTwice."})
    );
    reply(&mut rt, &edit, json!({}));
    assert!(rt.find("pr-edit-body-field").is_none());

    // Passing check fetches logs on expand, and failed check log can be retried.
    rt.click("check-1");
    rt.frame(0.2);
    let log_req = invoked(&rx, "source-control.checkLogs");
    assert_eq!(log_req["params"]["input"]["check"], "Lint");
    receive(
        &mut rt,
        Data::from_json(&json!({"id": log_req["id"], "error": {"message": "Temporary error"}})),
    );
    rt.click("check-log-retry-1");
    rt.frame(0.2);
    let retry_log = invoked(&rx, "source-control.checkLogs");
    assert_eq!(retry_log["params"]["input"]["check"], "Lint");
    reply(
        &mut rt,
        &retry_log,
        json!([{"name": "Lint", "url": null, "log": "lint passed ok", "truncated": false, "detail": null}]),
    );
    assert!(shows(&rt, "lint passed ok"));

    // Re-run failed surfaces rerun: false refusal instead of ignoring it.
    rt.click("pr-checks-rerun-failed");
    rt.frame(0.2);
    let rerun = invoked(&rx, "source-control.rerunChecks");
    reply(
        &mut rt,
        &rerun,
        json!([{"name": "CI", "rerun": false, "detail": "Protected workflow cannot be re-run"}]),
    );
    assert!(shows(&rt, "Protected workflow cannot be re-run"));

    // Code tab: author an inline review comment and submit it with source-control.review.
    rt.click("pr-tab-code");
    rt.frame(0.2);
    let diff = invoked(&rx, "source-control.diff");
    reply(
        &mut rt,
        &diff,
        json!({
            "patch": "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;\n",
            "truncated": false,
            "nextCursor": null
        }),
    );
    rt.click("pr-line-0-1-comment");
    rt.frame(0.1);
    rt.paste("Why a?");
    rt.frame(0.1);
    rt.click("pr-line-0-2-comment");
    rt.frame(0.1);
    assert!(
        shows(&rt, "Why a?"),
        "starting another comment keeps the one being written"
    );
    rt.paste("Please rename b");
    rt.frame(0.1);
    rt.click("pr-inline-comment-add");
    rt.frame(0.1);
    // The author pushes before the review is sent.
    deliver(
        &mut rt,
        &stream,
        detail(
            7,
            json!({"headSha": "def456", "mergeMethod": "squash", "mergeCapabilities": {"merge": true, "squash": true, "rebase": false}, "viewerPermissions": {"comment": true, "resolve": true, "verdicts": ["comment", "approve", "request-changes"], "actions": ["merge", "ready", "draft"]}}),
        ),
    );
    invoked(&rx, "source-control.diff");
    rt.click("pr-compose");
    rt.frame(0.2);
    assert!(shows(&rt, "src/app.ts:2"));
    rt.click("pr-review-submit");
    rt.frame(0.2);
    let review = invoked(&rx, "source-control.review");
    assert_eq!(
        review["params"]["input"]["comments"],
        json!([
            {"path": "src/app.ts", "line": 1, "side": "new", "body": "Why a?"},
            {"path": "src/app.ts", "line": 2, "side": "new", "body": "Please rename b"}
        ])
    );
    assert_eq!(
        review["params"]["input"]["expectedHeadSha"], "abc123",
        "comments belong to the commit they were written on"
    );
    reply(&mut rt, &review, json!({"number": 7}));

    // Artifacts tab loads CI workflow artifacts and downloads one.
    rt.click("pr-tab-artifacts");
    rt.frame(0.2);
    let none = invoked(&rx, "source-control.artifacts");
    reply(&mut rt, &none, json!({"supported": true, "artifacts": []}));
    rt.click("pr-artifacts-refresh");
    rt.frame(0.2);
    let arts = invoked(&rx, "source-control.artifacts");
    reply(
        &mut rt,
        &arts,
        json!({
            "supported": true,
            "artifacts": [{
                "id": "901",
                "name": "linux-build",
                "sizeBytes": 2048,
                "expired": false,
                "createdAt": "2026-12-15T10:00:00Z",
                "expiresAt": null,
                "workflowName": "CI",
                "runId": "55",
                "url": "https://github.com/donnes/monodrive/actions/runs/55"
            }]
        }),
    );
    assert!(shows(&rt, "linux-build"));
    rt.click("pr-ci-artifact-download-901");
    rt.frame(0.2);
    let dl = invoked(&rx, "source-control.downloadArtifact");
    assert_eq!(dl["params"]["input"]["artifactId"], "901");
    reply(
        &mut rt,
        &dl,
        json!({"id": "901", "name": "linux-build", "path": "/tmp/linux-build-901.zip", "sizeBytes": 2048}),
    );
    assert!(shows(&rt, "Saved to /tmp/linux-build-901.zip"));

    // Merging starts from the method the kernel resolved, and remembers another one the user picks.
    assert!(shows(&rt, "Squash and merge"));
    rt.click("merge-options");
    rt.frame(0.1);
    rt.click("merge-method-merge");
    rt.frame(0.1);
    let saved = invoked(&rx, "settings.set");
    assert_eq!(
        saved["params"]["input"],
        json!({"id": "source-control.mergeMethod", "value": "merge"})
    );
    rt.click("merge");
    rt.frame(0.2);
    assert!(rx.try_recv().is_err(), "merging asks first");
    rt.click("merge-confirm");
    rt.frame(0.2);
    let merged = invoked(&rx, "source-control.merge");
    assert_eq!(merged["params"]["input"]["method"], "merge");
}

#[test]
fn view_diff_compares_the_checkout_with_the_branch_a_pull_request_merges_into() {
    let (mut rt, rx) = live_header();
    linked_row(&mut rt, 7);
    open_pull_request(&mut rt);
    let stream = followed(&rx, 7);
    deliver(&mut rt, &stream, detail(7, json!({"baseBranch": "develop"})));
    rt.click("pr-tab-code");
    rt.frame(0.2);
    rt.click("review-diff");
    rt.frame(0.5);
    let compared = panel::next_call(&rx, "git.diff");
    assert_eq!(compared["params"]["input"]["baseRef"], "develop");
}

#[test]
fn a_thread_watches_its_pull_request_until_checks_finish_or_it_merges() {
    let (mut rt, rx) = live_runtime();
    let thread = connect(&mut rt, &rx);
    let url = "https://github.com/donnes/monodrive/pull/7";
    let linked = |watch: Value| {
        json!({"id":"t","issues":[],"pullRequests":[{
            "host":"github.com","repository":"donnes/monodrive","number":7,"url":url,
            "source":"manual","watch":watch
        }]})
    };
    deliver(
        &mut rt,
        &thread,
        json!({"kind":"snapshot","projection":{"thread":linked(Value::Null),"runs":[],"visibleTurnItems":[]}}),
    );
    let watched = |rt: &mut Runtime<Window>, watch: Value| {
        deliver(
            rt,
            &thread,
            json!({"kind":"event","event":{"type":"thread.pull-request-synced","payload":linked(watch)}}),
        );
    };
    linked_row(&mut rt, 7);
    open_pull_request(&mut rt);
    let stream = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "source-control.pullRequest")
        .expect("follow the thread's pull request");
    deliver(
        &mut rt,
        stream["id"].as_str().unwrap(),
        detail(7, json!({})),
    );
    let choose = |rt: &mut Runtime<Window>, key: &str, input: Value| {
        rt.click("pr-actions");
        rt.frame(0.3);
        rt.click(key);
        rt.frame(0.3);
        let call = invoked(&rx, "threads.watchPullRequest");
        assert_eq!(call["params"]["input"], input);
        call
    };
    let start = choose(
        &mut rt,
        "pr-watch-checks",
        json!({"threadId":"t","pullRequest":url,"until":"checks"}),
    );
    receive(
        &mut rt,
        Data::from_json(&json!({"id":start["id"],"error":{"message":"No account to read it"}})),
    );
    assert!(shows(&rt, "No account to read it"));
    watched(&mut rt, json!({"startedAt":"2026-12-15T10:00:00Z"}));
    let longer = choose(
        &mut rt,
        "pr-watch-merged",
        json!({"threadId":"t","pullRequest":url,"until":"merged"}),
    );
    reply(&mut rt, &longer, json!({"watching":true}));
    watched(
        &mut rt,
        json!({"startedAt":"2026-12-15T10:00:00Z","until":"merged"}),
    );
    rt.click("pr-actions");
    rt.frame(0.3);
    let watching = |rt: &Runtime<Window>| {
        ["pr-watch-checks", "pr-watch-merged"].map(|key| super::shell::icons_in(rt, key) == 2)
    };
    assert_eq!(watching(&rt), [false, true]);
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    let stop = choose(
        &mut rt,
        "pr-unwatch",
        json!({"threadId":"t","pullRequest":url,"watching":false}),
    );
    reply(&mut rt, &stop, json!({"watching":false}));
    watched(&mut rt, Value::Null);
    rt.click("pr-actions");
    rt.frame(0.3);
    assert!(rt.find("pr-unwatch").is_none());
    assert_eq!(watching(&rt), [false, false]);
}
