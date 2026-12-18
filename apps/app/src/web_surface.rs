use crate::{icons, images, window::Window};
use base64::{Engine, engine::general_purpose::STANDARD};
use rune::{Color, Cursor, Drag, El, Phase, Pixels, TextStyle, WheelEvent, col, el, row, text};
use rune_psychoscript::HostNode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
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

static REVISION: AtomicU64 = AtomicU64::new(0);
static WAKER: LazyLock<Mutex<Option<rune::Waker>>> = LazyLock::new(|| Mutex::new(None));

pub fn set_waker(waker: rune::Waker) {
    if let Ok(mut guard) = WAKER.lock() {
        *guard = Some(waker);
    }
}

pub fn revision() -> u64 {
    REVISION.load(Ordering::Acquire)
}

fn wake() {
    REVISION.fetch_add(1, Ordering::AcqRel);
    if let Ok(guard) = WAKER.lock()
        && let Some(waker) = guard.as_ref()
    {
        waker();
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SurfaceKind {
    Html,
    McpApp,
    Model3d,
    Blender,
}

impl SurfaceKind {
    fn parse(raw: &str) -> Self {
        match raw.to_ascii_lowercase().as_str() {
            "mcp-app" | "mcp_app" | "mcp" => Self::McpApp,
            "3d" | "model3d" | "glb" | "gltf" | "stl" | "obj" => Self::Model3d,
            "blender" | "blend" => Self::Blender,
            _ => Self::Html,
        }
    }

    fn badge(&self) -> &'static str {
        match self {
            Self::Html => "HTML",
            Self::McpApp => "MCP App",
            Self::Model3d => "3D",
            Self::Blender => "Blender",
        }
    }

    fn icon(&self) -> &'static str {
        match self {
            Self::Html | Self::McpApp => "globe",
            Self::Model3d | Self::Blender => "grid",
        }
    }

    fn captures_wheel_inline(&self) -> bool {
        matches!(self, Self::Model3d | Self::Blender)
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
}

impl SurfaceSpec {
    fn content_hash(&self) -> u64 {
        let mut h = DefaultHasher::new();
        std::mem::discriminant(&self.kind).hash(&mut h);
        self.html.hash(&mut h);
        self.src.hash(&mut h);
        self.cwd.hash(&mut h);
        self.width.hash(&mut h);
        self.height.hash(&mut h);
        h.finish()
    }
}

#[derive(Clone, Debug)]
enum SurfaceStatus {
    Loading(String),
    Ready,
    Error(String),
}

struct SurfaceSnapshot {
    pixels: Pixels,
    has_frame: bool,
    status: SurfaceStatus,
    content_hash: u64,
    reload_nonce: u64,
}

impl Default for SurfaceSnapshot {
    fn default() -> Self {
        Self {
            pixels: Pixels::new(),
            has_frame: false,
            status: SurfaceStatus::Loading("Starting preview…".into()),
            content_hash: 0,
            reload_nonce: 0,
        }
    }
}

enum WorkerCmd {
    Ensure {
        spec: SurfaceSpec,
        snapshot: Arc<Mutex<SurfaceSnapshot>>,
        force_reload: bool,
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
}

struct Store {
    surfaces: Mutex<HashMap<String, Arc<Mutex<SurfaceSnapshot>>>>,
    tx: Mutex<Option<mpsc::Sender<WorkerCmd>>>,
}

static STORE: LazyLock<Store> = LazyLock::new(|| Store {
    surfaces: Mutex::new(HashMap::new()),
    tx: Mutex::new(None),
});

impl Store {
    fn ensure_worker(&self) -> mpsc::Sender<WorkerCmd> {
        let mut guard = self.tx.lock().unwrap();
        if let Some(tx) = guard.as_ref() {
            return tx.clone();
        }
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("unblock-web-surface".into())
            .spawn(move || worker_loop(rx))
            .expect("spawn web surface worker");
        *guard = Some(tx.clone());
        tx
    }

    fn ensure(&self, spec: SurfaceSpec, force_reload: bool) -> Arc<Mutex<SurfaceSnapshot>> {
        let hash = spec.content_hash();
        let snapshot = {
            let mut map = self.surfaces.lock().unwrap();
            map.entry(spec.id.clone())
                .or_insert_with(|| Arc::new(Mutex::new(SurfaceSnapshot::default())))
                .clone()
        };
        let needs_load = {
            let mut snap = snapshot.lock().unwrap();
            if force_reload || snap.content_hash != hash {
                snap.content_hash = hash;
                if force_reload {
                    snap.reload_nonce = snap.reload_nonce.wrapping_add(1);
                }
                snap.status = SurfaceStatus::Loading(match spec.kind {
                    SurfaceKind::Blender => "Exporting Blender scene…".into(),
                    SurfaceKind::Model3d => "Loading 3D model…".into(),
                    _ => "Rendering preview…".into(),
                });
                true
            } else {
                false
            }
        };
        if needs_load {
            let tx = self.ensure_worker();
            let _ = tx.send(WorkerCmd::Ensure {
                spec,
                snapshot: snapshot.clone(),
                force_reload,
            });
        }
        snapshot
    }

    fn send(&self, cmd: WorkerCmd) {
        if let Ok(guard) = self.tx.lock()
            && let Some(tx) = guard.as_ref()
        {
            let _ = tx.send(cmd);
        }
    }
}

pub fn render_surface_card(
    spec: SurfaceSpec,
    palette: &HashMap<String, Color>,
    expanded: bool,
) -> El {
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

    let snapshot_arc = STORE.ensure(spec.clone(), false);
    let (pixels, has_frame, status) = {
        let snap = snapshot_arc.lock().unwrap();
        (snap.pixels.clone(), snap.has_frame, snap.status.clone())
    };

    let w = spec.width as f32;
    let h = spec.height as f32;

    let badge = row()
        .h(18.0)
        .px(6.0)
        .center()
        .radius(4.0)
        .fill(surface_2)
        .child(
            text(spec.kind.badge())
                .font(TextStyle::new(10.5, 500.0).mono().lh(12.0))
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

    // Reload button
    let reload_spec = spec.clone();
    let reload_btn = small_action(
        format!("ws-reload-{}-{}", spec.id, expanded),
        "Reload",
        "reload",
        text_weak,
        surface_hover,
    )
    .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
        STORE.ensure(reload_spec.clone(), true);
        wake();
        tx.instant();
    });
    header = header.child(reload_btn);

    // Open external file / URL button when `src` is present
    if let Some(src) = &spec.src {
        if src.starts_with("http://") || src.starts_with("https://") {
            let url = src.clone();
            header = header.child(
                small_action(
                    format!("ws-open-{}-{}", spec.id, expanded),
                    "Open",
                    "open-file",
                    text_weak,
                    surface_hover,
                )
                .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                    let _ = tx.open_url(&url);
                }),
            );
        } else if let Some(path) = images::resolve_local_path(src, spec.cwd.as_deref())
            && path.exists()
        {
            header = header.child(
                small_action(
                    format!("ws-open-{}-{}", spec.id, expanded),
                    "Open",
                    "open-file",
                    text_weak,
                    surface_hover,
                )
                .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                    let _ = tx.open_path(&path);
                }),
            );
        }
    }

    // Expand / Close button
    if expanded {
        header = header.child(
            small_action(
                format!("ws-close-{}", spec.id),
                "Close",
                "close",
                text_weak,
                surface_hover,
            )
            .on_press(|window: &mut Window, tx: &mut rune::Tx| {
                window.close_expanded_surface(tx);
            }),
        );
    } else {
        let expand_spec = spec.clone();
        header = header.child(
            small_action(
                format!("ws-expand-{}", spec.id),
                "Expand",
                "expand",
                text_weak,
                surface_hover,
            )
            .on_press(move |window: &mut Window, tx: &mut rune::Tx| {
                window.open_expanded_surface(expand_spec.clone(), tx);
            }),
        );
    }

    let body = match status {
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
                    .font(TextStyle::new(12.0, 400.0).lh(18.0))
                    .color(text_weak)
                    .wrap(),
            ),
        _ if !has_frame => {
            let msg = match status {
                SurfaceStatus::Loading(m) => m,
                _ => "Rendering preview…".into(),
            };
            col().w(w).h(h).center().gap(8.0).fill(bg_weak).child(
                text(msg)
                    .font(TextStyle::new(12.0, 400.0).mono().lh(16.0))
                    .color(text_weaker),
            )
        }
        _ => {
            let id_drag = spec.id.clone();
            let id_wheel = spec.id.clone();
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
                    STORE.send(WorkerCmd::Pointer {
                        id: id_drag.clone(),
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
                    });
                    tx.live_only();
                });
            if capture_wheel {
                canvas = canvas.on_wheel(
                    move |_: &mut Window, event: WheelEvent, tx: &mut rune::Tx| {
                        STORE.send(WorkerCmd::Wheel {
                            id: id_wheel.clone(),
                            x: f64::from(event.x.clamp(0.0, w)),
                            y: f64::from(event.y.clamp(0.0, h)),
                            dx: f64::from(-event.dx),
                            dy: f64::from(-event.dy),
                        });
                        tx.live_only();
                        true
                    },
                );
            }
            canvas
        }
    };

    col()
        .key(format!("ws-card-{}-{}", spec.id, expanded))
        .w(w)
        .fill(bg_weak)
        .radius(10.0)
        .border(0.5, border_base)
        .clip_rounded(10.0)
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
) -> El {
    let mut r = row()
        .key(key)
        .role("button")
        .label(label_text)
        .focusable(true)
        .h(22.0)
        .px(7.0)
        .gap(5.0)
        .center_y()
        .radius(6.0)
        .cursor(Cursor::Pointer)
        .hover_fill(hover_fill);
    if let Some(glyph) = icons::render(icon_name, 12.0, color) {
        r = r.child(glyph);
    }
    r.child(
        text(label_text)
            .font(TextStyle::new(11.5, 500.0).lh(14.0))
            .color(color),
    )
}

