//! Draws a live H.264 stream from the kernel and sends pointer and keyboard input back. The view
//! names the stream and the command, so nothing here knows what is on the screen.

use crate::{
    surface_link::{
        self, ANSWER_MOST, Call, Follower, Heard, Next, Source, acknowledge, heard, lock, reason,
    },
    video_decoder::{self, Decoder, Picture, Pixels},
    window::Window,
};
use base64::{Engine, engine::general_purpose::STANDARD};
#[cfg(target_os = "macos")]
use rune::native_surface::macos::PixelBuffer;
use rune::{
    Cursor, Drag, Key, KeyEvent, NativeSurface, Phase, SurfaceFit, WheelEvent, col, el,
    native_surface::{ByteFrame, ColorInfo, Format, PlaneRecycler},
};
use rune_psychoscript::{Data, HostNode, Press};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::HashMap,
    io,
    sync::{
        Arc, Condvar, Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
        mpsc::Sender,
    },
    time::{Duration, Instant},
};

const EVENTS_MOST: usize = 256;
const SPARE_PICTURES: usize = 3;

#[derive(Clone, PartialEq)]
struct Spec {
    source: Source,
    stream: Call,
    send: Option<Call>,
}

#[derive(Clone, Default, PartialEq)]
struct Report {
    status: &'static str,
    error: Option<String>,
    size: Option<(u32, u32)>,
}

#[derive(Default)]
struct Link {
    writer: Option<Sender<Value>>,
    pending: Vec<Value>,
    /// When the call on its way was sent.
    sent: Option<Instant>,
    serial: u64,
    /// Where a finger is down.
    touching: Option<(f32, f32)>,
    closed: bool,
    report: Report,
    reports: u64,
}

struct Pool(Mutex<Vec<[Vec<u8>; 2]>>);

impl PlaneRecycler for Pool {
    fn recycle(&self, planes: [Vec<u8>; 2]) {
        let mut spare = lock(&self.0);
        if spare.len() < SPARE_PICTURES {
            spare.push(planes);
        }
    }
}

struct Shared {
    spec: Spec,
    /// Ties what this surface sends to what it watches, so the other side can let go for it.
    watcher: String,
    surface: NativeSurface,
    link: Mutex<Link>,
    closing: Condvar,
    pool: Arc<Pool>,
}

/// Why the kernel ended the stream, in its own words.
fn is_move(event: &Value) -> bool {
    event["type"] == "touch" && event["phase"] == "move"
}

impl Shared {
    fn new(spec: Spec) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        Self {
            spec,
            watcher: format!(
                "{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ),
            surface: NativeSurface::new(),
            link: Mutex::default(),
            closing: Condvar::new(),
            pool: Arc::new(Pool(Mutex::default())),
        }
    }

    fn report(&self, change: impl FnOnce(&mut Report)) {
        let mut link = lock(&self.link);
        let mut next = link.report.clone();
        change(&mut next);
        if next == link.report {
            return;
        }
        link.report = next;
        link.reports += 1;
        drop(link);
        crate::web_surface::wake();
    }

    fn touch(&self, phase: Phase, point: Option<(f32, f32)>) {
        let mut link = lock(&self.link);
        let (name, (x, y)) = match (phase, point, link.touching) {
            (Phase::Down, Some(point), _) => {
                link.touching = Some(point);
                ("down", point)
            }
            (Phase::Move, Some(point), Some(_)) => {
                link.touching = Some(point);
                ("move", point)
            }
            (Phase::Up, point, Some(last)) => {
                link.touching = None;
                ("up", point.unwrap_or(last))
            }
            _ => return,
        };
        self.queue(
            &mut link,
            json!({"type": "touch", "phase": name, "x": x, "y": y}),
        );
    }

    fn input(&self, event: Value) {
        self.queue(&mut lock(&self.link), event);
    }

    /// Queues input. One call is on its way at a time, which keeps the order over any link, and a
    /// drag that outruns it sends only its latest point.
    fn queue(&self, link: &mut Link, event: Value) {
        if self.spec.send.is_none() || link.writer.is_none() {
            return;
        }
        if link.sent.is_some_and(|at| at.elapsed() > ANSWER_MOST) {
            link.writer = None;
            return;
        }
        if is_move(&event) && link.pending.last().is_some_and(is_move) {
            link.pending.pop();
        }
        if link.pending.len() >= EVENTS_MOST && event["phase"] != "up" {
            return;
        }
        link.pending.push(event);
        if link.sent.is_none() {
            self.flush(link);
        }
    }

