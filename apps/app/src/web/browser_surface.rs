use crate::{files::Picker, theme::Colors, web::absent, window::Window};
use rune::{Ime, Tx};
use rune_psychoscript::{Host, HostNode, Val};
use std::path::Path;

#[derive(Default)]
pub(crate) struct Browser;

impl Browser {
    pub(crate) fn keep_in(&mut self, _: &Path) {}
    pub(crate) fn quit(&mut self) {}
}

pub(crate) fn wake_through(_: rune::AppHandle<Window>) {}
pub(crate) fn leave_space() {}

pub(crate) fn on_ime(_: &mut Window, _: &Ime, _: &mut Tx) -> bool {
    false
}

pub(crate) fn poll(_: &mut Window, _: bool, _: &mut Tx) -> bool {
    false
}

pub(crate) fn register(host: &mut Host<'_>) {
    let act = host
        .ctx()
        .new_local_fn("browser", |_, _| Ok(Val::UNDEFINED));
    host.register_module("@unblock/browser", act);
}

pub(crate) fn node(_: Colors, _: Picker) -> HostNode {
    absent("browserSurface")
}
