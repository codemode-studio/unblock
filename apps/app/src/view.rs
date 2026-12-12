use crate::{icons, images, theme::Theme, window::Window};
use rune::{Align, Anim, El, Shadow, Side, Spring, Transition, el};
use rune_psychoscript::{Data, HostNode, Script, ScriptOptions, Sources};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    sync::{Arc, Weak},
    time::Duration,
};

pub struct View {
    pub script: Script,
    drawings: RefCell<HashMap<String, Drawing>>,
    generation: Cell<u64>,
}

struct Drawing {
    last_used: u64,
    mounted: Weak<()>,
    version: u64,
    reduced: bool,
    args: Vec<Data>,
    node: El,
}

const FOLD_SPRING: Spring = Spring::new(0.19, 0.);

fn virtual_rows() -> HostNode {
    HostNode::new("virtualRows", |args| {
        let [list]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one virtual list")?;
        let overscan = if args.flag("revealing") { 1.15 } else { 0.35 };
        let mut list = list.virtual_overscan(overscan, 0.15);
        if let Some(query) = args.string("navigate").map(str::to_owned) {
            list = list
                .role("list")
                .focus_group()
                .focusable(true)
                .tab_index(-1)
                .on_key(move |window: &mut Window, event, tx| {
                    if tx.key_on_focused() && window.resume_list(&query, event, tx) {
                        return true;
                    }
                    tx.live_only();
                    false
                });
        }
        Ok(if args.flag("switching") {
            list.no_scroll_anchor()
                .instant_changes()
                .child_exit(Transition::opacity())
                .child_exit_motion(Spring::new(0.09, 0.))
        } else if args.reduced_motion() {
            list.instant_changes()
        } else {
            list.child_exit(Transition::opacity())
                .child_exit_motion(Spring::new(0.15, 0.))
                .animated_changes()
                .growth(rune::GrowthSpec {
                    spring: FOLD_SPRING,
                    ..Default::default()
                })
        })
    })
    .props(|p| matches!(p, "navigate" | "switching" | "revealing"))
}

fn fold() -> HostNode {
    HostNode::new("fold", |args| {
        let mut children = std::mem::take(&mut args.children);
        let order = args
            .number("order")
            .unwrap_or_default()
            .clamp(i16::MIN as f64, i16::MAX as f64) as i16;
        if children.is_empty() {
            return Ok(rune::col().paint_order(order).arrives_whole());
        }
        if let Some(key) = args.string("keepOnScreen").map(str::to_owned)
            && let Some(button) = children.pop()
        {
            let button = if !args.reduced_motion()
                && let Some(end) = args.number("collapseEnd")
                && let Some(press) = args.press_later("onCollapse")
            {
                let y = Rc::new(Cell::new(0.));
                let top = y.clone();
                let target = key.clone();
                button
                    .on_layout_tx(move |_: &mut Window, [_, y, _, _], tx| {
                        top.set(y);
                        tx.live_only();
                    })
                    .on_press(move |window: &mut Window, tx: &mut rune::Tx| {
                        let fields = if let Some((scroll, distance)) =
                            window.scroll_clamp(y.get(), end as f32)
                        {
                            tx.scroll_to_with(target.clone(), 0., scroll, FOLD_SPRING);
                            vec![
                                (
                                    "delay",
                                    Data::Number(f64::from(FOLD_SPRING.duration) * 1000.),
                                ),
                                ("distance", Data::Number(distance.into())),
                            ]
                        } else {
                            Vec::new()
                        };
                        press.run(window, tx, fields);
                    })
            } else {
                button
            };
            children.push(button.press_on_down().chain_on_press(
                move |_: &mut Window, tx: &mut rune::Tx| {
                    tx.animated();
                    tx.keep_on_screen(key.clone());
                },
            ));
        }
        let row = rune::col()
            .offset_motion(FOLD_SPRING)
            .opacity_motion(Spring::new(0.13, 0.))
            .paint_order(order)
            .animated_changes()
            .children(children.into_iter().map(|child| {
                if let Some(shift) = args.number("contentOffsetY") {
                    child
                        .animated_changes()
                        .offset(0., shift as f32)
                        .offset_motion(FOLD_SPRING)
                } else {
                    child.instant_changes()
                }
            }));
        let row = if let Some(list) = args.string("focusReturn") {
            row.focus_return(list)
                .on_focus_within_change(|window: &mut Window, focused, tx| {
                    if focused {
                        window.row_focused(tx);
                    } else {
                        tx.live_only();
                    }
                })
        } else {
            row
        };
        Ok(if args.reduced_motion() {
            row
        } else {
            row.fold_glide(FOLD_SPRING).fold_feather(14.)
        })
    })
    .props(|p| {
        matches!(
            p,
            "contentOffsetY"
                | "collapseEnd"
                | "onCollapse"
                | "order"
                | "keepOnScreen"
                | "focusReturn"
        )
    })
}

