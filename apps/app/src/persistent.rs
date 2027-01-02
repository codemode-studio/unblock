use rune_psychoscript::Data;
use std::{
    cell::RefCell,
    collections::BTreeMap,
    env, fs,
    io::{self, Write},
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt},
        net::UnixStream,
    },
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, serde::Deserialize)]
pub(crate) struct Workspace {
    pub home: PathBuf,
    pub space: String,
    pub socket: PathBuf,
}

/// The file in a space's folder that keeps the window's session.
const SESSION: &str = "desktop.json";

/// Where an update keeps a home's data from before it, until it keeps the version it started.
const BEFORE_UPDATE: &str = "before-update";

/// The CLI starting a kernel, until it says where the ready kernel is or why there is none.
pub(crate) type Launch = thread::JoinHandle<io::Result<Workspace>>;

/// What `listening` finds while `launch` goes on, or what it ended with.
fn first_of(
    launch: Launch,
    listening: impl Fn() -> Option<Workspace>,
) -> io::Result<(Workspace, Option<Launch>)> {
    loop {
        if launch.is_finished() {
            return Ok((launch.join().unwrap()?, None));
        }
        if let Some(found) = listening() {
            return Ok((found, Some(launch)));
        }
        thread::sleep(Duration::from_millis(5));
    }
}

/// Whether this is the installed app on the person's own home and default space, which takes the
/// links and launches that follow. Any other launch keeps a window of its own.
pub fn is_installed() -> bool {
    let own = env::var_os("HOME").map(|home| Path::new(&home).join(".un"));
    let sibling = env::current_exe().is_ok_and(|exe| exe.with_file_name("un").is_file());
    let home = env::var_os("UNBLOCK_HOME").filter(|home| !home.is_empty());
    let space = env::var("UNBLOCK_SPACE").unwrap_or_default();
    sibling
        && matches!(space.as_str(), "" | "default")
        && home.is_none_or(|home| Some(PathBuf::from(home)) == own)
}

impl Workspace {
    /// The kernel of `space`, started when none runs, as soon as it listens. It holds what it is
    /// asked until it has loaded, and the launch, when there is one, ends then or says what failed.
    pub fn open(space: Option<&str>) -> io::Result<(Self, Option<Launch>)> {
        Self::check_environment(None)?;
        let installed = Self::installed()?;
        if let Some(running) = Self::running(None, space, installed.is_some()) {
            return Ok((running, None));
        }
        let launch = Self::launch(None, space, installed.as_deref())?;
        let listening = || Self::running(None, space, installed.is_some());
        first_of(launch, listening)
    }

    /// The session file of the space `ensure` is about to open, for a window to start with. None when
    /// it would refuse to, or when the space has no folder yet.
    pub fn expected_session(space: Option<&str>) -> Option<PathBuf> {
        Self::check_environment(None).ok()?;
        let installed = Self::installed().ok()?;
        let (home, space) = Self::place(None, space, installed.is_some())?;
        let folder = home.join("spaces").join(space);
        folder.is_dir().then(|| folder.join(SESSION))
    }

