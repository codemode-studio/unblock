//! Draws a terminal and gives it the keyboard and the mouse. The view names the stream it shows and
//! the commands that type, resize and take control, so nothing here knows what a thread is.

#[rustfmt::skip]
mod cell;
#[rustfmt::skip]
#[allow(clippy::all)]
mod draw;
mod edge;
#[rustfmt::skip]
#[allow(clippy::all)]
mod input;
#[rustfmt::skip]
#[allow(clippy::all)]
mod links;
mod pointer;
mod remote;
#[rustfmt::skip]
#[allow(clippy::all)]
mod rows;

use crate::{
    surface_link::{self, Call},
    theme::{Colors, Palette},
    window::Window,
};
use pointer::{Drags, Hover};
use remote::{Remote, Report, Role, Spec};
use rows::{Cells, Rows};
use rune::{
    Color, Cursor, Cx, El, Ime, Key, KeyEvent, LineCap, RetainedRegion, Shape, Span, Transition,
    Tx, canvas, el, rich, row,
};
use rune_psychoscript::{Data, Host, HostNode, Press, Val};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, VecDeque},
    rc::Rc,
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};
use terminal::{
    CursorShape, GhosttyKey, KeyInput, Rgb, ScrollOp, SelectionOp, StreamHandle, TerminalConfig,
    TerminalRow, TerminalSession, TerminalSnapshot, TerminalTheme,
};

const PAD_X: f32 = 14.;
const PAD_TOP: f32 = 10.;
const PAD_BOTTOM: f32 = 10.;
const SCROLLBAR: f32 = 10.;
const BLINK: f64 = 0.53;
/// The input method's window follows the cursor once it has rested this long.
const CURSOR_RESTS: f64 = 0.15;
/// How long the terminal a new shell takes the place of stays, while the shell starts.
const SWAPS: Duration = Duration::from_millis(150);
/// How long a new shell has to print something before its bare cursor shows.
const FRESH: Duration = Duration::from_millis(500);
/// Terminals whose last screen is kept for when they are shown again.
const KEPT: usize = 16;
/// Lines of a paste the question shows, and characters of each.
const PASTE_SHOWN: (usize, usize) = (8, 120);
/// The longest selection a message can quote, in UTF-16 units as the kernel counts.
const QUOTE_MOST: usize = 8000;

/// Where a terminal's output comes from and its typing goes.
enum Backend {
    Remote(Arc<Remote>),
    /// Text the view holds: a recording, or a fixture that answers what is typed.
    Text {
        stream: StreamHandle,
        shown: RefCell<String>,
        typed: mpsc::Receiver<Vec<u8>>,
    },
}

#[derive(Clone, Default)]
struct Presses {
    state: Option<Press>,
    input: Option<Press>,
    link: Option<Press>,
    menu: Option<Press>,
    find: Option<Press>,
    quote: Option<Press>,
}

#[derive(Clone, Debug, PartialEq)]
struct Preedit {
    text: String,
    cursor: Option<(usize, usize)>,
}

#[derive(Debug)]
enum Action {
    Focus,
    Control,
    Copy,
    Paste,
    SelectAll,
    Clear,
    Find(Option<String>),
    FindStep(bool),
    AnswerPaste(bool),
    Quote,
}

/// What the view was last told, beyond the connection's own report.
#[derive(Clone, Default, PartialEq)]
struct Told {
    report: Report,
    found: Option<(usize, Option<usize>)>,
    selected: bool,
    quotable: bool,
    /// The selection is made and its end is in view.
    settled: bool,
    paste: Option<(Vec<String>, usize)>,
}

struct Surface {
    /// The element that takes the keyboard.
    key: String,
    cwd: String,
    /// Whether the view can show a page itself.
    browses: Cell<bool>,
    /// Commands that keep their shortcut while the terminal has the keyboard.
    keeps: Vec<String>,
    backend: Backend,
    session: TerminalSession,
    /// The terminal this shows, whichever surface does.
    shows: String,
    /// What that terminal last looked like, until its output arrives.
    before: Option<Arc<TerminalSnapshot>>,
    /// The terminal that was in its place, when this one is new.
    replaces: Option<Arc<TerminalSnapshot>>,
    swapping: Cell<bool>,
    born: Instant,
    fresh: Cell<bool>,
    /// The keyboard is on its way here.
    awaits_focus: Cell<bool>,
    presses: RefCell<Presses>,
    screen: RetainedRegion,
    scrollbar: RetainedRegion,
    caret: RetainedRegion,
    rows: RefCell<Rows>,
    cells: Cell<Option<Cells>>,
    theme: RefCell<TerminalTheme>,
    was_mounted: Cell<bool>,
    focused: Cell<bool>,
    window_focused: Cell<bool>,
    still: Cell<bool>,
    told_focus: Cell<bool>,
    drawn: Cell<u64>,
    bar: Cell<terminal::ScrollbarSnapshot>,
    lit: Cell<bool>,
    lit_since: Cell<f64>,
    /// The cell the input method's window is at, and when to move it.
    caret_at: Cell<Option<(u16, u16)>>,
    caret_due: Cell<Option<f64>>,
    preedit: RefCell<Option<Preedit>>,
    drags: Drags,
    hover: Cell<Hover>,
    pending_paste: RefCell<Option<String>>,
    asked: RefCell<Vec<Action>>,
    reports: Cell<u64>,
    told: RefCell<Told>,
}

