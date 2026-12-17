fn open_writer() -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_header();
    workspace_action(&mut rt, "open-settings");
    rt.frame(0.2);
    let settings = next_page_rpc(&rx, "settings.list");
    let ui = next_page_rpc(&rx, "settings.ui");
    let machine = next_page_rpc(&rx, "machines.status");
    let space = next_page_rpc(&rx, "spaces.current");
    let links = next_page_rpc(&rx, "machines.links");
    reply(
        &mut rt,
        &machine,
        json!({"machine":"local","name":"Studio"}),
    );
    reply(&mut rt, &space, json!({"space":{"name":"Personal"}}));
    reply(&mut rt, &links, json!({"links":[]}));
    reply(
        &mut rt,
        &ui,
        json!({
            "pages": [
                {"id":"general","extensionId":"settings","title":"General","icon":"settings","order":10},
                {"id":"source-control","extensionId":"source-control","title":"Source control","icon":"branch","navGroup":"Code","order":200}
            ],
            "sections": [
                {
                    "id":"threads.writer",
                    "extensionId":"threads",
                    "page":"source-control",
                    "title":"Text generation",
                    "sectionOrder":20,
                    "order":10,
                    "view":"threads.settings.writer",
                    "settings":["threads.writer"]
                }
            ]
        }),
    );
    reply(
        &mut rt,
        &settings,
        json!([{
            "id":"threads.writer",
            "extensionId":"threads",
            "title":"Agent that writes commit messages, pull requests and branch names",
            "schema":{"type":"object"},
            "default":{"agent":"claudeAgent"},
            "secrets":[],
            "layer":"user",
            "value":{"agent":"local-claude","model":"sonnet"},
            "ui":{
                "page":"source-control",
                "section":"Text generation",
                "sectionOrder":20,
                "order":10,
                "label":"Model",
                "hint":"Used for commit messages, pull requests and branch names.",
                "searchTitle":"Text generation model",
                "hidden":true
            }
        }]),
    );
    rt.click("settings-nav-source-control");
    rt.frame(0.2);
    let catalog = next_page_rpc(&rx, "threads.providers");
    rt.click("setting-writer");
    rt.frame(0.2);
    assert!(rx.try_recv().is_err());
    reply(
        &mut rt,
        &catalog,
        json!([
            {
                "id":"local-claude","name":"Claude","driver":"claudeAgent",
                "available":true,"textGeneration":true,"textFromCode":true,
                "models":[
                    {"slug":"sonnet","name":"Claude Sonnet","capabilities":{"optionDescriptors":[
                        {"id":"fastMode","type":"boolean"}
                    ]}},
                    {"slug":"session-only","name":"Session only","supportsTextGeneration":false}
                ]
            },
            {
                "id":"local-codex","name":"Codex","driver":"codex",
                "available":true,"textGeneration":true,"textFromCode":true,
                "models":[{"slug":"gpt-5","name":"GPT-5"}]
            },
            {"id":"titles","available":true,"textGeneration":true},
            {"id":"offline","available":false,"textGeneration":true,"textFromCode":true},
            {"id":"signed-out","available":true,"textGeneration":true,"textFromCode":true,
             "auth":{"status":"unauthenticated"}}
        ]),
    );
    (rt, rx)
}

#[test]
fn settings_writer_searches_only_code_writers_and_saves_the_selected_model() {
    let (mut rt, rx) = open_writer();
    let heading = rect(&rt, "settings-group-heading-source-control-Text generation");
    let model = rt
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.text.as_deref() == Some("Model"))
        .unwrap();
    assert_eq!(model.rect[0], heading[0]);
    assert!(element(&rt, "model-sonnet").fill.a > 0.);
    for key in [
        "rail-presets",
        "model-options",
        "model-session-only",
        "rail-titles",
        "rail-offline",
        "rail-signed-out",
    ] {
        assert!(rt.find(key).is_none(), "unexpected writer choice {key}");
    }
    assert!(focused(&rt).unwrap().starts_with("model-search-"));
    rt.paste("gpt");
    rt.frame(0.2);
    press(&mut rt, rune::Key::Down);
    assert_eq!(focused(&rt).as_deref(), Some("model-gpt-5"));
    press(&mut rt, rune::Key::Enter);
    assert!(rt.find("model-menu").is_none());
    assert_eq!(
        next_page_rpc(&rx, "settings.set")["params"]["input"],
        json!({"id":"threads.writer","layer":"user","value":{"agent":"local-codex","model":"gpt-5"}})
    );
}

#[test]
fn settings_writer_omits_agent_default_and_selects_explicit_model() {
    let (mut rt, rx) = open_writer();
    rt.click("rail-local-codex");
    rt.frame(0.2);
    assert!(rt.find("writer-default-local-codex").is_none());
    rt.click("model-gpt-5");
    rt.frame(0.2);
    assert_eq!(
        next_page_rpc(&rx, "settings.set")["params"]["input"],
        json!({"id":"threads.writer","layer":"user","value":{"agent":"local-codex","model":"gpt-5"}})
    );
}
