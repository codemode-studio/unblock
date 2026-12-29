//! Plays the H.264 in an MP4 with Cisco's decoder, on a Linux machine whose own player can't.

use crate::{
    kernel::{Event, HANDSHAKE_TIMEOUT, session_with_timeout},
    video_decoder::{Picture, Pixels, cisco::Reel},
    video_surface,
};
use re_mp4::{Mp4, StsdBoxContent, TrackKind};
use rune::{
    AudioClip, AudioClipPlayer, AudioOutputSpec, NativeSurface, PlayerState, SampleFormat,
    native_surface::{ByteFrame, ColorInfo, Format, Orient},
};
use rune_psychoscript::Data;
use serde_json::json;
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, VecDeque},
    fs::File,
    io::{self, BufReader},
    os::unix::{fs::FileExt, net::UnixStream},
    path::Path,
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError},
    thread,
    time::{Duration, Instant},
};

const START: [u8; 4] = [0, 0, 0, 1];
/// The longest wait before looking at the clock again, which the sound can move.
const LOOK: Duration = Duration::from_millis(50);
/// Pictures arriving later than this are still shown, so a slow machine sees some of them.
const LATE_MOST: Duration = Duration::from_millis(100);
const SOUND_FILE_MOST: u64 = 256 * 1024 * 1024;
const UNREADABLE: &str = "This video can’t be read.";

struct Sample {
    key: bool,
    at: u64,
    len: usize,
    shown: i64,
}

/// How much of the start of `track` its edit list leaves out. The samples' times are counted from
/// the first one shown, and the list's from the first one decoded.
fn trimmed(mp4: &Mp4, track: &re_mp4::Track) -> i64 {
    const NOTHING: [u64; 2] = [u32::MAX as u64, u64::MAX];
    let edits = track.trak(mp4).edts.as_ref();
    let starts_at = edits
        .and_then(|edits| edits.elst.as_ref())
        .and_then(|list| {
            let mut starts = list.entries.iter().map(|entry| entry.media_time);
            starts.find(|start| !NOTHING.contains(start))
        });
    let first = track.samples.first().map(|sample| sample.decode_timestamp);
    match (starts_at, first) {
        (Some(starts_at), Some(first)) => (starts_at as i64 + first).max(0),
        _ => 0,
    }
}

/// The H.264 track of an MP4.
struct Track {
    file: File,
    /// The headers every whole picture starts with.
    headers: Vec<u8>,
    /// How many bytes say how long each unit is.
    prefix: usize,
    samples: Vec<Sample>,
    scale: f64,
    length: f64,
    turn: Orient,
    size: (u32, u32),
    has_sound: bool,
}

impl Track {
    fn open(path: &Path) -> Result<Self, String> {
        let unreadable = |_| UNREADABLE.to_owned();
        let file = File::open(path).map_err(unreadable)?;
        let len = file.metadata().map_err(unreadable)?.len();
        let mp4 = Mp4::read(BufReader::new(&file), len).map_err(|_| UNREADABLE)?;
        let seconds = |track: &re_mp4::Track| {
            let end = track
                .samples
                .iter()
                .map(|sample| sample.composition_timestamp + sample.duration as i64)
                .max();
            let shown = end.unwrap_or_default() - trimmed(&mp4, track);
            shown as f64 / track.timescale.max(1) as f64
        };
        let tracks = mp4.tracks().values();
        let length = tracks.clone().map(seconds).fold(0., f64::max);
        let has_sound = tracks
            .clone()
            .any(|track| track.kind == Some(TrackKind::Audio));
        let (track, h264) = tracks
            .into_iter()
            .find_map(
                |track| match &track.trak(&mp4).mdia.minf.stbl.stsd.contents {
                    StsdBoxContent::Avc1(h264) => Some((track, h264)),
                    _ => None,
                },
            )
            .ok_or("This video isn’t H.264.")?;
        let config = &h264.avcc.contents;
        let headers = config
            .sequence_parameter_sets
            .iter()
            .chain(&config.picture_parameter_sets)
            .flat_map(|unit| START.iter().chain(&unit.bytes))
            .copied()
            .collect();
        let matrix = &track.trak(&mp4).tkhd.matrix;
        let degrees = f64::from(matrix.b).atan2(f64::from(matrix.a)).to_degrees();
        let quarters = (degrees / 90.).round() as i32;
        let turn = [
            Orient::UP,
            Orient::ROTATE_90_CW,
            Orient::ROTATE_180,
            Orient::ROTATE_270_CW,
        ][quarters.rem_euclid(4) as usize];
        let trimmed = trimmed(&mp4, track);
        let size = (u32::from(h264.width), u32::from(h264.height));
        Ok(Self {
            headers,
            prefix: usize::from(config.length_size_minus_one & 3) + 1,
            samples: track
                .samples
                .iter()
                .map(|sample| Sample {
                    key: sample.is_sync,
                    at: sample.offset,
                    len: sample.size as usize,
                    shown: sample.composition_timestamp - trimmed,
                })
                .collect(),
            scale: track.timescale.max(1) as f64,
            length,
            turn,
            size: if quarters % 2 != 0 {
                (size.1, size.0)
            } else {
                size
            },
            has_sound,
            file,
        })
    }

