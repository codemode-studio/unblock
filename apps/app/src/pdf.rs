use crate::window::Window;
use hayro::{
    PixmapSettings, RenderCache, RenderSettings,
    hayro_interpret::InterpreterSettings,
    hayro_syntax::{Pdf, page::Page},
    render,
    vello_cpu::{color::palette::css::WHITE, peniko::ImageAlphaType},
};
use rune::{El, Pixels, RetainedRegion, Tx};
use rune_psychoscript::HostNode;
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    panic::{AssertUnwindSafe, catch_unwind},
    path::{Path, PathBuf},
    rc::Rc,
    sync::mpsc::{Receiver, Sender, TryRecvError, channel},
    time::Duration,
};

const MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_PAGE_PIXELS: f32 = 6144.;
const PORTRAIT_WIDTH: f32 = 900.;
const GAP: f32 = 12.;
const NEARBY: usize = 1;
const STACK_BYTES: usize = 16 * 1024 * 1024;
const REDRAW: Duration = Duration::from_millis(16);

/// Pages to draw, the most wanted first, each with the pixels it takes per point.
type Wanted = Vec<(usize, f32)>;

enum Answer {
    Opened(Vec<[f32; 2]>),
    Drawn(usize, f32, Pixels),
}

/// A document on screen. Dropping it ends its thread.
struct Document {
    key: String,
    region: Rc<RetainedRegion>,
    asks: Sender<Wanted>,
    answers: Receiver<Answer>,
    pages: Vec<[f32; 2]>,
    failed: bool,
    width: f32,
    seen: BTreeSet<usize>,
    at: usize,
    asked: Wanted,
    drawn: BTreeMap<usize, (f32, Pixels)>,
    /// Only its first page is shown.
    cover: bool,
}

thread_local! {
    static OPEN: RefCell<Vec<Document>> = const { RefCell::new(Vec::new()) };
}

fn draw<'a>(page: &'a Page<'a>, cache: &RenderCache<'a>, scale: f32) -> Pixels {
    let (width, height) = page.render_dimensions();
    let scale = scale.min(MAX_PAGE_PIXELS / width.max(height));
    let pixmap = render(
        page,
        cache,
        &InterpreterSettings::default(),
        &RenderSettings::default(),
        &PixmapSettings {
            x_scale: scale,
            y_scale: scale,
            bg_color: WHITE,
        },
    );
    let (width, height) = (pixmap.width(), pixmap.height());
    Pixels::from_rgba(
        width.into(),
        height.into(),
        pixmap.take_rgba8(ImageAlphaType::AlphaPremultiplied),
    )
}

/// Reads the document and draws the pages asked for, until nobody waits for them. A document that
/// can't be read ends it early.
fn read(path: &Path, asks: &Receiver<Wanted>, answers: &Sender<Answer>) -> Option<()> {
    if std::fs::metadata(path).ok()?.len() > MAX_FILE_BYTES {
        return None;
    }
    let pdf = Pdf::new(std::fs::read(path).ok()?).ok()?;
    let sizes = pdf
        .pages()
        .iter()
        .map(|page| {
            let (width, height) = page.render_dimensions();
            [width, height]
        })
        .collect::<Vec<_>>();
    let usable = |side: &f32| side.is_finite() && *side >= 1.;
    if sizes.is_empty() || !sizes.iter().flatten().all(usable) {
        return None;
    }
    answers.send(Answer::Opened(sizes)).ok()?;
    let cache = RenderCache::new();
    while let Ok(mut wanted) = asks.recv() {
        loop {
            while let Ok(newer) = asks.try_recv() {
                wanted = newer;
            }
            if wanted.is_empty() {
                break;
            }
            let (index, scale) = wanted.remove(0);
            let page = catch_unwind(AssertUnwindSafe(|| {
                draw(&pdf.pages()[index], &cache, scale)
            }))
            .unwrap_or_default();
            answers.send(Answer::Drawn(index, scale, page)).ok()?;
        }
    }
    Some(())
}

impl Document {
    fn open(
        key: String,
        path: PathBuf,
        region: Rc<RetainedRegion>,
        width: f32,
        cover: bool,
    ) -> Self {
        let (asks, asked) = channel();
        let (done, answers) = channel();
        let started = std::thread::Builder::new()
            .name("pdf".into())
            .stack_size(STACK_BYTES)
            .spawn(move || catch_unwind(AssertUnwindSafe(|| read(&path, &asked, &done))));
        Self {
            key,
            region,
            asks,
            answers,
            pages: Vec::new(),
            failed: started.is_err(),
            width,
            seen: BTreeSet::new(),
            at: 0,
            asked: Wanted::new(),
            drawn: BTreeMap::new(),
            cover,
        }
    }

    /// How many points a point of the document takes, so its widest page fits.
    fn scale(&self) -> f32 {
        let widest = self
            .pages
            .iter()
            .map(|[width, _]| *width)
            .fold(1., f32::max);
        let wide = self.pages.iter().any(|[width, height]| width > height);
        let width = if wide {
            self.width
        } else {
            self.width.min(PORTRAIT_WIDTH)
        };
        width / widest
    }

    fn near(&self) -> impl Iterator<Item = usize> + use<> {
        let first = self.seen.first().map_or(self.at, |first| *first);
        let last = self.seen.last().map_or(self.at, |last| *last);
        first.saturating_sub(NEARBY)..(last + NEARBY + 1).min(self.pages.len())
    }

