#[cfg(target_os = "linux")]
use crate::film::Film;
use crate::window::Window;
use rune::{
    AudioClip, AudioClipPlayer, AudioOutputSpec, Color, El, IntersectionSpec, Key, KeyEvent, Phase,
    Player, PlayerState, RetainedRegion, SampleFormat, SurfaceFit, Tx, WaveformConfig,
    WaveformMipmap,
};
use rune_psychoscript::{HostNode, NodeArgs, spawn_blocking};
use std::{
    cell::RefCell,
    collections::HashMap,
    path::{Path, PathBuf},
    rc::Rc,
    sync::mpsc::{Receiver, TryRecvError, channel},
    time::Duration,
};

mod bento;
mod block;

pub use block::block;

const MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;
const REDRAW: Duration = Duration::from_millis(33);
const BAR: f32 = 2.;
const BAR_PITCH: f32 = 4.;
const TRACK: f32 = 48.;
const VIDEO_TRACK: f32 = 28.;
const VIDEO_KNOB: f32 = 10.;
const VIDEO_CONTROLS: f32 = 44.;
const KEY_STEP: f64 = 5.;

type Decoded = (AudioClip, WaveformMipmap);

enum Media {
    Loading(Receiver<Option<Decoded>>),
    Audio {
        clip: AudioClip,
        waveform: WaveformMipmap,
        peak: f32,
        player: Option<AudioClipPlayer>,
    },
    Video(Video),
    /// A video that is only looked at.
    Still(Video),
    Failed,
}

/// A video the system plays, or one it can't that Unblock plays itself.
enum Video {
    System(Player),
    #[cfg(target_os = "linux")]
    Own(Film),
}

/// `$system` for the system's player and `$own` for ours.
macro_rules! either {
    ($video:expr, $system:ident => $first:expr, $own:ident => $second:expr) => {
        match $video {
            Video::System($system) => $first,
            #[cfg(target_os = "linux")]
            Video::Own($own) => $second,
        }
    };
}

impl Video {
    fn state(&self) -> PlayerState {
        either!(self, it => it.state(), it => it.state())
    }

    /// Whether it can't be shown. GStreamer plays the sound of a video whose picture it can't decode,
    /// and has the picture's size by the time it has read the file.
    fn has_failed(&self) -> bool {
        matches!(self.state(), PlayerState::Failed(_))
            || cfg!(target_os = "linux") && self.has_sound().is_some() && self.size().is_none()
    }

    fn is_playing(&self) -> bool {
        either!(self, it => it.is_playing(), it => it.is_playing())
    }

    fn is_seeking(&self) -> bool {
        either!(self, it => it.is_seeking(), it => it.is_seeking())
    }

    fn length(&self) -> Option<f64> {
        either!(self, it => it.duration(), it => it.length())
    }

    fn time(&self) -> f64 {
        either!(self, it => it.time(), it => it.time())
    }

    fn size(&self) -> Option<(u32, u32)> {
        either!(self, it => it.natural_size(), it => it.size())
    }

    fn has_sound(&self) -> Option<bool> {
        either!(self, it => it.has_sound(), it => it.has_sound())
    }

    fn muted(&self) -> bool {
        either!(self, it => it.muted(), it => it.muted())
    }

    fn set_muted(&self, muted: bool) {
        either!(self, it => it.set_muted(muted), it => it.set_muted(muted));
    }

    fn seek(&self, seconds: f64) {
        either!(self, it => it.seek(seconds), it => it.seek(seconds));
    }

    fn drag(&self, seconds: f64) {
        either!(self, it => it.seek_fast(seconds), it => it.seek(seconds));
    }

    fn pause(&self) {
        either!(self, it => it.pause(), it => it.pause());
    }

    fn play(&self) {
        either!(
            self,
            it => {
                if it.state() == PlayerState::Ended {
                    it.seek(0.);
                }
                it.play();
            },
            it => it.play()
        );
    }

    fn draw(&self, on: El, fit: SurfaceFit) -> El {
        either!(self, it => on.video(it, fit), it => on.native_surface(it.surface(), fit))
    }

    /// What plays the video at `path` in place of this one, which can't.
    fn instead(&self, path: &Path, still: bool) -> Option<Self> {
        #[cfg(target_os = "linux")]
        if matches!(self, Self::System(_)) {
            return Some(Self::Own(Film::open(path, still)));
        }
        let _ = (path, still);
        None
    }
}