    fn flush(&self, link: &mut Link) {
        let (Some(send), Some(writer)) = (&self.spec.send, &link.writer) else {
            return;
        };
        if link.pending.is_empty() {
            return;
        }
        let events = Value::Array(std::mem::take(&mut link.pending));
        link.serial += 1;
        let call = send.invoke(
            format!("input:{}", link.serial),
            &[("watcher", json!(self.watcher)), ("events", events)],
        );
        link.sent = writer.send(call).is_ok().then(Instant::now);
    }

    /// Ends the connection, which lifts a finger still down on the other side.
    fn close(&self) {
        let mut link = lock(&self.link);
        link.closed = true;
        link.writer = None;
        drop(link);
        self.closing.notify_all();
    }

    fn fail(&self, error: Option<String>) {
        self.report(|report| {
            report.status = "failed";
            report.error = error;
        });
    }

    /// Draws one picture. A damaged one is an error: following anew starts with a whole one,
    /// where waiting could leave a still screen frozen.
    fn show(&self, decoder: &mut dyn Decoder, data: &str) -> io::Result<()> {
        let damaged = || io::Error::from(io::ErrorKind::InvalidData);
        let bytes = STANDARD.decode(data).map_err(|_| damaged())?;
        let spare = lock(&self.pool.0).pop().unwrap_or_default();
        let Some(picture) = decoder.decode(&bytes, spare).map_err(|_| damaged())? else {
            return Ok(());
        };
        let Picture {
            width,
            height,
            pixels,
        } = picture;
        let id = {
            let mut link = lock(&self.link);
            link.serial += 1;
            link.serial
        };
        match pixels {
            Pixels::Planes(planes) => {
                let color = ColorInfo::default();
                let frame = ByteFrame::new(width, height, Format::Nv12Video, color, planes);
                self.surface
                    .push_bytes_with_recycler(frame, id, self.pool.clone())
            }
            #[cfg(target_os = "macos")]
            Pixels::Buffer(buffer) => {
                // SAFETY: a live `CVPixelBuffer` the decoder is done with, which `from_raw` retains.
                unsafe { PixelBuffer::from_raw(buffer.as_ptr()) }.and_then(|buffer| {
                    self.surface
                        .push(buffer.with_color(ColorInfo::default()), id)
                })
            }
        }
        .map_err(|_| damaged())?;
        self.report(|report| {
            if report.status != "live" {
                report.error = None;
            }
            report.status = "live";
            report.size = Some((width, height));
        });
        Ok(())
    }
}

impl Follower for Shared {
    type Connection = Option<Box<dyn Decoder>>;

    fn source(&self) -> &Source {
        &self.spec.source
    }

    fn connected(&self, writer: Sender<Value>) {
        let _ = writer.send(self.spec.stream.subscribe(&[("watcher", json!(self.watcher))]));
        let mut link = lock(&self.link);
        link.pending.clear();
        link.sent = None;
        link.writer = (!link.closed).then_some(writer);
    }

    fn connection_wanted(&self) -> bool {
        lock(&self.link).writer.is_some()
    }

    fn receive(&self, frame: &Data, decoder: &mut Self::Connection) -> io::Result<bool> {
        if frame.get("id").as_str() != Some(surface_link::SUBSCRIPTION) {
            let refused = reason(frame.get("error"));
            let mut link = lock(&self.link);
            link.sent = None;
            self.flush(&mut link);
            drop(link);
            self.report(|report| report.error = refused);
            return Ok(false);
        }
        let items = match heard(frame)? {
            Heard::Items(items) => items,
            Heard::Refused(why) => {
                self.fail(why);
                return Ok(true);
            }
        };
        for item in items {
            let key = matches!(item.get("key"), Data::Bool(true));
            if decoder.is_none() && key {
                match video_decoder::open(&self.spec.source.home) {
                    Ok(opened) => *decoder = Some(opened),
                    Err(error) => {
                        self.fail(Some(error));
                        return Ok(true);
                    }
                }
            }
            let (Some(decoder), Some(data)) = (decoder.as_mut(), item.get("data").as_str()) else {
                continue;
            };
            self.show(decoder.as_mut(), data)?;
        }
        if let Some(writer) = &lock(&self.link).writer {
            acknowledge(writer);
        }
        Ok(false)
    }

