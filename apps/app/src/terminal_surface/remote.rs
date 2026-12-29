//! A window's attachment to a terminal the kernel runs. The kernel's side owns the size and answers
//! the program's own questions; this follows its output and sends what the person types.

use crate::surface_link::{
    self, ANSWER_MOST, Call, Follower, Heard, Next, Source, acknowledge, heard, lock, reason,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use rune_psychoscript::Data;
use serde_json::{Value, json};
use std::{
    io,
    sync::{Condvar, Mutex, OnceLock, PoisonError, mpsc::Sender},
    time::{Duration, Instant},
};
use terminal::StreamHandle;

/// How long the pane keeps a new size before the program is told of it.
const SETTLE: Duration = Duration::from_millis(100);
/// Bytes of typing one call carries. `terminal.write` takes 64 Ki characters.
const WRITE_MOST: usize = 32 * 1024;
/// Typing held while a call is on its way.
const TYPED_MOST: usize = 8 * 1024 * 1024;

pub(super) type Size = (u16, u16);

#[derive(Clone, PartialEq)]
pub(super) struct Spec {
    pub(super) source: Source,
    pub(super) stream: Call,
    pub(super) write: Call,
    pub(super) resize: Call,
    pub(super) control: Call,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) enum Role {
    #[default]
    Unknown,
    /// Nobody types here.
    Free,
    /// Someone else does.
    Occupied,
    Controller,
}

impl Role {
    fn name(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Free => "free",
            Self::Occupied => "occupied",
            Self::Controller => "controller",
        }
    }
}

#[derive(Clone, Default, PartialEq)]
pub(super) struct Report {
    pub(super) status: &'static str,
    pub(super) error: Option<String>,
    pub(super) role: Role,
    pub(super) title: String,
    pub(super) exit_code: Option<i64>,
}

impl Report {
    pub(super) fn fields(&self) -> Vec<(&'static str, Data)> {
        let mut fields = vec![
            ("status", Data::String(self.status.into())),
            ("role", Data::String(self.role.name().into())),
            ("title", Data::String(self.title.clone())),
        ];
        if let Some(error) = &self.error {
            fields.push(("error", Data::String(error.clone())));
        }
        if let Some(code) = self.exit_code {
            fields.push(("exitCode", Data::Number(code as f64)));
        }
        fields
    }
}

#[derive(Default)]
struct Link {
    writer: Option<Sender<Value>>,
    closed: bool,
    attachment: Option<String>,
    typed: String,
    wants_control: bool,
    /// The size the pane has, and since when.
    measured: Option<(Size, Instant)>,
    /// The size this attachment last asked for.
    asked: Option<Size>,
    /// The call on its way. One at a time, so typing arrives in order.
    sent: Option<(String, Instant)>,
    serial: u64,
    report: Report,
    reports: u64,
}

impl Link {
    fn listens(&self) -> bool {
        self.report.role == Role::Controller || self.report.status == "connecting"
    }

    fn tell(&mut self, change: impl FnOnce(&mut Report)) {
        let mut next = self.report.clone();
        change(&mut next);
        if next != self.report {
            self.report = next;
            self.reports += 1;
        }
    }

    fn set_role(&mut self, role: Role) {
        if role != Role::Controller {
            self.typed.clear();
        }
        self.tell(|report| {
            report.role = role;
            report.error = None;
        });
    }
}

pub(super) struct Remote {
    spec: Spec,
    link: Mutex<Link>,
    closing: Condvar,
    pub(super) output: OnceLock<StreamHandle>,
}

impl Remote {
    pub(super) fn new(spec: Spec) -> Self {
        let link = Link {
            report: Report {
                status: "connecting",
                ..Report::default()
            },
            ..Link::default()
        };
        Self {
            spec,
            link: Mutex::new(link),
            closing: Condvar::new(),
            output: OnceLock::new(),
        }
    }

    pub(super) fn spec(&self) -> &Spec {
        &self.spec
    }

