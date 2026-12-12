use crate::{icons, theme::Theme, window::Window};
use rune::{El, Shadow, el};
use rune_psychoscript::{Data, HostNode, Script, ScriptOptions, Sources};
use std::{cell::RefCell, collections::HashMap, rc::Rc, time::Duration};

pub struct View {
    pub script: Script,
    drawings: RefCell<HashMap<String, El>>,
}

impl View {
    pub fn load(name: &str, source: &str, theme: &Theme, slot: Option<HostNode>) -> Self {
        let colors = theme.palette();
        let highlight = colors["borderMuted"];
        let shade = colors["bgDeep"].alpha(0.3);
        let mut options = ScriptOptions::new()
            .time_limit(Duration::from_millis(50))
            .memory_limit(16 * 1024 * 1024)
            .palette(Rc::new(move |key, _| colors.get(key).copied()))
            .shadows(Rc::new(move |name, _| {
                let shadow = |y, blur, spread, color| Shadow {
                    x: 0.,
                    y,
                    blur,
                    spread,
                    color,
                    inset: false,
                };
                (name == "raised").then(|| {
                    vec![
                        shadow(-0.5, 0., 0., highlight),
                        shadow(0., 0., 0.5, highlight),
                        shadow(1., 2., 0., shade),
                        shadow(2., 4., 0., shade),
                    ]
                })
            }))
            .node(icons::node());
        if let Some(node) = slot {
            options = options.node(node);
        }
        let sources = Sources::single(source)
            .with("view.js", include_str!("../views/view.js"))
            .with(
                "radius.js",
                format!(
                    "module.exports = {};",
                    serde_json::to_string(&theme.radius).unwrap()
                ),
            );
        Self {
            script: Script::with_options(name, sources, options),
            drawings: RefCell::default(),
        }
    }

    pub fn draw(&self, key: &str, args: &[Data]) -> El {
        let render = self.script.module().and_then(|module| {
            self.script
                .with_ctx(|ctx| module.get_fn(ctx, "render"))
                .flatten()
        });
        if let Some(render) = render {
            match self.script.try_render_fn::<Window>(true, &render, args) {
                Ok(node) => {
                    let drawing = node.unwrap_or_else(el);
                    self.drawings
                        .borrow_mut()
                        .insert(key.to_owned(), drawing.clone());
                    return drawing;
                }
                Err(err) => eprintln!("{key}: {}", err.message),
            }
        }
        self.drawings.borrow().get(key).cloned().unwrap_or_else(el)
    }
}