    fn disconnected(&self, over: bool, error: Option<String>) -> Next {
        let mut link = lock(&self.link);
        link.writer = None;
        link.touching = None;
        if link.closed || over {
            return Next::Stop;
        }
        drop(link);
        self.report(|report| {
            report.status = "away";
            report.error = error;
        });
        Next::Retry
    }

    fn rest(&self, wait: Duration) -> Next {
        let (link, _) = self
            .closing
            .wait_timeout_while(lock(&self.link), wait, |link| !link.closed)
            .unwrap_or_else(PoisonError::into_inner);
        if link.closed { Next::Stop } else { Next::Retry }
    }
}

/// Where `x`, `y` in a `w` by `h` box falls on a picture fitted inside it, from 0 to 1, or `None`
/// beside it.
fn on_picture(
    (x, y): (f32, f32),
    (w, h): (f32, f32),
    size: Option<(u32, u32)>,
) -> Option<(f32, f32)> {
    let (width, height) = size?;
    let (width, height) = (width as f32, height as f32);
    let scale = (w / width).min(h / height);
    let at = |point: f32, side: f32, shown: f32| (point - (side - shown) / 2.) / shown;
    let (x, y) = (at(x, w, width * scale), at(y, h, height * scale));
    ((0. ..=1.).contains(&x) && (0. ..=1.).contains(&y)).then_some((x, y))
}

struct Shown {
    card: String,
    shared: Arc<Shared>,
    on_state: Option<Press>,
    reported: u64,
}

impl Drop for Shown {
    fn drop(&mut self) {
        self.shared.close();
    }
}

thread_local! {
    static SHOWN: RefCell<HashMap<String, Shown>> = RefCell::default();
}

const SWEEP: rune::WakeKey = rune::WakeKey::new(0x7673_7770);

pub fn leave_space() {
    SHOWN.take();
}

pub fn poll(window: &mut Window, tx: &mut rune::Tx) -> bool {
    let due: Vec<_> = SHOWN.with_borrow_mut(|shown| {
        shown
            .values_mut()
            .filter_map(|each| {
                let link = lock(&each.shared.link);
                if link.reports == each.reported {
                    return None;
                }
                each.reported = link.reports;
                Some((each.on_state.clone()?, link.report.clone()))
            })
            .collect()
    });
    let any = !due.is_empty();
    for (press, report) in due {
        let mut fields = vec![("status", Data::String(report.status.into()))];
        if let Some(error) = report.error {
            fields.push(("error", Data::String(error)));
        }
        if let Some((width, height)) = report.size {
            fields.push(("width", Data::Number(width.into())));
            fields.push(("height", Data::Number(height.into())));
        }
        press.run(window, tx, fields);
    }
    any
}

pub fn close_unshown(tx: &mut rune::Tx) {
    SHOWN.with_borrow(|shown| {
        if shown.is_empty() {
            return;
        }
        for (id, each) in shown {
            let (id, drawn) = (id.clone(), each.shared.clone());
            tx.read_layout(each.card.clone(), move |_: &mut Window, rect, _| {
                if rect.is_none() {
                    SHOWN.with_borrow_mut(|shown| {
                        if shown
                            .get(&id)
                            .is_some_and(|each| Arc::ptr_eq(&each.shared, &drawn))
                        {
                            shown.remove(&id);
                        }
                    });
                }
            });
        }
        tx.wake_after_key(SWEEP, Duration::from_millis(500));
    });
}

fn mount(id: &str, spec: Spec, on_state: Option<Press>) -> Arc<Shared> {
    SHOWN.with_borrow_mut(|shown| {
        if shown.get(id).is_some_and(|each| each.shared.spec != spec) {
            shown.remove(id);
        }
        let each = shown.entry(id.to_owned()).or_insert_with(|| {
            let shared = Arc::new(Shared::new(spec));
            shared.surface.set_waker(Arc::new(crate::web_surface::wake));
            let following = shared.clone();
            std::thread::Builder::new()
                .name("unblock-video".into())
                .spawn(move || surface_link::follow(&*following))
                .expect("spawn video surface");
            Shown {
                card: format!("video-{id}"),
                shared,
                on_state: None,
                reported: 0,
            }
        });
        each.on_state = on_state;
        each.shared.clone()
    })
}

