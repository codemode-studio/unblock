use std::rc::Rc;
use std::sync::{Mutex, OnceLock};

use rune_notify::{Identity, Permission};
use rune_psychoscript::Data;

#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "macos")]
use mac::post as post_now;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PostedNotification {
    pub id: String,
    pub thread_id: String,
    pub title: String,
    pub body: String,
    pub time_sensitive: bool,
    /// The name of the sound that plays with it.
    pub sound: Option<String>,
}

pub trait NotificationSink {
    fn post(&self, notification: &PostedNotification);
    fn dismiss(&self, id: &str);
    fn dismiss_group(&self, thread_id: &str);
    fn preview(&self, sound: &str);
    fn poll_clicks(&self) -> Vec<String>;
}

#[derive(Default)]
struct PendingState {
    probe_done: bool,
    queue: Vec<PostedNotification>,
    /// What macOS shows once the person answers its permission prompt.
    awaiting: Vec<PostedNotification>,
}

impl PendingState {
    fn forget(&mut self, gone: impl Fn(&PostedNotification) -> bool) {
        self.queue.retain(|item| !gone(item));
        self.awaiting.retain(|item| !gone(item));
    }
}

fn clicks() -> &'static Mutex<Vec<String>> {
    static QUEUE: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
    QUEUE.get_or_init(|| Mutex::new(Vec::new()))
}

fn waker() -> &'static Mutex<Option<rune::Waker>> {
    static WAKER: OnceLock<Mutex<Option<rune::Waker>>> = OnceLock::new();
    WAKER.get_or_init(|| Mutex::new(None))
}

fn pending() -> &'static Mutex<PendingState> {
    static PENDING: OnceLock<Mutex<PendingState>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(PendingState::default()))
}

static WINDOW: Mutex<Option<rune::AppHandle<crate::window::Window>>> = Mutex::new(None);

/// Lets a click raise the window with the token some Linux desktops send with it.
pub(crate) fn raise_through(handle: rune::AppHandle<crate::window::Window>) {
    if let Ok(mut window) = WINDOW.lock() {
        *window = Some(handle);
    }
}

pub fn set_waker(next: rune::Waker) {
    if let Ok(mut guard) = waker().lock() {
        *guard = Some(next);
    }
}

fn push_click(thread_id: &str) {
    if thread_id.is_empty() {
        return;
    }
    if let Ok(mut queue) = clicks().lock() {
        queue.push(thread_id.to_owned());
    }
    if let Ok(guard) = waker().lock()
        && let Some(wake) = guard.as_ref()
    {
        wake();
    }
}

#[cfg(not(target_os = "macos"))]
fn post_now(item: &PostedNotification) -> bool {
    use rune_notify::{Notification, Urgency};

    let urgency = if item.time_sensitive {
        Urgency::TimeSensitive
    } else {
        Urgency::Normal
    };
    let posted = rune_notify::post(
        &Notification::new(&item.id, &item.title)
            .body(&item.body)
            .info("threadId", &item.thread_id)
            .group(&item.thread_id)
            .urgency(urgency),
    );
    if posted && let Some(sound) = &item.sound {
        crate::chime::alert(sound);
    }
    posted
}

fn upsert_pending(queue: &mut Vec<PostedNotification>, item: PostedNotification) {
    if let Some(existing) = queue.iter_mut().find(|entry| entry.id == item.id) {
        *existing = item;
    } else {
        queue.push(item);
    }
}

fn flush_pending() {
    let queued = {
        let mut state = pending().lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut state.queue)
    };
    for item in queued {
        let _ = post_now(&item);
    }
}

fn handle_readiness(permission: Permission) {
    let queued = {
        let mut state = pending().lock().unwrap_or_else(|e| e.into_inner());
        state.probe_done = true;
        std::mem::take(&mut state.queue)
    };
    if permission.is_allowed() {
        for item in queued {
            let _ = post_now(&item);
        }
    }
}

static REGISTERED: OnceLock<()> = OnceLock::new();

pub fn register() {
    let _ = REGISTERED.set(());
    let _ = rune_notify::register(&Identity::new(crate::APP_ID, "Unblock"));
    rune_notify::on_click(|click| {
        if let Some(thread_id) = click.get("threadId") {
            push_click(thread_id);
        }
        if let Some(token) = click.activation_token()
            && let Ok(window) = WINDOW.lock()
            && let Some(window) = window.as_ref()
        {
            window.activate(token);
        }
    });
    rune_notify::on_permission_change(handle_readiness);
    rune_notify::permission(handle_readiness);
    rune_notify::prepare();
}

/// Where a window's notifications go: the system, or nowhere in an app that never registered.
pub fn sink() -> Rc<dyn NotificationSink> {
    match REGISTERED.get() {
        Some(()) => Rc::new(OsNotificationSink),
        None => Rc::new(Silent),
    }
}

struct Silent;

impl NotificationSink for Silent {
    fn post(&self, _: &PostedNotification) {}
    fn dismiss(&self, _: &str) {}
    fn dismiss_group(&self, _: &str) {}
    fn preview(&self, _: &str) {}
    fn poll_clicks(&self) -> Vec<String> {
        Vec::new()
    }
}

#[derive(Default)]
pub struct OsNotificationSink;

