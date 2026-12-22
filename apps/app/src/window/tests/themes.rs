#[test]
fn themes_choose_both_in_system_and_override_only_the_explicit_appearance() {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let list = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    for (command, result) in [
        ("machines.status", json!({"name":"Studio"})),
        ("spaces.current", json!({"space":{"name":"Personal"}})),
        ("machines.links", json!({"links":[]})),
    ] {
        reply(&mut rt, &next_page_rpc(&rx, command), result);
    }
    let mut setting = json!({
        "id": "themes.selected", "extensionId": "themes", "title": "Theme",
        "schema": {"type": "object"}, "secrets": [], "layer": "default",
        "default": {"light":"themes.unblock", "dark":"themes.unblock"},
        "value": {"light":"themes.unblock", "dark":"themes.unblock", "scheme":"dark"},
        "ui": {"page":"themes","label":"Theme","control":"fields","fields":[]}
    });
    reply(&mut rt, &list, json!([setting]));
    reply(
        &mut rt,
        &ui,
        json!({"pages":[
        {"id":"general","extensionId":"settings","title":"General","order":10},
        {"id":"themes","extensionId":"themes","title":"Appearance","view":"themes.settings","order":20}
    ],"sections":[]}),
    );
    let initial = next_theme(&rx);
    assert_eq!(initial["params"]["input"]["id"], "themes.unblock");
    deliver_theme(&mut rt, &initial, json!({"colors":{}}));
    rt.click("settings-nav-themes");
    rt.frame(0.2);
    let catalog = next_page_rpc(&rx, "themes.list");
    reply(
        &mut rt,
        &catalog,
        json!([
            {"id":"themes.unblock","name":"Unblock","light":{"colors":{"bg-base":"#FEFDFC"}},"dark":{"colors":{"bg-base":"#161616"}}},
            {"id":"local.pine","name":"Pine","light":{"colors":{"bg-base":"#EFF8EE"}},"dark":{"colors":{"bg-base":"#12221E"}}}
        ]),
    );
    rt.frame(0.2);
    assert!(rect(&rt, "theme-preview-light")[3] <= 144.);
    assert_eq!(rect(&rt, "theme-preview-light")[2], 350.);
    rt.click("theme-select");
    rt.frame(0.2);
    rt.click("theme-select-local.pine");
    rt.frame(0.2);
    let choose = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        choose["params"]["input"],
        json!({
            "id":"themes.selected","layer":"user","value":{"light":"themes.unblock","dark":"local.pine","scheme":"dark"}
        })
    );
    setting["value"] = choose["params"]["input"]["value"].clone();
    setting["layer"] = json!("user");
    reply(&mut rt, &choose, setting.clone());
    rt.frame(0.2);
    let resolve = next_theme(&rx);
    assert_eq!(
        resolve["params"]["input"],
        json!({"id":"local.pine","appearance":"dark"})
    );
    deliver_theme(&mut rt, &resolve, json!({"colors":{"bg-base":"#12221E"}}));
    rt.frame(0.2);
    assert_eq!(
        rt.elements()
            .iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("settings-nav"))
            .unwrap()
            .fill,
        rune::color::hex("#12221E").unwrap()
    );
    rt.click("theme-scheme-system");
    rt.frame(0.2);
    let system = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        system["params"]["input"]["value"],
        json!({"light":"themes.unblock","dark":"local.pine","scheme":"system"})
    );
    setting["value"] = system["params"]["input"]["value"].clone();
    reply(&mut rt, &system, setting.clone());
    rt.frame(0.2);
    rt.click("theme-select");
    rt.frame(0.2);
    rt.click("theme-select-local.pine");
    rt.frame(0.2);
    let pair = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        pair["params"]["input"]["value"],
        json!({"light":"local.pine","dark":"local.pine","scheme":"system"})
    );
    setting["value"] = pair["params"]["input"]["value"].clone();
    reply(&mut rt, &pair, setting.clone());
    rt.frame(0.2);
    rt.click("theme-scheme-light");
    rt.frame(0.2);
    let light = next_page_rpc(&rx, "settings.set");
    setting["value"] = light["params"]["input"]["value"].clone();
    reply(&mut rt, &light, setting.clone());
    rt.frame(0.2);
    let resolve = next_theme(&rx);
    assert_eq!(
        resolve["params"]["input"],
        json!({"id":"local.pine","appearance":"light"})
    );
    deliver_theme(&mut rt, &resolve, json!({"colors":{}}));
    rt.frame(0.2);
    rt.click("theme-reset");
    rt.frame(0.2);
    let reset = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        reset["params"]["input"]["value"],
        json!({"light":"themes.unblock","dark":"local.pine","scheme":"light"})
    );
    setting["value"] = reset["params"]["input"]["value"].clone();
    reply(&mut rt, &reset, setting.clone());
    rt.frame(0.2);
    deliver_theme(&mut rt, &next_theme(&rx), json!({"colors":{}}));
    rt.frame(0.2);
    for slot in ["sans", "mono"] {
        let key = format!("theme-{slot}");
        let font = rect(&rt, &key);
        let size = rect(&rt, &format!("{key}-size"));
        assert_eq!(
            size[0],
            font[0] + font[2] + 8.,
            "font and size controls follow the settings gap"
        );
        let preview = rect(&rt, &format!("{key}-preview"));
        assert!(preview[1] >= font[1] + font[3]);
        rt.click(&key);
        rt.frame(0.2);
        let search = rect(&rt, &format!("{key}-search"));
        rt.paste("no such typeface");
        rt.frame(0.2);
        assert!(shows(&rt, "No matching fonts"));
        assert_eq!(
            rect(&rt, &format!("{key}-search")),
            search,
            "filtering moved the search field"
        );
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.2);
        rt.click(&key);
        rt.frame(0.2);
        rt.paste("gEiSt");
        rt.frame(0.2);
        assert!(rt.find(&format!("{key}-0")).is_some());
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.2);
        assert!(rt.find(&format!("{key}-menu")).is_none());
    }
    rt.click("theme-sans-increase");
    rt.frame(0.2);
    let fonts = next_page_rpc(&rx, "settings.set");
    assert_eq!(
        fonts["params"]["input"]["value"],
        json!({"light":"themes.unblock","dark":"local.pine","scheme":"light","sansSize":15})
    );
}

