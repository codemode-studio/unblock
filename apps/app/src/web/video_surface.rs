use crate::{web::absent, window::Window};
use rune_psychoscript::HostNode;

pub fn leave_space() {}

pub fn poll(_: &mut Window, _: &mut rune::Tx) -> bool {
    false
}

pub fn close_unshown(_: &mut rune::Tx) {}

pub fn node() -> HostNode {
    absent("videoSurface")
}
