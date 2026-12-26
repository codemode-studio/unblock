use crate::{icons, images, theme, window::Window};
use base64::{Engine, engine::general_purpose::STANDARD};
use rune::{
    Color, Cursor, Drag, El, Key, KeyEvent, Phase, Pixels, TextStyle, WheelEvent, col, el, row,
    text,
};
use rune_psychoscript::{Data, HostNode, Press};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    collections::{HashMap, hash_map::DefaultHasher},
    hash::{Hash, Hasher},
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant, UNIX_EPOCH},
};

static FONT_STYLE: LazyLock<String> = LazyLock::new(|| {
    ["Geist", "Geist Mono"].into_iter().zip(crate::theme::FONTS).map(|(name,bytes)| {
        let data = STANDARD.encode(bytes);
        format!(r#"<style>@font-face{{font-family:"{name}";font-weight:100 900;src:url(data:font/ttf;base64,{data}) format("truetype")}}</style>"#)
    }).collect()
});
static VIEWER_3D_HTML: LazyLock<String> = LazyLock::new(|| {
    include_str!("../assets/viewer3d.html").replacen(
        "</head>",
        &format!("{}</head>", *FONT_STYLE),
        1,
    )
});
const MAX_3D_BYTES: u64 = 48 * 1024 * 1024;
const MAX_HTML_BYTES: u64 = 16 * 1024 * 1024;
const REFUSING_PROXY: &str = "127.0.0.1:9";
const PROXY_LOOPBACK_TOO: &str = "<-loopback>";

static WAKER: LazyLock<Mutex<Option<rune::Waker>>> = LazyLock::new(|| Mutex::new(None));

pub fn set_waker(waker: rune::Waker) {
    if let Ok(mut guard) = WAKER.lock() {
        *guard = Some(waker);
    }
}

pub fn wake() {
    if let Ok(guard) = WAKER.lock()
        && let Some(waker) = guard.as_ref()
    {
        waker();
    }
}

pub fn revision() -> u64 {
    STORE.with(|store| store.changes.count())
}

#[derive(Clone, Default)]
struct Changes(Arc<AtomicU64>);

impl Changes {
    fn count(&self) -> u64 {
        self.0.load(Ordering::Acquire)
    }

    fn wake(&self) {
        self.0.fetch_add(1, Ordering::AcqRel);
        wake();
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SurfaceKind {
    Browser,
    Html,
    McpApp,
    Model3d,
    Blender,
}

impl SurfaceKind {
    fn parse(raw: &str) -> Self {
        match raw.to_ascii_lowercase().as_str() {
            "browser" => Self::Browser,
            "mcp-app" | "mcp_app" | "mcp" => Self::McpApp,
            "3d" | "model3d" | "glb" | "gltf" | "stl" | "obj" => Self::Model3d,
            "blender" | "blend" => Self::Blender,
            _ => Self::Html,
        }
    }

    fn badge(&self) -> &'static str {
        match self {
            Self::Browser => "Browser",
            Self::Html => "HTML",
            Self::McpApp => "MCP App",
            Self::Model3d => "3D",
            Self::Blender => "Blender",
        }
    }

    fn icon(&self) -> &'static str {
        match self {
            Self::Browser | Self::Html | Self::McpApp => "globe",
            Self::Model3d | Self::Blender => "grid",
        }
    }

    fn captures_wheel_inline(&self) -> bool {
        matches!(self, Self::Browser | Self::Model3d | Self::Blender)
    }

    fn loading(&self) -> &'static str {
        match self {
            Self::Browser => "",
            Self::Blender => "Exporting Blender scene…",
            Self::Model3d => "Loading 3D model…",
            Self::Html | Self::McpApp => "Rendering preview…",
        }
    }
}

#[derive(Clone, Debug)]
pub struct SurfaceSpec {
    pub id: String,
    pub kind: SurfaceKind,
    pub title: String,
    pub html: Option<String>,
    pub src: Option<String>,
    pub cwd: Option<String>,
    pub width: u32,
    pub height: u32,
    pub open: bool,
    pub chromeless: bool,
    pub revision: u64,
}

