use super::{
    commit::{refuse, ticked, ticks, typed, write},
    panel::next_call,
    *,
};

/// Says over the stream of edits `edits` that the checkout changed and how much of it is watched.
pub(super) fn follow(rt: &mut Runtime<Window>, edits: &Value, coverage: &str) {
    deliver(
        rt,
        edits["id"].as_str().unwrap(),
        json!({"coverage":coverage}),
    );
}

/// The patch of a file that changes `lines` lines, the last of which says `last`.
fn file(path: &str, lines: usize, last: &str) -> String {
    let blob = format!("{:07x}", lines * 4096 + last.len() * 16 + 1);
    let changed: String = (1..lines)
        .map(|line| format!("-{path} was {line}\n+{path} is {line}\n"))
        .collect();
    format!(
        "diff --git a/{path} b/{path}\nindex 1111111..{blob} 100644\n--- a/{path}\n+++ b/{path}\n@@ -1,{lines} +1,{lines} @@\n{changed}-{path} last\n+{last}\n"
    )
}

fn working_tree(files: &[String]) -> Value {
    json!({"cwd":"/repo","sources":[
        {"id":"working-tree","kind":"working-tree","title":"Uncommitted","diff":files.concat(),"truncated":false}
    ]})
}

fn many() -> Vec<String> {
    (0..60)
        .map(|index| {
            file(
                &format!("src/f{index:02}.ts"),
                if index < 3 { 3 } else { 20 },
                "last",
            )
        })
        .collect()
}

fn reads(rx: &Receiver<Value>) -> Vec<Value> {
    rx.try_iter()
        .filter(|call| call["params"]["id"] == "git.diff")
        .collect()
}

fn drawn(rt: &Runtime<Window>) -> u64 {
    rt.state.rows.script.metrics().rows
}

/// Where each line and file on screen is, by what it says.
fn places(rt: &Runtime<Window>) -> std::collections::BTreeMap<String, [f32; 2]> {
    let [_, top, _, height] = element(rt, "diff-view").rect;
    rt.elements()
        .into_iter()
        .filter(|e| !e.exiting && e.rect[1] > top + 60. && e.rect[1] < top + height - 180.)
        .filter_map(|e| Some((e.text?, [e.rect[0], e.rect[1]])))
        .filter(|(text, _)| text.contains("src/f"))
        .collect()
}

#[test]
fn a_review_follows_edits_without_moving_or_redrawing_what_someone_reads() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-diff");
    let calls: Vec<Value> = rx.try_iter().collect();
    let of = |id: &str| {
        calls
            .iter()
            .find(|call| call["params"]["id"] == id)
            .unwrap()
    };
    let edits = of("git.edits").clone();
    let mut files = many();
    reply(&mut rt, of("git.diff"), working_tree(&files));
    rt.frame(0.3);
    rt.click("commit-file-0");
    write(&mut rt, "fix: keep the order");
    rt.click("diff-file-1");
    rt.frame(0.3);
    let [x, y, w, h] = element(&rt, "diff-view").rect;
    rt.wheel(x + w / 2., y + h / 2., -9000.);
    rt.frame(0.3);
    rt.frame(0.1);
    let before = places(&rt);
    assert!(before.len() > 8, "{before:?}");
    follow(&mut rt, &edits, "full");
    reply(&mut rt, &next_call(&rx, "git.diff"), working_tree(&files));
    let rows = drawn(&rt);

    follow(&mut rt, &edits, "full");
    reply(&mut rt, &next_call(&rx, "git.diff"), working_tree(&files));
    rt.frame(0.3);
    assert_eq!(drawn(&rt) - rows, 0, "drew the same changes again");

    files[2] = file("src/f02.ts", 45, "edited above");
    files[50] = file("src/f50.ts", 20, "edited below");
    files.insert(0, file("src/a.ts", 30, "new above"));
    follow(&mut rt, &edits, "full");
    reply(&mut rt, &next_call(&rx, "git.diff"), working_tree(&files));
    rt.frame(0.3);
    rt.frame(0.1);
    assert_eq!(places(&rt), before);
    assert_eq!(drawn(&rt) - rows, 0, "drew files that did not change");
    assert_eq!(typed(&rt), "fix: keep the order");
    assert!(rt.find("diff-refresh").is_none());

    rt.wheel(x + w / 2., y + h / 2., 1_000_000.);
    rt.frame(0.3);
    rt.frame(0.1);
    assert!(shows(&rt, "src/a.ts is 1"));
    rt.wheel(x + w / 2., y + h / 2., -1350.);
    rt.frame(0.3);
    rt.frame(0.1);
    let shown = ticked(&rt);
    for file in ticks(&[
        ("src/f00.ts", false),
        ("src/f01.ts", true),
        ("src/f02.ts", false),
    ]) {
        assert!(shown.contains(&file), "{file:?} in {shown:?}");
    }
    assert!(!shows(&rt, "src/f01.ts is 1"), "a closed file opened");
}

