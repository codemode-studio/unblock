use crate::{
    citation,
    extension_views::ExtensionViews,
    icons, images,
    markdown::{self, LightboxImage, MarkdownState, PassagePlace},
    reference,
    theme::{Palette, Radius, Theme},
    views::app_view,
    window::Window,
};
use rune::{Align, Anim, El, Shadow, Side, Spring, Transition, el};
use rune_kit::{Kit, ScrollBar, ScrollBarStyle};
use rune_psychoscript::{
    Data, HostCtx, HostNode, JsFn, Press, Script, ScriptOptions, Sources, Val,
};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, HashMap},
    rc::Rc,
    sync::{Arc, Weak},
    time::Duration,
};

pub struct View {
    pub script: Script,
    colors: crate::theme::Colors,
    composer_colors: Rc<Cell<ComposerMarkdownTheme>>,
    sizes: Rc<Cell<(f32, f32)>>,
    typography: RefCell<Option<Data>>,
    checkout: Option<crate::views::Checkout>,
    pub(crate) motion: Rc<Motion>,
    pub(crate) markdown: Rc<MarkdownState>,
    shortcuts: Shortcuts,
    modals: Mounted,
    released: Released,
    fields: TextFields,
    picker: crate::files::Picker,
    pub(crate) drafts: Drafts,
    drawings: RefCell<HashMap<String, Drawing>>,
    exports: RefCell<(Option<u64>, HashMap<String, JsFn>)>,
    generation: Cell<u64>,
    drawn: Cell<u64>,
    last_draw_us: Cell<u64>,
    max_draw_us: Cell<u64>,
    total_draw_us: Cell<u64>,
    structure: Cell<(u64, u64)>,
    extensions_seen: Cell<u64>,
    around_page: Cell<u64>,
    only_page: Rc<Cell<bool>>,
    extension_views: Rc<ExtensionViews>,
    slot_hits: Cell<u64>,
    slot_misses: Cell<u64>,
}

/// The start of what each composer holds unsent, by its draft or thread.
pub(crate) type Drafts = Rc<RefCell<BTreeMap<String, String>>>;

struct Drawing {
    last_used: u64,
    mounted: Weak<()>,
    entry: String,
    version: u64,
    motion_revision: u64,
    reduced: bool,
    args: Vec<Data>,
    node: El,
}

const FOLD_SPRING: Spring = Spring::new(0.19, 0.);
const SWAP_SPRING: Spring = Spring::new(0.22, 0.);
const SWAP_SETTLED: f64 = 0.5;
const SWAP_MIN_HEIGHT: f32 = 160.;
const ISLAND_WIDTH_SPRING: Spring = Spring::new(0.3, 0.15);
const ISLAND_ENTRY: f32 = 0.6;
/// Rune sends no press to what it last drew at zero opacity.
const ISLAND_FADE: f32 = 0.02;

/// The height a `swap` last measured, and what it was showing then.
struct SwapState {
    height: rune::Live<f32>,
    fade: rune::Live<f32>,
    state: String,
    size: Option<String>,
    resizing: Rc<Cell<bool>>,
    until: Rc<Cell<f64>>,
    fits_window: bool,
    mounted: Weak<()>,
}

/// The size an `island` last measured, and what it was showing then. `serial` keys what measures it,
/// since Rune reports the layout of an element it already has only when that changes.
struct IslandState {
    serial: u64,
    width: rune::Live<f32>,
    height: rune::Live<f32>,
    room: rune::Live<f32>,
    shown: rune::Live<f32>,
    cap_fade: rune::Live<f32>,
    body_fade: rune::Live<f32>,
    widest: Rc<Cell<f32>>,
    cap: Option<String>,
    body: Option<String>,
    changing: Rc<Cell<bool>>,
    until: f64,
    mounted: Weak<()>,
}

struct Entrance {
    id: f64,
    start: f64,
    opacity: rune::Live<f32>,
}

/// How the person's system writes the time of day and which weekday starts their week.
#[derive(Clone, Copy, Default, PartialEq)]
pub(crate) struct Region {
    pub hour24: bool,
    /// Days from Sunday.
    pub week_start: u8,
}

#[derive(Default)]
pub(crate) struct Motion {
    lists: RefCell<HashMap<String, ListState>>,
    offsets: RefCell<HashMap<String, f32>>,
    row_heights: RefCell<HashMap<String, Rc<RowHeights>>>,
    scroll_away: RefCell<HashMap<String, rune::Live<f32>>>,
    scroll_max: RefCell<HashMap<String, Rc<Cell<f32>>>>,
    scroll_returning: RefCell<HashMap<String, Rc<Cell<Option<f32>>>>>,
    widths: RefCell<HashMap<String, rune::Live<f32>>>,
    swaps: RefCell<HashMap<String, SwapState>>,
    islands: RefCell<HashMap<String, IslandState>>,
    island_serial: Cell<u64>,
    height: Cell<f32>,
    now: Cell<f64>,
    epoch: std::cell::OnceCell<f64>,
    timers: RefCell<Vec<Elapsed>>,
    sweeps: RefCell<Vec<rune::RetainedRegion>>,
    cycles: RefCell<Vec<Oscillation>>,
    spins: RefCell<HashMap<String, Spin>>,
    entrance: RefCell<Option<Entrance>>,
    tick: Rc<Cell<u64>>,
    reduced: Cell<bool>,
    opaque: Cell<bool>,
    region: Cell<Region>,
    revision: Cell<u64>,
    media_revision: Cell<u64>,
    slide_heights: RefCell<HashMap<String, f32>>,
    dragged: RefCell<Vec<String>>,
    pub(crate) toaster: RefCell<crate::toaster::Toaster>,
}

const MOTION_FPS: f64 = 60.;

pub(crate) fn toolbar_actions() -> El {
    rune::row().center_y().gap(4.)
}

fn ring_canvas(fraction: f32, line: Option<f32>, track: rune::Color, arc: rune::Color) -> El {
    rune::canvas_with(move |[w, h], _| {
        let size = w.min(h);
        let line = line.unwrap_or((size / 8.).min(2.));
        let points = |part: f32| {
            let segments = (part * 32.).ceil().max(1.);
            (0..=segments as u32)
                .map(|i| {
                    let angle = std::f32::consts::TAU * (part * i as f32 / segments);
                    [
                        w * 0.5 + size * 0.375 * angle.sin(),
                        h * 0.5 - size * 0.375 * angle.cos(),
                    ]
                })
                .collect::<Vec<_>>()
        };
        let ring = rune::Shape::new().stroke(points(1.), line, track);
        if fraction > 0. {
            ring.stroke(points(fraction), line, arc)
        } else {
            ring
        }
    })
    .w_full()
    .h_full()
}

fn dot_grid() -> HostNode {
    HostNode::new("dotGrid", |args| {
        let ink = args.palette("border-base").ok_or("Missing grid color")?;
        let step = args
            .number("spacing")
            .filter(|v| (12.0..=96.0).contains(v))
            .ok_or("Expected a grid spacing between 12 and 96")? as f32;
        Ok(rune::canvas_with(move |[w, h], _| {
            let mut grid = rune::Shape::new();
            for row in 0..(h / step).ceil() as u32 {
                for column in 0..(w / step).ceil() as u32 {
                    let x = (column as f32 + 0.5) * step;
                    let y = (row as f32 + 0.5) * step;
                    grid = grid.rect([x - 1., y - 1., 2., 2.], ink);
                }
            }
            grid
        }))
    })
    .props(|p| p == "spacing")
}

fn connector() -> HostNode {
    HostNode::new("connector", |args| {
        let ink = args
            .string("tint")
            .and_then(|name| args.palette(name))
            .ok_or("Missing connector color")?;
        let rising = args.flag("rising");
        let dashed = args.flag("dashed");
        let arrow = args.string("arrow");
        let left = arrow == Some("left");
        let right = arrow == Some("right");
        Ok(rune::canvas_with(move |[w, h], _| {
            let (a, b) = if rising {
                (h - 0.5, 0.5)
            } else {
                (0.5, h - 0.5)
            };
            let point = |t: f32| {
                let u = 1. - t;
                let y = t * t * (3. - 2. * t);
                [w * (t * t * t + 1.5 * u * t), a + (b - a) * y]
            };
            let mut line = rune::Shape::new();
            if dashed {
                let n = (w.hypot(h) / 8.).ceil() as u32;
                for i in 0..n {
                    line = line.stroke(
                        [
                            point(i as f32 / n as f32),
                            point((i as f32 + 0.55) / n as f32),
                        ],
                        1.,
                        ink,
                    );
                }
            } else {
                let points = (0..=32).map(|i| point(i as f32 / 32.)).collect::<Vec<_>>();
                line = line.stroke(points, 1.5, ink);
            }
            if left || right {
                let (x, y, dx) = if left { (1., a, 6.) } else { (w - 1., b, -6.) };
                line = line.stroke([[x + dx, y - 4.], [x, y], [x + dx, y + 4.]], 1.5, ink);
            }
            line
        }))
    })
    .props(|p| matches!(p, "tint" | "rising" | "dashed" | "arrow"))
}

fn progress_ring() -> HostNode {
    HostNode::new("progressRing", move |args| {
        let fraction = args
            .number("fraction")
            .filter(|v| (0.0..=1.0).contains(v))
            .ok_or("Expected a fraction from 0 to 1")?;
        let arc = args.palette("text-weak").ok_or("Missing ring color")?;
        let track = args.palette("border-strong").unwrap_or(arc).alpha(0.16);
        let line = args.number("line").map(|v| v as f32);
        Ok(ring_canvas(fraction as f32, line, track, arc))
    })
    .props(|p| matches!(p, "fraction" | "line"))
}

const SPIN_SECONDS: f64 = 0.9;

struct Oscillation {
    mounted: Weak<()>,
    offset: rune::Live<[f32; 2]>,
    height: rune::Live<f32>,
    travel: [f32; 2],
    scale_y: f32,
    period: f64,
    duration: f64,
    steps: f32,
}

fn oscillate(motion: Rc<Motion>) -> HostNode {
    HostNode::new("oscillate", move |args| {
        let child = args.children.pop().ok_or("Expected a child")?;
        if args.reduced_motion() {
            return Ok(child);
        }
        let mounted = Arc::new(());
        let period = args.number("period").unwrap_or(1.).max(0.1);
        let cycle = Oscillation {
            mounted: Arc::downgrade(&mounted),
            offset: rune::Live::new([0., 0.]),
            height: rune::Live::new(1.),
            travel: ["x", "y"].map(|key| args.number(key).unwrap_or(0.) as f32),
            scale_y: args.number("scaleY").unwrap_or(1.) as f32,
            period,
            duration: args
                .number("duration")
                .unwrap_or(period)
                .clamp(0.05, period),
            steps: args.number("steps").unwrap_or(0.) as f32,
        };
        let child = child
            .live_offset(&cycle.offset)
            .live_h_frac(&cycle.height)
            .data(mounted);
        motion.cycles.borrow_mut().push(cycle);
        Ok(child.on_mount(|_: &mut Window, tx| {
            tx.wake_after(Duration::from_secs_f64(1. / MOTION_FPS));
            tx.live_only();
        }))
    })
    .props(|p| matches!(p, "period" | "duration" | "x" | "y" | "scaleY" | "steps"))
}

struct Spin {
    angle: rune::Live<f32>,
    seconds: f64,
    active: bool,
    start: Option<f64>,
    turns: f64,
    mounted: Weak<()>,
}

/// Turns its child while `active`, then finishes the turn it is in, so a short wait never twitches.
fn spin(motion: Rc<Motion>) -> HostNode {
    HostNode::new("spin", move |args| {
        let child = args.children.pop().ok_or("Expected a child")?;
        let id = args.string("id").ok_or("Missing spin id")?.to_owned();
        let active = args.flag("active");
        let seconds = args.number("seconds").unwrap_or(SPIN_SECONDS).max(0.1);
        let mut spins = motion.spins.borrow_mut();
        let known = spins
            .remove(&id)
            .and_then(|spin| Some((spin.mounted.upgrade()?, spin)));
        let (mounted, mut spin) = known.unwrap_or_else(|| {
            let mounted = Arc::new(());
            let spin = Spin {
                angle: rune::Live::new(0.),
                seconds,
                active: false,
                start: None,
                turns: 0.,
                mounted: Arc::downgrade(&mounted),
            };
            (mounted, spin)
        });
        spin.active = active;
        spin.seconds = seconds;
        let node = child.live_rotation(&spin.angle).data(mounted);
        spins.insert(id, spin);
        let starter = active.then(|| {
            rune::el()
                .size(0., 0.)
                .key("spin-start")
                .on_mount(|_: &mut Window, tx| {
                    tx.wake_after(Duration::from_secs_f64(1. / MOTION_FPS));
                    tx.live_only();
                })
        });
        Ok(rune::row().child(node).children(starter))
    })
    .props(|p| matches!(p, "id" | "active" | "seconds"))
}

const SHIMMER_RADIUS: f32 = 24.;
const SHIMMER_FRAMES: u64 = (1.8 * MOTION_FPS) as u64;

fn shimmer(label: El, width: f32, center: f32, base: rune::Color, peak: rune::Color) -> El {
    const STEPS: usize = 12;
    let stops = std::array::from_fn::<_, { STEPS + 1 }, _>(|i| {
        let t = i as f32 / STEPS as f32;
        let k = (1. - (width * t - center).abs() / SHIMMER_RADIUS).max(0.);
        (t, base.mix(peak, k * k * (3. - 2. * k)))
    });
    label.text_gradient(rune::Gradient::linear_deg(90., stops))
}

enum ElapsedKind {
    Live {
        text: rune::LiveText,
        mounted: Weak<()>,
    },
    Shimmer {
        region: rune::RetainedRegion,
    },
}

struct Elapsed {
    start: f64,
    shown: Rc<Cell<u64>>,
    kind: ElapsedKind,
}

fn duration_label(seconds: u64) -> String {
    match seconds {
        0..60 => format!("{seconds}s"),
        60..3600 => format!("{}m {}s", seconds / 60, seconds % 60),
        _ => format!(
            "{}h {}m {}s",
            seconds / 3600,
            seconds / 60 % 60,
            seconds % 60
        ),
    }
}

