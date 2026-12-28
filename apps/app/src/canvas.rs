//! A surface larger than its pane: drag or scroll to move it, pinch or turn a mouse wheel to zoom.

use std::{cell::RefCell, collections::HashMap, rc::Rc};

use rune::{Color, El, Live, LiveRev, WheelEvent, el};
use rune_kit::headless::zoom_pan::{
    CanvasBounds, WheelMode, ZOOM_STEP, ZoomPan, ZoomPanGeom,
};
use rune_psychoscript::HostNode;

use crate::window::Window;

const MIN_SCALE: f32 = 0.4;
const MAX_SCALE: f32 = 2.;
const GRID: f32 = 24.;

/// Where a canvas is, as live values: moving and zooming redraw nothing else in the window.
pub(crate) struct Canvas {
    zoom: ZoomPan,
    offset: Live<[f32; 2]>,
    scale: Live<f32>,
    dots: LiveRev,
}

impl Default for Canvas {
    fn default() -> Self {
        Self {
            zoom: ZoomPan::new(),
            offset: Live::new([0., 0.]),
            scale: Live::new(1.),
            dots: LiveRev::new(),
        }
    }
}

impl Canvas {
    fn follow(&self) {
        let [x, y, ..] = self.zoom.content_rect();
        self.offset.set([x, y]);
        self.scale.set(self.zoom.scale());
        self.dots.bump();
    }
}

/// Each canvas by its id, where the person left it.
pub(crate) type Canvases = Rc<RefCell<HashMap<String, Canvas>>>;

fn change<T>(canvases: &Canvases, id: &str, change: impl FnOnce(&mut ZoomPan) -> T) -> Option<T> {
    let mut canvases = canvases.borrow_mut();
    let canvas = canvases.get_mut(id)?;
    let result = change(&mut canvas.zoom);
    canvas.follow();
    Some(result)
}

/// A trackpad scroll moves the content; a mouse wheel's notches zoom, as Shift and one move it.
fn wheel(zoom: &mut ZoomPan, event: WheelEvent, tx: &mut rune::Tx) {
    let mode = if event.precise { WheelMode::Pan } else { WheelMode::Zoom };
    zoom.handle_wheel_with_mode(event, mode, tx);
}

fn dots(mut grid: rune::Shape, [w, h]: [f32; 2], offset: [f32; 2], step: f32, ink: Color) -> rune::Shape {
    let [left, top] = offset.map(|at| at.rem_euclid(step));
    for row in 0..=(h / step) as u32 {
        for column in 0..=(w / step) as u32 {
            let [x, y] = [left + column as f32 * step, top + row as f32 * step];
            grid = grid.rect([x - 1., y - 1., 2., 2.], ink);
        }
    }
    grid
}

pub(crate) fn node(canvases: Canvases) -> HostNode {
    HostNode::new("panZoom", move |args| {
        let [content]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let id = args.string("id").ok_or("Missing canvas id")?.to_owned();
        let size = |name: &str| {
            args.number(name)
                .filter(|v| v.is_finite() && *v > 0.)
                .map(|v| v as f32)
                .ok_or("Missing canvas size")
        };
        let viewport = [size("width")?, size("height")?];
        let [w, h] = [size("contentWidth")?, size("contentHeight")?];
        let ink = args.palette("border-base").ok_or("Missing grid color")?;
        let mut registry = canvases.borrow_mut();
        let canvas = registry.entry(id.clone()).or_default();
        canvas.zoom.measure(ZoomPanGeom {
            content: [w, h],
            viewport,
            padding: args.number("padding").unwrap_or_default() as f32,
            min_scale: MIN_SCALE,
            max_scale: MAX_SCALE,
            bounds: CanvasBounds::Unbounded,
            ..ZoomPanGeom::default()
        });
        canvas.follow();
        let (offset, scale) = (canvas.offset.clone(), canvas.scale.clone());
        let grid = rune::canvas_with_live(&canvas.dots, move |size, _, shape| {
            dots(shape, size, offset.get(), GRID * scale.get(), ink)
        });
        let moved = el()
            .absolute(0., 0.)
            .size(w, h)
            .origin(0., 0.)
            .live_scale(&canvas.scale)
            .live_offset(&canvas.offset)
            .child(content);
        let [dragged, wheeled, pinched, typed] = [(); 4].map(|_| (canvases.clone(), id.clone()));
        Ok(el()
            .w_full()
            .h_full()
            .clip_soft(0.)
            .child(grid.absolute(0., 0.).size(viewport[0], viewport[1]))
            .child(moved)
            .on_drag(move |_: &mut Window, drag, tx| {
                change(&dragged.0, &dragged.1, |zoom| zoom.handle_drag(drag, tx));
            })
            .on_wheel(move |_: &mut Window, event, tx| {
                change(&wheeled.0, &wheeled.1, |zoom| wheel(zoom, event, tx)).is_some()
            })
            .on_magnify(move |_: &mut Window, event, tx| {
                change(&pinched.0, &pinched.1, |zoom| zoom.handle_magnify(event, tx)).is_some()
            })
            .on_key(move |_: &mut Window, event, tx| {
                change(&typed.0, &typed.1, |zoom| zoom.handle_key(event, tx)).unwrap_or_default()
            }))
    })
    .props(|p| {
        matches!(
            p,
            "id" | "width" | "height" | "contentWidth" | "contentHeight" | "padding"
        )
    })
}

/// A control that zooms the canvas `canvas` in or out, or fits it to its pane again.
pub(crate) fn action(canvases: Canvases) -> HostNode {
    HostNode::new("canvasAction", move |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let id = args.string("canvas").ok_or("Missing canvas id")?.to_owned();
        let factor = match args.string("action") {
            Some("in") => Some(ZOOM_STEP),
            Some("out") => Some(1. / ZOOM_STEP),
            Some("fit") => None,
            _ => return Err("Invalid canvas action".into()),
        };
        let canvases = canvases.clone();
        Ok(
            child.chain_on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                change(&canvases, &id, |zoom| match factor {
                    Some(factor) => zoom.zoom_by(factor, tx),
                    None => zoom.fit(tx),
                });
            }),
        )
    })
    .props(|p| matches!(p, "canvas" | "action"))
}
