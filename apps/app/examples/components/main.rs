use rune_psychoscript::Sources;
use unblock_app::window::{self, Window};

fn init() -> Window {
    let mut icons: Vec<_> = unblock_app::icon_names().collect();
    icons.sort_unstable();
    let names = serde_json::to_string(&icons).unwrap();
    let theme = include_str!("../../fixtures/themes.resolve.json");
    window::with_shell(
        Sources::single(include_str!("index.js"))
            .with("app.js", include_str!("../../views/shell/window.js"))
            .with("examples.js", include_str!("examples.js"))
            .with(
                "dock.js",
                include_str!("../../../../extensions/threads/views/dock.js"),
            )
            .with(
                "tokens.js",
                format!("module.exports = {{icons: {names}, theme: {theme}}};"),
            ),
    )
}

fn spec() -> rune::AppSpec<Window> {
    let mut spec = window::spec();
    spec.init = init;
    spec.title = "Unblock Components".into();
    spec.min_size = Some((1050., 640.));
    spec.size = (1200., 820.);
    spec
}

fn main() {
    rune::App::new(spec()).chrome(window::CHROME).run();
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Key, KeyEvent, Runtime};

    fn catalog() -> Runtime<Window> {
        let spec = spec();
        let mut rt = Runtime::new((spec.init)(), spec.view, spec.size, Env::new(true, 1.));
        rt.poll = spec.poll;
        rt.on_key = spec.on_key;
        rt.frame(0.);
        rt
    }

    #[test]
    fn search_opens_the_live_picker_and_restores_navigation() {
        let mut rt = catalog();
        rt.click("component-search");
        rt.paste("model picker");
        rt.frame(0.5);
        assert!(rt.find("docs-buttons").is_none());
        let enter = KeyEvent {
            key: Key::Enter,
            mods: Default::default(),
        };
        rt.key(enter.clone());
        rt.key_up(enter);
        rt.frame(0.5);
        assert!(rt.find("docs-buttons").is_some());
        rt.click("model");
        rt.frame(0.5);
        assert!(rt.find("presets-edit").is_some());
    }

    #[test]
    fn collapsing_a_group_preserves_the_selected_preview() {
        let mut rt = catalog();
        rt.click("docs-rows-groups");
        rt.frame(0.5);
        rt.click("select-thread-003");
        rt.frame(0.5);
        rt.click("group-toggle");
        rt.frame(0.5);
        assert!(rt.find("select-thread-003").is_none());
        assert!(rt.find("preview-thread-003").is_some());
        rt.click("group-toggle");
        rt.frame(0.5);
        assert!(rt.find("selection-select-thread-003").is_some());
    }

    #[test]
    fn dialogs_and_forms_pages_open_and_textarea_focuses_anywhere() {
        let mut rt = catalog();
        rt.click("docs-dialogs-popovers");
        rt.frame(0.3);
        rt.click("open-form-dialog");
        rt.frame(0.3);
        assert!(rt.find("example-form-dialog").is_some());
        rt.click("example-dialog-cancel");
        rt.frame(0.3);
        assert!(rt.find("example-form-dialog").is_none());

        rt.click("docs-forms-cards-chips");
        rt.frame(0.3);
        rt.click("example-select");
        rt.frame(0.3);
        assert!(rt.find("example-select-menu").is_some());
        rt.click("example-select-auto");
        rt.frame(0.3);
        assert!(rt.find("example-select-menu").is_none());

        rt.click("docs-text-fields");
        rt.frame(0.3);
        let box_rect = rt
            .elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some("example-message-box"))
            .expect("textarea box")
            .rect;
        let x = box_rect[0] + 24.;
        let y = box_rect[1] + box_rect[3] - 12.;
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(0.2);
        rt.paste("Focus works anywhere");
        rt.frame(0.2);
        assert!(rt.elements().into_iter().any(|e| {
            e.key.as_deref() == Some("example-message")
                && e.text.as_deref() == Some("Focus works anywhere")
        }));
    }
}