impl SurfaceSpec {
    fn navigation_hash(&self) -> u64 {
        let mut h = DefaultHasher::new();
        std::mem::discriminant(&self.kind).hash(&mut h);
        if self.kind == SurfaceKind::Browser {
            self.revision.hash(&mut h);
            return h.finish();
        }
        self.html.hash(&mut h);
        self.src.hash(&mut h);
        self.cwd.hash(&mut h);
        if self.chromeless {
            self.revision.hash(&mut h);
            return h.finish();
        }
        self.width.hash(&mut h);
        self.height.hash(&mut h);
        h.finish()
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct SurfaceReport {
    revision: u64,
    status: &'static str,
    url: Option<String>,
    title: Option<String>,
    error: Option<String>,
}

#[derive(Clone, Debug)]
enum SurfaceStatus {
    Loading(&'static str),
    Ready,
    Error(String),
}

struct SurfaceSnapshot {
    pixels: Pixels,
    has_frame: bool,
    status: SurfaceStatus,
    report: SurfaceReport,
    report_seq: u64,
}

impl Default for SurfaceSnapshot {
    fn default() -> Self {
        Self {
            pixels: Pixels::new(),
            has_frame: false,
            status: SurfaceStatus::Loading("Starting preview…"),
            report: SurfaceReport::default(),
            report_seq: 0,
        }
    }
}

impl SurfaceSnapshot {
    fn set_report(&mut self, next: SurfaceReport) -> bool {
        if self.report == next {
            return false;
        }
        self.report = next;
        self.report_seq += 1;
        true
    }
}

enum WorkerCmd {
    Open {
        spec: SurfaceSpec,
        snapshot: Arc<Mutex<SurfaceSnapshot>>,
    },
    Resize {
        id: String,
        width: u32,
        height: u32,
    },
    Pointer {
        id: String,
        event_type: &'static str,
        x: f64,
        y: f64,
        button: &'static str,
        buttons: i32,
        click_count: i32,
    },
    Wheel {
        id: String,
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
    },
    Key {
        id: String,
        key: String,
        code: String,
        text: Option<String>,
        vk: i32,
    },
    Close {
        id: String,
    },
}

struct Link {
    send: Box<dyn FnMut(WorkerCmd)>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Link {
    #[cfg(not(test))]
    fn start(changes: Changes) -> Self {
        let (tx, rx) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("unblock-web-surface".into())
            .spawn(move || worker_loop(rx, changes))
            .expect("spawn web surface worker");
        Self {
            send: Box::new(move |cmd| {
                let _ = tx.send(cmd);
            }),
            thread: Some(thread),
        }
    }

    #[cfg(test)]
    fn start(changes: Changes) -> Self {
        Self::inline(Worker::<CdpBrowser>::new(
            Box::new(|| Err("Tests install web_surface::fake to open a preview.".into())),
            changes,
        ))
    }

    #[cfg(test)]
    fn inline<B: Cdp + 'static>(mut worker: Worker<B>) -> Self {
        Self {
            send: Box::new(move |cmd| {
                worker.handle(cmd);
                worker.drain_frames();
            }),
            thread: None,
        }
    }
}

struct Shown {
    card: String,
    snapshot: Arc<Mutex<SurfaceSnapshot>>,
    loaded: Option<u64>,
    size: (u32, u32),
    on_state: Option<Press>,
    reported_seq: u64,
}

#[derive(Default)]
struct Store {
    changes: Changes,
    surfaces: RefCell<HashMap<String, Shown>>,
    clicked: RefCell<Option<String>>,
    link: RefCell<Option<Link>>,
    closing: RefCell<Vec<std::thread::JoinHandle<()>>>,
}

thread_local! {
    static STORE: Store = Store::default();
}

const SWEEP: rune::WakeKey = rune::WakeKey::new(0x7773_7770);

impl Store {
    fn send(&self, cmd: WorkerCmd) {
        (self
            .link
            .borrow_mut()
            .get_or_insert_with(|| Link::start(self.changes.clone()))
            .send)(cmd);
    }

    fn mount(
        &self,
        spec: &SurfaceSpec,
        card: &str,
        on_state: Option<Press>,
    ) -> Option<Arc<Mutex<SurfaceSnapshot>>> {
        let clicked = self.clicked.borrow().as_deref() == Some(spec.id.as_str());
        if clicked {
            self.clicked.take();
        }
        let mut surfaces = self.surfaces.borrow_mut();
        if !(spec.open || clicked || surfaces.contains_key(&spec.id)) {
            return None;
        }
        let shown = surfaces.entry(spec.id.clone()).or_insert_with(|| Shown {
            card: card.to_owned(),
            snapshot: Arc::default(),
            loaded: None,
            size: (spec.width, spec.height),
            on_state: None,
            reported_seq: 0,
        });
        shown.card = card.to_owned();
        if on_state.is_some() {
            shown.on_state = on_state;
        }
        let hash = spec.navigation_hash();
        if shown.loaded != Some(hash) {
            shown.loaded = Some(hash);
            shown.size = (spec.width, spec.height);
            self.load(spec, shown);
        } else if (spec.kind == SurfaceKind::Browser || spec.chromeless)
            && shown.size != (spec.width, spec.height)
        {
            shown.size = (spec.width, spec.height);
            self.send(WorkerCmd::Resize {
                id: spec.id.clone(),
                width: spec.width,
                height: spec.height,
            });
        }
        Some(shown.snapshot.clone())
    }

    fn load(&self, spec: &SurfaceSpec, shown: &Shown) {
        let mut snap = shown.snapshot.lock().unwrap();
        snap.status = SurfaceStatus::Loading(spec.kind.loading());
        if spec.kind == SurfaceKind::Browser {
            snap.has_frame = false;
        }
        drop(snap);
        self.send(WorkerCmd::Open {
            spec: spec.clone(),
            snapshot: shown.snapshot.clone(),
        });
    }

    fn reload(&self, spec: &SurfaceSpec) {
        if let Some(shown) = self.surfaces.borrow().get(&spec.id) {
            self.load(spec, shown);
        }
    }

    fn close(&self, id: &str) {
        if self.surfaces.borrow_mut().remove(id).is_some()
            && let Some(link) = self.link.borrow_mut().as_mut()
        {
            (link.send)(WorkerCmd::Close { id: id.to_owned() });
        }
    }
}

pub fn poll(window: &mut Window, tx: &mut rune::Tx) -> bool {
    let pending: Vec<(Press, SurfaceReport)> = STORE.with(|store| {
        let mut surfaces = store.surfaces.borrow_mut();
        let mut due = Vec::new();
        for shown in surfaces.values_mut() {
            let Some(cb) = shown.on_state.clone() else {
                continue;
            };
            let snap = shown.snapshot.lock().unwrap();
            if snap.report_seq > shown.reported_seq {
                shown.reported_seq = snap.report_seq;
                due.push((cb, snap.report.clone()));
            }
        }
        due
    });
    if pending.is_empty() {
        return false;
    }
    for (cb, report) in pending {
        let mut fields = vec![
            ("status", Data::String(report.status.into())),
            ("revision", Data::Number(report.revision as f64)),
        ];
        if let Some(url) = report.url {
            fields.push(("url", Data::String(url)));
        }
        if let Some(title) = report.title {
            fields.push(("title", Data::String(title)));
        }
        if let Some(error) = report.error {
            fields.push(("error", Data::String(error)));
        }
        cb.run(window, tx, fields);
    }
    true
}

pub fn close_unshown(tx: &mut rune::Tx) {
    STORE.with(|store| {
        let surfaces = store.surfaces.borrow();
        if surfaces.is_empty() {
            return;
        }
        for (id, shown) in surfaces.iter() {
            let id = id.clone();
            tx.read_layout(shown.card.clone(), move |_: &mut Window, rect, _| {
                if rect.is_none() {
                    STORE.with(|store| store.close(&id));
                }
            });
        }
        tx.wake_after_key(SWEEP, Duration::from_millis(500));
    });
}

pub fn leave_space() {
    STORE.with(|store| {
        store.surfaces.borrow_mut().clear();
        store.clicked.take();
        let mut closing = store.closing.borrow_mut();
        closing.retain(|thread| !thread.is_finished());
        if let Some(Link { send, thread }) = store.link.take() {
            drop(send);
            closing.extend(thread);
        }
    });
}

pub fn shutdown() {
    leave_space();
    for thread in STORE.with(|store| store.closing.take()) {
        let _ = thread.join();
    }
}

pub fn render_surface_card(spec: SurfaceSpec, palette: &theme::Palette, expanded: bool) -> El {
    let get = |k: &str, fallback: &str| {
        palette
            .get(k)
            .copied()
            .unwrap_or_else(|| rune::color::hex(fallback).unwrap_or(Color::WHITE))
    };
    let bg_weak = get("bg-weak", "#080808");
    let surface_1 = get("surface-1", "#242424");
    let surface_2 = get("surface-2", "#2E2E2E");
    let surface_hover = get("surface-hover", "#FFFFFF0F");
    let border_base = get("border-base", "#FFFFFF1A");
    let border_weak = get("border-weak", "#FFFFFF14");
    let text_strong = get("text-strong", "#FAFAFA");
    let text_weak = get("text-weak", "#AEAEAE");
    let text_weaker = get("text-weaker", "#808080");
    let text_interactive = get("text-interactive", "#A2BCFF");
    let status_danger = get("status-danger", "#F17471");

    let card = format!("ws-card-{}-{}", spec.id, expanded);
    let mounted = STORE.with(|store| store.mount(&spec, &card, None));

    let w = spec.width as f32;
    let h = spec.height as f32;

    let badge = row()
        .h(18.0)
        .px(6.0)
        .center()
        .radius(palette.radius.sm)
        .fill(surface_2)
        .child(
            text(spec.kind.badge())
                .font(TextStyle::new(11.0, 500.0).mono().lh(14.0))
                .color(text_interactive),
        );

    let mut header = row()
        .w_full()
        .h(34.0)
        .px(12.0)
        .gap(8.0)
        .center_y()
        .fill(surface_1);
    if let Some(glyph) = icons::render(spec.kind.icon(), 13.0, text_weak) {
        header = header.child(glyph);
    }
    header = header
        .child(
            text(spec.title.clone())
                .font(TextStyle::new(12.0, 500.0).lh(16.0))
                .color(text_strong)
                .truncate()
                .grow(1.0)
                .min_w(0.0),
        )
        .child(badge);

    let mut actions = crate::view::toolbar_actions();
    if mounted.is_some() {
        let reload_spec = spec.clone();
        actions = actions.child(
            small_action(
                format!("ws-reload-{}-{}", spec.id, expanded),
                "Reload",
                "reload",
                text_weak,
                surface_hover,
                palette.radius.lg,
            )
            .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                STORE.with(|store| {
                    store.reload(&reload_spec);
                    store.changes.wake();
                });
                tx.instant();
            }),
        );
    }

    if let Some(src) = &spec.src {
        if src.starts_with("http://") || src.starts_with("https://") {
            let url = src.clone();
            actions = actions.child(
                small_action(
                    format!("ws-open-{}-{}", spec.id, expanded),
                    "Open",
                    "open-file",
                    text_weak,
                    surface_hover,
                    palette.radius.lg,
                )
                .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                    let _ = tx.open_url(&url);
                }),
            );
        } else if let Some(path) = images::resolve_in_folder(src, spec.cwd.as_deref()) {
            actions = actions.child(
                small_action(
                    format!("ws-open-{}-{}", spec.id, expanded),
                    "Open",
                    "open-file",
                    text_weak,
                    surface_hover,
                    palette.radius.lg,
                )
                .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                    let _ = tx.open_path(&path);
                }),
            );
        }
    }

    if expanded {
        actions = actions.child(
            small_action(
                format!("ws-close-{}", spec.id),
                "Close",
                "close",
                text_weak,
                surface_hover,
                palette.radius.lg,
            )
            .on_press(|window: &mut Window, tx: &mut rune::Tx| {
                window.close_expanded_surface(tx);
            }),
        );
    } else if mounted.is_some() {
        let expand_spec = spec.clone();
        actions = actions.child(
            small_action(
                format!("ws-expand-{}", spec.id),
                "Expand",
                "expand",
                text_weak,
                surface_hover,
                palette.radius.lg,
            )
            .on_press(move |window: &mut Window, tx: &mut rune::Tx| {
                window.open_expanded_surface(expand_spec.clone(), tx);
            }),
        );
    }

    let header = header.child(actions);
    let body = match mounted {
        None => {
            let id = spec.id.clone();
            col().w(w).h(h).center().fill(bg_weak).child(
                small_action(
                    format!("ws-show-{}-{}", spec.id, expanded),
                    "Show preview",
                    "play",
                    text_strong,
                    surface_hover,
                    palette.radius.lg,
                )
                .fill(surface_2)
                .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                    STORE.with(|store| {
                        store.clicked.replace(Some(id.clone()));
                        store.changes.wake();
                    });
                    tx.instant();
                }),
            )
        }
        Some(snapshot) => {
            let (pixels, has_frame, status) = {
                let snap = snapshot.lock().unwrap();
                (snap.pixels.clone(), snap.has_frame, snap.status.clone())
            };
            match status {
                SurfaceStatus::Error(err) => col()
                    .w(w)
                    .h(h.min(180.0))
                    .px(18.0)
                    .py(18.0)
                    .center()
                    .gap(8.0)
                    .fill(bg_weak)
                    .child(
                        text("Preview unavailable")
                            .font(TextStyle::new(13.0, 500.0).lh(18.0))
                            .color(status_danger),
                    )
                    .child(
                        text(err)
                            .font(TextStyle::new(12.0, 400.0).lh(16.0))
                            .color(text_weak)
                            .wrap(),
                    ),
                _ if !has_frame => {
                    let msg = match status {
                        SurfaceStatus::Loading(m) => m,
                        _ => "Rendering preview…",
                    };
                    col().w(w).h(h).center().gap(8.0).fill(bg_weak).child(
                        text(msg)
                            .font(TextStyle::new(12.0, 400.0).mono().lh(16.0))
                            .color(text_weaker),
                    )
                }
                _ => {
                    let (drag_id, wheel_id) = (spec.id.clone(), spec.id.clone());
                    let capture_wheel = expanded || spec.kind.captures_wheel_inline();
                    let mut canvas = el()
                        .key(format!("ws-canvas-{}-{}", spec.id, expanded))
                        .size(w, h)
                        .pixels(&pixels)
                        .cursor(if spec.kind.captures_wheel_inline() {
                            Cursor::Grab
                        } else {
                            Cursor::Pointer
                        })
                        .on_drag(move |_: &mut Window, drag: &mut Drag, tx: &mut rune::Tx| {
                            let (event_type, buttons, click_count) = match drag.phase {
                                Phase::Down => ("mousePressed", 1, 1),
                                Phase::Move => ("mouseMoved", 1, 0),
                                Phase::Up => ("mouseReleased", 0, 1),
                            };
                            let cmd = WorkerCmd::Pointer {
                                id: drag_id.clone(),
                                event_type,
                                x: f64::from(drag.x.clamp(0.0, w)),
                                y: f64::from(drag.y.clamp(0.0, h)),
                                button: if event_type == "mouseMoved" {
                                    "none"
                                } else {
                                    "left"
                                },
                                buttons,
                                click_count,
                            };
                            STORE.with(|store| store.send(cmd));
                            tx.live_only();
                        });
                    if capture_wheel {
                        canvas = canvas.on_wheel(
                            move |_: &mut Window, event: WheelEvent, tx: &mut rune::Tx| {
                                let cmd = WorkerCmd::Wheel {
                                    id: wheel_id.clone(),
                                    x: f64::from(event.x.clamp(0.0, w)),
                                    y: f64::from(event.y.clamp(0.0, h)),
                                    dx: f64::from(-event.dx),
                                    dy: f64::from(-event.dy),
                                };
                                STORE.with(|store| store.send(cmd));
                                tx.live_only();
                                true
                            },
                        );
                    }
                    canvas
                }
            }
        }
    };

    col()
        .key(card)
        .w(w)
        .fill(bg_weak)
        .radius(palette.radius.panel)
        .border(0.5, border_base)
        .clip_rounded(palette.radius.panel)
        .child(header)
        .child(el().w_full().h(1.0).fill(border_weak))
        .child(body)
}

fn small_action(
    key: String,
    label_text: &str,
    icon_name: &str,
    color: Color,
    hover_fill: Color,
    radius: f32,
) -> El {
    let mut r = row()
        .key(key)
        .role("button")
        .label(label_text)
        .help(label_text)
        .focusable(true)
        .h(22.0)
        .px(7.0)
        .gap(5.0)
        .center_y()
        .radius(radius)
        .cursor(Cursor::Pointer)
        .hover_fill(hover_fill);
    if let Some(glyph) = icons::render(icon_name, 12.0, color) {
        r = r.child(glyph);
    }
    r.child(
        text(label_text)
            .font(TextStyle::new(12.0, 500.0).lh(16.0))
            .color(color),
    )
}

