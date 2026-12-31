use super::*;

fn projects(rt: &mut Runtime<Window>, rx: &Receiver<Value>) {
    while let Some(list) = rx
        .try_iter()
        .filter(|f| f["params"]["id"] == "projects.list")
        .last()
    {
        reply(
            rt,
            &list,
            json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
        );
    }
}

pub(super) fn press_key(rt: &mut Runtime<Window>, rx: &Receiver<Value>, key: &str) {
    rt.click(key);
    rt.frame(0.3);
    projects(rt, rx);
    rt.frame(0.3);
}

pub(super) fn write_draft(rt: &mut Runtime<Window>, rx: &Receiver<Value>, text: &str) {
    press_key(rt, rx, "new-thread");
    rt.click("composer-new");
    rt.paste(text);
    rt.frame(0.1);
}

pub(super) fn composer(rt: &Runtime<Window>) -> String {
    element(rt, "composer-new").text.unwrap_or_default()
}

pub(super) fn rows(rt: &Runtime<Window>) -> Vec<String> {
    let mut rows: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.role == "button")
        .filter(|e| e.key.as_deref().is_some_and(|k| k.starts_with("draft:")))
        .collect();
    rows.sort_by(|a, b| a.rect[1].total_cmp(&b.rect[1]));
    rows.into_iter().filter_map(|e| e.label).collect()
}

fn count(rt: &Runtime<Window>) -> String {
    let header = format!("{}/", element(rt, "drafts").path);
    rt.elements()
        .into_iter()
        .filter(|e| !e.exiting && e.path.starts_with(&header))
        .filter_map(|e| e.text)
        .find(|text| text.parse::<u32>().is_ok())
        .unwrap()
}

pub(super) fn row_key(rt: &Runtime<Window>, title: &str) -> String {
    rt.elements()
        .into_iter()
        .find(|e| {
            e.label.as_deref() == Some(title)
                && e.key.as_deref().is_some_and(|k| k.starts_with("draft:"))
        })
        .and_then(|e| e.key)
        .unwrap()
}

pub(super) fn open_draft(rt: &mut Runtime<Window>, rx: &Receiver<Value>, title: &str) {
    let row = row_key(rt, title);
    press_key(rt, rx, &row);
    assert_eq!(composer(rt), title);
}

#[test]
fn every_unsent_draft_keeps_a_row_that_opens_it_and_new_thread_starts_empty() {
    let (mut rt, rx) = live_header();
    write_draft(&mut rt, &rx, "First idea");
    assert!(
        rows(&rt).is_empty(),
        "a new draft is listed once it is left"
    );
    write_draft(&mut rt, &rx, "Second\n  idea");
    assert_eq!(rows(&rt), ["First idea"]);
    press_key(&mut rt, &rx, "t");
    assert_eq!(rows(&rt), ["Second idea", "First idea"]);
    assert_eq!(count(&rt), "2");

    let first = row_key(&rt, "First idea");
    press_key(&mut rt, &rx, &first);
    assert_eq!(composer(&rt), "First idea");
    assert_eq!(
        element(&rt, "header-project").text.as_deref(),
        Some("Project")
    );
    rt.click("composer-new");
    rt.paste(" and more");
    rt.frame(0.1);
    assert_eq!(rows(&rt), ["Second idea", "First idea"]);
    press_key(&mut rt, &rx, "t");
    assert!(rows(&rt).contains(&composer_text(&mut rt, &first)));

    press_key(&mut rt, &rx, "new-thread");
    assert_eq!(composer(&rt), "");
    assert_eq!(rows(&rt).len(), 2);
    press_key(&mut rt, &rx, "t");
    assert_eq!(rows(&rt).len(), 2, "an empty draft is not listed");
}

fn composer_text(rt: &mut Runtime<Window>, row: &str) -> String {
    let field = row.replace("draft:", "composer-");
    let mut text = String::new();
    rt.update(|s, _| text = s.text_fields[&field].text.clone());
    text
}

#[test]
fn a_discarded_draft_comes_back_with_undo() {
    let (mut rt, rx) = live_header();
    write_draft(&mut rt, &rx, "Worth keeping");
    press_key(&mut rt, &rx, "t");
    let row = row_key(&rt, "Worth keeping");
    press_key(&mut rt, &rx, &format!("discard-{row}"));
    assert!(rows(&rt).is_empty());
    assert!(
        rt.find("composer-t").is_some(),
        "discarding opened the draft"
    );
    rt.update(|s, _| assert!(!s.text_fields.values().any(|e| e.text == "Worth keeping")));
    let undo = row.replace("draft:", "undo-");
    press_key(&mut rt, &rx, &undo);
    assert_eq!(rows(&rt), ["Worth keeping"]);
    assert!(rt.find(&undo).is_none());

    press_key(&mut rt, &rx, &row);
    press_key(&mut rt, &rx, &format!("discard-{row}"));
    assert_eq!(
        composer(&rt),
        "",
        "the open draft stayed after Discard draft"
    );
}

