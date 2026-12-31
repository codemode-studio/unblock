//! The HTML pages a thread shows in place. An engine of their own draws them, each only while its
//! row is on or near the screen. They load what is public on the web, and nothing on this machine
//! or its network. A 3D model is such a page too, which loads nothing but itself.

use crate::{
    browser_surface::tunnel::{self, Proxy},
    images,
    markdown::{LightboxImage, link_menu, pick_link},
    surface_link::lock,
    theme::{Colors, Palette},
    view::Motion,
    waker,
    window::Window,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use browser_pane::{BrowserHost, ContextKind, ContextMenuCommand, EngineStatus, PageContextMenu};
use rune::{
    Color, El, IntersectionSpec, Key, KeyEvent, Live, MagnifyEvent, PointerButton, PopupItem,
    PopupMenu, RegionToken, RetainedRegion, TextStyle, Tx, WheelEvent, col, el, text,
    time::Instant,
};
use rune_psychoscript::{HostNode, NodeArgs, Press};
use serde::Deserialize as _;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, hash_map::Entry},
    fmt::Write as _,
    path::{Path, PathBuf},
    rc::Rc,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

static FONTS: LazyLock<String> = LazyLock::new(|| {
    let mut style = String::new();
    for (name, bytes) in ["Geist", "Geist Mono"].into_iter().zip(crate::theme::FONTS) {
        let data = STANDARD.encode(bytes);
        let _ = write!(
            style,
            "<style>@font-face{{font-family:\"{name}\";font-weight:100 900;\
            src:url(data:font/ttf;base64,{data}) format(\"truetype\")}}</style>"
        );
    }
    style
});
const BRIDGE: &str = include_str!("../assets/page-bridge.js");
const SCROLLBARS: &str =
    ":where(*){scrollbar-width:thin;scrollbar-color:var(--border) transparent}";
const BASE: &str = include_str!("../assets/page-base.css");
/// What a page the kernel published starts its theme with.
const THEME_TAG: &str = "<style id=\"un-theme\">";

/// A row that only passes by while the thread scrolls opens nothing.
const OPENS_AFTER: f64 = 0.12;
const CLOSES_AFTER: f64 = 4.;
/// How many pages that left the screen stay as they were, for a person who comes back.
const KEPT: usize = 6;
/// The engine ends with its last page, and takes a while to start again.
const KEPT_CLOSE_AFTER: f64 = 300.;
const ASKS_AGAIN: f64 = 0.3;
/// A scroll of the thread goes on over a page that has something to scroll too.
const SCROLL_GOES_ON: Duration = Duration::from_millis(200);

/// A page runs scripts. It opens no windows, saves no files and gets none of this machine's devices.
const RULES: &str = "sandbox allow-scripts allow-same-origin";
const MODEL_RULES: &str = "sandbox allow-scripts allow-same-origin; default-src 'none'; \
    script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; worker-src blob:; \
    connect-src 'self' data: blob:; img-src data: blob:; style-src 'unsafe-inline'; font-src data:";
const HEADERS: &str = "Permissions-Policy: camera=(), microphone=(), geolocation=(), \
    display-capture=(), clipboard-read=(), usb=(), serial=(), hid=(), midi=(), local-fonts=(), \
    idle-detection=()\r\n\
    Referrer-Policy: no-referrer\r\n\
    Cache-Control: no-store\r\n\
    X-Content-Type-Options: nosniff\r\n\
    Connection: close\r\n";