fn key_to_cdp(event: &KeyEvent) -> Option<(String, String, Option<String>, i32)> {
    if event.mods.cmd || event.mods.ctrl || event.mods.alt || event.mods.logo {
        return None;
    }
    match &event.key {
        Key::Enter => Some(("Enter".into(), "Enter".into(), Some("\r".into()), 13)),
        Key::Backspace => Some(("Backspace".into(), "Backspace".into(), None, 8)),
        Key::Tab => Some(("Tab".into(), "Tab".into(), None, 9)),
        Key::Escape => Some(("Escape".into(), "Escape".into(), None, 27)),
        Key::Left => Some(("ArrowLeft".into(), "ArrowLeft".into(), None, 37)),
        Key::Up => Some(("ArrowUp".into(), "ArrowUp".into(), None, 38)),
        Key::Right => Some(("ArrowRight".into(), "ArrowRight".into(), None, 39)),
        Key::Down => Some(("ArrowDown".into(), "ArrowDown".into(), None, 40)),
        Key::Home => Some(("Home".into(), "Home".into(), None, 36)),
        Key::End => Some(("End".into(), "End".into(), None, 35)),
        Key::Delete => Some(("Delete".into(), "Delete".into(), None, 46)),
        Key::Text(s) if !s.is_empty() => Some((s.clone(), String::new(), Some(s.clone()), 0)),
        _ => None,
    }
}

fn render_full_surface(spec: SurfaceSpec, palette: &theme::Palette, on_state: Option<Press>) -> El {
    let get = |k: &str, fallback: &str| {
        palette
            .get(k)
            .copied()
            .unwrap_or_else(|| rune::color::hex(fallback).unwrap_or(Color::WHITE))
    };
    let bg_base = get("bg-base", "#161616");
    let text_strong = get("text-strong", "#FAFAFA");
    let text_weak = get("text-weak", "#AEAEAE");
    let icon_weak = get("icon-base", "#AEAEAE");
    let status_danger = get("status-danger", "#F17471");

    let is_browser = spec.kind == SurfaceKind::Browser;
    let card = if is_browser {
        format!("ws-browser-{}", spec.id)
    } else {
        format!("ws-surface-{}", spec.id)
    };
    let mounted = STORE.with(|store| store.mount(&spec, &card, on_state));
    let w = spec.width as f32;
    let h = spec.height as f32;

    let body = match mounted {
        None => el().w(w).h(h).fill(bg_base),
        Some(snapshot) => {
            let (pixels, has_frame, status) = {
                let snap = snapshot.lock().unwrap();
                (snap.pixels.clone(), snap.has_frame, snap.status.clone())
            };
            match status {
                SurfaceStatus::Error(err) => {
                    let mut error_col = col()
                        .key(format!("ws-error-{}", spec.id))
                        .w(w)
                        .h(h)
                        .px(24.0)
                        .py(24.0)
                        .center()
                        .gap(10.0)
                        .fill(bg_base);
                    if let Some(glyph) = icons::render(spec.kind.icon(), 24.0, icon_weak) {
                        error_col = error_col.child(glyph);
                    }
                    error_col = error_col
                        .child(
                            text(if is_browser {
                                "This site can\u{2019}t be reached"
                            } else {
                                "Preview unavailable"
                            })
                            .font(TextStyle::new(14.0, 500.0).lh(18.0))
                            .color(if is_browser {
                                text_strong
                            } else {
                                status_danger
                            }),
                        )
                        .child(
                            text(err)
                                .font(TextStyle::new(12.0, 400.0).lh(16.0))
                                .color(if is_browser { status_danger } else { text_weak })
                                .wrap(),
                        );
                    if is_browser && let Some(url) = &spec.src {
                        error_col = error_col.child(
                            text(url.clone())
                                .font(TextStyle::new(12.0, 400.0).mono().lh(16.0))
                                .color(text_weak)
                                .wrap(),
                        );
                    }
                    error_col
                }
                _ if !has_frame => el()
                    .key(format!("ws-loading-{}", spec.id))
                    .w(w)
                    .h(h)
                    .fill(bg_base),
                _ => {
                    let canvas_key = format!("ws-canvas-{}", spec.id);
                    let focus_key = canvas_key.clone();
                    let (drag_id, wheel_id, key_id) =
                        (spec.id.clone(), spec.id.clone(), spec.id.clone());
                    let cursor = if matches!(spec.kind, SurfaceKind::Model3d | SurfaceKind::Blender)
                    {
                        Cursor::Grab
                    } else {
                        Cursor::Default
                    };
                    el().key(canvas_key)
                        .size(w, h)
                        .focusable(true)
                        .pixels(&pixels)
                        .cursor(cursor)
                        .on_drag(move |_: &mut Window, drag: &mut Drag, tx: &mut rune::Tx| {
                            if drag.phase == Phase::Down {
                                tx.focus(focus_key.clone(), false);
                            }
                            let (event_type, buttons, click_count) = match drag.phase {
                                Phase::Down => ("mousePressed", 1, 1),
                                Phase::Move => ("mouseMoved", 1, 0),
                                Phase::Up => ("mouseReleased", 0, 1),
                            };
                            let cmd = WorkerCmd::Pointer {
                                id: drag_id.clone(),
                                event_type,
                                x: f64::from(drag.x.clamp(0.0, w)),
                                y: f64::from(drag.y.clamp(0.0, h)),
                                button: if event_type == "mouseMoved" {
                                    "none"
                                } else {
                                    "left"
                                },
                                buttons,
                                click_count,
                            };
                            STORE.with(|store| store.send(cmd));
                            tx.live_only();
                        })
                        .on_wheel(
                            move |_: &mut Window, event: WheelEvent, tx: &mut rune::Tx| {
                                let cmd = WorkerCmd::Wheel {
                                    id: wheel_id.clone(),
                                    x: f64::from(event.x.clamp(0.0, w)),
                                    y: f64::from(event.y.clamp(0.0, h)),
                                    dx: f64::from(-event.dx),
                                    dy: f64::from(-event.dy),
                                };
                                STORE.with(|store| store.send(cmd));
                                tx.live_only();
                                true
                            },
                        )
                        .on_key(move |_: &mut Window, event: &KeyEvent, tx: &mut rune::Tx| {
                            let Some((key, code, text, vk)) = key_to_cdp(event) else {
                                return false;
                            };
                            STORE.with(|store| {
                                store.send(WorkerCmd::Key {
                                    id: key_id.clone(),
                                    key,
                                    code,
                                    text,
                                    vk,
                                });
                            });
                            tx.live_only();
                            true
                        })
                }
            }
        }
    };

    col()
        .key(card)
        .w(w)
        .h(h)
        .fill(bg_base)
        .clip_rounded(0.0)
        .child(body)
}

pub fn node(palette_map: theme::Colors) -> HostNode {
    HostNode::new("webSurface", move |args| {
        let id = args
            .string("id")
            .filter(|s| !s.is_empty())
            .ok_or("Missing webSurface id")?
            .to_owned();
        let kind = SurfaceKind::parse(args.string("kind").unwrap_or("html"));
        let chromeless = args.flag("chromeless");
        let full_panel = kind == SurfaceKind::Browser || chromeless;
        let title = args
            .string("title")
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| kind.badge().to_owned());
        let html = args.string("html").map(str::to_owned);
        let src = args.string("src").map(str::to_owned);
        let cwd = args.string("cwd").map(str::to_owned);
        let max_w = if full_panel { 2560.0 } else { 1400.0 };
        let max_h = if full_panel { 1800.0 } else { 1200.0 };
        let width = args
            .number("width")
            .map(|n| n.clamp(240.0, max_w) as u32)
            .unwrap_or(720);
        let default_h = match kind {
            SurfaceKind::Model3d | SurfaceKind::Blender => 360.0,
            _ => 320.0,
        };
        let height = args
            .number("height")
            .map(|n| n.clamp(100.0, max_h) as u32)
            .unwrap_or(default_h as u32);
        let revision = args
            .number("revision")
            .filter(|n| n.is_finite() && *n >= 0.0)
            .map(|n| n as u64)
            .unwrap_or(0);
        let on_state = args.press_later("onState");
        let spec = SurfaceSpec {
            id,
            kind: kind.clone(),
            title,
            html,
            src,
            cwd,
            width,
            height,
            open: args.flag("open") || full_panel,
            chromeless,
            revision,
        };
        if full_panel {
            Ok(render_full_surface(spec, &palette_map.borrow(), on_state))
        } else {
            Ok(render_surface_card(spec, &palette_map.borrow(), false))
        }
    })
    .props(|p| {
        matches!(
            p,
            "id" | "kind"
                | "title"
                | "html"
                | "src"
                | "cwd"
                | "width"
                | "height"
                | "open"
                | "chromeless"
                | "revision"
                | "onState"
        )
    })
}

pub fn render_expanded_modal(
    spec: &SurfaceSpec,
    palette_map: &theme::Palette,
    window_size: (f32, f32),
) -> El {
    let scrim = palette_map
        .get("scrim")
        .copied()
        .unwrap_or(Color::BLACK.alpha(0.65));
    let modal_w = (window_size.0 - 96.0).clamp(480.0, 1240.0) as u32;
    let modal_h = (window_size.1 - 140.0).clamp(320.0, 860.0) as u32;
    let expanded_spec = SurfaceSpec {
        id: format!("expanded-{}", spec.id),
        width: modal_w,
        height: modal_h,
        open: true,
        ..spec.clone()
    };
    let card = render_surface_card(expanded_spec, palette_map, true)
        .raise()
        .modal_tx(true, |window: &mut Window, tx: &mut rune::Tx| {
            window.close_expanded_surface(tx);
        });
    let backdrop = el()
        .key("web-surface-modal-scrim")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .fill(scrim)
        .a11y_hidden();
    let container = col()
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .center()
        .child(card);
    el().key("web-surface-modal-layer")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .children([backdrop, container])
}

