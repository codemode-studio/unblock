use super::*;

#[test]
fn live_redraw_frames_do_not_bust_render_cache_via_dispatch_and_patch_ping_pong() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    while rx.try_recv().is_ok() {}
    rt.update(|_, _| {});
    rt.frame(0.016);
    while rx.try_recv().is_ok() {}
    let before_shell_v = rt.state.shell.script.version();
    let before_rows_v = rt.state.rows.script.version();
    let before_shell_m = rt.state.shell.script.metrics();
    let before_rows_m = rt.state.rows.script.metrics();
    for _ in 0..20 {
        rt.update(|_, _| {});
        rt.frame(0.016);
    }
    let after_shell_v = rt.state.shell.script.version();
    let after_rows_v = rt.state.rows.script.version();
    let after_shell_m = rt.state.shell.script.metrics();
    let after_rows_m = rt.state.rows.script.metrics();
    assert_eq!(
        after_rows_v, before_rows_v,
        "redraw frames bumped rows.script.version from {before_rows_v} to {after_rows_v} (rows renders: {} -> {}, shell renders: {} -> {})",
        before_rows_m.renders, after_rows_m.renders, before_shell_m.renders, after_shell_m.renders
    );
    assert_eq!(
        after_shell_v, before_shell_v,
        "redraw frames bumped shell.script.version from {before_shell_v} to {after_shell_v}"
    );
    assert_eq!(
        after_shell_m.renders, before_shell_m.renders,
        "redraw frames re-rendered shell on cache hit ({} -> {})",
        before_shell_m.renders, after_shell_m.renders
    );
    assert_eq!(
        after_rows_m.renders, before_rows_m.renders,
        "redraw frames re-rendered rows on cache hit ({} -> {})",
        before_rows_m.renders, after_rows_m.renders
    );
    assert_eq!(
        after_rows_m.vm_calls, before_rows_m.vm_calls,
        "redraw frames ran unnecessary rows VM calls ({} -> {})",
        before_rows_m.vm_calls, after_rows_m.vm_calls
    );
    assert_eq!(
        after_shell_m.vm_calls, before_shell_m.vm_calls,
        "redraw frames ran unnecessary shell VM calls ({} -> {})",
        before_shell_m.vm_calls, after_shell_m.vm_calls
    );
}

#[test]
fn view_slot_invalidates_cached_drawing_when_motion_reveal_completes() {
    let shell_src = r#"
        const { col, slot } = require("./view");
        module.exports = {
            render(view, chrome) {
                return col({ w: "full", h: "full" }, [
                    slot({ name: "thread.content", id: "list-slot", input: { active: true } }),
                ]);
            },
        };
    "#;
    let rows_src = r#"
        const { col, label, virtualRows } = require("./view");
        let items = ["row-head", "row-tail"];
        let renderCount = 0;
        let lastPreparedCount = 0;
        module.exports = {
            changes() { return null; },
            expand(count) {
                const next = ["row-head"];
                for (let i = 0; i < count; i++) next.push("row-mid-" + i);
                next.push("row-tail");
                items = next;
            },
            stats() {
                return { renderCount, lastPreparedCount };
            },
            thread() {
                renderCount++;
                const snapshot = items;
                const list = {
                    key: "staged-list",
                    scrollY: false,
                    count: snapshot.length,
                    estimatedRowHeight: 40,
                    rowKey: (i) => snapshot[i],
                    renderRow: (i) => label(snapshot[i], "body", { key: snapshot[i], h: 40 }),
                };
                const node = virtualRows({ w: "full", grow: 1, minH: 0 }, list);
                return col({ w: "full", h: "full" }, [node]);
            },
        };
    "#;
    let theme = Theme::fixture();
    let rows = Rc::new(View::load(
        "threads",
        Sources::single(rows_src),
        theme,
        None,
    ));
    let renderer = rows.clone();
    let slot = HostNode::new("slot", move |args| {
        let key = args.string("id").ok_or("Missing slot id")?;
        Ok(renderer.slot("thread", key, &[args.data("input").ok_or("Missing input")?]))
    })
    .props(|p| matches!(p, "name" | "id" | "input"));
    let shell = View::load("shell", Sources::single(shell_src), theme, Some(slot));
    let s = spec();
    let mut rt = Runtime::new(
        Window::from_views(shell, rows, None),
        s.view,
        (1440., 400.),
        Env::new(false, 1.),
    );
    rt.poll = s.poll;
    rt.on_key = s.on_key;
    rt.frame(0.);

    rt.update(|w, _| w.rows.script.call("expand", [Data::Number(40.)]).unwrap());
    rt.frame(0.016);
    let before_renders = rt.state.rows.script.metrics().renders;
    let rev_before = rt.state.rows.motion.revision();
    rt.frame(0.2);
    rt.frame(0.016);
    let rev_after = rt.state.rows.motion.revision();
    assert!(
        rev_after > rev_before,
        "expected reveal timer to bump rows.motion.revision ({rev_before} -> {rev_after})"
    );
    let after_renders = rt.state.rows.script.metrics().renders;
    assert!(
        after_renders > before_renders,
        "View::slot returned stale cached trimmed drawing after rows.motion.revision bumped ({before_renders} -> {after_renders})"
    );
}