const HTML: &str = "text/html; charset=utf-8";
/// Built by `scripts/model-viewer/build.ts`.
const VIEWER: [(&str, &str, &[u8]); 3] = [
    (
        "/viewer.js",
        "text/javascript",
        include_bytes!("../assets/model-viewer/viewer.js"),
    ),
    (
        "/draco/draco_wasm_wrapper.js",
        "text/javascript",
        include_bytes!("../assets/model-viewer/draco_wasm_wrapper.js"),
    ),
    (
        "/draco/draco_decoder.wasm",
        "application/wasm",
        include_bytes!("../assets/model-viewer/draco_decoder.wasm"),
    ),
];
const MODEL_STYLE: &str = "html{padding:0}html,body{height:100%;overflow:hidden}\
    body{display:grid;place-items:center;font-size:13px;color:var(--muted-foreground);\
    user-select:none}\
    canvas{display:block;width:100%;height:100%;cursor:grab;outline:none;\
    mask:linear-gradient(transparent,#000 20px calc(100% - 20px),transparent),\
    linear-gradient(to right,transparent,#000 20px calc(100% - 20px),transparent);mask-composite:intersect}\
    canvas:active{cursor:grabbing}";
/// How much nearer or farther a point of scrolling takes a model.
const ZOOMS_BY: f32 = 0.0015;

const LEAST_HEIGHT: f32 = 80.;
/// The engine draws no larger side than this, in the display's own pixels.
const LARGEST_SIDE: f32 = 8192.;
const HEIGHTS_KEPT: usize = 400;
const VIEWS_KEPT: usize = 400;
const LARGEST_FILE: u64 = 16 * 1024 * 1024;
const LARGEST_MODEL: u64 = 256 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
enum Source {
    Html(Arc<str>),
    File(PathBuf),
    Model(PathBuf),
}

/// What a page asked of the window.
enum Wish {
    Link(String),
    Image { src: String, alt: String },
}

/// What the engine gets when it asks for a page.
struct Document {
    title: String,
    source: Source,
    view: Option<View>,
    theme: Arc<Value>,
    /// The theme it was last sent with.
    sent: Arc<Value>,
    sends: u64,
}

type Documents = Arc<Mutex<HashMap<String, Document>>>;

/// The engine of the pages a thread shows. The Browser's isn't used: it copies a person's sign-ins
/// into every place its pages can go online from.
#[derive(Default)]
pub(crate) struct Pages {
    host: BrowserHost,
    folder: Option<PathBuf>,
    proxy: Option<Proxy>,
    documents: Documents,
}

/// Where a model is seen from and what is in the middle, as its viewer counts it.
type View = [[f64; 3]; 2];

struct Page {
    title: String,
    /// The view its row is in, which lays it out again when its height changes.
    drawn_by: Rc<Motion>,
    open_here: Option<Press>,
    /// Where it is drawn in the window.
    place: Live<[f32; 4]>,
    source: Source,
    revision: u64,
    reload: bool,
    size: (f32, f32),
    zoom: f64,
    theme: Arc<Value>,
    region: RetainedRegion,
    in_view: bool,
    first_seen: Option<f64>,
    left_at: Option<f64>,
    tab: Option<u64>,
    /// The name its document has in the engine, which no other page can guess.
    name: String,
    sends: u64,
    told_theme: Arc<Value>,
    told_zoom: f64,
    listening: Option<u64>,
    again_at: Option<f64>,
    /// It has painted at the size it has here.
    drawn: bool,
    /// Whether what is under the pointer can go up, down, left and right.
    scrolls: [bool; 4],
    /// The engine eases the wheel, as it should for one with notches.
    eases: bool,
    /// The wheel takes a model nearer instead of scrolling what is around it.
    wheel_zooms: bool,
    /// It has a panel to itself: it is as tall as that, and scrolls inside.
    fills: bool,
    failed: bool,
    note: Option<String>,
}

thread_local! {
    static PAGES: RefCell<HashMap<String, Rc<RefCell<Page>>>> = RefCell::default();
    static HEIGHTS: RefCell<HashMap<String, f32>> = RefCell::default();
    static VIEWS: RefCell<HashMap<String, View>> = RefCell::default();
    static SCALE: Cell<f32> = const { Cell::new(1.) };
    static THREAD_SCROLLED: Cell<Option<Instant>> = const { Cell::new(None) };
    static ROWS_MOVED: Cell<f64> = const { Cell::new(f64::NEG_INFINITY) };
}

