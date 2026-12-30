use super::*;
use crate::images;
use rune_psychoscript::{Data, Press};

const GAP: f32 = 4.;
const SHOWN_MOST: usize = 6;
const INSET: f32 = 8.;
const CAPTION_GAP: f32 = 6.;
/// Under this width the controls are play, the seek bar and opening it larger.
const ROOMY: f32 = 300.;
const UNKNOWN: (u32, u32) = (16, 9);
/// How wide an image on its own is when it can't be drawn.
const BROKEN_WIDTH: f32 = 240.;

enum Source {
    Image(Option<rune::Image>),
    Video { key: String, path: PathBuf },
    /// Its file is on its way.
    Coming,
    /// A large video, which comes over once it is opened.
    Held,
}

struct Tile {
    index: f64,
    key: String,
    name: String,
    source: Source,
}

impl Tile {
    fn new(id: &str, item: &Data) -> Result<Self, String> {
        let text = |name: &str| item.get(name).as_str().map(str::to_owned);
        let path = text("path");
        let source = match (text("kind").as_deref(), path) {
            (_, None) if item.get("held").as_bool() == Some(true) => Source::Held,
            (_, None) => Source::Coming,
            (Some("video"), Some(path)) => {
                let path = PathBuf::from(path);
                if !path.is_absolute() {
                    return Err("Expected the absolute path of a video".into());
                }
                let revision = item.get("revision").as_f64().unwrap_or_default();
                Source::Video {
                    key: key_of(id, revision, &path),
                    path,
                }
            }
            (_, Some(path)) => {
                Source::Image(images::resolve_image(&path, text("cwd").as_deref()))
            }
        };
        Ok(Self {
            index: item.get("index").as_f64().unwrap_or_default(),
            key: text("key").ok_or("Missing the key of a tile")?,
            name: text("name").unwrap_or_default(),
            source,
        })
    }

    fn image(&self) -> Option<&rune::Image> {
        match &self.source {
            Source::Image(image) => image.as_ref().filter(|image| image.is_ready()),
            _ => None,
        }
    }

    fn broken(&self) -> bool {
        match &self.source {
            Source::Image(image) => image.as_ref().is_none_or(|image| image.error().is_some()),
            _ => false,
        }
    }

    fn size(&self) -> (f32, f32) {
        let (w, h) = match &self.source {
            Source::Video { key, .. } => SIZES.with_borrow(|sizes| sizes.get(key).copied()),
            _ => (self.image().and_then(rune::Image::size)).map(|[w, h]| (w, h)),
        }
        .unwrap_or(UNKNOWN);
        (w.max(1) as f32, h.max(1) as f32)
    }
}

/// What a block is drawn with, which the view makes.
struct Parts {
    face: El,
    badge: El,
    chip: El,
    chip_text: El,
    bar: El,
    play: El,
    pause: El,
    mute: El,
    unmute: El,
    larger: El,
    elapsed: El,
    length: El,
    caption: El,
    more: El,
    more_pill: El,
    more_text: El,
    broken: El,
}

fn with_text(text: &El, content: impl Into<String>) -> El {
    let mut text = text.clone();
    text.set_content(content.into());
    text
}

struct Block {
    tiles: Vec<Tile>,
    hidden: usize,
    parts: Parts,
    region: Rc<RetainedRegion>,
    open: Press,
    done: Color,
    left: Color,
    /// The most a file on its own is tall.
    height: f32,
    radius: f32,
    captions: bool,
}

impl Block {
    fn chip(&self, content: impl Into<String>) -> El {
        let text = with_text(&self.parts.chip_text, content);
        self.parts.chip.clone().child(text)
    }

    /// The name and the length at the foot of a tile, the name for the pointer or focus alone.
    fn foot(&self, name: Option<&str>, length: Option<f64>) -> El {
        rune::row()
            .pin(Some(INSET), None, Some(INSET), Some(INSET))
            .gap(INSET)
            .items_center()
            .child(
                rune::row()
                    .grow(1.)
                    .min_w(0.)
                    .children(name.map(|name| self.chip(name).group_opacity(0., 1.))),
            )
            .children(length.map(|length| self.chip(clock(length))))
    }

