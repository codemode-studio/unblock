//! One tab's page in this window: where the kernel wants it, what the engine says of it, and what
//! the kernel waits to hear.

use base64::{Engine as _, engine::general_purpose::STANDARD};
use browser_pane::{
    BrowserTab, DialogKind,
    device::{Device, Profile},
};
use rune::{RetainedRegion, time::Instant};
use rune_psychoscript::Press;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::mpsc::Receiver,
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

/// The size a page keeps wherever it is drawn. Without one it has the size it is drawn at.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Size {
    pub(super) width: f32,
    pub(super) height: f32,
    profile: Profile,
}

impl Size {
    pub(super) fn read(value: &Value) -> Option<Self> {
        Some(Self {
            width: value["width"].as_f64()? as f32,
            height: value["height"].as_f64()? as f32,
            profile: match value["kind"].as_str() {
                Some("phone") => Profile::Phone,
                Some("tablet") => Profile::Tablet,
                _ => Profile::Desktop,
            },
        })
    }

    /// What the engine has the page believe it is on, when that isn't this computer. It lays the
    /// page out at its own size and only the drawing is scaled.
    pub(super) fn device(&self) -> Option<Device> {
        (self.profile != Profile::Desktop).then_some(Device {
            width: self.width as u16,
            height: self.height as u16,
            preset: None,
            profile: self.profile,
            scale: Some(1.),
        })
    }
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
    /// The kernel's own words for its size, and that size once the engine has it.
    pub(super) size: Value,
    pub(super) sized: Option<Size>,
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
    pub(super) pictures: Vec<Picture>,
}

/// The picture being taken for a note.
pub(super) struct Picture {
    pub(super) note: String,
    pub(super) clip: Value,
    pub(super) step: PictureStep,
}

pub(super) enum PictureStep {
    /// The engine takes one of all the page shows.
    Asked(u64),
    /// A thread cuts the clip out of it.
    Cutting(Receiver<Option<String>>),
}

impl Page {
    pub(super) fn new(id: u64, place: Place, opened_by: String) -> Self {
        Self {
            id,
            place,
            opened_by,
            size: Value::Null,
            sized: None,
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

/// The part `clip` of a page's picture, each side a share of it. The engine can cut it out itself,
/// but moves the page on screen to do it.
pub(super) fn cut(picture: &str, clip: &Value) -> Option<String> {
    let picture = STANDARD.decode(picture).ok()?;
    let mut reader = png::Decoder::new(std::io::Cursor::new(picture))
        .read_info()
        .ok()?;
    let mut pixels = vec![0; reader.output_buffer_size()?];
    let frame = reader.next_frame(&mut pixels).ok()?;
    let span = |at: &str, size: &str, whole: u32| {
        let share = |side: &str| clip[side].as_f64().unwrap_or_default();
        let edge = |share: f64| (share * f64::from(whole)).round().clamp(0., whole.into()) as usize;
        edge(share(at))..edge(share(at) + share(size))
    };
    let (across, down) = (
        span("x", "width", frame.width),
        span("y", "height", frame.height),
    );
    let pixel = frame.line_size / frame.width as usize;
    let part: Vec<u8> = pixels
        .chunks_exact(frame.line_size)
        .skip(down.start)
        .take(down.len())
        .flat_map(|line| &line[across.start * pixel..across.end * pixel])
        .copied()
        .collect();
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, across.len() as u32, down.len() as u32);
    encoder.set_color(frame.color_type);
    encoder.set_depth(frame.bit_depth);
    encoder.write_header().ok()?.write_image_data(&part).ok()?;
    Some(STANDARD.encode(png))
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
    pub(super) size: Value,
    /// How much smaller than its page this draws it.
    pub(super) scale: f32,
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
    pub(super) on_capture: Option<Press>,
    /// The zoom of a page whose site has none of its own.
    pub(super) zoom: f64,
    /// Whether pages are asked for their dark colors, or as the theme is.
    pub(super) dark: Option<bool>,
    /// What a press is drawn in on a recording.
    pub(super) color: String,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_comment_keeps_the_part_of_the_picture_it_is_about() {
        let whole: Vec<u8> = (0..4 * 6 * 3).collect();
        let mut png = Vec::new();
        let mut encoder = png::Encoder::new(&mut png, 4, 6);
        encoder.set_color(png::ColorType::Rgb);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&whole).unwrap();
        writer.finish().unwrap();
        let clip = json!({"x": 0.5, "y": 0.5, "width": 0.25, "height": 0.5});
        let part = STANDARD
            .decode(cut(&STANDARD.encode(png), &clip).unwrap())
            .unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(part))
            .read_info()
            .unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        let frame = reader.next_frame(&mut pixels).unwrap();
        assert_eq!((frame.width, frame.height), (1, 3));
        assert_eq!(pixels, [42, 43, 44, 54, 55, 56, 66, 67, 68]);
    }
}