fn elapsed(motion: Rc<Motion>) -> HostNode {
    HostNode::new("elapsed", move |args| {
        let mut child = args.children.pop().ok_or("Expected a label")?;
        let prefix = args.children.pop();
        let animate = prefix.is_some() && !args.reduced_motion();
        let colors = args.palette("text-weak").zip(args.palette("text-strong"));
        let tick = motion.tick.clone();
        let since = args
            .number("since")
            .filter(|n| n.is_finite())
            .ok_or("Expected a start time")?
            / 1000.;
        let now = motion.now.get();
        let epoch = *motion.epoch.get_or_init(|| {
            rune::time::SystemTime::now()
                .duration_since(rune::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs_f64()
                - now
        });
        let start = since - epoch;
        let shown = (now - start) as u64;
        let value = Rc::new(Cell::new(shown));
        if !animate {
            let initial = duration_label(shown);
            child.set_content(initial.clone());
            let live = rune::LiveText::new(initial);
            let mounted = Arc::new(());
            motion.timers.borrow_mut().push(Elapsed {
                start,
                shown: value,
                kind: ElapsedKind::Live {
                    text: live.clone(),
                    mounted: Arc::downgrade(&mounted),
                },
            });
            let label = child.live_text_reflow(&live).data(mounted);
            let node = match prefix {
                Some(prefix) => rune::row().gap(6.).children([prefix, label]),
                None => label,
            };
            return Ok(node.on_mount(move |_: &mut Window, tx| {
                tx.wake_at(start + shown as f64 + 1.);
                tx.live_only();
            }));
        }
        let region = rune::RetainedRegion::new();
        let display = value.clone();
        let node = rune::row().retained(&region, move |_: &Window, cx| {
            let mut label = child.clone();
            label.set_content(duration_label(display.get()));
            let Some(mut prefix) = prefix.clone() else {
                return label;
            };
            const GAP: f32 = 6.;
            if let Some((base, peak)) = colors
                && let Some([prefix_width, _]) =
                    prefix.key_ref().and_then(|key| cx.layout_size(key))
                && let Some([time_width, _]) = label.key_ref().and_then(|key| cx.layout_size(key))
            {
                let phase = (tick.get() % SHIMMER_FRAMES) as f32 / SHIMMER_FRAMES as f32;
                let offset = prefix_width + GAP;
                let center = (offset + time_width + 2. * SHIMMER_RADIUS) * phase - SHIMMER_RADIUS;
                prefix = shimmer(prefix, prefix_width, center, base, peak);
                label = shimmer(label, time_width, center - offset, base, peak);
            }
            rune::row().gap(GAP).children([prefix, label])
        });
        motion.timers.borrow_mut().push(Elapsed {
            start,
            shown: value,
            kind: ElapsedKind::Shimmer { region },
        });
        Ok(node.on_mount(move |_: &mut Window, tx| {
            tx.wake_after(Duration::from_secs_f64(1. / MOTION_FPS));
            tx.wake_at(start + shown as f64 + 1.);
            tx.live_only();
        }))
    })
    .props(|p| p == "since")
}

fn sweep(motion: Rc<Motion>) -> HostNode {
    HostNode::new("shimmer", move |args| {
        let label = args.children.pop().ok_or("Expected a label")?;
        let colors = args.palette("text-weaker").zip(args.palette("text-strong"));
        let Some((base, peak)) = colors.filter(|_| !args.reduced_motion()) else {
            return Ok(label);
        };
        let label = if label.key_ref().is_some() {
            label
        } else {
            label.key("shimmer-label")
        };
        let tick = motion.tick.clone();
        let region = rune::RetainedRegion::new();
        let node = rune::row().retained(&region, move |_: &Window, cx| {
            let label = label.clone();
            let Some([width, _]) = label.key_ref().and_then(|key| cx.layout_size(key)) else {
                return label;
            };
            let phase = (tick.get() % SHIMMER_FRAMES) as f32 / SHIMMER_FRAMES as f32;
            let center = (width + 2. * SHIMMER_RADIUS) * phase - SHIMMER_RADIUS;
            shimmer(label, width, center, base, peak)
        });
        motion.sweeps.borrow_mut().push(region);
        Ok(node.on_mount(|_: &mut Window, tx| {
            tx.wake_after(Duration::from_secs_f64(1. / MOTION_FPS));
            tx.live_only();
        }))
    })
}

#[derive(Default)]
struct RowHeights {
    width: Cell<f32>,
    rows: RefCell<HashMap<String, f32>>,
}

struct ListState {
    heights: Rc<RowHeights>,
    known: Rc<HashMap<String, f32>>,
    offset: Rc<Cell<f32>>,
    at_bottom: Rc<Cell<bool>>,
    footer_h: rune::Live<f32>,
    /// It isn't in the window yet, so nothing in it has been measured.
    opening: bool,
    revealing: bool,
    count: usize,
    key: JsFn,
    reveal: Option<Reveal>,
    mounted: Weak<()>,
}

impl ListState {
    fn insertion(
        &self,
        ctx: &mut HostCtx<'_>,
        key: &JsFn,
        added: usize,
    ) -> Result<Option<usize>, Val> {
        let mut matches = |i, j| {
            let mut read = |key: &JsFn, index: usize| {
                let v = ctx.call_fn_val(key.val(ctx), Val::UNDEFINED, &[Val::from(index)])?;
                Ok::<_, Val>(ctx.as_str(v).or_else(|| v.as_f64().map(|n| n.to_string())))
            };
            Ok::<_, Val>(read(&self.key, i)? == read(key, j)?)
        };
        let mut low = 0;
        let mut high = self.count;
        while low < high {
            let mid = (high + low) / 2;
            if matches(mid, mid)? {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        Ok((low < self.count && matches(low, low + added)?).then_some(low))
    }
}

#[derive(Clone, Copy)]
struct Reveal {
    at: usize,
    skip: usize,
    due: f64,
}

impl Motion {
    fn scroll_away(&self, id: &str) -> rune::Live<f32> {
        self.scroll_away
            .borrow_mut()
            .entry(id.to_owned())
            .or_insert_with(|| rune::Live::new(0.0))
            .clone()
    }

    fn scroll_max(&self, id: &str) -> Rc<Cell<f32>> {
        self.scroll_max
            .borrow_mut()
            .entry(id.to_owned())
            .or_insert_with(|| Rc::new(Cell::new(0.0)))
            .clone()
    }

    fn scroll_returning(&self, id: &str) -> Rc<Cell<Option<f32>>> {
        self.scroll_returning
            .borrow_mut()
            .entry(id.to_owned())
            .or_insert_with(|| Rc::new(Cell::new(None)))
            .clone()
    }

    fn width(&self, id: &str, width: f32) -> rune::Live<f32> {
        self.widths
            .borrow_mut()
            .entry(id.to_owned())
            .or_insert_with(|| rune::Live::new(width))
            .clone()
    }

    pub fn set_viewport(&self, height: f32, reduced: bool) {
        if self.height.replace(height) != height
            && self
                .swaps
                .borrow()
                .values()
                .any(|swap| swap.fits_window && swap.mounted.strong_count() > 0)
        {
            self.invalidate();
        }
        self.reduced.set(reduced);
    }

    pub fn revision(&self) -> u64 {
        self.revision.get()
    }

    pub(crate) fn now(&self) -> f64 {
        self.now.get()
    }

    pub(crate) fn window_height(&self) -> f32 {
        self.height.get()
    }

    pub(crate) fn invalidate(&self) {
        self.revision.set(self.revision.get().wrapping_add(1));
    }

    pub(crate) fn media_revision(&self) -> u64 {
        self.media_revision.get()
    }

    pub(crate) fn invalidate_media(&self) {
        self.media_revision
            .set(self.media_revision.get().wrapping_add(1));
        self.invalidate();
    }

    pub fn poll(&self, now: f64, tx: &mut rune::Tx) {
        self.now.set(now);
        if let Some(entrance) = self.entrance.borrow().as_ref()
            && entrance.opacity.get() < 1.
        {
            let remaining = if self.reduced.get() {
                0.
            } else {
                (1. - (now - entrance.start) / 0.20).clamp(0., 1.) as f32
            };
            entrance.opacity.set(1. - 0.45 * remaining * remaining);
            if remaining > 0. {
                tx.wake_at(now + 1. / 120.);
            }
        }
        let tick = (now * MOTION_FPS) as u64;
        let advance = self.tick.replace(tick) != tick && !self.reduced.get();
        let mut animating = false;
        self.timers.borrow_mut().retain(|timer| {
            let seconds = (now - timer.start) as u64;
            match &timer.kind {
                ElapsedKind::Live { text, mounted } => {
                    if mounted.strong_count() == 0 {
                        return false;
                    }
                    if seconds != timer.shown.replace(seconds) {
                        text.set_instant(duration_label(seconds));
                    }
                }
                ElapsedKind::Shimmer { region } => {
                    if !region.is_mounted() {
                        return false;
                    }
                    animating = true;
                    if seconds != timer.shown.replace(seconds) || advance {
                        tx.invalidate_region(region.token());
                    }
                }
            }
            tx.wake_at(timer.start + seconds as f64 + 1.);
            true
        });
        self.sweeps.borrow_mut().retain(|region| {
            let mounted = region.is_mounted();
            animating |= mounted;
            if mounted && advance {
                tx.invalidate_region(region.token());
            }
            mounted
        });
        self.cycles.borrow_mut().retain(|cycle| {
            if cycle.mounted.strong_count() == 0 {
                return false;
            }
            let phase = now.rem_euclid(cycle.period);
            let mut wave = 0.;
            if !self.reduced.get() {
                if phase < cycle.duration {
                    let angle = std::f64::consts::TAU * phase / cycle.duration;
                    wave = if cycle.duration < cycle.period {
                        (1. - angle.cos()) * 0.5
                    } else {
                        angle.sin()
                    } as f32;
                    if cycle.steps > 0. {
                        wave = (wave * cycle.steps).round() / cycle.steps;
                    }
                    animating = true;
                } else {
                    tx.wake_at(now + cycle.period - phase);
                }
            }
            cycle.offset.set(cycle.travel.map(|n| n * wave));
            cycle.height.set(1. + (cycle.scale_y - 1.) * wave);
            true
        });
        self.spins.borrow_mut().retain(|_, spin| {
            if spin.mounted.strong_count() == 0 {
                return false;
            }
            if self.reduced.get() || !(spin.active || spin.start.is_some()) {
                spin.start = None;
                spin.angle.set(0.);
                return true;
            }
            let start = *spin.start.get_or_insert(now);
            let turns = (now - start) / spin.seconds;
            if spin.active {
                spin.turns = turns.floor() + 1.;
            } else if turns >= spin.turns {
                spin.start = None;
                spin.angle.set(0.);
                return true;
            }
            spin.angle
                .set((turns.fract() * std::f64::consts::TAU) as f32);
            animating = true;
            true
        });
        if animating && !self.reduced.get() {
            tx.wake_at((tick + 1) as f64 / MOTION_FPS);
        }
        self.lists.borrow_mut().retain(|id, state| {
            if state.mounted.strong_count() == 0 {
                self.scroll_max.borrow_mut().remove(id);
                self.scroll_returning.borrow_mut().remove(id);
                if !state.at_bottom.get() && state.offset.get() > 0. {
                    self.offsets
                        .borrow_mut()
                        .insert(id.clone(), state.offset.get());
                } else {
                    self.offsets.borrow_mut().remove(id);
                }
                let mut remembered = self.row_heights.borrow_mut();
                if remembered.len() >= 32 {
                    remembered.clear();
                }
                remembered.insert(id.clone(), state.heights.clone());
                return false;
            }
            if let Some(Reveal { due, .. }) = state.reveal {
                if now >= due {
                    state.reveal = None;
                    self.invalidate();
                } else {
                    tx.wake_at(due);
                }
            }
            true
        });
    }

    fn prepare(&self, ctx: &mut HostCtx<'_>, list: Val, switching: bool) -> Result<Val, Val> {
        let Some(id) = ctx.obj_get_str(list, "key").and_then(|k| ctx.as_str(k)) else {
            return Ok(Val::UNDEFINED);
        };
        let Some(key) = ctx
            .obj_get_str(list, "rowKey")
            .and_then(|k| JsFn::pin(ctx, k))
        else {
            return Ok(Val::UNDEFINED);
        };
        let number = |name| {
            ctx.obj_get_str(list, name)
                .and_then(|v| v.as_f64())
                .unwrap_or_default()
        };
        let count = number("count") as usize;
        let estimate = number("estimatedRowHeight") as f32;
        if count > 1_000_000 || estimate < 1. {
            return Ok(Val::UNDEFINED);
        }
        let screen = ((self.height.get() / estimate) as usize).max(1);
        let previous = self.lists.borrow_mut().remove(&id);
        let saved = self.offsets.borrow_mut().remove(&id);
        let (offset, at_bottom) = match &previous {
            Some(s) => (s.offset.clone(), s.at_bottom.clone()),
            None => (
                Rc::new(Cell::new(saved.unwrap_or_default())),
                Rc::new(Cell::new(saved.is_none())),
            ),
        };
        let (heights, known) = match &previous {
            Some(s) => (s.heights.clone(), s.known.clone()),
            None => {
                let heights = self
                    .row_heights
                    .borrow_mut()
                    .remove(&id)
                    .unwrap_or_default();
                let known = Rc::new(heights.rows.borrow().clone());
                (heights, known)
            }
        };
        let footer_h = previous
            .as_ref()
            .map(|s| s.footer_h.clone())
            .unwrap_or_else(|| rune::Live::new(0.));
        let opening = previous
            .as_ref()
            .is_none_or(|s| s.mounted.strong_count() == 0);
        let mut reveal = None;
        if !switching
            && !self.reduced.get()
            && let Some(old) = previous
        {
            if count == old.count {
                reveal = old.reveal;
            } else if count.saturating_sub(old.count) > screen {
                let added = count - old.count;
                if let Some(start) = old.insertion(ctx, &key, added)? {
                    reveal = Some(Reveal {
                        at: start + screen,
                        skip: added - screen,
                        due: self.now.get() + 0.14,
                    });
                }
            }
        }
        self.lists.borrow_mut().insert(
            id,
            ListState {
                heights,
                known,
                offset,
                at_bottom,
                footer_h,
                opening,
                revealing: ctx
                    .obj_get_str(list, "scrollToIndex")
                    .and_then(|v| v.as_f64())
                    .is_some(),
                count,
                key,
                reveal,
                mounted: Weak::new(),
            },
        );
        let media_rev = self.media_revision.get();
        if media_rev != 0 {
            let next_ver = match ctx.obj_get_str(list, "version") {
                Some(existing) if ctx.array_len(existing).is_some() => {
                    let len = ctx.array_len(existing).unwrap();
                    let out = ctx.new_array(len + 1);
                    for i in 0..len {
                        let v = ctx.array_get(existing, i).unwrap_or(Val::UNDEFINED);
                        ctx.array_push(out, v);
                    }
                    ctx.array_push(out, Val::from(media_rev as f64));
                    out
                }
                Some(existing) if !existing.is_undefined() => {
                    ctx.new_array_from(&[existing, Val::from(media_rev as f64)])
                }
                _ => Val::from(media_rev as f64),
            };
            ctx.obj_set_str(list, "version", next_ver);
        }
        let Some(Reveal { at, skip, .. }) = reveal else {
            return Ok(Val::UNDEFINED);
        };
        if let Some(versions) = ctx
            .obj_get_str(list, "rowVersions")
            .filter(|v| ctx.array_len(*v) == Some(count))
        {
            let trimmed = ctx.new_array(count - skip);
            for i in (0..at).chain(at + skip..count) {
                let v = ctx.array_get(versions, i).unwrap_or(Val::UNDEFINED);
                ctx.array_push(trimmed, v);
            }
            ctx.obj_set_str(list, "rowVersions", trimmed);
        }
        ctx.obj_set_str(list, "count", Val::from(count - skip));
        Ok(ctx.new_array_from(&[Val::from(at), Val::from(skip)]))
    }
}

fn redacted() -> HostNode {
    use std::cell::RefCell;
    use std::hash::{BuildHasher, RandomState};
    let mask: RefCell<Option<([u8; 4], rune::Pixels)>> = RefCell::new(None);
    let random = RandomState::new();
    let seeds: [u64; 12] = std::array::from_fn(|i| random.hash_one(i));
    HostNode::new("redacted", move |args| {
        let ink = args.palette("text-weak").ok_or("Missing text color")?;
        let [r, g, b, a] = ink.premul_srgb(1.).map(|c| c * 255.);
        let color_key = [r as u8, g as u8, b as u8, a as u8];
        let mut cached = mask.borrow_mut();
        let pixels = match cached.as_ref() {
            Some((key, px)) if *key == color_key => px.clone(),
            _ => {
                let mut rgba = Vec::with_capacity(88 * 18 * 4);
                for y in 0..18 {
                    for x in 0..88 {
                        let mut opacity = 0.;
                        for (i, seed) in seeds.iter().enumerate() {
                            let dx = (x - 5 - 7 * i as i32) as f32;
                            let dy = (y - 8 - (seed % 3) as i32) as f32;
                            opacity += (0.28 + (seed % 29) as f32 / 100.)
                                * (-dx * dx / 16. - dy * dy / 22.).exp();
                        }
                        let alpha = (a * opacity.min(0.92)) as u8;
                        rgba.extend([r as u8, g as u8, b as u8, alpha]);
                    }
                }
                let px = rune::Pixels::from_rgba(88, 18, rgba);
                *cached = Some((color_key, px.clone()));
                px
            }
        };
        Ok(el().size(88., 18.).pixels(&pixels).a11y_hidden())
    })
}

fn backdrop(motion: Rc<Motion>) -> HostNode {
    HostNode::new("backdrop", move |args| {
        let tint = args
            .string("tint")
            .and_then(|name| args.palette(name))
            .ok_or("Missing backdrop tint")?;
        let opacity = args
            .number("tintOpacity")
            .filter(|n| (0.0..=1.0).contains(n))
            .ok_or("Invalid tint opacity")?;
        let sigma = args
            .number("sigma")
            .filter(|n| n.is_finite() && *n > 0.)
            .ok_or("Invalid blur radius")?;
        let panel = rune::col().children(std::mem::take(&mut args.children));
        Ok(if motion.opaque.get() {
            panel.fill(tint)
        } else {
            panel
                .backdrop_blur(sigma as f32)
                .fill(tint.alpha(opacity as f32))
        })
    })
    .props(|p| matches!(p, "tint" | "tintOpacity" | "sigma"))
}

fn cover(fields: TextFields) -> HostNode {
    HostNode::new("cover", move |args| {
        let field = args.string("field").map(str::to_owned);
        let fields = fields.clone();
        Ok(rune::col()
            .children(std::mem::take(&mut args.children))
            .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                tx.live_only();
                if let Some(id) = &field {
                    let focus = fields.borrow().get(id).and_then(|f| f.focus_id.clone());
                    tx.focus(focus.unwrap_or_else(|| id.clone()), false);
                }
            })
            .press_on_down()
            .focusable(false)
            .wheel_passes_below())
    })
    .props(|p| p == "field")
}

const LARGEST_ROW_ESTIMATE: f32 = 0.5;

fn virtual_rows(motion: Rc<Motion>) -> HostNode {
    HostNode::new("virtualRows", move |args| {
        let mut children = std::mem::take(&mut args.children);
        let mut footer = if args.flag("stickyFooter") {
            Some(children.pop().ok_or("Expected a footer")?)
        } else {
            None
        };
        let mut list = children.pop().ok_or("Expected a virtual list")?;
        let stick_bottom = args.flag("stickBottom");
        let scroll_bar = if args.flag("scrollBar") {
            let thumb = args.palette("border-weak").ok_or("Missing thumb color")?;
            let hover = args.palette("border-strong").ok_or("Missing thumb color")?;
            Some(
                ScrollBarStyle::scroll_view(&Kit::neutral(true))
                    .thumb(thumb)
                    .thumb_hover(hover),
            )
        } else {
            None
        };
        let mut viewport = rune::col()
            .w_full()
            .grow(1.)
            .min_h(0.)
            .shrink()
            .scroll(rune::ScrollSpec { stick_bottom })
            .on_wheel(|window: &mut Window, _, tx| {
                window.dismiss_preview(tx);
                tx.release_wheel_owner();
                true
            });
        let mut overscan = 0.35;
        let mut footer_reserve_el: Option<El> = None;
        let mut stage_key: Option<String> = None;
        let mut opening = false;
        if let Some(id) = args.string("list")
            && let Some(state) = motion.lists.borrow_mut().get_mut(id)
        {
            let key = format!("{id}-viewport");
            if let Some(node) = footer {
                stage_key = Some(format!("{id}-stage"));
                let reserve_h = state.footer_h.get();
                if state.revealing {
                    viewport = viewport.scroll_margin(reserve_h);
                }
                opening = state.opening;
                if !opening {
                    footer_reserve_el = Some(rune::el().w_full().live_height(&state.footer_h));
                }
                let footer_h = state.footer_h.clone();
                let redraw = motion.clone();
                footer = Some(node.chain_on_layout_tx(move |_: &mut Window, [_, _, _, h], tx| {
                    footer_h.set(h);
                    if opening {
                        redraw.invalidate();
                    } else {
                        tx.live_only();
                    }
                }));
            }
            let offset = state.offset.clone();
            let at_bottom = state.at_bottom.clone();
            let away = motion.scroll_away(id);
            let max_seen = motion.scroll_max(id);
            let returning = motion.scroll_returning(id);
            let viewport_key = key.clone();
            let redraw = motion.clone();
            viewport = viewport
                .key(&key)
                .on_scroll_offset_handler(move |_, p, tx| {
                    let was_away = away.get();
                    let was_at_bottom = at_bottom.get();
                    let moved = p.offset[1] - offset.replace(p.offset[1]);
                    max_seen.set(p.max[1]);
                    let dist = (p.max[1] - p.offset[1]).max(0.0);
                    if !matches!(
                        p.source,
                        rune::ScrollSource::Programmatic | rune::ScrollSource::None
                    ) {
                        crate::html_page::rows_moved(tx.clock());
                        returning.set(None);
                    }
                    if let Some(target_max) = returning.get() {
                        away.set(0.0);
                        at_bottom.set(stick_bottom);
                        if p.max[1] <= 1.0 {
                            returning.set(None);
                        } else if dist <= 16.0
                            || (target_max > 0.0 && p.offset[1] >= target_max - 16.0)
                        {
                            returning.set(None);
                            if stick_bottom {
                                tx.scroll_to_bottom_instant(viewport_key.clone());
                            }
                        }
                    } else {
                        at_bottom.set(stick_bottom && (p.max[1] <= 1.0 || dist <= 16.0));
                        let left_the_end = moved < -0.5
                            || !was_at_bottom
                                && moved.abs() <= 0.5
                                && p.source == rune::ScrollSource::None;
                        let next = if p.max[1] > 1.0 && dist > 48.0 && left_the_end {
                            1.0
                        } else if dist <= 16.0 || p.max[1] <= 1.0 {
                            0.0
                        } else {
                            away.get()
                        };
                        away.set(next);
                    }
                    if away.get() == was_away {
                        tx.live_only();
                    } else {
                        redraw.invalidate();
                    }
                });
            let away = motion.scroll_away(id);
            let offset = state.offset.clone();
            let at_bottom = state.at_bottom.clone();
            viewport = viewport.on_mount(move |_: &mut Window, tx| {
                if !at_bottom.get() && offset.get() > 0. {
                    away.set(1.0);
                    tx.scroll_to_instant(key.clone(), 0., offset.get());
                }
                tx.live_only();
            });
            let mounted = Arc::new(());
            state.mounted = Arc::downgrade(&mounted);
            list = list.data(mounted);
            if let Some(Data::List(ids)) = args.data("rowIds") {
                let known: Rc<[Option<f32>]> = ids
                    .iter()
                    .map(|id| id.as_str().and_then(|id| state.known.get(id).copied()))
                    .collect();
                let version: Vec<Option<u32>> = known.iter().map(|h| h.map(f32::to_bits)).collect();
                list = list
                    .virtual_row_heights(move |_: &Window, i| known.get(i).copied().flatten())
                    .virtual_row_heights_version(version);
            }
            if let Some(Data::List(estimates)) = args.data("rowEstimates") {
                let cap = motion.height.get() * LARGEST_ROW_ESTIMATE;
                let estimates: Rc<[f32]> = estimates
                    .iter()
                    .map(|h| (h.as_f64().unwrap_or_default() as f32).min(cap))
                    .collect();
                let version: Vec<u32> = estimates.iter().map(|h| h.to_bits()).collect();
                list = list
                    .virtual_row_estimates(move |_: &Window, i| estimates.get(i).copied())
                    .virtual_row_estimates_version(version);
            }
            if let Some(reveal) = state.reveal {
                overscan = 1.15;
                list = list.on_layout_tx(move |_: &mut Window, _, tx| {
                    tx.wake_at(reveal.due);
                    tx.live_only();
                });
            }
        }
        list = list.virtual_overscan(overscan, 0.15);
        if let Some(load) = args.press_later("onNearStart") {
            list = list.on_visible_rows(move |window: &mut Window, range| {
                if !range.is_empty() && range.start < 3 {
                    load.run(window, &mut rune::Tx::default(), vec![]);
                    window.dispatch();
                }
                false
            });
        }
        if let Some(query) = args.string("navigate").map(str::to_owned) {
            list = list
                .role("list")
                .focus_group()
                .focusable(true)
                .tab_index(-1)
                .on_key(move |window: &mut Window, event, tx| {
                    if tx.key_on_focused() && window.resume_list(&query, event, tx) {
                        return true;
                    }
                    tx.live_only();
                    false
                });
        }
        let list = if args.flag("switching") {
            list.no_scroll_anchor()
                .instant_changes()
                .child_exit(Transition::opacity())
                .child_exit_motion(Spring::new(0.09, 0.))
        } else if args.reduced_motion() || args.flag("instantHeight") {
            list.instant_changes()
                .child_exit(Transition::none())
                .child_exit_motion(Anim::INSTANT)
        } else {
            let mut fade = Transition::opacity();
            fade.springs.exit = Spring::new(0.15, 0.);
            list.child_exit(fade)
                .animated_changes()
                .growth(rune::GrowthSpec {
                    spring: FOLD_SPRING,
                    ..Default::default()
                })
        };
        let with_bar = |viewport: El| match scroll_bar {
            Some(style) => viewport.scroll_bar_styled(style),
            None => viewport,
        };
        if let Some(footer) = footer {
            children.push(rune::col().w_full().grow(1.).child(list));
            if let Some(reserve) = footer_reserve_el {
                children.push(reserve);
            }
            let mut stage = rune::col().w_full().grow(1.).min_h(0.).shrink();
            if let Some(key) = stage_key {
                stage = stage.key(&key);
            }
            let footer = if opening {
                footer.w_full().shrink_by(0.)
            } else {
                footer.pin(Some(0.), None, Some(0.), Some(0.))
            };
            Ok(stage
                .child(with_bar(viewport.children(children)))
                .child(footer.frame_motion(Anim::INSTANT)))
        } else {
            children.push(list);
            Ok(with_bar(viewport.children(children)))
        }
    })
    .props(|p| {
        matches!(
            p,
            "navigate"
                | "switching"
                | "list"
                | "stickBottom"
                | "instantHeight"
                | "onNearStart"
                | "stickyFooter"
                | "scrollBar"
                | "rowIds"
                | "rowEstimates"
        )
    })
}

fn measured_row(motion: Rc<Motion>) -> HostNode {
    HostNode::new("measuredRow", move |args| {
        let row = args.children.pop().ok_or("Expected a row")?;
        let heights = args
            .string("list")
            .and_then(|list| Some(motion.lists.borrow().get(list)?.heights.clone()));
        let (Some(heights), Some(id)) = (heights, args.string("row").map(str::to_owned)) else {
            return Ok(row);
        };
        Ok(
            row.chain_on_layout_tx(move |_: &mut Window, [_, _, width, height], tx| {
                if (heights.width.replace(width) - width).abs() > 0.5 {
                    heights.rows.borrow_mut().clear();
                }
                heights.rows.borrow_mut().insert(id.clone(), height);
                tx.live_only();
            }),
        )
    })
    .props(|p| matches!(p, "list" | "row"))
}

/// A row whose drawing made calls, which a list draws after the window has sent the others.
fn row_with_calls() -> HostNode {
    HostNode::new("rowWithCalls", |args| {
        let row = args.children.pop().ok_or("Expected a row")?;
        let sent = Cell::new(false);
        Ok(row.chain_on_layout_tx(move |window: &mut Window, _, tx| {
            if !sent.replace(true) {
                window.dispatch_all();
            }
            tx.live_only();
        }))
    })
}

/// A row that opens and shuts what is under it. With `slides`, each `slideRow` in it keeps its motion.
fn fold(motion: Rc<Motion>) -> HostNode {
    HostNode::new("fold", move |args| {
        let mut children = std::mem::take(&mut args.children);
        let order = args
            .number("order")
            .unwrap_or_default()
            .clamp(i16::MIN as f64, i16::MAX as f64) as i16;
        if children.is_empty() {
            let spacer = rune::col().paint_order(order);
            return Ok(if args.flag("glide") && !args.reduced_motion() {
                spacer.fold_glide(FOLD_SPRING).fold_feather(0.)
            } else {
                spacer.arrives_whole()
            });
        }
        let edge = if args.flag("edge") {
            children
                .pop()
                .map(|edge| edge.key("edge").paint_order(i16::MAX).ride_bottom(0.))
        } else {
            None
        };
        let fade_contents = args.flag("fadeContents");
        let instant = args.flag("instant");
        let slides = args.flag("slides");
        let reduced = args.reduced_motion();
        let contents = children.split_off(1);
        let toggle = args.on_press(children.remove(0), "onPress");
        let toggle = if let Some(key) = args.string("keepOnScreen").map(str::to_owned) {
            let viewport = args.string("list").map(|list| format!("{list}-viewport"));
            toggle
                .press_on_down()
                .chain_on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                    tx.animated();
                    if let Some(viewport) = &viewport {
                        tx.release_stick_bottom(viewport.clone());
                    }
                    tx.keep_on_screen(key.clone());
                })
        } else {
            toggle
        };
        let row = rune::col()
            .paint_order(order)
            .animated_changes()
            .child(toggle.instant_changes());
        let row = if contents.is_empty() {
            row
        } else {
            let holder = rune::col().key("contents").w_full();
            let holder = if instant {
                holder.transition(Transition::none())
            } else {
                holder
                    .growth(rune::GrowthSpec {
                        spring: FOLD_SPRING,
                        ..Default::default()
                    })
                    .animated_changes()
                    .transition(if fade_contents {
                        Transition::opacity()
                    } else {
                        Transition::identity().fade_last(0.01)
                    })
                    .transition_motion(
                        FOLD_SPRING,
                        if fade_contents {
                            Spring::new(0.1, 0.)
                        } else {
                            FOLD_SPRING
                        },
                    )
            };
            row.child(holder.children(contents.into_iter().map(|row| {
                let row = if slides { row } else { row.instant_changes() };
                if reduced || instant {
                    row
                } else {
                    row.fold_glide(FOLD_SPRING).fold_feather(0.)
                }
            })))
        };
        let row = match edge {
            Some(edge) => row.child(edge.instant_changes()),
            None => row,
        };
        let row = if let Some(list) = args.string("focusReturn") {
            row.focus_return(list)
                .on_focus_within_change(|window: &mut Window, focused, tx| {
                    if focused {
                        window.row_focused(tx);
                    } else {
                        tx.live_only();
                    }
                })
        } else {
            row
        };
        if let Some(id) = args.number("fadeIn") {
            let mut current = motion.entrance.borrow_mut();
            if current.as_ref().is_none_or(|active| active.id < id) {
                *current = Some(Entrance {
                    id,
                    start: motion.now.get(),
                    opacity: rune::Live::new(if args.reduced_motion() { 1. } else { 0.55 }),
                });
            }
            if let Some(active) = current.as_ref()
                && active.id == id
                && !args.reduced_motion()
                && active.opacity.get() < 1.
            {
                return Ok(row
                    .live_opacity(&active.opacity)
                    .on_mount(|_: &mut Window, tx| {
                        tx.wake_at(0.);
                        tx.live_only();
                    }));
            }
            return Ok(row);
        }
        Ok(if args.reduced_motion() {
            row
        } else {
            row.fold_glide(FOLD_SPRING).fold_feather(0.)
        })
    })
    .props(|p| {
        matches!(
            p,
            "fadeIn"
                | "onPress"
                | "order"
                | "keepOnScreen"
                | "focusReturn"
                | "edge"
                | "fadeContents"
                | "instant"
                | "list"
                | "glide"
                | "slides"
        )
    })
}

fn layer() -> HostNode {
    HostNode::new("layer", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let order = args.number("order").ok_or("Missing layer order")?;
        if !order.is_finite() || order < i16::MIN as f64 || order > i16::MAX as f64 {
            return Err("Invalid layer order".into());
        }
        Ok(child.paint_order(order as i16))
    })
    .props(|p| p == "order")
}

/// Keeps its child drawn but out of reach while `active`, and dims it once `dim` is set.
fn hold() -> HostNode {
    HostNode::new("hold", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let held = rune::col()
            .child(child)
            .opacity(if args.flag("dim") { 0.5 } else { 1. });
        Ok(if args.flag("active") {
            held.inert()
        } else {
            held
        })
    })
    .props(|p| matches!(p, "active" | "dim"))
}

fn motion() -> HostNode {
    HostNode::new("motion", |args| {
        let children = std::mem::take(&mut args.children);
        let move_frame = args.flag("moveFrame");
        let child = if move_frame {
            rune::col().children(children)
        } else {
            rune::col().children(children.into_iter().map(El::instant_changes))
        };
        let child = if args.flag("matchedInPlace") {
            child.matched_in_place()
        } else {
            child
        };
        let child = if args.flag("directionalFocus") {
            child.directional_focus()
        } else {
            child
        };
        let child = if args.flag("instantEntrances") {
            child.instant_entrances()
        } else {
            child
        };
        if args.reduced_motion() || args.flag("resizing") {
            return Ok(child
                .animated_changes()
                .frame_motion(Anim::INSTANT)
                .transition(Transition::opacity())
                .transition_motion(Spring::new(0.1, 0.), Spring::new(0.1, 0.)));
        }
        let spring = if args.flag("slide") {
            Spring::new(0.3, 0.)
        } else if args.flag("foldPace") {
            FOLD_SPRING
        } else {
            Spring::new(0.15, 0.)
        };
        let child = child
            .animated_changes()
            .motion(spring)
            .matched_motion(spring)
            .transition(Transition::none());
        Ok(if move_frame {
            child
        } else {
            child.frame_motion(Anim::INSTANT)
        })
    })
    .props(|p| {
        matches!(
            p,
            "moveFrame"
                | "matchedInPlace"
                | "instantEntrances"
                | "directionalFocus"
                | "foldPace"
                | "slide"
                | "resizing"
        )
    })
}

fn reveal_target(target: String, revision: &str) -> El {
    el().key(format!("reveal-{target}-{revision}"))
        .pin(Some(0.), Some(0.), None, None)
        .size(0., 0.)
        .on_mount(move |_: &mut Window, tx| {
            tx.scroll_into_view(target.clone());
            tx.live_only();
        })
}

fn reveal() -> HostNode {
    HostNode::new("reveal", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let target = args.string("target").ok_or("Missing scroll target")?;
        Ok(child.child(reveal_target(target.to_owned(), "")))
    })
    .props(|p| p == "target")
}

fn scroll_strip() -> HostNode {
    HostNode::new("scrollStrip", |args| {
        let [strip]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one row")?;
        let active = args
            .string("active")
            .ok_or("Missing active tab")?
            .to_owned();
        let reveal = reveal_target(active.clone(), args.string("revision").unwrap_or_default());
        Ok(strip
            .scroll_x()
            .scroll_x_wheel(true)
            .scroll_fade(rune::ScrollFade::feather(12.))
            .scroll_margin(12.)
            .on_layout_tx(move |_: &mut Window, _, tx| {
                tx.scroll_into_view(active.clone());
                tx.live_only();
            })
            .child(reveal))
    })
    .props(|p| matches!(p, "active" | "revision"))
}

fn fade_scroll() -> HostNode {
    HostNode::new("fadeScroll", |args| {
        let [content]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one column")?;
        let fade = args.number("fade").unwrap_or(20.) as f32;
        Ok(content
            .scroll(rune::ScrollSpec {
                stick_bottom: !args.flag("fromTop"),
            })
            .scroll_fade(rune::ScrollFade::feather(fade)))
    })
    .props(|p| matches!(p, "fade" | "fromTop"))
}

