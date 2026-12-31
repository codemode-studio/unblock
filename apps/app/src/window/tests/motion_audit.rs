use super::*;

fn rect_of(rt: &Runtime<Window>, key: &str) -> Option<[f32; 4]> {
    rt.elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
        .map(|e| e.rect)
}

/// Presses without `Runtime::click`, which first moves a list that follows its end back there.
pub(super) fn tap(rt: &mut Runtime<Window>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("tap missing {key}"));
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
}

fn tap_point(rt: &mut Runtime<Window>, x: f32, y: f32) {
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
}

fn send_key(rt: &mut Runtime<Window>, key: rune::Key, mods: rune::Mods) {
    let ev = rune::KeyEvent { key, mods };
    rt.key(ev.clone());
    rt.key_up(ev);
}

fn next_rpc(rx: &Receiver<Value>, expected: &str) -> Value {
    for f in rx.try_iter() {
        if f["params"]["id"] == expected {
            return f;
        }
    }
    panic!("missing rpc {expected}");
}

#[test]
fn modal_escape_mid_open_and_reopen_mid_exit_reverse_without_backward_dip() {
    let (mut rt, rx) = live_runtime();
    let _stream = connect(&mut rt, &rx);
    sidebar_change(
        &mut rt,
        json!({
            "kind": "snapshot",
            "rows": [
                {"threadId":"t","projectId":"p","title":"Live","section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z","providerInstanceId":"scripted"},
                {"threadId":"t2","projectId":"p","title":"Second","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:09:00Z","providerInstanceId":"scripted"}
            ],
            "projects": [{"id":"p","workspaceRoot":"/repo","title":"Project"}],
            "olderSettled": []
        }),
    );
    rt.frame(0.5);

    for (label, frames) in [("30%", 8usize), ("70%", 18usize)] {
        rt.click("spaces");
        rt.frame(0.2);
        tap(&mut rt, "open-settings");
        for _ in 0..frames {
            rt.frame(1. / 165.);
        }
        let op_before = rt.presented("modal-layer").expect("modal open").1;
        let sc_before = rt
            .presented_pose("page-settings")
            .expect("dialog open")
            .scale();
        assert!(
            op_before > 0.1 && op_before < 0.99,
            "{label}: expected mid-open opacity, got {op_before}"
        );

        send_key(&mut rt, rune::Key::Escape, rune::Mods::default());
        let mut prev_op = op_before;
        let mut prev_sc = sc_before;
        for step in 0..8 {
            rt.frame(1. / 165.);
            if let Some((_, op)) = rt.presented("modal-layer") {
                assert!(
                    op <= prev_op + 1e-4,
                    "{label} step {step}: modal opacity rose after Escape ({prev_op} -> {op})"
                );
                prev_op = op;
            }
            if let Some(pose) = rt.presented_pose("page-settings") {
                let sc = pose.scale();
                assert!(
                    sc <= prev_sc + 1e-4,
                    "{label} step {step}: modal scale grew after Escape ({prev_sc} -> {sc})"
                );
                prev_sc = sc;
            }
        }
        assert_eq!(
            focused(&rt).as_deref(),
            Some("spaces"),
            "{label}: Escape mid-open must return focus to trigger"
        );
        rt.frame(0.4);
    }

    let t2_pos = rt.find("t2").unwrap();
    rt.click("spaces");
    rt.frame(0.2);
    rt.click("open-settings");
    rt.frame(0.3);
    send_key(&mut rt, rune::Key::Escape, rune::Mods::default());
    rt.frame(0.03);
    assert!(
        rt.elements()
            .iter()
            .any(|e| e.key.as_deref() == Some("modal-layer") && e.exiting),
        "modal should still be exiting at 30ms"
    );
    tap_point(&mut rt, t2_pos.0, t2_pos.1);
    rt.frame(0.05);
    assert!(
        rt.find("selection-t2").is_some(),
        "exiting modal scrim must not swallow clicks behind it"
    );

    rt.frame(0.4);
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.3);
    send_key(&mut rt, rune::Key::Escape, rune::Mods::default());
    for _ in 0..6 {
        rt.frame(1. / 165.);
    }
    let mid_exit_op = rt.presented("modal-layer").expect("mid-exit modal").1;
    tap(&mut rt, "spaces");
    rt.frame(1. / 165.);
    tap(&mut rt, "open-settings");
    let mut prev_op = rt.presented("modal-layer").map(|(_, o)| o).unwrap_or(0.);
    assert!(
        prev_op >= mid_exit_op - 0.15,
        "reopen mid-exit snapped opacity down too far: {mid_exit_op} -> {prev_op}"
    );
    for step in 0..8 {
        rt.frame(1. / 165.);
        let op = rt.presented("modal-layer").expect("reopened modal").1;
        assert!(
            op >= prev_op - 1e-4,
            "step {step}: reopened modal opacity dropped mid-revive ({prev_op} -> {op})"
        );
        prev_op = op;
    }
}