impl NotificationSink for OsNotificationSink {
    fn post(&self, item: &PostedNotification) {
        if post_now(item) {
            return;
        }
        let queued = {
            let mut state = pending().lock().unwrap_or_else(|e| e.into_inner());
            if !state.probe_done {
                upsert_pending(&mut state.queue, item.clone());
                true
            } else {
                false
            }
        };
        if queued {
            if rune_notify::available() {
                flush_pending();
            }
        } else {
            let _ = post_now(item);
        }
    }

    fn dismiss(&self, id: &str) {
        if let Ok(mut state) = pending().lock() {
            state.forget(|item| item.id == id);
        }
        rune_notify::remove(&[id]);
    }

    fn dismiss_group(&self, thread_id: &str) {
        if let Ok(mut state) = pending().lock() {
            state.forget(|item| item.thread_id == thread_id);
        }
        rune_notify::remove_group(thread_id);
    }

    fn preview(&self, sound: &str) {
        crate::chime::preview(sound);
    }

    fn poll_clicks(&self) -> Vec<String> {
        clicks()
            .lock()
            .map(|mut queue| std::mem::take(&mut *queue))
            .unwrap_or_default()
    }
}

pub fn apply(sink: &dyn NotificationSink, actions: Data) {
    let Data::List(items) = actions else {
        return;
    };
    for entry in items {
        let Some(kind) = entry.get("kind").as_str() else {
            continue;
        };
        match kind {
            "post" => {
                let (Some(id), Some(thread_id), Some(title), Some(body)) = (
                    entry.get("id").as_str(),
                    entry.get("threadId").as_str(),
                    entry.get("title").as_str(),
                    entry.get("body").as_str(),
                ) else {
                    continue;
                };
                let time_sensitive = entry
                    .get("urgency")
                    .as_str()
                    .is_some_and(|u| u == "time-sensitive");
                let sound = entry.get("sound").as_str().map(str::to_owned);
                sink.post(&PostedNotification {
                    id: id.to_owned(),
                    thread_id: thread_id.to_owned(),
                    title: title.to_owned(),
                    body: body.to_owned(),
                    time_sensitive,
                    sound,
                });
            }
            "sound" => {
                if let Some(sound) = entry.get("sound").as_str() {
                    sink.preview(sound);
                }
            }
            "dismiss" => {
                if let Some(id) = entry.get("id").as_str() {
                    sink.dismiss(id);
                }
            }
            "dismissGroup" => {
                if let Some(thread_id) = entry.get("threadId").as_str() {
                    sink.dismiss_group(thread_id);
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
#[derive(Default)]
pub struct RecordingSink {
    pub posted: std::cell::RefCell<Vec<PostedNotification>>,
    pub previewed: std::cell::RefCell<Vec<String>>,
    pub dismissed: std::cell::RefCell<Vec<String>>,
    pub dismissed_groups: std::cell::RefCell<Vec<String>>,
    clicks: std::cell::RefCell<Vec<String>>,
}

#[cfg(test)]
impl RecordingSink {
    pub fn push_click(&self, thread_id: impl Into<String>) {
        self.clicks.borrow_mut().push(thread_id.into());
    }
}

#[cfg(test)]
impl NotificationSink for RecordingSink {
    fn post(&self, notification: &PostedNotification) {
        self.posted.borrow_mut().push(notification.clone());
    }

    fn dismiss(&self, id: &str) {
        self.dismissed.borrow_mut().push(id.to_owned());
    }

    fn dismiss_group(&self, thread_id: &str) {
        self.dismissed_groups
            .borrow_mut()
            .push(thread_id.to_owned());
    }

    fn preview(&self, sound: &str) {
        self.previewed.borrow_mut().push(sound.to_owned());
    }

    fn poll_clicks(&self) -> Vec<String> {
        std::mem::take(&mut *self.clicks.borrow_mut())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn push_click_enqueues_thread_and_invokes_registered_waker() {
        let wakes = Arc::new(AtomicUsize::new(0));
        let counter = wakes.clone();
        set_waker(Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        }));
        let _ = OsNotificationSink.poll_clicks();
        push_click("thread-wake-test");
        assert_eq!(wakes.load(Ordering::SeqCst), 1);
        assert_eq!(
            OsNotificationSink.poll_clicks(),
            vec!["thread-wake-test".to_owned()]
        );
    }

    fn sample(id: &str, body: &str) -> PostedNotification {
        PostedNotification {
            id: id.to_owned(),
            thread_id: "t1".to_owned(),
            title: "T".to_owned(),
            body: body.to_owned(),
            time_sensitive: false,
            sound: Some("felt".to_owned()),
        }
    }

    #[test]
    fn a_dismissed_notification_no_longer_waits_for_permission() {
        let mut state = PendingState::default();
        upsert_pending(&mut state.awaiting, sample("a", "one"));
        upsert_pending(&mut state.awaiting, sample("b", "two"));
        state.forget(|item| item.id == "a");
        assert_eq!(state.awaiting, [sample("b", "two")]);
        state.forget(|item| item.thread_id == "t1");
        assert!(state.awaiting.is_empty());
    }

    #[test]
    fn upsert_pending_replaces_same_id_and_preserves_order() {
        let mut queue = Vec::new();
        upsert_pending(&mut queue, sample("a", "one"));
        upsert_pending(&mut queue, sample("b", "two"));
        upsert_pending(&mut queue, sample("a", "updated"));
        assert_eq!(queue.len(), 2);
        assert_eq!(queue[0].id, "a");
        assert_eq!(queue[0].body, "updated");
        assert_eq!(queue[1].id, "b");
    }
}