trait Cdp {
    fn call(
        &mut self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<Value, String>;
    fn send(&mut self, session_id: Option<&str>, method: &str, params: Value);
    fn poll_event(&mut self) -> Option<Value>;
    fn shutdown(&mut self);
}

struct Tab {
    session_id: String,
    target_id: String,
    root_frame_id: Option<String>,
    kind: SurfaceKind,
    revision: u64,
    url: Option<String>,
    title: Option<String>,
    snapshot: Arc<Mutex<SurfaceSnapshot>>,
    last_frame: Option<u64>,
    changes: Changes,
}

impl Tab {
    fn show(&mut self, png_base64: &str) {
        let mut hasher = DefaultHasher::new();
        png_base64.hash(&mut hasher);
        let frame = hasher.finish();
        if self.last_frame == Some(frame) {
            return;
        }
        let Ok(bytes) = STANDARD.decode(png_base64) else {
            return;
        };
        let Some((w, h, rgba)) = decode_png_rgba(&bytes) else {
            return;
        };
        self.last_frame = Some(frame);
        let became_ready = {
            let mut snap = self.snapshot.lock().unwrap();
            snap.pixels.set(w, h, rgba);
            let was_ready = snap.has_frame && matches!(snap.status, SurfaceStatus::Ready);
            snap.has_frame = true;
            if !matches!(snap.status, SurfaceStatus::Error(_)) {
                snap.status = SurfaceStatus::Ready;
            }
            !was_ready
        };
        if became_ready {
            self.changes.wake();
        }
    }

    fn emit_report(&self, status: &'static str, error: Option<String>) {
        let changed = {
            let mut snap = self.snapshot.lock().unwrap();
            match status {
                "error" => {
                    snap.status = SurfaceStatus::Error(
                        error
                            .clone()
                            .unwrap_or_else(|| "Failed to load page.".into()),
                    );
                }
                "ready" => {
                    snap.status = SurfaceStatus::Ready;
                }
                _ => {}
            }
            snap.set_report(SurfaceReport {
                revision: self.revision,
                status,
                url: self.url.clone(),
                title: self.title.clone(),
                error,
            })
        };
        if changed {
            self.changes.wake();
        }
    }
}

fn describe_cdp_error(raw: &str) -> String {
    match raw {
        "net::ERR_CONNECTION_REFUSED" => {
            "Connection refused. Check that the server is running. (net::ERR_CONNECTION_REFUSED)"
                .into()
        }
        "net::ERR_NAME_NOT_RESOLVED" => {
            "Host could not be found. (net::ERR_NAME_NOT_RESOLVED)".into()
        }
        "net::ERR_CONNECTION_TIMED_OUT" => {
            "Connection timed out. (net::ERR_CONNECTION_TIMED_OUT)".into()
        }
        "net::ERR_INTERNET_DISCONNECTED" => {
            "No network connection. (net::ERR_INTERNET_DISCONNECTED)".into()
        }
        other => other.to_owned(),
    }
}

enum Page {
    Url(String),
    Document(String),
    Model {
        name: String,
        ext: String,
        base64: String,
    },
}

impl Page {
    fn of(spec: &SurfaceSpec) -> Result<Self, String> {
        let in_folder = |src: &str| {
            images::resolve_in_folder(src, spec.cwd.as_deref()).ok_or_else(|| {
                format!("{src} is not a file inside this thread's or project's folder.")
            })
        };
        match spec.kind {
            SurfaceKind::Browser => {
                let src = spec.src.as_deref().ok_or("No URL provided.")?;
                if src.starts_with("http://") || src.starts_with("https://") {
                    Ok(Self::Url(src.to_owned()))
                } else {
                    Err("Only http and https URLs can be opened in the browser.".into())
                }
            }
            SurfaceKind::Html | SurfaceKind::McpApp => {
                if let Some(html) = &spec.html {
                    return Ok(Self::Document(wrap_html_with_theme(html)));
                }
                let src = spec
                    .src
                    .as_deref()
                    .ok_or("No HTML content or source URL provided.")?;
                if src.starts_with("http://") || src.starts_with("https://") {
                    return Ok(Self::Url(src.to_owned()));
                }
                let path = in_folder(src)?;
                let meta = std::fs::metadata(&path)
                    .map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
                if !meta.is_file() || meta.len() > MAX_HTML_BYTES {
                    return Err(format!(
                        "HTML file {} is unreadable or too large.",
                        path.display()
                    ));
                }
                let contents = std::fs::read_to_string(&path)
                    .map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
                Ok(Self::Document(wrap_html_with_theme(&contents)))
            }
            SurfaceKind::Model3d | SurfaceKind::Blender => {
                let src = spec
                    .src
                    .as_deref()
                    .ok_or("Missing 3D or Blender file path")?;
                let path = in_folder(src)?;
                if !path.is_file() {
                    return Err(format!("File not found: {}", path.display()));
                }
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("model")
                    .to_owned();
                let extension = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("glb")
                    .to_ascii_lowercase();
                let (model_path, ext) = if spec.kind == SurfaceKind::Blender || extension == "blend"
                {
                    (export_blend_to_glb(&path)?, "glb".to_owned())
                } else {
                    (path, extension)
                };
                let meta = std::fs::metadata(&model_path)
                    .map_err(|e| format!("Cannot read 3D file: {e}"))?;
                if meta.len() > MAX_3D_BYTES {
                    return Err(format!(
                        "3D model exceeds {} MiB limit.",
                        MAX_3D_BYTES / (1024 * 1024)
                    ));
                }
                let bytes =
                    std::fs::read(&model_path).map_err(|e| format!("Cannot read 3D file: {e}"))?;
                Ok(Self::Model {
                    name,
                    ext,
                    base64: STANDARD.encode(&bytes),
                })
            }
        }
    }
}

struct Worker<B: Cdp> {
    launch: Box<dyn FnMut() -> Result<B, String>>,
    browser: Option<B>,
    offline_context: Option<String>,
    tabs: HashMap<String, Tab>,
    surface_of_session: HashMap<String, String>,
    changes: Changes,
}

impl<B: Cdp> Worker<B> {
    fn new(launch: Box<dyn FnMut() -> Result<B, String>>, changes: Changes) -> Self {
        Self {
            changes,
            launch,
            browser: None,
            offline_context: None,
            tabs: HashMap::new(),
            surface_of_session: HashMap::new(),
        }
    }

