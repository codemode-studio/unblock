//! What some pages connect through: a proxy on this machine that only their own engine can use.
//! Public addresses open from here. For a linked machine's thread, `localhost` and private
//! addresses are that machine's, so those connections open there. For a page an agent wrote they
//! lead nowhere.

use crate::{
    kernel::{Event, HANDSHAKE_TIMEOUT, session_with_timeout},
    surface_link::{self, Call, Source, lock},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use browser_pane::RemoteProxyConfig;
use rune_psychoscript::Data;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{self, BufRead, BufReader, Read, Write},
    net::{Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs},
    os::unix::net::UnixStream,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    time::Duration,
};

const REALM: &str = "Unblock";
const USER: &str = "unblock";
/// Bytes one write carries. `browser.tunnelWrite` takes 128 Ki characters of base64.
const CHUNK: usize = 48 * 1024;
const HEAD_MOST: usize = 256 * 1024;
const REACH: Duration = Duration::from_secs(10);
const WRITTEN: Duration = Duration::from_secs(30);

/// Letters nobody can guess.
pub(crate) fn secret() -> io::Result<String> {
    let mut bytes = [0; 24];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// The connections to one linked machine, over one connection to the kernel here.
struct Carrier {
    source: Source,
    open: Call,
    write: Call,
    writer: Mutex<Option<Sender<Value>>>,
    routes: Mutex<HashMap<String, Sender<Data>>>,
    closed: AtomicBool,
}

/// The whole answer to a request for `http://host/path`, when the app itself is that host.
type Answers = dyn Fn(&str, &str) -> Option<Vec<u8>> + Send + Sync;

/// What `localhost` and private addresses are.
#[derive(Clone)]
enum Private {
    Machine(Arc<Carrier>),
    Refused(Arc<Answers>),
}

pub(crate) struct Proxy {
    private: Private,
    closed: Arc<AtomicBool>,
    address: SocketAddr,
    password: String,
}

impl Proxy {
    pub(super) fn start(source: Source, open: Call, write: Call) -> io::Result<Self> {
        Self::listen(Private::Machine(Arc::new(Carrier {
            source,
            open,
            write,
            writer: Mutex::default(),
            routes: Mutex::default(),
            closed: AtomicBool::new(false),
        })))
    }

    /// Reaches public addresses only, and what `answers` serves itself.
    pub(crate) fn public_only(
        answers: impl Fn(&str, &str) -> Option<Vec<u8>> + Send + Sync + 'static,
    ) -> io::Result<Self> {
        Self::listen(Private::Refused(Arc::new(answers)))
    }

    fn listen(private: Private) -> io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let address = listener.local_addr()?;
        let password = secret()?;
        let closed = Arc::new(AtomicBool::new(false));
        let (accepting, ended) = (private.clone(), closed.clone());
        let expected = format!("Basic {}", STANDARD.encode(format!("{USER}:{password}")));
        std::thread::Builder::new()
            .name("unblock-tunnel".into())
            .spawn(move || {
                for near in listener.incoming() {
                    if ended.load(Ordering::Acquire) {
                        return;
                    }
                    let Ok(near) = near else { continue };
                    let (private, expected) = (accepting.clone(), expected.clone());
                    let _ = std::thread::Builder::new()
                        .name("unblock-tunnel-page".into())
                        .spawn(move || serve(&private, near, &expected));
                }
            })?;
        Ok(Self {
            private,
            closed,
            address,
            password,
        })
    }

    pub(crate) fn config(&self) -> RemoteProxyConfig {
        RemoteProxyConfig {
            host: self.address.ip().to_string(),
            port: self.address.port(),
            username: Some(USER.to_owned()),
            password: Some(self.password.clone()),
            realm: Some(REALM.to_owned()),
        }
    }
}

impl Drop for Proxy {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
        if let Private::Machine(carrier) = &self.private {
            carrier.closed.store(true, Ordering::Release);
            lock(&carrier.routes).clear();
            lock(&carrier.writer).take();
        }
        // Wakes the listener, which then ends.
        let _ = TcpStream::connect(self.address);
    }
}