    /// The report, when it is newer than the one numbered `seen`.
    pub(super) fn report_since(&self, seen: &mut u64) -> Option<Report> {
        let link = lock(&self.link);
        (link.reports != std::mem::replace(seen, link.reports)).then(|| link.report.clone())
    }

    /// Whether typing goes to the shell, now or once it first answers.
    pub(super) fn listens(&self) -> bool {
        lock(&self.link).listens()
    }

    pub(super) fn type_in(&self, bytes: &[u8]) {
        let mut link = lock(&self.link);
        if !link.listens() || link.typed.len() + bytes.len() > TYPED_MOST {
            return;
        }
        link.typed.push_str(&String::from_utf8_lossy(bytes));
        self.flush(&mut link);
    }

    pub(super) fn take_control(&self) {
        let mut link = lock(&self.link);
        link.wants_control = true;
        self.flush(&mut link);
    }

    pub(super) fn measured(&self, size: Size) {
        let mut link = lock(&self.link);
        match link.measured {
            Some((known, _)) if known == size => {}
            _ => link.measured = Some((size, Instant::now())),
        }
    }

    /// Asks for the pane's size once it has settled. Returns how long until then.
    pub(super) fn settle(&self) -> Option<Duration> {
        let mut link = lock(&self.link);
        self.flush(&mut link);
        let (size, since) = link.measured?;
        (link.report.role == Role::Controller && link.asked.is_some_and(|asked| asked != size))
            .then(|| SETTLE.saturating_sub(since.elapsed()))
            .filter(|left| !left.is_zero())
    }

    pub(super) fn close(&self) {
        let mut link = lock(&self.link);
        link.closed = true;
        link.writer = None;
        drop(link);
        self.closing.notify_all();
    }

    fn flush(&self, link: &mut Link) {
        if link
            .sent
            .as_ref()
            .is_some_and(|(_, at)| at.elapsed() > ANSWER_MOST)
        {
            link.writer = None;
        }
        let (Some(writer), Some(attachment), None) = (&link.writer, &link.attachment, &link.sent)
        else {
            return;
        };
        let attachment = ("attachmentId", json!(attachment));
        let sized = |(cols, rows): Size| [("cols", json!(cols)), ("rows", json!(rows))];
        let id = format!("call:{}", link.serial + 1);
        let measured = link.measured.map(|(size, _)| size);
        let due = link.measured.filter(|(size, since)| {
            link.asked != Some(*size) && (link.asked.is_none() || since.elapsed() >= SETTLE)
        });
        let controls = link.report.role == Role::Controller;
        let call = if link.wants_control
            && let Some(size) = measured
        {
            link.wants_control = false;
            let [cols, rows] = sized(size);
            let call = self
                .spec
                .control
                .invoke(id.clone(), &[attachment, cols, rows]);
            link.asked = Some(size);
            call
        } else if controls && let Some((size, _)) = due {
            link.asked = Some(size);
            let [cols, rows] = sized(size);
            self.spec
                .resize
                .invoke(id.clone(), &[attachment, cols, rows])
        } else if controls && !link.typed.is_empty() {
            let end = link.typed.floor_char_boundary(WRITE_MOST);
            let rest = link.typed.split_off(end);
            let data = std::mem::replace(&mut link.typed, rest);
            self.spec
                .write
                .invoke(id.clone(), &[attachment, ("data", json!(data))])
        } else {
            return;
        };
        if writer.send(call).is_ok() {
            link.serial += 1;
            link.sent = Some((id, Instant::now()));
        }
    }

    fn answered(&self, frame: &Data) {
        let mut link = lock(&self.link);
        if link.sent.as_ref().map(|(id, _)| id.as_str()) != frame.get("id").as_str() {
            return;
        }
        link.sent = None;
        if let Some(why) = reason(frame.get("error")) {
            link.typed.clear();
            link.tell(|report| report.error = Some(why));
        }
        self.flush(&mut link);
    }