    fn handle(&mut self, cmd: WorkerCmd) {
        match cmd {
            WorkerCmd::Open { spec, snapshot } => {
                self.close_tab(&spec.id);
                match self.open_tab(&spec, snapshot.clone()) {
                    Ok(tab) => {
                        self.surface_of_session
                            .insert(tab.session_id.clone(), spec.id.clone());
                        self.tabs.insert(spec.id, tab);
                    }
                    Err(err) => {
                        let mut snap = snapshot.lock().unwrap();
                        snap.status = SurfaceStatus::Error(err.clone());
                        snap.set_report(SurfaceReport {
                            revision: spec.revision,
                            status: "error",
                            url: spec.src.clone(),
                            title: None,
                            error: Some(err),
                        });
                        drop(snap);
                        self.changes.wake();
                    }
                }
            }
            WorkerCmd::Resize { id, width, height } => {
                if let (Some(cdp), Some(tab)) = (self.browser.as_mut(), self.tabs.get_mut(&id)) {
                    let _ = cdp.call(
                        Some(&tab.session_id),
                        "Emulation.setDeviceMetricsOverride",
                        json!({
                            "width": width,
                            "height": height,
                            "deviceScaleFactor": 2,
                            "mobile": false,
                        }),
                    );
                    let _ = cdp.call(
                        Some(&tab.session_id),
                        "Page.startScreencast",
                        json!({
                            "format": "png",
                            "maxWidth": width * 2,
                            "maxHeight": height * 2,
                            "everyNthFrame": 2,
                        }),
                    );
                    if let Ok(shot) = cdp.call(
                        Some(&tab.session_id),
                        "Page.captureScreenshot",
                        json!({ "format": "png" }),
                    ) && let Some(data) = shot.get("data").and_then(Value::as_str)
                    {
                        tab.show(data);
                    }
                }
            }
            WorkerCmd::Pointer {
                id,
                event_type,
                x,
                y,
                button,
                buttons,
                click_count,
            } => {
                if let (Some(cdp), Some(tab)) = (self.browser.as_mut(), self.tabs.get(&id)) {
                    cdp.send(
                        Some(&tab.session_id),
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": event_type,
                            "x": x,
                            "y": y,
                            "button": button,
                            "buttons": buttons,
                            "clickCount": click_count,
                        }),
                    );
                }
            }
            WorkerCmd::Wheel { id, x, y, dx, dy } => {
                if let (Some(cdp), Some(tab)) = (self.browser.as_mut(), self.tabs.get(&id)) {
                    cdp.send(
                        Some(&tab.session_id),
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mouseWheel",
                            "x": x,
                            "y": y,
                            "deltaX": dx,
                            "deltaY": dy,
                        }),
                    );
                }
            }
            WorkerCmd::Key {
                id,
                key,
                code,
                text,
                vk,
            } => {
                if let (Some(cdp), Some(tab)) = (self.browser.as_mut(), self.tabs.get(&id)) {
                    if vk == 0
                        && let Some(text) = text
                    {
                        cdp.send(
                            Some(&tab.session_id),
                            "Input.insertText",
                            json!({ "text": text }),
                        );
                    } else {
                        let mut down = json!({
                            "type": "rawKeyDown",
                            "key": key,
                            "code": code,
                            "windowsVirtualKeyCode": vk,
                        });
                        if let Some(ref t) = text {
                            down["text"] = Value::String(t.clone());
                            down["unmodifiedText"] = Value::String(t.clone());
                        }
                        cdp.send(Some(&tab.session_id), "Input.dispatchKeyEvent", down);
                        cdp.send(
                            Some(&tab.session_id),
                            "Input.dispatchKeyEvent",
                            json!({
                                "type": "keyUp",
                                "key": key,
                                "code": code,
                                "windowsVirtualKeyCode": vk,
                            }),
                        );
                    }
                }
            }
            WorkerCmd::Close { id } => self.close_tab(&id),
        }
        if self.tabs.is_empty() {
            self.stop_browser();
        }
    }

    fn close_tab(&mut self, id: &str) {
        let Some(tab) = self.tabs.remove(id) else {
            return;
        };
        self.surface_of_session.remove(&tab.session_id);
        if let Some(cdp) = self.browser.as_mut() {
            let _ = cdp.call(
                None,
                "Target.closeTarget",
                json!({ "targetId": tab.target_id }),
            );
        }
    }

    fn stop_browser(&mut self) {
        self.offline_context = None;
        if let Some(mut browser) = self.browser.take() {
            browser.shutdown();
        }
    }

    fn offline_context(&mut self) -> Result<String, String> {
        if let Some(context) = &self.offline_context {
            return Ok(context.clone());
        }
        let cdp = self.browser.as_mut().ok_or("Chromium is not running.")?;
        let context = cdp
            .call(
                None,
                "Target.createBrowserContext",
                json!({ "proxyServer": REFUSING_PROXY, "proxyBypassList": PROXY_LOOPBACK_TOO }),
            )?
            .get("browserContextId")
            .and_then(Value::as_str)
            .ok_or("Chromium did not return browserContextId")?
            .to_owned();
        self.offline_context = Some(context.clone());
        Ok(context)
    }

    fn open_tab(
        &mut self,
        spec: &SurfaceSpec,
        snapshot: Arc<Mutex<SurfaceSnapshot>>,
    ) -> Result<Tab, String> {
        let page = Page::of(spec)?;
        if self.browser.is_none() {
            self.browser = Some((self.launch)()?);
        }
        let mut target = json!({ "url": "about:blank" });
        if !matches!(page, Page::Url(_)) {
            target["browserContextId"] = Value::String(self.offline_context()?);
        }
        let cdp = self.browser.as_mut().ok_or("Chromium is not running.")?;
        let target_id = cdp
            .call(None, "Target.createTarget", target)?
            .get("targetId")
            .and_then(Value::as_str)
            .ok_or("Chromium did not return targetId")?
            .to_owned();
        let (session_id, root_frame_id) = match show_page(cdp, &target_id, spec, page) {
            Ok(opened) => opened,
            Err(err) => {
                let _ = cdp.call(None, "Target.closeTarget", json!({ "targetId": target_id }));
                return Err(err);
            }
        };
        let mut tab = Tab {
            session_id,
            target_id,
            root_frame_id,
            kind: spec.kind.clone(),
            revision: spec.revision,
            url: spec.src.clone(),
            title: None,
            snapshot,
            last_frame: None,
            changes: self.changes.clone(),
        };
        if spec.kind != SurfaceKind::Browser
            && let Ok(shot) = cdp.call(
                Some(&tab.session_id),
                "Page.captureScreenshot",
                json!({ "format": "png" }),
            )
            && let Some(data) = shot.get("data").and_then(Value::as_str)
        {
            tab.show(data);
        }
        let _ = cdp.call(
            Some(&tab.session_id),
            "Page.startScreencast",
            json!({
                "format": "png",
                "maxWidth": spec.width * 2,
                "maxHeight": spec.height * 2,
                "everyNthFrame": 2,
            }),
        );
        Ok(tab)
    }

    fn drain_frames(&mut self) {
        let Some(cdp) = self.browser.as_mut() else {
            return;
        };
        let mut loaded_sessions: Vec<String> = Vec::new();
        while let Some(msg) = cdp.poll_event() {
            let Some(method) = msg.get("method").and_then(Value::as_str) else {
                continue;
            };
            let Some(session_id) = msg.get("sessionId").and_then(Value::as_str) else {
                continue;
            };
            let params = msg.get("params");
            match method {
                "Page.screencastFrame" => {
                    if let Some(params) = params
                        && let Some(data) = params.get("data").and_then(Value::as_str)
                    {
                        if let Some(ack_id) = params.get("sessionId").and_then(Value::as_i64) {
                            cdp.send(
                                Some(session_id),
                                "Page.screencastFrameAck",
                                json!({ "sessionId": ack_id }),
                            );
                        }
                        if let Some(surface_id) = self.surface_of_session.get(session_id)
                            && let Some(tab) = self.tabs.get_mut(surface_id)
                        {
                            tab.show(data);
                        }
                    }
                }
                "Page.frameNavigated" => {
                    if let Some(frame) = params.and_then(|p| p.get("frame"))
                        && frame.get("parentId").is_none()
                        && let Some(surface_id) = self.surface_of_session.get(session_id)
                        && let Some(tab) = self.tabs.get_mut(surface_id)
                    {
                        if let Some(fid) = frame.get("id").and_then(Value::as_str) {
                            tab.root_frame_id = Some(fid.to_owned());
                        }
                        if let Some(url) = frame.get("url").and_then(Value::as_str) {
                            if url.starts_with("chrome-error://") {
                                tab.emit_report("error", Some("Could not load page.".into()));
                            } else if url != "about:blank" {
                                tab.url = Some(url.to_owned());
                            }
                        }
                    }
                }
                "Page.navigatedWithinDocument" => {
                    if let Some(params) = params
                        && let Some(surface_id) = self.surface_of_session.get(session_id)
                        && let Some(tab) = self.tabs.get_mut(surface_id)
                    {
                        let fid = params.get("frameId").and_then(Value::as_str);
                        let root =
                            tab.root_frame_id.is_none() || tab.root_frame_id.as_deref() == fid;
                        if root
                            && let Some(url) = params.get("url").and_then(Value::as_str)
                            && (url.starts_with("http://") || url.starts_with("https://"))
                        {
                            tab.url = Some(url.to_owned());
                            tab.emit_report("ready", None);
                        }
                    }
                }
                "Page.loadEventFired" => {
                    loaded_sessions.push(session_id.to_owned());
                }
                "Page.frameStoppedLoading" => {
                    let fid = params
                        .and_then(|p| p.get("frameId"))
                        .and_then(Value::as_str);
                    if let Some(surface_id) = self.surface_of_session.get(session_id)
                        && let Some(tab) = self.tabs.get(surface_id)
                        && (tab.root_frame_id.as_deref() == fid || tab.root_frame_id.is_none())
                    {
                        loaded_sessions.push(session_id.to_owned());
                    }
                }
                _ => {}
            }
        }
        loaded_sessions.sort();
        loaded_sessions.dedup();
        for session_id in loaded_sessions {
            let Some(surface_id) = self.surface_of_session.get(&session_id).cloned() else {
                continue;
            };
            let Some(tab) = self.tabs.get_mut(&surface_id) else {
                continue;
            };
            if tab.kind != SurfaceKind::Browser {
                continue;
            }
            if let Ok(eval) = cdp.call(
                Some(&session_id),
                "Runtime.evaluate",
                json!({
                    "expression": "({ title: document.title || '', url: location.href || '' })",
                    "returnByValue": true,
                }),
            ) && let Some(val) = eval.pointer("/result/value")
            {
                if let Some(url) = val.get("url").and_then(Value::as_str) {
                    if url.starts_with("chrome-error://") {
                        tab.emit_report("error", Some("Could not load page.".into()));
                        continue;
                    }
                    if url.starts_with("http://") || url.starts_with("https://") {
                        tab.url = Some(url.to_owned());
                    }
                }
                if let Some(title) = val.get("title").and_then(Value::as_str)
                    && !title.is_empty()
                {
                    tab.title = Some(title.to_owned());
                }
            }
            if let Ok(shot) = cdp.call(
                Some(&session_id),
                "Page.captureScreenshot",
                json!({ "format": "png" }),
            ) && let Some(data) = shot.get("data").and_then(Value::as_str)
            {
                tab.show(data);
            }
            tab.emit_report("ready", None);
        }
    }
}

#[cfg(not(test))]
fn worker_loop(rx: mpsc::Receiver<WorkerCmd>, changes: Changes) {
    let mut worker = Worker::new(Box::new(CdpBrowser::launch), changes);
    loop {
        let cmd = if worker.tabs.is_empty() {
            match rx.recv() {
                Ok(cmd) => Some(cmd),
                Err(_) => break,
            }
        } else {
            match rx.recv_timeout(Duration::from_millis(16)) {
                Ok(cmd) => Some(cmd),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        };
        if let Some(cmd) = cmd {
            worker.handle(cmd);
            while let Ok(more) = rx.try_recv() {
                worker.handle(more);
            }
        }
        worker.drain_frames();
    }
    worker.stop_browser();
}

fn show_page<B: Cdp>(
    cdp: &mut B,
    target_id: &str,
    spec: &SurfaceSpec,
    page: Page,
) -> Result<(String, Option<String>), String> {
    let session_id = cdp
        .call(
            None,
            "Target.attachToTarget",
            json!({ "targetId": target_id, "flatten": true }),
        )?
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or("Chromium did not return sessionId")?
        .to_owned();
    let session = Some(session_id.as_str());

    cdp.call(session, "Page.enable", json!({}))?;
    cdp.call(session, "Runtime.enable", json!({}))?;
    cdp.call(
        session,
        "Emulation.setDeviceMetricsOverride",
        json!({
            "width": spec.width,
            "height": spec.height,
            "deviceScaleFactor": 2,
            "mobile": false,
        }),
    )?;

    let mut root_frame_id = None;
    match page {
        Page::Url(url) => {
            let nav = cdp.call(session, "Page.navigate", json!({ "url": url }))?;
            if let Some(error_text) = nav
                .get("errorText")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                return Err(describe_cdp_error(error_text));
            }
            root_frame_id = nav
                .get("frameId")
                .and_then(Value::as_str)
                .map(str::to_owned);
        }
        Page::Document(html) => set_document(cdp, session, &html)?,
        Page::Model { name, ext, base64 } => {
            set_document(cdp, session, &VIEWER_3D_HTML)?;
            let expr = format!(
                "window.__UNBLOCK_LOAD_3D__({}, {}, {})",
                serde_json::to_string(&name).unwrap(),
                serde_json::to_string(&ext).unwrap(),
                serde_json::to_string(&base64).unwrap(),
            );
            cdp.call(
                session,
                "Runtime.evaluate",
                json!({ "expression": expr, "awaitPromise": false }),
            )?;
        }
    }
    Ok((session_id, root_frame_id))
}

fn set_document<B: Cdp>(cdp: &mut B, session: Option<&str>, html: &str) -> Result<(), String> {
    let frame_id = cdp
        .call(session, "Page.getFrameTree", json!({}))?
        .pointer("/frameTree/frame/id")
        .and_then(Value::as_str)
        .ok_or("Missing root frame id")?
        .to_owned();
    cdp.call(
        session,
        "Page.setDocumentContent",
        json!({ "frameId": frame_id, "html": html }),
    )?;
    Ok(())
}

fn decode_png_rgba(bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buf).ok()?;
    buf.truncate(info.buffer_size());
    let rgba = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for chunk in buf.as_chunks::<3>().0 {
                out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for chunk in buf.as_chunks::<2>().0 {
                out.extend_from_slice(&[chunk[0], chunk[0], chunk[0], chunk[1]]);
            }
            out
        }
        png::ColorType::Grayscale => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for &g in &buf {
                out.extend_from_slice(&[g, g, g, 255]);
            }
            out
        }
        _ => return None,
    };
    Some((info.width, info.height, rgba))
}

