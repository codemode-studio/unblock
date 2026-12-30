//! One tab's page in this window: where the kernel wants it, what the engine says of it, and what
//! the kernel waits to hear.

use browser_pane::{BrowserTab, DialogKind};
use rune::{RetainedRegion, time::Instant};
use rune_psychoscript::Press;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, VecDeque},
    time::Duration,
};

/// A page counts as loaded once it has rested this long after it was sent somewhere, since what
/// the engine said before it left can still arrive.
pub(super) const LEAVES: Duration = Duration::from_millis(80);
/// Console lines and errors kept for an agent that asks.
const LINES: usize = 50;

/// A tab by the machine its thread runs on (empty for this one), its thread and its id.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct Name {
    pub(super) machine: String,
    pub(super) thread: String,
    pub(super) tab: String,
}

impl Name {
    pub(super) fn fields(&self) -> [(&'static str, Value); 2] {
        [("threadId", json!(self.thread)), ("tabId", json!(self.tab))]
    }

    pub(super) fn is_in(&self, machine: &str, tab: &Value) -> bool {
        self.machine == machine && tab["threadId"] == *self.thread && tab["tabId"] == *self.tab
    }
}

/// Where the kernel has the tab.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Place {
    pub(super) url: String,
    pub(super) revision: i64,
}

/// What the kernel waits for.
pub(super) enum Waits {
    Settled,
    Called(u64),
}

pub(super) struct Page {
    /// The engine's own id for it.
    pub(super) id: u64,
    pub(super) place: Place,
    pub(super) opened_by: String,
    pub(super) left_at: Instant,
    pub(super) waiting: Vec<(i64, Waits)>,
    /// Agents asked for it, so it says what its console does.
    pub(super) heard: bool,
    pub(super) lines: VecDeque<Value>,
    /// It keeps running out of sight until then, for an agent.
    pub(super) awake_until: Option<Instant>,
    pub(super) reported: Value,
    /// The match of the text searched for that the page last went to.
    pub(super) found: Option<(String, u32)>,
    pub(super) point: Point,
}

/// What `point.js` shows over the page, and what this window waits to hear from it.
#[derive(Default)]
pub(super) struct Point {
    pub(super) shown: Option<Value>,
    /// The call that ends once a person points at something.
    pub(super) listening: Option<u64>,
    pub(super) again_at: Option<Instant>,
    /// Pictures being taken, each by its call, for the note with that id.
    pub(super) pictures: Vec<(u64, String)>,
}

impl Page {
    pub(super) fn new(id: u64, place: Place, opened_by: String) -> Self {
        Self {
            id,
            place,
            opened_by,
            left_at: Instant::now(),
            waiting: Vec::new(),
            heard: false,
            lines: VecDeque::new(),
            awake_until: None,
            reported: Value::Null,
            found: None,
            point: Point::default(),
        }
    }

    pub(super) fn line(&mut self, method: &str, params: &Value) {
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |since| since.as_millis() as u64);
        self.lines
            .push_back(json!({"method": method, "params": params, "at": at}));
        if self.lines.len() > LINES {
            self.lines.pop_front();
        }
    }

    /// What the kernel should know of the page, or nothing while the engine has not opened it.
    pub(super) fn report(&self, tab: &BrowserTab) -> Option<Value> {
        if !tab.engine_confirmed() || !tab.url.starts_with("http") {
            return None;
        }
        let status = match (tab.loading, &tab.load_error) {
            (true, _) => "loading",
            (false, Some(_)) => "error",
            (false, None) => "ready",
        };
        Some(json!({
            "revision": self.place.revision,
            "status": status,
            "url": tab.url,
            "title": tab.title,
            "error": failed(tab),
            "canGoBack": tab.can_go_back,
            "canGoForward": tab.can_go_forward,
        }))
    }
}

/// Selects the match with this number, which brings it into view.
pub(super) fn go_to_match(query: &str, number: u32) -> Value {
    let steps = number.min(1000);
    let query = json!(query);
    json!({"expression": format!(
        "getSelection().removeAllRanges(); for (let at = 0; at < {steps}; at++) window.find({query})"
    )})
}

/// Has the page show `wanted` from now on.
pub(super) fn show_point(wanted: &Value) -> Value {
    const SCRIPT: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../extensions/browser/views/point.js"
    ));
    json!({"expression": format!("(() => {{ const module = {{}}; {SCRIPT}\nmodule.exports({wanted}); }})()")})
}