#[test]
fn dispatch_drains_frames_enqueued_during_resize_render() {
    let shell_src = r#"
        const { col, slot } = require("./view");
        module.exports = {
            drain() { return []; },
            render(view, chrome) {
                return col({ w: "full", h: "full" }, [
                    slot({ name: "thread.content", id: "main", input: { width: chrome.width } }),
                ]);
            },
        };
    "#;
    let rows_src = r#"
        const { col } = require("./view");
        const outgoing = [];
        let lastWidth = null;
        module.exports = {
            changes() { return null; },
            drain() { return outgoing.splice(0); },
            thread(view, input) {
                if (lastWidth !== null && input.width !== lastWidth) {
                    outgoing.push({ id: "resize-1", method: "command.invoke", params: { id: "test.resize", input: { width: input.width } } });
                }
                lastWidth = input.width;
                return col({ w: "full", h: "full" }, []);
            },
        };
    "#;
    let theme = Theme::fixture();
    let rows = Rc::new(View::load(
        "threads",
        Sources::single(rows_src),
        theme,
        None,
    ));
    let renderer = rows.clone();
    let slot = HostNode::new("slot", move |args| {
        let key = args.string("id").ok_or("Missing slot id")?;
        Ok(renderer.slot("thread", key, &[args.data("input").ok_or("Missing input")?]))
    })
    .props(|p| matches!(p, "name" | "id" | "input"));
    let shell = View::load("shell", Sources::single(shell_src), theme, Some(slot));
    let mut kernel = Kernel::new("unused.sock".into());
    let (tx, rx) = channel();
    kernel.writer = Some(tx);
    let mut rt = runtime(Window::from_views(shell, rows, Some(kernel)));
    rt.update(|_, _| {});
    rt.frame(0.016);
    assert!(rx.try_recv().is_err());
    rt.set_viewport((1100., 800.), 1.);
    rt.frame(0.016);
    let frame = rx
        .try_recv()
        .expect("resize-triggered outgoing frame was blocked by dispatch version gate");
    assert_eq!(frame["id"], "resize-1");
    assert_eq!(frame["params"]["input"]["width"].as_f64(), Some(1100.0));
}

#[test]
fn dispatch_drains_frames_enqueued_during_motion_reveal_render() {
    let shell_src = r#"
        const { col, slot } = require("./view");
        module.exports = {
            drain() { return []; },
            render() {
                return col({ w: "full", h: "full" }, [
                    slot({ name: "thread.content", id: "main", input: { active: true } }),
                ]);
            },
        };
    "#;
    let rows_src = r#"
        const { col, label, virtualRows } = require("./view");
        const outgoing = [];
        let items = ["head", "tail"];
        let expanded = false;
        let renders = 0;
        module.exports = {
            changes() { return null; },
            drain() { return outgoing.splice(0); },
            expand() {
                expanded = true;
                const next = ["head"];
                for (let i = 0; i < 40; i++) next.push("mid-" + i);
                next.push("tail");
                items = next;
            },
            thread() {
                renders++;
                const snapshot = items;
                const list = {
                    key: "reveal-dispatch-list",
                    scrollY: false,
                    count: snapshot.length,
                    estimatedRowHeight: 40,
                    rowKey: (i) => snapshot[i],
                    renderRow: (i) => label(snapshot[i], "body", { key: snapshot[i], h: 40 }),
                };
                const node = virtualRows({ w: "full", grow: 1, minH: 0 }, list);
                if (expanded && renders >= 3) {
                    outgoing.push({ id: "reveal-1", method: "command.invoke", params: { id: "test.reveal", input: { renders } } });
                }
                return col({ w: "full", h: "full" }, [node]);
            },
        };
    "#;
    let theme = Theme::fixture();
    let rows = Rc::new(View::load(
        "threads",
        Sources::single(rows_src),
        theme,
        None,
    ));
    let renderer = rows.clone();
    let slot = HostNode::new("slot", move |args| {
        let key = args.string("id").ok_or("Missing slot id")?;
        Ok(renderer.slot("thread", key, &[args.data("input").ok_or("Missing input")?]))
    })
    .props(|p| matches!(p, "name" | "id" | "input"));
    let shell = View::load("shell", Sources::single(shell_src), theme, Some(slot));
    let mut kernel = Kernel::new("unused.sock".into());
    let (tx, rx) = channel();
    kernel.writer = Some(tx);
    let s = spec();
    let mut rt = Runtime::new(
        Window::from_views(shell, rows, Some(kernel)),
        s.view,
        (1440., 400.),
        Env::new(false, 1.),
    );
    rt.poll = s.poll;
    rt.on_key = s.on_key;
    rt.frame(0.);
    rt.update(|w, _| w.rows.script.call("expand", []).unwrap());
    rt.frame(0.016);
    assert!(rx.try_recv().is_err());
    rt.frame(0.2);
    rt.frame(0.016);
    let frame = rx
        .try_recv()
        .expect("motion-reveal outgoing frame was blocked by dispatch version gate");
    assert_eq!(frame["id"], "reveal-1");
}

