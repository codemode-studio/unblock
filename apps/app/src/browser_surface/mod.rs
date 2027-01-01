//! The pages of the Browser: one live page for each tab, which the person and their agents share.
//! The engine draws them. The kernel a thread runs on, here or on a linked machine, says which
//! tabs there are and passes on what agents ask of them.

mod link;
mod page;
mod recording;
mod sign_ins;
pub(crate) mod tunnel;
mod whole;

use crate::{
    files::Picker,
    surface_link::{self, Call, Source, lock},
    theme::Colors,
    window::Window,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use browser_pane::{
    BrowserHost, ContextKind, ContextMenuCommand, EngineStatus, PermissionDecision, installer,
};
use link::{Link, News, Spec, What};
use page::{Calls, LEAVES, Name, Page, Picture, PictureStep, Place, Size, Surface, Waits};
use recording::Recording;
use rune::{Drag, El, Ime, Key, KeyEvent, Phase, PointerButton, Tx, el, time::Instant};
use rune_psychoscript::{Data, Host, HostNode, NodeArgs, Press, Val};
use serde_json::{Map, Value, json};
use sign_ins::{Found, Job, Task};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    path::{Path, PathBuf},
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    time::Duration,
};
use tunnel::Proxy;
use whole::Whole;

/// The size a page nobody looks at has.
const UNSEEN: (f32, f32) = (1280., 800.);
/// How long after a page didn't say what a person points at it is asked again.
const ASKS_AGAIN: Duration = Duration::from_millis(300);
/// A page an agent used keeps running out of sight for this long.
const AWAKE: Duration = Duration::from_secs(10);

