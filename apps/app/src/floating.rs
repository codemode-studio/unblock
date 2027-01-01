//! What a person drags freely: a box that floats over a view, and the grips that resize one.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
};

use rune::{Cursor, Drag, El, Live, Phase, Spring, Tx, el};
use rune_psychoscript::{Data, HostNode};

use crate::window::Window;

/// A press that travels less than this is still a press.
const TRAVEL: f32 = 5.;
const SETTLES: Spring = Spring::new(0.28, 0.1);

struct Box {
    /// How far it is drawn from its place.
    away: Live<[f32; 2]>,
    rest: [f32; 2],
    held: bool,
    thrown: Option<Thrown>,
}

/// How fast a box was let go of.
enum Thrown {
    /// Until the view says where its place is.
    Dropped([f32; 2]),
    /// Until it is laid out there.
    Moved([f32; 2]),
}

thread_local! {
    static BOXES: RefCell<HashMap<String, Rc<RefCell<Box>>>> = RefCell::default();
}

fn fields(named: &[(&'static str, f32)]) -> Vec<(&'static str, Data)> {
    named
        .iter()
        .map(|(name, value)| (*name, Data::Number(f64::from(*value))))
        .collect()
}

/// Draws its child over a view, `left` or `right` and `top` or `bottom` points from its sides,
/// where a person can drag it from. That place is at `x` and `y` of the view. `onDrop` hears where
/// they let go of it and how fast it went, and it then goes to its next place.
pub(crate) fn floating_box() -> HostNode {
    HostNode::new("floatingBox", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let id = args
            .string("id")
            .ok_or("Missing floating box id")?
            .to_owned();
        let side = |name: &str| args.number(name).map(|points| points as f32);
        let point = |name: &str| side(name).unwrap_or_default();
        let (rest, size) = ([point("x"), point("y")], [point("width"), point("height")]);
        let on_drop = args.press_later("onDrop").ok_or("Missing onDrop")?;
        let on_press = args.press_later("onPress");
        let state = BOXES.with_borrow_mut(|boxes| {
            boxes
                .entry(id.clone())
                .or_insert_with(|| {
                    Rc::new(RefCell::new(Box {
                        away: Live::new([0.; 2]),
                        rest,
                        held: false,
                        thrown: None,
                    }))
                })
                .clone()
        });
        let away = {
            let mut state = state.borrow_mut();
            let from = std::mem::replace(&mut state.rest, rest);
            let [x, y] = [from[0] - rest[0], from[1] - rest[1]];
            if let Some(Thrown::Dropped(velocity)) = state.thrown {
                state.thrown = None;
                if args.reduced_motion() {
                    state.away.snap([0.; 2]);
                } else if x.hypot(y) < 1. {
                    state.away.set_with_velocity([0.; 2], velocity);
                } else {
                    let away = state.away.get();
                    state.away.snap([away[0] + x, away[1] + y]);
                    state.thrown = Some(Thrown::Moved(velocity));
                }
            }
            state.away.clone()
        };
        let landed = state.clone();
        Ok(el()
            .key(format!("floating-{id}"))
            .pin(side("left"), side("top"), side("right"), side("bottom"))
            .size(size[0], size[1])
            .cursor(Cursor::Grab)
            .child(child)
            .on_drag(move |window: &mut Window, drag: &mut Drag, tx: &mut Tx| {
                let mut state = state.borrow_mut();
                let travels = drag.dx.hypot(drag.dy) >= TRAVEL;
                match drag.phase {
                    Phase::Down => {
                        drag.data_xy = state.away.get();
                        tx.live_only();
                    }
                    Phase::Move => {
                        if travels || state.held {
                            state.held = true;
                            let [x, y] = drag.data_xy;
                            state.away.snap([x + drag.dx, y + drag.dy]);
                        }
                        tx.live_only();
                    }
                    Phase::Up => {
                        let held = std::mem::take(&mut state.held);
                        if drag.cancelled() {
                            state.away.set([0.; 2]);
                            return tx.live_only();
                        }
                        if !held {
                            drop(state);
                            return match &on_press {
                                Some(press) => press.run(window, tx, Vec::new()),
                                None => tx.live_only(),
                            };
                        }
                        let ([x, y], [left, top]) = (state.away.get(), state.rest);
                        let [vx, vy] = drag.velocity;
                        state.thrown = Some(Thrown::Dropped([vx, vy]));
                        drop(state);
                        let dropped =
                            fields(&[("x", left + x), ("y", top + y), ("vx", vx), ("vy", vy)]);
                        on_drop.run(window, tx, dropped);
                    }
                }
            })
            .on_layout_tx(move |_: &mut Window, _, tx| {
                let mut state = landed.borrow_mut();
                if let Some(Thrown::Moved(velocity)) = state.thrown {
                    state.thrown = None;
                    state.away.set_with_velocity([0.; 2], velocity);
                }
                tx.live_only();
            })
            .on_unmount(move |_: &mut Window, tx| {
                BOXES.with_borrow_mut(|boxes| boxes.remove(&id));
                tx.live_only();
            })
            .live_offset(away.smooth(SETTLES)))
    })
    .props(|name| {
        matches!(
            name,
            "id" | "left"
                | "right"
                | "top"
                | "bottom"
                | "x"
                | "y"
                | "width"
                | "height"
                | "onDrop"
                | "onPress"
        )
    })
}

/// Says how far its child is dragged both ways: `onMove({phase, x, y})`, with the phase `move`,
/// `drop` or `cancel`.
pub(crate) fn drag_grip() -> HostNode {
    HostNode::new("dragGrip", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let on_move = args.press_later("onMove").ok_or("Missing onMove")?;
        let cursor = match args.string("direction") {
            Some("x") => Cursor::ResizeEw,
            Some("y") => Cursor::ResizeNs,
            Some("down") => Cursor::ResizeNwse,
            Some("up") => Cursor::ResizeNesw,
            _ => return Err("Unknown drag direction".into()),
        };
        Ok(child.cursor(cursor).on_drag(
            move |window: &mut Window, drag: &mut Drag, tx: &mut Tx| {
                let now = [drag.dx.round(), drag.dy.round()];
                let phase = match drag.phase {
                    Phase::Down => {
                        drag.data_xy = [0.; 2];
                        return tx.live_only();
                    }
                    Phase::Move if now == drag.data_xy => return tx.live_only(),
                    Phase::Move => "move",
                    Phase::Up if drag.cancelled() => "cancel",
                    Phase::Up => "drop",
                };
                drag.data_xy = now;
                let mut moved = fields(&[("x", now[0]), ("y", now[1])]);
                moved.push(("phase", Data::String(phase.into())));
                on_move.run(window, tx, moved);
            },
        ))
    })
    .props(|name| matches!(name, "direction" | "onMove"))
}

/// Says how large its child is laid out, at first and each time that changes.
pub(crate) fn measured() -> HostNode {
    HostNode::new("measured", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let on_size = args.press_later("onSize").ok_or("Missing onSize")?;
        let (width, height) = (args.number("width"), args.number("height"));
        let known = Cell::new(width.zip(height).map(|(w, h)| [w as f32, h as f32]));
        Ok(
            child.chain_on_layout_tx(move |window: &mut Window, [_, _, width, height], tx| {
                if known.replace(Some([width, height])) == Some([width, height]) {
                    return tx.live_only();
                }
                on_size.run(window, tx, fields(&[("width", width), ("height", height)]));
            }),
        )
    })
    .props(|name| matches!(name, "width" | "height" | "onSize"))
}