#[cfg(unix)]
#[test]
fn live_picked_symlink_uploads_regular_target_and_rejects_dir_symlink() {
    use base64::Engine;
    use std::os::unix::fs::symlink;
    use std::sync::Arc;

    let dir =
        std::path::PathBuf::from(format!("../../.scratch/unb-win-sym-{}", std::process::id()));
    std::fs::create_dir_all(dir.parent().unwrap()).unwrap();
    std::fs::create_dir(&dir).unwrap();
    let dir = dir.canonicalize().unwrap();
    let real_file = dir.join("note.txt");
    std::fs::write(&real_file, b"symlink attachment payload").unwrap();
    let file_link = dir.join("linked-note.txt");
    symlink(&real_file, &file_link).unwrap();
    let subdir = dir.join("sub");
    std::fs::create_dir(&subdir).unwrap();
    let dir_link = dir.join("linked-dir");
    symlink(&subdir, &dir_link).unwrap();

    let (mut rt, rx) = live_draft();
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(Arc::new(move || {
            let _ = wake.send(());
        }));
    });
    rt.click("attach");
    rt.frame(0.1);
    rt.resolve_file_dialog_files(Some(vec![dir_link, file_link]))
        .unwrap();
    rt.frame(0.1);
    let next = |rt: &mut Runtime<Window>| loop {
        if let Ok(request) = rx.try_recv() {
            return request;
        }
        ready
            .recv_timeout(std::time::Duration::from_secs(3))
            .expect("file worker did not wake Rune");
        rt.frame(0.1);
    };
    let begin = next(&mut rt);
    assert_eq!(begin["params"]["id"], "threads.attachmentBegin");
    assert_eq!(begin["params"]["input"]["name"], "linked-note.txt");
    assert_eq!(begin["params"]["input"]["mimeType"], "text/plain");
    reply(
        &mut rt,
        &begin,
        json!({"attachmentId":"upload-sym","missing":[0]}),
    );
    let chunk = next(&mut rt);
    assert_eq!(chunk["params"]["id"], "threads.attachmentChunk");
    assert_eq!(
        chunk["params"]["input"]["data"],
        base64::engine::general_purpose::STANDARD.encode(b"symlink attachment payload")
    );
    reply(&mut rt, &chunk, json!({"missing":0}));
    let finish = next(&mut rt);
    assert_eq!(finish["params"]["id"], "threads.attachmentFinish");
    reply(
        &mut rt,
        &finish,
        json!({"attachment":{"name":"linked-note.txt","id":"upload-sym","type":"file"}}),
    );
    assert!(rt.find("attachment-0").is_some());
    assert!(
        rt.find("attachment-error").is_some(),
        "directory symlink in the same batch should still report a regular-file error"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn modifiers_stay_live_only_when_no_action_changes_and_work_in_fixture_mode() {
    let size = spec().size;
    let mut fixture = app(None).headless_runtime(size, Env::new(true, 1.));
    fixture.frame(0.);
    fixture.frame(0.016);
    let live_only_before = fixture.live_only_events();
    let shell_before = fixture.state.shell.script.metrics().renders;
    let rows_before = fixture.state.rows.script.metrics().renders;
    fixture.physical_input(rune::PhysicalInput::Modifiers(rune::Mods {
        shift: true,
        ..Default::default()
    }));
    fixture.frame(0.016);
    assert!(!fixture.state.primary);
    assert!(
        fixture.live_only_events() > live_only_before,
        "non-primary modifier press should stay live_only"
    );
    let live_only_mid = fixture.live_only_events();
    fixture.physical_input(rune::PhysicalInput::Modifiers(rune::Mods {
        cmd: true,
        ..Default::default()
    }));
    fixture.frame(0.016);
    assert!(
        fixture.state.primary,
        "fixture app must receive primary modifier updates via on_modifiers"
    );
    assert!(
        fixture.live_only_events() > live_only_mid,
        "primary modifier press with empty composer should stay live_only"
    );
    fixture.physical_input(rune::PhysicalInput::Modifiers(rune::Mods::default()));
    fixture.frame(0.016);
    assert!(!fixture.state.primary);
    assert_eq!(fixture.state.shell.script.metrics().renders, shell_before);
    assert_eq!(fixture.state.rows.script.metrics().renders, rows_before);

    let mut live_rt = app(Some("unused.sock".into())).headless_runtime(size, Env::new(true, 1.));
    live_rt.frame(0.);
    live_rt.physical_input(rune::PhysicalInput::Modifiers(rune::Mods {
        cmd: true,
        ..Default::default()
    }));
    live_rt.frame(0.016);
    assert!(live_rt.state.primary);
    live_rt.physical_input(rune::PhysicalInput::Modifiers(rune::Mods::default()));
    live_rt.frame(0.016);
    assert!(!live_rt.state.primary);
}