#[test]
fn sidebar_panel_popovers_and_folds_interrupt_smoothly() {
    {
        let mut rt = desktop_runtime();
        rt.frame(0.5);
        tap(&mut rt, "toggle");
        for _ in 0..8 {
            rt.frame(1. / 165.);
        }
        let mut max_step = 0f32;
        let mut prev = rt.presented("sidebar-clip").map(|(r, _)| r[2]);
        for _ in 0..5 {
            tap(&mut rt, "toggle");
            for _ in 0..8 {
                rt.frame(1. / 165.);
                let cur = rt.presented("sidebar-clip").map(|(r, _)| r[2]);
                if let (Some(a), Some(b)) = (prev, cur) {
                    max_step = max_step.max((b - a).abs());
                }
                prev = cur;
            }
        }
        rt.frame(0.6);
        assert!(
            max_step < 25.,
            "sidebar toggle jumped {max_step:.2}px in one 165Hz frame"
        );
        assert_eq!(rt.presented("sidebar-clip").map(|(r, _)| r[2]), Some(280.));
    }

    for section in ["active", "settled"] {
        let mut rt = desktop_runtime();
        rt.frame(0.5);
        let mut max_jump = 0f32;
        let mut prev_y = rt.presented("settled").map(|(r, _)| r[1]);
        for _ in 0..5 {
            tap(&mut rt, section);
            for _ in 0..10 {
                rt.frame(1. / 165.);
                let y = rt.presented("settled").map(|(r, _)| r[1]);
                if let (Some(a), Some(b)) = (prev_y, y) {
                    max_jump = max_jump.max((b - a).abs());
                }
                prev_y = y;
            }
        }
        rt.frame(0.6);
        assert!(
            max_jump < 25.,
            "sidebar section {section} jumped {max_jump:.2}px in one 165Hz frame"
        );
        assert_eq!(rows_stay_apart(&rt.elements()), Ok(()));
    }

    {
        let mut rt = desktop_runtime();
        rt.click("thread-003");
        rt.frame(0.5);
        tap(&mut rt, "right-panel");
        for _ in 0..10 {
            rt.frame(1. / 165.);
        }
        let mut max_step = 0f32;
        let mut prev = rt.presented("panel-clip").map(|(r, _)| r[2]);
        for _ in 0..5 {
            tap(&mut rt, "right-panel");
            for _ in 0..8 {
                rt.frame(1. / 165.);
                let cur = rt.presented("panel-clip").map(|(r, _)| r[2]);
                if let (Some(a), Some(b)) = (prev, cur) {
                    max_step = max_step.max((b - a).abs());
                }
                prev = cur;
            }
        }
        rt.frame(0.6);
        assert!(
            max_step < 30.,
            "right panel jumped {max_step:.2}px in one 165Hz frame"
        );
    }

    {
        let mut rt = desktop_runtime();
        rt.click("thread-003");
        rt.frame(0.5);
        for (trigger, menu, expected_focus) in [
            ("developer", "developer-menu", "developer"),
            ("spaces", "spaces-menu", "spaces"),
            ("thread-options", "thread-menu", "thread-options"),
            ("model", "model-menu", "composer-thread-003"),
        ] {
            if rt.find(trigger).is_none() {
                continue;
            }
            tap(&mut rt, trigger);
            rt.frame(0.03);
            send_key(&mut rt, rune::Key::Escape, rune::Mods::default());
            rt.frame(0.016);
            assert!(
                rt.find(menu).is_none(),
                "{menu} must close on mid-open Escape"
            );
            assert_eq!(
                focused(&rt).as_deref(),
                Some(expected_focus),
                "{trigger} Escape must restore focus to {expected_focus}"
            );
            rt.frame(0.2);
        }

        let fold_key = rt
            .elements()
            .into_iter()
            .find(|e| {
                e.key
                    .as_deref()
                    .is_some_and(|k| k.starts_with("tools-") || k.starts_with("fold-"))
            })
            .and_then(|e| e.key);
        if let Some(k) = fold_key {
            let mut max_jump = 0f32;
            let mut prev = rt.presented(&k).map(|(r, _)| r[1]);
            for _ in 0..5 {
                tap(&mut rt, &k);
                for _ in 0..10 {
                    rt.frame(1. / 165.);
                    let cur = rt.presented(&k).map(|(r, _)| r[1]);
                    if let (Some(a), Some(b)) = (prev, cur) {
                        max_jump = max_jump.max((b - a).abs());
                    }
                    prev = cur;
                }
            }
            rt.frame(0.5);
            assert!(
                max_jump < 25.,
                "transcript fold {k} jumped {max_jump:.2}px in one 165Hz frame"
            );
        }
    }
}

#[test]
fn elapsed_timer_uses_tabular_numerals_with_zero_digit_jitter() {
    let (mut rt, _, _) = active_thread();
    let mut main_widths = Vec::new();
    let mut sidebar_widths = Vec::new();
    for _ in 0..12 {
        let e = element(&rt, "working-elapsed");
        let s = element(&rt, "elapsed-t");
        let text = e.text.unwrap();
        main_widths.push((text.len(), e.rect[2]));
        sidebar_widths.push((text.len(), s.rect[2]));
        rt.frame(1.0);
    }
    let max_delta = |samples: &[(usize, f32)]| -> f32 {
        let mut worst = 0f32;
        for a in samples {
            for b in samples {
                if a.0 == b.0 {
                    worst = worst.max((a.1 - b.1).abs());
                }
            }
        }
        worst
    };
    let main_jitter = max_delta(&main_widths);
    let side_jitter = max_delta(&sidebar_widths);
    assert!(
        main_jitter < 0.01,
        "working-elapsed jittered {main_jitter:.3}px across equal-length timestamps"
    );
    assert!(
        side_jitter < 0.01,
        "sidebar elapsed-t jittered {side_jitter:.3}px across equal-length timestamps"
    );
}

