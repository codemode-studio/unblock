//! The HTML pages a thread shows in place. The browser engine draws each one, offline and apart
//! from the pages of the Browser, only while its row is on or near the screen.

use crate::{
    images,
    markdown::LightboxImage,
    theme::{Colors, Palette},
    web_surface,
    window::Window,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use browser_pane::{BrowserHost, EngineStatus, PreviewFetchRequest, PreviewResponder, PreviewSpec};
use rune::{
    Color, El, Key, KeyEvent, MagnifyEvent, RegionToken, RetainedRegion, TextStyle, Tx, WheelEvent,
    col, el, text, time::Instant,
};
use rune_psychoscript::{HostNode, NodeArgs};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, hash_map::Entry},
    fmt::Write as _,
    path::{Path, PathBuf},
    rc::Rc,
    sync::atomic::AtomicBool,
    time::Duration,
};

const BRIDGE: &str = include_str!("../assets/page-bridge.js");
const SCROLLBARS: &str =
    ":where(*){scrollbar-width:thin;scrollbar-color:var(--border) transparent}";
const BASE: &str = include_str!("../assets/page-base.css");
/// What a page the kernel published starts its theme with.
const THEME_TAG: &str = "<style id=\"un-theme\">";

/// A row that only passes by while the thread scrolls opens nothing.
const OPENS_AFTER: f64 = 0.12;
const CLOSES_AFTER: f64 = 4.;
/// The engine ends with its last page, and takes a while to start again.
const LAST_CLOSES_AFTER: f64 = 60.;
const ASKS_AGAIN: f64 = 0.3;
/// A scroll of the thread goes on over a page that has something to scroll too.
const SCROLL_GOES_ON: Duration = Duration::from_millis(200);

const LEAST_HEIGHT: f32 = 80.;
/// The engine draws no larger side than this, in the display's own pixels.
const LARGEST_SIDE: f32 = 8192.;
const HEIGHTS_KEPT: usize = 400;
const CHUNK: usize = 48 * 1024;
const LARGEST_FILE: u64 = 16 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
enum Source {
    Html(Rc<str>),
    File { path: PathBuf, revision: u64 },
}

/// What a page asked of the window.
enum Wish {
    Link(String),
    Image { src: String, alt: String },
}

struct Page {
    title: String,
    source: Source,
    reload: bool,
    size: (f32, f32),
    zoom: f64,
    theme: Rc<Value>,
    region: RetainedRegion,
    first_seen: Option<f64>,
    left_at: Option<f64>,
    tab: Option<u64>,
    told_theme: Rc<Value>,
    told_zoom: f64,
    listening: Option<u64>,
    again_at: Option<f64>,
    /// It has painted at the size it has here.
    drawn: bool,
    /// Whether what is under the pointer can go up, down, left and right.
    scrolls: [bool; 4],
    failed: bool,
    note: Option<String>,
}

thread_local! {
    static PAGES: RefCell<HashMap<String, Rc<RefCell<Page>>>> = RefCell::default();
    static HEIGHTS: RefCell<HashMap<String, f32>> = RefCell::default();
    static SCALE: Cell<f32> = const { Cell::new(1.) };
    static THREAD_SCROLLED: Cell<Option<Instant>> = const { Cell::new(None) };
}

fn pages() -> Vec<(String, Rc<RefCell<Page>>)> {
    PAGES.with_borrow(|pages| {
        pages
            .iter()
            .map(|(id, page)| (id.clone(), page.clone()))
            .collect()
    })
}

pub(crate) fn any() -> bool {
    PAGES.with_borrow(|pages| !pages.is_empty())
}

pub(crate) fn any_on_screen() -> bool {
    PAGES.with_borrow(|pages| pages.values().any(|page| page.borrow().region.is_mounted()))
}

pub(crate) fn leave_space() {
    for page in PAGES.take().into_values() {
        page.borrow_mut().forget();
    }
}

fn key(id: &str) -> String {
    format!("html-page-{id}")
}

impl Page {
    fn begin(&mut self) {
        self.listening = None;
        self.again_at = None;
        self.drawn = false;
        self.scrolls = [false; 4];
        self.told_zoom = 1.;
    }