#[test]
fn an_edit_in_the_file_someone_reads_moves_only_the_lines_after_it() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-diff");
    let calls: Vec<Value> = rx.try_iter().collect();
    let of = |id: &str| {
        calls
            .iter()
            .find(|call| call["params"]["id"] == id)
            .unwrap()
    };
    let long = |extra: &str| {
        let body: String = (1..200)
            .map(|line| format!("+line {line} of src/f\n"))
            .collect();
        let head = "diff --git a/long.ts b/long.ts\nnew file mode 100644\nindex 0000000..";
        let blob = if extra.is_empty() {
            "aaaaaaa"
        } else {
            "bbbbbbb"
        };
        working_tree(&[format!(
            "{head}{blob}\n--- /dev/null\n+++ b/long.ts\n@@ -0,0 +1,200 @@\n{extra}{body}"
        )])
    };
    reply(&mut rt, of("git.diff"), long(""));
    rt.frame(0.3);
    let [x, y, w, h] = element(&rt, "diff-view").rect;
    rt.wheel(x + w / 2., y + h / 2., -1500.);
    rt.frame(0.3);
    rt.frame(0.1);
    let before = places(&rt);
    follow(&mut rt, of("git.edits"), "full");
    reply(
        &mut rt,
        &next_call(&rx, "git.diff"),
        long("+one more\n+and another\n"),
    );
    rt.frame(0.3);
    rt.frame(0.1);
    assert!(before.len() > 8);
    assert_eq!(places(&rt), before);
}

#[test]
fn edits_during_a_read_make_one_more_and_a_late_answer_is_dropped() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-diff");
    let edits = |calls: &[Value]| {
        let found = calls
            .iter()
            .find(|call| call["params"]["id"] == "git.edits");
        found.cloned()
    };
    let calls: Vec<Value> = rx.try_iter().collect();
    let stream = edits(&calls).unwrap();
    for _ in 0..3 {
        follow(&mut rt, &stream, "full");
    }
    assert!(reads(&rx).is_empty(), "read again before the first answer");
    let at = |last: &str| working_tree(&[file("a.ts", 1, last)]);
    let first = calls.iter().find(|call| call["params"]["id"] == "git.diff");
    reply(&mut rt, first.unwrap(), at("first"));
    assert!(shows(&rt, "first"));
    let second = reads(&rx);
    assert_eq!(second.len(), 1);

    write(&mut rt, "fix: keep the order");
    rt.click("commit");
    refuse(&mut rt, &next_call(&rx, "git.commit"), "No.");
    let third = reads(&rx);
    assert_eq!(third.len(), 1);
    reply(&mut rt, &third[0], at("third"));
    reply(&mut rt, &second[0], at("second"));
    rt.frame(0.3);
    assert!(shows(&rt, "third") && !shows(&rt, "second"));

    follow(&mut rt, &stream, "full");
    refuse(&mut rt, &reads(&rx)[0], "index.lock");
    rt.frame(0.3);
    assert!(shows(&rt, "third") && rt.find("diff-refresh").is_some());
    follow(&mut rt, &stream, "full");
    reply(&mut rt, &reads(&rx)[0], at("fourth"));
    rt.frame(0.3);
    assert!(shows(&rt, "fourth") && rt.find("diff-refresh").is_none());
    rt.click("commit-all");
    rt.click("commit");
    refuse(&mut rt, &next_call(&rx, "git.commit"), "No.");
    refuse(&mut rt, &reads(&rx)[0], "Not a repository");
    rt.frame(0.3);
    assert!(shows(&rt, "Not a repository"));
    rt.click("diff-refresh");
    rt.frame(0.1);
    reply(&mut rt, &reads(&rx)[0], at("fourth"));
    rt.frame(0.3);
    assert!(shows(&rt, "fourth") && rt.find("diff-refresh").is_none());
    follow(&mut rt, &stream, "partial");
    reply(&mut rt, &reads(&rx)[0], at("fourth"));
    rt.frame(0.3);
    assert!(rt.find("diff-refresh").is_some(), "part of it is unwatched");
}

#[test]
fn a_review_keeps_its_place_while_the_connection_is_lost_and_reads_again_after() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-diff");
    let mut files = many();
    reply(&mut rt, &reads(&rx)[0], working_tree(&files));
    rt.frame(0.3);
    write(&mut rt, "fix: keep the order");
    let [x, y, w, h] = element(&rt, "diff-view").rect;
    rt.wheel(x + w / 2., y + h / 2., -9000.);
    rt.frame(0.3);
    rt.frame(0.1);
    let before = places(&rt);

    offline(&mut rt);
    assert_eq!(places(&rt), before, "while the connection is lost");
    assert!(!element(&rt, "commit").focusable);
    files.insert(0, file("src/a.ts", 30, "new above"));
    restore_sidebar(&mut rt);
    rt.frame(0.3);
    let calls: Vec<Value> = rx.try_iter().collect();
    let of = |id: &str| {
        calls
            .iter()
            .filter(|call| call["params"]["id"] == id)
            .collect::<Vec<_>>()
    };
    assert_eq!(of("git.edits").len(), 1);
    let [read] = of("git.diff")[..] else {
        panic!("expected one read after coming back")
    };
    assert!(!element(&rt, "commit").focusable);
    reply(&mut rt, read, working_tree(&files));
    rt.frame(0.3);
    rt.frame(0.1);
    assert_eq!(places(&rt), before, "after coming back");
    assert!(element(&rt, "commit").focusable);

    rt.click("panel-close-diff");
    rt.frame(0.45);
    let closed: Vec<Value> = rx.try_iter().collect();
    let ended = |call: &&Value| {
        call["method"] == "@effect/rpc/Interrupt"
            && call["params"]["requestId"] == of("git.edits")[0]["id"]
    };
    assert_eq!(
        closed.iter().filter(ended).count(),
        1,
        "still follows edits"
    );
}