#[test]
fn interactive_transitions_and_async_loads_cause_zero_layout_shift() {
    // 1. Settings filter '/' -> clear button
    {
        let (mut rt, rx) = live_runtime();
        let _stream = connect(&mut rt, &rx);
        workspace_action(&mut rt, "open-settings");
        rt.frame(0.4);
        let before = rect_of(&rt, "settings-filter").unwrap();
        rt.click("settings-filter");
        rt.paste("a");
        rt.frame(0.1);
        let after = rect_of(&rt, "settings-filter").unwrap();
        assert_eq!(before, after, "settings-filter shifted on first keystroke");
    }

    // 2. Developer Tools menu tab switching (menu height/y + badge x)
    {
        let mut rt = desktop_runtime();
        rt.frame(0.4);
        rt.click("developer");
        rt.frame(0.3);
        let base_menu = rect_of(&rt, "developer-menu").unwrap();
        let base_badge = rt
            .elements()
            .into_iter()
            .find(|e| e.text.as_deref() == Some("Fixture"))
            .unwrap()
            .rect;
        for tab in [
            "dev-tab-kernel",
            "dev-tab-mcp",
            "dev-tab-state",
            "dev-tab-perf",
        ] {
            rt.click(tab);
            rt.frame(0.2);
            let menu = rect_of(&rt, "developer-menu").unwrap();
            let badge = rt
                .elements()
                .into_iter()
                .find(|e| e.text.as_deref() == Some("Fixture"))
                .unwrap()
                .rect;
            assert_eq!(menu, base_menu, "developer-menu shifted on {tab}");
            assert_eq!(badge, base_badge, "Fixture badge shifted on {tab}");
        }
    }

    // 3. Providers async load (`provider-panes` y must stay rock solid)
    {
        let (mut rt, rx) = live_header();
        workspace_action(&mut rt, "open-settings");
        rt.frame(0.2);
        let list = next_rpc(&rx, "settings.list");
        let ui = next_rpc(&rx, "settings.ui");
        for (name, value) in [
            (
                "machines.status",
                json!({"machine":"local","name":"Studio"}),
            ),
            ("spaces.current", json!({"space":{"name":"Personal"}})),
            ("machines.links", json!({"links":[]})),
        ] {
            reply(&mut rt, &next_rpc(&rx, name), value);
        }
        reply(&mut rt, &list, json!([]));
        reply(
            &mut rt,
            &ui,
            json!({
                "pages": [
                    {"id":"general","extensionId":"core","title":"General","icon":"settings","navGroup":"General","order":10},
                    {"id":"providers","extensionId":"threads","view":"threads.settings.providers","title":"Providers","icon":"agent","navGroup":"Workspace","order":120}
                ]
            }),
        );
        rt.click("settings-nav-providers");
        rt.frame(0.2);
        let before = rect_of(&rt, "provider-panes").unwrap();
        reply(
            &mut rt,
            &next_rpc(&rx, "threads.providers"),
            json!([
                {"id":"local-codex","name":"Codex","driver":"codex","available":true,"models":[{"slug":"gpt-5","name":"GPT-5"}]}
            ]),
        );
        let after = rect_of(&rt, "provider-panes").unwrap();
        assert_eq!(before, after, "provider-panes jumped when providers loaded");
    }

    // 4. Setup async spaces.current load (`Machines` header y must stay rock solid)
    {
        let (mut rt, rx) = live_runtime();
        let _stream = connect(&mut rt, &rx);
        workspace_action(&mut rt, "open-setup");
        rt.frame(0.3);
        let before = rt
            .elements()
            .into_iter()
            .find(|e| e.text.as_deref() == Some("Machines"))
            .unwrap()
            .rect;
        reply(
            &mut rt,
            &next_rpc(&rx, "spaces.current"),
            json!({"space":{"id":"default","name":"Personal"}}),
        );
        let after = rt
            .elements()
            .into_iter()
            .find(|e| e.text.as_deref() == Some("Machines"))
            .unwrap()
            .rect;
        assert_eq!(
            before, after,
            "Setup Machines section jumped on spaces.current load"
        );
    }

    // 5. Markdown code block header Wrap -> Wrapped / Copy -> Copied
    {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[
                {"item":{"id":"u","type":"user_message","runId":"r","text":"Show code"}},
                {"item":{"id":"a","type":"assistant_message","runId":"r","text":"```rust\nfn main() { println!(\"hello\"); }\n```"}}
            ]}}),
        );
        rt.frame(0.3);
        let btns = |rt: &Runtime<Window>| -> Vec<(String, [f32; 4])> {
            rt.elements()
                .into_iter()
                .filter(|e| {
                    e.role == "button"
                        && matches!(
                            e.label.as_deref(),
                            Some("Copy" | "Wrap" | "Wrapped" | "Copied")
                        )
                })
                .map(|e| (e.label.unwrap(), e.rect))
                .collect()
        };
        let b0 = btns(&rt);
        let wrap_r = b0.iter().find(|(l, _)| l == "Wrap").unwrap().1;
        let copy_r = b0.iter().find(|(l, _)| l == "Copy").unwrap().1;
        tap_point(
            &mut rt,
            wrap_r[0] + wrap_r[2] * 0.5,
            wrap_r[1] + wrap_r[3] * 0.5,
        );
        rt.frame(0.1);
        let b1 = btns(&rt);
        assert_eq!(
            b1.iter().find(|(l, _)| l == "Wrapped").unwrap().1,
            wrap_r,
            "Wrap->Wrapped shifted"
        );
        assert_eq!(
            b1.iter().find(|(l, _)| l == "Copy").unwrap().1,
            copy_r,
            "Copy shifted on Wrap click"
        );
        tap_point(
            &mut rt,
            copy_r[0] + copy_r[2] * 0.5,
            copy_r[1] + copy_r[3] * 0.5,
        );
        rt.frame(0.1);
        let b2 = btns(&rt);
        assert_eq!(
            b2.iter().find(|(l, _)| l == "Wrapped").unwrap().1,
            wrap_r,
            "Wrapped shifted on Copy click"
        );
        assert_eq!(
            b2.iter().find(|(l, _)| l == "Copied").unwrap().1,
            copy_r,
            "Copy->Copied shifted"
        );
    }

    // 6. Inbox source tabs switching (zero weight shift)
    {
        let (mut rt, rx) = live_header();
        rt.click("Inbox");
        rt.frame(0.2);
        let list = next_rpc(&rx, "inbox.list");
        reply(
            &mut rt,
            &list,
            json!({
                "items": [
                    {
                        "id": "gh:1", "source": "source-control", "account": "github.com/donnes",
                        "kind": "pull_request", "number": 48, "title": "PR",
                        "url": "https://github.com/donnes/unblock/pull/48", "project": "p",
                        "repository": "donnes/unblock", "state": "open", "reason": "review_requested",
                        "updatedAt": "2026-12-15T10:00:00Z", "seenAt": null, "snoozedUntil": null,
                        "doneAt": null, "goneAt": null, "ref": "unblock#48"
                    }
                ],
                "sources": [
                    {"id": "source-control", "label": "GitHub", "unread": 1},
                    {"id": "linear", "label": "Linear", "unread": 0}
                ]
            }),
        );
        let tabs = |rt: &Runtime<Window>| -> Vec<(String, [f32; 4])> {
            rt.elements()
                .into_iter()
                .filter(|e| {
                    e.key
                        .as_deref()
                        .is_some_and(|k| k.starts_with("inbox-source-"))
                })
                .map(|e| (e.key.unwrap(), e.rect))
                .collect()
        };
        let before = tabs(&rt);
        rt.click("inbox-source-github");
        rt.frame(0.2);
        let after = tabs(&rt);
        assert_eq!(before, after, "Inbox source tabs shifted on selection");
    }

    // 7. Multi-step question stepBar switching (zero weight shift)
    {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[{"id":"r","ordinal":1,"status":"waiting"}],"visibleTurnItems":[
                {"item":{"id":"u","type":"user_message","runId":"r","text":"Ask"}},
                {"item":{"id":"q","type":"user_input_request","requestId":"req-q","status":"waiting","runId":"r","questions":[
                    {"id":"q1","header":"Database","question":"Pick DB","options":[{"label":"Postgres"}]},
                    {"id":"q2","header":"Framework","question":"Pick FW","options":[{"label":"Effect"}]}
                ]}}
            ]}}),
        );
        rt.frame(0.2);
        let steps = |rt: &Runtime<Window>| -> Vec<(String, [f32; 4])> {
            rt.elements()
                .into_iter()
                .filter(|e| {
                    e.key
                        .as_deref()
                        .is_some_and(|k| k.starts_with("request-step-"))
                })
                .map(|e| (e.key.unwrap(), e.rect))
                .collect()
        };
        let before = steps(&rt);
        rt.click("request-step-1");
        rt.frame(0.1);
        let after = steps(&rt);
        assert_eq!(
            before, after,
            "Question stepBar buttons shifted on step switch"
        );
    }
}