fn scroll_origin() -> HostNode {
    HostNode::new("scrollOrigin", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let key = Rc::new(std::cell::OnceCell::new());
        let path = key.clone();
        let child = child.bind_path(move |id, _| {
            path.get_or_init(|| id.to_owned());
        });
        Ok(
            child.on_layout_tx(move |window: &mut Window, [_, y, _, _], tx| {
                if key.get().is_some_and(|path| window.origin_moved(path, y)) {
                    window.dismiss_preview(tx);
                } else {
                    tx.live_only();
                }
            }),
        )
    })
}

fn hover_intent() -> HostNode {
    HostNode::new("hoverIntent", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let id = args.string("id").ok_or("Missing hover id")?.to_owned();
        let leaving = id.clone();
        let open = args.number("openDelay").unwrap_or_default() / 1000.;
        let close = args.number("closeDelay").unwrap_or_default() / 1000.;
        let on_hover = args.press_later("onHover");
        let child = if args.flag("pressOnDown") {
            child.press_on_down()
        } else {
            child
        };
        Ok(child
            .on_pointer_move_local(move |window: &mut Window, _, tx| {
                window.hover(&id, open, close, tx);
            })
            .on_hover_change(move |window: &mut Window, inside, tx| {
                if !inside {
                    window.leave(&leaving, close, tx, on_hover.is_none());
                }
                if let Some(cb) = &on_hover {
                    cb.run(window, tx, vec![("inside", Data::Bool(inside))]);
                } else if inside {
                    tx.live_only();
                }
            }))
    })
    .props(|p| {
        matches!(
            p,
            "id" | "openDelay" | "closeDelay" | "pressOnDown" | "onHover"
        )
    })
}

fn context_menu() -> HostNode {
    HostNode::new("contextMenu", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let Some(on_open) = args.press_later("onOpen") else {
            return Ok(child);
        };
        Ok(child.on_secondary_press(
            move |window: &mut Window, point: rune::PointerPress, tx: &mut rune::Tx| {
                if window.clear_preview() {
                    tx.instant();
                }
                on_open.run(
                    window,
                    tx,
                    vec![
                        ("x", Data::Number(f64::from(point.x))),
                        ("y", Data::Number(f64::from(point.y))),
                    ],
                );
            },
        ))
    })
    .props(|p| p == "onOpen")
}

fn plain(event: &rune::KeyEvent) -> bool {
    event.mods == rune::Mods::default()
}

fn plain_shift(event: &rune::KeyEvent) -> bool {
    event.mods
        == rune::Mods {
            shift: true,
            ..Default::default()
        }
}

fn menu_row() -> HostNode {
    HostNode::new("menuRow", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let submenu = args.string("submenu").map(str::to_owned);
        let opens = args.press_later("onRest");
        let mut child = if args.flag("autoFocus") {
            child.autofocus()
        } else {
            child
        };
        if let Some(open) = args.press_later("onOpen") {
            child = child.chain_on_key(move |window: &mut Window, event, tx| {
                if !matches!(event.key, rune::Key::Up | rune::Key::Down) || !plain(event) {
                    return false;
                }
                open.run(window, tx, vec![]);
                true
            });
        }
        if let Some(rest) = opens.clone() {
            let row = Rc::<str>::from(args.string("id").ok_or("Missing menu item id")?);
            let leaving = row.clone();
            let delay = args.number("delay").unwrap_or(120.) / 1000.;
            child = child
                .on_pointer_move_local(move |window: &mut Window, _, tx| {
                    window.hover_menu_item(&row, &rest, delay, tx);
                })
                .on_hover_change(move |window: &mut Window, inside, tx| {
                    if inside {
                        tx.live_only();
                    } else {
                        window.leave_menu_item(&leaving, tx);
                    }
                });
        }
        let Some(submenu) = submenu else {
            return Ok(child);
        };
        Ok(child
            .chain_on_press(Window::cancel_menu_hover)
            .chain_on_key(move |window: &mut Window, event, tx| {
                if event.key != rune::Key::Right || !plain(event) {
                    return false;
                }
                if let Some(open) = &opens {
                    open.run(window, tx, vec![]);
                }
                tx.focus_when_shown(submenu.clone(), true);
                true
            }))
    })
    .props(|p| {
        matches!(
            p,
            "id" | "submenu" | "delay" | "onRest" | "autoFocus" | "onOpen"
        )
    })
}

pub(crate) const FLOATING: rune::OverlayTarget = rune::OverlayTarget::new("floating");

/// A mark that isn't laid out after this many frames isn't there.
const MARK_FRAMES: u32 = 30;

/// A menu over the text marked `anchor`, which leaves the keyboard to the field the text is in.
fn caret_menu() -> HostNode {
    HostNode::new("caretMenu", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one menu")?;
        let anchor = args.string("anchor").ok_or("Missing anchor")?.to_owned();
        let gap = args.number("gap").ok_or("Missing gap")? as f32;
        let region = rune::RetainedRegion::new();
        let token = region.token();
        let waited = Cell::new(0);
        Ok(el()
            .absolute(0., 0.)
            .retained(&region, move |_: &Window, cx| {
                let Some(mark) = cx.window_layout(&anchor) else {
                    // The text just changed, so where the mark is comes with one of its next layouts.
                    let frame = waited.replace(waited.get() + 1);
                    if frame == MARK_FRAMES {
                        return el();
                    }
                    let token = token.clone();
                    return el().key(format!("{anchor}-awaited-{frame}")).on_mount(
                        move |_: &mut Window, tx| {
                            tx.invalidate_region(token.clone());
                            tx.wake_after(std::time::Duration::from_millis(1));
                        },
                    );
                };
                let menu = child
                    .clone()
                    .preserve_focus_on_press(true)
                    .anchored_rect_fit(mark, Side::Top, Align::Start, gap);
                el().absolute(0., 0.).portal(FLOATING, menu)
            }))
    })
    .props(|p| matches!(p, "anchor" | "gap"))
}

fn anchored() -> HostNode {
    HostNode::new("anchored", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one floating child")?;
        let anchor = args
            .string("anchor")
            .filter(|key| !key.is_empty())
            .ok_or("Missing anchor")?;
        let side = match args.string("side") {
            Some("left") => Side::Left,
            Some("right") => Side::Right,
            Some("top") => Side::Top,
            Some("bottom") => Side::Bottom,
            _ => return Err("Invalid anchor side".into()),
        };
        let gap = args.number("gap").ok_or("Missing gap")? as f32;
        if !gap.is_finite() || gap < 0. {
            return Err("Invalid gap".into());
        }
        let align = match args.string("align") {
            None | Some("start") => Align::Start,
            Some("end") => Align::End,
            _ => return Err("Invalid anchor align".into()),
        };
        let mut child = child.anchored_fit(anchor, side, align, gap);
        if let Some(tab) = args.press_later("onTab") {
            child =
                child
                    .focus_group()
                    .chain_on_key_preview(move |window: &mut Window, event, tx| {
                        if event.key != rune::Key::Tab {
                            return false;
                        }
                        tab.run(window, tx, vec![]);
                        true
                    });
        } else {
            child = child.directional_focus();
        }
        if let Some(key) = args.string("focusReturn").filter(|key| !key.is_empty()) {
            child = child.focus_return(key);
        }
        let back = match side {
            Side::Right => Some(rune::Key::Left),
            Side::Left => Some(rune::Key::Right),
            _ => None,
        };
        let child = match (args.press_later("onDismiss"), args.press_later("onClose")) {
            (Some(dismiss), _) => child
                .raise()
                .chain_on_key_preview(|window: &mut Window, _, tx| {
                    window.cancel_menu_hover(tx);
                    false
                })
                .modal_tx(true, move |window: &mut Window, tx: &mut rune::Tx| {
                    dismiss.run(window, tx, vec![]);
                }),
            (None, Some(close)) => {
                let anchor = anchor.to_owned();
                child.key_layer(move |window: &mut Window, event, tx| {
                    window.cancel_menu_hover(tx);
                    let closes =
                        event.key == rune::Key::Escape || Some(&event.key) == back.as_ref();
                    if !closes || !plain(event) || tx.key_repeat() {
                        return false;
                    }
                    close.run(window, tx, vec![]);
                    tx.focus(anchor.clone(), true);
                    true
                })
            }
            (None, None) => child,
        };
        Ok(el().absolute(0., 0.).portal(FLOATING, child))
    })
    .props(|p| {
        matches!(
            p,
            "anchor" | "side" | "gap" | "align" | "onDismiss" | "onClose" | "focusReturn" | "onTab"
        )
    })
}

fn modal(open: Mounted) -> HostNode {
    HostNode::new("modal", move |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one dialog child")?;
        let scrim = args.palette("scrim").ok_or("Missing scrim color")?;
        let enter = rune::Curve::tween_proportional(0.16, rune::Easing::EASE_OUT);
        let exit = rune::Curve::tween_proportional(0.12, rune::Easing::EASE_OUT);
        let mut dialog = child.raise().instant_changes();
        if let Some(key) = args.string("focusReturn").filter(|key| !key.is_empty()) {
            dialog = dialog.focus_return(key);
        }
        if let Some(submit) = args.press_later("onPrimarySubmit") {
            dialog = dialog.chain_on_key(move |window: &mut Window, event, tx| {
                if event.key == rune::Key::Enter
                    && event.mods.primary()
                    && !event.mods.shift
                    && !tx.key_repeat()
                {
                    submit.run(window, tx, vec![]);
                    return true;
                }
                false
            });
        }
        dialog = match args.press_later("onDismiss") {
            Some(dismiss) => {
                dialog.modal_tx(true, move |window: &mut Window, tx: &mut rune::Tx| {
                    dismiss.run(window, tx, vec![]);
                })
            }
            None => dialog.modal_trap(),
        };
        let prefix = args
            .string("key")
            .filter(|key| !key.is_empty())
            .unwrap_or("modal");
        let backdrop = el()
            .key(format!("{prefix}-layer"))
            .animated_changes()
            .transition(Transition::opacity())
            .transition_motion(enter, exit)
            .pin(Some(0.), Some(0.), Some(0.), Some(0.))
            .fill(scrim)
            .a11y_hidden();
        let container = rune::col()
            .key(format!("{prefix}-dialog-layer"))
            .animated_changes()
            .transition(Transition::scale(0.98))
            .transition_motion(enter, exit)
            .pin(Some(0.), Some(0.), Some(0.), Some(0.))
            .center()
            .child(dialog);
        let region = rune::RetainedRegion::new();
        let marker = rune::col().retained(&region, |_: &Window, _| el());
        mount(&open, region);
        Ok(el().absolute(0., 0.).children([
            el().absolute(0., 0.).portal(FLOATING, backdrop),
            el().absolute(0., 0.).portal(FLOATING, container),
            marker,
        ]))
    })
    .props(|p| matches!(p, "key" | "focusReturn" | "onDismiss" | "onPrimarySubmit"))
}

fn window_overlay() -> HostNode {
    HostNode::new("windowOverlay", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child inside windowOverlay")?;
        Ok(el().absolute(0., 0.).portal(FLOATING, child))
    })
}

fn window_drag() -> HostNode {
    HostNode::new("windowDrag", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        Ok(child.window_drag())
    })
}

fn image() -> HostNode {
    HostNode::new("image", |args| {
        let fallback = std::mem::take(&mut args.children).into_iter().next();
        let src = args.string("src").ok_or("Missing image src")?;
        let cwd = args.string("cwd");
        let size = args.number("size").map(|n| n as f32);
        let max_w = args.number("maxW").map(|n| n as f32);
        let max_h = args.number("maxH").map(|n| n as f32);
        let radius = args.number("radius").unwrap_or(0.) as f32;
        let zoomable = args.flag("zoomable");
        let cover = args.flag("cover");
        let alt = args.string("alt").unwrap_or_default().to_owned();
        if let Some(size) = size
            && let Some(pixels) = images::get(src)
        {
            return Ok(el().size(size, size).radius(radius).pixels(pixels));
        }
        let tile = size.or_else(|| cover.then_some(max_w?.max(max_h?)));
        let Some(img) = images::resolve_image_at(src, cwd, tile) else {
            return fallback.ok_or_else(|| format!("No image at {src}"));
        };
        if !img.is_ready() || img.error().is_some() {
            return Ok(
                fallback.unwrap_or_else(|| el().size(size.unwrap_or(0.), size.unwrap_or(0.)))
            );
        }
        let (w, h) = if let Some(s) = size {
            (s, s)
        } else if let (true, Some(w), Some(h)) = (cover, max_w, max_h) {
            (w, h)
        } else {
            match img.size() {
                Some([iw, ih]) if iw > 0 && ih > 0 => {
                    let wf = iw as f32;
                    let hf = ih as f32;
                    let sx = max_w.map_or(1.0, |m| (m / wf).min(1.0));
                    let sy = max_h.map_or(1.0, |m| (m / hf).min(1.0));
                    let scale = sx.min(sy);
                    ((wf * scale).max(16.0), (hf * scale).max(16.0))
                }
                _ => (max_w.unwrap_or(160.0), max_h.unwrap_or(120.0)),
            }
        };
        let mut node = el().size(w, h).radius(radius);
        node = if cover {
            node.pixels_fit(img.pixels(), rune::SurfaceFit::Fill)
        } else {
            node.pixels(img.pixels())
        };
        if zoomable {
            let src_owned = src.to_owned();
            let cwd_owned = cwd.map(str::to_owned);
            let img_owned = img.clone();
            node = node
                .role("button")
                .label(format!("Preview {alt}").trim_end())
                .focusable(true)
                .cursor(rune::Cursor::ZoomIn)
                .on_press(move |window: &mut Window, tx: &mut rune::Tx| {
                    let full = images::resolve_image(&src_owned, cwd_owned.as_deref());
                    window.open_lightbox(
                        LightboxImage {
                            src: src_owned.clone(),
                            alt: alt.clone(),
                            image: full.unwrap_or_else(|| img_owned.clone()),
                            preview: Some(img_owned.clone()),
                        },
                        tx,
                    );
                });
        }
        Ok(node)
    })
    .props(|p| {
        matches!(
            p,
            "src" | "cwd"
                | "size"
                | "maxW"
                | "maxH"
                | "radius"
                | "cover"
                | "zoomable"
                | "alt"
        )
    })
}

/// An image that zooms where it is. Its child stands in until the image is there.
fn zoom_image() -> HostNode {
    HostNode::new("zoomImage", |args| {
        let fallback = std::mem::take(&mut args.children)
            .into_iter()
            .next()
            .ok_or("Expected one child")?;
        let id = args.string("id").ok_or("Missing image id")?;
        let src = args.string("src").ok_or("Missing image src")?;
        let size = |name: &str| args.number(name).map(|side| side as f32);
        let viewport = [
            size("width").ok_or("Missing width")?,
            size("height").ok_or("Missing height")?,
        ];
        let ready = images::resolve_image(src, args.string("cwd"))
            .filter(|image| image.is_ready() && image.error().is_none());
        let shown = ready.and_then(|image| Some((image.size()?.map(|side| side as f32), image)));
        let Some((natural, image)) = shown.filter(|([w, h], _)| *w > 0. && *h > 0.) else {
            return Ok(rune::col()
                .size(viewport[0], viewport[1])
                .center()
                .child(fallback));
        };
        let mut picture = el()
            .pixels(image.pixels())
            .radius(size("radius").unwrap_or_default());
        if let Some(color) = args.palette("border-base") {
            picture = picture.border(0.5, color);
        }
        Ok(crate::image_zoom::pane(
            id,
            args.string("alt").unwrap_or_default(),
            picture,
            natural,
            viewport,
            size("padding").unwrap_or_default(),
        ))
    })
    .props(|p| {
        matches!(
            p,
            "id" | "src" | "cwd" | "width" | "height" | "padding" | "radius" | "alt"
        )
    })
}

/// Turns its child clockwise around its middle, and keeps the room it had upright.
fn turn() -> HostNode {
    HostNode::new("turn", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let degrees = args.number("degrees").ok_or("Missing degrees")? as f32;
        Ok(child.rotate(degrees.to_radians()))
    })
    .props(|p| p == "degrees")
}

/// Floats its child over the selected text, under it when there is no room above, and hides it while
/// the selection is scrolled out of sight. With `onDismiss` the child is a dialog about that text: it
/// can take the focus, which clears the selection, so the text stays marked and the dialog in view.
fn selection_toolbar(state: Rc<MarkdownState>) -> HostNode {
    const GAP: f32 = 6.;
    const HEADER: f32 = 57.;
    const COMPOSER: f32 = 120.;
    HostNode::new("selectionToolbar", move |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let widest = args.number("width").unwrap_or(180.) as f32;
        let tallest = args.number("height").unwrap_or(36.) as f32;
        let cancel = args.press_later("onCancel");
        let dialog = args.press_later("onDismiss");
        let is_dialog = dialog.is_some();
        let anchor = args.string("anchor").map(str::to_owned);
        let child = match dialog {
            Some(dismiss) => child
                .raise()
                .modal_tx(true, move |window: &mut Window, tx: &mut rune::Tx| {
                    dismiss.run(window, tx, vec![]);
                })
                .chain_on_key_preview(move |window: &mut Window, event, tx| {
                    let Some(cancel) = cancel
                        .as_ref()
                        .filter(|_| event.key == rune::Key::Escape && !tx.key_repeat())
                    else {
                        return false;
                    };
                    cancel.run(window, tx, vec![]);
                    true
                }),
            None => child.keeps_text_selection(),
        };
        let state = state.clone();
        let region = rune::RetainedRegion::new();
        Ok(el()
            .absolute(0., 0.)
            .retained(&region, move |_: &Window, cx| {
                let mut passage = state.passage.borrow_mut();
                let root = cx.layout(&passage.root);
                if let Some(anchor) = &anchor {
                    if let Some(rect) = cx.window_layout(anchor) {
                        passage.place = Some(PassagePlace {
                            first: rect,
                            last: rect,
                            root: None,
                        });
                    }
                } else if is_dialog {
                    cx.mark_texts(passage.marks.iter().cloned());
                } else {
                    passage.place = match cx.selection_rects()[..] {
                        [first, .., last] => Some(PassagePlace { first, last, root }),
                        [only] => Some(PassagePlace {
                            first: only,
                            last: only,
                            root,
                        }),
                        [] => None,
                    };
                }
                let Some(place) = passage.place else {
                    return el();
                };
                let moved = root
                    .zip(place.root)
                    .map_or(0., |(now, then)| now[1] - then[1]);
                let above = place.first[1] + moved - GAP;
                let below = place.last[1] + place.last[3] + moved + GAP;
                let (width, height) = cx.window_size();
                let left = place.first[0].min(width - widest - GAP).max(GAP);
                let over = above - tallest;
                let (top, frame) = if over > HEADER && above < height {
                    (over, rune::col().justify_end())
                } else if is_dialog {
                    (below.min(height - tallest - GAP).max(HEADER), rune::col())
                } else if below < HEADER || below + tallest > height - COMPOSER {
                    return el();
                } else {
                    (below, rune::col())
                };
                let floating = frame.absolute(left, top).h(tallest).child(child.clone());
                el().absolute(0., 0.).portal(FLOATING, floating)
            }))
    })
    .props(|p| matches!(p, "width" | "height" | "anchor" | "onCancel" | "onDismiss"))
}

/// A shape above the composer that springs to the size of what it shows. A lone `cap` is `line` high. Its first child is its edge,
/// which holds it, so a shadow never tints it. Then come a `cap` line, a `body` over it and, while `list` is scrolled up,
/// the way back to the end, which is shown alone. A new
/// `cap` or `body` fades in as the one it replaces leaves. Any other change of size, such as a second
/// passing, lands at once and leaves a side that keeps its size moving. Scrolling up keeps the room it had, so the text being read stays put. The body stays `room` shorter than the window and must scroll.
fn island(motion: Rc<Motion>) -> HostNode {
    HostNode::new("island", move |args| {
        let mut children = std::mem::take(&mut args.children).into_iter();
        let edge = children.next().ok_or("Missing island edge")?;
        let id = args.string("id").ok_or("Missing island id")?.to_owned();
        let radius = args.number("corner").ok_or("Missing island corner")? as f32;
        let gap = args.number("gap").ok_or("Missing island gap")? as f32;
        let line = args.number("line").ok_or("Missing island line")? as f32;
        let most = args.number("most").ok_or("Missing island width")? as f32;
        let tint = args.palette("surface-1").ok_or("Missing island color")?;
        let mut cap_state = args.string("cap").map(str::to_owned);
        let mut body_state = args.string("body").map(str::to_owned);
        let mut cap = cap_state.as_ref().and_then(|_| children.next());
        let mut body = body_state.as_ref().and_then(|_| children.next());
        let mut scrolled_up = false;
        if let Some(list) = args.string("list") {
            let end = children.next().ok_or("Expected a way back to the end")?;
            let away = motion.scroll_away(list);
            if away.get() > 0.5 {
                let viewport = format!("{list}-viewport");
                let max_seen = motion.scroll_max(list);
                let returning = motion.scroll_returning(list);
                let redraw = motion.clone();
                cap = Some(end.on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                    returning.set(Some(max_seen.get()));
                    away.set(0.0);
                    redraw.invalidate();
                    tx.scroll_to_bottom(viewport.clone());
                }));
                cap_state = Some("end".into());
                scrolled_up = true;
                body = None;
                body_state = None;
            }
        }
        let reduced = args.reduced_motion();
        let now = motion.now.get();
        let mut islands = motion.islands.borrow_mut();
        let previous = islands
            .remove(&id)
            .and_then(|island| Some((island.mounted.upgrade()?, island)));
        let eases = previous.is_some() && !reduced;
        let lands = previous.is_none() && !scrolled_up;
        let (mounted, mut island) = previous
            .unwrap_or_else(|| {
                let mounted = Arc::new(());
                let serial = motion.island_serial.get() + 1;
                motion.island_serial.set(serial);
                let island = IslandState {
                    serial,
                    width: rune::Live::new(0.),
                    height: rune::Live::new(0.),
                    room: rune::Live::new(0.),
                    shown: rune::Live::new(ISLAND_FADE),
                    cap_fade: rune::Live::new(1.),
                    body_fade: rune::Live::new(1.),
                    widest: Rc::new(Cell::new(most)),
                    cap: None,
                    body: None,
                    changing: Rc::default(),
                    until: 0.,
                    mounted: Arc::downgrade(&mounted),
                };
                (mounted, island)
            });
        let entering = island.cap.is_none() && cap_state.is_some();
        if island.cap != cap_state || island.body != body_state {
            island.changing.set(eases);
            island.until = now + SWAP_SETTLED;
            if eases && island.cap != cap_state {
                island.cap_fade = rune::Live::new(ISLAND_FADE);
            }
            if eases && island.body != body_state {
                island.body_fade = rune::Live::new(ISLAND_FADE);
            }
        }
        island.cap = cap_state;
        island.body = body_state;
        let showing = cap.is_some();
        if entering && body.is_none() && !scrolled_up {
            island.height.snap(line);
            island.room.snap(line + gap);
        }
        if entering {
            island.shown.snap(if lands { 1. } else { ISLAND_FADE });
        }
        if !showing {
            island.room.set(0.);
        }
        let limit = (motion.height.get() - args.number("room").unwrap_or_default() as f32)
            .max(SWAP_MIN_HEIGHT);
        let content = cap.map(|cap| {
            let (width, height) = (island.width.clone(), island.height.clone());
            let (room, shown) = (island.room.clone(), island.shown.clone());
            let (cap_fade, body_fade) = (island.cap_fade.clone(), island.body_fade.clone());
            let changing = island.changing.clone();
            let widest = island.widest.get();
            let body = body.map(|body| {
                body.max_h(limit)
                    .max_w(widest)
                    .live_opacity(island.body_fade.smooth(SWAP_SPRING))
                    .instant_changes()
            });
            rune::col()
                .key("island-content")
                .shrink_by(0.)
                .items_center()
                .max_w(widest)
                .transition(Transition::none())
                .children(body)
                .child(
                    cap.max_w(widest)
                        .live_opacity(island.cap_fade.smooth(SWAP_SPRING))
                        .instant_changes(),
                )
                .on_layout_tx(move |_: &mut Window, [_, _, w, h], tx| {
                    if changing.replace(false) {
                        if entering {
                            width.snap(w * ISLAND_ENTRY);
                            height.snap(h);
                        }
                        width.set(w);
                        height.set(h);
                        if !scrolled_up {
                            room.set(h + gap);
                        }
                        shown.set(1.);
                    } else {
                        let land = |live: &rune::Live<f32>, to| {
                            if live.get() != to {
                                live.snap(to);
                            }
                        };
                        land(&width, w);
                        land(&height, h);
                        if !scrolled_up {
                            land(&room, h + gap);
                        }
                        land(&shown, 1.);
                    }
                    cap_fade.set(1.);
                    body_fade.set(1.);
                    tx.live_only();
                })
        });
        let clipped = rune::row()
            .key("island-clip")
            .justify_center()
            .items_end()
            .instant_changes()
            .clip_rounded(radius)
            .children(content);
        let clipped = if lands {
            clipped
        } else {
            clipped.live_width(island.width.smooth(ISLAND_WIDTH_SPRING))
        };
        let clipped = if now < island.until && !lands {
            clipped.live_height(island.height.smooth(SWAP_SPRING))
        } else {
            clipped
        };
        let surface = rune::col().radius(radius).instant_changes().child(clipped);
        let surface = if motion.opaque.get() {
            surface.fill(tint)
        } else {
            surface.backdrop_blur(12.).fill(tint.alpha(0.78))
        };
        let surface = edge
            .key("island")
            .radius(radius)
            .live_opacity(island.shown.smooth(SWAP_SPRING))
            .instant_changes()
            .hit()
            .wheel_passes_below()
            .child(surface);
        let widest = island.widest.clone();
        let width = island.width.clone();
        let redraw = motion.clone();
        let frame = rune::row()
            .key(format!("{id}-{}", island.serial))
            .w_full();
        let frame = if lands {
            frame
        } else {
            frame.live_height(island.room.smooth(SWAP_SPRING))
        };
        let seat = rune::row();
        let seat = if lands && showing {
            seat.w_full().pb(gap).instant_changes()
        } else {
            seat.pin(Some(0.), None, Some(0.), Some(gap))
                .animated_changes()
        };
        let frame = frame
            .instant_changes()
            .data(mounted)
            .on_layout_tx(move |_: &mut Window, [_, _, w, _], tx| {
                let was = widest.replace(w.min(most));
                let bound = was < most && width.get() >= was;
                if width.get() > widest.get() || bound && was != widest.get() {
                    redraw.invalidate();
                } else {
                    tx.live_only();
                }
            })
            .child(
                seat.justify_center()
                    .child_exit(Transition::opacity())
                    .child_exit_motion(if reduced {
                        Anim::INSTANT
                    } else {
                        SWAP_SPRING.into()
                    })
                    .children(showing.then_some(surface)),
            );
        islands.insert(id, island);
        Ok(frame)
    })
    .props(|p| {
        matches!(
            p,
            "id" | "corner" | "gap" | "line" | "most" | "cap" | "body" | "list" | "room"
        )
    })
}