    fn open(&mut self, host: &mut BrowserHost) {
        let before = host.focused_tab_id();
        host.recover_transient_fault();
        let artifact_id = "art_page".to_owned();
        let path = "page.html".to_owned();
        let spec = PreviewSpec::Artifact { artifact_id, path };
        let tab = host.open_preview_tab("artifact://art_page/page.html", spec, false);
        if let Some(before) = before {
            host.focus_tab(before);
        }
        self.begin();
        self.tab = Some(tab);
    }

    /// As it was before it was first on the screen. Its row can come back without being drawn again.
    fn forget(&mut self) {
        self.begin();
        self.tab = None;
        self.first_seen = None;
        self.left_at = None;
        self.note = None;
    }

    fn close(&mut self, host: &mut BrowserHost) {
        if let Some(call) = self.listening.take() {
            host.cancel_cdp(call);
        }
        if let Some(tab) = self.tab {
            host.close_tab(tab);
        }
        self.forget();
    }

    fn tell(&self, host: &mut BrowserHost, script: String) {
        if let Some(tab) = self.tab
            && let Ok(call) =
                host.send_cdp(tab, "Runtime.evaluate", json!({"expression": script}), None)
        {
            host.cancel_cdp(call);
        }
    }

    /// Takes what the page said and asks for more. Returns when to look again.
    fn talk(&mut self, id: &str, host: &mut BrowserHost, now: f64, news: &mut News) -> Option<f64> {
        let tab = self.tab?;
        let ready = host
            .tab(tab)
            .is_some_and(|tab| tab.engine_confirmed() && !tab.loading && tab.load_error.is_none());
        if !ready {
            return None;
        }
        if let Some(answer) = self.listening.and_then(|call| host.take_cdp_response(call)) {
            self.listening = None;
            match answer.map(|answer| answer["result"]["value"].clone()) {
                Ok(said) if said.is_object() => self.hear(id, &said, news),
                _ => self.again_at = Some(now + ASKS_AGAIN),
            }
        }
        if let Some(at) = self.again_at.filter(|at| now < *at) {
            return Some(at);
        }
        self.again_at = None;
        if self.told_theme != self.theme {
            self.told_theme = self.theme.clone();
            let changed = json!({
                "jsonrpc": "2.0",
                "method": "ui/notifications/host-context-changed",
                "params": *self.theme,
            });
            self.tell(host, format!("postMessage({changed}, '*')"));
        }
        if self.told_zoom != self.zoom {
            self.told_zoom = self.zoom;
            self.tell(
                host,
                format!("document.documentElement.style.zoom = {}", self.zoom),
            );
        }
        if self.listening.is_none() {
            let next = json!({
                "expression": "globalThis.__unblockPage?.next() ?? null",
                "awaitPromise": true,
                "returnByValue": true,
            });
            self.listening = host.send_cdp(tab, "Runtime.evaluate", next, None).ok();
            // An engine that answers nothing for a while counts as hung. This it answers at once.
            self.tell(host, "0".to_owned());
        }
        None
    }

    fn hear(&mut self, id: &str, said: &Value, news: &mut News) {
        if let Some(height) = said["height"].as_f64() {
            let height = height as f32;
            HEIGHTS.with_borrow_mut(|heights| {
                if heights.len() >= HEIGHTS_KEPT && !heights.contains_key(id) {
                    heights.clear();
                }
                news.resized |= heights.insert(id.to_owned(), height) != Some(height);
            });
        }
        if let Some(can) = said["scrolls"].as_array().filter(|can| can.len() == 4) {
            self.scrolls = std::array::from_fn(|at| can[at] == true);
        }
        if said["drawn"] == true && !self.drawn {
            self.drawn = true;
            news.redraw.push(self.region.token());
        }
        if let Some(link) = said["link"].as_str() {
            news.wishes
                .push((id.to_owned(), Wish::Link(link.to_owned())));
        }
        if let Some(src) = said["image"]["src"].as_str() {
            let alt = said["image"]["alt"].as_str().unwrap_or_default().to_owned();
            let src = src.to_owned();
            news.wishes.push((id.to_owned(), Wish::Image { src, alt }));
        }
    }
}

#[derive(Default)]
struct News {
    resized: bool,
    redraw: Vec<RegionToken>,
    wishes: Vec<(String, Wish)>,
}

#[derive(Default)]
pub(crate) struct Polled {
    /// The tabs a person can see.
    pub(crate) seen: Vec<u64>,
    pub(crate) due: Option<f64>,
    /// A page has another height, so the rows need laying out again.
    pub(crate) resized: bool,
}