    /// The bytes of `sample` as the decoder takes them, with start codes in place of lengths.
    fn read(&self, sample: &Sample) -> io::Result<Vec<u8>> {
        let mut stored = vec![0; sample.len];
        self.file.read_exact_at(&mut stored, sample.at)?;
        let mut bytes = if sample.key {
            self.headers.clone()
        } else {
            Vec::new()
        };
        let mut rest = &stored[..];
        while let Some((length, after)) = rest.split_at_checked(self.prefix) {
            let length = length
                .iter()
                .fold(0, |length, byte| length << 8 | usize::from(*byte));
            let (unit, after) = after
                .split_at_checked(length)
                .ok_or(io::ErrorKind::InvalidData)?;
            bytes.extend(START);
            bytes.extend(unit);
            rest = after;
        }
        Ok(bytes)
    }

    /// The whole picture to start from to show what is on screen at `seconds`.
    fn key_before(&self, seconds: f64) -> usize {
        let at = (seconds * self.scale) as i64;
        self.samples
            .iter()
            .rposition(|sample| sample.key && sample.shown <= at)
            .unwrap_or_default()
    }
}

/// Reads a track's pictures in the order they are shown.
struct Reader<'a> {
    track: &'a Track,
    reel: Reel,
    next: usize,
    /// When the pictures inside the decoder are shown. It hands the earliest over first.
    waiting: BinaryHeap<Reverse<i64>>,
    last: VecDeque<(f64, Picture)>,
    finished: bool,
}

impl<'a> Reader<'a> {
    fn open(track: &'a Track, home: &Path, from: usize) -> Result<Self, String> {
        Ok(Self {
            track,
            reel: Reel::open(home)?,
            next: from,
            waiting: BinaryHeap::new(),
            last: VecDeque::new(),
            finished: false,
        })
    }

    fn timed(&mut self, picture: Picture) -> Option<(f64, Picture)> {
        let Reverse(at) = self.waiting.pop()?;
        Some((at as f64 / self.track.scale, picture))
    }

    fn next(&mut self) -> Option<(f64, Picture)> {
        while let Some(sample) = self.track.samples.get(self.next) {
            self.next += 1;
            let Ok(bytes) = self.track.read(sample) else {
                continue;
            };
            self.waiting.push(Reverse(sample.shown));
            match self.reel.decode(&bytes) {
                Ok(Some(picture)) => match self.timed(picture) {
                    Some((at, _)) if at < 0. => {}
                    timed => return timed,
                },
                Ok(None) => {}
                Err(_) => self.waiting.retain(|waiting| waiting.0 != sample.shown),
            }
        }
        if !self.finished {
            self.finished = true;
            for picture in self.reel.finish() {
                let timed = self.timed(picture);
                self.last.extend(timed);
            }
        }
        self.last.pop_front()
    }
}

struct Inner {
    state: PlayerState,
    size: Option<(u32, u32)>,
    length: Option<f64>,
    has_sound: Option<bool>,
    muted: bool,
    clip: Option<AudioClip>,
    sound: Option<AudioClipPlayer>,
    playing: bool,
    /// Where it was at `since`.
    at: f64,
    since: Instant,
    seeks: u64,
    /// The last seek whose picture is on screen.
    reached: Option<u64>,
    closed: bool,
}

impl Inner {
    fn now(&self) -> f64 {
        if !self.playing {
            return self.at;
        }
        let now = match &self.sound {
            Some(sound) if sound.is_playing() => {
                sound.frame_position() as f64 / f64::from(sound.sample_rate())
            }
            _ => self.at + self.since.elapsed().as_secs_f64(),
        };
        self.length.map_or(now, |length| now.min(length))
    }

    fn go(&mut self, seconds: f64) {
        self.at = seconds;
        self.since = Instant::now();
        self.seeks += 1;
        self.start_sound();
    }

    /// Puts the sound where the picture is. It opens with the first play, since an open one holds
    /// the machine's output.
    fn start_sound(&mut self) {
        let Some(clip) = &self.clip else { return };
        if self.playing && self.sound.is_none() {
            let spec = AudioOutputSpec::new(SampleFormat::F32, clip.sample_rate(), clip.channels())
                .app_name("Unblock");
            let open = if cfg!(test) {
                AudioClipPlayer::open_silent_with_spec
            } else {
                AudioClipPlayer::open_with_spec
            };
            self.sound = open(clip.clone(), spec).ok();
        }
        let Some(sound) = &self.sound else { return };
        sound.set_muted(self.muted);
        if self.playing && self.at < clip.duration().as_secs_f64() {
            sound.seek(Duration::from_secs_f64(self.at));
            sound.play();
        } else {
            sound.pause();
        }
    }
}

