use super::{changes::follow, panel::next_call, *};

pub(super) fn patch(path: &str, blob: &str) -> String {
    format!(
        "diff --git a/{path} b/{path}\nindex 1111111..{blob} 100644\n--- a/{path}\n+++ b/{path}\n@@ -1 +1 @@\n-old\n+{blob}\n"
    )
}

pub(super) fn sources(files: &[(&str, &str)]) -> Value {
    let diff: String = files.iter().map(|(path, blob)| patch(path, blob)).collect();
    json!({"cwd":"/repo","sources":[
        {"id":"working-tree","kind":"working-tree","title":"Uncommitted","diff":diff,"truncated":false},
        {"id":"branch-range","kind":"branch-range","title":"Changes vs main","headRef":"retry","diff":patch("done.ts","ddddddd"),"truncated":false}
    ]})
}

pub(super) fn ticked(rt: &Runtime<Window>) -> Vec<(String, bool)> {
    let shown = rt.elements();
    let boxes = shown.iter().filter(|e| {
        !e.exiting
            && e.key
                .as_deref()
                .is_some_and(|key| key.starts_with("commit-file-"))
    });
    boxes
        .map(|each| {
            let path = each
                .label
                .as_deref()
                .unwrap()
                .strip_prefix("Commit ")
                .unwrap();
            let within = format!("{}/", each.path);
            let marked = shown
                .iter()
                .any(|e| e.role == "icon" && e.path.starts_with(&within));
            (path.to_owned(), marked)
        })
        .collect()
}

pub(super) fn ticks(files: &[(&str, bool)]) -> Vec<(String, bool)> {
    files
        .iter()
        .map(|(path, on)| (path.to_string(), *on))
        .collect()
}

pub(super) fn typed(rt: &Runtime<Window>) -> String {
    let key = "commit-message-t\n/repo";
    rt.state
        .text_fields
        .get(key)
        .map(|edit| edit.text.clone())
        .unwrap_or_default()
}

fn review(files: &[(&str, &str)]) -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-diff");
    reply(&mut rt, &next_call(&rx, "git.diff"), sources(files));
    rt.frame(0.3);
    (rt, rx)
}

pub(super) fn write(rt: &mut Runtime<Window>, text: &str) {
    rt.click("commit-message-t\n/repo");
    rt.paste(text);
    rt.frame(0.1);
}

pub(super) fn refuse(rt: &mut Runtime<Window>, call: &Value, reason: &str) {
    receive(
        rt,
        Data::from_json(&json!({"id":call["id"],"error":{"message":reason}})),
    );
}

fn commit_and_push(rt: &mut Runtime<Window>) {
    rt.click("commit-options");
    rt.frame(0.2);
    rt.click("commit-push");
}

const THREE: &[(&str, &str)] = &[
    ("a.ts", "aaaaaaa"),
    ("b.ts", "bbbbbbb"),
    ("c.ts", "ccccccc"),
];

#[test]
fn a_commit_takes_the_ticked_files_as_shown_and_keeps_its_message_when_it_is_refused() {
    let (mut rt, rx) = review(THREE);
    assert_eq!(
        ticked(&rt),
        ticks(&[("a.ts", true), ("b.ts", true), ("c.ts", true)])
    );
    assert!(shows(&rt, "Commit 3 files") && !element(&rt, "commit").focusable);
    rt.click("commit-file-2");
    write(&mut rt, "fix: keep the order");
    rt.click("commit");
    let commit = next_call(&rx, "git.commit");
    assert_eq!(
        commit["params"]["input"],
        json!({"folder":"/repo","message":"fix: keep the order",
            "files":["/repo/a.ts","/repo/b.ts"],
            "shown":[{"path":"a.ts","blob":"aaaaaaa"},{"path":"b.ts","blob":"bbbbbbb"}]})
    );
    rt.frame(0.1);
    for key in [
        "commit",
        "commit-options",
        "commit-file-0",
        "commit-all",
        "commit-write",
    ] {
        assert!(!element(&rt, key).focusable, "{key} while committing");
    }
    refuse(
        &mut rt,
        &commit,
        "a.ts changed after you were shown the changes.",
    );
    let read = next_call(&rx, "git.diff");
    reply(
        &mut rt,
        &read,
        sources(&[
            ("a.ts", "a2a2a2a"),
            ("b.ts", "bbbbbbb"),
            ("c.ts", "ccccccc"),
            ("new.ts", "eeeeeee"),
        ]),
    );
    rt.frame(0.2);
    assert!(shows(&rt, "a.ts changed after you were shown the changes."));
    assert_eq!(typed(&rt), "fix: keep the order");
    assert_eq!(
        ticked(&rt),
        ticks(&[
            ("a.ts", false),
            ("b.ts", true),
            ("c.ts", false),
            ("new.ts", false)
        ]),
        "what changed or appeared waits to be looked at"
    );
    rt.click("commit-all");
    rt.frame(0.1);
    commit_and_push(&mut rt);
    let push = next_call(&rx, "git.push");
    assert_eq!(
        push["params"]["input"]["files"],
        Value::Null,
        "every change there is"
    );
    assert_eq!(
        push["params"]["input"]["shown"].as_array().unwrap().len(),
        4
    );
    refuse(&mut rt, &push, "The remote refused main.");
    reply(&mut rt, &next_call(&rx, "git.diff"), sources(&[]));
    rt.frame(0.3);
    assert!(shows(&rt, "The remote refused main.") && rt.find("commit").is_none());
    rt.click("commit-push-again");
    let again = next_call(&rx, "git.push");
    assert_eq!(
        again["params"]["input"],
        json!({"folder":"/repo","expectedBranch":"retry"})
    );
    reply(
        &mut rt,
        &again,
        json!({"commit":{"status":"skipped_not_requested"},"push":{"status":"pushed"}}),
    );
    rt.frame(0.2);
    assert!(rt.find("commit-bar").is_none());
}

