//! The menu of a right-click on a link, on selected text or in a text field, where the system has
//! none of its own to show.

use crate::{view::FLOATING, view::View, window::Window};
use rune::{Align, El, PopupEntry, PopupMenuRequest, Side, Tx, el};
use rune_psychoscript::{Data, HostNode};

pub fn opened(window: &mut Window, request: PopupMenuRequest, _: &mut Tx) {
    window.popup = Some(request);
}

fn answer(window: &mut Window, tx: &mut Tx, picked: Option<&str>) {
    window.popup = None;
    tx.resolve_popup_menu(picked);
}

/// Answers the open menu with `id` when its child is pressed.
pub fn node() -> HostNode {
    HostNode::new("popupChoice", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one choice")?;
        let id = args.string("id").ok_or("Missing choice id")?.to_owned();
        Ok(child
            .chain_on_press(move |window: &mut Window, tx: &mut Tx| answer(window, tx, Some(&id))))
    })
    .props(|p| p == "id")
}

pub fn render(request: &PopupMenuRequest, shell: &View) -> Option<El> {
    if !request.is_open() {
        return None;
    }
    let entries = request.menu().entries().iter().filter_map(|entry| {
        Some(match entry {
            PopupEntry::Item(item) => serde_json::json!({
                "id": item.id(), "title": item.title(), "enabled": item.is_enabled(),
            }),
            PopupEntry::Separator => serde_json::json!({}),
            _ => return None,
        })
    });
    let entries = Data::from_json(&entries.collect());
    let at = request.point();
    let menu = shell
        .draw("popupMenu", "popup-menu", &[entries])
        .directional_focus()
        .raise()
        .modal_tx(true, |window: &mut Window, tx: &mut Tx| {
            answer(window, tx, None);
        })
        .anchored_rect_fit([at.x, at.y, 1., 1.], Side::Bottom, Align::Start, 2.);
    Some(el().absolute(0., 0.).portal(FLOATING, menu))
}