#[test]
fn rows_updates_hovers_and_shimmer_skip_shell_redraws() {
    let counts = |rt: &Runtime<Window>| {
        (
            rt.state.shell.drawn(),
            rt.state.rows.drawn(),
            rt.state.shell.script.metrics().vm_calls,
            rt.state.rows.script.metrics().vm_calls,
        )
    };

    // 1. Streaming 20 text deltas in rows -> ZERO shell redraws!
    {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[{"id":"r","ordinal":1,"status":"running"}],"visibleTurnItems":[
                {"item":{"id":"u","type":"user_message","runId":"r","text":"Write story"}},
                {"item":{"id":"a","type":"assistant_message","runId":"r","text":"Once"}}
            ]}}),
        );
        rt.frame(0.2);
        let before = counts(&rt);
        for i in 0..20 {
            rt.update(|s, _| {
                s.thread_frame(chunk(
                    &stream,
                    json!({"kind":"event","event":{"type":"turn-item.updated","payload":{"id":"a","type":"assistant_message","runId":"r","text":format!("Once upon a time {i} ")}}}),
                ))
                .unwrap();
            });
            rt.frame(1. / 60.);
        }
        let after = counts(&rt);
        assert_eq!(
            after.0 - before.0,
            0,
            "streaming deltas must not redraw shell"
        );
        assert_eq!(
            after.2 - before.2,
            0,
            "streaming deltas must not call shell VM"
        );
    }

    // 2. Model picker open + Escape -> ZERO shell redraws!
    {
        let mut rt = desktop_runtime();
        rt.click("thread-003");
        rt.pointer_move(600., 400.);
        rt.frame(0.4);
        let before = counts(&rt);
        tap(&mut rt, "model");
        rt.frame(0.016);
        send_key(&mut rt, rune::Key::Escape, rune::Mods::default());
        rt.frame(0.016);
        let after = counts(&rt);
        assert_eq!(
            after.0 - before.0,
            0,
            "model picker toggle must not redraw shell"
        );
        assert_eq!(
            after.2 - before.2,
            0,
            "model picker toggle must not call shell VM"
        );
    }

    // 3. Markdown code Copy click -> ZERO shell redraws!
    {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[
                {"item":{"id":"u","type":"user_message","runId":"r","text":"Show code"}},
                {"item":{"id":"a","type":"assistant_message","runId":"r","text":"```rust\nfn main() {}\n```"}}
            ]}}),
        );
        rt.frame(0.3);
        let copy_r = rt
            .elements()
            .into_iter()
            .find(|e| e.role == "button" && e.label.as_deref() == Some("Copy"))
            .unwrap()
            .rect;
        let before = counts(&rt);
        tap_point(
            &mut rt,
            copy_r[0] + copy_r[2] * 0.5,
            copy_r[1] + copy_r[3] * 0.5,
        );
        rt.frame(0.016);
        let after = counts(&rt);
        assert_eq!(after.0 - before.0, 0, "code copy must not redraw shell");
        assert_eq!(after.2 - before.2, 0, "code copy must not call shell VM");
    }

    // 4. Hovering a waitsOnYou sidebar row -> ZERO shell or rows redraws!
    {
        let mut rt = desktop_runtime();
        rt.frame(0.4);
        let key = rt
            .elements()
            .into_iter()
            .find_map(|e| {
                e.key
                    .as_deref()
                    .and_then(|k| k.strip_prefix("needs-you-"))
                    .map(str::to_owned)
            })
            .expect("the desktop fixture shows a thread that waits on you");
        {
            let (x, y) = rt.find(&key).unwrap();
            let before = counts(&rt);
            rt.pointer_move(x, y);
            rt.frame(1. / 60.);
            rt.pointer_move(600., 400.);
            rt.frame(1. / 60.);
            let after = counts(&rt);
            assert_eq!(
                after.0 - before.0,
                0,
                "hovering waitsOnYou row must not redraw shell"
            );
            assert_eq!(
                after.1 - before.1,
                0,
                "hovering waitsOnYou row must not redraw rows"
            );
        }
    }

    // 5. Shimmer 60 frames @ 165Hz -> ZERO JS redraws!
    {
        let (mut rt, _, _) = active_thread();
        let before = counts(&rt);
        for _ in 0..60 {
            rt.frame(1. / 165.);
        }
        let after = counts(&rt);
        assert_eq!(after.0 - before.0, 0);
        assert_eq!(after.1 - before.1, 0);
    }
}

#[test]
fn media_loaded_for_a_window_on_another_thread_redraws_nothing_here() {
    let mut rt = desktop_runtime();
    rt.frame(0.4);
    let drawn = |window: &Window| (window.shell.drawn(), window.rows.drawn());
    let load_elsewhere = || {
        std::thread::spawn(|| {
            let (decoded, woken) = channel();
            crate::images::set_waker(std::sync::Arc::new(move || {
                let _ = decoded.send(());
            }));
            let images = crate::images::revision();
            crate::images::resolve_image("provider-icon://antigravity", None).unwrap();
            while crate::images::revision() == images {
                woken.recv().unwrap();
            }
        })
        .join()
        .unwrap();
    };
    let (before, after) = across_a_quiet_frame(&mut rt, drawn, load_elsewhere);
    assert_eq!(after, before);
}

