use crate::{icons, images, theme::Theme, window::Window};
use rune::{Align, Anim, El, Shadow, Side, Spring, Transition, el};
use rune_psychoscript::{Data, HostCtx, HostNode, JsFn, Script, ScriptOptions, Sources, Val};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    sync::{Arc, Weak},
    time::Duration,
};

pub struct View {
    pub script: Script,
    pub(crate) motion: Rc<Motion>,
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
pub(crate) struct Motion {
    lists: RefCell<HashMap<String, ListState>>,
    frames: RefCell<HashMap<String, Frame>>,
    height: Cell<f32>,
    now: Cell<f64>,
    reduced: Cell<bool>,
    revision: Cell<u64>,
}

struct Frame {
    width: Rc<Cell<f32>>,
    mounted: Weak<()>,
    exiting: bool,
}

struct ListState {
    scroll: Rc<Cell<(f32, f32)>>,
    epoch: u64,
    last_fold: Option<f64>,
    clamp: bool,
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

impl Motion {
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

    pub fn poll(&self, now: f64, tx: &mut rune::Tx) {
        self.now.set(now);
        self.frames.borrow_mut().retain(|_, frame| {
            let keep = frame.mounted.strong_count() > 0;
            if frame.exiting {
                if keep {
                    tx.wake_at(now);
                } else {
                    self.invalidate();
                }
            }
            keep
        });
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
    }

    fn prepare(&self, ctx: &mut HostCtx<'_>, list: Val, switching: bool) -> Result<Val, Val> {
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
        let (scroll, epoch) = previous
            .as_ref()
            .map(|old| (old.scroll.clone(), old.epoch))
            .unwrap_or_default();
        let (offset, max) = scroll.get();
        let clamp = !switching
            && previous.as_ref().is_some_and(|old| {
                let mounted = old.count - old.reveal.map_or(0, |gap| gap.skip);
                count < mounted
                    && offset > 0.5
                    && max - offset < (mounted - count) as f32 * estimate
            });
        let mut last_fold = previous.as_ref().and_then(|old| old.last_fold);
        let interrupted = !self.reduced.get()
            && last_fold
                .is_some_and(|start| self.now.get() - start < f64::from(FOLD_SPRING.duration))
            && (switching || (max == 0. && previous.as_ref().is_some_and(|old| old.count < count)));
        if switching || interrupted {
            last_fold = None;
        } else if previous.as_ref().is_some_and(|old| old.count != count) {
            last_fold = Some(self.now.get());
        }
        let (scroll, epoch) = if clamp || interrupted {
            (Rc::default(), epoch.wrapping_add(1))
        } else {
            (scroll, epoch)
        };
        if !switching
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
        self.lists.borrow_mut().insert(
            id,
            ListState {
                scroll,
                epoch,
                clamp,
                last_fold,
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

fn virtual_rows(motion: Rc<Motion>) -> HostNode {
    HostNode::new("virtualRows", move |args| {
        let mut children = std::mem::take(&mut args.children);
        let mut list = children.pop().ok_or("Expected a virtual list")?;
        let mut viewport = rune::col()
            .w_full()
            .grow(1.)
            .min_h(0.)
            .shrink()
            .scroll(rune::ScrollSpec::default());
        let mut overscan = 0.35;
        if let Some(id) = args.string("list")
            && let Some(state) = motion.lists.borrow_mut().get_mut(id)
        {
            let scroll = state.scroll.clone();
            viewport = viewport
                .key(format!("{}-{}", id, state.epoch))
                .scroll(rune::ScrollSpec {
                    stick_bottom: state.clamp,
                })
                .on_scroll_offset(move |p| scroll.set((p.offset[1], p.max[1])))
                .transition(Transition::opacity())
                .transition_motion(Spring::new(0.1, 0.), Spring::new(0.1, 0.))
                .animated_changes();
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
        let list = if args.flag("switching") {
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
        };
        children.push(list);
        Ok(rune::col()
            .child_exit(Transition::opacity())
            .child_exit_motion(Spring::new(0.1, 0.))
            .child(viewport.children(children)))
    })
    .props(|p| matches!(p, "navigate" | "switching" | "list"))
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
        if let Some(button) = children.pop() {
            let button = args.on_press(button, "onPress");
            let button = if let Some(key) = args.string("keepOnScreen").map(str::to_owned) {
                button
                    .press_on_down()
                    .chain_on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                        tx.animated();
                        tx.keep_on_screen(key.clone());
                    })
            } else {
                button
            };
            children.push(button);
        }
        let row = rune::col()
            .paint_order(order)
            .animated_changes()
            .children(children.into_iter().map(El::instant_changes));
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
    .props(|p| matches!(p, "onPress" | "order" | "keepOnScreen" | "focusReturn"))
}

fn motion(motion: Rc<Motion>) -> HostNode {
    HostNode::new("motion", move |args| {
        let mut children = std::mem::take(&mut args.children);
        let move_frame = args.flag("moveFrame");
        let child = if move_frame {
            let mut frame = rune::col();
            if args.reduced_motion()
                && let Some(key) = args.string("key")
            {
                frame = frame.key(key);
                let mut frames = motion.frames.borrow_mut();
                if let Some(child) = children.pop() {
                    let mounted = Arc::new(());
                    children.push(child.data(mounted.clone()));
                    let width = frames.get(key).map(|f| f.width.clone()).unwrap_or_default();
                    frames.insert(
                        key.to_owned(),
                        Frame {
                            width: width.clone(),
                            mounted: Arc::downgrade(&mounted),
                            exiting: false,
                        },
                    );
                    frame = frame.on_layout_tx(move |_: &mut Window, [_, _, w, _], tx| {
                        width.set(w);
                        tx.live_only();
                    });
                } else if let Some(previous) = frames.get_mut(key) {
                    previous.exiting = true;
                    frame = frame.min_w(previous.width.get());
                }
            }
            frame.children(children)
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
        let previous = Cell::new(None);
        Ok(
            child.on_layout_tx(move |window: &mut Window, [_, y, _, _], tx| {
                if previous.replace(Some(y)).is_some_and(|old| old != y) {
                    window.reset_hover_delay(tx);
                } else {
                    tx.live_only();
                }
            }),
        )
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
        let animations = Rc::new(Motion::default());
        let state = animations.clone();
        let mut options = ScriptOptions::new()
            .setup(move |host| {
                state.lists.borrow_mut().clear();
                state.frames.borrow_mut().clear();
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
            .node(motion(animations.clone()))
            .node(virtual_rows(animations.clone()))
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
            motion: animations,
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