fn view_of(id: &str) -> Option<View> {
    VIEWS.with_borrow(|views| views.get(id).copied())
}

/// Keeps what `map` knows of the page `id`, and forgets the others when it knows too many.
fn know<T>(map: &mut HashMap<String, T>, most: usize, id: &str, value: T) -> Option<T> {
    if map.len() >= most && !map.contains_key(id) {
        map.clear();
    }
    map.insert(id.to_owned(), value)
}

fn pages() -> Vec<(String, Rc<RefCell<Page>>)> {
    PAGES.with_borrow(|pages| {
        pages
            .iter()
            .map(|(id, page)| (id.clone(), page.clone()))
            .collect()
    })
}

/// Takes note that a person is scrolling a list.
pub(crate) fn rows_moved(now: f64) {
    ROWS_MOVED.set(now);
}

/// The pages that left the screen last, which stay open for a person who comes back.
fn kept(all: &[(String, Rc<RefCell<Page>>)]) -> Vec<String> {
    let mut left: Vec<_> = (all.iter())
        .filter_map(|(id, page)| {
            let page = page.borrow();
            let left_at = page.left_at.filter(|_| page.tab.is_some())?;
            (!page.is_model()).then_some((left_at, id))
        })
        .collect();
    left.sort_by(|(a, _), (b, _)| b.total_cmp(a));
    left.truncate(KEPT);
    left.into_iter().map(|(_, id)| id.clone()).collect()
}

pub(crate) fn any() -> bool {
    PAGES.with_borrow(|pages| !pages.is_empty())
}

fn any_on_screen() -> bool {
    PAGES.with_borrow(|pages| pages.values().any(|page| page.borrow().on_screen()))
}

pub(crate) fn leave_space() {
    for page in PAGES.take().into_values() {
        page.borrow_mut().forget();
    }
}

fn key(id: &str) -> String {
    format!("html-page-{id}")
}

impl Pages {
    pub(crate) fn host(&mut self) -> &mut BrowserHost {
        &mut self.host
    }

    pub(crate) fn keep_in(&mut self, folder: PathBuf) {
        self.host.keep_in(folder.clone());
        lock(&self.documents).clear();
        self.folder = Some(folder);
        self.host.set_waker(Arc::new(waker::wake));
        self.host
            .set_message_waker(Arc::new(crate::browser_surface::wake));
        self.host.set_shell_shortcut(|_| false);
    }

    pub(crate) fn quit(&mut self) {
        self.proxy = None;
        self.host.shutdown_sidecar();
    }

    /// Starts the engine, which is fetched the first time. In tests something stands in for it.
    fn start(&mut self) {
        let stands_in = || self.host.engine_socket().is_ok_and(|at| at.exists());
        if self.folder.is_some() && (!cfg!(test) || stands_in()) {
            self.host.start_install();
        }
    }

    /// Everything a page loads goes through here, its own document too.
    fn proxy(&mut self) -> std::io::Result<&Proxy> {
        if self.proxy.is_none() {
            let documents = self.documents.clone();
            let answers = move |host: &str, path: &str| answer(&documents, host, path);
            self.proxy = Some(Proxy::public_only(answers)?);
        }
        self.proxy
            .as_ref()
            .ok_or_else(|| std::io::ErrorKind::NotConnected.into())
    }

    fn context(name: &str, proxy: Option<&Proxy>) -> ContextKind {
        ContextKind::RemoteServer {
            server_id: name.to_owned(),
            proxy: proxy.map(Proxy::config),
        }
    }
}

impl Page {
    fn address(&self) -> String {
        format!("http://{}/", self.name)
    }

