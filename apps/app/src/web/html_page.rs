use crate::{theme::Colors, view::Motion, web::absent};
use rune_psychoscript::HostNode;
use std::rc::Rc;

pub(crate) fn rows_moved(_: f64) {}

pub(crate) fn node(_: Colors, _: Rc<Motion>) -> HostNode {
    absent("htmlPage")
}
