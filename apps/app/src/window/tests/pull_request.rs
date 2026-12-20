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
        shows(&rt, "Open a surface"),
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

    rt.click("pr-create-submit");
    rt.frame(0.2);
    let create = invoked(&rx, "source-control.create");
    assert_eq!(
        create["params"]["input"],
        json!({"folder":"/repo","title":"Sync folders faster","threadId":"t",
               "body":"Skips unchanged folders.","base":"main"})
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
    assert!(shows(&rt, "Checks in progress"));
    assert!(rt.find("merge").is_some());
    rt.click("merge");
    rt.frame(0.2);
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
    assert!(shows(&rt, "Checks failed"));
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
    assert!(rt.find("merge-actions").is_none());
    assert!(rt.find("pr-review-open").is_none());
}
