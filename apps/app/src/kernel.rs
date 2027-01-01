use crate::persistent::Workspace;
use rune::time::Instant;
use rune_psychoscript::Data;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, Write},
    net::Shutdown,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    thread,
    time::Duration,
};

#[cfg(target_arch = "wasm32")]
use crate::web::net::UnixStream;
#[cfg(unix)]
use std::os::unix::net::UnixStream;

const PROTOCOL: i64 = 1;
pub(crate) const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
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

struct Scope {
    key: String,
    out: Sender<Value>,
    replies: Receiver<Reply>,
    issued: Vec<String>,
    closed: Arc<AtomicBool>,
}

enum Reply {
    Frame(Data),
    Ended(String),
}

enum Attach {
    Running(PathBuf),
    Start {
        home: PathBuf,
        id: String,
        socket: PathBuf,
    },
}

pub(crate) struct SwitchTarget {
    pub home: PathBuf,
    attach: Attach,
}

pub enum Event {
    Workspace(Workspace, Box<crate::persistent::Session>),
    Rejected(String),
    Connected(Sender<Value>, HelloInfo),
    Message(Data),
    Offline,
}

#[derive(Clone)]
enum Target {
    Local(Option<String>),
    Socket(PathBuf),
    Ready(Workspace),
}

pub struct Kernel {
    pub dispatch_at: std::cell::Cell<[u64; 3]>,
    pub dispatch_drawn: std::cell::Cell<[u64; 3]>,
    target: Target,
    events: Receiver<Event>,
    start: Option<mpsc::SyncSender<Event>>,
    pub writer: Option<Sender<Value>>,
    pub hello: Option<HelloInfo>,
    pub connected_at: Option<Instant>,
    stop: Option<Sender<()>>,
    wake: Option<rune::Waker>,
    send_failed: Arc<AtomicBool>,
    restarting: std::cell::Cell<bool>,
    scope: std::cell::RefCell<Option<Scope>>,
    local: std::cell::RefCell<std::collections::VecDeque<Value>>,
}

