use rune_psychoscript::{ENTRY, Sources};
use std::{
    cell::RefCell,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, mpsc},
    thread,
    time::Duration,
};

/// One file of a view: the text built into the app and, for a view kept in this repository, its path there.
pub struct Source {
    text: Arc<str>,
    path: Option<&'static str>,
}

/// A JSON file, such as an extension's locale, reads as a module that exports it.
fn module(path: &str, text: String) -> String {
    if path.ends_with(".json") {
        format!("module.exports = {text}")
    } else {
        text
    }
}

impl Source {
    pub fn file(path: &'static str, text: &'static str) -> Self {
        Self {
            text: module(path, text.into()).into(),
            path: Some(path),
        }
    }
}

impl From<&'static str> for Source {
    fn from(text: &'static str) -> Self {
        Self {
            text: text.into(),
            path: None,
        }
    }
}

impl From<String> for Source {
    fn from(text: String) -> Self {
        Self {
            text: text.into(),
            path: None,
        }
    }
}

macro_rules! app_view {
    ($name:literal) => {
        $crate::views::Source::file(
            concat!("apps/app/views/", $name),
            include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/views/", $name)),
        )
    };
}

macro_rules! extension_view {
    ($name:literal) => {
        $crate::views::Source::file(
            concat!("extensions/", $name),
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../extensions/",
                $name
            )),
        )
    };
}

pub(crate) use {app_view, extension_view};

/// A view's files by the name its modules require them under.
#[derive(Clone, Default)]
pub struct ViewSources {
    sources: Sources,
    files: Vec<(String, &'static str)>,
    checkout: Option<Arc<Path>>,
}

impl ViewSources {
    pub fn single(entry: impl Into<Source>) -> Self {
        Self::default().with(ENTRY, entry)
    }

    pub fn with(mut self, name: &str, source: impl Into<Source>) -> Self {
        let Source { text, path } = source.into();
        self.files.retain(|(known, _)| known != name);
        self.files.extend(path.map(|path| (name.to_owned(), path)));
        self.sources.insert(name, text);
        self
    }

    /// `with`, unless the view brought a file of its own under that name.
    pub(crate) fn or_with(self, name: &str, source: impl Into<Source>) -> Self {
        if self.files.iter().any(|(known, _)| known == name) {
            self
        } else {
            self.with(name, source)
        }
    }

    /// Reads the view's repository files from `checkout` instead of the copies built into the app.
    pub fn from_checkout(mut self, checkout: Option<Arc<Path>>) -> Self {
        self.checkout = checkout;
        self
    }

    pub(crate) fn checkout(&self) -> Option<Arc<Path>> {
        self.checkout.clone()
    }

    pub(crate) fn load(self, view: &str) -> (Sources, Option<Checkout>) {
        let Some(root) = self.checkout else {
            return (self.sources, None);
        };
        let checkout = Checkout {
            root,
            files: self.files,
            refused: RefCell::default(),
        };
        let sources = checkout.read(&self.sources).unwrap_or_else(|error| {
            eprintln!("{view}: {error}");
            self.sources
        });
        (sources, Some(checkout))
    }
}

impl From<Sources> for ViewSources {
    fn from(sources: Sources) -> Self {
        Self {
            sources,
            ..Self::default()
        }
    }
}

/// Where a view's files live on disk, and the last edit of them that would not load.
pub(crate) struct Checkout {
    root: Arc<Path>,
    files: Vec<(String, &'static str)>,
    refused: RefCell<Option<Sources>>,
}

impl Checkout {
    fn read(&self, current: &Sources) -> io::Result<Sources> {
        let mut next = current.clone();
        for (name, path) in &self.files {
            let text = fs::read_to_string(self.root.join(path))
                .map_err(|error| io::Error::new(error.kind(), format!("{path}: {error}")))?;
            next.insert(name, module(path, text));
        }
        Ok(next)
    }

    /// What the checkout holds now, when it differs from `current` and has not been refused yet.
    pub fn changed(&self, view: &str, current: &Sources) -> Option<Sources> {
        let next = self
            .read(current)
            .inspect_err(|error| eprintln!("{view}: {error}"))
            .ok()?;
        (next != *current && self.refused.borrow().as_ref() != Some(&next)).then_some(next)
    }

    pub fn refuse(&self, sources: Sources) {
        self.refused.replace(Some(sources));
    }

    pub fn paths(&self) -> impl Iterator<Item = PathBuf> {
        self.files.iter().map(|(_, path)| self.root.join(path))
    }
}

const WATCH_EVERY: Duration = Duration::from_millis(200);

pub(crate) struct Watch {
    rung: mpsc::Receiver<()>,
    _watching: Arc<()>,
}

impl Watch {
    pub fn rang(&self) -> bool {
        self.rung.try_iter().count() > 0
    }
}

/// Rings and wakes the window when one of `paths` changes size or modification time, until the watch is dropped.
pub(crate) fn watch(paths: Vec<PathBuf>, wake: rune::Waker) -> Watch {
    let (ring, rung) = mpsc::channel();
    let watching = Arc::new(());
    let watched = Arc::downgrade(&watching);
    let stamps = move || -> Vec<_> {
        paths
            .iter()
            .map(|path| {
                let meta = fs::metadata(path).ok()?;
                Some((meta.len(), meta.modified().ok()?))
            })
            .collect()
    };
    let mut seen = stamps();
    thread::spawn(move || {
        while watched.strong_count() > 0 {
            thread::sleep(WATCH_EVERY);
            let now = stamps();
            if now != seen && ring.send(()).is_ok() {
                seen = now;
                wake();
            }
        }
    });
    Watch {
        rung,
        _watching: watching,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_edited_file_rings_the_window() {
        let folder = crate::scratch_path("views-watch");
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join("view.js");
        fs::write(&file, "module.exports = 1;").unwrap();
        let (woke, awake) = mpsc::channel();
        let watch = watch(
            vec![file.clone()],
            Arc::new(move || woke.send(()).unwrap_or_default()),
        );
        fs::write(&file, "module.exports = 'edited';").unwrap();
        awake.recv().unwrap();
        assert!(watch.rang());
        fs::remove_dir_all(folder).unwrap();
    }
}
