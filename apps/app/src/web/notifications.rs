use rune_psychoscript::Data;
use std::rc::Rc;

pub trait NotificationSink {
    fn poll_clicks(&self) -> Vec<String>;
}

struct Silent;

impl NotificationSink for Silent {
    fn poll_clicks(&self) -> Vec<String> {
        Vec::new()
    }
}

pub(crate) fn raise_through(_: rune::AppHandle<crate::window::Window>) {}
pub fn set_waker(_: rune::Waker) {}
pub fn apply(_: &dyn NotificationSink, _: Data) {}

pub fn sink() -> Rc<dyn NotificationSink> {
    Rc::new(Silent)
}