#[test]
fn drafts_keep_their_own_checkout_and_project_after_reopening() {
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("listed-drafts"),
        space: "test".into(),
        socket: "unused".into(),
    };
    std::fs::create_dir_all(workspace.home.join("spaces/test")).unwrap();
    let open = || {
        let (mut rt, rx) = live_header();
        rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
        rt.frame(0.3);
        (rt, rx)
    };
    let checkout = |rt: &Runtime<Window>| element(rt, "draft-workspace").label.unwrap();
    let (mut rt, rx) = open();
    write_draft(&mut rt, &rx, "In a worktree");
    let usual = checkout(&rt);
    let other = if usual.contains("worktree") {
        "draft-folder"
    } else {
        "draft-worktree"
    };
    write_draft(&mut rt, &rx, "The other way");
    press_key(&mut rt, &rx, "draft-workspace");
    press_key(&mut rt, &rx, other);
    let picked = checkout(&rt);
    assert_ne!(picked, usual);
    write_draft(&mut rt, &rx, "No project here");
    press_key(&mut rt, &rx, "draft-project");
    press_key(&mut rt, &rx, "draft-project-none");
    assert_eq!(composer(&rt), "No project here");
    press_key(&mut rt, &rx, "t");
    drop(rt);

    let (mut rt, rx) = open();
    projects(&mut rt, &rx);
    assert_eq!(
        rows(&rt),
        ["No project here", "The other way", "In a worktree"]
    );
    for (title, expected) in [("The other way", &picked), ("In a worktree", &usual)] {
        open_draft(&mut rt, &rx, title);
        assert_eq!(&checkout(&rt), expected);
    }
    open_draft(&mut rt, &rx, "No project here");
    assert_eq!(
        element(&rt, "header-project").text.as_deref(),
        Some("No project")
    );
    drop(rt);
    std::fs::remove_dir_all(&workspace.home).unwrap();
}

#[test]
fn a_new_draft_takes_choices_and_files_while_its_projects_load() {
    let (mut rt, rx) = live_header();
    rt.click("new-thread");
    rt.frame(0.3);
    rt.click("composer-new");
    rt.paste("Quick idea");
    rt.frame(0.1);
    assert!(rt.find("send-disabled").is_some(), "projects are loading");
    assert!(element(&rt, "attach").focusable);
    rt.click("model");
    rt.frame(0.3);
    assert!(rt.find("model-menu").is_some());
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.3);
    rt.click("access");
    rt.frame(0.3);
    assert!(rt.find("access-auto-accept-edits").is_some());
    projects(&mut rt, &rx);
    rt.click("access-auto-accept-edits");
    rt.frame(0.3);
    assert_eq!(
        element(&rt, "access").label.as_deref(),
        Some("Access: Accept edits")
    );
    assert!(rt.find("send").is_some());
}

#[test]
fn a_thread_with_an_unsent_message_is_marked_while_another_is_open() {
    let (mut rt, rx) = live_header();
    rt.click("composer-t");
    rt.paste("Follow up");
    rt.frame(0.1);
    assert!(rt.find("unsent-t").is_none());
    press_key(&mut rt, &rx, "new-thread");
    assert!(rt.find("unsent-t").is_some());
    press_key(&mut rt, &rx, "t");
    assert!(rt.find("unsent-t").is_none());
}

#[test]
fn drafts_saved_one_per_project_are_listed_with_their_project() {
    let workspace = crate::persistent::Workspace {
        home: crate::scratch_path("older-drafts"),
        space: "test".into(),
        socket: "unused".into(),
    };
    let root = workspace.home.join("spaces/test");
    std::fs::create_dir_all(&root).unwrap();
    let saved = json!({
        "text": {"composer-new": "Loose idea", "composer-new@p": "Project idea"},
        "pending": {"files": [], "sends": [], "choices": []}
    });
    std::fs::write(root.join("desktop-drafts.json"), saved.to_string()).unwrap();
    let (mut rt, rx) = live_header();
    rt.update(|s, _| s.restore_session(workspace.session()).unwrap());
    rt.frame(0.3);
    assert_eq!(rows(&rt).len(), 2);
    for (title, project) in [("Loose idea", "No project"), ("Project idea", "Project")] {
        open_draft(&mut rt, &rx, title);
        assert_eq!(
            element(&rt, "header-project").text.as_deref(),
            Some(project)
        );
    }
    drop(rt);
    std::fs::remove_dir_all(&workspace.home).unwrap();
}

#[test]
fn every_wrapped_line_of_a_quote_starts_beside_its_bar() {
    let (mut rt, rx) = live_header();
    let quote = "One drafts test failed once in several full runs. ".repeat(6);
    write_draft(&mut rt, &rx, &format!("plain\n> {}", quote.trim_end()));
    let id = element(&rt, "composer-new").key.unwrap();
    let mut caret = |at: usize| {
        rt.state.text_fields.get_mut(&id).unwrap().set_caret(at);
        rt.invalidate();
        rt.frame(0.1);
        element(&rt, "composer-new").caret.unwrap()
    };
    let plain = caret(0)[0];
    let mut starts = std::collections::BTreeMap::new();
    for at in "plain\n> ".len().."plain\n> ".len() + quote.trim_end().len() {
        let [x, y, ..] = caret(at);
        let start = starts.entry(y as i32).or_insert(x);
        *start = x.min(*start);
    }
    assert!(starts.len() > 1, "the quote wraps: {starts:?}");
    assert!(
        starts.values().all(|x| (x - plain - 14.).abs() < 1.),
        "{plain} {starts:?}"
    );
}
