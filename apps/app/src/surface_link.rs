//! A native surface's own connection to the kernel: one stream it follows for as long as it is
//! shown, and the calls it makes beside it.

use crate::kernel::{Event, HANDSHAKE_TIMEOUT, session_with_timeout};
use rune_psychoscript::{Data, NodeArgs};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    io,
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, PoisonError, mpsc::Sender},
    time::{Duration, Instant},
};

pub(crate) const RETRY: Duration = Duration::from_millis(250);
const RETRY_MOST: Duration = Duration::from_secs(4);
/// A call unanswered for longer means the connection is dead.
pub(crate) const ANSWER_MOST: Duration = Duration::from_secs(5);
pub(crate) const SUBSCRIPTION: &str = "surface";

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A command or stream by id, on this machine or relayed to a linked one.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Call {
    pub(crate) id: String,
    pub(crate) input: Value,
}

impl Call {
    pub(crate) fn from_args(args: &NodeArgs, name: &str) -> Option<Self> {
        let call = args.data(name)?.to_json();
        Some(Self {
            id: call["id"].as_str()?.to_owned(),
            input: call["input"].clone(),
        })
    }

    /// The call's input with `fields` added where the command that runs reads them.
    pub(crate) fn with(&self, fields: &[(&str, Value)]) -> Value {
        let mut input = self.input.clone();
        let target = match self.id.as_str() {
            "machines.call" | "machines.watch" => input.get_mut("input"),
            _ => Some(&mut input),
        };
        if let Some(Value::Object(target)) = target {
            for (name, value) in fields {
                target.insert((*name).to_owned(), value.clone());
            }
        }
        input
    }

    pub(crate) fn invoke(&self, id: String, fields: &[(&str, Value)]) -> Value {
        json!({
            "id": id,
            "method": "command.invoke",
            "params": {"id": self.id, "input": self.with(fields)},
        })
    }

    pub(crate) fn subscribe(&self, fields: &[(&str, Value)]) -> Value {
        json!({
            "id": SUBSCRIPTION,
            "method": "stream.subscribe",
            "params": {"id": self.id, "input": self.with(fields)},
        })
    }
}

/// The kernel a surface follows.
#[derive(Clone, Default, PartialEq)]
pub(crate) struct Source {
    pub(crate) socket: PathBuf,
    pub(crate) home: PathBuf,
}

thread_local! {
    static SOURCE: RefCell<Source> = RefCell::default();
}

pub(crate) fn source() -> Source {
    SOURCE.with_borrow(Clone::clone)
}

pub(crate) fn set_source(socket: &Path, home: Option<&Path>) {
    SOURCE.with_borrow_mut(|source| {
        if source.socket != socket {
            *source = Source {
                socket: socket.to_owned(),
                home: home
                    .map(Path::to_owned)
                    .or_else(|| std::env::var_os("UNBLOCK_HOME").map(PathBuf::from))
                    .unwrap_or_default(),
            };
        }
    });
}

#[derive(Debug)]
struct StreamFailed(String);

impl std::fmt::Display for StreamFailed {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for StreamFailed {}

/// What a frame of the followed stream says.
pub(crate) enum Heard<'a> {
    Items(Vec<&'a Data>),
    /// The kernel refused the stream, so asking again would not help.
    Refused(Option<String>),
}

/// Reads a frame of the subscription, taking each item out of a linked machine's envelope. An
/// error means the stream is gone for now.
pub(crate) fn heard(frame: &Data) -> io::Result<Heard<'_>> {
    if !matches!(frame.get("chunk"), Data::Bool(true)) {
        let error = frame.get("error");
        if refused(error) {
            return Ok(Heard::Refused(reason(error)));
        }
        return Err(match reason(error) {
            Some(reason) => io::Error::other(StreamFailed(reason)),
            None => io::ErrorKind::ConnectionReset.into(),
        });
    }
    let Data::List(items) = frame.get("result") else {
        return Ok(Heard::Items(Vec::new()));
    };
    let items = items.iter().map(|sequenced| {
        let item = sequenced.get("item");
        if item.get("away").as_str().is_some() {
            return Err(io::ErrorKind::HostUnreachable.into());
        }
        Ok(match item.get("item") {
            linked @ Data::Map(_) => linked,
            _ => item,
        })
    });
    items.collect::<io::Result<_>>().map(Heard::Items)
}

pub(crate) fn acknowledge(writer: &Sender<Value>) {
    let _ =
        writer.send(json!({"method": "@effect/rpc/Ack", "params": {"requestId": SUBSCRIPTION}}));
}

fn causes(error: &Data) -> impl Iterator<Item = &Data> {
    let all = match error.get("data") {
        Data::List(causes) => causes.as_slice(),
        _ => &[],
    };
    all.iter().map(|cause| cause.get("error"))
}

fn refused(error: &Data) -> bool {
    causes(error).any(|error| {
        matches!(
            error.get("_tag").as_str(),
            Some("StreamNotAllowed" | "StreamInputInvalid")
        )
    })
}

pub(crate) fn reason(error: &Data) -> Option<String> {
    causes(error)
        .flat_map(|error| [error.get("reason"), error.get("message")])
        .find_map(|text| text.as_str().map(str::to_owned))
}

/// How a connection ended.
pub(crate) enum Next {
    Stop,
    Retry,
}

pub(crate) trait Follower {
    /// What lasts as long as one connection.
    type Connection: Default;

    fn source(&self) -> &Source;
    /// Subscribes on a connection that just opened.
    fn connected(&self, writer: Sender<Value>);
    /// Whether the surface still wants this connection.
    fn connection_wanted(&self) -> bool;
    /// Takes a frame. True ends the stream for good.
    fn receive(&self, frame: &Data, connection: &mut Self::Connection) -> io::Result<bool>;
    /// The connection is gone, `error` being what the stream said.
    fn disconnected(&self, over: bool, error: Option<String>) -> Next;
    /// Waits before the next try, less when the surface closes.
    fn rest(&self, wait: Duration) -> Next;
}

/// Follows the stream until the surface closes or the kernel refuses it.
pub(crate) fn follow<F: Follower>(follower: &F) {
    let mut wait = RETRY;
    loop {
        let began = Instant::now();
        let mut connection = F::Connection::default();
        let mut over = false;
        let outcome = UnixStream::connect(&follower.source().socket).and_then(|socket| {
            session_with_timeout(socket, HANDSHAKE_TIMEOUT, |event| {
                match event {
                    Event::Connected(writer, _) => follower.connected(writer),
                    Event::Message(frame) => over = follower.receive(&frame, &mut connection)?,
                    _ => {}
                }
                match over || !follower.connection_wanted() {
                    true => Err(io::ErrorKind::Interrupted.into()),
                    false => Ok(()),
                }
            })
        });
        let error = match outcome {
            Ok(said) => said,
            Err(failed) => failed
                .downcast::<StreamFailed>()
                .ok()
                .map(|failed| failed.0),
        };
        if matches!(follower.disconnected(over, error), Next::Stop) {
            return;
        }
        if began.elapsed() > 2 * RETRY_MOST {
            wait = RETRY;
        }
        if matches!(follower.rest(wait), Next::Stop) {
            return;
        }
        wait = (2 * wait).min(RETRY_MOST);
    }
}