#[test]
fn cross_app_elevation_geometry_and_composer_spacing() {
    // 1. Settings header: Machine selector and Close button share 32px height,
    //    and page-settings outer shell never clips its own overlay shadow.
    {
        let (mut rt, rx) = live_header();
        workspace_action(&mut rt, "open-settings");
        rt.frame(0.3);
        let list_req = next_rpc(&rx, "settings.list");
        let ui_req = next_rpc(&rx, "settings.ui");
        let links_req = next_rpc(&rx, "machines.links");
        reply(&mut rt, &list_req, json!({"settings": []}));
        reply(
            &mut rt,
            &ui_req,
            json!({
                "pages": [
                    {"id":"general","extensionId":"settings","title":"General","icon":"settings","order":10}
                ],
                "sections": []
            }),
        );
        reply(&mut rt, &links_req, json!({"links": []}));
        rt.frame(0.3);

        let dialog = element(&rt, "page-settings");
        assert!(
            !dialog.clips,
            "page-settings outer dialog must not clip its own overlay shadow"
        );
        let machine_r = rect(&rt, "settings-machine");
        let close_r = rect(&rt, "workspace-page-close");
        assert!(
            (machine_r[3] - 32.).abs() < 0.5,
            "Settings machine select must be 32px tall, got {}",
            machine_r[3]
        );
        assert!(
            (close_r[3] - machine_r[3]).abs() < 0.5,
            "Settings close button must match the machine select beside it, got {}",
            close_r[3]
        );
    }

    // 2. Developer Tools popover & Right panel must never clip their own shadows.
    {
        let mut rt = desktop_runtime();
        rt.frame(0.4);
        rt.click("developer");
        rt.frame(0.2);
        assert!(
            !element(&rt, "developer-menu").clips,
            "developer-menu must not clip its floating shadow"
        );
        send_key(&mut rt, rune::Key::Escape, rune::Mods::default());
        rt.frame(0.2);

        rt.click("right-panel");
        rt.frame(0.3);
        assert!(
            !element(&rt, "panel").clips,
            "right panel outer shell must not clip its raised shadow"
        );
    }

    {
        let (mut rt, _rx, stream) = active_thread();
        deliver(
            &mut rt,
            &stream,
            json!({"kind": "snapshot", "projection": {"runs": [], "visibleTurnItems": [
                {"item": {"id": "reply", "type": "assistant_message", "runId": "r1",
                    "text": "Scrolling transcript text. ".repeat(600)}}
            ]}}),
        );
        rt.frame(0.3);
        let stage = rect(&rt, "transcript-t-stage");
        rt.wheel(stage[0] + stage[2] * 0.5, stage[1] + stage[3] * 0.5, 420.);
        rt.frame(0.1);
        rt.frame(0.1);

        let composer = rect(&rt, "composer");
        let bottom = composer[1] + composer[3] - stage[1];
        assert_eq!(stage[3] - bottom, 16.);
        let (w, h, pixels) = rt
            .capture_subtree_pixels("transcript-t-stage")
            .unwrap()
            .to_rgba()
            .unwrap();
        let x = (composer[0] - stage[0]) as usize;
        let text_visible = (bottom as usize..h as usize).any(|y| {
            let start = (y * w as usize + x) * 4;
            pixels[start..start + composer[2] as usize * 4]
                .iter()
                .step_by(4)
                .any(|&red| red > 100)
        });
        assert!(
            text_visible,
            "the gap below the composer hides transcript text"
        );
    }

    // Bot delete confirmation & modal geometry invariants:
    //    - bot-delete-confirm displays its "Delete" label (not icon-only)
    //    - modal-new-bot does not clip overlay shadow & footer actions have 4px gap
    //    - bot composer "+" matches the send button
    {
        let (mut rt, rx) = live_header();
        let bot_id = "bot-chief";
        let bot_obj = json!({
            "id": bot_id,
            "name": "Chief of Staff",
            "avatar": {"color": "green"},
            "instructions": "Keep repos healthy.",
            "accessMode": "auto-accept-edits",
            "threadId": "t-bot-1",
            "routines": [],
            "machine": "local"
        });
        list_bots(&mut rt, BOTS_STREAM, json!([bot_obj]));
        rt.frame(0.3);

        rt.click("bot-chief");
        rt.frame(0.3);
        // Drain bot reads
        for f in rx.try_iter() {
            let cmd = f["params"]["id"].as_str().unwrap_or("");
            match cmd {
                "bots.get" => reply(&mut rt, &f, json!({"bot": bot_obj, "notes": ["index.md"]})),
                "bots.activity" => reply(&mut rt, &f, json!({"activities": []})),
                "machines.status" => reply(&mut rt, &f, json!({"name": "donnes-pc"})),
                _ => {}
            }
        }
        rt.frame(0.3);

        // The bot composer's "+" matches the send button
        assert_eq!(
            rect(&rt, "composer-add")[2..],
            rect(&rt, "send-disabled")[2..]
        );

        // Bot inspector panel and cards must not clip their own raised shadows
        assert!(
            !element(&rt, "panel").clips,
            "a bot's panel must not clip its raised shadow"
        );
        assert!(
            !element(&rt, "bot-memory").clips,
            "bot-memory card must not clip its raised shadow"
        );

        // Bot delete confirmation must open a proper modal dialog with "Delete" label
        rt.click("bot-options");
        rt.frame(0.2);
        assert!(
            !element(&rt, "bot-options-menu").clips,
            "menu() outer container must not clip its floating shadow"
        );
        rt.click("bot-delete");
        rt.frame(0.2);
        let dialog = element(&rt, "bot-delete-dialog");
        assert_eq!(dialog.role, "dialog");
        assert!(!dialog.clips);
        let confirm = element(&rt, "bot-delete-confirm");
        assert!(
            rt.elements().iter().any(|e| {
                !e.exiting
                    && e.path.starts_with(&format!("{}/", confirm.path))
                    && e.text.as_deref() == Some("Delete")
            }),
            "bot-delete-confirm must render its 'Delete' label beside the trash icon"
        );
        send_key(&mut rt, rune::Key::Escape, rune::Mods::default());
        rt.frame(0.2);

        // New Bot modal must not clip its overlay shadow and footer buttons must have 4px gap
        rt.click("bot-new");
        rt.frame(0.3);
        assert!(
            !element(&rt, "modal-new-bot").clips,
            "modal-new-bot must not clip its overlay shadow"
        );
        let cancel_r = rect(&rt, "bot-create-cancel");
        let submit_r = rect(&rt, "bot-create-submit");
        assert_eq!(cancel_r[3], 28.);
        assert_eq!(submit_r[3], 28.);
        assert!(
            ((submit_r[0] - (cancel_r[0] + cancel_r[2])) - 4.).abs() < 0.5,
            "New bot footer buttons must have 4px gap"
        );
    }
}

