use crate::persistent::Workspace;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, Write},
    net::Shutdown,
    os::unix::net::UnixStream,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    thread,
    time::{Duration, Instant},
};

const PROTOCOL: i64 = 1;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const PONG_FRAME: &[u8] = b"{\"jsonrpc\":\"2.0\",\"method\":\"@effect/rpc/Pong\"}\n";
/// Frames read ahead of the UI's queue. Past them the session disconnects, and reconnecting resumes.
const READ_AHEAD: usize = 1024;

#[derive(Clone, Debug, Default)]
pub struct HelloInfo {
    pub protocol: i64,
    pub test_kernel: bool,
    pub version: String,
    pub machine_id: String,
    pub machine_name: Option<String>,
}

pub enum Event {
    Workspace(Workspace, Box<crate::persistent::Session>),
    Rejected(String),
    Connected(Sender<Value>, HelloInfo),
    Message(Value),
    Offline,
}

#[derive(Clone)]
enum Target {
    Local(Option<String>),
    Socket(PathBuf),
    Ready(Workspace),
}

pub struct Kernel {
    pub dispatch_at: std::cell::Cell<(u64, u64)>,
    pub dispatch_drawn: std::cell::Cell<(u64, u64)>,
    target: Target,
    events: Receiver<Event>,
    start: Option<mpsc::SyncSender<Event>>,
    pub writer: Option<Sender<Value>>,
    pub hello: Option<HelloInfo>,
    pub connected_at: Option<Instant>,
    stop: Option<Sender<()>>,
    wake: Option<rune::Waker>,
    send_failed: Arc<AtomicBool>,
}

impl Kernel {
    pub fn new(path: PathBuf) -> Self {
        Self::with_target(Target::Socket(path))
    }

    pub fn persistent(space: Option<String>) -> Self {
        Self::with_target(Target::Local(space))
    }

    fn with_target(target: Target) -> Self {
        let (start, events) = mpsc::sync_channel(64);
        Self {
            dispatch_at: Default::default(),
            dispatch_drawn: Default::default(),
            target,
            events,
            start: Some(start),
            writer: None,
            hello: None,
            connected_at: None,
            stop: None,
            wake: None,
            send_failed: Default::default(),
        }
    }

    pub fn socket_path(&self) -> &std::path::Path {
        match &self.target {
            Target::Socket(path) => path,
            Target::Ready(workspace) => &workspace.socket,
            Target::Local(_) => std::path::Path::new(""),
        }
    }

    pub fn ready(&mut self, workspace: Workspace) {
        self.target = Target::Ready(workspace);
    }

    pub fn start(&mut self, wake: rune::Waker) {
        self.start_with(wake, HANDSHAKE_TIMEOUT, Duration::from_millis(200));
    }

