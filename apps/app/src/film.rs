//! Plays a video with the decoders Unblock brings, on a Linux machine whose own player can't.

mod decoder;
mod track;

use crate::{
    kernel::{Event, HANDSHAKE_TIMEOUT, session_with_timeout},
    video_decoder::{Picture, Pixels},
    surface_link,
};
use decoder::{Decoder, Timed};
use rune::{
    AudioClip, AudioClipPlayer, AudioOutputSpec, NativeSurface, PlayerState, SampleFormat,
    native_surface::{ByteFrame, ColorInfo, Format, Orient},
};
use rune_psychoscript::Data;
use serde_json::json;
use std::{
    collections::VecDeque,
    io,
    os::unix::net::UnixStream,
    path::Path,
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError},
    thread,
    time::{Duration, Instant},
};
use track::{Codec, Track};

/// The longest wait before looking at the clock again, which the sound can move.
const LOOK: Duration = Duration::from_millis(50);
/// Pictures arriving later than this are still shown, so a slow machine sees some of them.
const LATE_MOST: Duration = Duration::from_millis(100);
const SOUND_FILE_MOST: u64 = 256 * 1024 * 1024;
const UNREADABLE: &str = "This video can’t be read.";

/// Reads a track's pictures in the order they are shown.
struct Reader<'a> {
    track: Track,
    home: &'a Path,
    decoder: Decoder,
    next: usize,
    last: VecDeque<Timed>,
    finished: bool,
}

impl<'a> Reader<'a> {
    fn open(track: Track, home: &'a Path) -> Result<Self, String> {
        Ok(Self {
            decoder: Decoder::open(&track.codec, home)?,
            track,
            home,
            next: 0,
            last: VecDeque::new(),
            finished: false,
        })
    }

    fn start_at(&mut self, sample: usize) -> Result<(), String> {
        self.decoder = Decoder::open(&self.track.codec, self.home)?;
        self.next = sample;
        self.last.clear();
        self.finished = false;
        Ok(())
    }

    fn next(&mut self) -> Option<(f64, Picture)> {
        let scale = self.track.scale;
        while let Some((sample, bytes)) = self.track.read(self.next) {
            self.next += 1;
            match self.decoder.decode(sample, &bytes) {
                Some((at, picture)) if at >= 0 => return Some((at as f64 / scale, picture)),
                _ => {}
            }
        }
        if !self.finished {
            self.finished = true;
            self.last.extend(self.decoder.finish());
        }
        let (at, picture) = self.last.pop_front()?;
        Some((at as f64 / scale, picture))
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
    fn run(&self, track: Track, home: &Path, still: bool) -> Result<(), String> {
        let (length, turn) = (track.length, track.turn);
        let mut reader = Reader::open(track, home)?;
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
                let key = reader.track.key_before(now);
                if shown.is_none_or(|shown| now < shown) || key > reader.next {
                    reader.start_at(key)?;
                    (upcoming, due, shown) = (None, None, None);
                }
                continue;
            }
            if inner.playing && now >= length {
                inner.at = length;
                inner.playing = false;
                inner.start_sound();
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
                let key = reader.track.key_before(now);
                if key > reader.next {
                    reader.start_at(key)?;
                    upcoming = None;
                }
            }
            if let Some((at, picture)) = due.take() {
                inner.reached = Some(seeks);
                if inner.state == PlayerState::Loading {
                    inner.state = PlayerState::Ready;
                }
                drop(inner);
                serial += 1;
                self.show(picture, turn, serial);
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
            let wait = upcoming.as_ref().map_or(length, |(at, _)| *at) - now;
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
        if matches!(track.codec, Codec::H264(_)) {
            get_decoder(socket)?;
        }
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
        self.run(track, home, still)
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
                    error => Err(surface_link::reason(error)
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
        let surface_link::Source { socket, home } = surface_link::source();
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
    use rune::native_surface::Orient;

    fn open(name: &str) -> Track {
        let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/film");
        Track::open(&folder.join(name)).unwrap()
    }

    fn close(sample: u8, to: i32) -> bool {
        (i32::from(sample) - to).abs() <= 3
    }

    /// Each has eight gray-red pictures a tenth of a second apart, every one 20 brighter than the
    /// one before, and a whole one every four.
    #[test]
    fn the_built_in_decoders_show_each_picture_in_its_colors_and_time() {
        for name in [
            "vp8.webm",
            "vp9-444-10bit.webm",
            "av1.mp4",
            "av1-10bit.webm",
        ] {
            let mut reader = Reader::open(open(name), Path::new("")).unwrap();
            assert!((reader.track.length - 0.8).abs() < 0.01, "{name}");
            for start in [0, 4] {
                if start > 0 {
                    let key = reader.track.key_before(0.55);
                    assert_eq!(key, start, "{name}");
                    reader.start_at(key).unwrap();
                }
                for index in start..8 {
                    let (at, picture) = reader.next().unwrap();
                    assert!((at - index as f64 / 10.).abs() < 0.002, "{name} {at}");
                    assert_eq!((picture.width, picture.height), (64, 48), "{name}");
                    let Pixels::Planes([luma, chroma]) = picture.pixels;
                    let bright = 60 + 20 * index as i32;
                    assert!(luma.iter().all(|y| close(*y, bright)), "{name} {index}");
                    let (colors, _) = chroma.as_chunks::<2>();
                    let right = |[u, v]: &[u8; 2]| close(*u, 90) && close(*v, 170);
                    assert!(colors.iter().all(right), "{name} {index}");
                }
                assert!(reader.next().is_none(), "{name}");
            }
        }
    }

    /// Twelve pictures shown out of the order they are stored in, turned a quarter, with the first
    /// three trimmed off.
    #[test]
    fn a_turned_and_trimmed_video_is_read_as_it_is_shown() {
        let mut track = open("turned.mp4");
        let mut shown: Vec<_> = track.samples.iter().map(|sample| sample.shown).collect();
        assert_eq!(shown[..3], [-3072, 0, -2048]);
        shown.sort_unstable();
        assert!(shown.windows(2).all(|two| two[1] - two[0] == 1024));
        assert!((track.length - 0.9).abs() < 0.001);
        assert_eq!((track.size, track.turn), ((48, 64), Orient::ROTATE_90_CW));
        assert_eq!(track.key_before(0.), 0);
        assert_eq!(track.key_before(0.35), 6);
    }
}
