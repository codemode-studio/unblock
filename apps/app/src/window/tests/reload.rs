use super::*;
use std::fs;

/// A copy of this repository's view files, for a test to edit.
fn checkout() -> PathBuf {
    fn copy_views(from: &Path, to: &Path) {
        for entry in fs::read_dir(from).unwrap() {
            let path = entry.unwrap().path();
            let target = to.join(path.file_name().unwrap());
            if path.is_dir() {
                copy_views(&path, &target);
            } else if path
                .extension()
                .is_some_and(|extension| extension == "js" || extension == "json")
            {
                fs::create_dir_all(to).unwrap();
                fs::copy(&path, target).unwrap();
            }
        }
    }
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let root = crate::scratch_path("view-reload");
    copy_views(
        &repository.join("apps/app/views"),
        &root.join("apps/app/views"),
    );
    for extension in fs::read_dir(repository.join("extensions")).unwrap() {
        let extension = extension.unwrap().path();
        for folder in ["views", "locales"] {
            let from = extension.join(folder);
            if from.is_dir() {
                let id = extension.file_name().unwrap();
                copy_views(&from, &root.join("extensions").join(id).join(folder));
            }
        }
    }
    root
}

fn edit(root: &Path, file: &str, from: &str, to: &str) {
    let path = root.join(file);
    let text = fs::read_to_string(&path).unwrap();
    assert!(text.contains(from), "{file} no longer holds {from}");
    fs::write(path, text.replacen(from, to, 1)).unwrap();
}

fn load_edits(rt: &mut Runtime<Window>) -> bool {
    let mut loaded = false;
    rt.update(|window, _| loaded = window.load_edits());
    rt.frame(0.2);
    loaded
}

#[test]
fn an_edited_view_shows_at_once_and_a_broken_edit_keeps_the_last_good_one() {
    let root = checkout();
    let sidebar = "apps/app/views/shell/sidebar.js";
    let good = fs::read_to_string(root.join(sidebar)).unwrap();
    let mut rt = runtime(with_shell(
        desktop().from_checkout(Some(root.as_path().into())),
    ));
    assert!(shows(&rt, "Automations"));
    assert!(!load_edits(&mut rt));

    edit(&root, sidebar, "\"Automations\"", "\"Edited on disk\"");
    assert!(load_edits(&mut rt));
    assert!(shows(&rt, "Edited on disk"));
    assert!(!shows(&rt, "Automations"));

    for broken in ["module.exports = {", "throw new Error('broken at load');"] {
        fs::write(root.join(sidebar), broken).unwrap();
        assert!(!load_edits(&mut rt));
        assert!(shows(&rt, "Edited on disk"));
    }

    fs::write(root.join(sidebar), &good).unwrap();
    let entry = root.join("apps/app/views/shell/window.js");
    let starts = fs::read_to_string(&entry).unwrap();
    let fails = "module.exports.initialize = () => { throw new Error('broken at start'); };";
    fs::write(&entry, format!("{starts}\n{fails}")).unwrap();
    assert!(load_edits(&mut rt));
    assert!(shows(&rt, "Edited on disk"));

    fs::write(&entry, starts).unwrap();
    assert!(load_edits(&mut rt));
    assert!(shows(&rt, "Automations"));

    fs::remove_dir_all(root).unwrap();
}

fn two_threads() -> Data {
    let row = |id: &str, order: &str| {
        json!({
            "threadId": id, "projectId": "p", "title": format!("Thread {id}"),
            "section": "active", "orderKey": order, "updatedAt": "2026-12-15T10:10:00Z",
            "providerInstanceId": "scripted",
            "modelSelection": {"instanceId": "scripted", "model": "scripted-model"}
        })
    };
    chunk(
        "1",
        json!({
            "kind": "snapshot",
            "rows": [row("t", "a"), row("u", "b")],
            "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
            "olderSettled": []
        }),
    )
}

fn subscribed_thread(sent: &Receiver<Value>) -> Option<String> {
    sent.try_iter()
        .filter_map(|frame| {
            frame["params"]["input"]["threadId"]
                .as_str()
                .map(str::to_owned)
        })
        .last()
}

#[test]
fn an_edit_to_a_live_view_starts_a_new_kernel_session_on_the_thread_that_was_open() {
    let root = checkout();
    let hello = crate::kernel::HelloInfo {
        protocol: 1,
        ..Default::default()
    };
    let mut window = connected_window(
        Kernel::new("unused.sock".into()),
        Some(root.as_path().into()),
    );
    let session = crate::persistent::Session::open(&root.join("desktop-dev.json"));
    window.restore_session(session).unwrap();
    let (first, sent) = channel();
    window.connected(first, hello.clone()).unwrap();
    let mut rt = runtime(window);
    receive(&mut rt, two_threads());
    rt.click("u");
    rt.frame(0.2);
    assert_eq!(subscribed_thread(&sent).as_deref(), Some("u"));

    edit(
        &root,
        "apps/app/views/shell/sidebar.js",
        "label(name, \"body\"",
        "label(\"Edited \" + name, \"body\"",
    );
    edit(
        &root,
        "extensions/threads/views/header.js",
        "module.exports",
        "module.exports.edited = true;\nmodule.exports",
    );
    assert!(load_edits(&mut rt));
    assert!(rt.state.kernel.as_ref().unwrap().writer.is_none());

    offline(&mut rt);
    let (second, sent) = channel();
    rt.update(|window, _| window.connected(second, hello).unwrap());
    receive(&mut rt, two_threads());
    assert_eq!(subscribed_thread(&sent).as_deref(), Some("u"));
    assert!(shows(&rt, "Edited Inbox"));

    drop(rt);
    fs::remove_dir_all(root).unwrap();
}