fn slide_width(motion: Rc<Motion>) -> HostNode {
    HostNode::new("slideWidth", move |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let id = args.string("id").ok_or("Missing slide id")?;
        let width = args.number("width").ok_or("Missing slide width")? as f32;
        let live = motion.width(id, width);
        if args.reduced_motion() || args.flag("instant") {
            live.snap(width);
            return Ok(child.live_width(&live));
        }
        live.set(width);
        Ok(child.live_width(live.smooth(Spring::new(0.3, 0.)).rest_within(0.01)))
    })
    .props(|p| matches!(p, "id" | "width" | "instant"))
}

/// A box that shows one state at a time and eases its height from the bottom edge up. What a new
/// `state` brings fades in and what it replaces leaves at once, so two states never show together.
/// With a `size`, only a new `state` or `size` eases and any other change of height, such as a line
/// typed, lands at once. With `room`, it stays that much shorter than the window and its contents
/// must scroll. With `fromTop`, the top edge holds its contents instead of the bottom one.
fn swap(motion: Rc<Motion>) -> HostNode {
    HostNode::new("swap", move |args| {
        let children = std::mem::take(&mut args.children);
        let id = args.string("id").ok_or("Missing swap id")?.to_owned();
        let state = args.string("state").unwrap_or_default().to_owned();
        let size = args.string("size").map(str::to_owned);
        let always = size.is_none();
        let from_top = args.flag("fromTop");
        let reduced = args.reduced_motion();
        let now = motion.now.get();
        let mut swaps = motion.swaps.borrow_mut();
        let previous = swaps
            .remove(&id)
            .and_then(|swap| Some((swap.mounted.upgrade()?, swap)));
        let (mounted, mut swap) = match previous {
            Some((mounted, mut swap)) => {
                let entered = swap.state != state;
                if !reduced && (entered || always || swap.size != size) {
                    swap.resizing.set(true);
                    swap.until.set(now + SWAP_SETTLED);
                }
                if !reduced && entered {
                    swap.fade = rune::Live::new(0.);
                }
                (mounted, swap)
            }
            None => {
                let mounted = Arc::new(());
                let swap = SwapState {
                    height: rune::Live::new(0.),
                    fade: rune::Live::new(1.),
                    state: String::new(),
                    size: None,
                    resizing: Rc::default(),
                    until: Rc::default(),
                    fits_window: false,
                    mounted: Arc::downgrade(&mounted),
                };
                (mounted, swap)
            }
        };
        swap.state.clone_from(&state);
        swap.size = size;
        let room = args.number("room").map(|room| room as f32);
        swap.fits_window = room.is_some();
        let height = swap.height.clone();
        let resizing = swap.resizing.clone();
        let fade = swap.fade.clone();
        let content = rune::col()
            .key(format!("swap-{state}"))
            .w_full()
            .transition(Transition::none())
            .live_opacity(swap.fade.smooth(SWAP_SPRING))
            .children(children.into_iter().map(El::instant_changes))
            .on_layout_tx(move |_: &mut Window, [_, _, _, h], tx| {
                if resizing.replace(always && resizing.get()) {
                    height.set(h);
                } else if height.get() != h {
                    height.snap(h);
                }
                fade.set(1.);
                tx.live_only();
            });
        let content = match room {
            Some(room) => content.max_h((motion.height.get() - room).max(SWAP_MIN_HEIGHT)),
            None => content,
        };
        let frame = rune::col()
            .w_full()
            .instant_changes()
            .data(mounted)
            .child(content);
        let frame = if from_top { frame } else { frame.justify_end() };
        let frame = if !reduced && now < swap.until.get() {
            frame
                .live_height(swap.height.smooth(SWAP_SPRING))
                .clip_rounded(0.)
        } else {
            frame
        };
        swaps.insert(id, swap);
        Ok(frame)
    })
    .props(|p| matches!(p, "id" | "state" | "size" | "room" | "fromTop"))
}

fn hide_on_hover() -> HostNode {
    HostNode::new("hideOnHover", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        Ok(child.group_opacity(1., 0.))
    })
}

fn after_frame() -> HostNode {
    HostNode::new("afterFrame", |args| {
        let on_frame = args.press_later("onFrame");
        let next = args.flag("next");
        let mut node = el().size(0., 0.);
        if let Some(cb) = on_frame {
            node = node.on_mount(move |window: &mut Window, tx: &mut rune::Tx| {
                if next {
                    window.defer_to_next_frame(cb.clone(), tx);
                } else {
                    window.defer_after_frame(cb.clone(), tx);
                }
            });
        }
        Ok(node)
    })
    .props(|p| matches!(p, "onFrame" | "next"))
}

#[derive(Clone)]
pub(crate) enum ShortcutAction {
    Fire(Press, usize),
    Copy(String),
}

impl ShortcutAction {
    /// `command` and the ids in `available` (every command with a handler on screen) reach the
    /// view's `onPress`, which is how the command palette learns what it can run.
    pub(crate) fn run(
        self,
        command: &str,
        available: Vec<String>,
        window: &mut Window,
        tx: &mut rune::Tx,
    ) {
        match self {
            Self::Fire(press, index) => press.run(
                window,
                tx,
                vec![
                    ("index", Data::Number(index as f64)),
                    ("command", Data::String(command.to_owned())),
                    (
                        "available",
                        Data::List(available.into_iter().map(Data::String).collect()),
                    ),
                ],
            ),
            Self::Copy(text) => tx.copy(text),
        }
    }
}

struct Handler {
    command: String,
    action: ShortcutAction,
}

impl Handler {
    fn parse(command: &Data, press: Option<&Press>, index: usize) -> Result<Self, String> {
        match command {
            Data::String(command) => Ok(Self {
                command: command.clone(),
                action: ShortcutAction::Fire(
                    press.ok_or("Missing shortcut handler")?.clone(),
                    index,
                ),
            }),
            Data::Map(item) => {
                let (Some(Data::String(command)), Some(Data::String(text))) =
                    (item.get("id"), item.get("copy"))
                else {
                    return Err("Invalid copy shortcut".into());
                };
                Ok(Self {
                    command: command.clone(),
                    action: ShortcutAction::Copy(text.clone()),
                })
            }
            _ => Err("Invalid shortcut command".into()),
        }
    }
}

/// A condition name a view holds true while it is on screen, or only while focus is inside
/// the element keyed `within`.
struct Condition {
    name: String,
    within: Option<String>,
}

struct Shortcut {
    handlers: Vec<Handler>,
    /// Chords a view names itself in `keys`, the form from before commands, each with its press.
    keys: Vec<(rune::Chord, Press)>,
    /// The key of the element the focus must be inside for `keys` to be heard.
    within: Option<String>,
    conditions: Vec<Condition>,
    /// The key of the region's own element, which a region inside a modal needs to be heard.
    key: Option<String>,
}

/// What a view built that says something while it is on screen, with the region that tells
/// whether it still is.
struct OnScreen<T> {
    what: T,
    region: rune::RetainedRegion,
    built: u64,
}

type Mounted<T = ()> = Rc<RefCell<Vec<OnScreen<T>>>>;
type Shortcuts = Mounted<Shortcut>;

fn mount(registry: &Mounted, region: rune::RetainedRegion) {
    mount_with(registry, region, ());
}

fn mount_with<T>(registry: &Mounted<T>, region: rune::RetainedRegion, what: T) {
    let built = rune::runtime_commit_generation();
    let mut registry = registry.borrow_mut();
    registry.retain(|entry| entry.region.is_mounted() || entry.built == built);
    registry.push(OnScreen {
        what,
        region,
        built,
    });
}

/// Which shortcut regions hear a key: every one on screen, or, while a modal is open, only a
/// keyed one that holds the focus, which is then inside the modal.
#[derive(Clone, Copy)]
pub(crate) enum Reach {
    Screen,
    Focus,
}

fn local_keys(child: El, target: String, keys: &Data, press: Option<Press>) -> Result<El, String> {
    let Data::List(keys) = keys else {
        return Err("Missing keys".into());
    };
    let press = press.ok_or("Missing shortcut handler")?;
    let keys = keys
        .iter()
        .map(|key| {
            let key = key.as_str().unwrap_or_default();
            let mut chars = key.chars();
            match (chars.next(), chars.next()) {
                (Some(letter), None) => Ok(LocalKey::Letter(letter)),
                _ => rune::Chord::parse(key)
                    .map(LocalKey::Named)
                    .map_err(|_| "Invalid shortcut".to_owned()),
            }
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(child
        .on_mount(move |_: &mut Window, tx| tx.focus(target.clone(), false))
        .chain_on_key(move |window: &mut Window, event, tx| {
            let Some(index) = keys.iter().position(|key| key.matches(event, tx)) else {
                return false;
            };
            press.run(window, tx, vec![("index", Data::Number(index as f64))]);
            true
        }))
}

/// A key a focused child takes before the focus can move. Holding a named one repeats it.
enum LocalKey {
    Letter(char),
    Named(rune::Chord),
}

impl LocalKey {
    fn matches(&self, event: &rune::KeyEvent, tx: &rune::Tx) -> bool {
        match self {
            Self::Letter(letter) => {
                matches!(&event.key, rune::Key::Text(text) if text.chars().eq([*letter]))
                    && plain(event)
                    && !tx.key_repeat()
            }
            Self::Named(chord) => chord.matches_tx(event, tx),
        }
    }
}

fn on_leave() -> HostNode {
    HostNode::new("onLeave", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let leave = args.press_later("onLeave").ok_or("Missing onLeave")?;
        Ok(child.on_unmount(move |window: &mut Window, tx| {
            leave.run(window, tx, vec![]);
        }))
    })
    .props(|p| p == "onLeave")
}

fn shortcuts(registry: Shortcuts) -> HostNode {
    HostNode::new("shortcuts", move |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let press = args.press_later("onPress");
        if let Some(target) = args.string("focus").map(str::to_owned) {
            let keys = args.data("keys").ok_or("Missing keys")?;
            return local_keys(child, target, &keys, press);
        }
        let handlers = match args.data("commands") {
            Some(Data::List(commands)) => commands
                .iter()
                .enumerate()
                .map(|(index, command)| Handler::parse(command, press.as_ref(), index))
                .collect::<Result<Vec<_>, _>>()?,
            None => Vec::new(),
            _ => return Err("Invalid commands".into()),
        };
        let conditions = match args.data("context") {
            Some(Data::Map(context)) => context
                .iter()
                .map(|(name, within)| match within {
                    Data::Bool(true) => Ok(Condition {
                        name: name.clone(),
                        within: None,
                    }),
                    Data::String(key) => Ok(Condition {
                        name: name.clone(),
                        within: Some(key.clone()),
                    }),
                    _ => Err(format!("Invalid condition {name}")),
                })
                .collect::<Result<Vec<_>, _>>()?,
            None => Vec::new(),
            _ => return Err("Invalid context".into()),
        };
        let keys = match (args.data("keys"), &press) {
            (Some(Data::List(keys)), Some(press)) => keys
                .iter()
                .map(|key| {
                    let chord = key.as_str().and_then(|key| rune::Chord::parse(key).ok());
                    Ok((chord.ok_or("Invalid shortcut")?, press.clone()))
                })
                .collect::<Result<Vec<_>, &str>>()?,
            (Some(Data::List(_)), None) => return Err("Missing shortcut handler".into()),
            (None, _) => Vec::new(),
            _ => return Err("Invalid keys".into()),
        };
        let key = args.string("key").map(str::to_owned);
        let region = rune::RetainedRegion::new();
        let host = match &key {
            Some(key) => rune::col().key(key.clone()),
            None => rune::col(),
        }
        .retained(&region, move |_: &Window, _| child.clone());
        mount_with(
            &registry,
            region,
            Shortcut {
                handlers,
                keys,
                within: args.string("within").map(str::to_owned),
                conditions,
                key,
            },
        );
        Ok(host)
    })
    .props(|p| {
        matches!(
            p,
            "commands" | "context" | "keys" | "focus" | "within" | "onPress" | "key"
        )
    })
}

/// Hands the next key pressed while its focused child is on screen to `onRecord`, spelled as a
/// rule spells it. Escape calls `onCancel`, as losing focus does, and Backspace `onClear`.
fn record_shortcut() -> HostNode {
    HostNode::new("recordShortcut", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let target = args.string("focus").ok_or("Missing focus")?.to_owned();
        let record = args.press_later("onRecord").ok_or("Missing onRecord")?;
        let cancel = args.press_later("onCancel").ok_or("Missing onCancel")?;
        let clear = args.press_later("onClear");
        let blurred = cancel.clone();
        Ok(child
            .on_mount(move |_: &mut Window, tx| tx.focus(target.clone(), false))
            .on_focus_change(move |window: &mut Window, focused, tx| {
                if !focused {
                    blurred.run(window, tx, vec![]);
                }
            })
            .chain_on_key_preview(move |window: &mut Window, event, tx| {
                if matches!(event.key, rune::Key::Modifier { .. } | rune::Key::Tab) {
                    return false;
                }
                if tx.key_repeat() {
                    return true;
                }
                match (&event.key, plain(event)) {
                    (rune::Key::Escape, true) => cancel.run(window, tx, vec![]),
                    (rune::Key::Backspace, true) => match &clear {
                        Some(clear) => clear.run(window, tx, vec![]),
                        None => cancel.run(window, tx, vec![]),
                    },
                    _ => {
                        if let Some(key) = crate::keymap::spelled(event, tx) {
                            record.run(window, tx, vec![("key", Data::String(key))]);
                        }
                    }
                }
                true
            }))
    })
    .props(|p| matches!(p, "focus" | "onRecord" | "onCancel" | "onClear"))
}

fn tooltip() -> HostNode {
    HostNode::new("tooltip", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child inside tooltip")?;
        let Some(text) = args.string("text").filter(|s| !s.is_empty()) else {
            return Ok(child);
        };
        let mut el = child.help(text);
        if let Some(side) = args.string("side") {
            match side {
                "top" => el = el.help_side(Side::Top),
                "bottom" => el = el.help_side(Side::Bottom),
                "left" => el = el.help_side(Side::Left),
                "right" => el = el.help_side(Side::Right),
                _ => {}
            }
        }
        if let Some(Data::List(items)) = args.data("keys") {
            let keys: Vec<String> = items
                .into_iter()
                .filter_map(|item| match item {
                    Data::String(s) if !s.is_empty() => Some(s),
                    _ => None,
                })
                .collect();
            if !keys.is_empty() {
                el = el.help_keys(keys);
            }
        }
        if let Some(delay_ms) = args.number("delay") {
            el = el.help_delay((delay_ms / 1000.).max(0.));
        }
        if args.flag("open") {
            el = el.help_open(true);
        }
        if let Some(anchor) = args.string("anchor").filter(|s| !s.is_empty()) {
            el = el.help_anchor(anchor);
        }
        Ok(el)
    })
    .props(|p| matches!(p, "text" | "side" | "keys" | "delay" | "open" | "anchor"))
}

fn wrap_anywhere() -> HostNode {
    HostNode::new("wrapAnywhere", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one text child")?;
        Ok(child.wrap_anywhere())
    })
}

fn copy_text() -> HostNode {
    HostNode::new("copyText", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let text = args.string("text").ok_or("Missing text")?.to_owned();
        let copied = args.press_later("onCopied");
        Ok(
            child.chain_on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                if let Some(copied) = copied.clone() {
                    tx.copy_then(text.clone(), move |window: &mut Window, result, tx| {
                        if result.is_ok() {
                            copied.run(window, tx, vec![]);
                        }
                    });
                } else {
                    tx.copy(text.clone());
                }
            }),
        )
    })
    .props(|p| matches!(p, "text" | "onCopied"))
}

/// Pressing its child clears the draft `id`, or with `undo` puts back what that took away.
fn discard_draft() -> HostNode {
    HostNode::new("discardDraft", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let id = args.string("id").ok_or("Missing draft id")?.to_owned();
        let undo = args.flag("undo");
        Ok(
            child.chain_on_press(move |window: &mut Window, _: &mut rune::Tx| {
                if undo {
                    window.undo_discard(&id);
                } else {
                    window.discard_draft(&id);
                }
            }),
        )
    })
    .props(|p| matches!(p, "id" | "undo"))
}

/// How far a dragged row goes within its list, and how many rows it passes on the way.
fn row_travel(heights: &[f32], from: usize, distance: f32) -> (f32, f32) {
    let (above, rest) = heights.split_at(from);
    let below = &rest[1..];
    let distance = distance.clamp(-above.iter().sum::<f32>(), below.iter().sum());
    let passed = |rows: &mut dyn Iterator<Item = &f32>| {
        let mut far = 0.;
        rows.take_while(|height| {
            let passes = distance.abs() > far + *height / 2.;
            far += *height;
            passes
        })
        .count() as f32
    };
    let steps = if distance < 0. {
        -passed(&mut above.iter().rev())
    } else {
        passed(&mut below.iter())
    };
    (distance, steps)
}

/// A row of a list whose `dragHandle` names its `rows`, drawn `y` from its place during a drag.
fn slide_row(motion: Rc<Motion>) -> HostNode {
    HostNode::new("slideRow", move |args| {
        let row = args.children.pop().ok_or("Expected a row")?;
        let id = args.string("row").ok_or("Missing row")?.to_owned();
        let y = args.number("y").unwrap_or_default() as f32;
        let motion = motion.clone();
        let row = row
            .offset(0., y)
            .chain_on_layout_tx(move |_: &mut Window, [_, _, _, height], tx| {
                motion.slide_heights.borrow_mut().insert(id.clone(), height);
                tx.live_only();
            });
        Ok(if args.flag("held") {
            row.raise().offset_motion(rune::Spring::NONE)
        } else {
            row
        })
    })
    .props(|p| matches!(p, "row" | "y" | "held"))
}

/// Drags its child along rows of one `pitch`, or along `rows`, each a `slideRow`, from `row`. A
/// mouse press on something `pressable` in it stays a press until it travels along the rows.
fn drag_handle(motion: Rc<Motion>) -> HostNode {
    HostNode::new("dragHandle", move |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let Some(on_move) = args.press_later("onMove") else {
            return Ok(child);
        };
        if let Some(Data::List(rows)) = args.data("rows") {
            let rows: Vec<String> = rows
                .into_iter()
                .filter_map(|row| match row {
                    Data::String(row) => Some(row),
                    _ => None,
                })
                .collect();
            let row = args.string("row").ok_or("Missing row")?;
            let from = rows
                .iter()
                .position(|each| each == row)
                .ok_or("The row is not one of the rows")?;
            let child = drag_along_rows(child, motion.clone(), rows, from, on_move);
            return Ok(if args.flag("pressable") {
                child.claims_drag_axis(false).touch_drag_axis(true)
            } else {
                child
            });
        }
        let pitch = args
            .number("pitch")
            .filter(|p| p.is_finite() && *p > 0.)
            .ok_or("Missing pitch")? as f32;
        let horizontal = args.flag("horizontal");
        let child = if horizontal {
            child.cursor(rune::Cursor::ResizeColumn)
        } else {
            child
        };
        let by_key = on_move.clone();
        let child = child.on_drag(move |window: &mut Window, drag: &mut rune::Drag, tx| {
                let fields = match drag.phase {
                    rune::Phase::Down => {
                        drag.data = 0.;
                        return tx.live_only();
                    }
                    rune::Phase::Up if drag.cancelled() => step("cancel", 0.),
                    rune::Phase::Up => step("drop", drag.data),
                    rune::Phase::Move => {
                        let distance = if horizontal { drag.dx } else { drag.dy };
                        let steps = (distance / pitch).round();
                        if steps == drag.data {
                            return tx.live_only();
                        }
                        drag.data = steps;
                        step("move", steps)
                    }
                };
                on_move.run(window, tx, fields);
            });
        Ok(step_by_key(child, horizontal, by_key))
    })
    .props(|p| matches!(p, "pitch" | "horizontal" | "onMove" | "rows" | "row" | "pressable"))
}

fn step(phase: &'static str, steps: f32) -> Vec<(&'static str, Data)> {
    vec![
        ("phase", Data::String(phase.into())),
        ("steps", Data::Number(f64::from(steps))),
    ]
}

fn step_by_key(child: El, horizontal: bool, on_move: rune_psychoscript::Press) -> El {
    child.on_key(move |window: &mut Window, event, tx| {
        let steps = match (horizontal, &event.key) {
            (false, rune::Key::Up) | (true, rune::Key::Left) if event.mods.alt => -1.,
            (false, rune::Key::Down) | (true, rune::Key::Right) if event.mods.alt => 1.,
            _ => return false,
        };
        for phase in ["move", "drop"] {
            let mut fields = step(phase, steps);
            fields.push(("keyboard", Data::Bool(true)));
            on_move.run(window, tx, fields);
        }
        true
    })
}

fn drag_along_rows(
    child: El,
    motion: Rc<Motion>,
    rows: Vec<String>,
    from: usize,
    on_move: rune_psychoscript::Press,
) -> El {
    let by_key = on_move.clone();
    let child = child.on_drag(move |window: &mut Window, drag: &mut rune::Drag, tx| {
        if drag.phase == rune::Phase::Down {
            drag.data = 0.;
            motion.dragged.replace(rows.clone());
            return tx.live_only();
        }
        if *motion.dragged.borrow() != rows {
            motion.dragged.borrow_mut().clear();
            return tx.live_only();
        }
        let fields = match drag.phase {
            rune::Phase::Up if drag.cancelled() => step("cancel", 0.),
            rune::Phase::Up => step("drop", drag.data),
            _ => {
                let heights: Vec<f32> = {
                    let known = motion.slide_heights.borrow();
                    rows.iter()
                        .map(|row| known.get(row).copied().unwrap_or_default())
                        .collect()
                };
                let (y, steps) = row_travel(&heights, from, drag.dy);
                drag.data = steps;
                let mut fields = step("move", steps);
                fields.push(("y", Data::Number(f64::from(y))));
                fields.push(("height", Data::Number(f64::from(heights[from]))));
                tx.animated();
                fields
            }
        };
        on_move.run(window, tx, fields);
    });
    step_by_key(child, false, by_key)
}

#[derive(Clone, Copy)]
struct ComposerMarkdownTheme {
    heading: rune::Color,
    strong: rune::Color,
    quote: rune::Color,
    quote_bar: rune::Color,
    code: rune::Color,
    inline_code_bg: rune::Color,
    code_block_bg: rune::Color,
    floating: rune::Color,
    border: rune::Color,
    hover: rune::Color,
    link: rune::Color,
    machine: rune::Color,
    link_underline: rune::Color,
    list_marker: rune::Color,
    marker: rune::Color,
    fence_lang: rune::Color,
    syntax: rune_kit::syntax::SyntaxTheme,
    radius: Radius,
}

impl ComposerMarkdownTheme {
    fn from_colors(colors: &Palette) -> Self {
        let get = |k: &str, fallback: rune::Color| colors.get(k).copied().unwrap_or(fallback);
        let hex = |s: &str| rune::color::hex(s).unwrap_or(rune::Color::WHITE);
        let text_strong = get("text-strong", rune::Color::WHITE);
        let text_weak = get("text-weak", text_strong.alpha(0.7));
        let text_weaker = get("text-weaker", text_strong.alpha(0.5));
        let text_interactive = get("text-interactive", hex("#A2BCFF"));
        let bg_base = get("bg-base", hex("#161616"));
        let bg_weak = get("bg-weak", hex("#080808"));
        let surface_2 = get("surface-2", hex("#2E2E2E"));
        let is_dark = (0.2126 * bg_base.r + 0.7152 * bg_base.g + 0.0722 * bg_base.b) < 0.5;
        Self {
            heading: get("markdown-heading", text_strong),
            strong: get("markdown-strong", text_strong),
            quote: get("markdown-quote", text_weak),
            quote_bar: get("border-strong", text_weaker),
            code: get("markdown-code", text_interactive),
            inline_code_bg: get("surface-press", surface_2),
            floating: get("surface-floating", bg_base),
            border: get("border-weak", text_weak.alpha(0.2)),
            hover: get("surface-hover", surface_2),
            code_block_bg: if is_dark {
                bg_weak.alpha(0.55)
            } else {
                surface_2.alpha(0.6)
            },
            link: text_interactive,
            machine: get("text-machine", text_interactive),
            link_underline: text_interactive.alpha(0.42),
            list_marker: text_interactive,
            marker: text_weaker,
            fence_lang: text_weak,
            syntax: markdown::syntax_theme_for_colors(colors),
            radius: colors.radius,
        }
    }
}

