use crate::web::absent;
use rune_psychoscript::HostNode;

pub fn poll(_: &mut rune::Tx) {}

pub fn audio() -> HostNode {
    absent("audioPlayer")
}

pub fn video() -> HostNode {
    absent("videoPlayer")
}

pub fn block() -> HostNode {
    absent("mediaBlock")
}

pub fn still() -> HostNode {
    absent("videoStill")
}

pub fn keys() -> HostNode {
    absent("audioKeys")
}