    /// A file that can't be drawn, with its name unless that is beneath it.
    fn broken(&self, picture: El, tile: &Tile, named: bool) -> El {
        let name = (named || !self.captions).then(|| with_text(&self.parts.caption, &tile.name));
        picture
            .center()
            .gap(CAPTION_GAP)
            .padding(INSET)
            .child(self.parts.broken.clone())
            .children(name)
    }

    fn opens(&self, on: El, tile: &Tile, media: Option<&str>) -> El {
        let (open, index) = (self.open.clone(), tile.index);
        let media = media.map(str::to_owned);
        on.on_press(move |window: &mut Window, tx: &mut Tx| {
            LENT.set(media.clone());
            pause_others(media.as_deref(), tx);
            open.run(window, tx, vec![("index", Data::Number(index))]);
        })
    }

    fn controls(&self, tile: &Tile, key: &str, open: &Recording, video: &Video, width: f32) -> El {
        let parts = &self.parts;
        let live = |button: &El| button.clone().disabled(false).focusable(true);
        let playing = open.is_playing();
        let toggled = key.to_owned();
        let play = live(if playing { &parts.pause } else { &parts.play })
            .on_press(move |_: &mut Window, tx: &mut Tx| toggle(&toggled, tx));
        let total = open.length();
        let at = open.at().clamp(0., total.max(0.));
        let played = if total > 0. { at / total } else { 0. };
        let roomy = width >= ROOMY;
        let sound = (roomy && video.has_sound() != Some(false)).then(|| {
            let silent = video.muted();
            let key = key.to_owned();
            live(if silent { &parts.unmute } else { &parts.mute }).on_press(
                move |_: &mut Window, tx: &mut Tx| {
                    with_open(&key, tx, |open| {
                        if let Media::Video(video) = &open.media {
                            video.set_muted(!silent);
                        }
                    });
                },
            )
        });
        parts
            .bar
            .clone()
            .pin(Some(INSET), None, Some(INSET), Some(INSET))
            .group_opacity(if playing { 0. } else { 1. }, 1.)
            .child(play)
            .children(roomy.then(|| with_text(&parts.elapsed, clock(at))))
            .child(rune::col().grow(1.).min_w(0.).child(track(
                key,
                line(played as f32, self.done, self.left),
                at,
                total,
                VIDEO_TRACK,
            )))
            .children(roomy.then(|| with_text(&parts.length, clock(total))))
            .children(sound)
            .child(self.opens(live(&parts.larger), tile, Some(key)))
    }