    fn start_with(
        &mut self,
        wake: rune::Waker,
        handshake_timeout: Duration,
        initial_delay: Duration,
    ) {
        let Some(events) = self.start.take() else {
            return;
        };
        let target = self.target.clone();
        let (stop, stopped) = mpsc::channel();
        self.stop = Some(stop);
        self.wake = Some(wake.clone());
        thread::spawn(move || {
            let emit = |event| {
                events.send(event).map_err(|_| io::ErrorKind::BrokenPipe)?;
                wake();
                Ok::<_, io::Error>(())
            };
            let reject_launch = |error: io::Error| {
                eprintln!("Could not open the local workspace: {error}");
                let message = if error.kind() == io::ErrorKind::InvalidInput {
                    error.to_string()
                } else {
                    "Couldn’t open this workspace. Check the kernel log and reopen Unblock.".into()
                };
                let _ = emit(Event::Rejected(message));
            };
            let (path, workspace) = match target {
                Target::Local(space) => match Workspace::ensure(space.as_deref()) {
                    Ok(target) => {
                        if emit(Event::Workspace(target.clone(), Box::new(target.session())))
                            .is_err()
                        {
                            return;
                        }
                        (target.socket.clone(), Some(target))
                    }
                    Err(error) => {
                        reject_launch(error);
                        return;
                    }
                },
                Target::Socket(path) => (path, None),
                Target::Ready(_) => unreachable!(),
            };
            let mut offline = false;
            let mut recoverable = false;
            let mut last_restart: Option<Instant> = None;
            let mut last_rejected: Option<String> = None;
            let mut delay = initial_delay;
            loop {
                let mut connection = UnixStream::connect(&path);
                if let Err(err) = &connection
                    && let Some(target) = &workspace
                    && recoverable
                {
                    if err.kind() == io::ErrorKind::NotFound {
                        recoverable = false;
                    } else if err.kind() == io::ErrorKind::ConnectionRefused
                        && last_restart.is_none_or(|at| at.elapsed() >= Duration::from_secs(30))
                        && matches!(stopped.try_recv(), Err(mpsc::TryRecvError::Empty))
                    {
                        last_restart = Some(Instant::now());
                        match Workspace::ensure(Some(&target.space)) {
                            Ok(restarted) if restarted.socket == path => {
                                connection = UnixStream::connect(&path)
                            }
                            Err(error) if error.kind() == io::ErrorKind::InvalidInput => {
                                reject_launch(error);
                                return;
                            }
                            Err(error) => eprintln!("Could not restart the local kernel: {error}"),
                            Ok(_) => {
                                let _ = emit(Event::Rejected(
                                    "Couldn’t restart the kernel. Reopen Unblock to retry.".into(),
                                ));
                                return;
                            }
                        }
                    }
                }
                let forward = |event| {
                    if let Event::Connected(_, hello) = &event {
                        recoverable = hello.test_kernel
                            == (std::env::var_os("UNBLOCK_TEST_KERNEL").as_deref()
                                == Some(std::ffi::OsStr::new("1")));
                        offline = false;
                    } else if matches!(&event, Event::Message(frame) if frame["id"].as_str().is_some_and(is_sidebar) && frame["chunk"] == true)
                    {
                        delay = initial_delay;
                    }
                    emit(event)
                };
                let reason = connection
                    .and_then(|socket| session_with_timeout(socket, handshake_timeout, forward))
                    .ok()
                    .flatten();
                if reason.is_some() {
                    recoverable = false;
                }
                if !offline || last_rejected != reason {
                    let event = reason.clone().map_or(Event::Offline, Event::Rejected);
                    if emit(event).is_err() {
                        break;
                    }
                    last_rejected = reason;
                    offline = true;
                }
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

    pub fn open_space(&self, current: &str, id: &str, path: &str) -> io::Result<()> {
        let socket = self
            .space_socket(current, id, path)
            .ok_or(io::ErrorKind::InvalidInput)?;
        let mut command = std::process::Command::new(std::env::current_exe()?);
        if let Target::Ready(workspace) = &self.target {
            command
                .env("UNBLOCK_HOME", &workspace.home)
                .arg("--space")
                .arg(id);
        } else {
            command.arg("--kernel-socket").arg(socket);
        }
        let mut child = command.spawn()?;
        thread::spawn(move || child.wait());
        Ok(())
    }

    fn space_socket(&self, current: &str, id: &str, path: &str) -> Option<PathBuf> {
        use sha2::{Digest, Sha256};
        let folder = std::path::Path::new(path);
        let spaces = folder.parent()?;
        if current == id || folder.file_name()? != id || spaces.file_name()? != "spaces" {
            return None;
        }
        let home = spaces.parent()?.canonicalize().ok()?;
        let socket = |name: &str| {
            let mut digest = Sha256::new();
            digest.update(home.as_os_str().as_encoded_bytes());
            if name != "default" {
                digest.update([0]);
                digest.update(name);
            }
            let mut hash = [0; 8];
            hash.copy_from_slice(&digest.finalize()[..8]);
            self.socket_path()
                .with_file_name(format!("{:016x}.sock", u64::from_be_bytes(hash)))
        };
        (socket(current) == self.socket_path()).then(|| socket(id))
    }

    pub fn send(&self, frame: Value) {
        if let Some(send) = self.sender() {
            send(frame);
        }
    }

    pub fn sender(&self) -> Option<impl FnOnce(Value) + Send + use<>> {
        let writer = self.writer.clone()?;
        let failed = Arc::clone(&self.send_failed);
        let wake = self.wake.clone();
        Some(move |frame| {
            if writer.send(frame).is_err() {
                failed.store(true, Ordering::Release);
                if let Some(wake) = wake {
                    wake();
                }
            }
        })
    }

    pub fn next(&self) -> Option<Event> {
        if self.send_failed.swap(false, Ordering::AcqRel) {
            return Some(Event::Offline);
        }
        if let Ok(event) = self.events.try_recv() {
            if let Event::Message(frame) = &event
                && frame["chunk"] == true
            {
                self.send(json!({"method":"@effect/rpc/Ack","params":{"requestId":frame["id"]}}));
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

pub fn is_sidebar(id: &str) -> bool {
    id == "1" || id.starts_with("sidebar:")
}

fn sidebar_reloading(frame: &Value) -> bool {
    if !frame["id"].as_str().is_some_and(is_sidebar) || frame["error"]["_tag"] != "Cause" {
        return false;
    }
    let Some([cause]) = frame["error"]["data"].as_array().map(Vec::as_slice) else {
        return false;
    };
    cause["_tag"] == "Fail"
        && cause["error"]["id"] == "threads.sidebar"
        && matches!(
            cause["error"]["_tag"].as_str(),
            Some("StreamEnded" | "StreamNotFound")
        )
}

#[cfg(test)]
fn session(
    write: UnixStream,
    emit: impl FnMut(Event) -> io::Result<()>,
) -> io::Result<Option<String>> {
    session_with_timeout(write, HANDSHAKE_TIMEOUT, emit)
}

fn session_with_timeout(
    mut write: UnixStream,
    handshake_timeout: Duration,
    mut emit: impl FnMut(Event) -> io::Result<()>,
) -> io::Result<Option<String>> {
    write.set_write_timeout(Some(WRITE_TIMEOUT))?;
    let mut reader = BufReader::new(write.try_clone()?);
    let hello =
        json!({"jsonrpc":"2.0", "id":"0", "method":"kernel.hello", "params":{"protocol":PROTOCOL}});
    writeln!(write, "{hello}")?;
    let deadline = Instant::now() + handshake_timeout;
    let mut line = String::new();
    let hello_info = loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or(io::ErrorKind::TimedOut)?;
        reader.get_ref().set_read_timeout(Some(remaining))?;
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        if line.trim().is_empty() {
            continue;
        }
        let reply: Value = serde_json::from_str(&line)?;
        if reply["method"] == "@effect/rpc/Ping" {
            write.write_all(PONG_FRAME)?;
            continue;
        }
        if let Some(reason) = rejection(&reply) {
            return Ok(Some(reason));
        }
        let result = &reply["result"];
        break HelloInfo {
            test_kernel: result["testKernel"] == true,
            protocol: result["protocol"].as_i64().unwrap_or(PROTOCOL),
            version: result["version"].as_str().unwrap_or_default().to_owned(),
            machine_id: result["machine"]["id"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            machine_name: result["machine"]["name"].as_str().map(str::to_owned),
        };
    };
    reader.get_ref().set_read_timeout(None)?;
    let writer = Arc::new(Mutex::new(write));
    let writer_thread = Arc::clone(&writer);
    let (tx, rx) = mpsc::channel::<Value>();
    thread::spawn(move || {
        for mut frame in rx {
            frame["jsonrpc"] = json!("2.0");
            let mut line = frame.to_string();
            line.push('\n');
            let ok = writer_thread
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .write_all(line.as_bytes())
                .is_ok();
            if !ok {
                break;
            }
        }
        let _ = writer_thread
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .shutdown(Shutdown::Both);
    });
    emit(Event::Connected(tx, hello_info))?;
    let socket = reader.get_ref().try_clone()?;
    let (frames, received) = mpsc::sync_channel(READ_AHEAD);
    thread::scope(|scope| {
        let reading = scope.spawn(move || -> io::Result<()> {
            loop {
                line.clear();
                if reader.read_line(&mut line)? == 0 {
                    return Ok(());
                }
                if line.trim().is_empty() {
                    continue;
                }
                let frame: Value = serde_json::from_str(&line)?;
                if frame["method"] == "@effect/rpc/Ping" {
                    writer
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .write_all(PONG_FRAME)?;
                    continue;
                }
                if sidebar_reloading(&frame) {
                    return reader.get_ref().shutdown(Shutdown::Both);
                }
                match frames.try_send(frame) {
                    Ok(()) => {}
                    Err(mpsc::TrySendError::Full(_)) => {
                        return reader.get_ref().shutdown(Shutdown::Both);
                    }
                    Err(mpsc::TrySendError::Disconnected(_)) => return Ok(()),
                }
            }
        });
        let forwarded = received
            .into_iter()
            .try_for_each(|frame| emit(Event::Message(frame)));
        if forwarded.is_err() {
            let _ = socket.shutdown(Shutdown::Both);
        }
        let read = reading.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        forwarded.and(read)
    })?;
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn space_windows_stay_in_the_current_home_and_socket_directory() {
        let default = PathBuf::from("runtime/8a5edab282632443.sock");
        let lab = PathBuf::from("runtime/e02e94248d210dc5.sock");
        let kernel = Kernel::new(default.clone());
        assert_eq!(
            kernel.space_socket("default", "lab", "/spaces/lab"),
            Some(lab.clone())
        );
        assert!(
            kernel
                .space_socket("default", "lab", "/spaces/other")
                .is_none()
        );
        assert!(
            kernel
                .space_socket("default", "lab", "/other/spaces/lab")
                .is_none()
        );
        assert!(
            kernel
                .space_socket("default", "default", "/spaces/default")
                .is_none()
        );
        assert_eq!(
            Kernel::new(lab).space_socket("lab", "default", "/spaces/default"),
            Some(default)
        );
    }

    #[test]
    fn sidebar_reload_reconnects_without_delivering_a_fatal_workspace_error() {
        for (id, stream, tag, reconnect) in [
            ("1", "threads.sidebar", "StreamEnded", true),
            ("1", "threads.sidebar", "StreamNotFound", true),
            ("sidebar:2", "threads.sidebar", "StreamEnded", true),
            ("sidebar:2", "threads.sidebar", "StreamNotAllowed", false),
            ("1", "threads.sidebar", "StreamNotAllowed", false),
            ("2", "threads.thread", "StreamEnded", false),
        ] {
            let (app, mut peer) = UnixStream::pair().unwrap();
            let hello = json!({"id":"0","result":{"protocol":1,"version":"1","machine":{"id":"m"},
                "caller":{"who":"person","level":"full-access","fenced":false}}});
            let failure = json!({"id":id,"error":{"_tag":"Cause","data":[
                {"_tag":"Fail","error":{"_tag":tag,"id":stream}}
            ]}});
            writeln!(peer, "{hello}\n{failure}").unwrap();
            peer.shutdown(Shutdown::Write).unwrap();
            let mut frames = Vec::new();
            let reason = session(app, |event| {
                frames.push(event);
                Ok(())
            })
            .unwrap();
            assert!(reason.is_none());
            assert!(matches!(frames[0], Event::Connected(_, _)));
            if reconnect {
                assert_eq!(
                    frames.len(),
                    1,
                    "{tag} reached the workspace as a permanent error"
                );
            } else {
                assert!(matches!(&frames[1],Event::Message(frame) if *frame==failure));
            }
        }
    }

    #[test]
    fn a_ui_that_stops_draining_still_answers_pings_and_disconnects_past_the_read_ahead() {
        let (app, mut peer) = UnixStream::pair().unwrap();
        let (entered, blocked) = mpsc::channel();
        let (release, released) = mpsc::channel::<()>();
        let running = thread::spawn(move || {
            let mut delivered = 0;
            let mut connected = None;
            let reason = session(app, |event| {
                if matches!(event, Event::Message(_)) {
                    if delivered == 0 {
                        entered.send(()).unwrap();
                        released.recv().unwrap();
                    }
                    delivered += 1;
                } else {
                    connected = Some(event);
                }
                Ok(())
            });
            (reason.unwrap(), delivered)
        });
        let hello = json!({"id":"0","result":{"protocol":1,"version":"1","machine":{"id":"m"},
            "caller":{"who":"person","level":"full-access","fenced":false}}});
        let frame = json!({"id":"2","chunk":true,"values":[1]});
        writeln!(peer, "{hello}\n{frame}").unwrap();
        blocked.recv().unwrap();
        let ping = b"{\"jsonrpc\":\"2.0\",\"method\":\"@effect/rpc/Ping\"}\n";
        peer.write_all(ping).unwrap();
        let mut answers = BufReader::new(peer.try_clone().unwrap()).lines();
        let ponged = |line: io::Result<String>| {
            line.is_ok_and(|line| line.as_bytes() == PONG_FRAME.trim_ascii_end())
        };
        assert!(answers.any(ponged));
        for _ in 0..READ_AHEAD + 8 {
            if writeln!(peer, "{frame}").is_err() {
                break;
            }
        }
        let _ = peer.write_all(ping);
        let answered_past_the_read_ahead = answers.any(ponged);
        let _ = peer.shutdown(Shutdown::Write);
        release.send(()).unwrap();

        let (reason, delivered) = running.join().unwrap();
        assert!(!answered_past_the_read_ahead);
        assert!(reason.is_none());
        assert_eq!(delivered, 1 + READ_AHEAD);
    }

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

    #[test]
    fn handshake_deadline_applies_to_silence_and_unanswered_hello_with_pings() {
        for ping in [false, true] {
            let (app, mut peer) = UnixStream::pair().unwrap();
            let (done, result) = mpsc::channel();
            thread::spawn(move || {
                let outcome = session_with_timeout(app, Duration::from_millis(80), |_| Ok(()));
                let _ = done.send(outcome.err().map(|e| e.kind()));
            });
            if ping {
                peer.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
                let mut reader = BufReader::new(peer.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let start = Instant::now();
                while start.elapsed() < Duration::from_secs(1) {
                    if peer
                        .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"@effect/rpc/Ping\"}\n")
                        .is_err()
                    {
                        break;
                    }
                    line.clear();
                    if !matches!(reader.read_line(&mut line), Ok(n) if n > 0) {
                        break;
                    }
                }
            }
            let kind = result
                .recv_timeout(Duration::from_secs(1))
                .expect("handshake hung");
            assert!(
                matches!(
                    kind,
                    Some(io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut)
                ),
                "ping={ping} got {kind:?}"
            );
        }
    }

    #[test]
    fn reconnect_reports_only_transitions_between_offline_rejected_and_connected() {
        use std::os::unix::net::UnixListener;
        let socket_path = crate::scratch_path("retry");
        let listener = UnixListener::bind(&socket_path).unwrap();
        let mut kernel = Kernel::new(socket_path.clone());
        kernel.start_with(Arc::new(|| {}), HANDSHAKE_TIMEOUT, Duration::from_millis(1));
        let (done, attempts) = mpsc::channel();
        thread::spawn(move || {
            for attempt in 0..10 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut hello = String::new();
                BufReader::new(&stream).read_line(&mut hello).unwrap();
                if matches!(attempt, 3 | 4 | 6 | 7) {
                    writeln!(stream, "{}", json!({"id":"0","result":{"protocol":2}})).unwrap();
                } else if attempt == 2 {
                    writeln!(
                        stream,
                        "{}",
                        json!({"id":"0","result":{"protocol":1,"version":"1","machine":{"id":"m"},
                    "caller":{"who":"person","level":"full-access","fenced":false}}})
                    )
                    .unwrap();
                }
            }
            let _ = done.send(());
        });
        attempts
            .recv_timeout(Duration::from_secs(3))
            .expect("missing reconnect");
        let mut events = Vec::new();
        while let Some(event) = kernel.next() {
            events.push(match event {
                Event::Connected(_, _) => "connected",
                Event::Offline => "offline",
                Event::Rejected(_) => "rejected",
                Event::Message(_) => "message",
                Event::Workspace(..) => "workspace",
            });
        }
        drop(kernel);
        std::fs::remove_file(socket_path).unwrap();
        assert_eq!(
            events,
            vec![
                "offline",
                "connected",
                "offline",
                "rejected",
                "offline",
                "rejected",
                "offline"
            ],
            "expected only transitions across unreachable and rejected sessions, got {events:?}"
        );
    }

    #[test]
    fn dropping_connected_writer_shuts_down_session_cleanly() {
        let (app, mut peer) = UnixStream::pair().unwrap();
        let (connected_tx, connected_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        thread::spawn(move || {
            let _ = session(app, |event| {
                if let Event::Connected(tx, _) = event {
                    let _ = connected_tx.send(tx);
                }
                Ok(())
            });
            let _ = done_tx.send(());
        });
        let mut peer_lines = BufReader::new(peer.try_clone().unwrap()).lines();
        let _ = peer_lines.next().unwrap().unwrap();
        writeln!(
            peer,
            "{}",
            json!({"id":"0","result":{"protocol":1,"version":"1","machine":{"id":"m"},
                "caller":{"who":"person","level":"full-access","fenced":false}}})
        )
        .unwrap();
        let writer = connected_rx
            .recv_timeout(Duration::from_millis(500))
            .expect("expected Connected event");
        drop(writer);
        done_rx
            .recv_timeout(Duration::from_millis(500))
            .expect("dropping writer must shut down socket and end session");
    }

    #[test]
    fn ping_is_answered_under_full_event_queue_backpressure() {
        let (app, mut peer) = UnixStream::pair().unwrap();
        peer.set_read_timeout(Some(Duration::from_millis(500)))
            .unwrap();
        let (events_tx, events_rx) = mpsc::sync_channel(64);
        let reader_thread = thread::spawn(move || {
            session(app, |event| {
                events_tx
                    .send(event)
                    .map_err(|_| io::ErrorKind::BrokenPipe)?;
                Ok(())
            })
        });
        let mut peer_lines = BufReader::new(peer.try_clone().unwrap()).lines();
        let hello = peer_lines.next().unwrap().unwrap();
        assert!(hello.contains("\"kernel.hello\""));
        writeln!(
            peer,
            "{}",
            json!({"id":"0","result":{"protocol":1,"version":"1","machine":{"id":"m"},
                "caller":{"who":"person","level":"full-access","fenced":false}}})
        )
        .unwrap();
        for i in 0..200 {
            writeln!(
                peer,
                "{}",
                json!({"id":format!("m{i}"),"result":{"ok":true}})
            )
            .unwrap();
        }
        writeln!(
            peer,
            "{}",
            json!({"jsonrpc":"2.0","method":"@effect/rpc/Ping"})
        )
        .unwrap();
        let pong_line = peer_lines
            .next()
            .expect("peer closed")
            .expect("Ping must be answered even when event queue is full");
        let pong: Value = serde_json::from_str(&pong_line).unwrap();
        assert_eq!(pong["method"], "@effect/rpc/Pong");
        assert_eq!(pong["jsonrpc"], "2.0");
        drop(events_rx);
        let _ = peer.shutdown(Shutdown::Both);
        let _ = reader_thread.join();
    }
}