    fn begin(&mut self) {
        self.listening = None;
        self.again_at = None;
        self.drawn = false;
        self.scrolls = [false; 4];
        self.eases = false;
        self.told_zoom = 1.;
    }

    fn open(&mut self, id: &str, pages: &mut Pages) -> std::io::Result<()> {
        // A name under localhost makes it a page Chromium trusts, as one served with https is.
        self.name = format!("{}.localhost", tunnel::secret()?);
        self.sends = 0;
        let context = Pages::context(&self.name, Some(pages.proxy()?));
        let document = Document {
            title: self.title.clone(),
            source: self.source.clone(),
            view: view_of(id),
            theme: self.theme.clone(),
            sent: self.theme.clone(),
            sends: 0,
        };
        lock(&pages.documents).insert(self.name.clone(), document);
        let host = &mut pages.host;
        let before = host.focused_tab_id();
        host.recover_transient_fault();
        let tab = host.open_tab_with_context(&self.address(), Vec::new(), context, false, false);
        if let Some(before) = before {
            host.focus_tab(before);
        }
        self.begin();
        self.tab = Some(tab);
        Ok(())
    }

    /// Gives the engine what the page is now, and takes note when it loaded again.
    fn sync(&mut self, id: &str, documents: &Documents) {
        let mut documents = lock(documents);
        let Some(document) = documents.get_mut(&self.name) else {
            return;
        };
        document.source = self.source.clone();
        document.view = view_of(id);
        document.theme = self.theme.clone();
        if document.sends != self.sends {
            self.sends = document.sends;
            self.told_theme = document.sent.clone();
            self.begin();
        }
    }

    /// As it was before it was first on the screen. Its row can come back without being drawn again.
    fn forget(&mut self) {
        self.begin();
        self.tab = None;
        self.first_seen = None;
        self.left_at = None;
        self.note = None;
    }

    fn close(&mut self, pages: &mut Pages) {
        if let Some(call) = self.listening.take() {
            pages.host.cancel_cdp(call);
        }
        if let Some(tab) = self.tab {
            pages.host.close_tab(tab);
            pages.host.drop_context(Pages::context(&self.name, None));
            lock(&pages.documents).remove(&self.name);
        }
        self.forget();
    }

    /// A model counts only while it can be seen: a long reply holds many at once. A page stays open
    /// for as long as its reply is there, with its height and what a person typed in it.
    fn on_screen(&self) -> bool {
        self.region.is_mounted() && (self.in_view || !self.is_model())
    }

    /// Opens the menu of a right-click in the page, if there is something to do there.
    fn offer(&self, tab: u64, asked: &PageContextMenu, tx: &mut Tx) -> bool {
        // The right button moves a model.
        if self.is_model() {
            return false;
        }
        let open_here = self.open_here.clone();
        let link = (asked.link_url.clone())
            .and_then(|url| Some((link_menu(&url, open_here.is_some())?, url)));
        let edits = [
            ("cut", "Cut", asked.can_cut),
            ("copy-text", "Copy", asked.can_copy),
            ("paste", "Paste", asked.can_paste),
            (
                "all",
                "Select all",
                asked.is_editable || !asked.selection_text.is_empty(),
            ),
        ];
        let edits: Vec<_> = (edits.into_iter())
            .filter(|&(_, _, can)| can)
            .map(|(id, title, _)| PopupItem::new(id, title))
            .collect();
        let (menu, link) = match link {
            Some(((menu, copied), url)) => (menu, Some((url, copied))),
            None if edits.is_empty() => return false,
            None => (PopupMenu::new(), None),
        };
        let menu = match link.is_some() && !edits.is_empty() {
            true => menu.separator(),
            false => menu,
        };
        let [x, y, ..] = self.place.get();
        let at = (x + asked.x as f32, y + asked.y as f32);
        let asked = asked.id;
        tx.popup_menu(
            menu.items(edits),
            at,
            move |window: &mut Window, picked, tx| {
                let run = match picked {
                    Some("cut") => Some(ContextMenuCommand::CutToHost),
                    Some("copy-text") => Some(ContextMenuCommand::CopyToHost),
                    Some("all") => Some(ContextMenuCommand::SelectAll),
                    _ => None,
                };
                let host = &mut window.browser.shown_pages.host;
                host.run_context_menu_action(tab, asked, run);
                if picked == Some("paste") {
                    // The engine reads another clipboard than the app's on Wayland.
                    tx.read_clipboard(move |window: &mut Window, content, _| {
                        let host = &mut window.browser.shown_pages.host;
                        host.paste_host_clipboard(tab, content.text());
                    });
                }
                if let (Some(picked), Some((url, copied))) = (picked, link) {
                    pick_link(window, picked, url, copied, open_here, tx);
                }
            },
        );
        true
    }