impl Carrier {
    /// The kernel's connection, made on first use and again after it broke.
    fn writer(self: &Arc<Self>) -> io::Result<Sender<Value>> {
        let mut held = lock(&self.writer);
        if let Some(writer) = &*held {
            return Ok(writer.clone());
        }
        let socket = UnixStream::connect(&self.source.socket)?;
        let (sender, connected) = mpsc::channel();
        let carrier = self.clone();
        std::thread::Builder::new()
            .name("unblock-tunnel-kernel".into())
            .spawn(move || {
                let _ = session_with_timeout(socket, HANDSHAKE_TIMEOUT, |event| {
                    match event {
                        Event::Connected(writer, _) => {
                            let _ = sender.send(writer);
                        }
                        Event::Message(frame) => carrier.route(frame),
                        _ => {}
                    }
                    match carrier.closed.load(Ordering::Acquire) {
                        true => Err(io::ErrorKind::Interrupted.into()),
                        false => Ok(()),
                    }
                });
                // Whoever waits hears that nothing more comes.
                lock(&carrier.writer).take();
                lock(&carrier.routes).clear();
            })?;
        let writer = connected
            .recv_timeout(HANDSHAKE_TIMEOUT)
            .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?;
        *held = Some(writer.clone());
        Ok(writer)
    }

    fn route(&self, frame: Data) {
        let id = frame.get("id").as_str().unwrap_or_default().to_owned();
        if let Some(route) = lock(&self.routes).get(&id) {
            let _ = route.send(frame);
        }
    }

    fn follow(&self, id: &str) -> Receiver<Data> {
        let (sender, frames) = mpsc::channel();
        lock(&self.routes).insert(id.to_owned(), sender);
        frames
    }

    fn connect(self: &Arc<Self>, host: &str, port: u16) -> io::Result<(Carried, Arriving)> {
        let writer = self.writer()?;
        let id = format!("tunnel-{}", secret()?);
        let frames = self.follow(&id);
        let fields = [
            ("id", json!(id)),
            ("host", json!(host)),
            ("port", json!(port)),
        ];
        let mut subscribe = self.open.subscribe(&fields);
        subscribe["id"] = json!(id);
        writer
            .send(subscribe)
            .map_err(|_| io::Error::from(io::ErrorKind::NotConnected))?;
        let mut arriving = Arriving {
            carrier: self.clone(),
            writer,
            id: id.clone(),
            frames,
            ready: Vec::new(),
            waits: Some(REACH),
            over: false,
        };
        arriving.opened()?;
        let written = format!("{id}-written");
        let answers = self.follow(&written);
        Ok((
            Carried {
                carrier: self.clone(),
                id,
                written,
                answers,
            },
            arriving,
        ))
    }
}

/// The side of a carried connection that sends.
struct Carried {
    carrier: Arc<Carrier>,
    id: String,
    written: String,
    answers: Receiver<Data>,
}

impl Carried {
    fn say(&self, fields: &[(&str, Value)]) -> io::Result<()> {
        let mut all = vec![("id", json!(self.id))];
        all.extend_from_slice(fields);
        self.carrier
            .writer()?
            .send(self.carrier.write.invoke(self.written.clone(), &all))
            .map_err(|_| io::Error::from(io::ErrorKind::NotConnected))?;
        let answer = self
            .answers
            .recv_timeout(WRITTEN)
            .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?;
        match answer.get("error") {
            Data::Map(_) => Err(io::ErrorKind::ConnectionReset.into()),
            _ => Ok(()),
        }
    }
}

impl Drop for Carried {
    fn drop(&mut self) {
        lock(&self.carrier.routes).remove(&self.written);
    }
}

/// The side of a carried connection that receives.
struct Arriving {
    carrier: Arc<Carrier>,
    writer: Sender<Value>,
    id: String,
    frames: Receiver<Data>,
    ready: Vec<u8>,
    /// How long the next frame may take, before the connection opened.
    waits: Option<Duration>,
    over: bool,
}

impl Arriving {
    fn opened(&mut self) -> io::Result<()> {
        while self.waits.is_some() {
            if self.over {
                return Err(io::ErrorKind::ConnectionRefused.into());
            }
            self.next()?;
        }
        Ok(())
    }

    fn next(&mut self) -> io::Result<()> {
        let ended = |_| io::Error::from(io::ErrorKind::ConnectionReset);
        let frame = match self.waits {
            Some(wait) => self.frames.recv_timeout(wait).map_err(ended)?,
            None => self
                .frames
                .recv()
                .map_err(|_| io::Error::from(io::ErrorKind::ConnectionReset))?,
        };
        let surface_link::Heard::Items(items) = surface_link::heard(&frame)? else {
            return Err(io::ErrorKind::PermissionDenied.into());
        };
        for item in items {
            match item.get("type").as_str() {
                Some("open") => self.waits = None,
                Some("data") => {
                    let data = item.get("data").as_str().unwrap_or_default();
                    let bytes = STANDARD
                        .decode(data)
                        .map_err(|_| io::Error::from(io::ErrorKind::InvalidData))?;
                    self.ready.extend_from_slice(&bytes);
                }
                _ => self.over = true,
            }
        }
        Ok(())
    }