#[test]
fn a_cut_review_stays_whole_while_only_its_changed_files_are_read_again() {
    let (mut rt, rx) = live_header();
    open_surface(&mut rt, "surface-diff");
    let edits = |calls: &[Value]| {
        let found = calls
            .iter()
            .find(|call| call["params"]["id"] == "git.edits");
        found.unwrap().clone()
    };
    let paths = ["src/fa.ts", "src/fb.ts", "src/fc.ts", "src/fd.ts"];
    let source = |shown: &[usize], says: [&str; 4], cut: bool| {
        let diff: String = shown
            .iter()
            .map(|&at| file(paths[at], 2, says[at]))
            .collect();
        let stats: Vec<Value> = (0..4)
            .map(|at| json!({"path":paths[at],"previousPath":null,"changeType":"change","additions":2,"deletions":2,"fingerprint":says[at]}))
            .collect();
        json!({"id":"working-tree","kind":"working-tree","title":"Uncommitted","diff":diff,"files":stats,"truncated":cut})
    };
    let answer = |sources: Vec<Value>| json!({"cwd":"/repo","sources":sources});
    let asked = |call: &Value| -> Vec<String> {
        let files = call["params"]["input"]["files"].as_array().unwrap();
        files
            .iter()
            .map(|file| file["path"].as_str().unwrap().to_owned())
            .collect()
    };
    let old = ["a one", "b one", "c one", "d one"];
    let calls: Vec<Value> = rx.try_iter().collect();
    reply(&mut rt, &calls[0], answer(vec![source(&[0, 1], old, true)]));
    let rest = next_call(&rx, "git.diff");
    assert_eq!(asked(&rest), paths[1..]);
    let each = |says| (1..4).map(|at| source(&[at], says, false)).collect();
    reply(&mut rt, &rest, answer(each(old)));
    rt.frame(0.3);
    for says in old {
        assert!(shows(&rt, says), "{says}");
    }

    follow(&mut rt, &edits(&calls), "full");
    let new = ["a one", "b one", "c two", "d one"];
    let read = next_call(&rx, "git.diff");
    reply(&mut rt, &read, answer(vec![source(&[0, 1], new, true)]));
    rt.frame(0.3);
    for says in old {
        assert!(shows(&rt, says), "{says} left before the read was whole");
    }
    let rest = next_call(&rx, "git.diff");
    assert_eq!(asked(&rest), ["src/fc.ts"]);
    reply(&mut rt, &rest, answer(vec![source(&[2], new, false)]));
    rt.frame(0.3);
    for says in new {
        assert!(shows(&rt, says), "{says}");
    }
    assert!(!shows(&rt, "c one") && reads(&rx).is_empty());
}

#[test]
fn a_turn_shows_its_changes_where_the_checkout_may_not_be_read() {
    let (mut rt, rx, stream) = active_thread();
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "thread":{"id":"t","worktreePath":"/repo"},
            "runs":[{"id":"r1","ordinal":1,"status":"completed"}],
            "visibleTurnItems":[],
            "checkpointScopes":[{"id":"root","kind":"root_run"}],
            "checkpoints":[{
                "id":"c1","scopeId":"root","runId":"r1","ordinalWithinScope":1,"appRunOrdinal":1,"status":"ready",
                "files":[{"path":"notes.txt","kind":"modified","additions":1,"deletions":1}]
            }]
        }}),
    );
    rt.frame(0.3);
    let _ = rx.try_iter().count();
    rt.click("header-diff");
    rt.frame(0.3);
    let calls: Vec<Value> = rx.try_iter().collect();
    let of = |id: &str| {
        calls
            .iter()
            .find(|call| call["params"]["id"] == id)
            .unwrap()
    };
    let refusal = "Only full access can read this checkout.";
    refuse(&mut rt, of("git.edits"), refusal);
    refuse(&mut rt, of("git.diff"), refusal);
    reply(
        &mut rt,
        of("threads.diff"),
        json!({"diff":file("notes.txt", 1, "from the turn")}),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "from the turn") && !shows(&rt, refusal));
    assert!(rt.find("diff-refresh").is_some());
}