/// A recording on screen. Dropping it stops its sound.
struct Recording {
    key: String,
    path: PathBuf,
    region: Rc<RetainedRegion>,
    media: Media,
    dragged: Option<f64>,
    playing: bool,
    /// Where it goes once it is ready, and whether it plays from there.
    start: Option<(f64, bool)>,
    /// The picture shown until the video that takes its place has one.
    cover: Option<Video>,
    /// The recording that lent it its video, which gets it back.
    lender: Option<String>,
}

thread_local! {
    static OPEN: RefCell<Vec<Recording>> = const { RefCell::new(Vec::new()) };
    /// The sizes of the videos seen, so that one scrolled back to takes its place at once.
    static SIZES: RefCell<HashMap<String, (u32, u32)>> = RefCell::default();
    /// The recording whose video goes on in the player that opens next.
    static LENT: RefCell<Option<String>> = const { RefCell::new(None) };
}

fn decode(path: &Path) -> Option<Decoded> {
    if std::fs::metadata(path).ok()?.len() > MAX_FILE_BYTES {
        return None;
    }
    let clip = AudioClip::from_file(path).ok()?;
    let waveform = WaveformMipmap::from_pcm_f32(
        clip.sample_rate(),
        clip.channels(),
        clip.samples(),
        WaveformConfig::new(),
    )
    .ok()?;
    Some((clip, waveform))
}

fn load(path: PathBuf) -> Media {
    let (done, loaded) = channel();
    spawn_blocking(move || {
        let _ = done.send(decode(&path));
    });
    Media::Loading(loaded)
}

fn load_video(path: &Path) -> Media {
    open_video(path, false).map_or(Media::Failed, Media::Video)
}

fn load_still(path: &Path) -> Media {
    open_video(path, true).map_or(Media::Failed, Media::Still)
}

fn open_video(path: &Path, still: bool) -> Option<Video> {
    if !path.is_file() {
        return None;
    }
    // GStreamer loses a WebM's length and place when it seeks.
    #[cfg(target_os = "linux")]
    if path
        .extension()
        .is_some_and(|kind| kind.eq_ignore_ascii_case("webm"))
    {
        return Some(Video::Own(Film::open(path, still)));
    }
    let _ = still;
    let video = Player::file(path);
    video.set_muted(false);
    video.preload();
    Some(Video::System(video))
}

fn ready((clip, waveform): Decoded) -> Media {
    let peak = waveform
        .levels()
        .last()
        .into_iter()
        .flat_map(|level| level.bins())
        .fold(0_f32, |peak, bin| peak.max(bin.peak()));
    Media::Audio {
        clip,
        waveform,
        peak,
        player: None,
    }
}

/// Whether it has been heard to its end. PulseAudio goes on draining for up to two seconds after.
fn heard_out(sound: &AudioClipPlayer) -> bool {
    sound.frame_position() >= sound.total_frames()
}

impl Recording {
    fn new(key: String, path: PathBuf, region: Rc<RetainedRegion>, media: Media) -> Self {
        Self {
            key,
            path,
            region,
            media,
            dragged: None,
            playing: false,
            start: None,
            cover: None,
            lender: None,
        }
    }

    /// Trades videos with `other`, each going on from where it was.
    fn trade(&mut self, other: &mut Self) {
        std::mem::swap(&mut self.media, &mut other.media);
        std::mem::swap(&mut self.start, &mut other.start);
        std::mem::swap(&mut self.cover, &mut other.cover);
    }

    /// Makes a video that is only looked at one that plays.
    fn rouse(&mut self) {
        if !matches!(self.media, Media::Still(_)) {
            return;
        }
        self.media = match std::mem::replace(&mut self.media, Media::Failed) {
            #[cfg(target_os = "linux")]
            Media::Still(still @ Video::Own(_)) => {
                self.cover = Some(still);
                Media::Video(Video::Own(Film::open(&self.path, false)))
            }
            Media::Still(video) => Media::Video(video),
            media => media,
        };
        self.start = Some((0., false));
    }