    fn is_model(&self) -> bool {
        matches!(self.source, Source::Model(_))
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
        let height = said["height"].as_f64();
        if let Some(height) = height.filter(|_| !self.is_model()) {
            let height = height as f32;
            HEIGHTS.with_borrow_mut(|heights| {
                if know(heights, HEIGHTS_KEPT, id, height) != Some(height) {
                    self.drawn_by.invalidate_media();
                    news.resized = true;
                }
            });
        }
        if let Some(view) = said.get("view").filter(|_| self.is_model()) {
            VIEWS.with_borrow_mut(|views| match View::deserialize(view) {
                Ok(view) => know(views, VIEWS_KEPT, id, view),
                Err(_) => views.remove(id),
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
    pub(crate) due: Option<f64>,
    /// A page has another height, so the rows need laying out again.
    pub(crate) resized: bool,
}

/// Opens the pages on the screen, closes those that left it and passes on what they say.
pub(crate) fn poll(window: &mut Window, tx: &mut Tx) -> Polled {
    let now = tx.clock();
    let engine = &mut window.browser.shown_pages;
    if any_on_screen() && engine.host.status() == EngineStatus::Unchecked {
        engine.start();
    }
    engine.host.poll_slice();
    // The engine holds its answers back until the events before them are taken.
    engine.host.clear_cdp_events();
    let mut polled = Polled::default();
    let mut news = News::default();
    let mut seen = Vec::new();
    let opens = matches!(
        engine.host.status(),
        EngineStatus::Installed | EngineStatus::Connecting | EngineStatus::Ready
    );
    let progress = engine_note(&engine.host.status());
    let mut due = |at: f64| polled.due = Some(polled.due.map_or(at, |due| due.min(at)));
    let all = pages();
    let kept = kept(&all);
    let waits = if now < ROWS_MOVED.get() + OPENS_AFTER {
        OPENS_AFTER
    } else {
        0.
    };
    for (id, page) in &all {
        let page = &mut *page.borrow_mut();
        if !page.on_screen() {
            let mounted = page.region.is_mounted();
            page.in_view &= mounted;
            if !mounted && page.first_seen.is_none() && page.left_at.is_none() {
                continue;
            }
            let last = engine.host.tabs().len() == 1;
            let left_at = *page.left_at.get_or_insert(now);
            let closes_at = left_at
                + if last || kept.contains(id) {
                    KEPT_CLOSE_AFTER
                } else {
                    CLOSES_AFTER
                };
            if page.tab.is_none() || now >= closes_at {
                if page.tab.is_some() {
                    news.redraw.push(page.region.token());
                }
                page.close(engine);
                if mounted {
                    page.left_at = Some(now);
                } else {
                    PAGES.with_borrow_mut(|pages| pages.remove(id));
                }
            } else {
                due(closes_at);
            }
            continue;
        }
        page.left_at = None;
        let first_seen = *page.first_seen.get_or_insert(now);
        if page.tab.is_none() && opens {
            match now >= first_seen + waits {
                true => {
                    if let Err(error) = page.open(id, engine) {
                        eprintln!("page: {error}");
                    }
                }
                false => due(first_seen + waits),
            }
        }
        page.sync(id, &engine.documents);
        let host = &mut engine.host;
        if let Some(tab) = page.tab {
            seen.push(tab);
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
        let went_away =
            |url: &str| url.starts_with("http") && !url.starts_with(page.address().as_str());
        let failed = matches!(
            host.status(),
            EngineStatus::Failed(_) | EngineStatus::Unsupported
        ) || broken.is_some_and(|tab| {
            tab.load_error.is_some() || tab.refusal.is_some() || went_away(&tab.url)
        });
        // A server that wants a password gets none.
        let asks = broken.and_then(|tab| Some((tab.id, tab.prompts.auth.active()?.challenge.id)));
        if let Some((tab, ask)) = asks {
            host.answer_auth(tab, ask, None);
        }
        let note = progress.clone().filter(|_| !page.drawn);
        if page.failed != failed || page.note != note {
            page.failed = failed;
            page.note = note;
            page.drawn_by.invalidate_media();
            news.resized = true;
            news.redraw.push(page.region.token());
        }
    }
    let host = &mut engine.host;
    host.set_visible_tabs(&seen);
    host.sync_hovered_cursor(tx, false, |id| seen.contains(&id));
    for text in host.drain_copied_texts() {
        tx.copy(text);
    }
    let menus: Vec<_> = host.drain_context_menus().collect();
    for (tab, menu) in menus {
        let page = all.iter().find(|(_, page)| page.borrow().tab == Some(tab));
        if !page.is_some_and(|(_, page)| page.borrow().offer(tab, &menu, tx)) {
            host.run_context_menu_action(tab, menu.id, None);
        }
    }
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
                    let picture = LightboxImage {
                        src,
                        alt,
                        image,
                        preview: None,
                    };
                    window.open_lightbox(picture, tx);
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

/// What the page called `host` has at `path`, as the engine gets it.
fn answer(documents: &Documents, host: &str, path: &str) -> Option<Vec<u8>> {
    let path = path.split('?').next().unwrap_or_default();
    let mut documents = lock(documents);
    let document = documents.get_mut(host)?;
    let (title, source, view) = (
        document.title.clone(),
        document.source.clone(),
        document.view,
    );
    if path != "/" {
        drop(documents);
        return Some(match source {
            Source::Model(model) => model_part(&model, path),
            _ => missing(),
        });
    }
    document.sends += 1;
    document.sent = document.theme.clone();
    let theme = document.theme.clone();
    drop(documents);
    let (html, rules) = match source {
        Source::Html(html) => (Some(html.to_string()), RULES),
        Source::File(path) => (read_file(&path), RULES),
        Source::Model(path) => (Some(model_page(&title, &path, view)), MODEL_RULES),
    };
    let Some(html) = html else {
        return Some(Vec::new());
    };
    Some(sent(
        HTML,
        rules,
        html_document(&html, &head(&theme)).as_bytes(),
    ))
}

fn sent(kind: &str, rules: &str, body: &[u8]) -> Vec<u8> {
    let length = body.len();
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {length}\r\n\
        Content-Security-Policy: {rules}\r\n{HEADERS}\r\n"
    );
    [head.as_bytes(), body].concat()
}

fn missing() -> Vec<u8> {
    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".to_vec()
}

fn model_page(title: &str, path: &Path, view: Option<View>) -> String {
    let title = title.replace('&', "&amp;").replace('<', "&lt;");
    let format = path.extension().and_then(|name| name.to_str());
    let format: String = (format.unwrap_or_default().chars())
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_ascii_lowercase();
    let view = view.map_or_else(String::new, |view| format!(" data-view=\"{view:?}\""));
    format!(
        "<!doctype html><title>{title}</title><style>{MODEL_STYLE}</style>\
        <body data-format=\"{format}\"{view}><script type=\"module\" src=\"/viewer.js\"></script>"
    )
}

/// The model at `model`, or a part of what draws it.
fn model_part(model: &Path, path: &str) -> Vec<u8> {
    if path == "/model" {
        let fits = std::fs::metadata(model).is_ok_and(|file| file.len() <= LARGEST_MODEL);
        let bytes = fits.then(|| std::fs::read(model).ok()).flatten();
        return bytes.map_or_else(missing, |bytes| {
            sent("application/octet-stream", MODEL_RULES, &bytes)
        });
    }
    let part = VIEWER.iter().find(|(name, ..)| *name == path);
    part.map_or_else(missing, |(_, kind, bytes)| sent(kind, MODEL_RULES, bytes))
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
        "{THEME_TAG}:root{{color-scheme:{scheme};{rules}}}</style><style>{SCROLLBARS}</style>{}<script>{BRIDGE}</script>",
        *FONTS
    )
}

/// `html` with the theme and the bridge at its start. A page the kernel published has a place for
/// them, and its own base styles.
fn html_document(html: &str, head: &str) -> String {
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

fn mount(
    args: &NodeArgs,
    colors: &Colors,
    view: &Rc<Motion>,
) -> Result<(String, Rc<RefCell<Page>>), String> {
    let named = |name: &str| args.string(name).filter(|value| !value.is_empty());
    let id = named("id").ok_or("Missing htmlPage id")?.to_owned();
    let revision = args.number("revision").unwrap_or_default() as u64;
    let source = match (named("html"), named("path"), named("model")) {
        (Some(html), ..) => Source::Html(html.into()),
        (_, Some(path), _) => Source::File(path.into()),
        (.., Some(path)) => Source::Model(path.into()),
        _ => return Err("htmlPage needs html, a path or a model".to_owned()),
    };
    let side = |name: &str| {
        args.number(name)
            .filter(|side| side.is_finite() && *side >= 1.)
            .map(|side| side as f32)
    };
    let width = side("width").ok_or("Missing htmlPage width")?;
    let largest = LARGEST_SIDE / SCALE.get();
    let fills = args.flag("fills");
    let height = HEIGHTS
        .with_borrow(|heights| heights.get(&id).copied())
        .filter(|_| !fills)
        .or(side("height"))
        .unwrap_or(LEAST_HEIGHT)
        .min(side("maxHeight").unwrap_or(largest))
        .clamp(1., largest)
        .ceil();
    let theme = Arc::new(theme(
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
                    drawn_by: view.clone(),
                    open_here: None,
                    place: Live::new([0.; 4]),
                    source: source.clone(),
                    revision,
                    reload: false,
                    size: (width, height),
                    zoom: 1.,
                    theme: theme.clone(),
                    region: RetainedRegion::default(),
                    in_view: false,
                    first_seen: None,
                    left_at: None,
                    tab: None,
                    name: String::new(),
                    sends: 0,
                    told_theme: theme.clone(),
                    told_zoom: 1.,
                    listening: None,
                    again_at: None,
                    drawn: false,
                    scrolls: [false; 4],
                    eases: false,
                    wheel_zooms: false,
                    fills,
                    failed: false,
                    note: None,
                }))
            })
            .clone()
    });
    {
        let mut page = page.borrow_mut();
        page.title = named("title").unwrap_or("this page").to_owned();
        page.drawn_by = view.clone();
        page.open_here = args.press_later("onOpenHere");
        page.size = (width, height);
        page.zoom = args.number("zoom").unwrap_or(1.);
        page.wheel_zooms = args.flag("wheelZooms");
        page.fills = fills;
        if page.theme != theme {
            page.theme = theme;
        }
        if page.source != source || page.revision != revision {
            page.source = source;
            page.revision = revision;
            page.reload = true;
        }
    }
    crate::browser_surface::wake();
    Ok((id, page))
}