    /// Passes everything on. Each frame is taken once the page took the one before.
    fn pass_to(mut self, near: &mut TcpStream) -> io::Result<()> {
        loop {
            near.write_all(&self.ready)?;
            self.ready.clear();
            if self.over {
                return Ok(());
            }
            let _ = self
                .writer
                .send(json!({"method": "@effect/rpc/Ack", "params": {"requestId": self.id}}));
            self.next()?;
        }
    }
}

impl Drop for Arriving {
    fn drop(&mut self) {
        lock(&self.carrier.routes).remove(&self.id);
        if !self.over {
            let _ = self
                .writer
                .send(json!({"method": "@effect/rpc/Interrupt", "params": {"requestId": self.id}}));
        }
    }
}

/// Where a page's connection goes.
enum Far {
    Direct(TcpStream),
    Carried(Carried),
}

impl Far {
    fn send(&mut self, bytes: &[u8]) -> io::Result<()> {
        match self {
            Self::Direct(far) => far.write_all(bytes),
            Self::Carried(far) => bytes
                .chunks(CHUNK)
                .try_for_each(|chunk| far.say(&[("data", json!(STANDARD.encode(chunk)))])),
        }
    }

    fn finish(&mut self) {
        let _ = match self {
            Self::Direct(far) => far.shutdown(Shutdown::Write),
            Self::Carried(far) => far.say(&[("end", json!(true))]),
        };
    }
}

/// The public address of `host`, or none when it has another.
fn public_address(host: &str, port: u16) -> Option<SocketAddr> {
    let name = host.trim_end_matches('.').to_ascii_lowercase();
    if name == "localhost" || name.ends_with(".localhost") {
        return None;
    }
    let addresses: Vec<_> = (host, port).to_socket_addrs().ok()?.collect();
    addresses
        .iter()
        .all(|address| browser_pane::policy::is_public_ip(address.ip()))
        .then(|| addresses.first().copied())
        .flatten()
}

/// What the far side sends back.
enum Back {
    Direct(TcpStream),
    Carried(Arriving),
}

impl Back {
    /// Passes everything on to `near`, then closes it.
    fn pass_to(self, near: &TcpStream) -> io::Result<()> {
        let mut near = near.try_clone()?;
        std::thread::Builder::new()
            .name("unblock-tunnel-back".into())
            .spawn(move || {
                let _ = match self {
                    Self::Direct(mut far) => io::copy(&mut far, &mut near).map(|_| ()),
                    Self::Carried(far) => far.pass_to(&mut near),
                };
                let _ = near.shutdown(Shutdown::Both);
            })?;
        Ok(())
    }
}

fn reach(private: &Private, host: &str, port: u16) -> io::Result<(Far, Back)> {
    let refused = || io::Error::from(io::ErrorKind::PermissionDenied);
    if let Some(address) = public_address(host, port) {
        let far = TcpStream::connect_timeout(&address, REACH)?;
        // This machine can have a public address of its own.
        if matches!(private, Private::Refused(_)) && far.local_addr()?.ip() == address.ip() {
            return Err(refused());
        }
        far.set_nodelay(true)?;
        return Ok((Far::Direct(far.try_clone()?), Back::Direct(far)));
    }
    let Private::Machine(carrier) = private else {
        return Err(refused());
    };
    let (far, back) = carrier.connect(host, port)?;
    Ok((Far::Carried(far), Back::Carried(back)))
}

struct Head {
    method: String,
    target: String,
    version: String,
    fields: Vec<(String, String)>,
}

impl Head {
    fn read(near: &mut impl BufRead) -> io::Result<Option<Self>> {
        let mut lines = Vec::new();
        let mut size = 0;
        loop {
            let mut line = Vec::new();
            let read = near
                .take((HEAD_MOST - size) as u64)
                .read_until(b'\n', &mut line)?;
            size += read;
            if read == 0 || !line.ends_with(b"\n") {
                return match lines.is_empty() && read == 0 {
                    true => Ok(None),
                    false => Err(io::ErrorKind::InvalidData.into()),
                };
            }
            let line = String::from_utf8_lossy(&line).trim_end().to_owned();
            if line.is_empty() {
                break;
            }
            lines.push(line);
        }
        let invalid = || io::Error::from(io::ErrorKind::InvalidData);
        let mut request = lines.first().ok_or_else(invalid)?.split(' ');
        let mut part = || request.next().map(str::to_owned).ok_or_else(invalid);
        Ok(Some(Self {
            method: part()?,
            target: part()?,
            version: part()?,
            fields: lines[1..]
                .iter()
                .filter_map(|line| line.split_once(':'))
                .map(|(name, value)| (name.trim().to_owned(), value.trim().to_owned()))
                .collect(),
        }))
    }