    /// Goes where it is to start, once it can.
    fn begin(&mut self) {
        let Media::Video(video) = &self.media else {
            return;
        };
        if video.state() == PlayerState::Loading {
            return;
        }
        if let Some((at, plays)) = self.start.take() {
            if at > 0. {
                video.seek(at);
            }
            if plays {
                video.play();
            }
        }
        if video.size().is_some() && !video.is_seeking() {
            self.cover = None;
        }
    }

    fn is_playing(&self) -> bool {
        if let Some((_, plays)) = self.start {
            return plays;
        }
        match &self.media {
            Media::Audio { player, .. } => (player.as_ref())
                .is_some_and(|player| player.is_playing() && !heard_out(player)),
            Media::Video(video) => video.is_playing(),
            _ => false,
        }
    }

    /// The sound, opened the first time it is needed: an open one holds the machine's output.
    fn sound(&mut self) -> Option<&AudioClipPlayer> {
        if let Media::Audio {
            clip,
            player: player @ None,
            ..
        } = &mut self.media
        {
            let name = self.path.file_name().unwrap_or_default().to_string_lossy();
            let spec = AudioOutputSpec::new(SampleFormat::F32, clip.sample_rate(), clip.channels())
                .app_name("Unblock")
                .stream_name(name);
            let open = if cfg!(test) {
                AudioClipPlayer::open_silent_with_spec
            } else {
                AudioClipPlayer::open_with_spec
            };
            match open(clip.clone(), spec) {
                Ok(opened) => *player = Some(opened),
                Err(_) => self.media = Media::Failed,
            }
        }
        match &self.media {
            Media::Audio { player, .. } => player.as_ref(),
            _ => None,
        }
    }

    fn length(&self) -> f64 {
        match &self.media {
            Media::Audio { clip, .. } => clip.duration().as_secs_f64(),
            Media::Video(video) => video.length().unwrap_or_default(),
            _ => 0.,
        }
    }

    fn at(&self) -> f64 {
        let waits = self.dragged.or(self.start.map(|(at, _)| at));
        waits.unwrap_or_else(|| match &self.media {
            Media::Audio {
                player: Some(player),
                ..
            } => player.frame_position() as f64 / f64::from(player.sample_rate()),
            Media::Video(video) => video.time(),
            _ => 0.,
        })
    }

    fn seek(&mut self, seconds: f64) {
        let to = seconds.clamp(0., self.length());
        if let Some((at, _)) = &mut self.start {
            *at = to;
            return;
        }
        if let Media::Video(video) = &self.media {
            video.seek(to);
        } else if let Some(sound) = self.sound() {
            sound.seek(Duration::from_secs_f64(to));
        }
    }

    fn drag(&mut self, to: f64) {
        self.dragged = Some(to);
        if let Media::Video(video) = &self.media
            && !video.is_seeking()
        {
            video.drag(to);
        }
    }

    fn pause(&mut self) {
        if let Some((_, plays)) = &mut self.start {
            *plays = false;
        }
        match &self.media {
            Media::Audio {
                player: Some(player),
                ..
            } => player.pause(),
            Media::Video(video) => video.pause(),
            _ => {}
        }
    }

    fn play(&mut self) {
        if let Some((_, plays)) = &mut self.start {
            *plays = true;
            self.begin();
        } else if let Media::Video(video) = &self.media {
            video.play();
        } else if let Some(sound) = self.sound() {
            if heard_out(sound) {
                sound.stop();
            }
            sound.play();
        }
    }

    fn redraw(&self, tx: &mut Tx) {
        tx.retained_only(self.region.token());
        tx.wake_after(REDRAW);
    }
}

fn with_open(key: &str, tx: &mut Tx, change: impl FnOnce(&mut Recording)) {
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open.iter_mut().find(|open| open.key == key) {
            change(open);
            open.redraw(tx);
        }
    });
}

/// Pauses what plays, but for the recording with `key`.
fn pause_others(key: Option<&str>, tx: &mut Tx) {
    OPEN.with_borrow_mut(|open| {
        let others = open.iter_mut().filter(|open| Some(&*open.key) != key);
        for open in others.filter(|open| open.is_playing()) {
            open.pause();
            open.redraw(tx);
        }
    });
}

/// Plays or pauses the recording with `key`. Only one plays at a time.
fn toggle(key: &str, tx: &mut Tx) {
    OPEN.with_borrow_mut(|open| {
        let play = open
            .iter()
            .any(|open| open.key == key && !open.is_playing());
        for open in open.iter_mut() {
            if play && open.key == key {
                open.rouse();
                open.play();
            } else {
                open.pause();
            }
            open.redraw(tx);
        }
    });
}