struct Shared {
    surface: NativeSurface,
    inner: Mutex<Inner>,
    changed: Condvar,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn show(&self, picture: Picture, turn: Orient, id: u64) {
        let Pixels::Planes(planes) = picture.pixels;
        let color = ColorInfo::default();
        let frame = ByteFrame::new(
            picture.width,
            picture.height,
            Format::Nv12Video,
            color,
            planes,
        );
        let _ = self.surface.push_bytes_oriented(frame, id, turn);
    }

    /// Shows each picture when its time comes. Returns once the film is closed, or for a still once
    /// its first picture is on screen.
    fn run(&self, track: &Track, home: &Path, still: bool) -> Result<(), String> {
        let mut reader = Reader::open(track, home, 0)?;
        let mut upcoming = None;
        let mut due: Option<(f64, Picture)> = None;
        let mut shown = None;
        let mut pushed = Instant::now();
        let mut seeks = 0;
        let mut serial = 0;
        loop {
            if upcoming.is_none() {
                upcoming = reader.next();
            }
            let mut inner = self.lock();
            if inner.closed {
                return Ok(());
            }
            let now = inner.now();
            if inner.seeks != seeks {
                seeks = inner.seeks;
                drop(inner);
                let key = track.key_before(now);
                if shown.is_none_or(|shown| now < shown) || key > reader.next {
                    reader = Reader::open(track, home, key)?;
                    (upcoming, due, shown) = (None, None, None);
                }
                continue;
            }
            let first = shown.is_none() && due.is_none();
            if let Some(next) = upcoming.take_if(|(at, _)| first || *at <= now) {
                due = Some(next);
                let late =
                    inner.playing && inner.reached == Some(seeks) && pushed.elapsed() > LATE_MOST;
                if !late {
                    continue;
                }
            }
            if let Some((at, picture)) = due.take() {
                inner.reached = Some(seeks);
                if inner.state == PlayerState::Loading {
                    inner.state = PlayerState::Ready;
                }
                drop(inner);
                serial += 1;
                self.show(picture, track.turn, serial);
                shown = Some(at);
                pushed = Instant::now();
                if still {
                    return Ok(());
                }
                continue;
            }
            if shown.is_none() && upcoming.is_none() {
                return Err(UNREADABLE.into());
            }
            inner.reached = Some(seeks);
            if inner.playing && now >= track.length {
                inner.at = track.length;
                inner.playing = false;
                inner.start_sound();
                continue;
            }
            let wait = upcoming.as_ref().map_or(track.length, |(at, _)| *at) - now;
            if inner.playing {
                let wait = Duration::from_secs_f64(wait.max(0.001)).min(LOOK);
                drop(self.changed.wait_timeout(inner, wait));
            } else {
                drop(self.changed.wait(inner));
            }
        }
    }

    fn play(
        self: &Arc<Self>,
        path: &Path,
        socket: &Path,
        home: &Path,
        still: bool,
    ) -> Result<(), String> {
        let track = Track::open(path)?;
        {
            let mut inner = self.lock();
            inner.size = Some(track.size);
            inner.length = Some(track.length);
            inner.has_sound = Some(track.has_sound);
        }
        get_decoder(socket)?;
        if track.has_sound && !still {
            let (shared, path) = (self.clone(), path.to_owned());
            thread::spawn(move || {
                if std::fs::metadata(&path).is_ok_and(|file| file.len() <= SOUND_FILE_MOST)
                    && let Ok(clip) = AudioClip::from_file(&path)
                {
                    let mut inner = shared.lock();
                    if inner.closed {
                        return;
                    }
                    inner.at = inner.now();
                    inner.since = Instant::now();
                    inner.clip = Some(clip);
                    inner.start_sound();
                }
            });
        }
        self.run(&track, home, still)
    }
}

