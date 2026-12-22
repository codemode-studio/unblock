use crate::window::Window;
use rune::{
    AudioClip, AudioClipPlayer, AudioOutputSpec, Color, El, Key, KeyEvent, Phase, RetainedRegion,
    SampleFormat, Tx, WaveformConfig, WaveformMipmap,
};
use rune_psychoscript::{HostNode, spawn_blocking};
use std::{
    cell::RefCell,
    path::{Path, PathBuf},
    rc::Rc,
    sync::mpsc::{Receiver, TryRecvError, channel},
    time::Duration,
};

const MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;
const REDRAW: Duration = Duration::from_millis(33);
const BAR: f32 = 2.;
const BAR_PITCH: f32 = 4.;
const TRACK: f32 = 48.;
const KEY_STEP: f64 = 5.;

type Decoded = (AudioClip, WaveformMipmap);

enum Sound {
    Loading(Receiver<Option<Decoded>>),
    Ready {
        clip: AudioClip,
        waveform: WaveformMipmap,
        peak: f32,
        player: Option<AudioClipPlayer>,
    },
    Failed,
}

/// The one recording on screen. Dropping it stops its sound.
struct Recording {
    key: String,
    path: PathBuf,
    region: Rc<RetainedRegion>,
    sound: Sound,
    dragged: Option<f64>,
    playing: bool,
}

thread_local! {
    static OPEN: RefCell<Option<Recording>> = const { RefCell::new(None) };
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

fn load(path: PathBuf) -> Sound {
    let (done, loaded) = channel();
    spawn_blocking(move || {
        let _ = done.send(decode(&path));
    });
    Sound::Loading(loaded)
}

fn ready((clip, waveform): Decoded) -> Sound {
    let peak = waveform
        .levels()
        .last()
        .into_iter()
        .flat_map(|level| level.bins())
        .fold(0_f32, |peak, bin| peak.max(bin.peak()));
    Sound::Ready {
        clip,
        waveform,
        peak,
        player: None,
    }
}

impl Recording {
    fn player(&self) -> Option<&AudioClipPlayer> {
        match &self.sound {
            Sound::Ready { player, .. } => player.as_ref(),
            _ => None,
        }
    }

    fn is_playing(&self) -> bool {
        self.player().is_some_and(AudioClipPlayer::is_playing)
    }

    /// The player, opened the first time it is needed: an open one holds the machine's output.
    fn start(&mut self) -> Option<&AudioClipPlayer> {
        if let Sound::Ready {
            clip,
            player: player @ None,
            ..
        } = &mut self.sound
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
                Err(_) => self.sound = Sound::Failed,
            }
        }
        self.player()
    }

    fn at(&self) -> f64 {
        self.dragged.unwrap_or_else(|| {
            self.player().map_or(0., |player| {
                player.frame_position() as f64 / f64::from(player.sample_rate())
            })
        })
    }

    fn seek(&mut self, seconds: f64) {
        if let Some(player) = self.start() {
            let end = player.duration().as_secs_f64();
            player.seek(Duration::from_secs_f64(seconds.clamp(0., end)));
        }
    }

    fn toggle(&mut self) {
        if let Some(player) = self.start() {
            if player.is_playing() {
                player.pause();
            } else {
                player.play();
            }
        }
    }

    fn redraw(&self, tx: &mut Tx) {
        tx.retained_only(self.region.token());
        tx.wake_after(REDRAW);
    }
}

fn with_open(tx: &mut Tx, change: impl FnOnce(&mut Recording)) {
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            change(open);
            open.redraw(tx);
        }
    });
}

fn toggle(tx: &mut Tx) {
    with_open(tx, Recording::toggle);
}

fn is_space(event: &KeyEvent) -> bool {
    matches!(&event.key, Key::Text(text) if text == " ")
}

