//! The toaster: sizes, timing and gestures from Sonner (https://github.com/emilkowalski/sonner,
//! Copyright (c) 2023 Emil Kowalski, MIT License), over Rune's port of its stack.

use crate::{view::Motion, window::Window};
use rune::{Anim, Curve, Easing, Edge, El, Live, Phase, Transition};
use rune_kit::{ToastEvent, ToastPage, ToastStack, ToastTimer, toast_stack};
use rune_psychoscript::{Data, HostNode, Press};
use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
};

const GAP: f32 = 14.;
const ONE_LINE: f32 = 56.;
const MOVE: Anim = Anim::new(Curve::tween(0.4, Easing::EASE));
const LEAVE: Anim = Anim::new(Curve::tween(0.2, Easing::EASE_OUT));
const SWIPE_DISTANCE: f32 = 45.;
const SWIPE_SPEED: f32 = 110.;
const CLEARANCE: f32 = 8.;

#[derive(Default)]
pub(crate) struct Toaster {
    stack: ToastStack<()>,
    heights: HashMap<String, f32>,
    swipes: HashMap<String, Live<[f32; 2]>>,
    /// Toasts that closed here while the view still lists them.
    closed: HashSet<String>,
    thrown: Option<Edge>,
    on_close: Option<Press>,
    undos: Vec<Undo>,
    on_undo: Option<Press>,
    /// The text fields written in since each toast showed.
    written: HashMap<String, HashSet<String>>,
    pointed: bool,
    focused: bool,
}

/// What a listed toast can take back, and the discarded draft it brings back, if it is one.
#[derive(Clone)]
struct Undo {
    toast: String,
    draft: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
struct Place {
    bottom: bool,
    /// The side it leaves by, unless it is centered.
    side: Option<Edge>,
}

impl Place {
    fn parse(position: &str) -> Option<Self> {
        let (y, x) = position.split_once('-')?;
        Some(Self {
            bottom: match y {
                "bottom" => true,
                "top" => false,
                _ => return None,
            },
            side: match x {
                "left" => Some(Edge::Leading),
                "right" => Some(Edge::Trailing),
                "center" => None,
                _ => return None,
            },
        })
    }

    fn edge(self) -> Edge {
        if self.bottom { Edge::Bottom } else { Edge::Top }
    }

    /// How far a swipe moves the toast, and the edge it leaves by if let go there.
    fn swipe(self, dx: f32, dy: f32) -> ([f32; 2], Option<Edge>) {
        let (horizontal, distance, toward) = if dx.abs() > dy.abs() {
            let toward = match self.side {
                Some(Edge::Leading) => -1.,
                Some(_) => 1.,
                None => return ([0., 0.], None),
            };
            (true, dx, toward)
        } else {
            (false, dy, if self.bottom { 1. } else { -1. })
        };
        let out = distance * toward > 0.;
        let distance = if out { distance } else { resisted(distance) };
        let offset = if horizontal {
            [distance, 0.]
        } else {
            [0., distance]
        };
        let edge = if horizontal {
            self.side
        } else {
            Some(self.edge())
        };
        (offset, edge.filter(|_| out))
    }
}

fn resisted(distance: f32) -> f32 {
    distance / (1.5 + distance.abs() / 20.)
}

impl Toaster {
    fn list(&mut self, listed: &[(String, Option<f64>)], now: f64) {
        self.closed
            .retain(|key| listed.iter().any(|(listed, _)| listed == key));
        let gone: Vec<_> = self
            .stack
            .entries()
            .iter()
            .filter(|entry| !listed.iter().any(|(key, _)| *key == entry.key))
            .map(|entry| entry.key.clone())
            .collect();
        for key in gone {
            self.remove(&key, now);
        }
        for (key, seconds) in listed {
            if self.closed.contains(key) || self.id(key).is_some() {
                continue;
            }
            self.stack.step(ToastEvent::Shown {
                key: key.clone(),
                options: (),
                secs: *seconds,
                now,
            });
        }
    }

    pub(crate) fn wrote(&mut self, field: &str) {
        for entry in self.stack.entries() {
            let written = self.written.entry(entry.key.clone()).or_default();
            written.insert(field.to_owned());
        }
    }