/// Corners that are neither a circle's nor a pill's, outside the miniatures in Appearance.
fn rounded_corners(rt: &Runtime<Window>) -> Vec<(String, f32)> {
    rt.elements()
        .iter()
        .filter(|e| !e.exiting && e.radius > 0. && !e.path.contains("theme-"))
        .filter(|e| e.radius * 2. + 0.5 < e.rect[2].min(e.rect[3]))
        .map(|e| (e.path.clone(), e.radius))
        .collect()
}

#[test]
fn an_edited_theme_moves_every_corner_font_and_color_of_an_open_window() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"completed","startedAt":"2026-01-01T00:00:00.000Z"}],
            "visibleTurnItems":[
                {"item":{"id":"u","runId":"r","type":"user_message","text":"Show me"}},
                {"item":{"id":"a","messageId":"m","runId":"r","type":"assistant_message","text":"```ts\nconst a = 1\n```"}}
            ]
        }}),
    );
    let settings = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "settings.changes")
        .expect("the window follows settings");
    deliver(
        &mut rt,
        settings["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[{
            "id":"themes.selected","value":{"dark":"themes.omarchy","light":"themes.omarchy","scheme":"dark"}
        }]}),
    );
    let theme = next_theme(&rx);
    assert_eq!(
        theme["params"]["input"],
        json!({"id":"themes.omarchy","appearance":"dark"})
    );
    let look = |background: &str, scale: [f32; 6]| {
        let [xs, sm, md, lg, xl, panel] = scale;
        json!({
            "colors":{"bg-base":background},
            "fonts":{"sans":"Geist Mono","mono":"Geist Mono"},
            "radius":{"xs":xs,"sm":sm,"md":md,"lg":lg,"xl":xl,"panel":panel}
        })
    };
    let composer = |rt: &Runtime<Window>| element(rt, "composer").radius;
    deliver_theme(&mut rt, &theme, look("#101112", [2., 5., 7., 9., 12., 14.]));
    rt.frame(0.3);
    assert_eq!(composer(&rt), 14.);
    assert!(rounded_corners(&rt).len() > 5);

    deliver_theme(&mut rt, &theme, look("#201112", [0.; 6]));
    rt.frame(0.3);
    assert_eq!(rounded_corners(&rt), [], "square corners reach every shape");
    rt.update(|s, _| {
        assert_eq!(
            s.lightbox_palette["bg-base"],
            rune::color::hex("#201112").unwrap()
        );
        assert_eq!(s.lightbox_palette.radius.panel, 0.);
    });
    rt.click("spaces");
    rt.frame(0.3);
    assert_eq!(rounded_corners(&rt), [], "and a menu opened after it");
}