#[test]
fn working_sidebar_updated_at_ticks_skip_shell_and_thread_redraws() {
    let (mut rt, rx) = live_runtime();
    let row = |updated_at: &str, title: &str| {
        json!({
            "threadId": "t",
            "projectId": "p",
            "title": title,
            "section": "working",
            "orderKey": "a0",
            "needsYou": null,
            "unread": false,
            "woke": false,
            "working": true,
            "workingSince": "2026-04-16T09:59:55Z",
            "updatedAt": updated_at,
            "wakesAt": null,
            "settledAt": null,
            "branch": null,
            "worktreePath": "/work/unblock",
            "modelSelection": {"instanceId": "codex", "model": "gpt-5.4"},
            "providerInstanceId": "codex",
            "runtimeMode": "auto-accept-edits",
            "group": null,
        })
    };
    let sidebar = chunk(
        "1",
        json!({
            "kind": "snapshot",
            "rows": [row("2026-04-16T10:00:00Z", "Working task")],
            "projects": [{"id": "p", "title": "Unblock", "workspaceRoot": "/work/unblock"}],
            "olderSettled": [],
        }),
    );
    rt.update(|s, _| s.thread_frame(sidebar).unwrap());
    rt.frame(0.2);
    rt.frame(0.2);
    let _ = rx.try_iter().count();

    let shell_before = rt.state.shell.drawn();
    let rows_before = rt.state.rows.drawn();
    for second in 1..=10 {
        let tick = chunk(
            "1",
            json!({
                "kind": "row.updated",
                "row": row(&format!("2026-04-16T10:00:{second:02}Z"), "Working task"),
            }),
        );
        rt.update(|s, _| s.thread_frame(tick).unwrap());
        rt.frame(1. / 60.);
    }
    assert_eq!(
        rt.state.shell.drawn() - shell_before,
        0,
        "updatedAt-only row.updated on a working thread must not redraw shell"
    );
    assert_eq!(
        rt.state.rows.drawn() - rows_before,
        0,
        "updatedAt-only row.updated on a working thread must not redraw thread slots"
    );

    let renamed = chunk(
        "1",
        json!({
            "kind": "row.updated",
            "row": row("2026-04-16T10:00:11Z", "Renamed task"),
        }),
    );
    rt.update(|s, _| s.thread_frame(renamed).unwrap());
    rt.frame(0.2);
    assert!(
        rt.state.shell.drawn() > shell_before,
        "real sidebar row change must still redraw shell"
    );
    assert!(shows(&rt, "Renamed task"));
}

fn receive_frame(rt: &mut Runtime<Window>, frame: Value) {
    rt.update(|s, _| s.thread_frame(Data::from_json(&frame)).unwrap());
}

#[test]
fn sending_a_new_thread_carries_the_prompt_and_composer_and_shows_work_at_once() {
    for reduced in [false, true] {
        let (mut rt, rx) = live_draft();
        rt.set_system_reduced_motion(reduced);
        rt.click("composer-new");
        rt.paste("First prompt");
        rt.frame(0.3);
        let before = rect(&rt, "composer");
        rt.click("send");
        rt.frame(1. / 60.);
        let timer = rect(&rt, "working-elapsed");
        let landing = element(&rt, "composer").target;
        assert!(landing[1] > before[1] + 200.);

        let mut composer = vec![before[1]];
        let mut prompt = Vec::new();
        for frame in 0..40 {
            if frame == 2 {
                let create = rx.try_iter().next().unwrap();
                receive_frame(
                    &mut rt,
                    json!({"id":create["id"],"result":{"threadId":"fresh"}}),
                );
            }
            if frame == 5 {
                let calls: Vec<_> = rx.try_iter().collect();
                let call = |name: &str| {
                    calls
                        .iter()
                        .find(|c| c["params"]["id"] == name || c["method"] == name)
                        .unwrap()
                };
                let (send, stream) = (call("threads.send"), call("stream.subscribe"));
                let stream = stream["id"].as_str().unwrap();
                let id = &send["params"]["input"]["messageId"];
                receive_frame(
                    &mut rt,
                    json!({"id":send["id"],"result":{"messageId":id,"runId":"run","delivery":"started","status":"starting"}}),
                );
                for item in [
                    json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
                    json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
                        "id":"m","messageId":id,"type":"user_message","runId":"run","text":"First prompt"}}}),
                    json!({"kind":"event","event":{"type":"run.created","payload":{
                        "id":"run","ordinal":1,"status":"running","userMessageId":id,"startedAt":"2020-01-01T00:00:00Z"}}}),
                ] {
                    rt.update(|s, _| s.thread_frame(chunk(stream, item)).unwrap());
                }
            }
            rt.frame(1. / 60.);
            assert_eq!(
                rect(&rt, "working-elapsed")[..2],
                timer[..2],
                "frame {frame}"
            );
            composer.push(rect(&rt, "composer")[1]);
            let bubble = rt
                .find("user-bubble-m")
                .map_or("user-bubble-user-pending", |_| "user-bubble-m");
            prompt.push(rt.presented(bubble).unwrap().0);
        }
        assert!(rt.find("user-bubble-m").is_some());
        let time = element(&rt, "working-elapsed").text.unwrap();
        assert!(
            time.ends_with('s') && !time.contains('m'),
            "counted from the run: {time}"
        );
        let last = prompt.last().unwrap();
        if reduced {
            assert!(composer[1..].iter().all(|y| *y == landing[1]));
            assert!(prompt.iter().all(|at| at == last));
            continue;
        }
        let steps = |line: &[f32]| line.windows(2).map(|w| w[1] - w[0]).collect::<Vec<_>>();
        let rises = prompt.iter().map(|at| -at[1]).collect::<Vec<_>>();
        for line in [steps(&composer), steps(&rises)] {
            assert!(
                line.iter().all(|step| (-0.5..120.).contains(step)),
                "{line:?}"
            );
        }
        assert!(
            prompt[0][0] + 200. < last[0],
            "the prompt starts by the text field"
        );
        assert!((composer.last().unwrap() - landing[1]).abs() < 1.);
    }
}