fn wrap_html_with_theme(raw: &str) -> String {
    let trimmed = raw.trim();
    let theme_style = r#"<style id="un-theme">
:root {
  color-scheme: dark;
  --background: #161616;
  --foreground: #FAFAFA;
  --muted: #242424;
  --muted-foreground: #AEAEAE;
  --card: #242424;
  --card-foreground: #FAFAFA;
  --popover: #1C1C1C;
  --popover-foreground: #FAFAFA;
  --secondary: #2E2E2E;
  --secondary-foreground: #FAFAFA;
  --border: rgba(255,255,255,0.12);
  --input: rgba(255,255,255,0.14);
  --ring: #A2BCFF;
  --primary: #DBDBDB;
  --primary-foreground: #161616;
  --accent: #3B5CF6;
  --accent-foreground: #FFFFFF;
  --destructive: #F17471;
  --warning: #F2CF76;
  --success: #6BD586;
  --info: #7698FD;
  --code-background: #080808;
  --code-foreground: #A2BCFF;
  --radius: 0.625rem;
  --font-sans: Geist, -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  --font-mono: "Geist Mono", ui-monospace, Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
html, body {
  margin: 0; padding: 12px;
  background: var(--background); color: var(--foreground);
  font-family: var(--font-sans); font-size: 14px; line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  scrollbar-width: none;
}
html::-webkit-scrollbar, body::-webkit-scrollbar { display: none; }
</style>"#;

    let theme_style = format!("{}{theme_style}", *FONT_STYLE);
    if trimmed.starts_with("<svg") || trimmed.starts_with("<?xml") {
        return format!(
            "<!doctype html><html><head><meta charset=\"utf-8\">{theme_style}<style>html,body{{width:100%;height:100%;display:flex;align-items:center;justify-content:center;padding:16px;background:#0c0c0d;}}svg{{max-width:100%;max-height:100%;height:auto;}}</style></head><body>{trimmed}</body></html>"
        );
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(pos) = lower.find("<head>") {
        let at = pos + "<head>".len();
        return format!("{}{theme_style}{}", &trimmed[..at], &trimmed[at..]);
    }
    if lower.starts_with("<!doctype") || lower.starts_with("<html") {
        return format!("{theme_style}\n{trimmed}");
    }
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\">{theme_style}</head><body>{trimmed}</body></html>"
    )
}

fn export_blend_to_glb(blend_path: &Path) -> Result<PathBuf, String> {
    let meta = std::fs::metadata(blend_path)
        .map_err(|e| format!("Cannot read {}: {e}", blend_path.display()))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(blend_path.to_string_lossy().as_bytes());
    hasher.update(b":");
    hasher.update(mtime.to_le_bytes());
    hasher.update(meta.len().to_le_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(24);
    for b in &digest[..12] {
        use std::fmt::Write;
        let _ = write!(hex, "{b:02x}");
    }
    let cache_dir = std::env::temp_dir().join("unblock-blender-cache");
    std::fs::create_dir_all(&cache_dir)
        .map_err(|e| format!("Cannot create Blender cache directory: {e}"))?;
    let out_glb = cache_dir.join(format!("{hex}.glb"));
    if out_glb.is_file() && std::fs::metadata(&out_glb).is_ok_and(|m| m.len() > 0) {
        return Ok(out_glb);
    }

    let blender = find_blender().ok_or_else(|| {
        "Blender is not installed on PATH. Install Blender to preview .blend files.".to_owned()
    })?;

    static NEXT_EXPORT: AtomicU64 = AtomicU64::new(0);
    let id = NEXT_EXPORT.fetch_add(1, Ordering::Relaxed);
    let temporary = cache_dir.join(format!("{hex}-{}-{id}.glb", std::process::id()));
    let result = run_blender(&blender, blend_path, &temporary).and_then(|()| {
        std::fs::rename(&temporary, &out_glb)
            .map_err(|e| format!("Cannot cache Blender preview: {e}"))
    });
    if let Err(error) = result {
        let _ = std::fs::remove_file(&temporary);
        return Err(error);
    }
    Ok(out_glb)
}

fn run_blender(blender: &Path, blend_path: &Path, out_glb: &Path) -> Result<(), String> {
    let py = format!(
        "import bpy; bpy.ops.export_scene.gltf(filepath={}, export_format='GLB')",
        serde_json::to_string(&out_glb.to_string_lossy()).unwrap()
    );
    let output = Command::new(blender)
        .arg("--background")
        .arg("--factory-startup")
        .arg("--disable-autoexec")
        .arg(blend_path)
        .args(["--python-exit-code", "1"])
        .arg("--python-expr")
        .arg(&py)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Failed to launch Blender: {e}"))?;

    if !output.status.success() || !out_glb.metadata().is_ok_and(|m| m.len() > 0) {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail = stderr
            .lines()
            .rev()
            .take(4)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" ");
        return Err(format!(
            "Blender export failed (exit {:?}): {}",
            output.status.code(),
            if tail.is_empty() {
                "no output".into()
            } else {
                tail
            }
        ));
    }
    Ok(())
}

fn find_blender() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("UNBLOCK_BLENDER") {
        let path = PathBuf::from(p);
        if path.is_file() {
            return Some(path);
        }
    }
    for candidate in [
        "/usr/bin/blender",
        "/usr/local/bin/blender",
        "/Applications/Blender.app/Contents/MacOS/Blender",
    ] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    if let Ok(paths) = std::env::var("PATH") {
        for dir in std::env::split_paths(&paths) {
            let p = dir.join("blender");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn find_chromium() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("UNBLOCK_CHROMIUM") {
        let path = PathBuf::from(p);
        if path.is_file() {
            return Some(path);
        }
    }
    for candidate in [
        "/usr/bin/chromium",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium-browser",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let pw = Path::new(&home).join(".cache/ms-playwright");
        if let Ok(entries) = std::fs::read_dir(&pw) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with("chromium-") {
                    for sub in ["chrome-linux/chrome", "chrome-linux64/chrome"] {
                        let p = entry.path().join(sub);
                        if p.is_file() {
                            return Some(p);
                        }
                    }
                }
            }
        }
    }
    None
}

struct CdpBrowser {
    child: Child,
    ws: WsClient,
    user_data_dir: PathBuf,
    next_id: u64,
    pending_events: Vec<Value>,
}

impl CdpBrowser {
    fn launch() -> Result<Self, String> {
        let bin = find_chromium().ok_or_else(|| {
            "Chromium or Chrome was not found. Install chromium or set UNBLOCK_CHROMIUM.".to_owned()
        })?;
        let stamp = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        sweep_profiles(&std::env::temp_dir());
        let user_data_dir =
            std::env::temp_dir().join(format!("{PROFILE_PREFIX}{}-{stamp}", std::process::id()));
        std::fs::create_dir_all(&user_data_dir).map_err(|e| e.to_string())?;

        let mut command = Command::new(&bin);
        command
            .args([
                "--headless=new",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-sync",
                "--disable-extensions",
                "--mute-audio",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                "--use-gl=angle",
                "--use-angle=swiftshader-webgl",
                "--enable-unsafe-swiftshader",
                "--remote-debugging-port=0",
            ])
            .arg(format!("--user-data-dir={}", user_data_dir.display()))
            .arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        keep_only_stdio(&mut command);
        let mut child = command
            .spawn()
            .map_err(|e| format!("Failed to spawn Chromium: {e}"))?;

        let stderr = child.stderr.take().ok_or("Missing Chromium stderr")?;
        let (ws_tx, ws_rx) = mpsc::channel::<Result<String, String>>();
        std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                if let Some(idx) = line.find("DevTools listening on ") {
                    let url = line[idx + "DevTools listening on ".len()..]
                        .trim()
                        .to_owned();
                    let _ = ws_tx.send(Ok(url));
                    return;
                }
            }
            let _ = ws_tx.send(Err("Chromium exited before opening DevTools socket.".into()));
        });

        let connected = ws_rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| "Timed out waiting for headless Chromium.".to_owned())
            .flatten()
            .and_then(|ws_url| WsClient::connect(&ws_url));
        match connected {
            Ok(ws) => Ok(Self {
                child,
                ws,
                user_data_dir,
                next_id: 1,
                pending_events: Vec::new(),
            }),
            Err(err) => {
                stop(&mut child, &user_data_dir);
                Err(err)
            }
        }
    }

    fn write(
        &mut self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<u64, String> {
        let id = self.next_id;
        self.next_id += 1;
        let mut msg = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        if let Some(sid) = session_id {
            msg["sessionId"] = Value::String(sid.to_owned());
        }
        self.ws.send_text(&msg.to_string())?;
        Ok(id)
    }
}

impl Cdp for CdpBrowser {
    fn send(&mut self, session_id: Option<&str>, method: &str, params: Value) {
        let _ = self.write(session_id, method, params);
    }

    fn call(
        &mut self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let id = self.write(session_id, method, params)?;
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            if let Some(text) = self.ws.read_text(Duration::from_millis(50))?
                && let Ok(val) = serde_json::from_str::<Value>(&text)
            {
                if val.get("id").and_then(Value::as_u64) == Some(id) {
                    if let Some(err) = val.get("error") {
                        let msg = err
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("CDP error");
                        return Err(format!("{method}: {msg}"));
                    }
                    return Ok(val.get("result").cloned().unwrap_or(Value::Null));
                }
                self.pending_events.push(val);
            }
        }
        Err(format!("Timed out waiting for {method}"))
    }

    fn poll_event(&mut self) -> Option<Value> {
        if !self.pending_events.is_empty() {
            return Some(self.pending_events.remove(0));
        }
        match self.ws.read_text(Duration::from_millis(2)) {
            Ok(Some(text)) => serde_json::from_str(&text).ok(),
            _ => None,
        }
    }

    fn shutdown(&mut self) {
        let _ = self.write(None, "Browser.close", json!({}));
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline && matches!(self.child.try_wait(), Ok(None)) {
            std::thread::sleep(Duration::from_millis(20));
        }
        stop(&mut self.child, &self.user_data_dir);
    }
}

/// Where marking descriptors one by one stops when the open-file limit is unknown or huge.
const DESCRIPTORS_MARKED_MOST: libc::c_long = 65_536;

fn keep_only_stdio(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    // SAFETY: the hook runs between fork and exec and only makes async-signal-safe system calls.
    unsafe {
        command.pre_exec(|| {
            #[cfg(target_os = "linux")]
            if libc::syscall(
                libc::SYS_close_range,
                3 as libc::c_uint,
                libc::c_uint::MAX,
                libc::CLOSE_RANGE_CLOEXEC,
            ) == 0
            {
                return Ok(());
            }
            let limit = libc::sysconf(libc::_SC_OPEN_MAX);
            let end = if limit < 0 {
                DESCRIPTORS_MARKED_MOST
            } else {
                limit.min(DESCRIPTORS_MARKED_MOST)
            };
            for fd in 3..end as libc::c_int {
                libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
            }
            Ok(())
        });
    }
}

