//! Sign-ins from the other browsers on this computer: which there are, the sites they are signed in
//! to, and copying their cookies into the space's profile. Clearing that profile is here too.

use browser_pane::{
    BrowserHost, EngineStatus,
    cookies::{
        CookieRead, ImportFailure, ProfileEvent, SiteList,
        database::SnapshotScratch,
        format::{chunk_for_wire, prepare_for_import},
        site_icons::{site_own_icon, write_browser_icon, write_site_icons},
        sites::{cookie_site, signs_in},
        sources::{list_source_sites, list_sources, read_source_cookies},
    },
    protocol::WireCookie,
};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// One line to the engine holds at most this many cookies and bytes.
const LINE: (usize, usize) = (1_000, 2 * 1024 * 1024);

/// The engine stays up this long for a job when no page needs it.
const STAYS: Duration = Duration::from_secs(60);

/// The sites a browser is signed in to are read again for a page after this long.
const FRESH: Duration = Duration::from_secs(300);

/// The most an icon's color adds up to, of 765, when it is lost on a dark window.
const DARK: u32 = 210;
const SIDE: u32 = 32;

/// What a worker thread found out for the kernel.
pub(super) enum Found {
    Answer(Result<Value, String>),
    /// Something the engine still has to do.
    Task(Task),
}

pub(super) enum Task {
    /// Cookies to take, a line at a time, and how many of the browser's can't be taken.
    Import {
        lines: Vec<Vec<WireCookie>>,
        skipped: u32,
    },
    /// Everything the pages stored goes.
    Clear,
    /// The answer for a page of `site`, unless someone is signed in to it here already.
    Offer { site: String, offer: Value },
}

/// A task the engine works on for the kernel's question `ask`.
pub(super) struct Job {
    pub(super) ask: i64,
    task: Task,
    waits: Option<HashSet<u64>>,
    imported: u32,
}

/// A site's icon file, and whether it is too dark to see without something light behind it. None for
/// a file that can't be drawn.
fn icon(folder: &Path, file: &str) -> Option<Value> {
    let bytes = std::fs::read(folder.join(file)).ok()?;
    let decoded = match file.ends_with(".svg") {
        true => rune::image::svg_rgba(&bytes, SIDE),
        false => rune::image::raster_rgba_contain(&bytes, SIDE, SIDE, Default::default()),
    };
    let (_, _, pixels) = decoded.ok()?;
    let mut seen = pixels
        .as_chunks::<4>()
        .0
        .iter()
        .filter(|pixel| pixel[3] > 127)
        .peekable();
    let dark = seen.peek().is_some()
        && seen.all(|pixel| pixel[..3].iter().map(|part| u32::from(*part)).sum::<u32>() < DARK);
    Some(json!({"file": file, "dark": dark}))
}

fn why(failure: ImportFailure) -> String {
    match failure {
        ImportFailure::Key => {
            "This computer’s keychain didn’t give the key to that browser’s sign-ins. Try again and allow it."
        }
        ImportFailure::Access if cfg!(target_os = "macos") => {
            "macOS didn’t let Unblock read that browser. Give Unblock Full Disk Access in System Settings, then try again."
        }
        ImportFailure::Access => "Unblock may not read that browser’s files.",
        ImportFailure::Locked => {
            "That browser is using its sign-ins right now. Close it and try again."
        }
        ImportFailure::Read | ImportFailure::Format | ImportFailure::Storage => {
            "Couldn’t read that browser’s sign-ins."
        }
    }
    .to_owned()
}

fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0., |since| since.as_secs_f64())
}

/// Reads what the kernel asked for, with working copies in `folder`. It copies databases and may
/// wait for a person at the keychain, so it has a thread of its own.
pub(super) fn find(ask: &Value, folder: &Path) -> Found {
    if ask["do"] == "icons" {
        return own_icons(ask, &folder.join("icons"));
    }
    // One at a time: each may ask the keychain, which a person answers once for all that follow.
    static ONE: Mutex<()> = Mutex::new(());
    let _one = super::lock(&ONE);
    let scratch = SnapshotScratch::new(folder.join("copies"));
    let icons = folder.join("icons");
    let part = |name: &str| ask[name].as_str().unwrap_or_default();
    let (source, profile) = (part("source"), part("profile"));
    match part("do") {
        "sources" => {
            let sources: Vec<_> = list_sources()
                .into_iter()
                .map(|source| {
                    json!({"id": source.id, "name": source.name, "profiles": source.profiles,
                        "icon": write_browser_icon(&source.id, &icons)})
                })
                .collect();
            Found::Answer(Ok(json!({"sources": sources, "icons": icons})))
        }
        "sites" => {
            let listed = match list_source_sites(source, profile, &scratch, now()) {
                SiteList::Listed { sites, .. } => sites,
                SiteList::Failed { reason } => return Found::Answer(Err(why(reason))),
            };
            let names: Vec<&str> = listed.iter().map(|each| &*each.site).collect();
            let files = write_site_icons(source, profile, &names, &scratch, &icons);
            let sites: Vec<_> = listed
                .iter()
                .map(|each| {
                    json!({"site": each.site, "signedIn": each.signed_in,
                        "icon": files.get(&each.site).and_then(|file| icon(&icons, file))})
                })
                .collect();
            Found::Answer(Ok(json!({"sites": sites, "icons": icons})))
        }
        "import" => {
            let sites: Option<Vec<_>> = ask["sites"].as_array().map(|sites| {
                let sites = sites.iter().filter_map(Value::as_str);
                sites.map(str::to_owned).collect()
            });
            match read_source_cookies(source, profile, &scratch, sites.as_deref()) {
                Ok(read) => Found::Task(import(read)),
                Err(failure) => Found::Answer(Err(why(failure))),
            }
        }
        "clear" => Found::Task(Task::Clear),
        "offer" => offer(part("host"), &scratch, &icons),
        _ => Found::Answer(Err("This version can’t do that.".to_owned())),
    }
}