const COMPOSER_CODE_SIZE: f32 = 13.0;
const COMPOSER_H1_SIZE: f32 = 18.0;
const COMPOSER_H2_SIZE: f32 = 16.0;
const COMPOSER_H3_SIZE: f32 = 15.0;
const COMPOSER_HEADING_WEIGHT: f32 = 600.0;
const MAX_INLINE_DEPTH: usize = 4;
const QUOTE_INDENT: f32 = 14.0;

#[derive(Clone, Default)]
struct MarkdownDecorations {
    block: Option<CodeBlock>,
    spans: Vec<rune::Span>,
    line_fills: Vec<rune::LineFill>,
    line_layouts: Vec<rune::LineLayout>,
    strikes: Vec<(usize, usize, Option<rune::Color>)>,
    drawn_as: Vec<DrawnAs>,
}

/// Syntax the composer draws as something else, or not at all, until the caret is `within` it.
#[derive(Clone)]
struct DrawnAs {
    syntax: std::ops::Range<usize>,
    shown: &'static str,
    within: Option<std::ops::Range<usize>>,
}

impl MarkdownDecorations {
    fn hide(&mut self, syntax: std::ops::Range<usize>, within: std::ops::Range<usize>) {
        self.drawn_as.push(DrawnAs {
            syntax,
            shown: "",
            within: Some(within),
        });
    }

    fn replacements(
        &self,
        anchor: usize,
        focus: usize,
    ) -> impl Iterator<Item = (std::ops::Range<usize>, &'static str)> {
        let (from, to) = (anchor.min(focus), anchor.max(focus));
        self.drawn_as
            .iter()
            .filter(move |each| {
                each.within
                    .as_ref()
                    .is_none_or(|within| to < within.start || from > within.end)
            })
            .map(|each| (each.syntax.clone(), each.shown))
    }
}

#[derive(Default)]
struct MarkdownCache {
    text: String,
    decorations: MarkdownDecorations,
    #[cfg(test)]
    recomputes: usize,
}

impl MarkdownCache {
    fn resolve(&mut self, text: &str, theme: &ComposerMarkdownTheme) -> &MarkdownDecorations {
        if self.text != text {
            self.text.clear();
            self.text.push_str(text);
            self.decorations = parse_markdown_decorations(text, theme);
            #[cfg(test)]
            {
                self.recomputes += 1;
            }
        }
        &self.decorations
    }
}

struct FenceOpening<'a> {
    ch: u8,
    len: usize,
    marker_start: usize,
    marker_end: usize,
    lang: Option<&'a str>,
}

struct ActiveFence<'a> {
    ch: u8,
    len: usize,
    block_start: usize,
    marker_start: usize,
    marker_end: usize,
    open_line_end: usize,
    body_start: usize,
    lang: Option<&'a str>,
}

fn for_each_line(text: &str, mut f: impl FnMut(usize, usize, usize)) {
    let bytes = text.as_bytes();
    let mut start = 0;
    while start <= bytes.len() {
        let nl = bytes[start..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| start + rel);
        let (raw_end, next) = match nl {
            Some(pos) => (pos, pos + 1),
            None => (bytes.len(), bytes.len() + 1),
        };
        let end = if raw_end > start && bytes[raw_end - 1] == b'\r' {
            raw_end - 1
        } else {
            raw_end
        };
        f(start, end, next.min(bytes.len()));
        if nl.is_none() {
            break;
        }
        start = next;
    }
}

fn parse_opening_fence(line: &str) -> Option<FenceOpening<'_>> {
    let bytes = line.as_bytes();
    let indent = bytes.iter().take_while(|&&b| b == b' ').count();
    if indent > 3 {
        return None;
    }
    let &ch = bytes.get(indent)?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let len = bytes[indent..].iter().take_while(|&&b| b == ch).count();
    if len < 3 {
        return None;
    }
    let marker_end = indent + len;
    let info = &line[marker_end..];
    if ch == b'`' && info.as_bytes().contains(&b'`') {
        return None;
    }
    let trimmed = info.trim_start_matches([' ', '\t']);
    let lang = trimmed
        .split(|c: char| c.is_ascii_whitespace())
        .next()
        .filter(|word| !word.is_empty());
    Some(FenceOpening {
        ch,
        len,
        marker_start: indent,
        marker_end,
        lang,
    })
}

fn is_closing_fence(line: &str, ch: u8, min_len: usize) -> bool {
    let bytes = line.as_bytes();
    let indent = bytes.iter().take_while(|&&b| b == b' ').count();
    if indent > 3 || bytes.get(indent) != Some(&ch) {
        return false;
    }
    let len = bytes[indent..].iter().take_while(|&&b| b == ch).count();
    if len < min_len {
        return false;
    }
    bytes[indent + len..]
        .iter()
        .all(|&b| b == b' ' || b == b'\t')
}

pub(crate) fn cursor_in_unclosed_fence(text: &str, cursor: usize) -> bool {
    let mut open: Option<(u8, usize, usize)> = None;
    for_each_line(text, |start, end, _| {
        let line = &text[start..end];
        if let Some((ch, len, _)) = open {
            if is_closing_fence(line, ch, len) {
                open = None;
            }
        } else if let Some(fence) = parse_opening_fence(line) {
            open = Some((fence.ch, fence.len, start + fence.marker_end));
        }
    });
    open.is_some_and(|(_, _, marker_end)| cursor >= marker_end)
}

fn emit_code_fence(
    text: &str,
    fence: &ActiveFence<'_>,
    code_end: usize,
    block_end: usize,
    closing_line: Option<(usize, usize)>,
    theme: &ComposerMarkdownTheme,
    out: &mut MarkdownDecorations,
) {
    if fence.open_line_end == block_end {
        return;
    }
    if fence.block_start == 0
        && block_end == text.len()
        && closing_line.is_some()
        && text.starts_with("```")
        && fence.len == 3
        && code_end > fence.body_start
        && text[fence.marker_end..fence.open_line_end] == *fence.lang.unwrap_or("")
    {
        out.block = Some(CodeBlock {
            body: fence.body_start..code_end - 1,
            language: fence.lang.unwrap_or("plain").to_owned(),
        });
    }
    if fence.block_start < block_end {
        out.line_fills.push(
            rune::LineFill::new(fence.block_start, block_end)
                .bg(theme.code_block_bg)
                .radius(theme.radius.lg),
        );
        out.spans.push(
            rune::Span::new(fence.block_start, block_end)
                .mono()
                .size(COMPOSER_CODE_SIZE),
        );
    }
    if fence.marker_start < fence.marker_end {
        out.spans
            .push(rune::Span::new(fence.marker_start, fence.marker_end).color(theme.marker));
    }
    if fence.marker_end < fence.open_line_end {
        out.spans
            .push(rune::Span::new(fence.marker_end, fence.open_line_end).color(theme.fence_lang));
    }
    if let Some(lang) = fence.lang
        && fence.body_start < code_end
        && rune_kit::syntax::known(lang)
    {
        let body = &text[fence.body_start..code_end];
        let highlights = rune_kit::syntax::Highlighter::builtin().highlight(Some(lang), body);
        out.spans
            .extend(theme.syntax.spans(&highlights, fence.body_start));
    }
    if let Some((close_start, close_end)) = closing_line
        && close_start < close_end
    {
        out.spans
            .push(rune::Span::new(close_start, close_end).color(theme.marker));
    }
}

fn parse_markdown_decorations(text: &str, theme: &ComposerMarkdownTheme) -> MarkdownDecorations {
    let mut out = MarkdownDecorations::default();
    if text.is_empty() {
        return out;
    }
    let mut open_fence: Option<ActiveFence<'_>> = None;
    for_each_line(text, |line_start, line_end, next_start| {
        out.line_layouts.push(rune::LineLayout::default());
        let line = &text[line_start..line_end];
        if let Some(fence) = open_fence.as_ref() {
            if is_closing_fence(line, fence.ch, fence.len) {
                emit_code_fence(
                    text,
                    fence,
                    line_start,
                    line_end,
                    Some((line_start, line_end)),
                    theme,
                    &mut out,
                );
                open_fence = None;
            }
            return;
        }
        if let Some(opening) = parse_opening_fence(line) {
            open_fence = Some(ActiveFence {
                ch: opening.ch,
                len: opening.len,
                block_start: line_start,
                marker_start: line_start + opening.marker_start,
                marker_end: line_start + opening.marker_end,
                open_line_end: line_end,
                body_start: next_start,
                lang: opening.lang,
            });
            return;
        }
        if line_start == line_end {
            return;
        }
        parse_block_line(text, line_start, line_end, theme, &mut out);
    });
    if let Some(fence) = open_fence.as_ref() {
        emit_code_fence(text, fence, text.len(), text.len(), None, theme, &mut out);
    }
    out
}

fn parse_block_line(
    text: &str,
    line_start: usize,
    line_end: usize,
    theme: &ComposerMarkdownTheme,
    out: &mut MarkdownDecorations,
) {
    let bytes = &text.as_bytes()[line_start..line_end];
    let indent = bytes.iter().take_while(|&&b| b == b' ').count();

    if indent <= 3 && bytes.get(indent) == Some(&b'#') {
        let level = bytes[indent..].iter().take_while(|&&b| b == b'#').count();
        if (1..=6).contains(&level) && matches!(bytes.get(indent + level), Some(b' ' | b'\t')) {
            let size = match level {
                1 => COMPOSER_H1_SIZE,
                2 => COMPOSER_H2_SIZE,
                3 => COMPOSER_H3_SIZE,
                _ => 14.0,
            };
            let marker_start = line_start + indent;
            let marker_end = marker_start + level;
            let content_start = marker_end + 1;
            out.spans.push(
                rune::Span::new(line_start, line_end)
                    .size(size)
                    .weight(COMPOSER_HEADING_WEIGHT)
                    .color(theme.heading),
            );
            out.spans
                .push(rune::Span::new(marker_start, marker_end).color(theme.marker));
            if content_start < line_end {
                out.hide(line_start..content_start, line_start..line_end);
                let code_size = (size - 1.0).max(COMPOSER_CODE_SIZE);
                parse_inline(text, content_start, line_end, theme, out, code_size, 0);
            }
            return;
        }
    }

    if let Some((marker, content)) = parse_quote_marker(bytes) {
        let content_start = line_start + content;
        out.spans
            .push(rune::Span::new(line_start + indent, line_start + marker).color(theme.marker));
        out.line_fills.push(
            rune::LineFill::new(line_start, line_end)
                .left_bar(2.5, theme.quote_bar),
        );
        if let Some(layout) = out.line_layouts.last_mut() {
            layout.first_line_x = QUOTE_INDENT;
            layout.wrap_x = QUOTE_INDENT;
        }
        out.drawn_as.push(DrawnAs {
            syntax: line_start..content_start,
            shown: "",
            within: None,
        });
        if content_start < line_end {
            out.spans
                .push(rune::Span::new(content_start, line_end).color(theme.quote));
            parse_inline(
                text,
                content_start,
                line_end,
                theme,
                out,
                COMPOSER_CODE_SIZE,
                0,
            );
        }
        return;
    }

    let ws = bytes
        .iter()
        .take_while(|&&b| b == b' ' || b == b'\t')
        .count();
    if let Some((marker_len, content_rel)) = parse_list_marker(&bytes[ws..]) {
        let marker_start = line_start + ws;
        let marker_end = marker_start + marker_len;
        let content_start = line_start + ws + content_rel;
        out.spans.push(
            rune::Span::new(marker_start, marker_end)
                .color(theme.list_marker)
                .weight(600.0),
        );
        if marker_len == 1 {
            let task = parse_task(&text[content_start..line_end]);
            out.drawn_as.push(DrawnAs {
                syntax: marker_start..task.map_or(marker_end, |_| content_start + 3),
                shown: match task {
                    Some(true) => "☑",
                    Some(false) => "☐",
                    None => "•",
                },
                within: None,
            });
        }
        if content_start < line_end {
            parse_inline(
                text,
                content_start,
                line_end,
                theme,
                out,
                COMPOSER_CODE_SIZE,
                0,
            );
        }
        return;
    }

    parse_inline(
        text,
        line_start,
        line_end,
        theme,
        out,
        COMPOSER_CODE_SIZE,
        0,
    );
}

/// Where the last `>` of a quoted line ends and where its text starts.
fn parse_quote_marker(line: &[u8]) -> Option<(usize, usize)> {
    let indent = line.iter().take_while(|&&b| b == b' ').count();
    if indent > 3 || line.get(indent) != Some(&b'>') {
        return None;
    }
    let (mut marker, mut content) = (indent, indent);
    while line.get(content) == Some(&b'>') {
        marker = content + 1;
        content = marker + usize::from(matches!(line.get(marker), Some(b' ' | b'\t')));
    }
    Some((marker, content))
}

/// Whether the task an item starts with is done, when it starts with one.
fn parse_task(item: &str) -> Option<bool> {
    ["[ ] ", "[x] ", "[X] "]
        .iter()
        .position(|task| item.starts_with(task))
        .map(|at| at > 0)
}

fn parse_list_marker(bytes: &[u8]) -> Option<(usize, usize)> {
    match bytes.first().copied()? {
        b'-' | b'*' | b'+' if matches!(bytes.get(1), Some(b' ' | b'\t')) => Some((1, 2)),
        b'0'..=b'9' => {
            let digits = bytes.iter().take_while(|b| b.is_ascii_digit()).count();
            if (1..=9).contains(&digits)
                && matches!(bytes.get(digits), Some(b'.' | b')'))
                && matches!(bytes.get(digits + 1), Some(b' ' | b'\t'))
            {
                Some((digits + 1, digits + 2))
            } else {
                None
            }
        }
        _ => None,
    }
}

#[derive(Default)]
struct InlineExhausted {
    backtick: bool,
    bracket: bool,
    star: [bool; 3],
    under: [bool; 3],
}

fn find_closing_backticks(bytes: &[u8], from: usize, end: usize, ticks: usize) -> Option<usize> {
    let mut j = from;
    while j < end {
        if bytes[j] == b'`' {
            let run = bytes[j..end].iter().take_while(|&&b| b == b'`').count();
            if run == ticks {
                return Some(j);
            }
            j += run;
        } else {
            j += 1;
        }
    }
    None
}

fn find_inline_link(bytes: &[u8], start: usize, end: usize) -> Option<(usize, usize)> {
    let mut j = start + 1;
    let mut bracket_depth = 0usize;
    let mut rb = None;
    while j < end {
        match bytes[j] {
            b'\\' if j + 1 < end => j += 2,
            b'`' => {
                let ticks = bytes[j..end].iter().take_while(|&&b| b == b'`').count();
                if let Some(close) = find_closing_backticks(bytes, j + ticks, end, ticks) {
                    j = close + ticks;
                } else {
                    j += ticks;
                }
            }
            b'[' => {
                bracket_depth += 1;
                j += 1;
            }
            b']' => {
                if bracket_depth == 0 {
                    rb = Some(j);
                    break;
                }
                bracket_depth -= 1;
                j += 1;
            }
            _ => j += 1,
        }
    }
    let rb = rb?;
    if rb <= start + 1 || bytes.get(rb + 1) != Some(&b'(') {
        return None;
    }
    let mut k = rb + 2;
    let mut paren_depth = 0usize;
    while k < end {
        match bytes[k] {
            b'\\' if k + 1 < end => k += 2,
            b'(' => {
                paren_depth += 1;
                k += 1;
            }
            b')' => {
                if paren_depth == 0 {
                    return Some((rb, k));
                }
                paren_depth -= 1;
                k += 1;
            }
            b' ' | b'\t' if paren_depth == 0 => return None,
            _ => k += 1,
        }
    }
    None
}

fn find_closing_emphasis(
    text: &str,
    from: usize,
    end: usize,
    ch: u8,
    delim_len: usize,
) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut j = from;
    while j < end {
        match bytes[j] {
            b'\\' if j + 1 < end => j += 2,
            b'`' => {
                let ticks = bytes[j..end].iter().take_while(|&&b| b == b'`').count();
                if let Some(close) = find_closing_backticks(bytes, j + ticks, end, ticks) {
                    j = close + ticks;
                } else {
                    j += ticks;
                }
            }
            b if b == ch => {
                let run = bytes[j..end].iter().take_while(|&&c| c == ch).count();
                let compatible = match delim_len {
                    1 => run == 1 || run == 3,
                    2 => run == 2 || run == 3,
                    3 => run == 3,
                    _ => false,
                };
                if compatible {
                    let close = j + run - delim_len;
                    let after = close + delim_len;
                    let prev_ok = close > from && !matches!(bytes[close - 1], b' ' | b'\t');
                    let boundary_ok = ch != b'_'
                        || text[after..end]
                            .chars()
                            .next()
                            .is_none_or(|c| !c.is_alphanumeric());
                    if prev_ok && boundary_ok {
                        return Some(close);
                    }
                }
                j += run;
            }
            _ => j += 1,
        }
    }
    None
}

fn parse_inline(
    text: &str,
    start: usize,
    end: usize,
    theme: &ComposerMarkdownTheme,
    out: &mut MarkdownDecorations,
    code_size: f32,
    depth: usize,
) {
    if start >= end || depth >= MAX_INLINE_DEPTH {
        return;
    }
    let bytes = text.as_bytes();
    let mut exhausted = InlineExhausted::default();
    let mut i = start;
    while i < end {
        match bytes[i] {
            b'\\' if i + 1 < end && bytes[i + 1].is_ascii_punctuation() => {
                i += 2;
            }
            b'`' if !exhausted.backtick => {
                let ticks = bytes[i..end].iter().take_while(|&&b| b == b'`').count();
                if let Some(close) = find_closing_backticks(bytes, i + ticks, end, ticks) {
                    let close_end = close + ticks;
                    out.hide(i..i + ticks, i..close_end);
                    out.hide(close..close_end, i..close_end);
                    out.spans.push(
                        rune::Span::new(i, i + ticks)
                            .mono()
                            .size(code_size)
                            .color(theme.marker)
                            .bg(theme.inline_code_bg, 2.0),
                    );
                    if i + ticks < close {
                        out.spans.push(
                            rune::Span::new(i + ticks, close)
                                .mono()
                                .size(code_size)
                                .color(theme.code)
                                .bg(theme.inline_code_bg, 2.0),
                        );
                    }
                    out.spans.push(
                        rune::Span::new(close, close_end)
                            .mono()
                            .size(code_size)
                            .color(theme.marker)
                            .bg(theme.inline_code_bg, 2.0),
                    );
                    i = close_end;
                } else {
                    if ticks == 1 {
                        exhausted.backtick = true;
                    }
                    i += ticks;
                }
            }
            b'[' if !exhausted.bracket => {
                if let Some((rb, rp)) = find_inline_link(bytes, i, end) {
                    out.hide(i..i + 1, i..rp + 1);
                    out.hide(rb..rp + 1, i..rp + 1);
                    out.spans
                        .push(rune::Span::new(i, i + 1).color(theme.marker));
                    out.spans.push(
                        rune::Span::new(i + 1, rb)
                            .color(theme.link)
                            .underline(theme.link_underline),
                    );
                    parse_inline(text, i + 1, rb, theme, out, code_size, depth + 1);
                    out.spans
                        .push(rune::Span::new(rb, rp + 1).color(theme.marker));
                    i = rp + 1;
                } else {
                    if !bytes[i + 1..end].contains(&b']') {
                        exhausted.bracket = true;
                    }
                    i += 1;
                }
            }
            b'~' if bytes[i..end].starts_with(b"~~") => {
                let close = text[i + 2..end].find("~~").map(|at| i + 2 + at);
                if let Some(close) = close.filter(|close| !text[i + 2..*close].trim().is_empty()) {
                    let whole = i..close + 2;
                    out.hide(i..i + 2, whole.clone());
                    out.hide(close..close + 2, whole.clone());
                    out.spans
                        .push(rune::Span::new(i, i + 2).color(theme.marker));
                    out.spans
                        .push(rune::Span::new(close, close + 2).color(theme.marker));
                    out.strikes.push((i + 2, close, None));
                    parse_inline(text, i + 2, close, theme, out, code_size, depth + 1);
                    i = whole.end;
                } else {
                    i += 2;
                }
            }
            ch @ (b'*' | b'_') => {
                let run = bytes[i..end].iter().take_while(|&&b| b == ch).count();
                let max_d = run.min(3);
                let prev_ok = ch != b'_'
                    || text[start..i]
                        .chars()
                        .next_back()
                        .is_none_or(|c| !c.is_alphanumeric());
                let mut matched = false;
                if prev_ok {
                    for d in (1..=max_d).rev() {
                        let ex = if ch == b'*' {
                            &mut exhausted.star[d - 1]
                        } else {
                            &mut exhausted.under[d - 1]
                        };
                        if *ex {
                            continue;
                        }
                        if i + d >= end || matches!(bytes[i + d], b' ' | b'\t') {
                            continue;
                        }
                        if let Some(close) = find_closing_emphasis(text, i + d, end, ch, d) {
                            out.hide(i..i + d, i..close + d);
                            out.hide(close..close + d, i..close + d);
                            out.spans
                                .push(rune::Span::new(i, i + d).color(theme.marker));
                            let body = match d {
                                3 => rune::Span::new(i + d, close)
                                    .bold()
                                    .italic()
                                    .color(theme.strong),
                                2 => rune::Span::new(i + d, close).bold().color(theme.strong),
                                _ => rune::Span::new(i + d, close).italic(),
                            };
                            out.spans.push(body);
                            parse_inline(text, i + d, close, theme, out, code_size, depth + 1);
                            out.spans
                                .push(rune::Span::new(close, close + d).color(theme.marker));
                            i = close + d;
                            matched = true;
                            break;
                        } else {
                            *ex = true;
                        }
                    }
                }
                if !matched {
                    i += run;
                }
            }
            _ => {
                i += 1;
            }
        }
    }
}

#[derive(Default)]
struct TextField {
    region: rune::RetainedRegion,
    action: rune::RetainedRegion,
    filled: Rc<Cell<bool>>,
    markdown_cache: Rc<RefCell<MarkdownCache>>,
    language_menu: Rc<Cell<bool>>,
    follow: Option<String>,
    on_submit: Option<Press>,
    on_change: Option<Press>,
    quiet: bool,
    on_blank: Option<Press>,
    on_escape: Option<Press>,
    on_history: Option<Press>,
    on_backspace: Option<Press>,
    on_paste_files: Option<Press>,
    on_citation: Option<Press>,
    on_follow: Option<Press>,
    on_trigger: Option<Press>,
    trigger: Option<reference::Trigger>,
    on_choose: Option<Press>,
    keep_text: bool,
    backspace_boundary: bool,
    focus_request: Option<f64>,
    on_notes: Option<Press>,
    on_paste_secret: Option<Press>,
    /// The page notes and secrets in the text, as the view last heard.
    notes: Rc<RefCell<Vec<(usize, String)>>>,
    /// The last of each that was done, since the view can be drawn again before it is.
    referred: Rc<Cell<Option<f64>>>,
    cited: Rc<Cell<Option<f64>>>,
    recalled: Rc<Cell<Option<f64>>>,
    submitted: Rc<Cell<Option<f64>>>,
    focus_id: Option<String>,
    value_version: Option<f64>,
    transient: bool,
    built: u64,
}

type TextFields = Rc<RefCell<HashMap<String, TextField>>>;
type Released = Rc<RefCell<Vec<(String, bool)>>>;

fn submit(fields: &TextFields, id: &str, primary: bool, window: &mut Window, tx: &mut rune::Tx) {
    let Some(edit) = window
        .text_fields
        .get_mut(id)
        .filter(|edit| !edit.text.trim().is_empty())
    else {
        let blank = fields.borrow().get(id).and_then(|f| f.on_blank.clone());
        return match blank {
            Some(blank) => blank.run(window, tx, vec![("primary", Data::Bool(primary))]),
            None => tx.live_only(),
        };
    };
    let (on_submit, keep_text, follow) = {
        let registry = fields.borrow();
        let Some(field) = registry.get(id) else {
            return tx.live_only();
        };
        (
            field.on_submit.clone(),
            field.keep_text,
            field.follow.clone(),
        )
    };
    let Some(on_submit) = on_submit else {
        return tx.live_only();
    };
    if let Some(viewport) = follow {
        tx.scroll_to_bottom_instant(viewport);
    }
    let text = citation::message(edit).into_owned();
    let caret = citation::caret(edit);
    if !keep_text {
        edit.clear();
        if let Some(field) = fields.borrow_mut().get_mut(id) {
            field.trigger = None;
        }
    }
    on_submit.run(
        window,
        tx,
        vec![
            ("text", Data::String(text)),
            ("primary", Data::Bool(primary)),
            ("caret", Data::Number(caret as f64)),
        ],
    );
}

/// Tells the view which word at the caret now names something, or that none does any more.
/// Whether an arrow in `edit` steps past its text rather than moving the caret in it: up from its
/// start, down from its end once something was `recalled`, and either one while that is untouched.
fn leaves_text(edit: &rune::TextEdit, up: bool, recalled: Option<&str>) -> bool {
    if edit.anchor != edit.focus || edit.preedit().is_some() {
        return false;
    }
    let at_end = edit.focus == edit.text.len();
    if up {
        edit.focus == 0 || at_end && recalled.is_some_and(|text| citation::message(edit) == text)
    } else {
        at_end && recalled.is_some()
    }
}

