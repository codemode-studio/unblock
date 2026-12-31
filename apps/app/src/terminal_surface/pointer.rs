//! The mouse in a terminal: selecting, scrolling, following links, and the program's own mouse.

use super::{PAD_X, PAD_TOP, SCROLLBAR, Surface, cell, edge, input, links};
use crate::{theme::Palette, window::Window};
use rune::{Anim, Cursor, Drag, El, Phase, PointerButton, PointerEvent, Tx, WheelEvent, el};
use rune_psychoscript::Data;
use std::{cell::Cell, rc::Rc};
use terminal::{
    CellFlags, GhosttyKey, GridPoint, KeyInput, MouseBtn, MouseInput, MouseKind, ScrollOp,
    SelectionOp, TerminalSession, TerminalSnapshot,
};

/// Travel, in points, that makes a press a drag.
const DRAGGED: f32 = 3.;

#[derive(Clone, Copy, Default, PartialEq)]
enum Selecting {
    #[default]
    No,
    /// From this column and row of the whole scrollback.
    From(u16, u32),
    /// Moving the end of the selection there was.
    Extending,
}

#[derive(Clone, Copy)]
struct AtEdge {
    direction: i8,
    due: f64,
    block: bool,
}

#[derive(Default)]
pub(super) struct Drags {
    selecting: Cell<Selecting>,
    at_edge: Cell<Option<AtEdge>>,
    wheel: Cell<f32>,
}

impl Drags {
    /// Goes on scrolling while a drag is held at an edge with more past it. Returns when to look next.
    pub(super) fn scroll_at_edge(&self, session: &TerminalSession, now: f64) -> Option<f64> {
        let mut held = self.at_edge.get()?;
        if now >= held.due {
            held.due = now + edge::STEP_SECS;
            self.at_edge.set(Some(held));
            let snapshot = session.peek();
            let bar = snapshot.scrollbar;
            let more = match held.direction < 0 {
                true => bar.offset > 0,
                false => bar.offset + bar.len < bar.total,
            };
            if !more {
                return Some(held.due);
            }
            let end = match held.direction < 0 {
                true => GridPoint::Viewport { col: 0, row: 0 },
                false => GridPoint::Viewport {
                    col: snapshot.cols.saturating_sub(1),
                    row: snapshot.rows.saturating_sub(1),
                },
            };
            session.scroll(ScrollOp::Delta(isize::from(held.direction) * edge::LINES));
            session.select(match self.selecting.get() {
                Selecting::From(col, row) => SelectionOp::Range {
                    start: GridPoint::Screen { col, row },
                    end,
                    rectangular: held.block,
                },
                _ => SelectionOp::Extend(end),
            });
        }
        Some(held.due)
    }
}

/// The cell under the pointer, and whether a click there would follow its link.
#[derive(Clone, Copy, Default, PartialEq)]
pub(super) struct Hover {
    cell: Option<(u16, u16)>,
    follows: bool,
}

fn follow_held(mods: rune::Mods) -> bool {
    !mods.alt
        && match cfg!(target_os = "macos") {
            true => mods.cmd,
            false => mods.ctrl,
        }
}

impl Surface {
    /// The point in the text and the cell under it.
    fn cell_under(&self, x: f32, y: f32) -> Option<(f32, f32, u16, u16)> {
        let cells = self.cells.get()?;
        let snapshot = self.session.peek();
        let most = (snapshot.cols.max(1), snapshot.rows.max(1));
        Some(cell::cell_at(
            x,
            y,
            (PAD_X, PAD_TOP),
            (cells.w, cells.h),
            most,
        ))
    }

    pub(super) fn hovered_link(&self, snapshot: &TerminalSnapshot) -> (Vec<(u16, u16, u16)>, bool) {
        let hover = self.hover.get();
        let Some((col, row)) = hover.cell.filter(|_| !snapshot.mouse_tracking) else {
            return (Vec::new(), false);
        };
        let spans = links::span(snapshot, col, row);
        let follows = hover.follows && !spans.is_empty();
        (spans, follows)
    }

    fn mouse(&self, kind: MouseKind, button: MouseBtn, (x, y): (f32, f32), mods: rune::Mods) {
        self.session.send_mouse(MouseInput {
            kind,
            button,
            x_px: x,
            y_px: y,
            shift: mods.shift,
            ctrl: mods.ctrl,
            alt: mods.alt,
            cmd: input::logo_held(mods),
        });
    }