    /// `over` is how many more there are, which the tile stands for.
    fn tile(&self, tile: &Tile, (w, h): (f32, f32), named: bool, over: usize) -> El {
        let parts = &self.parts;
        let (natural_w, natural_h) = tile.size();
        let whole = bento::shows_whole(w, h, natural_w / natural_h);
        let fit = if whole { SurfaceFit::Fit } else { SurfaceFit::Fill };
        let picture = parts.face.clone().size(w, h);
        let host = rune::el().size(w, h).hover_group();
        let button = |on: El, label: String| {
            on.key(tile.key.clone())
                .role("button")
                .label(label)
                .focusable(true)
        };
        let named = named.then_some(tile.name.as_str());
        let covered = |host: El, picture: El| {
            let count = with_text(&parts.more_text, format!("+{over}"));
            let count = parts.more_pill.clone().child(count);
            let more = parts.more.clone().absolute(0., 0.).size(w, h).child(count);
            let label = format!("Open {} and {over} more", tile.name);
            host.child(self.opens(button(picture.child(more), label), tile, None))
        };
        let (key, path) = match &tile.source {
            Source::Coming | Source::Held if over > 0 => return covered(host, picture),
            Source::Held => {
                let picture = picture.center().child(parts.badge.clone());
                let picture = button(picture, format!("Open {}", tile.name));
                return host.child(self.opens(picture.child(self.foot(named, None)), tile, None));
            }
            Source::Coming => return host.child(picture.child(self.foot(named, None))),
            Source::Image(_) => {
                let picture = match tile.image() {
                    _ if tile.broken() => self.broken(picture, tile, named.is_some()),
                    Some(image) => picture.pixels_fit(image.pixels(), fit),
                    None => picture,
                };
                if over > 0 {
                    return covered(host, picture);
                }
                let picture = button(picture, format!("Open {}", tile.name));
                let picture = picture.child(self.foot(named, None));
                return host.child(self.opens(picture, tile, None));
            }
            Source::Video { key, path } => (key, path),
        };
        OPEN.with_borrow(|open| {
            let open = open.iter().find(|open| open.key == *key);
            let drawn = open.and_then(|open| match &open.media {
                Media::Video(video) if open.cover.is_none() => Some(video),
                Media::Still(video) => Some(video),
                _ => open.cover.as_ref(),
            });
            let picture = match drawn {
                Some(video) => video.draw(picture, fit),
                None => picture,
            };
            let host = held(host, key, path.clone(), self.region.clone(), load_still, false);
            let host = host.on_intersection(IntersectionSpec::new(), {
                let key = key.clone();
                move |_: &mut Window, seen, tx| {
                    if !seen.is_intersecting {
                        with_open(&key, tx, Recording::pause);
                    }
                    tx.live_only();
                }
            });
            if over > 0 {
                return covered(host, picture);
            }
            match open.map(|open| (open, &open.media)) {
                Some((open, Media::Video(video))) => {
                    let label = if open.is_playing() { "Pause" } else { "Play" };
                    let toggled = key.clone();
                    let picture = button(picture, format!("{label} {}", tile.name))
                        .on_press(move |_: &mut Window, tx: &mut Tx| toggle(&toggled, tx));
                    host.child(picture)
                        .child(self.controls(tile, key, open, video, w))
                }
                Some((_, Media::Failed)) => {
                    let picture = self.broken(picture, tile, named.is_some());
                    let picture = button(picture, format!("Open {}", tile.name));
                    host.child(self.opens(picture, tile, None))
                }
                _ => {
                    let toggled = key.clone();
                    let length = drawn.and_then(Video::length);
                    let picture = picture.center().child(parts.badge.clone());
                    let picture = button(picture, format!("Play {}", tile.name))
                        .on_press(move |_: &mut Window, tx: &mut Tx| toggle(&toggled, tx));
                    host.child(picture.child(self.foot(named, length)))
                }
            }
        })
    }

    fn draw(&self, width: f32) -> El {
        let caption = |tile: &Tile| {
            let named = self.captions && !tile.name.is_empty();
            named.then(|| with_text(&self.parts.caption, tile.name.clone()))
        };
        if let [tile] = &self.tiles[..] {
            let (natural_w, natural_h) = tile.size();
            let most = match tile.source {
                Source::Image(_) if tile.broken() => BROKEN_WIDTH,
                Source::Image(_) => natural_w,
                _ => f32::INFINITY,
            };
            let w = (self.height * natural_w / natural_h).min(width).min(most);
            let h = (w * natural_h / natural_w).max(1.);
            let caption = caption(tile);
            return rune::col()
                .w(if caption.is_some() { width } else { w })
                .gap(CAPTION_GAP)
                .child(self.framed((w, h)).child(self.tile(tile, (w, h), false, 0)))
                .children(caption);
        }
        let shapes: Vec<f32> = (self.tiles.iter())
            .map(|tile| tile.size().0 / tile.size().1)
            .collect();
        let frames = bento::frames(&shapes, width, GAP);
        let pair = self.captions && self.tiles.len() == 2;
        let last = self.tiles.len() - 1;
        let tiles = self.tiles.iter().zip(&frames).enumerate();
        let block = self.framed((width, bento::bottom(&frames))).children(
            tiles.map(|(index, (tile, frame))| {
                let over = if index == last { self.hidden } else { 0 };
                let size = (frame.w, frame.h);
                rune::el()
                    .absolute(frame.x, frame.y)
                    .size(frame.w, frame.h)
                    .clip_rounded(GAP)
                    .child(self.tile(tile, size, !pair, over))
            }),
        );
        let names = pair.then(|| {
            let beside = frames[0].y == frames[1].y;
            let under = self.tiles.iter().zip(&frames);
            let names = under.map(|(tile, frame)| {
                let w = if beside { frame.w } else { width };
                rune::row().w(w).children(caption(tile))
            });
            let names: Vec<El> = names.collect();
            if beside {
                rune::row().gap(GAP).children(names)
            } else {
                rune::col().gap(GAP).children(names)
            }
        });
        rune::col().gap(CAPTION_GAP).child(block).children(names)
    }