    fn ask(&mut self, pixels_per_point: f32) {
        let scale = self.scale() * pixels_per_point;
        let mut wanted = self
            .near()
            .filter(|page| self.drawn.get(page).is_none_or(|(at, _)| *at != scale))
            .map(|page| (page, scale))
            .collect::<Wanted>();
        wanted.sort_by_key(|(page, _)| (!self.seen.contains(page), page.abs_diff(self.at)));
        if wanted != self.asked {
            self.asked.clone_from(&wanted);
            let _ = self.asks.send(wanted);
        }
    }

    fn receive(&mut self, answer: Answer) {
        match answer {
            Answer::Opened(mut pages) => {
                if self.cover {
                    pages.truncate(1);
                }
                self.pages = pages;
            }
            Answer::Drawn(page, scale, pixels) => {
                self.asked.retain(|asked| *asked != (page, scale));
                self.drawn.insert(page, (scale, pixels));
                let near = self.near().collect::<BTreeSet<_>>();
                self.drawn.retain(|page, _| near.contains(page));
            }
        }
    }

    fn poll(&mut self, tx: &mut Tx) {
        loop {
            let waiting = !self.failed && (self.pages.is_empty() || !self.asked.is_empty());
            let answer = if cfg!(test) && waiting {
                self.answers.recv().map_err(|_| TryRecvError::Disconnected)
            } else {
                self.answers.try_recv()
            };
            match answer {
                Ok(answer) => self.receive(answer),
                Err(TryRecvError::Disconnected) if !self.failed => self.failed = true,
                Err(_) => break,
            }
            tx.invalidate_region(self.region.token());
        }
        if self.failed {
            return;
        }
        if !self.pages.is_empty() {
            self.ask(tx.scale());
        }
        if self.pages.is_empty() || !self.asked.is_empty() {
            tx.wake_after(REDRAW);
        }
    }

    fn page(&self, index: usize, sheet: &El) -> El {
        let [width, height] = self.pages[index].map(|side| (side * self.scale()).round());
        let key = self.key.clone();
        let sheet = sheet
            .clone()
            .key(format!("pdf-page-{}", index + 1))
            .w(width)
            .h(height)
            .role("img")
            .label(format!("Page {} of {}", index + 1, self.pages.len()))
            .on_visible(move |_: &mut Window, visible, tx| {
                OPEN.with_borrow_mut(|open| {
                    let Some(open) = open.iter_mut().find(|open| open.key == key) else {
                        return;
                    };
                    if visible {
                        open.at = index;
                        open.seen.insert(index);
                    } else {
                        open.seen.remove(&index);
                    }
                });
                tx.wake_after(Duration::ZERO);
                tx.live_only();
            });
        match self.drawn.get(&index) {
            Some((_, pixels)) => sheet.pixels(pixels),
            None => sheet,
        }
    }
}

pub fn poll(tx: &mut Tx) {
    OPEN.with_borrow_mut(|open| {
        for open in open {
            open.poll(tx);
        }
    });
}

/// The pages of the PDF at `path` in a column `width` wide, each drawn when it is about to show.
/// The children are the sheet behind a page and what to show when the file can't be read. A `cover`
/// is its first page alone.
pub fn pages() -> HostNode {
    HostNode::new("pdfPages", |args| {
        let [sheet, fallback]: [El; 2] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected a sheet and a fallback")?;
        let path = PathBuf::from(args.string("path").ok_or("Missing path")?);
        if !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) {
            return Err("Expected the absolute path of a PDF".into());
        }
        let width = args.number("width").ok_or("Missing width")? as f32;
        let cover = args.flag("cover");
        let id = args.string("id").unwrap_or_default();
        let revision = args.number("revision").unwrap_or_default();
        let key = format!("pdf-{id}-{revision}-{}", path.display());
        let region = Rc::new(RetainedRegion::new());
        OPEN.with_borrow_mut(|open| {
            if let Some(open) = open.iter_mut().find(|open| open.key == key) {
                open.region = region.clone();
                open.width = width;
            }
        });
        let (mounted, unmounted, host) = (key.clone(), key.clone(), region.clone());
        Ok(rune::col()
            .key(key.clone())
            .w_full()
            .on_mount(move |_: &mut Window, tx: &mut Tx| {
                OPEN.with_borrow_mut(|open| {
                    open.retain(|open| open.key != mounted);
                    open.push(Document::open(
                        mounted.clone(),
                        path.clone(),
                        host.clone(),
                        width,
                        cover,
                    ));
                });
                tx.wake_after(Duration::ZERO);
                tx.live_only();
            })
            .on_unmount(move |_: &mut Window, tx: &mut Tx| {
                OPEN.with_borrow_mut(|open| open.retain(|open| open.key != unmounted));
                tx.live_only();
            })
            .retained(&region, move |_: &Window, _| {
                OPEN.with_borrow(|open| {
                    let Some(open) = open.iter().find(|open| open.key == key) else {
                        return rune::el();
                    };
                    if open.failed {
                        return fallback.clone();
                    }
                    rune::col()
                        .w_full()
                        .items_center()
                        .gap(GAP)
                        .children((0..open.pages.len()).map(|index| open.page(index, &sheet)))
                })
            }))
    })
    .props(|p| matches!(p, "id" | "path" | "revision" | "width" | "cover"))
}