fn follow_trigger(fields: &TextFields, id: &str, window: &mut Window, tx: &mut rune::Tx) {
    let now = window.text_fields.get(id).and_then(reference::trigger);
    tell_trigger(fields, id, now, window, tx);
}

fn tell_trigger(
    fields: &TextFields,
    id: &str,
    now: Option<reference::Trigger>,
    window: &mut Window,
    tx: &mut rune::Tx,
) {
    let handler = {
        let mut fields = fields.borrow_mut();
        let Some(field) = fields.get_mut(id) else {
            return;
        };
        let Some(handler) = field.on_trigger.clone() else {
            return;
        };
        if field.trigger == now {
            return;
        }
        field.trigger.clone_from(&now);
        tx.invalidate_region(field.region.token());
        handler
    };
    let told = now.map_or_else(Vec::new, |trigger| {
        vec![
            ("sign", Data::String(trigger.sign.to_string())),
            ("query", Data::String(trigger.query)),
            ("start", Data::Number(trigger.range.start as f64)),
        ]
    });
    handler.run(window, tx, told);
}

fn changed(fields: &TextFields, id: &str, window: &mut Window, tx: &mut rune::Tx) {
    let focus = fields.borrow().get(id).and_then(|f| f.focus_id.clone());
    let mut toaster = window.shell.motion.toaster.borrow_mut();
    toaster.wrote(focus.as_deref().unwrap_or(id));
    drop(toaster);
    window.draft_changed(id);
    follow_trigger(fields, id, window, tx);
    let (on_change, quiet) = {
        let fields = fields.borrow();
        let Some(field) = fields.get(id) else {
            return;
        };
        if field.action.is_mounted() {
            let filled = has_text(window, id);
            if field.filled.replace(filled) != filled {
                tx.invalidate_region(field.action.token());
            }
        }
        let Some(handler) = field.on_change.clone() else {
            return tx.retained_only(field.region.token());
        };
        (handler, field.quiet.then(|| field.region.token()))
    };
    let text = window
        .text_fields
        .get(id)
        .map(|edit| citation::message(edit).into_owned())
        .unwrap_or_default();
    let Some(region) = quiet else {
        return on_change.run(window, tx, vec![("text", Data::String(text))]);
    };
    for view in window.views() {
        view.structure();
    }
    on_change.run(window, tx, vec![("text", Data::String(text))]);
    for view in window.views() {
        view.keep_structure();
    }
    window.dispatch();
    tx.retained_only(region);
}

fn tell_notes(
    fields: &TextFields,
    id: &str,
    known: &RefCell<Vec<(usize, String)>>,
    notes: Vec<(usize, String)>,
    window: &mut Window,
    tx: &mut rune::Tx,
) {
    let handler = fields.borrow().get(id).and_then(|f| f.on_notes.clone());
    let Some(handler) = handler else {
        return;
    };
    let listed = notes
        .iter()
        .map(|(at, link)| Data::from_json(&serde_json::json!({"at": at, "link": link})));
    let listed = Data::List(listed.collect());
    known.replace(notes);
    handler.run(window, tx, vec![("notes", listed)]);
}

#[derive(Clone)]
struct CodeBlock {
    body: std::ops::Range<usize>,
    language: String,
}

fn edit_code_block(
    edit: &mut rune::TextEdit,
    key: &rune::KeyEvent,
    block: Option<&CodeBlock>,
) -> bool {
    if edit.is_composing() {
        return false;
    }
    if key.key == rune::Key::Backspace
        && plain(key)
        && edit.anchor == edit.focus
        && let Some(block) = block
        && edit.focus == block.body.start
    {
        let Some(body) = edit.text.get(block.body.clone()).map(str::to_owned) else {
            return false;
        };
        edit.set_selection(0, edit.text.len());
        edit.insert(&body);
        edit.set_caret(0);
        return true;
    }
    if key.key == rune::Key::Tab {
        return block.is_none()
            && (plain(key) || plain_shift(key))
            && !cursor_in_unclosed_fence(&edit.text, edit.focus)
            && nest_items(edit, key.mods.shift);
    }
    if key.key != rune::Key::Enter {
        return false;
    }
    if plain(key) {
        let inside = block.map_or_else(
            || cursor_in_unclosed_fence(&edit.text, edit.focus),
            |b| (b.body.start..=b.body.end).contains(&edit.focus),
        );
        if inside {
            edit.insert("\n");
        }
        return inside;
    }
    if !plain_shift(key) || edit.anchor != edit.focus {
        return false;
    }
    if block.is_none() && !cursor_in_unclosed_fence(&edit.text, edit.focus) && continue_block(edit)
    {
        return true;
    }
    if edit.focus != edit.text.len() {
        return false;
    }
    let line = edit.text.rsplit('\n').next().unwrap_or_default();
    let Some(opening) = parse_opening_fence(line) else {
        return false;
    };
    if opening.ch != b'`'
        || opening.len != 3
        || cursor_in_unclosed_fence(&edit.text[..edit.focus - line.len()], edit.focus)
    {
        return false;
    }
    let caret = edit.focus + 1;
    edit.insert("\n\n```");
    edit.set_caret(caret);
    true
}

/// Starts the next item of the list or line of the quote the caret is in, or ends it on an empty one.
fn continue_block(edit: &mut rune::TextEdit) -> bool {
    let caret = edit.focus;
    let start = edit.text[..caret].rfind('\n').map_or(0, |at| at + 1);
    let end = edit.text[caret..]
        .find('\n')
        .map_or(edit.text.len(), |at| caret + at);
    let line = &edit.text[start..end];
    let (content, next) = if let Some((_, content)) = parse_quote_marker(line.as_bytes()) {
        (content, format!("{} ", line[..content].trim_end()))
    } else {
        let Some(item) = ListItem::on(line) else {
            return false;
        };
        let task = parse_task(&line[item.content..]).is_some();
        (
            item.content + if task { 4 } else { 0 },
            format!(
                "{}{} {}",
                &line[..item.indent],
                item.next().marker(),
                if task { "[ ] " } else { "" }
            ),
        )
    };
    if caret < start + content {
        return false;
    }
    if line[content..].trim().is_empty() {
        let inner = ListItem::on(line).is_some_and(|item| {
            items_above(&edit.text[..start]).any(|above| above.indent < item.indent)
        });
        if inner {
            return nest_items(edit, true);
        }
        edit.set_selection(start, end);
        edit.insert("");
    } else {
        edit.insert(&format!("\n{next}"));
    }
    true
}

#[derive(Clone, Copy)]
struct ListItem {
    indent: usize,
    number: Option<u32>,
    /// The bullet, or the `.` or `)` after a number.
    sign: char,
    content: usize,
}

impl ListItem {
    fn on(line: &str) -> Option<Self> {
        let indent = indent_of(line);
        let (marker, content) = parse_list_marker(&line.as_bytes()[indent..])?;
        let sign = indent + marker - 1;
        Some(Self {
            indent,
            number: line[indent..sign].parse().ok(),
            sign: line[sign..].chars().next()?,
            content: indent + content,
        })
    }

    fn next(self) -> Self {
        let number = self.number.map(|number| number + 1);
        Self { number, ..self }
    }

    fn marker(self) -> String {
        let number = self.number.map_or(String::new(), |n| n.to_string());
        format!("{number}{}", self.sign)
    }
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches([' ', '\t']).len()
}

/// The items of the list `text` ends in, last first.
fn items_above(text: &str) -> impl Iterator<Item = ListItem> {
    text.lines()
        .rev()
        .map(|line| (ListItem::on(line), line))
        .take_while(|(item, line)| item.is_some() || indent_of(line) > 0 || line.is_empty())
        .filter_map(|(item, _)| item)
}

/// Moves the selected items and what is inside them under the item above, or `out` to their
/// parent's level. They take the markers of the list they join.
fn nest_items(edit: &mut rune::TextEdit, out: bool) -> bool {
    let (from, to) = (edit.anchor.min(edit.focus), edit.anchor.max(edit.focus));
    let text = citation::without_labels(edit);
    let to = to - usize::from(to > from && text[..to].ends_with('\n'));
    let start = text[..from].rfind('\n').map_or(0, |at| at + 1);
    let Some(item) = text[start..].lines().next().and_then(ListItem::on) else {
        return false;
    };
    let above = || items_above(&text[..start]);
    let indent = if out {
        above()
            .find(|above| above.indent < item.indent)
            .map_or(0, |parent| parent.indent)
    } else {
        above()
            .find(|above| above.indent <= item.indent)
            .filter(|above| item.indent < above.content)
            .map_or(item.indent, |parent| parent.content)
    };
    if indent == item.indent {
        return true;
    }
    let mut joined = above()
        .find(|above| above.indent <= indent)
        .filter(|sibling| sibling.indent == indent)
        .map_or(
            ListItem {
                number: item.number.map(|_| 1),
                ..item
            },
            ListItem::next,
        );

    let shift = indent as isize - item.indent as isize;
    let mut inside = shift;
    let mut edits = Vec::new();
    let mut at = start;
    for line in text[start..].split('\n') {
        let old = indent_of(line);
        let deeper = old > item.indent;
        if at > to && !deeper {
            break;
        }
        let new = " ".repeat(old.saturating_add_signed(if deeper { inside } else { shift }));
        match ListItem::on(line).filter(|_| old == item.indent) {
            Some(each) => {
                let marked = new + &joined.marker();
                let end = each.content - 1;
                inside = marked.len() as isize - end as isize;
                edits.push((at..at + end, marked));
                joined = joined.next();
            }
            None if line.len() > old => edits.push((at..at + old, new)),
            None => {}
        }
        at += line.len() + 1;
    }

    edit.undo_group(|edit| {
        let (mut anchor, mut focus) = (edit.anchor, edit.focus);
        for (range, prefix) in edits.into_iter().rev() {
            for caret in [&mut anchor, &mut focus] {
                if *caret >= range.end {
                    *caret = *caret - range.len() + prefix.len();
                } else if *caret >= range.start {
                    *caret = range.start + prefix.len().saturating_sub(range.end - *caret);
                }
            }
            edit.set_selection(range.start, range.end);
            edit.insert(&prefix);
        }
        edit.set_selection(anchor, focus);
    });
    true
}

const CODE_LANGUAGES: &[(&str, &str)] = &[
    ("plain", "Plain text"),
    ("bash", "Bash"),
    ("css", "CSS"),
    ("diff", "Diff"),
    ("go", "Go"),
    ("html", "HTML"),
    ("javascript", "JavaScript"),
    ("json", "JSON"),
    ("python", "Python"),
    ("rust", "Rust"),
    ("sql", "SQL"),
    ("swift", "Swift"),
    ("typescript", "TypeScript"),
    ("tsx", "TSX"),
    ("yaml", "YAML"),
];

fn code_editor(
    input: El,
    block: &CodeBlock,
    id: &str,
    theme: ComposerMarkdownTheme,
    fields: TextFields,
    menu: Rc<Cell<bool>>,
) -> El {
    use rune_kit::headless::{Select, SelectOption};
    let lang = block.language.as_str();
    let label = CODE_LANGUAGES
        .iter()
        .find(|(value, _)| *value == lang)
        .map_or(lang, |(_, name)| *name);
    let trigger = rune::row()
        .center_y()
        .gap(4.)
        .px(4.)
        .h(22.)
        .radius(theme.radius.lg)
        .hover_fill(theme.hover)
        .child(icons::render("file", 12., theme.fence_lang).unwrap())
        .child(
            rune::text(label)
                .font(rune::TextStyle::new(12., 400.).lh(16.))
                .color(theme.fence_lang),
        )
        .child(icons::render("down", 10., theme.fence_lang).unwrap());
    let menu_pad = 4.;
    let mut layer = Vec::new();
    let target = id.to_owned();
    let toggle = menu.clone();
    let close = menu.clone();
    let picker = Select::new(format!("{id}-language"))
        .label("Code language")
        .options(
            CODE_LANGUAGES
                .iter()
                .map(|(value, label)| SelectOption::new(*value, *label)),
        )
        .current(Some(lang))
        .step_closed(false)
        .trigger(trigger)
        .surface(
            rune::col()
                .w(176.)
                .max_h(220.)
                .radius(theme.radius.panel)
                .fill(theme.floating)
                .border(1., theme.border),
        )
        .rows_container(rune::col().w_full().gap(4.).padding(menu_pad))
        .wrap_rows(rune_kit::popover::fit_scroll)
        .render_option(move |option| {
            let row = rune::row()
                .w_full()
                .h(28.)
                .center_y()
                .px(8.)
                .radius((theme.radius.panel - menu_pad).max(0.))
                .hover_fill(theme.hover)
                .child(
                    rune::text(option.label)
                        .grow(1.)
                        .font(rune::TextStyle::new(13., 400.).lh(16.))
                        .color(theme.strong),
                );
            if option.selected {
                row.fill(theme.hover)
                    .child(icons::render("check", 12., theme.code).unwrap())
            } else {
                row
            }
        })
        .open(menu.get())
        .on_toggle(move |_: &mut Window| toggle.set(!toggle.get()))
        .on_close(move |_: &mut Window| close.set(false))
        .on_choose(move |window: &mut Window, value, tx| {
            menu.set(false);
            let Some(edit) = window.text_fields.get_mut(&target) else {
                return;
            };
            let Some(end) = edit.text.find('\n') else {
                return;
            };
            let offset = edit.focus.saturating_sub(end);
            edit.set_selection(3, end);
            edit.insert(if value == "plain" { "" } else { value });
            edit.set_caret(edit.focus + offset);
            tx.focus(target.clone(), false);
            changed(&fields, &target, window, tx);
        })
        .build(&mut layer);
    let mut editor = rune::col()
        .w_full()
        .items_start()
        .gap(4.)
        .px(10.)
        .py(8.)
        .radius(theme.radius.lg)
        .fill(theme.code_block_bg)
        .border(1., theme.border)
        .child(picker)
        .child(input);
    for overlay in layer {
        editor = editor.child(overlay);
    }
    editor
}

fn text_field(
    fields: TextFields,
    released: Released,
    picker: crate::files::Picker,
    md_theme: Rc<Cell<ComposerMarkdownTheme>>,
    sizes: Rc<Cell<(f32, f32)>>,
) -> HostNode {
    HostNode::new("textField", move |args| {
        let id = args
            .string("id")
            .filter(|id| !id.is_empty())
            .ok_or("Missing text field id")?
            .to_owned();
        let placeholder = args.string("placeholder").unwrap_or_default().to_owned();
        let name = args.string("name").unwrap_or(&placeholder).to_owned();
        let markdown = args.flag("markdown");
        let max_lines = match args.number("maxLines") {
            Some(n) if n >= 1. && n.fract() == 0. => Some(n as usize),
            Some(_) => return Err("Invalid maxLines".into()),
            None => None,
        };
        let [text, hint] = ["text-strong", "text-weaker"].map(|name| args.palette(name));
        let (Some(text), Some(hint)) = (text, hint) else {
            return Err("Missing text colors".into());
        };
        let (sans, mono) = sizes.get();
        let monospace = args.flag("mono");
        let (size, height) = if args.flag("large") {
            (26., 32.)
        } else if monospace {
            (mono, 21.)
        } else {
            (sans, 22.)
        };
        let style = rune::TextStyle::new(size, 400.).lh(height);
        let style = if monospace { style.mono() } else { style };
        let built = rune::runtime_commit_generation();
        let mut registry = fields.borrow_mut();
        registry.retain(|key, field| {
            let keep = *key == id
                || field.region.is_mounted()
                || built.saturating_sub(field.built) <= 1;
            if !keep {
                released.borrow_mut().push((key.clone(), field.transient));
            }
            keep
        });
        let field = registry.entry(id.clone()).or_default();
        released.borrow_mut().retain(|(key, _)| key != &id);
        field.built = built;
        let secure = args.flag("secure");
        field.transient = secure || args.flag("transient");
        field.follow = args.string("follow").map(str::to_owned);
        field.on_submit = args.press_later("onSubmit");
        field.on_change = args.press_later("onChange");
        field.quiet = args.flag("quiet");
        field.on_blank = args.press_later("onSubmitBlank");
        field.on_escape = args.press_later("onEscape");
        field.on_history = args.press_later("onHistory");
        field.on_backspace = args.press_later("onBackspace");
        field.on_paste_files = args.press_later("onPasteFiles");
        field.on_citation = args.press_later("onCitation");
        field.on_follow = args.press_later("onFollow");
        let cites = field.on_citation.is_some();
        field.on_notes = args.press_later("onNotes");
        field.on_paste_secret = args.press_later("onPasteSecret");
        let told_notes = field.on_notes.is_some().then(|| field.notes.clone());
        field.on_trigger = args.press_later("onTrigger");
        field.on_choose = args.press_later("onChoose");
        let refers = field.on_trigger.is_some();
        let reference_request = args.number("referenceRequest");
        let submit_request = args.number("submitRequest");
        let citation_request = args.number("citationRequest");
        let recall_request = args.number("recallRequest");
        let referred = field.referred.clone();
        let cited = field.cited.clone();
        let filled = field.recalled.clone();
        let submitted = field.submitted.clone();
        if !field.region.is_mounted() {
            referred.set(reference_request);
            cited.set(citation_request);
            filled.set(recall_request);
            submitted.set(submit_request);
        }
        let referring = args.string("reference").map(str::to_owned);
        let paste_files = args.flag("pasteFiles");
        field.keep_text = args.flag("keepText");
        field.backspace_boundary = args.flag("backspaceBoundary");
        let focus = args.flag("autoFocus");
        let request = args.number("focusRequest");
        let refocus = field.region.is_mounted() && field.focus_request != request;
        field.focus_request = request;
        let citation = args.string("citation").map(str::to_owned);
        let recalled = args.string("recalled").map(str::to_owned);
        let cited_at = args.number("citationAt").map(|at| at as usize);
        field.focus_id = args.string("focusId").map(str::to_owned);
        let focus_id = field.focus_id.clone().unwrap_or_else(|| id.clone());
        let value_version = args.number("valueVersion");
        let next_value = args.string("value").map(str::to_owned);
        let replace_value = field.region.is_mounted()
            && value_version.is_some()
            && field.value_version != value_version;
        field.value_version = value_version;
        let single_line = max_lines.is_none_or(|n| n == 1);
        let step_on_return = single_line && field.on_submit.is_none();
        let break_on_return = args.flag("breakOnReturn");
        let select = args.flag("selectAll");
        let initial = field.transient.then(|| {
            args.string("initial")
                .or_else(|| args.string("value"))
                .unwrap_or_default()
                .to_owned()
        });
        let down = args.string("downTo").map(str::to_owned);
        let region_token = field.region.token();
        let md_cache = field.markdown_cache.clone();
        let language_menu = field.language_menu.clone();
        let md_theme = md_theme.get();
        let fields = fields.clone();
        let picker = picker.clone();
        let blank = rune::TextEdit::default();
        let container = rune::col().key(format!("{id}-field")).w_full();
        let mounting = id.clone();
        let mount_focus = focus_id.clone();
        let mount_token = region_token.clone();
        let container = if focus || initial.is_some() {
            container.on_mount(move |window: &mut Window, tx: &mut rune::Tx| {
                if let Some(initial) = &initial {
                    let mut edit = if secure {
                        rune::TextEdit::new(initial).secure()
                    } else {
                        citation::edit_of(initial)
                    };
                    if select {
                        edit.set_selection(0, edit.text.len());
                    }
                    window.text_fields.insert(mounting.clone(), edit);
                    tx.invalidate_region(mount_token.clone());
                }
                if focus {
                    tx.focus(mount_focus.clone(), false);
                }
            })
        } else {
            container
        };
        Ok(
            container.retained(&field.region, move |window: &Window, cx| {
                let edit = window.text_fields.get(&id).unwrap_or(&blank);
                let [editing, submitting, changing, escaping] =
                    [id.clone(), id.clone(), id.clone(), id.clone()];
                let [fields, watched, escapes] = [fields.clone(), fields.clone(), fields.clone()];
                let down = down.clone();
                let next_value = next_value.clone();
                let recalled = recalled.clone();
                let recalling = recalled.clone();
                let mut cache = md_cache.borrow_mut();
                let decorations =
                    markdown.then(|| cache.resolve(&citation::without_labels(edit), &md_theme));
                let block = decorations.and_then(|d| d.block.as_ref());
                let current_block = block.cloned();
                let editor_fields = fields.clone();
                let style = if block.is_some() {
                    rune::TextStyle::new(mono, 400.).mono().lh(21.)
                } else {
                    style
                };
                let mut input = rune::text_input(edit, style)
                    .key(&focus_id)
                    .w_full()
                    .color(text)
                    .label(&name)
                    .placeholder(
                        if block.is_some() {
                            String::new()
                        } else {
                            placeholder.clone()
                        },
                        hint,
                    )
                    .on_edit(move |window: &mut Window| {
                        let edit = window.text_fields.entry(editing.clone()).or_default();
                        edit.set_return_inserts_newline(break_on_return);
                        edit
                    })
                    .on_submit(move |window: &mut Window, tx: &mut rune::Tx| {
                        submit(&fields, &submitting, false, window, tx);
                    })
                    .on_input_change(move |window: &mut Window, tx: &mut rune::Tx| {
                        changed(&watched, &changing, window, tx);
                    })
                    .on_input_key(move |window: &mut Window, key, tx: &mut rune::Tx| {
                        let chosen = match key.key {
                            rune::Key::Up => "up",
                            rune::Key::Down => "down",
                            rune::Key::Enter | rune::Key::Tab => "take",
                            rune::Key::Escape => "close",
                            _ => "",
                        };
                        if !chosen.is_empty()
                            && plain(key)
                            && let Some(choose) = escapes
                                .borrow()
                                .get(&escaping)
                                .and_then(|field| field.on_choose.clone())
                        {
                            let told = vec![("key", Data::String(chosen.to_owned()))];
                            choose.run(window, tx, told);
                            return true;
                        }
                        if key.key == rune::Key::Enter
                            && key.mods.primary()
                            && !key.mods.shift
                            && escapes.borrow().get(&escaping).is_some_and(|field| {
                                field.action.is_mounted()
                                    || field.keep_text
                                    || (markdown && field.on_submit.is_some())
                            })
                        {
                            if !tx.key_repeat() {
                                submit(&escapes, &escaping, true, window, tx);
                            }
                            return true;
                        }
                        if markdown
                            && max_lines != Some(1)
                            && matches!(
                                key.key,
                                rune::Key::Enter | rune::Key::Backspace | rune::Key::Tab
                            )
                            && let Some(edit) = window.text_fields.get_mut(&escaping)
                            && edit_code_block(edit, key, current_block.as_ref())
                        {
                            if let Some(token) = escapes
                                .borrow()
                                .get(&escaping)
                                .filter(|f| f.on_change.is_some())
                                .map(|f| f.region.token())
                            {
                                tx.invalidate_region(token);
                            }
                            changed(&escapes, &escaping, window, tx);
                            return true;
                        }
                        if key.key == rune::Key::Backspace
                            && plain(key)
                            && !tx.key_repeat()
                            && let Some((handler, boundary)) =
                                escapes.borrow().get(&escaping).and_then(|f| {
                                    f.on_backspace.clone().map(|h| (h, f.backspace_boundary))
                                })
                        {
                            let edit = window.text_fields.get(&escaping);
                            let at_end =
                                edit.is_none_or(|e| e.anchor == e.focus && e.focus == e.text.len());
                            let text = edit.map(|e| e.text.as_str()).unwrap_or_default();
                            if at_end
                                && (text.is_empty()
                                    || (boundary && text.len() > 1 && text.ends_with('/')))
                            {
                                handler.run(
                                    window,
                                    tx,
                                    vec![("text", Data::String(text.to_owned()))],
                                );
                                return true;
                            }
                        }
                        if key.key == rune::Key::Down
                            && single_line
                            && let Some(down) = &down
                        {
                            tx.scroll_into_view(down.clone());
                            tx.focus_when_shown(down.clone(), true);
                            return true;
                        }
                        let enter = single_line
                            && key.key == rune::Key::Enter
                            && (key.mods.shift || step_on_return)
                            && !key.mods.primary()
                            && !key.mods.alt;
                        let edit = window.text_fields.get(&escaping);
                        if (enter
                            || matches!(key.key, rune::Key::Up | rune::Key::Down) && plain(key))
                            && (single_line
                                || edit.is_none_or(|edit| {
                                    leaves_text(edit, key.key == rune::Key::Up, recalled.as_deref())
                                }))
                            && let Some(handler) = escapes
                                .borrow()
                                .get(&escaping)
                                .and_then(|f| f.on_history.clone())
                        {
                            let step = if (enter && key.mods.shift) || key.key == rune::Key::Up {
                                -1.
                            } else {
                                1.
                            };
                            let text = edit
                                .map(|edit| citation::message(edit).into_owned())
                                .unwrap_or_default();
                            let told =
                                vec![("step", Data::Number(step)), ("text", Data::String(text))];
                            handler.run(window, tx, told);
                            return true;
                        }
                        if key.key != rune::Key::Escape || tx.key_repeat() {
                            return false;
                        }
                        let handler = escapes
                            .borrow()
                            .get(&escaping)
                            .and_then(|f| f.on_escape.clone());
                        match handler {
                            Some(handler) => {
                                handler.run(window, tx, vec![]);
                                true
                            }
                            None => false,
                        }
                    });
                if edit.pills().next().is_some() {
                    let inks = reference::Inks {
                        link: md_theme.link,
                        machine: md_theme.machine,
                        dark: crate::file_icons::on_dark(text),
                    };
                    input = input
                        .pill_style(move |link| match reference::pill(link, inks) {
                            Some((look, _)) => look,
                            None => {
                                reference::look(inks.link).icon(icons::named(citation::icon(link)))
                            }
                        })
                        .pill_image(move |link| reference::pill(link, inks)?.1)
                        .pill_copy_text(|link| Some(link.to_owned()));
                }
                if refers {
                    let fields = editor_fields.clone();
                    let moved = id.clone();
                    let (left_fields, left) = (editor_fields.clone(), id.clone());
                    input = input
                        .on_input_selection(move |window: &mut Window, tx: &mut rune::Tx| {
                            follow_trigger(&fields, &moved, window, tx);
                        })
                        .chain_on_focus_change(move |window: &mut Window, focused, tx| {
                            if focused {
                                follow_trigger(&left_fields, &left, window, tx);
                            } else {
                                tell_trigger(&left_fields, &left, None, window, tx);
                            }
                        });
                }
                if cites {
                    let fields = editor_fields.clone();
                    let pressed = id.clone();
                    let anchor = focus_id.clone();
                    input = input
                        .text_highlights(
                            citation::highlights(edit, &focus_id)
                                .into_iter()
                                .chain(reference::mark(edit, &focus_id).filter(|_| refers)),
                        )
                        .on_pill_press(move |window: &mut Window, link, _, tx: &mut rune::Tx| {
                            if let Some(address) = reference::address(link) {
                                let follow = fields
                                    .borrow()
                                    .get(&pressed)
                                    .and_then(|f| f.on_follow.clone());
                                crate::markdown::follow_link(window, address, follow.as_ref(), tx);
                                return true;
                            }
                            let handler = fields
                                .borrow()
                                .get(&pressed)
                                .and_then(|f| f.on_citation.clone());
                            let at = window
                                .text_fields
                                .get(&pressed)
                                .and_then(|edit| edit.pills().position(|(_, id)| id == link));
                            let (Some(handler), Some(at)) = (handler, at) else {
                                return false;
                            };
                            handler.run(
                                window,
                                tx,
                                vec![
                                    ("at", Data::Number(at as f64)),
                                    ("link", Data::String(link.to_owned())),
                                    ("anchor", Data::String(citation::key(&anchor, at))),
                                ],
                            );
                            true
                        });
                }
                if paste_files || cites {
                    let pasted = id.clone();
                    let paste_fields = editor_fields.clone();
                    let paste_id = id.clone();
                    let picker = picker.clone();
                    input = input.on_input_paste(
                        move |window: &mut Window,
                              content: &rune::ClipboardContent,
                              tx: &mut rune::Tx| {
                            let secret = paste_fields
                                .borrow()
                                .get(&paste_id)
                                .and_then(|f| f.on_paste_secret.clone())
                                .zip(crate::pasted_key::name_of(content.text()));
                            if let Some((handler, name)) = secret {
                                let value = content.text().trim().to_owned();
                                let key = vec![
                                    ("name", Data::String(name.to_owned())),
                                    ("value", Data::String(value)),
                                ];
                                handler.run(window, tx, key);
                                return true;
                            }
                            if !paste_files || !crate::files::clipboard_has_attachment(content) {
                                if !cites || !citation::holds_pill(content.text()) {
                                    return false;
                                }
                                let edit = window.text_fields.entry(pasted.clone()).or_default();
                                citation::insert(edit, content.text());
                                changed(&paste_fields, &pasted, window, tx);
                                return true;
                            }
                            let handler = paste_fields
                                .borrow()
                                .get(&paste_id)
                                .and_then(|f| f.on_paste_files.clone());
                            if let Some(handler) = handler
                                && let Some(field) = picker.stage_clipboard(content)
                            {
                                handler.run(window, tx, vec![field]);
                            }
                            true
                        },
                    );
                }
                if let Some(decorations) = decorations {
                    if !decorations.spans.is_empty() {
                        input = input
                            .spans(decorations.spans.clone())
                            .span_radius(md_theme.radius.sm);
                    }
                    if let Some(block) = block {
                        // Rune merges adjacent hidden ranges. A display-only zero-width stop keeps
                        // the caret between the fences when the body is empty.
                        input = input.replace_ranges([
                            (0..block.body.start, ""),
                            (block.body.end..edit.text.len(), "\u{200b}"),
                        ]);
                    } else {
                        input = input
                            .line_fills(decorations.line_fills.clone())
                            .line_layouts(decorations.line_layouts.clone())
                            .strikes(decorations.strikes.iter().copied())
                            .replace_ranges(decorations.replacements(edit.anchor, edit.focus));
                    }
                }
                let input = match max_lines {
                    Some(1) => input.single_line(),
                    Some(lines) => rune::auto_grow(input, 1, lines),
                    None => input,
                };
                let input = if let Some(block) = block {
                    code_editor(
                        input,
                        block,
                        &id,
                        md_theme,
                        editor_fields.clone(),
                        language_menu.clone(),
                    )
                } else {
                    language_menu.set(false);
                    input
                };
                if request.is_none() && submit_request.is_none() && !replace_value && !cites {
                    return input;
                }
                let mut field = rune::col().w_full().child(input);
                if cites {
                    field =
                        field.children(citation::pencils(edit, &id, &focus_id, md_theme.link, cx));
                }
                if let Some(known) = &told_notes {
                    let notes = citation::notes(edit);
                    if *known.borrow() != notes {
                        let (fields, target, known) =
                            (editor_fields.clone(), id.clone(), known.clone());
                        field = field.child(
                            el().key(format!("{id}-notes-{}", citation::marked(&notes)))
                                .pin(Some(0.), Some(0.), None, None)
                                .size(0., 0.)
                                .on_mount(move |window: &mut Window, tx| {
                                    let notes = notes.clone();
                                    tell_notes(&fields, &target, &known, notes, window, tx);
                                }),
                        );
                    }
                }
                if replace_value && let Some(ver) = value_version {
                    let target = id.clone();
                    let next = next_value.unwrap_or_default();
                    let token = region_token.clone();
                    field = field.child(
                        el().key(format!("{id}-value-{ver}"))
                            .pin(Some(0.), Some(0.), None, None)
                            .size(0., 0.)
                            .on_mount(move |window: &mut Window, tx| {
                                let edit = window.text_fields.entry(target.clone()).or_default();
                                citation::fill(edit, &next);
                                let end = edit.text.len();
                                edit.set_selection(end, end);
                                tx.invalidate_region(token.clone());
                            }),
                    );
                }
                if refocus && let Some(request) = request {
                    let target = focus_id.clone();
                    field = field.child(
                        el().key(format!("{id}-focus-{request}"))
                            .pin(Some(0.), Some(0.), None, None)
                            .size(0., 0.)
                            .on_mount(move |_: &mut Window, tx| tx.focus(target.clone(), false)),
                    );
                }
                if let (Some(request), Some(link)) = (citation_request, &citation)
                    && cited.get() != citation_request
                {
                    let cited = cited.clone();
                    let target = id.clone();
                    let fields = editor_fields.clone();
                    let link = link.clone();
                    let token = region_token.clone();
                    field = field.child(
                        el().key(format!("{id}-citation-{request}"))
                            .pin(Some(0.), Some(0.), None, None)
                            .size(0., 0.)
                            .on_mount(move |window: &mut Window, tx| {
                                cited.set(Some(request));
                                let edit = window.text_fields.entry(target.clone()).or_default();
                                citation::cite(edit, &link, cited_at);
                                tx.invalidate_region(token.clone());
                                changed(&fields, &target, window, tx);
                            }),
                    );
                }
                if let (Some(request), Some(text)) = (recall_request, &recalling)
                    && filled.get() != recall_request
                {
                    let filled = filled.clone();
                    let target = id.clone();
                    let fields = editor_fields.clone();
                    let text = text.clone();
                    let token = region_token.clone();
                    field = field.child(
                        el().key(format!("{id}-recall-{request}"))
                            .pin(Some(0.), Some(0.), None, None)
                            .size(0., 0.)
                            .on_mount(move |window: &mut Window, tx| {
                                filled.set(Some(request));
                                let edit = window.text_fields.entry(target.clone()).or_default();
                                citation::fill(edit, &text);
                                tx.invalidate_region(token.clone());
                                changed(&fields, &target, window, tx);
                                tell_trigger(&fields, &target, None, window, tx);
                            }),
                    );
                }
                if let (Some(request), Some(source)) = (reference_request, &referring)
                    && referred.get() != reference_request
                {
                    let referred = referred.clone();
                    let target = id.clone();
                    let fields = editor_fields.clone();
                    let source = source.clone();
                    let token = region_token.clone();
                    field = field.child(
                        el().key(format!("{id}-reference-{request}"))
                            .pin(Some(0.), Some(0.), None, None)
                            .size(0., 0.)
                            .on_mount(move |window: &mut Window, tx| {
                                referred.set(Some(request));
                                let edit = window.text_fields.entry(target.clone()).or_default();
                                reference::complete(edit, &source);
                                tx.invalidate_region(token.clone());
                                changed(&fields, &target, window, tx);
                            }),
                    );
                }
                if let Some(request) = submit_request
                    && submitted.get() != submit_request
                {
                    let submitted = submitted.clone();
                    let target = id.clone();
                    let fields = editor_fields.clone();
                    field = field.child(
                        el().key(format!("{id}-submit-{request}"))
                            .pin(Some(0.), Some(0.), None, None)
                            .size(0., 0.)
                            .on_mount(move |window: &mut Window, tx| {
                                submitted.set(Some(request));
                                submit(&fields, &target, false, window, tx);
                            }),
                    );
                }
                field
            }),
        )
    })
    .props(|p| {
        matches!(
            p,
            "id" | "name"
                | "placeholder"
                | "follow"
                | "onSubmit"
                | "onSubmitBlank"
                | "onHistory"
                | "onBackspace"
                | "onPasteFiles"
                | "pasteFiles"
                | "onCitation"
                | "onNotes"
                | "onPasteSecret"
                | "onFollow"
                | "citation"
                | "citationRequest"
                | "citationAt"
                | "recalled"
                | "recallRequest"
                | "onTrigger"
                | "onChoose"
                | "reference"
                | "referenceRequest"
                | "keepText"
                | "backspaceBoundary"
                | "breakOnReturn"
                | "value"
                | "valueVersion"
                | "mono"
                | "markdown"
                | "onChange"
                | "quiet"
                | "onEscape"
                | "autoFocus"
                | "focusRequest"
                | "submitRequest"
                | "focusId"
                | "selectAll"
                | "maxLines"
                | "transient"
                | "secure"
                | "initial"
                | "downTo"
        )
    })
}

