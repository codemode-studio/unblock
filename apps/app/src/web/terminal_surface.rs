use crate::{theme::Colors, web::absent, window::Window};
use rune::{Ime, Tx};
use rune_psychoscript::{Host, HostNode, Val};
use std::{cell::Cell, rc::Rc};

pub fn leave_space() {}

pub fn on_ime(_: &mut Window, _: &Ime, _: &mut Tx) -> bool {
    false
}

pub fn poll(_: &mut Window, _: f64, _: &mut Tx) -> bool {
    false
}

pub fn register(host: &mut Host<'_>) {
    let act = host
        .ctx()
        .new_local_fn("terminal", |_, _| Ok(Val::UNDEFINED));
    host.register_module("@unblock/terminal", act);
}

pub fn node(_: Colors, _: Rc<Cell<(f32, f32)>>) -> HostNode {
    absent("terminalSurface")
}