pub fn node(palette_map: crate::theme::Colors) -> HostNode {
    HostNode::new("webSurface", move |args| {
        let id = args
            .string("id")
            .filter(|s| !s.is_empty())
            .ok_or("Missing webSurface id")?
            .to_owned();
        let kind = SurfaceKind::parse(args.string("kind").unwrap_or("html"));
        let title = args
            .string("title")
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| kind.badge().to_owned());
        let html = args.string("html").map(str::to_owned);
        let src = args.string("src").map(str::to_owned);
        let cwd = args.string("cwd").map(str::to_owned);
        let width = args
            .number("width")
            .map(|n| n.clamp(240.0, 1400.0) as u32)
            .unwrap_or(720);
        let default_h = match kind {
            SurfaceKind::Model3d | SurfaceKind::Blender => 360.0,
            _ => 320.0,
        };
        let height = args
            .number("height")
            .map(|n| n.clamp(100.0, 1200.0) as u32)
            .unwrap_or(default_h as u32);
        let spec = SurfaceSpec {
            id,
            kind,
            title,
            html,
            src,
            cwd,
            width,
            height,
        };
        Ok(render_surface_card(spec, &palette_map.borrow(), false))
    })
    .props(|p| {
        matches!(
            p,
            "id" | "kind" | "title" | "html" | "src" | "cwd" | "width" | "height"
        )
    })
}