fn has_text(window: &Window, id: &str) -> bool {
    window
        .text_fields
        .get(id)
        .is_some_and(|edit| !edit.text.trim().is_empty())
}

fn field_action(fields: TextFields) -> HostNode {
    HostNode::new("fieldAction", move |args| {
        let id = args.string("field").ok_or("Missing field")?.to_owned();
        let has_files = args.flag("filled");
        let [empty, regular, modified]: [El; 3] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected empty, regular and modified actions")?;
        let registry = fields.borrow();
        let field = registry.get(&id).ok_or("Missing input")?;
        let filled = field.filled.clone();
        Ok(
            rune::row().retained(&field.action, move |window: &Window, _| {
                filled.set(has_files || has_text(window, &id));
                if !filled.get() {
                    empty.clone()
                } else if window.primary {
                    modified.clone()
                } else {
                    regular.clone()
                }
            }),
        )
    })
    .props(|p| matches!(p, "field" | "filled"))
}

fn submit_field(fields: TextFields) -> HostNode {
    HostNode::new("submitField", move |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let id = args
            .string("field")
            .filter(|id| !id.is_empty())
            .ok_or("Missing field")?
            .to_owned();
        let fields = fields.clone();
        Ok(child
            .disabled(false)
            .on_press(move |window: &mut Window, tx: &mut rune::Tx| {
                submit(&fields, &id, tx.mods().primary(), window, tx);
                let focus = fields.borrow().get(&id).and_then(|f| f.focus_id.clone());
                tx.focus(focus.unwrap_or_else(|| id.clone()), false);
            }))
    })
    .props(|p| p == "field")
}

fn radius_data(radius: Radius) -> Data {
    Data::from_json(&serde_json::to_value(radius).expect("radius"))
}

impl View {
    pub fn load(
        name: &str,
        sources: impl Into<crate::views::ViewSources>,
        theme: &Theme,
        slot: Option<HostNode>,
    ) -> Self {
        let colors = theme.palette();
        let md_theme = Rc::new(Cell::new(ComposerMarkdownTheme::from_colors(&colors)));
        let sizes = Rc::new(Cell::new((14., 13.)));
        let current = Rc::new(RefCell::new(colors.clone()));
        let shadow_colors = current.clone();
        let animations = Rc::new(Motion::default());
        let markdown_state = Rc::new(MarkdownState::default());
        let state = animations.clone();
        let fields = TextFields::default();
        let released = Released::default();
        let keys = Shortcuts::default();
        let modals = Mounted::default();
        let canvases = crate::canvas::Canvases::default();
        let picker = crate::files::Picker::default();
        let reader = picker.clone();
        let only_page = Rc::new(Cell::new(false));
        let extension_views = Rc::new(ExtensionViews::default());
        let asked = extension_views.clone();
        let page_changed = only_page.clone();
        let drafts = Drafts::default();
        let listed = drafts.clone();
        let mut options = ScriptOptions::new()
            .setup(move |host| {
                state.lists.borrow_mut().clear();
                state.offsets.borrow_mut().clear();
                state.scroll_away.borrow_mut().clear();
                state.scroll_max.borrow_mut().clear();
                state.scroll_returning.borrow_mut().clear();
                state.widths.borrow_mut().clear();
                state.islands.borrow_mut().clear();
                let located = state.clone();
                let state = state.clone();
                let prepare = host.ctx().new_local_fn("prepareRows", move |ctx, args| {
                    state.prepare(ctx, args.get(0), args.get(1).as_bool().unwrap_or_default())
                });
                host.register_module("@unblock/prepareRows", prepare);
                let page_changed = page_changed.clone();
                let only_page = host.ctx().new_local_fn("onlyPage", move |_, _| {
                    page_changed.set(true);
                    Ok(Val::UNDEFINED)
                });
                host.register_module("@unblock/onlyPage", only_page);
                let region = host.ctx().new_local_fn("region", move |ctx, _| {
                    let Region { hour24, week_start } = located.region.get();
                    Ok(Data::from_json(&serde_json::json!({
                        "hour24": hour24,
                        "weekStart": week_start,
                    }))
                    .to_val(ctx))
                });
                host.register_module("@unblock/region", region);
                let listed = listed.clone();
                let previews = host.ctx().new_local_fn("drafts", move |ctx, _| {
                    let previews = listed
                        .borrow()
                        .iter()
                        .map(|(id, preview)| (id.clone(), Data::String(preview.clone())))
                        .collect();
                    Ok(Data::Map(previews).to_val(ctx))
                });
                host.register_module("@unblock/drafts", previews);
                let fonts = host.ctx().new_local_fn("fontFamilies", |ctx, args| {
                    let mono = args.get(0).as_bool().unwrap_or_default();
                    static FAMILIES: std::sync::LazyLock<[Vec<String>; 2]> =
                        std::sync::LazyLock::new(|| {
                            let mut names = [Vec::new(), Vec::new()];
                            for font in rune::text::installed_families() {
                                if font.coverage(&['A', 'a', '0']) == Some(3) {
                                    names[usize::from(font.monospace())]
                                        .push(font.name().to_owned());
                                }
                            }
                            names
                        });
                    let names = FAMILIES[usize::from(mono)]
                        .iter()
                        .cloned()
                        .map(Data::String)
                        .collect();
                    Ok(Data::List(names).to_val(ctx))
                });
                host.register_module("@unblock/fontFamilies", fonts);
                let app_info = host.ctx().new_local_fn("appInfo", |ctx, _| {
                    Ok(Data::from_json(&serde_json::json!({
                        "version": env!("CARGO_PKG_VERSION"),
                        "os": std::env::consts::OS,
                        "arch": std::env::consts::ARCH,
                        "notices": {
                            "t3": include_str!("../../../packages/orchestration/LICENSE-T3CODE"),
                            "opencode": include_str!("../../../extensions/themes/LICENSE.opencode"),
                            "effect": include_str!("../../cli/LICENSE-EFFECT"),
                            "ghostty": include_str!("../crates/terminal/LICENSE-GHOSTTY"),
                            "geist": include_str!("../fonts/Geist-LICENSE.txt"),
                            "openh264": include_str!("../LICENSE-OPENH264"),
                        }
                    }))
                    .to_val(ctx))
                });
                host.register_module("@unblock/appInfo", app_info);
                asked.register(host);
                crate::terminal_surface::register(host);
                crate::browser_surface::register(host);
                reader.register(host)?;
                Ok(())
            })
            .time_limit(Duration::from_millis(50))
            .memory_limit(256 * 1024 * 1024)
            .palette(Rc::new(move |key, _| colors.get(key).copied()))
            .shadows(Rc::new(move |name, _| {
                let colors = shadow_colors.borrow();
                let light = colors["bg-base"].luminance() > colors["text-strong"].luminance();
                let opacity = |day, night| if light { day } else { night };
                let shadow = |y, blur, spread, color| Shadow {
                    x: 0.,
                    y,
                    blur,
                    spread,
                    color,
                    inset: false,
                };
                let edge = colors["border-strong"];
                let rim = edge.alpha(opacity(0.10, 0.13));
                let inset = matches!(name, "button" | "primary" | "track" | "input");
                let mut layers = vec![Shadow {
                    inset,
                    ..shadow(0., 0., 0.5, rim)
                }];
                if !light && name != "ring" {
                    let y = if inset { 0.5 } else { -0.5 };
                    layers.push(Shadow {
                        inset,
                        ..shadow(y, 0., 0., colors["surface-hover"])
                    });
                }
                let drop = |y, blur, alpha| shadow(y, blur, 0., rune::Color::BLACK.alpha(alpha));
                match name {
                    "track" | "ring" => {}
                    "input" => layers.push(Shadow {
                        inset: true,
                        ..drop(1., 2., opacity(0.04, 0.18))
                    }),
                    "button" | "primary" | "raised" => {
                        layers.push(drop(1., 2., opacity(0.055, 0.16)))
                    }
                    "floating" => layers.push(drop(3., 10., opacity(0.09, 0.24))),
                    "overlay" => layers.push(drop(8., 26., opacity(0.13, 0.29))),
                    _ => return None,
                }
                Some(layers)
            }))
            .node(motion())
            .node(crate::toaster::node(animations.clone()))
            .node(layer())
            .node(hold())
            .node(progress_ring())
            .node(dot_grid())
            .node(connector())
            .node(elapsed(animations.clone()))
            .node(sweep(animations.clone()))
            .node(oscillate(animations.clone()))
            .node(spin(animations.clone()))
            .node(redacted())
            .node(backdrop(animations.clone()))
            .node(cover(fields.clone()))
            .node(virtual_rows(animations.clone()))
            .node(measured_row(animations.clone()))
            .node(row_with_calls())
            .node(fold(animations.clone()))
            .node(scroll_origin())
            .node(scroll_strip())
            .node(fade_scroll())
            .node(reveal())
            .node(hover_intent())
            .node(context_menu())
            .node(menu_row())
            .node(anchored())
            .node(caret_menu())
            .node(crate::popup::node())
            .node(modal(modals.clone()))
            .node(window_overlay())
            .node(window_drag())
            .node(image())
            .node(zoom_image())
            .node(turn())
            .node(selection_toolbar(markdown_state.clone()))
            .node(crate::canvas::node(canvases.clone()))
            .node(crate::canvas::action(canvases))
            .node(slide_width(animations.clone()))
            .node(swap(animations.clone()))
            .node(island(animations.clone()))
            .node(hide_on_hover())
            .node(after_frame())
            .node(text_field(
                fields.clone(),
                released.clone(),
                picker.clone(),
                md_theme.clone(),
                sizes.clone(),
            ))
            .node(field_action(fields.clone()))
            .node(submit_field(fields.clone()))
            .node(shortcuts(keys.clone()))
            .node(on_leave())
            .node(record_shortcut())
            .node(drag_handle(animations.clone()))
            .node(slide_row(animations.clone()))
            .node(crate::floating::floating_box())
            .node(crate::floating::drag_grip())
            .node(crate::floating::measured())
            .node(wrap_anywhere())
            .node(copy_text())
            .node(discard_draft())
            .node(tooltip())
            .node(picker.clone().node())
            .node(picker.clone().drop_node())
            .node(crate::files::pick_file())
            .node(crate::files::pick_folder())
            .node(crate::files::open_folder())
            .node(crate::files::open_media())
            .node(crate::files::open_url())
            .node(crate::player::audio())
            .node(crate::player::video())
            .node(crate::player::block())
            .node(crate::player::still())
            .node(crate::player::keys())
            .node(crate::pdf::pages())
            .node(markdown::node(
                current.clone(),
                animations.clone(),
                markdown_state.clone(),
                sizes.clone(),
            ))
            .node(crate::video_surface::node())
            .node(crate::terminal_surface::node(current.clone(), sizes.clone()))
            .node(crate::browser_surface::node(current.clone(), picker.clone()))
            .node(crate::html_page::node(current.clone(), animations.clone()))
            .node(crate::extension_views::node(extension_views.clone()))
            .node(icons::node())
            .node(crate::file_icons::node())
            .node(citation::node());
        if let Some(node) = slot {
            options = options.node(node);
        }
        let (sources, checkout) = sources
            .into()
            .or_with("ui.js", "module.exports = require('@rune/ui');")
            .with("view.js", app_view!("view.js"))
            .with("bot-avatar.js", app_view!("bot-avatar.js"))
            .with("file-kinds.js", app_view!("file-kinds.js"))
            .with("time.js", app_view!("time.js"))
            .with("snooze.js", app_view!("snooze.js"))
            .load(name);
        let sources = sources
            .with(
                "platform.js",
                format!("module.exports = {{ mac: {} }};", cfg!(target_os = "macos")),
            )
            .with(
                "radius.js",
                format!(
                    "module.exports = {};",
                    serde_json::to_string(&theme.radius).unwrap()
                ),
            );
        Self {
            motion: animations,
            markdown: markdown_state,
            shortcuts: keys,
            modals,
            released,
            fields,
            picker,
            drafts,
            colors: current,
            composer_colors: md_theme,
            sizes,
            typography: RefCell::default(),
            checkout,
            script: Script::with_options(name, sources, options),
            drawings: RefCell::default(),
            exports: RefCell::default(),
            generation: Cell::default(),
            drawn: Cell::default(),
            last_draw_us: Cell::default(),
            max_draw_us: Cell::default(),
            total_draw_us: Cell::default(),
            structure: Cell::default(),
            extensions_seen: Cell::default(),
            around_page: Cell::default(),
            only_page,
            extension_views,
            slot_hits: Cell::default(),
            slot_misses: Cell::default(),
        }
    }

    #[cfg(test)]
    pub(crate) fn field_markdown_stats(&self, id: &str) -> Option<(usize, usize)> {
        let fields = self.fields.borrow();
        let field = fields.get(id)?;
        let cache = field.markdown_cache.borrow();
        (!cache.text.is_empty()).then_some((
            cache.decorations.spans.len(),
            cache.decorations.line_fills.len(),
        ))
    }

    /// Counts the script's changes, except the ones `keep_structure` passed over.
    pub(crate) fn structure(&self) -> u64 {
        let (seen, revision) = self.structure.get();
        let version = self.script.version();
        let extensions = self.extension_views.revision();
        if self.extensions_seen.replace(extensions) == extensions && version == seen {
            return revision;
        }
        let revision = revision.wrapping_add(1);
        self.structure.set((version, revision));
        let only_page = self.only_page.take() && version == seen.wrapping_add(1);
        if !only_page {
            self.around_page.set(self.around_page.get().wrapping_add(1));
        }
        revision
    }

    /// Counts `structure`'s changes, except a lone one whose script called `onlyPage`: what is
    /// drawn around the open page is as it was.
    pub(crate) fn around_page(&self) -> u64 {
        self.structure();
        self.around_page.get()
    }

    /// Passes over the script's changes since `structure` was last read: they changed nothing a
    /// view draws but a streaming row's text, so whatever is keyed on `structure` stays as drawn.
    pub(crate) fn keep_structure(&self) {
        let (_, revision) = self.structure.get();
        self.structure.set((self.script.version(), revision));
        self.only_page.set(false);
    }

    pub(crate) fn drawn(&self) -> u64 {
        self.drawn.get()
    }

    pub(crate) fn last_draw_us(&self) -> u64 {
        self.last_draw_us.get()
    }

    pub(crate) fn max_draw_us(&self) -> u64 {
        self.max_draw_us.get()
    }

    pub(crate) fn total_draw_us(&self) -> u64 {
        self.total_draw_us.get()
    }

    pub(crate) fn cached_slots(&self) -> usize {
        self.drawings.borrow().len()
    }

    pub(crate) fn slot_hits(&self) -> u64 {
        self.slot_hits.get()
    }

    pub(crate) fn slot_misses(&self) -> u64 {
        self.slot_misses.get()
    }

    pub(crate) fn apply_typography(
        &self,
        fonts: &Data,
    ) -> Result<bool, rune_psychoscript::ScriptError> {
        let sizes = (
            fonts.get("sansSize").as_f64().unwrap_or(14.) as f32,
            fonts.get("monoSize").as_f64().unwrap_or(13.) as f32,
        );
        if self.sizes.get() == sizes {
            return Ok(false);
        }
        self.script.call("setTypography", [fonts.clone()])?;
        self.sizes.set(sizes);
        self.typography.replace(Some(fonts.clone()));
        Ok(true)
    }