#[test]
fn a_follow_up_flies_from_the_composer_and_changing_threads_never_does() {
    let (mut rt, rx, stream) = active_thread();
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[{"id":"run","ordinal":1,"status":"completed"}],"visibleTurnItems":[
            {"item":{"id":"u","type":"user_message","runId":"run","text":"Question"}},
            {"item":{"id":"a","type":"assistant_message","runId":"run","text":"Answer"}}
        ]}}),
    );
    let _ = rx.try_iter().count();
    rt.click("new-thread");
    assert!(
        rt.matched_handovers().is_empty(),
        "the composer flew into a draft"
    );
    rt.frame(0.3);
    rt.click("t");
    assert!(
        rt.matched_handovers().is_empty(),
        "the composer flew into a thread"
    );
    rt.frame(0.3);
    rt.click("composer-t");
    rt.paste("And one more thing");
    rt.click("send");
    rt.frame(1. / 60.);
    let bubble = element(&rt, "user-bubble-user-pending");
    let start = rt.presented("user-bubble-user-pending").unwrap().0;
    assert!(start[0] + 200. < bubble.target[0] && start[1] > bubble.target[1]);
    assert!(rt.find("working-elapsed").is_some());
}

#[test]
fn a_send_names_the_agent_it_starts_until_the_agent_is_up() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "thread":{"id":"t","modelSelection":{"instanceId":"scripted","model":"scripted-model"}},
            "runs":[],"visibleTurnItems":[]}}),
    );
    let _ = rx.try_iter().count();
    let shown = |rt: &Runtime<Window>| {
        rt.elements()
            .iter()
            .filter(|e| !e.exiting && e.key.as_deref() == Some("working-pill-message"))
            .filter_map(|e| e.text.clone())
            .find(|text| text != "Working")
    };
    let event = |rt: &mut Runtime<Window>, kind: &str, payload: Value| {
        deliver(
            rt,
            &stream,
            json!({"kind":"event","event":{"type":kind,"payload":payload}}),
        )
    };
    let send = |rt: &mut Runtime<Window>, run: &str, ordinal: u8| {
        rt.click("composer-t");
        rt.paste("Check the queue");
        rt.click("send");
        rt.frame(1. / 60.);
        let at_once = shown(rt);
        let send = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "threads.send")
            .unwrap();
        let id = send["params"]["input"]["messageId"].clone();
        reply(
            rt,
            &send,
            json!({"messageId":id,"runId":run,"delivery":"started","status":"starting"}),
        );
        event(
            rt,
            "turn-item.updated",
            json!({"id":format!("m-{run}"),"messageId":id,"type":"user_message","runId":run,"text":"Check the queue"}),
        );
        event(
            rt,
            "run.created",
            json!({"id":run,"ordinal":ordinal,"status":"running","providerInstanceId":"scripted","userMessageId":id}),
        );
        at_once
    };
    let session = |status: &str, step: Value| json!({"id":"s","providerInstanceId":"scripted","status":status,"startupPhase":step});

    assert_eq!(
        send(&mut rt, "one", 1).as_deref(),
        Some("Starting scripted")
    );
    assert_eq!(shown(&rt).as_deref(), Some("Starting scripted"));
    let timer = rect(&rt, "working-elapsed");
    event(
        &mut rt,
        "provider-session.attached",
        session("starting", json!("mcp")),
    );
    assert_eq!(shown(&rt).as_deref(), Some("Starting scripted MCP servers"));
    event(
        &mut rt,
        "provider-session.updated",
        session("running", Value::Null),
    );
    assert_eq!(shown(&rt), None);
    assert_eq!(rect(&rt, "working-elapsed")[1], timer[1]);

    event(
        &mut rt,
        "run.updated",
        json!({"id":"one","ordinal":1,"status":"completed","providerInstanceId":"scripted"}),
    );
    event(
        &mut rt,
        "provider-session.updated",
        session("ready", Value::Null),
    );
    assert_eq!(send(&mut rt, "two", 2), None);
    assert!(rt.find("working-elapsed").is_some());
    assert_eq!(shown(&rt), None);

    event(
        &mut rt,
        "run.updated",
        json!({"id":"two","ordinal":2,"status":"completed","providerInstanceId":"scripted"}),
    );
    event(
        &mut rt,
        "provider-session.detached",
        json!({"providerSessionId":"s"}),
    );
    assert_eq!(
        send(&mut rt, "three", 3),
        None,
        "a restart announced the agent again"
    );
}

#[test]
fn an_empty_thread_centers_its_composer_on_load_without_a_flight() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    let loading = rect(&rt, "composer")[1];
    let snapshot = json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}});
    rt.update(|s, tx| {
        s.thread_frame(chunk(&stream, snapshot)).unwrap();
        tx.animated();
    });
    let mut flights = rt.matched_handovers();
    for _ in 0..3 {
        rt.frame(1. / 60.);
        flights.extend(rt.matched_handovers());
    }
    assert!(flights.is_empty(), "{flights:?}");
    assert!(rect(&rt, "composer")[1] + 200. < loading);
}

#[test]
fn a_thread_listed_as_empty_opens_with_its_composer_already_centered() {
    let (mut rt, rx) = live_runtime();
    connect(&mut rt, &rx);
    sidebar_change(
        &mut rt,
        json!({"kind":"row.updated","row":{
            "threadId":"untouched","projectId":"p","title":"Not sent yet","empty":true,
            "section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z",
            "providerInstanceId":"scripted","modelSelection":{"instanceId":"scripted","model":"scripted-model"}
        }}),
    );
    let _ = rx.try_iter().count();
    tap(&mut rt, "untouched");
    rt.frame(1. / 60.);
    let opened = rect(&rt, "composer");
    let stream = rx
        .try_iter()
        .find(|call| call["params"]["input"]["threadId"] == "untouched")
        .expect("the thread is followed");
    deliver(
        &mut rt,
        stream["id"].as_str().unwrap(),
        json!({"kind":"snapshot","projection":{"thread":{"id":"untouched"},"runs":[],"visibleTurnItems":[]}}),
    );
    rt.frame(1. / 60.);
    assert_eq!(rect(&rt, "composer"), opened);
}

#[test]
fn a_starting_agent_shows_which_of_its_accounts_runs() {
    let (mut rt, rx) = live_runtime();
    let (stream, agents) = follow_thread(&mut rt, &rx);
    deliver(
        &mut rt,
        &agents,
        json!([
            {"id":"claude","driver":"claudeAgent","name":"Claude Code","available":true,"models":[{"slug":"m","name":"M"}]},
            {"id":"claude_work","driver":"claudeAgent","name":"Claude Code (Work)","accentColor":"orange","available":true,"models":[{"slug":"m","name":"M"}]}
        ]),
    );
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "thread":{"id":"t","modelSelection":{"instanceId":"claude_work","model":"m"}},
            "runs":[],"visibleTurnItems":[]}}),
    );
    rt.click("composer-t");
    rt.paste("Check the queue");
    rt.click("send");
    rt.frame(1. / 60.);
    let elements = rt.elements();
    let line: Vec<_> = elements
        .iter()
        .filter(|e| e.path.contains("/working-pill/"))
        .collect();
    assert!(
        line.iter()
            .any(|e| e.text.as_deref() == Some("Starting Claude Code (Work)"))
    );
    assert!(
        line.iter().any(|e| e.rect[2..] == [6., 6.]),
        "the account's color dot is missing"
    );
}

