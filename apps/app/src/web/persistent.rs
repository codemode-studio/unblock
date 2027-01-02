//! Spike only: a window's session, kept for as long as the page is open.

use rune_psychoscript::Data;
use std::{
    cell::RefCell,
    collections::BTreeMap,
    io,
    path::{Path, PathBuf},
    thread,
};

pub(crate) type Launch = thread::JoinHandle<io::Result<Workspace>>;

#[derive(Clone)]
pub(crate) struct Workspace {
    pub home: PathBuf,
    pub space: String,
    pub socket: PathBuf,
}

impl Workspace {
    pub fn open(_: Option<&str>) -> io::Result<(Self, Option<Launch>)> {
        Err(io::ErrorKind::Unsupported.into())
    }
    pub fn expected_session(_: Option<&str>) -> Option<PathBuf> {
        None
    }
    pub fn ensure_in(_: Option<&Path>, _: Option<&str>) -> io::Result<Self> {
        Err(io::ErrorKind::Unsupported.into())
    }
    pub fn session(&self) -> Session {
        Session::open(&self.home)
    }
}

pub fn is_installed() -> bool {
    false
}

#[derive(Default, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
pub(crate) struct Drafts {
    pub text: BTreeMap<String, String>,
    pub pending: serde_json::Value,
}

#[derive(Clone, Copy)]
pub(crate) struct Size {
    pub width: f32,
    pub height: f32,
}

pub(crate) struct WindowSize;

impl WindowSize {
    pub fn beside(_: &Path) -> Self {
        Self
    }
    pub fn kept(&self) -> Option<Size> {
        None
    }
    pub fn follow(&mut self, _: f32, _: f32) {}
    pub fn save(&mut self) {}
}

pub(crate) struct Session {
    pub path: PathBuf,
    pub saved: RefCell<Drafts>,
}

impl Session {
    pub fn open(path: &Path) -> Self {
        Self {
            path: path.to_owned(),
            saved: RefCell::default(),
        }
    }
    pub fn for_space(&self, _: &Path, _: &str, _: &str) -> Option<PathBuf> {
        None
    }
    pub fn load(&self) -> Option<Data> {
        None
    }
    pub fn shown(&self) -> Option<Data> {
        None
    }
    pub fn is_same(&self, other: &Self) -> bool {
        self.path == other.path
    }
    pub fn keep_shown(&self, _: String) {}
    pub fn save(&self, _: &str) {}
    pub fn edit(&self, id: &str, text: &str) {
        let mut saved = self.saved.borrow_mut();
        if text.is_empty() {
            saved.text.remove(id);
        } else {
            saved.text.insert(id.to_owned(), text.to_owned());
        }
    }
    pub fn dispatch_after_save(&self, send: impl FnOnce() + Send + 'static) {
        send();
    }
    pub fn update(&self, change: impl FnOnce(&mut Drafts) -> bool) {
        change(&mut self.saved.borrow_mut());
    }
}
