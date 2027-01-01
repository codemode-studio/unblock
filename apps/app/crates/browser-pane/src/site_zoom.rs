//! Page zoom remembered per site, like Chrome: zoom a site once and its pages open at that
//! zoom again, in every tab and after a relaunch. Sites at 100% aren't stored.
//!
//! The app keeps the levels (its database, as JSON text): this crate reads them through the app
//! once a page first opens and hands every change back, touching no file and starting no thread.

use std::collections::HashMap;

use serde_json::Value;

type Levels = HashMap<String, f64>;

/// Where the app keeps the levels: `read` gives their JSON text, `write` takes the new text.
pub struct ZoomStore {
    pub read: Box<dyn Fn() -> Option<String>>,
    pub write: Box<dyn Fn(String)>,
}

/// The zoom of each site that has its own, and of every other one.
pub(crate) struct SiteZoom {
    pub(crate) default: f64,
    kept: Kept,
}

/// Where the levels are: in memory only, kept by the app but not read yet, or read.
enum Kept {
    /// Nowhere else: the levels last as long as the app.
    Memory { levels: Levels },
    /// Kept by `store`, not read yet.
    Unread { store: ZoomStore },
    /// Read; each change goes back to `store`.
    Read { levels: Levels, store: ZoomStore },
}

impl Default for SiteZoom {
    fn default() -> Self {
        Self { default: 1.0, kept: Kept::Memory { levels: Levels::new() } }
    }
}

impl SiteZoom {
    /// Keeps the levels in `store`, read once a page first opens.
    pub(crate) fn remember(store: ZoomStore) -> Self {
        Self { default: 1.0, kept: Kept::Unread { store } }
    }

    /// A page is opening: the levels come in, so its zoom is known by the time the page loads.
    pub(crate) fn prepare(&mut self) {
        if !matches!(self.kept, Kept::Unread { .. }) {
            return;
        }
        let Kept::Unread { store } = std::mem::replace(&mut self.kept, Kept::Memory { levels: Levels::new() }) else { return };
        let levels = (store.read)().and_then(|s| serde_json::from_str::<Value>(&s).ok()).and_then(|v| v.as_object().cloned()).map(|o| o.into_iter().filter_map(|(k, v)| Some((k, v.as_f64()?))).collect()).unwrap_or_default();
        self.kept = Kept::Read { levels, store };
    }

    /// The zoom for `url`'s site, the default when it has none (or isn't a site, like `about:blank`).
    pub(crate) fn get(&mut self, url: &str) -> f64 {
        self.prepare();
        match (&self.kept, site_of(url)) {
            (Kept::Memory { levels } | Kept::Read { levels, .. }, Some(site)) => levels.get(&site).copied().unwrap_or(self.default),
            _ => self.default,
        }
    }

    pub(crate) fn estimated_bytes(&self) -> usize {
        let levels = match &self.kept {
            Kept::Memory { levels } | Kept::Read { levels, .. } => levels,
            Kept::Unread { .. } => return 0,
        };
        levels.iter().fold(
            levels.capacity().saturating_mul(std::mem::size_of::<String>() + std::mem::size_of::<f64>() + 1),
            |acc, (k, _)| acc.saturating_add(k.capacity()),
        )
    }

    pub(crate) fn set(&mut self, url: &str, zoom: f64) {
        self.prepare();
        let Some(site) = site_of(url) else { return };
        let (levels, store) = match &mut self.kept {
            Kept::Memory { levels } => (levels, None),
            Kept::Read { levels, store } => (levels, Some(store)),
            Kept::Unread { .. } => return,
        };
        let changed = if (zoom - self.default).abs() < 0.001 { levels.remove(&site).is_some() } else { levels.insert(site, zoom) != Some(zoom) };
        if changed && let Some(store) = store {
            let map: serde_json::Map<String, Value> = levels.iter().map(|(k, v)| (k.clone(), Value::from(*v))).collect();
            (store.write)(Value::Object(map).to_string());
        }
    }
}

/// `url`'s host and port, lowercased: `localhost:3000`, `github.com`. `None` without one.
pub(crate) fn site_of(url: &str) -> Option<String> {
    let rest = url.split_once("://").map(|(_, r)| r)?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host = authority.rsplit('@').next()?;
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}
