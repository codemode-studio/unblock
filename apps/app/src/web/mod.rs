//! What stands in for the modules that lean on an operating system when the app runs in a browser.

pub(crate) mod net;

use rune::el;
use rune_psychoscript::HostNode;

/// A node the page cannot draw: whatever the view put in it, or nothing.
pub(crate) fn absent(name: &'static str) -> HostNode {
    HostNode::new(name, |args| {
        Ok(std::mem::take(&mut args.children)
            .into_iter()
            .next()
            .unwrap_or_else(el))
    })
    .props(|_| true)
}
