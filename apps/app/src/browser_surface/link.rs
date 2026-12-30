//! A window's attachment to one kernel's browser tabs, here or on a linked machine: the kernel
//! says what its pages should do, and the window answers.

use super::sign_ins::Found;
use crate::surface_link::{
    self, Call, Follower, Heard, Next, SUBSCRIPTION, Source, acknowledge, heard, lock, reason,
};
use rune_psychoscript::Data;
use serde_json::{Value, json};
use std::{
    io,
    sync::{Arc, Condvar, Mutex, PoisonError, mpsc::Sender},
    time::Duration,
};

/// The stream and commands of one kernel's browser, as the view names them.
#[derive(Clone, PartialEq)]
pub(super) struct Spec {
    pub(super) work: Call,
    pub(super) answer: Call,
    pub(super) report: Call,
    pub(super) hold: Call,
    pub(super) attend: Call,
    pub(super) open: Call,
    /// How a page reaches what runs on that machine. Pages of this one need no help.
    pub(super) tunnel: Option<(Call, Call)>,
}

pub(super) struct News {
    /// The machine the kernel runs on, empty for this one.
    pub(super) machine: String,
    pub(super) what: What,
}

pub(super) enum What {
    Work(Value),
    /// An answer to a call by its id.
    Answered(String, Value),
    /// What was found in another browser for the kernel's question by its id.
    SignIns(i64, Found),
    Lost,
    Refused(Option<String>),
}

#[derive(Default)]
struct State {
    writer: Option<Sender<Value>>,
    closed: bool,
    epoch: Option<String>,
    kept: Vec<Value>,
}

struct Shared {
    machine: String,
    window: String,
    /// Whether the window has an engine to draw pages with.
    draws: bool,
    source: Source,
    spec: Spec,
    news: Sender<News>,
    state: Mutex<State>,
    changed: Condvar,
}

pub(super) struct Link(Arc<Shared>);

impl Link {
    pub(super) fn start(
        machine: &str,
        window: &str,
        draws: bool,
        source: Source,
        spec: Spec,
        news: Sender<News>,
    ) -> io::Result<Self> {
        let shared = Arc::new(Shared {
            machine: machine.to_owned(),
            window: window.to_owned(),
            draws,
            source,
            spec,
            news,
            state: Mutex::default(),
            changed: Condvar::new(),
        });
        let following = shared.clone();
        std::thread::Builder::new()
            .name("unblock-browser".into())
            .spawn(move || surface_link::follow(&*following))?;
        Ok(Self(shared))
    }

    pub(super) fn serves(&self, draws: bool, source: &Source, spec: &Spec) -> bool {
        self.0.draws == draws && self.0.source == *source && self.0.spec == *spec
    }

    pub(super) fn spec(&self) -> &Spec {
        &self.0.spec
    }

    /// Whether the kernel took this window, so it can hold tabs.
    pub(super) fn attached(&self) -> bool {
        let state = lock(&self.0.state);
        self.0.draws && state.writer.is_some() && state.epoch.is_some()
    }

    pub(super) fn attached_in(&self, epoch: String) {
        lock(&self.0.state).epoch = Some(epoch);
    }

    /// What to tell a kernel that comes back.
    pub(super) fn keep(&self, kept: Vec<Value>) {
        lock(&self.0.state).kept = kept;
    }

    /// Sends a command. False when there is no connection to send it on.
    pub(super) fn call(&self, call: &Call, id: String, fields: &[(&str, Value)]) -> bool {
        let state = lock(&self.0.state);
        state
            .writer
            .as_ref()
            .is_some_and(|writer| writer.send(call.invoke(id, fields)).is_ok())
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        let mut state = lock(&self.0.state);
        state.closed = true;
        // Without a writer the connection's own thread ends it.
        state.writer = None;
        self.0.changed.notify_all();
    }
}

impl Shared {
    fn tell(&self, what: What) {
        let machine = self.machine.clone();
        let _ = self.news.send(News { machine, what });
        super::wake();
    }
}

impl Follower for Shared {
    type Connection = ();

    fn source(&self) -> &Source {
        &self.source
    }

    fn connected(&self, writer: Sender<Value>) {
        let mut state = lock(&self.state);
        let mut fields = vec![
            ("window", json!(self.window)),
            ("draws", json!(self.draws)),
            ("kept", json!(state.kept)),
        ];
        if let Some(epoch) = &state.epoch {
            fields.push(("epoch", json!(epoch)));
        }
        let _ = writer.send(self.spec.work.subscribe(&fields));
        state.writer = Some(writer);
    }

    fn connection_wanted(&self) -> bool {
        !lock(&self.state).closed
    }

    fn receive(&self, frame: &Data, (): &mut ()) -> io::Result<bool> {
        let id = frame.get("id").as_str().unwrap_or_default();
        if id != SUBSCRIPTION {
            if !id.is_empty() {
                self.tell(What::Answered(id.to_owned(), frame.to_json()));
            }
            return Ok(false);
        }
        match heard(frame)? {
            Heard::Items(items) => {
                for item in items {
                    self.tell(What::Work(item.to_json()));
                }
                if let Some(writer) = &lock(&self.state).writer {
                    acknowledge(writer);
                }
                Ok(false)
            }
            Heard::Refused(why) => {
                self.tell(What::Refused(why));
                Ok(true)
            }
        }
    }

    fn disconnected(&self, over: bool, _: Option<String>) -> Next {
        let mut state = lock(&self.state);
        state.writer = None;
        if over || state.closed {
            return Next::Stop;
        }
        drop(state);
        self.tell(What::Lost);
        Next::Retry
    }

    fn rest(&self, wait: Duration) -> Next {
        let state = lock(&self.state);
        let (state, _) = self
            .changed
            .wait_timeout_while(state, wait, |state| !state.closed)
            .unwrap_or_else(PoisonError::into_inner);
        match state.closed {
            true => Next::Stop,
            false => Next::Retry,
        }
    }
}

/// Why a command failed, if it did.
pub(super) fn failure(frame: &Value) -> Option<String> {
    let error = frame.get("error").filter(|error| !error.is_null())?;
    Some(
        reason(&Data::from_json(error)).unwrap_or_else(|| "The browser request failed.".to_owned()),
    )
}
