//! An image in its pane: a click zooms in a little or back out, a wheel, a scroll or a pinch zooms
//! around the pointer, and a drag moves what doesn't fit.

use std::{cell::RefCell, collections::HashMap, rc::Rc};

use rune::{Cursor, Drag, El, Key, Live, Phase, RetainedRegion, Spring, Tx, el};
use rune_kit::headless::zoom_pan::{
    CanvasBounds, WheelMode, ZoomPan, ZoomPanEvent, ZoomPanGeom,
};

use crate::window::Window;

const CLICK_ZOOM: f32 = 1.5;
/// How many points a pixel of the image can grow to.
const MAX_PIXEL: f32 = 8.;
const EASE: Spring = Spring::new(0.25, 0.);

struct Zoomed {
    zoom: ZoomPan,
    offset: Live<[f32; 2]>,
    scale: Live<f32>,
    region: Rc<RetainedRegion>,
}

impl Zoomed {
    fn cursor(&self) -> Cursor {
        if self.zoom.scale() <= 1. {
            Cursor::ZoomIn
        } else if self.zoom.panning() {
            Cursor::Grabbing
        } else {
            Cursor::ZoomOut
        }
    }

    fn show(&self, eased: bool) {
        let [x, y, ..] = self.zoom.content_rect();
        let scale = self.zoom.scale();
        if (self.offset.get(), self.scale.get()) == ([x, y], scale) {
            return;
        }
        if eased {
            self.offset.set([x, y]);
            self.scale.set(scale);
        } else {
            self.offset.snap([x, y]);
            self.scale.snap(scale);
        }
    }
}

thread_local! {
    static ZOOMS: RefCell<HashMap<String, Zoomed>> = RefCell::default();
}

fn change(id: &str, eased: bool, tx: &mut Tx, act: impl FnOnce(&mut ZoomPan, &mut Tx)) {
    ZOOMS.with_borrow_mut(|zooms| {
        let Some(zoomed) = zooms.get_mut(id) else {
            return;
        };
        let cursor = zoomed.cursor();
        act(&mut zoomed.zoom, tx);
        zoomed.show(eased);
        if zoomed.cursor() == cursor {
            tx.live_only();
        } else {
            tx.retained_only(zoomed.region.token());
        }
    });
}

fn toggle(zoom: &mut ZoomPan, at: [f32; 2], tx: &mut Tx) {
    if zoom.scale() > 1. {
        zoom.fit(tx);
    } else {
        zoom.zoom_at(CLICK_ZOOM, at, tx);
    }
}

fn on_drag(id: &str, drag: &Drag, tx: &mut Tx) {
    let ended = drag.phase == Phase::Up && !drag.cancelled();
    change(id, ended, tx, |zoom, tx| {
        if !ended || zoom.panning() {
            return zoom.handle_drag(drag, tx);
        }
        zoom.step_event(ZoomPanEvent::Cancel, tx);
        let [x, y, w, h] = zoom.content_rect();
        if (x..=x + w).contains(&drag.x) && (y..=y + h).contains(&drag.y) {
            toggle(zoom, [drag.x, drag.y], tx);
        }
    });
}

/// `picture`, `natural` pixels large, fitted into a `viewport` with `padding` to spare. It keeps
/// its zoom under `id` until it leaves the window.
pub fn pane(
    id: &str,
    alt: &str,
    picture: El,
    natural: [f32; 2],
    viewport: [f32; 2],
    padding: f32,
) -> El {
    let room = viewport.map(|side| (side - 2. * padding).max(1.));
    let fit = (room[0] / natural[0]).min(room[1] / natural[1]).min(1.);
    let content = natural.map(|side| side * fit);
    let region = Rc::new(RetainedRegion::new());
    let (offset, scale) = ZOOMS.with_borrow_mut(|zooms| {
        let zoomed = zooms.entry(id.to_owned()).or_insert_with(|| Zoomed {
            zoom: ZoomPan::new(),
            offset: Live::new([0., 0.]),
            scale: Live::new(1.),
            region: region.clone(),
        });
        zoomed.region = region.clone();
        zoomed.zoom.measure(ZoomPanGeom {
            content,
            viewport,
            padding,
            min_scale: 1.,
            max_scale: MAX_PIXEL / fit,
            bounds: CanvasBounds::BoundedToViewport,
            ..ZoomPanGeom::default()
        });
        zoomed.show(false);
        (zoomed.offset.clone(), zoomed.scale.clone())
    });
    let picture = picture
        .key(format!("image-zoom-{id}-picture"))
        .absolute(0., 0.)
        .size(content[0], content[1])
        .origin(0., 0.)
        .live_scale(scale.smooth(EASE).rest_within(0.0005))
        .live_offset(offset.smooth(EASE));
    let [drawn, dragged, wheeled, pinched, typed, gone] = [(); 6].map(|_| id.to_owned());
    let surface = el()
        .size(viewport[0], viewport[1])
        .on_drag(move |_: &mut Window, drag, tx| on_drag(&dragged, drag, tx));
    el().key(format!("image-zoom-{id}"))
        .role("button")
        .label(format!("Zoom {alt}").trim_end())
        .focusable(true)
        .size(viewport[0], viewport[1])
        .clip_soft(0.)
        .on_wheel(move |_: &mut Window, event, tx| {
            change(&wheeled, !event.precise, tx, |zoom, tx| {
                if !event.momentum {
                    zoom.handle_wheel_with_mode(event, WheelMode::Zoom, tx);
                }
            });
            true
        })
        .on_magnify(move |_: &mut Window, event, tx| {
            change(&pinched, event.wheel, tx, |zoom, tx| {
                zoom.handle_magnify_with_mode(event, WheelMode::Pan, tx);
            });
            true
        })
        .on_key(move |_: &mut Window, event, tx| {
            let mut handled = true;
            change(&typed, true, tx, |zoom, tx| match &event.key {
                Key::Enter => toggle(zoom, viewport.map(|side| side / 2.), tx),
                _ => handled = zoom.handle_key(event, tx),
            });
            handled
        })
        .on_unmount(move |_: &mut Window, tx| {
            ZOOMS.with_borrow_mut(|zooms| zooms.remove(&gone));
            tx.live_only();
        })
        .retained(&region, move |_: &Window, _| {
            let cursor = ZOOMS
                .with_borrow(|zooms| zooms.get(&drawn).map(Zoomed::cursor))
                .unwrap_or(Cursor::ZoomIn);
            let surface = surface.clone().child(picture.clone().cursor(cursor));
            if cursor == Cursor::Grabbing {
                surface.cursor(cursor)
            } else {
                surface
            }
        })
}
