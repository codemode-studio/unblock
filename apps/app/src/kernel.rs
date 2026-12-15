use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, Write},
    net::Shutdown,
    os::unix::net::UnixStream,
    path::PathBuf,
    sync::mpsc::{self, Receiver, Sender},
    thread,
    time::Duration,
};

const PROTOCOL: i64 = 1;

pub enum Event {
    Rejected(String),
    Connected(Sender<Value>),
    Message(Value),
    Offline,
}

pub struct Kernel {
    pub dispatch_at: std::cell::Cell<(u64, u64)>,
    path: PathBuf,
    events: Receiver<Event>,
    start: Option<mpsc::SyncSender<Event>>,
    pub writer: Option<Sender<Value>>,
    stop: Option<Sender<()>>,
}

impl Kernel {
    pub fn new(path: PathBuf) -> Self {
        let (start, events) = mpsc::sync_channel(64);
        Self {
            dispatch_at: Default::default(),
            path,
            events,
            start: Some(start),
            writer: None,
            stop: None,
        }
    }

    pub fn start(&mut self, wake: rune::Waker) {
        let Some(events) = self.start.take() else {
            return;
        };
        let path = self.path.clone();
        let (stop, stopped) = mpsc::channel();
        self.stop = Some(stop);
        thread::spawn(move || {
            let emit = |event| {
                events.send(event).map_err(|_| io::ErrorKind::BrokenPipe)?;
                wake();
                Ok::<_, io::Error>(())
            };
            let mut offline = false;
            let mut delay = Duration::from_millis(200);
            loop {
                if let Ok(socket) = UnixStream::connect(&path) {
                    if let Ok(Some(reason)) = session(socket, emit) {
                        if emit(Event::Rejected(reason)).is_err() {
                            break;
                        }
                        offline = true;
                    } else {
                        offline = false;
                        delay = Duration::from_millis(200);
                    }
                }
                if !offline && emit(Event::Offline).is_err() {
                    break;
                }
                offline = true;
                if !matches!(
                    stopped.recv_timeout(delay),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    break;
                }
                delay = (delay * 2).min(Duration::from_secs(2));
            }
        });
    }

    pub fn next(&self) -> Option<Event> {
        while let Ok(event) = self.events.try_recv() {
            if let Event::Message(frame) = &event
                && let Some(writer) = &self.writer
            {
                if frame["method"] == "@effect/rpc/Ping" {
                    let _ = writer.send(json!({"method":"@effect/rpc/Pong"}));
                    continue;
                }
                if frame["chunk"] == true {
                    let _ = writer.send(
                        json!({"method":"@effect/rpc/Ack","params":{"requestId":frame["id"]}}),
                    );
                }
            }
            return Some(event);
        }
        None
    }
}

fn rejection(reply: &Value) -> Option<String> {
    let result = &reply["result"];
    let unsupported = reply["error"]["data"].as_array().and_then(|causes| {
        causes
            .iter()
            .map(|cause| &cause["error"])
            .find(|error| error["_tag"] == "ProtocolUnsupported")
    });
    if let Some(version) = unsupported
        .and_then(|e| e["kernel"].as_i64())
        .or_else(|| result["protocol"].as_i64())
        && version != PROTOCOL
    {
        let action = if version > PROTOCOL {
            "Update the desktop app."
        } else {
            "Update the kernel."
        };
        return Some(format!(
            "The app uses protocol {PROTOCOL} and the kernel uses {version}. {action}"
        ));
    }
    if reply["id"] != "0"
        || !reply["error"].is_null()
        || result["protocol"] != PROTOCOL
        || !result["machine"]["id"].is_string()
        || !result["version"].is_string()
    {
        return Some("Could not verify the kernel. Check the socket path.".into());
    }
    let caller = &result["caller"];
    if caller["who"] != "person"
        || caller["level"] != "full-access"
        || caller["fenced"] != false
        || !caller["device"].is_null()
    {
        return Some("Use the local kernel socket for this user.".into());
    }
    None
}

fn session(
    mut write: UnixStream,
    emit: impl Fn(Event) -> io::Result<()>,
) -> io::Result<Option<String>> {
    write.set_write_timeout(Some(Duration::from_secs(5)))?;
    let mut lines = BufReader::new(write.try_clone()?).lines();
    let hello =
        json!({"jsonrpc":"2.0", "id":"0", "method":"kernel.hello", "params":{"protocol":PROTOCOL}});
    writeln!(write, "{hello}")?;
    loop {
        let line = lines.next().ok_or(io::ErrorKind::UnexpectedEof)??;
        if line.trim().is_empty() {
            continue;
        }
        let reply: Value = serde_json::from_str(&line)?;
        if reply["method"] == "@effect/rpc/Ping" {
            writeln!(
                write,
                "{}",
                json!({"jsonrpc":"2.0","method":"@effect/rpc/Pong"})
            )?;
            continue;
        }
        if let Some(reason) = rejection(&reply) {
            return Ok(Some(reason));
        }
        break;
    }
    let (tx, rx) = mpsc::channel::<Value>();
    thread::spawn(move || {
        for mut frame in rx {
            frame["jsonrpc"] = json!("2.0");
            let mut line = frame.to_string();
            line.push('\n');
            if write.write_all(line.as_bytes()).is_err() {
                break;
            }
        }
        let _ = write.shutdown(Shutdown::Both);
    });
    emit(Event::Connected(tx))?;
    for line in lines {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        emit(Event::Message(serde_json::from_str(&line)?))?;
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incompatible_kernel_receives_only_the_local_hello() {
        for mut reply in [
            json!({"error":{"_tag":"Cause","data":[{"_tag":"Fail","error":{
                "_tag":"ProtocolUnsupported","kernel":2,"client":1
            }}]}}),
            json!({"result":{"protocol":2}}),
        ] {
            let (app, mut peer) = UnixStream::pair().unwrap();
            reply["jsonrpc"] = json!("2.0");
            reply["id"] = json!("0");
            writeln!(peer, "{reply}").unwrap();
            peer.shutdown(Shutdown::Write).unwrap();

            let reason = session(app, |_| panic!("incompatible session reached the UI")).unwrap();
            assert!(reason.unwrap().contains("Update the desktop app"));
            let mut frames = BufReader::new(peer).lines();
            let hello: Value = serde_json::from_str(&frames.next().unwrap().unwrap()).unwrap();
            assert_eq!(
                hello,
                json!({
                    "jsonrpc":"2.0", "id":"0", "method":"kernel.hello", "params":{"protocol":1}
                })
            );
            assert!(frames.next().is_none());
        }
    }
}