    fn newest_undo(&self) -> Option<(Undo, Press)> {
        let undo = self
            .stack
            .entries()
            .iter()
            .rev()
            .find_map(|entry| self.undos.iter().find(|undo| undo.toast == entry.key))?;
        Some((undo.clone(), self.on_undo.clone()?))
    }

    fn id(&self, key: &str) -> Option<u64> {
        let entry = self.stack.entries().iter().find(|entry| entry.key == key)?;
        Some(entry.id)
    }

    fn remove(&mut self, key: &str, now: f64) {
        if let Some(id) = self.id(key) {
            self.stack.step(ToastEvent::Dismissed { id: Some(id), now });
        }
        self.heights.remove(key);
        self.swipes.remove(key);
        self.written.remove(key);
    }

    fn close(&mut self, key: &str, now: f64) {
        self.remove(key, now);
        self.closed.insert(key.to_owned());
    }

    fn height(&self, id: u64) -> f32 {
        let entry = self.stack.entries().iter().find(|entry| entry.id == id);
        entry
            .and_then(|entry| self.heights.get(&entry.key))
            .copied()
            .unwrap_or(ONE_LINE)
    }

    /// Runs the timers, and gives what tells the view about each toast whose time is up.
    pub(crate) fn expire(&mut self, now: f64, tx: &mut rune::Tx) -> Vec<(Press, String)> {
        if self.stack.entries().is_empty() {
            return Vec::new();
        }
        let page = if tx.window_visible() {
            ToastPage::Shown
        } else {
            ToastPage::Hidden
        };
        if self.stack.page() != page {
            self.stack.step(ToastEvent::Page { page, now });
        }
        let due: Vec<_> = self
            .stack
            .entries()
            .iter()
            .filter(|entry| matches!(entry.timer, ToastTimer::Running { due } if due <= now))
            .map(|entry| entry.key.clone())
            .collect();
        for key in &due {
            self.close(key, now);
        }
        self.wake(tx);
        let on_close = self.on_close.clone();
        due.into_iter()
            .filter_map(|key| Some((on_close.clone()?, key)))
            .collect()
    }