fn motion() -> HostNode {
    HostNode::new("motion", |args| {
        let children = std::mem::take(&mut args.children);
        let move_frame = args.flag("moveFrame");
        let child = if move_frame {
            rune::col().children(children)
        } else {
            rune::col().children(children.into_iter().map(El::instant_changes))
        };
        let child = if args.flag("directionalFocus") {
            child.directional_focus()
        } else {
            child
        };
        let child = if args.flag("instantEntrances") {
            child.instant_entrances()
        } else {
            child
        };
        if args.reduced_motion() {
            return Ok(child
                .animated_changes()
                .frame_motion(Anim::INSTANT)
                .transition(Transition::opacity())
                .transition_motion(Spring::new(0.1, 0.), Spring::new(0.1, 0.)));
        }
        let child = child
            .animated_changes()
            .motion(Spring::new(0.16, 0.))
            .transition(Transition::none());
        Ok(if move_frame {
            child
        } else {
            child.frame_motion(Anim::INSTANT)
        })
    })
    .props(|p| matches!(p, "moveFrame" | "instantEntrances" | "directionalFocus"))
}

fn scroll_origin() -> HostNode {
    HostNode::new("scrollOrigin", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        Ok(child.on_layout_tx(|window: &mut Window, [_, y, _, _], tx| {
            window.scroll_origin(y, tx);
        }))
    })
}

fn hover_intent() -> HostNode {
    HostNode::new("hoverIntent", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let id = args.string("id").ok_or("Missing hover id")?.to_owned();
        let open = args.number("openDelay").unwrap_or_default() / 1000.;
        let close = args.number("closeDelay").unwrap_or_default() / 1000.;
        let child = if args.flag("pressOnDown") {
            child.press_on_down()
        } else {
            child
        };
        Ok(child
            .on_wheel(|window: &mut Window, _, tx| {
                window.reset_hover_delay(tx);
                tx.release_wheel_owner();
                true
            })
            .on_hover_change(move |window: &mut Window, inside, tx| {
                window.hover(&id, inside, if inside { open } else { close }, tx);
            }))
    })
    .props(|p| matches!(p, "id" | "openDelay" | "closeDelay" | "pressOnDown"))
}

fn anchored() -> HostNode {
    HostNode::new("anchored", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one floating child")?;
        let anchor = args
            .string("anchor")
            .filter(|key| !key.is_empty())
            .ok_or("Missing anchor")?;
        let side = match args.string("side") {
            Some("left") => Side::Left,
            Some("right") => Side::Right,
            Some("top") => Side::Top,
            Some("bottom") => Side::Bottom,
            _ => return Err("Invalid anchor side".into()),
        };
        let gap = args.number("gap").ok_or("Missing gap")? as f32;
        if !gap.is_finite() || gap < 0. {
            return Err("Invalid gap".into());
        }
        Ok(child.anchored_fit(anchor, side, Align::Start, gap))
    })
    .props(|p| matches!(p, "anchor" | "side" | "gap"))
}

fn window_drag() -> HostNode {
    HostNode::new("windowDrag", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        Ok(child.window_drag())
    })
}

