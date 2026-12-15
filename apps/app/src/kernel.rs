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

pub enum Event {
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
                    offline = false;
                    delay = Duration::from_millis(200);
                    let _ = session(socket, emit);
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

fn session(socket: UnixStream, emit: impl Fn(Event) -> io::Result<()>) -> io::Result<()> {
    let mut write = socket.try_clone()?;
    write.set_write_timeout(Some(Duration::from_secs(5)))?;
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
    let reader = BufReader::new(socket);
    for line in reader.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        emit(Event::Message(serde_json::from_str(&line)?))?;
    }
    Ok(())
}