/// Has the kernel put Cisco's decoder in its home, unless it is there.
fn get_decoder(socket: &Path) -> Result<(), String> {
    let mut answer = None;
    let mut asking = None;
    let ended = UnixStream::connect(socket).and_then(|socket| {
        session_with_timeout(socket, HANDSHAKE_TIMEOUT, |event| match event {
            Event::Connected(writer, _) => {
                let call = json!({
                    "id": "decoder",
                    "method": "command.invoke",
                    "params": {"id": "device.getDecoder", "input": {}},
                });
                asking.insert(writer).send(call).map_err(io::Error::other)
            }
            Event::Message(frame) if frame.get("id").as_str() == Some("decoder") => {
                answer = Some(match frame.get("error") {
                    Data::Nil => Ok(()),
                    error => Err(video_surface::reason(error)
                        .unwrap_or_else(|| "The video decoder couldn’t be installed.".into())),
                });
                Err(io::ErrorKind::Interrupted.into())
            }
            _ => Ok(()),
        })
    });
    answer.unwrap_or_else(|| {
        let refused = ended.ok().flatten();
        Err(refused.unwrap_or_else(|| "Unblock’s kernel isn’t answering.".into()))
    })
}

/// A video on screen. Dropping it stops it.
pub struct Film(Arc<Shared>);

impl Film {
    /// Opens the video at `path`, for its first picture alone when it is a `still`.
    pub fn open(path: &Path, still: bool) -> Self {
        let shared = Arc::new(Shared {
            surface: NativeSurface::new(),
            inner: Mutex::new(Inner {
                state: PlayerState::Loading,
                size: None,
                length: None,
                has_sound: None,
                muted: false,
                clip: None,
                sound: None,
                playing: false,
                at: 0.,
                since: Instant::now(),
                seeks: 0,
                reached: None,
                closed: false,
            }),
            changed: Condvar::new(),
        });
        let (socket, home) = video_surface::source();
        let (opened, path) = (shared.clone(), path.to_owned());
        thread::spawn(move || {
            if let Err(reason) = opened.play(&path, &socket, &home, still) {
                opened.lock().state = PlayerState::Failed(reason);
            }
        });
        Self(shared)
    }

    fn change<A>(&self, change: impl FnOnce(&mut Inner) -> A) -> A {
        let answer = change(&mut self.0.lock());
        self.0.changed.notify_all();
        answer
    }

    pub fn surface(&self) -> &NativeSurface {
        &self.0.surface
    }

    pub fn state(&self) -> PlayerState {
        self.0.lock().state.clone()
    }

    pub fn is_playing(&self) -> bool {
        self.0.lock().playing
    }

    pub fn is_seeking(&self) -> bool {
        let inner = self.0.lock();
        inner.reached != Some(inner.seeks)
    }

    pub fn size(&self) -> Option<(u32, u32)> {
        self.0.lock().size
    }

    pub fn length(&self) -> Option<f64> {
        self.0.lock().length
    }

    pub fn has_sound(&self) -> Option<bool> {
        self.0.lock().has_sound
    }

    pub fn time(&self) -> f64 {
        self.0.lock().now()
    }

    pub fn muted(&self) -> bool {
        self.0.lock().muted
    }

    pub fn set_muted(&self, muted: bool) {
        self.change(|inner| {
            inner.muted = muted;
            if let Some(sound) = &inner.sound {
                sound.set_muted(muted);
            }
        });
    }

    pub fn seek(&self, seconds: f64) {
        self.change(|inner| inner.go(seconds));
    }

    /// Plays on, or from the start once it has ended.
    pub fn play(&self) {
        self.change(|inner| {
            if inner.playing {
                return;
            }
            inner.playing = true;
            if inner.length.is_some_and(|length| inner.at >= length) {
                inner.go(0.);
            } else {
                inner.since = Instant::now();
                inner.start_sound();
            }
        });
    }

    pub fn pause(&self) {
        self.change(|inner| {
            if inner.playing {
                inner.at = inner.now();
                inner.playing = false;
                inner.start_sound();
            }
        });
    }
}

impl Drop for Film {
    fn drop(&mut self) {
        self.change(|inner| {
            inner.closed = true;
            inner.playing = false;
            inner.sound = None;
            inner.clip = None;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Twelve pictures shown out of the order they are stored in, turned a quarter, with the first
    /// three trimmed off.
    #[test]
    fn a_turned_and_trimmed_video_is_read_as_it_is_shown() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/film/turned.mp4");
        let track = Track::open(&path).unwrap();
        let mut shown: Vec<_> = track.samples.iter().map(|sample| sample.shown).collect();
        assert_eq!(shown[..3], [-3072, 0, -2048]);
        shown.sort_unstable();
        assert!(shown.windows(2).all(|two| two[1] - two[0] == 1024));
        assert!((track.length - 0.9).abs() < 0.001);
        assert_eq!((track.size, track.turn), ((48, 64), Orient::ROTATE_90_CW));
        assert_eq!(track.key_before(0.), 0);
        assert_eq!(track.key_before(0.35), 6);

        let whole = track.read(&track.samples[6]).unwrap();
        let kinds: Vec<_> = whole
            .windows(5)
            .filter(|five| five.starts_with(&START))
            .map(|five| five[4] & 31)
            .collect();
        assert_eq!(kinds, [7, 8, 5]);
    }
}