    fn field(&self, name: &str) -> Option<&str> {
        self.fields
            .iter()
            .find(|(each, _)| each.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    /// The host and port, and the path after them for a request that is not a tunnel.
    fn destination(&self) -> Option<(String, u16, String)> {
        let (authority, path) = match self.method.as_str() {
            "CONNECT" => (self.target.as_str(), String::new()),
            _ => {
                let rest = self.target.strip_prefix("http://")?;
                let at = rest.find(['/', '?']).unwrap_or(rest.len());
                let (authority, path) = rest.split_at(at);
                match path.starts_with('/') {
                    true => (authority, path.to_owned()),
                    false => (authority, format!("/{path}")),
                }
            }
        };
        let (host, port) = match authority.rsplit_once(':') {
            Some((host, port)) if !port.contains(']') => (host, port.parse().ok()?),
            _ => (authority, 80),
        };
        let host = host.trim_start_matches('[').trim_end_matches(']');
        Some((host.to_owned(), port, path))
    }

    /// The request as the server itself gets it, without what was meant for the proxy.
    fn forward(&self, path: &str) -> Vec<u8> {
        let mut head = format!("{} {path} {}\r\n", self.method, self.version);
        for (name, value) in &self.fields {
            if !name.to_ascii_lowercase().starts_with("proxy-") {
                head.push_str(&format!("{name}: {value}\r\n"));
            }
        }
        head.push_str("\r\n");
        head.into_bytes()
    }
}

/// Passes on a request's body, so the next request can be told apart from it.
fn pass_body(head: &Head, near: &mut impl BufRead, far: &mut Far) -> io::Result<()> {
    let pass = |near: &mut dyn BufRead, far: &mut Far, mut left: u64| {
        let mut chunk = vec![0; CHUNK];
        while left > 0 {
            let most = chunk.len().min(usize::try_from(left).unwrap_or(usize::MAX));
            let read = near.read(&mut chunk[..most])?;
            if read == 0 {
                return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
            }
            far.send(&chunk[..read])?;
            left -= read as u64;
        }
        Ok(())
    };
    let chunked = head
        .field("transfer-encoding")
        .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
    if !chunked {
        let length = head
            .field("content-length")
            .and_then(|value| value.parse().ok());
        return pass(near, far, length.unwrap_or(0));
    }
    loop {
        let mut line = Vec::new();
        near.take(1024).read_until(b'\n', &mut line)?;
        let size = String::from_utf8_lossy(&line);
        let size = size.split(';').next().unwrap_or_default().trim();
        let size = u64::from_str_radix(size, 16)
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidData))?;
        far.send(&line)?;
        pass(near, far, size + 2)?;
        if size == 0 {
            return Ok(());
        }
    }
}

/// Serves one connection of the engine's. Dropping it is how a page hears that a server can't be
/// reached, as it would without a proxy.
fn serve(private: &Private, near: TcpStream, expected: &str) {
    let _ = near.set_nodelay(true);
    let _ = exchange(private, &near, expected);
    let _ = near.shutdown(Shutdown::Both);
}

