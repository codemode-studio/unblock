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
    let initial = next_page_rpc(&rx, "themes.resolve");
    assert_eq!(initial["params"]["input"]["id"], "themes.unblock");
    reply(&mut rt, &initial, json!({"colors":{}}));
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
    let resolve = next_page_rpc(&rx, "themes.resolve");
    assert_eq!(
        resolve["params"]["input"],
        json!({"id":"local.pine","appearance":"dark"})
    );
    reply(&mut rt, &resolve, json!({"colors":{"bg-base":"#12221E"}}));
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
    let resolve = next_page_rpc(&rx, "themes.resolve");
    assert_eq!(
        resolve["params"]["input"],
        json!({"id":"local.pine","appearance":"light"})
    );
    reply(&mut rt, &resolve, json!({"colors":{}}));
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
    reply(
        &mut rt,
        &next_page_rpc(&rx, "themes.resolve"),
        json!({"colors":{}}),
    );
    rt.frame(0.2);
    for slot in ["sans", "mono"] {
        let key = format!("theme-{slot}");
        let font = rect(&rt, &key);
        let size = rect(&rt, &format!("{key}-size"));
        assert_eq!(
            size[0] - font[0] - font[2] - 2.,
            4.,
            "visible gap between the two button outlines"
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