impl Drop for Kernel {
    fn drop(&mut self) {
        self.close_scope();
    }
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
            restarting: Default::default(),
            scope: Default::default(),
            local: Default::default(),
        }
    }

    pub fn socket_path(&self) -> &std::path::Path {
        match &self.target {
            Target::Socket(path) => path,
            Target::Ready(workspace) => &workspace.socket,
            Target::Local(_) => std::path::Path::new(""),
        }
    }

    /// The kernel's home, when this window started or found it there.
    pub(crate) fn home(&self) -> Option<&std::path::Path> {
        match &self.target {
            Target::Ready(workspace) => Some(&workspace.home),
            _ => None,
        }
    }

    /// Where this window's browser keeps what its pages store, apart from other spaces'.
    pub(crate) fn browser_folder(&self) -> Option<PathBuf> {
        match &self.target {
            Target::Ready(workspace) => Some(browser_folder_of(&workspace.home, &workspace.space)),
            Target::Socket(path) => Some(path.with_extension("browser")),
            Target::Local(_) => None,
        }
    }

    /// Where another space's kernel listens, and the folder a window of it keeps its browser in.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn other_browser(
        &self,
        current: &str,
        id: &str,
        path: &str,
    ) -> Option<(crate::surface_link::Source, PathBuf)> {
        let SwitchTarget { home, attach } = self.resolve_switch(current, id, path)?;
        let (socket, home, folder) = match attach {
            Attach::Start { home, id, socket } => {
                let folder = browser_folder_of(&home, &id);
                (socket, home, folder)
            }
            Attach::Running(socket) => {
                let folder = socket.with_extension("browser");
                (socket, home, folder)
            }
        };
        Some((crate::surface_link::Source { socket, home }, folder))
    }

    pub(crate) fn direct_socket(&self) -> Option<&std::path::Path> {
        match &self.target {
            Target::Socket(path) => Some(path),
            _ => None,
        }
    }

    pub fn ready(&mut self, workspace: Workspace) {
        self.target = Target::Ready(workspace);
    }

    /// Closes this connection to the kernel, which opens a new one as it does after any disconnect.
    /// Frames still queued from the closed one are dropped.
    pub fn restart_session(&mut self) {
        self.restarting.set(self.writer.take().is_some());
        self.close_scope();
        self.hello = None;
        self.connected_at = None;
    }

    pub(crate) fn wake(&self) -> Option<rune::Waker> {
        self.wake.clone()
    }

    pub fn start(&mut self, wake: rune::Waker) {
        self.start_with(wake, HANDSHAKE_TIMEOUT, Duration::from_millis(200));
    }

    pub(crate) fn start_switch(&self, target: SwitchTarget, wake: rune::Waker) -> Self {
        let mut kernel = Self::with_target(match &target.attach {
            Attach::Running(socket) => Target::Socket(socket.clone()),
            Attach::Start { id, .. } => Target::Local(Some(id.clone())),
        });
        let events = kernel.start.take().unwrap();
        let (stop, stopped) = mpsc::channel();
        kernel.stop = Some(stop);
        kernel.wake = Some(wake.clone());
        let expected_home = target.home;
        let attach = target.attach;
        thread::spawn(move || {
            let emit = |event| {
                events.send(event).map_err(|_| io::ErrorKind::BrokenPipe)?;
                wake();
                Ok::<_, io::Error>(())
            };
            let (path, workspace) = match attach {
                Attach::Running(socket) => (socket, None),
                Attach::Start { home, id, socket } => {
                    match Workspace::ensure_in(Some(&home), Some(&id)) {
                        Ok(started)
                            if started.space == id
                                && started.socket == socket
                                && started
                                    .home
                                    .canonicalize()
                                    .is_ok_and(|canonical| canonical == expected_home) =>
                        {
                            (socket, Some(started))
                        }
                        Ok(_) => {
                            let _ = emit(Event::Rejected(
                                "Couldn’t verify this space’s kernel. Reopen Unblock to retry."
                                    .into(),
                            ));
                            return;
                        }
                        Err(error) => {
                            eprintln!("Could not start the {id} space: {error}");
                            let _ = emit(Event::Rejected(
                                "Couldn’t open the space. Check that it’s running on this machine."
                                    .into(),
                            ));
                            return;
                        }
                    }
                }
            };
            if !matches!(stopped.try_recv(), Err(mpsc::TryRecvError::Empty)) {
                return;
            }
            run_connection_loop(
                path,
                workspace,
                stopped,
                HANDSHAKE_TIMEOUT,
                Duration::from_millis(200),
                true,
                emit,
            );
        });
        kernel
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
            let emit = move |event| {
                events.send(event).map_err(|_| io::ErrorKind::BrokenPipe)?;
                wake();
                Ok::<_, io::Error>(())
            };
            let rejecting = emit.clone();
            let reject_launch = move |error: io::Error| {
                eprintln!("Could not open the local workspace: {error}");
                let message = if error.kind() == io::ErrorKind::InvalidInput {
                    error.to_string()
                } else {
                    "Couldn’t open this workspace. Check the kernel log and reopen Unblock.".into()
                };
                let _ = rejecting(Event::Rejected(message));
            };
            let (path, workspace) = match target {
                Target::Local(space) => match Workspace::open(space.as_deref()) {
                    Ok((target, launch)) => {
                        if emit(Event::Workspace(target.clone(), Box::new(target.session())))
                            .is_err()
                        {
                            return;
                        }
                        if let Some(launch) = launch {
                            thread::spawn(move || {
                                if let Err(error) = launch.join().unwrap() {
                                    reject_launch(error);
                                }
                            });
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
            run_connection_loop(
                path,
                workspace,
                stopped,
                handshake_timeout,
                initial_delay,
                false,
                emit,
            );
        });
    }

    pub fn open_space(
        &self,
        current: &str,
        id: &str,
        path: &str,
        session: Option<&std::path::Path>,
    ) -> io::Result<()> {
        let target = self
            .resolve_switch(current, id, path)
            .ok_or(io::ErrorKind::InvalidInput)?;
        let mut command = std::process::Command::new(std::env::current_exe()?);
        match target.attach {
            Attach::Start { home, id, .. } => {
                command.env("UNBLOCK_HOME", home).arg("--space").arg(id);
            }
            Attach::Running(socket) => {
                command.arg("--kernel-socket").arg(socket);
                if let Some(session) = session {
                    command.arg("--session").arg(session);
                }
            }
        }
        let mut child = command.spawn()?;
        thread::spawn(move || child.wait());
        Ok(())
    }

    pub(crate) fn resolve_switch(
        &self,
        current: &str,
        id: &str,
        path: &str,
    ) -> Option<SwitchTarget> {
        if !is_space_id(id) {
            return None;
        }
        let (home, socket) = self.space_home(current, id, path)?;
        let attach = match &self.target {
            Target::Socket(_) => Attach::Running(socket),
            Target::Ready(workspace) => {
                if workspace.space != current || workspace.home.canonicalize().ok()? != home {
                    return None;
                }
                Attach::Start {
                    home: workspace.home.clone(),
                    id: id.to_owned(),
                    socket,
                }
            }
            Target::Local(_) => return None,
        };
        Some(SwitchTarget { home, attach })
    }

    fn space_home(&self, current: &str, id: &str, path: &str) -> Option<(PathBuf, PathBuf)> {
        let folder = std::path::Path::new(path);
        let spaces = folder.parent()?;
        if current == id || folder.file_name()? != id || spaces.file_name()? != "spaces" {
            return None;
        }
        let home = spaces.parent()?.canonicalize().ok()?;
        let socket = |name| self.socket_path().with_file_name(socket_name(&home, name));
        if socket(current) != self.socket_path() {
            return None;
        }
        let socket = socket(id);
        Some((home, socket))
    }

    pub fn send(&self, mut frame: Value) {
        if self.wake.is_some()
            && let Some(space) = frame
                .as_object_mut()
                .and_then(|frame| frame.remove("space"))
        {
            self.send_scoped(space, frame);
        } else if let Some(send) = self.sender() {
            send(frame);
        }
    }

    pub fn sender(&self) -> Option<impl FnOnce(Value) + Send + use<>> {
        let writer = self.writer.clone()?;
        let failed = Arc::clone(&self.send_failed);
        let wake = self.wake.clone();
        Some(move |frame: Value| {
            if wake.is_some() && frame.get("space").is_some() {
                return;
            }
            if writer.send(frame).is_err() {
                failed.store(true, Ordering::Release);
                if let Some(wake) = wake {
                    wake();
                }
            }
        })
    }

    fn send_scoped(&self, space: Value, frame: Value) {
        let id = frame["id"].as_str().map(str::to_owned);
        if space.is_object() {
            self.close_scope();
            let Some(key) = id else {
                return;
            };
            match self.attach(&space) {
                Some(attach) => self.open_scope(key, attach, frame),
                None => self.fail(&key, "This space isn’t in the current workspace."),
            }
            return;
        }
        let mut scope = self.scope.borrow_mut();
        let Some(live) = scope
            .as_mut()
            .filter(|scope| space == scope.key.as_str() && !scope.closed.load(Ordering::Acquire))
        else {
            drop(scope);
            if let Some(id) = id {
                self.fail(&id, "This space is no longer connected. Select it again.");
            }
            return;
        };
        if frame["method"] == "@effect/rpc/Interrupt" {
            if frame["params"]["requestId"] == live.key.as_str() {
                drop(scope);
                return self.close_scope();
            }
        } else {
            live.issued.extend(id);
        }
        let _ = live.out.send(frame);
    }

    fn attach(&self, space: &Value) -> Option<Attach> {
        self.resolve_switch(
            space["current"].as_str()?,
            space["id"].as_str()?,
            space["path"].as_str()?,
        )
        .map(|target| target.attach)
    }

    fn open_scope(&self, key: String, attach: Attach, frame: Value) {
        let Some(wake) = self.wake.clone() else {
            return;
        };
        let (out, outgoing) = mpsc::channel();
        let (reply, replies) = mpsc::sync_channel(64);
        let closed = Arc::new(AtomicBool::new(false));
        let _ = out.send(frame);
        *self.scope.borrow_mut() = Some(Scope {
            key: key.clone(),
            out,
            replies,
            issued: vec![key],
            closed: Arc::clone(&closed),
        });
        thread::spawn(move || {
            let reason = run_scope(attach, outgoing, &closed, |frame| {
                reply
                    .send(Reply::Frame(frame))
                    .map_err(|_| io::ErrorKind::BrokenPipe)?;
                wake();
                Ok(())
            });
            if !closed.swap(true, Ordering::AcqRel) && reply.send(Reply::Ended(reason)).is_ok() {
                wake();
            }
        });
    }

    fn close_scope(&self) {
        if let Some(scope) = self.scope.borrow_mut().take() {
            scope.closed.store(true, Ordering::Release);
        }
    }

    fn fail(&self, id: &str, message: &str) {
        self.local
            .borrow_mut()
            .push_back(json!({"id": id, "error": {"_tag": "Cause", "data": [
                {"_tag": "Fail", "error": {"_tag": "SpaceUnavailable", "message": message}}
            ]}}));
        if let Some(wake) = &self.wake {
            wake();
        }
    }

    fn next_scoped(&self) -> Option<Data> {
        loop {
            if let Some(frame) = self.local.borrow_mut().pop_front() {
                return Some(Data::from_json(&frame));
            }
            let mut slot = self.scope.borrow_mut();
            let scope = slot.as_mut()?;
            let reason = match scope.replies.try_recv() {
                Ok(Reply::Frame(frame)) => {
                    let Some(at) = frame
                        .get("id")
                        .as_str()
                        .and_then(|id| scope.issued.iter().position(|issued| issued == id))
                    else {
                        continue;
                    };
                    if is_chunk(&frame) {
                        let _ = scope.out.send(
                            json!({"method":"@effect/rpc/Ack","params":{"requestId":frame.get("id").as_str()}}),
                        );
                    } else {
                        scope.issued.remove(at);
                    }
                    return Some(frame);
                }
                Err(mpsc::TryRecvError::Empty) => return None,
                Ok(Reply::Ended(reason)) => reason,
                Err(mpsc::TryRecvError::Disconnected) => {
                    "Lost the connection to this space. Select it again to reconnect.".into()
                }
            };
            let issued = slot.take().map(|scope| scope.issued).unwrap_or_default();
            drop(slot);
            for id in issued {
                self.fail(&id, &reason);
            }
        }
    }

    pub fn next(&self) -> Option<Event> {
        if self.send_failed.swap(false, Ordering::AcqRel) {
            self.close_scope();
            return Some(Event::Offline);
        }
        while let Ok(event) = self.events.try_recv() {
            match &event {
                Event::Message(_) if self.restarting.get() => continue,
                Event::Message(frame) if is_chunk(frame) => {
                    self.send(
                        json!({"method":"@effect/rpc/Ack","params":{"requestId":frame.get("id").as_str()}}),
                    );
                }
                Event::Message(_) | Event::Workspace(..) => {}
                Event::Offline | Event::Rejected(_) | Event::Connected(..) => {
                    self.restarting.set(false);
                    self.close_scope();
                }
            }
            return Some(event);
        }
        self.next_scoped().map(Event::Message)
    }
}

fn run_connection_loop(
    path: PathBuf,
    workspace: Option<Workspace>,
    stopped: Receiver<()>,
    handshake_timeout: Duration,
    initial_delay: Duration,
    fail_fast_initial: bool,
    emit: impl Fn(Event) -> io::Result<()>,
) {
    let mut offline = false;
    let mut recoverable = false;
    let mut ever_connected = !fail_fast_initial;
    let mut last_restart: Option<Instant> = None;
    let mut last_rejected: Option<String> = None;
    let mut delay = initial_delay;
    let mut unreachable_since: Option<Instant> = None;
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
                match Workspace::ensure_in(Some(&target.home), Some(&target.space)) {
                    Ok(restarted) if restarted.socket == path => {
                        connection = UnixStream::connect(&path)
                    }
                    Err(error) if error.kind() == io::ErrorKind::InvalidInput => {
                        eprintln!("Could not open the local workspace: {error}");
                        let _ = emit(Event::Rejected(error.to_string()));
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
                if !ever_connected {
                    ever_connected = true;
                    if let Some(target) = &workspace {
                        emit(Event::Workspace(target.clone(), Box::new(target.session())))?;
                    }
                }
                recoverable = hello.test_kernel
                    == (std::env::var_os("UNBLOCK_TEST_KERNEL").as_deref()
                        == Some(std::ffi::OsStr::new("1")));
                offline = false;
                unreachable_since = None;
            } else if matches!(&event, Event::Message(frame) if frame.get("id").as_str().is_some_and(is_sidebar) && is_chunk(frame))
            {
                delay = initial_delay;
            }
            emit(event)
        };
        let reason = connection
            .and_then(|socket| session_with_timeout(socket, handshake_timeout, forward))
            .ok()
            .flatten();
        if !ever_connected {
            let event = reason.map_or(Event::Offline, Event::Rejected);
            let _ = emit(event);
            return;
        }
        if reason.is_some() {
            recoverable = false;
        }
        let since = *unreachable_since.get_or_insert_with(Instant::now);
        let reason = reason.or_else(|| {
            (since.elapsed() >= handshake_timeout)
                .then(|| "Unblock’s kernel isn’t answering. Trying again until it does.".into())
        });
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
}

fn run_scope(
    attach: Attach,
    outgoing: Receiver<Value>,
    closed: &Arc<AtomicBool>,
    deliver: impl FnMut(Data) -> io::Result<()>,
) -> String {
    let socket = match attach {
        Attach::Running(socket) => socket,
        Attach::Start { home, id, socket } => {
            let expected = home.canonicalize().ok();
            match Workspace::ensure_in(Some(&home), Some(&id)) {
                Ok(started)
                    if started.space == id
                        && started.socket == socket
                        && expected.is_some()
                        && started.home.canonicalize().ok() == expected =>
                {
                    socket
                }
                Ok(_) => {
                    return "Couldn’t verify this space’s kernel. Reopen Unblock to retry.".into();
                }
                Err(error) if error.kind() == io::ErrorKind::InvalidInput => {
                    return error.to_string();
                }
                Err(error) => {
                    eprintln!("Could not start the {id} space: {error}");
                    return "Couldn’t start this space. Check its kernel log and select it again."
                        .into();
                }
            }
        }
    };
    if closed.load(Ordering::Acquire) {
        return String::new();
    }
    let mut outgoing = Some(outgoing);
    let mut deliver = deliver;
    let ended = UnixStream::connect(&socket).and_then(|stream| {
        session_with_timeout(stream, HANDSHAKE_TIMEOUT, |event| match event {
            Event::Connected(writer, _) => {
                if let Some(outgoing) = outgoing.take() {
                    let closed = Arc::clone(closed);
                    thread::spawn(move || {
                        for frame in outgoing {
                            if closed.load(Ordering::Acquire) || writer.send(frame).is_err() {
                                break;
                            }
                        }
                    });
                }
                Ok(())
            }
            Event::Message(frame) => deliver(frame),
            _ => Ok(()),
        })
    });
    match ended {
        Ok(Some(reason)) => reason,
        _ if outgoing.is_some() => {
            "Couldn’t reach this space’s kernel. Start it and select the space again.".into()
        }
        _ => "Lost the connection to this space. Select it again to reconnect.".into(),
    }
}

fn is_space_id(id: &str) -> bool {
    id.len() <= 64
        && id.starts_with(|c: char| c.is_ascii_lowercase())
        && !id.ends_with('-')
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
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

fn browser_folder_of(home: &std::path::Path, space: &str) -> PathBuf {
    home.join("spaces").join(space).join("browser")
}

pub(crate) fn socket_name(home: &std::path::Path, space: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    digest.update(home.as_os_str().as_encoded_bytes());
    if space != "default" {
        digest.update([0]);
        digest.update(space);
    }
    let mut hash = [0; 8];
    hash.copy_from_slice(&digest.finalize()[..8]);
    format!("{:016x}.sock", u64::from_be_bytes(hash))
}

pub fn is_sidebar(id: &str) -> bool {
    id == "1" || id.starts_with("sidebar:")
}

fn is_chunk(frame: &Data) -> bool {
    matches!(frame.get("chunk"), Data::Bool(true))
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

/// macOS refuses options with `EINVAL` once the peer has closed, though what it sent can still be read.
fn set_read_timeout(socket: &UnixStream, timeout: Option<Duration>) -> io::Result<()> {
    match socket.set_read_timeout(timeout) {
        Err(error) if error.kind() == io::ErrorKind::InvalidInput => Ok(()),
        result => result,
    }
}

#[cfg(test)]
fn session(
    write: UnixStream,
    emit: impl FnMut(Event) -> io::Result<()>,
) -> io::Result<Option<String>> {
    session_with_timeout(write, HANDSHAKE_TIMEOUT, emit)
}

pub(crate) fn session_with_timeout(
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
        set_read_timeout(reader.get_ref(), Some(remaining))?;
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
    set_read_timeout(reader.get_ref(), None)?;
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
                    let _ = reader.get_ref().shutdown(Shutdown::Both);
                    return Ok(());
                }
                match frames.try_send(frame) {
                    Ok(()) => {}
                    Err(mpsc::TrySendError::Full(_)) => {
                        let _ = reader.get_ref().shutdown(Shutdown::Both);
                        return Ok(());
                    }
                    Err(mpsc::TrySendError::Disconnected(_)) => return Ok(()),
                }
            }
        });
        let forwarded = received
            .into_iter()
            .try_for_each(|frame| emit(Event::Message(Data::from_json(&frame))));
        if forwarded.is_err() {
            let _ = socket.shutdown(Shutdown::Both);
        }
        let read = reading
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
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
            kernel.space_home("default", "lab", "/spaces/lab"),
            Some((PathBuf::from("/"), lab.clone()))
        );
        assert!(
            kernel
                .space_home("default", "lab", "/spaces/other")
                .is_none()
        );
        assert!(
            kernel
                .space_home("default", "lab", "/other/spaces/lab")
                .is_none()
        );
        assert!(
            kernel
                .space_home("default", "default", "/spaces/default")
                .is_none()
        );
        assert_eq!(
            Kernel::new(lab).space_home("lab", "default", "/spaces/default"),
            Some((PathBuf::from("/"), default))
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
                assert!(matches!(&frames[1],Event::Message(frame) if frame.to_json()==failure));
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
    fn a_kernel_that_stays_away_is_reported_once() {
        let mut kernel = Kernel::new(crate::scratch_path("away"));
        let (wake, woken) = mpsc::channel();
        kernel.start_with(
            Arc::new(move || {
                let _ = wake.send(());
            }),
            Duration::from_millis(20),
            Duration::from_millis(1),
        );
        let mut events = Vec::new();
        while events.len() < 2 {
            woken
                .recv_timeout(Duration::from_secs(3))
                .expect("the kernel was never reported away");
            events.extend(std::iter::from_fn(|| kernel.next()));
        }
        assert!(matches!(events[0], Event::Offline));
        assert!(
            matches!(&events[1], Event::Rejected(reason) if reason.contains("isn’t answering"))
        );
        assert!(woken.recv_timeout(Duration::from_millis(100)).is_err());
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

    use std::os::unix::net::UnixListener;

    struct Peer(BufReader<UnixStream>);

    impl Peer {
        fn accept(listener: &UnixListener) -> Self {
            let mut peer = Peer::connected(listener);
            assert_eq!(peer.read().unwrap()["method"], "kernel.hello");
            peer.write(
                json!({"id":"0","result":{"protocol":1,"version":"1","machine":{"id":"m"},
                "caller":{"who":"person","level":"full-access","fenced":false}}}),
            );
            peer
        }

        fn connected(listener: &UnixListener) -> Self {
            let listener = listener.try_clone().unwrap();
            let (accepted, stream) = mpsc::channel();
            thread::spawn(move || {
                let _ = accepted.send(listener.accept().map(|(stream, _)| stream));
            });
            let stream = stream
                .recv_timeout(Duration::from_secs(5))
                .expect("nothing connected")
                .unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            Peer(BufReader::new(stream))
        }

        fn read(&mut self) -> Option<Value> {
            let mut line = String::new();
            (self.0.read_line(&mut line).unwrap() > 0).then(|| serde_json::from_str(&line).unwrap())
        }

        fn write(&mut self, frame: Value) {
            writeln!(self.0.get_mut(), "{frame}").unwrap();
        }
    }

    struct Scoped {
        dir: PathBuf,
        home: PathBuf,
        kernel: Kernel,
        wakes: Receiver<()>,
        main: Peer,
    }

    impl Scoped {
        fn connect(name: &str) -> Self {
            let dir = crate::scratch_path(name);
            std::fs::create_dir_all(dir.join("home/spaces")).unwrap();
            let home = dir.join("home").canonicalize().unwrap();
            let socket = dir.join(socket_name(&home, "default"));
            let listener = UnixListener::bind(&socket).unwrap();
            let mut kernel = Kernel::new(socket);
            let (woke, wakes) = mpsc::channel();
            kernel.start_with(
                Arc::new(move || {
                    let _ = woke.send(());
                }),
                HANDSHAKE_TIMEOUT,
                Duration::from_millis(1),
            );
            let main = Peer::accept(&listener);
            let mut scoped = Scoped {
                dir,
                home,
                kernel,
                wakes,
                main,
            };
            match scoped.event() {
                Event::Connected(writer, _) => scoped.kernel.writer = Some(writer),
                _ => panic!("expected the main session"),
            }
            scoped
        }

        fn listen(&self, space: &str) -> UnixListener {
            UnixListener::bind(self.dir.join(socket_name(&self.home, space))).unwrap()
        }

        fn open(&self, key: &str, id: &str, path: &str) {
            self.kernel.send(json!({
                "id": key,
                "space": {"current": "default", "id": id, "path": path},
                "method": "stream.subscribe",
                "params": {"id": "settings.changes", "input": {}},
            }));
        }

        fn path(&self, id: &str) -> String {
            self.home.join("spaces").join(id).display().to_string()
        }

        fn event(&self) -> Event {
            loop {
                if let Some(event) = self.kernel.next() {
                    return event;
                }
                self.wakes
                    .recv_timeout(Duration::from_secs(5))
                    .expect("no kernel event");
            }
        }

        fn message(&self) -> Value {
            match self.event() {
                Event::Message(frame) => frame.to_json(),
                _ => panic!("expected a message"),
            }
        }

        fn failed(&self, id: &str) {
            let frame = self.message();
            assert_eq!(frame["id"], id, "{frame}");
            assert_eq!(frame["error"]["data"][0]["_tag"], "Fail", "{frame}");
            assert!(frame["error"]["data"][0]["error"]["message"].is_string());
        }

        fn main_receives(&mut self, id: &str) {
            self.kernel.send(json!({"id": id, "method": "command.run"}));
            assert_eq!(self.main.read().unwrap()["id"], id);
        }
    }

    impl Drop for Scoped {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn scoped_frames_reach_only_the_selected_space_and_only_issued_replies_return() {
        let mut scoped = Scoped::connect("scope-route");
        let lab = scoped.listen("lab");
        scoped.open("pages:1", "lab", &scoped.path("lab"));
        let mut peer = Peer::accept(&lab);
        assert_eq!(
            peer.read().unwrap(),
            json!({"jsonrpc":"2.0","id":"pages:1","method":"stream.subscribe",
                "params":{"id":"settings.changes","input":{}}})
        );
        scoped.kernel.send(
            json!({"id":"pages:2","space":"pages:1","method":"command.run",
            "params":{"id":"settings.set"}}),
        );
        assert_eq!(
            peer.read().unwrap(),
            json!({"jsonrpc":"2.0","id":"pages:2","method":"command.run","params":{"id":"settings.set"}})
        );
        scoped.main_receives("5");

        for frame in [
            json!({"id":"1","chunk":true,"values":["forged sidebar"]}),
            json!({"id":"5","result":"forged main reply"}),
            json!({"id":"pages:1","chunk":true,"values":[1]}),
            json!({"id":"pages:2","result":{"ok":true}}),
            json!({"id":"pages:2","result":"after its exit"}),
            json!({"id":"pages:1","chunk":true,"values":[2]}),
        ] {
            peer.write(frame);
        }
        assert_eq!(scoped.message()["values"], json!([1]));
        assert_eq!(
            peer.read().unwrap(),
            json!({"jsonrpc":"2.0","method":"@effect/rpc/Ack","params":{"requestId":"pages:1"}})
        );
        assert_eq!(scoped.message()["result"], json!({"ok":true}));
        assert_eq!(scoped.message()["values"], json!([2]));

        scoped.kernel.send(json!({"method":"@effect/rpc/Interrupt",
            "params":{"requestId":"pages:1"},"space":"pages:1"}));
        while let Some(frame) = peer.read() {
            assert_eq!(frame["method"], "@effect/rpc/Ack", "{frame}");
        }
        scoped
            .kernel
            .send(json!({"id":"pages:3","space":"pages:1","method":"command.run"}));
        scoped.failed("pages:3");
        scoped.main_receives("6");
        assert!(scoped.kernel.next().is_none());
    }

    #[test]
    fn an_unavailable_or_invalid_space_fails_only_its_scope() {
        let mut scoped = Scoped::connect("scope-fail");
        scoped.open("pages:1", "lab", &scoped.path("lab"));
        scoped.failed("pages:1");
        scoped
            .kernel
            .send(json!({"id":"pages:2","space":"pages:1","method":"command.run"}));
        scoped.failed("pages:2");
        scoped
            .kernel
            .send(json!({"id":"pages:3","space":"pages:9","method":"command.run"}));
        scoped.failed("pages:3");

        let lab = scoped.listen("lab");
        let flag = scoped.listen("--help");
        let elsewhere = scoped.dir.join("other/spaces/lab");
        std::fs::create_dir_all(&elsewhere).unwrap();
        for (key, id, path) in [
            ("pages:4", "..", scoped.path("..")),
            ("pages:5", "--help", scoped.path("--help")),
            ("pages:6", "lab", elsewhere.display().to_string()),
            ("pages:7", "default", scoped.path("default")),
            ("pages:8", "Lab", scoped.path("Lab")),
        ] {
            scoped.open(key, id, &path);
            scoped.failed(key);
        }
        flag.set_nonblocking(true).unwrap();
        assert!(flag.accept().is_err(), "a flag-shaped space was dialed");
        scoped.open("pages:10", "lab", &scoped.path("lab"));
        let mut peer = Peer::accept(&lab);
        assert_eq!(peer.read().unwrap()["id"], "pages:10");
        scoped.main_receives("7");
    }

    #[test]
    fn replacing_a_scope_closes_it_and_drops_its_late_replies() {
        let scoped = Scoped::connect("scope-replace");
        let lab = scoped.listen("lab");
        scoped.open("pages:1", "lab", &scoped.path("lab"));
        let mut first = Peer::accept(&lab);
        assert_eq!(first.read().unwrap()["id"], "pages:1");
        scoped.open("pages:2", "lab", &scoped.path("lab"));
        let mut second = Peer::accept(&lab);
        assert_eq!(second.read().unwrap()["id"], "pages:2");
        assert!(
            first.read().is_none(),
            "the replaced scope stayed connected"
        );
        let _ = writeln!(
            first.0.get_mut(),
            "{}",
            json!({"id":"pages:1","result":"late"})
        );
        second.write(json!({"id":"pages:2","chunk":true,"values":["current"]}));
        assert_eq!(scoped.message()["id"], "pages:2");
    }

    #[test]
    fn a_companion_that_drops_or_refuses_fails_its_open_requests_once() {
        let mut scoped = Scoped::connect("scope-drop");
        let lab = scoped.listen("lab");
        scoped.open("pages:1", "lab", &scoped.path("lab"));
        let mut peer = Peer::accept(&lab);
        assert_eq!(peer.read().unwrap()["id"], "pages:1");
        scoped
            .kernel
            .send(json!({"id":"pages:2","space":"pages:1","method":"command.run"}));
        assert_eq!(peer.read().unwrap()["id"], "pages:2");
        drop(peer);
        scoped.failed("pages:1");
        scoped.failed("pages:2");
        assert!(scoped.kernel.next().is_none());

        scoped.open("pages:3", "lab", &scoped.path("lab"));
        let mut refusing = Peer::connected(&lab);
        assert_eq!(refusing.read().unwrap()["method"], "kernel.hello");
        refusing.write(
            json!({"id":"0","result":{"protocol":1,"version":"1","machine":{"id":"m"},
            "caller":{"who":"person","level":"read-only","fenced":false}}}),
        );
        let frame = scoped.message();
        assert_eq!(frame["id"], "pages:3");
        assert_eq!(
            frame["error"]["data"][0]["error"]["message"],
            "Use the local kernel socket for this user."
        );
        scoped.main_receives("8");
    }

    #[test]
    fn main_offline_closes_the_scope_without_reporting_it() {
        let scoped = Scoped::connect("scope-offline");
        let lab = scoped.listen("lab");
        scoped.open("pages:1", "lab", &scoped.path("lab"));
        let mut peer = Peer::accept(&lab);
        assert_eq!(peer.read().unwrap()["id"], "pages:1");
        scoped.main.0.get_ref().shutdown(Shutdown::Both).unwrap();
        assert!(matches!(scoped.event(), Event::Offline));
        assert!(peer.read().is_none(), "the scope outlived the main session");
    }

    #[test]
    fn an_unstarted_kernel_passes_scoped_frames_through_to_its_writer() {
        let mut kernel = Kernel::new("unused.sock".into());
        let (tx, rx) = mpsc::channel();
        kernel.writer = Some(tx);
        let open = json!({"id":"pages:1","space":{"current":"default","id":"lab","path":"/h/spaces/lab"},
            "method":"stream.subscribe","params":{"id":"settings.changes","input":{}}});
        let request = json!({"id":"pages:2","space":"pages:1","method":"command.run"});
        kernel.send(open.clone());
        kernel.send(request.clone());
        assert_eq!(rx.try_recv().unwrap(), open);
        assert_eq!(rx.try_recv().unwrap(), request);
    }

    #[test]
    fn start_switch_connects_to_running_sibling_and_fails_fast_when_unavailable_or_rejected() {
        let mut scoped = Scoped::connect("switch-kernel");
        let elsewhere = scoped.dir.join("other/spaces/lab");
        std::fs::create_dir_all(&elsewhere).unwrap();
        for (id, path) in [
            ("default", scoped.path("default")),
            ("..", scoped.path("..")),
            ("--help", scoped.path("--help")),
            ("Lab", scoped.path("Lab")),
            ("lab", elsewhere.display().to_string()),
        ] {
            assert!(
                scoped.kernel.resolve_switch("default", id, &path).is_none(),
                "expected resolve_switch to reject ({id}, {path})"
            );
        }
        assert!(
            Kernel::persistent(None)
                .resolve_switch("default", "lab", &scoped.path("lab"))
                .is_none(),
            "unready local kernel must not resolve switches"
        );

        let target = scoped
            .kernel
            .resolve_switch("default", "lab", &scoped.path("lab"))
            .expect("valid sibling space");
        assert!(matches!(target.attach, Attach::Running(_)));
        let (source, folder) = scoped
            .kernel
            .other_browser("default", "lab", &scoped.path("lab"))
            .unwrap();
        let opened = Kernel::new(source.socket);
        assert_eq!(opened.browser_folder(), Some(folder));
        let next = |kernel: &Kernel| kernel.events.recv_timeout(Duration::from_secs(5));
        let stopped = scoped.kernel.start_switch(target, Arc::new(|| {}));
        assert!(matches!(next(&stopped), Ok(Event::Offline)));
        assert!(matches!(
            next(&stopped),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ));
        scoped.main_receives("still-alive-1");

        let lab = scoped.listen("lab");
        let target = scoped
            .kernel
            .resolve_switch("default", "lab", &scoped.path("lab"))
            .unwrap();
        let rejected = scoped.kernel.start_switch(target, Arc::new(|| {}));
        let mut refusing = Peer::connected(&lab);
        assert_eq!(refusing.read().unwrap()["method"], "kernel.hello");
        refusing.write(
            json!({"id":"0","result":{"protocol":1,"version":"1","machine":{"id":"m"},
            "caller":{"who":"person","level":"read-only","fenced":false}}}),
        );
        assert!(matches!(
            next(&rejected),
            Ok(Event::Rejected(reason)) if reason.contains("local kernel socket")
        ));
        assert!(matches!(
            next(&rejected),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ));
        scoped.main_receives("still-alive-2");

        let target = scoped
            .kernel
            .resolve_switch("default", "lab", &scoped.path("lab"))
            .unwrap();
        let mut candidate = scoped.kernel.start_switch(target, Arc::new(|| {}));
        let mut lab_peer = Peer::accept(&lab);
        match next(&candidate).unwrap() {
            Event::Connected(writer, _) => candidate.writer = Some(writer),
            _ => panic!("expected connected candidate"),
        }
        candidate.send(json!({"id":"1","method":"stream.subscribe"}));
        assert_eq!(lab_peer.read().unwrap()["id"], "1");
        scoped.main_receives("still-alive-3");
    }
}