fn exchange(private: &Private, near: &TcpStream, expected: &str) -> io::Result<()> {
    let mut reader = BufReader::new(near.try_clone()?);
    let mut writer = near.try_clone()?;
    let mut held: Option<(String, u16, Far)> = None;
    while let Some(head) = Head::read(&mut reader)? {
        if head.field("proxy-authorization") != Some(expected) {
            let refusal = format!(
                "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"{REALM}\"\r\nContent-Length: 0\r\n\r\n"
            );
            writer.write_all(refusal.as_bytes())?;
            continue;
        }
        let (host, port, path) = head
            .destination()
            .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
        if head.method == "CONNECT" {
            let (mut far, back) = reach(private, &host, port)?;
            writer.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")?;
            back.pass_to(near)?;
            let mut chunk = vec![0; CHUNK];
            loop {
                let read = reader.read(&mut chunk)?;
                if read == 0 {
                    far.finish();
                    return Ok(());
                }
                far.send(&chunk[..read])?;
            }
        }
        if let Private::Refused(answers) = private
            && let Some(answer) = answers(&host, &path)
        {
            return writer.write_all(&answer);
        }
        if held
            .as_ref()
            .is_none_or(|(at, on, _)| (at, *on) != (&host, port))
        {
            let (far, back) = reach(private, &host, port)?;
            back.pass_to(near)?;
            held = Some((host, port, far));
        }
        if let Some((_, _, far)) = &mut held {
            far.send(&head.forward(&path))?;
            pass_body(&head, &mut reader, far)?;
        }
    }
    if let Some((_, _, mut far)) = held {
        far.finish();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_reaches_its_server_as_if_there_were_no_proxy() {
        let sent = b"POST http://localhost:3000/save?a=1 HTTP/1.1\r\nHost: localhost:3000\r\n\
            Proxy-Authorization: Basic abc\r\nProxy-Connection: keep-alive\r\n\
            Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\nGET http://[::1]/ HTTP/1.1\r\n\r\n";
        let mut near = BufReader::new(&sent[..]);
        let head = Head::read(&mut near).unwrap().unwrap();
        let (host, port, path) = head.destination().unwrap();
        assert_eq!((host.as_str(), port), ("localhost", 3000));

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let mut far = Far::Direct(TcpStream::connect(listener.local_addr().unwrap()).unwrap());
        far.send(&head.forward(&path)).unwrap();
        pass_body(&head, &mut near, &mut far).unwrap();
        drop(far);
        let mut heard = String::new();
        let (mut server, _) = listener.accept().unwrap();
        server.read_to_string(&mut heard).unwrap();
        assert_eq!(
            heard,
            "POST /save?a=1 HTTP/1.1\r\nHost: localhost:3000\r\nTransfer-Encoding: chunked\r\n\r\n\
             5\r\nhello\r\n0\r\n\r\n"
        );
        let next = Head::read(&mut near).unwrap().unwrap();
        assert_eq!(next.destination(), Some(("::1".into(), 80, "/".into())));
    }

    #[test]
    fn only_what_is_public_opens_from_this_machine() {
        for theirs in [
            "localhost",
            "app.localhost",
            "127.0.0.1",
            "192.168.1.4",
            "::1",
            "100.64.0.9",
        ] {
            assert_eq!(public_address(theirs, 80), None, "{theirs}");
        }
        let public = public_address("1.1.1.1", 443).unwrap();
        assert_eq!(public.to_string(), "1.1.1.1:443");
    }

    #[test]
    fn nobody_uses_the_proxy_without_its_password() {
        let call = |id: &str| Call {
            id: id.into(),
            input: json!({}),
        };
        let proxy = Proxy::start(Source::default(), call("open"), call("write")).unwrap();
        let mut near = TcpStream::connect(proxy.address).unwrap();
        near.write_all(b"CONNECT localhost:22 HTTP/1.1\r\n\r\n")
            .unwrap();
        near.shutdown(Shutdown::Write).unwrap();
        let mut said = String::new();
        near.read_to_string(&mut said).unwrap();
        assert!(said.starts_with("HTTP/1.1 407 "), "{said}");
        assert!(!said.contains("200"), "{said}");
    }

    #[test]
    fn a_page_an_agent_wrote_reaches_nothing_on_this_machine_or_its_network() {
        let kept = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        kept.set_nonblocking(true).unwrap();
        let port = kept.local_addr().unwrap().port();
        let proxy = Proxy::public_only(|host, path| {
            (host == "page.localhost").then(|| format!("the page at {path}").into_bytes())
        })
        .unwrap();
        let sign_in = STANDARD.encode(format!("{USER}:{}", proxy.password));
        let ask = |request: &str| {
            let mut near = TcpStream::connect(proxy.address).unwrap();
            let head =
                format!("{request} HTTP/1.1\r\nProxy-Authorization: Basic {sign_in}\r\n\r\n");
            near.write_all(head.as_bytes()).unwrap();
            let mut said = String::new();
            let _ = near.read_to_string(&mut said);
            said
        };
        assert_eq!(ask("GET http://page.localhost/"), "the page at /");
        for private in ["127.0.0.1", "localhost", "[::1]", "other.localhost"] {
            assert_eq!(ask(&format!("GET http://{private}:{port}/")), "");
            assert_eq!(ask(&format!("CONNECT {private}:{port}")), "");
        }
        assert_eq!(kept.accept().unwrap_err().kind(), io::ErrorKind::WouldBlock);
    }
}