/// Asks sites that the other browser has no icon of for theirs.
fn own_icons(ask: &Value, folder: &Path) -> Found {
    let sites = ask["sites"].as_array().into_iter().flatten();
    let sites: Vec<_> = sites.filter_map(Value::as_str).collect();
    let icons: Map<String, Value> = std::thread::scope(|scope| {
        let asked: Vec<_> = sites
            .into_iter()
            .map(|site| (site, scope.spawn(move || site_own_icon(site, folder))))
            .collect();
        let found = asked.into_iter().filter_map(|(site, file)| {
            let file = file.join().ok().flatten()?;
            Some((site.to_owned(), icon(folder, &file)?))
        });
        found.collect()
    });
    Found::Answer(Ok(json!({"icons": icons})))
}

fn import(read: CookieRead) -> Task {
    let (cookies, dropped) = prepare_for_import(&read.cookies, now());
    Task::Import {
        lines: chunk_for_wire(cookies, LINE.0, LINE.1),
        skipped: read.protected + read.failed + read.skipped + dropped,
    }
}

/// The browsers signed in to the site of a page at `host`.
fn offer(host: &str, scratch: &SnapshotScratch, icons: &Path) -> Found {
    let Some(site) = cookie_site(host) else {
        return Found::Answer(Ok(Value::Null));
    };
    let mut from = Vec::new();
    for source in list_sources() {
        for profile in &source.profiles {
            if !signed_in(&source.id, &profile.id, scratch).contains(&site) {
                continue;
            }
            let name = match source.profiles.len() {
                1 => source.name.clone(),
                _ => format!("{} · {}", source.name, profile.name),
            };
            from.push(
                json!({"source": source.id, "profile": profile.id, "name": name,
                "icon": write_browser_icon(&source.id, icons)}),
            );
        }
    }
    match from.is_empty() {
        true => Found::Answer(Ok(Value::Null)),
        false => {
            let offer = json!({"site": site, "from": from, "icons": icons});
            Found::Task(Task::Offer { site, offer })
        }
    }
}

type SignedIn = HashMap<(String, String), (Instant, HashSet<String>)>;

fn signed_in(source: &str, profile: &str, scratch: &SnapshotScratch) -> HashSet<String> {
    static READ: Mutex<Option<SignedIn>> = Mutex::new(None);
    let key = (source.to_owned(), profile.to_owned());
    let mut read = super::lock(&READ);
    let read = read.get_or_insert_default();
    if let Some((at, sites)) = read.get(&key)
        && at.elapsed() < FRESH
    {
        return sites.clone();
    }
    let sites: HashSet<_> = match list_source_sites(source, profile, scratch, now()) {
        SiteList::Listed { sites, .. } => {
            let kept = sites.into_iter().filter(|each| each.signed_in);
            kept.map(|each| each.site).collect()
        }
        SiteList::Failed { .. } => HashSet::new(),
    };
    read.insert(key, (Instant::now(), sites.clone()));
    sites
}

impl Job {
    pub(super) fn new(ask: i64, task: Task) -> Self {
        Self {
            ask,
            task,
            waits: None,
            imported: 0,
        }
    }

    /// Takes the job a step further once the engine runs. The answer, when it is done.
    pub(super) fn step(&mut self, host: &mut BrowserHost) -> Option<Result<Value, String>> {
        if let EngineStatus::Failed(failure) = host.status() {
            return Some(Err(failure.to_string()));
        }
        let runs = host.has_live_sidecar();
        let Some(waits) = &self.waits else {
            match host.status() {
                EngineStatus::Ready if runs && host.engine_cookies() => self.start(host),
                EngineStatus::Installed | EngineStatus::Ready if !runs => host.prepare(STAYS),
                _ => {}
            }
            return self.done();
        };
        let ours = |event: &ProfileEvent| waits.contains(&id_of(event));
        for event in host.take_profile_events_matching(ours) {
            if let Some(outcome) = self.hear(event, host) {
                return Some(outcome);
            }
        }
        if !runs && self.waits.as_ref().is_some_and(|waits| !waits.is_empty()) {
            return Some(Err("The browser closed. Try again.".to_owned()));
        }
        self.done()
    }