type Fields = Vec<(&'static str, Data)>;

/// A picture of a page on its way.
struct Screenshot {
    name: Name,
    takes: Takes,
    wanted: Wanted,
}

enum Takes {
    Window(u64),
    Whole(Whole),
}

/// Who a picture is for: a person, as they asked for it, or the agent that waits for an answer.
enum Wanted {
    Person(Value),
    Agent(i64),
}

enum Made {
    Picture(Vec<u8>),
    Video(PathBuf),
}

/// What a view asked, taken up by the next poll.
enum Asked {
    Machines(Vec<(String, Spec)>),
    /// The space whose browser Settings shows, when this window has another one open.
    Space(Value),
    Surface(String, String, Value),
}

thread_local! {
    static SURFACES: RefCell<HashMap<String, Rc<RefCell<Surface>>>> = RefCell::default();
    static ASKED: RefCell<Vec<Asked>> = RefCell::default();
    static REFRESH: Cell<Option<f64>> = const { Cell::new(None) };
}

/// The display's refresh rate, as the last frame had it.
pub(crate) fn refresh_rate(hz: Option<f64>) {
    if hz.is_some() {
        REFRESH.set(hz);
    }
}

/// The browser of one space.
pub(crate) struct Browser {
    pub(crate) host: BrowserHost,
    pub(crate) shown_pages: crate::html_page::Pages,
    /// Where cookies and sign-ins stay, once the space is known.
    folder: Option<PathBuf>,
    /// What names this window to a kernel.
    window: String,
    /// The engine is on disk, so this window can show pages.
    installed: bool,
    links: HashMap<String, Link>,
    wanted: Vec<(String, Spec)>,
    refused: HashMap<String, String>,
    proxies: HashMap<String, Proxy>,
    pages: HashMap<Name, Page>,
    calls: Calls,
    news: Receiver<News>,
    tell: Sender<News>,
    serial: u64,
    focused: bool,
    /// The pixels of this window's display in a point.
    density: f32,
    kept: HashMap<String, Vec<Value>>,
    jobs: Vec<Job>,
    recordings: Vec<Recording>,
    screenshots: Vec<Screenshot>,
    /// What was recorded or pictured, until the view over its page takes it.
    captured: Vec<(Name, Value, Option<Made>)>,
    /// The kernel it serves, when that isn't the window's own.
    source: Option<Source>,
    /// The browser of the space Settings shows, which has no pages here.
    other: Option<Box<Browser>>,
}

impl Default for Browser {
    fn default() -> Self {
        let (tell, news) = mpsc::channel();
        Self {
            host: BrowserHost::new(),
            shown_pages: crate::html_page::Pages::default(),
            folder: None,
            window: tunnel::secret().unwrap_or_default(),
            installed: false,
            links: HashMap::new(),
            wanted: Vec::new(),
            refused: HashMap::new(),
            proxies: HashMap::new(),
            pages: HashMap::new(),
            calls: HashMap::new(),
            news,
            tell,
            serial: 0,
            focused: false,
            density: 1.,
            kept: HashMap::new(),
            jobs: Vec::new(),
            recordings: Vec::new(),
            screenshots: Vec::new(),
            captured: Vec::new(),
            source: None,
            other: None,
        }
    }
}

static WAKER: Mutex<Option<rune::Waker>> = Mutex::new(None);

/// Runs the browser's work on the window's thread, also while the desktop hides the window and
/// draws no frames for it: agents use its pages then too.
pub(crate) fn wake_through(handle: rune::AppHandle<Window>) {
    let asked = Arc::new(AtomicBool::new(false));
    let waker: rune::Waker = Arc::new(move || {
        if asked.swap(true, Ordering::AcqRel) {
            return;
        }
        let asked = asked.clone();
        handle.update_if(move |window, tx| {
            asked.store(false, Ordering::Release);
            let focused = window.browser.focused;
            poll(window, focused, tx)
        });
    });
    *lock(&WAKER) = Some(waker);
}

pub(crate) fn wake() {
    let waker = lock(&WAKER).clone();
    match waker {
        Some(waker) => waker(),
        None => crate::waker::wake(),
    }
}

/// Wakes the browser once `wait` is over. The window's own timers rest while it is hidden.
fn wake_after(wait: Duration) {
    static NEXT: Mutex<Option<Instant>> = Mutex::new(None);
    let at = Instant::now() + wait;
    let mut next = lock(&NEXT);
    if next.is_some_and(|next| next <= at && next > Instant::now()) {
        return;
    }
    *next = Some(at);
    let _ = std::thread::Builder::new()
        .name("unblock-browser-timer".into())
        .spawn(move || {
            std::thread::sleep(wait);
            wake();
        });
}

fn surfaces() -> Vec<Rc<RefCell<Surface>>> {
    SURFACES.with_borrow(|surfaces| surfaces.values().cloned().collect())
}

/// Runs a script in a page whose answer nobody waits for.
fn tell_page(host: &mut BrowserHost, page: u64, script: Value) {
    if let Ok(call) = host.send_cdp(page, "Runtime.evaluate", script, None) {
        host.cancel_cdp(call);
    }
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

impl Browser {
    /// Keeps this browser's pages in `folder`, which each space has one of.
    pub(crate) fn keep_in(&mut self, folder: &Path) {
        if self.folder.as_deref() == Some(folder) {
            return;
        }
        self.folder = Some(folder.to_owned());
        self.host.keep_in(folder.to_owned());
        self.host.set_waker(Arc::new(crate::waker::wake));
        self.host.set_message_waker(Arc::new(wake));
        self.host.set_shell_shortcut(|_| false);
        self.host.set_share_sign_ins(true);
        self.shown_pages.keep_in(folder.with_extension("pages"));
    }

    /// Also serves the space at `other`, for Settings, or no other one.
    fn serve(&mut self, other: Option<(Source, PathBuf)>) {
        let served = self
            .other
            .as_ref()
            .and_then(|browser| browser.source.as_ref());
        if served == other.as_ref().map(|(source, _)| source) {
            return;
        }
        self.other = other.map(|(source, folder)| {
            let mut browser = Self::default();
            browser.keep_in(&folder);
            browser.source = Some(source);
            browser.wanted.extend(
                self.wanted
                    .iter()
                    .find(|(name, _)| name.is_empty())
                    .cloned(),
            );
            browser.follow_machines();
            Box::new(browser)
        });
    }

    /// Works on what Settings asked of a space without pages here.
    fn work_for_settings(&mut self) {
        let news: Vec<News> = self.news.try_iter().collect();
        for News { machine, what } in news {
            match what {
                What::Work(item) => self.work(&machine, &item),
                What::SignIns(id, found) => self.found(id, found),
                What::Answered(..) | What::Lost | What::Refused(_) => {}
            }
        }
        self.host.poll_slice();
        self.work_on_jobs();
    }

    pub(crate) fn quit(&mut self) {
        if let Some(mut other) = self.other.take() {
            other.host.shutdown_sidecar();
        }
        self.links.clear();
        self.proxies.clear();
        self.host.shutdown_sidecar();
        self.shown_pages.quit();
        installer::quit();
    }

    /// Whether this window can show pages without fetching the engine first. In tests, whether one
    /// stands in for it.
    fn on_disk(&self) -> bool {
        match cfg!(test) {
            true => self
                .host
                .engine_socket()
                .is_ok_and(|socket| socket.exists()),
            false => installer::installed().is_some(),
        }
    }

    /// Starts the engine, which is fetched the first time.
    fn start(&mut self) {
        if self.folder.is_some() && (!cfg!(test) || self.on_disk()) {
            self.host.start_install();
        }
    }

    fn name_of(&self, id: u64) -> Option<Name> {
        self.pages
            .iter()
            .find(|(_, page)| page.id == id)
            .map(|(name, _)| name.clone())
    }

    /// Attaches to the kernels the view named, now that this window can show their pages. To its own
    /// kernel also before that, which can ask for the sign-ins on this computer.
    fn follow_machines(&mut self) {
        if self.folder.is_none() || self.window.is_empty() {
            return;
        }
        let source = self.source.clone().unwrap_or_else(surface_link::source);
        let draws = self.installed;
        let wanted = &self.wanted;
        self.links.retain(|machine, link| {
            wanted
                .iter()
                .any(|(each, spec)| each == machine && link.serves(draws, &source, spec))
        });
        for (machine, spec) in self.wanted.clone() {
            if self.links.contains_key(&machine) || !(draws || machine.is_empty()) {
                continue;
            }
            self.refused.remove(&machine);
            let tell = self.tell.clone();
            match Link::start(&machine, &self.window, draws, source.clone(), spec, tell) {
                Ok(link) => {
                    if let Some(kept) = self.kept.get(&machine) {
                        link.keep(kept.clone());
                    }
                    self.links.insert(machine, link);
                }
                Err(error) => eprintln!("browser: {error}"),
            }
        }
        let links = &self.links;
        self.proxies
            .retain(|machine, _| links.contains_key(machine));
    }

    /// Sends one of the link's commands and returns the id its answer has.
    fn call(
        &mut self,
        machine: &str,
        command: fn(&Spec) -> &Call,
        fields: &[(&str, Value)],
    ) -> Option<String> {
        self.serial += 1;
        let id = format!("browser-{}", self.serial);
        let link = self.links.get(machine)?;
        link.call(command(link.spec()), id.clone(), fields)
            .then_some(id)
    }

    fn answer(&mut self, name: &Name, ask: i64, outcome: Result<Value, String>) {
        self.answer_to(&name.machine, ask, outcome);
    }

    fn answer_to(&mut self, machine: &str, ask: i64, outcome: Result<Value, String>) {
        let window = json!(self.window);
        let said = match outcome {
            Ok(result) => ("result", result),
            Err(error) => ("error", json!(error)),
        };
        let fields = [("window", window), ("id", json!(ask)), said];
        self.call(machine, |spec| &spec.answer, &fields);
    }

    /// Opens the tab's page, or sends the one it has where the kernel has the tab now.
    fn show(
        &mut self,
        name: &Name,
        place: &Place,
        opened_by: &str,
        size: &Value,
    ) -> Result<u64, String> {
        if let Some(page) = self.pages.get_mut(name) {
            page.size.clone_from(size);
            if place.revision > page.place.revision {
                let again = self
                    .host
                    .tab(page.id)
                    .is_some_and(|tab| tab.url == place.url && tab.load_error.is_none());
                page.place = place.clone();
                page.left_at = Instant::now();
                match again {
                    true => self.host.reload(page.id),
                    false => self.host.navigate_with_policy(page.id, &place.url, false),
                }
            }
            return Ok(page.id);
        }
        let context = match name.machine.is_empty() {
            true => ContextKind::Default,
            false => {
                let config = self.proxy(&name.machine)?;
                self.host.set_partition_proxy(&name.machine, Some(config));
                ContextKind::RemoteServer {
                    server_id: name.machine.clone(),
                    proxy: None,
                }
            }
        };
        self.host.recover_transient_fault();
        let id = self
            .host
            .open_tab_with_context(&place.url, Vec::new(), context, false, false);
        let mut page = Page::new(id, place.clone(), opened_by.to_owned());
        page.size.clone_from(size);
        self.pages.insert(name.clone(), page);
        Ok(id)
    }

    fn proxy(&mut self, machine: &str) -> Result<browser_pane::RemoteProxyConfig, String> {
        if let Some(proxy) = self.proxies.get(machine) {
            return Ok(proxy.config());
        }
        let (open, write) = self
            .links
            .get(machine)
            .and_then(|link| link.spec().tunnel.clone())
            .ok_or("This machine can’t be reached from here.")?;
        let proxy = Proxy::start(surface_link::source(), open, write)
            .map_err(|error| format!("Couldn’t reach the other machine: {error}"))?;
        let config = proxy.config();
        self.proxies.insert(machine.to_owned(), proxy);
        Ok(config)
    }

    fn close(&mut self, name: &Name) {
        if let Some(page) = self.pages.remove(name) {
            for recording in &mut self.recordings {
                if recording.name == *name {
                    recording.stop();
                }
            }
            self.host.close_tab(page.id);
            self.calls.retain(|_, (each, _)| each != name);
        }
    }

    fn work(&mut self, machine: &str, item: &Value) {
        match item["type"].as_str() {
            Some("attached") => {
                if let Some(link) = self.links.get(machine) {
                    link.attached_in(text(&item["epoch"]));
                }
                let held = item["tabs"].as_array().cloned().unwrap_or_default();
                let gone: Vec<_> = self
                    .pages
                    .keys()
                    .filter(|name| {
                        name.machine == machine && !held.iter().any(|tab| name.is_in(machine, tab))
                    })
                    .cloned()
                    .collect();
                for name in gone {
                    self.close(&name);
                }
                for page in self.pages.values_mut() {
                    page.reported = Value::Null;
                }
                if self.focused {
                    self.attend(machine);
                }
            }
            Some("release") => {
                let name = Name {
                    machine: machine.to_owned(),
                    thread: text(&item["threadId"]),
                    tab: text(&item["tabId"]),
                };
                self.close(&name);
            }
            Some("ask") => self.asked(machine, item),
            Some("signIns") => self.find_sign_ins(machine, item),
            _ => {}
        }
    }

    fn find_sign_ins(&mut self, machine: &str, item: &Value) {
        let id = item["id"].as_i64().unwrap_or_default();
        let folder = self.folder.as_deref().map(sign_ins::folder);
        let Some(folder) = folder.filter(|_| machine.is_empty()) else {
            let refused = "Import sign-ins on the computer whose browser has them.".to_owned();
            return self.answer_to(machine, id, Err(refused));
        };
        let (ask, tell) = (item["ask"].clone(), self.tell.clone());
        let started = std::thread::Builder::new()
            .name("unblock-sign-ins".into())
            .spawn(move || {
                let what = What::SignIns(id, sign_ins::find(&ask, &folder));
                let machine = String::new();
                let _ = tell.send(News { machine, what });
                wake();
            });
        if let Err(error) = started {
            self.answer_to(machine, id, Err(error.to_string()));
        }
    }

    fn found(&mut self, id: i64, found: Found) {
        match found {
            Found::Answer(outcome) => self.answer_to("", id, outcome),
            // Without an engine no page ever stored anything.
            Found::Task(Task::Clear) if !self.on_disk() => self.answer_to("", id, Ok(json!({}))),
            Found::Task(task) => {
                self.jobs.push(Job::new(id, task));
                if self.host.status() == EngineStatus::Unchecked {
                    self.start();
                }
            }
        }
    }

    fn work_on_jobs(&mut self) {
        let mut jobs = std::mem::take(&mut self.jobs);
        jobs.retain_mut(|job| match job.step(&mut self.host) {
            Some(outcome) => {
                self.answer_to("", job.ask, outcome);
                false
            }
            None => true,
        });
        self.jobs = jobs;
    }

    fn attend(&mut self, machine: &str) {
        let fields = [("window", json!(self.window))];
        self.call(machine, |spec| &spec.attend, &fields);
    }

    fn asked(&mut self, machine: &str, item: &Value) {
        let (tab, ask) = (&item["tab"], &item["ask"]);
        let id = item["id"].as_i64().unwrap_or_default();
        let name = Name {
            machine: machine.to_owned(),
            thread: text(&tab["threadId"]),
            tab: text(&tab["tabId"]),
        };
        let place = Place {
            url: text(&tab["url"]),
            revision: tab["revision"].as_i64().unwrap_or_default(),
        };
        let page = match self.show(&name, &place, &text(&tab["openedBy"]), &tab["size"]) {
            Ok(page) => page,
            Err(error) => return self.answer(&name, id, Err(error)),
        };
        let awake = Instant::now() + AWAKE;
        if let Some(page) = self.pages.get_mut(&name) {
            page.awake_until = Some(awake);
        }
        self.host.set_tab_unthrottled(page, true);
        let done = match ask["do"].as_str() {
            Some("sync") => {
                let failed = |tab: &browser_pane::BrowserTab| tab.load_error.is_some();
                if self.host.tab(page).is_some_and(failed) {
                    self.leave(&name, |host| host.reload(page));
                }
                Value::Null
            }
            Some("settle") => return self.wait(&name, id, Waits::Settled),
            Some("step") => {
                let back = ask["delta"].as_i64() == Some(-1);
                let steps = self.host.tab(page).is_some_and(|tab| match back {
                    true => tab.can_go_back,
                    false => tab.can_go_forward,
                });
                if steps {
                    self.leave(&name, |host| match back {
                        true => host.back(page),
                        false => host.forward(page),
                    });
                }
                json!(steps)
            }
            Some("answer") => {
                let dialog = self
                    .host
                    .tab(page)
                    .and_then(|tab| tab.prompts.dialog.open());
                let (dialog, said) = (dialog.map(|dialog| dialog.id), text(&ask["text"]));
                let accept = ask["accept"] == true;
                json!(dialog.is_some_and(|dialog| {
                    self.host.answer_dialog(page, dialog, accept, said, false)
                }))
            }
            Some("console") => {
                self.listen(&name);
                let page = self.pages.get(&name);
                json!(page.map(|page| page.lines.iter().collect::<Vec<_>>()))
            }
            Some("send") => {
                self.listen(&name);
                let method = text(&ask["method"]);
                let params = ask["params"].clone();
                if method == "Page.captureScreenshot" && params["captureBeyondViewport"] == true {
                    return match Whole::start(&mut self.host, page, self.density) {
                        Ok(whole) => self.screenshots.push(Screenshot {
                            name,
                            takes: Takes::Whole(whole),
                            wanted: Wanted::Agent(id),
                        }),
                        Err(error) => self.answer(&name, id, Err(error)),
                    };
                }
                // The engine wants to know the frame of a typed call, which a plain one leaves out.
                let sent = match browser_pane::check_cdp(&method, &params, true) {
                    Ok(()) => self.host.send_cdp(page, method, params, None),
                    Err(_) => self.host.send_typed_cdp(page, method, params, None),
                };
                match sent {
                    Ok(call) => {
                        self.calls.insert(call, (name.clone(), id));
                        return self.wait(&name, id, Waits::Called(call));
                    }
                    Err(error) => return self.answer(&name, id, Err(error)),
                }
            }
            _ => return self.answer(&name, id, Err("This version can’t do that.".to_owned())),
        };
        self.answer(&name, id, Ok(done));
    }

    fn leave(&mut self, name: &Name, go: impl FnOnce(&mut BrowserHost)) {
        if let Some(page) = self.pages.get_mut(name) {
            page.left_at = Instant::now();
        }
        go(&mut self.host);
    }

    fn wait(&mut self, name: &Name, ask: i64, waits: Waits) {
        if let Some(page) = self.pages.get_mut(name) {
            page.waiting.push((ask, waits));
        }
    }

    /// Has the page say what its console does. It repeats what it said before that.
    fn listen(&mut self, name: &Name) {
        let Some(page) = self.pages.get_mut(name).filter(|page| !page.heard) else {
            return;
        };
        page.heard = true;
        for method in ["Runtime.enable", "Log.enable"] {
            if let Ok(call) = self.host.send_typed_cdp(page.id, method, json!({}), None) {
                self.host.cancel_cdp(call);
            }
        }
    }

    /// Answers what the pages have done since. Returns when the next one may have.
    fn settle(&mut self, now: Instant) -> Option<Instant> {
        let mut due: Option<Instant> = None;
        let mut answers = Vec::new();
        for (name, page) in &mut self.pages {
            let tab = self.host.tab(page.id);
            let rests = page.left_at + LEAVES;
            let loaded = tab.filter(|tab| tab.engine_confirmed() && !tab.loading);
            let dialog = tab.and_then(|tab| tab.prompts.dialog.open());
            page.waiting.retain(|(ask, waits)| {
                if let Some(dialog) = dialog {
                    let said = format!(
                        "The page waits for an answer to its dialog “{}”. Answer it with browser.act accept or dismiss.",
                        dialog.message
                    );
                    answers.push((name.clone(), *ask, Err(said)));
                    return false;
                }
                match (waits, loaded) {
                    (Waits::Settled, Some(tab)) if now >= rests => {
                        answers.push((name.clone(), *ask, Ok(page::settled(tab))));
                        false
                    }
                    (Waits::Settled, Some(_)) => {
                        due = Some(due.map_or(rests, |due| due.min(rests)));
                        true
                    }
                    (Waits::Settled, None) => true,
                    (Waits::Called(call), _) => match self.calls.contains_key(call) {
                        true => true,
                        false => false,
                    },
                }
            });
        }
        let engine = match self.host.status() {
            EngineStatus::Failed(failure) => Some(failure.to_string()),
            _ => None,
        };
        if let Some(error) = engine {
            for (name, page) in &mut self.pages {
                for (ask, _) in page.waiting.drain(..) {
                    answers.push((name.clone(), ask, Err(error.clone())));
                }
            }
            self.calls.clear();
        }
        for (name, ask, outcome) in answers {
            self.answer(&name, ask, outcome);
        }
        due
    }

    /// Takes what the engine answered, and what pages said on their consoles.
    fn hear(&mut self) {
        while let Some(event) = self.host.pop_cdp_event() {
            let page = self.pages.values_mut().find(|page| page.id == event.tab_id);
            let spoke = matches!(
                event.method.as_str(),
                "Runtime.consoleAPICalled" | "Runtime.exceptionThrown" | "Log.entryAdded"
            );
            if let Some(page) = page.filter(|page| spoke && page.heard) {
                page.line(&event.method, &event.params);
            }
        }
        let calls: Vec<u64> = self.calls.keys().copied().collect();
        for call in calls {
            let Some(answer) = self.host.take_cdp_response(call) else {
                continue;
            };
            let Some((name, ask)) = self.calls.remove(&call) else {
                continue;
            };
            let answer = answer.map_err(|error| match error["message"].as_str() {
                Some(message) => message.to_owned(),
                None => error.to_string(),
            });
            self.answer(&name, ask, answer);
        }
    }

    /// Tells the kernels where their pages are.
    fn report(&mut self) {
        let mut reports = Vec::new();
        for (name, page) in &mut self.pages {
            let attached = self.links.get(&name.machine).is_some_and(Link::attached);
            let Some(report) = self.host.tab(page.id).and_then(|tab| page.report(tab)) else {
                continue;
            };
            if attached && page.reported != report {
                page.reported = report.clone();
                reports.push((name.clone(), report));
            }
        }
        for (name, report) in reports {
            let mut fields = name.fields().to_vec();
            for field in [
                "revision",
                "status",
                "url",
                "title",
                "error",
                "canGoBack",
                "canGoForward",
            ] {
                fields.push((field, report[field].clone()));
            }
            self.call(&name.machine, |spec| &spec.report, &fields);
        }
        let mut kept: HashMap<String, Vec<Value>> = HashMap::new();
        for (name, page) in &self.pages {
            let tab = self.host.tab(page.id);
            let url = tab
                .map(|tab| tab.url.as_str())
                .filter(|url| url.starts_with("http"));
            kept.entry(name.machine.clone()).or_default().push(json!({
                "threadId": name.thread,
                "tabId": name.tab,
                "url": url.unwrap_or(&page.place.url),
                "title": tab.map_or("", |tab| &tab.title),
                "revision": page.place.revision,
                "openedBy": page.opened_by,
                "size": page.size,
            }));
        }
        if kept != self.kept {
            for (machine, link) in &self.links {
                link.keep(kept.get(machine).cloned().unwrap_or_default());
            }
            self.kept = kept;
        }
    }

    /// Brings the match the find bar names into view: the engine marks it but leaves the page where
    /// it is.
    fn go_to_matches(&mut self) {
        for page in self.pages.values_mut() {
            let Some(tab) = self.host.tab(page.id) else {
                continue;
            };
            let query = tab.find.query();
            let found = tab.find.matches().filter(|(_, total)| *total > 0);
            let found = found.map(|(number, _)| (query.to_owned(), number));
            if found.is_none() || found == page.found {
                continue;
            }
            page.found = found;
            if let Some((query, number)) = &page.found {
                let go = page::go_to_match(query, *number);
                tell_page(&mut self.host, page.id, go);
            }
        }
    }

    /// Opens what a page opened as a tab of its own thread.
    fn open_popups(&mut self) {
        let opened: Vec<_> = self.host.drain_popup_opens().collect();
        for popup in opened {
            if let Some(name) = self.name_of(popup.opener_tab_id) {
                self.open_beside(&name, &popup.url, !popup.background);
            }
        }
    }

    fn open_beside(&mut self, name: &Name, url: &str, reveal: bool) {
        let fields = [
            ("threadId", json!(name.thread)),
            ("url", json!(url)),
            ("reuseExistingTab", json!(false)),
            ("reveal", json!(reveal)),
        ];
        self.call(&name.machine, |spec| &spec.open, &fields);
    }

    /// Puts what a person downloads in their Downloads folder.
    fn save_downloads(&mut self) {
        while let Some(asked) = self.host.pop_download_save_request() {
            let path = downloads().map(|folder| unused(&folder, &asked.name));
            let path = path.as_deref().and_then(Path::to_str).map(str::to_owned);
            self.host.answer_download_save(asked.tab_id, asked.id, path);
        }
    }

    fn engine(&self, told: &mut Map<String, Value>) {
        let (state, error) = match self.host.status() {
            EngineStatus::Downloading {
                downloaded_bytes,
                total_bytes,
            } => {
                told.insert("done".to_owned(), json!(downloaded_bytes));
                told.insert("total".to_owned(), json!(total_bytes));
                ("downloading", None)
            }
            EngineStatus::Paused(_) => ("downloading", None),
            EngineStatus::Verifying => ("installing", None),
            EngineStatus::Ready => ("ready", None),
            EngineStatus::Unsupported => (
                "failed",
                Some("The browser isn’t available on this platform yet.".to_owned()),
            ),
            EngineStatus::Failed(failure) => ("failed", Some(failure.to_string())),
            _ => ("starting", None),
        };
        told.insert("engine".to_owned(), json!(state));
        if let Some(error) = error {
            told.insert("engineError".to_owned(), json!(error));
        }
    }

    /// What the view over `surface` should show.
    fn told(&self, surface: &Surface) -> Value {
        let mut told = Map::new();
        self.engine(&mut told);
        let elsewhere = surface
            .holder
            .as_ref()
            .is_some_and(|holder| *holder != self.window);
        told.insert("elsewhere".to_owned(), json!(elsewhere));
        let refused = self.refused.get(&surface.name.machine);
        if let Some(refused) = surface.refused.as_ref().or(refused) {
            told.insert("refused".to_owned(), json!(refused));
        }
        let page = self.pages.get(&surface.name);
        if let Some(tab) = page.and_then(|page| self.host.tab(page.id)) {
            told.insert("shown".to_owned(), json!(tab.engine_confirmed()));
            told.insert("loading".to_owned(), json!(tab.loading));
            told.insert("url".to_owned(), json!(tab.url));
            told.insert("title".to_owned(), json!(tab.title));
            told.insert("canGoBack".to_owned(), json!(tab.can_go_back));
            told.insert("canGoForward".to_owned(), json!(tab.can_go_forward));
            told.insert("zoom".to_owned(), json!((tab.zoom * 100.).round()));
            told.insert("failure".to_owned(), json!(tab.load_error));
            if let Some((index, total)) = tab.find.matches() {
                told.insert("found".to_owned(), json!({"index": index, "total": total}));
            }
            page::questions(tab, &mut told);
        }
        let recording = self.recordings.iter().find(|it| it.name == surface.name);
        if let Some(seconds) = recording.and_then(Recording::seconds) {
            told.insert("recording".to_owned(), json!(seconds));
        }
        Value::Object(told)
    }

    fn act(&mut self, surface: &mut Surface, action: &str, value: &Value, tx: &mut Tx) {
        let name = surface.name.clone();
        match action {
            "take" => return self.hold(surface, true),
            "retry" => {
                surface.refused = None;
                surface.asked = None;
                return self.start();
            }
            _ => {}
        }
        let Some(id) = self.pages.get(&name).map(|page| page.id) else {
            return;
        };
        let prompt = value["id"].as_u64().unwrap_or_default();
        match action {
            "back" => self.leave(&name, |host| host.back(id)),
            "forward" => self.leave(&name, |host| host.forward(id)),
            "reload" => self.leave(&name, |host| host.reload(id)),
            "stop" => self.host.stop(id),
            "focus" => tx.focus(surface.key.clone(), false),
            "zoom" => self
                .host
                .step_zoom(id, value.as_i64().unwrap_or_default() as i32),
            "find" => {
                let query = text(&value["query"]);
                match query.is_empty() {
                    true => {
                        self.host.stop_find(id, false);
                        if let Some(page) = self.pages.get_mut(&name) {
                            page.found = None;
                        }
                    }
                    false => {
                        let forward = value["back"] != true;
                        // Chromium counts on a first search and only goes to a match on the next.
                        if value["next"] != true {
                            self.host.find(id, &query, forward, false, false, true);
                        }
                        self.host.find(id, &query, forward, false, true, true);
                    }
                }
            }
            "dialog" => {
                let accept = value["accept"] == true;
                let said = text(&value["text"]);
                self.host.answer_dialog(id, prompt, accept, said, false);
            }
            "permission" => {
                let decision = match value["allow"].as_bool() {
                    Some(true) => PermissionDecision::AllowAlways,
                    Some(false) => PermissionDecision::BlockAlways,
                    None => PermissionDecision::Dismiss,
                };
                self.host.answer_permission(id, prompt, decision);
            }
            "auth" => {
                let said = value["name"]
                    .as_str()
                    .map(|name| (name.to_owned(), text(&value["password"])));
                self.host.answer_auth(id, prompt, said);
            }
            "popup" => {
                let url = self.host.take_blocked_popup_url(id);
                if let Some(url) = url.filter(|_| *value == true) {
                    self.open_beside(&name, &url, true);
                }
                self.host.dismiss_blocked_popup(id);
            }
            "picture" => {
                let take = json!({"format": "png"});
                let taken = self.host.send_cdp(id, "Page.captureScreenshot", take, None);
                if let (Ok(call), Some(page)) = (taken, self.pages.get_mut(&name)) {
                    page.point.pictures.push(Picture {
                        note: text(&value["id"]),
                        clip: value["clip"].clone(),
                        step: PictureStep::Asked(call),
                    });
                }
            }
            "screenshot" => {
                let whole = value["whole"] == true;
                let taken = match whole {
                    true => Whole::start(&mut self.host, id, self.density).map(Takes::Whole),
                    false => {
                        let take = json!({"format": "png"});
                        let call = self.host.send_cdp(id, "Page.captureScreenshot", take, None);
                        call.map(Takes::Window)
                    }
                };
                match taken {
                    Ok(takes) => self.screenshots.push(Screenshot {
                        name,
                        takes,
                        wanted: Wanted::Person(value.clone()),
                    }),
                    Err(error) => self.fail_to_capture(name, value, error),
                }
            }
            "record" => {
                let mut options = value.clone();
                options["color"] = json!(surface.color);
                let Some(folder) = self.folder.clone() else {
                    return;
                };
                if self.recordings.iter().any(|each| each.name == name) {
                    return;
                }
                let started = Recording::start(&mut self.host, name.clone(), id, &folder, options);
                match started {
                    Ok(recording) => self.recordings.push(recording),
                    Err(error) => self.fail_to_capture(name, value, error),
                }
            }
            "stopRecording" => {
                for recording in &mut self.recordings {
                    if recording.name == name {
                        recording.stop();
                    }
                }
            }
            "menu" => {
                let command = serde_json::from_value::<ContextMenuCommand>(value["run"].clone());
                self.host.run_context_menu_action(id, prompt, command.ok());
            }
            _ => {}
        }
    }

    fn fail_to_capture(&mut self, name: Name, asked: &Value, error: String) {
        let said = json!({"type": asked["type"], "error": error});
        self.captured.push((name, said, None));
    }

    /// Puts a finished picture or video where the person wants it: in the message beside the page,
    /// or in their Downloads folder when it is too big for one or the page is gone.
    fn keep_capture(&mut self, name: Name, asked: &Value, made: Made) -> Result<(), String> {
        let failed = |error: std::io::Error| format!("It can’t be saved: {error}");
        let (size, most, end) = match &made {
            Made::Picture(png) => (png.len() as u64, 10, "png".to_owned()),
            Made::Video(path) => (
                path.metadata().map_err(failed)?.len(),
                50,
                path.extension()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
            ),
        };
        let file = format!("{}.{end}", text(&asked["name"]));
        let fits = size <= most * 1024 * 1024;
        if asked["to"] == "message" && fits && self.pages.contains_key(&name) {
            let made = match made {
                Made::Video(path) => {
                    let named = unused(path.parent().unwrap_or(Path::new("")), &file);
                    std::fs::rename(&path, &named).map_err(failed)?;
                    Made::Video(named)
                }
                picture => picture,
            };
            let said = json!({"type": asked["type"], "name": file});
            self.captured.push((name, said, Some(made)));
            return Ok(());
        }
        let folder = downloads().ok_or("There is no Downloads folder to save it in.")?;
        std::fs::create_dir_all(&folder).map_err(failed)?;
        let path = unused(&folder, &file);
        match made {
            Made::Picture(png) => std::fs::write(&path, png).map_err(failed)?,
            Made::Video(from) => {
                std::fs::copy(&from, &path).map_err(failed)?;
                let _ = std::fs::remove_file(from);
            }
        }
        let said = json!({"type": asked["type"], "folder": folder});
        self.captured.push((name, said, None));
        Ok(())
    }

    /// Goes on with the pictures and videos being made. Returns when to look again.
    fn capture(&mut self, now: Instant) -> Option<Instant> {
        let mut finished = Vec::new();
        for mut shot in std::mem::take(&mut self.screenshots) {
            let answer = match &mut shot.takes {
                Takes::Window(call) => self.host.take_cdp_response(*call),
                Takes::Whole(whole) => whole.step(&mut self.host),
            };
            let Some(answer) = answer else {
                if self.pages.contains_key(&shot.name) {
                    self.screenshots.push(shot);
                }
                continue;
            };
            let outcome = answer.map_err(|error| text(&error["message"]));
            let asked = match shot.wanted {
                Wanted::Person(asked) => asked,
                Wanted::Agent(ask) => {
                    self.answer(&shot.name, ask, outcome);
                    continue;
                }
            };
            let made = outcome.and_then(|answer| {
                let png = STANDARD.decode(text(&answer["data"])).ok();
                let png = png.filter(|png| !png.is_empty());
                png.map(Made::Picture)
                    .ok_or("The page has no picture.".to_owned())
            });
            finished.push((shot.name, asked, made));
        }
        let mut due = None;
        for mut recording in std::mem::take(&mut self.recordings) {
            match recording.step(&mut self.host, now) {
                Err(next) => {
                    due = due.into_iter().chain([next]).min();
                    self.recordings.push(recording);
                }
                Ok(made) => {
                    let page = self.pages.get(&recording.name);
                    if let Some(page) = page.filter(|page| page.awake_until.is_none()) {
                        self.host.set_tab_unthrottled(page.id, false);
                    }
                    finished.push((recording.name, recording.options, made.map(Made::Video)));
                }
            }
        }
        for (name, asked, made) in finished {
            let kept = made.and_then(|made| self.keep_capture(name.clone(), &asked, made));
            if let Err(error) = kept {
                self.fail_to_capture(name, &asked, error);
            }
        }
        due
    }

    /// Has the page of `surface` show what a person can point at, and takes what they pointed at.
    /// Returns when to look again.
    fn point(&mut self, surface: &Surface, now: Instant) -> (Vec<Value>, Option<Instant>) {
        let mut events = Vec::new();
        let Some(page) = self.pages.get_mut(&surface.name) else {
            return (events, None);
        };
        let (id, rests) = (page.id, page.left_at + LEAVES);
        let point = &mut page.point;
        let host = &mut self.host;
        point.pictures.retain_mut(|picture| {
            let data = match &picture.step {
                PictureStep::Asked(call) => {
                    let Some(answer) = host.take_cdp_response(*call) else {
                        return true;
                    };
                    let (done, cutting) = mpsc::channel();
                    let clip = picture.clip.clone();
                    std::thread::spawn(move || {
                        let whole = answer.ok().map(|answer| text(&answer["data"]));
                        let _ = done.send(whole.and_then(|whole| page::cut(&whole, &clip)));
                        wake();
                    });
                    picture.step = PictureStep::Cutting(cutting);
                    return true;
                }
                PictureStep::Cutting(cutting) => match cutting.try_recv() {
                    Err(mpsc::TryRecvError::Empty) => return true,
                    cut => cut.ok().flatten(),
                },
            };
            events.push(json!({"type": "picture", "id": picture.note, "data": data}));
            false
        });
        let loaded = host
            .tab(id)
            .is_some_and(|tab| tab.engine_confirmed() && !tab.loading && tab.load_error.is_none());
        if !loaded || now < rests {
            if let Some(call) = point.listening.take() {
                host.cancel_cdp(call);
            }
            point.shown = None;
            return (events, (loaded && surface.point.is_some()).then_some(rests));
        }
        if let Some(answer) = point
            .listening
            .and_then(|call| host.take_cdp_response(call))
        {
            point.listening = None;
            match answer.map(|mut answer| answer["result"]["value"].take()) {
                // A picture comes from the engine, never from the page.
                Ok(event) if event.is_object() && event["type"] != "picture" => events.push(event),
                // Another document took this one's place, or it is one that can't be pointed at.
                _ => {
                    point.shown = None;
                    point.again_at = Some(now + ASKS_AGAIN);
                }
            }
        }
        if let Some(at) = point.again_at.filter(|at| now < *at) {
            return (events, Some(at));
        }
        point.again_at = None;
        if point.shown != surface.point {
            let nothing = json!({"on": false, "notes": []});
            let show = page::show_point(surface.point.as_ref().unwrap_or(&nothing));
            tell_page(host, id, show);
            point.shown = surface.point.clone();
        }
        if point.shown.is_some() && point.listening.is_none() {
            let next = page::next_point();
            point.listening = host.send_cdp(id, "Runtime.evaluate", next, None).ok();
            // An engine that answers nothing for a while counts as hung, and a person takes longer
            // than that to point at something. Its answer to this one shows that it isn't.
            tell_page(host, id, json!({"expression": "0"}));
        }
        (events, None)
    }

    /// Points at what is at `x` and `y` of a page that shows what can be pointed at, as it is drawn.
    fn pick(&mut self, id: u64, x: f32, y: f32, scale: f32) {
        let shows = |page: &Page| page.id == id && page.point.shown.is_some();
        let zoom = self.host.tab(id).map(|tab| tab.zoom);
        if let Some(zoom) = zoom.filter(|_| self.pages.values().any(shows)) {
            tell_page(&mut self.host, id, page::pick(x / scale, y / scale, zoom));
        }
    }

    /// Gives every page the size the kernel has for it. A page in `seen` is laid out at it by what
    /// draws it.
    fn resize(&mut self, seen: &[u64]) {
        for page in self.pages.values_mut() {
            let wanted = Size::read(&page.size);
            let tab = self.host.tab(page.id);
            let laid = tab.is_none_or(|tab| tab.laid_viewport().is_some() || tab.device.is_some());
            if wanted == page.sized && laid {
                continue;
            }
            let device = wanted.as_ref().and_then(Size::device);
            self.host.set_device(page.id, device);
            if !seen.contains(&page.id) {
                let (width, height) = wanted
                    .as_ref()
                    .map_or(UNSEEN, |size| (size.width, size.height));
                self.host.embed_resize(page.id, width, height, self.density);
            }
            page.sized = wanted;
        }
    }

    /// Asks the kernel for the tab's page, which another window may have.
    fn hold(&mut self, surface: &mut Surface, take: bool) {
        let mut fields = surface.name.fields().to_vec();
        fields.push(("window", json!(self.window)));
        fields.push(("take", json!(take)));
        let machine = surface.name.machine.clone();
        surface.asked = self
            .call(&machine, |spec| &spec.hold, &fields)
            .map(Value::from);
    }

    /// Opens the pages the views show.
    fn present(&mut self, shown: &[Rc<RefCell<Surface>>]) {
        for surface in shown {
            let surface = &mut *surface.borrow_mut();
            let attached = self
                .links
                .get(&surface.name.machine)
                .is_some_and(Link::attached);
            if surface.holder.as_deref() == Some(&*self.window) {
                surface.asked = None;
                let (name, place) = (surface.name.clone(), surface.place.clone());
                if let Err(error) = self.show(&name, &place, &surface.opened_by, &surface.size) {
                    surface.refused = Some(error);
                }
            } else if surface.holder.is_none()
                && surface.asked.is_none()
                && surface.refused.is_none()
                && attached
            {
                self.hold(surface, false);
            }
        }
    }
}

fn downloads() -> Option<PathBuf> {
    rune::dirs::AppDirs::new("unblock").and_then(|dirs| dirs.downloads().map(Path::to_owned))
}

/// A name in `folder` no file has yet.
fn unused(folder: &Path, name: &str) -> PathBuf {
    let name = Path::new(name)
        .file_name()
        .unwrap_or_else(|| "download".as_ref());
    let path = folder.join(name);
    let (stem, end) = (path.file_stem(), path.extension());
    let numbered = |number: u32| {
        let mut next = stem.unwrap_or_default().to_owned();
        next.push(format!(" ({number})"));
        if let Some(end) = end {
            next.push(".");
            next.push(end);
        }
        folder.join(next)
    };
    std::iter::once(path.clone())
        .chain((1..).map(numbered))
        .find(|path| !path.exists())
        .unwrap_or(path)
}

fn menu_fields(menu: &browser_pane::PageContextMenu) -> Fields {
    let shown = json!({
        "id": menu.id,
        "x": menu.x,
        "y": menu.y,
        "link": menu.link_url,
        "image": menu.src_url.as_ref().filter(|_| menu.is_image),
        "selection": menu.selection_text,
        "editable": menu.is_editable,
        "cut": menu.can_cut,
        "copy": menu.can_copy,
        "paste": menu.can_paste,
    });
    fields(&shown)
}

fn fields(value: &Value) -> Fields {
    const NAMES: [&str; 33] = [
        "engine",
        "engineError",
        "done",
        "total",
        "elsewhere",
        "refused",
        "shown",
        "loading",
        "url",
        "title",
        "canGoBack",
        "canGoForward",
        "zoom",
        "failure",
        "found",
        "dialog",
        "permission",
        "auth",
        "popup",
        "recording",
        "id",
        "x",
        "y",
        "link",
        "image",
        "selection",
        "editable",
        "cut",
        "copy",
        "paste",
        "host",
        "origin",
        "kind",
    ];
    NAMES
        .into_iter()
        .filter_map(|name| Some((name, Data::from_json(value.get(name)?))))
        .collect()
}

/// What a person pointed at. A picture is held like a pasted image, for the view to attach.
fn pointed(mut event: Value, picker: &Picker) -> Fields {
    let picture = event["data"].take();
    let picture = picture.as_str().and_then(|data| STANDARD.decode(data).ok());
    let mut event = Data::from_json(&event);
    if let (Data::Map(event), Some(png)) = (&mut event, picture) {
        event.insert(
            "file".to_owned(),
            picker.hold_picture("picture.png".to_owned(), png),
        );
    }
    vec![("event", event)]
}

/// Closes nothing by itself: the window that leaves a space drops its browser, and what the views
/// showed goes with it.
pub(crate) fn leave_space() {
    SURFACES.take();
    ASKED.take();
    crate::html_page::leave_space();
}

/// Gives committed and composing text to the page that has the keyboard.
pub(crate) fn on_ime(window: &mut Window, ime: &Ime, tx: &mut Tx) -> bool {
    let Some(key) = tx.focused() else {
        return false;
    };
    let browser = &mut window.browser;
    let mut hosts = [&mut browser.host, browser.shown_pages.host()].into_iter();
    hosts.any(|host| {
        host.focused_surface_tab_id(key)
            .is_some_and(|id| host.send_tab_ime(id, ime))
    })
}

/// Passes everything between the pages, the kernels and the views on. Returns whether a view was
/// told something.
pub(crate) fn poll(window: &mut Window, focused: bool, tx: &mut Tx) -> bool {
    let browser = &mut window.browser;
    let mut runs: Vec<(Press, Fields)> = Vec::new();
    let mut acts = Vec::new();
    for asked in ASKED.take() {
        match asked {
            Asked::Machines(machines) => {
                browser.wanted = machines;
                browser.installed = browser.installed || browser.on_disk();
                browser.follow_machines();
            }
            Asked::Space(space) => {
                let part = |name: &str| space[name].as_str();
                let other = window.kernel.as_ref().and_then(|kernel| {
                    kernel.other_browser(part("current")?, part("id")?, part("path")?)
                });
                browser.serve(other);
            }
            Asked::Surface(id, action, value) => acts.push((id, action, value)),
        }
    }
    if let Some(other) = &mut browser.other {
        other.work_for_settings();
    }
    // A panel that comes back can show what it drew before, so a surface stays while its page does.
    SURFACES.with_borrow_mut(|surfaces| {
        surfaces.retain(|_, surface| {
            let surface = &mut *surface.borrow_mut();
            let mounted = surface.region.is_mounted();
            let left = surface.was_mounted && !mounted;
            surface.was_mounted |= mounted;
            !left || browser.pages.contains_key(&surface.name)
        });
    });
    let shown: Vec<_> = surfaces()
        .into_iter()
        .filter(|surface| surface.borrow().region.is_mounted())
        .collect();
    let html_pages = crate::html_page::any();
    if shown.is_empty() && browser.pages.is_empty() && browser.links.is_empty() && !html_pages {
        return false;
    }

    let news: Vec<News> = browser.news.try_iter().collect();
    for News { machine, what } in news {
        match what {
            What::Work(item) => browser.work(&machine, &item),
            What::Answered(id, frame) => {
                let answered = shown
                    .iter()
                    .find(|surface| surface.borrow().asked.as_ref() == Some(&json!(id)));
                if let Some(surface) = answered {
                    surface.borrow_mut().refused = link::failure(&frame);
                }
            }
            What::SignIns(id, found) => browser.found(id, found),
            What::Lost => {
                for surface in &shown {
                    let mut surface = surface.borrow_mut();
                    if surface.name.machine == machine {
                        surface.asked = None;
                    }
                }
            }
            What::Refused(why) => {
                let why = why.unwrap_or_else(|| {
                    "Pages on this machine need a link with full access.".to_owned()
                });
                browser.refused.insert(machine, why);
            }
        }
    }

    if browser.focused != focused {
        browser.focused = focused;
        if focused {
            let machines: Vec<_> = browser.links.keys().cloned().collect();
            for machine in machines {
                browser.attend(&machine);
            }
        }
    }
    if !shown.is_empty() && browser.host.status() == EngineStatus::Unchecked {
        browser.start();
    }
    if let Some(surface) = shown.first() {
        browser.host.set_default_zoom(surface.borrow().zoom);
    }
    browser.density = tx.scale().max(1.);
    if let Some(hz) = REFRESH.get() {
        browser.host.set_display_hz(hz);
        browser.shown_pages.host().set_display_hz(hz);
    }
    for (id, action, value) in acts {
        let surface = SURFACES.with_borrow(|surfaces| surfaces.get(&id).cloned());
        if let Some(surface) = surface {
            browser.act(&mut surface.borrow_mut(), &action, &value, tx);
        }
    }
    browser.present(&shown);
    browser.host.poll_slice();
    let has_engine =
        |host: &BrowserHost| matches!(host.status(), EngineStatus::Installed | EngineStatus::Ready);
    let has_engine = has_engine(&browser.host) || has_engine(browser.shown_pages.host());
    if !browser.installed && has_engine {
        browser.installed = true;
        browser.follow_machines();
    }
    let now = Instant::now();
    let (_, asks_at) = browser.host.tick_prompts(now);
    browser.hear();
    browser.work_on_jobs();
    browser.go_to_matches();
    let mut due = browser.settle(now).into_iter().chain(asks_at).min();
    browser.report();
    browser.open_popups();
    browser.save_downloads();
    due = due.into_iter().chain(browser.capture(now)).min();
    let copied: Vec<_> = browser.host.drain_copied_texts().collect();
    for text in copied {
        tx.copy(text);
    }

    let html = crate::html_page::poll(window, tx);
    let html_due = html
        .due
        .map(|at| now + Duration::from_secs_f64((at - tx.clock()).max(0.)));
    due = due.into_iter().chain(html_due).min();
    let browser = &mut window.browser;
    let mut seen = Vec::new();
    for surface in &shown {
        let surface = surface.borrow();
        if let Some(page) = browser.pages.get(&surface.name) {
            seen.push(page.id);
        }
    }
    browser.host.set_visible_tabs(&seen);
    let mut asleep = Vec::new();
    for (name, page) in &mut browser.pages {
        let recorded = browser.recordings.iter().any(|each| each.name == *name);
        if let Some(until) = page.awake_until.filter(|_| !recorded) {
            if now >= until {
                page.awake_until = None;
                asleep.push(page.id);
            } else {
                due = Some(due.map_or(until, |due| due.min(until)));
            }
        }
    }
    browser.resize(&seen);
    for id in asleep {
        browser.host.set_tab_unthrottled(id, false);
    }
    browser
        .host
        .sync_hovered_cursor(tx, false, |id| seen.contains(&id));

    let menus: Vec<_> = browser.host.drain_context_menus().collect();
    for (id, menu) in menus {
        let name = browser.name_of(id);
        let press = shown.iter().find_map(|surface| {
            let surface = surface.borrow();
            surface
                .menu
                .clone()
                .filter(|_| Some(&surface.name) == name.as_ref())
        });
        match press {
            Some(press) => runs.push((press, menu_fields(&menu))),
            None => browser.host.run_context_menu_action(id, menu.id, None),
        }
    }
    for surface in &shown {
        let surface = &mut *surface.borrow_mut();
        let told = browser.told(surface);
        if surface.told != told {
            if let Some(press) = surface.state.clone() {
                runs.push((press, fields(&told)));
            }
            surface.told = told;
            tx.invalidate_region(surface.region.token());
        }
    }
    for surface in &shown {
        let surface = surface.borrow();
        let (events, look_at) = browser.point(&surface, now);
        due = due.into_iter().chain(look_at).min();
        if let Some(press) = &surface.on_point {
            for event in events {
                runs.push((press.clone(), pointed(event, &surface.picker)));
            }
        }
        if let Some(press) = &surface.on_capture {
            let (captured, others) = std::mem::take(&mut browser.captured)
                .into_iter()
                .partition(|(name, ..)| *name == surface.name);
            browser.captured = others;
            for (_, said, made) in captured {
                let mut event = Data::from_json(&said);
                let file = made.map(|made| match made {
                    Made::Picture(png) => surface.picker.hold_picture(text(&said["name"]), png),
                    Made::Video(path) => surface.picker.hold_file(path),
                });
                if let (Data::Map(event), Some(file)) = (&mut event, file) {
                    event.insert("file".to_owned(), file);
                }
                runs.push((press.clone(), vec![("event", event)]));
            }
        }
    }
    if let Some(due) = due {
        wake_after(
            due.saturating_duration_since(now)
                .max(Duration::from_millis(1)),
        );
    }
    let told = !runs.is_empty() || html.resized;
    for (press, fields) in runs {
        press.run(window, tx, fields);
    }
    told
}

fn call(value: &Value) -> Option<Call> {
    Some(Call {
        id: value["id"].as_str()?.to_owned(),
        input: value["input"].clone(),
    })
}

fn machine(value: &Value) -> Option<(String, Spec)> {
    Some((
        text(&value["machine"]),
        Spec {
            work: call(&value["work"])?,
            answer: call(&value["answer"])?,
            report: call(&value["report"])?,
            hold: call(&value["hold"])?,
            attend: call(&value["attend"])?,
            open: call(&value["open"])?,
            tunnel: call(&value["tunnel"]).zip(call(&value["tunnelWrite"])),
        },
    ))
}

/// Lets a view act on a page by its surface's id, `browser(id, action, value)`, and say which
/// kernels this window shows pages for, `browser("", "machines", [...])`, and the other space
/// that Settings shows, `browser("", "space", {...})`.
pub(crate) fn register(host: &mut Host<'_>) {
    let act = host.ctx().new_local_fn("browser", |ctx, args| {
        let text = |index: usize| ctx.as_str(args.get(index)).map(|text| text.to_string());
        let (Some(id), Some(action)) = (text(0), text(1)) else {
            return Ok(Val::UNDEFINED);
        };
        let value = Data::from_val(ctx, args.get(2)).to_json();
        let asked = match action.as_str() {
            "machines" => Asked::Machines(
                value
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(machine)
                    .collect(),
            ),
            "space" => Asked::Space(value),
            _ => Asked::Surface(id, action, value),
        };
        ASKED.with_borrow_mut(|all| all.push(asked));
        wake();
        Ok(Val::UNDEFINED)
    });
    host.register_module("@unblock/browser", act);
}

fn mount(args: &NodeArgs, picker: &Picker, scale: f32) -> Result<Rc<RefCell<Surface>>, String> {
    let need = |name: &str| {
        args.string(name)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .ok_or("Missing browserSurface page")
    };
    let id = need("id")?;
    let name = Name {
        machine: args.string("machine").unwrap_or_default().to_owned(),
        thread: need("threadId")?,
        tab: need("tabId")?,
    };
    let place = Place {
        url: need("url")?,
        revision: args.number("revision").unwrap_or_default() as i64,
    };
    let holder = args.string("holder").map(str::to_owned);
    let opened_by = args.string("openedBy").unwrap_or("person").to_owned();
    let size = args.data("size").map_or(Value::Null, |size| size.to_json());
    let (state, menu) = (args.press_later("onState"), args.press_later("onMenu"));
    let on_point = args.press_later("onPoint");
    let on_capture = args.press_later("onCapture");
    let ink = |name: &str| args.palette(name).map(|color| color.hex());
    let point = args.string("point").and_then(|point| {
        let mut point: Value = serde_json::from_str(point).ok()?;
        point["color"] = json!(ink("text-interactive")?);
        point["ink"] = json!(ink("bg-base")?);
        Some(point)
    });
    let color = ink("text-interactive").unwrap_or_default();
    let zoom = args.number("defaultZoom").unwrap_or(100.) / 100.;
    let dark = match args.string("appearance") {
        Some("dark") => Some(true),
        Some("light") => Some(false),
        _ => None,
    };
    let surface = SURFACES.with_borrow_mut(|surfaces| {
        let known = surfaces.get(&id);
        let same = known
            .filter(|surface| surface.borrow().name == name)
            .cloned();
        same.unwrap_or_else(|| {
            let surface = Rc::new(RefCell::new(Surface {
                key: format!("browser-page-{id}"),
                name,
                place: place.clone(),
                opened_by: opened_by.clone(),
                size: Value::Null,
                scale: 1.,
                holder: None,
                asked: None,
                refused: None,
                region: Default::default(),
                was_mounted: false,
                state: None,
                menu: None,
                point: None,
                on_point: None,
                on_capture: None,
                zoom: 1.,
                dark: None,
                color: String::new(),
                picker: picker.clone(),
                told: Value::Null,
            }));
            surfaces.insert(id.clone(), surface.clone());
            surface
        })
    });
    {
        let mut surface = surface.borrow_mut();
        if surface.holder != holder {
            surface.refused = None;
        }
        surface.place = place;
        surface.opened_by = opened_by;
        surface.size = size;
        if surface.scale != scale {
            surface.scale = scale;
            surface.region.invalidate();
        }
        surface.holder = holder;
        surface.state = state;
        surface.menu = menu;
        let picked = surface.picks();
        surface.point = point;
        if surface.picks() != picked {
            surface.region.invalidate();
        }
        surface.on_point = on_point;
        surface.on_capture = on_capture;
        surface.color = color;
        surface.zoom = zoom;
        if surface.dark != dark {
            surface.dark = dark;
            surface.region.invalidate();
        }
    }
    wake();
    Ok(surface)
}

/// Keys the app keeps from a page: its own shortcuts, and those that press what has the focus while
/// a person comments on it.
fn app_key(window: &Window, event: &KeyEvent, tx: &Tx) -> bool {
    let presses = match &event.key {
        Key::Enter => true,
        Key::Text(text) => text == " ",
        _ => false,
    };
    window.shortcut_for(event, tx).is_some() || presses && comments_on_focused(window, tx)
}

fn comments_on_focused(window: &Window, tx: &Tx) -> bool {
    let browser = &window.browser;
    tx.focused()
        .and_then(|key| browser.host.focused_surface_tab_id(key))
        .and_then(|id| browser.name_of(id))
        .is_some_and(|name| {
            surfaces().iter().any(|surface| {
                let surface = surface.borrow();
                surface.name == name && surface.picks()
            })
        })
}

/// Lies over a page being commented on and takes every press. The page can't do that itself: it
/// has nothing over it until it loaded.
fn cover(key: &str, page: u64, scale: f32) -> El {
    el().key(format!("{key}-cover"))
        .absolute(0., 0.)
        .w_full()
        .h_full()
        .pointer_buttons([PointerButton::Middle])
        .on_drag(move |window: &mut Window, drag: &mut Drag, tx| {
            let browser = &mut window.browser;
            match drag.phase {
                Phase::Down => {
                    browser.host.focus_tab(page);
                }
                Phase::Up if !drag.cancelled && tx.button() == PointerButton::Primary => {
                    browser.pick(page, drag.x, drag.y, scale);
                }
                Phase::Move | Phase::Up => {}
            }
        })
        .on_secondary_press(|_: &mut Window, _, _| {})
}

pub(crate) fn node(colors: Colors, picker: Picker) -> HostNode {
    HostNode::new("browserSurface", move |args| {
        let side = |name: &str| {
            args.number(name)
                .filter(|side| side.is_finite() && *side >= 1.)
                .ok_or("Missing browserSurface size")
        };
        let (w, h) = (side("width")? as f32, side("height")? as f32);
        let label = args.string("label").unwrap_or("Browser").to_owned();
        let scale = args.number("scale").unwrap_or(1.) as f32;
        let surface = mount(args, &picker, scale)?;
        let pictured = args.flag("pictured");
        // The surface owns the region, so what it draws must not own it back.
        let (drawn, name) = (Rc::downgrade(&surface), surface.borrow().name.clone());
        let colors = colors.clone();
        let surface = surface.borrow();
        Ok(el()
            .key(format!("browser-{}", surface.key))
            .size(w, h)
            .retained(&surface.region, move |window: &Window, cx| {
                let browser = &window.browser;
                let page = browser.pages.get(&name);
                let (Some(page), Some(surface)) = (page, drawn.upgrade()) else {
                    return el();
                };
                let palette = colors.borrow();
                let dark = palette["bg-base"].luminance() < palette["text-strong"].luminance();
                let dark = surface.borrow().dark.unwrap_or(dark);
                browser.host.set_color_scheme(dark);
                browser.host.set_render_tier(cx.render_tier());
                let (key, covered, scale) = {
                    let surface = surface.borrow();
                    (surface.key.clone(), surface.picks(), surface.scale)
                };
                let drawn = browser
                    .host
                    .surface_el_with_read(
                        key.clone(),
                        page.id,
                        cx.env().scale,
                        1. / scale,
                        |window: &Window| &window.browser.host,
                        |window: &mut Window| &mut window.browser.host,
                        |window: &mut Window, id| {
                            window.browser.host.focus_tab(id);
                        },
                        app_key,
                    )
                    .label(label.clone())
                    .no_focus_ring()
                    .size(w, h)
                    .children(covered.then(|| cover(&key, page.id, scale)));
                let drawn = match scale < 1. {
                    true => drawn.surface_unscaled(false),
                    false => drawn,
                };
                match pictured {
                    true => drawn.inert(),
                    false => drawn,
                }
            }))
    })
    .props(|name| {
        matches!(
            name,
            "id" | "machine"
                | "threadId"
                | "tabId"
                | "url"
                | "revision"
                | "holder"
                | "openedBy"
                | "size"
                | "scale"
                | "pictured"
                | "width"
                | "height"
                | "label"
                | "onState"
                | "onMenu"
                | "point"
                | "onPoint"
                | "onCapture"
                | "defaultZoom"
                | "appearance"
        )
    })
}
