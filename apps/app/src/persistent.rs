use rune_psychoscript::Data;
use std::{
    cell::RefCell,
    collections::BTreeMap,
    env, fs,
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    process::Command,
    sync::mpsc,
    thread,
};

#[derive(Clone, serde::Deserialize)]
pub(crate) struct Workspace {
    pub home: PathBuf,
    pub space: String,
    pub socket: PathBuf,
}

impl Workspace {
    pub fn ensure(space: Option<&str>) -> io::Result<Self> {
        Self::ensure_in(None, space)
    }

    pub fn ensure_in(home: Option<&Path>, space: Option<&str>) -> io::Result<Self> {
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
        let sibling = env::current_exe()?.with_file_name("un");
        let mut cmd = if sibling.is_file() {
            Command::new(sibling)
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
        let output = cmd.output()?;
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

    pub fn session(&self) -> Session {
        Session::open(
            &self
                .home
                .join("spaces")
                .join(&self.space)
                .join("desktop.json"),
        )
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
            for (list, key) in [("files", "threadId"), ("sends", "key"), ("choices", "key")] {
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

enum Update {
    Navigation(Vec<u8>),
    Drafts(Drafts),
    Edit(String, String),
    Dispatch(Box<dyn FnOnce() + Send>),
}

pub(crate) struct Session {
    pub path: PathBuf,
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
    /// Keeps a window's selection and layout in `path` and its drafts in a file beside it.
    pub fn open(path: &Path) -> Self {
        let path = path.to_owned();
        let name = path.file_stem().unwrap_or_default().to_string_lossy();
        let drafts = path.with_file_name(format!("{name}-drafts.json"));
        let previous = read(&path).unwrap_or_default();
        let saved = Drafts::load(&drafts);
        let (tx, rx) = mpsc::channel();
        let mut state = saved.clone();
        let session_path = path.clone();
        let worker = thread::spawn(move || {
            let mut previous_state = state.clone();
            while let Ok(first) = rx.recv() {
                let mut navigation = None;
                let mut changed = false;
                let mut forward = None;
                for update in std::iter::once(first).chain(rx.try_iter()) {
                    match update {
                        Update::Navigation(bytes) => navigation = Some(bytes),
                        Update::Drafts(snapshot) => {
                            state = snapshot;
                            changed = true;
                        }
                        Update::Edit(id, text) => {
                            state.edit(id, text);
                            changed = true;
                        }
                        Update::Dispatch(send) => {
                            forward = Some(send);
                            break;
                        }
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
            }
        });
        Self {
            path: session_path,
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