    fn start(&mut self, host: &mut BrowserHost) {
        let asked: HashSet<_> = match &mut self.task {
            Task::Import { lines, .. } => std::mem::take(lines)
                .into_iter()
                .filter_map(|line| host.import_profile_cookies(None, line))
                .collect(),
            Task::Clear | Task::Offer { .. } => {
                host.request_profile_cookies(None).into_iter().collect()
            }
        };
        self.waits = Some(asked);
    }

    fn hear(
        &mut self,
        event: ProfileEvent,
        host: &mut BrowserHost,
    ) -> Option<Result<Value, String>> {
        let waits = self.waits.get_or_insert_default();
        waits.remove(&id_of(&event));
        match (event, &mut self.task) {
            (
                ProfileEvent::CookiesImported {
                    imported,
                    failed,
                    error,
                    ..
                },
                Task::Import { skipped, .. },
            ) => {
                if let Some(error) = error {
                    eprintln!("browser: importing sign-ins: {error}");
                    return Some(Err("The browser couldn’t save the sign-ins.".to_owned()));
                }
                self.imported += imported;
                *skipped += failed;
            }
            (ProfileEvent::CookiesListed { cookies, .. }, Task::Clear) => {
                waits.extend(host.clear_profile_data(origins(&cookies)));
            }
            (ProfileEvent::ActionDone { ok: false, .. }, _) => {
                return Some(Err(
                    "The browser couldn’t clear everything. Try again.".to_owned()
                ));
            }
            (ProfileEvent::CookiesListed { cookies, .. }, Task::Offer { site, offer }) => {
                let here = cookies.iter().any(|cookie| {
                    signs_in(&cookie.name, cookie.http_only, cookie.expires.is_some())
                        && cookie_site(&cookie.host).as_ref() == Some(site)
                });
                if here {
                    *offer = Value::Null;
                }
            }
            _ => {}
        }
        None
    }

    fn done(&mut self) -> Option<Result<Value, String>> {
        let done = self.waits.as_ref().is_some_and(HashSet::is_empty);
        done.then(|| {
            Ok(match &mut self.task {
                Task::Import { skipped, .. } => {
                    json!({"imported": self.imported, "skipped": skipped})
                }
                Task::Clear => json!({}),
                Task::Offer { offer, .. } => offer.take(),
            })
        })
    }
}

/// The sites with cookies, which the engine checks for anything left after it cleared them.
fn origins(cookies: &[WireCookie]) -> Vec<String> {
    let hosts: HashSet<_> = cookies
        .iter()
        .map(|cookie| cookie.host.trim_start_matches('.'))
        .filter(|host| !host.is_empty())
        .collect();
    hosts
        .into_iter()
        .map(|host| match host.contains(':') && !host.starts_with('[') {
            true => format!("[{host}]"),
            false => host.to_owned(),
        })
        .flat_map(|host| [format!("https://{host}"), format!("http://{host}")])
        .collect()
}

fn id_of(event: &ProfileEvent) -> u64 {
    match event {
        ProfileEvent::CookiesListed { request_id, .. }
        | ProfileEvent::CookiesImported { request_id, .. }
        | ProfileEvent::ProbeReady { request_id, .. }
        | ProfileEvent::ActionDone { request_id, .. } => *request_id,
    }
}

/// Where a space keeps what it reads from other browsers.
pub(super) fn folder(space: &Path) -> PathBuf {
    space.join("import")
}

#[cfg(test)]
mod tests {
    use super::{icon, signs_in};
    use std::path::Path;

    #[test]
    fn a_cookie_signs_someone_in_only_when_it_lasts_and_scripts_cannot_read_it() {
        for name in [
            "user_session",
            "auth_token",
            "li_at",
            "__Host-session",
            "token_v2",
        ] {
            assert!(signs_in(name, true, true), "{name}");
        }
        // GitHub gives every visitor one that ends with the browser.
        assert!(!signs_in("_gh_sess", true, false));
        assert!(!signs_in("csrf_token", true, true));
        assert!(!signs_in("ajs_user_id", false, true));
        assert!(!signs_in("__cf_bm", true, true));
    }

    #[test]
    fn an_icon_lost_on_a_dark_window_is_told_from_the_others() {
        let brands = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/brands");
        let dark = |file: &str| icon(&brands, file).map(|icon| icon["dark"].clone());
        assert_eq!(dark("github.svg"), Some(true.into()));
        for file in ["gitlab.svg", "slack.svg", "linear.svg"] {
            assert_eq!(dark(file), Some(false.into()), "{file}");
        }
        assert_eq!(dark("missing.svg"), None);
    }
}
