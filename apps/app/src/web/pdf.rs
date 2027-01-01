use crate::web::absent;
use rune_psychoscript::HostNode;

pub fn poll(_: &mut rune::Tx) {}

pub fn pages() -> HostNode {
    absent("pdfPages")
}