thread_local! {
    static SURFACES: RefCell<HashMap<String, Rc<Surface>>> = RefCell::default();
    static LAST: RefCell<VecDeque<(String, Arc<TerminalSnapshot>)>> = RefCell::default();
}

fn quotable(text: &str) -> bool {
    !text.trim().is_empty() && text.encode_utf16().count() <= QUOTE_MOST
}

/// The last row of the selection in view and the column it starts in there.
fn selection_end(snapshot: &TerminalSnapshot) -> Option<(usize, u16)> {
    let mut rows = snapshot.screen_rows.iter().enumerate().rev();
    rows.find_map(|(at, row)| {
        let span = row.bg_spans.iter().find(|span| span.selected)?;
        Some((at, span.start_col))
    })
}

fn on_screen() -> Option<Arc<TerminalSnapshot>> {
    let surfaces = all();
    let live = |surface: &&Rc<Surface>| {
        matches!(surface.backend, Backend::Remote(_)) && surface.screen.is_mounted()
    };
    surfaces.iter().find(live).map(|each| each.session.peek())
}

fn last_screen(shows: &str) -> Option<Arc<TerminalSnapshot>> {
    LAST.with_borrow(|last| {
        let (_, screen) = last.iter().find(|(id, _)| id == shows)?;
        Some(screen.clone())
    })
}

const TICK: rune::WakeKey = rune::WakeKey::new(0x7465_726D);

fn rgb(color: Color) -> Rgb {
    Rgb::from_rune(color)
}

/// The theme's own red, green, yellow and blue in the shell's sixteen, over its page.
fn terminal_theme(palette: &Palette) -> TerminalTheme {
    let dark = palette["bg-base"].luminance() < palette["text-strong"].luminance();
    let mut theme = match dark {
        true => TerminalTheme::opencode_dark(),
        false => TerminalTheme::opencode_light(),
    };
    theme.bg = rgb(palette["bg-base"]);
    theme.fg = rgb(palette["text-strong"]);
    theme.cursor = theme.fg;
    for (index, token) in [
        (1, "status-danger"),
        (2, "status-success"),
        (3, "status-warning"),
        (4, "status-info"),
    ] {
        theme.ansi_base[index] = rgb(palette[token]);
    }
    theme
}

impl Surface {
    /// Lets go of the kernel. What is still drawn of the surface may outlive it by a frame.
    fn close(&self) {
        if let Backend::Remote(remote) = &self.backend {
            remote.close();
            if !self.waits() {
                LAST.with_borrow_mut(|last| {
                    last.retain(|(id, _)| *id != self.shows);
                    last.push_front((self.shows.clone(), self.session.peek()));
                    last.truncate(KEPT);
                });
            }
        }
    }

    /// Whether the terminal's screen has yet to arrive.
    fn waits(&self) -> bool {
        matches!(self.backend, Backend::Remote(_)) && self.session.peek().written == 0
    }

    /// What to draw in place of a screen that isn't there yet.
    fn held(&self, snapshot: &TerminalSnapshot) -> Option<Arc<TerminalSnapshot>> {
        if self.waits() && self.before.is_some() {
            return self.before.clone();
        }
        let swaps = self.born.elapsed() < SWAPS && self.starts(snapshot);
        self.replaces.clone().filter(|_| swaps)
    }

    /// Whether a new shell has printed nothing yet, so its cursor would only jump.
    fn starts(&self, snapshot: &TerminalSnapshot) -> bool {
        let blank = |row: &Arc<TerminalRow>| {
            let mut cells = row.cells.iter();
            cells.all(|cell| matches!(cell.grapheme.single_char(), None | Some(' ')))
        };
        self.fresh.get() && snapshot.screen_rows.iter().all(blank)
    }

    fn new(
        id: &str,
        shows: String,
        cwd: String,
        keeps: Vec<String>,
        spec: Option<Spec>,
        theme: TerminalTheme,
    ) -> Result<Rc<Self>, String> {
        let config = TerminalConfig {
            theme: theme.clone(),
            ..TerminalConfig::default()
        };
        let before = last_screen(&shows);
        let replaces = if before.is_none() { on_screen() } else { None };
        let waker: rune::Waker = Arc::new(crate::waker::wake);
        let (session, backend) = match spec {
            Some(spec) => {
                let remote = Arc::new(Remote::new(spec));
                let typed = Arc::downgrade(&remote);
                let sink = Box::new(move |bytes: Vec<u8>| {
                    if let Some(remote) = typed.upgrade() {
                        remote.type_in(&bytes);
                    }
                });
                let (session, stream) = TerminalSession::spawn_stream(config, None, waker, sink)?;
                let _ = remote.output.set(stream);
                let following = remote.clone();
                std::thread::Builder::new()
                    .name("unblock-terminal".into())
                    .spawn(move || surface_link::follow(&*following))
                    .map_err(|error| error.to_string())?;
                (session, Backend::Remote(remote))
            }
            None => {
                let (sender, typed) = mpsc::channel();
                let sink = Box::new(move |bytes| {
                    let _ = sender.send(bytes);
                    crate::waker::wake();
                });
                let (session, stream) = TerminalSession::spawn_stream(config, None, waker, sink)?;
                let shown = RefCell::default();
                (
                    session,
                    Backend::Text {
                        stream,
                        shown,
                        typed,
                    },
                )
            }
        };
        Ok(Rc::new(Self {
            key: format!("terminal-screen-{id}"),
            cwd,
            browses: Cell::default(),
            keeps,
            fresh: Cell::new(matches!(backend, Backend::Remote(_))),
            backend,
            session,
            before,
            replaces,
            shows,
            swapping: Cell::default(),
            born: Instant::now(),
            awaits_focus: Cell::default(),
            presses: RefCell::default(),
            screen: RetainedRegion::default(),
            scrollbar: RetainedRegion::default(),
            caret: RetainedRegion::default(),
            rows: RefCell::default(),
            cells: Cell::default(),
            theme: RefCell::new(theme),
            was_mounted: Cell::default(),
            focused: Cell::default(),
            window_focused: Cell::new(true),
            still: Cell::default(),
            told_focus: Cell::default(),
            drawn: Cell::new(u64::MAX),
            bar: Cell::default(),
            lit: Cell::new(true),
            lit_since: Cell::default(),
            caret_at: Cell::default(),
            caret_due: Cell::default(),
            preedit: RefCell::default(),
            drags: Drags::default(),
            hover: Cell::default(),
            pending_paste: RefCell::default(),
            asked: RefCell::default(),
            reports: Cell::new(u64::MAX),
            told: RefCell::default(),
        }))
    }