    fn wake(&self, tx: &mut rune::Tx) {
        if let Some(due) = self.stack.next_due() {
            tx.wake_at(due);
        }
    }
}

pub(crate) fn told(key: String) -> Vec<(&'static str, Data)> {
    vec![("key", Data::String(key))]
}

/// Takes the undo key for the newest toast with an Undo. What was written since comes back first, so
/// a field written in keeps the key, and a terminal always does.
pub(crate) fn undo_key(window: &mut Window, event: &rune::KeyEvent, tx: &mut rune::Tx) -> bool {
    let toaster = window.shell.motion.toaster.borrow();
    let Some((undo, press)) = toaster.newest_undo() else {
        return false;
    };
    let written = toaster.written.get(&undo.toast);
    let writing = tx
        .focused()
        .is_some_and(|field| written.is_some_and(|fields| fields.contains(field)));
    drop(toaster);
    let pressed = rune::Chord::parse("mod+z").is_ok_and(|chord| chord.matches_tx(event, tx));
    if !pressed || writing || tx.key_repeat() || window.shortcut_condition("terminalFocus", tx) {
        return false;
    }
    if let Some(draft) = &undo.draft {
        window.undo_discard(draft);
    }
    press.run(window, tx, told(undo.toast));
    true
}

/// Steps the stack, and draws again only when it opened or closed.
fn step(motion: &Motion, event: ToastEvent<()>, tx: &mut rune::Tx) {
    let mut toaster = motion.toaster.borrow_mut();
    let was = toaster.stack.stack().expanded();
    toaster.stack.step(event);
    toaster.wake(tx);
    if toaster.stack.stack().expanded() == was {
        tx.live_only();
    } else {
        motion.invalidate();
    }
}

/// Keeps the stack open while the pointer or the keyboard is in it.
fn attend(motion: &Motion, tx: &mut rune::Tx, change: impl FnOnce(&mut Toaster)) {
    let now = motion.now();
    let mut toaster = motion.toaster.borrow_mut();
    change(&mut toaster);
    let event = if toaster.pointed || toaster.focused {
        ToastEvent::PointerOver { now }
    } else {
        ToastEvent::PointerLeft { now }
    };
    drop(toaster);
    step(motion, event, tx);
}

fn on_swipe(card: El, motion: Rc<Motion>, key: String, place: Place, on_close: Press) -> El {
    card.on_drag(move |window: &mut Window, drag: &mut rune::Drag, tx| {
        let now = motion.now();
        let live = motion.toaster.borrow().swipes.get(&key).cloned();
        let Some(live) = live else {
            return tx.live_only();
        };
        let (offset, edge) = place.swipe(drag.dx, drag.dy);
        match drag.phase {
            Phase::Down => step(&motion, ToastEvent::Pressed { now }, tx),
            Phase::Move => {
                live.snap(offset);
                tx.live_only();
            }
            Phase::Up => {
                let distance = offset[0].abs() + offset[1].abs();
                let speed = match edge {
                    Some(Edge::Leading) => -drag.velocity[0],
                    Some(Edge::Trailing) => drag.velocity[0],
                    Some(Edge::Top) => -drag.velocity[1],
                    Some(Edge::Bottom) => drag.velocity[1],
                    None => 0.,
                };
                let far = distance >= SWIPE_DISTANCE || speed > SWIPE_SPEED;
                if edge.is_none() || drag.cancelled() || !far {
                    step(&motion, ToastEvent::Released { now }, tx);
                    live.set([0., 0.]);
                    return;
                }
                let mut toaster = motion.toaster.borrow_mut();
                toaster.stack.step(ToastEvent::Released { now });
                toaster.close(&key, now);
                toaster.thrown = edge;
                drop(toaster);
                motion.invalidate();
                on_close.run(window, tx, told(key.clone()));
            }
        }
    })
}

/// `inset` from the foot of the window, or above each of `keys` that the toasts would cover.
fn foot(keys: &[String], inset: f32, x: f32, width: f32, reach: f32, window: f32) -> f32 {
    keys.iter()
        .filter_map(|key| {
            rune::memo::layout_with(key, move |[left, top, w, h]| {
                let beside = left >= x + width || left + w <= x;
                let above = top + h <= window - inset - reach;
                let raised = window - top + CLEARANCE;
                (!beside && !above && raised + reach <= window).then_some(raised)
            })?
        })
        .fold(inset, f32::max)
}

/// Stacks its `toasts`, each a surface and what it says, at a `position` such as `bottom-right`.
pub(crate) fn node(motion: Rc<Motion>) -> HostNode {
    HostNode::new("toaster", move |args| {
        let place = args
            .string("position")
            .and_then(Place::parse)
            .ok_or("Unknown toast position")?;
        let on_close = args.press_later("onClose").ok_or("Missing onClose")?;
        let number = |name| args.number(name).map(|n| n as f32);
        let x = number("x").ok_or("Missing x")?;
        let inset = number("inset").ok_or("Missing inset")?;
        let width = number("width").ok_or("Missing width")?;
        let Some(Data::List(toasts)) = args.data("toasts") else {
            return Err("Missing toasts".into());
        };
        let above: Vec<String> = match args.data("above") {
            Some(Data::List(keys)) => keys
                .iter()
                .filter_map(|key| Some(key.as_str()?.to_owned()))
                .collect(),
            _ => return Err("Missing above".into()),
        };
        let listed: Vec<(String, Option<f64>)> = toasts
            .iter()
            .filter_map(|toast| {
                let key = toast.get("key").as_str()?.to_owned();
                Some((key, toast.get("seconds").as_f64()))
            })
            .collect();
        let undos = toasts
            .iter()
            .filter(|toast| matches!(toast.get("undo"), Data::Bool(true)))
            .filter_map(|toast| {
                Some(Undo {
                    toast: toast.get("key").as_str()?.to_owned(),
                    draft: toast.get("draft").as_str().map(str::to_owned),
                })
            })
            .collect();
        let on_undo = args.press_later("onUndo");
        let mut children = std::mem::take(&mut args.children).into_iter();
        let mut parts: HashMap<_, _> = listed
            .iter()
            .filter_map(|(key, _)| Some((key.clone(), (children.next()?, children.next()?))))
            .collect();

        let mut toaster = motion.toaster.borrow_mut();
        toaster.undos = undos;
        toaster.on_undo = on_undo;
        toaster.list(&listed, motion.now());
        toaster.on_close = Some(on_close.clone());
        let thrown = toaster.thrown.take();

        let away = Transition::move_edge(place.edge()).combined(Transition::opacity());
        let mut reach = 0f32;
        let mut stacked = Vec::new();
        for entry in toaster.stack.entries().to_vec() {
            let Some((surface, content)) = parts.remove(&entry.key) else {
                continue;
            };
            let at = toaster
                .stack
                .place(entry.id, |id| toaster.height(id))
                .ok_or("Missing toast")?;
            let lift = at.lift + at.index as f32 * (GAP - toast_stack::GAP);
            if at.visible {
                reach = reach.max(lift + at.height);
            }
            let swipe = toaster
                .swipes
                .entry(entry.key.clone())
                .or_insert_with(|| Live::new([0., 0.]))
                .clone();
            let content = content
                .opacity(if at.content { 1. } else { 0. })
                .opacity_motion(MOVE);
            let content = if at.content { content } else { content.inert() };
            let measured = motion.clone();
            let key = entry.key.clone();
            let card = surface
                .w(width)
                .child(
                    content.on_layout_tx(move |_: &mut Window, [_, _, _, height], tx| {
                        let mut toaster = measured.toaster.borrow_mut();
                        toaster.wake(tx);
                        if toaster.heights.insert(key.clone(), height) == Some(height) {
                            tx.live_only();
                        } else {
                            measured.invalidate();
                        }
                    }),
                )
                .h(at.height)
                .frame_motion(MOVE)
                .live_offset(swipe.smooth_with(MOVE));
            let card = on_swipe(
                card,
                motion.clone(),
                entry.key.clone(),
                place,
                on_close.clone(),
            );
            let up = if place.bottom { -1. } else { 1. };
            let (top, bottom) = if place.bottom {
                (None, Some(0.))
            } else {
                (Some(0.), None)
            };
            let leave = if at.content {
                away
            } else {
                Transition::offset(0., -up * 0.4 * at.height).combined(Transition::opacity())
            };
            stacked.push(
                rune::col()
                    .key(format!("toast-{}", entry.key))
                    .pin(Some(0.), top, None, bottom)
                    .offset(0., up * lift)
                    .offset_motion(MOVE)
                    .scale(at.scale)
                    .scale_motion(MOVE)
                    .opacity(if at.visible { 1. } else { 0. })
                    .opacity_motion(MOVE)
                    .transition(Transition::asymmetric(away, leave))
                    .transition_motion(MOVE, LEAVE)
                    .child(card),
            );
        }
        let (top, bottom) = if place.bottom {
            let window = motion.window_height();
            let bottom = if stacked.is_empty() {
                inset
            } else {
                foot(&above, inset, x, width, reach, window)
            };
            (None, Some(bottom))
        } else {
            (Some(inset), None)
        };
        let over = motion.clone();
        let within = motion.clone();
        let region = rune::col()
            .key("toaster")
            .role("region")
            .label("Notifications")
            .raise()
            .modal_exempt(true)
            .pin(Some(x), top, None, bottom)
            .size(width, reach)
            .animated_changes()
            .on_hover_change(move |_: &mut Window, inside, tx| {
                attend(&over, tx, |toaster| toaster.pointed = inside);
            })
            .on_focus_within_change(move |_: &mut Window, inside, tx| {
                let by_keyboard = inside && tx.focus_visible();
                attend(&within, tx, |toaster| toaster.focused = by_keyboard);
            })
            .children(stacked);
        Ok(match thrown {
            Some(edge) => region
                .child_exit(Transition::move_edge(edge).combined(Transition::opacity()))
                .child_exit_motion(LEAVE),
            None => region,
        })
    })
    .props(|p| {
        matches!(
            p,
            "position" | "x" | "inset" | "width" | "above" | "toasts" | "onClose" | "onUndo"
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_swipe_leaves_only_by_the_edges_its_position_touches() {
        let corner = Place::parse("bottom-right").unwrap();
        assert_eq!(corner.swipe(60., 2.), ([60., 0.], Some(Edge::Trailing)));
        assert_eq!(corner.swipe(2., 60.), ([0., 60.], Some(Edge::Bottom)));
        let (held, edge) = corner.swipe(-60., 0.);
        assert!(edge.is_none() && held[0] > -20., "pulled inward: {held:?}");
        let center = Place::parse("top-center").unwrap();
        assert_eq!(center.swipe(60., 0.), ([0., 0.], None));
        assert_eq!(center.swipe(0., -60.), ([0., -60.], Some(Edge::Top)));
    }
}