fn is_space(event: &KeyEvent) -> bool {
    matches!(&event.key, Key::Text(text) if text == " ")
}

fn poll_one(open: &mut Recording, tx: &mut Tx) {
    if let Media::Loading(loaded) = &open.media {
        let loaded = if cfg!(test) {
            loaded.recv().map_err(|_| TryRecvError::Disconnected)
        } else {
            loaded.try_recv()
        };
        open.media = match loaded {
            Err(TryRecvError::Empty) => return tx.wake_after(REDRAW),
            Ok(Some(decoded)) => ready(decoded),
            Ok(None) | Err(TryRecvError::Disconnected) => Media::Failed,
        };
        tx.invalidate_region(open.region.token());
    }
    let mut changing = open.is_playing();
    let still = matches!(open.media, Media::Still(_));
    if let Media::Video(video) | Media::Still(video) = &open.media {
        if video.has_failed() {
            open.media = match video.instead(&open.path, still) {
                Some(video) if still => Media::Still(video),
                Some(video) => Media::Video(video),
                None => Media::Failed,
            };
            changing = true;
        } else {
            changing |= video.state() == PlayerState::Loading || video.is_seeking();
        }
    }
    open.begin();
    if let Media::Video(video) | Media::Still(video) = &open.media
        && let Some(size) = video.size()
    {
        SIZES.with_borrow_mut(|sizes| sizes.insert(open.key.clone(), size));
    }
    if changing || open.playing {
        tx.invalidate_region(open.region.token());
    }
    if changing {
        tx.wake_after(REDRAW);
    }
    open.playing = changing;
}

pub fn poll(tx: &mut Tx) {
    OPEN.with_borrow_mut(|open| {
        for open in open {
            poll_one(open, tx);
        }
    });
}

fn clock(seconds: f64) -> String {
    let seconds = seconds as u64;
    let (hours, minutes, seconds) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    if hours > 0 {
        format!("{hours}:{minutes:02}:{seconds:02}")
    } else {
        format!("{minutes}:{seconds:02}")
    }
}

fn bars(waveform: Option<(WaveformMipmap, f32)>, played: f32, done: Color, left: Color) -> El {
    rune::canvas_with(move |[w, h], _| {
        let count = ((w + BAR_PITCH - BAR) / BAR_PITCH).max(1.) as usize;
        let levels = waveform.as_ref().map(|(waveform, peak)| {
            let bins = waveform.query_range(0, waveform.total_frames(), count);
            bins.into_iter()
                .map(|bin| bin.peak() / peak.max(f32::EPSILON))
                .collect::<Vec<_>>()
        });
        (0..count).fold(rune::Shape::new(), |shape, index| {
            let level = levels.as_ref().map_or(0., |levels| levels[index]);
            let tall = (level * h).clamp(BAR, h);
            let x = index as f32 * BAR_PITCH;
            let color = if (x + BAR / 2.) / w < played {
                done
            } else {
                left
            };
            shape.rounded_rect([x, (h - tall) / 2., BAR, tall], BAR / 2., color)
        })
    })
}

fn line(played: f32, done: Color, left: Color) -> El {
    rune::canvas_with(move |[w, h], _| {
        let at = VIDEO_KNOB / 2. + (w - VIDEO_KNOB) * played;
        let y = (h - BAR_PITCH) / 2.;
        rune::Shape::new()
            .rounded_rect([0., y, w, BAR_PITCH], BAR_PITCH / 2., left)
            .rounded_rect([0., y, at, BAR_PITCH], BAR_PITCH / 2., done)
            .rounded_rect(
                [
                    at - VIDEO_KNOB / 2.,
                    (h - VIDEO_KNOB) / 2.,
                    VIDEO_KNOB,
                    VIDEO_KNOB,
                ],
                VIDEO_KNOB / 2.,
                done,
            )
    })
}

