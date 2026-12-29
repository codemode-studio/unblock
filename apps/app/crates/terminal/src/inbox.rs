//! The way into a terminal's worker, which sleeps on this channel.

#![forbid(unsafe_code)]

use std::sync::mpsc::Sender;

use crate::pty::WorkerCmd;

#[derive(Clone)]
pub(crate) struct Inbox {
    tx: Sender<WorkerCmd>,
}

impl Inbox {
    pub(crate) fn channel(tx: Sender<WorkerCmd>) -> Inbox {
        Inbox { tx }
    }

    pub(crate) fn send(&self, cmd: WorkerCmd) -> bool {
        self.tx.send(cmd).is_ok()
    }

    /// Wakes the worker with nothing to do but look again (the UI read its snapshot).
    pub(crate) fn nudge(&self) {
        self.tx.send(WorkerCmd::Nudge).ok();
    }
}