    /// Takes the colors, corners and type sizes `other` was given.
    pub(crate) fn follow_look(&self, other: &View) -> Result<(), rune_psychoscript::ScriptError> {
        if let Some(fonts) = other.typography.borrow().clone() {
            self.apply_typography(&fonts)?;
        }
        let palette = other.colors.borrow().clone();
        self.apply_palette(&palette)
    }

    pub(crate) fn checkout_paths(&self) -> Vec<std::path::PathBuf> {
        self.checkout
            .iter()
            .flat_map(|checkout| checkout.paths())
            .collect()
    }

    /// The view's files as its checkout holds them now, when they changed since it last loaded.
    pub(crate) fn edited(&self) -> Option<Sources> {
        self.checkout
            .as_ref()?
            .changed(self.script.name(), &self.script.sources())
    }

    pub(crate) fn refuse(&self, sources: Sources) {
        if let Some(checkout) = &self.checkout {
            checkout.refuse(sources);
        }
    }

    /// Gives a script that just reloaded the corners and type sizes the one before it had.
    pub(crate) fn restore_theme(&self) -> Result<(), rune_psychoscript::ScriptError> {
        let radius = self.colors.borrow().radius;
        if radius != Theme::fixture().radius {
            self.script.query("setRadius", [radius_data(radius)])?;
        }
        match self.typography.borrow().clone() {
            Some(fonts) => self.script.query("setTypography", [fonts]).map(drop),
            None => Ok(()),
        }
    }

    pub(crate) fn apply_palette(
        &self,
        colors: &Palette,
    ) -> Result<(), rune_psychoscript::ScriptError> {
        if self.colors.borrow().radius != colors.radius {
            self.script
                .call("setRadius", [radius_data(colors.radius)])?;
        }
        self.colors.replace(colors.clone());
        self.composer_colors
            .set(ComposerMarkdownTheme::from_colors(colors));
        for field in self.fields.borrow().values() {
            *field.markdown_cache.borrow_mut() = MarkdownCache::default();
        }
        let palette = self.colors.clone();
        self.script
            .set_palette(Rc::new(move |key, _| palette.borrow().get(key).copied()));
        self.markdown.repaint();
        self.motion.invalidate();
        Ok(())
    }

    fn export_fn(&self, entry: &str) -> Option<JsFn> {
        let vm_id = self.script.vm_id()?;
        let mut exports = self.exports.borrow_mut();
        if exports.0 != Some(vm_id) {
            exports.0 = Some(vm_id);
            exports.1.clear();
        }
        if let Some(func) = exports.1.get(entry) {
            return Some(func.clone());
        }
        let func = self.script.module().and_then(|module| {
            self.script
                .with_ctx(|ctx| module.get_fn(ctx, entry))
                .flatten()
        })?;
        exports.1.insert(entry.to_owned(), func.clone());
        Some(func)
    }

    pub(crate) fn eval(
        &self,
        entry: &str,
        args: &[Data],
    ) -> Option<Result<Data, rune_psychoscript::ScriptError>> {
        let func = self.export_fn(entry)?;
        Some(self.script.eval_fn(&func, args))
    }

    pub(crate) fn refresh_actions(&self, tx: &mut rune::Tx) -> bool {
        let mut refreshed = false;
        for field in self
            .fields
            .borrow()
            .values()
            .filter(|f| f.action.is_mounted() && f.filled.get())
        {
            tx.retained_only(field.action.token());
            refreshed = true;
        }
        refreshed
    }

    /// Whether one of this view's modals is open.
    pub(crate) fn modal_open(&self) -> bool {
        self.modals.borrow().iter().any(|m| m.region.is_mounted())
    }

    pub(crate) fn paste_files_target(&self) -> Option<(String, Press, crate::files::Picker)> {
        self.fields
            .borrow()
            .iter()
            .find(|(_, field)| field.region.is_mounted() && field.on_paste_files.is_some())
            .map(|(id, field)| {
                (
                    field.focus_id.clone().unwrap_or_else(|| id.clone()),
                    field.on_paste_files.clone().unwrap(),
                    self.picker.clone(),
                )
            })
    }

    /// The first thing `find` makes of a shortcut region within `reach`, newest first.
    fn in_reach<T>(
        &self,
        reach: Reach,
        tx: &rune::Tx,
        find: impl Fn(&Shortcut) -> Option<T>,
    ) -> Option<T> {
        self.shortcuts
            .borrow()
            .iter()
            .rev()
            .filter(|s| s.region.is_mounted())
            .map(|s| &s.what)
            .filter(|s| match reach {
                Reach::Screen => true,
                Reach::Focus => s.key.as_ref().is_some_and(|key| tx.focus_within(key)),
            })
            .find_map(find)
    }

    /// What the newest view within `reach` that handles `command` does for it.
    pub(crate) fn shortcut(
        &self,
        command: &str,
        reach: Reach,
        tx: &rune::Tx,
    ) -> Option<ShortcutAction> {
        self.in_reach(reach, tx, |s| {
            let handler = s.handlers.iter().find(|h| h.command == command)?;
            Some(handler.action.clone())
        })
    }

    /// The press, and its place in `keys`, of the newest view within `reach` that names the
    /// chord of `event` itself.
    pub(crate) fn own_key(
        &self,
        event: &rune::KeyEvent,
        reach: Reach,
        tx: &rune::Tx,
    ) -> Option<(Press, usize)> {
        self.in_reach(reach, tx, |s| {
            if s.within.as_ref().is_some_and(|key| !tx.focus_within(key)) {
                return None;
            }
            let index = s
                .keys
                .iter()
                .position(|(chord, _)| chord.matches_tx(event, tx))?;
            Some((s.keys[index].1.clone(), index))
        })
    }

    /// The commands a view on screen handles.
    pub(crate) fn shortcut_commands(&self) -> Vec<String> {
        self.shortcuts
            .borrow()
            .iter()
            .filter(|s| s.region.is_mounted())
            .flat_map(|s| &s.what.handlers)
            .map(|handler| handler.command.clone())
            .collect()
    }

    /// Whether a view on screen holds the condition `name` true.
    pub(crate) fn shortcut_condition(&self, name: &str, tx: &rune::Tx) -> bool {
        self.shortcuts
            .borrow()
            .iter()
            .filter(|s| s.region.is_mounted())
            .flat_map(|s| &s.what.conditions)
            .any(|condition| {
                condition.name == name
                    && condition
                        .within
                        .as_ref()
                        .is_none_or(|key| tx.focus_within(key))
            })
    }

    pub(crate) fn released_fields(&self) -> Vec<(String, bool)> {
        let fields = self.fields.borrow();
        std::mem::take(&mut *self.released.borrow_mut())
            .into_iter()
            .filter(|(id, _)| !fields.contains_key(id))
            .collect()
    }

    pub fn begin_frame(&self) {
        let current = rune::runtime_commit_generation();
        let previous = self.generation.replace(current);
        if current != previous {
            self.drawings
                .borrow_mut()
                .retain(|_, d| d.last_used == previous || d.mounted.strong_count() > 0);
        }
    }

    pub fn set_reduced_transparency(&self, opaque: bool) {
        if self.motion.opaque.replace(opaque) != opaque {
            self.motion.invalidate();
        }
    }

    pub(crate) fn set_region(&self, region: Region) {
        if self.motion.region.replace(region) != region {
            self.motion.invalidate();
        }
    }

    pub fn slot(&self, entry: &str, key: &str, args: &[Data]) -> El {
        self.begin_frame();
        let version = self.script.version();
        let motion_revision = self.motion.revision();
        let reduced = self.script.reduced_motion();
        let generation = self.generation.get();
        if let Some(d) = self.drawings.borrow_mut().get_mut(key) {
            d.last_used = generation;
            if d.entry == entry
                && d.version == version
                && d.motion_revision == motion_revision
                && d.reduced == reduced
                && d.args == args
            {
                let mounted = d.mounted.upgrade().unwrap_or_default();
                d.mounted = Arc::downgrade(&mounted);
                self.slot_hits.set(self.slot_hits.get().wrapping_add(1));
                return d.node.clone().data(mounted);
            }
        }
        self.slot_misses.set(self.slot_misses.get().wrapping_add(1));
        let node = self.draw(entry, key, args);
        let mut drawings = self.drawings.borrow_mut();
        let Some(drawing) = drawings.get_mut(key) else {
            return node;
        };
        let mounted = drawing.mounted.upgrade().unwrap_or_default();
        drawing.mounted = Arc::downgrade(&mounted);
        node.data(mounted)
    }

    pub fn draw(&self, entry: &str, key: &str, args: &[Data]) -> El {
        if let Some(render) = self.export_fn(entry) {
            self.drawn.set(self.drawn.get().wrapping_add(1));
            let start = rune::time::Instant::now();
            let rendered = self.script.try_render_fn::<Window>(true, &render, args);
            let elapsed_us = start.elapsed().as_micros() as u64;
            self.last_draw_us.set(elapsed_us);
            self.total_draw_us
                .set(self.total_draw_us.get().wrapping_add(elapsed_us));
            if elapsed_us > self.max_draw_us.get() {
                self.max_draw_us.set(elapsed_us);
            }
            match rendered {
                Ok(node) => {
                    let drawing = node.unwrap_or_else(el);
                    self.drawings.borrow_mut().insert(
                        key.to_owned(),
                        Drawing {
                            last_used: self.generation.get(),
                            mounted: Weak::new(),
                            entry: entry.to_owned(),
                            version: self.script.version(),
                            motion_revision: self.motion.revision(),
                            reduced: self.script.reduced_motion(),
                            args: args.to_vec(),
                            node: drawing.clone(),
                        },
                    );
                    return drawing;
                }
                Err(err) => eprintln!("{key}: {}", err.message),
            }
        }
        self.drawings
            .borrow()
            .get(key)
            .map(|d| d.node.clone())
            .unwrap_or_else(el)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_theme() -> ComposerMarkdownTheme {
        ComposerMarkdownTheme::from_colors(&Theme::fixture().palette())
    }

    fn flat_span_at(spans: &[rune::Span], offset: usize) -> Option<&rune::Span> {
        spans
            .iter()
            .find(|s| (s.start as usize) <= offset && offset < (s.end as usize))
    }

    fn assert_valid_utf8_ranges(text: &str, decorations: &MarkdownDecorations) {
        for s in &decorations.spans {
            let start = s.start as usize;
            let end = s.end as usize;
            assert!(start < end, "empty or inverted span {start}..{end}");
            assert!(
                end <= text.len(),
                "span {start}..{end} out of bounds for len {}",
                text.len()
            );
            assert!(
                text.is_char_boundary(start),
                "span start {start} not char boundary"
            );
            assert!(
                text.is_char_boundary(end),
                "span end {end} not char boundary"
            );
        }
        for f in &decorations.line_fills {
            let r = f.range();
            assert!(r.start < r.end, "empty or inverted line_fill {r:?}");
            assert!(r.end <= text.len(), "line_fill {r:?} out of bounds");
            assert!(
                text.is_char_boundary(r.start),
                "line_fill start not char boundary"
            );
            assert!(
                text.is_char_boundary(r.end),
                "line_fill end not char boundary"
            );
        }
    }

    #[test]
    fn headings_style_levels_and_dim_hash_markers() {
        let theme = test_theme();
        let text = "# Title\n## Section\n### Sub\n#not-a-heading";
        let dec = parse_markdown_decorations(text, &theme);
        assert_valid_utf8_ranges(text, &dec);
        let flat = rune::text::flatten_spans(&dec.spans);

        let h1_marker = flat_span_at(&flat, 0).expect("h1 marker");
        assert_eq!(h1_marker.color, Some(theme.marker));
        assert_eq!(h1_marker.size, Some(COMPOSER_H1_SIZE));

        let h1_body = flat_span_at(&flat, 2).expect("h1 title");
        assert_eq!(h1_body.size, Some(COMPOSER_H1_SIZE));
        assert_eq!(h1_body.weight, Some(COMPOSER_HEADING_WEIGHT));
        assert_eq!(h1_body.color, Some(theme.heading));

        let h2_body = flat_span_at(&flat, text.find("Section").unwrap()).expect("h2 body");
        assert_eq!(h2_body.size, Some(COMPOSER_H2_SIZE));
        assert_eq!(h2_body.weight, Some(COMPOSER_HEADING_WEIGHT));

        let h3_body = flat_span_at(&flat, text.find("Sub").unwrap()).expect("h3 body");
        assert_eq!(h3_body.size, Some(COMPOSER_H3_SIZE));

        let not_heading = text.find("#not-a-heading").unwrap();
        assert!(
            flat_span_at(&flat, not_heading).is_none(),
            "#not-a-heading must remain plain text"
        );
    }

    #[test]
    fn inline_bold_italic_code_and_links_style_cleanly() {
        let theme = test_theme();
        let text = "Use **bold**, *italic*, `code()`, and [Unblock](https://unblock.dev) with snake_case_id and 2 * 3 * 4";
        let dec = parse_markdown_decorations(text, &theme);
        assert_valid_utf8_ranges(text, &dec);
        let flat = rune::text::flatten_spans(&dec.spans);

        let bold_marker = text.find("**bold**").unwrap();
        assert_eq!(
            flat_span_at(&flat, bold_marker).unwrap().color,
            Some(theme.marker)
        );
        let bold_text = flat_span_at(&flat, bold_marker + 2).unwrap();
        assert_eq!(bold_text.weight, Some(600.0));
        assert_eq!(bold_text.color, Some(theme.strong));

        let italic_marker = text.find("*italic*").unwrap();
        assert_eq!(
            flat_span_at(&flat, italic_marker).unwrap().color,
            Some(theme.marker)
        );
        assert!(flat_span_at(&flat, italic_marker + 1).unwrap().italic);

        let code_at = text.find("`code()`").unwrap();
        let code_tick = flat_span_at(&flat, code_at).unwrap();
        assert!(code_tick.mono);
        assert_eq!(code_tick.color, Some(theme.marker));
        let code_body = flat_span_at(&flat, code_at + 1).unwrap();
        assert!(code_body.mono);
        assert_eq!(code_body.color, Some(theme.code));
        assert_eq!(code_body.bg, Some(theme.inline_code_bg));

        let link_at = text.find("[Unblock]").unwrap();
        assert_eq!(
            flat_span_at(&flat, link_at).unwrap().color,
            Some(theme.marker)
        );
        let link_label = flat_span_at(&flat, link_at + 1).unwrap();
        assert_eq!(link_label.color, Some(theme.link));
        assert_eq!(link_label.underline, Some(theme.link_underline));
        let url_at = text.find("https://").unwrap();
        assert_eq!(
            flat_span_at(&flat, url_at).unwrap().color,
            Some(theme.marker)
        );

        let snake_at = text.find("case").unwrap();
        assert!(
            flat_span_at(&flat, snake_at).is_none(),
            "snake_case_id must not trigger italic"
        );
        let mult_at = text.find("3").unwrap();
        assert!(
            flat_span_at(&flat, mult_at).is_none(),
            "2 * 3 * 4 must not trigger italic"
        );
    }

    #[test]
    fn blockquotes_and_list_markers_style_with_inline_formatting() {
        let theme = test_theme();
        let text = "> quoted **text**\n- bullet item\n* star item\n1. ordered `item`";
        let dec = parse_markdown_decorations(text, &theme);
        assert_valid_utf8_ranges(text, &dec);
        let flat = rune::text::flatten_spans(&dec.spans);

        assert_eq!(flat_span_at(&flat, 0).unwrap().color, Some(theme.marker));
        assert_eq!(
            flat_span_at(&flat, text.find("quoted").unwrap())
                .unwrap()
                .color,
            Some(theme.quote)
        );
        assert_eq!(
            flat_span_at(&flat, text.find("text").unwrap())
                .unwrap()
                .weight,
            Some(600.0)
        );

        for needle in ["- bullet", "* star", "1. ordered"] {
            let at = text.find(needle).unwrap();
            let marker = flat_span_at(&flat, at).unwrap();
            assert_eq!(marker.color, Some(theme.list_marker));
            assert_eq!(marker.weight, Some(600.0));
        }

        let item_code = text.find("item`").unwrap();
        assert!(flat_span_at(&flat, item_code).unwrap().mono);
    }

    #[test]
    fn syntax_is_drawn_as_what_it_means_until_the_caret_is_in_it() {
        let theme = test_theme();
        let shown = |text: &str| {
            let caret = text.find('|').unwrap();
            let text = text.replacen('|', "", 1);
            let dec = parse_markdown_decorations(&text, &theme);
            let mut out = text.clone();
            let mut replaced = dec.replacements(caret, caret).collect::<Vec<_>>();
            replaced.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
            for (range, with) in replaced {
                out.replace_range(range, with);
            }
            out
        };
        for (typed, expected) in [
            ("- milk|", "• milk"),
            ("  * milk|", "  • milk"),
            ("1. first|", "1. first"),
            ("- [ ] milk\n- [x] eggs|", "☐ milk\n☑ eggs"),
            ("> said|", "said"),
            ("> |", ""),
            ("# Title\n|", "Title\n"),
            ("# Tit|le", "# Title"),
            ("**bold** *it* `code` ~~old~~ |", "bold it code old "),
            ("**bold|**", "**bold**"),
            ("[Unblock](https://unblock.dev) |", "Unblock "),
            ("2 * 3 * 4 a ~~ b|", "2 * 3 * 4 a ~~ b"),
            ("```\n- raw|", "```\n- raw"),
        ] {
            assert_eq!(shown(typed), expected, "{typed}");
        }
    }

    #[test]
    fn fenced_code_blocks_apply_line_fills_mono_and_syntax_highlighting() {
        let theme = test_theme();
        let text =
            "Intro\n```rust\nfn main() {\n    let x = 42;\n}\n```\n```\nplain **not bold**\n```";
        let dec = parse_markdown_decorations(text, &theme);
        assert_valid_utf8_ranges(text, &dec);
        assert_eq!(
            dec.line_fills.len(),
            2,
            "expected one LineFill per fenced code block"
        );

        let rust_start = text.find("```rust").unwrap();
        let rust_close_end = text.find("```\n```").unwrap() + 3;
        assert_eq!(dec.line_fills[0].range(), rust_start..rust_close_end);

        let flat = rune::text::flatten_spans(&dec.spans);
        assert_eq!(
            flat_span_at(&flat, rust_start).unwrap().color,
            Some(theme.marker)
        );
        assert!(flat_span_at(&flat, rust_start).unwrap().mono);
        let lang_at = text.find("rust").unwrap();
        assert_eq!(
            flat_span_at(&flat, lang_at).unwrap().color,
            Some(theme.fence_lang)
        );

        let fn_at = text.find("fn main").unwrap();
        let fn_span = flat_span_at(&flat, fn_at).expect("rust keyword highlighted");
        assert!(fn_span.mono);
        assert_eq!(
            fn_span.color,
            Some(theme.syntax.color(rune_kit::syntax::Syntax::Keyword))
        );

        let plain_bold = text.find("not bold").unwrap();
        let plain_span = flat_span_at(&flat, plain_bold).expect("unlabelled fence mono");
        assert!(plain_span.mono);
        assert_eq!(
            plain_span.weight, None,
            "markdown must not parse inside code fences"
        );
    }

    #[test]
    fn unclosed_fence_detection_controls_enter_behavior() {
        assert!(!cursor_in_unclosed_fence("", 0));
        assert!(!cursor_in_unclosed_fence("plain message", 13));
        assert!(!cursor_in_unclosed_fence("```inline```", 12));

        let open_header = "```rust";
        assert!(cursor_in_unclosed_fence(open_header, open_header.len()));
        assert!(!cursor_in_unclosed_fence(open_header, 0));

        let unclosed_body = "Intro\n```rust\nfn main() {";
        assert!(!cursor_in_unclosed_fence(unclosed_body, 3));
        assert!(cursor_in_unclosed_fence(unclosed_body, unclosed_body.len()));

        let closed = "```rust\nfn main() {}\n```";
        assert!(!cursor_in_unclosed_fence(closed, closed.len()));

        let closed_then_open = "```js\na()\n```\n~~~py\nx = 1";
        assert!(!cursor_in_unclosed_fence(closed_then_open, 7));
        assert!(cursor_in_unclosed_fence(
            closed_then_open,
            closed_then_open.len()
        ));

        let four_tick = "````md\n```rs\ncode\n```";
        assert!(cursor_in_unclosed_fence(four_tick, four_tick.len()));
    }

    #[test]
    fn shift_enter_continues_a_list_or_a_quote_until_an_empty_line() {
        let shift_enter = rune::KeyEvent {
            key: rune::Key::Enter,
            mods: rune::Mods {
                shift: true,
                ..Default::default()
            },
        };
        let after = |text: &str| {
            let mut edit = rune::TextEdit::default();
            let caret = text.find('|').unwrap();
            edit.insert(&text.replace('|', ""));
            edit.set_caret(caret);
            edit_code_block(&mut edit, &shift_enter, None).then(|| {
                let mut text = edit.text.clone();
                text.insert(edit.focus, '|');
                text
            })
        };
        for (before, expected) in [
            ("- milk|", "- milk\n- |"),
            ("Buy:\n  * milk|\nthanks", "Buy:\n  * milk\n  * |\nthanks"),
            ("9. nine|", "9. nine\n10. |"),
            ("1) café|", "1) café\n2) |"),
            ("- mi|lk", "- mi\n- |lk"),
            ("- [x] done|", "- [x] done\n- [ ] |"),
            ("- milk\n- |", "- milk\n|"),
            ("1. a\n2. |\nb", "1. a\n|\nb"),
            ("> said|", "> said\n> |"),
            ("> said\n> |", "> said\n|"),
            ("1. a\n   - b\n   - |", "1. a\n   - b\n2. |"),
        ] {
            assert_eq!(after(before).as_deref(), Some(expected), "{before}");
        }
        for plain in ["milk|", "-milk|", "2.5|", "|- milk", "```\n- a|"] {
            assert_eq!(after(plain), None, "{plain}");
        }
    }

    #[test]
    fn tab_moves_list_items_in_and_shift_tab_back_out() {
        let after = |text: &str, shift: bool| {
            let mut edit = rune::TextEdit::default();
            let anchor = text.find('|').unwrap();
            edit.insert(&text.replace('|', ""));
            let focus = text.rfind('|').unwrap();
            edit.set_selection(anchor, focus - usize::from(focus > anchor));
            let key = rune::KeyEvent {
                key: rune::Key::Tab,
                mods: rune::Mods {
                    shift,
                    ..Default::default()
                },
            };
            edit_code_block(&mut edit, &key, None).then(|| {
                let mut text = edit.text.clone();
                text.insert(edit.focus, '|');
                if edit.anchor != edit.focus {
                    text.insert(edit.anchor, '|');
                }
                text
            })
        };
        for (outer, inner) in [
            ("- a\n- b|", "- a\n  - b|"),
            ("- a\n- |", "- a\n  - |"),
            ("- a\n|- b", "- a\n  |- b"),
            ("1. a\n2. b|\n3. c", "1. a\n   1. b|\n3. c"),
            ("- a\n  1. x\n- b|", "- a\n  1. x\n  2. b|"),
            ("1. a\n   1. x\n2. b|", "1. a\n   1. x\n   2. b|"),
            ("- [ ] a\n- [x] b|", "- [ ] a\n  - [x] b|"),
            ("- a\n- b|\n  - c\n- d", "- a\n  - b|\n    - c\n- d"),
            ("- a\n- |b\n- c|\n- d", "- a\n  - |b\n  - c|\n- d"),
            ("- a\n  - b\n  - c|", "- a\n  - b\n    - c|"),
        ] {
            assert_eq!(after(outer, false).as_deref(), Some(inner), "{outer}");
            assert_eq!(after(inner, true).as_deref(), Some(outer), "{inner}");
        }
        let quote = "[Quote](un-citation://v1/here/t/m?text=-%20b&start=0&end=3&prefix=&suffix=)";
        let mut edit = rune::TextEdit::new("- a\n");
        edit.set_caret(4);
        citation::cite(&mut edit, quote, None);
        assert!(!nest_items(&mut edit, false));
        assert_eq!(edit.pills().count(), 1);

        assert_eq!(
            after("9. a\n   10. b|\n       - c", true).as_deref(),
            Some("9. a\n10. b|\n    - c")
        );
        for (still, shift) in [("- a|", false), ("- a\n  - b|", false), ("- a|", true)] {
            assert_eq!(after(still, shift).as_deref(), Some(still), "{still}");
        }
        for plain in ["milk|", "- a\nmilk|", "```\n- a\n- b|"] {
            assert_eq!(after(plain, false), None, "{plain}");
        }
    }

    #[test]
    fn markdown_cache_reuses_unchanged_text_and_handles_unicode() {
        let theme = test_theme();
        let mut cache = MarkdownCache::default();
        let sample = "# 🚀 **こんにちは** `日本語` [リンク](https://example.com)\n```rs\nlet s = \"🎉\";\n```";
        let first = cache.resolve(sample, &theme).clone();
        assert_valid_utf8_ranges(sample, &first);
        assert_eq!(cache.recomputes, 1);

        let second = cache.resolve(sample, &theme);
        assert_eq!(second.spans.len(), first.spans.len());
        assert_eq!(second.line_fills.len(), first.line_fills.len());
        assert_eq!(
            cache.recomputes, 1,
            "unchanged text must hit cache with zero recompute"
        );

        let edited = format!("{sample}\n> *more*");
        let third = cache.resolve(&edited, &theme);
        assert_valid_utf8_ranges(&edited, third);
        assert_eq!(cache.recomputes, 2);
    }
}