    fn check_environment(home: Option<&Path>) -> io::Result<()> {
        if env::var("UNBLOCK_TEST_KERNEL").as_deref() == Ok("1")
            && home.is_none()
            && env::var_os("UNBLOCK_HOME").is_none_or(|home| home.is_empty())
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Set UNBLOCK_HOME to an isolated folder for a test kernel.",
            ));
        }
        for key in [
            "UNBLOCK_THREAD_CREDENTIAL",
            "UNBLOCK_THREAD_SOCKET",
            "UNBLOCK_THREAD_HOME",
            "UNBLOCK_MACHINE",
        ] {
            if env::var_os(key).is_some_and(|v| !v.is_empty()) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Open Unblock outside a thread or remote shell.",
                ));
            }
        }
        Ok(())
    }

    pub fn ensure_in(home: Option<&Path>, space: Option<&str>) -> io::Result<Self> {
        Self::check_environment(home)?;
        let installed = Self::installed()?;
        if let Some(running) = Self::running(home, space, installed.is_some()) {
            return Ok(running);
        }
        Self::launch(home, space, installed.as_deref())?
            .join()
            .unwrap()
    }

    /// The `un` beside this program, in an installed copy.
    fn installed() -> io::Result<Option<PathBuf>> {
        let sibling = env::current_exe()?.with_file_name("un");
        Ok(sibling.is_file().then_some(sibling))
    }

    fn launch(home: Option<&Path>, space: Option<&str>, un: Option<&Path>) -> io::Result<Launch> {
        let mut cmd = if let Some(un) = un {
            Command::new(un)
        } else {
            let app = Path::new(env!("CARGO_MANIFEST_DIR"));
            let mut cmd = Command::new("node");
            cmd.arg(app.join("../cli/src/main.ts"));
            if home.is_none() && env::var_os("UNBLOCK_HOME").is_none() {
                cmd.env("UNBLOCK_HOME", app.join("../../.scratch/home"));
            }
            cmd
        };
        if let Some(home) = home {
            cmd.env("UNBLOCK_HOME", home);
        }
        cmd.args(["serve", "--ensure"]);
        if let Some(id) = space {
            cmd.args(["--space", id]);
        }
        let child = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        Ok(thread::spawn(move || {
            Self::launched(child.wait_with_output()?)
        }))
    }

    fn launched(output: Output) -> io::Result<Self> {
        if !output.status.success() {
            let reason = String::from_utf8_lossy(&output.stderr);
            if reason.contains("Restore the scratch environment") {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Restore the environment printed by `vp run scratch up` and reopen Unblock.",
                ));
            }
            if reason.contains("does not exist in") {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "This space doesn’t exist. Choose another space or create it first.",
                ));
            }
            return Err(io::Error::other(reason.trim().to_owned()));
        }
        Ok(serde_json::from_slice(&output.stdout)?)
    }

    /// The home and space a launch opens.
    fn place(
        home: Option<&Path>,
        space: Option<&str>,
        installed: bool,
    ) -> Option<(PathBuf, String)> {
        let home = match home {
            Some(home) => home.to_owned(),
            None => match env::var_os("UNBLOCK_HOME") {
                Some(home) if home.is_empty() => return None,
                Some(home) => home.into(),
                None if installed => PathBuf::from(env::var_os("HOME")?).join(".un"),
                None => Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.scratch/home"),
            },
        };
        let space = space
            .map(str::to_owned)
            .or_else(|| env::var("UNBLOCK_SPACE").ok())
            .filter(|space| !space.is_empty())
            .unwrap_or_else(|| "default".into());
        Some((home, space))
    }

    /// The kernel already serving this home and space, found where `un serve` puts its socket.
    /// None leaves the CLI to start one, or to say what is wrong.
    fn running(home: Option<&Path>, space: Option<&str>, installed: bool) -> Option<Self> {
        let (home, space) = Self::place(home, space, installed)?;
        let set = |name| env::var_os(name).filter(|value| !value.is_empty());
        if let Some(runtime) = set("XDG_RUNTIME_DIR") {
            return Self::serving(home, space, Path::new(&runtime));
        }
        let temporary = ["TMPDIR", "TMP", "TEMP"].into_iter().find_map(set)?;
        Self::serving(home, space, Path::new(&temporary))
    }

    /// The kernel answering for `home` and `space` in `runtime`, in a folder only this user reaches.
    /// None while an update can still put back the data from before it.
    fn serving(home: PathBuf, space: String, runtime: &Path) -> Option<Self> {
        if home.join(BEFORE_UPDATE).exists() {
            return None;
        }
        let uid = unsafe { libc::getuid() };
        let folder = runtime.join(format!("un-{uid}"));
        let owner = fs::symlink_metadata(&folder).ok()?;
        if !owner.is_dir() || owner.uid() != uid || owner.mode() & 0o777 != 0o700 {
            return None;
        }
        let socket = folder.join(crate::kernel::socket_name(
            &home.canonicalize().ok()?,
            &space,
        ));
        UnixStream::connect(&socket).ok()?;
        Some(Self {
            home,
            space,
            socket,
        })
    }

    pub fn session(&self) -> Session {
        Session::in_space(&self.home.join("spaces").join(&self.space))
    }
}