/// Opens the pages on the screen, closes those that left it and passes on what they say.
pub(crate) fn poll(window: &mut Window, tx: &mut Tx) -> Polled {
    let now = tx.clock();
    let host = &mut window.browser.host;
    let mut polled = Polled::default();
    let mut news = News::default();
    let opens = matches!(
        host.status(),
        EngineStatus::Installed | EngineStatus::Connecting | EngineStatus::Ready
    );
    let engine = engine_note(&host.status());
    let mut due = |at: f64| polled.due = Some(polled.due.map_or(at, |due| due.min(at)));
    let all = pages();
    for (id, page) in &all {
        let page = &mut *page.borrow_mut();
        if !page.region.is_mounted() {
            if page.first_seen.is_none() {
                continue;
            }
            let last = host.tabs().len() == 1;
            let left_at = *page.left_at.get_or_insert(now);
            let closes_at = left_at
                + if last {
                    LAST_CLOSES_AFTER
                } else {
                    CLOSES_AFTER
                };
            if page.tab.is_none() || now >= closes_at {
                page.close(host);
                PAGES.with_borrow_mut(|pages| pages.remove(id));
            } else {
                due(closes_at);
            }
            continue;
        }
        page.left_at = None;
        let first_seen = *page.first_seen.get_or_insert(now);
        if page.tab.is_none() && opens {
            match now >= first_seen + OPENS_AFTER {
                true => page.open(host),
                false => due(first_seen + OPENS_AFTER),
            }
        }
        if let Some(tab) = page.tab {
            polled.seen.push(tab);
            if std::mem::take(&mut page.reload) {
                host.reload(tab);
            }
            let laid = host
                .tab(tab)
                .is_none_or(|tab| tab.laid_viewport().is_some());
            if !laid {
                host.pre_resize_tab(tab, page.size.0, page.size.1, SCALE.get());
            }
        }
        if let Some(at) = page.talk(id, host, now, &mut news) {
            due(at);
        }
        let broken = page.tab.and_then(|tab| host.tab(tab));
        let failed = matches!(
            host.status(),
            EngineStatus::Failed(_) | EngineStatus::Unsupported
        ) || broken
            .is_some_and(|tab| tab.load_error.is_some() || tab.refusal.is_some());
        let note = engine.clone().filter(|_| !page.drawn);
        if page.failed != failed || page.note != note {
            page.failed = failed;
            page.note = note;
            news.resized = true;
            news.redraw.push(page.region.token());
        }
    }
    serve(host, &all);
    for region in news.redraw {
        tx.invalidate_region(region);
    }
    for (id, wish) in news.wishes {
        // A page has what a person clicked on. Its scripts alone open nothing.
        if tx.focused() != Some(&key(&id)) {
            continue;
        }
        match wish {
            Wish::Link(url) => {
                let _ = tx.open_url(&url);
            }
            Wish::Image { src, alt } => {
                if src.starts_with("data:")
                    && let Some(image) = images::resolve_image(&src, None)
                {
                    window.open_lightbox(LightboxImage { src, alt, image }, tx);
                }
            }
        }
    }
    polled.resized = news.resized;
    polled
}

fn engine_note(status: &EngineStatus) -> Option<String> {
    match status {
        EngineStatus::Downloading {
            downloaded_bytes,
            total_bytes: Some(total),
        } if *total > 0 => Some(format!(
            "Downloading the browser… {}%",
            downloaded_bytes * 100 / total
        )),
        EngineStatus::Downloading { .. } | EngineStatus::Paused(_) => {
            Some("Downloading the browser…".to_owned())
        }
        EngineStatus::Verifying => Some("Installing the browser…".to_owned()),
        _ => None,
    }
}

/// Answers what the engine asks for, which is each page's document and nothing else.
fn serve(host: &mut BrowserHost, pages: &[(String, Rc<RefCell<Page>>)]) {
    if !host.has_preview_fetches() {
        return;
    }
    for asked in host.drain_preview_fetches() {
        let responder = host.preview_responder().for_generation(asked.engine_gen);
        let page = pages
            .iter()
            .find(|(_, page)| page.borrow().tab == Some(asked.tab_id))
            .filter(|_| asked.path.rsplit('/').next() == Some("page.html"));
        let Some((_, page)) = page else {
            responder.send_head(
                asked.req_id,
                false,
                404,
                "text/plain".to_owned(),
                None,
                None,
            );
            continue;
        };
        let mut page = page.borrow_mut();
        page.begin();
        page.told_theme = page.theme.clone();
        let head = head(&page.theme);
        let read = match &page.source {
            Source::Html(html) => Read::Html(html.to_string()),
            Source::File { path, .. } => Read::File(path.clone()),
        };
        let _ = std::thread::Builder::new()
            .name("unblock-html-page".into())
            .spawn(move || send(&responder, &asked, read, &head));
    }
}