fn image() -> HostNode {
    HostNode::new("image", |args| {
        let fallback = std::mem::take(&mut args.children).into_iter().next();
        let src = args.string("src").ok_or("Missing image src")?;
        let size = args.number("size").ok_or("Missing image size")? as f32;
        let radius = args.number("radius").unwrap_or(0.) as f32;
        match images::get(src) {
            Some(pixels) => Ok(el().size(size, size).radius(radius).pixels(pixels)),
            None => fallback.ok_or_else(|| format!("No image at {src}")),
        }
    })
    .props(|p| matches!(p, "src" | "size" | "radius"))
}

fn hide_on_hover() -> HostNode {
    HostNode::new("hideOnHover", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        Ok(child.group_opacity(1., 0.))
    })
}

impl View {
    pub fn load(name: &str, sources: Sources, theme: &Theme, slot: Option<HostNode>) -> Self {
        let colors = theme.palette();
        let highlight = colors["surface-hover"];
        let ring = colors["border-strong"].alpha(0.16);
        let shade = colors["bg-weak"].alpha(0.3);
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
                if !matches!(name, "raised" | "floating") {
                    return None;
                }
                let mut layers = vec![
                    shadow(-0.5, 0., 0., highlight),
                    shadow(0., 0., 0.5, ring),
                    shadow(1., 2., 0., shade),
                    shadow(2., 4., 0., shade),
                ];
                if name == "floating" {
                    layers.extend([shadow(8., 16., 0., shade), shadow(16., 32., 0., shade)]);
                }
                Some(layers)
            }))
            .node(motion())
            .node(virtual_rows())
            .node(fold())
            .node(scroll_origin())
            .node(hover_intent())
            .node(anchored())
            .node(window_drag())
            .node(image())
            .node(hide_on_hover())
            .node(icons::node());
        if let Some(node) = slot {
            options = options.node(node);
        }
        let sources = sources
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
            generation: Cell::default(),
        }
    }

    pub fn begin_frame(&self) {
        let current = rune::runtime_commit_generation();
        let previous = self.generation.replace(current);
        if current != previous {
            self.drawings
                .borrow_mut()
                .retain(|_, d| d.last_used == previous || d.mounted.strong_count() > 0);
        }
    }

    pub fn slot(&self, entry: &str, key: &str, args: &[Data]) -> El {
        self.begin_frame();
        let cached = self.drawings.borrow_mut().get_mut(key).and_then(|d| {
            d.last_used = self.generation.get();
            (d.version == self.script.version()
                && d.reduced == self.script.reduced_motion()
                && d.args == args)
                .then(|| d.node.clone())
        });
        let node = cached.unwrap_or_else(|| self.draw(entry, key, args));
        let mut drawings = self.drawings.borrow_mut();
        let Some(drawing) = drawings.get_mut(key) else {
            return node;
        };
        let mounted = drawing.mounted.upgrade().unwrap_or_default();
        drawing.mounted = Arc::downgrade(&mounted);
        node.data(mounted)
    }

    pub fn draw(&self, entry: &str, key: &str, args: &[Data]) -> El {
        let render = self.script.module().and_then(|module| {
            self.script
                .with_ctx(|ctx| module.get_fn(ctx, entry))
                .flatten()
        });
        if let Some(render) = render {
            match self.script.try_render_fn::<Window>(true, &render, args) {
                Ok(node) => {
                    let drawing = node.unwrap_or_else(el);
                    self.drawings.borrow_mut().insert(
                        key.to_owned(),
                        Drawing {
                            last_used: self.generation.get(),
                            mounted: Weak::new(),
                            version: self.script.version(),
                            reduced: self.script.reduced_motion(),
                            args: args.to_vec(),
                            node: drawing.clone(),
                        },
                    );
                    return drawing;
                }
                Err(err) => eprintln!("{key}: {}", err.message),
            }
        }
        self.drawings
            .borrow()
            .get(key)
            .map(|d| d.node.clone())
            .unwrap_or_else(el)
    }
}