fn wheel(window: &mut Window, page: &RefCell<Page>, event: WheelEvent, tx: &mut Tx) -> bool {
    let mut page = page.borrow_mut();
    let Some(tab) = page.tab else { return false };
    if page.is_model() {
        let zooms = page.wheel_zooms || event.mods.cmd || event.mods.ctrl;
        return zooms && zoom_model(window, &page, (-event.dy * ZOOMS_BY).exp(), tx);
    }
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
    let goes_on = !page.fills && (!can || thread_scrolls);
    if goes_on || event.mods.ctrl || event.mods.cmd {
        THREAD_SCROLLED.set(Some(now));
        return false;
    }
    let host = &mut window.browser.shown_pages.host;
    if cfg!(target_os = "linux") && page.eases == event.precise {
        page.eases = !event.precise;
        page.tell(host, format!("__unblockPage?.eases({})", page.eases));
    }
    host.embed_wheel(tab, event.x, event.y, event.dx, event.dy, event.mods);
    tx.live_only();
    true
}

fn zoom_model(window: &mut Window, page: &Page, by: f32, tx: &mut Tx) -> bool {
    let host = &mut window.browser.shown_pages.host;
    page.tell(host, format!("globalThis.unblockZoom?.({by})"));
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

pub(crate) fn node(colors: Colors, view: Rc<Motion>) -> HostNode {
    HostNode::new("htmlPage", move |args| {
        let (id, page) = mount(args, &colors, &view)?;
        let keeps = if args.flag("dialog") {
            dialog_key
        } else {
            app_key
        };
        let (w, h) = page.borrow().size;
        let h = if page.borrow().failed && !page.borrow().fills {
            LEAST_HEIGHT
        } else {
            h
        };
        let (shared, surface_key) = (page.clone(), key(&id));
        let seen = Rc::downgrade(&page);
        let colors = colors.clone();
        let page = page.borrow();
        Ok(el()
            .key(format!("html-page-frame-{id}"))
            .w_full()
            .max_w(w)
            .h(h)
            .drawn_rect_into(&page.place)
            .on_intersection_any(IntersectionSpec::new(), move |entry, tx| {
                if let Some(page) = seen.upgrade() {
                    page.borrow_mut().in_view = entry.is_intersecting;
                    crate::browser_surface::wake();
                }
                tx.live_only();
            })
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
                let host = &window.browser.shown_pages.host;
                host.set_color_scheme(
                    palette["bg-base"].luminance() < palette["text-strong"].luminance(),
                );
                host.set_render_tier(cx.render_tier());
                // A model is moved with the right button, which only clicks in a page.
                let drags = shared
                    .borrow()
                    .is_model()
                    .then_some(PointerButton::Secondary);
                let (wheeled, pinched) = (Rc::downgrade(&shared), Rc::downgrade(&shared));
                host.surface_el_with_read(
                    surface_key.clone(),
                    tab,
                    cx.env().scale,
                    1.,
                    |window: &Window| &window.browser.shown_pages.host,
                    |window: &mut Window| &mut window.browser.shown_pages.host,
                    |window: &mut Window, tab| {
                        window.browser.shown_pages.host.focus_tab(tab);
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
                .pointer_buttons(drags)
                .on_magnify(move |window: &mut Window, event: MagnifyEvent, tx| {
                    pinched.upgrade().is_some_and(|page| {
                        let page = page.borrow();
                        let by = 1. / (1. + event.delta).max(0.1);
                        page.is_model() && zoom_model(window, &page, by, tx)
                    })
                })
            }))
    })
    .props(|name| {
        matches!(
            name,
            "id" | "title"
                | "html"
                | "path"
                | "model"
                | "wheelZooms"
                | "fills"
                | "revision"
                | "width"
                | "height"
                | "maxHeight"
                | "zoom"
                | "sans"
                | "mono"
                | "dialog"
                | "onOpenHere"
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