#[test]
fn a_failed_commit_of_a_file_past_a_cut_diff_keeps_its_message() {
    for listed in [true, false] {
        let cut = |files: &[(&str, &str)]| {
            let mut read = sources(files);
            let source = &mut read["sources"][0];
            source["truncated"] = true.into();
            if listed {
                source["files"] = THREE
                    .iter()
                    .map(|(path, _)| {
                        json!({"path":path,"changeType":"modified","additions":1,"deletions":1})
                    })
                    .collect();
            }
            read
        };
        let (mut rt, rx) = live_header();
        open_surface(&mut rt, "surface-diff");
        let first = if listed { &THREE[..2] } else { THREE };
        reply(&mut rt, &next_call(&rx, "git.diff"), cut(first));
        rt.frame(0.3);
        if listed {
            let mut rest = sources(&THREE[1..]);
            rest["sources"].as_array_mut().unwrap().truncate(1);
            reply(&mut rt, &next_call(&rx, "git.diff"), rest);
            rt.frame(0.3);
        }
        rt.click("commit-file-0");
        rt.click("commit-file-1");
        write(&mut rt, "fix: keep the order");
        commit_and_push(&mut rt);
        let push = next_call(&rx, "git.push");
        assert_eq!(push["params"]["input"]["files"], json!(["/repo/c.ts"]));
        refuse(&mut rt, &push, "c.ts has no title");
        reply(&mut rt, &next_call(&rx, "git.diff"), cut(&THREE[..2]));
        rt.frame(0.3);
        assert_eq!(typed(&rt), "fix: keep the order", "listed: {listed}");
        assert!(shows(&rt, "c.ts has no title"));
        assert!(rt.find("commit-push-again").is_none());
    }
}

#[test]
fn a_failed_push_goes_away_once_its_branch_is_no_longer_checked_out() {
    let (mut rt, rx) = review(THREE);
    let edits = next_call(&rx, "git.edits");
    write(&mut rt, "fix: keep the order");
    commit_and_push(&mut rt);
    refuse(
        &mut rt,
        &next_call(&rx, "git.push"),
        "The remote refused retry.",
    );
    reply(&mut rt, &next_call(&rx, "git.diff"), sources(&[]));
    rt.frame(0.3);
    assert!(rt.find("commit-push-again").is_some());
    follow(&mut rt, &edits, "full");
    let mut switched = sources(&[]);
    switched["sources"][1]["headRef"] = "main".into();
    reply(&mut rt, &next_call(&rx, "git.diff"), switched);
    rt.frame(0.3);
    assert!(rt.find("commit-push-again").is_none() && !shows(&rt, "The remote refused retry."));
}

#[test]
fn a_commit_whose_answer_was_lost_is_settled_by_the_next_read_and_never_sent_again() {
    for made in [true, false] {
        let (mut rt, rx) = review(THREE);
        rt.click("commit-file-2");
        write(&mut rt, "fix: keep the order");
        rt.click("commit");
        next_call(&rx, "git.commit");
        offline(&mut rt);
        restore_sidebar(&mut rt);
        rt.frame(0.3);
        let calls = rx.try_iter().collect::<Vec<_>>();
        assert!(
            calls
                .iter()
                .all(|call| call["params"]["id"] != "git.commit")
        );
        let read = calls
            .iter()
            .find(|call| call["params"]["id"] == "git.diff")
            .expect("read again");
        reply(
            &mut rt,
            read,
            sources(if made { &THREE[2..] } else { THREE }),
        );
        rt.frame(0.3);
        assert_eq!(typed(&rt), if made { "" } else { "fix: keep the order" });
        assert_eq!(rt.find("commit-error").is_some(), !made);
        assert!(
            ticked(&rt).contains(&("c.ts".into(), false)),
            "left out by hand"
        );
    }
}