fn track(key: &str, drawn: El, at: f64, total: f64, height: f32) -> El {
    let track = rune::el()
        .key("player-seek")
        .w_full()
        .h(height)
        .child(drawn.w_full().h(height));
    if total <= 0. {
        return track;
    }
    let (dragged, pressed) = (key.to_owned(), key.to_owned());
    track
        .role("slider")
        .label("Position")
        .range_value(at, 0., total)
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .on_drag(move |_: &mut Window, drag, tx| {
            let to = f64::from((drag.x / drag.w).clamp(0., 1.)) * total;
            with_open(&dragged, tx, |open| match drag.phase {
                Phase::Up => {
                    open.dragged = None;
                    if !drag.cancelled() {
                        open.seek(to);
                    } else if matches!(open.media, Media::Video(_)) {
                        open.seek(f64::from(drag.data));
                    }
                }
                phase => {
                    if phase == Phase::Down {
                        drag.data = open.at() as f32;
                    }
                    open.drag(to);
                }
            });
        })
        .on_key(move |_: &mut Window, event, tx| {
            if is_space(event) && !tx.key_repeat() {
                toggle(&pressed, tx);
                return true;
            }
            let by = match event.key {
                Key::Left => -KEY_STEP,
                Key::Right => KEY_STEP,
                _ => return false,
            };
            with_open(&pressed, tx, |open| open.seek(open.at() + by));
            true
        })
}

fn key_prefix(id: &str) -> String {
    format!("player-{id}-")
}

fn key_of(id: &str, revision: f64, path: &Path) -> String {
    format!("{}{revision}-{}", key_prefix(id), path.display())
}

/// Has the recording with `key`, if it is open, redraw in `region`.
fn move_to(key: &str, region: &Rc<RetainedRegion>) {
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open.iter_mut().find(|open| open.key == key) {
            open.region = region.clone();
        }
    });
}

/// `on` with the recording at `path` open for as long as it is on screen. One that `borrows` goes on
/// with the video that was lent, and gives it back.
fn held(
    on: El,
    key: &str,
    path: PathBuf,
    region: Rc<RetainedRegion>,
    load: impl Fn(&Path) -> Media + 'static,
    borrows: bool,
) -> El {
    let (mounted, unmounted) = (key.to_owned(), key.to_owned());
    on.key(key)
        .on_mount(move |_: &mut Window, tx: &mut Tx| {
            let lender = if borrows { LENT.take() } else { None };
            OPEN.with_borrow_mut(|open| {
                open.retain(|open| open.key != mounted);
                let lender = open
                    .iter_mut()
                    .find(|open| lender.as_ref() == Some(&open.key) && open.path == path);
                let media = match lender {
                    Some(_) => load_still(&path),
                    None => load(&path),
                };
                let mut recording =
                    Recording::new(mounted.clone(), path.clone(), region.clone(), media);
                if let Some(lender) = lender {
                    recording.trade(lender);
                    recording.lender = Some(lender.key.clone());
                    lender.redraw(tx);
                }
                open.push(recording);
            });
            tx.wake_after(Duration::ZERO);
            tx.live_only();
        })
        .on_unmount(move |_: &mut Window, tx: &mut Tx| {
            OPEN.with_borrow_mut(|open| {
                let Some(at) = open.iter().position(|open| open.key == unmounted) else {
                    return;
                };
                let mut closed = open.remove(at);
                if let Some(lender) = open.iter_mut().find(|open| closed.lender.as_ref() == Some(&open.key)) {
                    closed.pause();
                    lender.trade(&mut closed);
                    lender.redraw(tx);
                }
            });
            tx.live_only();
        })
}

/// The recording a node draws, opened while it is on screen.
struct Shown {
    key: String,
    path: PathBuf,
    region: Rc<RetainedRegion>,
    done: Color,
    left: Color,
}

impl Shown {
    fn new(args: &NodeArgs) -> Result<Self, String> {
        let path = PathBuf::from(args.string("path").ok_or("Missing path")?);
        if !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) {
            return Err("Expected the absolute path of a recording".into());
        }
        let revision = args.number("revision").unwrap_or_default();
        let id = args.string("id").unwrap_or_default();
        let key = key_of(id, revision, &path);
        let region = Rc::new(RetainedRegion::new());
        move_to(&key, &region);
        Ok(Self {
            key,
            path,
            region,
            done: args.palette("icon-strong").ok_or("Missing played color")?,
            left: args
                .palette("icon-weaker")
                .ok_or("Missing unplayed color")?,
        })
    }

    fn button(&self, button: El) -> El {
        let key = self.key.clone();
        button
            .disabled(false)
            .focusable(true)
            .on_press(move |_: &mut Window, tx: &mut Tx| toggle(&key, tx))
    }

    fn open(
        self,
        load: impl Fn(&Path) -> Media + 'static,
        borrows: bool,
        draw: impl Fn(Option<&Recording>, &str) -> El + 'static,
    ) -> El {
        let Self {
            key,
            path,
            region,
            ..
        } = self;
        held(rune::col().w_full(), &key, path, region.clone(), load, borrows)
            .retained(&region, move |_: &Window, _| {
                OPEN.with_borrow(|open| draw(open.iter().find(|open| open.key == key), &key))
            })
    }
}