    fn item(&self, item: &Data) -> io::Result<()> {
        let damaged = || io::Error::from(io::ErrorKind::InvalidData);
        let bytes = |name: &str| {
            let text = item.get(name).as_str().ok_or_else(damaged)?;
            STANDARD.decode(text).map_err(|_| damaged())
        };
        let size = |of: &Data| -> Option<Size> {
            let side = |name: &str| u16::try_from(of.get(name).as_i64()?).ok();
            Some((side("cols")?, side("rows")?))
        };
        let Some(output) = self.output.get() else {
            return Ok(());
        };
        match item.get("type").as_str() {
            Some("output") => output.feed(bytes("data")?),
            Some("resized") => {
                let (cols, rows) = size(item).ok_or_else(damaged)?;
                output.restore(cols, rows, bytes("screen")?);
            }
            Some("snapshot") => {
                let terminal = item.get("terminal");
                let (cols, rows) = size(terminal).ok_or_else(damaged)?;
                output.restore(cols, rows, bytes("screen")?);
                let text = |name: &str| terminal.get(name).as_str().unwrap_or_default().to_owned();
                let mut link = lock(&self.link);
                link.attachment = item.get("attachmentId").as_str().map(str::to_owned);
                link.set_role(match item.get("role").as_str() {
                    Some("controller") => Role::Controller,
                    Some(_) => Role::Occupied,
                    None => Role::Free,
                });
                link.tell(|report| {
                    report.title = text("title");
                    report.exit_code = terminal.get("exitCode").as_i64();
                    report.status = match terminal.get("status").as_str() {
                        Some("running") => "live",
                        _ => "exited",
                    };
                });
                self.flush(&mut link);
            }
            Some("controller") => {
                let mut link = lock(&self.link);
                let holder = item.get("attachmentId").as_str();
                let role = match holder {
                    None => Role::Free,
                    Some(holder) if link.attachment.as_deref() == Some(holder) => Role::Controller,
                    Some(_) => Role::Occupied,
                };
                link.set_role(role);
                self.flush(&mut link);
            }
            Some("title") => {
                let title = item.get("title").as_str().unwrap_or_default().to_owned();
                lock(&self.link).tell(|report| report.title = title);
            }
            Some("exited") => {
                let code = item.get("exitCode").as_i64();
                let mut link = lock(&self.link);
                link.set_role(Role::Unknown);
                link.tell(|report| {
                    report.status = "exited";
                    report.exit_code = code;
                });
            }
            _ => {}
        }
        Ok(())
    }
}

impl Follower for Remote {
    type Connection = ();

    fn source(&self) -> &Source {
        &self.spec.source
    }

    fn connected(&self, writer: Sender<Value>) {
        let _ = writer.send(self.spec.stream.subscribe(&[]));
        let mut link = lock(&self.link);
        link.attachment = None;
        link.asked = None;
        link.sent = None;
        link.writer = (!link.closed).then_some(writer);
    }

    fn connection_wanted(&self) -> bool {
        lock(&self.link).writer.is_some()
    }

    fn receive(&self, frame: &Data, (): &mut ()) -> io::Result<bool> {
        let known = lock(&self.link).reports;
        let mut over = false;
        if frame.get("id").as_str() == Some(surface_link::SUBSCRIPTION) {
            match heard(frame)? {
                Heard::Items(items) => {
                    for item in items {
                        self.item(item)?;
                    }
                    if let Some(writer) = &lock(&self.link).writer {
                        acknowledge(writer);
                    }
                }
                Heard::Refused(why) => {
                    lock(&self.link).tell(|report| {
                        report.status = "failed";
                        report.error = why;
                    });
                    over = true;
                }
            }
        } else {
            self.answered(frame);
        }
        if lock(&self.link).reports != known {
            crate::web_surface::wake();
        }
        Ok(over)
    }

    fn disconnected(&self, over: bool, error: Option<String>) -> Next {
        let mut link = lock(&self.link);
        link.writer = None;
        link.attachment = None;
        if link.closed || over || link.report.status == "exited" {
            return Next::Stop;
        }
        link.set_role(Role::Unknown);
        link.tell(|report| {
            report.status = "away";
            report.error = error;
        });
        drop(link);
        crate::web_surface::wake();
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