    /// Shows `text`, feeding only what was added when it goes on from what is shown.
    fn set_text(&self, text: &str) {
        let Backend::Text { stream, shown, .. } = &self.backend else {
            return;
        };
        let mut shown = shown.borrow_mut();
        let added = match text.strip_prefix(shown.as_str()) {
            Some(added) => added,
            None => {
                stream.feed(b"\x1bc");
                text
            }
        };
        if !added.is_empty() {
            stream.feed(added.replace("\r\n", "\n").replace('\n', "\r\n"));
        }
        *shown = text.to_owned();
    }

    fn can_type(&self) -> bool {
        match &self.backend {
            Backend::Remote(remote) => remote.listens(),
            Backend::Text { .. } => true,
        }
    }

    /// Fits the program to the pane.
    fn fit(&self, cells: Cells, width: f32, height: f32) {
        let cols = (width / cells.w).floor().clamp(2., 1000.) as u16;
        let rows = (height / cells.h).floor().clamp(1., 500.) as u16;
        let snapshot = self.session.peek();
        let pixels = |side: f32| (side * cells.scale).round().max(1.) as u32;
        let resized = self.cells.replace(Some(cells)) != Some(cells);
        match &self.backend {
            Backend::Remote(remote) => {
                remote.measured((cols, rows));
                if resized {
                    self.session.resize(
                        snapshot.cols,
                        snapshot.rows,
                        pixels(cells.w),
                        pixels(cells.h),
                    );
                }
            }
            Backend::Text { .. } => {
                if resized || (cols, rows) != (snapshot.cols, snapshot.rows) {
                    self.session
                        .resize(cols, rows, pixels(cells.w), pixels(cells.h));
                }
            }
        }
    }

    fn cursor_shown(&self, snapshot: &TerminalSnapshot) -> bool {
        snapshot.cursor.visible && snapshot.cursor.in_viewport && !self.starts(snapshot)
    }

    fn blinks(&self, snapshot: &TerminalSnapshot) -> bool {
        self.focused.get()
            && self.window_focused.get()
            && !self.still.get()
            && self.cursor_shown(snapshot)
            && snapshot.cursor.blinking
    }

    fn light_cursor(&self, now: f64) {
        self.lit_since.set(now);
        self.lit.set(true);
    }

    fn screen(&self, cx: &mut Cx<Window>, colors: &Colors, size: f32, w: f32, h: f32) -> El {
        let cells = Cells::measure(size, cx.env().scale);
        self.fit(cells, w, h);
        self.window_focused.set(cx.window_focused());
        self.still.set(cx.is_reduced_motion());
        let palette = colors.borrow();
        let theme = terminal_theme(&palette);
        if *self.theme.borrow() != theme {
            self.session.set_theme(theme.clone());
            self.theme.replace(theme);
        }
        let accent = palette["accent"];
        self.drawn.set(self.session.generation());
        let snapshot = self.session.snapshot();
        let held = self.held(&snapshot);
        self.swapping.set(held.is_some());
        let snapshot = held.unwrap_or(snapshot);
        let rows = self
            .rows
            .borrow_mut()
            .build(&snapshot, &cells, accent.alpha(0.3));
        let cols = snapshot.cols;
        let count = rows.len() as f32;
        let mut grid = rune::grid(cols, cells.w, cells.h, rows)
            .key("terminal-grid")
            .w(f32::from(cols) * cells.w)
            .h(count * cells.h);
        if self.cursor_shown(&snapshot) {
            grid = grid.grid_caret(snapshot.cursor.col, snapshot.cursor.row);
        }
        let found = snapshot.find.iter().flat_map(|find| &find.hits);
        let mut screen = el()
            .key("terminal-live")
            .w(w)
            .h(h)
            .clip_soft(0.)
            .children(found.enumerate().map(|(index, hit)| {
                let strength = if hit.selected { 0.5 } else { 0.25 };
                let cells_wide = f32::from(hit.end.saturating_sub(hit.start) + 1);
                el().key(format!("terminal-hit-{index}"))
                    .absolute(f32::from(hit.start) * cells.w, f32::from(hit.row) * cells.h)
                    .size(cells_wide * cells.w, cells.h)
                    .fill(accent.alpha(strength))
                    .inert()
            }))
            .child(grid);
        if self.cursor_shown(&snapshot) {
            screen = screen.child(self.cursor(&snapshot, &cells));
        }
        if let Some((row, col)) = selection_end(&snapshot) {
            screen = screen.child(
                el().key(format!("terminal-selection-{}", self.key))
                    .absolute(f32::from(col) * cells.w, row as f32 * cells.h)
                    .size(1., cells.h)
                    .inert(),
            );
        }
        let (spans, follows) = self.hovered_link(&snapshot);
        screen
            .cursor(match follows {
                true => Cursor::Pointer,
                false => Cursor::Text,
            })
            .children(spans.into_iter().map(|(line, from, to)| {
                el().key(format!("terminal-link-{line}"))
                    .absolute(
                        f32::from(from) * cells.w,
                        f32::from(line + 1) * cells.h - 2.,
                    )
                    .size(f32::from(to - from) * cells.w, 1.)
                    .fill(palette["text-interactive"])
                    .inert()
            }))
    }

