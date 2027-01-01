//! What stands in for the modules that lean on an operating system when the app runs in a browser.

pub(crate) mod net;

use rune::el;
use rune_psychoscript::HostNode;

/// A node the page cannot draw: what the view says to show instead, which it puts last, or nothing.
pub(crate) fn absent(name: &'static str) -> HostNode {
    HostNode::new(name, |args| {
        Ok(std::mem::take(&mut args.children).pop().unwrap_or_else(el))
    })
    .props(|_| true)
}

/// A control that does nothing in a page, left out with what the view draws it with.
pub(crate) fn hidden(name: &'static str) -> HostNode {
    HostNode::new(name, |args| {
        args.children.clear();
        Ok(el())
    })
    .props(|_| true)
}
