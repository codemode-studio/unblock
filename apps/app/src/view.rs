use crate::{icons, images, theme::Theme, window::Window};
use rune::{Align, Anim, El, Shadow, Side, Spring, Transition, el};
use rune_psychoscript::{
    Data, HostCtx, HostNode, JsFn, Press, Script, ScriptOptions, Sources, Val,
};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    sync::{Arc, Weak},
    time::Duration,
};

pub struct View {
    pub script: Script,
    pub(crate) motion: Rc<ListMotion>,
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

#[derive(Default)]
pub(crate) struct ListMotion {
    lists: RefCell<HashMap<String, ListState>>,
    closing: RefCell<Option<Closing>>,
    height: Cell<f32>,
    now: Cell<f64>,
    reduced: Cell<bool>,
    revision: Cell<u64>,
}

struct ListState {
    count: usize,
    key: JsFn,
    reveal: Option<Reveal>,
    mounted: Weak<()>,
}

impl ListState {
    fn insertion(
        &self,
        ctx: &mut HostCtx<'_>,
        key: &JsFn,
        added: usize,
    ) -> Result<Option<usize>, Val> {
        let mut matches = |i, j| {
            let mut read = |key: &JsFn, index: usize| {
                let v = ctx.call_fn_val(key.val(ctx), Val::UNDEFINED, &[Val::from(index)])?;
                Ok::<_, Val>(ctx.as_str(v).or_else(|| v.as_f64().map(|n| n.to_string())))
            };
            Ok::<_, Val>(read(&self.key, i)? == read(&key, j)?)
        };
        let mut low = 0;
        let mut high = self.count;
        while low < high {
            let mid = (high + low) / 2;
            if matches(mid, mid)? {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        Ok((low < self.count && matches(low, low + added)?).then_some(low))
    }
}

#[derive(Clone, Copy)]
struct Reveal {
    at: usize,
    skip: usize,
    due: f64,
}

struct Closing {
    list: String,
    order: i16,
    distance: f32,
    following: Option<i16>,
    due: f64,
    press: Press,
}

impl ListMotion {
    pub fn set_viewport(&self, height: f32, reduced: bool) {
        self.height.set(height);
        self.reduced.set(reduced);
    }

    pub fn revision(&self) -> u64 {
        self.revision.get()
    }

    fn invalidate(&self) {
        self.revision.set(self.revision.get().wrapping_add(1));
    }

    pub fn poll(&self, now: f64, tx: &mut rune::Tx) -> Option<Press> {
        self.now.set(now);
        self.lists.borrow_mut().retain(|_, state| {
            if state.mounted.strong_count() == 0 {
                return false;
            }
            if let Some(Reveal { due, .. }) = state.reveal {
                if now >= due {
                    state.reveal = None;
                    self.invalidate();
                } else {
                    tx.wake_at(due);
                }
            }
            true
        });
        let mut closing = self.closing.borrow_mut();
        if closing.as_ref().is_some_and(|c| now >= c.due) {
            self.invalidate();
            return closing.take().map(|c| c.press);
        }
        None
    }

    fn prepare(&self, ctx: &mut HostCtx<'_>, list: Val, instant: bool) -> Result<Val, Val> {
        let Some(id) = ctx.obj_get_str(list, "key").and_then(|k| ctx.as_str(k)) else {
            return Ok(Val::UNDEFINED);
        };
        let Some(key) = ctx
            .obj_get_str(list, "rowKey")
            .and_then(|k| JsFn::pin(ctx, k))
        else {
            return Ok(Val::UNDEFINED);
        };
        let number = |name| {
            ctx.obj_get_str(list, name)
                .and_then(|v| v.as_f64())
                .unwrap_or_default()
        };
        let count = number("count") as usize;
        let estimate = number("estimatedRowHeight") as f32;
        if count > 1_000_000 || estimate < 1. {
            return Ok(Val::UNDEFINED);
        }
        let screen = ((self.height.get() / estimate) as usize).max(1);
        let previous = self.lists.borrow_mut().remove(&id);
        let mut reveal = None;
        if !instant
            && !self.reduced.get()
            && let Some(old) = previous
        {
            if count == old.count {
                reveal = old.reveal;
            } else if count.saturating_sub(old.count) > screen {
                let added = count - old.count;
                if let Some(start) = old.insertion(ctx, &key, added)? {
                    reveal = Some(Reveal {
                        at: start + screen,
                        skip: added - screen,
                        due: self.now.get() + 0.14,
                    });
                }
            }
        }
        if instant && self.closing.borrow().as_ref().is_some_and(|c| c.list == id) {
            self.closing.take();
        }
        if self.closing.borrow().as_ref().is_some_and(|c| c.list == id) {
            let version = ctx.obj_get_str(list, "version").unwrap_or(Val::UNDEFINED);
            let version = ctx.new_array_from(&[version, Val::from(self.revision.get() as f64)]);
            ctx.obj_set_str(list, "version", version);
        }
        self.lists.borrow_mut().insert(
            id,
            ListState {
                count,
                key,
                reveal,
                mounted: Weak::new(),
            },
        );
        let Some(Reveal { at, skip, .. }) = reveal else {
            return Ok(Val::UNDEFINED);
        };
        if let Some(versions) = ctx
            .obj_get_str(list, "rowVersions")
            .filter(|v| ctx.array_len(*v) == Some(count))
        {
            let trimmed = ctx.new_array(count - skip);
            for i in (0..at).chain(at + skip..count) {
                let v = ctx.array_get(versions, i).unwrap_or(Val::UNDEFINED);
                ctx.array_push(trimmed, v);
            }
            ctx.obj_set_str(list, "rowVersions", trimmed);
        }
        ctx.obj_set_str(list, "count", Val::from(count - skip));
        Ok(ctx.new_array_from(&[Val::from(at), Val::from(skip)]))
    }
}

fn virtual_rows(motion: Rc<ListMotion>) -> HostNode {
    HostNode::new("virtualRows", move |args| {
        let [list]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one virtual list")?;
        let mut list = list;
        let mut overscan = 0.35;
        if let Some(id) = args.string("list")
            && let Some(state) = motion.lists.borrow_mut().get_mut(id)
        {
            let mounted = Arc::new(());
            state.mounted = Arc::downgrade(&mounted);
            list = list.data(mounted);
            if let Some(reveal) = state.reveal {
                overscan = 1.15;
                list = list.on_layout_tx(move |_: &mut Window, _, tx| {
                    tx.wake_at(reveal.due);
                    tx.live_only();
                });
            }
        }
        list = list.virtual_overscan(overscan, 0.15);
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
    .props(|p| matches!(p, "navigate" | "switching" | "list"))
}

fn fold(motion: Rc<ListMotion>) -> HostNode {
    HostNode::new("fold", move |args| {
        let mut children = std::mem::take(&mut args.children);
        let order = args
            .number("order")
            .unwrap_or_default()
            .clamp(i16::MIN as f64, i16::MAX as f64) as i16;
        if children.is_empty() {
            return Ok(rune::col().paint_order(order).arrives_whole());
        }
        let end = args.number("collapseEnd");
        let list = args.string("focusReturn").unwrap_or_default();
        let (shift, fading) = match motion.closing.borrow_mut().as_mut() {
            Some(c) if c.list == list && order > c.order => {
                if end.is_some() {
                    c.following = Some(c.following.map_or(order, |next| next.min(order)));
                }
                (-c.distance, c.following.is_none_or(|next| order < next))
            }
            _ => (0., false),
        };
        let key = args.string("keepOnScreen").map(str::to_owned);
        let press = args.press_later("onPress");
        if let Some(key) = key
            && let Some(button) = children.pop()
        {
            let button = if let Some(press) = press {
                let list = list.to_owned();
                let y = Rc::new(Cell::new(0.));
                let top = y.clone();
                let target = key.clone();
                let motion = motion.clone();
                let reduced = args.reduced_motion();
                button
                    .on_layout_tx(move |_: &mut Window, [_, y, _, _], tx| {
                        top.set(y);
                        tx.live_only();
                    })
                    .on_press(move |window: &mut Window, tx: &mut rune::Tx| {
                        if motion.closing.take().is_some() {
                            motion.invalidate();
                        }
                        if !reduced
                            && !list.is_empty()
                            && let Some(end) = end.filter(|v| *v > 0.)
                            && let Some((scroll, distance)) =
                                window.scroll_clamp(y.get(), end as f32)
                        {
                            tx.scroll_to_with(target.clone(), 0., scroll, FOLD_SPRING);
                            let due = tx.clock() + f64::from(FOLD_SPRING.duration);
                            motion.closing.replace(Some(Closing {
                                list: list.clone(),
                                order,
                                distance,
                                following: None,
                                due,
                                press: press.clone(),
                            }));
                            motion.invalidate();
                            tx.wake_at(due);
                        } else {
                            press.run(window, tx, vec![]);
                        }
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
        } else if let Some(press) = press
            && let Some(button) = children.pop()
        {
            children.push(press.attach(button, vec![]));
        }
        let row = rune::col()
            .offset_motion(FOLD_SPRING)
            .opacity_motion(Spring::new(0.13, 0.))
            .paint_order(if fading { -1 } else { order })
            .opacity(if fading { 0. } else { 1. })
            .offset(0., if fading { 0. } else { shift })
            .animated_changes()
            .children(children.into_iter().map(|child| {
                if fading {
                    child
                        .animated_changes()
                        .offset(0., shift)
                        .offset_motion(FOLD_SPRING)
                } else {
                    child.instant_changes()
                }
            }));
        let row = if !list.is_empty() {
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
            "collapseEnd" | "onPress" | "order" | "keepOnScreen" | "focusReturn"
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
        let lists = Rc::new(ListMotion::default());
        let state = lists.clone();
        let mut options = ScriptOptions::new()
            .setup(move |host| {
                state.lists.borrow_mut().clear();
                state.closing.take();
                let state = state.clone();
                let prepare = host.ctx().new_local_fn("prepareRows", move |ctx, args| {
                    state.prepare(ctx, args.get(0), args.get(1).as_bool().unwrap_or_default())
                });
                host.register_module("@unblock/prepareRows", prepare);
                Ok(())
            })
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
            .node(virtual_rows(lists.clone()))
            .node(fold(lists.clone()))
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
            motion: lists,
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