pub fn render_expanded_modal(
    spec: &SurfaceSpec,
    palette_map: &HashMap<String, Color>,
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

// ============================================================================
// Headless Chromium CDP Worker + Pure-Rust RFC 6455 WebSocket Client
// ============================================================================

struct TabHandle {
    session_id: String,
    target_id: String,
    snapshot: Arc<Mutex<SurfaceSnapshot>>,
    last_hash: u64,
    last_reload: u64,
}

fn worker_loop(rx: mpsc::Receiver<WorkerCmd>) {
    let mut browser: Option<CdpBrowser> = None;
    let mut tabs: HashMap<String, TabHandle> = HashMap::new();
    let mut sessions_to_id: HashMap<String, String> = HashMap::new();

    loop {
        // Wait for first command if idle, otherwise poll briefly so CDP screencast frames drain smoothly
        let cmd = if tabs.is_empty() {
            match rx.recv() {
                Ok(c) => Some(c),
                Err(_) => break,
            }
        } else {
            match rx.recv_timeout(Duration::from_millis(16)) {
                Ok(c) => Some(c),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        };

        if let Some(first) = cmd {
            let mut batch = vec![first];
            while let Ok(more) = rx.try_recv() {
                batch.push(more);
            }
            for item in batch {
                match item {
                    WorkerCmd::Ensure {
                        spec,
                        snapshot,
                        force_reload,
                    } => {
                        if browser.is_none() {
                            match CdpBrowser::launch() {
                                Ok(b) => browser = Some(b),
                                Err(err) => {
                                    if let Ok(mut s) = snapshot.lock() {
                                        s.status = SurfaceStatus::Error(err);
                                    }
                                    wake();
                                    continue;
                                }
                            }
                        }
                        let Some(cdp) = browser.as_mut() else {
                            continue;
                        };
                        let reload_nonce = snapshot.lock().map(|s| s.reload_nonce).unwrap_or(0);
                        let hash = spec.content_hash();
                        if !force_reload
                            && let Some(existing) = tabs.get(&spec.id)
                            && existing.last_hash == hash
                            && existing.last_reload == reload_nonce
                        {
                            continue;
                        }
                        // Close previous tab if reloading / resizing
                        if let Some(old) = tabs.remove(&spec.id) {
                            sessions_to_id.remove(&old.session_id);
                            let _ = cdp.call(
                                None,
                                "Target.closeTarget",
                                json!({ "targetId": old.target_id }),
                            );
                        }
                        match open_tab(cdp, &spec, snapshot.clone()) {
                            Ok((target_id, session_id)) => {
                                sessions_to_id.insert(session_id.clone(), spec.id.clone());
                                tabs.insert(
                                    spec.id.clone(),
                                    TabHandle {
                                        session_id,
                                        target_id,
                                        snapshot,
                                        last_hash: hash,
                                        last_reload: reload_nonce,
                                    },
                                );
                            }
                            Err(err) => {
                                if let Ok(mut s) = snapshot.lock() {
                                    s.status = SurfaceStatus::Error(err);
                                }
                                wake();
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
                        if let (Some(cdp), Some(tab)) = (browser.as_mut(), tabs.get(&id)) {
                            let _ = cdp.send_only(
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
                        if let (Some(cdp), Some(tab)) = (browser.as_mut(), tabs.get(&id)) {
                            let _ = cdp.send_only(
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
                }
            }
        }

        // Drain incoming CDP screencast frames
        if let Some(cdp) = browser.as_mut() {
            while let Some(msg) = cdp.poll_event() {
                if msg.get("method").and_then(Value::as_str) == Some("Page.screencastFrame")
                    && let Some(session_id) = msg.get("sessionId").and_then(Value::as_str)
                    && let Some(params) = msg.get("params")
                    && let Some(data) = params.get("data").and_then(Value::as_str)
                {
                    if let Some(ack_id) = params.get("sessionId").and_then(Value::as_i64) {
                        let _ = cdp.send_only(
                            Some(session_id),
                            "Page.screencastFrameAck",
                            json!({ "sessionId": ack_id }),
                        );
                    }
                    if let Some(surface_id) = sessions_to_id.get(session_id)
                        && let Some(tab) = tabs.get(surface_id)
                    {
                        apply_png_base64(&tab.snapshot, data);
                    }
                }
            }
        }
    }

    if let Some(mut b) = browser {
        b.shutdown();
    }
}

fn open_tab(
    cdp: &mut CdpBrowser,
    spec: &SurfaceSpec,
    snapshot: Arc<Mutex<SurfaceSnapshot>>,
) -> Result<(String, String), String> {
    let created = cdp.call(None, "Target.createTarget", json!({ "url": "about:blank" }))?;
    let target_id = created
        .get("targetId")
        .and_then(Value::as_str)
        .ok_or("Chromium did not return targetId")?
        .to_owned();
    let attached = cdp.call(
        None,
        "Target.attachToTarget",
        json!({ "targetId": target_id, "flatten": true }),
    )?;
    let session_id = attached
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or("Chromium did not return sessionId")?
        .to_owned();

    cdp.call(Some(&session_id), "Page.enable", json!({}))?;
    cdp.call(Some(&session_id), "Runtime.enable", json!({}))?;
    cdp.call(
        Some(&session_id),
        "Emulation.setDeviceMetricsOverride",
        json!({
            "width": spec.width,
            "height": spec.height,
            "deviceScaleFactor": 2,
            "mobile": false,
        }),
    )?;

    let tree = cdp.call(Some(&session_id), "Page.getFrameTree", json!({}))?;
    let frame_id = tree
        .pointer("/frameTree/frame/id")
        .and_then(Value::as_str)
        .ok_or("Missing root frame id")?
        .to_owned();

    match spec.kind {
        SurfaceKind::Html | SurfaceKind::McpApp => {
            if let Some(raw_html) = &spec.html {
                let doc = wrap_html_with_theme(raw_html);
                cdp.call(
                    Some(&session_id),
                    "Page.setDocumentContent",
                    json!({ "frameId": frame_id, "html": doc }),
                )?;
            } else if let Some(src) = &spec.src {
                if src.starts_with("http://") || src.starts_with("https://") {
                    cdp.call(Some(&session_id), "Page.navigate", json!({ "url": src }))?;
                } else {
                    let path = images::resolve_local_path(src, spec.cwd.as_deref())
                        .ok_or_else(|| format!("Invalid preview path: {src}"))?;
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
                    let doc = wrap_html_with_theme(&contents);
                    cdp.call(
                        Some(&session_id),
                        "Page.setDocumentContent",
                        json!({ "frameId": frame_id, "html": doc }),
                    )?;
                }
            } else {
                return Err("No HTML content or source URL provided.".into());
            }
        }
        SurfaceKind::Model3d | SurfaceKind::Blender => {
            let src = spec
                .src
                .as_deref()
                .ok_or("Missing 3D or Blender file path")?;
            let path = images::resolve_local_path(src, spec.cwd.as_deref())
                .ok_or_else(|| format!("Invalid 3D path: {src}"))?;
            if !path.is_file() {
                return Err(format!("File not found: {}", path.display()));
            }
            let (model_path, ext, display_name) = if spec.kind == SurfaceKind::Blender
                || path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("blend"))
            {
                let glb = export_blend_to_glb(&path)?;
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("scene.blend")
                    .to_owned();
                (glb, "glb".to_owned(), name)
            } else {
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("glb")
                    .to_ascii_lowercase();
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("model")
                    .to_owned();
                (path, ext, name)
            };
            let meta =
                std::fs::metadata(&model_path).map_err(|e| format!("Cannot read 3D file: {e}"))?;
            if meta.len() > MAX_3D_BYTES {
                return Err(format!(
                    "3D model exceeds {} MiB limit.",
                    MAX_3D_BYTES / (1024 * 1024)
                ));
            }
            let bytes =
                std::fs::read(&model_path).map_err(|e| format!("Cannot read 3D file: {e}"))?;
            let b64 = STANDARD.encode(&bytes);
            cdp.call(
                Some(&session_id),
                "Page.setDocumentContent",
                json!({ "frameId": frame_id, "html": &*VIEWER_3D_HTML }),
            )?;
            let expr = format!(
                "window.__UNBLOCK_LOAD_3D__({}, {}, {})",
                serde_json::to_string(&display_name).unwrap(),
                serde_json::to_string(&ext).unwrap(),
                serde_json::to_string(&b64).unwrap(),
            );
            cdp.call(
                Some(&session_id),
                "Runtime.evaluate",
                json!({ "expression": expr, "awaitPromise": false }),
            )?;
        }
    }

    // Grab an immediate crisp initial frame so static HTML / 3D shows right away
    if let Ok(shot) = cdp.call(
        Some(&session_id),
        "Page.captureScreenshot",
        json!({ "format": "png" }),
    ) && let Some(data) = shot.get("data").and_then(Value::as_str)
    {
        apply_png_base64(&snapshot, data);
    }

    // Start live screencast for ongoing animations, 3D orbit, and interactive HTML state
    let _ = cdp.call(
        Some(&session_id),
        "Page.startScreencast",
        json!({
            "format": "png",
            "maxWidth": spec.width * 2,
            "maxHeight": spec.height * 2,
            "everyNthFrame": 2,
        }),
    );

    Ok((target_id, session_id))
}

fn apply_png_base64(snapshot: &Arc<Mutex<SurfaceSnapshot>>, b64: &str) {
    let Ok(bytes) = STANDARD.decode(b64) else {
        return;
    };
    let Some((w, h, rgba)) = decode_png_rgba(&bytes) else {
        return;
    };
    if let Ok(mut snap) = snapshot.lock() {
        snap.pixels.set(w, h, rgba);
        snap.has_frame = true;
        snap.status = SurfaceStatus::Ready;
    }
    wake();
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

    let py = format!(
        "import bpy; bpy.ops.export_scene.gltf(filepath={}, export_format='GLB')",
        serde_json::to_string(&out_glb.to_string_lossy()).unwrap()
    );
    let output = Command::new(&blender)
        .arg("--background")
        .arg(blend_path)
        .arg("--factory-startup")
        .arg("--python-expr")
        .arg(&py)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Failed to launch Blender: {e}"))?;

    if !output.status.success() || !out_glb.is_file() {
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
    Ok(out_glb)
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
        let user_data_dir = std::env::temp_dir().join(format!(
            "unblock-web-surface-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&user_data_dir).map_err(|e| e.to_string())?;

        let mut child = Command::new(&bin)
            .args([
                "--headless=new",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-sync",
                "--disable-extensions",
                "--mute-audio",
                "--use-gl=angle",
                "--use-angle=swiftshader-webgl",
                "--enable-unsafe-swiftshader",
                "--remote-debugging-port=0",
            ])
            .arg(format!("--user-data-dir={}", user_data_dir.display()))
            .arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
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

        let ws_url = ws_rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| "Timed out waiting for headless Chromium.".to_owned())??;

        let ws = WsClient::connect(&ws_url)?;
        Ok(Self {
            child,
            ws,
            user_data_dir,
            next_id: 1,
            pending_events: Vec::new(),
        })
    }

    fn send_only(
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

    fn call(
        &mut self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let id = self.send_only(session_id, method, params)?;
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
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.user_data_dir);
    }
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