#[derive(Default, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
pub(crate) struct Drafts {
    pub text: BTreeMap<String, String>,
    pub pending: serde_json::Value,
}

impl Drafts {
    fn load(path: &Path) -> Self {
        read(path)
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn records(&self, list: &str, key: &str) -> BTreeMap<String, serde_json::Value> {
        self.pending[list]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| Some((item[key].as_str()?.to_owned(), item.clone())))
            .collect()
    }

    fn save(&self, path: &Path, previous: &Self) -> io::Result<()> {
        let lock = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(path.with_extension("lock"))?;
        lock.lock()?;
        let mut disk = Self::load(path);
        let snapshot = if disk == *previous {
            self
        } else {
            merge_changes(&mut disk.text, &previous.text, &self.text);
            let mut pending = serde_json::json!({});
            for (list, key) in [
                ("files", "threadId"),
                ("sends", "key"),
                ("choices", "key"),
                ("sideFiles", "threadId"),
                ("sideSends", "key"),
            ] {
                let mut entries = disk.records(list, key);
                merge_changes(
                    &mut entries,
                    &previous.records(list, key),
                    &self.records(list, key),
                );
                pending[list] = serde_json::Value::Array(entries.into_values().collect());
            }
            disk.pending = pending;
            &disk
        };
        let bytes = serde_json::to_vec(snapshot)?;
        if bytes.len() as u64 > LIMIT {
            return Err(io::Error::other("Draft storage is full."));
        }
        write(path, &bytes)
    }

    fn edit(&mut self, id: String, text: String) {
        if text.is_empty() {
            self.text.remove(&id);
        } else {
            self.text.insert(id, text);
        }
    }
}

/// Typing pauses this long before drafts are written, and waits no longer than `UNSAVED_MOST`.
const SETTLE: Duration = Duration::from_millis(200);
const UNSAVED_MOST: Duration = Duration::from_secs(1);

enum Update {
    Navigation(Vec<u8>),
    Shown(String),
    Drafts(Drafts),
    Edit(String, String),
    Dispatch(Box<dyn FnOnce() + Send>),
}

/// `first` and what follows it until the window pauses, closes or has something to send.
fn settled(rx: &mpsc::Receiver<Update>, first: Update) -> Vec<Update> {
    let latest = Instant::now() + UNSAVED_MOST;
    let mut updates = vec![first];
    while !matches!(updates.last(), Some(Update::Dispatch(_))) {
        let wait = SETTLE.min(latest.saturating_duration_since(Instant::now()));
        match rx.recv_timeout(wait) {
            Ok(update) => updates.push(update),
            Err(_) => break,
        }
    }
    updates
}

/// The size a window opens at, kept beside the session it was launched with.
pub(crate) struct WindowSize {
    path: PathBuf,
    kept: Option<Size>,
    saved: Option<Size>,
}

#[derive(Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct Size {
    pub width: f32,
    pub height: f32,
}

impl WindowSize {
    pub fn beside(session: &Path) -> Self {
        let name = session.file_stem().unwrap_or_default().to_string_lossy();
        let path = session.with_file_name(format!("{name}-window.json"));
        let saved = read(&path).and_then(|bytes| serde_json::from_slice(&bytes).ok());
        Self {
            path,
            kept: saved,
            saved,
        }
    }

    pub fn kept(&self) -> Option<Size> {
        self.kept
    }

    pub fn follow(&mut self, width: f32, height: f32) {
        self.kept = Some(Size { width, height });
    }

    pub fn save(&mut self) {
        if self.kept == self.saved {
            return;
        }
        let saved = serde_json::to_vec(&self.kept)
            .map_err(io::Error::from)
            .and_then(|bytes| write(&self.path, &bytes));
        match saved {
            Ok(()) => self.saved = self.kept,
            Err(error) => eprintln!("Could not save the window's size: {error}"),
        }
    }
}