    fn cursor(&self, snapshot: &TerminalSnapshot, cells: &Cells) -> El {
        let cursor = snapshot.cursor;
        let w = cells.w * if cursor.wide_tail { 2. } else { 1. };
        let h = cells.h;
        let color = snapshot.cursor_color.to_rune();
        let solid = |x0: f32, y0: f32, x1: f32, y1: f32| {
            Shape::new().fill(vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]], color)
        };
        let focused = self.focused.get() || self.awaits_focus.get();
        let away = !focused || !self.window_focused.get() || !self.can_type();
        let shape = if away || cursor.shape == CursorShape::HollowBlock {
            let corners = vec![
                [0.5, 0.5],
                [w - 0.5, 0.5],
                [w - 0.5, h - 0.5],
                [0.5, h - 0.5],
            ];
            Shape::new().stroke_with(corners, true, 1., LineCap::Butt, color.alpha(0.6))
        } else if !self.lit.get() && cursor.blinking {
            Shape::new()
        } else {
            match cursor.shape {
                CursorShape::Bar => solid(0., 0., 2., h),
                CursorShape::Underline => solid(0., h - 2., w, h),
                CursorShape::Block | CursorShape::HollowBlock => {
                    Shape::new().fill(vec![[0., 0.], [w, 0.], [w, h], [0., h]], color.alpha(0.45))
                }
            }
        };
        canvas(shape)
            .key("terminal-cursor")
            .a11y_hidden()
            .absolute(f32::from(cursor.col) * cells.w, f32::from(cursor.row) * h)
            .size(w, h)
            .instant_changes()
            .transition(rune::Transition::none())
            .inert()
    }

    /// Where the input method composes: at the cursor, over the grid.
    fn caret(&self) -> El {
        let layer = el().key("terminal-caret").size(1., 1.);
        let snapshot = self.session.peek();
        let at = snapshot
            .cursor
            .in_viewport
            .then_some((snapshot.cursor.col, snapshot.cursor.row));
        self.caret_at.set(at);
        self.caret_due.set(None);
        let (Some(cells), Some((col, line))) = (self.cells.get(), at) else {
            return layer;
        };
        if !self.focused.get() || !self.can_type() || snapshot.cursor.password_input {
            return layer;
        }
        let (x, y) = (f32::from(col) * cells.w, f32::from(line) * cells.h);
        let composing = self.preedit.borrow().as_ref().map(|preedit| {
            let color = snapshot.fg.to_rune();
            let mut span = Span::new(0, preedit.text.len()).color(color);
            span.underline = Some(color);
            let caret = preedit.cursor.map(|(start, _)| {
                let before = preedit.text.get(..start).unwrap_or(&preedit.text);
                el().key("terminal-preedit-caret")
                    .absolute(rune::text::advance(before, cells.style), 0.)
                    .size(1., cells.h)
                    .fill(color)
            });
            el().key("terminal-preedit")
                .absolute(x, y)
                .h(cells.h)
                .fill(snapshot.bg.to_rune())
                .inert()
                .child(rich(preedit.text.clone(), vec![span]).font(cells.style))
                .children(caret)
        });
        layer
            .child(
                el().key("terminal-ime")
                    .absolute(x, y)
                    .size(cells.w, cells.h)
                    .a11y_hidden()
                    .ime_cursor(),
            )
            .children(composing)
    }

    /// What a key does here. False leaves it to the app.
    fn on_key(&self, event: &KeyEvent, window: &Window, tx: &mut Tx) -> bool {
        let mac = cfg!(target_os = "macos");
        let mods = event.mods;
        let clipboard = |letter: char| {
            let held = match mac {
                true => mods.cmd && !mods.ctrl && !mods.shift,
                false => mods.ctrl && mods.shift,
            };
            held && !mods.alt && event.is_command(letter)
        };
        let ctrl_insert = event.key == Key::Insert && mods.ctrl && !mods.shift && !mods.alt;
        if clipboard('c') || (!mac && ctrl_insert) {
            self.copy(tx);
            return true;
        }
        if input::belongs_to_shell(event) {
            if event.is_command('c') && (tx.key_repeat() || self.copy(tx)) {
                self.session.select(SelectionOp::Clear);
                return true;
            }
            if event.is_command('v') {
                self.paste_clipboard(input::key_input(event), tx);
                return true;
            }
        }
        if clipboard('v') || (event.key == Key::Insert && mods.shift && !mods.ctrl && !mods.alt) {
            self.paste_clipboard(None, tx);
            return true;
        }
        if clipboard('f') {
            self.asked_find(tx);
            return true;
        }
        if mac && mods.cmd && !mods.alt && !mods.shift && event.is_command('a') {
            self.session.select(SelectionOp::All);
            return true;
        }
        let chord = mods.ctrl || mods.alt || mods.cmd || mods.logo;
        if chord
            && let Some(command) = window.shortcut_for(event, tx)
            && (!input::belongs_to_shell(event) || self.keeps.contains(&command))
        {
            return false;
        }
        if mac && mods.cmd {
            if event.key == Key::Backspace {
                self.send(KeyInput {
                    cmd: true,
                    ..KeyInput::press(GhosttyKey::Backspace)
                });
                return true;
            }
            return false;
        }
        let snapshot = self.session.peek();
        if mods.shift && !mods.ctrl && !mods.alt {
            let page = snapshot.rows.saturating_sub(2).max(1) as isize;
            let scroll = match event.key {
                Key::PageUp => Some(ScrollOp::Delta(-page)),
                Key::PageDown => Some(ScrollOp::Delta(page)),
                Key::Home => Some(ScrollOp::Top),
                Key::End => Some(ScrollOp::Bottom),
                _ => None,
            };
            if let Some(scroll) = scroll
                && !snapshot.alt_screen
            {
                self.session.scroll(scroll);
                return true;
            }
            if event.key == Key::Enter && snapshot.kitty_keyboard_flags == 0 {
                self.back_to_prompt();
                self.session.write_bytes(b"\x1b\r".to_vec());
                return true;
            }
        }
        if let Some(text) = input::layout_text(event) {
            let (key, base) = input::char_to_ghostty_key(text.chars().next().unwrap_or_default());
            self.send(KeyInput {
                text: Some(text.to_owned()),
                unshifted_codepoint: Some(base),
                ..KeyInput::press(key)
            });
            return true;
        }
        let Some(key) = input::key_input(event) else {
            return false;
        };
        self.send(key);
        true
    }

    fn send(&self, key: KeyInput) {
        self.back_to_prompt();
        self.session.send_key(key);
    }

    /// Typing drops the selection and shows the newest output.
    fn back_to_prompt(&self) {
        self.session.select(SelectionOp::Clear);
        if !self.session.peek().scrollbar.at_bottom {
            self.session.scroll(ScrollOp::Bottom);
        }
    }

    /// Whether there was a selection to copy.
    fn copy(&self, tx: &mut Tx) -> bool {
        let Some(text) = self.session.selected_text() else {
            return false;
        };
        match self.session.selected_html() {
            Some(html) => tx.copy_rich(rune::ClipboardContent::new(text).with_html(html)),
            None => tx.copy(text),
        }
        true
    }

    /// Pastes the clipboard's text. Without any, such as with an image, the program gets
    /// `otherwise`.
    fn paste_clipboard(&self, otherwise: Option<KeyInput>, tx: &mut Tx) {
        let key = self.key.clone();
        tx.read_clipboard(move |_: &mut Window, content, tx| {
            let Some(surface) = by_key(&key) else {
                return;
            };
            match (content.text(), otherwise) {
                ("", None) => return,
                ("", Some(key)) => surface.send(key),
                (text, _) => surface.paste(text),
            }
            tx.request_poll();
        });
    }

    fn paste(&self, text: &str) {
        if !self.can_type() {
            return;
        }
        match input::judge(text, self.session.peek().bracketed_paste) {
            input::Paste::Send(text) => {
                self.back_to_prompt();
                self.session.paste(text);
            }
            input::Paste::Ask => {
                self.pending_paste.replace(Some(text.to_owned()));
            }
        }
    }

    fn asked_find(&self, tx: &mut Tx) {
        self.asked_press(|presses| presses.find.clone(), vec![], tx);
    }

    /// Runs one of the view's presses after this handler, which borrows the window.
    fn asked_press(&self, which: impl Fn(&Presses) -> Option<Press>, fields: Fields, tx: &mut Tx) {
        if let Some(press) = which(&self.presses.borrow()) {
            RUNS.with_borrow_mut(|runs| runs.push((press, fields)));
            tx.request_poll();
        }
    }

    fn on_ime(&self, ime: &Ime, tx: &mut Tx) -> bool {
        match ime {
            Ime::Preedit(text, cursor, ..) => {
                let next = (!text.is_empty()).then(|| Preedit {
                    text: text.clone(),
                    cursor: *cursor,
                });
                if self.preedit.replace(next.clone()) == next {
                    return !text.is_empty();
                }
                tx.invalidate_region(self.caret.token());
                true
            }
            Ime::Commit(text) if !text.is_empty() => {
                if self.preedit.take().is_some() {
                    tx.invalidate_region(self.caret.token());
                }
                self.back_to_prompt();
                match text.contains(['\n', '\r']) {
                    true => self.session.paste(text.clone()),
                    false => self.session.write_bytes(text.as_bytes().to_vec()),
                }
                true
            }
            Ime::Disabled => {
                self.preedit.take();
                false
            }
            _ => false,
        }
    }

    fn act(&self, action: Action, tx: &mut Tx) {
        match action {
            Action::Focus => tx.focus(self.key.clone(), false),
            Action::Control => {
                if let Backend::Remote(remote) = &self.backend {
                    remote.take_control();
                }
                tx.focus(self.key.clone(), false);
            }
            Action::Copy => {
                self.copy(tx);
            }
            Action::Paste => {
                self.paste_clipboard(None, tx);
                tx.focus(self.key.clone(), false);
            }
            Action::SelectAll => self.session.select(SelectionOp::All),
            Action::Clear => {
                self.session.clear_scrollback();
                self.session.write_bytes(b"\x0c".to_vec());
                tx.focus(self.key.clone(), false);
            }
            Action::Find(needle) => {
                let over = needle.is_none();
                self.session.find(needle);
                if over {
                    self.session.select(SelectionOp::Clear);
                }
            }
            Action::FindStep(older) => self.session.find_step(older),
            Action::AnswerPaste(send) => {
                if let Some(text) = self.pending_paste.take()
                    && send
                {
                    self.session
                        .paste(input::without_last_break(&text).to_owned());
                }
                tx.focus(self.key.clone(), false);
            }
            Action::Quote => {
                if let Some(text) = self.session.selected_text().filter(|text| quotable(text)) {
                    self.session.select(SelectionOp::Clear);
                    let fields = vec![("text", Data::String(text))];
                    self.asked_press(|presses| presses.quote.clone(), fields, tx);
                }
            }
        }
    }

    /// What the view draws around the terminal, when it changed since it was last told.
    fn news(&self) -> Option<Fields> {
        let mut told = self.told.borrow().clone();
        match &self.backend {
            Backend::Remote(remote) => {
                let mut seen = self.reports.get();
                if let Some(report) = remote.report_since(&mut seen) {
                    told.report = report;
                }
                self.reports.set(seen);
            }
            Backend::Text { .. } => {
                told.report.status = "live";
                told.report.role = Role::Controller;
            }
        }
        let snapshot = self.session.peek();
        told.found = snapshot
            .find
            .as_ref()
            .map(|find| (find.total, find.selected));
        let selected = self.session.selected_text();
        told.selected = selected.is_some();
        told.quotable = selected.as_deref().is_some_and(quotable);
        told.settled = !self.selecting() && selection_end(&snapshot).is_some();
        told.paste = self.pending_paste.borrow().as_deref().map(input::shown);
        if *self.told.borrow() == told {
            return None;
        }
        let mut fields = told.report.fields();
        fields.push(("selected", Data::Bool(told.selected)));
        fields.push(("quotable", Data::Bool(told.quotable)));
        fields.push(("settled", Data::Bool(told.settled)));
        if let Some((total, selected)) = told.found {
            fields.push(("found", Data::Number(total as f64)));
            if let Some(selected) = selected {
                fields.push(("foundAt", Data::Number(selected as f64)));
            }
        }
        if let Some((lines, count)) = &told.paste {
            let lines = lines.iter().cloned().map(Data::String).collect();
            fields.push(("paste", Data::List(lines)));
            fields.push(("pasteLines", Data::Number(*count as f64)));
        }
        self.told.replace(told);
        Some(fields)
    }

    /// Brings the screen up to date. Returns when to look again.
    fn tick(&self, now: f64, tx: &mut Tx) -> Option<f64> {
        let mut due: Option<f64> = None;
        let mut soon = |at: f64| due = Some(due.map_or(at, |due: f64| due.min(at)));
        if let Backend::Remote(remote) = &self.backend
            && let Some(left) = remote.settle()
        {
            soon(now + left.as_secs_f64());
        }
        if let Some(at) = self.drags.scroll_at_edge(&self.session, now) {
            soon(at);
        }
        let snapshot = self.session.peek();
        let mut stale = self.session.generation() != self.drawn.get();
        if self.fresh.get() {
            let age = self.born.elapsed();
            let next = if age < SWAPS { SWAPS } else { FRESH };
            self.fresh.set(age < FRESH);
            stale |= age >= FRESH || (age >= SWAPS && self.swapping.get());
            soon(now + next.saturating_sub(age).as_secs_f64());
        }
        if self.blinks(&snapshot) {
            let phases = ((now - self.lit_since.get()) / BLINK).max(0.).floor();
            let lit = phases % 2. == 0.;
            stale |= self.lit.replace(lit) != lit;
            soon(self.lit_since.get() + (phases + 1.) * BLINK);
        } else {
            stale |= !self.lit.replace(true);
        }
        if stale {
            tx.invalidate_region(self.screen.token());
        }
        if self.bar.get() != snapshot.scrollbar {
            tx.invalidate_region(self.scrollbar.token());
        }
        let at = snapshot
            .cursor
            .in_viewport
            .then_some((snapshot.cursor.col, snapshot.cursor.row));
        if self.focused.get() && at != self.caret_at.get() {
            let rests = match self.caret_due.get() {
                Some(rests) if !stale => rests,
                _ => now + CURSOR_RESTS,
            };
            if now >= rests {
                tx.invalidate_region(self.caret.token());
            } else {
                self.caret_due.set(Some(rests));
                soon(rests);
            }
        }
        let focused = self.focused.get() && self.window_focused.get();
        if self.told_focus.replace(focused) != focused && snapshot.focus_reporting {
            let said: &[u8] = if focused { b"\x1b[I" } else { b"\x1b[O" };
            self.session.write_bytes(said.to_vec());
        }
        due
    }

    /// Hands the view what was typed into a terminal it answers itself.
    fn typed(&self) -> Option<Fields> {
        let Backend::Text { typed, .. } = &self.backend else {
            return None;
        };
        let bytes: Vec<u8> = typed.try_iter().flatten().collect();
        (!bytes.is_empty()).then(|| {
            let text = String::from_utf8_lossy(&bytes).into_owned();
            vec![("data", Data::String(text))]
        })
    }
}