/// Ends with what a person points at next, or with nothing in a page that shows no `point.js`.
pub(super) fn next_point() -> Value {
    json!({
        "expression": "globalThis.__unblockPoint?.next() ?? null",
        "awaitPromise": true,
        "returnByValue": true,
    })
}

/// Points at what is at these points of the page, as a press there would.
pub(super) fn pick(x: f32, y: f32, zoom: f64) -> Value {
    let at = |side: f32| f64::from(side) / zoom;
    json!({"expression": format!("globalThis.__unblockPoint?.pick({}, {})", at(x), at(y))})
}

/// A picture of the part `clip` of the document, which the engine wants as large as it is drawn.
pub(super) fn picture(clip: &Value, zoom: f64) -> Value {
    let drawn = |side: &str| json!(clip[side].as_f64().unwrap_or_default() * zoom);
    json!({"format": "png", "clip": {
        "x": drawn("x"),
        "y": drawn("y"),
        "width": drawn("width"),
        "height": drawn("height"),
        "scale": 1,
    }})
}

/// Why the page shows no document.
pub(super) fn failed(tab: &BrowserTab) -> Option<String> {
    let error = tab.load_error.as_deref()?;
    Some(match error {
        "page_crashed" => "The page crashed.".to_owned(),
        code => format!("Navigation failed: {code}"),
    })
}

pub(super) fn settled(tab: &BrowserTab) -> Value {
    json!({
        "url": tab.url,
        "title": tab.title,
        "canGoBack": tab.can_go_back,
        "canGoForward": tab.can_go_forward,
        "error": failed(tab),
    })
}

/// What the view last asked the surface to show, and the presses it hears back through.
pub(super) struct Surface {
    /// The element that takes the keyboard.
    pub(super) key: String,
    pub(super) name: Name,
    pub(super) place: Place,
    pub(super) opened_by: String,
    /// The window that has the page, as the kernel said.
    pub(super) holder: Option<String>,
    /// The kernel answered that this window may show it, or why not.
    pub(super) asked: Option<Value>,
    pub(super) refused: Option<String>,
    pub(super) region: RetainedRegion,
    pub(super) was_mounted: bool,
    pub(super) state: Option<Press>,
    pub(super) menu: Option<Press>,
    /// What a person can point at in the page, when they can.
    pub(super) point: Option<Value>,
    pub(super) on_point: Option<Press>,
    pub(super) picker: crate::files::Picker,
    pub(super) told: Value,
}

impl Surface {
    /// A person comments on the page, so nothing they press may reach it.
    pub(super) fn picks(&self) -> bool {
        self.point.as_ref().is_some_and(|point| point["on"] == true)
    }
}

/// The questions a page has open, for the view to put to the person.
pub(super) fn questions(tab: &BrowserTab, told: &mut Map<String, Value>) {
    let prompts = &tab.prompts;
    if let Some(dialog) = prompts.dialog.open() {
        let kind = match dialog.kind {
            DialogKind::Alert => "alert",
            DialogKind::Confirm => "confirm",
            DialogKind::Prompt => "prompt",
            DialogKind::Leave => "leave",
        };
        told.insert(
            "dialog".to_owned(),
            json!({
                "id": dialog.id,
                "kind": kind,
                "origin": dialog.origin,
                "message": dialog.message,
                "text": dialog.default_text,
            }),
        );
    }
    if let Some(asked) = prompts.permission.active() {
        let kinds: Vec<_> = asked
            .request
            .kinds
            .iter()
            .map(|kind| kind.as_str())
            .collect();
        told.insert(
            "permission".to_owned(),
            json!({"id": asked.request.id, "origin": asked.request.origin, "kinds": kinds}),
        );
    }
    if let Some(asked) = prompts.auth.active() {
        told.insert(
            "auth".to_owned(),
            json!({
                "id": asked.challenge.id,
                "host": asked.challenge.host,
                "again": asked.attempt > 1,
            }),
        );
    }
    if let Some((url, ..)) = prompts.popup.blocked() {
        told.insert("popup".to_owned(), json!(url));
    }
}

/// Requests of the engine and the page and ask each is for.
pub(super) type Calls = HashMap<u64, (Name, i64)>;