    fn on_drag(&self, drag: &mut Drag, tx: &mut Tx) {
        if drag.phase == Phase::Down {
            tx.focus(self.key.clone(), false);
            self.light_cursor(tx.clock());
        }
        tx.live_only();
        tx.request_poll();
        let Some((x, y, col, row)) = self.cell_under(drag.x, drag.y) else {
            return;
        };
        let (mods, button) = (tx.mods(), tx.button());
        let snapshot = self.session.peek();
        if snapshot.mouse_tracking && !mods.shift && self.can_type() {
            let kind = match drag.phase {
                Phase::Down => MouseKind::Press,
                Phase::Move => MouseKind::Move,
                Phase::Up => MouseKind::Release,
            };
            let button = match button {
                PointerButton::Middle => MouseBtn::Middle,
                _ => MouseBtn::Left,
            };
            return self.mouse(kind, button, (x, y), mods);
        }
        if button != PointerButton::Primary {
            return;
        }
        let here = GridPoint::Viewport { col, row };
        let selecting = self.drags.selecting.get();
        let moved = drag.dx.hypot(drag.dy) > DRAGGED;
        match drag.phase {
            Phase::Down if mods.shift && self.session.selected_text().is_some() => {
                self.drags.selecting.set(Selecting::Extending);
                self.session.select(SelectionOp::Extend(here));
            }
            Phase::Down => {
                let top = snapshot.scrollbar.offset as u32;
                self.drags
                    .selecting
                    .set(Selecting::From(col, top + u32::from(row)));
                self.session.select(match drag.clicks {
                    0 | 1 => SelectionOp::Clear,
                    2 => SelectionOp::Word(here),
                    _ => SelectionOp::Line(here),
                });
            }
            Phase::Move => {
                match selecting {
                    Selecting::Extending => self.session.select(SelectionOp::Extend(here)),
                    Selecting::From(col, row) if moved => self.session.select(SelectionOp::Range {
                        start: GridPoint::Screen { col, row },
                        end: here,
                        rectangular: mods.alt,
                    }),
                    _ => return,
                }
                let height = self
                    .cells
                    .get()
                    .map_or(0., |cells| f32::from(snapshot.rows) * cells.h);
                let direction = edge::edge_dir(drag.y - PAD_TOP, height);
                let held = self.drags.at_edge.get();
                self.drags.at_edge.set(match held {
                    _ if direction == 0 => None,
                    Some(held) if held.direction == direction => Some(held),
                    _ => Some(AtEdge {
                        direction,
                        due: tx.clock() + edge::STEP_SECS,
                        block: mods.alt,
                    }),
                });
            }
            Phase::Up => {
                self.drags.selecting.set(Selecting::No);
                self.drags.at_edge.set(None);
                if !moved && drag.clicks == 1 && follow_held(mods) {
                    self.follow(&snapshot, col, row, mods.shift, tx);
                }
            }
        }
    }

    fn follow(&self, snapshot: &TerminalSnapshot, col: u16, row: u16, outside: bool, tx: &mut Tx) {
        let named = snapshot
            .screen_rows
            .get(usize::from(row))
            .and_then(|line| line.cells.get(usize::from(col)))
            .is_some_and(|cell| cell.flags.contains(CellFlags::HYPERLINK))
            .then(|| self.session.hyperlink_at(col, row))
            .flatten();
        let target = match named {
            Some(url) => Some(links::Target::Url(url)),
            None => links::at(snapshot, col, row),
        };
        let file = |path: String, line: Option<u32>| {
            let folder = links::shell_folder(snapshot, &self.cwd);
            let path = match path.starts_with('/') {
                true => path,
                false => format!(
                    "{}/{}",
                    folder.trim_end_matches('/'),
                    path.trim_start_matches("./")
                ),
            };
            let mut fields = vec![("path", Data::String(path))];
            if let Some(line) = line {
                fields.push(("line", Data::Number(f64::from(line))));
            }
            fields
        };
        let fields = match target {
            Some(links::Target::File { path, line }) => file(path, line),
            Some(links::Target::Url(url)) => {
                if let Some(rest) = url.strip_prefix("file://") {
                    let Some(slash) = rest.find('/') else { return };
                    file(rest[slash..].to_owned(), None)
                } else if url.starts_with("http://") || url.starts_with("https://") {
                    if outside || !self.browses.get() {
                        let _ = tx.open_url(&url);
                        return;
                    }
                    vec![("url", Data::String(url))]
                } else {
                    return;
                }
            }
            None => return,
        };
        self.asked_press(|presses| presses.link.clone(), fields, tx);
    }

    fn on_wheel(&self, event: WheelEvent, tx: &mut Tx) {
        tx.live_only();
        let Some(cells) = self.cells.get() else {
            return;
        };
        let snapshot = self.session.peek();
        let step = cells.h * if event.precise { 1. } else { 0.5 };
        let travel = self.drags.wheel.get() + event.dy;
        let lines = (travel / step).trunc() as isize;
        self.drags.wheel.set(travel - lines as f32 * step);
        if lines == 0 {
            return;
        }
        let times = lines.unsigned_abs().min(50);
        if snapshot.mouse_tracking && !event.mods.shift {
            let button = match lines > 0 {
                true => MouseBtn::WheelUp,
                false => MouseBtn::WheelDown,
            };
            let at = ((event.x - PAD_X).max(0.), (event.y - PAD_TOP).max(0.));
            for _ in 0..times {
                self.mouse(MouseKind::Press, button, at, event.mods);
            }
        } else if snapshot.alt_screen {
            // A pager that didn't ask for the mouse scrolls by arrow keys.
            let key = match lines > 0 {
                true => GhosttyKey::ArrowUp,
                false => GhosttyKey::ArrowDown,
            };
            for _ in 0..times {
                self.session.send_key(KeyInput::press(key));
            }
        } else {
            self.session.scroll(ScrollOp::Delta(-lines));
        }
    }