type Fields = Vec<(&'static str, Data)>;

thread_local! {
    /// Presses a handler asked for while it borrowed the window.
    static RUNS: RefCell<Vec<(Press, Fields)>> = RefCell::default();
}

fn by_key(key: &str) -> Option<Rc<Surface>> {
    SURFACES.with_borrow(|surfaces| {
        surfaces
            .values()
            .find(|surface| surface.key == key)
            .cloned()
    })
}

fn all() -> Vec<Rc<Surface>> {
    SURFACES.with_borrow(|surfaces| surfaces.values().cloned().collect())
}

/// Closes every terminal, for a window that shows another space's.
pub fn leave_space() {
    for (_, surface) in SURFACES.take() {
        surface.close();
    }
    LAST.take();
}

/// Gives committed and composing text to the terminal that has the keyboard.
pub fn on_ime(_: &mut Window, ime: &Ime, tx: &mut Tx) -> bool {
    let Some(surface) = tx.focused().and_then(by_key) else {
        return false;
    };
    let taken = surface.can_type() && surface.on_ime(ime, tx);
    if taken {
        surface.light_cursor(tx.clock());
        tx.request_poll();
    }
    taken
}

/// Redraws what changed, tells the views and closes the terminals they no longer show. Returns
/// whether a view was told something.
pub fn poll(window: &mut Window, now: f64, tx: &mut Tx) -> bool {
    SURFACES.with_borrow_mut(|surfaces| {
        surfaces.retain(|_, surface| {
            let mounted = surface.screen.is_mounted();
            let left = surface.was_mounted.replace(mounted) && !mounted;
            if left {
                surface.close();
            }
            !left
        });
    });
    let mut runs = RUNS.take();
    let mut due: Option<f64> = None;
    for surface in all() {
        for action in surface.asked.take() {
            surface.act(action, tx);
        }
        if let Some(at) = surface.tick(now, tx) {
            due = Some(due.map_or(at, |due| due.min(at)));
        }
        let presses = surface.presses.borrow().clone();
        if let (Some(press), Some(news)) = (presses.state, surface.news()) {
            runs.push((press, news));
        }
        if let (Some(press), Some(typed)) = (presses.input, surface.typed()) {
            runs.push((press, typed));
        }
    }
    if let Some(at) = due {
        tx.wake_after_key(TICK, Duration::from_secs_f64((at - now).max(0.001)));
    }
    let told = !runs.is_empty();
    for (press, fields) in runs {
        press.run(window, tx, fields);
    }
    told
}

/// Lets a view act on a terminal by its id: `terminal(id, action, value)`.
pub fn register(host: &mut Host<'_>) {
    let act = host.ctx().new_local_fn("terminal", |ctx, args| {
        let text = |index: usize| ctx.as_str(args.get(index));
        let flag = args.get(2).as_bool().unwrap_or_default();
        let action = match text(1).as_deref() {
            Some("focus") => Action::Focus,
            Some("control") => Action::Control,
            Some("copy") => Action::Copy,
            Some("paste") => Action::Paste,
            Some("selectAll") => Action::SelectAll,
            Some("clear") => Action::Clear,
            Some("find") => Action::Find(text(2).filter(|needle| !needle.is_empty())),
            Some("findStep") => Action::FindStep(flag),
            Some("answerPaste") => Action::AnswerPaste(flag),
            Some("quote") => Action::Quote,
            _ => return Ok(Val::UNDEFINED),
        };
        let surface =
            text(0).and_then(|id| SURFACES.with_borrow(|surfaces| surfaces.get(&id).cloned()));
        if let Some(surface) = surface {
            surface.asked.borrow_mut().push(action);
            crate::waker::wake();
        }
        Ok(Val::UNDEFINED)
    });
    host.register_module("@unblock/terminal", act);
}

fn mount(
    id: &str,
    shows: &str,
    cwd: String,
    keeps: Vec<String>,
    spec: Option<Spec>,
    colors: &Colors,
) -> Result<Rc<Surface>, String> {
    let known = SURFACES.with_borrow(|surfaces| surfaces.get(id).cloned());
    if let Some(known) = known {
        let same = match (&known.backend, &spec) {
            (Backend::Remote(remote), Some(spec)) => remote.spec() == spec,
            (Backend::Text { .. }, None) => true,
            _ => false,
        };
        if same {
            return Ok(known);
        }
    }
    let theme = terminal_theme(&colors.borrow());
    let surface = Surface::new(id, shows.to_owned(), cwd, keeps, spec, theme)?;
    let replaced =
        SURFACES.with_borrow_mut(|surfaces| surfaces.insert(id.to_owned(), surface.clone()));
    if let Some(replaced) = replaced {
        replaced.close();
    }
    Ok(surface)
}

/// `sizes` are the text sizes of a chat and of code.
pub fn node(colors: Colors, sizes: Rc<Cell<(f32, f32)>>) -> HostNode {
    HostNode::new("terminalSurface", move |args| {
        let id = args
            .string("id")
            .filter(|id| !id.is_empty())
            .ok_or("Missing terminalSurface id")?
            .to_owned();
        let side = |name: &str| {
            args.number(name)
                .filter(|side| side.is_finite() && *side >= 1.)
                .ok_or("Missing terminalSurface size")
        };
        let (w, h) = (side("width")? as f32, side("height")? as f32);
        let spec = match Call::from_args(args, "stream") {
            Some(stream) => {
                let call = |name| Call::from_args(args, name).ok_or("Missing terminalSurface call");
                Some(Spec {
                    source: surface_link::source(),
                    stream,
                    write: call("write")?,
                    resize: call("resize")?,
                    control: call("control")?,
                })
            }
            None => None,
        };
        let keeps = match args.data("keeps") {
            Some(Data::List(keeps)) => keeps
                .iter()
                .filter_map(|command| command.as_str().map(str::to_owned))
                .collect(),
            _ => Vec::new(),
        };
        let cwd = args.string("cwd").unwrap_or_default().to_owned();
        let known = SURFACES.with_borrow(|surfaces| surfaces.contains_key(&id));
        let shows = args.string("shows").unwrap_or(&id);
        let surface = mount(&id, shows, cwd, keeps, spec, &colors)?;
        if !known && args.flag("autoFocus") {
            surface.awaits_focus.set(true);
            surface.asked.borrow_mut().push(Action::Focus);
            crate::waker::wake();
        }
        if let Some(text) = args.string("text") {
            surface.set_text(text);
        }
        surface.browses.set(args.flag("browser"));
        surface.presses.replace(Presses {
            state: args.press_later("onState"),
            input: args.press_later("onInput"),
            link: args.press_later("onLink"),
            menu: args.press_later("onMenu"),
            find: args.press_later("onFind"),
            quote: args.press_later("onQuote"),
        });
        let label = args.string("label").unwrap_or("Terminal").to_owned();
        let (inner_w, inner_h) = ((w - 2. * PAD_X).max(1.), (h - PAD_TOP - PAD_BOTTOM).max(1.));
        let [focus, typed] = [(); 2].map(|()| surface.clone());
        // The surface owns these regions, so what they draw must not own it back.
        let [drawn, caret, bar] = [(); 3].map(|()| Rc::downgrade(&surface));
        let screen_colors = colors.clone();
        let screen_sizes = sizes.clone();
        let bar_colors = colors.clone();
        let screen = el()
            .key("terminal-region")
            .absolute(PAD_X, PAD_TOP)
            .size(inner_w, inner_h)
            .retained(&surface.screen, move |_: &Window, cx| {
                drawn.upgrade().map_or_else(el, |surface| {
                    surface.screen(cx, &screen_colors, screen_sizes.get().1, inner_w, inner_h)
                })
            });
        let caret_layer = el()
            .key("terminal-caret-region")
            .absolute(PAD_X, PAD_TOP)
            .size(inner_w, inner_h)
            .clip_soft(0.)
            .inert()
            .retained(&surface.caret, move |_: &Window, _| {
                caret.upgrade().map_or_else(el, |surface| surface.caret())
            });
        let body = el()
            .key(surface.key.clone())
            .size(w, h)
            .label(label)
            .focusable(true)
            .no_focus_ring()
            .cursor(Cursor::Text)
            .on_focus_change(move |_: &mut Window, focused: bool, tx: &mut Tx| {
                focus.focused.set(focused);
                focus.awaits_focus.set(false);
                focus.light_cursor(tx.clock());
                if !focused {
                    focus.preedit.take();
                }
                tx.invalidate_region(focus.screen.token());
                tx.invalidate_region(focus.caret.token());
                tx.request_poll();
            })
            .on_key(move |window: &mut Window, event: &KeyEvent, tx: &mut Tx| {
                let taken = typed.on_key(event, window, tx);
                if taken {
                    typed.light_cursor(tx.clock());
                    tx.live_only();
                    tx.request_poll();
                }
                taken
            })
            .child(screen)
            .child(caret_layer);
        let body = pointer::attach(body, &surface);
        let bar_layer = el()
            .key("terminal-scrollbar-region")
            .absolute(w - SCROLLBAR, PAD_TOP)
            .size(SCROLLBAR, inner_h)
            .retained(&surface.scrollbar, move |_: &Window, _| {
                bar.upgrade().map_or_else(el, |surface| {
                    pointer::scrollbar(&surface, &bar_colors.borrow(), inner_h)
                })
            });
        Ok(row()
            .key(format!("terminal-{id}"))
            .transition(Transition::none())
            .size(w, h)
            .fill(colors.borrow()["bg-base"])
            .child(body)
            .child(bar_layer))
    })
    .props(|name| {
        matches!(
            name,
            "id" | "shows"
                | "cwd"
                | "browser"
                | "autoFocus"
                | "keeps"
                | "stream"
                | "write"
                | "resize"
                | "control"
                | "text"
                | "width"
                | "height"
                | "label"
                | "onState"
                | "onInput"
                | "onLink"
                | "onMenu"
                | "onFind"
                | "onQuote"
        )
    })
}