pub fn poll(tx: &mut Tx) {
    OPEN.with_borrow_mut(|open| {
        let Some(open) = open else { return };
        if let Sound::Loading(loaded) = &open.sound {
            let loaded = if cfg!(test) {
                loaded.recv().map_err(|_| TryRecvError::Disconnected)
            } else {
                loaded.try_recv()
            };
            open.sound = match loaded {
                Err(TryRecvError::Empty) => return tx.wake_after(REDRAW),
                Ok(Some(decoded)) => ready(decoded),
                Ok(None) | Err(TryRecvError::Disconnected) => Sound::Failed,
            };
            tx.invalidate_region(open.region.token());
        }
        let playing = open.is_playing();
        if playing || open.playing {
            tx.invalidate_region(open.region.token());
        }
        if playing {
            tx.wake_after(REDRAW);
        }
        open.playing = playing;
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

/// A player for the recording at `path`, made of its children: the play and pause buttons, the
/// labels for the time played and the length, and what to show when it can't be played here.
pub fn player() -> HostNode {
    HostNode::new("audioPlayer", |args| {
        let [play, pause, elapsed, length, fallback]: [El; 5] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected play, pause, elapsed, length and fallback")?;
        let path = PathBuf::from(args.string("path").ok_or("Missing path")?);
        if !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) {
            return Err("Expected the absolute path of a recording".into());
        }
        let done = args.palette("icon-strong").ok_or("Missing played color")?;
        let left = args
            .palette("icon-weaker")
            .ok_or("Missing unplayed color")?;
        let revision = args.number("revision").unwrap_or_default();
        let key = format!("audio-{revision}-{}", path.display());
        let region = Rc::new(RetainedRegion::new());
        OPEN.with_borrow_mut(|open| {
            if let Some(open) = open.as_mut().filter(|open| open.key == key) {
                open.region = region.clone();
            }
        });
        let (mounted, unmounted, drawn) = (key.clone(), key.clone(), key.clone());
        let host = region.clone();
        let press = |button: El| {
            button
                .disabled(false)
                .focusable(true)
                .on_press(|_: &mut Window, tx: &mut Tx| toggle(tx))
        };
        let (play, pause) = (press(play), press(pause));
        Ok(rune::col()
            .key(key)
            .w_full()
            .on_mount(move |_: &mut Window, tx: &mut Tx| {
                OPEN.set(Some(Recording {
                    key: mounted.clone(),
                    path: path.clone(),
                    region: host.clone(),
                    sound: load(path.clone()),
                    dragged: None,
                    playing: false,
                }));
                tx.wake_after(Duration::ZERO);
                tx.live_only();
            })
            .on_unmount(move |_: &mut Window, tx: &mut Tx| {
                OPEN.with_borrow_mut(|open| {
                    open.take_if(|open| open.key == unmounted);
                });
                tx.live_only();
            })
            .retained(&region, move |_: &Window, _| {
                OPEN.with_borrow(|open| {
                    let open = open.as_ref().filter(|open| open.key == drawn);
                    let (waveform, total) = match open.map(|open| &open.sound) {
                        Some(Sound::Failed) => return fallback.clone(),
                        None | Some(Sound::Loading(_)) => (None, 0.),
                        Some(Sound::Ready {
                            clip,
                            waveform,
                            peak,
                            ..
                        }) => (
                            Some((waveform.clone(), *peak)),
                            clip.duration().as_secs_f64(),
                        ),
                    };
                    let loaded = waveform.is_some();
                    let at = open.map_or(0., Recording::at).min(total);
                    let played = if total > 0. { at / total } else { 0. };
                    let (mut elapsed, mut length) = (elapsed.clone(), length.clone());
                    elapsed.set_content(clock(at));
                    length.set_content(if loaded { clock(total) } else { String::new() });
                    let mut track = rune::el()
                        .key("audio-seek")
                        .w_full()
                        .h(TRACK)
                        .child(bars(waveform, played as f32, done, left).w_full().h(TRACK));
                    if loaded {
                        track = track
                            .role("slider")
                            .label("Position")
                            .range_value(at, 0., total)
                            .focusable(true)
                            .cursor(rune::Cursor::Pointer)
                            .on_drag(move |_: &mut Window, drag, tx| {
                                let to = f64::from((drag.x / drag.w).clamp(0., 1.)) * total;
                                with_open(tx, |open| match drag.phase {
                                    Phase::Up => {
                                        open.dragged = None;
                                        if !drag.cancelled() {
                                            open.seek(to);
                                        }
                                    }
                                    _ => open.dragged = Some(to),
                                });
                            })
                            .on_key(|_: &mut Window, event, tx| {
                                if is_space(event) && !tx.key_repeat() {
                                    toggle(tx);
                                    return true;
                                }
                                let by = match event.key {
                                    Key::Left => -KEY_STEP,
                                    Key::Right => KEY_STEP,
                                    _ => return false,
                                };
                                with_open(tx, |open| open.seek(open.at() + by));
                                true
                            });
                    }
                    let playing = open.is_some_and(Recording::is_playing);
                    rune::row().w_full().gap(12.).items_start().children([
                        rune::row().h(TRACK).items_center().child(if playing {
                            pause.clone()
                        } else {
                            play.clone()
                        }),
                        rune::col().grow(1.).min_w(0.).gap(4.).children([
                            track,
                            rune::row()
                                .w_full()
                                .justify_between()
                                .children([elapsed, length]),
                        ]),
                    ])
                })
            }))
    })
    .props(|p| matches!(p, "path" | "revision"))
}

/// Lets Space play and pause the recording on screen while its child has the focus.
pub fn keys() -> HostNode {
    HostNode::new("audioKeys", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        Ok(child.chain_on_key(|_: &mut Window, event, tx| {
            let open = OPEN.with_borrow(Option::is_some);
            if !open || !is_space(event) || !tx.key_on_focused() || tx.key_repeat() {
                return false;
            }
            toggle(tx);
            true
        }))
    })
    .props(|_| false)
}