/// A player for the recording at `path`, made of its children: the play and pause buttons, the
/// labels for the time played and the length, and what to show when it can't be played here.
pub fn audio() -> HostNode {
    HostNode::new("audioPlayer", |args| {
        let [play, pause, elapsed, length, fallback]: [El; 5] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected play, pause, elapsed, length and fallback")?;
        let shown = Shown::new(args)?;
        let (play, pause) = (shown.button(play), shown.button(pause));
        let (done, left) = (shown.done, shown.left);
        let draw = move |open: Option<&Recording>, key: &str| {
            let waveform = match open.map(|open| &open.media) {
                Some(Media::Failed) => return fallback.clone(),
                Some(Media::Audio { waveform, peak, .. }) => Some((waveform.clone(), *peak)),
                _ => None,
            };
            let loaded = waveform.is_some();
            let total = open.map_or(0., Recording::length);
            let at = open.map_or(0., Recording::at).min(total);
            let played = if total > 0. { at / total } else { 0. };
            let (mut elapsed, mut length) = (elapsed.clone(), length.clone());
            elapsed.set_content(clock(at));
            length.set_content(if loaded { clock(total) } else { String::new() });
            let playing = open.is_some_and(Recording::is_playing);
            rune::row().w_full().gap(12.).items_start().children([
                rune::row().h(TRACK).items_center().child(if playing {
                    pause.clone()
                } else {
                    play.clone()
                }),
                rune::col().grow(1.).min_w(0.).gap(4.).children([
                    track(
                        key,
                        bars(waveform, played as f32, done, left),
                        at,
                        total,
                        TRACK,
                    ),
                    rune::row()
                        .w_full()
                        .justify_between()
                        .children([elapsed, length]),
                ]),
            ])
        };
        Ok(shown.open(|path| load(path.to_owned()), false, draw))
    })
    .props(|p| matches!(p, "id" | "path" | "revision"))
}

/// The size of a picture of `natural` size in the space left above the controls.
fn fitted(natural: (u32, u32), width: f32, height: f32) -> (f32, f32) {
    let (w, h) = (natural.0.max(1) as f32, natural.1.max(1) as f32);
    let scale = (width / w).min((height - VIDEO_CONTROLS).max(1.) / h);
    ((w * scale).round(), (h * scale).round())
}