fn named(key: &Key) -> Option<&'static str> {
    Some(match key {
        Key::Enter => "enter",
        Key::Backspace => "backspace",
        Key::Delete => "delete",
        Key::Tab => "tab",
        Key::Escape => "escape",
        Key::Left => "left",
        Key::Right => "right",
        Key::Up => "up",
        Key::Down => "down",
        _ => return None,
    })
}

pub fn node() -> HostNode {
    HostNode::new("videoSurface", move |args| {
        let id = args
            .string("id")
            .filter(|id| !id.is_empty())
            .ok_or("Missing videoSurface id")?
            .to_owned();
        let stream = Call::from_args(args, "stream").ok_or("Missing videoSurface stream")?;
        let send = Call::from_args(args, "send");
        let side = |name: &str| {
            args.number(name)
                .filter(|side| side.is_finite() && *side >= 1.)
                .ok_or("Missing videoSurface size")
        };
        let (w, h) = (side("width")? as f32, side("height")? as f32);
        let radius = args.number("radius").unwrap_or_default() as f32;
        let label = args.string("label").unwrap_or("Screen").to_owned();
        let on_state = args.press_later("onState");
        let interactive = send.is_some();
        let source = surface_link::source();
        let spec = Spec {
            source,
            stream,
            send,
        };
        let shared = mount(&id, spec, on_state);
        let key = format!("video-canvas-{id}");
        let mut canvas = el()
            .key(key.clone())
            .size(w, h)
            .label(label)
            .radius(radius)
            .native_surface(&shared.surface, SurfaceFit::Fit)
            .cursor(Cursor::Default);
        if interactive {
            let place = move |shared: &Shared, x: f32, y: f32| {
                on_picture((x, y), (w, h), lock(&shared.link).report.size)
            };
            let (dragged, scrolled, typed) = (shared.clone(), shared.clone(), shared.clone());
            canvas = canvas
                .focusable(true)
                .on_drag(move |_: &mut Window, drag: &mut Drag, tx: &mut rune::Tx| {
                    if drag.phase == Phase::Down {
                        tx.focus(key.clone(), false);
                    }
                    dragged.touch(drag.phase, place(&dragged, drag.x, drag.y));
                    tx.live_only();
                })
                .on_wheel(
                    move |_: &mut Window, event: WheelEvent, tx: &mut rune::Tx| {
                        if let Some((x, y)) = place(&scrolled, event.x, event.y) {
                            let (dx, dy) = (event.dx / w, event.dy / h);
                            scrolled.input(
                                json!({"type": "scroll", "x": x, "y": y, "dx": dx, "dy": dy}),
                            );
                        }
                        tx.live_only();
                        true
                    },
                )
                .on_key(move |_: &mut Window, event: &KeyEvent, tx: &mut rune::Tx| {
                    if event.mods.cmd || event.mods.ctrl || event.mods.alt || event.mods.logo {
                        return false;
                    }
                    let input = match (&event.key, named(&event.key)) {
                        (_, Some(key)) => json!({"type": "key", "key": key}),
                        (Key::Text(text), _) if !text.is_empty() => {
                            json!({"type": "text", "text": text})
                        }
                        _ => return false,
                    };
                    typed.input(input);
                    tx.live_only();
                    true
                });
        }
        Ok(col().key(format!("video-{id}")).w(w).h(h).child(canvas))
    })
    .props(|name| {
        matches!(
            name,
            "id" | "stream" | "send" | "width" | "height" | "radius" | "label" | "onState"
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::surface_link::{RETRY, SUBSCRIPTION};
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
        path::PathBuf,
        sync::mpsc,
    };

    fn call(id: &str, input: Value) -> Call {
        Call {
            id: id.into(),
            input,
        }
    }

    fn surface(socket: PathBuf) -> Shared {
        Shared::new(Spec {
            source: Source {
                socket,
                home: PathBuf::new(),
            },
            stream: call("lab.screen", json!({"on": "a"})),
            send: Some(call("lab.input", json!({"on": "a"}))),
        })
    }

    fn connected() -> (Shared, mpsc::Receiver<Value>) {
        let shared = surface(PathBuf::new());
        let (writer, sent) = mpsc::channel();
        shared.connected(writer);
        sent.try_recv().expect("subscribes on connecting");
        (shared, sent)
    }

    fn phases(call: &Value) -> Vec<&str> {
        call["params"]["input"]["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|event| event["phase"].as_str().unwrap())
            .collect()
    }

    fn answer(shared: &Shared, call: &Value) {
        let frame = Data::from_json(&json!({"id": call["id"], "result": {}}));
        assert!(!shared.receive(&frame, &mut None).unwrap());
    }

    #[test]
    fn a_drag_keeps_one_call_on_its_way_and_sends_the_latest_point_after_it() {
        let (shared, sent) = connected();
        shared.touch(Phase::Down, Some((0.1, 0.1)));
        for step in 2..6 {
            shared.touch(Phase::Move, Some((step as f32 / 10., 0.1)));
        }
        shared.touch(Phase::Up, Some((0.6, 0.1)));
        let first = sent.try_recv().unwrap();
        assert_eq!(phases(&first), ["down"]);
        assert!(sent.try_recv().is_err(), "a second call before the answer");
        answer(&shared, &first);
        let second = sent.try_recv().unwrap();
        assert_eq!(phases(&second), ["move", "up"]);
        assert_eq!(second["params"]["input"]["events"][0]["x"], json!(0.5_f32));
        assert_eq!(
            second["params"]["input"]["watcher"],
            json!(shared.watcher.as_str())
        );
    }

    #[test]
    fn a_finger_is_lifted_even_behind_a_full_queue() {
        let (shared, sent) = connected();
        shared.touch(Phase::Down, Some((0.2, 0.4)));
        let first = sent.try_recv().unwrap();
        for _ in 0..2 * EVENTS_MOST {
            shared.input(json!({"type": "text", "text": "a"}));
        }
        shared.touch(Phase::Up, None);
        answer(&shared, &first);
        let last = sent.try_recv().unwrap();
        let events = last["params"]["input"]["events"].as_array().unwrap();
        assert_eq!(
            events.last().unwrap(),
            &json!({"type": "touch", "phase": "up", "x": 0.2_f32, "y": 0.4_f32})
        );
    }

    #[test]
    fn input_unanswered_for_too_long_drops_the_connection() {
        let (shared, sent) = connected();
        shared.input(json!({"type": "key", "key": "enter"}));
        sent.try_recv().unwrap();
        lock(&shared.link).sent = Instant::now().checked_sub(ANSWER_MOST + RETRY);
        shared.input(json!({"type": "key", "key": "enter"}));
        assert!(lock(&shared.link).writer.is_none());
    }

    #[test]
    fn touches_land_on_the_picture_and_not_on_the_bars_beside_it() {
        let (box_size, size) = ((200., 100.), Some((50, 100)));
        assert_eq!(on_picture((100., 50.), box_size, size), Some((0.5, 0.5)));
        assert_eq!(on_picture((75., 0.), box_size, size), Some((0., 0.)));
        assert_eq!(on_picture((70., 50.), box_size, size), None);
        assert_eq!(on_picture((100., 50.), box_size, None), None);
    }

    #[test]
    fn a_stream_that_failed_says_why_while_it_is_tried_again() {
        let failure = json!({"id": SUBSCRIPTION, "error": {"_tag": "Cause", "data": [
            {"_tag": "Fail", "error": {"_tag": "StreamFailed", "reason": "github.com can't be reached."}}
        ]}});
        let away = json!({"id": SUBSCRIPTION, "chunk": true, "result": [
            {"sequence": 1, "item": {"away": "studio does not answer"}}
        ]});
        let (socket, requests, go) = kernel(vec![vec![failure], vec![away], vec![]]);
        let shared = Arc::new(surface(socket.clone()));
        let following = shared.clone();
        let thread = std::thread::spawn(move || surface_link::follow(&*following));
        let mut said = Vec::new();
        for _ in 0..3 {
            requests.recv_timeout(Duration::from_secs(5)).unwrap();
            said.push(lock(&shared.link).report.error.clone());
            go.send(()).unwrap();
        }
        assert_eq!(
            said,
            [None, Some("github.com can't be reached.".into()), None]
        );
        assert_eq!(lock(&shared.link).report.status, "away");
        shared.close();
        thread.join().unwrap();
        std::fs::remove_file(socket).unwrap();
    }

    #[test]
    fn a_relayed_call_carries_its_input_to_the_other_machine() {
        let relayed = call(
            "machines.call",
            json!({"machine": "studio", "command": "lab.input", "input": {"on": "a"}}),
        );
        assert_eq!(
            relayed.with(&[("watcher", json!("w"))]),
            json!({"machine": "studio", "command": "lab.input", "input": {"on": "a", "watcher": "w"}})
        );
        let own = call("lab.input", json!({"command": "ls", "input": 1}));
        assert_eq!(
            own.with(&[("watcher", json!("w"))]),
            json!({"command": "ls", "input": 1, "watcher": "w"})
        );
    }

    /// A kernel that answers each connection's subscription with the next of `scripts`, once the
    /// sender it returns says so or is gone.
    fn kernel(scripts: Vec<Vec<Value>>) -> (PathBuf, mpsc::Receiver<Value>, mpsc::Sender<()>) {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let socket = std::env::temp_dir().join(format!(
            "un-video-{}-{}.sock",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let listener = UnixListener::bind(&socket).unwrap();
        let (seen, requests) = mpsc::channel();
        let (go, went) = mpsc::channel();
        std::thread::spawn(move || {
            for script in scripts {
                let (mut stream, _) = listener.accept().unwrap();
                let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
                lines.next().unwrap().unwrap();
                let hello = json!({"id": "0", "result": {"protocol": 1, "version": "1",
                    "machine": {"id": "m"},
                    "caller": {"who": "person", "level": "full-access", "fenced": false}}});
                writeln!(stream, "{hello}").unwrap();
                let subscribe = lines.next().unwrap().unwrap();
                seen.send(serde_json::from_str(&subscribe).unwrap())
                    .unwrap();
                let _ = went.recv();
                for frame in script {
                    writeln!(stream, "{frame}").unwrap();
                }
                for _ in lines {}
            }
        });
        (socket, requests, go)
    }

    fn picture(key: bool, data: &str) -> Value {
        json!({"id": SUBSCRIPTION, "chunk": true, "result": [
            {"sequence": 1, "item": {"key": key, "data": STANDARD.encode(data)}}
        ]})
    }

    #[test]
    fn a_damaged_picture_follows_the_stream_anew_instead_of_freezing() {
        let (socket, requests, _) = kernel(vec![
            vec![picture(true, "4x8"), picture(false, "damaged")],
            vec![picture(true, "6x8")],
        ]);
        let shared = Arc::new(surface(socket.clone()));
        let following = shared.clone();
        let thread = std::thread::spawn(move || surface_link::follow(&*following));
        for _ in 0..2 {
            let request = requests.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(request["params"]["id"], "lab.screen");
        }
        while lock(&shared.link).report.size != Some((6, 8)) {
            assert!(!thread.is_finished());
            std::thread::yield_now();
        }
        assert_eq!(lock(&shared.link).report.status, "live");
        shared.close();
        thread.join().unwrap();
        std::fs::remove_file(socket).unwrap();
    }

    #[test]
    fn a_machine_that_went_away_is_asked_again_until_it_shows_the_screen() {
        let away = json!({"id": SUBSCRIPTION, "chunk": true, "result": [
            {"sequence": 1, "item": {"away": "studio does not answer"}}
        ]});
        let shown = json!({"id": SUBSCRIPTION, "chunk": true, "result": [
            {"sequence": 1, "item": {"item": {"key": true, "data": STANDARD.encode("4x8")}}}
        ]});
        let (socket, _requests, _) = kernel(vec![vec![away], vec![shown]]);
        let shared = Arc::new(surface(socket.clone()));
        let following = shared.clone();
        let thread = std::thread::spawn(move || surface_link::follow(&*following));
        while lock(&shared.link).report.size != Some((4, 8)) {
            assert!(!thread.is_finished());
            std::thread::yield_now();
        }
        shared.close();
        thread.join().unwrap();
        std::fs::remove_file(socket).unwrap();
    }

    #[test]
    fn a_refused_stream_says_why_and_is_not_asked_for_again() {
        let refusal = json!({"id": SUBSCRIPTION, "error": {"_tag": "Cause", "data": [
            {"_tag": "Fail", "error": {"_tag": "StreamNotAllowed", "message": "Not for you."}}
        ]}});
        let (socket, _requests, _) = kernel(vec![vec![refusal]]);
        let shared = surface(socket.clone());
        surface_link::follow(&shared);
        let report = lock(&shared.link).report.clone();
        assert_eq!(report.status, "failed");
        assert_eq!(report.error.as_deref(), Some("Not for you."));
        std::fs::remove_file(socket).unwrap();
    }
}
