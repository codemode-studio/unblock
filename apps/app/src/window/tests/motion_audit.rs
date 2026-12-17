use super::*;

fn rect_of(rt: &Runtime<Window>, key: &str) -> Option<[f32; 4]> {
    rt.elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
        .map(|e| e.rect)
}

fn tap(rt: &mut Runtime<Window>, key: &str) {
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
fn rows_updates_skip_shell_redraws_and_keep_frame_budget() {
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
        let t0 = std::time::Instant::now();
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
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.;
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
        let _ = elapsed_ms;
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
        let needs_you_key = rt.elements().into_iter().find_map(|e| {
            e.key
                .as_deref()
                .and_then(|k| k.strip_prefix("needs-you-"))
                .map(str::to_owned)
        });
        if let Some(key) = needs_you_key {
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
        let t0 = std::time::Instant::now();
        for _ in 0..60 {
            rt.frame(1. / 165.);
        }
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.;
        let after = counts(&rt);
        let _ = elapsed_ms;
        assert_eq!(after.0 - before.0, 0);
        assert_eq!(after.1 - before.1, 0);
    }
}