pub(crate) struct Session {
    pub path: PathBuf,
    /// What the last window showed, which the next draws until its kernel answers.
    shown: PathBuf,
    previous: RefCell<Vec<u8>>,
    pub saved: RefCell<Drafts>,
    tx: Option<mpsc::Sender<Update>>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl Session {
    fn in_space(folder: &Path) -> Self {
        Self::open(&folder.join(SESSION))
    }

    /// Keeps a window's selection and layout in `path`, and its drafts and what it showed in files
    /// beside it.
    pub fn open(path: &Path) -> Self {
        let path = path.to_owned();
        let name = path.file_stem().unwrap_or_default().to_string_lossy();
        let drafts = path.with_file_name(format!("{name}-drafts.json"));
        let shown = path.with_file_name(format!("{name}-shown.json"));
        let previous = read(&path).unwrap_or_default();
        let saved = Drafts::load(&drafts);
        let (tx, rx) = mpsc::channel();
        let mut state = saved.clone();
        let session_path = path.clone();
        let shown_path = shown.clone();
        let worker = thread::spawn(move || {
            let mut previous_state = state.clone();
            while let Ok(first) = rx.recv() {
                let mut navigation = None;
                let mut drawn = None;
                let mut changed = false;
                let mut forward = None;
                for update in settled(&rx, first) {
                    match update {
                        Update::Navigation(bytes) => navigation = Some(bytes),
                        Update::Shown(state) => drawn = Some(state),
                        Update::Drafts(snapshot) => {
                            state = snapshot;
                            changed = true;
                        }
                        Update::Edit(id, text) => {
                            state.edit(id, text);
                            changed = true;
                        }
                        Update::Dispatch(send) => forward = Some(send),
                    }
                }
                if changed {
                    match state.save(&drafts, &previous_state) {
                        Ok(()) => previous_state.clone_from(&state),
                        Err(error) => eprintln!("Could not save local drafts: {error}"),
                    }
                }
                if let Some(send) = forward {
                    send();
                }
                if let Some(bytes) = navigation
                    && let Err(error) = write(&path, &bytes)
                {
                    eprintln!("Could not save the desktop session: {error}");
                }
                if let Some(state) = drawn
                    && let Err(error) = write(&shown, state.as_bytes())
                {
                    eprintln!("Could not save what the window showed: {error}");
                }
            }
        });
        Self {
            path: session_path,
            shown: shown_path,
            previous: RefCell::new(previous),
            saved: RefCell::new(saved),
            tx: Some(tx),
            worker: Some(worker),
        }
    }

    pub fn for_space(&self, home: &Path, current: &str, target: &str) -> Option<PathBuf> {
        let current_dir = self.path.parent()?.canonicalize().ok()?;
        let expected_dir = home.join("spaces").join(current).canonicalize().ok()?;
        if current_dir != expected_dir {
            return None;
        }
        let file_name = self.path.file_name()?;
        let target_dir = home.join("spaces").join(target);
        target_dir.is_dir().then(|| target_dir.join(file_name))
    }

    pub fn load(&self) -> Option<Data> {
        let value: serde_json::Value = serde_json::from_slice(&self.previous.borrow()).ok()?;
        value.is_object().then(|| Data::from_json(&value))
    }

    /// What the last window saved with `keep_shown`.
    pub fn shown(&self) -> Option<Data> {
        let value: serde_json::Value = serde_json::from_slice(&read(&self.shown)?).ok()?;
        Some(Data::from_json(&value))
    }

    /// Whether both keep the same window.
    pub fn is_same(&self, other: &Self) -> bool {
        let folder = |session: &Self| session.path.parent()?.canonicalize().ok();
        self.path == other.path
            || (self.path.file_name() == other.path.file_name()
                && folder(self).is_some_and(|own| folder(other) == Some(own)))
    }

    pub fn keep_shown(&self, state: String) {
        let _ = self.tx.as_ref().unwrap().send(Update::Shown(state));
    }

    pub fn save(&self, state: &str) {
        let bytes = state.as_bytes();
        let mut previous = self.previous.borrow_mut();
        if previous.as_slice() != bytes {
            *previous = bytes.to_vec();
            let _ = self
                .tx
                .as_ref()
                .unwrap()
                .send(Update::Navigation(previous.clone()));
        }
    }

    pub fn edit(&self, id: &str, text: &str) {
        self.saved.borrow_mut().edit(id.to_owned(), text.to_owned());
        let _ = self
            .tx
            .as_ref()
            .unwrap()
            .send(Update::Edit(id.to_owned(), text.to_owned()));
    }

    pub fn dispatch_after_save(&self, send: impl FnOnce() + Send + 'static) {
        let _ = self
            .tx
            .as_ref()
            .unwrap()
            .send(Update::Dispatch(Box::new(send)));
    }

    pub fn update(&self, change: impl FnOnce(&mut Drafts) -> bool) {
        let mut saved = self.saved.borrow_mut();
        if change(&mut saved) {
            let _ = self
                .tx
                .as_ref()
                .unwrap()
                .send(Update::Drafts(saved.clone()));
        }
    }
}

const LIMIT: u64 = 16 * 1024 * 1024;

fn read(path: &Path) -> Option<Vec<u8>> {
    use std::io::Read;
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= LIMIT).then_some(bytes)
}