#[test]
fn a_written_message_never_replaces_what_was_typed_since_or_lands_in_another_thread() {
    let (mut rt, rx) = review(THREE);
    rt.click("commit-write");
    let every = next_call(&rx, "git.writeCommitMessage");
    assert_eq!(
        every["params"]["input"]["files"],
        json!(["/repo/a.ts", "/repo/b.ts", "/repo/c.ts"])
    );
    refuse(&mut rt, &every, "Try again.");
    rt.frame(0.1);
    rt.click("commit-file-1");
    rt.click("commit-write");
    let first = next_call(&rx, "git.writeCommitMessage");
    assert_eq!(
        first["params"]["input"],
        json!({"folder":"/repo","files":["/repo/a.ts","/repo/c.ts"]})
    );
    reply(&mut rt, &first, json!({"message":"Written"}));
    assert_eq!(typed(&rt), "Written");
    rt.click("commit-write");
    let second = next_call(&rx, "git.writeCommitMessage");
    write(&mut rt, " by me");
    let mine = typed(&rt);
    assert!(mine.contains(" by me"));
    reply(&mut rt, &second, json!({"message":"Late"}));
    assert_eq!(typed(&rt), mine);

    rt.click("diff-scope");
    rt.click("scope-branch-range");
    rt.frame(0.3);
    assert!(rt.find("commit-bar").is_none() && ticked(&rt).is_empty());

    let row = json!({"threadId":"other","projectId":"p","worktreePath":"/other","title":"Other","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z"});
    sidebar_change(&mut rt, json!({"kind":"row.updated","row":row}));
    rt.click("other");
    rt.frame(0.5);
    open_surface(&mut rt, "surface-diff");
    reply(&mut rt, &next_call(&rx, "git.diff"), sources(THREE));
    rt.frame(0.3);
    assert!(rt.find("commit-message-other\n/other").is_some());
    assert!(!shows(&rt, &mine));
    rt.click("t");
    rt.frame(0.5);
    reply(&mut rt, &next_call(&rx, "git.diff"), sources(THREE));
    rt.frame(0.3);
    assert_eq!(typed(&rt), mine);
    assert_eq!(
        ticked(&rt),
        ticks(&[("a.ts", true), ("b.ts", false), ("c.ts", true)])
    );
}

#[test]
fn the_commit_row_counts_uncommitted_files_and_opens_them_over_another_comparison() {
    let (mut rt, rx) = review(THREE);
    rt.click("diff-scope");
    rt.click("scope-branch-range");
    rt.frame(0.3);
    rx.try_iter().for_each(drop);
    rt.click("thread-details");
    rt.frame(0.3);
    let status = json!({"isRepo":true,"refName":"main","workingTree":{"files":[],"fileCount":3}});
    reply(&mut rt, &next_call(&rx, "git.refresh"), status);
    rt.frame(0.2);
    assert!(shows(&rt, "3 files"));
    rt.click("details-commit");
    rt.frame(0.3);
    reply(&mut rt, &next_call(&rx, "git.diff"), sources(THREE));
    rt.frame(0.3);
    assert_eq!(
        element(&rt, "diff-scope").label.as_deref(),
        Some("Uncommitted")
    );
    assert!(rt.find("commit-bar").is_some());
}

#[test]
fn a_read_during_a_commit_that_fails_leaves_the_ticks_and_the_message() {
    for lost in [false, true] {
        let (mut rt, rx) = review(THREE);
        let edits = next_call(&rx, "git.edits");
        rt.click("commit-file-2");
        write(&mut rt, "fix: keep the order");
        rt.click("commit");
        let commit = next_call(&rx, "git.commit");
        follow(&mut rt, &edits, "full");
        reply(&mut rt, &next_call(&rx, "git.diff"), sources(&[]));
        rt.frame(0.3);
        if lost {
            offline(&mut rt);
            rt.frame(0.1);
            restore_sidebar(&mut rt);
        } else {
            refuse(&mut rt, &commit, "a.ts has no title");
        }
        rt.frame(0.1);
        reply(&mut rt, &next_call(&rx, "git.diff"), sources(THREE));
        rt.frame(0.3);
        assert_eq!(typed(&rt), "fix: keep the order", "lost: {lost}");
        assert!(rt.find("commit-error").is_some(), "lost: {lost}");
        assert_eq!(
            ticked(&rt),
            ticks(&[("a.ts", true), ("b.ts", true), ("c.ts", false)]),
            "lost: {lost}"
        );
    }
}