#[test]
fn a_diff_in_a_reply_tints_its_card_as_lightly_as_the_theme_says() {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","ordinal":1,"status":"completed","startedAt":"2026-01-01T00:00:00.000Z"}],
            "visibleTurnItems":[
                {"item":{"id":"u","runId":"r","type":"user_message","text":"Show me"}},
                {"item":{"id":"a","messageId":"m","runId":"r","type":"assistant_message","text":"```diff\n-old\n+new\n```"}}
            ]
        }}),
    );
    let settings = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "settings.changes")
        .expect("the window follows settings");
    deliver(
        &mut rt,
        settings["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[{
            "id":"themes.selected","value":{"dark":"local.paper","light":"local.paper","scheme":"light"}
        }]}),
    );
    let theme = next_theme(&rx);
    for [card, ink, added, removed] in [
        ["#F4F8FD", "#142439", "#377221", "#B52D4F"],
        ["#28282B", "#E1EBF7", "#CEF058", "#FA6D80"],
    ] {
        deliver_theme(
            &mut rt,
            &theme,
            json!({"colors":{
                "bg-base":card,"surface-1":card,"text-strong":ink,
                "status-success":added,"status-success-bg":format!("{added}20"),
                "status-danger":removed,"status-danger-bg":format!("{removed}20")
            }}),
        );
        rt.frame(0.3);
        for (line, color) in [("+new", added), ("-old", removed)] {
            let elements = rt.elements();
            let text = elements
                .iter()
                .find(|e| !e.exiting && e.text.as_deref() == Some(line))
                .unwrap();
            let row = elements
                .iter()
                .filter(|e| e.fill.a > 0. && text.path.starts_with(&format!("{}/", e.path)))
                .max_by_key(|e| e.path.len())
                .unwrap();
            let channels = |hex: &str| {
                [1, 3, 5].map(|at| f32::from(u8::from_str_radix(&hex[at..at + 2], 16).unwrap()))
            };
            let (drawn, card, color) = (channels(&row.fill.hex()), channels(card), channels(color));
            for ((drawn, card), color) in drawn.into_iter().zip(card).zip(color) {
                let expected = card + (color - card) * 32. / 255.;
                assert!(
                    (drawn - expected).abs() <= 1.,
                    "{line} is drawn {:?}, not at the theme's strength",
                    row.fill
                );
            }
        }
    }
}

#[test]
fn bundled_fonts_resolve_in_the_native_text_system() {
    let app = spec();
    let text = rune::text::TextSystem::for_window(app.fonts, app.families);
    assert_eq!(
        text.resolved_family(rune::Family::Sans).as_deref(),
        Some("Geist")
    );
    assert_eq!(
        text.resolved_family(rune::Family::Mono).as_deref(),
        Some("Geist Mono")
    );
}

#[test]
fn a_switch_is_gray_when_off_and_light_when_on_even_where_the_accent_takes_black_text() {
    let (mut rt, rx) = live_runtime();
    connect_thread(&mut rt, &rx);
    let settings = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "settings.changes")
        .expect("the window follows settings");
    deliver(
        &mut rt,
        settings["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[
            {"id":"themes.selected","value":{"dark":"themes.unblock","light":"themes.unblock","scheme":"dark"}},
            {"id":"settings.developerTools","value":true}
        ]}),
    );
    deliver_theme(
        &mut rt,
        &next_theme(&rx),
        json!({"colors":{"text-on-accent":"#000000","surface-4":"#888F9A","switch-knob":"#F0F0F0"}}),
    );
    rt.click("developer");
    rt.frame(0.3);
    let knob = |rt: &Runtime<Window>| {
        let switch = element(rt, "dev-perf-hud").path + "/";
        rt.elements()
            .into_iter()
            .find(|e| !e.exiting && e.path.starts_with(&switch))
            .map(|e| e.fill)
    };
    assert_eq!(knob(&rt), rune::color::hex("#888F9A"), "off");
    rt.click("dev-perf-hud");
    rt.frame(0.3);
    assert_eq!(knob(&rt), rune::color::hex("#F0F0F0"), "on");
}