/// The video at `path` fitted in `width` by `height`, over its controls. The children are the
/// play, pause, mute and unmute buttons, the labels for the time played and the length, and what
/// to show when it can't be played here.
pub fn video() -> HostNode {
    HostNode::new("videoPlayer", |args| {
        let [play, pause, mute, unmute, elapsed, length, fallback]: [El; 7] =
            std::mem::take(&mut args.children)
                .try_into()
                .map_err(|_| "Expected four buttons, two labels and a fallback")?;
        let width = args.number("width").ok_or("Missing width")? as f32;
        let height = args.number("height").ok_or("Missing height")? as f32;
        let radius = args.number("radius").unwrap_or_default() as f32;
        let shown = Shown::new(args)?;
        let (play, pause) = (shown.button(play), shown.button(pause));
        let (done, left) = (shown.done, shown.left);
        let draw = move |open: Option<&Recording>, key: &str| {
            let video = match open.map(|open| &open.media) {
                Some(Media::Failed) => return fallback.clone(),
                Some(Media::Video(video)) => Some(video),
                _ => None,
            };
            let total = open.map_or(0., Recording::length);
            let at = open.map_or(0., Recording::at).clamp(0., total.max(0.));
            let played = if total > 0. { at / total } else { 0. };
            let (mut elapsed, mut length) = (elapsed.clone(), length.clone());
            elapsed.set_content(clock(at));
            length.set_content(if total > 0. {
                clock(total)
            } else {
                String::new()
            });
            let natural = video.and_then(Video::size).unwrap_or((16, 9));
            let (w, h) = fitted(natural, width, height);
            let mut picture = rune::el().w(w).h(h).radius(radius);
            if let Some(video) = video {
                let pressed = key.to_owned();
                picture = video
                    .draw(picture, SurfaceFit::Fit)
                    .on_press(move |_: &mut Window, tx: &mut Tx| toggle(&pressed, tx))
                    .focusable(false);
            }
            let sound = video
                .filter(|video| video.has_sound() != Some(false))
                .map(|video| {
                    let silent = video.muted();
                    let key = key.to_owned();
                    if silent { &unmute } else { &mute }
                        .clone()
                        .disabled(false)
                        .focusable(true)
                        .on_press(move |_: &mut Window, tx: &mut Tx| {
                            with_open(&key, tx, |open| {
                                if let Media::Video(video) = &open.media {
                                    video.set_muted(!silent);
                                }
                            });
                        })
                });
            let playing = open.is_some_and(Recording::is_playing);
            rune::col().w_full().items_center().children([
                picture,
                rune::row()
                    .w(w.max(width.min(320.)))
                    .h(VIDEO_CONTROLS)
                    .gap(10.)
                    .items_center()
                    .child(if playing { pause.clone() } else { play.clone() })
                    .child(elapsed)
                    .child(rune::col().grow(1.).min_w(0.).child(track(
                        key,
                        line(played as f32, done, left),
                        at,
                        total,
                        VIDEO_TRACK,
                    )))
                    .child(length)
                    .children(sound),
            ])
        };
        Ok(shown.open(load_video, true, draw))
    })
    .props(|p| {
        matches!(
            p,
            "id"
                | "path"
                | "revision"
                | "width"
                | "height"
                | "radius"
        )
    })
}

/// The first picture of the video at `path`, `height` tall and as wide as its shape asks, between
/// `minWidth` and `width`. The children are what is drawn over it, which takes the press, and what to show
/// when it can't be read here.
pub fn still() -> HostNode {
    HostNode::new("videoStill", |args| {
        let [face, fallback]: [El; 2] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected a face and a fallback")?;
        let width = args.number("width").ok_or("Missing width")? as f32;
        let height = args.number("height").ok_or("Missing height")? as f32;
        let min_width = args.number("minWidth").ok_or("Missing minWidth")? as f32;
        let end = args.flag("end");
        let draw = move |open: Option<&Recording>, _: &str| {
            let video = match open.map(|open| &open.media) {
                Some(Media::Still(video)) => Some(video),
                _ => None,
            };
            let shown = if matches!(open.map(|open| &open.media), Some(Media::Failed)) {
                fallback.clone()
            } else {
                let (w, h) = video.and_then(Video::size).unwrap_or((16, 9));
                let shape = w.max(1) as f32 / h.max(1) as f32;
                let face = face
                    .clone()
                    .w((height * shape).round().clamp(min_width, width))
                    .h(height);
                match video {
                    Some(video) => video.draw(face, SurfaceFit::Fill),
                    None => face,
                }
            };
            let row = rune::row().w_full().child(shown);
            if end { row.justify_end() } else { row }
        };
        Ok(Shown::new(args)?.open(load_still, false, draw))
    })
    .props(|p| {
        matches!(
            p,
            "id" | "path" | "revision" | "width" | "minWidth" | "height" | "end"
        )
    })
}

/// Lets Space play and pause the recording opened under `id` while its child has the focus.
pub fn keys() -> HostNode {
    HostNode::new("audioKeys", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let opened = key_prefix(args.string("id").unwrap_or_default());
        Ok(child.chain_on_key(move |_: &mut Window, event, tx| {
            if !is_space(event) || !tx.key_on_focused() || tx.key_repeat() {
                return false;
            }
            let Some(key) = OPEN.with_borrow(|open| {
                open.iter()
                    .rfind(|open| open.key.starts_with(&opened))
                    .map(|open| open.key.clone())
            }) else {
                return false;
            };
            toggle(&key, tx);
            true
        }))
    })
    .props(|p| p == "id")
}