enum Read {
    Html(String),
    File(PathBuf),
}

fn send(responder: &PreviewResponder, asked: &PreviewFetchRequest, read: Read, head: &str) {
    let html = match read {
        Read::Html(html) => Some(html),
        Read::File(path) => read_file(&path),
    };
    let Some(html) = html else {
        responder.send_head(
            asked.req_id,
            false,
            404,
            "text/plain".to_owned(),
            None,
            None,
        );
        return;
    };
    let document = document(&html, head);
    let bytes = document.as_bytes();
    let mime = "text/html; charset=utf-8".to_owned();
    let length = Some(bytes.len() as u64);
    if !responder.send_head(asked.req_id, true, 200, mime, length, None) {
        return;
    }
    let alive = AtomicBool::new(true);
    let sent = bytes.chunks(CHUNK).all(|chunk| {
        responder.send_chunk(asked.req_id, chunk.len(), STANDARD.encode(chunk), &alive)
    });
    if sent {
        responder.send_end(asked.req_id, true);
    }
}

fn read_file(path: &Path) -> Option<String> {
    let size = std::fs::metadata(path).ok()?.len();
    let bytes = (size <= LARGEST_FILE).then(|| std::fs::read(path).ok())??;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn head(theme: &Value) -> String {
    let mut rules = String::new();
    for (name, value) in theme["styles"]["variables"]
        .as_object()
        .into_iter()
        .flatten()
    {
        let _ = write!(rules, "{name}:{};", value.as_str().unwrap_or_default());
    }
    let scheme = theme["theme"].as_str().unwrap_or("dark");
    format!(
        "{THEME_TAG}:root{{color-scheme:{scheme};{rules}}}{SCROLLBARS}</style>{}<script>{BRIDGE}</script>",
        web_surface::font_style()
    )
}

/// `html` with the theme and the bridge at its start. A page the kernel published has a place for
/// them, and its own base styles.
fn document(html: &str, head: &str) -> String {
    if let Some(at) = html.find(THEME_TAG)
        && let Some(end) = html[at..].find("</style>")
    {
        let end = at + end + "</style>".len();
        return [&html[..at], head, &html[end..]].concat();
    }
    let lower = html.to_ascii_lowercase();
    let after = |tag: &str| {
        let at = lower.find(tag)?;
        let closed = matches!(
            lower.as_bytes().get(at + tag.len()),
            Some(b'>' | b' ' | b'\n')
        );
        closed.then(|| Some(at + lower[at..].find('>')? + 1))?
    };
    let at = after("<head")
        .or_else(|| after("<html"))
        .or_else(|| after("<!doctype"));
    let doctype = if lower.contains("<!doctype") {
        ""
    } else {
        "<!doctype html>"
    };
    let at = at.unwrap_or_default();
    let base = format!("<meta charset=\"utf-8\"><style>{BASE}</style>");
    [doctype, &html[..at], &base, head, &html[at..]].concat()
}

/// The names T3 Code gives a theme's values in a page, which agents are told to use.
fn theme(palette: &Palette, sans: &str, mono: &str) -> Value {
    let ink = |name: &str| palette[name].hex();
    let paper = palette["bg-base"];
    let contrast = |ink: Color| {
        let (ink, paper) = (ink.luminance(), paper.luminance());
        (ink.max(paper) + 0.05) / (ink.min(paper) + 0.05)
    };
    let dark = paper.luminance() < palette["text-strong"].luminance();
    let accent = match contrast(palette["accent"]) >= 3. {
        true => ink("accent"),
        false => ink("text-interactive"),
    };
    let charts = match dark {
        true => ["#2dd4bf", "#fbbf24", "#c084fc", "#fb7185", "#a3e635"],
        false => ["#0d9488", "#d97706", "#9333ea", "#e11d48", "#65a30d"],
    };
    let family = |name: &str, rest: &str| {
        let name: String = name
            .chars()
            .filter(|c| c.is_alphanumeric() || " -_.".contains(*c))
            .collect();
        format!("\"{name}\", {rest}")
    };
    let mut variables = json!({
        "--background": ink("bg-base"),
        "--foreground": ink("text-base"),
        "--muted": ink("surface-1"),
        "--muted-foreground": ink("text-weak"),
        "--card": ink("surface-1"),
        "--card-foreground": ink("text-base"),
        "--popover": ink("surface-floating"),
        "--popover-foreground": ink("text-base"),
        "--secondary": ink("surface-2"),
        "--secondary-foreground": ink("text-base"),
        "--border": ink("border-base"),
        "--input": ink("border-strong"),
        "--ring": ink("border-focus"),
        "--primary": ink("surface-inverse"),
        "--primary-foreground": ink("text-on-inverse"),
        "--accent": accent,
        "--accent-foreground": ink("text-on-accent"),
        "--accent-surface": ink("surface-selected"),
        "--accent-surface-foreground": ink("text-strong"),
        "--destructive": ink("status-danger"),
        "--destructive-foreground": ink("status-danger-strong"),
        "--destructive-surface": ink("status-danger-bg"),
        "--warning": ink("status-warning"),
        "--warning-foreground": ink("status-warning"),
        "--warning-surface": ink("status-warning-bg"),
        "--success": ink("status-success"),
        "--success-foreground": ink("status-success"),
        "--info": ink("status-info"),
        "--info-foreground": ink("status-info"),
        "--code-background": ink("bg-weak"),
        "--code-foreground": ink("text-base"),
        "--chart-1": accent,
        "--radius": format!("{}px", palette.radius.xl),
        "--font-sans": family(sans, "system-ui, sans-serif"),
        "--font-mono": family(mono, "ui-monospace, monospace"),
    });
    for (at, color) in charts.into_iter().enumerate() {
        variables[format!("--chart-{}", at + 2)] = json!(color);
    }
    let theme = if dark { "dark" } else { "light" };
    json!({"theme": theme, "styles": {"variables": variables}})
}

fn mount(args: &NodeArgs, colors: &Colors) -> Result<(String, Rc<RefCell<Page>>), String> {
    let named = |name: &str| args.string(name).filter(|value| !value.is_empty());
    let id = named("id").ok_or("Missing htmlPage id")?.to_owned();
    let source = match (named("html"), named("path")) {
        (Some(html), _) => Source::Html(html.into()),
        (None, Some(path)) => Source::File {
            path: PathBuf::from(path),
            revision: args.number("revision").unwrap_or_default() as u64,
        },
        (None, None) => return Err("htmlPage needs html or a path".to_owned()),
    };
    let side = |name: &str| {
        args.number(name)
            .filter(|side| side.is_finite() && *side >= 1.)
            .map(|side| side as f32)
    };
    let width = side("width").ok_or("Missing htmlPage width")?;
    let largest = LARGEST_SIDE / SCALE.get();
    let height = HEIGHTS
        .with_borrow(|heights| heights.get(&id).copied())
        .or(side("height"))
        .unwrap_or(LEAST_HEIGHT)
        .min(side("maxHeight").unwrap_or(largest))
        .clamp(1., largest)
        .ceil();
    let theme = Rc::new(theme(
        &colors.borrow(),
        named("sans").unwrap_or("Geist"),
        named("mono").unwrap_or("Geist Mono"),
    ));
    let page = PAGES.with_borrow_mut(|pages| {
        pages
            .entry(id.clone())
            .or_insert_with(|| {
                Rc::new(RefCell::new(Page {
                    title: String::new(),
                    source: source.clone(),
                    reload: false,
                    size: (width, height),
                    zoom: 1.,
                    theme: theme.clone(),
                    region: RetainedRegion::default(),
                    first_seen: None,
                    left_at: None,
                    tab: None,
                    told_theme: theme.clone(),
                    told_zoom: 1.,
                    listening: None,
                    again_at: None,
                    drawn: false,
                    scrolls: [false; 4],
                    failed: false,
                    note: None,
                }))
            })
            .clone()
    });
    {
        let mut page = page.borrow_mut();
        page.title = named("title").unwrap_or("this page").to_owned();
        page.size = (width, height);
        page.zoom = args.number("zoom").unwrap_or(1.);
        if page.theme != theme {
            page.theme = theme;
        }
        if page.source != source {
            page.source = source;
            page.reload = true;
        }
    }
    crate::browser_surface::wake();
    Ok((id, page))
}

fn wheel(window: &mut Window, page: &RefCell<Page>, event: WheelEvent, tx: &mut Tx) -> bool {
    let page = page.borrow();
    let Some(tab) = page.tab else { return false };
    let [up, down, left, right] = page.scrolls;
    let can = match event.dy.abs() >= event.dx.abs() {
        true if event.dy > 0. => up,
        true => down,
        false if event.dx > 0. => left,
        false => right,
    };
    let now = Instant::now();
    let thread_scrolls = THREAD_SCROLLED
        .get()
        .is_some_and(|at| now < at + SCROLL_GOES_ON);
    if !can || thread_scrolls || event.mods.ctrl || event.mods.cmd {
        THREAD_SCROLLED.set(Some(now));
        return false;
    }
    let host = &mut window.browser.host;
    host.embed_wheel(tab, event.x, event.y, event.dx, event.dy, event.mods);
    tx.live_only();
    true
}

fn app_key(window: &Window, event: &KeyEvent, tx: &Tx) -> bool {
    window.shortcut_for(event, tx).is_some()
}

/// Over the thread, Escape leaves the page instead of reaching it.
fn dialog_key(window: &Window, event: &KeyEvent, tx: &Tx) -> bool {
    event.key == Key::Escape || app_key(window, event, tx)
}

pub(crate) fn node(colors: Colors) -> HostNode {
    HostNode::new("htmlPage", move |args| {
        let (id, page) = mount(args, &colors)?;
        let keeps = if args.flag("dialog") {
            dialog_key
        } else {
            app_key
        };
        let (w, h) = page.borrow().size;
        let h = if page.borrow().failed {
            LEAST_HEIGHT
        } else {
            h
        };
        let (shared, surface_key) = (page.clone(), key(&id));
        let colors = colors.clone();
        let page = page.borrow();
        Ok(el()
            .key(format!("html-page-frame-{id}"))
            .w_full()
            .max_w(w)
            .h(h)
            .retained(&page.region, move |window: &Window, cx| {
                let missing = PAGES.with_borrow_mut(|pages| match pages.entry(id.clone()) {
                    Entry::Occupied(_) => false,
                    Entry::Vacant(place) => {
                        place.insert(shared.clone());
                        true
                    }
                });
                if missing {
                    crate::browser_surface::wake();
                }
                let page = shared.borrow();
                let palette = colors.borrow();
                let note = match page.failed {
                    true => Some(format!("Unable to load {}", page.title)),
                    false => page.note.clone(),
                };
                if let Some(note) = note {
                    return said(h, note, palette["text-weak"]);
                }
                SCALE.set(cx.env().scale.max(1.));
                let Some(tab) = page.tab else {
                    return el().w_full().h(h);
                };
                let host = &window.browser.host;
                host.set_color_scheme(
                    palette["bg-base"].luminance() < palette["text-strong"].luminance(),
                );
                host.set_render_tier(cx.render_tier());
                let wheeled = Rc::downgrade(&shared);
                host.surface_el_with_read(
                    surface_key.clone(),
                    tab,
                    cx.env().scale,
                    1.,
                    |window: &Window| &window.browser.host,
                    |window: &mut Window| &mut window.browser.host,
                    |window: &mut Window, tab| {
                        window.browser.host.focus_tab(tab);
                    },
                    keeps,
                )
                .label(page.title.clone())
                .no_focus_ring()
                .w_full()
                .h(h)
                .opacity(if page.drawn { 1. } else { 0. })
                .on_wheel(move |window: &mut Window, event: WheelEvent, tx| {
                    wheeled
                        .upgrade()
                        .is_some_and(|page| wheel(window, &page, event, tx))
                })
                .on_magnify(|_: &mut Window, _: MagnifyEvent, _| false)
            }))
    })
    .props(|name| {
        matches!(
            name,
            "id" | "title"
                | "html"
                | "path"
                | "revision"
                | "width"
                | "height"
                | "maxHeight"
                | "zoom"
                | "sans"
                | "mono"
                | "dialog"
        )
    })
}

fn said(h: f32, note: String, color: Color) -> El {
    col().w_full().h(h).center().child(
        text(note)
            .font(TextStyle::new(13., 400.).lh(18.))
            .color(color),
    )
}
