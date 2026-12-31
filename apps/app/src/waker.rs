//! Wakes the window's loop from another thread.

use std::sync::{LazyLock, Mutex};

static WAKER: LazyLock<Mutex<Option<rune::Waker>>> = LazyLock::new(|| Mutex::new(None));

pub fn set_waker(waker: rune::Waker) {
    if let Ok(mut guard) = WAKER.lock() {
        *guard = Some(waker);
    }
}

pub fn wake() {
    if let Ok(guard) = WAKER.lock()
        && let Some(waker) = guard.as_ref()
    {
        waker();
    }
}
