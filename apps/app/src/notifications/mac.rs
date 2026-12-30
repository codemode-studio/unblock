//! Posts to Notification Center with a sound of the app's own, which `rune_notify` can't name.
//! macOS plays it, so Focus, the mute key and the app's switches in System Settings all apply.
//! Permission, clicks and removal stay with `rune_notify`, which knows a notification by its id.

use rune_notify::PermissionOptions;
use rune_objc::{AnyObject, Block, NSString, Retained, autoreleasepool, class, msg_send};

use super::{PostedNotification, pending, upsert_pending};

/// `UNNotificationInterruptionLevel`.
const ACTIVE: usize = 1;
const TIME_SENSITIVE: usize = 2;

/// Answers whether this process can post at all. The first post asks the person for permission.
pub fn post(item: &PostedNotification) -> bool {
    if !rune_notify::available() {
        return false;
    }
    let id = item.id.clone();
    upsert_pending(
        &mut pending().lock().unwrap_or_else(|e| e.into_inner()).awaiting,
        item.clone(),
    );
    rune_notify::request_permission_with_options(
        PermissionOptions::new().sound(true),
        move |permission| {
            // Held while adding, so a dismissal comes either before it or after it.
            let mut state = pending().lock().unwrap_or_else(|e| e.into_inner());
            let Some(at) = state.awaiting.iter().position(|item| item.id == id) else {
                return;
            };
            let item = state.awaiting.remove(at);
            if permission.is_allowed() {
                add(&item);
            }
        },
    );
    true
}

fn add(item: &PostedNotification) {
    let text = |text: &str| NSString::from(text);
    let (id, title, body, thread) = (
        text(&item.id),
        text(&item.title),
        text(&item.body),
        text(&item.thread_id),
    );
    let key = text("threadId");
    let level = if item.time_sensitive {
        TIME_SENSITIVE
    } else {
        ACTIVE
    };
    // SAFETY: the app is bundled, so the notification center exists. Every message matches its
    // selector's signature, and the strings outlive the calls, which copy or retain them.
    autoreleasepool(|| unsafe {
        let content: *mut AnyObject = msg_send![class!(UNMutableNotificationContent), new];
        let Some(content) = Retained::from_retained(content) else {
            return;
        };
        let content = content.as_ptr();
        let info: *mut AnyObject = msg_send![
            class!(NSDictionary),
            dictionaryWithObject: thread.as_objc_ptr(),
            forKey: key.as_objc_ptr()
        ];
        let _: () = msg_send![content, setTitle: title.as_objc_ptr()];
        let _: () = msg_send![content, setBody: body.as_objc_ptr()];
        let _: () = msg_send![content, setUserInfo: info];
        let _: () = msg_send![content, setThreadIdentifier: thread.as_objc_ptr()];
        let _: () = msg_send![content, setInterruptionLevel: level];
        if let Some(sound) = &item.sound {
            let file = text(&format!("{}.wav", crate::chime::named(sound).name));
            let sound: *mut AnyObject =
                msg_send![class!(UNNotificationSound), soundNamed: file.as_objc_ptr()];
            let _: () = msg_send![content, setSound: sound];
        }
        let request: *mut AnyObject = msg_send![
            class!(UNNotificationRequest),
            requestWithIdentifier: id.as_objc_ptr(),
            content: content,
            trigger: std::ptr::null::<AnyObject>()
        ];
        let center: *mut AnyObject =
            msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
        let _: () = msg_send![
            center,
            addNotificationRequest: request,
            withCompletionHandler: std::ptr::null::<Block<dyn Fn(*mut AnyObject)>>()
        ];
    });
}