fn merge_changes<T: Clone + PartialEq>(
    disk: &mut BTreeMap<String, T>,
    previous: &BTreeMap<String, T>,
    next: &BTreeMap<String, T>,
) {
    for key in previous.keys() {
        if !next.contains_key(key) {
            disk.remove(key);
        }
    }
    for (key, value) in next {
        if previous.get(key) != Some(value) {
            disk.insert(key.clone(), value.clone());
        }
    }
}

fn write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp = path.with_extension(format!("{}-{nonce}.tmp", std::process::id()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let result = file
        .write_all(bytes)
        .and_then(|()| file.sync_all())
        .and_then(|()| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_launch_is_over_once_its_kernel_listens_and_still_says_what_failed() {
        let workspace = Workspace {
            home: "/home".into(),
            space: "lab".into(),
            socket: "/socket".into(),
        };
        let (fail, failed) = mpsc::channel();
        let launch = thread::spawn(move || Err(failed.recv().unwrap()));
        let looks = std::cell::Cell::new(0);
        let (found, launch) = first_of(launch, || {
            looks.set(looks.get() + 1);
            (looks.get() == 3).then(|| workspace.clone())
        })
        .unwrap();
        assert_eq!(found.socket, workspace.socket);
        fail.send(io::Error::other("a crash")).unwrap();
        let error = launch.unwrap().join().unwrap().err().unwrap();
        assert_eq!(error.to_string(), "a crash");

        let refused = thread::spawn(|| Err(io::Error::other("no such space")));
        assert!(first_of(refused, || None).is_err());
    }

    #[test]
    fn a_kernel_is_found_by_its_socket_only_while_it_answers_in_a_private_folder() {
        use std::os::unix::{
            fs::PermissionsExt,
            net::{UnixListener, UnixStream},
        };
        let home = crate::scratch_path("serving-home");
        let runtime = env::temp_dir().join(format!("un-serving-{}", std::process::id()));
        let folder = runtime.join(format!("un-{}", unsafe { libc::getuid() }));
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&folder).unwrap();
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
        let find = |space: &str| Workspace::serving(home.clone(), space.into(), &runtime);
        assert!(find("lab").is_none(), "nothing listens yet");
        let socket = folder.join(crate::kernel::socket_name(
            &home.canonicalize().unwrap(),
            "lab",
        ));
        let listener = UnixListener::bind(&socket).unwrap();
        let found = find("lab").unwrap();
        assert_eq!(
            (found.home, found.space.as_str(), found.socket),
            (home.clone(), "lab", socket.clone())
        );
        assert!(find("default").is_none(), "another space's kernel");
        fs::create_dir(home.join(BEFORE_UPDATE)).unwrap();
        assert!(find("lab").is_none(), "an update that can still go back");
        fs::remove_dir(home.join(BEFORE_UPDATE)).unwrap();
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(find("lab").is_none(), "others can reach the folder");
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
        drop(listener);
        // A process another test is starting holds a copy of the listener until it execs.
        while UnixStream::connect(&socket).is_ok() {
            std::thread::yield_now();
        }
        assert!(find("lab").is_none(), "a dead kernel's socket");
        let _ = fs::remove_dir_all(&runtime);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_burst_of_edits_is_one_save_and_a_send_ends_the_wait() {
        let (tx, rx) = mpsc::channel();
        for text in ["R", "Ru", "Run"] {
            tx.send(Update::Edit("composer-t".into(), text.into()))
                .unwrap();
        }
        tx.send(Update::Dispatch(Box::new(|| {}))).unwrap();
        tx.send(Update::Edit("composer-t".into(), String::new()))
            .unwrap();
        let first = rx.recv().unwrap();
        let batch = settled(&rx, first);
        assert_eq!(batch.len(), 4);
        assert!(matches!(batch.last(), Some(Update::Dispatch(_))));
        drop(tx);
        let after = rx.recv().unwrap();
        assert_eq!(settled(&rx, after).len(), 1);
    }

    #[test]
    fn session_for_space_resolves_only_per_space_session_files() {
        let dir = crate::scratch_path("session-for-space");
        let default_dir = dir.join("home/spaces/default");
        let lab_dir = dir.join("home/spaces/lab");
        fs::create_dir_all(&default_dir).unwrap();
        fs::create_dir_all(&lab_dir).unwrap();
        let home = dir.join("home").canonicalize().unwrap();

        let dev = Session::open(&default_dir.join("desktop-dev.json"));
        assert_eq!(
            dev.for_space(&home, "default", "lab"),
            Some(home.join("spaces/lab/desktop-dev.json"))
        );
        assert_eq!(dev.for_space(&home, "default", "missing"), None);
        assert_eq!(dev.for_space(&home, "lab", "default"), None);

        let custom = Session::open(&dir.join("custom.json"));
        assert_eq!(custom.for_space(&home, "default", "lab"), None);

        drop(dev);
        drop(custom);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn drafts_save_merges_choices_across_concurrent_windows_and_preserves_deletes() {
        let dir = crate::scratch_path("draft-choices-merge");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("desktop-drafts.json");

        let empty = Drafts::default();
        let choice_a = serde_json::json!({
            "key": "new@proj-a",
            "modelSelection": { "instanceId": "codex", "model": "gpt-6-luna" },
            "runtimeMode": "auto-accept-edits"
        });
        let choice_b = serde_json::json!({
            "key": "new@proj-b",
            "runtimeMode": "full-access"
        });

        let mut win_a = empty.clone();
        win_a.pending = serde_json::json!({ "files": [], "sends": [], "choices": [choice_a] });
        win_a.save(&path, &empty).unwrap();

        let mut win_b = empty.clone();
        win_b.pending = serde_json::json!({ "files": [], "sends": [], "choices": [choice_b] });
        win_b.save(&path, &empty).unwrap();

        let merged = Drafts::load(&path);
        assert_eq!(merged.records("choices", "key").len(), 2);
        assert_eq!(merged.records("choices", "key")["new@proj-a"], choice_a);
        assert_eq!(merged.records("choices", "key")["new@proj-b"], choice_b);

        let mut win_a_sent = win_a.clone();
        win_a_sent.pending = serde_json::json!({ "files": [], "sends": [], "choices": [] });
        win_a_sent.save(&path, &win_a).unwrap();

        let after_send = Drafts::load(&path);
        assert_eq!(after_send.records("choices", "key").len(), 1);
        assert_eq!(after_send.records("choices", "key")["new@proj-b"], choice_b);

        // Concurrent window editing only text without touching choices preserves choice_b
        let mut win_c = empty.clone();
        win_c
            .text
            .insert("composer-t".into(), "Still drafting".into());
        win_c.save(&path, &empty).unwrap();

        let after_text = Drafts::load(&path);
        assert_eq!(
            after_text.text.get("composer-t").map(String::as_str),
            Some("Still drafting")
        );
        assert_eq!(after_text.records("choices", "key").len(), 1);
        assert_eq!(after_text.records("choices", "key")["new@proj-b"], choice_b);

        let _ = fs::remove_dir_all(&dir);
    }
}