#[test]
fn active_icons_crossfade_smoothly_inside_instant_window() {
    let (mut rt, rx) = live_runtime();
    let _stream = connect(&mut rt, &rx);
    rt.frame(0.5);

    // Clicking Automations inside the instant_changes() shell must animate its icon from regular to solid.
    tap(&mut rt, "Automations");
    rt.frame(0.05);
    let automations_layers: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| e.path.contains("Automations") && matches!(e.role, "icon" | "presentation"))
        .collect();
    assert_eq!(automations_layers.len(), 2, "expected regular + solid layers");
    assert!(
        automations_layers[0].opacity > 0. && automations_layers[0].opacity < 1.,
        "Automations regular icon snapped instead of fading out: {}",
        automations_layers[0].opacity
    );
    assert!(
        automations_layers[1].opacity > 0. && automations_layers[1].opacity < 1.,
        "Automations solid icon snapped instead of fading in: {}",
        automations_layers[1].opacity
    );

    // Toggling the sidebar must also crossfade its icon button smoothly.
    rt.frame(0.5);
    tap(&mut rt, "toggle");
    rt.frame(0.05);
    let toggle_layers: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| e.path.contains("/toggle/") && matches!(e.role, "icon" | "presentation"))
        .collect();
    assert_eq!(
        toggle_layers.len(),
        2,
        "expected toggle regular + solid layers"
    );
    assert!(
        toggle_layers[0].opacity > 0. && toggle_layers[0].opacity < 1.,
        "toggle regular icon snapped: {}",
        toggle_layers[0].opacity
    );
    assert!(
        toggle_layers[1].opacity > 0. && toggle_layers[1].opacity < 1.,
        "toggle solid icon snapped: {}",
        toggle_layers[1].opacity
    );

    // Reopen the sidebar so the spaces menu is visible, then switch Settings nav items inside modal().instant_changes().
    rt.frame(0.5);
    tap(&mut rt, "toggle");
    rt.frame(0.5);
    workspace_action(&mut rt, "open-settings");
    let ui = next_rpc(&rx, "settings.ui");
    reply(
        &mut rt,
        &ui,
        json!({
            "pages": [
                {"id": "general", "title": "General", "icon": "settings", "order": 10},
                {"id": "providers", "title": "Providers", "icon": "circuitry", "view": "providers.settings", "order": 20}
            ],
            "sections": []
        }),
    );
    rt.frame(0.5);
    tap(&mut rt, "settings-nav-providers");
    rt.frame(0.05);
    let settings_layers: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| {
            e.path.contains("settings-nav-providers") && matches!(e.role, "icon" | "presentation")
        })
        .collect();
    assert_eq!(
        settings_layers.len(),
        2,
        "expected settings nav regular + solid layers"
    );
    assert!(
        settings_layers[0].opacity > 0. && settings_layers[0].opacity < 1.,
        "settings nav regular icon snapped: {}",
        settings_layers[0].opacity
    );
    assert!(
        settings_layers[1].opacity > 0. && settings_layers[1].opacity < 1.,
        "settings nav solid icon snapped: {}",
        settings_layers[1].opacity
    );
}

#[test]
fn toggling_sidebar_slides_header_inset_without_overlapping_toggle() {
    let (mut rt, rx) = live_runtime();
    let _stream = connect(&mut rt, &rx);
    rt.frame(0.5);
    tap(&mut rt, "Inbox");
    rt.frame(0.5);

    let toggle_right = {
        let r = rect(&rt, "toggle");
        r[0] + r[2]
    };
    let title_x = |rt: &Runtime<Window>| rect(rt, "inbox-header-title")[0];

    // Close sidebar and settle.
    tap(&mut rt, "toggle");
    rt.frame(0.8);
    let closed_x = title_x(&rt);
    assert!(
        closed_x >= toggle_right,
        "closed header title ({closed_x}) overlapped sidebar toggle right ({toggle_right})"
    );

    // Reopen sidebar and step frame-by-frame: header title must never jump left under the toggle.
    tap(&mut rt, "toggle");
    let mut prev_x = closed_x;
    for step in 0..30 {
        rt.frame(1. / 60.);
        let x = title_x(&rt);
        assert!(
            x >= toggle_right - 0.5,
            "frame {step}: header title ({x}) jumped under sidebar toggle ({toggle_right})"
        );
        assert!(
            x >= prev_x - 0.5,
            "frame {step}: header title jumped backward ({prev_x} -> {x})"
        );
        prev_x = x;
    }
    assert!(
        prev_x > closed_x + 150.,
        "header title should have moved right with open sidebar: {closed_x} -> {prev_x}"
    );
}

#[test]
fn an_answer_sits_right_under_its_timer() {
    let (mut rt, _rx, stream) = active_thread();
    let gap = |rt: &Runtime<Window>, timer: &str| {
        let [_, y, _, h] = rect(rt, timer);
        rect(rt, "assistant-msg-a")[1] - (y + h)
    };
    let deliver_turn = |rt: &mut Runtime<Window>, status: &str, streaming: bool| {
        deliver(
            rt,
            &stream,
            json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":status,"startedAt":"2026-01-01T00:00:00Z","completedAt":"2026-01-01T00:00:07Z"}],
            "visibleTurnItems":[
                {"item":{"id":"u","type":"user_message","runId":"r","text":"Question"}},
                {"item":{"id":"think","type":"reasoning","runId":"r","status":"completed","text":"A thought"}},
                {"item":{"id":"a","type":"assistant_message","runId":"r","phase":"final_answer","streaming":streaming,"text":"Answer"}}
            ]}}),
        );
        rt.frame(0.5);
    };
    deliver_turn(&mut rt, "running", true);
    assert_eq!(gap(&rt, "working-indicator"), 4.);
    deliver_turn(&mut rt, "completed", false);
    assert_eq!(gap(&rt, "fold-r"), 4.);
    rt.click("fold-r");
    rt.frame(0.5);
    assert_eq!(gap(&rt, "work-log-fold-r"), 20.);
}