    fn framed(&self, (w, h): (f32, f32)) -> El {
        rune::el().size(w, h).clip_rounded(self.radius)
    }
}

/// The images and videos of a message as one block, which plays its videos in place. `onOpen` hears
/// which one to show larger, where a video goes on. The children are what it is drawn with,
/// in the order of `Parts`.
pub fn block() -> HostNode {
    HostNode::new("mediaBlock", |args| {
        let id = args.string("id").ok_or("Missing id")?.to_owned();
        let most = args.number("width").ok_or("Missing width")? as f32;
        let end = args.flag("end");
        let Some(Data::List(items)) = args.data("items") else {
            return Err("Expected the items to show".into());
        };
        let hidden = items.len().saturating_sub(SHOWN_MOST);
        let tiles = (items.iter().take(SHOWN_MOST))
            .map(|item| Tile::new(&id, item))
            .collect::<Result<Vec<_>, _>>()?;
        if tiles.is_empty() {
            return Err("Expected at least one item".into());
        }
        let [
            face,
            badge,
            chip,
            chip_text,
            bar,
            play,
            pause,
            mute,
            unmute,
            larger,
            elapsed,
            length,
            caption,
            more,
            more_pill,
            more_text,
            broken,
        ]: [El; 17] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected the parts a block is drawn with")?;
        let region = Rc::new(RetainedRegion::new());
        for tile in &tiles {
            if let Source::Video { key, .. } = &tile.source {
                move_to(key, &region);
            }
        }
        let block = Block {
            tiles,
            hidden,
            parts: Parts {
                face,
                badge,
                chip,
                chip_text,
                bar,
                play,
                pause,
                mute,
                unmute,
                larger,
                elapsed,
                length,
                caption,
                more,
                more_pill,
                more_text,
                broken,
            },
            region: region.clone(),
            open: args.press_later("onOpen").ok_or("Missing onOpen")?,
            done: args.palette("icon-strong").ok_or("Missing played color")?,
            left: args
                .palette("icon-weaker")
                .ok_or("Missing unplayed color")?,
            height: args.number("height").ok_or("Missing height")? as f32,
            radius: args.number("radius").ok_or("Missing radius")? as f32,
            captions: args.flag("captions"),
        };
        let key = format!("media-{id}");
        Ok(rune::col()
            .key(key.clone())
            .w_full()
            .retained(&region, move |_: &Window, cx| {
                let width = cx.layout_with(&key, |[_, _, w, _]| w.round());
                let width = width.filter(|w| *w > 0.).unwrap_or(most).min(most);
                let row = rune::row().w_full().child(block.draw(width));
                if end { row.justify_end() } else { row }
            }))
    })
    .props(|p| {
        matches!(
            p,
            "id" | "items" | "width" | "height" | "radius" | "end" | "captions" | "onOpen"
        )
    })
}