    pub(super) fn selecting(&self) -> bool {
        self.drags.selecting.get() != Selecting::No
    }

    /// `x` and `y` are inside the surface, where the view pins the menu.
    fn on_menu(&self, x: f32, y: f32, tx: &mut Tx) {
        let fields = vec![
            ("x", Data::Number(f64::from(x))),
            ("y", Data::Number(f64::from(y))),
        ];
        self.asked_press(|presses| presses.menu.clone(), fields, tx);
    }

    fn on_pointer_move(&self, event: &PointerEvent, tx: &mut Tx) {
        tx.live_only();
        let Some((x, y, col, row)) = self.cell_under(event.x, event.y) else {
            return;
        };
        let mods = tx.mods();
        let snapshot = self.session.peek();
        if snapshot.mouse_tracking && !mods.shift {
            if self.can_type() && !event.pressing {
                self.mouse(MouseKind::Move, MouseBtn::None, (x, y), mods);
            }
            return;
        }
        self.set_hover(
            &snapshot,
            Hover {
                cell: Some((col, row)),
                follows: follow_held(mods),
            },
            tx,
        );
    }

    fn set_hover(&self, snapshot: &TerminalSnapshot, next: Hover, tx: &mut Tx) {
        if self.hover.get() == next {
            return;
        }
        let before = self.hovered_link(snapshot);
        self.hover.set(next);
        if self.hovered_link(snapshot) != before {
            tx.invalidate_region(self.screen.token());
        }
    }
}

pub(super) fn attach(body: El, surface: &Rc<Surface>) -> El {
    let [dragged, scrolled, pressed, hovered, left] = [(); 5].map(|()| surface.clone());
    body.pointer_buttons([PointerButton::Middle])
        .on_drag(move |_: &mut Window, drag: &mut Drag, tx: &mut Tx| dragged.on_drag(drag, tx))
        .on_wheel(move |_: &mut Window, event: WheelEvent, tx: &mut Tx| {
            scrolled.on_wheel(event, tx);
            true
        })
        .on_secondary_press_local(move |_: &mut Window, event: PointerEvent, tx: &mut Tx| {
            let mods = tx.mods();
            if pressed.session.peek().mouse_tracking && !mods.shift && pressed.can_type() {
                if let Some((x, y, ..)) = pressed.cell_under(event.x, event.y) {
                    pressed.mouse(MouseKind::Press, MouseBtn::Right, (x, y), mods);
                    pressed.mouse(MouseKind::Release, MouseBtn::Right, (x, y), mods);
                }
                tx.live_only();
            } else {
                pressed.on_menu(event.x, event.y, tx);
            }
        })
        .on_pointer_move_local(move |_: &mut Window, event: PointerEvent, tx: &mut Tx| {
            hovered.on_pointer_move(&event, tx);
        })
        .on_hover_change(move |_: &mut Window, inside: bool, tx: &mut Tx| {
            tx.live_only();
            if !inside {
                left.set_hover(&left.session.peek(), Hover::default(), tx);
            }
        })
}

pub(super) fn scrollbar(surface: &Rc<Surface>, palette: &Palette, height: f32) -> El {
    let bar = surface.session.peek().scrollbar;
    surface.bar.set(bar);
    let track = el()
        .key("terminal-scrollbar")
        .size(SCROLLBAR, height)
        .cursor(Cursor::Default);
    if bar.total <= bar.len || bar.total == 0 {
        return track;
    }
    let hidden = bar.total - bar.len;
    let thumb = (bar.len as f32 / bar.total as f32 * height).clamp(24_f32.min(height), height);
    let travel = height - thumb;
    let top = (bar.offset as f32 / hidden as f32 * travel).clamp(0., travel);
    let dragged = surface.clone();
    track
        .on_drag(move |_: &mut Window, drag: &mut Drag, tx: &mut Tx| {
            tx.live_only();
            tx.request_poll();
            if drag.phase == Phase::Down {
                let inside = (top..top + thumb).contains(&drag.y);
                drag.data = if inside { drag.y - top } else { thumb / 2. };
            }
            let at = ((drag.y - drag.data) / travel.max(1.)).clamp(0., 1.);
            let line = (at * hidden as f32).round() as usize;
            dragged.session.scroll(ScrollOp::Row(line));
        })
        .child(
            el().key("terminal-scrollbar-thumb")
                .absolute(2., top)
                .size(5., thumb)
                .radius(palette.radius.xs.min(2.5))
                .fill(palette["icon-weak"].alpha(0.45))
                .hover(palette["icon-weak"].alpha(0.75))
                .hover_motion(Anim::INSTANT, Anim::INSTANT),
        )
}
