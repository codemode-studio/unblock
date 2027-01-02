use crate::kernel::{Event, Kernel, is_sidebar};
use crate::keymap::Keymap;
use crate::{
    markdown::{self, LightboxImage},
    theme::{Palette, Theme},
    view::{Reach, View},
    views::{Source, ViewSources, app_view, extension_view},
};
use rune::{AppSpec, Chrome, Cx, El, memo::memo};
use rune_psychoscript::{Data, HostNode, Sources};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    rc::Rc,
    sync::Arc,
};

const PERF_WINDOW: usize = 120;
const FPS_WINDOW: usize = 300;
const RPC_LOG_CAP: usize = 25;

struct StreamStat {
    request_id: String,
    stream_id: String,
    chunks: u64,
}

struct InFlightStat {
    command: String,
    started_at: rune::time::Instant,
}

struct RpcLogStat {
    id: String,
    command: String,
    latency_ms: f64,
    ok: bool,
    error: Option<String>,
}

#[derive(Default)]
struct DevTelemetry {
    frame_count: u64,
    skipped_frames: u64,
    frame_ms: std::collections::VecDeque<f64>,
    frame_times: std::collections::VecDeque<rune::time::Instant>,
    present_times: std::collections::VecDeque<rune::time::Instant>,
    last_poll_t: Option<f64>,
    hud_visible: bool,
    menu_perf_visible: bool,
    hud_rev: u64,
    menu_rev: u64,
    last_hud_push: Option<rune::time::Instant>,
    hud_settle_pending: bool,
    self_hud_tick: bool,
    last_frame_ms: f64,
    max_frame_ms: f64,
    shell_draw_ms: f64,
    thread_draw_ms: f64,
    last_rss: Option<(rune::time::Instant, Option<u64>)>,
    streams: std::collections::BTreeMap<String, StreamStat>,
    in_flight: std::collections::HashMap<String, InFlightStat>,
    recent: std::collections::VecDeque<RpcLogStat>,
    total_sent: u64,
    total_errors: u64,
}

impl DevTelemetry {
    fn record_present(&mut self, t: f64, now: rune::time::Instant) -> bool {
        if self.self_hud_tick {
            self.self_hud_tick = false;
            self.last_poll_t = Some(t);
            return false;
        }
        if self.last_poll_t == Some(t) {
            return false;
        }
        self.last_poll_t = Some(t);
        if self.present_times.len() >= FPS_WINDOW {
            self.present_times.pop_front();
        }
        self.present_times.push_back(now);
        true
    }

    fn record_frame(&mut self, elapsed_ms: f64, rebuilt: bool, now: rune::time::Instant) {
        self.frame_count = self.frame_count.wrapping_add(1);
        if !rebuilt {
            self.skipped_frames = self.skipped_frames.wrapping_add(1);
        }
        self.last_frame_ms = elapsed_ms;
        if elapsed_ms > self.max_frame_ms {
            self.max_frame_ms = elapsed_ms;
        }
        if self.frame_ms.len() >= PERF_WINDOW {
            self.frame_ms.pop_front();
        }
        self.frame_ms.push_back(elapsed_ms);
        if self.frame_times.len() >= FPS_WINDOW {
            self.frame_times.pop_front();
        }
        self.frame_times.push_back(now);
    }

    fn p95_frame_ms(&self) -> f64 {
        if self.frame_ms.is_empty() {
            return 0.;
        }
        let mut sorted: Vec<f64> = self.frame_ms.iter().copied().collect();
        sorted.sort_by(|a, b| a.total_cmp(b));
        let idx = ((sorted.len() as f64 * 0.95).ceil() as usize)
            .saturating_sub(1)
            .min(sorted.len() - 1);
        sorted[idx]
    }

    fn fps(&self, now: rune::time::Instant) -> (f64, bool) {
        let samples = if !self.present_times.is_empty() {
            &self.present_times
        } else {
            &self.frame_times
        };
        let Some(&latest) = samples.back() else {
            return (0., true);
        };
        if now.saturating_duration_since(latest) > std::time::Duration::from_millis(550) {
            return (0., true);
        }
        let cutoff = now
            .checked_sub(std::time::Duration::from_secs(1))
            .unwrap_or(now);
        let recent: Vec<rune::time::Instant> =
            samples.iter().copied().filter(|t| *t >= cutoff).collect();
        if recent.len() < 2 {
            return (0., true);
        }
        let span = recent
            .last()
            .unwrap()
            .saturating_duration_since(*recent.first().unwrap())
            .as_secs_f64();
        if span >= 0.005 {
            (((recent.len() - 1) as f64 / span).min(240.), false)
        } else {
            (recent.len() as f64, false)
        }
    }

    fn rss_mb(&mut self, now: rune::time::Instant) -> Option<f64> {
        if let Some((at, cached)) = self.last_rss
            && now.saturating_duration_since(at) < std::time::Duration::from_millis(500)
        {
            return cached.map(|kb| kb as f64 / 1024.);
        }
        let kb = read_rss_kb();
        self.last_rss = Some((now, kb));
        kb.map(|v| v as f64 / 1024.)
    }

    fn record_outgoing(&mut self, frame: &serde_json::Value) {
        let method = frame["method"].as_str();
        if method == Some("@effect/rpc/Interrupt") {
            if let Some(req_id) = frame["params"]["requestId"].as_str() {
                self.streams.remove(req_id);
                self.in_flight.remove(req_id);
            }
            return;
        }
        if matches!(method, Some("@effect/rpc/Ack" | "@effect/rpc/Pong")) {
            return;
        }
        let Some(id) = frame["id"].as_str() else {
            return;
        };
        if matches!(method, Some("stream.subscribe" | "extension.watch")) {
            let stream_id = frame["params"]["id"]
                .as_str()
                .or(method)
                .unwrap_or("stream")
                .to_owned();
            self.streams.insert(
                id.to_owned(),
                StreamStat {
                    request_id: id.to_owned(),
                    stream_id,
                    chunks: 0,
                },
            );
            return;
        }
        let command = if method == Some("command.invoke") {
            frame["params"]["id"]
                .as_str()
                .unwrap_or("command.invoke")
                .to_owned()
        } else {
            method.unwrap_or("rpc").to_owned()
        };
        self.total_sent = self.total_sent.wrapping_add(1);
        self.in_flight.insert(
            id.to_owned(),
            InFlightStat {
                command,
                started_at: rune::time::Instant::now(),
            },
        );
    }

    fn record_incoming(&mut self, frame: &Data) {
        let Some(id) = frame.get("id").as_str() else {
            return;
        };
        if matches!(frame.get("chunk"), Data::Bool(true)) {
            if let Some(stream) = self.streams.get_mut(id) {
                stream.chunks = stream.chunks.wrapping_add(1);
            } else if is_sidebar(id) {
                self.streams.insert(
                    id.to_owned(),
                    StreamStat {
                        request_id: id.to_owned(),
                        stream_id: "threads.sidebar".to_owned(),
                        chunks: 1,
                    },
                );
            }
            return;
        }
        self.streams.remove(id);
        let Some(req) = self.in_flight.remove(id) else {
            return;
        };
        let latency_ms = req.started_at.elapsed().as_secs_f64() * 1000.;
        let err = frame.get("error");
        let ok = matches!(err, Data::Nil);
        let error = if ok {
            None
        } else {
            self.total_errors = self.total_errors.wrapping_add(1);
            Some(summarize_rpc_error(err))
        };
        if self.recent.len() >= RPC_LOG_CAP {
            self.recent.pop_back();
        }
        self.recent.push_front(RpcLogStat {
            id: id.to_owned(),
            command: req.command,
            latency_ms,
            ok,
            error,
        });
    }

    fn clear_connection(&mut self) {
        self.streams.clear();
        self.in_flight.clear();
    }
}

fn summarize_rpc_error(err: &Data) -> String {
    if let Data::List(causes) = err.get("data") {
        for cause in causes {
            if cause.get("_tag").as_str() == Some("Fail") {
                let inner = cause.get("error");
                if let Some(reason) = inner
                    .get("reason")
                    .as_str()
                    .or_else(|| inner.get("message").as_str())
                    .or_else(|| inner.get("_tag").as_str())
                {
                    return reason.to_owned();
                }
            }
        }
    }
    err.get("message")
        .as_str()
        .or_else(|| err.get("_tag").as_str())
        .unwrap_or("Failed")
        .to_owned()
}

fn read_rss_kb() -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let status = std::fs::read_to_string("/proc/self/status").ok()?;
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                return rest.split_whitespace().next()?.parse::<u64>().ok();
            }
        }
        None
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

pub struct Window {
    session: Option<crate::persistent::Session>,
    size: Option<crate::persistent::WindowSize>,
    pub(crate) kernel: Option<Kernel>,
    pub(crate) shell: View,
    rows: Rc<View>,
    hover: Hover,
    menu_hover: Option<MenuHover>,
    hints: Hints,
    deferred_frames: Vec<(u8, rune_psychoscript::Press)>,
    focused_row: Option<String>,
    pub(crate) primary: bool,
    pub(crate) text_fields: std::collections::HashMap<String, rune::TextEdit>,
    /// The composer cleared last by Discard draft, for Undo.
    discarded: HashMap<String, rune::TextEdit>,
    patched: std::cell::Cell<(u64, f64)>,
    side: SideView,
    lightbox: Option<LightboxImage>,
    pub(crate) popup: Option<rune::PopupMenuRequest>,
    lightbox_palette: Palette,
    image_revision: u64,
    dispatch_region: rune::RetainedRegion,
    has_retained_slots: bool,
    system_dark: std::cell::Cell<Option<bool>>,
    window_focused: std::cell::Cell<bool>,
    focused_at: std::cell::Cell<Option<rune::time::Instant>>,
    watched: std::cell::Cell<bool>,
    notifications: Rc<dyn crate::notifications::NotificationSink>,
    pending_fonts: Option<(String, String)>,
    quit_requested: bool,
    developer_tools: Option<bool>,
    keymap: Keymap,
    shortcuts: Data,
    asked_shell_at: u64,
    notifications_drained_at: std::cell::Cell<u64>,
    telemetry: std::cell::RefCell<DevTelemetry>,
    fixture: Option<Fixture>,
    edits: Option<crate::views::Watch>,
    checkout: Option<Arc<Path>>,
    wake: Option<rune::Waker>,
    pending_switch: Option<PendingSwitch>,
    inactive_spaces: HashMap<PathBuf, SpaceSnapshot>,
    space_generation: u64,
    pub(crate) browser: crate::browser_surface::Browser,
}

/// A second instance of the thread view, for the side chat open in the right panel beside its
/// thread. It loads with the first one opened.
#[derive(Default)]
struct SideView {
    view: std::cell::OnceCell<Rc<View>>,
    patched: std::cell::Cell<(u64, f64)>,
    /// On screen while a side chat is.
    region: rune::RetainedRegion,
    following: std::cell::Cell<bool>,
}

impl SideView {
    /// Stops the view from following a side chat nobody sees any more, and says whether it did.
    /// Drawing the side chat again resumes.
    fn rest_unseen(&self) -> bool {
        if !self.following.get() || self.region.is_mounted() {
            return false;
        }
        self.following.set(false);
        if let Some(view) = self.view.get()
            && let Err(error) = view.script.call("rest", [])
        {
            eprintln!("side chat: {}", error.message);
        }
        true
    }
}

/// Starts the id of each request the side chat's view makes, whose own ids are the thread view's too.
const SIDE_REQUEST: &str = "side:";

enum SpaceSnapshot {
    File(PathBuf),
    InMemory {
        navigation: Data,
        drafts: crate::persistent::Drafts,
    },
}

struct PendingSwitch {
    target_id: String,
    next: Box<Window>,
    deadline: Option<rune::time::Instant>,
}

/// What a fixture window gave its views at launch, kept to give again to a view reloaded from its checkout.
struct Fixture {
    rows: Vec<Data>,
    shell: Vec<Data>,
}

#[derive(Clone, Copy)]
enum Loaded {
    Shell,
    Rows,
}

/// Which view a result came from, when it names a draft to put back.
#[derive(Clone, Copy)]
enum Drafts {
    Thread,
    Side,
}

const SHORTCUTS_STREAM: &str = "app:shortcuts";

#[derive(Default)]
struct Hover {
    target: Option<String>,
    shown: Option<String>,
    due: Option<f64>,
    origins: std::collections::HashMap<String, f32>,
}

struct MenuHover {
    row: Rc<str>,
    due: f64,
    press: rune_psychoscript::Press,
}

/// The commands whose shortcuts show while their modifiers are held.
#[derive(Default)]
struct Hints {
    commands: Vec<String>,
    next: Option<(f64, rune::Mods)>,
}

/// How long modifiers are held before their shortcuts show, so a quick shortcut never flashes them.
const HINT_DELAY: f64 = 0.2;
const WATCHED_AFTER_USE: std::time::Duration = std::time::Duration::from_secs(60);

const HINT_WAKE: rune::WakeKey = rune::WakeKey::new(0x6869_6e74);
const SWITCH_WAKE: rune::WakeKey = rune::WakeKey::new(0x7377_6974);
const MENU_WAKE: rune::WakeKey = rune::WakeKey::new(0x6d65_6e75);

impl Window {
    pub(crate) fn open_lightbox(&mut self, image: LightboxImage, tx: &mut rune::Tx) {
        self.lightbox = Some(image);
        tx.instant();
    }

    pub(crate) fn close_lightbox(&mut self, tx: &mut rune::Tx) {
        if self.lightbox.take().is_some() {
            tx.instant();
        } else {
            tx.live_only();
        }
    }

    pub(crate) fn hover_menu_item(
        &mut self,
        row: &Rc<str>,
        press: &rune_psychoscript::Press,
        delay: f64,
        tx: &mut rune::Tx,
    ) {
        let due = tx.clock() + delay;
        tx.wake_at_key(MENU_WAKE, due);
        self.menu_hover = Some(MenuHover {
            row: row.clone(),
            due,
            press: press.clone(),
        });
        tx.live_only();
    }

    pub(crate) fn leave_menu_item(&mut self, row: &str, tx: &mut rune::Tx) {
        if self
            .menu_hover
            .as_ref()
            .is_some_and(|hover| &*hover.row == row)
        {
            self.cancel_menu_hover(tx);
        }
        tx.live_only();
    }

    pub(crate) fn cancel_menu_hover(&mut self, tx: &mut rune::Tx) {
        if self.menu_hover.take().is_some() {
            tx.cancel_wake(MENU_WAKE);
        }
    }

    fn hold_modifiers(&mut self, mods: rune::Mods, tx: &mut rune::Tx) {
        let released = mods == rune::Mods::NONE;
        let delay = if released || !self.hints.commands.is_empty() {
            0.
        } else {
            HINT_DELAY
        };
        let due = tx.clock() + delay;
        self.hints.next = Some((due, mods));
        tx.wake_at_key(HINT_WAKE, due);
    }

    /// Shows the shortcuts of modifiers held long enough. Answers whether that changed any.
    fn show_hints(&mut self, t: f64, tx: &rune::Tx) -> bool {
        let Some((_, mods)) = self.hints.next.take_if(|(due, _)| t >= *due) else {
            return false;
        };
        let context = |name: &str| self.shortcut_condition(name, tx);
        let commands = if self.behind_modal() || context("terminalFocus") {
            Vec::new()
        } else {
            self.keymap.within_reach(mods, &context)
        };
        let changed = self.hints.commands != commands;
        self.hints.commands = commands;
        changed
    }

    fn behind_modal(&self) -> bool {
        self.lightbox.is_some() || self.views().any(View::modal_open)
    }

    pub(crate) fn defer_to_next_frame(
        &mut self,
        press: rune_psychoscript::Press,
        tx: &mut rune::Tx,
    ) {
        self.deferred_frames.push((0, press));
        tx.wake_at(tx.clock());
        tx.live_only();
    }

    pub(crate) fn defer_after_frame(&mut self, press: rune_psychoscript::Press, tx: &mut rune::Tx) {
        self.deferred_frames.push((1, press));
        tx.wake_at(tx.clock() + 1. / 120.);
    }

    pub(crate) fn row_focused(&mut self, tx: &mut rune::Tx) {
        self.focused_row = tx.focused().map(str::to_owned);
        tx.live_only();
    }

    pub(crate) fn resume_list(
        &self,
        query: &str,
        event: &rune::KeyEvent,
        tx: &mut rune::Tx,
    ) -> bool {
        let direction = match event.key {
            rune::Key::Down => 1.,
            rune::Key::Up => -1.,
            _ => return false,
        };
        let Some(id) = &self.focused_row else {
            return false;
        };
        let Some(Ok(Data::String(key))) = self
            .shell
            .eval(query, &[Data::String(id.clone()), Data::Number(direction)])
        else {
            return false;
        };
        tx.scroll_into_view(key.clone());
        tx.focus_when_shown(key, true);
        true
    }

    fn patch_sidebar(&self) {
        if let Some(side) = self.side.view.get() {
            self.patch_from(side, &self.side.patched);
        }
        self.patch_from(&self.rows, &self.patched);
    }

    /// Hands the shell what `view` changed since it last did.
    fn patch_from(&self, view: &View, patched: &std::cell::Cell<(u64, f64)>) {
        let (seen, applied) = patched.get();
        if view.script.version() == seen {
            return;
        }
        let mut now = applied;
        if let Some(Ok(Data::Map(mut changes))) = view.eval("changes", &[Data::Number(applied)]) {
            let version = match changes.get("version") {
                Some(Data::Integer(version)) => *version as f64,
                Some(Data::Number(version)) => *version,
                _ => applied,
            };
            if let Some(Data::Map(patches)) = changes.get("patches") {
                for (thread, patch) in patches {
                    if let quoted @ Data::Map(_) = patch.get("quoted") {
                        let quote = [Data::String(thread.clone()), quoted.clone()];
                        if let Err(error) = self.rows.script.call("quote", quote) {
                            eprintln!("quote: {}", error.message);
                        }
                    }
                }
            }
            match changes
                .remove("patches")
                .map(|p| self.shell.script.query("patch", [p]))
            {
                Some(Ok(_)) => now = version,
                Some(Err(error)) => eprintln!("patch: {}", error.message),
                None => {}
            }
        }
        patched.set((view.script.version(), now));
    }

    pub(crate) fn origin_moved(&mut self, key: &str, y: f32) -> bool {
        self.hover
            .origins
            .insert(key.to_owned(), y)
            .is_some_and(|old| old != y)
    }

    pub(crate) fn dismiss_preview(&mut self, tx: &mut rune::Tx) {
        if self.clear_preview() {
            tx.instant();
        } else {
            tx.live_only();
        }
    }

    pub(crate) fn clear_preview(&mut self) -> bool {
        self.hover.target = None;
        self.hover.due = None;
        self.hover.shown.take().is_some()
    }

    pub(crate) fn leave(&mut self, id: &str, delay: f64, tx: &mut rune::Tx, live_only: bool) {
        if self.hover.target.as_deref() == Some(id) {
            self.hover.target = None;
            self.hover.due = self.hover.shown.as_ref().map(|_| tx.clock() + delay);
            if let Some(due) = self.hover.due {
                tx.wake_at(due);
            }
        }
        if live_only {
            tx.live_only();
        }
    }

    pub(crate) fn hover(&mut self, id: &str, open: f64, switch: f64, tx: &mut rune::Tx) {
        if self.hover.target.as_deref() == Some(id) {
            return tx.live_only();
        }
        self.hover.target = Some(id.to_owned());
        self.hover.due = match self.hover.shown.as_deref() {
            Some(shown) if shown == id => None,
            Some(_) => Some(tx.clock() + switch),
            None => Some(tx.clock() + open),
        };
        if let Some(due) = self.hover.due {
            tx.wake_at(due);
        }
        tx.live_only();
    }
}

fn source_control_views(sources: ViewSources) -> ViewSources {
    sources
        .with("avatars.js", extension_view!("source-control/views/avatars.js"))
        .with("issue.js", extension_view!("source-control/views/issue.js"))
        .with(
            "pull-request.js",
            extension_view!("source-control/views/pull-request.js"),
        )
        .with(
            "review-actions.js",
            extension_view!("source-control/views/review-actions.js"),
        )
        .with(
            "review-items.js",
            extension_view!("source-control/views/review-items.js"),
        )
        .with(
            "build-issue.js",
            extension_view!("source-control/views/build-issue.js"),
        )
}

fn thread_sources(entry: Source) -> ViewSources {
    source_control_views(ViewSources::single(entry))
        .with("terminal.js", extension_view!("terminal/views/terminal.js"))
        .with("files.js", extension_view!("projects/views/files.js"))
        .with("code.js", extension_view!("projects/views/code.js"))
        .with("diff.js", extension_view!("git/views/diff.js"))
        .with("thread.js", extension_view!("threads/views/thread.js"))
        .with("preview.js", extension_view!("threads/views/preview.js"))
        .with("header.js", extension_view!("threads/views/header.js"))
        .with("gallery.js", extension_view!("threads/views/gallery.js"))
        .with(
            "gallery-lists.js",
            extension_view!("threads/views/gallery-lists.js"),
        )
        .with(
            "context-tab.js",
            extension_view!("threads/views/context-tab.js"),
        )
        .with("media.js", extension_view!("threads/views/media.js"))
        .with(
            "shown-files.js",
            extension_view!("threads/views/shown-files.js"),
        )
        .with("line.js", extension_view!("threads/views/line.js"))
        .with("request.js", extension_view!("threads/views/request.js"))
        .with(
            "citations.js",
            extension_view!("threads/views/citations.js"),
        )
        .with(
            "page-notes.js",
            extension_view!("threads/views/page-notes.js"),
        )
        .with("secrets.js", extension_view!("threads/views/secrets.js"))
        .with(
            "references.js",
            extension_view!("threads/views/references.js"),
        )
        .with("tags.js", extension_view!("threads/views/tags.js"))
        .with(
            "bot-message.js",
            extension_view!("threads/views/bot-message.js"),
        )
        .with(
            "bot-waiting.js",
            extension_view!("threads/views/bot-waiting.js"),
        )
        .with(
            "bot-moving.js",
            extension_view!("threads/views/bot-moving.js"),
        )
        .with(
            "cloud-start.js",
            extension_view!("ssh/views/cloud-start.js"),
        )
        .with("dock.js", extension_view!("threads/views/dock.js"))
        .with("queue.js", extension_view!("threads/views/queue.js"))
        .with(
            "queued-edit.js",
            extension_view!("threads/views/queued-edit.js"),
        )
        .with("island.js", extension_view!("threads/views/island.js"))
        .with("events.js", extension_view!("threads/views/events.js"))
        .with(
            "subagents.js",
            extension_view!("threads/views/subagents.js"),
        )
        .with("pickers.js", extension_view!("threads/views/pickers.js"))
        .with(
            "checkpoints.js",
            extension_view!("threads/views/checkpoints.js"),
        )
        .with(
            "usage-limits.js",
            extension_view!("threads/views/usage-limits.js"),
        )
}

fn shell_sources(sources: impl Into<ViewSources>) -> ViewSources {
    sources
        .into()
        .with("rpc.js", app_view!("rpc.js"))
        .with("remote.js", app_view!("remote.js"))
        .with("developer.js", app_view!("shell/developer.js"))
        .with("panel.js", app_view!("shell/panel.js"))
        .with("sidebar.js", app_view!("shell/sidebar.js"))
}

fn desktop() -> ViewSources {
    ViewSources::single(app_view!("shell/window.js"))
}

fn init() -> Window {
    with_shell(desktop())
}

pub fn with_shell(sources: impl Into<ViewSources>) -> Window {
    Window::new(
        shell_sources(sources),
        serde_json::from_str(include_str!("../fixtures/threads.sidebar.json"))
            .expect("threads.sidebar"),
        serde_json::from_str(include_str!("../fixtures/bots.list.json")).expect("bots.list"),
    )
}

#[derive(Default)]
struct RetainedSlot {
    region: rune::RetainedRegion,
    key: String,
    input: Data,
    revision: u64,
}

struct StreamCache {
    vm_id: Option<u64>,
    drawing: String,
}

fn slot_node(
    rows: Rc<View>,
    resolve: impl Fn(&str, &str, &[Data], &View) -> Result<El, String> + 'static,
) -> HostNode {
    let resolve = Rc::new(resolve);
    let slots: Rc<std::cell::RefCell<HashMap<String, RetainedSlot>>> =
        Rc::new(std::cell::RefCell::new(HashMap::new()));
    HostNode::new("slot", move |args| {
        let key = args
            .string("id")
            .filter(|id| !id.is_empty())
            .ok_or("Missing slot id")?;
        let Some(input @ Data::Map(_)) = args.data("input") else {
            return Err("Expected a slot input object".into());
        };
        let name = args.string("name").ok_or("Unknown slot")?;
        let container = match name {
            "thread.header" => Some(
                rune::row()
                    .key("slot-thread-header")
                    .grow(1.)
                    .min_w(0.)
                    .center_y()
                    .instant_changes()
                    .transition(rune::Transition::none()),
            ),
            "thread.content" | "thread.draft" | "thread.side" | "panel.right" => Some(
                rune::col()
                    .key(format!("slot-{name}"))
                    .w_full()
                    .grow(1.)
                    .min_h(0.)
                    .instant_changes()
                    .transition(rune::Transition::none()),
            ),
            "sidebar.thread-menu" => Some(
                rune::col()
                    .key("slot-sidebar-thread-menu")
                    .instant_changes()
                    .transition(rune::Transition::none()),
            ),
            _ => None,
        };
        if let Some(container) = container {
            let mut map = slots.borrow_mut();
            let slot = map.entry(name.to_owned()).or_default();
            if slot.key != key || slot.input != input {
                slot.key = key.to_owned();
                slot.input = input.clone();
                slot.revision = slot.revision.wrapping_add(1);
            }
            let asked = slot.revision;
            let side = name == "thread.side";
            let streams = side || name == "thread.content";
            let memo_key = format!("slot-memo-{name}");
            let name = name.to_owned();
            let key = key.to_owned();
            let resolve = resolve.clone();
            let last_stream: Rc<std::cell::RefCell<Option<StreamCache>>> =
                Rc::new(std::cell::RefCell::new(None));
            let starting = side && matches!(input.get("tab").get("side").get("chat"), Data::Nil);
            let can_reuse_stream = streams
                && !starting
                && !matches!(input.get("draft"), Data::Bool(true))
                && !matches!(input.get("thread"), Data::Nil);
            return Ok(
                container.retained(&slot.region, move |window: &Window, cx| {
                    let view = if side {
                        window.side_view()
                    } else {
                        &window.rows
                    };
                    let structure = view.structure();
                    let motion = view.motion.revision();
                    let reduced = cx.is_reduced_motion();
                    let version = if streams {
                        view.script.version()
                    } else {
                        structure
                    };
                    memo(
                        &memo_key,
                        (
                            window.space_generation,
                            asked,
                            &key,
                            version,
                            motion,
                            reduced,
                        ),
                        || {
                            let mut args = if streams {
                                let drawing = format!("{asked}:{structure}:{motion}:{reduced}");
                                let vm_id = view.script.vm_id();
                                let reuse = can_reuse_stream
                                    && last_stream.borrow().as_ref().is_some_and(|prev| {
                                        prev.vm_id == vm_id && prev.drawing == drawing
                                    });
                                if reuse {
                                    vec![Data::Nil, Data::String(drawing)]
                                } else {
                                    *last_stream.borrow_mut() =
                                        can_reuse_stream.then(|| StreamCache {
                                            vm_id,
                                            drawing: drawing.clone(),
                                        });
                                    vec![input.clone(), Data::String(drawing)]
                                }
                            } else {
                                vec![input.clone()]
                            };
                            if !streams {
                                args.truncate(1);
                            }
                            let child =
                                resolve(&name, &key, &args, view).unwrap_or_else(|_| rune::el());
                            let drawn = match name.as_str() {
                                "thread.header" => rune::row()
                                    .grow(1.)
                                    .min_w(0.)
                                    .center_y()
                                    .instant_changes()
                                    .transition(rune::Transition::none())
                                    .child(child),
                                "thread.content" | "thread.draft" | "thread.side"
                                | "panel.right" => rune::col()
                                    .w_full()
                                    .grow(1.)
                                    .min_h(0.)
                                    .instant_changes()
                                    .transition(rune::Transition::none())
                                    .child(child),
                                _ => rune::col()
                                    .instant_changes()
                                    .transition(rune::Transition::none())
                                    .child(child),
                            };
                            if !side {
                                return drawn;
                            }
                            window.side.following.set(true);
                            let mark = rune::el().absolute(0., 0.);
                            drawn.child(
                                mark.retained(&window.side.region, |_: &Window, _| rune::el()),
                            )
                        },
                    )
                }),
            );
        }
        resolve(name, key, &[input], &rows)
    })
    .props(|p| matches!(p, "name" | "id" | "input"))
}

impl Window {
    pub(crate) fn views(&self) -> impl Iterator<Item = &View> {
        let side = self.side.view.get().map(|view| &**view);
        [&self.shell, &*self.rows].into_iter().chain(side)
    }

    /// The side chat's view, loaded as the thread view was and given what that one was told since.
    fn side_view(&self) -> &Rc<View> {
        self.side.view.get_or_init(|| {
            let sources = live_thread_sources()
                .with("ui.js", app_view!("side-ui.js"))
                .from_checkout(self.checkout.clone());
            let view = View::load("side chat", sources, Theme::fixture(), None);
            let told = view
                .follow_look(&self.rows)
                .and_then(|()| view.script.call("shortcuts", [self.shortcuts.clone()]));
            if let Err(error) = told {
                eprintln!("side chat: {}", error.message);
            }
            if let Some(wake) = &self.wake {
                view.script.set_waker(wake.clone());
            }
            Rc::new(view)
        })
    }

    /// The conversation views, the one the focus is in first.
    fn conversations(&self, tx: &rune::Tx) -> impl Iterator<Item = &View> {
        let side = self.side.view.get().map(|view| &**view);
        let focused = tx.focus_within("side-chat");
        let (first, last) = if focused { (side, None) } else { (None, side) };
        first.into_iter().chain([&*self.rows]).chain(last)
    }

    fn new(sources: ViewSources, sidebar: serde_json::Value, bots: serde_json::Value) -> Self {
        let session =
            serde_json::from_str(include_str!("../fixtures/session.json")).expect("session");
        let providers = serde_json::from_str(include_str!("../fixtures/threads.providers.json"))
            .expect("providers");
        Self::fixture(sources, sidebar, bots, session, Data::from_json(&providers))
    }

    fn fixture(
        sources: ViewSources,
        sidebar: serde_json::Value,
        bots: serde_json::Value,
        session: serde_json::Value,
        providers: Data,
    ) -> Self {
        for project in sidebar["projects"].as_array().into_iter().flatten() {
            if let (Some(root), Some(favicon)) = (
                project["workspaceRoot"].as_str(),
                project["faviconPath"].as_str(),
            ) {
                let worktrees = sidebar["rows"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|row| row["projectId"] == project["id"])
                    .filter_map(|row| row["worktreePath"].as_str());
                for folder in std::iter::once(root).chain(worktrees) {
                    crate::images::serve_fixture_file(
                        std::path::Path::new(folder).join("public/favicon.png"),
                        favicon.to_owned(),
                    );
                }
            }
        }
        let theme = Theme::fixture();
        let checkout = sources.checkout();
        let rows = Rc::new(View::load(
            "threads",
            thread_sources(extension_view!("threads/views/row.js"))
                .with("workspace.js", app_view!("workspace.js"))
                .with(
                    "source-control-fixture.js",
                    app_view!("source-control-fixture.js"),
                )
                .with(
                    "linked.js",
                    extension_view!("source-control/views/linked.js"),
                )
                .with(
                    "preview-page.js",
                    include_str!("../fixtures/preview-page.js"),
                )
                .with("browser.js", extension_view!("browser/views/browser.js"))
                .with(
                    "browser-comments.js",
                    extension_view!("browser/views/comments.js"),
                )
                .with(
                    "browser-address.js",
                    extension_view!("browser/views/address.js"),
                )
                .with(
                    "browser-devices.js",
                    extension_view!("browser/views/devices.js"),
                )
                .with(
                    "browser-size.js",
                    extension_view!("browser/views/size.js"),
                )
                .with("terminal-fixture.js", app_view!("terminal-fixture.js"))
                .with("rpc.js", app_view!("rpc.js"))
                .with("remote.js", app_view!("remote.js"))
                .from_checkout(checkout.clone()),
            theme,
            None,
        ));
        let transcripts: serde_json::Value =
            serde_json::from_str(include_str!("../fixtures/threads.thread.json"))
                .expect("threads.thread");
        let changes: serde_json::Value =
            serde_json::from_str(include_str!("../fixtures/git.diff.json")).expect("diff fixtures");
        let panels = [
            (
                "terminals",
                include_str!("../fixtures/terminal.sessions.json"),
            ),
            ("reviews", include_str!("../fixtures/source-control.json")),
            ("projects", include_str!("../fixtures/projects.files.json")),
            ("media", include_str!("../fixtures/threads.media.json")),
            (
                "contexts",
                include_str!("../fixtures/threads.context.json"),
            ),
            (
                "revisions",
                include_str!("../fixtures/git.fileContents.json"),
            ),
        ]
        .into_iter()
        .map(|(key, json)| {
            (
                key.to_owned(),
                Data::from_json(&serde_json::from_str(json).expect(key)),
            )
        })
        .collect();
        let threads = vec![
            Data::from_json(&transcripts),
            Data::from_json(&session),
            Data::from_json(&changes),
            Data::Map(panels),
        ];
        if let Err(error) = rows.script.call("initialize", threads.clone()) {
            eprintln!("threads initialize: {}", error.message);
        }
        let [machine, spaces] = [
            include_str!("../fixtures/machines.status.json"),
            include_str!("../fixtures/spaces.list.json"),
        ]
        .map(|json| Data::from_json(&serde_json::from_str(json).expect("fixture snapshot")));
        let sidebar = Data::from_json(&sidebar);
        let review_links: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(include_str!(
                "../fixtures/source-control.json"
            ))
            .expect("reviews")
            .into_iter()
            .map(|(id, entry)| {
                let pr = entry.get("pullRequest").is_some_and(|v| !v.is_null());
                let issues = entry
                    .get("issues")
                    .and_then(|v| v.as_array())
                    .is_some_and(|list| !list.is_empty());
                (
                    id,
                    serde_json::json!({ "hasPullRequest": pr, "hasLinkedItems": pr || issues }),
                )
            })
            .collect();
        let data = vec![
            sidebar,
            providers.clone(),
            Data::from_json(&bots),
            spaces,
            Data::from_json(&session["now"]),
            Data::from_json(&session["previews"]),
            Data::from_json(&serde_json::Value::Object(review_links)),
        ];
        let slot = slot_node(rows.clone(), move |name, key, args, renderer| {
            let input = args[0].clone();
            match name {
                "sidebar.thread-row" => Ok(renderer.slot("render", key, &[input])),
                "sidebar.thread-menu" => Ok(renderer.slot("contextMenu", key, &[input])),
                "panel.right" => Ok(renderer.slot("panel", key, &[input])),
                "git.summary" => Ok(renderer.slot("summary", key, &[input])),
                "thread.header" => {
                    Ok(renderer.slot("header", key, &[input, machine.clone(), providers.clone()]))
                }
                "thread.content" => Ok(renderer.slot("thread", key, &[input, providers.clone()])),
                "thread.draft" => Ok(renderer.slot("draft", key, &[input, providers.clone()])),
                "sidebar.thread-preview" => {
                    Ok(renderer.slot("preview", key, &[input, machine.clone(), providers.clone()]))
                }
                _ => Err("Unknown slot".into()),
            }
        });
        let shell = View::load("shell", sources, theme, Some(slot));
        if let Err(error) = shell.script.call("initialize", data.clone()) {
            eprintln!("initialize: {}", error.message);
            if let Err(error) = shell.script.reload(shell.script.sources()) {
                eprintln!("reload: {}", error.message);
            }
        }
        let mut w = Self::from_views(shell, rows, None);
        w.has_retained_slots = true;
        w.fixture = checkout.map(|_| Fixture {
            rows: threads,
            shell: data,
        });
        w
    }

    fn from_views(shell: View, rows: Rc<View>, kernel: Option<Kernel>) -> Self {
        let mut window = Self::without_shortcuts(shell, rows, kernel);
        window.set_shortcuts(
            &serde_json::from_str(include_str!("../fixtures/shortcuts.bindings.json"))
                .expect("shortcuts.bindings"),
        );
        window
    }

    fn without_shortcuts(shell: View, rows: Rc<View>, kernel: Option<Kernel>) -> Self {
        Self {
            kernel,
            session: None,
            size: None,
            shell,
            rows,
            hover: Hover::default(),
            menu_hover: None,
            hints: Hints::default(),
            deferred_frames: Vec::new(),
            focused_row: None,
            primary: false,
            text_fields: Default::default(),
            discarded: HashMap::new(),
            patched: Default::default(),
            side: SideView::default(),
            lightbox: None,
            popup: None,
            lightbox_palette: Theme::fixture().palette(),
            image_revision: crate::images::revision(),
            dispatch_region: rune::RetainedRegion::new(),
            has_retained_slots: false,
            system_dark: Default::default(),
            window_focused: std::cell::Cell::new(true),
            focused_at: std::cell::Cell::new(Some(rune::time::Instant::now())),
            watched: std::cell::Cell::new(true),
            #[cfg(test)]
            notifications: Rc::new(crate::notifications::RecordingSink::default()),
            #[cfg(not(test))]
            notifications: crate::notifications::sink(),
            pending_fonts: None,
            quit_requested: false,
            developer_tools: None,
            keymap: Keymap::default(),
            shortcuts: Data::default(),
            asked_shell_at: u64::MAX,
            notifications_drained_at: std::cell::Cell::new(u64::MAX),
            telemetry: std::cell::RefCell::default(),
            fixture: None,
            edits: None,
            checkout: None,
            wake: None,
            pending_switch: None,
            inactive_spaces: HashMap::new(),
            space_generation: 0,
            browser: Default::default(),
        }
    }

    /// Takes the rules `shortcuts.list` answered and hands them to both views for their labels.
    fn set_shortcuts(&mut self, snapshot: &serde_json::Value) {
        match Keymap::from_snapshot(snapshot) {
            Ok(keymap) => self.keymap = keymap,
            Err(error) => return eprintln!("shortcuts: {error}"),
        }
        self.shortcuts = Data::from_json(snapshot);
        for view in self.views() {
            if let Err(error) = view.script.call("shortcuts", [self.shortcuts.clone()]) {
                eprintln!("shortcuts: {}", error.message);
            }
        }
    }

    pub(crate) fn shortcut_condition(&self, name: &str, tx: &rune::Tx) -> bool {
        match name {
            "isMac" => cfg!(target_os = "macos"),
            "isDesktop" => true,
            "editableFocus" => tx.text_focused(),
            name => self.views().any(|view| view.shortcut_condition(name, tx)),
        }
    }

    /// The command the app has for this key, or an empty name for one a view on screen takes itself.
    pub(crate) fn shortcut_for(&self, event: &rune::KeyEvent, tx: &rune::Tx) -> Option<String> {
        let context = |name: &str| self.shortcut_condition(name, tx);
        let bound = self.keymap.command(event, tx, &context).filter(|command| {
            self.conversations(tx)
                .chain([&self.shell])
                .any(|view| view.shortcut(command, Reach::Screen, tx).is_some())
        });
        bound.map(str::to_owned).or_else(|| {
            self.conversations(tx)
                .chain([&self.shell])
                .find_map(|view| view.own_key(event, Reach::Screen, tx))
                .map(|_| String::new())
        })
    }

    /// Runs `command` in the newest view within `reach` that handles it.
    fn run_command(&mut self, command: &str, reach: Reach, tx: &mut rune::Tx) -> bool {
        let Some(action) = self
            .conversations(tx)
            .chain([&self.shell])
            .find_map(|view| view.shortcut(command, reach, tx))
        else {
            return false;
        };
        let available = self
            .views()
            .flat_map(|view| view.shortcut_commands())
            .collect();
        action.run(command, available, self, tx);
        true
    }

    /// Runs the command the shell asked for since its last change, as the command palette does.
    fn run_requested(&mut self, tx: &mut rune::Tx) -> bool {
        let version = self.shell.script.version();
        if std::mem::replace(&mut self.asked_shell_at, version) == version {
            return false;
        }
        match self.shell.eval("takeCommand", &[]) {
            Some(Ok(Data::String(command))) => self.run_command(&command, Reach::Screen, tx),
            _ => false,
        }
    }
}

pub fn live(path: PathBuf) -> Window {
    connected_window(Kernel::new(path), None)
}

/// The files of the view that follows a kernel's threads.
fn live_thread_sources() -> ViewSources {
    thread_sources(extension_view!("threads/views/live.js"))
        .with("background.js", extension_view!("threads/views/background.js"))
        .with("context.js", extension_view!("threads/views/context.js"))
        .with(
            "draft-checkout.js",
            extension_view!("threads/views/draft-checkout.js"),
        )
        .with(
            "change-card.js",
            extension_view!("extensions/views/change-card.js"),
        )
        .with("session.js", extension_view!("terminal/views/session.js"))
        .with("device.js", extension_view!("device/views/device.js"))
        .with("device-tools.js", extension_view!("device/views/tools.js"))
        .with(
            "device-session.js",
            extension_view!("device/views/session.js"),
        )
        .with("browser.js", extension_view!("browser/views/browser.js"))
        .with(
            "browser-comments.js",
            extension_view!("browser/views/comments.js"),
        )
        .with(
            "browser-address.js",
            extension_view!("browser/views/address.js"),
        )
        .with(
            "browser-devices.js",
            extension_view!("browser/views/devices.js"),
        )
        .with(
            "browser-size.js",
            extension_view!("browser/views/size.js"),
        )
        .with(
            "browser-float.js",
            extension_view!("browser/views/float.js"),
        )
        .with(
            "browser-sign-in.js",
            extension_view!("browser/views/sign-in.js"),
        )
        .with(
            "browser-session.js",
            extension_view!("browser/views/session.js"),
        )
        .with(
            "linked.js",
            extension_view!("source-control/views/linked.js"),
        )
        .with("checkout.js", extension_view!("projects/views/checkout.js"))
        .with("commit.js", extension_view!("git/views/commit.js"))
        .with("changes.js", extension_view!("git/views/changes.js"))
        .with(
            "file-parts.js",
            extension_view!("projects/views/file-parts.js"),
        )
        .with(
            "pull-request-live.js",
            extension_view!("source-control/views/pull-request-live.js"),
        )
        .with(
            "attachments.js",
            extension_view!("threads/views/attachments.js"),
        )
        .with("rpc.js", app_view!("rpc.js"))
        .with("remote.js", app_view!("remote.js"))
}

fn connected_window(kernel: Kernel, checkout: Option<Arc<Path>>) -> Window {
    let theme = Theme::fixture();
    let rows = Rc::new(View::load(
        "threads",
        live_thread_sources().from_checkout(checkout.clone()),
        theme,
        None,
    ));
    let slot = slot_node(rows.clone(), |name, key, args, renderer| {
        let entry = match name {
            "sidebar.thread-row" => "render",
            "sidebar.thread-menu" => "contextMenu",
            "sidebar.thread-preview" => "preview",
            "thread.header" => "header",
            "thread.content" => "thread",
            "thread.side" => "sideChat",
            "panel.right" => "panel",
            _ => return Err("Unknown slot".into()),
        };
        Ok(renderer.slot(entry, key, args))
    });
    let shell = View::load(
        "shell",
        source_control_views(shell_sources(ViewSources::single(app_view!(
            "shell/live.js"
        ))))
        .with(
            "pull-request-live.js",
            extension_view!("source-control/views/pull-request-live.js"),
        )
        .with("add-project.js", app_view!("shell/add-project.js"))
        .with("inbox.js", app_view!("shell/inbox.js"))
        .with("pickers.js", extension_view!("threads/views/pickers.js"))
        .with("tags.js", extension_view!("threads/views/tags.js"))
        .with(
            "references.js",
            extension_view!("threads/views/references.js"),
        )
        .with("setup.js", extension_view!("threads/views/setup.js"))
        .with("terminal.js", extension_view!("terminal/views/terminal.js"))
        .with(
            "sign-in-terminal.js",
            extension_view!("threads/views/sign-in-terminal.js"),
        )
        .with(
            "agent-updates.js",
            extension_view!("threads/views/agent-updates.js"),
        )
        .with(
            "providers.js",
            extension_view!("threads/views/providers.js"),
        )
        .with(
            "usage-limits.js",
            extension_view!("threads/views/usage-limits.js"),
        )
        .with(
            "extensions.js",
            extension_view!("extensions/views/extensions.js"),
        )
        .with(
            "change-card.js",
            extension_view!("extensions/views/change-card.js"),
        )
        .with("code.js", extension_view!("extensions/views/code.js"))
        .with("machines.js", extension_view!("machines/views/machines.js"))
        .with("sync.js", extension_view!("sync/views/sync.js"))
        .with("sync-strings.js", extension_view!("sync/locales/en.json"))
        .with(
            "automations.js",
            extension_view!("automations/views/automations.js"),
        )
        .with(
            "automation-triggers.js",
            extension_view!("automations/views/triggers.js"),
        )
        .with(
            "automation-runs.js",
            extension_view!("automations/views/runs.js"),
        )
        .with(
            "automation-templates.js",
            extension_view!("automations/views/templates.js"),
        )
        .with(
            "ask-agent.js",
            extension_view!("automations/views/ask-agent.js"),
        )
        .with(
            "workflows.js",
            extension_view!("workflows/views/workflows.js"),
        )
        .with("workflow-run.js", extension_view!("workflows/views/run.js"))
        .with(
            "workflow-templates.js",
            extension_view!("workflows/views/templates.js"),
        )
        .with("spaces.js", extension_view!("spaces/views/spaces.js"))
        .with("usage.js", extension_view!("usage/views/usage.js"))
        .with("usage-parts.js", extension_view!("usage/views/usage-parts.js"))
        .with("usage-model.js", extension_view!("usage/views/usage-model.js"))
        .with(
            "avatar-picker.js",
            extension_view!("bots/views/avatar-picker.js"),
        )
        .with("new-bot.js", extension_view!("bots/views/new-bot.js"))
        .with("bot-homes.js", extension_view!("bots/views/homes.js"))
        .with("bot-moves.js", extension_view!("bots/views/moves.js"))
        .with("bot-routines.js", extension_view!("bots/views/routines.js"))
        .with(
            "bot-inspector.js",
            extension_view!("bots/views/inspector.js"),
        )
        .with(
            "bot-routine-modal.js",
            extension_view!("bots/views/routine-modal.js"),
        )
        .with(
            "bot-memory-modal.js",
            extension_view!("bots/views/memory-modal.js"),
        )
        .with(
            "threads-settings.js",
            extension_view!("threads/views/settings.js"),
        )
        .with(
            "snooze-options.js",
            extension_view!("threads/views/snooze-options.js"),
        )
        .with(
            "github-settings.js",
            extension_view!("github/views/settings.js"),
        )
        .with(
            "themes-settings.js",
            extension_view!("themes/views/settings.js"),
        )
        .with(
            "projects-settings.js",
            extension_view!("projects/views/settings.js"),
        )
        .with(
            "bots-settings.js",
            extension_view!("bots/views/settings.js"),
        )
        .with(
            "browser-sign-in.js",
            extension_view!("browser/views/sign-in.js"),
        )
        .with(
            "browser-settings.js",
            extension_view!("browser/views/settings.js"),
        )
        .with(
            "device-settings.js",
            extension_view!("device/views/settings.js"),
        )
        .with(
            "simlock-settings.js",
            extension_view!("simlock/views/settings.js"),
        )
        .with(
            "expo-simulators-settings.js",
            extension_view!("expo-simulators/views/settings.js"),
        )
        .with(
            "pool-settings.js",
            extension_view!("device/views/pool-settings.js"),
        )
        .with(
            "mcp-servers-settings.js",
            extension_view!("mcp-servers/views/settings.js"),
        )
        .with(
            "mcp-server-form.js",
            extension_view!("mcp-servers/views/server-form.js"),
        )
        .with(
            "shortcuts-settings.js",
            extension_view!("shortcuts/views/settings.js"),
        )
        .with("settings-views.js", app_view!("shell/settings-views.js"))
        .with("extension-views.js", app_view!("shell/extension-views.js"))
        .with("about.js", extension_view!("settings/views/about.js"))
        .with("settings.js", app_view!("shell/settings.js"))
        .with("palette.js", app_view!("shell/palette.js"))
        .with("updates.js", app_view!("shell/updates.js"))
        .with("drafts.js", app_view!("shell/drafts.js"))
        .with("project-icons.js", app_view!("shell/project-icons.js"))
        .with("machine-icons.js", app_view!("shell/machine-icons.js"))
        .with("workspace-pages.js", app_view!("shell/workspace-pages.js"))
        .from_checkout(checkout.clone()),
        theme,
        Some(slot),
    );
    let mut w = Window::from_views(shell, rows, Some(kernel));
    w.has_retained_slots = true;
    w.checkout = checkout;
    w
}

impl Window {
    fn open_link(&mut self, url: &str, tx: &mut rune::Tx) {
        let next = self
            .pending_switch
            .as_ref()
            .map(|switch| &switch.next.shell);
        let shell = next.unwrap_or(&self.shell);
        if let Err(error) = shell.script.call("openLink", [Data::String(url.into())]) {
            eprintln!("open link: {}", error.message);
        }
        tx.focus_window("main");
        tx.wake_at(tx.clock());
    }

    fn focus_changed(&self, focused: bool) {
        if self.kernel.is_none() {
            return;
        }
        let changed = self.window_focused.replace(focused) != focused;
        if changed {
            self.focused_at.set(focused.then(rune::time::Instant::now));
        }
        self.tell_watched();
        if changed && !focused {
            self.remember();
        }
    }

    /// Tells the shell whether someone is at this window. A computer left with it in front has nobody
    /// to see what it shows, so a notification has to reach them.
    fn tell_watched(&self) {
        let used_at = self.focused_at.get().max(rune::last_input());
        let watched = self.window_focused.get()
            && used_at.is_some_and(|at| at.elapsed() < WATCHED_AFTER_USE);
        if self.watched.replace(watched) != watched {
            let _ = self
                .shell
                .script
                .call("windowWatched", [Data::Bool(watched)]);
        }
    }

    fn drain_notifications(&self) {
        let shell_ver = self.shell.script.version();
        if self.notifications_drained_at.replace(shell_ver) != shell_ver
            && let Some(Ok(actions)) = self.shell.eval("drainNotifications", &[])
        {
            crate::notifications::apply(self.notifications.as_ref(), actions);
        }
    }

    pub(crate) fn dispatch(&self) {
        self.drain_notifications();
        let Some(kernel) = &self.kernel else {
            return;
        };
        let side = self.side.view.get();
        let versions = [
            self.shell.script.version(),
            self.rows.script.version(),
            side.map_or(0, |view| view.script.version()),
        ];
        let drawn = [
            self.shell.drawn(),
            self.rows.drawn(),
            side.map_or(0, |view| view.drawn()),
        ];
        let prev_versions = kernel.dispatch_at.get();
        let prev_drawn = kernel.dispatch_drawn.get();
        let [drain_shell, drain_rows, drain_side] = std::array::from_fn(|at| {
            prev_versions[at] != versions[at] || prev_drawn[at] != drawn[at]
        });
        if !drain_shell && !drain_rows && !drain_side {
            return;
        }
        if (drain_rows || drain_side) && self.session.is_some() {
            self.save_drafts();
        }
        if kernel.writer.is_some() {
            if drain_rows {
                self.drain_into(&self.rows, kernel, "");
            }
            if drain_shell {
                self.drain_into(&self.shell, kernel, "");
                if let Some(session) = &self.session
                    && let Some(Ok(Data::String(snapshot))) = self.shell.eval("session", &[])
                {
                    session.save(&snapshot);
                }
            }
            if let Some(side) = side.filter(|_| drain_side) {
                self.drain_into(side, kernel, SIDE_REQUEST);
            }
        }
        kernel.dispatch_at.set(versions);
        kernel.dispatch_drawn.set(drawn);
    }

    /// Lists what the composer `id` holds for the sidebar, and says whether that changed.
    fn list_draft(&self, id: &str) -> bool {
        const PREVIEW: usize = 200;
        let Some(draft) = id.strip_prefix("composer-") else {
            return false;
        };
        let preview = self.text_fields.get(id).and_then(|edit| {
            let start: String = edit.text.trim_start().chars().take(PREVIEW).collect();
            let words: Vec<_> = start.split_whitespace().collect();
            (!words.is_empty()).then(|| words.join(" "))
        });
        let mut drafts = self.shell.drafts.borrow_mut();
        if drafts.get(draft) == preview.as_ref() {
            return false;
        }
        match preview {
            Some(preview) => drafts.insert(draft.to_owned(), preview),
            None => drafts.remove(draft),
        };
        true
    }

    /// Lists what changed in the composers without being typed: a restored, moved or sent message.
    fn list_drafts(&self) {
        let listed: Vec<_> = self.shell.drafts.borrow().keys().cloned().collect();
        let gone = listed.iter().map(|id| format!("composer-{id}"));
        let ids: Vec<_> = gone.chain(self.text_fields.keys().cloned()).collect();
        let changed = ids.iter().filter(|id| self.list_draft(id)).count();
        if changed > 0 {
            self.shell.motion.invalidate();
        }
    }

    pub(crate) fn discard_draft(&mut self, id: &str) {
        let field = format!("composer-{id}");
        let offered = self
            .shell
            .script
            .query("discardedDrafts", [])
            .unwrap_or_else(|_| Data::List(Vec::new()));
        if let Data::List(offered) = &offered {
            self.discarded
                .retain(|id, _| offered.iter().any(|each| each.as_str() == Some(id)));
        }
        if let Some(edit) = self.text_fields.remove(&field) {
            self.discarded.insert(id.to_owned(), edit);
        }
        if let Err(error) = self
            .rows
            .script
            .call("discardDraft", [Data::String(id.to_owned()), offered])
        {
            eprintln!("discard draft: {}", error.message);
        }
    }

    pub(crate) fn undo_discard(&mut self, id: &str) {
        if let Some(edit) = self.discarded.remove(id) {
            self.text_fields.insert(format!("composer-{id}"), edit);
        }
        if let Err(error) = self
            .rows
            .script
            .call("undoDiscard", [Data::String(id.to_owned())])
        {
            eprintln!("undo discard: {}", error.message);
        }
    }

    /// Sends the calls the views made, even those that drew nothing since the last ones.
    pub(crate) fn dispatch_all(&self) {
        if let Some(kernel) = &self.kernel {
            kernel.dispatch_drawn.set([u64::MAX; 3]);
        }
        self.dispatch();
    }

    pub(crate) fn draft_changed(&self, id: &str) {
        self.list_draft(id);
        if let Some(session) = &self.session
            && id.starts_with("composer-")
            && let Some(edit) = self.text_fields.get(id)
        {
            session.edit(id, &crate::citation::message(edit));
        }
    }

    /// What the conversation views would lose on closing: messages on their way, files and choices.
    fn pending_drafts(&self) -> Option<serde_json::Value> {
        let of = |view: &View| match view.eval("draftState", &[]) {
            Some(Ok(pending)) => Some(pending.to_json()),
            _ => None,
        };
        let mut pending = of(&self.rows)?;
        if let Some(mut side) = self.side.view.get().and_then(|view| of(view)) {
            pending["sideSends"] = side["sends"].take();
            pending["sideFiles"] = side["files"].take();
        }
        Some(pending)
    }

    fn save_drafts(&self) {
        let Some(session) = &self.session else { return };
        let Some(pending) = self.pending_drafts() else {
            return;
        };
        session.update(|state| {
            let mut changed = state.pending != pending;
            state.pending = pending;
            state.text.retain(|id, text| {
                let keep = self
                    .text_fields
                    .get(id)
                    .is_some_and(|edit| crate::citation::message(edit) == *text);
                changed |= !keep;
                keep
            });
            for (id, edit) in &self.text_fields {
                if id.starts_with("composer-")
                    && !edit.text.is_empty()
                    && !state.text.contains_key(id)
                {
                    state
                        .text
                        .insert(id.clone(), crate::citation::message(edit).into_owned());
                    changed = true;
                }
            }
            changed
        });
    }

    fn navigation(&self, session: &crate::persistent::Session) -> Data {
        let mut saved = match session.load() {
            Some(Data::Map(saved)) => saved,
            _ => Default::default(),
        };
        let can_start = self
            .kernel
            .as_ref()
            .is_some_and(|kernel| kernel.direct_socket().is_none());
        saved.insert("canStartSpaces".to_owned(), Data::Bool(can_start));
        Data::Map(saved)
    }

    fn restore_session(
        &mut self,
        session: crate::persistent::Session,
    ) -> Result<(), rune_psychoscript::ScriptError> {
        let saved = self.navigation(&session);
        self.restore_space(&saved, &session.saved.borrow())?;
        self.session = Some(session);
        Ok(())
    }

    /// A window that restores `session` and draws what its last one showed until the kernel answers.
    fn opened(
        kernel: Kernel,
        checkout: Option<Arc<Path>>,
        session: Option<crate::persistent::Session>,
    ) -> Self {
        let restored = |kernel, session| {
            let mut window = connected_window(kernel, checkout.clone());
            if let Some(session) = session
                && let Err(error) = window.restore_session(session)
            {
                eprintln!("session: {}", error.message);
            }
            window
        };
        let shown = session.as_ref().and_then(|session| session.shown());
        let mut window = restored(kernel, session);
        if let Some(shown) = shown
            && let Err(error) = window.recall(&shown)
        {
            eprintln!("session: {}", error.message);
            window = restored(window.kernel.take().unwrap(), window.session.take());
        }
        window
    }

    fn recall(&mut self, shown: &Data) -> Result<(), rune_psychoscript::ScriptError> {
        self.rows
            .script
            .call("recall", [shown.get("rows").clone()])?;
        let theme = self
            .shell
            .script
            .query("recall", [shown.get("shell").clone()])?;
        self.apply_theme(&theme)
    }

    /// Saves what the window shows for the next one to `recall`.
    fn remember(&self) {
        let Some(session) = &self.session else { return };
        let shown = |view: &View| match view.eval("remember", &[]) {
            Some(Ok(Data::String(shown))) => Some(shown),
            Some(Err(error)) => {
                eprintln!("session: {}", error.message);
                None
            }
            _ => None,
        };
        if let Some(shell) = shown(&self.shell)
            && let Some(rows) = shown(&self.rows)
        {
            session.keep_shown(format!(r#"{{"shell":{shell},"rows":{rows}}}"#));
        }
    }

    fn resized(&mut self, geometry: rune::WindowGeometry) {
        let (width, height) = geometry.physical_size;
        if geometry.full_screen || width == 0 || height == 0 {
            return;
        }
        if let Some(size) = &mut self.size {
            let points = |pixels| (f64::from(pixels) / geometry.scale_factor).round() as f32;
            size.follow(points(width), points(height));
        }
    }

    fn save_size(&mut self) {
        if let Some(size) = &mut self.size {
            size.save();
        }
    }

    fn restore_space(
        &mut self,
        navigation: &Data,
        drafts: &crate::persistent::Drafts,
    ) -> Result<(), rune_psychoscript::ScriptError> {
        for (id, text) in &drafts.text {
            if id.starts_with("composer-") && id.len() <= 1024 && !text.is_empty() {
                self.text_fields
                    .entry(id.clone())
                    .or_insert_with(|| crate::citation::edit_of(text));
            }
        }
        self.restore_drafts(Data::from_json(&drafts.pending))?;
        self.list_drafts();
        self.shell.script.call("restore", [navigation.clone()])
    }

    fn restore_drafts(&mut self, pending: Data) -> Result<(), rune_psychoscript::ScriptError> {
        let of_side = Data::Map(
            [("sends", "sideSends"), ("files", "sideFiles")]
                .map(|(list, saved)| (list.to_owned(), pending.get(saved).clone()))
                .into(),
        );
        let given = |list: &str| matches!(of_side.get(list), Data::List(all) if !all.is_empty());
        let side = (given("sends") || given("files")).then(|| (Drafts::Side, of_side.clone()));
        for (from, pending) in std::iter::once((Drafts::Thread, pending)).chain(side) {
            let view = match from {
                Drafts::Thread => &self.rows,
                Drafts::Side => self.side_view(),
            };
            let restored = view.script.query("restoreDrafts", [pending])?;
            if let Data::List(restore) = restored {
                for result in restore {
                    self.update_composer(from, result)?;
                }
            }
        }
        Ok(())
    }

    /// Loads the views whose checkout files changed. An edit that fails to load leaves the view
    /// that runs in place, and a loaded one starts over as it does on a new connection.
    fn load_edits(&mut self) -> bool {
        let edits = [
            (Loaded::Shell, self.shell.edited()),
            (Loaded::Rows, self.rows.edited()),
        ];
        if edits.iter().all(|(_, edit)| edit.is_none()) {
            return false;
        }
        self.save_drafts();
        let navigation = self
            .session
            .as_ref()
            .map(|session| self.navigation(session))
            .unwrap_or_default();
        let mut loaded = false;
        for (view, edit) in edits {
            if let Some(edit) = edit {
                if matches!(view, Loaded::Rows) {
                    self.side = SideView::default();
                }
                loaded |= self.load_edit(view, edit, &navigation);
            }
        }
        if loaded {
            self.patched.take();
            if let Some(kernel) = &mut self.kernel {
                kernel.restart_session();
            }
        }
        loaded
    }

    fn load_edit(&mut self, loaded: Loaded, edit: Sources, navigation: &Data) -> bool {
        let view = self.view(loaded);
        let name = view.script.name().to_owned();
        let last_good = view.script.sources();
        if let Err(error) = view.script.reload(edit.clone()) {
            eprintln!("{name}: {}", error.message);
            view.refuse(edit);
            return false;
        }
        let Err(error) = self.prime(loaded, navigation) else {
            return true;
        };
        eprintln!("{name}: {}", error.message);
        let view = self.view(loaded);
        view.refuse(edit);
        let restored = view.script.reload(last_good).map(drop);
        if let Err(error) = restored.and_then(|()| self.prime(loaded, navigation)) {
            eprintln!("{name}: {}", error.message);
        }
        true
    }

    /// Gives a view loaded from its checkout what the one before it was given, and fails when
    /// the new view throws on it.
    fn prime(
        &mut self,
        loaded: Loaded,
        navigation: &Data,
    ) -> Result<(), rune_psychoscript::ScriptError> {
        let script = &self.view(loaded).script;
        self.view(loaded).restore_theme()?;
        match (loaded, &self.fixture) {
            (Loaded::Shell, Some(fixture)) => script.query("initialize", fixture.shell.clone()),
            (Loaded::Rows, Some(fixture)) => script.query("initialize", fixture.rows.clone()),
            (Loaded::Shell, None) if self.session.is_some() => {
                script.query("restore", [navigation.clone()])
            }
            _ => Ok(Data::Nil),
        }?;
        if let (Loaded::Rows, Some(session)) = (loaded, &self.session) {
            let pending = Data::from_json(&session.saved.borrow().pending);
            self.restore_drafts(pending)?;
        }
        self.view(loaded)
            .script
            .query("shortcuts", [self.shortcuts.clone()])
            .map(drop)
    }

    fn view(&self, loaded: Loaded) -> &View {
        match loaded {
            Loaded::Shell => &self.shell,
            Loaded::Rows => &self.rows,
        }
    }

    /// Sends what `view` asks of the kernel, each request's id behind `prefix`.
    fn drain_into(&self, view: &View, kernel: &Kernel, prefix: &str) {
        match view.eval("drain", &[]) {
            Some(Ok(Data::List(batch))) => {
                for frame in batch {
                    let mut payload = frame.to_json();
                    if !prefix.is_empty() {
                        for id in ["/id", "/params/requestId"] {
                            if let Some(serde_json::Value::String(id)) = payload.pointer_mut(id) {
                                id.insert_str(0, prefix);
                            }
                        }
                    }
                    if self.developer_tools_enabled() {
                        self.telemetry.borrow_mut().record_outgoing(&payload);
                    }
                    if let Some(session) = &self.session
                        && starts_work(&payload["params"])
                        && let Some(send) = kernel.sender()
                    {
                        session.dispatch_after_save(move || send(payload));
                    } else {
                        kernel.send(payload);
                    }
                }
            }
            Some(Err(error)) => eprintln!("kernel dispatch: {}", error.message),
            _ => {}
        }
    }

    fn thread_frame(&mut self, frame: Data) -> Result<(), rune_psychoscript::ScriptError> {
        self.apply_thread_frame(frame).map(drop)
    }

    fn apply_thread_frame(&mut self, frame: Data) -> Result<bool, rune_psychoscript::ScriptError> {
        if self.developer_tools_enabled() {
            self.telemetry.get_mut().record_incoming(&frame);
        }
        let id = frame.get("id").as_str();
        if id == Some(SHORTCUTS_STREAM) {
            if let Some(serde_json::Value::Array(items)) = frame.to_json().get("result")
                && let Some(latest) = items.last()
            {
                self.set_shortcuts(&latest["item"]);
            }
            return Ok(true);
        }
        if id.is_none_or(is_sidebar) {
            self.shell.structure();
            let result = self.shell.script.query("sidebar", [frame])?;
            if matches!(result.get("sameStructure"), Data::Bool(true)) {
                self.shell.keep_structure();
                return Ok(false);
            }
            return Ok(true);
        }
        if id.is_some_and(|id| {
            id.starts_with("shell:")
                || id.starts_with("project-picker:")
                || id.starts_with("pages:")
                || id.starts_with("devtools:")
        }) {
            self.shell.structure();
            self.tell_watched();
            let result = self.shell.script.query("receive", [frame])?;
            if matches!(result.get("sameStructure"), Data::Bool(true)) {
                self.shell.keep_structure();
                self.dispatch();
                return Ok(false);
            }
            if matches!(result.get("quit"), Data::Bool(true)) {
                self.quit_requested = true;
            }
            if let Data::Bool(enabled) = result.get("developerTools") {
                self.developer_tools = Some(*enabled);
                if !enabled {
                    *self.telemetry.get_mut() = DevTelemetry::default();
                }
            }
            self.apply_theme(&result)?;
            let space = result.get("openSpace");
            if let (Some(kernel), Some(current), Some(id), Some(path)) = (
                self.kernel.as_ref(),
                space.get("current").as_str(),
                space.get("id").as_str(),
                space.get("path").as_str(),
            ) {
                let session = self.session.as_ref().and_then(|session| {
                    kernel
                        .resolve_switch(current, id, path)
                        .and_then(|target| session.for_space(&target.home, current, id))
                });
                if kernel
                    .open_space(current, id, path, session.as_deref())
                    .is_err()
                {
                    self.shell.script.call("spaceOpenFailed", [])?;
                }
            }
            let switch = result.get("switchSpace");
            if let (Some(current), Some(id), Some(path)) = (
                switch.get("current").as_str(),
                switch.get("id").as_str(),
                switch.get("path").as_str(),
            ) && !self.begin_space_switch(current, id, path)
            {
                self.shell.script.call("spaceOpenFailed", [])?;
            }
            self.update_composer(Drafts::Thread, result)?;
            return Ok(true);
        }
        let own = id
            .and_then(|id| id.strip_prefix(SIDE_REQUEST))
            .map(str::to_owned);
        let (from, view, frame) = match (own, self.side.view.get(), frame) {
            (Some(id), Some(side), Data::Map(mut frame)) => {
                frame.insert("id".to_owned(), Data::String(id));
                (Drafts::Side, side, Data::Map(frame))
            }
            (Some(_), ..) => return Ok(false),
            (None, _, frame) => (Drafts::Thread, &self.rows, frame),
        };
        view.structure();
        let result = view.script.query("receive", [frame])?;
        if matches!(result.get("sameStructure"), Data::Bool(true)) {
            view.keep_structure();
        }
        self.update_composer(from, result)?;
        Ok(true)
    }

    /// Takes the theme in what the shell answered, if it has one.
    fn apply_theme(&mut self, result: &Data) -> Result<(), rune_psychoscript::ScriptError> {
        let Data::Map(tokens) = result.get("palette") else {
            return Ok(());
        };
        let mut palette = Theme::fixture().palette();
        if let Ok(radius) = serde_json::from_value(result.get("radius").to_json()) {
            palette.radius = radius;
        }
        for (name, value) in tokens {
            if let Some(color) = value.as_str().and_then(rune::color::hex) {
                palette.colors.insert(name.clone(), color);
            }
        }
        let fonts = result.get("typography");
        let mut resized = false;
        if let (Some(sans), Some(mono)) = (fonts.get("sans").as_str(), fonts.get("mono").as_str()) {
            self.pending_fonts = Some((sans.to_owned(), mono.to_owned()));
            for view in self.views() {
                resized |= view.apply_typography(fonts)?;
            }
        }
        if resized || self.lightbox_palette != palette {
            for view in self.views() {
                view.apply_palette(&palette)?;
            }
            self.lightbox_palette = palette;
        }
        Ok(())
    }

    fn offline(&mut self) -> Result<(), rune_psychoscript::ScriptError> {
        self.telemetry.borrow_mut().clear_connection();
        let result = self.rows.script.query("offline", [])?;
        self.update_composer(Drafts::Thread, result)?;
        if let Some(side) = self.side.view.get() {
            let result = side.script.query("offline", [])?;
            self.update_composer(Drafts::Side, result)?;
        }
        self.shell.script.call("offline", [])
    }

    fn update_composer(
        &mut self,
        from: Drafts,
        result: Data,
    ) -> Result<(), rune_psychoscript::ScriptError> {
        if let Data::List(moved) = result.get("movedBots") {
            self.follow_bots(moved)?;
        }
        if let Some(id) = result.get("deletedThread").as_str() {
            if let Data::String(draft) = self
                .shell
                .script
                .query("deleted", [Data::String(id.to_owned())])?
                && let Some(reply) = self.text_fields.remove(&format!("composer-{id}"))
                && !reply.text.is_empty()
            {
                self.text_fields.insert(format!("composer-{draft}"), reply);
            }
        } else if let Some(thread_id) = result.get("createdThread").as_str() {
            let source = result.get("source").as_str().unwrap_or("new");
            if let Some(draft) = self.text_fields.remove(&format!("composer-{source}")) {
                self.text_fields
                    .insert(format!("composer-{thread_id}"), draft);
            }
            self.shell
                .script
                .call("select", [Data::String(thread_id.to_owned())])?;
        } else if let Some(id) = result.get("restoreDraft").as_str()
            && let Some(text) = result.get("text").as_str()
        {
            let edit = self
                .text_fields
                .entry(format!("composer-{id}"))
                .or_default();
            if edit.text.is_empty() && edit.preedit().is_none() {
                crate::citation::fill(edit, text);
            } else {
                let view = match from {
                    Drafts::Thread => &self.rows,
                    Drafts::Side => self.side_view(),
                };
                view.script
                    .call("keepDraft", [Data::String(id.to_owned())])?;
            }
        } else if let Some(field) = result.get("citeIn").as_str()
            && let Some(link) = result.get("text").as_str()
        {
            let edit = self.text_fields.entry(field.to_owned()).or_default();
            crate::citation::cite(edit, link, None);
            self.draft_changed(field);
        } else if let Some(id) = result.get("clearDraft").as_str()
            && let Some(edit) = self.text_fields.get_mut(&format!("composer-{id}"))
            && edit.is_pristine()
            && edit.preedit().is_none()
        {
            edit.clear();
        } else if matches!(result.get("providersUpdated"), Data::Bool(true)) {
            self.shell.motion.invalidate();
        }
        Ok(())
    }

    /// Moves what is written to each bot along with it, before what its new composer holds already.
    fn follow_bots(&mut self, moved: &[Data]) -> Result<(), rune_psychoscript::ScriptError> {
        for bot in moved {
            let (Some(from), Some(to)) = (bot.get("from").as_str(), bot.get("to").as_str()) else {
                continue;
            };
            if let Some(mut draft) = self.text_fields.remove(&format!("composer-{from}")) {
                let there = self
                    .text_fields
                    .entry(format!("composer-{to}"))
                    .or_default();
                if !there.text.is_empty() && !draft.text.is_empty() {
                    let both = [&draft, &*there].map(crate::citation::message).join("\n\n");
                    crate::citation::fill(&mut draft, &both);
                }
                if !draft.text.is_empty() {
                    *there = draft;
                }
            }
            self.rows.script.call(
                "botMoved",
                [Data::String(from.to_owned()), Data::String(to.to_owned())],
            )?;
        }
        self.list_drafts();
        Ok(())
    }

    fn begin_space_switch(&mut self, current: &str, id: &str, path: &str) -> bool {
        if self
            .pending_switch
            .as_ref()
            .is_some_and(|pending| pending.target_id == id)
        {
            return true;
        }
        let Some(kernel) = self.kernel.as_ref() else {
            return false;
        };
        let Some(target) = kernel.resolve_switch(current, id, path) else {
            return false;
        };
        let home = target.home.clone();
        let wake = self
            .wake
            .clone()
            .or_else(|| kernel.wake())
            .unwrap_or_else(|| Arc::new(|| {}));
        let candidate = kernel.start_switch(target, wake);
        let mut next = Box::new(connected_window(candidate, self.checkout.clone()));
        next.primary = self.primary;
        next.wake = self.wake.clone();
        next.space_generation = self.space_generation.wrapping_add(1);
        let fonts = &Theme::fixture().fonts;
        next.pending_fonts = Some((fonts["sans"].clone(), fonts["mono"].clone()));
        if let Some(wake) = &next.wake {
            next.shell.script.set_waker(wake.clone());
            next.rows.script.set_waker(wake.clone());
        }
        if let Some(socket) = next.kernel.as_ref().unwrap().direct_socket() {
            let restore = match self.inactive_spaces.get(socket) {
                Some(SpaceSnapshot::InMemory { navigation, drafts }) => {
                    next.restore_space(navigation, drafts)
                }
                Some(SpaceSnapshot::File(path)) => {
                    next.restore_session(crate::persistent::Session::open(path))
                }
                None => match self
                    .session
                    .as_ref()
                    .and_then(|session| session.for_space(&home, current, id))
                {
                    Some(path) => next.restore_session(crate::persistent::Session::open(&path)),
                    None => Ok(()),
                },
            };
            if let Err(error) = restore {
                eprintln!("space restore: {}", error.message);
                return false;
            }
        }
        self.pending_switch = Some(PendingSwitch {
            target_id: id.to_owned(),
            next,
            deadline: None,
        });
        true
    }

    fn poll_pending_switch(&mut self) -> Result<bool, rune_psychoscript::ScriptError> {
        let Some(mut pending) = self.pending_switch.take() else {
            return Ok(false);
        };
        let next = &mut pending.next;
        while let Some(event) = next.kernel.as_ref().and_then(Kernel::next) {
            match event {
                Event::Workspace(target, session) => {
                    next.kernel.as_mut().unwrap().ready(target);
                    next.restore_session(*session)?;
                }
                Event::Connected(writer, hello) => {
                    next.connected(writer, hello)?;
                    pending.deadline =
                        Some(rune::time::Instant::now() + crate::kernel::HANDSHAKE_TIMEOUT);
                }
                Event::Rejected(_) | Event::Offline => return Ok(false),
                Event::Message(frame) => {
                    let sidebar = frame.get("id").as_str().is_some_and(is_sidebar);
                    if sidebar && !opens_sidebar(&frame) {
                        return Ok(false);
                    }
                    next.thread_frame(frame)?;
                    if sidebar {
                        self.complete_space_switch(*pending.next);
                        return Ok(true);
                    }
                }
            }
        }
        if !pending
            .deadline
            .is_some_and(|deadline| rune::time::Instant::now() >= deadline)
        {
            self.pending_switch = Some(pending);
        }
        Ok(false)
    }

    fn complete_space_switch(&mut self, mut next: Window) {
        let navigation = self.shell.eval("session", &[]);
        if let Some(session) = &self.session {
            self.save_drafts();
            self.remember();
            if let Some(Ok(Data::String(snapshot))) = navigation {
                session.save(&snapshot);
            }
            if let Some(socket) = self.kernel.as_ref().and_then(Kernel::direct_socket) {
                self.inactive_spaces
                    .insert(socket.to_owned(), SpaceSnapshot::File(session.path.clone()));
            }
        } else if let Some(kernel) = &self.kernel {
            let saved = match navigation {
                Some(Ok(Data::String(json))) => serde_json::from_str(&json).unwrap_or_default(),
                _ => serde_json::Value::Null,
            };
            let text = self
                .text_fields
                .iter()
                .filter(|(id, edit)| id.starts_with("composer-") && !edit.text.is_empty())
                .map(|(id, edit)| (id.clone(), crate::citation::message(edit).into_owned()))
                .collect();
            let pending = self.pending_drafts().unwrap_or_default();
            self.inactive_spaces.insert(
                kernel.socket_path().to_owned(),
                SpaceSnapshot::InMemory {
                    navigation: Data::from_json(&saved),
                    drafts: crate::persistent::Drafts { text, pending },
                },
            );
        }
        next.inactive_spaces = std::mem::take(&mut self.inactive_spaces);
        next.inactive_spaces
            .remove(next.kernel.as_ref().unwrap().socket_path());
        next.edits = self.edits.take();
        next.size = self.size.take();
        crate::video_surface::leave_space();
        crate::terminal_surface::leave_space();
        crate::browser_surface::leave_space();
        *self = next;
    }

    fn receive(&mut self) -> (bool, bool) {
        let switching = self.pending_switch.is_some();
        let switched = switching
            && self.poll_pending_switch().unwrap_or_else(|error| {
                eprintln!("space switch: {}", error.message);
                false
            });
        let mut changed = switching && self.pending_switch.is_none();
        if changed
            && !switched
            && let Err(error) = self.shell.script.call("spaceOpenFailed", [])
        {
            eprintln!("space switch: {}", error.message);
        }
        while let Some(event) = self.kernel.as_ref().and_then(Kernel::next) {
            let kernel = self.kernel.as_mut().unwrap();
            let result = match event {
                Event::Workspace(target, session) => {
                    changed = true;
                    kernel.ready(target);
                    if self
                        .session
                        .as_ref()
                        .is_some_and(|own| own.is_same(&session))
                    {
                        Ok(())
                    } else {
                        self.restore_session(*session)
                    }
                }
                Event::Offline => {
                    changed = true;
                    kernel.writer = None;
                    kernel.hello = None;
                    kernel.connected_at = None;
                    self.offline()
                }
                Event::Rejected(reason) => {
                    changed = true;
                    kernel.writer = None;
                    kernel.hello = None;
                    kernel.connected_at = None;
                    self.telemetry.borrow_mut().clear_connection();
                    self.shell.script.call("rejected", [Data::String(reason)])
                }
                Event::Connected(writer, hello) => {
                    changed = true;
                    self.connected(writer, hello)
                }
                Event::Message(frame) => match self.apply_thread_frame(frame) {
                    Ok(visible) => {
                        changed |= visible;
                        Ok(())
                    }
                    Err(err) => {
                        changed = true;
                        Err(err)
                    }
                },
            };
            if let Err(error) = result {
                eprintln!("kernel: {}", error.message);
            }
        }
        (changed, switched)
    }

    fn connected(
        &mut self,
        writer: std::sync::mpsc::Sender<serde_json::Value>,
        hello: crate::kernel::HelloInfo,
    ) -> Result<(), rune_psychoscript::ScriptError> {
        let Some(request) = self.shell.eval("subscribe", &[]) else {
            return Ok(());
        };
        let payload = request?.to_json();
        if self.developer_tools.unwrap_or(hello.test_kernel) {
            self.telemetry.get_mut().record_outgoing(&payload);
        }
        let _ = writer.send(payload);
        self.rows.script.call("connected", [])?;
        let _ = writer.send(serde_json::json!({
            "id": SHORTCUTS_STREAM,
            "method": "stream.subscribe",
            "params": {"id": "shortcuts.bindings", "input": {}},
        }));
        if let Some(kernel) = &mut self.kernel {
            kernel.writer = Some(writer);
            kernel.hello = Some(hello);
            kernel.connected_at = Some(rune::time::Instant::now());
            kernel.dispatch_at.set([u64::MAX; 3]);
            kernel.dispatch_drawn.set([u64::MAX; 3]);
        }
        Ok(())
    }
}

/// Whether a frame of the sidebar's stream starts with its snapshot.
fn opens_sidebar(frame: &Data) -> bool {
    let first = match frame.get("result") {
        Data::List(items) => items.first(),
        _ => None,
    };
    matches!(frame.get("chunk"), Data::Bool(true))
        && first.is_some_and(|entry| entry.get("item").get("kind").as_str() == Some("snapshot"))
}

/// Whether a request starts work here or on a linked machine, so its draft is saved before it goes.
fn starts_work(params: &serde_json::Value) -> bool {
    let command = match params["id"].as_str() {
        Some("machines.call") => params["input"]["command"].as_str(),
        id => id,
    };
    matches!(
        command,
        Some("threads.send" | "threads.create" | "threads.place" | "threads.sideChat")
    )
}

impl Window {
    fn developer_tools_enabled(&self) -> bool {
        self.developer_tools.unwrap_or_else(|| {
            self.kernel
                .as_ref()
                .is_none_or(|k| k.hello.as_ref().is_some_and(|h| h.test_kernel))
        })
    }

    fn devtools_data(&self, width: f32, height: f32, scale: f32, renderer: &str) -> Data {
        use std::collections::BTreeMap;
        let now = rune::time::Instant::now();
        let mut telemetry = self.telemetry.borrow_mut();
        let (fps, idle) = telemetry.fps(now);
        let p95 = telemetry.p95_frame_ms();
        let rss = telemetry.rss_mb(now);
        let mut perf = BTreeMap::new();
        perf.insert("fps".to_owned(), Data::Number(fps));
        perf.insert("idle".to_owned(), Data::Bool(idle));
        perf.insert(
            "lastFrameMs".to_owned(),
            Data::Number(telemetry.last_frame_ms),
        );
        perf.insert("p95FrameMs".to_owned(), Data::Number(p95));
        perf.insert(
            "maxFrameMs".to_owned(),
            Data::Number(telemetry.max_frame_ms),
        );
        perf.insert(
            "frameCount".to_owned(),
            Data::Integer(telemetry.frame_count as i64),
        );
        perf.insert(
            "skippedFrames".to_owned(),
            Data::Integer(telemetry.skipped_frames as i64),
        );
        perf.insert(
            "shellDrawMs".to_owned(),
            Data::Number(telemetry.shell_draw_ms),
        );
        perf.insert(
            "threadDrawMs".to_owned(),
            Data::Number(telemetry.thread_draw_ms),
        );
        perf.insert(
            "shellDrawn".to_owned(),
            Data::Integer(self.shell.drawn() as i64),
        );
        perf.insert(
            "threadDrawn".to_owned(),
            Data::Integer(self.rows.drawn() as i64),
        );
        perf.insert(
            "shellLastMs".to_owned(),
            Data::Number(self.shell.last_draw_us() as f64 / 1000.),
        );
        perf.insert(
            "shellMaxMs".to_owned(),
            Data::Number(self.shell.max_draw_us() as f64 / 1000.),
        );
        perf.insert(
            "threadMaxMs".to_owned(),
            Data::Number(self.rows.max_draw_us() as f64 / 1000.),
        );
        perf.insert(
            "shellSlots".to_owned(),
            Data::Integer(self.shell.cached_slots() as i64),
        );
        perf.insert(
            "threadSlots".to_owned(),
            Data::Integer(self.rows.cached_slots() as i64),
        );
        perf.insert(
            "slotHits".to_owned(),
            Data::Integer((self.shell.slot_hits() + self.rows.slot_hits()) as i64),
        );
        perf.insert(
            "slotMisses".to_owned(),
            Data::Integer((self.shell.slot_misses() + self.rows.slot_misses()) as i64),
        );
        perf.insert(
            "commits".to_owned(),
            Data::Integer(rune::runtime_commit_generation() as i64),
        );
        perf.insert("width".to_owned(), Data::Number(f64::from(width)));
        perf.insert("height".to_owned(), Data::Number(f64::from(height)));
        perf.insert("scale".to_owned(), Data::Number(f64::from(scale)));
        perf.insert("renderer".to_owned(), Data::String(renderer.to_owned()));
        if let Some(mb) = rss {
            perf.insert("rssMb".to_owned(), Data::Number(mb));
        }
        perf.insert(
            "textFields".to_owned(),
            Data::Integer(self.text_fields.len() as i64),
        );

        let mut root = BTreeMap::new();
        root.insert("perf".to_owned(), Data::Map(perf));
        if let Some(kernel) = &self.kernel {
            let mut k = BTreeMap::new();
            k.insert(
                "socket".to_owned(),
                Data::String(kernel.socket_path().display().to_string()),
            );
            if let Some(hello) = &kernel.hello {
                k.insert("protocol".to_owned(), Data::Integer(hello.protocol));
                k.insert("version".to_owned(), Data::String(hello.version.clone()));
                k.insert(
                    "machineId".to_owned(),
                    Data::String(hello.machine_id.clone()),
                );
                if let Some(name) = &hello.machine_name {
                    k.insert("machineName".to_owned(), Data::String(name.clone()));
                }
            } else {
                k.insert("protocol".to_owned(), Data::Integer(1));
            }
            if let Some(at) = kernel.connected_at {
                k.insert(
                    "connectedSeconds".to_owned(),
                    Data::Integer(now.saturating_duration_since(at).as_secs() as i64),
                );
            }
            k.insert(
                "inFlight".to_owned(),
                Data::Integer(telemetry.in_flight.len() as i64),
            );
            k.insert(
                "totalSent".to_owned(),
                Data::Integer(telemetry.total_sent as i64),
            );
            k.insert(
                "totalErrors".to_owned(),
                Data::Integer(telemetry.total_errors as i64),
            );
            let streams = telemetry
                .streams
                .values()
                .map(|s| {
                    Data::Map(BTreeMap::from([
                        ("requestId".to_owned(), Data::String(s.request_id.clone())),
                        ("streamId".to_owned(), Data::String(s.stream_id.clone())),
                        ("chunks".to_owned(), Data::Integer(s.chunks as i64)),
                    ]))
                })
                .collect();
            k.insert("streams".to_owned(), Data::List(streams));
            let recent = telemetry
                .recent
                .iter()
                .map(|r| {
                    let mut entry = BTreeMap::from([
                        ("id".to_owned(), Data::String(r.id.clone())),
                        ("command".to_owned(), Data::String(r.command.clone())),
                        ("latencyMs".to_owned(), Data::Number(r.latency_ms)),
                        ("ok".to_owned(), Data::Bool(r.ok)),
                    ]);
                    if let Some(err) = &r.error {
                        entry.insert("error".to_owned(), Data::String(err.clone()));
                    }
                    Data::Map(entry)
                })
                .collect();
            k.insert("recentRpcs".to_owned(), Data::List(recent));
            root.insert("kernel".to_owned(), Data::Map(k));
        }
        Data::Map(root)
    }
}

fn view(state: &Window, cx: &mut Cx<Window>) -> El {
    let frame_start = state
        .developer_tools_enabled()
        .then(rune::time::Instant::now);
    cx.press_on_return();
    cx.focus_ring(1.5, -1., state.lightbox_palette["border-focus"]);
    cx.help_look(crate::theme::help_look(&state.lightbox_palette));
    let reduced = cx.is_reduced_motion();
    let opaque = cx.system_reduced_transparency() || !cx.blur_allowed();
    let inset = cx.titlebar_inset();
    let (width, height) = cx.window_size();
    let scale = cx.env().scale;
    let renderer = frame_start.map(|_| cx.renderer_kind());
    let region = crate::view::Region {
        hour24: cx.uses_24_hour_time(),
        week_start: rune::Weekday::first_day_from_locale(cx.locale().unwrap_or_default())
            .num_days_from_sunday(),
    };
    for view in state.views() {
        view.set_reduced_transparency(opaque);
        view.set_region(region);
        view.script.set_reduced_motion(reduced);
        view.begin_frame();
        view.motion.set_viewport(height, reduced);
    }
    if state.kernel.is_some()
        && state.system_dark.replace(Some(cx.system_dark())) != Some(cx.system_dark())
    {
        let appearance = if cx.system_dark() { "dark" } else { "light" };
        let _ = state
            .shell
            .script
            .call("systemAppearance", [Data::String(appearance.into())]);
    }
    state.focus_changed(cx.window_focused());
    state.list_drafts();
    state.patch_sidebar();
    let mut rebuilt = false;
    let menu_rev = state.telemetry.borrow().menu_rev;
    let rows_memo_key = if state.has_retained_slots {
        (0u64, 0u64)
    } else {
        (state.rows.script.version(), state.rows.motion.revision())
    };
    let window = memo(
        "window",
        (
            state.space_generation,
            state.shell.structure(),
            rows_memo_key,
            reduced,
            inset.to_bits(),
            width.to_bits(),
            height.to_bits(),
            state.shell.motion.revision(),
            menu_rev,
            &state.hints.commands,
        ),
        || {
            rebuilt = true;
            let around_page = format!(
                "{}:{}:{menu_rev}",
                state.shell.around_page(),
                state.shell.motion.revision()
            );
            let mut chrome_map = std::collections::BTreeMap::from([
                ("aroundPage".to_owned(), Data::String(around_page)),
                ("height".to_owned(), Data::Number(f64::from(height))),
                (
                    "hints".to_owned(),
                    Data::List(
                        state
                            .hints
                            .commands
                            .iter()
                            .cloned()
                            .map(Data::String)
                            .collect(),
                    ),
                ),
                (
                    "mediaRevision".to_owned(),
                    Data::Number(state.shell.motion.media_revision() as f64),
                ),
                ("titlebarInset".to_owned(), Data::Number(f64::from(inset))),
                ("width".to_owned(), Data::Number(f64::from(width))),
            ]);
            if let Some(hello) = state.kernel.as_ref().and_then(|k| k.hello.as_ref()) {
                chrome_map.insert("testKernel".to_owned(), Data::Bool(hello.test_kernel));
                chrome_map.insert(
                    "kernelVersion".to_owned(),
                    Data::String(hello.version.clone()),
                );
                chrome_map.insert("protocol".to_owned(), Data::Integer(hello.protocol));
            }
            if let Some(renderer) = renderer {
                chrome_map.insert(
                    "devtools".to_owned(),
                    state.devtools_data(width, height, scale, &format!("{renderer:?}")),
                );
            }
            let chrome = Data::Map(chrome_map);
            let rows_us_before = state.rows.total_draw_us();
            let draw_start = frame_start.map(|_| rune::time::Instant::now());
            let rendered = state
                .shell
                .draw("render", "window", &[chrome])
                .instant_changes();
            if let Some(draw_start) = draw_start {
                let total_us = draw_start.elapsed().as_micros() as u64;
                let thread_us = state.rows.total_draw_us().saturating_sub(rows_us_before);
                let shell_us = total_us.saturating_sub(thread_us);
                let flags = match state.shell.eval("devtoolsLive", &[]) {
                    Some(Ok(Data::Integer(n))) => n,
                    Some(Ok(Data::Number(n))) => n as i64,
                    Some(Ok(Data::Bool(true))) => 3,
                    _ => 0,
                };
                let mut telemetry = state.telemetry.borrow_mut();
                telemetry.shell_draw_ms = shell_us as f64 / 1000.;
                telemetry.thread_draw_ms = thread_us as f64 / 1000.;
                telemetry.hud_visible = (flags & 1) != 0;
                telemetry.menu_perf_visible = (flags & 2) != 0;
            }
            rendered
        },
    );
    let mut root = rune::col()
        .w_full()
        .h_full()
        .child(window)
        .child(
            rune::el()
                .pin(Some(0.), Some(0.), Some(0.), Some(0.))
                .overlay_target(crate::view::FLOATING),
        )
        .child(rune::el().absolute(0., 0.).retained(
            &state.dispatch_region,
            |window: &Window, _| {
                window.dispatch();
                rune::el()
            },
        ))
        .chain_on_key_preview(crate::toaster::undo_key)
        .on_any_press(|window: &mut Window, button, _, tx| {
            window.cancel_menu_hover(tx);
            window.hover.due = None;
            if button != rune::PointerButton::Secondary && window.hover.shown.take().is_none() {
                tx.live_only();
            }
        })
        .on_paste_content(
            |window: &mut Window, content: &rune::ClipboardContent, tx| {
                if window.behind_modal() {
                    return;
                }
                let target = window
                    .conversations(tx)
                    .chain([&window.shell])
                    .find_map(View::paste_files_target);
                if let Some((focus_id, on_paste, picker)) = target
                    && let Some(staged) = picker.stage_clipboard(content)
                {
                    tx.focus(focus_id, false);
                    on_paste.run(window, tx, vec![staged]);
                }
            },
        )
        .instant_changes();
    if let Some(id) = &state.hover.shown {
        root = root.child(memo(
            "overlay",
            (
                state.space_generation,
                id,
                reduced,
                width.to_bits(),
                state.shell.script.version(),
                state.rows.script.version(),
            ),
            || {
                state
                    .shell
                    .draw("overlay", "overlay", &[Data::String(id.clone())])
            },
        ));
    }
    if let Some(popup) = &state.popup {
        root = root.children(crate::popup::render(popup, &state.shell));
    }
    if let Some(lightbox) = &state.lightbox {
        root = root.child(markdown::render_lightbox(
            lightbox,
            &state.lightbox_palette,
            (width, height),
        ));
    }
    if let (Some(frame_start), Some(renderer)) = (frame_start, renderer) {
        let (hud_visible, hud_rev) = {
            let t = state.telemetry.borrow();
            (t.hud_visible, t.hud_rev)
        };
        if hud_visible {
            root = root.child(memo(
                "perf-hud",
                (
                    state.space_generation,
                    hud_rev,
                    state.shell.script.version(),
                    reduced,
                    width.to_bits(),
                    height.to_bits(),
                ),
                || {
                    let devtools =
                        state.devtools_data(width, height, scale, &format!("{renderer:?}"));
                    state
                        .shell
                        .draw("perfHud", "perf-hud", &[devtools])
                        .instant_changes()
                },
            ));
        }
        let now = rune::time::Instant::now();
        let elapsed_ms = now.saturating_duration_since(frame_start).as_secs_f64() * 1000.;
        state
            .telemetry
            .borrow_mut()
            .record_frame(elapsed_ms, rebuilt, now);
    }
    root
}

/// The traffic lights sit centered in the sidebar's 48-point titlebar, which starts 8 below the top.
pub const CHROME: Chrome = Chrome {
    full_size_content: true,
    traffic_lights: Some((20., 25.)),
    drag_regions: true,
};

pub fn modifiers(window: &mut Window, mods: rune::Mods, tx: &mut rune::Tx) {
    window.hold_modifiers(mods, tx);
    if window.primary != mods.primary() {
        window.primary = mods.primary();
        let mut refreshed = false;
        for view in window.views() {
            refreshed |= view.refresh_actions(tx);
        }
        if refreshed {
            return;
        }
    }
    tx.live_only();
}

/// Gives text an input method made to the terminal or the page that has the keyboard.
fn on_ime(window: &mut Window, ime: &rune::Ime, tx: &mut rune::Tx) -> bool {
    crate::terminal_surface::on_ime(window, ime, tx)
        || crate::browser_surface::on_ime(window, ime, tx)
}

pub enum Launch {
    Fixture,
    /// The kernel's socket and, to keep the window's session between launches, the file to keep it in.
    Socket(PathBuf, Option<PathBuf>),
    Persistent(Option<String>),
}

/// The app for `launch`. With `checkout`, views load from that copy of the repository and reload when edited.
pub fn app(launch: Launch, checkout: Option<PathBuf>) -> rune::App<Window> {
    let file = match &launch {
        Launch::Fixture => None,
        Launch::Socket(_, session) => session.clone(),
        Launch::Persistent(space) => {
            crate::persistent::Workspace::expected_session(space.as_deref())
        }
    };
    let size = file.as_deref().map(crate::persistent::WindowSize::beside);
    let mut spec = spec();
    if let Some(kept) = size.as_ref().and_then(|size| size.kept()) {
        spec.size = (kept.width, kept.height);
    }
    let app = crate::frame_log::attach(
        rune::App::new(spec)
            .lazy_pua_fonts(crate::theme::ICON_FONTS)
            .chrome(CHROME)
            .prewarm_effects(true)
            .blur_policy(rune::BlurPolicy::Auto)
            .on_modifiers(modifiers)
            .on_focus(|window: &mut Window, focused, _| {
                window.focus_changed(focused);
                if !focused {
                    window.save_size();
                }
            })
            .on_window_geometry(|window: &mut Window, geometry, _| {
                window.resized(geometry);
                false
            })
            .on_popup_menu(crate::popup::opened)
            .on_quit(|window: &mut Window, _| {
                window.remember();
                window.save_size();
                window.session.take();
                window.browser.quit();
            })
            .on_ime(on_ime)
            .on_open_url(Window::open_link),
    );
    let checkout = checkout.map(Arc::<Path>::from);
    let shared = checkout.clone();
    let opened = move |kernel| {
        let session = file.as_deref().map(crate::persistent::Session::open);
        let mut window = Window::opened(kernel, shared, session);
        window.size = size;
        window
    };
    let app = match launch {
        Launch::Fixture => app.init(move || with_shell(desktop().from_checkout(checkout))),
        Launch::Socket(path, _) => app.init(move || opened(Kernel::new(path))),
        Launch::Persistent(space) => app.init(move || opened(Kernel::persistent(space))),
    };
    let handle = app.handle();
    app.on_ready(move |_| {
        crate::browser_surface::wake_through(handle.clone());
        crate::notifications::raise_through(handle.clone());
    })
}

pub fn spec() -> AppSpec<Window> {
    let mut spec = AppSpec::new("Unblock", (1440., 900.), init, view);
    spec.fonts = crate::theme::FONTS;
    let fonts = &Theme::fixture().fonts;
    spec.families = (&fonts["sans"], &fonts["mono"]);
    spec.min_size = Some((820., 480.));
    spec.poll = Some(|s, t, tx| {
        let released: Vec<_> = s.views().flat_map(View::released_fields).collect();
        for (id, transient) in released {
            if transient
                || s.text_fields
                    .get(&id)
                    .is_some_and(|edit| edit.text.is_empty())
            {
                s.text_fields.remove(&id);
            }
        }
        let due = s.hover.due.is_some_and(|due| t >= due);
        let swapping = due && s.hover.shown.is_some() && s.hover.target.is_some();
        if due {
            s.hover.shown = s.hover.target.clone();
            s.hover.due = None;
        }
        let hinted = s.show_hints(t, tx);
        let rested = s.menu_hover.take_if(|hover| t >= hover.due);
        if let Some(rest) = &rested {
            rest.press.run(s, tx, vec![]);
        }
        let mut fired_deferred = false;
        if !s.deferred_frames.is_empty() {
            let pending = std::mem::take(&mut s.deferred_frames);
            for (remaining, press) in pending {
                if remaining == 0 {
                    press.run(s, tx, vec![]);
                    fired_deferred = true;
                } else {
                    s.deferred_frames.push((remaining - 1, press));
                    tx.wake_at(t + 1. / 120.);
                }
            }
        }
        let mut moved = false;
        let mut polled = s.side.rest_unseen();
        if let Some(kernel) = &s.kernel {
            #[cfg(not(target_arch = "wasm32"))]
            crate::surface_link::set_source(kernel.socket_path(), kernel.home());
            if let Some(folder) = kernel.browser_folder() {
                s.browser.keep_in(&folder);
            }
        }
        crate::video_surface::close_unshown(tx);
        polled |= crate::video_surface::poll(s, tx);
        polled |= crate::terminal_surface::poll(s, t, tx);
        polled |= crate::browser_surface::poll(s, s.window_focused.get(), tx);
        crate::player::poll(tx);
        crate::pdf::poll(tx);
        let img_rev = crate::images::revision();
        if img_rev != s.image_revision {
            s.image_revision = img_rev;
            for view in s.views() {
                view.motion.invalidate_media();
            }
            moved = true;
        }
        for view in s.views() {
            let before = view.motion.revision();
            view.motion.poll(t, tx);
            if view.markdown.poll(t, tx) {
                view.motion.invalidate_media();
            }
            moved |= view.motion.revision() != before;
            polled |= view.script.poll(t, tx);
        }
        let expired = s.shell.motion.toaster.borrow_mut().expire(t, tx);
        for (close, key) in expired {
            close.run(s, tx, crate::toaster::told(key));
            moved = true;
        }
        let mut hud_changed = false;
        if s.developer_tools_enabled() {
            let now = rune::time::Instant::now();
            let mut telemetry = s.telemetry.borrow_mut();
            let presented = telemetry.record_present(t, now);
            if telemetry.hud_visible || telemetry.menu_perf_visible {
                let due_push = telemetry.last_hud_push.is_none_or(|at| {
                    now.saturating_duration_since(at) >= std::time::Duration::from_millis(125)
                });
                if presented && due_push {
                    if telemetry.hud_visible {
                        telemetry.hud_rev = telemetry.hud_rev.wrapping_add(1);
                    }
                    if telemetry.menu_perf_visible {
                        telemetry.menu_rev = telemetry.menu_rev.wrapping_add(1);
                    }
                    telemetry.last_hud_push = Some(now);
                    telemetry.hud_settle_pending = true;
                    tx.wake_after(std::time::Duration::from_millis(600));
                    hud_changed = true;
                } else if telemetry.hud_settle_pending {
                    let (_, idle) = telemetry.fps(now);
                    if idle {
                        if telemetry.hud_visible {
                            telemetry.hud_rev = telemetry.hud_rev.wrapping_add(1);
                        }
                        if telemetry.menu_perf_visible {
                            telemetry.menu_rev = telemetry.menu_rev.wrapping_add(1);
                        }
                        telemetry.last_hud_push = Some(now);
                        telemetry.hud_settle_pending = false;
                        telemetry.self_hud_tick = true;
                        hud_changed = true;
                    }
                }
            }
        }
        let waiting_for_workspace = s.session.is_none();
        let reloaded = s.edits.as_ref().is_some_and(|edits| edits.rang()) && s.load_edits();
        let (received, switched) = s.receive();
        let mut clicked_notification = false;
        for thread_id in s.notifications.poll_clicks() {
            tx.focus_window("main");
            if s.shell
                .script
                .call("select", [Data::String(thread_id)])
                .is_ok()
            {
                clicked_notification = true;
            }
        }
        s.drain_notifications();
        if switched {
            tx.cancel_wake(MENU_WAKE);
        } else if let Some(deadline) = s.pending_switch.as_ref().and_then(|p| p.deadline) {
            tx.wake_after_key(
                SWITCH_WAKE,
                deadline.saturating_duration_since(rune::time::Instant::now()),
            );
        }
        let other_changed = received
            | clicked_notification
            | s.run_requested(tx)
            | due
            | hinted
            | rested.is_some()
            | fired_deferred
            | moved
            | polled
            | reloaded;
        if received {
            s.dispatch();
        }
        if std::mem::take(&mut s.quit_requested) {
            tx.quit();
        }
        if let Some((sans, mono)) = s.pending_fonts.take() {
            tx.set_font_families(sans, mono);
        }
        let changed = other_changed | hud_changed;
        if (waiting_for_workspace && s.session.is_some())
            || swapping
            || hinted
            || reloaded
            || switched
            || (hud_changed && !other_changed)
        {
            tx.instant();
        } else if changed {
            tx.animated();
        }
        changed
    });
    spec.on_key = Some(|s, event, tx| {
        if crate::toaster::undo_key(s, event, tx) {
            return true;
        }
        if tx.key_repeat() {
            return false;
        }
        let reach = if s.behind_modal() {
            Reach::Focus
        } else {
            Reach::Screen
        };
        let context = |name: &str| s.shortcut_condition(name, tx);
        let command = s.keymap.command(event, tx, &context).map(str::to_owned);
        if command.is_some_and(|command| s.run_command(&command, reach, tx)) {
            return true;
        }
        let own = s
            .conversations(tx)
            .chain([&s.shell])
            .find_map(|view| view.own_key(event, reach, tx));
        let Some((press, index)) = own else {
            return false;
        };
        press.run(s, tx, vec![("index", Data::Number(index as f64))]);
        true
    });
    spec.setup = Some(|s, w| {
        s.wake = Some(w.clone());
        if let Some(k) = &mut s.kernel {
            k.start(w.clone());
        }
        let files: Vec<_> = s.views().flat_map(View::checkout_paths).collect();
        if !files.is_empty() {
            s.edits = Some(crate::views::watch(files, w.clone()));
        }
        s.shell.script.set_waker(w.clone());
        s.rows.script.set_waker(w.clone());
        crate::images::set_waker(w.clone());
        crate::notifications::set_waker(w.clone());
        crate::waker::set_waker(w);
    });
    spec
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::Env;

    use design::Runtime;
    use tear_pbt::prelude::*;

    mod automations;
    mod background;
    mod bot_moves;
    mod bots;
    mod browser;
    mod changes;
    mod commit;
    mod composer_motion;
    mod context;
    mod conversation;
    mod design;
    mod dock;
    mod drafts;
    mod events;
    mod linked;
    mod linked_bots;
    mod media;
    mod motion_audit;
    mod native;
    mod pages;
    mod panel;
    mod projects;
    mod pull_request;
    mod queue;
    mod reload;
    mod shell;
    mod terminal;
    mod thread_order;
    mod toasts;
    mod usage;
    mod references;
    mod secrets;
    mod side_chats;
    mod snooze;
    mod startup;
    mod subagents;
    mod workflows;

    fn press(list: &mut Runtime<Window>, key: rune::Key) {
        let event = rune::KeyEvent {
            key,
            mods: rune::Mods::default(),
        };
        list.key(event.clone());
        list.key_up(event);
        list.frame(0.016);
    }

    /// Presses `key` with the platform's command key, and whatever `held` adds.
    fn chord(rt: &mut Runtime<Window>, key: char, held: rune::Mods) {
        let mac = cfg!(target_os = "macos");
        let event = rune::KeyEvent {
            key: rune::Key::Command(key),
            mods: rune::Mods {
                cmd: true,
                ctrl: !mac,
                logo: mac,
                ..held
            },
        };
        rt.key(event.clone());
        rt.key_up(event);
        rt.frame(0.3);
    }

    fn focused(rt: &Runtime<Window>) -> Option<String> {
        rt.elements()
            .into_iter()
            .find(|e| e.focused)
            .and_then(|e| e.key)
    }

    fn desktop_runtime() -> Runtime<Window> {
        runtime(init())
    }

    fn runtime(window: Window) -> Runtime<Window> {
        runtime_with_spec(window, spec())
    }

    fn runtime_with_spec(window: Window, spec: AppSpec<Window>) -> Runtime<Window> {
        let mut rt = Runtime::new(window, spec.view, spec.size, Env::new(true, 1.));
        for &font in spec.fonts {
            rt.add_font(font);
        }
        rt.set_font_families(spec.families.0, spec.families.1);
        rt.poll = spec.poll;
        rt.on_key = spec.on_key;
        rt.hooks.on_ime = Some(on_ime);
        rt.frame(0.);
        rt
    }

    use base64::{Engine, engine::general_purpose::STANDARD};
    use serde_json::{Value, json};
    use std::sync::mpsc::{Receiver, channel};

    fn live_runtime() -> (Runtime<Window>, Receiver<Value>) {
        connected_runtime(false)
    }

    fn test_kernel_runtime() -> (Runtime<Window>, Receiver<Value>) {
        connected_runtime(true)
    }

    fn connected_runtime(test_kernel: bool) -> (Runtime<Window>, Receiver<Value>) {
        runtime_on("unused.sock".into(), test_kernel)
    }

    fn runtime_on(socket: PathBuf, test_kernel: bool) -> (Runtime<Window>, Receiver<Value>) {
        let mut window = live(socket);
        let (tx, rx) = channel();
        let kernel = window.kernel.as_mut().unwrap();
        kernel.writer = Some(tx);
        kernel.hello = Some(crate::kernel::HelloInfo {
            protocol: 1,
            test_kernel,
            ..Default::default()
        });
        (runtime(window), rx)
    }

    fn chunk(id: &str, item: Value) -> Data {
        Data::from_json(&json!({"id":id,"chunk":true,"result":[{"sequence":1,"item":item}]}))
    }

    fn restore_sidebar(rt: &mut Runtime<Window>) {
        let sidebar = chunk(
            "1",
            json!({
                "kind": "snapshot",
                "rows": [{
                    "threadId": "t", "projectId": "p", "title": "Live",
                    "section": "active", "orderKey": "a", "updatedAt": "2026-12-15T10:10:00Z",
                    "providerInstanceId": "scripted", "modelSelection": {"instanceId": "scripted", "model": "scripted-model"}
                }],
                "projects": [{"id": "p", "workspaceRoot": "/repo", "title": "Project"}],
                "olderSettled": []
            }),
        );
        rt.update(|s, _| s.thread_frame(sidebar).unwrap());
        rt.frame(0.016);
        assert!(rt.find("header-project").is_some());
        assert!(
            !rt.elements()
                .iter()
                .any(|el| el.text.as_deref() == Some("Threads") && el.opacity > 0.01),
            "outgoing Threads label still paints over the header"
        );
        rt.frame(0.2);
        assert!(rt.find("t").is_some());
    }

    fn connect(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> String {
        let stream = connect_thread(rt, rx);
        answer_projects(rt, rx);
        stream
    }

    fn connect_thread(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> String {
        follow_thread(rt, rx).0
    }

    /// The keys of the updater's two streams, once the shell follows them.
    fn follow_updates(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> (String, String) {
        let preferences = rx
            .try_iter()
            .find(|v| v["params"]["id"] == "settings.changes")
            .unwrap();
        deliver(
            rt,
            preferences["id"].as_str().unwrap(),
            json!({"_tag":"Snapshot","settings":[],"pages":[],"sections":[]}),
        );
        let watch = rx
            .try_iter()
            .find(|v| v["method"] == "extension.watch")
            .unwrap();
        receive(
            rt,
            Data::from_json(&json!({"id":watch["id"],"chunk":true,"result":[
                {"_tag":"Snapshot","extensions":[{"id":"updater","state":"active"}]}
            ]})),
        );
        let followed: Vec<Value> = rx.try_iter().collect();
        let key = |id: &str| {
            let call = followed.iter().find(|v| v["params"]["id"] == id).unwrap();
            call["id"].as_str().unwrap().to_owned()
        };
        (key("updater.state"), key("updater.machines"))
    }

    /// Selects thread `t` and answers the agents the composer follows, returning the thread's
    /// stream and the agents' stream.
    fn follow_thread(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> (String, String) {
        restore_sidebar(rt);
        let subscribe = rx.try_recv().unwrap();
        assert_eq!(subscribe["params"]["input"]["threadId"], "t");
        let agents = rx
            .try_recv()
            .expect("follow the agents for real provider labels");
        assert_eq!(agents["method"], "stream.subscribe");
        assert_eq!(agents["params"]["id"], "threads.providerChanges");
        let agents = agents["id"].as_str().unwrap().to_owned();
        deliver(
            rt,
            &agents,
            json!([{
                "id":"agent","name":"Demo","driver":"codex","available":true,
                "models":[{"slug":"demo","name":"Demo model","capabilities":{"optionDescriptors":[
                  {"id":"effort","type":"select","label":"Effort","options":[{"id":"low","label":"Low"},{"id":"high","label":"High"}]},
                  {"id":"fastMode","type":"boolean","label":"Fast"}
                ]}}]
            },{"id":"scripted","driver":"scripted","capabilities":{"turns":{"supportsActiveSteering":false}}}]),
        );
        let machine = rx.try_recv().expect("prefetch machine on selection");
        assert_eq!(
            machine["params"],
            json!({"id":"machines.status","input":{}})
        );
        let apps = rx.try_recv().expect("prefetch the apps that open folders");
        assert_eq!(apps["params"], json!({"id":"projects.apps","input":{}}));
        reply(
            rt,
            &apps,
            json!({"apps":[{"id":"file-manager","name":"Finder"},{"id":"zed","name":"Zed"}],"preferred":"file-manager"}),
        );
        let git = checkout_read(rx, "/repo");
        let changes = rx.try_recv().expect("follow the changes agents make");
        assert_eq!(changes["params"]["id"], "extensions.changes");
        reply(rt, &machine, json!({"name":"Studio"}));
        reply(rt, &git, json!({"isRepo":false}));
        (subscribe["id"].as_str().unwrap().to_owned(), agents)
    }

    fn answer_projects(rt: &mut Runtime<Window>, rx: &Receiver<Value>) {
        let first = rx.try_recv().expect("project list");
        let projects = if first["params"]["id"] == "bots.all" {
            list_bots(rt, first["id"].as_str().unwrap(), json!([]));
            let preferences = rx.try_recv().expect("watch preferences");
            assert_eq!(preferences["params"]["id"], "settings.changes");
            rx.try_recv().expect("project list after settings")
        } else {
            first
        };
        assert_eq!(projects["params"], json!({"id":"projects.list","input":{}}));
        reply(
            rt,
            &projects,
            json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo",
                "repositoryIdentity":{"canonicalKey":"github.com/donnes/monodrive","displayName":"donnes/monodrive"}}]}),
        );
    }

    fn add_source_project(rt: &mut Runtime<Window>, rx: &Receiver<Value>, root: &str) {
        let other = json!({"id":"secondary","title":"Monodrive","workspaceRoot":root});
        sidebar_change(rt, json!({"kind":"project.updated","project":other}));
        let request = rx.try_recv().expect("reload project folders");
        assert_eq!(request["params"]["id"], "projects.list");
        reply(
            rt,
            &request,
            json!({"projects":[
                {"id":"p","title":"Unblock","workspaceRoot":"/repo"},
                other
            ]}),
        );
    }

    /// Opens the draft's project menu and takes the list it asks for again.
    fn open_projects(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> Value {
        rt.click("draft-project");
        rt.frame(0.3);
        let asked = rx.try_iter().last().expect("the project list again");
        assert_eq!(asked["params"]["id"], "projects.list");
        asked
    }

    fn new_thread_in(rt: &mut Runtime<Window>, project: &str) {
        rt.click("new-thread");
        rt.frame(0.3);
        rt.click(format!("palette-new-thread-{project}").as_str());
        rt.frame(0.3);
    }

    fn receive(rt: &mut Runtime<Window>, frame: Data) {
        rt.update(|s, _| s.thread_frame(frame).unwrap());
        rt.frame(0.2);
    }

    fn deliver(rt: &mut Runtime<Window>, id: &str, item: Value) {
        receive(rt, chunk(id, item));
    }

    /// The stream of bots that the shell of `live_header` follows.
    const BOTS_STREAM: &str = "pages:1";

    fn list_bots(rt: &mut Runtime<Window>, stream: &str, bots: Value) {
        deliver(rt, stream, json!({"_tag":"Snapshot","documents":bots}));
    }

    fn offline(rt: &mut Runtime<Window>) {
        rt.update(|s, _| s.offline().unwrap());
        rt.frame(0.2);
    }

    /// Waits for `src` to finish decoding on Rune's decode threads, then draws the frame its wake
    /// asks for, so the view shows the image instead of its placeholder.
    fn decoded(rt: &mut Runtime<Window>, src: &str) {
        let (woke, woken) = channel();
        crate::images::set_waker(std::sync::Arc::new(move || {
            let _ = woke.send(());
        }));
        let folder = Path::new(src).parent().filter(|path| path.is_absolute());
        let image = crate::images::resolve_image(src, folder.and_then(Path::to_str))
            .expect("an image source");
        while !image.is_ready() {
            woken.recv().unwrap();
        }
        assert!(image.error().is_none(), "{src} did not decode");
        rt.frame(1. / 60.);
    }

    fn shows(rt: &Runtime<Window>, text: &str) -> bool {
        rt.elements()
            .iter()
            .any(|e| !e.exiting && e.text.as_deref() == Some(text))
    }

    fn interrupted(id: &str) -> Data {
        let cause = json!([{"_tag":"Interrupt","fiberId":102}]);
        Data::from_json(&json!({"id":id,"error":{
            "_tag":"Cause","code":0,"message":cause.to_string(),"data":cause
        }}))
    }

    fn reply(rt: &mut Runtime<Window>, call: &Value, result: Value) {
        receive(
            rt,
            Data::from_json(&json!({"id":call["id"],"result":result})),
        );
    }

    fn assert_create(call: &Value, mut input: Value) {
        assert_eq!(call["params"]["id"], "threads.create");
        let id = call["params"]["input"]["requestId"].as_str().unwrap();
        assert!(!id.is_empty());
        input["requestId"] = json!(id);
        assert_eq!(call["params"]["input"], input);
    }

    /// The same send again, which the kernel refuses.
    fn refuse_resend(rt: &mut Runtime<Window>, rx: &Receiver<Value>, send: &Value) {
        let again = rx.try_recv().expect("the send goes out again");
        assert_eq!(again["params"], send["params"]);
        assert_ne!(again["id"], send["id"]);
        receive(
            rt,
            Data::from_json(
                &json!({"id":again["id"],"error":{"data":[{"_tag":"Fail","error":{
                    "_tag":"CommandFailed","reason":"Send refused again"
                }}]}}),
            ),
        );
    }

    fn assert_send(call: &Value, mut input: Value) {
        assert_eq!(call["params"]["id"], "threads.send");
        let id = call["params"]["input"]["messageId"].as_str().unwrap();
        assert!(!id.is_empty());
        input["messageId"] = json!(id);
        assert_eq!(call["params"]["input"], input);
    }

    fn progress(rt: &Runtime<Window>, key: &str) {
        assert!(
            !rt.elements()
                .iter()
                .any(|e| e.text.as_deref().is_some_and(|t| t.ends_with('…'))),
            "loading text visible at {key}"
        );
        let status = element(rt, key);
        assert!(
            status.label.is_some() && status.text.is_none(),
            "{key} needs an accessible, non-text indicator"
        );
    }

    fn workspace_action(rt: &mut Runtime<Window>, key: &str) {
        rt.click("spaces");
        rt.click(key);
    }

    fn expand_sidebar(rt: &mut Runtime<Window>, open: bool) {
        rt.update(|window, _| {
            window
                .shell
                .script
                .call("expandAll", [Data::Bool(open)])
                .unwrap();
        });
        rt.frame(0.016);
    }

    #[test]
    fn workspace_footer_keeps_test_controls_out_of_the_workspace() {
        let (mut rt, rx) = live_runtime();
        for key in [
            "sidebar-controls",
            "by-status",
            "by-project",
            "kernel-status",
            "kernel-connecting",
            "developer-menu",
            "expand",
            "collapse",
            "perf-hud",
        ] {
            assert!(rt.find(key).is_none(), "{key} leaked into the sidebar");
        }
        connect_thread(&mut rt, &rx);
        assert!(rt.find("update").is_none(), "nothing to update yet");
        let update = json!({"phase":"idle","track":"stable","available":{"version":"0.2.0","tag":"v0.2.0","commit":"a24f01efa215"}});
        let (updates, _) = follow_updates(&mut rt, &rx);
        deliver(&mut rt, &updates, update.clone());
        for key in ["footer", "spaces", "usage", "update"] {
            assert!(rt.find(key).is_some(), "missing {key}");
        }
        assert_eq!(rect(&rt, "footer")[3], 28.);
        assert!(
            !rt.elements()
                .iter()
                .any(|e| e.text.as_deref() == Some("Connected"))
        );
        let [x, y, width, _] = rect(&rt, "spaces");
        let next = [x + width + 4., y, 28., 28.];
        assert_eq!(rect(&rt, "usage"), next);
        assert!(rt.find("developer").is_none());
        {
            let (mut rt, rx) = test_kernel_runtime();
            connect_thread(&mut rt, &rx);
            let (updates, _) = follow_updates(&mut rt, &rx);
            deliver(&mut rt, &updates, update);
            let [left, top, w, h] = rect(&rt, "update");
            assert_eq!(rect(&rt, "developer"), [left - w - 4., top, w, h]);
            assert!(!shows(&rt, "Test kernel"));
            assert_eq!(
                element(&rt, "developer").label.as_deref(),
                Some("Developer tools · Test kernel")
            );
            rt.click("developer");
            assert!(rt.find("spaces-menu").is_none());
            assert_eq!(rect(&rt, "developer-menu")[0], left - w - 4.);
            assert!(rt.find("kernel-status").is_some());
            assert!(rt.find("expand").is_none());
            assert!(rt.find("collapse").is_none());
            for tab in [
                "dev-tab-perf",
                "dev-tab-kernel",
                "dev-tab-mcp",
                "dev-tab-state",
            ] {
                assert!(rt.find(tab).is_some(), "missing DevTools tab {tab}");
            }
            assert!(
                rx.try_recv().is_err(),
                "default Perf tab must not fire RPCs"
            );
            press(&mut rt, rune::Key::Escape);
            assert!(rt.find("developer-menu").is_none());
            assert_eq!(focused(&rt).as_deref(), Some("developer"));
        }
        rt.click("spaces");
        assert!(rt.find("by-project").is_some());
        assert!(!rt.elements().iter().any(|e| {
            e.path.contains("/spaces-menu/") && e.key.as_deref() == Some("developer")
        }));
        assert!(rt.find("developer-menu").is_none());
        assert!(rt.find("kernel-status").is_none());
        press(&mut rt, rune::Key::Escape);
        assert!(rt.find("by-project").is_none());
        let mut demo = desktop_runtime();
        demo.click("Inbox");
        for key in [
            "sidebar-controls",
            "expand",
            "collapse",
            "by-project",
            "by-status",
        ] {
            assert!(demo.find(key).is_none(), "{key} leaked into Inbox");
        }
    }

    #[test]
    fn live_slow_start_keeps_the_draft_editable_without_loading_text() {
        let (mut rt, rx) = test_kernel_runtime();
        rt.frame(1. / 60.);
        {
            rt.click("developer");
            assert_eq!(
                element(&rt, "kernel-status").label.as_deref(),
                Some("Connecting")
            );
            assert!(!shows(&rt, "Connecting"));
            press(&mut rt, rune::Key::Escape);
        }
        connect_thread(&mut rt, &rx);
        let listing = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "projects.list")
            .unwrap();
        rt.click("composer-t");
        rt.paste("Previous composer");
        rt.click("new-thread");
        for _ in 0..6 {
            rt.frame(1. / 60.);
            assert!(rt.find("composer-new").is_some());
            assert!(
                !rt.elements()
                    .iter()
                    .any(|e| e.text.as_deref() == Some("Previous composer")
                        || e.key.as_deref() == Some("composer-t")),
                "the old composer paints over the draft"
            );
        }
        rt.frame(0.2);
        assert!(!rx.try_iter().any(|e| e["params"]["id"] == "projects.list"));
        assert_eq!(
            element(&rt, "draft-project").label.as_deref(),
            Some("Project")
        );
        assert!(rt.find("projects-loading").is_none());
        let area = rect(&rt, "composer");
        rt.click("composer-new");
        rt.paste("Keep typing");
        press(&mut rt, rune::Key::Enter);
        assert!(rx.try_recv().is_err() && rt.find("send").is_none());
        let list = Data::from_json(
            &json!({"id":listing["id"],"result":{"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo","defaultThreadEnvMode":"worktree"}]}}),
        );
        rt.update(|s, _| s.thread_frame(list).unwrap());
        for _ in 0..8 {
            rt.frame(1. / 60.);
            let send = rect(&rt, "send");
            let model = rect(&rt, "model");
            assert!(
                model[0] + model[2] <= send[0],
                "model crosses Send {model:?} {send:?}"
            );
        }
        assert_eq!(rect(&rt, "composer"), area);
        assert_eq!(
            element(&rt, "draft-workspace").label.as_deref(),
            Some("New worktree")
        );
        assert!(shows(&rt, "Keep typing") && rt.find("projects-loading").is_none());
        assert!(rx.try_recv().is_err());
    }

    fn live_draft() -> (Runtime<Window>, Receiver<Value>) {
        drafting(live_runtime())
    }

    /// The next frame, past those a new thread sends to follow its checkout.
    fn past_checkout(rx: &Receiver<Value>) -> Result<Value, std::sync::mpsc::TryRecvError> {
        rx.try_iter()
            .find(|frame| {
                let of = |value: &Value| {
                    value["id"] == "git.status"
                        || value["id"] == "machines.status"
                        || value["input"]["stream"] == "git.status"
                };
                frame["method"] != "@effect/rpc/Interrupt" && !of(&frame["params"])
            })
            .ok_or(std::sync::mpsc::TryRecvError::Empty)
    }

    fn drafting(
        (mut rt, rx): (Runtime<Window>, Receiver<Value>),
    ) -> (Runtime<Window>, Receiver<Value>) {
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
        );
        rt.click("new-thread");
        rt.frame(0.016);
        assert_eq!(
            element(&rt, "header-project").text.as_deref(),
            Some("Project")
        );
        assert!(rt.find("draft-workspace").is_some() && rt.find("projects-loading").is_none());
        assert_eq!(
            element(&rt, "header-title").text.as_deref(),
            Some("New thread")
        );
        assert!(rt.find("header-new").is_some() && rt.find("thread-options").is_none());
        rt.frame(0.3);
        let list = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "projects.list")
            .unwrap();
        reply(
            &mut rt,
            &list,
            json!({"projects":[
                {"id":"p","title":"Project","workspaceRoot":"/repo"},
                {"id":"other","title":"Other","workspaceRoot":"/other","defaultThreadEnvMode":"worktree","defaultModelSelection":{"instanceId":"agent","model":"demo"}}
            ]}),
        );
        rt.frame(0.5);
        (rt, rx)
    }

    #[test]
    fn live_settled_pages_in_both_layouts_without_replacing_the_workspace() {
        let (mut rt, rx) = live_header();
        let counts = |count| json!([{"projectId":"p","count":count}]);
        let active = json!({"threadId":"t","title":"Live","projectId":"p","section":"active",
            "orderKey":"a","providerInstanceId":"scripted","updatedAt":"2026-12-15T10:10:00Z"});
        let since = "2026-10-01T00:00:00.000Z";
        let older = json!({"threadId":"old","title":"Earlier","projectId":"p","section":"settled",
            "orderKey":"b","providerInstanceId":"scripted","settledAt":since,"updatedAt":since});
        let snapshot = |remaining| {
            json!({"kind":"snapshot","projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}],
            "rows":[active,older],"olderSettled":counts(remaining)})
        };
        rt.click("composer-t");
        rt.paste("Keep writing");
        sidebar_change(
            &mut rt,
            json!({"kind":"olderSettled","olderSettled":counts(26)}),
        );
        assert!(rt.find("settled-more").is_none() && rx.try_recv().is_err());
        rt.click("settled");
        rt.frame(0.5);
        let first = rx
            .try_recv()
            .expect("expanding a count-only Settled shelf requests its first page");
        assert_eq!(first["method"], "stream.subscribe");
        assert_eq!(
            first["params"],
            json!({"id":"threads.sidebar","input":{"activityFor":"bots","olderSettledLimit":25}})
        );
        let id = first["id"].as_str().unwrap();
        assert_ne!(id, "1");
        assert!(shows(&rt, "Show older threads") && rt.find("settled-progress").is_none());
        rt.click("settled-more");
        rt.frame(0.2);
        assert!(rx.try_recv().is_err());
        deliver(&mut rt, id, snapshot(25));
        assert_eq!(
            rx.try_recv().unwrap(),
            json!({"method":"@effect/rpc/Interrupt","params":{"requestId":"1"}})
        );
        receive(&mut rt, interrupted("1"));
        sidebar_change(&mut rt, json!({"kind":"row.removed","threadId":"old"}));
        assert!(rt.find("old").is_some() && shows(&rt, "Keep writing"));
        assert!(shows(&rt, "26") && rt.find("settled-progress").is_none());
        rt.click("settled");
        rt.frame(0.5);
        rt.click("settled");
        rt.frame(0.5);
        assert!(rx.try_recv().is_err());
        workspace_action(&mut rt, "by-project");
        rt.frame(0.5);
        answer_projects(&mut rt, &rx);
        rt.update(|_, tx| tx.focus("old", true));
        rt.frame(0.016);
        press(&mut rt, rune::Key::Down);
        assert_eq!(rt.presented_focus_key(), Some("settled-more"));
        press(&mut rt, rune::Key::Enter);
        let next = rx.try_recv().unwrap();
        assert_eq!(
            next["params"]["input"],
            json!({"activityFor":"bots","olderSettledLimit":50,"settledSince":since})
        );
        receive(
            &mut rt,
            Data::from_json(&json!({"id":next["id"],"error":{"message":"Unavailable"}})),
        );
        assert!(rt.find("old").is_some() && rt.find("kernel-error").is_none());
        assert!(shows(&rt, "Retry") && shows(&rt, "Unavailable"));
        rt.click("settled-more");
        rt.frame(0.2);
        let retry = rx.try_recv().unwrap();
        assert_eq!(retry["params"], next["params"]);
        deliver(&mut rt, retry["id"].as_str().unwrap(), snapshot(0));
        rt.frame(0.5);
        assert_eq!(rx.try_recv().unwrap()["params"]["requestId"], id);
        assert!(rt.find("settled-more").is_none() && shows(&rt, "Keep writing"));
        let current = retry["id"].as_str().unwrap();
        deliver(
            &mut rt,
            current,
            json!({"kind":"olderSettled","olderSettled":counts(3)}),
        );
        rt.frame(0.5);
        assert!(rx.try_recv().is_err());
        rt.click("settled-more");
        rt.frame(0.2);
        let pending = rx.try_recv().unwrap();
        assert_eq!(pending["params"]["input"]["olderSettledLimit"], 75);
        offline(&mut rt);
        deliver(&mut rt, pending["id"].as_str().unwrap(), snapshot(0));
        rt.update(|s, _| {
            let restore = s.shell.script.query("subscribe", []).unwrap().to_json();
            assert_eq!(restore["id"], "1");
            assert_eq!(restore["params"], retry["params"]);
        });
        deliver(&mut rt, "1", snapshot(3));
        assert!(shows(&rt, "Keep writing") && rt.find("old").is_some());
        assert!(
            !rx.try_iter()
                .any(|call| call["params"]["id"] == "threads.sidebar")
        );
    }

    fn choose_project_in_files(rt: &mut Runtime<Window>, rx: &Receiver<Value>) {
        rt.frame(0.2);
        assert!(rt.find("add-project-dialog").is_some() && rt.file_dialog().is_none());
        rt.click("add-project-source-local");
        rt.frame(0.1);
        let browse = rx.try_recv().unwrap();
        assert_eq!(browse["params"]["id"], "threads.browse");
        assert!(
            browse["params"]["input"] == json!({})
                || browse["params"]["input"] == json!({"path":"/code"})
        );
        reply(
            rt,
            &browse,
            json!({"path":"/code","parent":"/","entries":[],"recent":[],"truncated":false}),
        );
        rt.click("add-project-choose-folder");
        rt.frame(0.1);
        assert!(matches!(
            rt.file_dialog(),
            Some((rune::FileDialogKind::Folder, _))
        ));
        assert!(!rt.file_dialog_multiple());
    }

    #[test]
    fn live_add_project_picks_one_existing_folder_without_starting_a_thread() {
        let (mut rt, rx) = live_draft();
        rt.click("composer-new");
        rt.paste("Keep this draft");
        workspace_action(&mut rt, "by-project");
        rt.frame(0.4);
        let mut projects = vec![json!({"id":"p","title":"Project","workspaceRoot":"/repo"})];
        projects.extend((0..32).map(|i|json!({"id":format!("p-{i}"),"title":format!("Folder {i}"),"workspaceRoot":format!("/repo-{i}")})));
        let list = rx.try_recv().unwrap();
        reply(&mut rt, &list, json!({"projects":projects}));
        rt.frame(0.5);
        let choose = |rt: &mut Runtime<Window>, folder: Option<&str>| {
            rt.click("add-project");
            choose_project_in_files(rt, &rx);
            let later = rt.wall_time() + std::time::Duration::from_secs(3);
            rt.set_wall_time(later);
            rt.resolve_file_dialog(folder.map(Into::into)).unwrap();
            rt.frame(0.2);
            if folder.is_none() {
                assert!(rt.find("add-project-dialog").is_some());
                press(rt, rune::Key::Escape);
                rt.frame(0.2);
            }
        };
        choose(&mut rt, None);
        choose(&mut rt, Some("/repo "));
        assert!(
            element(&rt, "project-error")
                .path
                .starts_with(&element(&rt, "sidebar").path)
        );
        choose(&mut rt, Some("/repo"));
        assert!(rx.try_recv().is_err());
        choose(&mut rt, Some("/missing"));
        let missing = rx.try_recv().unwrap();
        assert_eq!(
            missing["params"],
            json!({"id":"projects.add","input":{"folder":"/missing"}})
        );
        receive(
            &mut rt,
            Data::from_json(
                &json!({"id":missing["id"],"error":{"message":"There is no folder at /missing."}}),
            ),
        );
        assert!(shows(&rt, "There is no folder at /missing."));
        let folder = "/code/Guía de subidas";
        choose(&mut rt, Some(folder));
        let add = rx.try_recv().unwrap();
        assert_eq!(
            add["params"],
            json!({"id":"projects.add","input":{"folder":folder}})
        );
        rt.click("add-project");
        rt.frame(0.016);
        assert!(rt.file_dialog().is_none() && rx.try_recv().is_err());
        let project = json!({"id":"added","title":"Guía de subidas","workspaceRoot":folder});
        reply(&mut rt, &add, json!({"project":project}));
        assert!(rt.find("p").is_some() && rt.find("project-error").is_none());
        let refresh = rx.try_recv().unwrap();
        assert_eq!(refresh["params"], json!({"id":"projects.list","input":{}}));
        projects.push(project);
        reply(&mut rt, &refresh, json!({"projects":projects}));
        rt.frame(0.5);
        let [_, y, _, h] = rect(&rt, "added");
        assert!(y >= 48. && y + h <= rect(&rt, "footer")[1]);
        assert_eq!(
            element(&rt, "header-project").text.as_deref(),
            Some("Project")
        );
        assert!(shows(&rt, "Keep this draft") && rx.try_recv().is_err());
    }

    #[test]
    fn live_add_project_discards_old_picker_answers_and_never_replays_writes() {
        let (mut rt, rx) = live_header();
        workspace_action(&mut rt, "by-project");
        rt.frame(0.5);
        answer_projects(&mut rt, &rx);
        rt.update(|_, tx| tx.focus("add-project", true));
        rt.frame(0.016);
        press(&mut rt, rune::Key::Enter);
        choose_project_in_files(&mut rt, &rx);
        offline(&mut rt);
        connect(&mut rt, &rx);
        rt.resolve_file_dialog(Some("/stale".into())).unwrap();
        rt.frame(0.2);
        assert!(rx.try_recv().is_err());
        rt.click("add-project");
        choose_project_in_files(&mut rt, &rx);
        rt.resolve_file_dialog(Some("/next".into())).unwrap();
        rt.frame(0.2);
        let add = rx.try_recv().unwrap();
        assert_eq!(add["params"]["input"], json!({"folder":"/next"}));
        offline(&mut rt);
        connect(&mut rt, &rx);
        reply(&mut rt, &add, json!({"project":{"id":"next"}}));
        assert!(rt.find("project-error-add").is_some() && rt.find("header-t").is_some());
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn live_project_sidebar_uses_listed_projects_and_confirmed_pins() {
        let (mut rt, rx) = live_header();
        let clipboard = rune::clipboard::memory();
        rt.use_clipboard(&clipboard);
        let tap = |rt: &mut Runtime<Window>, key: &str| {
            rt.click(key);
            rt.frame(0.45);
        };
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","providerInstanceId":"agent","title":"Live",
            "section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z","group":{"id":"g","name":"Review"}}}),
        );
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"loose","projectId":"internal","providerInstanceId":"agent","noProject":true,"title":"Plan",
            "section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        rt.click("composer-t");
        rt.paste("Keep my draft");
        tap(&mut rt, "spaces");
        tap(&mut rt, "by-project");
        let list = rx.try_recv().unwrap();
        assert_eq!(list["params"]["id"], "projects.list");
        assert!(element(&rt, "add-project").focusable);
        let p = json!({"id":"p","title":"Project","workspaceRoot":"/repo"});
        let mut empty = json!({"id":"empty","title":"Empty","workspaceRoot":"/empty","defaultThreadEnvMode":"worktree","defaultModelSelection":null});
        reply(&mut rt, &list, json!({"projects":[p,empty]}));
        rt.frame(0.5);
        assert!(rt.find("t").is_some() && rt.find("options-p-group-g").is_some());
        let row = element(&rt, "content-t").path;
        assert!(
            rt.elements()
                .iter()
                .any(|e| e.path.starts_with(&row) && e.role == "icon" && !e.exiting)
        );
        tap(&mut rt, "options-p-group-g");
        tap(&mut rt, "group-rename");
        assert_eq!(focused(&rt).as_deref(), Some("rename-p-group-g"));
        press(&mut rt, rune::Key::Escape);
        assert!(rect(&rt, "p")[1] < rect(&rt, "empty")[1]);
        tap(&mut rt, "options-no-project");
        assert!(rt.find("project-new-thread").is_some());
        assert!(rt.find("project-copy-path").is_none() && rt.find("project-pin").is_none());
        press(&mut rt, rune::Key::Escape);
        tap(&mut rt, "options-empty");
        tap(&mut rt, "project-copy-path");
        assert_eq!(clipboard.content().unwrap().text(), "/empty");
        tap(&mut rt, "options-empty");
        tap(&mut rt, "project-pin");
        let pin = rx.try_recv().unwrap();
        assert_eq!(
            pin["params"],
            json!({"id":"projects.update","input":{"projectId":"empty","pinned":true}})
        );
        tap(&mut rt, "options-empty");
        assert!(!element(&rt, "project-pin").focusable);
        press(&mut rt, rune::Key::Escape);
        assert!(rect(&rt, "p")[1] < rect(&rt, "empty")[1]);
        empty["pinnedAt"] = json!("2026-12-15T10:12:00Z");
        reply(&mut rt, &pin, json!({"project":empty}));
        let order = rx
            .try_recv()
            .expect("read the authoritative project order after pinning");
        assert_eq!(order["params"], list["params"]);
        reply(&mut rt, &order, json!({"projects":[empty,p]}));
        rt.frame(0.5);
        assert!(rect(&rt, "p")[1] > rect(&rt, "empty")[1]);
        assert!(shows(&rt, "Keep my draft") && rt.find("header-t").is_some());
        tap(&mut rt, "options-empty");
        assert!(shows(&rt, "Unpin project"));
        tap(&mut rt, "project-pin");
        let unpin = rx.try_recv().unwrap();
        assert_eq!(
            unpin["params"]["input"],
            json!({"projectId":"empty","pinned":false})
        );
        receive(
            &mut rt,
            Data::from_json(&json!({"id":unpin["id"],"error":{"message":"Pin refused"}})),
        );
        assert!(shows(&rt, "Pin refused") && rect(&rt, "p")[1] > rect(&rt, "empty")[1]);
        toasts::swipe_away(&mut rt, "project-error-empty");
        assert!(rx.try_recv().is_err());
        tap(&mut rt, "options-empty");
        tap(&mut rt, "project-pin");
        let retry = rx.try_recv().unwrap();
        assert_eq!(retry["params"], unpin["params"]);
        tap(&mut rt, "spaces");
        tap(&mut rt, "by-status");
        tap(&mut rt, "spaces");
        tap(&mut rt, "by-project");
        let stale = rx.try_recv().unwrap();
        let pinned = empty.clone();
        empty["pinnedAt"] = Value::Null;
        reply(&mut rt, &retry, json!({"project":empty}));
        let updated = rx.try_recv().unwrap();
        assert_eq!(updated["params"], list["params"]);
        reply(&mut rt, &updated, json!({"projects":[p,empty]}));
        reply(&mut rt, &stale, json!({"projects":[pinned,p]}));
        rt.frame(0.5);
        assert!(rect(&rt, "p")[1] < rect(&rt, "empty")[1]);
        tap(&mut rt, "options-empty");
        assert!(shows(&rt, "Pin project"));
        tap(&mut rt, "project-new-thread");
        let refresh = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "projects.list")
            .unwrap();
        assert!(shows(&rt, "Empty") && shows(&rt, "New worktree"));
        empty["defaultModelSelection"] = json!({"instanceId":"agent","model":"demo"});
        reply(&mut rt, &refresh, json!({"projects":[empty,p]}));
        assert!(
            shows(&rt, "Demo model"),
            "the draft kept the prefetch's missing default model"
        );
        assert_eq!(
            element(&rt, "header-project").text.as_deref(),
            Some("Empty")
        );
        rt.click("composer-new");
        rt.paste("New work");
        tap(&mut rt, "spaces");
        tap(&mut rt, "by-status");
        assert!(shows(&rt, "New work") && rt.find("active-group-g").is_some());
        tap(&mut rt, "send");
        let create = rx.try_recv().unwrap();
        assert_eq!(create["params"]["id"], "threads.create");
        assert_eq!(create["params"]["input"]["folder"], "/empty");
        assert!(
            create["params"]["input"].get("workspace").is_none(),
            "a draft left on its default worktree lets the kernel fall back to the folder outside Git"
        );
        assert_eq!(create["params"]["input"]["modelSelection"]["model"], "demo");
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn live_no_project_empty_list_uses_the_catalog_and_sends_without_workspace() {
        let (mut rt, rx) = live_runtime();
        sidebar_change(
            &mut rt,
            json!({"kind":"snapshot","rows":[],"projects":[],"olderSettled":[]}),
        );
        rt.click("new-thread");
        rt.frame(0.3);
        for call in rx.try_iter() {
            if call["method"] == "extension.watch" {
                receive(
                    &mut rt,
                    Data::from_json(
                        &json!({"id":call["id"],"chunk":true,"result":[{"_tag":"Snapshot","extensions":[]}]}),
                    ),
                );
                continue;
            }
            match call["params"]["id"].as_str().unwrap() {
                "bots.all" => list_bots(&mut rt, call["id"].as_str().unwrap(), json!([])),
                "settings.changes" => deliver(
                    &mut rt,
                    call["id"].as_str().unwrap(),
                    json!({"_tag":"Snapshot","settings":[]}),
                ),
                "projects.list" => reply(&mut rt, &call, json!({"projects":[]})),
                "threads.providerChanges" => deliver(
                    &mut rt,
                    call["id"].as_str().unwrap(),
                    json!([{"id":"agent","driver":"codex","models":[{"slug":"demo","name":"Demo model"}]}]),
                ),
                "machines.status" => {}
                "spaces.list" => reply(&mut rt, &call, json!({"current":"default","spaces":[]})),
                id => panic!("unexpected {id}"),
            }
        }
        assert_eq!(
            element(&rt, "header-project").text.as_deref(),
            Some("No project")
        );
        assert!(rt.find("draft-workspace").is_none() && rt.find("send").is_none());
        assert!(shows(&rt, "Choose model"));
        rt.click("model");
        rt.frame(0.3);
        rt.click("model-demo");
        rt.frame(0.3);
        rt.click("composer-new");
        rt.paste("Outline a plan");
        press(&mut rt, rune::Key::Enter);
        let create = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "threads.create")
            .unwrap();
        assert_create(
            &create,
            json!({"folder":null,"accessMode":"approval-required","modelSelection":{"instanceId":"agent","model":"demo"}}),
        );
    }

    #[test]
    fn live_no_project_choice_survives_a_slow_reconnect_with_projects() {
        let (mut rt, rx) = live_draft();
        open_projects(&mut rt, &rx);
        rt.click("draft-project-none");
        rt.frame(0.3);
        rt.click("composer-new");
        rt.paste("Keep my choice");
        offline(&mut rt);
        assert_eq!(
            element(&rt, "header-project").text.as_deref(),
            Some("No project")
        );
        restore_sidebar(&mut rt);
        assert!(shows(&rt, "Keep my choice") && rt.find("send").is_none());
        assert_eq!(
            element(&rt, "header-project").text.as_deref(),
            Some("No project")
        );
        let list = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "projects.list")
            .unwrap();
        reply(
            &mut rt,
            &list,
            json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
        );
        assert!(rt.find("draft-workspace").is_none());
        rt.click("send");
        rt.frame(0.1);
        assert_create(
            &rx.try_recv().unwrap(),
            json!({"folder":null,"accessMode":"approval-required","modelSelection":{"instanceId":"scripted","model":"scripted-model"}}),
        );
    }

    #[test]
    fn live_no_project_thread_isolates_history_and_exposes_only_usable_surfaces() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[{"item":{"id":"first","type":"user_message","text":"Only in Live"}}]}}),
        );
        let loose = json!({"threadId":"loose","noProject":true,"projectId":"internal","title":"Plan","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z","worktreePath":"/isolated","branch":null});
        sidebar_change(&mut rt, json!({"kind":"row.updated","row":loose}));
        assert!(shows(&rt, "Only in Live"));
        offline(&mut rt);
        rt.click("loose");
        rt.frame(0.3);
        assert!(!shows(&rt, "Only in Live") && rx.try_recv().is_err());
        sidebar_change(
            &mut rt,
            json!({"kind":"snapshot","rows":[loose],"projects":[],"olderSettled":[]}),
        );
        assert!(!shows(&rt, "Only in Live"));
        assert_eq!(
            element(&rt, "header-project").text.as_deref(),
            Some("No project")
        );
        let sub = rx.try_recv().unwrap();
        assert_eq!(sub["params"]["input"]["threadId"], "loose");
        deliver(
            &mut rt,
            sub["id"].as_str().unwrap(),
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
        );
        rt.click("right-panel");
        rt.frame(0.4);
        assert!(rt.find("surface-terminal").is_some() && rt.find("surface-diff").is_none());
        rt.click("surface-folder");
        rt.frame(0.3);
        let reads: Vec<_> = rx.try_iter().collect();
        assert!(!reads.iter().any(|f| f["params"]["id"] == "git.refresh"));
        assert!(reads.iter().any(
            |f| f["params"] == json!({"id":"projects.listEntries","input":{"cwd":"/isolated"}})
        ));
        rt.click("composer-loose");
        rt.paste("Continue");
        press(&mut rt, rune::Key::Enter);
        assert_send(
            &rx.try_recv().unwrap(),
            json!({"threadId":"loose","text":"Continue"}),
        );
    }

    #[test]
    fn live_first_send_keeps_the_composer_and_reconciles_before_the_sidebar_row() {
        let (mut rt, rx) = live_draft();
        rt.click("composer-new");
        rt.paste("First message");
        let position = rect(&rt, "header-project");
        rt.click("send");
        rt.frame(0.016);
        let create = rx.try_recv().unwrap();
        assert_eq!(create["params"]["id"], "threads.create");
        assert_eq!(create["params"]["input"]["workspace"]["type"], "folder");
        let check = |rt: &Runtime<Window>| {
            assert_eq!(rect(rt, "header-project"), position);
            assert_eq!(
                element(rt, "header-project").text.as_deref(),
                Some("Project")
            );
            assert!(
                rt.find("composer").is_some(),
                "composer disappeared during Send"
            );
            assert_eq!(
                rt.elements()
                    .iter()
                    .filter(|el| !el.exiting && el.text.as_deref() == Some("First message"))
                    .count(),
                1
            );
            element(rt, "composer").target
        };
        let bounds = check(&rt);
        rt.click("composer-new");
        rt.paste("Follow up");
        press(&mut rt, rune::Key::Enter);
        assert!(rx.try_recv().is_err());
        reply(&mut rt, &create, json!({"threadId":"fresh"}));
        assert_eq!(check(&rt), bounds);
        rt.update(|s, _| {
            assert_eq!(
                s.text_fields.get("composer-fresh").map(|e| e.text.as_str()),
                Some("Follow up")
            );
            assert!(!s.text_fields.contains_key("composer-new"));
        });
        let calls: Vec<_> = rx.try_iter().collect();
        let send = calls
            .iter()
            .find(|v| v["params"]["id"] == "threads.send")
            .unwrap();
        assert_eq!(send["params"]["input"]["text"], "First message");
        let stream = calls
            .iter()
            .find(|v| v["method"] == "stream.subscribe")
            .unwrap()["id"]
            .as_str()
            .unwrap();
        reply(
            &mut rt,
            send,
            json!({"messageId":"message","runId":"run","delivery":"started","status":"starting"}),
        );
        assert_eq!(check(&rt), bounds);
        deliver(
            &mut rt,
            stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
        );
        assert_eq!(check(&rt), bounds);
        assert!(
            rt.find("send-disabled").is_some(),
            "stale snapshot re-enabled Send before the run arrived"
        );
        assert!(rt.find("interrupt").is_none());
        rt.click("composer-fresh");
        rt.paste("!");
        press(&mut rt, rune::Key::Enter);
        assert!(rx.try_recv().is_err());
        let message = json!({"id":"m","messageId":"message","type":"user_message","runId":"run","text":"First message"});
        deliver(
            &mut rt,
            stream,
            json!({"kind":"event","event":{"type":"turn-item.updated","payload":message}}),
        );
        assert_eq!(check(&rt), bounds);
        assert!(
            rt.find("send-disabled").is_some(),
            "the message arrived before the run"
        );
        rt.update(|s, _| {
            s.shell.script.call("sidebar",[chunk("1",json!({"kind":"row.updated","row":{
            "threadId":"fresh","projectId":"p","title":"Fresh","runtimeMode":"approval-required",
            "modelSelection":{"instanceId":"scripted","model":"scripted-model"},
            "section":"active","orderKey":"c","updatedAt":"2026-12-15T10:10:00Z"
        }}))]).unwrap()
        });
        rt.frame(0.5);
        deliver(
            &mut rt,
            stream,
            json!({"kind":"snapshot","projection":{"runs":[{"id":"run","status":"running"}],"visibleTurnItems":[{"item":message}]}}),
        );
        assert_eq!(check(&rt), bounds);
        checkout_read(&rx, "/repo");
        assert_eq!(element(&rt, "header-title").text.as_deref(), Some("Fresh"));
        assert!(rt.find("thread-options").is_some());
        assert!(rt.find("send").is_some());
        assert!(rx.try_recv().is_err());
        rt.click("send");
        rt.frame(0.1);
        assert_send(
            &rx.try_recv().unwrap(),
            json!({"threadId":"fresh","text":"Follow up!"}),
        );
        assert!(rt.find("interrupt").is_some());
    }

    fn assert_model_face(rt: &Runtime<Window>, name: &str, effort: &str, mode: Option<&str>) {
        let prefix = format!("{}/", element(rt, "model").path);
        let children: Vec<_> = rt
            .elements()
            .into_iter()
            .filter(|e| !e.exiting && e.path.starts_with(&prefix))
            .collect();
        let visible: Vec<_> = children.iter().filter_map(|e| e.text.as_deref()).collect();
        assert_eq!(visible, [name, effort]);
        let icons = children.iter().filter(|e| e.role == "icon").count();
        assert_eq!(icons, 1 + usize::from(mode.is_some()));
        if let Some(symbol) = mode {
            assert!(
                element(rt, &format!("model-mode-{symbol}"))
                    .path
                    .starts_with(&prefix)
            );
        }
    }

    #[test]
    fn live_draft_uses_the_shared_workspace_access_and_model_pickers() {
        let (mut rt, rx) = live_draft();
        assert!(rt.find("draft-toolbar").is_some());
        open_projects(&mut rt, &rx);
        rt.click("draft-project-other");
        rt.frame(0.3);
        assert_eq!(
            element(&rt, "header-project").text.as_deref(),
            Some("Other")
        );
        assert!(shows(&rt, "Demo model"));
        assert_eq!(
            element(&rt, "draft-workspace").label.as_deref(),
            Some("New worktree")
        );
        rt.click("draft-workspace");
        rt.frame(0.3);
        rt.click("draft-folder");
        rt.frame(0.3);
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        offline(&mut rt);
        restore_sidebar(&mut rt);
        let listing = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "projects.list")
            .unwrap();
        reply(
            &mut rt,
            &listing,
            json!({"projects":[{"id":"other","title":"Other","workspaceRoot":"/other","defaultThreadEnvMode":"worktree","defaultModelSelection":{"instanceId":"agent","model":"demo"}}]}),
        );
        assert_eq!(
            element(&rt, "draft-workspace").label.as_deref(),
            Some("Current checkout")
        );
        rt.click("draft-workspace");
        rt.frame(0.3);
        rt.click("draft-worktree");
        rt.frame(0.3);
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        rt.click("access");
        rt.frame(0.3);
        rt.click("access-auto-accept-edits");
        rt.frame(0.3);
        rt.click("model");
        rt.frame(0.3);
        assert!(
            rt.find("rail-presets").is_some(),
            "a live draft offers saved presets"
        );
        rt.click("effort");
        rt.frame(0.2);
        rt.click("effort-high");
        rt.frame(0.3);
        rt.click("speed");
        rt.frame(0.3);
        rt.click("speed-menu-fast");
        rt.frame(0.3);
        assert_eq!(
            past_checkout(&rx).unwrap()["params"]["id"],
            "threads.providers"
        );
        rt.click("model-demo");
        rt.frame(0.3);
        assert_model_face(&rt, "Demo model", "High", Some("fast"));
        rt.click("composer-new");
        rt.paste("Test the app");
        rt.click("send");
        rt.frame(0.1);
        let create = past_checkout(&rx).unwrap();
        let input = &create["params"]["input"];
        assert_eq!(input["folder"], "/other");
        assert_eq!(
            input["modelSelection"],
            json!({"instanceId":"agent","model":"demo","options":[
                 {"id":"effort","value":"high"},{"id":"fastMode","value":true}
            ]})
        );
        assert_eq!(input["workspace"]["type"], "worktree");
        assert_eq!(input["accessMode"], "auto-accept-edits");
    }

    #[test]
    fn live_active_picker_changes_use_commands_and_recover_from_refusal() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
        );
        assert!(rt.find("access").is_some());
        rt.click("access");
        rt.frame(0.3);
        rt.click("access-auto");
        rt.frame(0.3);
        let access = rx.try_recv().unwrap();
        assert_eq!(
            access["params"],
            json!({"id":"threads.setAccessMode","input":{"threadId":"t","accessMode":"auto"}})
        );
        receive(
            &mut rt,
            Data::from_json(&json!({"id":access["id"],"error":{"message":"Access refused"}})),
        );
        assert_local_feedback(&rt, "composer-area", "Access refused");
        assert_eq!(
            element(&rt, "access").label.as_deref(),
            Some("Access: Ask for approval")
        );
        rt.click("model");
        rt.frame(0.3);
        assert_eq!(rx.try_recv().unwrap()["params"]["id"], "threads.providers");
        rt.click("model-demo");
        rt.frame(0.3);
        let model = rx.try_recv().unwrap();
        assert_eq!(model["params"]["id"], "threads.setModel");
        assert_eq!(model["params"]["input"]["threadId"], "t");
        assert_eq!(model["params"]["input"]["modelSelection"]["model"], "demo");
    }

    #[test]
    fn live_picker_discards_unsaved_choices_on_thread_change_or_disconnect() {
        for disconnect in [false, true] {
            let (mut rt, rx) = live_runtime();
            let stream = connect(&mut rt, &rx);
            let snapshot =
                json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}});
            deliver(&mut rt, &stream, snapshot.clone());
            let mut click = |key| {
                rt.click(key);
                rt.frame(0.3);
            };
            click("model");
            assert_eq!(rx.try_recv().unwrap()["params"]["id"], "threads.providers");
            click("model-demo");
            let first = rx.try_recv().unwrap();
            assert_eq!(first["params"]["id"], "threads.setModel");
            click("model");
            assert_eq!(rx.try_recv().unwrap()["params"]["id"], "threads.providers");
            click("speed");
            click("speed-menu-fast");
            assert!(rx.try_recv().is_err());
            assert!(element(&rt, "model").label.unwrap().ends_with(" · Fast"));
            if disconnect {
                offline(&mut rt);
                let restored = connect(&mut rt, &rx);
                deliver(&mut rt, &restored, snapshot);
                assert!(shows(&rt, "scripted-model"));
            } else {
                press(&mut rt, rune::Key::Escape);
                rt.click("new-thread");
                rt.frame(0.3);
                assert!(
                    rx.try_iter()
                        .any(|command| command["params"]["id"] == "projects.list")
                );
            }
            reply(&mut rt, &first, json!({}));
            assert!(
                !rx.try_iter()
                    .any(|command| command["params"]["id"] == "threads.setModel")
            );
        }
    }

    #[test]
    fn live_picker_tracks_inherited_and_explicit_effort_and_speed_across_models() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
        );
        let select = |rt: &mut Runtime<Window>, selection: Value| {
            rt.update(|s, _| s.shell.script.call("sidebar", [chunk("1", json!({
                "kind":"row.updated","row":{"threadId":"t","projectId":"p","title":"Live",
                "modelSelection":selection,"section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z"}
            }))]).unwrap());
            rt.frame(0.3);
        };
        select(
            &mut rt,
            json!({"instanceId":"codex","model":"gpt-6.3-astra",
                "options":[{"id":"reasoningEffort","value":"high"}]}),
        );
        assert_model_face(&rt, "GPT-6.3 Astra", "High", None);
        select(
            &mut rt,
            json!({"instanceId":"codex","model":"gpt-6.3-astra"}),
        );
        assert_eq!(
            element(&rt, "model").label.as_deref(),
            Some("Model: GPT-6.3 Astra")
        );
        for (id, value, mode) in [
            ("fastMode", json!(true), "fast"),
            ("fastMode", json!(false), "standard"),
            ("serviceTier", json!("priority"), "fast"),
            ("serviceTier", json!("default"), "standard"),
        ] {
            select(
                &mut rt,
                json!({"instanceId":"codex","model":"gpt-6.3-astra","options":[
                    {"id":"reasoningEffort","value":"medium"},{"id":id,"value":value}
                ]}),
            );
            assert_model_face(&rt, "GPT-6.3 Astra", "Medium", Some(mode));
        }
        let before_catalog = rect(&rt, "model");
        rt.click("model");
        rt.frame(0.2);
        let catalog = rx.try_recv().unwrap();
        reply(
            &mut rt,
            &catalog,
            json!([{
                "id":"codex","driver":"codex","name":"Codex","available":true,
                "models":[{"slug":"gpt-6.3-astra","name":"GPT-6.3-Astra","capabilities":{"optionDescriptors":[
                    {"id":"reasoningEffort","type":"select","label":"Reasoning","currentValue":"medium","options":[
                        {"id":"low","label":"Low"},{"id":"medium","label":"Medium","isDefault":true},
                        {"id":"high","label":"High"},{"id":"xhigh","label":"Extra High"},
                        {"id":"max","label":"Max"},{"id":"ultra","label":"Ultra"},{"id":"persistent","label":"persistent"}
                    ]},
                    {"id":"serviceTier","type":"select","label":"Service Tier","currentValue":"priority","options":[
                        {"id":"default","label":"Standard"},{"id":"priority","label":"Fast","isDefault":true}
                    ]},
                    {"id":"cyberAccessProgram","type":"select","label":"Cyber Access","currentValue":"standard","options":[
                        {"id":"standard","label":"Standard","isDefault":true}
                    ]}
                ]}}]
            },{
                "id":"other","driver":"claudeAgent","name":"Other","available":true,
                "models":[{"slug":"other-model","name":"Other model","capabilities":{"optionDescriptors":[
                    {"id":"effort","type":"select","label":"Effort","options":[
                        {"id":"low","label":"Low","isDefault":true},{"id":"high","label":"High"}
                    ]}
                ]}}]
            }]),
        );
        rt.frame(0.3);
        assert_model_face(&rt, "GPT-6.3 Astra", "Medium", Some("standard"));
        assert_eq!(rect(&rt, "model"), before_catalog);
        select(
            &mut rt,
            json!({"instanceId":"codex","model":"gpt-6.3-astra"}),
        );
        let effort = element(&rt, "effort");
        let speed = element(&rt, "speed");
        assert_eq!(effort.label.as_deref(), Some("Effort: Medium"));
        assert_eq!(speed.label.as_deref(), Some("Speed: Fast"));
        assert_model_face(&rt, "GPT-6.3 Astra", "Medium", Some("fast"));
        let menu = element(&rt, "model-menu").target;
        assert_eq!(menu[2], 412.);
        assert_eq!(effort.target[0] - menu[0], 12.);
        assert_eq!(effort.target[2], speed.target[2]);
        assert_eq!(speed.target[0] - effort.target[0] - effort.target[2], 10.);
        assert!(rt.find("effort-high").is_none());
        rt.click("effort");
        rt.frame(0.3);
        let choices = element(&rt, "effort-menu").target;
        assert_eq!(choices[0], effort.target[0]);
        assert_eq!(choices[2], effort.target[2]);
        assert_eq!(choices[1] + choices[3] + 6., effort.target[1]);
        assert_eq!(focused(&rt).as_deref(), Some("effort-medium"));
        for id in [
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
            "ultra",
            "persistent",
        ] {
            assert!(rt.find(&format!("effort-{id}")).is_some());
        }
        press(&mut rt, rune::Key::Home);
        assert_eq!(focused(&rt).as_deref(), Some("effort-low"));
        press(&mut rt, rune::Key::Up);
        assert_eq!(focused(&rt).as_deref(), Some("effort-persistent"));
        press(&mut rt, rune::Key::Home);
        press(&mut rt, rune::Key::Down);
        press(&mut rt, rune::Key::Down);
        assert_eq!(focused(&rt).as_deref(), Some("effort-high"));
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.2);
        let set = rx.try_recv().unwrap();
        let chosen = json!({"instanceId":"codex","model":"gpt-6.3-astra","options":[{"id":"reasoningEffort","value":"high"}]});
        assert_eq!(
            set["params"],
            json!({"id":"threads.setModel","input":{"threadId":"t","modelSelection":chosen}})
        );
        select(&mut rt, chosen);
        assert_eq!(focused(&rt).as_deref(), Some("effort"));
        let speed_menu = |rt: &mut Runtime<Window>, tier: &str| {
            rt.click("speed");
            rt.frame(0.2);
            let choices = element(rt, "speed-menu").target;
            assert_eq!(choices[0], speed.target[0]);
            assert_eq!(choices[2], speed.target[2]);
            assert_eq!(choices[1] + choices[3] + 6., speed.target[1]);
            rt.click(&format!("speed-menu-{tier}"));
            rt.frame(0.2);
        };
        speed_menu(&mut rt, "default");
        assert!(rx.try_recv().is_err());
        reply(&mut rt, &set, json!({}));
        let standard = rx
            .try_recv()
            .expect("save the speed chosen while effort was in flight");
        let combined = |call: &Value, level: &str, tier: &str| {
            let selection = &call["params"]["input"]["modelSelection"];
            assert_eq!(
                selection["options"],
                json!([
                    {"id":"reasoningEffort","value":level},{"id":"serviceTier","value":tier}
                ])
            );
            selection.clone()
        };
        let high = combined(&standard, "high", "default");
        reply(&mut rt, &standard, json!({}));
        assert_eq!(
            element(&rt, "model").label.as_deref(),
            Some("Model: GPT-6.3 Astra, High · Standard")
        );
        assert_model_face(&rt, "GPT-6.3 Astra", "High", Some("standard"));
        rt.click("effort");
        rt.frame(0.2);
        rt.click("effort-low");
        rt.frame(0.2);
        let low = rx.try_recv().unwrap();
        let selection = combined(&low, "low", "default");
        select(&mut rt, high);
        assert_eq!(element(&rt, "effort").label.as_deref(), Some("Effort: Low"));
        reply(&mut rt, &low, json!({}));
        select(&mut rt, selection);
        speed_menu(&mut rt, "priority");
        let fast = rx.try_recv().unwrap();
        let selection = combined(&fast, "low", "priority");
        reply(&mut rt, &fast, json!({}));
        select(&mut rt, selection);
        assert_eq!(element(&rt, "speed").label.as_deref(), Some("Speed: Fast"));
        rt.click("rail-other");
        rt.frame(0.2);
        rt.click("model-other-model");
        rt.frame(0.2);
        let set = rx.try_recv().unwrap();
        let selection = &set["params"]["input"]["modelSelection"];
        assert_eq!(
            selection,
            &json!({"instanceId":"other","model":"other-model","options":[{"id":"effort","value":"low"}]})
        );
        reply(&mut rt, &set, json!({}));
        select(&mut rt, selection.clone());
        rt.click("model");
        rt.frame(0.3);
        assert_eq!(element(&rt, "effort").label.as_deref(), Some("Effort: Low"));
        assert!(rt.find("speed").is_none());
        assert_model_face(&rt, "Other model", "Low", None);
    }

    #[test]
    fn live_picker_finds_a_model_by_the_name_the_composer_shows() {
        let (mut rt, rx) = live_draft();
        open_projects(&mut rt, &rx);
        rt.click("draft-project-other");
        rt.frame(0.3);
        rt.click("model");
        rt.frame(0.2);
        reply(
            &mut rt,
            &past_checkout(&rx).unwrap(),
            json!([{"id":"agent","driver":"codex","name":"Codex","models":[
                {"slug":"demo","name":"Demo"},
                {"slug":"gpt-6-luna","name":"GPT-6-Luna"}
            ]}]),
        );
        rt.frame(0.3);
        rt.paste("gpt-6 luna");
        rt.frame(0.3);
        assert_eq!(
            element(&rt, "model-gpt-6-luna").label.as_deref(),
            Some("GPT-6 Luna")
        );
        assert!(rt.find("model-demo").is_none());
    }

    #[test]
    fn live_picker_scrolls_long_catalogs_and_reveals_the_selection_on_reopen() {
        let (mut rt, rx) = live_draft();
        open_projects(&mut rt, &rx);
        rt.click("draft-project-other");
        rt.frame(0.3);
        rt.click("model");
        rt.frame(0.2);
        let models = (1..=14)
            .map(|i| json!({"slug":format!("m{i}"),"name":format!("Model {i}")}))
            .collect::<Vec<_>>();
        reply(
            &mut rt,
            &past_checkout(&rx).unwrap(),
            json!([
                {"id":"agent","driver":"codex","name":"Short","models":[{"slug":"demo","name":"Demo"}]},
                {"id":"other","driver":"claudeAgent","name":"Long","models":models}
            ]),
        );
        rt.frame(0.3);
        let check_last = |rt: &Runtime<Window>| {
            let menu = element(rt, "model-menu").rect;
            let last = element(rt, "model-m14").rect;
            assert!(
                last[1] >= menu[1] + 40. && last[1] + last[3] <= menu[1] + menu[3],
                "last model {last:?} outside picker {menu:?}"
            );
        };
        assert_eq!(element(&rt, "model-menu").rect[3], 328.);
        rt.click("rail-other");
        rt.frame(0.3);
        rt.click("model-search-0");
        for _ in 0..14 {
            press(&mut rt, rune::Key::Down);
        }
        rt.frame(0.4);
        assert_eq!(focused(&rt).as_deref(), Some("model-m14"));
        check_last(&rt);
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.3);
        assert_eq!(
            element(&rt, "model").label.as_deref(),
            Some("Model: Model 14")
        );
        rt.click("model");
        rt.frame(0.4);
        assert_eq!(focused(&rt).as_deref(), Some("model-search-0"));
        check_last(&rt);
    }

    #[test]
    fn live_model_picker_rechecks_providers_after_startup_probes() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
        );
        rt.click("model");
        rt.frame(0.1);
        let check = rx.try_recv().expect("refresh the model list on open");
        assert_eq!(check["params"]["id"], "threads.providers");
        reply(
            &mut rt,
            &check,
            json!([{"id":"agent","available":false,"reason":"Checking"}]),
        );
        assert!(rt.find("model-demo").is_none());
        press(&mut rt, rune::Key::Escape);
        rt.click("model");
        rt.frame(0.1);
        let retry = rx.try_recv().unwrap();
        assert!(rt.find("empty-models").is_none() && rt.find("model").is_some());
        assert!(!shows(&rt, "No models available"));
        assert_eq!(rect(&rt, "model-menu")[2..], [412., 42.]);
        let search = focused(&rt).unwrap();
        assert!(search.starts_with("model-search-"));
        rt.paste("fre");
        rt.frame(0.05);
        receive(
            &mut rt,
            Data::from_json(&json!({"id":retry["id"],"error":{"message":"Catalog offline"}})),
        );
        assert_local_feedback(&rt, "model-menu", "Catalog offline");
        rt.click("model-retry");
        rt.frame(0.1);
        let retry = rx.try_recv().unwrap();
        assert_eq!(retry["params"]["id"], "threads.providers");
        reply(
            &mut rt,
            &retry,
            json!([{"id":"agent","driver":"codex","available":true,"models":[{"slug":"fresh","name":"Fresh"},{"slug":"other","name":"Other"}]}]),
        );
        assert!(rt.find("model-fresh").is_some() && rt.find("model-other").is_none());
        assert_eq!(focused(&rt).as_ref(), Some(&search));
        rt.update(|s, _| assert_eq!(s.text_fields.get(&search).unwrap().text, "fre"));
    }

    #[test]
    fn live_multiple_questions_cannot_submit_an_incomplete_response() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let q = json!({"id":"q","question":"Which file?","header":"Choose","options":[]});
        let second = json!({"id":"note","question":"What changed?","header":"Notes","options":[]});
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[{"item":{
              "id":"ask","type":"user_input_request","requestId":"ask","status":"waiting","questions":[q,second]
            }}]}}),
        );
        assert!(rt.find("answer").is_none());
        assert!(!element(&rt, "request-next").focusable);
        assert!(shows(&rt, "Which file?"));
        assert!(rx.try_recv().is_err());
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[{"item":{
              "id":"ask","type":"user_input_request","requestId":"ask","status":"waiting","questions":[{
                "id":"target","question":"Which file?","header":"Choose","options":[{"label":"Readme","description":"Project readme","value":"README.md"}]
              }]
            }}]}}),
        );
        rt.click("answer");
        rt.frame(0.1);
        assert_eq!(
            rx.try_recv().unwrap()["params"],
            json!({"id":"threads.respond","input":{"threadId":"t","requestId":"ask","answers":{"target":"README.md"}}})
        );
    }

    #[test]
    fn live_run_errors_stay_out_of_messages_and_do_not_reappear_in_later_turns() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let mut data = json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","status":"failed"}],
            "visibleTurnItems":[
                {"item":{"type":"user_message","id":"a","runId":"r","text":"Check the upload"}},
                {"item":{"type":"error","id":"b","runId":"r","status":"failed","failure":{"message":"Provider unavailable"}}}
            ]
        }});
        deliver(&mut rt, &stream, data.clone());
        assert_local_feedback(&rt, "composer-area", "Provider unavailable");
        assert!(rt.find("tool-b").is_none() && shows(&rt, "Check the upload"));
        data["projection"]["runs"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"r2","status":"completed"}));
        deliver(&mut rt, &stream, data);
        assert!(!shows(&rt, "Provider unavailable") && rt.find("tool-b").is_none());
    }

    #[test]
    fn live_usage_limit_banner_schedules_resume_and_snooze() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let future = "2099-12-18T01:00:00.000Z";
        deliver(
            &mut rt,
            &stream,
            json!({
                "kind": "snapshot",
                "projection": {
                    "thread": {
                        "id": "t",
                        "title": "Wire Antigravity",
                        "usageLimitResetAt": future,
                        "limitRecovery": null,
                        "snoozedUntil": null,
                        "settledAt": null
                    },
                    "runs": [{"id": "r1", "status": "failed", "completedAt": "2026-12-17T20:00:00.000Z"}],
                    "visibleTurnItems": [
                        {"item": {"type": "user_message", "id": "u1", "runId": "r1", "text": "Finish provider"}},
                        {"item": {"type": "error", "id": "e1", "runId": "r1", "status": "failed", "failure": {"class": "usage_limit", "resetAt": future, "message": "Usage limit reached"}}}
                    ]
                }
            }),
        );
        assert!(rt.find("usage-limit-banner").is_some());
        assert!(shows(&rt, "Usage limit reached"));
        assert!(rt.find("usage-limit-resume").is_some());
        assert!(rt.find("usage-limit-snooze").is_some());
        let banner_rect = rect(&rt, "usage-limit-banner");
        let composer_rect = rect(&rt, "composer");
        assert!(
            banner_rect[1] < composer_rect[1],
            "usage-limit banner must sit tucked above the composer"
        );
        rt.click("usage-limit-resume");
        rt.frame(0.1);
        let resume_cmd = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "threads.setLimitRecovery")
            .expect("threads.setLimitRecovery for autoResume");
        assert_eq!(
            resume_cmd["params"]["input"],
            json!({
                "threadId": "t",
                "runId": "r1",
                "resetAt": future,
                "autoResume": true
            })
        );
        reply(&mut rt, &resume_cmd, json!({"ok": true}));
        rt.click("usage-limit-snooze");
        rt.frame(0.1);
        let snooze_cmd = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "threads.setLimitRecovery")
            .expect("threads.setLimitRecovery for snooze");
        assert_eq!(
            snooze_cmd["params"]["input"],
            json!({
                "threadId": "t",
                "runId": "r1",
                "resetAt": future,
                "snooze": true
            })
        );
        reply(&mut rt, &snooze_cmd, json!({"ok": true}));
    }

    fn assert_local_feedback(rt: &Runtime<Window>, control: &str, text: &str) {
        let parent = format!("{}/", element(rt, control).path);
        let paths: Vec<_> = rt
            .elements()
            .into_iter()
            .filter(|e| !e.exiting && e.text.as_deref() == Some(text))
            .map(|e| e.path)
            .collect();
        assert!(
            paths.len() == 1 && paths[0].starts_with(&parent),
            "{text:?} must appear only in {control}, got {paths:?}"
        );
    }

    #[test]
    fn live_attachment_failure_stays_with_the_originating_composer() {
        let (mut rt, rx) = live_draft();
        rt.click("composer-new");
        rt.paste("Keep my changes");
        rt.click("attach");
        rt.frame(0.1);
        rt.resolve_file_dialog_files(Some(vec!["unused".into(); 101]))
            .unwrap();
        rt.frame(0.2);
        assert_local_feedback(&rt, "attachment-error", "Choose up to 100 files at a time");
        assert!(shows(&rt, "Keep my changes") && rx.try_recv().is_err());
        rt.click("t");
        rt.frame(0.2);
        assert!(
            rt.find("attachment-error").is_none(),
            "draft file error leaked into thread"
        );
        new_thread_in(&mut rt, "p");
        let list = rx
            .try_iter()
            .find(|v| v["params"]["id"] == "projects.list")
            .unwrap();
        reply(
            &mut rt,
            &list,
            json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
        );
        assert!(rt.find("attachment-error").is_none());
    }

    #[test]
    fn live_picked_file_is_uploaded_before_send_and_claimed_once() {
        use base64::Engine;
        use std::sync::Arc;
        let (mut rt, rx) = live_draft();
        let (wake, ready) = channel();
        rt.update(|s, _| {
            s.rows.script.set_waker(Arc::new(move || {
                let _ = wake.send(());
            }))
        });
        assert!(rt.find("attach").is_some());
        rt.click("attach");
        rt.frame(0.1);
        assert!(rt.file_dialog_multiple());
        let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/brands/github.svg");
        rt.resolve_file_dialog_files(Some(vec![file.parent().unwrap().into(), file.clone()]))
            .unwrap();
        rt.frame(0.1);
        let next = |rt: &mut Runtime<Window>| loop {
            if let Ok(request) = rx.try_recv() {
                return request;
            }
            ready
                .recv_timeout(std::time::Duration::from_secs(3))
                .expect("the file worker did not wake Rune");
            rt.frame(0.1);
        };
        let begin = next(&mut rt);
        assert!(!element(&rt, "attach").focusable && rt.find("send").is_none());
        assert_eq!(begin["params"]["id"], "threads.attachmentBegin");
        assert_eq!(begin["params"]["input"]["name"], "github.svg");
        assert_eq!(
            begin["params"]["input"]["sha256"].as_str().unwrap().len(),
            64
        );
        reply(
            &mut rt,
            &begin,
            json!({"attachmentId":"upload-svg","missing":[0]}),
        );
        let chunk = next(&mut rt);
        assert_eq!(chunk["params"]["id"], "threads.attachmentChunk");
        assert_eq!(
            chunk["params"]["input"]["data"],
            base64::engine::general_purpose::STANDARD.encode(std::fs::read(&file).unwrap())
        );
        reply(&mut rt, &chunk, json!({"missing":0}));
        let finish = next(&mut rt);
        assert_eq!(finish["params"]["id"], "threads.attachmentFinish");
        rt.click("t");
        rt.frame(0.3);
        let opened = rx
            .try_iter()
            .find(|v| v["method"] == "stream.subscribe")
            .unwrap();
        checkout_read(&rx, "/repo");
        deliver(
            &mut rt,
            opened["id"].as_str().unwrap(),
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
        );
        reply(
            &mut rt,
            &finish,
            json!({"attachment":{"name":"github.svg","id":"upload-svg","type":"file"}}),
        );
        assert!(rt.find("attachment-0").is_none());
        rt.click("composer-t");
        rt.paste("Separate draft");
        rt.click("send");
        rt.frame(0.1);
        let separate = rx.try_recv().unwrap();
        assert!(separate["params"]["input"]["attachments"].is_null());
        receive(
            &mut rt,
            Data::from_json(&json!({"id":separate["id"],"error":{"message":"Send refused"}})),
        );
        assert!(rt.find("send-warning").is_some() && shows(&rt, "Separate draft"));
        let draft = drafts::row_key(&rt, "1 attachment");
        drafts::press_key(&mut rt, &rx, &draft);
        assert!(rt.find("send-warning").is_none());
        assert!(rt.find("attachment-0").is_some());
        assert!(element(&rt, "send").focusable);
        rt.click("composer-new");
        rt.paste("Check the icon");
        rt.click("attach");
        rt.frame(0.1);
        rt.resolve_file_dialog_files(Some(vec![file; 100])).unwrap();
        rt.frame(0.2);
        assert_local_feedback(
            &rt,
            "attachment-error",
            "Attach up to 100 files per message",
        );
        rt.click("attachment-error-dismiss");
        rt.frame(0.2);
        assert!(rt.find("attachment-error").is_none() && rt.find("attachment-0").is_some());
        assert!(shows(&rt, "Check the icon") && rx.try_recv().is_err());
        rt.click("send");
        rt.frame(0.1);
        let create = rx.try_recv().unwrap();
        reply(&mut rt, &create, json!({"threadId":"fresh"}));
        let calls: Vec<_> = rx.try_iter().collect();
        let stream = calls
            .iter()
            .find(|f| f["method"] == "stream.subscribe")
            .unwrap()["id"]
            .as_str()
            .unwrap();
        let send = calls
            .iter()
            .find(|f| f["params"]["id"] == "threads.send")
            .unwrap();
        assert_eq!(
            send["params"]["input"]["attachments"],
            json!(["upload-svg"])
        );
        assert!(rt.find("attachment-0").is_none());
        receive(
            &mut rt,
            Data::from_json(
                &json!({"id":send["id"],"error":{"message":"Retry with the same file"}}),
            ),
        );
        deliver(
            &mut rt,
            stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
        );
        assert!(rt.find("attachment-0").is_some() && shows(&rt, "Check the icon"));
    }

    #[test]
    fn a_send_the_writer_refuses_takes_the_window_offline_in_the_same_turn() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let empty = json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}});
        deliver(&mut rt, &stream, empty.clone());
        drop(rx);
        rt.click("composer-t");
        rt.paste("Check these edits");
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.2);
        assert!(
            rt.state.kernel.as_ref().unwrap().writer.is_none(),
            "the window still counts on a writer that refused the send"
        );
        assert!(rt.find("user-pending").is_some());

        let (writer, rx) = channel();
        rt.update(|s, _| s.kernel.as_mut().unwrap().writer = Some(writer));
        let restored = connect_thread(&mut rt, &rx);
        deliver(&mut rt, &restored, empty);
        let check = rx.try_recv().expect("read the receipt on reconnect");
        assert_eq!(check["params"]["id"], "threads.checkSend");
    }

    #[test]
    fn live_shutdown_clears_both_streams_and_keeps_an_uncertain_send_recoverable() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        receive(&mut rt, interrupted(&stream));
        rt.update(|s, _| s.shell.script.call("sidebar", [interrupted("1")]).unwrap());
        offline(&mut rt);
        assert!(
            rt.find("kernel-error").is_none(),
            "sidebar leaked a normal shutdown"
        );
        let next = connect(&mut rt, &rx);
        let empty = json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}});
        deliver(&mut rt, &next, empty.clone());
        assert!(shows(&rt, "scripted-model"));
        assert!(
            rt.find("kernel-error").is_none(),
            "thread kept a stale error"
        );
        rt.click("composer-t");
        rt.paste("Check these edits");
        press(&mut rt, rune::Key::Enter);
        let send = rx.try_recv().unwrap();
        let input = &send["params"]["input"];
        assert_eq!(input["text"], "Check these edits");
        let id = input["messageId"]
            .as_str()
            .expect("a client ID for the uncertain send");
        assert!(!id.is_empty());
        deliver(
            &mut rt,
            &next,
            json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
                "type":"user_message","id":"elsewhere","messageId":"sent:another","text":"Check these edits"
            }}}),
        );
        assert!(rt.find("user-pending").is_some());
        receive(&mut rt, interrupted(send["id"].as_str().unwrap()));
        receive(&mut rt, interrupted(&next));
        offline(&mut rt);
        assert!(rt.find("user-pending").is_some() && rt.find("user-elsewhere").is_none());
        let restored = connect_thread(&mut rt, &rx);
        deliver(&mut rt, &restored, empty.clone());
        let check = rx.try_recv().expect("read the receipt on reconnect");
        answer_projects(&mut rt, &rx);
        assert_eq!(
            check["params"],
            json!({"id":"threads.checkSend","input":{"threadId":"t","messageId":id}})
        );
        assert!(rt.find("user-pending").is_some());
        assert!(rt.find("send-warning").is_none());
        rt.click("composer-t");
        press(&mut rt, rune::Key::Enter);
        assert!(!element(&rt, "send").focusable && rx.try_recv().is_err());
        rt.paste("Separate edit");
        let message = |id: &str| {
            json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
                "type":"user_message","id":id,"messageId":id,"text":"Check these edits"
            }}})
        };
        deliver(&mut rt, &restored, message("sent:another"));
        reply(
            &mut rt,
            &check,
            json!({"recorded":false,"messageId":"sent:original"}),
        );
        assert!(rt.find("user-pending").is_some() && rt.find("send-warning").is_none());
        refuse_resend(&mut rt, &rx, &send);
        rt.frame(0.5);
        let [_, y, _, h] = rect(&rt, "send-warning");
        assert!((y + h + 10. - rect(&rt, "composer")[1]).abs() <= 1. && h == 36.);
        assert!(rt.find("kernel-error").is_none() && rt.find("copy-unsent").is_some());
        assert!(rt.find("user-pending").is_none());
        assert_local_feedback(&rt, "send-warning", "Send refused again");
        deliver(&mut rt, &restored, message("sent:original"));
        assert!(rt.find("send-warning").is_none());
        assert!(shows(&rt, "Separate edit"));
        assert!(rx.try_recv().is_err());
        offline(&mut rt);
        let latest = connect(&mut rt, &rx);
        deliver(&mut rt, &latest, empty);
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn live_lost_send_checks_do_not_overwrite_newer_refusals() {
        let (mut rt, rx) = live_runtime();
        let clipboard = rune::clipboard::memory();
        rt.use_clipboard(&clipboard);
        let snapshot = json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}});
        let stream = connect(&mut rt, &rx);
        deliver(&mut rt, &stream, snapshot.clone());
        let pending = |rt: &Runtime<Window>| {
            assert!(rt.find("user-pending").is_some(), "lost prompt");
            assert!(rt.find("send-warning").is_none());
            assert_eq!(
                rt.elements()
                    .into_iter()
                    .filter(|e| !e.exiting && e.text.as_deref() == Some("Again"))
                    .count(),
                1
            );
        };
        let lost_send = |rt: &mut Runtime<Window>| {
            rt.click("composer-t");
            rt.paste("Again");
            press(rt, rune::Key::Enter);
            let send = rx.try_recv().unwrap();
            pending(rt);
            offline(rt);
            pending(rt);
            let stream = connect_thread(rt, &rx);
            deliver(rt, &stream, snapshot.clone());
            let check = rx.try_recv().unwrap();
            answer_projects(rt, &rx);
            assert_eq!(check["params"]["id"], "threads.checkSend");
            assert_eq!(
                check["params"]["input"]["messageId"],
                send["params"]["input"]["messageId"]
            );
            pending(rt);
            (stream, check, send)
        };

        let (stream, first, _) = lost_send(&mut rt);
        reply(
            &mut rt,
            &first,
            json!({"messageId":"sent:first","recorded":true}),
        );
        pending(&rt);
        let recorded = |id: &str| {
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[
                {"item":{"type":"user_message","id":"m","messageId":id,"text":"Again"}}
            ]}})
        };
        deliver(&mut rt, &stream, recorded("sent:first"));
        assert!(rt.find("user-pending").is_none() && rt.find("user-m").is_some());
        deliver(&mut rt, &stream, snapshot.clone());
        let (stream, second, _) = lost_send(&mut rt);
        assert_ne!(
            first["params"]["input"]["messageId"],
            second["params"]["input"]["messageId"]
        );
        rt.paste("New draft");
        deliver(&mut rt, &stream, recorded("sent:second"));
        pending(&rt);
        receive(&mut rt, interrupted(second["id"].as_str().unwrap()));
        pending(&rt);
        offline(&mut rt);
        pending(&rt);
        let stream = connect_thread(&mut rt, &rx);
        let resumed = rx.try_recv().unwrap();
        answer_projects(&mut rt, &rx);
        assert_eq!(resumed["params"], second["params"]);
        deliver(&mut rt, &stream, recorded("sent:second"));
        reply(
            &mut rt,
            &second,
            json!({"messageId":"sent:second","recorded":true}),
        );
        pending(&rt);
        reply(
            &mut rt,
            &resumed,
            json!({"messageId":"sent:second","recorded":true}),
        );
        assert!(rt.find("send-warning").is_none() && rt.find("user-pending").is_none());
        assert!(shows(&rt, "New draft") && rt.find("user-m").is_some());
        deliver(&mut rt, &stream, snapshot.clone());
        rt.update(|s, _| s.text_fields.get_mut("composer-t").unwrap().clear());
        let (_, third, _) = lost_send(&mut rt);
        rt.click("composer-t");
        rt.paste("Copy this instead");
        rt.frame(0.05);
        press(&mut rt, rune::Key::Enter);
        let refused = rx.try_recv().unwrap();
        assert_eq!(refused["params"]["id"], "threads.send");
        assert_eq!(refused["params"]["input"]["text"], "Copy this instead");
        rt.paste("Newer draft");
        rt.frame(0.016);
        receive(
            &mut rt,
            Data::from_json(
                &json!({"id":refused["id"],"error":{"data":[{"_tag":"Fail","error":{
                    "_tag":"CommandFailed","reason":"Send refused"
                }}]}}),
            ),
        );
        reply(
            &mut rt,
            &third,
            json!({"messageId":"sent:third","recorded":true}),
        );
        assert!(shows(&rt, "Send refused"));
        offline(&mut rt);
        let stream = connect(&mut rt, &rx);
        deliver(&mut rt, &stream, snapshot.clone());
        assert!(
            rx.try_recv().is_err(),
            "never check or retry a refused send"
        );
        rt.click("copy-unsent");
        rt.frame(0.1);
        assert_eq!(clipboard.content().unwrap().text(), "Copy this instead");
        assert!(rt.find("copy-unsent").is_none());

        assert!(shows(&rt, "Newer draft"));
        rt.update(|s, _| s.text_fields.get_mut("composer-t").unwrap().clear());
        let (_, unrecorded, send) = lost_send(&mut rt);
        reply(
            &mut rt,
            &unrecorded,
            json!({"messageId":"sent:missing","recorded":false}),
        );
        pending(&rt);
        refuse_resend(&mut rt, &rx, &send);
        rt.click("composer-t");
        rt.update(|s, _| {
            s.text_fields
                .get_mut("composer-t")
                .unwrap()
                .set_selection(0, 5)
        });
        rt.paste("Unrelated draft");
        rt.frame(0.1);
        clipboard.fail_writes(Some("Clipboard unavailable"));
        rt.click("copy-unsent");
        rt.frame(0.1);
        assert_eq!(clipboard.content().unwrap().text(), "Copy this instead");
        assert!(element(&rt, "copy-unsent").focusable);
        clipboard.fail_writes(None);
        rt.click("copy-unsent");
        rt.frame(0.1);
        assert_eq!(clipboard.content().unwrap().text(), "Again");
        assert!(rt.find("send-warning").is_none());
        assert!(shows(&rt, "Unrelated draft"));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn live_stream_failure_offers_retry_and_clears_on_recovery() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[
                {"item":{"id":"m","runId":"r","type":"user_message","text":"Keep this message"}}
            ]}}),
        );
        rt.click("composer-t");
        rt.paste("Keep my draft");
        let reason = "Reopen the project to load the thread.";
        let cause = json!([
            {"_tag":"Interrupt","fiberId":102},
            {"_tag":"Fail","error":{"_tag":"StreamFailed","id":"threads.thread","reason":reason}}
        ]);
        receive(
            &mut rt,
            Data::from_json(&json!({"id":stream,"error":{
                "_tag":"Cause","code":0,"message":cause.to_string(),"data":cause
            }})),
        );
        assert_local_feedback(&rt, "thread-error", reason.trim_end_matches('.'));
        assert!(shows(&rt, "Keep this message") && shows(&rt, "Keep my draft"));
        assert!(rt.find("send-disabled").is_some());
        rt.click("retry");
        rt.frame(0.2);
        let next = rx
            .try_iter()
            .find(|f| f["method"] == "stream.subscribe")
            .unwrap();
        assert_ne!(next["id"], stream);
        deliver(
            &mut rt,
            next["id"].as_str().unwrap(),
            json!({
                "kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}
            }),
        );
        assert!(rt.find("retry").is_none() && shows(&rt, "Keep my draft"));
        assert!(rt.find("send").is_some());
    }

    #[test]
    fn live_decisions_follow_the_request_and_reset_with_the_snapshot() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let request = json!({
            "id":"turn-item:runtime-request:runtime-request%3Aread-config", "runId":"r",
            "status":"cancelled", "title":null, "type":"approval_request",
            "requestId":"runtime-request:read-config", "requestKind":"command",
            "prompt":"Run `git config --local --list`?"
        });
        let decision =
            json!({"id":"runtime-request:read-config","status":"resolved","decision":"decline"});
        let history = |status: &str, requests: Value| {
            let mut item = request.clone();
            item["status"] = json!(status);
            json!({"kind":"snapshot","projection":{
                "runs":[], "runtimeRequests":requests, "visibleTurnItems":[{"item":item}]
            }})
        };
        for choice in ["accept", "acceptForSession"] {
            let mut approved = decision.clone();
            approved["decision"] = json!(choice);
            deliver(&mut rt, &stream, history("completed", json!([approved])));
            assert!(shows(&rt, "Ran") && !shows(&rt, "Approved"));
        }
        deliver(&mut rt, &stream, history("cancelled", json!([decision])));
        assert!(shows(&rt, "git config --local --list"));
        assert!(shows(&rt, "Declined"));
        deliver(&mut rt, &stream, history("cancelled", json!([])));
        assert!(shows(&rt, "Cancelled"));
        assert!(!shows(&rt, "Declined"));
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{
                "type":"runtime-request.updated","payload":decision
            }}),
        );
        assert!(shows(&rt, "Declined"));
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{
                "runs":[{"id":"r","status":"interrupted"}], "visibleTurnItems":[
                    {"item":{"id":"u","type":"user_message","text":"Outline a plan","runId":"r"}},
                    {"item":{"id":"m","type":"assistant_message","phase":"final_answer","text":"Partial answer","status":"interrupted","runId":"r"}},
                    {"item":{"id":"a","type":"run_interrupt_request","status":"completed","title":"Interrupt requested","runId":"r"}},
                    {"item":{"id":"b","type":"run_interrupt_result","status":"interrupted","title":"Interrupted","runId":"r"}},
                    {"item":{"id":"cp","type":"checkpoint","status":"completed","runId":"r"}}
                ]
            }}),
        );
        assert!(shows(&rt, "Partial answer"));
        assert_eq!(
            rt.elements()
                .into_iter()
                .filter(|e| e.text.as_deref() == Some("Run interrupted"))
                .count(),
            1
        );
        assert!(!shows(&rt, "Interrupt requested"));
        assert!(!shows(&rt, "git config --local --list"));
    }

    #[test]
    fn live_text_reconciles_mirrors_and_reconnects_without_replaying_commands() {
        let (mut rt, rx) = test_kernel_runtime();
        assert!(rt.find("thread-003").is_none());
        let stream = connect(&mut rt, &rx);
        let snapshot = |text: &str| {
            json!({"kind":"snapshot","projection":{"runs":[{"id":"run","status":"running"}],"visibleTurnItems":[{"item":{
                "id":"answer","type":"assistant_message","runId":"run","streaming":true,"text":text,"status":"running"
            }}]}})
        };
        deliver(&mut rt, &stream, snapshot("Hi 🚀"));
        let delta = json!({"kind":"text-delta","live":true,"target":"message","mirrorItemId":"answer","offset":5,"chunk":" there"});
        deliver(&mut rt, &stream, delta.clone());
        deliver(&mut rt, &stream, delta);
        let visible = |rt: &Runtime<Window>| {
            rt.elements()
                .into_iter()
                .filter(|e| !e.exiting && e.text.as_deref() == Some("Hi 🚀 there"))
                .count()
        };
        assert_eq!(visible(&rt), 1);
        rt.click("composer-t");
        press(&mut rt, rune::Key::Text("x".into()));
        assert_eq!(element(&rt, "send").label.as_deref(), Some("Send"));
        press(&mut rt, rune::Key::Backspace);
        rt.click("interrupt");
        rt.frame(0.1);
        let stop = rx.try_recv().unwrap();
        assert_eq!(stop["params"]["id"], "threads.interrupt");
        assert_eq!(stop["params"]["input"]["runId"], "run");
        offline(&mut rt);
        assert!(rt.find("kernel-reconnecting").is_none());
        {
            rt.click("developer");
            assert_eq!(
                element(&rt, "kernel-status").label.as_deref(),
                Some("Reconnecting")
            );
            assert!(!shows(&rt, "Reconnecting"));
            press(&mut rt, rune::Key::Escape);
        }
        assert!(rt.find("composer-t").is_some() && rt.find("send").is_none());
        assert_eq!(visible(&rt), 1);
        let next = connect(&mut rt, &rx);
        assert_ne!(next, stream);
        deliver(&mut rt, &next, snapshot("Hi 🚀 there"));
        deliver(&mut rt, &stream, snapshot("stale"));
        assert_eq!(visible(&rt), 1);
        assert!(rt.find("interrupt").is_some());
        assert!(rt.find("send").is_none());
        assert!(rx.try_recv().is_err());
    }

    fn element(rt: &Runtime<Window>, key: &str) -> rune::ElementInfo {
        rt.elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some(key))
            .unwrap_or_else(|| panic!("missing {key}"))
    }

    /// A start whose timer now reads `seconds` after its hours and minutes.
    fn start_showing(seconds: f64) -> String {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs_f64();
        format!("2026-01-01T00:00:{:06.3}Z", (now - seconds) % 60.)
    }

    fn active_thread() -> (Runtime<Window>, Receiver<Value>, String) {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let start = start_showing(20.);
        rt.update(|s, _| s.shell.script.call("sidebar", [chunk("1", json!({
            "kind":"row.updated","row":{"threadId":"t","projectId":"p","title":"Live",
            "modelSelection":{"instanceId":"agent","model":"demo"},"working":true,"workingSince":start,"section":"working","orderKey":"a","updatedAt":start}
        }))]).unwrap());
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{
                "runs":[{"id":"run","ordinal":1,"status":"running","startedAt":start}],
                "visibleTurnItems":[{"item":{"id":"cmd","runId":"run","type":"command_execution",
                  "status":"running","input":"git status\nsecond line","startedAt":start,
                  "providerTurnId":"turn","nativeItemRef":{"driver":"codex","nativeId":"c","strength":"strong"}}}]
            }}),
        );
        rt.frame(0.5);
        (rt, rx, stream)
    }

    #[test]
    fn live_work_ticks_without_provider_events_and_stops_with_the_run() {
        let (mut rt, _, stream) = active_thread();
        let times = |rt: &Runtime<Window>| {
            ["working-elapsed", "elapsed-t", "elapsed-cmd"]
                .map(|key| element(rt, key).text.unwrap())
        };
        let before = times(&rt);
        assert!(
            before
                .iter()
                .all(|time| time == &before[0] && time.ends_with('s'))
        );
        let pixels = |rt: &mut Runtime<Window>, key: &str| {
            rt.capture_subtree_pixels(key).unwrap().to_rgba().unwrap().2
        };
        assert!(rt.find("spinner-t").is_none());
        let bounds = element(&rt, "working-pill-message").target;
        rt.frame(0.1);
        assert_eq!(element(&rt, "working-pill-message").target, bounds);
        rt.set_system_reduced_motion(true);
        rt.frame(0.1);
        let still = pixels(&mut rt, "island-spinner");
        let reduced = times(&rt);
        for _ in 0..5 {
            rt.frame(0.25);
            assert!(
                still == pixels(&mut rt, "island-spinner"),
                "the spinner turns with reduced motion"
            );
        }
        assert_ne!(reduced, times(&rt));
        rt.frame(0.);
        let after = times(&rt);
        assert_ne!(before, after);
        assert!(after.iter().all(|time| time == &after[0]));
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":"turn-item.updated",
            "payload":{"id":"cmd","runId":"run","type":"command_execution","status":"completed","input":"git status"}}}),
        );
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":"run.updated",
            "payload":{"id":"run","ordinal":1,"status":"completed","startedAt":"2026-01-01T00:00:00.000Z","completedAt":"2026-01-01T00:00:08.000Z"}}}),
        );
        rt.frame(0.5);
        assert!(rt.find("working-pill").is_none() && rt.find("working-indicator").is_none());
        assert!(shows(&rt, "Done") && shows(&rt, "8s"));
        for _ in 0..30 {
            rt.frame(0.1);
        }
        assert!(!shows(&rt, "Done"), "a finished run leaves on its own");
        assert!(rt.find("interrupt").is_none());
        assert!(rt.find("send").is_some());
    }

    #[test]
    fn live_tools_collapse_and_keep_one_command_when_approved() {
        let (mut rt, _, stream) = active_thread();
        assert!(rt.find("tool-cmd").is_none());
        rt.click("working-indicator");
        rt.frame(0.5);
        assert!(rt.find("tool-cmd").is_some());
        let approval = json!({"id":"ask","type":"approval_request","requestId":"a","requestKind":"command",
            "prompt":"Duplicate approval","status":"completed","runId":"run","providerTurnId":"turn",
            "nativeItemRef":{"driver":"codex","nativeId":"c","strength":"strong"}});
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":"turn-item.updated","payload":approval}}),
        );
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":"runtime-request.updated","payload":{"id":"a","decision":"accept"}}}),
        );
        rt.frame(0.5);
        assert!(rt.find("tool-cmd").is_some());
        assert!(rt.find("tool-ask").is_none());
        let line = element(&rt, "tool-cmd");
        let title = element(&rt, "tool-title-cmd");
        assert!(title.rect[3] >= 31.);
        let pad = title.rect[1] - line.rect[1];
        assert!(pad >= 7. && (line.rect[3] - title.rect[3] - 2. * pad).abs() < 1.);
        rt.click("working-indicator");
        rt.frame(0.5);
        assert!(rt.find("tool-cmd").is_none());
    }

    #[test]
    fn live_composer_uses_one_slot_and_steers_nonblank_input() {
        let (mut rt, rx, _) = active_thread();
        let stop = element(&rt, "interrupt");
        assert!(shows(&rt, "Demo model"));
        let label = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.text.as_deref() == Some("Demo model"))
            .unwrap();
        assert!(stop.target[0] - label.target[0] - label.target[2] >= 11.);
        assert_eq!(stop.label.as_deref(), Some("Stop"));
        assert_eq!(stop.radius, 8.);
        assert!(rt.find("send").is_none());
        rt.click("composer-t");
        rt.paste("   ");
        press(&mut rt, rune::Key::Enter);
        assert!(rt.find("interrupt").is_some());
        assert!(rx.try_recv().is_err());
        rt.paste("focus");
        rt.frame(0.3);
        let steer = element(&rt, "send");
        assert_eq!(steer.label.as_deref(), Some("Steer"));
        assert_eq!(steer.target, stop.target);
        assert_eq!(steer.radius, stop.radius);
        assert!(rt.find("interrupt").is_none());
        rt.click("send");
        rt.frame(0.2);
        let action = rx.try_recv().unwrap();
        assert_eq!(action["params"]["id"], "threads.send");
        assert!(action["params"]["input"]["mode"].is_null());
        assert_eq!(action["params"]["input"]["text"], "   focus");
        receive(
            &mut rt,
            Data::from_json(&json!({"id":action["id"],"result":{}})),
        );
        assert!(rt.find("interrupt").is_some());
    }

    #[test]
    fn live_provider_and_primary_action_stay_stable_across_thread_snapshots() {
        let (mut rt, rx) = live_draft();
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p",
          "title":"Other","section":"active","orderKey":"b","modelSelection":{"instanceId":"agent","model":"demo"},
          "updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        rt.click("composer-new");
        rt.paste("New draft");
        let provider = |rt: &mut Runtime<Window>| {
            let prefix = format!("{}/", element(rt, "model").path);
            let icon = rt
                .elements()
                .into_iter()
                .find(|e| e.path.starts_with(&prefix) && e.role == "icon")
                .unwrap();
            let (width, _, pixels) = rt
                .capture_subtree_pixels("thread-other")
                .unwrap()
                .to_rgba()
                .unwrap();
            let area = rect(rt, "thread-other");
            assert_eq!(
                icon.rect[1].fract(),
                0.,
                "provider centered between physical pixels"
            );
            let x = (icon.rect[0] - area[0]).floor() as usize;
            let y = (icon.rect[1] - area[1]).floor() as usize;
            let mut sample = vec![];
            for row in y..y + 16 {
                let start = 4 * (row * width as usize + x);
                sample.extend_from_slice(&pixels[start..start + 64]);
            }
            (icon.rect, sample)
        };
        for saved in [false, true] {
            rt.click("other");
            rt.frame(1. / 60.);
            let sub = rx
                .try_iter()
                .find(|v| v["params"]["id"] == "threads.thread")
                .unwrap();
            let pending = provider(&mut rt);
            assert_eq!(sub["params"]["after"].is_number(), saved);
            assert_eq!(rt.find("send").is_some(), saved);
            assert_eq!(shows(&rt, "   Saved draft"), saved);
            assert!(rt.find("composer-new").is_none());
            rt.click("composer-other");
            if !saved {
                assert!(!element(&rt, "send-disabled").focusable);
                press(&mut rt, rune::Key::Enter);
                assert!(!rx.try_iter().any(|v| v["params"]["id"] == "threads.send"));
            }
            deliver(
                &mut rt,
                sub["id"].as_str().unwrap(),
                json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[{"item":{"id":"long","type":"assistant_message","runId":"r","text":"This is a long reply.\n".repeat(70)}}]}}),
            );
            let ready = provider(&mut rt);
            assert!(
                ready == pending,
                "glyph changed {:?} → {:?}",
                pending.0,
                ready.0
            );
            assert_eq!(element(&rt, "send").focusable, saved, "empty Send enabled");
            if !saved {
                rt.paste("   ");
                rt.frame(0.016);
                assert!(!element(&rt, "send").focusable);
                rt.paste("Saved draft");
                rt.frame(0.016);
                assert!(element(&rt, "send").focusable);
            }
            let draft = drafts::row_key(&rt, "New draft");
            rt.click(draft.as_str());
            rt.frame(0.3);
            assert_eq!(drafts::composer(&rt), "New draft");
        }
    }

    #[test]
    fn live_steering_drafts_follow_their_own_thread() {
        let (mut rt, rx, stream) = active_thread();
        rt.click("composer-t");
        rt.paste("focus");
        rt.update(|s, _| {
            s.shell.script.call("sidebar", [chunk("1", json!({
            "kind":"row.updated","row":{"threadId":"other","projectId":"p","title":"Other",
            "section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z"}
        }))]).unwrap()
        });
        rt.frame(0.5);
        for id in ["other", "t"] {
            rt.click(id);
            rt.frame(0.2);
            let opened = rx.try_iter().find(|v| v["method"] == "stream.subscribe");
            deliver(
                &mut rt,
                opened.as_ref().map_or(&stream, |v| v["id"].as_str().unwrap()),
                json!({"kind":"snapshot","projection":{
                    "runs":[{"id":"run","status":"running"}],"visibleTurnItems":[]
                }}),
            );
            rt.frame(0.5);
            assert_eq!(rt.find("interrupt").is_some(), id == "other");
            assert_eq!(rt.find("send").is_some(), id == "t");
            assert_eq!(shows(&rt, "focus"), id == "t");
        }
    }

    #[test]
    fn live_composer_glass_blurs_only_scrolled_content_and_reserves_its_height() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let text = ("M".repeat(30) + "  \n").repeat(66);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[], "visibleTurnItems":[
                {"item":{"id":"reply","type":"assistant_message","text":text}},
                {"item":{"id":"end","type":"user_message","text":"Last message"}}
            ]}}),
        );
        rt.frame(0.5);
        rt.click("composer-t");
        rt.paste("Double-check these numbers.\nKeep the same order.");
        rt.frame(0.3);
        rt.frame(0.3);
        let composer = rect(&rt, "composer");
        let last = rect(&rt, "user-end");
        assert!(composer[3] > 100. && last[1] + last[3] <= composer[1]);
        let viewport = rect(&rt, "transcript-t-viewport");
        assert!(
            viewport[1] + viewport[3] >= composer[1] + composer[3],
            "transcript stops above the composer"
        );
        rt.wheel(800., 400., 480.);
        rt.frame(0.4);
        assert_eq!(rect(&rt, "composer"), composer);
        let answer_y = |rt: &Runtime<Window>| {
            rt.elements()
                .iter()
                .find(|e| e.text.as_ref().is_some_and(|t| t.starts_with("MMMM")))
                .unwrap()
                .rect[1]
        };
        let position = answer_y(&rt);
        let [x, y, w, h] = rect(&rt, "composer-t");
        let (x, y) = (x + w / 2., y + h / 2.);
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(0.016);
        assert_eq!(answer_y(&rt), position, "click moved the thread");
        rt.paste(" Keep reading.");
        rt.frame(0.3);
        rt.frame(0.3);
        assert_eq!(focused(&rt).as_deref(), Some("composer-t"));
        assert_eq!(answer_y(&rt), position);
        let edge = composer[0] + 8.;
        rt.pointer_move(edge, composer[1] + 4.);
        rt.frame(0.016);
        assert_ne!(rt.cursor(), rune::Cursor::Text, "hidden text takes the pointer");
        rt.pointer_down(edge, composer[1] + 4.);
        rt.pointer_up(edge, composer[1] + 4.);
        rt.frame(0.016);
        assert_eq!(focused(&rt).as_deref(), Some("composer-t"));
        rt.wheel(edge, composer[1] + 4., 120.);
        rt.frame(0.4);
        assert_ne!(answer_y(&rt), position, "the thread stops scrolling over the composer");
        rt.wheel(edge, composer[1] + 4., -120.);
        rt.frame(0.4);
        assert_eq!(answer_y(&rt), position);
        assert!(element(&rt, "composer").backdrop_blur > 0.);
        assert_eq!(element(&rt, "composer-t").backdrop_blur, 0.);
        let sample = |rt: &mut Runtime<Window>| {
            let (width, _, rgba) = rt
                .capture_subtree_pixels("transcript-t-stage")
                .unwrap()
                .to_rgba()
                .unwrap();
            let x = (composer[0] - viewport[0]) as usize;
            let y = (composer[1] - viewport[1] + composer[3] - 44.) as usize;
            (x + 80..x + 570)
                .map(|i| rgba[(y * width as usize + i) * 4])
                .collect::<Vec<_>>()
        };
        let line = sample(&mut rt);
        assert!(
            line[0] > line[480] && line.windows(2).all(|pair| pair[0].abs_diff(pair[1]) < 4),
            "expected a softened edge, got {:?}..{:?}",
            line.iter().min(),
            line.iter().max()
        );
        rt.set_system_reduced_transparency(true);
        rt.frame(0.3);
        rt.frame(0.3);
        assert_eq!(element(&rt, "composer").backdrop_blur, 0.);
        let solid = sample(&mut rt);
        assert!(solid.iter().all(|pixel| *pixel == solid[0]));
        assert_eq!(rect(&rt, "composer"), composer);
        rt.set_system_reduced_transparency(false);
        rt.frame(0.3);
        assert!(element(&rt, "composer").backdrop_blur > 0.);
        rt.set_blur_policy(rune::BlurPolicy::Disabled);
        rt.frame(0.3);
        rt.frame(0.3);
        assert_eq!(sample(&mut rt), solid, "glass without blur stays readable");
    }

    #[test]
    fn live_stream_follows_the_tail_until_scrolled_up_and_resumes_on_send() {
        let (mut rt, rx, stream) = active_thread();
        rt.click("working-indicator");
        rt.frame(0.5);
        let update = |rt: &mut Runtime<Window>, i| {
            let text = (0..i)
                .map(|n| format!("Paragraph {n}. {}", "More details here. ".repeat(8)))
                .collect::<Vec<_>>()
                .join("\n\n");
            deliver(
                rt,
                &stream,
                json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
                    "id":"reply","runId":"run","type":"assistant_message","text":text,"streaming":true,"status":"running"
                }}}),
            );
        };
        let settle = |rt: &mut Runtime<Window>| {
            for _ in 0..16 {
                rt.frame(0.04);
            }
        };
        let at_end = |rt: &Runtime<Window>| {
            rt.elements().iter().any(|e| {
                !e.exiting && e.key.as_deref() == Some("working-indicator") && e.visible[3] > 20.
            })
        };
        for i in 1..41 {
            update(&mut rt, i);
        }
        settle(&mut rt);
        assert!(at_end(&rt), "stream detached from tail");
        rt.wheel(800., 400., 720.);
        settle(&mut rt);
        assert!(!at_end(&rt));
        let position = element(&rt, "transcript-t").scrolled[1];
        assert!(position > 0.);
        update(&mut rt, 41);
        settle(&mut rt);
        assert!((element(&rt, "transcript-t").scrolled[1] - position).abs() < 2.);
        rt.click("composer-t");
        rt.paste("new message");
        press(&mut rt, rune::Key::Enter);
        let action = rx.try_recv().unwrap();
        assert_send(&action, json!({"threadId":"t","text":"new message"}));
        receive(
            &mut rt,
            Data::from_json(&json!({"id":action["id"],"result":{}})),
        );
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
                "id":"steer","type":"user_message","runId":"run","text":"new message"
            }}}),
        );
        settle(&mut rt);
        assert!(
            rt.find("scroll-to-end").is_none() && element(&rt, "user-steer").visible[3] > 20.,
            "submitting did not resume following"
        );
        assert!(shows(&rt, "new message"));
    }

    #[test]
    fn live_motion_preserves_the_timer_below_a_wrapped_submission() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
        );
        let text = "In uploads.ts, double the retry delay from 1s at attempt 0 up to a 30s cap. Edit just that function.";
        rt.click("composer-t");
        rt.paste(text);
        rt.click("send");
        rt.frame(0.016);
        let prompt = element(&rt, "user-pending");
        assert!(
            prompt.opacity > 0.99 && prompt.visible[3] >= prompt.target[3] - 0.5,
            "prompt clipped on send: {:?} of {} opacity {}",
            prompt.visible,
            prompt.target[3],
            prompt.opacity
        );
        let send = rx.try_recv().unwrap();
        reply(
            &mut rt,
            &send,
            json!({"delivery":"started","runId":"r","messageId":"m"}),
        );
        assert!(rt.find("working-pill").is_some());
        let run =
            json!({"id":"r","ordinal":1,"status":"running","startedAt":"2026-12-15T10:00:00Z"});
        rt.frame(0.4);
        let bubble = rect(&rt, "user-pending");
        assert!(bubble[3] > 60.);
        let mut positions = Vec::new();
        rt.update(|s, _| {
            s.thread_frame(chunk(
                &stream,
                json!({"kind":"event","event":{"type":"run.created","payload":run}}),
            ))
            .unwrap()
        });
        let item =
            json!({"type":"user_message","id":"user","messageId":"m","runId":"r","text":text});
        rt.update(|s, _| {
            s.thread_frame(chunk(
                &stream,
                json!({"kind":"event","event":{"type":"turn-item.updated","payload":item}}),
            ))
            .unwrap()
        });
        for _ in 0..24 {
            rt.frame(1. / 60.);
            positions.push(rect(&rt, "working-pill-message")[1]);
        }
        let y = *positions.last().unwrap();
        assert!(y > bubble[1] + bubble[3]);
        assert!(
            positions.iter().all(|p| (p - y).abs() < 1.),
            "timer moved: {positions:?}"
        );
        let event = |rt: &mut Runtime<Window>, kind: &str, payload: serde_json::Value| {
            rt.update(|s, _| {
                s.thread_frame(chunk(
                    &stream,
                    json!({"kind":"event","event":{"type":kind,"payload":payload}}),
                ))
                .unwrap()
            });
            rt.frame(0.016);
        };
        event(
            &mut rt,
            "turn-item.updated",
            json!({"id":"final","type":"assistant_message","phase":"final_answer","text":"Done","status":"completed","runId":"r"}),
        );
        assert!(
            (rect(&rt, "working-pill-message")[1] - y).abs() < 1.,
            "the answer moved the timer"
        );
        let answer_y = rect(&rt, "final-0")[1];
        assert!(answer_y < y);
        event(
            &mut rt,
            "run.updated",
            json!({"status":"completed","id":"r","ordinal":1,"startedAt":"2026-12-15T10:00:00Z","completedAt":"2026-12-15T10:00:05Z"}),
        );
        assert!(shows(&rt, "Worked for 5s"));
        assert!(rt.find("working-pill").is_none() && shows(&rt, "Done"));
    }

    #[test]
    fn live_motion_retains_elapsed_time_without_a_disclosure_for_a_fast_answer() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        rt.update(|s,_|s.thread_frame(chunk(&stream,json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","status":"completed","requestedAt":"2026-12-15T10:00:00Z","completedAt":"2026-12-15T10:00:01.800Z"}],
            "visibleTurnItems":[{"item":{"id":"a","type":"user_message","runId":"r","text":"Hi"}},
            {"item":{"id":"late","type":"checkpoint","runId":"previous"}},
            {"item":{"id":"b","type":"assistant_message","status":"completed","text":"Hello","runId":"r"}},
            {"item":{"id":"c","type":"assistant_message","status":"completed","text":"Second part","runId":"r"}}]
        }}))).unwrap());
        rt.frame(0.016);
        for key in ["user-a", "b-0", "c-0"] {
            let item = element(&rt, key);
            assert!(
                item.opacity > 0.99 && item.visible[3] >= item.target[3] - 0.5,
                "clipped {key} on open"
            );
        }
        assert_eq!(
            rt.elements()
                .iter()
                .filter(|e| e.text.as_deref() == Some("Worked for 2s"))
                .count(),
            1
        );
        assert!(rt.find("fold-r").is_none());
        assert!(rt.find("working-indicator").is_none());
    }

    #[test]
    fn live_motion_unpinning_the_first_thread_keeps_the_top_row_still() {
        let (mut rt, _) = live_header();
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p","title":"Other","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        let change = |section: &str| {
            chunk(
                "1",
                json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","title":"Live","section":section,"orderKey":"a","updatedAt":"2026-12-15T10:10:00Z"}}),
            )
        };
        let top = rect(&rt, "selection-t")[1];
        let heading = rect(&rt, "active")[1];
        for section in ["pinned", "active"] {
            rt.update(|s, _| s.shell.script.call("sidebar", [change(section)]).unwrap());
            for _ in 0..24 {
                rt.frame(1. / 60.);
                let y = rect(&rt, "selection-t")[1];
                assert!(
                    (y - top).abs() < 1.,
                    "{section} moved the selected row from {top} to {y}"
                );
                let h = element(&rt, section);
                if section == "active" {
                    assert!(
                        !rt.elements()
                            .iter()
                            .any(|e| e.text.as_deref() == Some("Active")
                                && e.opacity > 0.01
                                && e.rect[1] > top),
                        "old Active heading still visible"
                    );
                }
                assert_eq!(
                    rt.elements()
                        .iter()
                        .filter(|e| matches!(e.text.as_deref(), Some("Active" | "Pinned"))
                            && e.opacity > 0.01
                            && e.rect[1] < top)
                        .count(),
                    1,
                    "overlapping headings"
                );
                assert!(
                    (h.rect[1] - heading).abs() < 1. && h.opacity > 0.95,
                    "{section} heading disappeared or moved"
                );
            }
        }
    }

    #[test]
    fn live_history_times_the_whole_run_and_keeps_the_command_decision() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let native = json!({"driver":"codex","nativeId":"c","strength":"strong"});
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","status":"completed","startedAt":"2026-12-15T14:32:08.427Z","completedAt":"2026-12-15T14:32:20.166Z"}],
            "runtimeRequests":[{"id":"approval","decision":"accept"}],
            "visibleTurnItems":[
                {"item":{"id":"c","type":"command_execution","runId":"r","providerTurnId":"turn","input":"git show",
                    "status":"completed","nativeItemRef":native,"startedAt":"2026-12-15T14:32:12.720Z","completedAt":"2026-12-15T14:32:17.930Z"}},
                {"item":{"id":"a","type":"approval_request","runId":"r","providerTurnId":"turn","requestId":"approval",
                    "nativeItemRef":native,"status":"completed","prompt":"git show"}},
                {"item":{"id":"d","type":"assistant_message","phase":"final_answer","text":"Final","runId":"r"}}
            ]}}),
        );
        rt.frame(0.5);
        assert!(shows(&rt, "Worked for 12s"));
        assert!(rt.find("tool-c").is_none());
        rt.click("fold-r");
        rt.frame(0.5);
        rt.click("tools-c");
        rt.frame(0.5);
        assert!(shows(&rt, "Approved"));
        assert!(shows(&rt, "5s"));
        assert_eq!(
            rt.elements()
                .into_iter()
                .filter(|el| el.text.as_deref() == Some("git show"))
                .count(),
            1
        );
    }

    #[test]
    fn live_steers_stay_in_order_after_completion() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{
            "runs":[{"id":"r","status":"completed"}],
            "visibleTurnItems":[
                {"item":{"id":"a","type":"user_message","text":"Initial","runId":"r"}},
                {"item":{"id":"b","type":"assistant_message","text":"Considering","runId":"r"}},
                {"item":{"id":"c","type":"user_message","text":"Steering","runId":"r"}},
                {"item":{"id":"d","type":"assistant_message","phase":"final_answer","text":"Final","runId":"r"}}
            ]}}),
        );
        rt.frame(0.5);
        let messages: Vec<_> = rt
            .elements()
            .into_iter()
            .filter_map(|e| e.text)
            .filter(|t| matches!(t.as_str(), "Initial" | "Steering" | "Final"))
            .collect();
        assert_eq!(messages, ["Initial", "Steering", "Final"]);
    }

    #[test]
    fn live_modified_enter_queues_and_release_restores_steer() {
        let (mut rt, rx, _) = active_thread();
        let primary = rune::Mods {
            cmd: true,
            ..Default::default()
        };
        rt.click("composer-t");
        rt.paste("then");
        rt.frame(0.1);
        let steer = element(&rt, "send");
        for (mods, label) in [(primary, "Queue"), (rune::Mods::default(), "Steer")] {
            rt.update(|s, tx| modifiers(s, mods, tx));
            rt.frame(0.1);
            let button = element(&rt, "send");
            assert_eq!(button.label.as_deref(), Some(label));
            assert_eq!(button.target, steer.target);
            assert_eq!(button.radius, 8.);
        }
        rt.key(rune::KeyEvent {
            key: rune::Key::Enter,
            mods: primary,
        });
        rt.frame(0.1);
        let action = rx.try_recv().unwrap();
        assert_send(
            &action,
            json!({"threadId":"t","text":"then","mode":"queue"}),
        );
        reply(
            &mut rt,
            &action,
            json!({"messageId":"later","delivery":"queued","runId":"next"}),
        );
        rt.paste("follow up");
        press(&mut rt, rune::Key::Enter);
        assert_eq!(
            rx.try_recv().unwrap()["params"]["input"]["text"],
            "follow up"
        );
    }

    #[test]
    fn live_modified_click_queues_and_clearing_restores_stop() {
        let (mut rt, rx, _) = active_thread();
        rt.click("composer-t");
        press(&mut rt, rune::Key::Text("x".into()));
        assert!(rt.find("send").is_some());
        press(&mut rt, rune::Key::Backspace);
        assert!(rt.find("interrupt").is_some());
        rt.paste("later");
        let primary = rune::Mods {
            cmd: true,
            ..Default::default()
        };
        rt.physical_input(rune::PhysicalInput::Modifiers(primary));
        rt.frame(0.1);
        rt.update(|s, tx| modifiers(s, primary, tx));
        rt.frame(0.1);
        assert_eq!(element(&rt, "send").label.as_deref(), Some("Queue"));
        rt.click("send");
        rt.frame(0.1);
        let action = rx.try_recv().unwrap();
        assert_send(
            &action,
            json!({"threadId":"t","text":"later","mode":"queue"}),
        );
    }

    #[test]
    fn shell_selection_survives_collapsing_the_threads_view() {
        let mut rt = desktop_runtime();
        assert!(rt.find("content-thread-002").is_some());
        rt.click("thread-002");
        assert!(rt.find("selection-thread-002").is_some());
        rt.click("active");
        assert!(rt.find("thread-001").is_none());
        assert!(
            rt.find("selection-thread-002").is_some(),
            "a collapsed section keeps the open thread"
        );
        rt.click("active");
        assert!(rt.find("thread-001").is_some());
        assert!(rt.find("selection-thread-002").is_some());
        rt.click("Inbox");
        expand_sidebar(&mut rt, false);
        assert!(rt.find("thread-002").is_none());
        assert!(rt.find("thread-006").is_none());
        expand_sidebar(&mut rt, true);
        assert!(rt.find("thread-006").is_some());
        assert!(rt.find("thread-008").is_some());
        rt.click("toggle");
        assert!(rt.find("thread-002").is_none());
        rt.click("toggle");
        assert!(rt.find("thread-002").is_some());
        if rt.find("bot-chief").is_none() {
            rt.click("bots");
            rt.frame(0.5);
        }
        rt.click("bot-chief");
        rt.frame(0.5);
        assert!(rt.find("selection-bot-chief").is_some());
        let titled = rt
            .elements()
            .into_iter()
            .any(|e| e.text.as_deref() == Some("Chief of Staff") && e.rect[1] < 60. && !e.exiting);
        assert!(titled, "the page header names the bot");
    }

    #[test]
    fn live_group_draft_follows_renames_and_recovers_from_a_missing_group() {
        let (mut rt, rx) = live_header();
        rt.click("composer-t");
        rt.paste("Existing thread draft");
        let member = |name: &str| {
            json!({"kind":"row.updated","row":{
                "threadId":"member","projectId":"other","title":"Plan","section":"active","orderKey":"b",
                "updatedAt":"2026-12-15T10:10:00Z","group":{"id":"g","name":name},
                "providerInstanceId":"agent","modelSelection":{"instanceId":"agent","model":"demo"}
            }})
        };
        sidebar_change(
            &mut rt,
            json!({"kind":"project.updated","project":{"id":"other","title":"Other","workspaceRoot":"/other"}}),
        );
        sidebar_change(&mut rt, member("Review"));
        rt.click("options-active-group-g");
        rt.frame(0.3);
        rt.click("group-new-thread");
        rt.frame(0.3);
        let refresh = |rt: &mut Runtime<Window>| {
            let calls = rx.try_iter().collect::<Vec<_>>();
            let list = calls
                .iter()
                .find(|f| f["params"]["id"] == "projects.list")
                .unwrap();
            reply(
                rt,
                list,
                json!({"projects":[
                    {"id":"p","title":"Project","workspaceRoot":"/repo"},
                    {"id":"other","title":"Other","workspaceRoot":"/other","defaultThreadEnvMode":"worktree"}
                ]}),
            );
        };
        refresh(&mut rt);
        assert_eq!(
            element(&rt, "header-project").text.as_deref(),
            Some("Other")
        );
        assert!(shows(&rt, "Demo model") && shows(&rt, "New worktree"));
        assert_eq!(focused(&rt).as_deref(), Some("composer-new"));
        rt.paste("Check this change");
        rt.click("draft-group");
        rt.frame(0.3);
        let [x, y, w, h] = rect(&rt, "draft-group-menu");
        let button = rect(&rt, "draft-group");
        assert_eq!([w, h, button[3]], [220., 72., 28.]);
        assert!((x - button[0]).abs() < 1. && (y + h + 6. - button[1]).abs() < 1.);
        press(&mut rt, rune::Key::Escape);
        assert_eq!(focused(&rt).as_deref(), Some("composer-new"));
        sidebar_change(&mut rt, member("Release"));
        assert_eq!(
            element(&rt, "draft-group").label.as_deref(),
            Some("Release")
        );
        rt.click("draft-workspace");
        rt.frame(0.3);
        rt.click("draft-folder");
        rt.frame(0.3);
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        offline(&mut rt);
        restore_sidebar(&mut rt);
        refresh(&mut rt);
        assert!(shows(&rt, "Check this change") && shows(&rt, "Current checkout"));
        assert_eq!(
            element(&rt, "draft-group").label.as_deref(),
            Some("Release")
        );
        rt.click("send");
        rt.frame(0.2);
        let create = past_checkout(&rx).unwrap();
        assert_create(
            &create,
            json!({
                "folder":"/other","workspace":{"type":"folder"},"accessMode":"approval-required",
                "modelSelection":{"instanceId":"agent","model":"demo"},"groupId":"g"
            }),
        );
        receive(
            &mut rt,
            Data::from_json(&json!({"id":create["id"],"error":{"message":"Group removed"}})),
        );
        assert!(shows(&rt, "Group removed") && rt.find("send-warning").is_some());
        assert!(rx.try_recv().is_err());
        rt.click("draft-group");
        rt.frame(0.3);
        rt.click("draft-no-group");
        rt.frame(0.3);
        assert_eq!(
            element(&rt, "draft-group").label.as_deref(),
            Some("No group")
        );
        assert!(shows(&rt, "Check this change"));
        assert!(
            rt.find("send-warning").is_none(),
            "No group retained the group creation error"
        );
        rt.click("send");
        rt.frame(0.2);
        let retry = rx.try_recv().unwrap();
        assert_eq!(retry["params"]["id"], "threads.create");
        assert!(retry["params"]["input"].get("groupId").is_none());
        reply(&mut rt, &retry, json!({"threadId":"fresh"}));
        let send = rx
            .try_iter()
            .find(|f| f["params"]["id"] == "threads.send")
            .unwrap();
        assert_send(
            &send,
            json!({"threadId":"fresh","text":"Check this change"}),
        );
        rt.frame(0.3);
        rt.click("composer-fresh");
        rt.frame(0.016);
        assert_eq!(focused(&rt).as_deref(), Some("composer-fresh"));
        rt.paste("Newer text");
        rt.frame(0.016);
        assert!(shows(&rt, "Newer text"));
        receive(
            &mut rt,
            Data::from_json(&json!({"id":send["id"],"error":{"message":"Send refused"}})),
        );
        assert!(shows(&rt, "Send refused") && rt.find("copy-unsent").is_some());
        for call in rx.try_iter() {
            assert_ne!(call["params"]["id"], "threads.create");
            assert_ne!(call["params"]["id"], "threads.send");
        }
        rt.update(|s, _| {
            assert_eq!(s.text_fields["composer-fresh"].text, "Newer text");
            assert_eq!(s.text_fields["composer-t"].text, "Existing thread draft");
        });
    }

    #[test]
    fn live_group_intent_is_explicit_and_never_leaks_to_other_new_threads() {
        let (mut rt, rx) = live_header();
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{
                "threadId":"t","projectId":"p","title":"Live","section":"active","orderKey":"a",
                "updatedAt":"2026-12-15T10:10:00Z","group":{"id":"g","name":"Review"},
                "providerInstanceId":"agent","modelSelection":{"instanceId":"agent","model":"demo"}
            }}),
        );
        let tap = |rt: &mut Runtime<Window>, key: &str| {
            rt.click(key);
            rt.frame(0.4);
        };
        tap(&mut rt, "spaces");
        tap(&mut rt, "by-project");
        answer_projects(&mut rt, &rx);
        for project in [false, true] {
            tap(&mut rt, "options-p-group-g");
            tap(&mut rt, "group-new-thread");
            assert!(rt.find("draft-group").is_some());
            if !project {
                rt.click("composer-new");
                rt.paste("Keep this draft");
            } else {
                tap(&mut rt, "options-p");
            }
            tap(
                &mut rt,
                if project {
                    "project-new-thread"
                } else {
                    "new-thread"
                },
            );
            assert!(rt.find("draft-group").is_none() && shows(&rt, "Keep this draft"));
        }
        let calls = rx.try_iter().collect::<Vec<_>>();
        let list = calls
            .iter()
            .find(|f| f["params"]["id"] == "projects.list")
            .unwrap();
        reply(
            &mut rt,
            list,
            json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo"}]}),
        );
        rt.click("composer-new");
        rt.paste("Outside the group");
        tap(&mut rt, "send");
        let plain = rx.try_recv().unwrap();
        assert_eq!(plain["params"]["id"], "threads.create");
        assert!(plain["params"]["input"].get("groupId").is_none());
    }

    #[test]
    fn live_group_edits_apply_once_across_sections_without_reselecting() {
        let (mut rt, rx) = live_header();
        let change = |rt: &mut Runtime<Window>, id: &str, section: &str, name: Option<&str>| {
            sidebar_change(
                rt,
                json!({"kind":"row.updated","row":{
                    "threadId":id,"projectId":"p","title":"Live","section":section,"orderKey":"a",
                    "updatedAt":"2026-12-15T10:10:00Z","group":name.map(|name|json!({"id":"g","name":name}))
                }}),
            );
        };
        change(&mut rt, "t", "active", Some("Review"));
        change(&mut rt, "other", "settled", Some("Review"));
        rt.click("settled");
        rt.frame(0.3);
        rt.click("composer-t");
        rt.paste("Keep my draft");
        rt.frame(0.2);
        let menu = |rt: &mut Runtime<Window>, section: &str| {
            let key = format!("options-{section}-group-g");
            assert!(rt.find(&key).is_some(), "missing {key}");
            rt.click(&key);
            rt.frame(0.2);
            assert_eq!(rect(rt, "group-options-menu")[3], 154.);
            assert!(rt.find("group-pin").is_none() && rt.find("group-new-thread").is_some());
        };
        menu(&mut rt, "active");
        rt.click("group-rename");
        rt.frame(0.2);
        rt.paste("Stale");
        change(&mut rt, "t", "active", Some("Updated elsewhere"));
        assert!(rt.find("rename-active-group-g").is_none() && rx.try_recv().is_err());
        change(&mut rt, "other", "settled", Some("Updated elsewhere"));
        menu(&mut rt, "settled");
        rt.click("group-rename");
        rt.frame(0.2);
        assert_eq!(focused(&rt).as_deref(), Some("rename-settled-group-g"));
        rt.paste("  Release  ");
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.2);
        let rename = rx.try_recv().unwrap();
        assert_eq!(rename["method"], "command.invoke");
        assert_eq!(
            rename["params"],
            json!({"id":"threads.editGroup","input":{"groupId":"g","name":"Release"}})
        );
        assert!(!shows(&rt, "Release"));
        menu(&mut rt, "active");
        for key in ["group-new-thread", "group-rename", "group-ungroup"] {
            assert!(!element(&rt, key).focusable);
        }
        press(&mut rt, rune::Key::Escape);
        change(&mut rt, "other", "settled", Some("Release"));
        change(&mut rt, "t", "active", Some("Release"));
        reply(&mut rt, &rename, json!({"threadIds":["t","other"]}));
        assert!(rt.find("t").is_some() && rt.find("other").is_none());
        assert_eq!(
            rt.elements()
                .iter()
                .filter(|e| !e.exiting && e.text.as_deref() == Some("Release"))
                .count(),
            2
        );
        menu(&mut rt, "active");
        rt.click("group-ungroup");
        rt.frame(0.2);
        let dissolve = rx.try_recv().unwrap();
        assert_eq!(
            dissolve["params"],
            json!({"id":"threads.editGroup","input":{"groupId":"g","name":null}})
        );
        reply(&mut rt, &dissolve, json!({"threadIds":["t","other"]}));
        assert!(rt.find("active-group-g").is_some());
        change(&mut rt, "t", "active", None);
        change(&mut rt, "other", "settled", None);
        assert!(rt.find("t").is_some() && rt.find("other").is_some());
        assert!(rt.find("active-group-g").is_none() && rt.find("settled-group-g").is_none());
        assert!(rt.find("header-t").is_some() && shows(&rt, "Keep my draft"));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn live_group_edits_report_refusals_and_never_replay_after_disconnect() {
        let (mut rt, rx) = live_header();
        let grouped = json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","title":"Live",
            "section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z","group":{"id":"g","name":"Review"}}});
        sidebar_change(&mut rt, grouped.clone());
        let ungroup = |rt: &mut Runtime<Window>| {
            rt.click("options-active-group-g");
            rt.frame(0.2);
            rt.click("group-ungroup");
            rt.frame(0.2);
            rx.try_recv().unwrap()
        };
        let first = ungroup(&mut rt);
        receive(
            &mut rt,
            Data::from_json(&json!({"id":first["id"],"error":{"message":"Permission denied"}})),
        );
        assert_local_feedback(&rt, "group-error-g", "Permission denied");
        assert!(rt.find("active-group-g").is_some());
        let lost = ungroup(&mut rt);
        assert!(rt.find("group-error-g").is_none());
        offline(&mut rt);
        assert!(rt.find("group-error-g").is_some());
        assert!(rt.find("options-active-group-g").is_none());
        connect(&mut rt, &rx);
        sidebar_change(&mut rt, grouped);
        assert!(rx.try_recv().is_err());
        let fresh = ungroup(&mut rt);
        receive(
            &mut rt,
            Data::from_json(&json!({"id":lost["id"],"error":{"message":"Old failure"}})),
        );
        assert!(!shows(&rt, "Old failure"));
        reply(&mut rt, &fresh, json!({"threadIds":["t"]}));
        assert!(rt.find("group-error-g").is_none() && rx.try_recv().is_err());
    }

    #[test]
    fn selected_last_thread_leaves_a_visible_inset_and_keeps_the_sidebar_columns() {
        let (mut rt, _rx) = live_header();
        for (id, order) in [("other", "a"), ("t", "b")] {
            sidebar_change(
                &mut rt,
                json!({"kind":"row.updated","row":{"threadId":id,"projectId":"p",
             "providerInstanceId":"agent","title":"Live","section":"active","orderKey":order,
             "updatedAt":"2026-12-15T10:10:00Z","group":{"id":"g","name":"Review"}}}),
            );
        }
        for (layout, card) in [
            ("by-status", "entry-active-group-g"),
            ("by-project", "group-card-p-group-g"),
        ] {
            workspace_action(&mut rt, layout);
            rt.frame(0.5);
            let shape = element(&rt, card);
            let [x, y, w, h] = shape.rect;
            let [sx, sy, sw, sh] = rect(&rt, "selection-t");
            let other = rect(&rt, "highlight-other");
            let (width, _, pixels) = rt
                .capture_subtree_pixels("sidebar")
                .unwrap()
                .to_rgba()
                .unwrap();
            let [left, top, _, _] = rect(&rt, "sidebar");
            let pixel = |x: f32, y: f32| {
                pixels[4 * ((y - top) as usize * width as usize + (x - left) as usize)]
            };
            assert_eq!([sx - x, x + w - sx - sw, y + h - sy - sh], [2.; 3]);
            let card_fill = pixel(x + 120., y + 16.);
            assert_eq!(
                pixel(sx - 1., sy + 16.),
                card_fill,
                "selection paints over the side inset"
            );
            assert_eq!(
                pixel(sx + 120., sy + sh),
                card_fill,
                "selection paints over the bottom inset"
            );
            assert_eq!(sy - other[1] - other[3], 2.);
            assert_eq!(
                icon_and_title(&rt.elements(), &element(&rt, "t")),
                (29., 48.)
            );
        }
    }

    #[test]
    fn groups_keep_the_kernel_order_and_collapse_together() {
        let mut rt = desktop_runtime();
        let y = |key| rt.find(key).unwrap().1;
        assert!(y("thread-002") < y("thread-006"));
        assert!(y("thread-006") < y("thread-005"));
        assert!(y("thread-005") < y("thread-003"));
        rt.click("active-group-rune-client");
        for id in ["thread-002", "thread-005", "thread-006"] {
            assert!(rt.find(id).is_none());
        }
        assert!(rt.find("thread-003").is_some());
        rt.click("active-group-release");
        assert!(rt.find("thread-004").is_some());
        assert!(rt.find("thread-018").is_some());
        rt.click("options-active-group-release");
        rt.click("group-rename");
        rt.frame(0.3);
        assert_eq!(focused(&rt).as_deref(), Some("rename-active-group-release"));
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        assert!(rt.find("options-active-group-release").is_some());
        assert!(rt.find("thread-004").is_some());
    }

    fn icon_and_title(elements: &[rune::ElementInfo], row: &rune::ElementInfo) -> (f32, f32) {
        let prefix = format!("{}/", row.path);
        let mut children = elements.iter().filter(|e| e.path.starts_with(&prefix));
        let icon_or_tile = children
            .find(|e| e.role == "icon" || e.rect[2] == e.rect[3])
            .unwrap();
        let inside_tile = format!("{}/", icon_or_tile.path);
        let title = children
            .find(|e| e.text == row.label && !e.path.starts_with(&inside_tile))
            .unwrap();
        (
            icon_or_tile.rect[0] + icon_or_tile.rect[2] / 2.,
            title.rect[0],
        )
    }

    const PROJECTS: [&str; 6] = [
        "unblock",
        "monodrive",
        "vorea",
        "fsearch",
        "bot-box",
        "configs",
    ];
    const SECTIONS: [&str; 5] = ["pinned", "active", "working", "snoozed", "settled"];
    const NEEDS_YOU: [&str; 5] = ["approval", "input", "request", "failed", "limited"];
    const BOTS: [&str; 4] = ["Chief of Staff", "Shipwright", "Courier", "Radar"];
    const AVATARS: [&str; 4] = ["green", "blue", "pink", "orange"];
    const BOT_STATES: [&str; 5] = ["idle", "working", "watching", "needsYou", "scheduled"];
    const GROUPS: [(&str, &str); 2] = [("rune-client", "Rune client"), ("release", "Release prep")];
    const TIMES: [&str; 5] = [
        "2026-12-11T14:58:00.000Z",
        "2026-12-11T14:48:00.000Z",
        "2026-12-11T13:00:00.000Z",
        "2026-12-10T15:00:00.000Z",
        "2026-12-01T09:30:00.000Z",
    ];

    fn title() -> Gen<String> {
        r#gen::frequency([
            (
                3,
                r#gen::constant_from(["Name the app", "Port the file manager to Linux", "x"])
                    .map(String::from),
            ),
            (2, r#gen::alphanumeric().min_len(1).max_len(120)),
            (1, r#gen::string_of(r#gen::char_range('ぁ'..='ゖ'), 1..=40)),
        ])
    }

    fn project_icon() -> Gen<serde_json::Value> {
        let color =
            r#gen::constant_from(["gray", "amber", "lime", "teal", "sky", "violet", "rose"]);
        r#gen::frequency([
            (3, r#gen::constant(serde_json::Value::Null)),
            (
                2,
                r#gen::tuple((r#gen::constant_from(["V", "M", "WW", "ゆ", "A1"]), color.clone()))
                    .map(|(text, color)| serde_json::json!({ "kind": "monogram", "text": text, "color": color })),
            ),
            (1, r#gen::constant(serde_json::json!({ "kind": "emoji", "emoji": "🚀" }))),
            (
                1,
                color.map(|color| serde_json::json!({ "kind": "lucide", "name": "folder", "color": color })),
            ),
        ])
    }

    fn sidebar_snapshot() -> Gen<serde_json::Value> {
        let project = r#gen::tuple((r#gen::option(title()), project_icon(), r#gen::bool()));
        let row = r#gen::tuple((
            r#gen::usize_range(0..=5),
            r#gen::usize_range(0..=4),
            r#gen::option(r#gen::usize_range(0..=1)),
            r#gen::option(r#gen::usize_range(0..=4)),
            r#gen::bool(),
            title(),
            r#gen::u8_range(0..=9),
            r#gen::usize_range(0..=4),
        ));
        let bot = r#gen::tuple((r#gen::usize_range(0..=3), r#gen::usize_range(0..=4)));
        r#gen::tuple((
            r#gen::vec(row, 0..=12),
            r#gen::vec(project, 6),
            r#gen::vec(bot, 0..=4),
        ))
        .map(|(rows, generated, bots)| {
            let rows: Vec<_> = rows
                .into_iter()
                .enumerate()
                .map(|(i, (project, section, group, needs_you, working, title, order, time))| {
                    let working = working || SECTIONS[section] == "working";
                    serde_json::json!({
                        "threadId": format!("thread-{i:03}"),
                        "projectId": format!("project-{}", PROJECTS[project]),
                        "title": title,
                        "section": SECTIONS[section],
                        "orderKey": format!("a{order}"),
                        "needsYou": needs_you.map(|n| NEEDS_YOU[n]),
                        "unread": false,
                        "woke": false,
                        "working": working,
                        "workingSince": working.then_some(TIMES[time]),
                        "updatedAt": TIMES[time],
                        "wakesAt": null,
                        "settledAt": (SECTIONS[section] == "settled").then_some(TIMES[time]),
                        "branch": null,
                        "worktreePath": null,
                        "modelSelection": { "instanceId": "claudeAgent", "model": "claude-opus-5-5" },
                        "providerInstanceId": "claudeAgent",
                        "runtimeMode": "auto-accept-edits",
                        "group": group.map(|g| serde_json::json!({ "id": GROUPS[g].0, "name": GROUPS[g].1 })),
                    })
                })
                .collect();
            let projects: Vec<_> = PROJECTS
                .iter()
                .zip(generated)
                .map(|(name, (title, icon, discovered))| {
                    serde_json::json!({
                        "id": format!("project-{name}"),
                        "title": title.as_deref().unwrap_or(name),
                        "workspaceRoot": format!("/home/ada/Work/{name}"),
                        "faviconPath": discovered.then(|| format!("fixture-icon://{name}")),
                        "projectIcon": icon,
                    })
                })
                .collect();
            let bots: Vec<_> = bots
                .into_iter()
                .enumerate()
                .map(|(i, (color, state))| {
                    serde_json::json!({
                        "id": format!("bot-{i}"),
                        "name": BOTS[i],
                        "avatar": { "color": AVATARS[color] },
                        "state": match BOT_STATES[state] {
                            "watching" => serde_json::json!({ "kind": "watching", "subject": "#212" }),
                            "scheduled" => serde_json::json!({ "kind": "scheduled", "nextRun": "Mon 8:00" }),
                            kind => serde_json::json!({ "kind": kind }),
                        },
                    })
                })
                .collect();
            serde_json::json!({
                "kind": "snapshot",
                "rows": rows,
                "projects": projects,
                "olderSettled": [],
                "bots": { "bots": bots },
            })
        })
    }

    fn window(mut snapshot: serde_json::Value) -> Window {
        let bots = snapshot["bots"].take();
        let sources = shell_sources(desktop())
            .with("developer.js", include_str!("../views/shell/developer.js"));
        Window::new(sources, snapshot, bots)
    }

    #[tear_pbt::test]
    fn long_sidebars_keep_rows_reachable_when_scrolling_and_collapsing() {
        property(sidebar_snapshot(), |_, snapshot| {
            let count = snapshot["rows"].as_array().unwrap().len();
            if (2..=5).contains(&count) {
                let mut tall = snapshot;
                let rows = tall["rows"].as_array_mut().unwrap();
                let mut thread = rows[0].clone();
                thread["group"] = serde_json::Value::Null;
                rows.clear();
                for i in 0..80 {
                    thread["section"] = if i < 30 { "active" } else { "settled" }.into();
                    thread["threadId"] = format!("thread-{i:03}").into();
                    thread["orderKey"] = format!("{i:03}").into();
                    rows.push(thread.clone());
                }
                if count == 5 {
                    for row in &mut rows[30..77] {
                        row["section"] = "active".into();
                        row["working"] = true.into();
                        row["group"] = serde_json::json!({"id": GROUPS[0].0, "name": GROUPS[0].1});
                    }
                }
                let mut list = runtime(window(tall));
                list.click("Inbox");
                list.set_wheel_glide(false);
                list.wheel(140., 400., -3000.);
                list.frame(0.016);
                if count != 5 {
                    list.click("settled");
                    list.frame(0.5);
                    list.wheel(140., 400., -500.);
                }
                list.frame(0.016);
                if count == 2 {
                    list.update(|_, tx| tx.focus("settled", true));
                    list.frame(0.016);
                    press(&mut list, rune::Key::Enter);
                    list.frame(0.5);
                    prop_assert!(list.find("thread-030").is_none());
                    prop_assert_eq!(list.presented_focus_key(), Some("settled"));
                    press(&mut list, rune::Key::Enter);
                    list.frame(0.5);
                    prop_assert!(list.find("thread-030").is_some());
                } else if count == 5 {
                    let group = format!("active-group-{}", GROUPS[0].0);
                    let (_, top) = list.find(&group).unwrap();
                    let ([_, view_top, _, view_height], _) =
                        list.presented("sidebar-rows-viewport").unwrap();
                    list.wheel(140., 400., view_top + view_height - 60. - top);
                    list.frame(0.016);
                    let (x, y) = list.find(&group).unwrap();
                    list.pointer_move(x, y);
                    for click in 0..2 {
                        list.pointer_down(x, y);
                        list.pointer_up(x, y);
                        for _ in 0..5 {
                            list.frame(0.016);
                        }
                        if click == 0 {
                            prop_assert!(
                                list.find("thread-030").is_none(),
                                "first click missed the group"
                            );
                        }
                    }
                    list.frame(0.5);
                    prop_assert!(
                        list.find("thread-030").is_some(),
                        "second click missed the group"
                    );
                } else {
                    let reopen = count == 3;
                    list.click("settled");
                    list.frame(0.05);
                    if reopen {
                        list.click("settled");
                    } else {
                        workspace_action(&mut list, "by-project");
                    }
                    list.frame(0.5);
                    let next = list
                        .state
                        .shell
                        .script
                        .query(
                            "adjacentRow",
                            [Data::String("settled".into()), Data::Number(1.)],
                        )
                        .unwrap();
                    if reopen {
                        prop_assert!(
                            matches!(next, Data::String(_)),
                            "double tap left Settled closed"
                        );
                    } else {
                        prop_assert!(
                            !matches!(next, Data::String(_)),
                            "layout switch lost the close"
                        );
                    }
                }
            } else if count == 12 {
                let mut long = snapshot;
                let rows = long["rows"].as_array_mut().unwrap();
                let mut thread = rows[0].clone();
                thread["section"] = "active".into();
                thread["group"] = serde_json::Value::Null;
                rows.clear();
                for i in 0..120 {
                    thread["threadId"] = format!("thread-{i:03}").into();
                    thread["orderKey"] = format!("{i:03}").into();
                    rows.push(thread.clone());
                }
                for row in &mut rows[90..] {
                    row["section"] = "working".into();
                }
                let has_bots = long["bots"]["bots"]
                    .as_array()
                    .is_some_and(|b| !b.is_empty());
                let mut list = runtime(window(long));
                prop_assert!(list.find("thread-000").is_some());
                prop_assert!(list.find("thread-119").is_none(), "built offscreen threads");
                list.click("active");
                list.frame(0.5);
                let top = list.presented("working").unwrap().0[1];
                list.click("active");
                prop_assert!(
                    list.presented("working").is_some_and(|(rect, opacity)| {
                        rect[1] > top && rect[1] < top + 150. && opacity == 1.
                    }),
                    "following shelf vanished or jumped during expansion"
                );
                list.frame(0.5);
                list.set_wheel_glide(false);
                let (x, y) = list.find("thread-003").unwrap();
                list.pointer_move(x, y);
                list.frame(0.016);
                list.frame(0.4);
                prop_assert!(list.find("preview-thread-003").is_some());
                for _ in 0..4 {
                    list.wheel_event(rune::WheelEvent::new(0., -34.).at(140., 80.));
                    list.frame(0.016);
                    prop_assert!(
                        list.state.hover.shown.is_none(),
                        "preview followed a wheel scroll"
                    );
                }
                list.frame(0.4);
                prop_assert!(
                    list.state.hover.shown.is_none(),
                    "resting pointer reopened preview"
                );
                list.pointer_move(x + 1., y);
                list.frame(0.016);
                list.frame(0.4);
                prop_assert!(list.find("preview-thread-007").is_some());
                list.pointer_move(600., 400.);
                let before = list.find("thread-007").unwrap();
                list.click("toggle");
                list.frame(0.5);
                list.frame(0.016);
                list.click("toggle");
                list.frame(0.5);
                list.frame(0.016);
                prop_assert_eq!(list.find("thread-007"), Some(before));
                list.update(|_, tx| tx.focus("thread-007", true));
                list.frame(0.016);
                press(&mut list, rune::Key::Enter);
                prop_assert!(list.find("selection-thread-007").is_some());
                press(&mut list, rune::Key::Down);
                prop_assert_eq!(list.presented_focus_key(), Some("thread-008"));
                press(&mut list, rune::Key::Up);
                prop_assert_eq!(list.presented_focus_key(), Some("thread-007"));
                press(&mut list, rune::Key::Tab);
                prop_assert_eq!(list.presented_focus_key(), Some("spaces"));
                list.update(|_, tx| tx.focus("thread-007", true));
                list.frame(0.016);
                list.wheel(140., 400., -6000.);
                list.frame(0.016);
                prop_assert!(list.find("thread-119").is_some(), "last thread unreachable");
                list.frame(0.016);
                prop_assert_eq!(list.presented_focus_key(), Some("sidebar-rows"));
                press(&mut list, rune::Key::Down);
                list.frame(0.5);
                prop_assert_eq!(list.presented_focus_key(), Some("thread-008"));
                list.wheel(140., 400., 6000.);
                list.frame(0.016);
                list.click("Inbox");
                expand_sidebar(&mut list, false);
                list.frame(0.5);
                list.update(|_, tx| tx.focus("sidebar-rows", true));
                press(&mut list, rune::Key::Down);
                prop_assert_eq!(
                    list.presented_focus_key(),
                    Some(if has_bots { "bots" } else { "active" })
                );
            }
        })
        .runs(15)
        .check();
    }

    #[tear_pbt::test]
    fn every_thread_shows_once_inside_the_sidebar_on_shared_columns() {
        property(sidebar_snapshot(), |cx, snapshot| {
            let ids: Vec<String> = snapshot["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["threadId"].as_str().unwrap().to_owned())
                .collect();
            cx.collect(if ids.is_empty() {
                "no threads"
            } else {
                "threads"
            });
            if ids.len() == 1 {
                let mut broken = snapshot.clone();
                broken["rows"] = "x".repeat(500_000).into();
                let mut recovering = runtime(window(broken));
                prop_assert!(recovering.find("Inbox").is_some());
                let rows = Data::from_json(&snapshot);
                recovering.update(move |window, _| {
                    window
                        .shell
                        .script
                        .call(
                            "initialize",
                            [rows.clone(), Data::from_json(&serde_json::json!([]))],
                        )
                        .unwrap();
                });
                recovering.frame(0.016);
                recovering.click("Inbox");
                expand_sidebar(&mut recovering, true);
                prop_assert!(recovering.find(&ids[0]).is_some());
            }
            let mut rt = runtime(window(snapshot));
            rt.set_viewport((spec().size.0, 700. + ids.len() as f32 * 80.), 1.);
            rt.frame(0.);
            if ids.is_empty() {
                rt.frame(1.);
                prop_assert!(!rt.frame(0.016), "empty sidebar kept animating");
            }
            rt.click("Inbox");
            expand_sidebar(&mut rt, true);
            rt.frame(0.5);
            for layout in ["by-status", "by-project"] {
                let inbox = rt.find("Inbox");
                workspace_action(&mut rt, layout);
                rt.frame(1. / 60.);
                prop_assert_eq!(rt.find("Inbox"), inbox);
                let elements: Vec<_> = rt.elements().into_iter().filter(|e| !e.exiting).collect();
                let key = |e: &rune::ElementInfo, k: &str| e.key.as_deref() == Some(k);
                let sidebar = elements.iter().find(|e| key(e, "sidebar")).unwrap();
                let (left, right) = (sidebar.rect[0], sidebar.rect[0] + sidebar.rect[2]);
                for id in &ids {
                    let shown = elements.iter().filter(|e| key(e, id)).count();
                    prop_assert_eq!(shown, 1, "{layout}: {id} shown {shown} times");
                }
                let inside = format!("{}/", sidebar.path);
                for e in elements.iter().filter(|e| e.path.starts_with(&inside)) {
                    prop_assert!(
                        e.rect[0] >= left && e.rect[0] + e.rect[2] <= right,
                        "{layout}: {} spans {:?}, outside {left}..{right}",
                        e.path,
                        e.rect
                    );
                }
                let page = elements.iter().find(|e| key(e, "page")).unwrap();
                let header = elements.iter().find(|e| key(e, "page-header")).unwrap();
                let in_header = format!("{}/", header.path);
                for e in elements.iter().filter(|e| e.path.starts_with(&in_header)) {
                    prop_assert!(
                        e.rect[0] >= page.rect[0]
                            && e.rect[0] + e.rect[2] <= page.rect[0] + page.rect[2],
                        "{layout}: {} spans {:?}, outside the page {:?}",
                        e.path,
                        e.rect,
                        page.rect
                    );
                }
                let tiles = elements.iter().filter(|e| {
                    e.path.starts_with(&inside)
                        && e.role != "icon"
                        && e.rect[2] == e.rect[3]
                        && e.rect[2] >= 14.
                });
                for tile in tiles {
                    let prefix = format!("{}/", tile.path);
                    for text in elements
                        .iter()
                        .filter(|e| e.path.starts_with(&prefix) && e.text.is_some())
                    {
                        prop_assert!(
                            text.rect[0] >= tile.rect[0]
                                && text.rect[0] + text.rect[2] <= tile.rect[0] + tile.rect[2],
                            "{layout}: {:?} spans {:?}, past its tile at {:?}",
                            text.text,
                            text.rect,
                            tile.rect
                        );
                    }
                }
                let mut previous = None;
                for row in elements.iter().filter(|e| {
                    e.role == "button"
                        && e.path.starts_with(&inside)
                        && (e.rect[2] == 260.
                            || e.path.contains("/group-card-") && e.rect[2] == 256.)
                }) {
                    if row.path.contains("/project-row-") {
                        if let Some(end) = previous {
                            prop_assert_eq!(end, row.rect[1], "gap before {}", row.path);
                        }
                        previous = Some(row.rect[1] + row.rect[3]);
                    } else {
                        previous = None;
                    }
                    let prefix = format!("{}/", row.path);
                    let section = row
                        .key
                        .as_deref()
                        .is_some_and(|k| SECTIONS.contains(&k) || k == "bots");
                    let leads_with_icon =
                        !section || matches!(row.key.as_deref(), Some("snoozed" | "settled"));
                    let start = left + if leads_with_icon { 48. } else { 18. };
                    prop_assert!(
                        elements.iter().any(|e| {
                            e.path.starts_with(&prefix) && e.text == row.label && e.rect[0] == start
                        }),
                        "no title at {start} in {}",
                        row.path
                    );
                    if row.key.as_deref().is_some_and(|k| {
                        k.starts_with("thread-")
                            || k.contains("-group-")
                            || k.starts_with("project-")
                    }) {
                        prop_assert_eq!(
                            icon_and_title(&elements, row),
                            (left + 29., left + 48.),
                            "columns in {}",
                            row.path
                        );
                    }
                }
            }
        })
        .runs(15)
        .check();
    }

    #[test]
    fn the_project_menu_pins_and_starts_a_thread_there() {
        let mut rt = desktop_runtime();
        rt.click("Inbox");
        workspace_action(&mut rt, "by-project");
        rt.frame(0.5);
        let top = |rt: &Runtime<Window>, key: &str| rt.find(key).map(|(_, y)| y).unwrap();
        assert!(top(&rt, "project-monodrive") > top(&rt, "project-vorea"));
        rt.click("options-project-monodrive");
        rt.frame(0.3);
        rt.click("project-pin");
        rt.frame(0.5);
        assert!(
            top(&rt, "project-monodrive") < top(&rt, "project-vorea"),
            "pinned first"
        );
        rt.click("options-project-monodrive");
        rt.frame(0.3);
        rt.click("project-new-thread");
        rt.frame(0.5);
        assert!(rt.find("project-options-menu").is_none());
        assert!(
            rt.elements()
                .iter()
                .any(|e| e.key.as_deref() == Some("draft-project") && !e.exiting)
        );
        assert!(
            rt.elements()
                .iter()
                .any(|e| e.text.as_deref() == Some("monodrive") && e.rect[0] > 300. && !e.exiting),
            "the draft starts in monodrive"
        );

        rt.click("options-project-unblock-group-rune-client");
        rt.frame(0.3);
        rt.click("group-new-thread");
        rt.frame(0.3);
        rt.click("composer-draft");
        rt.paste("Measure the scroll budget");
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.5);
        let group = rt.find("project-unblock-group-rune-client").unwrap().1;
        let created = rt.find("thread-new-1").unwrap().1;
        let next = rt.find("thread-002").unwrap().1;
        assert!(
            group < created && created < next,
            "the thread starts in its group"
        );

        rt.click("options-project-unblock-group-rune-client");
        rt.frame(0.3);
        rt.click("group-snooze");
        rt.frame(0.3);
        assert!(
            rt.find("group-snooze-menu").is_none(),
            "a group that waits on you stays awake"
        );
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);

        let shows = |rt: &Runtime<Window>, key: &str| {
            rt.elements()
                .iter()
                .any(|e| e.key.as_deref() == Some(key) && !e.exiting)
        };
        rt.click("options-project-vorea-group-release");
        rt.frame(0.3);
        rt.click("group-snooze");
        rt.frame(0.3);
        let (menu, _) = rt.find("group-options-menu").unwrap();
        let (times, _) = rt
            .find("group-snooze-menu")
            .expect("the times open beside the menu");
        assert!(times > menu, "to its right");
        let edge = rt
            .elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some("group-snooze-tomorrow-09:00"))
            .map(|e| [e.rect[0] + e.rect[2] - 4., e.rect[1] + e.rect[3] / 2.])
            .unwrap();
        let hit = rt
            .element_at_with(edge[0], edge[1], rune::Pick::default().interactive(true))
            .and_then(|e| e.key().map(str::to_owned));
        assert_eq!(
            hit.as_deref(),
            Some("group-snooze-tomorrow-09:00"),
            "past the sidebar's edge"
        );
        rt.click("group-snooze-tomorrow-09:00");
        rt.frame(0.5);
        assert!(!shows(&rt, "group-options-menu") && !shows(&rt, "group-snooze-menu"));
        assert!(
            !shows(&rt, "project-vorea-group-release"),
            "the group leaves its project"
        );
        rt.click("snoozed");
        rt.frame(0.5);
        rt.click("options-snoozed-group-release");
        rt.frame(0.3);
        assert!(shows(&rt, "group-wake"), "for Snoozed, where it wakes");
        rt.click("group-wake");
        rt.frame(0.5);
        rt.click("options-project-vorea-group-release");
        rt.frame(0.3);
        assert!(shows(&rt, "group-snooze"), "and woke");
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);

        rt.click("options-project-unblock-group-rune-client");
        rt.frame(0.3);
        rt.click("group-ungroup");
        rt.frame(0.5);
        assert!(
            rt.find("project-unblock-group-rune-client").is_none(),
            "ungrouped"
        );
        assert!(rt.find("thread-002").is_some());
    }

    #[test]
    fn project_layout_moves_work_into_its_project() {
        let mut rt = desktop_runtime();
        rt.click("Inbox");
        workspace_action(&mut rt, "by-project");
        rt.click("thread-007");
        assert!(rt.find("selection-thread-007").is_some());
        assert!(rt.find("working").is_none());
        assert!(rt.find("project-unblock-group-rune-client").is_some());
        rt.click("project-monodrive");
        assert!(rt.find("thread-007").is_none());
        assert!(rt.find("thread-003").is_none());
        assert!(rt.find("thread-006").is_some());
        rt.click("Inbox");
        workspace_action(&mut rt, "by-status");
        assert!(rt.find("working").is_some());
    }

    #[test]
    fn adjacent_sidebar_and_grouping_rows_leave_no_unclickable_pixels() {
        let mut rt = desktop_runtime();
        rt.click("Inbox");
        let hit = |x, y| rt.element_at_with(x, y, rune::Pick::default().interactive(true));
        for (first, last) in [
            ("Inbox", "Automations"),
            ("active", "active-group-release"),
            ("working", "settled"),
        ] {
            let start = rt.find(first).unwrap().1 as i32;
            let end = rt.find(last).unwrap().1 as i32;
            for y in start..end {
                for x in [12., 140., 268.] {
                    let target =
                        hit(x, y as f32 + 0.5).unwrap_or_else(|| panic!("dead zone at {x}, {y}"));
                    assert_ne!(target.key(), Some("sidebar"), "dead zone at {x}, {y}");
                }
            }
        }
        rt.click("spaces");
        let (x, y) = rt.find("by-status").unwrap();
        let end = rt.find("by-project").unwrap().1;
        for y in y as i32..end as i32 {
            let target = rt
                .element_at_with(x, y as f32 + 0.5, rune::Pick::default().interactive(true))
                .unwrap();
            assert!(matches!(target.key(), Some("by-status" | "by-project")));
        }
    }

    #[test]
    fn live_sidebar_preview_uses_cached_data_without_selecting_or_loading_a_thread() {
        let (mut rt, rx) = live_header();
        sidebar_change(
            &mut rt,
            json!({"kind":"project.updated","project":{"id":"other-project","title":"vorea","workspaceRoot":"/vorea"}}),
        );
        let listing = rx
            .try_iter()
            .find(|frame| frame["params"]["id"] == "projects.list")
            .expect("a project change refreshes the project list");
        reply(
            &mut rt,
            &listing,
            json!({"projects":[{"id":"other-project","title":"vorea","workspaceRoot":"/vorea"}]}),
        );
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{
                "threadId":"other","projectId":"other-project","title":"Fix retries","section":"active","orderKey":"b",
                "branch":"retry","worktreePath":"/vorea/worktrees/retry","updatedAt":"2026-12-15T10:10:00Z",
                "pullRequest":{"repository":"donnes/vorea","number":48,"title":"Back off failed uploads","state":"open","others":2},
                "providerInstanceId":"agent","modelSelection":{"instanceId":"agent","model":"demo"}
            }}),
        );
        rt.click("composer-t");
        rt.paste("unfinished prompt");
        rt.frame(0.2);
        let pos = rt.find("other").unwrap();
        rt.pointer_move(pos.0, pos.1);
        rt.frame(0.016);
        rt.frame(0.3);
        assert!(rt.find("preview-other").is_none());
        rt.frame(0.1);
        assert!(
            rt.find("preview-other").is_some(),
            "the live row never opened its preview"
        );
        for text in [
            "donnes/vorea",
            "Demo model",
            "retry",
            "worktrees/retry",
            "#48",
            "Back off failed uploads",
            "+2",
        ] {
            assert!(shows(&rt, text), "missing {text}");
        }
        assert_eq!(rt.find("other"), Some(pos));
        assert!(rt.find("selection-t").is_some() && shows(&rt, "unfinished prompt"));
        assert!(rx.try_recv().is_err());
        let toggle = rect(&rt, "toggle");
        rt.click("toggle");
        rt.frame(0.5);
        assert!(rt.find("sidebar").is_none() && rt.find("preview-other").is_none());
        assert_eq!(rect(&rt, "toggle"), toggle);
        assert!(rect(&rt, "header-project")[0] > toggle[0] + toggle[2]);
        assert!(shows(&rt, "unfinished prompt"));
        rt.click("toggle");
        rt.frame(0.5);
        assert!(rt.find("preview-other").is_none() && rt.find("selection-t").is_some());
        assert!(rx.try_recv().is_err());

        rt.click("other");
        rt.frame(0.5);
        assert_eq!(
            rx.try_recv().unwrap()["params"]["input"]["threadId"],
            "other"
        );
        checkout_read(&rx, "/vorea/worktrees/retry");
        let (x, y) = rt.find("t").unwrap();
        rt.pointer_move(x, y);
        rt.frame(0.016);
        rt.frame(0.4);
        assert!(rt.find("preview-t").is_some() && shows(&rt, "Studio"));
        assert!(shows(&rt, "scripted-model") && !shows(&rt, "worktrees/retry"));
        assert!(rt.find("selection-other").is_some() && rx.try_recv().is_err());
        offline(&mut rt);
        assert!(rt.find("preview-t").is_none());
    }

    #[test]
    fn live_sidebar_toggle_keeps_the_draft_and_the_open_panel() {
        let (mut rt, rx) = live_draft();
        assert!(rt.find("toggle").is_some(), "missing sidebar toggle");
        rt.click("composer-new");
        rt.paste("keep this draft");
        rt.frame(0.2);
        for _ in 0..2 {
            rt.click("toggle");
            rt.frame(0.5);
            assert!(rt.find("draft-toolbar").is_some() && shows(&rt, "keep this draft"));
        }
        assert!(rx.try_recv().is_err());
        let (mut rt, rx) = live_header();
        open_surface(&mut rt, "surface-diff");
        let read = rx.try_recv().unwrap();
        assert_eq!(rx.try_recv().unwrap()["params"]["id"], "git.edits");
        reply(
            &mut rt,
            &read,
            json!({"sources":[{"id":"working-tree","kind":"working-tree","title":"Uncommitted","diff":""}]}),
        );
        for _ in 0..2 {
            rt.click("toggle");
            rt.frame(0.5);
            assert!(rt.find("panel-tab-diff").is_some() && rt.find("diff-empty").is_some());
        }
        assert!(rx.try_recv().is_err());
        let (x, y) = rt.find("t").unwrap();
        rt.pointer_move(x, y);
        rt.frame(0.016);
        rt.frame(0.4);
        assert!(rt.find("preview-t").is_some());
        rt.set_viewport((920., 620.), 1.);
        rt.frame(0.5);
        assert!(rt.find("sidebar").is_none() && rt.find("preview-t").is_none());
        rt.click("toggle");
        rt.frame(0.5);
        assert!(rt.find("selection-t").is_some() && rt.find("panel").is_none());
        rt.click("right-panel");
        rt.frame(0.5);
        assert!(rt.find("panel-tab-diff").is_some());
    }

    #[test]
    fn hovering_previews_one_thread_without_selecting_it_or_moving_the_list() {
        let mut rt = desktop_runtime();
        let first = rt.find("thread-002").unwrap();
        let next = rt.find("thread-007").unwrap();
        rt.pointer_move(first.0, first.1);
        rt.frame(0.1);
        assert!(rt.find("preview-thread-002").is_none());
        rt.frame(0.4);
        let ([x, y, width, height], _) = rt.presented("preview-thread-002").unwrap();
        let ([group_x, _, group_width, _], _) =
            rt.presented("entry-active-group-rune-client").unwrap();
        let ([row_x, _, row_width, _], _) = rt.presented("highlight-thread-002").unwrap();
        let group_end = group_x + group_width;
        assert_eq!(row_x - group_x, 2.);
        assert_eq!(group_end - (row_x + row_width), 2.);
        assert_eq!(x - group_end, 4.);
        let (window_width, window_height) = spec().size;
        assert!(x + width <= window_width && y >= 0. && y + height <= window_height);
        assert_eq!(rt.find("thread-002"), Some(first));
        rt.frame(0.3);
        let rested = rt.presented("preview-thread-002").unwrap().0;
        let between = rt.find("thread-006").unwrap();
        for (px, py) in [between, next] {
            rt.pointer_move(px, py);
            rt.frame(0.016);
            rt.frame(0.05);
            assert_eq!(
                rt.presented("preview-thread-002").map(|card| card.0),
                Some(rested),
                "crossing a row moved the open card"
            );
            assert!(rt.find("preview-thread-006").is_none());
            assert!(rt.find("preview-thread-007").is_none());
        }
        rt.frame(0.04);
        assert!(rt.find("preview-thread-002").is_none());
        let ([next_x, next_y, _, next_height], _) = rt.presented("preview-thread-007").unwrap();
        assert_eq!(x, next_x);
        assert!(next_y + next_height <= window_height);
        assert!(rt.find("selection-thread-001").is_some());
        rt.click("thread-007");
        rt.frame(0.5);
        assert!(rt.find("preview-thread-007").is_none());
        assert!(rt.find("selection-thread-007").is_some());
        rt.pointer_move(600., 400.);
        rt.frame(0.016);
        rt.pointer_move(next.0, next.1);
        rt.frame(0.016);
        rt.frame(0.3);
        assert!(rt.find("preview-thread-007").is_none());
        rt.frame(0.1);
        assert!(rt.find("preview-thread-007").is_some());
        for (px, py) in [between, first, (600., 400.)] {
            rt.pointer_move(px, py);
            rt.frame(0.016);
            assert!(rt.find("preview-thread-007").is_some());
            assert!(rt.find("preview-thread-006").is_none());
            assert!(rt.find("preview-thread-002").is_none());
        }
        rt.frame(0.1);
        assert!(rt.find("preview-thread-007").is_none());
    }

    /// Reads the window before and after a frame that no image finished decoding for, since one
    /// that did draws the window again.
    fn across_a_quiet_frame<T>(
        rt: &mut Runtime<Window>,
        read: impl Fn(&Window) -> T,
        between: impl Fn(),
    ) -> (T, T) {
        loop {
            let images = rt.state.image_revision;
            let before = read(&rt.state);
            between();
            rt.update(|_, _| {});
            rt.frame(1. / 60.);
            if rt.state.image_revision == images {
                return (before, read(&rt.state));
            }
        }
    }

    #[test]
    fn unchanged_frame_skips_both_scripts() {
        let mut rt = desktop_runtime();
        let calls = |window: &Window| {
            (
                window.shell.script.metrics().vm_calls,
                window.rows.script.metrics().vm_calls,
            )
        };
        let initial = calls(&rt.state);
        assert!(initial.0 > 0 && initial.1 > 0);
        let (before, after) = across_a_quiet_frame(&mut rt, calls, || {});
        assert_eq!(before, after);
    }

    #[test]
    fn broken_row_renderer_preserves_each_row_and_shell_input() {
        let mut rt = desktop_runtime();
        rt.state
            .rows
            .script
            .reload(Sources::single(
                "module.exports={render(){throw new Error('broken row')}}",
            ))
            .unwrap();
        rt.click("thread-002");
        assert!(rt.find("content-thread-001").is_some());
        assert!(rt.find("content-thread-002").is_some());
        assert!(rt.find("selection-thread-002").is_some());
    }

    fn sidebar_surfaces(rt: &Runtime<Window>) -> Vec<rune::ElementInfo> {
        surfaces_of(rt.elements())
    }

    fn surfaces_of(elements: Vec<rune::ElementInfo>) -> Vec<rune::ElementInfo> {
        let list = elements
            .iter()
            .find(|e| e.key.as_deref() == Some("sidebar"))
            .map(|e| format!("{}/", e.path))
            .unwrap();
        elements
            .into_iter()
            .filter(|e| e.path.starts_with(&list) && !e.exiting)
            .collect()
    }

    fn face<'a>(surfaces: &'a [rune::ElementInfo], key: &str) -> Option<&'a rune::ElementInfo> {
        let key = format!("highlight-{key}");
        surfaces.iter().find(|e| e.key.as_deref() == Some(&key))
    }

    fn rows_stay_apart(elements: &[rune::ElementInfo]) -> Result<(), String> {
        rows_of_list_stay_apart(elements, "sidebar-rows")
    }

    fn rows_of_list_stay_apart(elements: &[rune::ElementInfo], key: &str) -> Result<(), String> {
        let list = elements
            .iter()
            .position(|e| e.key.as_deref() == Some(key))
            .ok_or("no list")?;
        let shows = |e: &rune::ElementInfo| {
            let [_, y, _, h] = e.visible;
            e.opacity > 0.01 && h > 0.5 && (e.text.is_some() || e.fill.a > 0.) && y.is_finite()
        };
        let mut rows: Vec<_> = elements
            .iter()
            .filter(|e| e.parent == Some(list) && e.opacity > 0.01 && e.rect[3] > 0.5)
            .collect();
        rows.sort_by(|a, b| a.rect[1].total_cmp(&b.rect[1]));
        for pair in rows.windows(2) {
            let [_, y, _, h] = pair[0].rect;
            if pair[1].rect[1] < y + h - 0.5 {
                return Err(format!("{} overlaps {}", pair[1].path, pair[0].path));
            }
        }
        for row in rows.iter().filter(|r| r.radius == 10.) {
            let [_, top, _, height] = row.rect;
            let inside = format!("{}/", row.path);
            for e in elements
                .iter()
                .filter(|e| e.path.starts_with(&inside) && shows(e))
            {
                let [_, y, _, h] = e.visible;
                if y < top - 1. || y + h > top + height + 1. {
                    return Err(format!("{} shows outside its card {}", e.path, row.path));
                }
            }
        }
        Ok(())
    }

    #[tear_pbt::test]
    fn sidebar_surfaces_nest_and_keep_their_shape() {
        let cases = r#gen::tuple((sidebar_snapshot(), r#gen::usize_range(0..=usize::MAX)));
        property(cases, |_, (snapshot, choice)| {
            let threads = snapshot["rows"].as_array().unwrap().len();
            let mut spec = spec();
            spec.size.1 = 700. + threads as f32 * 80.;
            let mut rt = runtime_with_spec(window(snapshot), spec);
            rt.click("Inbox");
            expand_sidebar(&mut rt, true);
            for layout in ["by-status", "by-project"] {
                workspace_action(&mut rt, layout);
                rt.frame(0.5);
                let surfaces = sidebar_surfaces(&rt);
                let group_card = |e: &rune::ElementInfo| {
                    e.key
                        .as_deref()
                        .is_some_and(|k| k.starts_with("group-card-"))
                };
                let cards: Vec<_> = surfaces
                    .iter()
                    .filter(|e| {
                        (e.radius == 10. && e.path.contains("/sidebar-rows/")) || group_card(e)
                    })
                    .collect();
                let bottom = |key: &str| {
                    surfaces
                        .iter()
                        .find(|e| e.key.as_deref() == Some(key))
                        .map(|e| e.rect[1] + e.rect[3])
                };
                prop_assert_eq!(
                    bottom("sidebar-rows"),
                    bottom("sidebar-rows-viewport"),
                    "{layout}: the rows' heights put the shelves off the bottom"
                );
                for g in cards.iter().filter(|e| group_card(e)) {
                    let [x, y, w, h] = g.rect;
                    let c = cards
                        .iter()
                        .find(|c| g.path.starts_with(&format!("{}/", c.path)) && !group_card(c))
                        .expect("a group card sits in its project's card");
                    let [cx, cy, cw, ch] = c.rect;
                    let side = x - cx;
                    prop_assert_eq!(cx + cw - x - w, side, "{layout}: {} inset unevenly", g.path);
                    prop_assert_eq!(g.radius, c.radius - side, "{layout}: {} corner", g.path);
                    let bottom = cy + ch - y - h;
                    if bottom < c.radius {
                        prop_assert_eq!(bottom, side, "{layout}: {} inset at its bottom", g.path);
                    }
                }
                let faces = surfaces.iter().filter(|e| {
                    e.key
                        .as_deref()
                        .is_some_and(|k| k.starts_with("highlight-") || k.starts_with("selection-"))
                });
                for f in faces {
                    let [x, y, w, h] = f.rect;
                    for c in &cards {
                        let [cx, cy, cw, ch] = c.rect;
                        if x < cx || x + w > cx + cw || y < cy || y + h > cy + ch {
                            continue;
                        }
                        let side = x - cx;
                        prop_assert_eq!(
                            cx + cw - x - w,
                            side,
                            "{layout}: {} inset unevenly at its sides",
                            f.path
                        );
                        for (edge, at) in [("top", y - cy), ("bottom", cy + ch - y - h)] {
                            if at < c.radius {
                                prop_assert_eq!(
                                    at,
                                    side,
                                    "{layout}: {} inset unevenly at its {edge}",
                                    f.path
                                );
                                prop_assert_eq!(
                                    f.radius,
                                    c.radius - side,
                                    "{layout}: {} corner",
                                    f.path
                                );
                            }
                        }
                    }
                }
                let right = |key: &str| {
                    surfaces
                        .iter()
                        .find(|e| e.key.as_deref() == Some(key))
                        .map(|e| e.rect[0] + e.rect[2])
                };
                prop_assert_eq!(
                    right("new-thread"),
                    right("sidebar-rows"),
                    "{layout}: the titlebar's last button ends off the rows' edge"
                );
                let outer = right("sidebar-rows").unwrap();
                let inner = outer - 8.;
                let axis = outer - 14.;
                prop_assert_eq!(
                    right("inbox-count"),
                    Some(inner),
                    "{layout}: the Inbox count must end on the rows' text edge"
                );
                let in_group_card = |e: &rune::ElementInfo| {
                    cards.iter().any(|g| {
                        group_card(g)
                            && e.path.starts_with(&format!("{}/", g.path))
                            && e.rect[0] == g.rect[0]
                            && e.rect[2] == g.rect[2]
                    })
                };
                for row in surfaces.iter().filter(|e| {
                    e.role == "button"
                        && (e.rect[2] == 260. && e.rect[0] + e.rect[2] == outer || in_group_card(e))
                }) {
                    let prefix = format!("{}/", row.path);
                    let inside: Vec<_> = surfaces
                        .iter()
                        .filter(|e| e.path.starts_with(&prefix) && e.opacity > 0.01)
                        .collect();
                    let Some(title) = inside
                        .iter()
                        .filter(|e| e.text == row.label)
                        .max_by(|a, b| a.rect[2].total_cmp(&b.rect[2]))
                    else {
                        continue;
                    };
                    let title_end = title.rect[0] + title.rect[2];
                    let trailing = inside
                        .iter()
                        .filter(|e| e.rect[0] > title_end + 4. && e.rect[2] > 0.)
                        .filter(|e| {
                            e.text.is_some()
                                || matches!(e.role, "icon" | "button")
                                || e.fill.a > 0.
                        })
                        .max_by(|a, b| {
                            (a.rect[0] + a.rect[2]).total_cmp(&(b.rect[0] + b.rect[2]))
                        });
                    if let Some(last) = trailing {
                        let end = last.rect[0] + last.rect[2];
                        let center = last.rect[0] + last.rect[2] / 2.;
                        prop_assert!(
                            (end - inner).abs() < 0.01 || (center - axis).abs() < 0.01,
                            "{layout}: {} ends at {end} and centers on {center}, off {inner} and {axis}",
                            row.path
                        );
                    }
                }
                let buttons: Vec<_> = surfaces.iter().filter(|e| e.role == "button").collect();
                for a in &buttons {
                    for b in &buttons {
                        let [ax, ay, aw, ah] = a.rect;
                        let [bx, by, _, bh] = b.rect;
                        let beside = bx >= ax + aw && ay < by + bh && by < ay + ah;
                        if beside {
                            prop_assert!(
                                bx - (ax + aw) >= 4.,
                                "{layout}: {} touches {}",
                                a.path,
                                b.path
                            );
                        }
                    }
                }
                let headers: Vec<_> = surfaces
                    .iter()
                    .filter_map(|e| e.key.as_deref()?.strip_prefix("highlight-"))
                    .filter(|key| key.starts_with("project-") || key.contains("-group-"))
                    .collect();
                if headers.is_empty() {
                    continue;
                }
                let header = headers[choice % headers.len()];
                let pinned_to_bottom = ["working-", "snoozed-", "settled-"]
                    .iter()
                    .any(|shelf| header.starts_with(shelf));
                let shape = |surfaces: &[rune::ElementInfo]| {
                    face(surfaces, header).map(|f| {
                        let [x, y, w, h] = f.rect;
                        ([x, if pinned_to_bottom { 0. } else { y }, w, h], f.radius)
                    })
                };
                let before = shape(&surfaces);
                for _ in 0..2 {
                    rt.click(header);
                    for step in [1. / 60., 3. / 60., 4. / 60., 0.5] {
                        rt.frame(step);
                        let elements = rt.elements();
                        if let Err(problem) = rows_stay_apart(&elements) {
                            prop_assert!(false, "{layout}: toggling {header}: {problem}");
                        }
                        prop_assert_eq!(
                            shape(&surfaces_of(elements)),
                            before,
                            "{layout}: toggling {header} moved or reshaped it"
                        );
                    }
                }
            }
        })
        .runs(15)
        .check();
    }

    fn transcript() -> Gen<serde_json::Value> {
        let item = r#gen::tuple((
            r#gen::usize_range(0..=5),
            r#gen::usize_range(0..=2),
            title(),
            r#gen::usize_range(0..=3),
        ));
        let run = r#gen::tuple((title(), r#gen::vec(item, 0..=8), r#gen::bool()));
        r#gen::vec(run, 1..=4).map(|runs| {
            let count = runs.len();
            let mut items = Vec::new();
            let mut messages = Vec::new();
            for (r, (ask, work, finished)) in runs.into_iter().enumerate() {
                let live = r + 1 == count && !finished;
                let run_id = format!("run-{r}");
                let mut push = |item: serde_json::Value| {
                    let n = items.len();
                    let mut item = item;
                    item["id"] = format!("item-{n}").into();
                    item["runId"] = run_id.clone().into();
                    item["ordinal"] = n.into();
                    item["title"] = item.get("title").cloned().unwrap_or(serde_json::Value::Null);
                    item["startedAt"] = format!("2026-12-11T14:{:02}:00.000Z", n % 60).into();
                    if item.get("completedAt").is_none() {
                        item["completedAt"] = format!("2026-12-11T14:{:02}:30.000Z", n % 60).into();
                    }
                    items.push(serde_json::json!({ "position": n, "visibility": "local", "item": item }));
                };
                messages.push(serde_json::json!({ "id": format!("m-{r}"), "role": "user", "text": ask }));
                push(serde_json::json!({ "type": "user_message", "status": "completed", "messageId": format!("m-{r}"), "text": ask }));
                for (i, (kind, status, text, size)) in work.into_iter().enumerate() {
                    let status = if live && i % 2 == 0 { "running" } else { ["completed", "completed", "failed"][status] };
                    push(match kind {
                        0 => serde_json::json!({ "type": "command_execution", "status": status, "input": text, "exitCode": if status == "failed" { 1 } else { 0 } }),
                        1 => serde_json::json!({ "type": "file_change", "status": status, "fileName": format!("apps/app/{text}.rs"), "additions": size * 7, "deletions": size }),
                        2 => serde_json::json!({ "type": "file_search", "status": status, "pattern": text }),
                        3 => serde_json::json!({ "type": "reasoning", "status": status, "text": text, "streaming": false }),
                        _ => serde_json::json!({ "type": "assistant_message", "status": "completed", "phase": "commentary", "messageId": format!("c-{r}-{i}"), "text": text, "streaming": false }),
                    });
                }
                push(serde_json::json!({
                    "type": "assistant_message",
                    "status": if live { "running" } else { "completed" },
                    "phase": "final_answer",
                    "messageId": format!("a-{r}"),
                    "text": format!("{ask}\n\nDone with `run-{r}` and **checked** it."),
                    "streaming": live,
                }));
            }
            serde_json::json!({ "messages": messages, "visibleTurnItems": items })
        })
    }

    #[tear_pbt::test]
    fn transcripts_stay_in_their_column_and_folds_keep_rows_apart() {
        property(transcript(), |_, detail| {
            let live = detail["visibleTurnItems"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["item"]["status"] == "running");
            let mut rt = runtime(Window::new(
                shell_sources(desktop()),
                serde_json::from_str(include_str!("../fixtures/threads.sidebar.json")).unwrap(),
                json!({ "bots": [] }),
            ));
            rt.state
                .rows
                .script
                .call(
                    "initialize",
                    [Data::from_json(
                        &serde_json::json!({ "threads": { "thread-003": detail } }),
                    )],
                )
                .unwrap();
            rt.click("thread-003");
            rt.frame(0.5);
            let list = "transcript-thread-003";
            let column = |rt: &Runtime<Window>| {
                let composer = rt.presented("composer").unwrap().0;
                (composer[0], composer[0] + composer[2])
            };
            let (left, right) = column(&rt);
            prop_assert!(right - left <= 744.);
            let check = |rt: &Runtime<Window>, moment: &str| -> Result<(), String> {
                let elements = rt.elements();
                rows_of_list_stay_apart(&elements, list).map_err(|e| format!("{moment}: {e}"))?;
                let Some(at) = elements.iter().position(|e| e.key.as_deref() == Some(list)) else {
                    return Err(format!("{moment}: no transcript"));
                };
                let inside = format!("{}/", elements[at].path);
                for e in elements.iter().filter(|e| {
                    e.path.starts_with(&inside)
                        && e.opacity > 0.01
                        && e.text.is_some()
                        && e.visible[3] > 0.
                }) {
                    if e.rect[0] < left - 0.5 || e.rect[0] + e.rect[2] > right + 0.5 {
                        return Err(format!("{moment}: {} leaves the column", e.path));
                    }
                }
                Ok(())
            };
            if let Err(problem) = check(&rt, "open") {
                prop_assert!(false, "{problem}");
            }
            let folds: Vec<String> = rt
                .elements()
                .into_iter()
                .filter_map(|e| e.key)
                .filter(|k| k.starts_with("fold-"))
                .collect();
            rt.set_wheel_glide(false);
            let reveal = |rt: &mut Runtime<Window>, fold: &str| {
                for _ in 0..4 {
                    let Some((_, y)) = rt.find(fold) else { break };
                    if y > 120. && y < 600. {
                        break;
                    }
                    rt.wheel(800., 400., 300. - y);
                    rt.frame(0.016);
                }
                rt.frame(0.5);
                rt.find(fold)
            };
            let tried = if live { 0 } else { folds.len() };
            for fold in folds.into_iter().take(tried) {
                let Some(before) = reveal(&mut rt, &fold) else {
                    continue;
                };
                for _ in 0..2 {
                    rt.click(&fold);
                    for step in [1. / 60., 3. / 60., 6. / 60., 0.5] {
                        rt.frame(step);
                        if let Err(problem) = check(&rt, &fold) {
                            prop_assert!(false, "{problem}");
                        }
                    }
                }
                prop_assert_eq!(rt.find(&fold), Some(before), "{fold} moved");
            }
        })
        .check();
    }

    #[test]
    fn composer_keeps_each_threads_draft_until_it_is_sent() {
        let mut rt = desktop_runtime();
        rt.click("thread-007");
        rt.frame(0.5);
        let draft = |rt: &Runtime<Window>| {
            rt.elements()
                .into_iter()
                .find(|e| e.role == "textbox" && !e.exiting)
                .map(|e| e.text.unwrap_or_default())
        };
        let write = |rt: &mut Runtime<Window>, text: &str| {
            for c in text.chars() {
                press(rt, rune::Key::Text(c.into()));
            }
        };
        rt.click("composer-thread-007");
        write(&mut rt, "Port the sidebar");
        assert_eq!(draft(&rt).as_deref(), Some("Port the sidebar"));
        press(&mut rt, rune::Key::Enter);
        assert_eq!(draft(&rt).as_deref(), Some(""));
        write(&mut rt, "Check the fold");
        rt.click("send");
        assert_eq!(draft(&rt).as_deref(), Some(""));
        rt.frame(0.5);
        for sent in ["Port the sidebar", "Check the fold"] {
            assert!(
                rt.elements()
                    .into_iter()
                    .any(|e| e.text.as_deref() == Some(sent) && !e.exiting),
                "{sent} shows in the transcript"
            );
        }
        write(&mut rt, "Unsent");
        rt.click("thread-002");
        rt.frame(0.5);
        assert_eq!(draft(&rt).as_deref(), Some(""));
        rt.click("thread-007");
        rt.frame(0.5);
        assert_eq!(draft(&rt).as_deref(), Some("Unsent"));
    }

    #[test]
    fn the_composer_asks_what_the_agent_waits_on_until_it_is_answered() {
        let mut rt = desktop_runtime();
        rt.click("thread-001");
        rt.frame(0.5);
        assert!(rt.find("send").is_none());
        assert!(rt.find("decide-accept").is_some());
        assert!(rt.find("needs-you-thread-001").is_some());
        rt.click("decide-acceptForSession");
        rt.frame(0.5);
        assert!(rt.find("decide-accept").is_none());
        assert!(rt.find("send").is_some());
        assert!(
            rt.find("needs-you-thread-001").is_none(),
            "the sidebar stops asking for the answered thread"
        );

        let shows = |rt: &Runtime<Window>, text: &str| {
            rt.elements()
                .into_iter()
                .any(|e| e.text.as_deref() == Some(text) && !e.exiting)
        };
        for thread in ["thread-002", "thread-003", "thread-002"] {
            rt.click(thread);
            rt.frame(0.5);
        }
        rt.paste("Both themes");
        rt.frame(0.3);
        rt.click("choice-1");
        rt.click("answer");
        rt.frame(0.5);
        assert!(rt.find("answer").is_none());
        assert!(rt.find("send").is_some());
        assert!(
            shows(&rt, "Both themes"),
            "a typed answer wins over the choice"
        );
        assert!(!shows(&rt, "Daylight"));
    }

    fn live_header() -> (Runtime<Window>, Receiver<Value>) {
        header_on(live_runtime())
    }

    fn header_on(
        (mut rt, rx): (Runtime<Window>, Receiver<Value>),
    ) -> (Runtime<Window>, Receiver<Value>) {
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
        );
        assert!(rt.find("header-t").is_some());
        let prefetch = menu_check(&rx, "t");
        reply(&mut rt, &prefetch, json!({"allowed":true}));
        assert!(
            rx.try_recv().is_err(),
            "selection triggered duplicate reads"
        );
        (rt, rx)
    }

    fn header_action(rt: &mut Runtime<Window>, key: &str) {
        rt.click("thread-options");
        rt.frame(0.3);
        assert!(rt.find("options-move").is_none());
        assert!(rt.find(key).is_some(), "missing {key}");
        rt.click(key);
        rt.frame(0.3);
    }

    fn sidebar_change(rt: &mut Runtime<Window>, item: Value) {
        rt.update(|s, _| s.shell.script.call("sidebar", [chunk("1", item)]).unwrap());
        rt.frame(0.5);
    }

    /// Presses the start of the text that is `words`, as on a link in a message.
    fn click_words(rt: &mut Runtime<Window>, words: &str) {
        let shown = rt.elements();
        let text = shown.iter().find(|e| e.text.as_deref() == Some(words));
        let [x, y, _, h] = text.unwrap_or_else(|| panic!("{words} is missing")).rect;
        let (x, y) = (x + 8., y + h / 2.);
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
    }

    fn open_surface(rt: &mut Runtime<Window>, key: &str) {
        rt.click("right-panel");
        rt.frame(0.45);
        assert!(rt.find("surface-terminal").is_some());
        rt.click(key);
        rt.frame(0.016);
        assert!(
            !rt.elements()
                .iter()
                .any(|e| e.key.as_deref() == Some("surface-picker") && e.opacity > 0.01),
            "picker overlaps {key}"
        );
        rt.frame(0.4);
    }

    #[test]
    fn live_terminal_does_not_create_after_navigation_list_failure_or_disconnect() {
        let (mut rt, rx) = live_header();
        open_surface(&mut rt, "surface-terminal");
        let old = rx.try_recv().unwrap();
        rt.click("right-panel");
        rt.frame(0.4);
        rt.click("right-panel");
        rt.frame(0.4);
        let restored = rx.try_recv().unwrap();
        assert_eq!(restored["params"]["id"], "terminal.list");
        reply(&mut rt, &old, json!({"terminals":[]}));
        reply(&mut rt, &restored, json!({"terminals":[]}));
        assert!(rt.find("terminal-new").is_some() && rx.try_recv().is_err());
        let choose = |rt: &mut Runtime<Window>| {
            rt.click("panel-new");
            rt.frame(0.3);
            rt.click("surface-terminal");
            rt.frame(0.3);
            rx.try_recv().unwrap()
        };
        let failed = choose(&mut rt);
        receive(
            &mut rt,
            Data::from_json(&json!({"id":failed["id"],"error":{"message":"No access"}})),
        );
        assert!(shows(&rt, "No access") && rx.try_recv().is_err());
        let pending = choose(&mut rt);
        offline(&mut rt);
        reply(&mut rt, &pending, json!({"terminals":[]}));
        assert!(rx.try_recv().is_err());
        restore_sidebar(&mut rt);
        let calls: Vec<_> = rx.try_iter().collect();
        assert!(!calls.iter().any(|f| f["params"]["id"] == "terminal.open"));
        let reconnected = calls
            .iter()
            .find(|f| f["params"]["id"] == "terminal.list")
            .unwrap();
        reply(&mut rt, reconnected, json!({"terminals":[]}));
        assert!(rt.find("terminal-new").is_some() && rx.try_recv().is_err());
    }

    #[test]
    fn live_files_list_and_search_the_worktree_and_open_only_the_current_result() {
        let (mut rt, rx) = live_header();
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","worktreePath":"/worktree","title":"Live","section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        menu_check(&rx, "t");
        checkout_read(&rx, "/worktree");
        open_surface(&mut rt, "surface-folder");
        let list = rx.try_recv().unwrap();
        assert!(rt.find("files-loading").is_none() && !shows(&rt, "No files"));
        assert!(element(&rt, "files-query-t-0").focusable);
        assert_eq!(
            list["params"],
            json!({"id":"projects.listEntries","input":{"cwd":"/worktree"}})
        );
        reply(
            &mut rt,
            &list,
            json!({"entries":[{"path":"src","kind":"directory"},{"path":"ignored","kind":"file","ignored":true}],"truncated":false}),
        );
        assert!(rt.find("entry-ignored").is_none());
        rt.click("entry-src");
        rt.frame(0.2);
        let sub = rx.try_recv().unwrap();
        assert_eq!(sub["params"]["input"]["directoryPath"], "src");
        reply(
            &mut rt,
            &sub,
            json!({"entries":[{"path":"src/other.ts","kind":"file"}],"truncated":false}),
        );
        assert!(rt.find("entry-src/other.ts").is_some());
        rt.click("files-query-t-0");
        rt.paste("up");
        rt.frame(0.25);
        let old = rx.try_recv().unwrap();
        rt.paste("load");
        rt.frame(0.25);
        let search = rx.try_recv().unwrap();
        assert_eq!(
            search["params"],
            json!({"id":"projects.searchEntries","input":{"cwd":"/worktree","query":"upload"}})
        );
        reply(
            &mut rt,
            &search,
            json!({"entries":[{"path":"uploads.ts","kind":"file"}],"truncated":false}),
        );
        reply(
            &mut rt,
            &old,
            json!({"entries":[{"path":"unexpected","kind":"file"}],"truncated":false}),
        );
        assert!(rt.find("entry-unexpected").is_none());
        rt.click("entry-uploads.ts");
        rt.frame(0.3);
        assert!(
            rt.find("file-loading").is_none() && rt.find("panel-tab-code-uploads.ts").is_some()
        );
        assert!(rt.find("code-reveal").is_some() && rt.find("code-copy").is_none());
        let read = rx.try_recv().unwrap();
        assert_eq!(
            read["params"],
            json!({"id":"projects.readFile","input":{"cwd":"/worktree","relativePath":"uploads.ts"}})
        );
        reply(
            &mut rt,
            &read,
            json!({"relativePath":"uploads.ts","byteLength":10,"binary":false,"truncated":false,"contents":"first line"}),
        );
        assert!(shows(&rt, "first line"));
        assert!(rt.find("code-find").is_some());
        rt.click("code-reveal");
        for _ in 0..6 {
            rt.frame(1. / 60.);
            if rt.find("files-view").is_some() {
                assert!(
                    !rt.elements()
                        .iter()
                        .any(|e| e.text.as_deref() == Some("first line")),
                    "outgoing source paints over Files"
                );
            }
        }
        let relist = rx.try_recv().unwrap();
        assert_eq!(relist["params"], list["params"]);
        reply(
            &mut rt,
            &relist,
            json!({"entries":[{"path":"uploads.ts","kind":"file","ignored":true}],"truncated":false}),
        );
        assert!(
            rt.find("entry-uploads.ts").is_some(),
            "Reveal lost the ignored file while its folder was loading"
        );
        rt.click("entry-uploads.ts");
        rt.frame(0.2);
        let pending = panel::next_call(&rx, "projects.readFile");
        offline(&mut rt);
        reply(
            &mut rt,
            &pending,
            json!({"relativePath":"uploads.ts","contents":"Stale contents","binary":false}),
        );
        assert!(!shows(&rt, "first line") && !shows(&rt, "Stale contents"));
        assert!(rx.try_recv().is_err());
    }

    fn find_shortcut(rt: &mut Runtime<Window>) {
        chord(rt, 'f', rune::Mods::default());
    }

    fn check_find_field(rt: &Runtime<Window>, field: &str, bounds: [f32; 4]) {
        assert_eq!(focused(rt).as_deref(), Some(field));
        assert_eq!(rect(rt, &format!("{field}-search")), bounds);
        assert_eq!(
            rt.elements()
                .iter()
                .filter(|el| el
                    .key
                    .as_deref()
                    .is_some_and(|key| key.starts_with(field) && key.ends_with("-search")))
                .count(),
            1,
            "overlapping search fields"
        );
    }

    #[test]
    fn opening_typing_and_closing_find_keep_the_conversation_still() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let rows: Vec<_> = (0..16).flat_map(|i| [
            json!({"item":{"id":format!("p{i}"),"runId":format!("r{i}"),"type":"user_message","text":"How many retries can fit in ten seconds?"}}),
            json!({"item":{"id":format!("a{i}"),"runId":format!("r{i}"),"type":"assistant_message","text":"Three retries with exponential backoff."}})
        ]).collect();
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":rows}}),
        );
        rt.frame(0.5);
        let sample = |rt: &mut Runtime<Window>| {
            let (w, h, pixels) = rt
                .capture_subtree_pixels("thread-t")
                .unwrap()
                .to_rgba()
                .unwrap();
            let line = w as usize * 4;
            pixels[(h as usize - 320) * line..(h as usize - 140) * line].to_vec()
        };
        let before = sample(&mut rt);
        assert!(before.iter().step_by(4).any(|v| *v > 140));
        let still = |rt: &mut Runtime<Window>| {
            for _ in 0..8 {
                rt.frame(1. / 30.);
                assert!(sample(rt) == before, "Find moved conversation text");
            }
        };
        rt.click("composer-t");
        rt.paste("Keep this draft");
        still(&mut rt);
        let shortcut = rune::KeyEvent {
            key: rune::Key::Command('f'),
            mods: rune::Mods {
                cmd: true,
                ctrl: !cfg!(target_os = "macos"),
                logo: cfg!(target_os = "macos"),
                ..Default::default()
            },
        };
        rt.key(shortcut.clone());
        rt.key_up(shortcut);
        still(&mut rt);
        assert_eq!(
            rect(&rt, "thread-find-bar"),
            [rect(&rt, "options-anchor")[0], 52., 280., 40.]
        );
        rt.paste("retry");
        still(&mut rt);
        let call = rx.try_recv().unwrap();
        assert_eq!(call["params"]["id"], "threads.find");
        press(&mut rt, rune::Key::Escape);
        still(&mut rt);
        assert!(shows(&rt, "Keep this draft"));
    }

    #[test]
    fn live_thread_find_keeps_the_same_input_and_count_until_each_match_arrives() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[
                {"item":{"id":"m","messageId":"a","type":"user_message","runId":"r","text":"retr ".repeat(9)+"retry"}}
            ]}}),
        );
        find_shortcut(&mut rt);
        let field = focused(&rt).unwrap();
        rt.paste("retr");
        rt.frame(0.1);
        let result = |index: usize| json!({"totalMatches":10,"activeIndex":index,"match":{"entryId":"a","runId":"r","occurrence":index}});
        reply(&mut rt, &rx.try_recv().unwrap(), result(0));
        let bounds = rect(&rt, &format!("{field}-search"));
        for (button, from, to) in [
            (Some("thread-find-previous"), 1, 10),
            (Some("thread-find-previous"), 10, 9),
            (None, 9, 10),
            (Some("thread-find-next"), 10, 1),
            (Some("thread-find-previous"), 1, 10),
        ] {
            if let Some(key) = button {
                rt.click(key);
            } else {
                press(&mut rt, rune::Key::Enter);
            }
            for _ in 0..6 {
                rt.frame(1. / 60.);
                assert_eq!(
                    element(&rt, "thread-match-count").text,
                    Some(format!("{from} / 10"))
                );
                check_find_field(&rt, &field, bounds);
            }
            let call = rx.try_recv().unwrap();
            assert_eq!(call["params"]["input"]["index"], to - 1);
            rt.update(|s, _| {
                s.thread_frame(Data::from_json(
                    &json!({"id":call["id"],"result":result(to-1)}),
                ))
                .unwrap()
            });
            for _ in 0..6 {
                rt.frame(1. / 60.);
                assert_eq!(
                    element(&rt, "thread-match-count").text,
                    Some(format!("{to} / 10"))
                );
                check_find_field(&rt, &field, bounds);
            }
        }
        let highlight = |rt: &mut Runtime<Window>| {
            rt.capture_subtree_pixels("thread-match")
                .unwrap()
                .to_rgba()
                .unwrap()
                .2
        };
        let before = highlight(&mut rt);
        rt.paste("y");
        for _ in 0..6 {
            rt.frame(1. / 60.);
            assert_eq!(
                element(&rt, "thread-match-count").text.as_deref(),
                Some("10 / 10")
            );
            check_find_field(&rt, &field, bounds);
            assert!(highlight(&mut rt) == before);
        }
        let search = rx.try_recv().unwrap();
        assert_eq!(search["params"]["input"]["query"], "retry");
        press(&mut rt, rune::Key::Enter);
        assert!(rx.try_recv().is_err(), "used the previous query's count");
        reply(
            &mut rt,
            &search,
            json!({"totalMatches":1,"activeIndex":0,"match":{"entryId":"a","runId":"r","occurrence":0}}),
        );
        assert_eq!(
            element(&rt, "thread-match-count").text.as_deref(),
            Some("1 / 1")
        );
        assert!(highlight(&mut rt) != before);
        rt.paste("z");
        rt.frame(0.1);
        reply(
            &mut rt,
            &rx.try_recv().unwrap(),
            json!({"totalMatches":0,"activeIndex":0,"match":null}),
        );
        assert_eq!(
            element(&rt, "thread-match-count").text.as_deref(),
            Some("0 / 0")
        );
        assert!(rt.find("thread-match").is_none());
    }

    fn check_panel_find(rt: &mut Runtime<Window>, query: &str) {
        let field = focused(rt).unwrap();
        let bounds = rect(rt, &format!("{field}-search"));
        rt.paste(query);
        rt.frame(0.2);
        assert_eq!(element(rt, "match-count").text.as_deref(), Some("1 / 1"));
        check_find_field(rt, &field, bounds);
        rt.click("find-previous");
        rt.frame(0.016);
        check_find_field(rt, &field, bounds);
        press(rt, rune::Key::Enter);
        check_find_field(rt, &field, bounds);
        rt.paste("z");
        rt.frame(0.1);
        assert_eq!(element(rt, "match-count").text.as_deref(), Some("0 / 0"));
    }

    #[test]
    fn live_thread_find_reveals_virtual_and_folded_hits_without_disturbing_the_draft() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let mut rows = vec![
            json!({"item":{"type":"user_message","id":"a","messageId":"question","runId":"r","text":"Retry uploads"}}),
            json!({"item":{"type":"assistant_message","id":"b","messageId":"thought","runId":"r","text":"Check first.\n\nRetry safely."}}),
            json!({"item":{"type":"assistant_message","id":"c","messageId":"answer","runId":"r","phase":"final_answer","text":"[retry](/repo/retry:9) now.\n\nThen retry again."}}),
        ];
        rows.extend((0..50).map(|i| json!({"item":{"type":"user_message","id":format!("prompt-{i}"),"runId":format!("run-{i}"),"text":"Later"}})));
        rows.insert(33,json!({"item":{"id":"later","type":"user_message","messageId":"later","runId":"followup","text":"Retry tomorrow"}}));
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":rows}}),
        );
        rt.frame(0.4);
        assert!(rt.find("user-a").is_none());
        rt.click("composer-t");
        rt.paste("keep this draft");
        rt.frame(0.1);
        header_action(&mut rt, "options-find");
        assert_eq!(focused(&rt).as_deref(), Some("find-thread"));
        assert!(rx.try_recv().is_err());
        let bounds = rect(&rt, "find-thread-search");
        rt.paste("retry");
        let hit = |rt: &mut Runtime<Window>,
                   index: usize,
                   id: &str,
                   occurrence: usize,
                   text: &str| {
            rt.frame(0.016);
            let request = rx.try_recv().expect("find through the kernel");
            assert_eq!(
                request["params"],
                json!({"id":"threads.find","input":{"threadId":"t","query":"retry","index":index}})
            );
            reply(
                rt,
                &request,
                json!({"activeIndex":index,"totalMatches":5,"match":{"entryId":id,"occurrence":occurrence,"runId":if id=="later" {"followup"} else {"r"},"historyCursor":"unused"}}),
            );
            for _ in 0..24 {
                rt.frame(1. / 60.);
            }
            assert_eq!(
                element(rt, "thread-match-count").text,
                Some(format!("{} / 5", index + 1))
            );
            check_find_field(rt, "find-thread", bounds);
            let counter = rect(rt, "thread-find-previous")[0] - bounds[0] - bounds[2] - 2. * 8.;
            assert!(
                (26.0..=28.0).contains(&counter),
                "single-digit counter reserved {counter}px"
            );
            let matched = element(rt, "thread-match");
            assert_eq!(matched.text.as_deref(), Some(text));
            assert!(
                matched.rect[1] >= rect(rt, "thread-find-bar")[1] + 44.
                    && matched.rect[1] + matched.rect[3] <= rect(rt, "composer")[1],
                "offscreen hit {:?}",
                matched.rect
            );
            assert!(rx.try_recv().is_err());
        };
        hit(&mut rt, 0, "question", 0, "Retry uploads");
        press(&mut rt, rune::Key::Enter);
        hit(&mut rt, 1, "thought", 0, "Retry safely.");
        assert!(rt.find("fold-r").is_some());
        rt.click("thread-find-next");
        hit(&mut rt, 2, "answer", 0, "retry now.");
        rt.click("thread-find-next");
        hit(&mut rt, 3, "answer", 1, "Then retry again.");
        rt.click("thread-find-next");
        hit(&mut rt, 4, "later", 0, "Retry tomorrow");
        let back = rune::KeyEvent {
            key: rune::Key::Enter,
            mods: rune::Mods {
                shift: true,
                ..Default::default()
            },
        };
        rt.key(back.clone());
        rt.key_up(back.clone());
        hit(&mut rt, 3, "answer", 1, "Then retry again.");
        rt.key(back.clone());
        rt.key_up(back);
        hit(&mut rt, 2, "answer", 0, "retry now.");
        press(&mut rt, rune::Key::Up);
        hit(&mut rt, 1, "thought", 0, "Retry safely.");
        for _ in 0..5 {
            press(&mut rt, rune::Key::Backspace);
        }
        assert!(rt.find("thread-match-count").is_none() && rt.find("thread-match").is_none());
        for stale in rx.try_iter() {
            reply(
                &mut rt,
                &stale,
                json!({"activeIndex":0,"totalMatches":1,"match":{"entryId":"question","occurrence":0}}),
            );
        }
        assert!(rt.find("thread-match-count").is_none() && rt.find("thread-match").is_none());
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        assert!(rt.find("thread-find-bar").is_none() && rt.find("thread-match").is_none());
        assert!(shows(&rt, "keep this draft") && rx.try_recv().is_err());
    }

    #[test]
    fn live_history_prepends_once_at_the_reading_anchor_and_retries_on_demand() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let rows = |range: std::ops::Range<usize>| {
            range
                .map(|i| {
                    json!({"position":i,"item":{
                        "id":format!("m{i}"),"runId":format!("r{i}"),
                        "type":"user_message","text":format!("Turn {i}")
                    }})
                })
                .collect::<Vec<_>>()
        };
        let settle = |rt: &mut Runtime<Window>| {
            for _ in 0..12 {
                rt.frame(0.04);
            }
        };
        let top = |rt: &mut Runtime<Window>| {
            rt.wheel(800., 400., 8000.);
            settle(rt);
        };
        let read = |cursor: &str| {
            let call = rx
                .try_recv()
                .expect("near the start, request the prior page");
            assert_eq!(
                call["params"],
                json!({"id":"threads.history","input":{"threadId":"t","cursor":cursor}})
            );
            assert!(rx.try_recv().is_err());
            call
        };
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","hasMoreHistory":true,"historyCursor":"recent",
                "projection":{"runs":[],"visibleTurnItems":rows(30..60)}}),
        );
        settle(&mut rt);
        rt.click("composer-t");
        rt.paste("Unsent note");
        settle(&mut rt);
        assert!(shows(&rt, "Turn 59") && rx.try_recv().is_err());
        let version = rt.state.rows.script.version();
        rt.wheel(800., 400., 300.);
        settle(&mut rt);
        assert_eq!(
            rt.state.rows.script.version(),
            version,
            "scrolling away from the start should not redraw the view"
        );
        top(&mut rt);
        let first = read("recent");
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"event","event":{"type":"turn-item.updated","payload":{
                "id":"m31","type":"user_message","runId":"r31","text":"Live update"
            }}}),
        );
        top(&mut rt);
        let anchor = rect(&rt, "user-m30")[1];
        assert!(rx.try_recv().is_err());
        let viewport = rect(&rt, "transcript-t-viewport");
        let draft = rect(&rt, "composer-t");
        let send = rect(&rt, "send");
        let foreground_edges = |rt: &mut Runtime<Window>| {
            let (width, _, pixels) = rt
                .capture_subtree_pixels("transcript-t-stage")
                .unwrap()
                .to_rgba()
                .unwrap();
            let bright = |x: usize, y: usize| pixels[(y * width as usize + x) * 4] > 140;
            let edge = |rect: [f32; 4], width: usize| {
                let x = (rect[0] - viewport[0]) as usize;
                let y = (rect[1] - viewport[1]) as usize;
                (y - 4..y + 14).find(|&j| (x + 4..x + width).any(|i| bright(i, j)))
            };
            (edge(draft, 65), edge(send, 24))
        };
        let resting = foreground_edges(&mut rt);
        assert!(resting.0.is_some() && resting.1.is_some());
        let page = json!({"items":rows(10..32),"nextCursor":"old","hasMoreHistory":true});
        rt.update(|s, _| {
            s.thread_frame(Data::from_json(&json!({"id":first["id"],"result":page})))
                .unwrap()
        });
        for i in 0..16 {
            rt.frame(1. / 60.);
            assert_eq!(
                foreground_edges(&mut rt),
                resting,
                "composer moved after prepend on frame {i}"
            );
            assert!(
                (rect(&rt, "user-m30")[1] - anchor).abs() < 1.,
                "reading anchor moved from {anchor} to {}",
                rect(&rt, "user-m30")[1]
            );
        }
        let [_, y, _, height] = rect(&rt, "user-m29");
        assert!(
            y + height <= rect(&rt, "thread-t")[1],
            "previous page peeks into view"
        );
        assert!(shows(&rt, "Live update") && !shows(&rt, "Turn 31") && rx.try_recv().is_err());
        top(&mut rt);
        assert!(shows(&rt, "Turn 10"));
        let second = read("old");
        receive(
            &mut rt,
            Data::from_json(&json!({"id":second["id"],"error":{"message":"History unavailable."}})),
        );
        top(&mut rt);
        assert!(rx.try_recv().is_err());
        assert_local_feedback(&rt, "header-t", "History unavailable.");
        assert!(
            element(&rt, "history-retry")
                .path
                .starts_with(&element(&rt, "header-t").path)
        );
        let (x, y) = rt.find("history-retry").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(0.2);
        let retry = read("old");
        reply(
            &mut rt,
            &retry,
            json!({"items":rows(5..10),"nextCursor":"first","hasMoreHistory":true}),
        );
        top(&mut rt);
        top(&mut rt);
        let last = read("first");
        let anchor = rect(&rt, "user-m5")[1];
        reply(
            &mut rt,
            &last,
            json!({"items":rows(0..5),"nextCursor":null,"hasMoreHistory":false}),
        );
        settle(&mut rt);
        assert_eq!(
            rect(&rt, "user-m5")[1],
            anchor,
            "last prepend should not move the first visible message"
        );
        settle(&mut rt);
        top(&mut rt);
        assert!(shows(&rt, "Turn 0") && rt.find("history-error").is_none());
        top(&mut rt);
        assert_eq!(rect(&rt, "user-m0")[1] - rect(&rt, "thread-t")[1], 32.);
        let anchored = rect(&rt, "user-m0");
        offline(&mut rt);
        assert_eq!(rect(&rt, "user-m0"), anchored);
        assert!(shows(&rt, "Unsent note") && rt.find("send").is_none());
        let resumed = connect(&mut rt, &rx);
        assert_eq!(rect(&rt, "user-m0"), anchored);
        deliver(
            &mut rt,
            &resumed,
            json!({"kind":"snapshot","hasMoreHistory":true,"historyCursor":"recent",
            "projection":{"runs":[],"visibleTurnItems":rows(30..60)}}),
        );
        settle(&mut rt);
        assert_eq!(rect(&rt, "user-m0"), anchored);
        assert!(shows(&rt, "Unsent note") && rx.try_recv().is_err());
        rt.wheel(800., 400., -9000.);
        settle(&mut rt);
        assert!(shows(&rt, "Turn 59") && rx.try_recv().is_err());
    }

    #[test]
    fn live_thread_find_uses_the_hits_history_cursor_and_drops_late_replies() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let snapshot = json!({"kind":"snapshot","historyCursor":"recent","hasMoreHistory":true,"projection":{
            "runs":[],"visibleTurnItems":[{"item":{"id":"recent","type":"user_message","runId":"recent","text":"Recent"}}]
        }});
        deliver(&mut rt, &stream, snapshot.clone());
        let paging = rx.try_recv().expect("fill short viewport");
        assert_eq!(paging["params"]["input"]["cursor"], "recent");
        find_shortcut(&mut rt);
        assert_eq!(focused(&rt).as_deref(), Some("find-thread"));
        rt.paste("f");
        rt.frame(0.1);
        let stale = rx.try_recv().unwrap();
        rt.paste("ix");
        rt.frame(0.1);
        let search = rx.try_recv().unwrap();
        let found = json!({"totalMatches":2,"activeIndex":0,"match":{"entryId":"old","runId":"old-run","occurrence":0,"historyCursor":"before"}});
        reply(&mut rt, &stale, found.clone());
        assert!(rx.try_recv().is_err());
        reply(&mut rt, &search, found.clone());
        let page = rx.try_recv().unwrap();
        assert_eq!(
            page["params"],
            json!({"id":"threads.history","input":{"threadId":"t","cursor":"before"}})
        );
        reply(
            &mut rt,
            &page,
            json!({"items":[{"item":{"type":"assistant_message","id":"old-item","runId":"old-run","messageId":"old","text":"Fix uploads."}}]}),
        );
        rt.frame(0.3);
        assert_eq!(
            element(&rt, "thread-match").text.as_deref(),
            Some("Fix uploads.")
        );
        let response = json!({"items":[{"item":{"id":"more","type":"user_message","runId":"more","text":"Earlier"}}],"hasMoreHistory":false});
        reply(&mut rt, &paging, response.clone());
        assert!(!shows(&rt, "Earlier") && rt.find("thread-match").is_some());
        rt.paste("ed");
        rt.frame(0.1);
        let search = rx.try_recv().unwrap();
        reply(
            &mut rt,
            &search,
            json!({"totalMatches":1,"activeIndex":0,"match":{"entryId":"older","runId":"older-run","occurrence":0,"historyCursor":"earlier"}}),
        );
        let older = rx.try_recv().unwrap();
        assert_eq!(
            element(&rt, "thread-match-count").text.as_deref(),
            Some("1 / 2")
        );
        assert_eq!(
            element(&rt, "thread-match").text.as_deref(),
            Some("Fix uploads.")
        );
        reply(
            &mut rt,
            &older,
            json!({"items":[{"item":{"type":"assistant_message","id":"older-item","runId":"older-run","messageId":"older","text":"Fixed uploads."}}]}),
        );
        assert_eq!(
            element(&rt, "thread-match-count").text.as_deref(),
            Some("1 / 1")
        );
        assert_eq!(
            element(&rt, "thread-match").text.as_deref(),
            Some("Fixed uploads.")
        );
        rt.click("thread-find-previous");
        rt.frame(0.1);
        let last = rx.try_recv().unwrap();
        assert_eq!(
            last["params"]["input"],
            json!({"threadId":"t","query":"fixed","index":0})
        );
        reply(&mut rt, &last, found.clone());
        let failed = rx.try_recv().unwrap();
        receive(
            &mut rt,
            Data::from_json(&json!({"id":failed["id"],"error":{"message":"History unavailable."}})),
        );
        assert!(
            shows(&rt, "History unavailable.")
                && rt.find("thread-match-count").is_none()
                && rt.find("thread-match").is_none()
        );
        rt.paste("!");
        rt.frame(0.1);
        let last = rx.try_recv().unwrap();
        rt.click("thread-find-dismiss");
        rt.frame(0.2);
        reply(&mut rt, &last, found);
        assert!(rt.find("thread-match").is_none() && !shows(&rt, "Fixed uploads."));
        assert!(shows(&rt, "Earlier") && shows(&rt, "Recent"));
        assert!(rx.try_recv().is_err());
        deliver(&mut rt, &stream, snapshot);
        let stale = rx.try_recv().unwrap();
        offline(&mut rt);
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
        );
        reply(&mut rt, &stale, response);
        assert!(!shows(&rt, "Earlier"));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn live_files_follow_only_in_checkout_links_and_reveal_the_requested_line() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[
                {"item":{"id":"b","type":"assistant_message","text":"[uploads.ts](/repo/uploads.ts:9) updated.\n\n[README](README.md:2)\n\n[external](https://example.org)\n\n[other](/repo-alt/data)\n\n[above](../a)\n\n[escaped](/repo/../a)","runId":"r"}}
            ]}}),
        );
        rt.frame(0.4);
        let click_link = |rt: &mut Runtime<Window>, key: &str| {
            let [x, y, _, _] = rect(rt, key);
            rt.pointer_move(x + 10., y + 10.);
            rt.pointer_down(x + 10., y + 10.);
            rt.pointer_up(x + 10., y + 10.);
            rt.frame(0.4);
        };
        for key in ["b-2", "b-3", "b-4", "b-5"] {
            click_link(&mut rt, key);
        }
        assert!(rx.try_recv().is_err() && rt.find("panel").is_none());
        click_link(&mut rt, "b-0");
        let read = rx
            .try_recv()
            .expect("absolute checkout link opens the reader");
        assert_eq!(
            read["params"],
            json!({"id":"projects.readFile","input":{"cwd":"/repo","relativePath":"uploads.ts"}})
        );
        reply(
            &mut rt,
            &read,
            json!({"relativePath":"uploads.ts","byteLength":50,"binary":false,"truncated":false,"contents":"one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten"}),
        );
        assert!(rt.find("panel-tab-code-uploads.ts").is_some());
        rt.frame(0.5);
        let line_fill = |line: usize| {
            let number = element(&rt, &format!("line-number-{line}")).path;
            let (row, _) = number.rsplit_once('/').unwrap();
            rt.elements()
                .into_iter()
                .find(|e| !e.exiting && e.path == row)
                .unwrap_or_else(|| panic!("missing the row of line {line}"))
                .fill
        };
        assert_ne!(line_fill(9), line_fill(8));
        assert_eq!(line_fill(8), line_fill(7));
        find_shortcut(&mut rt);
        assert!(rt.find("find-bar").is_some() && rt.find("thread-find-bar").is_none());
        check_panel_find(&mut rt, "nine");
        header_action(&mut rt, "options-find");
        assert!(rt.find("find-bar").is_some() && rt.find("thread-find-bar").is_some());
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.2);
        assert!(rt.find("find-bar").is_some() && rt.find("thread-find-bar").is_none());
        rt.click("find-dismiss");
        rt.frame(0.2);
        click_link(&mut rt, "b-1");
        let relative = rx.try_recv().unwrap();
        assert_eq!(relative["params"]["input"]["relativePath"], "README.md");
        assert!(!shows(&rt, "nine"));
        receive(
            &mut rt,
            Data::from_json(&json!({"id":relative["id"],"error":{"message":"File unavailable"}})),
        );
        assert!(shows(&rt, "File unavailable"));
    }

    #[test]
    fn live_diff_reads_the_selected_checkout_on_demand_and_keeps_only_supported_actions() {
        let (mut rt, rx) = live_header();
        assert!(rx.try_recv().is_err());
        open_surface(&mut rt, "surface-diff");
        let read = rx.try_recv().unwrap();
        assert_eq!(read["method"], "command.invoke");
        assert_eq!(
            read["params"],
            json!({"id":"git.diff","input":{"folder":"/repo","includeFileFingerprints":true}})
        );
        let end_edits = |rt: &mut Runtime<Window>| {
            let edits = rx.try_recv().unwrap();
            assert_eq!(
                edits["params"],
                json!({"id":"git.edits","input":{"folder":"/repo"}})
            );
            let unknown = json!({"id":edits["id"],"error":{"message":"Unknown stream"}});
            receive(rt, Data::from_json(&unknown));
        };
        progress(&rt, "diff-loading");
        assert!(rt.find("diff-refresh").is_none());
        end_edits(&mut rt);
        let pending = |rt: &mut Runtime<Window>| {
            rt.capture_subtree_pixels("diff-loading")
                .unwrap()
                .to_rgba()
                .unwrap()
                .2
        };
        rt.frame(0.5);
        let initial = pending(&mut rt);
        rt.frame(0.25);
        assert!(
            initial == pending(&mut rt),
            "the pending comparison animated"
        );
        assert!(rt.find("panel-tab-diff").is_some());
        assert!(rt.find("panel-new").is_some());
        let patch = json!({"cwd":"/repo","sources":[
            {"id":"working-tree","kind":"working-tree","title":"Uncommitted","diff":"diff --git a/uploads.ts b/uploads.ts\n--- a/uploads.ts\n+++ b/uploads.ts\n@@ -10 +10 @@\n-  return 1000;\n+  return 2000;\n","truncated":false},
            {"id":"branch-range","kind":"branch-range","title":"Changes vs main","diff":"","truncated":false}
        ]});
        rt.update(|s, _| {
            s.thread_frame(Data::from_json(&json!({"id":read["id"],"result":patch})))
                .unwrap()
        });
        rt.frame(0.016);
        let overlap = rt
            .elements()
            .iter()
            .any(|e| e.key.as_deref() == Some("diff-loading") && e.opacity > 0.01);
        rt.frame(0.4);
        assert!(shows(&rt, "uploads.ts"));
        rt.set_viewport((768., 620.), 1.);
        rt.frame(0.5);
        let [x, _, width, _] = rect(&rt, "panel");
        let [left, _, size, _] = rect(&rt, "diff-refresh");
        assert!(
            left + size <= x + width - 10.,
            "refresh clipped in {width}px panel"
        );
        assert!(!element(&rt, "diff-line-0-new-10").focusable);
        assert!(rt.find("open-file-0").is_some());
        assert!(rt.find("open-line-0-new-10").is_some());
        rt.click("diff-refresh");
        rt.frame(0.016);
        let again = rx.try_recv().unwrap();
        let retained = rt.find("diff-line-0-new-10").is_some() && rt.find("diff-loading").is_none();
        assert!(
            !overlap && retained,
            "loading overlaps patch: {overlap}, patch retained: {retained}"
        );
        assert!(!element(&rt, "diff-refresh").focusable);
        end_edits(&mut rt);
        reply(&mut rt, &again, patch);
        rt.click("diff-file-0");
        rt.frame(0.4);
        assert!(rt.find("diff-line-0-new-10").is_none());
        for selected in ["scope-working-tree", "scope-branch-range"] {
            rt.click("diff-scope");
            rt.click(selected);
            rt.click("diff-scope");
            rt.frame(0.3);
            for key in ["scope-working-tree", "scope-branch-range"] {
                let prefix = format!("{}/", element(&rt, key).path);
                let icons = rt
                    .elements()
                    .into_iter()
                    .filter(|e| !e.exiting && e.role == "icon" && e.path.starts_with(&prefix))
                    .count();
                assert_eq!(
                    icons,
                    1 + usize::from(key == selected),
                    "extra or missing check on {key}"
                );
            }
            press(&mut rt, rune::Key::Escape);
        }
        rt.frame(0.3);
        assert!(rt.find("diff-empty").is_some());
        assert!(rx.try_recv().is_err());
        rt.click("diff-refresh");
        rt.frame(0.2);
        let refresh = rx.try_recv().unwrap();
        end_edits(&mut rt);
        receive(
            &mut rt,
            Data::from_json(&json!({"id":refresh["id"],"error":{"message":"Not a repository"}})),
        );
        assert!(shows(&rt, "Not a repository"));
        assert!(rt.find("diff-empty").is_none());
        rt.click("diff-refresh");
        rt.frame(0.2);
        let retry = rx.try_recv().unwrap();
        end_edits(&mut rt);
        assert_eq!(retry["params"], read["params"]);
        reply(
            &mut rt,
            &retry,
            json!({"sources":[
                {"id":"working-tree","kind":"working-tree","title":"Uncommitted","diff":""},
                {"id":"branch-range","kind":"branch-range","title":"Changes vs main","diff":""}
            ]}),
        );
        assert!(shows(&rt, "Changes vs main"));
        assert!(rt.find("diff-error").is_none());
    }

    #[test]
    fn live_diff_opens_the_renamed_destination_and_never_a_removed_file() {
        let (mut rt, rx) = live_header();
        open_surface(&mut rt, "surface-diff");
        let diff = r#"diff --git a/cover.dat b/cover.dat
deleted file mode 100644
Binary files a/cover.dat and /dev/null differ
diff --git a/guide.md "b/Gu\303\255a de subidas.md"
similarity index 100%
rename from guide.md
rename to "Gu\303\255a de subidas.md"
diff --git a/gone.md b/gone.md
diff --git a/notes.md b/notes.md
--- a/notes.md
+++ b/notes.md
@@ -1 +1 @@
-old
+++ /dev/null
diff --git a/unresolved "b/\377"
"#;
        let source = json!({
            "id":"working-tree","kind":"working-tree","title":"Uncommitted","diff":diff,
            "files":[
                {"path":"Guía de subidas.md","previousPath":"guide.md","changeType":"rename-pure"},
                {"path":"gone.md","changeType":"deleted"},
                {"path":"notes.md","changeType":"change"}
            ]
        });
        reply(
            &mut rt,
            &rx.try_recv().unwrap(),
            json!({"sources":[source]}),
        );
        assert_eq!(rx.try_recv().unwrap()["params"]["id"], "git.edits");
        assert_eq!(
            [0, 1, 2, 3, 4].map(|i| rt.find(&format!("open-file-{i}")).is_some()),
            [false, true, false, true, false],
            "only the renamed file and the modified file can open"
        );
        assert_eq!(
            element(&rt, "diff-file-1").label.as_deref(),
            Some("Guía de subidas.md")
        );
        assert!(
            rt.find("open-line-3-new-1").is_some(),
            "hunk text is not a header"
        );
        rt.click("open-file-1");
        rt.frame(0.3);
        let read = rx.try_recv().unwrap();
        assert_eq!(read["params"]["id"], "projects.readFile");
        assert_eq!(
            read["params"]["input"]["relativePath"],
            "Guía de subidas.md"
        );
    }

    #[test]
    fn live_diff_discards_stale_reads_after_switching_closing_or_reconnecting() {
        let (mut rt, rx) = live_header();
        let row = json!({"threadId":"other","projectId":"p","worktreePath":"/worktree","title":"Other","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z"});
        sidebar_change(&mut rt, json!({"kind":"row.updated","row":row}));
        let open = |rt: &mut Runtime<Window>| {
            open_surface(rt, "surface-diff");
            let read = panel::next_call(&rx, "git.diff");
            rx.try_iter().for_each(drop);
            read
        };
        let first = open(&mut rt);
        rt.click("other");
        rt.frame(0.5);
        assert!(rt.find("panel").is_none());
        assert!(rx.try_iter().all(|req| req["params"]["id"] != "git.diff"));
        let other = open(&mut rt);
        assert_eq!(other["params"]["input"]["folder"], "/worktree");
        let stale = json!({"sources":[{"id":"working-tree","title":"Stale","diff":""}]});
        reply(&mut rt, &first, stale.clone());
        assert!(rt.find("diff-loading").is_some());
        rt.click("panel-close-diff");
        rt.frame(0.45);
        let reopened = open(&mut rt);
        reply(&mut rt, &other, stale.clone());
        assert!(rt.find("diff-loading").is_some());
        offline(&mut rt);
        assert!(rx.try_recv().is_err());
        sidebar_change(
            &mut rt,
            json!({"kind":"snapshot","rows":[row],"projects":[],"olderSettled":[]}),
        );
        let reads = rx
            .try_iter()
            .filter(|req| req["params"]["id"] == "git.diff")
            .collect::<Vec<_>>();
        let [resumed] = reads.as_slice() else {
            panic!("expected one read on reconnect: {reads:?}")
        };
        assert_eq!(resumed["params"], other["params"]);
        reply(&mut rt, &reopened, stale);
        assert!(rt.find("diff-loading").is_some());
        reply(
            &mut rt,
            resumed,
            json!({"sources":[{"id":"working-tree","title":"Uncommitted","diff":""}]}),
        );
        assert!(rt.find("diff-empty").is_some());
        assert!(!shows(&rt, "Stale"));
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p","worktreePath":"/new-worktree","title":"Other","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:11:00Z"}}),
        );
        let moved = rx
            .try_iter()
            .find(|req| req["params"]["id"] == "git.diff")
            .unwrap();
        assert_eq!(moved["params"]["input"]["folder"], "/new-worktree");
        assert!(rt.find("diff-loading").is_some());
        assert!(rt.find("diff-empty").is_none());
    }

    fn checkout_read(rx: &Receiver<Value>, folder: &str) -> Value {
        let git = past_checkout(rx).expect("read selected checkout");
        assert_eq!(
            git["params"],
            json!({"id":"git.refresh","input":{"folder":folder,"omitFiles":true}})
        );
        git
    }

    fn open_details(rt: &mut Runtime<Window>) {
        rt.click("thread-details");
        rt.frame(0.3);
        assert!(rt.find("details-folder").is_some());
        assert!(!shows(rt, "Loading…") && !shows(rt, "Checking changes…"));
    }

    #[test]
    fn live_context_tracks_only_the_current_root_and_discards_compacted_usage() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let first = "2026-12-15T16:27:01.650Z";
        let later = "2026-12-15T16:27:04.650Z";
        let turn = |node: &str, used: u32, at: &str| {
            json!({
                "id":node,"nodeId":node,"providerThreadId":"main","runAttemptId":"attempt",
                "tokenUsage":{"usedTokens":used,"maxTokens":258400,"updatedAt":at}
            })
        };
        let snapshot = json!({"kind":"snapshot","projection":{
            "thread":{"id":"t","activeProviderThreadId":"main"},
            "providerThreads":[{"id":"main","appThreadId":"t","nativeThreadRef":{"nativeId":"session"}}],
            "runs":[{"id":"r","status":"completed","rootNodeId":"root","activeAttemptId":"attempt"}],
            "attempts":[{"id":"attempt","providerThreadId":"main","rootNodeId":"root","runId":"r","nativeThreadId":"session"}],
            "providerTurns":[turn("root",20224,first),turn("child",99999,later)],
            "visibleTurnItems":[]
        }});
        deliver(&mut rt, &stream, snapshot.clone());
        menu_check(&rx, "t");
        let meter = element(&rt, "context");
        assert!(meter.focusable && shows(&rt, "20.2K"));
        assert_eq!(
            meter.label.as_deref(),
            Some("Context used: 20224 of 258400 tokens")
        );
        assert_eq!(rect(&rt, "context-ring")[2..], [14., 14.]);
        let ring = |rt: &mut Runtime<Window>| {
            rt.capture_subtree_pixels("context-ring")
                .unwrap()
                .to_rgba()
                .unwrap()
                .2
        };
        let low = ring(&mut rt);
        let event = |kind: &str, payload: Value| json!({"kind":"event","event":{"type":kind,"payload":payload}});
        let update = |used| event("provider-turn.updated", turn("root", used, later));
        deliver(&mut rt, &stream, update(258400));
        let full = ring(&mut rt);
        assert!(low != full);
        deliver(&mut rt, &stream, update(260000));
        assert_eq!(
            element(&rt, "context").label.as_deref(),
            Some("Context used: 260000 of 258400 tokens")
        );
        assert!(full == ring(&mut rt));
        let mut partial = turn("root", 25, later);
        partial["tokenUsage"]["maxTokens"] = Value::Null;
        deliver(&mut rt, &stream, event("provider-turn.updated", partial));
        assert!(rt.find("context").is_none());
        deliver(&mut rt, &stream, snapshot.clone());
        let compact = json!({"id":"c","type":"compaction","status":"completed","providerThreadId":"main",
            "runId":"r","nodeId":"root","completedAt":"2026-12-15T16:27:02.000Z"});
        deliver(
            &mut rt,
            &stream,
            event("turn-item.updated", compact.clone()),
        );
        assert!(rt.find("context").is_none());
        let mut restored = snapshot.clone();
        restored["projection"]["visibleTurnItems"] = json!([{"item":compact}]);
        deliver(&mut rt, &stream, restored);
        assert!(rt.find("context").is_none());
        deliver(&mut rt, &stream, update(1024));
        assert!(shows(&rt, "1K"));
        for (used, shown) in [(999_949, "999.9K"), (999_950, "1M"), (1_250_000_000, "1.3B")] {
            deliver(&mut rt, &stream, update(used));
            assert!(shows(&rt, shown), "{used} should show as {shown}");
        }
        deliver(
            &mut rt,
            &stream,
            event(
                "thread.provider-switched",
                json!({"id":"t","activeProviderThreadId":"new"}),
            ),
        );
        deliver(&mut rt, &stream, update(18068));
        assert!(rt.find("context").is_none());
        deliver(
            &mut rt,
            &stream,
            event(
                "provider-thread.updated",
                json!({
                    "id":"new","appThreadId":"t","contextUsage":{"usedTokens":18131,"maxTokens":258400},"updatedAt":later
                }),
            ),
        );
        assert!(shows(&rt, "18.1K"));
        assert!(rx.try_recv().is_err());
        offline(&mut rt);
        assert!(rt.find("context").is_none());
        let current = connect(&mut rt, &rx);
        deliver(&mut rt, &stream, snapshot);
        assert!(rt.find("context").is_none());
        deliver(
            &mut rt,
            &current,
            json!({"kind":"snapshot","projection":{"thread":{"id":"t","activeProviderThreadId":null},"runs":[],"visibleTurnItems":[]}}),
        );
        assert!(rt.find("context").is_none());
    }

    #[test]
    fn live_details_leave_changes_to_the_header_and_follow_the_actual_checkout() {
        let (mut rt, rx) = live_header();
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","worktreePath":"/worktree","branch":"retry","title":"Live","section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        menu_check(&rx, "t");
        let git = checkout_read(&rx, "/worktree");
        let status = json!({"isRepo":true,"refName":"retry","branchChanges":{"baseRef":"develop","insertions":7,"deletions":2},"workingTree":{"insertions":1,"deletions":0,"files":[],"fileCount":2}});
        reply(&mut rt, &git, status.clone());
        assert!(rx.try_recv().is_err());
        open_details(&mut rt);
        let opening = rect(&rt, "thread-details-menu");
        let [x, _, w, _] = rect(&rt, "right-panel");
        assert_eq!(opening, [x + w - 300., 52., 300., 153.]);
        let refresh = checkout_read(&rx, "/worktree");
        reply(&mut rt, &refresh, status);
        assert_eq!(opening, rect(&rt, "thread-details-menu"));
        assert!(shows(&rt, "Studio") && shows(&rt, "retry") && shows(&rt, "Worktree"));
        assert!(!shows(&rt, "2 files") && !shows(&rt, "+7") && !shows(&rt, "−2"));
        for key in ["details-script", "pull-request"] {
            assert!(rt.find(key).is_none(), "unsupported action {key}");
        }
        assert!(rx.try_recv().is_err());
        rt.click("thread-details");
        rt.frame(0.3);
        open_details(&mut rt);
        let git = checkout_read(&rx, "/worktree");
        receive(
            &mut rt,
            Data::from_json(&json!({"id":git["id"],"error":{"message":"Checkout unavailable"}})),
        );
        assert!(shows(&rt, "Checkout unavailable") && rt.find("details-branch").is_none());
        rt.click("thread-details");
        rt.frame(0.3);
        open_surface(&mut rt, "surface-folder");
        assert_eq!(
            rx.try_recv().unwrap()["params"],
            json!({"id":"projects.listEntries","input":{"cwd":"/worktree"}})
        );
        assert!(rt.find("panel-tab-files").is_some() && rt.find("selection-t").is_some());
    }

    #[test]
    fn live_details_show_what_is_left_of_the_limits_on_the_threads_model() {
        let (mut rt, rx) = live_runtime();
        let (stream, agents) = follow_thread(&mut rt, &rx);
        answer_projects(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{
                "thread":{"id":"t","activeProviderThreadId":"main"},
                "providerThreads":[{"id":"main","appThreadId":"t","updatedAt":"2026-12-15T16:27:01.650Z",
                    "contextUsage":{"usedTokens":32000,"maxTokens":200000}}],
                "runs":[],"visibleTurnItems":[]
            }}),
        );
        let limits = |session: u32| {
            json!([{"id":"scripted","driver":"scripted","available":true,"usageLimits":{"windows":[
                {"id":"five_hour","kind":"session","label":"Session","usedPercent":session},
                {"id":"seven_day","kind":"weekly","label":"Weekly","usedPercent":61},
                {"id":"other","kind":"weekly","label":"Weekly other","usedPercent":7,"modelIds":["other-model"]},
                {"id":"past","kind":"weekly","label":"Weekly past","usedPercent":7,"resetsAt":"2020-01-01T00:00:00.000Z"}
            ]}}])
        };
        deliver(&mut rt, &agents, limits(38));
        open_details(&mut rt);
        for text in ["Session", "62%", "Weekly", "39%", "Context", "32K/200K"] {
            assert!(shows(&rt, text), "missing {text}");
        }
        assert!(!shows(&rt, "Weekly other") && !shows(&rt, "Weekly past"));
        let mut ring = |key: &str| {
            let pixels = rt.capture_subtree_pixels(key).unwrap();
            pixels.to_rgba().unwrap().2
        };
        assert!(ring("details-context-ring") == ring("context-ring"));
        let opening = rect(&rt, "thread-details-menu");
        deliver(&mut rt, &agents, limits(95));
        assert!(shows(&rt, "5%") && !shows(&rt, "62%"));
        assert_eq!(opening, rect(&rt, "thread-details-menu"));
    }

    #[test]
    fn live_details_compact_an_idle_thread_only_for_agents_that_can_and_keep_its_draft() {
        let (mut rt, rx) = live_runtime();
        let (stream, agents) = follow_thread(&mut rt, &rx);
        answer_projects(&mut rt, &rx);
        let snapshot = |status: &str| {
            json!({"kind":"snapshot","projection":{
                "thread":{"id":"t","activeProviderThreadId":"main"},
                "providerThreads":[{"id":"main","appThreadId":"t","updatedAt":"2026-12-15T16:27:01.650Z",
                    "contextUsage":{"usedTokens":32000,"maxTokens":200000}}],
                "runs":[{"id":"r","status":status}],"visibleTurnItems":[]
            }})
        };
        deliver(&mut rt, &stream, snapshot("completed"));
        rt.click("composer-t");
        rt.paste("Unsent text");
        rt.frame(0.2);
        open_details(&mut rt);
        assert!(rt.find("details-context").is_some() && rt.find("details-compact").is_none());
        deliver(
            &mut rt,
            &agents,
            json!([{"id":"scripted","driver":"scripted","available":true,"compactsContext":true}]),
        );
        rx.try_iter().for_each(drop);
        rt.click("details-compact");
        rt.frame(0.3);
        assert!(rt.find("thread-details-menu").is_none());
        let sent = rx
            .try_iter()
            .find(|frame| frame["params"]["id"] == "threads.send")
            .expect("compact the thread");
        assert_eq!(sent["params"]["input"]["threadId"], "t");
        assert_eq!(sent["params"]["input"]["text"], "/compact");
        assert!(shows(&rt, "Unsent text"));
        assert!(rt.find("user-pending").is_none());
        reply(&mut rt, &sent, json!({"runId":"r2"}));
        deliver(&mut rt, &stream, snapshot("running"));
        open_details(&mut rt);
        assert!(!element(&rt, "details-compact").focusable);
    }

    #[test]
    fn live_details_open_the_checkout_in_a_chosen_app_and_keep_a_refusal_in_view() {
        let (mut rt, rx) = live_header();
        open_details(&mut rt);
        checkout_read(&rx, "/repo");
        rt.click("details-open-in");
        rt.frame(0.3);
        rt.click("open-in-zed");
        rt.frame(0.3);
        assert!(rt.find("details-open-menu").is_none());
        let open = rx.try_recv().unwrap();
        assert_eq!(
            open["params"],
            json!({"id":"projects.openIn","input":{"cwd":"/repo","app":"zed"}})
        );
        receive(
            &mut rt,
            Data::from_json(&json!({"id":open["id"],"error":{"message":"Zed could not open"}})),
        );
        assert!(shows(&rt, "Zed could not open"));
        rt.click("details-open-in");
        rt.frame(0.3);
        rt.click("open-in-zed");
        rt.frame(0.3);
        reply(&mut rt, &rx.try_recv().unwrap(), json!({"app":"zed"}));
        rt.frame(0.3);
        assert!(rt.find("thread-details-menu").is_none());
        open_details(&mut rt);
        assert!(!shows(&rt, "Zed could not open"));
        rt.click("details-open-in");
        rt.frame(0.3);
        let icons = |key: &str| {
            let row = element(&rt, key).path;
            rt.elements()
                .iter()
                .filter(|e| e.role == "icon" && e.path.starts_with(&row))
                .count()
        };
        assert_eq!(
            [icons("open-in-file-manager"), icons("open-in-zed")],
            [1, 2],
            "the check follows the app used last"
        );
    }

    #[test]
    fn live_details_ignores_old_replies() {
        let (mut rt, rx) = live_header();
        open_details(&mut rt);
        let old_git = checkout_read(&rx, "/repo");
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","worktreePath":"/new","title":"Live","section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        assert!(rt.find("thread-details-menu").is_none());
        menu_check(&rx, "t");
        let git = checkout_read(&rx, "/new");
        open_details(&mut rt);
        assert!(shows(&rt, "Studio") && !element(&rt, "details-folder").focusable);
        assert!(rx.try_recv().is_err(), "reopened during the first read");
        reply(
            &mut rt,
            &git,
            json!({"isRepo":true,"refName":"main","branchChanges":{"baseRef":"main","insertions":0,"deletions":0}}),
        );
        reply(
            &mut rt,
            &old_git,
            json!({"isRepo":true,"refName":"old","branchChanges":{"baseRef":"main","insertions":1,"deletions":0}}),
        );
        assert!(shows(&rt, "Studio") && shows(&rt, "main"));
        assert!(!shows(&rt, "old"));
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","worktreePath":"/other","title":"Live","section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        assert!(rt.find("thread-details-menu").is_none());
        menu_check(&rx, "t");
        let pending = checkout_read(&rx, "/other");
        open_details(&mut rt);
        assert!(rt.find("details-branch").is_none());
        offline(&mut rt);
        reply(&mut rt, &pending, json!({"isRepo":true,"refName":"old"}));
        assert!(
            rt.find("thread-details-menu").is_none() && !element(&rt, "thread-details").focusable
        );
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn live_header_edits_the_selected_title_and_keeps_its_draft() {
        let (mut rt, rx) = live_header();
        rt.click("composer-t");
        rt.paste("Unsent text");
        rt.frame(0.2);
        header_action(&mut rt, "options-rename");
        menu_check(&rx, "t");
        assert_eq!(focused(&rt).as_deref(), Some("rename-t"));
        let line = rect(&rt, "rename-t")[3];
        rt.paste("Discard this ".repeat(12));
        rt.frame(0.2);
        assert_eq!(
            rect(&rt, "rename-t")[3],
            line,
            "a long title stays on one line"
        );
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        assert!(rx.try_recv().is_err());
        header_action(&mut rt, "options-rename");
        menu_check(&rx, "t");
        rt.paste("  Plan the release  ");
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.3);
        let command = rx.try_recv().unwrap();
        assert_eq!(command["method"], "command.invoke");
        assert_eq!(
            command["params"],
            json!({"id":"threads.rename","input":{"threadId":"t","title":"Plan the release"}})
        );
        assert!(!shows(&rt, "Plan the release"));
        reply(&mut rt, &command, json!({}));
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","title":"Plan the release","section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        assert_eq!(
            rt.elements()
                .iter()
                .filter(|e| !e.exiting && e.text.as_deref() == Some("Plan the release"))
                .count(),
            2
        );
        assert!(shows(&rt, "Unsent text"));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn live_header_follows_section_moves_without_reopening_the_thread() {
        let (mut rt, rx) = live_header();
        rt.click("thread-options");
        rt.frame(0.3);
        menu_check(&rx, "t");
        let [x, y, _, h] = rect(&rt, "thread-options");
        let menu = rect(&rt, "thread-options-menu");
        assert_eq!(menu, [x - 15., y + h + 6., 280., 419.]);
        for (index, key) in ["find", "pin", "settle", "snooze", "unread"]
            .iter()
            .enumerate()
        {
            let key = format!("options-{key}");
            assert_eq!(
                rect(&rt, &key),
                [menu[0] + 4., menu[1] + 4. + index as f32 * 32., 272., 32.]
            );
        }
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        for (option, command, section) in [
            ("pin", "pin", "pinned"),
            ("pin", "unpin", "active"),
            ("snooze", "snooze", "snoozed"),
            ("wake", "unsnooze", "active"),
            ("settle", "settle", "settled"),
            ("settle", "unsettle", "active"),
            ("unread", "markUnread", "active"),
            ("unread", "visit", "active"),
        ] {
            header_action(&mut rt, &format!("options-{option}"));
            menu_check(&rx, "t");
            if option == "snooze" {
                rt.click("snooze-1h");
                rt.frame(0.3);
            }
            let request = rx.try_recv().unwrap();
            assert_eq!(request["params"]["id"], format!("threads.{command}"));
            assert_eq!(request["params"]["input"]["threadId"], "t");
            if option == "snooze" {
                assert!(
                    request["params"]["input"]["until"]
                        .as_str()
                        .unwrap()
                        .ends_with('Z')
                );
            }
            sidebar_change(
                &mut rt,
                json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","title":"Live","section":section,"unread":command=="markUnread","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z"}}),
            );
            reply(&mut rt, &request, json!({}));
            assert!(rt.find(section).is_some(), "missing {section}");
            assert!(
                rt.find("selection-t").is_some(),
                "selection hidden in {section}"
            );
            assert!(rt.find("composer-t").is_some());
            assert!(
                rx.try_recv().is_err(),
                "unexpected subscription or write after {command}"
            );
        }
    }

    #[test]
    fn live_auto_settle_follows_the_loaded_thread_even_when_replies_lag() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let snapshot = |thread| json!({"kind":"snapshot","projection":{"thread":thread,"runs":[],"visibleTurnItems":[]}});
        let change = |disabled| {
            json!({"kind":"event","event":{"type":"thread.auto-settle-set",
            "payload":{"id":"t","autoSettleDisabledAt":disabled}}})
        };
        let selected = |rt: &Runtime<Window>, key: &str| {
            let item = element(rt, key);
            let marked = rt
                .elements()
                .iter()
                .any(|e| !e.exiting && e.role == "icon" && e.path.starts_with(&item.path));
            assert_eq!(item.item_selected, marked);
            marked
        };
        rt.click("thread-options");
        rt.frame(0.3);
        assert!(!element(&rt, "options-auto-settle").focusable);
        deliver(&mut rt, &stream, snapshot(json!({"id":"t"})));
        let initial = menu_check(&rx, "t");
        reply(&mut rt, &initial, json!({"allowed":true}));
        let parent = rect(&rt, "options-auto-settle");
        assert_eq!(parent[2..], [272., 32.]);
        rt.click("options-auto-settle");
        rt.frame(0.3);
        assert_eq!(rect(&rt, "options-auto-settle-menu")[2..], [200., 72.]);
        assert!(selected(&rt, "auto-settle-follow"));
        let disabled = json!("2026-12-15T16:27:01.650Z");
        deliver(&mut rt, &stream, change(disabled.clone()));
        assert!(selected(&rt, "auto-settle-never") && !selected(&rt, "auto-settle-follow"));
        let bounds = rect(&rt, "thread-options");
        rt.click("auto-settle-follow");
        rt.frame(0.3);
        let follow = rx.try_recv().unwrap();
        assert_eq!(
            follow["params"],
            json!({"id":"threads.setAutoSettle","input":{"threadId":"t","enabled":true}})
        );
        let pending = element(&rt, "thread-options");
        assert_eq!(pending.label.as_deref(), Some("Saving thread changes"));
        assert_eq!(pending.rect, bounds);
        assert!(!pending.focusable);
        reply(&mut rt, &follow, json!({}));
        assert_eq!(
            element(&rt, "thread-options").label.as_deref(),
            Some("Thread options")
        );
        header_action(&mut rt, "options-auto-settle");
        menu_check(&rx, "t");
        assert!(
            selected(&rt, "auto-settle-never"),
            "a reply cannot override the stream"
        );
        deliver(&mut rt, &stream, change(Value::Null));
        assert!(selected(&rt, "auto-settle-follow") && !selected(&rt, "auto-settle-never"));
        rt.click("auto-settle-never");
        rt.frame(0.3);
        let never = rx.try_recv().unwrap();
        assert_eq!(
            never["params"],
            json!({"id":"threads.setAutoSettle","input":{"threadId":"t","enabled":false}})
        );
        assert!(!element(&rt, "thread-options").focusable);
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p","title":"Other","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        rt.click("other");
        rt.frame(0.3);
        let other = rx.try_recv().unwrap();
        checkout_read(&rx, "/repo");
        deliver(
            &mut rt,
            other["id"].as_str().unwrap(),
            snapshot(json!({"id":"other","autoSettleDisabledAt":disabled})),
        );
        reply(&mut rt, &never, json!({}));
        deliver(&mut rt, &stream, change(Value::Null));
        header_action(&mut rt, "options-auto-settle");
        menu_check(&rx, "other");
        assert!(selected(&rt, "auto-settle-never"));
        assert!(rx.try_recv().is_err());
    }

    fn menu_check(rx: &Receiver<Value>, thread: &str) -> Value {
        let request = rx.try_recv().expect("check only the selected idle thread");
        assert_eq!(
            request["params"],
            json!({"id":"threads.checkDelete","input":{"threadId":thread}})
        );
        request
    }

    fn compact_delete_actions(rt: &Runtime<Window>, action: &str) {
        let [left, _, width, _] = rect(rt, "delete-confirm");
        let [cancel, top, cancel_width, height] = rect(rt, "delete-cancel");
        let [x, y, w, h] = rect(rt, action);
        assert_eq!((height, h), (28., 28.));
        assert_eq!(top, y);
        assert!(
            (x - cancel - cancel_width - 4.).abs() < 0.1,
            "button gap {}",
            x - cancel - cancel_width
        );
        assert!(
            (left + width - x - w - 20.).abs() < 0.1,
            "action not right aligned"
        );
    }

    fn delete_check(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> Value {
        let request = menu_check(rx, "t");
        assert!(rt.find("thread-options-menu").is_none() && rt.find("delete-confirm").is_some());
        for key in ["delete-anyway", "delete-confirmed"] {
            if rt.find(key).is_some() {
                assert!(!element(rt, key).focusable);
            }
        }
        assert_eq!(focused(rt).as_deref(), Some("delete-cancel"));
        request
    }

    #[test]
    fn live_delete_prefetches_once_per_idle_period_and_closes_blocked_results() {
        let (mut rt, rx) = live_runtime();
        let stream = connect(&mut rt, &rx);
        let run = |status: &str| json!({"kind":"event","event":{"type":"run.updated","payload":{"id":"run","ordinal":1,"status":status}}});
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
        );
        let first = menu_check(&rx, "t");
        deliver(&mut rt, &stream, run("running"));
        reply(&mut rt, &first, dirty_checkout());
        deliver(&mut rt, &stream, run("running"));
        assert!(rx.try_recv().is_err());
        deliver(&mut rt, &stream, run("completed"));
        deliver(&mut rt, &stream, run("completed"));
        let idle = menu_check(&rx, "t");
        rt.click("thread-options");
        rt.frame(0.3);
        rt.click("options-delete");
        rt.frame(1. / 60.);
        assert!(rt.find("thread-options-menu").is_none());
        assert!(rx.try_recv().is_err() && !element(&rt, "delete-confirmed").focusable);
        let description = element(&rt, "delete-description");
        assert!(description.text.unwrap().contains("permanently") && !description.text_cut);
        assert_eq!(
            description.text_color,
            rune::color::hex(&Theme::fixture().colors["text-weak"])
        );
        assert!(rt.find("delete-checking").is_none());
        compact_delete_actions(&rt, "delete-confirmed");
        let before = rt
            .capture_subtree_pixels("delete-confirm")
            .unwrap()
            .to_rgba()
            .unwrap()
            .2;
        rt.frame(1.3);
        assert!(
            before
                == rt
                    .capture_subtree_pixels("delete-confirm")
                    .unwrap()
                    .to_rgba()
                    .unwrap()
                    .2
        );
        rt.click("delete-confirmed");
        rt.frame(0.1);
        assert!(rx.try_recv().is_err());
        let reason = "This would erase 1 commit in un/616cbc1d. Save a copy first.";
        reply(&mut rt, &idle, json!({"allowed":false,"reason":reason}));
        for message in [reason, "Access denied."] {
            let warning = element(&rt, "delete-warning");
            assert_eq!(warning.text.as_deref(), Some(message));
            assert_eq!(
                warning.text_color,
                rune::color::hex(&Theme::fixture().colors["text-weak"])
            );
            assert!(
                rt.find("delete-description").is_none()
                    && rt.find("delete-recheck").is_none()
                    && rt.find("delete-confirmed").is_none()
                    && rt.find("delete-anyway").is_none()
            );
            assert_eq!(
                element(&rt, "delete-cancel").label.as_deref(),
                Some("Close")
            );
            press(&mut rt, rune::Key::Enter);
            assert!(rt.find("delete-confirm").is_none() && rx.try_recv().is_err());
            header_action(&mut rt, "options-delete");
            let check = delete_check(&mut rt, &rx);
            assert!(shows(&rt, message));
            if message == reason {
                receive(
                    &mut rt,
                    Data::from_json(
                        &json!({"id":check["id"],"error":{"message":"Access denied."}}),
                    ),
                );
            } else {
                reply(&mut rt, &check, json!({"allowed":true}));
                assert!(
                    element(&rt, "delete-confirmed").focusable
                        && rt.find("delete-warning").is_none()
                );
            }
        }
        assert!(rx.try_recv().is_err());
    }

    fn dirty_checkout() -> Value {
        json!({
            "allowed":false,
            "reason":"This deletes the thread and permanently discards uncommitted changes in un/616cbc1d.",
            "discardWorktree":{"branch":"un/616cbc1d","worktreePath":"/repo/worktrees/616cbc1d"}
        })
    }

    #[test]
    fn live_delete_anyway_only_submits_the_checked_checkout_once_and_revokes_it_on_refusal() {
        let (mut rt, rx) = live_header();
        let offer = dirty_checkout();
        header_action(&mut rt, "options-delete");
        let check = delete_check(&mut rt, &rx);
        compact_delete_actions(&rt, "delete-confirmed");
        let [left, top, width, _] = rect(&rt, "delete-cancel");
        rt.pointer_down(left + width - 4., top + 14.);
        reply(&mut rt, &check, offer.clone());
        compact_delete_actions(&rt, "delete-anyway");
        rt.pointer_up(left + width - 4., top + 14.);
        rt.frame(0.3);
        assert!(
            rx.try_recv().is_err() && rt.find("delete-confirm").is_none(),
            "releasing Cancel must never confirm deletion"
        );

        let show = |rt: &mut Runtime<Window>| {
            header_action(rt, "options-delete");
            let check = delete_check(rt, &rx);
            let before = rect(rt, "delete-confirm");
            compact_delete_actions(rt, "delete-anyway");
            assert!(!element(rt, "delete-anyway").focusable);
            reply(rt, &check, offer.clone());
            rt.frame(0.5);
            assert_eq!(rect(rt, "delete-confirm"), before);
            compact_delete_actions(rt, "delete-anyway");
            assert_eq!(focused(rt).as_deref(), Some("delete-cancel"));
            assert!(rt.find("delete-recheck").is_none() && rt.find("delete-confirmed").is_none());
            let warning = element(rt, "delete-warning");
            assert_eq!(warning.text.as_deref(), offer["reason"].as_str());
            assert!(!warning.text_cut);
            assert_eq!(
                warning.text_color,
                rune::color::hex(&Theme::fixture().colors["text-weak"])
            );
            let action = element(rt, "delete-anyway");
            assert_eq!(action.label.as_deref(), Some("Delete anyway"));
            assert_eq!(action.fill.a, 0.);
            let ink = rt
                .elements()
                .into_iter()
                .find(|el| el.text.as_deref() == Some("Delete anyway"))
                .unwrap()
                .text_color;
            assert_eq!(
                ink,
                rune::color::hex(&Theme::fixture().colors["status-danger"])
            );
        };
        show(&mut rt);
        press(&mut rt, rune::Key::Enter);
        assert!(rx.try_recv().is_err() && rt.find("delete-confirm").is_none());
        show(&mut rt);
        let (x, y) = rt.find("delete-anyway").unwrap();
        for _ in 0..2 {
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
        }
        rt.frame(0.2);
        let command = rx.try_recv().unwrap();
        assert_eq!(
            command["params"],
            json!({"id":"threads.delete","input":{"threadId":"t","discardWorktree":offer["discardWorktree"]}})
        );
        assert!(!element(&rt, "delete-anyway").focusable && rx.try_recv().is_err());
        receive(
            &mut rt,
            Data::from_json(
                &json!({"id":command["id"],"error":{"message":"The checkout changed."}}),
            ),
        );
        assert!(rt.find("delete-anyway").is_none() && shows(&rt, "The checkout changed."));
        for invalid in [
            json!({"allowed":false,"reason":"Blocked","discardWorktree":{"worktreePath":"/repo/worktrees/1","branch":"  "}}),
            json!({"allowed":false,"reason":"Blocked","discardWorktree":{"branch":"un/616cbc1d"}}),
            json!({"allowed":false,"discardWorktree":offer["discardWorktree"]}),
        ] {
            rt.click("delete-cancel");
            rt.frame(0.2);
            header_action(&mut rt, "options-delete");
            let check = delete_check(&mut rt, &rx);
            reply(&mut rt, &check, invalid);
            assert!(
                rt.find("delete-anyway").is_none()
                    && element(&rt, "delete-cancel").label.as_deref() == Some("Close")
            );
        }
        rt.click("delete-cancel");
        rt.frame(0.2);
        header_action(&mut rt, "options-delete");
        let stale = delete_check(&mut rt, &rx);
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p","title":"Other","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        rt.update(|s, _| {
            s.shell
                .script
                .call("select", [Data::String("other".into())])
                .unwrap()
        });
        rt.frame(0.2);
        reply(&mut rt, &stale, dirty_checkout());
        assert!(rt.find("header-other").is_some() && rt.find("delete-confirm").is_none());
        assert!(
            !rx.try_iter()
                .any(|call| call["params"]["id"] == "threads.delete")
        );
    }

    #[test]
    fn live_delete_requires_fresh_confirmation_and_never_replays() {
        let (mut rt, rx) = live_header();
        rt.click("thread-options");
        rt.frame(0.3);
        for _ in 0..12 {
            if focused(&rt).as_deref() == Some("options-delete") {
                break;
            }
            press(&mut rt, rune::Key::Down);
        }
        assert_eq!(focused(&rt).as_deref(), Some("options-delete"));
        let first = menu_check(&rx, "t");
        let bounds = rect(&rt, "options-delete");
        assert_eq!(
            element(&rt, "options-delete").label.as_deref(),
            Some("Delete")
        );
        reply(&mut rt, &first, json!({"allowed":true}));
        assert_eq!(rect(&rt, "options-delete"), bounds);
        assert_eq!(
            element(&rt, "options-delete").label.as_deref(),
            Some("Delete")
        );
        assert_eq!(focused(&rt).as_deref(), Some("options-delete"));
        press(&mut rt, rune::Key::Enter);
        assert!(rt.find("thread-options-menu").is_none());
        assert!(element(&rt, "delete-confirmed").focusable);
        compact_delete_actions(&rt, "delete-confirmed");
        assert!(shows(&rt, "Delete “Live”?"));
        assert_eq!(focused(&rt).as_deref(), Some("delete-cancel"));
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.3);
        assert!(rt.find("delete-confirm").is_none());
        assert!(rx.try_recv().is_err());
        rt.click("thread-options");
        rt.frame(0.3);
        let prefetched = menu_check(&rx, "t");
        reply(&mut rt, &prefetched, dirty_checkout());
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"t","projectId":"p","title":"Live","branch":"un/other","section":"active","orderKey":"a","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        rt.click("options-delete");
        rt.frame(0.2);
        let changed = delete_check(&mut rt, &rx);
        reply(
            &mut rt,
            &changed,
            json!({"allowed":false,"reason":"Checkout changed."}),
        );
        assert!(rt.find("delete-anyway").is_none() && shows(&rt, "Checkout changed."));
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        header_action(&mut rt, "options-delete");
        let escaped = delete_check(&mut rt, &rx);
        press(&mut rt, rune::Key::Escape);
        reply(&mut rt, &escaped, dirty_checkout());
        assert!(rt.find("thread-options-menu").is_none() && rt.find("delete-confirm").is_none());
        header_action(&mut rt, "options-delete");
        let cancelled = delete_check(&mut rt, &rx);
        assert!(!element(&rt, "delete-anyway").focusable);
        rt.click("t");
        rt.frame(0.2);
        assert!(rt.find("thread-options-menu").is_none() && rt.find("delete-confirm").is_none());
        header_action(&mut rt, "options-delete");
        let stale = delete_check(&mut rt, &rx);
        reply(&mut rt, &cancelled, dirty_checkout());
        assert!(!element(&rt, "delete-anyway").focusable && rx.try_recv().is_err());
        offline(&mut rt);
        let stream = connect(&mut rt, &rx);
        assert!(rt.find("delete-confirm").is_none());
        rt.click("thread-options");
        rt.frame(0.3);
        assert!(!element(&rt, "options-delete").focusable);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[]}}),
        );
        rt.click("options-delete");
        rt.frame(0.3);
        let check = delete_check(&mut rt, &rx);
        reply(&mut rt, &stale, dirty_checkout());
        assert!(rt.find("delete-anyway").is_none() && !element(&rt, "delete-confirmed").focusable);
        reply(&mut rt, &check, json!({"allowed":true}));
        let (x, y) = rt.find("delete-confirmed").unwrap();
        for _ in 0..2 {
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
        }
        rt.frame(0.3);
        let request = rx.try_recv().unwrap();
        assert_eq!(
            request["params"],
            json!({"id":"threads.delete","input":{"threadId":"t"}})
        );
        assert!(!element(&rt, "thread-options").focusable);
        assert!(rt.find("t").is_none() && rx.try_recv().is_err());
        offline(&mut rt);
        connect(&mut rt, &rx);
        reply(&mut rt, &request, json!({"threadId":"t"}));
        assert!(rt.find("t").is_some() && rx.try_recv().is_err());
        assert!(shows(
            &rt,
            "Connection lost. Check the thread before trying again."
        ));
    }

    #[test]
    fn live_delete_keeps_refusals_local_and_reports_cleanup_after_sidebar_removal() {
        let (mut rt, rx) = live_header();
        header_action(&mut rt, "options-delete");
        let remove = |rt: &mut Runtime<Window>| {
            let check = delete_check(rt, &rx);
            reply(rt, &check, json!({"allowed":true}));
            assert!(rx.try_recv().is_err() && element(rt, "delete-confirmed").focusable);
            rt.click("delete-confirmed");
            rt.frame(0.3);
            rx.try_recv().unwrap()
        };
        let fail = |request: &Value, reason: &str| {
            Data::from_json(&json!({"id":request["id"],"error":{"message":reason}}))
        };
        let request = remove(&mut rt);
        receive(&mut rt, fail(&request, "Commit your changes first."));
        assert!(rt.find("t").is_some() && shows(&rt, "Commit your changes first."));
        assert!(rt.find("delete-confirm").is_some() && rt.find("delete-error-t").is_none());
        assert!(rt.find("delete-confirmed").is_none() && rt.find("kernel-error").is_none());
        rt.click("delete-cancel");
        rt.frame(0.2);
        header_action(&mut rt, "options-delete");
        let next = remove(&mut rt);
        assert!(!shows(&rt, "Commit your changes first."));
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p","title":"Other","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        rt.click("other");
        rt.frame(0.3);
        assert!(rt.find("header-other").is_some() && rt.find("t").is_none());
        let composer = rect(&rt, "composer");
        receive(&mut rt, fail(&next, "Cleanup failed."));
        rt.frame(0.3);
        assert!(rt.find("t").is_some() && shows(&rt, "Cleanup failed."));
        sidebar_change(&mut rt, json!({"kind":"row.removed","threadId":"t"}));
        assert!(shows(&rt, "Cleanup failed.") && rt.find("kernel-error").is_none());
        assert!(element(&rt, "delete-error-t").label.unwrap().contains("Live"));
        assert!(rt.find("header-other").is_some());
        assert_eq!(rect(&rt, "composer"), composer);
        assert!(rect(&rt, "delete-error-t")[2] <= 356. && rt.find("delete-open-folder-t").is_none());
        toasts::swipe_away(&mut rt, "delete-error-t");
        rt.frame(0.3);
        assert!(!shows(&rt, "Cleanup failed."));
    }

    #[test]
    fn live_delete_reports_late_cleanup_when_no_thread_remains() {
        let (mut rt, rx) = live_header();
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{
                "threadId":"t","projectId":"p","title":"Live","section":"active","orderKey":"a",
                "updatedAt":"2026-12-15T10:10:00Z","branch":"un/616cbc1d","worktreePath":"/repo/checkout 1"
            }}),
        );
        let prefetch = menu_check(&rx, "t");
        checkout_read(&rx, "/repo/checkout 1");
        reply(&mut rt, &prefetch, json!({"allowed":true}));
        header_action(&mut rt, "options-delete");
        let check = delete_check(&mut rt, &rx);
        reply(&mut rt, &check, json!({"allowed":true}));
        rt.click("delete-confirmed");
        rt.frame(0.3);
        let request = rx.try_recv().unwrap();
        sidebar_change(&mut rt, json!({"kind":"row.removed","threadId":"t"}));
        assert!(rt.find("composer-t").is_some() && rt.find("delete-error-t").is_none());
        let probe = rx.try_recv().unwrap();
        assert_eq!(probe["params"]["id"], "threads.exists");
        let reason =
            "Thread t is deleted, but Could not remove the worktree of thread t. Git said: locked.";
        receive(
            &mut rt,
            Data::from_json(&json!({
                "id":request["id"],
                "error":{"data":[{"_tag":"Fail","error":{"_tag":"CommandFailed","reason":reason}}]}
            })),
        );
        assert!(shows(&rt, "Thread deleted"));
        assert!(rt.find("composer-new").is_some());
        reply(&mut rt, &probe, json!({"exists":false}));
        assert!(shows(&rt, "Couldn’t remove worktree un/616cbc1d."));
        let [x, _, width, _] = rect(&rt, "delete-error-t");
        let [left, _, button_width, height] = rect(&rt, "delete-open-folder-t");
        let end = x + width - left - button_width;
        assert_eq!((width, end, height), (356., 16., 24.));
        assert!(
            button_width < width / 2.,
            "Open folder should fit its label"
        );
        assert!(rt.take_path_requests().is_empty());
        rt.click("delete-open-folder-t");
        rt.frame(0.2);
        let requests = rt.take_path_requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].action, rune::PathAction::Open);
        assert_eq!(requests[0].path, std::path::Path::new("/repo/checkout 1"));
        assert!(rx.try_iter().all(|r| r["method"] == "@effect/rpc/Interrupt"
            || matches!(
                r["params"]["id"].as_str(),
                Some("threads.providers" | "projects.list" | "bots.all")
            )));
    }

    #[test]
    fn live_header_shows_refusals_and_never_replays_an_interrupted_write() {
        let (mut rt, rx) = live_header();
        header_action(&mut rt, "options-settle");
        menu_check(&rx, "t");
        let request = rx.try_recv().unwrap();
        sidebar_change(
            &mut rt,
            json!({"kind":"row.updated","row":{"threadId":"other","projectId":"p","title":"Other","section":"active","orderKey":"b","updatedAt":"2026-12-15T10:10:00Z"}}),
        );
        rt.click("other");
        rt.frame(0.3);
        receive(
            &mut rt,
            Data::from_json(&json!({"id":request["id"],"error":{"message":"A message is queued"}})),
        );
        assert!(!shows(&rt, "A message is queued"));
        assert!(element(&rt, "thread-options").focusable);
        rt.click("t");
        rt.frame(0.3);
        assert_eq!(
            rx.try_recv().unwrap()["params"]["input"]["threadId"],
            "other"
        );
        checkout_read(&rx, "/repo");
        assert_eq!(rx.try_recv().unwrap()["method"], "@effect/rpc/Interrupt");
        checkout_read(&rx, "/repo");
        assert_local_feedback(&rt, "header-t", "A message is queued");
        assert_eq!(
            element(&rt, "thread-options").label.as_deref(),
            Some("Thread options")
        );
        assert!(rt.find("active").is_some());
        header_action(&mut rt, "options-pin");
        menu_check(&rx, "t");
        let pin = rx.try_recv().unwrap();
        assert!(!shows(&rt, "A message is queued"));
        assert!(!element(&rt, "thread-options").focusable);
        offline(&mut rt);
        assert!(!element(&rt, "thread-options").focusable);
        let stream = connect(&mut rt, &rx);
        deliver(
            &mut rt,
            &stream,
            json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
        );
        reply(&mut rt, &pin, json!({}));
        assert!(shows(
            &rt,
            "Connection lost. Check the thread before trying again."
        ));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn header_menus_open_above_the_thread_and_close_on_escape_or_outside() {
        let mut rt = desktop_runtime();
        rt.click("thread-001");
        rt.frame(0.5);
        rt.click("thread-options");
        rt.frame(0.3);
        assert!(rt.find("options-delete").is_some());
        let menu = rt.presented("thread-options-menu").unwrap().0;
        let elements = rt.elements();
        let at = elements
            .iter()
            .position(|e| e.key.as_deref() == Some("thread-options-menu"))
            .unwrap();
        let covered = elements.iter().enumerate().any(|(i, e)| {
            let [x, y, w, h] = e.visible;
            let overlaps = x < menu[0] + menu[2]
                && menu[0] < x + w
                && y < menu[1] + menu[3]
                && menu[1] < y + h;
            overlaps
                && e.text.is_some()
                && !e.path.starts_with(&elements[at].path)
                && (e.raised || i > at)
                && !elements[at].raised
        });
        assert!(!covered, "something paints over the menu");
        assert_eq!(
            focused(&rt).as_deref(),
            Some("options-pin"),
            "the first action takes focus"
        );
        let settle = rt
            .elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some("options-settle"));
        assert!(
            settle.is_some_and(|e| !e.focusable),
            "a thread that waits on you can't be settled"
        );
        press(&mut rt, rune::Key::Down);
        assert_eq!(
            focused(&rt).as_deref(),
            Some("options-unread"),
            "Down walks the menu"
        );
        let (x, y) = rt.find("options-pin").unwrap();
        let topmost = rt
            .element_at_with(x, y, rune::Pick::default().interactive(true))
            .and_then(|e| e.key().map(str::to_owned));
        assert_eq!(topmost.as_deref(), Some("options-pin"));
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        assert!(rt.find("options-delete").is_none());

        rt.click("thread-details");
        rt.frame(0.3);
        assert!(rt.find("thread-details-menu").is_some());
        let before = rt.find("selection-thread-001");
        rt.pointer_down(700., 600.);
        rt.pointer_up(700., 600.);
        rt.frame(0.3);
        assert!(rt.find("thread-details-menu").is_none());
        assert_eq!(rt.find("selection-thread-001"), before);

        rt.click("thread-003");
        rt.frame(0.5);
        assert!(rt.find("pinned").is_none());
        rt.click("thread-options");
        rt.frame(0.3);
        rt.click("options-pin");
        rt.frame(0.5);
        assert!(rt.find("options-pin").is_none(), "the menu closes");
        assert!(rt.find("pinned").is_some(), "the thread moves to Pinned");
        let rename = |rt: &mut Runtime<Window>, text: &str, key: rune::Key| {
            rt.click("thread-options");
            rt.frame(0.3);
            rt.click("options-rename");
            rt.frame(0.3);
            let field = rt
                .elements()
                .into_iter()
                .find(|e| e.focused)
                .and_then(|e| e.text);
            let all = rune::KeyEvent {
                key: rune::Key::Command('a'),
                mods: rune::Mods {
                    cmd: true,
                    ..Default::default()
                },
            };
            rt.key(all.clone());
            rt.key_up(all);
            for c in text.chars() {
                press(rt, rune::Key::Text(c.into()));
            }
            press(rt, key);
            rt.frame(0.5);
            field
        };
        let opened = rename(&mut rt, "Abandoned", rune::Key::Escape);
        assert_eq!(
            opened.as_deref(),
            Some("Review the Effect 4 upgrade"),
            "starts at the title"
        );
        let reopened = rename(&mut rt, "Ship it", rune::Key::Enter);
        assert_eq!(
            reopened.as_deref(),
            Some("Review the Effect 4 upgrade"),
            "a cancelled rename leaves nothing behind"
        );
        let titles = rt
            .elements()
            .into_iter()
            .filter(|e| e.text.as_deref() == Some("Ship it") && !e.exiting)
            .count();
        assert_eq!(
            titles, 2,
            "the header and the sidebar row take the new title"
        );
        rt.click("thread-options");
        rt.frame(0.3);
        rt.click("options-rename");
        rt.frame(0.3);
        assert!(rt.find("rename-thread-003").is_some());
        rt.click("thread-002");
        rt.frame(0.5);
        rt.click("thread-003");
        rt.frame(0.5);
        assert!(
            rt.find("rename-thread-003").is_none(),
            "leaving a thread ends its rename"
        );
    }

    #[test]
    fn the_thread_menu_copies_moves_snoozes_and_deletes() {
        let mut rt = desktop_runtime();
        rt.click("thread-003");
        rt.frame(0.5);
        let open = |rt: &mut Runtime<Window>, item: &str| {
            rt.click("thread-options");
            rt.frame(0.3);
            rt.click(item);
            rt.frame(0.3);
        };
        let showing = |rt: &Runtime<Window>, key: &str| {
            rt.elements()
                .iter()
                .any(|e| e.key.as_deref() == Some(key) && !e.exiting)
        };
        let hover = |rt: &mut Runtime<Window>, key: &str| {
            let (x, y) = rt.find(key).unwrap();
            rt.pointer_move(x, y);
            rt.frame(0.);
            (x, y)
        };
        rt.click("thread-options");
        rt.frame(0.3);
        press(&mut rt, rune::Key::Down);
        press(&mut rt, rune::Key::Down);
        assert_eq!(focused(&rt).as_deref(), Some("options-snooze"));
        hover(&mut rt, "options-auto-settle");
        press(&mut rt, rune::Key::Right);
        rt.frame(0.3);
        assert_eq!(
            focused(&rt).as_deref(),
            Some("snooze-1h"),
            "Right opens and enters it"
        );
        press(&mut rt, rune::Key::Left);
        rt.frame(0.3);
        assert!(!showing(&rt, "options-snooze-menu"), "Left closes it");
        assert_eq!(
            focused(&rt).as_deref(),
            Some("options-snooze"),
            "and returns to its item"
        );
        press(&mut rt, rune::Key::Right);
        rt.frame(0.3);
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        assert!(
            !showing(&rt, "options-snooze-menu"),
            "Escape closes the submenu"
        );
        assert!(showing(&rt, "thread-options-menu"), "and only the submenu");
        assert_eq!(focused(&rt).as_deref(), Some("options-snooze"));
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        assert!(!showing(&rt, "thread-options-menu"));

        rt.click("thread-options");
        rt.frame(0.3);
        hover(&mut rt, "options-auto-settle");
        rt.frame(0.05);
        assert!(
            !showing(&rt, "options-auto-settle-menu"),
            "a pass opens nothing"
        );
        rt.frame(0.1);
        assert!(showing(&rt, "options-auto-settle-menu"), "a rest opens it");
        let (x, y) = hover(&mut rt, "options-snooze");
        rt.frame(0.05);
        assert!(showing(&rt, "options-auto-settle-menu"));
        rt.frame(0.1);
        assert!(
            showing(&rt, "options-snooze-menu"),
            "resting on another item switches"
        );
        assert!(!showing(&rt, "options-auto-settle-menu"));
        rt.click("options-snooze");
        rt.frame(0.3);
        assert!(
            showing(&rt, "options-snooze-menu"),
            "clicking after hover must leave the snooze times available"
        );
        let (to_x, to_y) = rt.find("snooze-monday-09:00").unwrap();
        for step in 1..=24 {
            let t = step as f32 / 24.;
            rt.pointer_move(x + (to_x - x) * t, y + (to_y - y) * t);
            rt.frame(0.05);
            assert!(
                showing(&rt, "options-snooze-menu"),
                "heading for the submenu keeps it"
            );
        }
        rt.frame(0.3);
        assert!(showing(&rt, "options-snooze-menu"));
        hover(&mut rt, "options-pin");
        rt.frame(0.2);
        assert!(
            !showing(&rt, "options-snooze-menu"),
            "resting on a plain item closes it"
        );
        assert!(showing(&rt, "thread-options-menu"));
        hover(&mut rt, "options-copy");
        rt.frame(0.2);
        assert!(showing(&rt, "options-copy-menu"));
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        assert!(!showing(&rt, "options-copy-menu"));
        assert_eq!(focused(&rt).as_deref(), Some("options-copy"));
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);

        open(&mut rt, "options-copy");
        rt.click("options-snooze");
        rt.frame(0.3);
        assert!(
            rt.find("snooze-tomorrow-09:00").is_some(),
            "one press moves to another submenu"
        );
        rt.click("options-copy");
        rt.frame(0.3);
        rt.click("copy-thread-id");
        rt.frame(0.3);
        let copied = rt
            .take_copy_request()
            .map(|w| w.content().text().to_owned());
        assert_eq!(copied.as_deref(), Some("thread-003"));
        assert!(rt.find("options-copy").is_none(), "copying closes the menu");

        let shows = |rt: &Runtime<Window>, text: &str| {
            rt.elements()
                .iter()
                .any(|e| e.text.as_deref() == Some(text) && !e.exiting)
        };
        assert!(!shows(&rt, "vorea"));
        open(&mut rt, "options-move");
        rt.click("move-project-vorea");
        rt.frame(0.5);
        assert!(shows(&rt, "vorea"), "the header names the new project");

        open(&mut rt, "options-handoff");
        rt.click("handoff-move");
        rt.frame(0.5);
        assert!(rt.find("moved").is_some(), "the composer points to bot-box");
        assert!(rt.find("composer-body").is_none());

        open(&mut rt, "options-snooze");
        rt.click("snooze-tomorrow-09:00");
        rt.frame(0.5);
        assert!(
            rt.find("thread-003").unwrap().1 > rt.find("snoozed").unwrap().1,
            "the row moves under Snoozed"
        );
        assert!(rt.find("thread-008").is_none(), "Snoozed stays collapsed");
        open(&mut rt, "options-wake");
        assert!(
            rt.find("thread-003").unwrap().1 < rt.find("snoozed").unwrap().1,
            "waking brings it back"
        );

        open(&mut rt, "options-delete");
        rt.click("delete-cancel");
        rt.frame(0.3);
        assert!(rt.find("delete-confirm").is_none());
        assert!(rt.find("thread-003").is_some(), "Cancel keeps the thread");
        open(&mut rt, "options-delete");
        rt.click("delete-confirmed");
        rt.frame(0.5);
        assert!(rt.find("thread-003").is_none(), "the row is gone");
        assert!(
            rt.find("header-thread-003").is_none(),
            "another thread opens"
        );
        assert!(
            rt.elements().iter().any(|e| e
                .key
                .as_deref()
                .is_some_and(|k| k.starts_with("header-thread-"))),
            "a neighbouring thread opens"
        );
    }

    #[test]
    fn a_new_thread_starts_in_the_project_chosen_and_opens() {
        let mut rt = desktop_runtime();
        rt.click("thread-003");
        rt.frame(0.5);
        rt.click("new-thread");
        rt.frame(0.5);
        rt.click("draft-workspace");
        rt.frame(0.3);
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        let focused = rt
            .elements()
            .into_iter()
            .find(|e| e.focused)
            .and_then(|e| e.key);
        assert_eq!(
            focused.as_deref(),
            Some("composer-draft"),
            "Escape returns to the field"
        );
        rt.click("draft-project");
        rt.frame(0.3);
        rt.click("draft-project-project-vorea");
        rt.frame(0.3);
        assert_eq!(
            element(&rt, "header-project").text.as_deref(),
            Some("vorea")
        );
        assert!(rt.find("thread-options").is_none());
        rt.paste("Plan the sync engine");
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.5);
        assert!(
            rt.find("thread-new-1").is_some(),
            "its row is in the sidebar"
        );
        assert!(rt.find("header-thread-new-1").is_some(), "and it opens");
        let shows = |text: &str| {
            rt.elements()
                .iter()
                .any(|e| e.text.as_deref() == Some(text) && !e.exiting)
        };
        assert!(shows("vorea"));
        assert!(shows("Plan the sync engine"));
    }

    #[test]
    fn requests_answer_to_return_and_escape() {
        let mut rt = desktop_runtime();
        rt.click("thread-001");
        rt.frame(0.5);
        rt.click("request-request-001-012");
        for key in [rune::Key::Enter, rune::Key::Escape] {
            rt.repeat_key(rune::KeyEvent {
                key,
                mods: rune::Mods::default(),
            });
            rt.frame(0.3);
        }
        assert!(
            rt.find("decide-accept").is_some(),
            "a held key answers nothing"
        );
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.3);
        assert!(rt.find("decide-accept").is_none(), "Return allowed");
        assert!(
            rt.elements()
                .into_iter()
                .any(|e| e.text.as_deref() == Some("Ran") && !e.exiting)
        );
        rt.click("thread-002");
        rt.frame(0.5);
        rt.click("request-request-002-016");
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        assert!(rt.find("answer").is_none(), "Escape skipped");
        assert!(
            rt.elements()
                .into_iter()
                .any(|e| e.text.as_deref() == Some("Skipped") && !e.exiting)
        );
    }

    #[test]
    fn the_model_and_access_pickers_change_what_the_composer_sends_with() {
        let mut rt = desktop_runtime();
        rt.click("thread-003");
        rt.frame(0.5);
        let shows = |rt: &Runtime<Window>, text: &str| {
            rt.elements()
                .into_iter()
                .any(|e| e.text.as_deref() == Some(text) && !e.exiting)
        };
        rt.click("model");
        rt.frame(0.3);
        let elements = rt.elements();
        let control = |key: &str| {
            elements
                .iter()
                .find(|e| e.key.as_deref() == Some(key))
                .unwrap()
        };
        let effort = control("effort");
        let speed = control("speed");
        assert_eq!(effort.rect[1], speed.rect[1]);
        for outer in [effort, speed] {
            assert_eq!((outer.rect[3], outer.radius), (32., 8.));
        }
        let rail = control("model-rail");
        let tab = control("rail-presets");
        assert_eq!((rail.rect[2], tab.rect[2], tab.rect[3]), (32., 26., 26.));
        assert_eq!(
            focused(&rt).as_deref(),
            Some("model-search-0"),
            "search takes focus"
        );
        rt.click("effort");
        rt.frame(0.3);
        assert_eq!(focused(&rt).as_deref(), Some("effort-high"));
        assert!(rt.find("effort-ultrathink").is_none());
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        assert_eq!(focused(&rt).as_deref(), Some("effort"));
        assert!(rt.find("effort-menu").is_none());
        press(&mut rt, rune::Key::Right);
        assert_eq!(focused(&rt).as_deref(), Some("speed"));
        press(&mut rt, rune::Key::Down);
        rt.frame(0.3);
        assert_eq!(focused(&rt).as_deref(), Some("speed-menu-standard"));
        press(&mut rt, rune::Key::Tab);
        rt.frame(0.3);
        assert_eq!(focused(&rt).as_deref(), Some("speed"));
        rt.click("rail-codex");
        rt.frame(0.3);
        assert!(rt.find("model-gpt-6.1-sol").is_some());
        rt.click("model-search-0");
        rt.paste("astra");
        rt.frame(0.3);
        assert!(
            rt.find("model-gpt-6.1-sol").is_none(),
            "a pasted search filters"
        );
        rt.click("rail-claudeAgent");
        rt.frame(0.3);
        assert!(!shows(&rt, "astra"), "a tab clears the search");
        assert!(
            rt.find("model-claude-sonnet-5-5").is_some(),
            "and shows its own models"
        );
        rt.click("model-search-1");
        rt.paste("astra");
        rt.frame(0.3);
        press(&mut rt, rune::Key::Down);
        assert_eq!(
            focused(&rt).as_deref(),
            Some("preset-3"),
            "Down leaves search for the first result"
        );
        rt.click("model-gpt-6.3-astra");
        rt.frame(0.3);
        assert!(rt.find("model-menu").is_none());
        assert!(shows(&rt, "GPT-6.3 Astra"));
        let field = |rt: &Runtime<Window>| {
            rt.elements()
                .into_iter()
                .find(|e| e.focused)
                .and_then(|e| e.key)
        };
        assert_eq!(
            field(&rt).as_deref(),
            Some("composer-thread-003"),
            "a choice returns to the field"
        );
        rt.click("model");
        rt.frame(0.3);
        assert!(!shows(&rt, "astra"), "a closed picker forgets its search");
        assert!(
            rt.find("model-claude-sonnet-5-5").is_some(),
            "and its filter"
        );
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        assert_eq!(
            field(&rt).as_deref(),
            Some("composer-thread-003"),
            "and so does Escape"
        );
        rt.click("access");
        rt.frame(0.3);
        rt.click("access-full-access");
        rt.frame(0.3);
        assert!(rt.find("access-menu").is_none());
        assert_eq!(field(&rt).as_deref(), Some("composer-thread-003"));
        let access = rt
            .elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some("access"))
            .and_then(|e| e.label);
        assert_eq!(access.as_deref(), Some("Access: Full access"));
    }

    #[test]
    fn presets_follow_their_shortcuts_through_a_reorder_and_carry_their_mode() {
        let mut rt = desktop_runtime();
        rt.click("thread-003");
        rt.frame(0.5);
        let model = |rt: &Runtime<Window>| {
            rt.elements()
                .into_iter()
                .find(|e| e.key.as_deref() == Some("model") && !e.exiting)
                .and_then(|e| e.label)
                .unwrap_or_default()
        };
        let picker = |rt: &mut Runtime<Window>| {
            chord(
                rt,
                'm',
                rune::Mods {
                    shift: true,
                    ..Default::default()
                },
            )
        };
        let chord = |rt: &mut Runtime<Window>, c: char| {
            let open = rt.find("model-menu").is_some();
            if !open {
                picker(rt);
            }
            chord(rt, c, rune::Mods::default());
            if !open && rt.find("model-menu").is_some() {
                picker(rt);
            }
        };
        chord(&mut rt, '2');
        assert_eq!(model(&rt), "Model: Fable 5.2, Max · Ultracode");
        assert_model_face(&rt, "Fable 5.2", "Max", Some("ultracode"));
        rt.click("model");
        rt.frame(0.3);
        rt.click("presets-edit");
        rt.frame(0.3);
        let (x, y) = rt.find("preset-1-grip").unwrap();
        rt.pointer_down(x, y);
        for step in 1..=8 {
            rt.pointer_move(x, y + step as f32 * 10.);
            rt.frame(0.016);
        }
        rt.pointer_up(x, y + 80.);
        rt.frame(0.3);
        let (x, y) = rt.find("preset-3-grip").unwrap();
        rt.pointer_down(x, y);
        for step in 1..=12 {
            rt.pointer_move(x, y - step as f32 * 10.);
            rt.frame(0.016);
        }
        press(&mut rt, rune::Key::Escape);
        rt.pointer_up(x, y - 120.);
        rt.frame(0.3);
        rt.click("presets-back");
        rt.frame(0.3);
        chord(&mut rt, '2');
        assert_eq!(
            model(&rt),
            "Model: GPT-6.3 Astra, High · Fast",
            "a cancelled drag puts it back"
        );
        chord(&mut rt, '1');
        assert_eq!(
            model(&rt),
            "Model: Fable 5.2, Max · Ultracode",
            "the dragged preset moved down"
        );
        chord(&mut rt, '3');
        assert_eq!(
            model(&rt),
            "Model: Opus 5.5, High · Standard",
            "and keeps its own options"
        );
        assert!(
            rt.find("model-menu").is_some(),
            "Done goes back to the picker"
        );
        rt.click("speed");
        rt.frame(0.3);
        rt.click("speed-menu-fast");
        rt.frame(0.3);
        assert_eq!(model(&rt), "Model: Opus 5.5, High · Fast");
        assert!(rt.find("speed-menu").is_none());
        rt.click("presets-edit");
        rt.frame(0.3);
        assert!(rt.find("presets-undo").is_none());
        assert!(rt.find("preset-6-model").is_none());
        rt.click("presets-add");
        rt.frame(0.3);
        assert!(rt.find("preset-6-model").is_some());
        rt.click("preset-2-delete");
        rt.frame(0.3);
        assert!(rt.find("preset-2-model").is_none());
        rt.click("presets-reset");
        rt.frame(0.3);
        rt.click("presets-back");
        rt.frame(0.3);
        chord(&mut rt, '1');
        assert_eq!(
            model(&rt),
            "Model: Opus 5.5, High · Standard",
            "reset restores the default order"
        );

        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        if rt.find("bot-chief").is_none() {
            rt.click("bots");
            rt.frame(0.5);
        }
        rt.click("bot-chief");
        rt.frame(0.5);
        chord(&mut rt, '2');
        rt.click("thread-003");
        rt.frame(0.5);
        assert_eq!(
            model(&rt),
            "Model: Opus 5.5, High · Standard",
            "a hidden thread ignores shortcuts"
        );
    }

    #[test]
    fn a_thread_keeps_its_reading_position_across_visits() {
        let mut spec = spec();
        spec.size = (820., 640.);
        let mut rt = runtime_with_spec(init(), spec);
        rt.click("thread-003");
        rt.frame(0.5);
        rt.click("fold-run-003-1");
        rt.frame(1.);
        let rows = |rt: &Runtime<Window>| {
            rt.elements()
                .into_iter()
                .filter(|e| e.key.as_deref().is_some_and(|k| k.starts_with("row-")) && !e.exiting)
                .map(|e| (e.key.unwrap(), e.rect[1].round()))
                .collect::<Vec<_>>()
        };
        let before = rows(&rt);
        rt.wheel(560., 300., -220.);
        for _ in 0..30 {
            rt.frame(0.016);
        }
        rt.frame(1.);
        let read = rows(&rt);
        assert_ne!(before, read, "the wheel scrolls the transcript");
        rt.click("thread-002");
        rt.frame(0.5);
        rt.click("thread-003");
        rt.frame(0.5);
        assert_eq!(rows(&rt), read, "coming back keeps the place");
    }

    fn rect(rt: &Runtime<Window>, key: &str) -> [f32; 4] {
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
            .unwrap_or_else(|| panic!("Missing {key}"))
            .rect
    }

    #[test]
    fn the_panel_resizes_and_keeps_its_tabs_with_their_thread() {
        let mut rt = desktop_runtime();
        rt.click("thread-003");
        let toggle = rt.find("right-panel").unwrap();
        rt.click("right-panel");
        rt.frame(0.08);
        assert_eq!(rt.find("right-panel"), Some(toggle));
        rt.frame(0.4);
        assert_eq!(rect(&rt, "panel")[2..], [520., 884.]);
        assert_eq!(rect(&rt, "panel-header")[3], 48.);
        assert_eq!(rect(&rt, "panel-tabs")[3], 32.);
        let [x, y, w, h] = rect(&rt, "surface-terminal");
        assert_eq!([w, h], [314., 26.]);
        assert_eq!(rect(&rt, "surface-folder"), [x, y + 28., w, h]);
        assert_eq!(rect(&rt, "surface-diff"), [x, y + 56., w, h]);
        press(&mut rt, rune::Key::Enter);
        assert!(
            rt.find("surface-diff").is_some(),
            "no surface is preselected"
        );
        press(&mut rt, rune::Key::Text("r".into()));
        rt.frame(0.3);
        assert!(rt.find("diff-scope").is_some());
        let (x, y) = rt.find("panel-resize").unwrap();
        let gap = |rt: &Runtime<Window>| {
            let [left, _, width, _] = rect(rt, "page");
            rect(rt, "panel")[0] - left - width
        };
        assert_eq!(gap(&rt), 8.);
        let pixels = |rt: &mut Runtime<Window>| {
            rt.capture_subtree_pixels("panel-resize")
                .unwrap()
                .to_rgba()
                .unwrap()
                .2
        };
        let idle = pixels(&mut rt);
        rt.pointer_move(x, y);
        rt.frame(0.3);
        assert!(pixels(&mut rt) == idle, "hover painted the panel gap");
        assert_eq!(rt.cursor(), rune::Cursor::ResizeColumn);
        rt.pointer_down(x, y);
        for i in 1..=5 {
            rt.pointer_move(x - i as f32 * 16., y);
            rt.frame(0.016);
        }
        rt.pointer_up(x - 80., y);
        rt.frame(0.3);
        assert_eq!(rect(&rt, "panel")[2], 600.);
        assert_eq!(gap(&rt), 8.);
        rt.click("panel-new");
        rt.frame(0.3);
        assert!(rt.find("surface-menu").is_some() && rt.find("diff-scope").is_some());
        press(&mut rt, rune::Key::Escape);
        rt.frame(0.3);
        assert!(rt.find("surface-menu").is_none());
        rt.click("panel-new");
        rt.frame(0.3);
        press(&mut rt, rune::Key::Text("f".into()));
        rt.frame(0.3);
        assert!(rt.find("surface-menu").is_none() && rt.find("files-view").is_some());
        rt.click("thread-001");
        rt.frame(0.3);
        assert!(rt.find("panel").is_none());
        rt.click("thread-003");
        rt.frame(0.3);
        rt.click("panel-tab-diff");
        rt.frame(0.3);
        assert!(rt.find("diff-scope").is_some());
        rt.click("panel-expand");
        rt.frame(1.0);
        assert_eq!(rect(&rt, "panel")[2], 1424.);
        rt.click("panel-expand");
        rt.frame(1.0);
        rt.set_viewport((820., 480.), 1.);
        rt.frame(0.016);
        rt.frame(1.0);
        let [left, _, width, _] = rect(&rt, "page");
        let panel = rect(&rt, "panel");
        assert!(width >= 400.);
        assert!(left + width <= panel[0]);
        assert_eq!(panel[0] + panel[2], 812.);
        rt.click("panel-close-diff");
        rt.frame(0.3);
        rt.click("panel-close-files");
        rt.frame(0.4);
        assert!(rt.find("panel").is_none());
    }

    #[test]
    fn file_tabs_leave_room_to_close_and_open_another_surface() {
        let mut rt = desktop_runtime();
        rt.click("thread-003");
        rt.click("right-panel");
        rt.frame(0.45);
        press(&mut rt, rune::Key::Text("f".into()));
        rt.frame(0.3);
        rt.paste("ftrel");
        rt.frame(0.1);
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.3);
        assert!(rt.find("code-view").is_some());
        rt.set_viewport((820., 640.), 1.);
        rt.frame(0.016);
        rt.frame(0.5);
        let [left, _, width, _] = rect(&rt, "panel-close-code-website/scripts/fetch-releases.ts");
        assert!(
            left + width <= rect(&rt, "panel-new")[0],
            "Close overlaps new tab"
        );
        rt.click("code-reveal");
        rt.frame(0.4);
        rt.click("entry-README.md");
        rt.frame(0.4);
        assert!(rt.find("markdown-preview").is_some());
        let plus = rect(&rt, "panel-new");
        let [x, y, w, h] = rect(&rt, "panel-tabs");
        let visible = rect(&rt, "tab-code-README.md");
        assert!(visible[0] >= x && visible[0] + visible[2] <= plus[0]);
        let hidden = rect(&rt, "tab-files");
        assert!(hidden[0] < x, "Tabs should scroll instead of shrinking");
        rt.wheel_xy(x + w * 0.5, y + h * 0.5, 600., 0.);
        rt.frame(0.5);
        assert_eq!(rect(&rt, "panel-new").map(f32::round), plus.map(f32::round));
        assert!(rect(&rt, "tab-files")[0] >= x);
        rt.click("panel-tab-files");
        rt.frame(0.3);
        assert!(rt.find("files-view").is_some());
        rt.click("panel-new");
        rt.frame(0.3);
        rt.click("surface-terminal");
        rt.frame(0.3);
        let opened = rect(&rt, "tab-terminal-1");
        assert!(
            opened[0] >= x && opened[0] + opened[2] <= rect(&rt, "panel-new")[0],
            "The tabs must scroll to the one that opens"
        );
    }

    #[test]
    fn copy_shortcuts_follow_the_visible_issue_or_pr_and_release_on_close() {
        let mut rt = desktop_runtime();
        let clipboard = rune::clipboard::memory();
        rt.use_clipboard(&clipboard);
        let chord = |rt: &mut Runtime<Window>, c, shift| {
            chord(
                rt,
                c,
                rune::Mods {
                    shift,
                    ..Default::default()
                },
            )
        };
        let copied = || clipboard.content().map(|content| content.text().to_owned());
        rt.click("thread-003");
        rt.click("right-panel");
        rt.frame(0.45);
        rt.click("surface-pull-request");
        rt.frame(0.3);
        rt.click("pr-actions");
        rt.frame(0.3);
        rt.click("pr-copy-number");
        rt.frame(0.3);
        assert_eq!(copied().as_deref(), Some("218"));
        chord(&mut rt, 'c', false);
        assert_eq!(copied().as_deref(), Some("218"));
        chord(&mut rt, 'c', true);
        assert_eq!(
            copied().as_deref(),
            Some("https://github.com/donnes/monodrive/pull/218")
        );
        rt.click("panel-new");
        rt.frame(0.3);
        rt.click("surface-link");
        rt.frame(0.3);
        rt.click("linked-issue-MON-42");
        rt.frame(0.3);
        rt.click("issue-actions");
        rt.frame(0.3);
        rt.click("issue-copy-link");
        rt.frame(0.3);
        assert_eq!(
            copied().as_deref(),
            Some("https://linear.app/monodrive/issue/MON-42")
        );
        chord(&mut rt, 'k', true);
        assert_eq!(copied().as_deref(), Some("MON-42"));
        rt.click("issue-back");
        rt.frame(0.3);
        chord(&mut rt, 'c', true);
        assert_eq!(copied().as_deref(), Some("MON-42"));
        rt.click("linked-issue-208");
        rt.frame(0.3);
        chord(&mut rt, 'k', true);
        assert_eq!(copied().as_deref(), Some("208"));
        rt.click("issue-back");
        rt.frame(0.3);
        rt.click("linked-pr-212");
        rt.frame(0.3);
        chord(&mut rt, 'k', true);
        assert_eq!(copied().as_deref(), Some("212"));
        rt.click("right-panel");
        rt.frame(0.5);
        chord(&mut rt, 'c', true);
        assert_eq!(copied().as_deref(), Some("212"));
    }

    fn narrow_panel(rt: &mut Runtime<Window>) {
        let (x, y) = rt.find("panel-resize").unwrap();
        rt.pointer_down(x, y);
        for i in 1..=6 {
            rt.pointer_move(x + i as f32 * 32., y);
            rt.frame(0.016);
        }
        rt.pointer_up(x + 192., y);
        rt.frame(0.4);
        assert_eq!(rect(rt, "panel")[2], 340.);
    }

    #[test]
    fn a_narrow_panel_shows_the_target_branch_before_confirming_a_merge() {
        let mut rt = desktop_runtime();
        rt.click("thread-001");
        rt.click("right-panel");
        rt.frame(0.5);
        rt.click("surface-pull-request");
        rt.frame(0.3);
        narrow_panel(&mut rt);
        rt.click("merge");
        rt.frame(0.3);
        let question = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.text.as_deref().is_some_and(|s| s.ends_with("into main.")))
            .expect("the confirmation names the target branch");
        assert!(!question.text_cut, "the target branch is hidden");
        rt.click("merge-cancel");
        rt.frame(0.3);
        assert!(rt.find("merge-confirm").is_none());
    }

    #[test]
    fn build_stays_reachable_beside_an_attached_issue_in_a_narrow_panel() {
        let mut rt = desktop_runtime();
        rt.click("thread-003");
        rt.click("right-panel");
        rt.frame(0.5);
        rt.click("surface-link");
        rt.frame(0.3);
        rt.click("linked-issue-MON-42");
        rt.frame(0.3);
        narrow_panel(&mut rt);
        let [left, _, width, _] = rect(&rt, "panel");
        let [build, _, w, _] = rect(&rt, "issue-build-MON-42");
        let [more, _, size, _] = rect(&rt, "issue-actions");
        assert!(build + w <= more && more + size <= left + width);
        rt.click("issue-actions");
        rt.frame(0.3);
        let [x, _, w, _] = rect(&rt, "issue-menu");
        assert!(x >= left && x + w <= left + width);
        rt.click("issue-ask");
        rt.frame(0.3);
        rt.click("issue-build-MON-42");
        rt.frame(0.3);
        assert_eq!(focused(&rt).as_deref(), Some("build-in-project-monodrive"));
        press(&mut rt, rune::Key::Enter);
        rt.frame(0.5);
        assert!(rt.find("header-thread-new-1").is_some());
        assert!(rt.find("linked-issue-MON-42").is_some());
        assert!(rt.find("review-comment-0").is_none());
        assert!(
            rt.elements().iter().any(|e| {
                e.key.as_deref() == Some("composer-thread-new-1")
                    && e.text
                        .as_deref()
                        .is_some_and(|text| text.contains("MON-42"))
            }),
            "Build should leave the first message editable"
        );
        rt.click("thread-003");
        rt.frame(0.4);
        assert!(rt.find("review-comment-0").is_some());
    }

    #[test]
    fn every_key_on_screen_names_one_element() {
        let mut rt = desktop_runtime();
        for thread in ["thread-001", "thread-002", "thread-003", "thread-007"] {
            rt.click(thread);
            rt.frame(0.5);
            for menu in ["", "model", "access", "thread-options", "thread-details"] {
                if !menu.is_empty() {
                    if rt.find(menu).is_none() {
                        continue;
                    }
                    rt.click(menu);
                    rt.frame(0.3);
                }
                let mut seen = std::collections::HashMap::new();
                for e in rt.elements().into_iter().filter(|e| !e.exiting) {
                    if let Some(key) = e.key.filter(|k| k != "contents" && k != "edge")
                        && let Some(other) = seen.insert(key.clone(), e.path.clone())
                    {
                        panic!("{thread} {menu}: {key} names {other} and {}", e.path);
                    }
                }
                if !menu.is_empty() {
                    press(&mut rt, rune::Key::Escape);
                    rt.frame(0.3);
                }
            }
        }
    }

    fn assert_no_devtools_loading_text(rt: &Runtime<Window>, context: &str) {
        assert!(
            !rt.elements().iter().any(|e| {
                !e.exiting
                    && e.text.as_deref().is_some_and(|t| {
                        t.ends_with('…')
                            || t.contains("Loading")
                            || t.contains("Searching")
                            || t.contains("Refreshing")
                            || t == "Connecting"
                            || t == "Reconnecting"
                    })
            }),
            "loading text visible in {context}"
        );
    }

    fn row_texts(rt: &Runtime<Window>, key: &str) -> Vec<String> {
        let target = element(rt, key);
        let prefix = format!("{}/", target.path);
        let mut texts: Vec<String> = rt
            .elements()
            .into_iter()
            .filter(|e| !e.exiting && (e.path == target.path || e.path.starts_with(&prefix)))
            .filter_map(|e| e.text)
            .collect();
        texts.sort();
        texts
    }

    #[test]
    fn developer_tools_perf_metrics_and_hud_toggle() {
        let (mut rt, rx) = test_kernel_runtime();
        connect(&mut rt, &rx);
        assert!(
            rx.try_recv().is_err(),
            "startup must not fire extra DevTools RPCs"
        );
        assert!(rt.find("perf-hud").is_none());

        rt.click("developer");
        rt.frame(0.05);
        assert!(rt.find("developer-menu").is_some());
        assert_eq!(
            element(&rt, "kernel-status").label.as_deref(),
            Some("Connected")
        );
        assert!(
            rx.try_recv().is_err(),
            "opening default Perf tab must not fire RPCs"
        );
        assert_no_devtools_loading_text(&rt, "devtools perf tab");

        assert!(element(&rt, "dev-metric-fps").text.is_some());
        assert!(
            element(&rt, "dev-metric-frame-ms")
                .text
                .as_deref()
                .is_some_and(|t| t.ends_with(" ms"))
        );
        assert!(
            element(&rt, "dev-metric-p95-ms")
                .text
                .as_deref()
                .is_some_and(|t| t.contains(" / ") && t.ends_with(" ms"))
        );
        assert!(
            row_texts(&rt, "dev-metric-frames")
                .iter()
                .any(|t| t.contains("total") && t.contains("skipped"))
        );
        assert!(
            row_texts(&rt, "dev-metric-shell-vm")
                .iter()
                .any(|t| t.contains("draws") && t.contains("slots"))
        );
        assert!(
            row_texts(&rt, "dev-metric-thread-vm")
                .iter()
                .any(|t| t.contains("draws") && t.contains("slots"))
        );
        assert!(
            row_texts(&rt, "dev-metric-viewport")
                .iter()
                .any(|t| t.contains("1440×900") && t.contains("1.0x"))
        );

        rt.click("dev-perf-hud");
        rt.frame(0.05);
        assert!(rt.find("perf-hud").is_some());
        assert!(
            element(&rt, "perf-hud-fps")
                .text
                .as_deref()
                .is_some_and(|t| t.ends_with(" fps"))
        );
        assert!(
            element(&rt, "perf-hud-frame")
                .text
                .as_deref()
                .is_some_and(|t| t.ends_with("ms"))
        );

        press(&mut rt, rune::Key::Escape);
        rt.frame(0.05);
        assert!(rt.find("developer-menu").is_none());
        assert_eq!(focused(&rt).as_deref(), Some("developer"));
        assert!(
            rt.find("perf-hud").is_some(),
            "Perf HUD must remain visible after closing DevTools"
        );

        rt.click("perf-hud-close");
        rt.frame(0.05);
        assert!(rt.find("perf-hud").is_none());

        let mut demo = desktop_runtime();
        demo.click("developer");
        demo.frame(0.05);
        assert!(demo.find("developer-menu").is_some());
        assert!(demo.find("kernel-status").is_none());
        assert!(shows(&demo, "Fixture"));
        demo.click("dev-perf-hud");
        demo.frame(0.05);
        assert!(demo.find("perf-hud").is_some());
    }

    #[test]
    fn developer_tools_kernel_tab_loads_status_streams_and_rpc_log_lazily() {
        let (mut rt, rx) = test_kernel_runtime();
        connect(&mut rt, &rx);
        assert!(rx.try_recv().is_err());

        rt.click("developer");
        rt.frame(0.05);
        assert!(rx.try_recv().is_err());

        rt.click("dev-tab-kernel");
        rt.frame(0.05);
        assert_no_devtools_loading_text(&rt, "devtools kernel pending");

        let status_call = rx
            .try_recv()
            .expect("Kernel tab should lazily request kernel.status");
        assert!(
            status_call["id"]
                .as_str()
                .is_some_and(|id| id.starts_with("devtools:"))
        );
        assert_eq!(status_call["method"], "kernel.status");
        assert!(rx.try_recv().is_err());

        reply(
            &mut rt,
            &status_call,
            json!({
                "version": "0.9.1",
                "pid": 4242,
                "startedAt": 1_700_000_000_000_i64
            }),
        );
        assert_no_devtools_loading_text(&rt, "devtools kernel loaded");

        assert!(row_texts(&rt, "dev-kernel-pid").iter().any(|t| t == "4242"));
        assert!(
            row_texts(&rt, "dev-kernel-socket")
                .iter()
                .any(|t| t == "unused.sock")
        );
        assert!(
            row_texts(&rt, "dev-kernel-protocol")
                .iter()
                .any(|t| t.contains("v1") && t.contains("0.9.1"))
        );
        assert!(rt.find("dev-copy-socket").is_some());

        let streams = row_texts(&rt, "dev-kernel-streams");
        assert!(
            streams.iter().any(|t| t == "threads.sidebar"),
            "missing threads.sidebar in {streams:?}"
        );
        assert!(
            streams.iter().any(|t| t == "threads.thread"),
            "missing threads.thread in {streams:?}"
        );
        assert!(
            streams.iter().any(|t| t == "settings.changes"),
            "missing settings.changes in {streams:?}"
        );

        let rpcs = row_texts(&rt, "dev-kernel-rpcs");
        assert!(
            rpcs.iter().any(|t| t == "kernel.status"),
            "missing kernel.status in {rpcs:?}"
        );
        assert!(
            rpcs.iter().any(|t| t == "projects.list"),
            "missing projects.list in {rpcs:?}"
        );

        rt.click("dev-refresh");
        rt.frame(0.05);
        let retry = rx.try_recv().expect("Refresh should re-run kernel.status");
        assert_eq!(retry["method"], "kernel.status");
        receive(
            &mut rt,
            Data::from_json(&json!({
                "id": retry["id"],
                "error": {
                    "data": [{
                        "_tag": "Fail",
                        "error": { "_tag": "CredentialInvalid", "reason": "Kernel unreachable" }
                    }]
                }
            })),
        );
        assert!(rt.find("dev-kernel-status-error").is_some());
        assert!(shows(&rt, "Kernel unreachable"));
    }

    #[test]
    fn developer_tools_mcp_and_extensions_tab_loads_lazily_and_handles_errors() {
        let (mut rt, rx) = test_kernel_runtime();
        connect(&mut rt, &rx);
        assert!(rx.try_recv().is_err());

        rt.click("developer");
        rt.frame(0.05);
        assert!(rx.try_recv().is_err());

        rt.click("dev-tab-mcp");
        rt.frame(0.05);
        assert_no_devtools_loading_text(&rt, "devtools mcp pending");

        let first = rx.try_recv().expect("expected mcp-servers.list RPC");
        let second = rx.try_recv().expect("expected extensions.list RPC");
        assert!(rx.try_recv().is_err());
        assert_eq!(first["params"]["id"], "mcp-servers.list");
        assert_eq!(second["params"]["id"], "extensions.list");

        reply(
            &mut rt,
            &first,
            json!({
                "servers": [
                    {
                        "name": "github",
                        "command": "npx",
                        "args": ["-y", "@modelcontextprotocol/server-github"],
                        "env": {},
                        "headers": {},
                        "readOnlyTools": ["list_issues"],
                        "enabled": true,
                        "projects": {},
                        "running": 1
                    },
                    {
                        "name": "docs",
                        "args": [],
                        "env": {},
                        "url": "https://docs.example.test/mcp",
                        "headers": {},
                        "readOnlyTools": [],
                        "enabled": false,
                        "projects": {},
                        "running": 0
                    }
                ]
            }),
        );
        reply(
            &mut rt,
            &second,
            json!([
                {
                    "id": "threads",
                    "source": "builtin",
                    "path": "/ext/threads",
                    "state": "active",
                    "generation": 1,
                    "enabled": true,
                    "canDisable": false
                },
                {
                    "id": "broken-ext",
                    "source": "space",
                    "path": "/space/broken-ext",
                    "state": "failed",
                    "generation": 2,
                    "error": "SyntaxError in entry.ts",
                    "enabled": true,
                    "canDisable": false
                },
                {
                    "id": "custom",
                    "source": "space",
                    "path": "/space/custom",
                    "state": "disabled",
                    "generation": 1,
                    "enabled": false,
                    "canDisable": true
                }
            ]),
        );

        assert_no_devtools_loading_text(&rt, "devtools mcp loaded");
        assert!(rt.find("dev-mcp-github").is_some());
        assert!(rt.find("dev-mcp-docs").is_some());
        assert!(
            row_texts(&rt, "dev-mcp-github")
                .iter()
                .any(|t| t.contains("stdio") && t.contains("1 running"))
        );
        assert!(
            row_texts(&rt, "dev-mcp-docs")
                .iter()
                .any(|t| t.contains("http") && t.contains("disabled"))
        );
        assert_eq!(
            element(&rt, "dev-ext-summary").text.as_deref(),
            Some("1 active · 1 failed · 1 disabled")
        );
        assert!(shows(&rt, "SyntaxError in entry.ts"));

        rt.click("dev-mcp-probe");
        rt.frame(0.05);
        let probe = rx.try_recv().expect("expected mcp-servers.tools RPC");
        assert_eq!(probe["params"]["id"], "mcp-servers.tools");
        assert_eq!(probe["params"]["input"], json!({"threadId": "t"}));
        reply(
            &mut rt,
            &probe,
            json!({
                "servers": [
                    { "name": "github", "toolCount": 14, "tools": [] },
                    { "name": "docs", "toolCount": 0, "tools": [], "error": "Auth token expired" }
                ]
            }),
        );
        assert!(
            row_texts(&rt, "dev-mcp-github")
                .iter()
                .any(|t| t.contains("14 tools"))
        );
        assert!(shows(&rt, "Auth token expired"));

        rt.click("dev-ext-toggle-custom");
        rt.frame(0.05);
        let toggle = rx.try_recv().expect("expected extensions.setEnabled RPC");
        assert_eq!(toggle["params"]["id"], "extensions.setEnabled");
        assert_eq!(
            toggle["params"]["input"],
            json!({"id": "custom", "enabled": true})
        );
        reply(
            &mut rt,
            &toggle,
            json!({
                "id": "custom",
                "source": "space",
                "path": "/space/custom",
                "state": "active",
                "generation": 2,
                "enabled": true,
                "canDisable": true
            }),
        );
        let relist = rx
            .try_recv()
            .expect("expected extensions.list after toggle");
        assert_eq!(relist["params"]["id"], "extensions.list");
        reply(&mut rt, &relist, json!([]));

        rt.click("dev-refresh");
        rt.frame(0.05);
        let mcp_retry = rx.try_recv().unwrap();
        let ext_retry = rx.try_recv().unwrap();
        receive(
            &mut rt,
            Data::from_json(&json!({
                "id": mcp_retry["id"],
                "error": { "data": [{ "_tag": "Fail", "error": { "_tag": "CommandFailed", "reason": "MCP daemon offline" } }] }
            })),
        );
        receive(
            &mut rt,
            Data::from_json(&json!({
                "id": ext_retry["id"],
                "error": { "data": [{ "_tag": "Fail", "error": { "_tag": "CommandFailed", "reason": "Extensions unavailable" } }] }
            })),
        );
        assert!(rt.find("dev-mcp-error").is_some());
        assert!(rt.find("dev-ext-error").is_some());
        assert!(shows(&rt, "MCP daemon offline"));
        assert!(shows(&rt, "Extensions unavailable"));
    }

    #[test]
    fn developer_tools_state_tab_shows_workspace_state_and_copy_json() {
        let (mut rt, rx) = test_kernel_runtime();
        connect(&mut rt, &rx);
        assert!(rx.try_recv().is_err());

        rt.click("developer");
        rt.frame(0.05);
        rt.click("dev-tab-state");
        rt.frame(0.05);
        assert!(rx.try_recv().is_err(), "State tab must not fire RPCs");
        assert_no_devtools_loading_text(&rt, "devtools state tab");

        assert!(
            row_texts(&rt, "dev-state-mode")
                .iter()
                .any(|t| t == "thread")
        );
        assert!(row_texts(&rt, "dev-state-thread").iter().any(|t| t == "t"));
        assert!(
            row_texts(&rt, "dev-state-project")
                .iter()
                .any(|t| t == "Project")
        );
        assert!(
            row_texts(&rt, "dev-state-model")
                .iter()
                .any(|t| t == "scripted/scripted-model")
        );
        assert!(
            row_texts(&rt, "dev-state-counts")
                .iter()
                .any(|t| t.contains("1 total"))
        );
        assert!(rt.find("dev-copy-json").is_some());
        let menu_box = rect(&rt, "developer-menu");
        let copy_box = rect(&rt, "dev-copy-json");
        assert!(
            copy_box[1] + copy_box[3] <= menu_box[1] + menu_box[3] - 4.,
            "dev-copy-json ({copy_box:?}) must stay inside developer-menu ({menu_box:?})"
        );

        press(&mut rt, rune::Key::Escape);
        rt.frame(0.05);
        assert!(rt.find("developer-menu").is_none());
        assert_eq!(focused(&rt).as_deref(), Some("developer"));
    }
}