const PROFILE_PREFIX: &str = "unblock-web-surface-";

/// Removes the Chromium profiles in `folder` whose app process no longer runs, such as one killed before it could clean up.
fn sweep_profiles(folder: &Path) {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name
            .to_str()
            .and_then(|name| name.strip_prefix(PROFILE_PREFIX))
            .and_then(|rest| rest.split('-').next())
            .and_then(|pid| pid.parse::<libc::pid_t>().ok())
        else {
            continue;
        };
        let gone = unsafe { libc::kill(pid, 0) } != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        if gone {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn stop(child: &mut Child, user_data_dir: &Path) {
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(user_data_dir);
}

struct WsClient {
    stream: TcpStream,
    buf: Vec<u8>,
}

impl WsClient {
    fn connect(ws_url: &str) -> Result<Self, String> {
        let rest = ws_url
            .strip_prefix("ws://")
            .ok_or_else(|| format!("Unexpected DevTools URL: {ws_url}"))?;
        let (host_port, path) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, "/"),
        };
        let mut stream = TcpStream::connect(host_port)
            .map_err(|e| format!("Failed to connect to CDP at {host_port}: {e}"))?;
        stream.set_nodelay(true).ok();
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: {host_port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        stream
            .write_all(req.as_bytes())
            .map_err(|e| format!("CDP handshake write failed: {e}"))?;
        let mut resp = Vec::new();
        let mut tmp = [0u8; 1024];
        loop {
            let n = stream
                .read(&mut tmp)
                .map_err(|e| format!("CDP handshake read failed: {e}"))?;
            if n == 0 {
                return Err("CDP closed during WebSocket upgrade".into());
            }
            resp.extend_from_slice(&tmp[..n]);
            if let Some(pos) = resp.windows(4).position(|w| w == b"\r\n\r\n") {
                let header = String::from_utf8_lossy(&resp[..pos]);
                if !header.contains(" 101 ") {
                    return Err(format!("CDP WebSocket upgrade rejected: {header}"));
                }
                let leftover = resp[pos + 4..].to_vec();
                return Ok(Self {
                    stream,
                    buf: leftover,
                });
            }
        }
    }

    fn send_text(&mut self, text: &str) -> Result<(), String> {
        let payload = text.as_bytes();
        let mut frame = Vec::with_capacity(payload.len() + 14);
        frame.push(0x81); // FIN + text opcode
        let len = payload.len();
        if len < 126 {
            frame.push(0x80 | (len as u8));
        } else if len <= u16::MAX as usize {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }
        let mask = [0x55, 0xAA, 0x33, 0xCC];
        frame.extend_from_slice(&mask);
        for (i, &b) in payload.iter().enumerate() {
            frame.push(b ^ mask[i & 3]);
        }
        self.stream
            .write_all(&frame)
            .map_err(|e| format!("CDP write error: {e}"))
    }

    fn read_text(&mut self, timeout: Duration) -> Result<Option<String>, String> {
        self.stream.set_read_timeout(Some(timeout)).ok();
        let mut message = Vec::new();
        loop {
            if let Some((fin, opcode, payload)) = self.try_parse_frame() {
                match opcode {
                    0x1 | 0x0 => {
                        message.extend_from_slice(&payload);
                        if fin {
                            return Ok(Some(String::from_utf8_lossy(&message).into_owned()));
                        }
                        continue;
                    }
                    0x8 => return Err("CDP WebSocket closed".into()),
                    0x9 => {
                        // Ping -> Pong
                        let _ = self.send_pong(&payload);
                        continue;
                    }
                    _ => continue,
                }
            }
            let mut chunk = [0u8; 65536];
            match self.stream.read(&mut chunk) {
                Ok(0) => return Err("CDP connection closed".into()),
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                Err(e)
                    if e.kind() == std::io::ErrorKind::WouldBlock
                        || e.kind() == std::io::ErrorKind::TimedOut =>
                {
                    if message.is_empty() {
                        return Ok(None);
                    }
                }
                Err(e) => return Err(format!("CDP read error: {e}")),
            }
        }
    }

    fn send_pong(&mut self, payload: &[u8]) -> Result<(), String> {
        let mut frame = Vec::with_capacity(payload.len() + 6);
        frame.push(0x8A);
        frame.push(0x80 | (payload.len().min(125) as u8));
        let mask = [0x11, 0x22, 0x33, 0x44];
        frame.extend_from_slice(&mask);
        for (i, &b) in payload.iter().take(125).enumerate() {
            frame.push(b ^ mask[i & 3]);
        }
        self.stream.write_all(&frame).map_err(|e| e.to_string())
    }

    fn try_parse_frame(&mut self) -> Option<(bool, u8, Vec<u8>)> {
        if self.buf.len() < 2 {
            return None;
        }
        let b0 = self.buf[0];
        let b1 = self.buf[1];
        let fin = (b0 & 0x80) != 0;
        let opcode = b0 & 0x0F;
        let masked = (b1 & 0x80) != 0;
        let mut idx = 2usize;
        let payload_len = match b1 & 0x7F {
            126 => {
                if self.buf.len() < idx + 2 {
                    return None;
                }
                let n = u16::from_be_bytes([self.buf[idx], self.buf[idx + 1]]) as usize;
                idx += 2;
                n
            }
            127 => {
                if self.buf.len() < idx + 8 {
                    return None;
                }
                let n = u64::from_be_bytes([
                    self.buf[idx],
                    self.buf[idx + 1],
                    self.buf[idx + 2],
                    self.buf[idx + 3],
                    self.buf[idx + 4],
                    self.buf[idx + 5],
                    self.buf[idx + 6],
                    self.buf[idx + 7],
                ]) as usize;
                idx += 8;
                n
            }
            n => n as usize,
        };
        let mask = if masked {
            if self.buf.len() < idx + 4 {
                return None;
            }
            let m = [
                self.buf[idx],
                self.buf[idx + 1],
                self.buf[idx + 2],
                self.buf[idx + 3],
            ];
            idx += 4;
            Some(m)
        } else {
            None
        };
        if self.buf.len() < idx + payload_len {
            return None;
        }
        let mut payload = self.buf[idx..idx + payload_len].to_vec();
        if let Some(m) = mask {
            for (i, b) in payload.iter_mut().enumerate() {
                *b ^= m[i & 3];
            }
        }
        self.buf.drain(..idx + payload_len);
        Some((fin, opcode, payload))
    }
}

#[cfg(test)]
pub(crate) mod fake {
    use super::*;
    use std::{collections::VecDeque, rc::Rc};

    pub(crate) type Calls = Rc<RefCell<Vec<(String, Value)>>>;
    pub(crate) type Events = Rc<RefCell<VecDeque<Value>>>;
    pub(crate) type NavigateErrors = Rc<RefCell<HashMap<String, String>>>;
    pub(crate) type Titles = Rc<RefCell<HashMap<String, String>>>;

    pub(crate) struct Controller {
        pub(crate) calls: Calls,
        pub(crate) navigate_errors: NavigateErrors,
        pub(crate) titles: Titles,
    }

    pub(crate) struct Browser {
        calls: Calls,
        events: Events,
        navigate_errors: NavigateErrors,
        titles: Titles,
        last_url: Option<String>,
        made: u32,
    }

    impl Browser {
        pub(super) fn launcher(
            calls: &Calls,
            events: &Events,
        ) -> Box<dyn FnMut() -> Result<Self, String>> {
            Self::launcher_with(
                calls,
                events,
                &NavigateErrors::default(),
                &Titles::default(),
            )
        }

        pub(super) fn launcher_with(
            calls: &Calls,
            events: &Events,
            navigate_errors: &NavigateErrors,
            titles: &Titles,
        ) -> Box<dyn FnMut() -> Result<Self, String>> {
            let (calls, events, navigate_errors, titles) = (
                calls.clone(),
                events.clone(),
                navigate_errors.clone(),
                titles.clone(),
            );
            Box::new(move || {
                calls.borrow_mut().push(("launch".into(), Value::Null));
                Ok(Self {
                    calls: calls.clone(),
                    events: events.clone(),
                    navigate_errors: navigate_errors.clone(),
                    titles: titles.clone(),
                    last_url: None,
                    made: 0,
                })
            })
        }
    }

    fn one_pixel_png() -> String {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, 1, 1);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&[24, 24, 24, 255]).unwrap();
        writer.finish().unwrap();
        STANDARD.encode(bytes)
    }

    impl Cdp for Browser {
        fn call(
            &mut self,
            session_id: Option<&str>,
            method: &str,
            params: Value,
        ) -> Result<Value, String> {
            self.calls
                .borrow_mut()
                .push((method.to_owned(), params.clone()));
            self.made += 1;
            Ok(match method {
                "Target.createBrowserContext" => json!({ "browserContextId": "offline" }),
                "Target.createTarget" => json!({ "targetId": format!("target-{}", self.made) }),
                "Target.attachToTarget" => json!({ "sessionId": format!("session-{}", self.made) }),
                "Page.getFrameTree" => json!({ "frameTree": { "frame": { "id": "frame" } } }),
                "Page.navigate" => {
                    let url = params
                        .get("url")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    self.last_url = Some(url.clone());
                    if let Some(error) = self.navigate_errors.borrow().get(&url).cloned() {
                        json!({ "frameId": "frame", "errorText": error })
                    } else {
                        self.events.borrow_mut().push_back(json!({
                            "method": "Page.loadEventFired",
                            "sessionId": session_id,
                            "params": {},
                        }));
                        json!({ "frameId": "frame" })
                    }
                }
                "Runtime.evaluate" => {
                    let url = self.last_url.clone().unwrap_or_default();
                    let title = self
                        .titles
                        .borrow()
                        .get(&url)
                        .cloned()
                        .unwrap_or_else(|| "Loaded Page".into());
                    json!({ "result": { "value": { "title": title, "url": url } } })
                }
                "Page.captureScreenshot" => json!({ "data": one_pixel_png() }),
                _ => json!({}),
            })
        }

        fn send(&mut self, _session_id: Option<&str>, method: &str, params: Value) {
            self.calls.borrow_mut().push((method.to_owned(), params));
        }

        fn poll_event(&mut self) -> Option<Value> {
            self.events.borrow_mut().pop_front()
        }

        fn shutdown(&mut self) {
            self.calls
                .borrow_mut()
                .push(("shutdown".into(), Value::Null));
        }
    }

    pub(crate) fn install() -> Calls {
        install_controller().calls
    }

    pub(crate) fn install_controller() -> Controller {
        let calls = Calls::default();
        let events = Events::default();
        let navigate_errors = NavigateErrors::default();
        let titles = Titles::default();
        STORE.with(|store| {
            store.surfaces.borrow_mut().clear();
            let worker = Worker::new(
                Browser::launcher_with(&calls, &events, &navigate_errors, &titles),
                store.changes.clone(),
            );
            store.link.replace(Some(Link::inline(worker)));
        });
        Controller {
            calls,
            navigate_errors,
            titles,
        }
    }

    pub(crate) fn shown() -> usize {
        STORE.with(|store| store.surfaces.borrow().len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaving_a_space_disconnects_the_browser_without_waiting_for_it_to_exit() {
        let (send, commands) = mpsc::channel();
        let (closed, disconnected) = mpsc::channel();
        let (release, released) = mpsc::channel();
        let (done, finished) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            assert!(commands.recv().is_err());
            closed.send(()).unwrap();
            if released.recv_timeout(Duration::from_secs(2)).is_ok() {
                done.send(()).unwrap();
            }
        });
        STORE.with(|store| {
            store.link.replace(Some(Link {
                send: Box::new(move |cmd| send.send(cmd).unwrap()),
                thread: Some(thread),
            }));
        });
        leave_space();
        disconnected.recv_timeout(Duration::from_secs(2)).unwrap();
        release
            .send(())
            .expect("space switch waited for browser exit");
        shutdown();
        finished.try_recv().expect("quit left the browser running");
    }

    fn html(id: &str, html: &str) -> SurfaceSpec {
        SurfaceSpec {
            id: id.into(),
            kind: SurfaceKind::Html,
            title: "Preview".into(),
            html: Some(html.into()),
            src: None,
            cwd: None,
            width: 320,
            height: 240,
            open: true,
            chromeless: false,
            revision: 0,
        }
    }

    fn browser_spec(id: &str, url: &str, revision: u64) -> SurfaceSpec {
        SurfaceSpec {
            id: id.into(),
            kind: SurfaceKind::Browser,
            title: "Browser".into(),
            html: None,
            src: Some(url.into()),
            cwd: None,
            width: 480,
            height: 360,
            open: true,
            chromeless: false,
            revision,
        }
    }

    fn png_base64(rgba: [u8; 4]) -> String {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, 1, 1);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&rgba).unwrap();
        writer.finish().unwrap();
        STANDARD.encode(bytes)
    }

    #[test]
    fn a_spawned_browser_inherits_no_descriptor_beyond_stdio() {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
        let file = std::fs::File::open("Cargo.toml").unwrap();
        // SAFETY: dup returns a new descriptor this test owns; unlike try_clone it is inheritable.
        let inheritable = unsafe { OwnedFd::from_raw_fd(libc::dup(file.as_raw_fd())) };
        let mut command = Command::new("/bin/sh");
        command
            .arg("-c")
            .arg(format!("test ! -e /dev/fd/{}", inheritable.as_raw_fd()));
        keep_only_stdio(&mut command);
        assert!(command.status().unwrap().success());
    }

    #[test]
    fn a_repeated_frame_is_not_drawn_again() {
        let events = fake::Events::default();
        let mut worker = Worker::new(
            fake::Browser::launcher(&fake::Calls::default(), &events),
            Changes::default(),
        );
        let snapshot = Arc::<Mutex<SurfaceSnapshot>>::default();
        worker.handle(WorkerCmd::Open {
            spec: html("a", "<p>a</p>"),
            snapshot: snapshot.clone(),
        });
        let session = worker.tabs["a"].session_id.clone();
        let mut draw = |rgba| {
            events.borrow_mut().push_back(json!({
                "method": "Page.screencastFrame",
                "sessionId": session,
                "params": { "data": png_base64(rgba), "sessionId": 1 },
            }));
            worker.drain_frames();
            snapshot.lock().unwrap().pixels.signature()
        };
        let red = draw([255, 0, 0, 255]);
        assert_eq!(draw([255, 0, 0, 255]), red);
        assert_ne!(draw([0, 255, 0, 255]), red);
    }

    #[test]
    fn browser_surface_reports_load_title_errors_and_resizes_in_place() {
        let calls = fake::Calls::default();
        let events = fake::Events::default();
        let errors = fake::NavigateErrors::default();
        let titles = fake::Titles::default();
        errors.borrow_mut().insert(
            "http://127.0.0.1:9999/".into(),
            "net::ERR_CONNECTION_REFUSED".into(),
        );
        titles
            .borrow_mut()
            .insert("http://127.0.0.1:4000/".into(), "Local Demo".into());

        let mut worker = Worker::new(
            fake::Browser::launcher_with(&calls, &events, &errors, &titles),
            Changes::default(),
        );
        let snapshot = Arc::<Mutex<SurfaceSnapshot>>::default();

        worker.handle(WorkerCmd::Open {
            spec: browser_spec("b1", "http://127.0.0.1:9999/", 1),
            snapshot: snapshot.clone(),
        });
        {
            let snap = snapshot.lock().unwrap();
            assert!(
                matches!(snap.status, SurfaceStatus::Error(ref msg) if msg.contains("Connection refused"))
            );
            assert_eq!(snap.report.status, "error");
            assert_eq!(snap.report.revision, 1);
        }

        worker.handle(WorkerCmd::Open {
            spec: browser_spec("b1", "http://127.0.0.1:4000/", 2),
            snapshot: snapshot.clone(),
        });
        let session = worker.tabs["b1"].session_id.clone();
        events.borrow_mut().push_back(json!({
            "method": "Page.loadEventFired",
            "sessionId": session,
            "params": {},
        }));
        worker.drain_frames();
        {
            let snap = snapshot.lock().unwrap();
            assert!(matches!(snap.status, SurfaceStatus::Ready));
            assert!(snap.has_frame);
            assert_eq!(snap.report.status, "ready");
            assert_eq!(snap.report.title.as_deref(), Some("Local Demo"));
            assert_eq!(snap.report.url.as_deref(), Some("http://127.0.0.1:4000/"));
            assert_eq!(snap.report.revision, 2);
        }

        let targets_before = calls
            .borrow()
            .iter()
            .filter(|(m, _)| m == "Target.createTarget")
            .count();
        worker.handle(WorkerCmd::Resize {
            id: "b1".into(),
            width: 640,
            height: 480,
        });
        let targets_after = calls
            .borrow()
            .iter()
            .filter(|(m, _)| m == "Target.createTarget")
            .count();
        assert_eq!(
            targets_before, targets_after,
            "resize must not recreate target"
        );
        assert!(calls.borrow().iter().any(|(m, p)| {
            m == "Emulation.setDeviceMetricsOverride" && p["width"] == 640 && p["height"] == 480
        }));
    }

    #[test]
    #[ignore = "launches headless Chromium"]
    fn inline_html_cannot_reach_loopback_or_the_network() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut worker = Worker::new(Box::new(CdpBrowser::launch), Changes::default());
        let snapshot = Arc::<Mutex<SurfaceSnapshot>>::default();
        worker.handle(WorkerCmd::Open {
            spec: html("offline", "<p>offline</p>"),
            snapshot: snapshot.clone(),
        });
        let status = snapshot.lock().unwrap().status.clone();
        assert!(matches!(status, SurfaceStatus::Ready), "{status:?}");
        let session = worker.tabs["offline"].session_id.clone();
        let mut fetch = |url: String| {
            let reached = worker
                .browser
                .as_mut()
                .unwrap()
                .call(
                    Some(&session),
                    "Runtime.evaluate",
                    json!({
                        "expression": format!("fetch({url:?}, {{ mode: 'no-cors' }}).then(() => 'reached', () => 'refused')"),
                        "awaitPromise": true,
                        "returnByValue": true,
                    }),
                )
                .unwrap();
            reached["result"]["value"].as_str().map(str::to_owned)
        };
        let loopback = fetch(format!("http://127.0.0.1:{port}/"));
        let named = fetch(format!("http://localhost:{port}/"));
        let outside = fetch("https://example.com/".into());
        let connected = listener.accept().is_ok();

        let browser = worker.browser.as_mut().unwrap();
        let online = browser
            .call(None, "Target.createTarget", json!({ "url": "about:blank" }))
            .unwrap();
        let attached = browser
            .call(
                None,
                "Target.attachToTarget",
                json!({ "targetId": online["targetId"], "flatten": true }),
            )
            .unwrap();
        browser
            .call(
                attached["sessionId"].as_str(),
                "Runtime.evaluate",
                json!({
                    "expression": format!("fetch('http://127.0.0.1:{port}/', {{ mode: 'no-cors', signal: AbortSignal.timeout(1000) }}).catch(() => 0)"),
                    "awaitPromise": true,
                }),
            )
            .unwrap();
        let listener_works = listener.accept().is_ok();

        let profile = browser.user_data_dir.clone();
        worker.handle(WorkerCmd::Close {
            id: "offline".into(),
        });
        assert!(worker.browser.is_none(), "the last tab stops Chromium");
        assert!(!profile.exists(), "Chromium left its profile behind");
        assert_eq!(loopback.as_deref(), Some("refused"));
        assert_eq!(named.as_deref(), Some("refused"));
        assert_eq!(outside.as_deref(), Some("refused"));
        assert!(!connected, "the page reached a loopback listener");
        assert!(
            listener_works,
            "a page with the network reaches the listener"
        );
    }
}

#[cfg(test)]
mod profiles {
    use super::*;

    #[test]
    fn a_launch_removes_only_the_profiles_of_processes_that_are_gone() {
        let folder = crate::scratch_path("web-surface-profiles");
        let mut finished = Command::new("true").spawn().unwrap();
        let gone = finished.id();
        finished.wait().unwrap();
        let left = folder.join(format!("{PROFILE_PREFIX}{gone}-1"));
        let live = folder.join(format!("{PROFILE_PREFIX}{}-1", std::process::id()));
        let other = folder.join("unrelated");
        for each in [&left, &live, &other] {
            std::fs::create_dir_all(each).unwrap();
        }

        sweep_profiles(&folder);

        assert!(!left.exists());
        assert!(live.exists());
        assert!(other.exists());
        std::fs::remove_dir_all(folder).unwrap();
    }
}
