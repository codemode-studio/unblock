//! Reads the video track of an MP4, WebM or Matroska file.

use matroska_demuxer::{Frame, MatroskaFile, TrackType};
use re_mp4::{Mp4, StsdBoxContent, TrackKind};
use rune::native_surface::Orient;
use std::{
    fs::File,
    io::{BufReader, Read, Seek},
    os::unix::fs::FileExt,
    path::Path,
};

const UNREADABLE: &str = "This video can’t be read.";
const UNKNOWN: &str = "Unblock can’t play this kind of video.";
const MATROSKA: [u8; 4] = [0x1a, 0x45, 0xdf, 0xa3];
const NANOSECONDS: f64 = 1e9;

fn unreadable<E>(_: E) -> String {
    UNREADABLE.into()
}

/// How a track's pictures are packed, with what its file says about them once.
#[derive(Clone, Debug, PartialEq)]
pub enum Codec {
    H264(Vec<u8>),
    Vp8,
    Vp9,
    Av1(Vec<u8>),
}

enum Bytes {
    At(u64, usize),
    Here(Vec<u8>),
}

pub struct Sample {
    pub key: bool,
    pub shown: i64,
    bytes: Bytes,
}

enum Source {
    /// Says where every sample is before the first one.
    Indexed(File),
    /// Has its samples one after another, so they are kept as they are read.
    Streamed(Box<Stream>),
}

struct Stream {
    file: MatroskaFile<BufReader<File>>,
    track: u64,
    ended: bool,
}

pub struct Track {
    pub codec: Codec,
    pub samples: Vec<Sample>,
    pub scale: f64,
    pub length: f64,
    pub turn: Orient,
    pub size: (u32, u32),
    pub has_sound: bool,
    source: Source,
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

impl Track {
    pub fn open(path: &Path) -> Result<Self, String> {
        let mut file = File::open(path).map_err(unreadable)?;
        let mut start = [0; 4];
        file.read_exact(&mut start).map_err(unreadable)?;
        file.rewind().map_err(unreadable)?;
        if start == MATROSKA {
            Self::matroska(file)
        } else {
            Self::mp4(file)
        }
    }

    fn mp4(file: File) -> Result<Self, String> {
        let len = file.metadata().map_err(unreadable)?.len();
        let mp4 = Mp4::read(BufReader::new(&file), len).map_err(unreadable)?;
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
        let (track, codec, size) = tracks
            .into_iter()
            .find_map(|track| {
                let (codec, width, height) = match &track.trak(&mp4).mdia.minf.stbl.stsd.contents {
                    StsdBoxContent::Avc1(entry) => {
                        let config = entry.avcc.raw.clone();
                        (Codec::H264(config), entry.width, entry.height)
                    }
                    StsdBoxContent::Vp08(entry) => (Codec::Vp8, entry.width, entry.height),
                    StsdBoxContent::Vp09(entry) => (Codec::Vp9, entry.width, entry.height),
                    StsdBoxContent::Av01(entry) => {
                        let config = entry.av1c.raw.clone();
                        (Codec::Av1(config), entry.width, entry.height)
                    }
                    _ => return None,
                };
                Some((track, codec, (u32::from(width), u32::from(height))))
            })
            .ok_or(UNKNOWN)?;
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
        Ok(Self {
            codec,
            samples: track
                .samples
                .iter()
                .map(|sample| Sample {
                    key: sample.is_sync,
                    shown: sample.composition_timestamp - trimmed,
                    bytes: Bytes::At(sample.offset, sample.size as usize),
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
            source: Source::Indexed(file),
        })
    }

    fn matroska(file: File) -> Result<Self, String> {
        let file = MatroskaFile::open(BufReader::new(file)).map_err(unreadable)?;
        let tracks = file.tracks();
        let has_sound = tracks
            .iter()
            .any(|track| track.track_type() == TrackType::Audio);
        let (track, codec, size) = tracks
            .iter()
            .find_map(|track| {
                let config = || track.codec_private().unwrap_or_default().to_vec();
                let codec = match track.codec_id() {
                    "V_MPEG4/ISO/AVC" => Codec::H264(config()),
                    "V_VP8" => Codec::Vp8,
                    "V_VP9" => Codec::Vp9,
                    "V_AV1" => Codec::Av1(config()),
                    _ => return None,
                };
                let video = track.video()?;
                let size = (video.pixel_width().get(), video.pixel_height().get());
                let size = (size.0.try_into().ok()?, size.1.try_into().ok()?);
                Some((track.track_number().get(), codec, size))
            })
            .ok_or(UNKNOWN)?;
        let info = file.info();
        let scale = NANOSECONDS / info.timestamp_scale().get() as f64;
        let length = info.duration().map(|length| length / scale);
        let mut opened = Self {
            codec,
            samples: Vec::new(),
            scale,
            length: length.unwrap_or_default(),
            turn: Orient::UP,
            size,
            has_sound,
            source: Source::Streamed(Box::new(Stream {
                file,
                track,
                ended: false,
            })),
        };
        if length.is_none() {
            while opened.load() {}
            let last = opened.samples.iter().map(|sample| sample.shown).max();
            opened.length = last.unwrap_or_default() as f64 / scale;
        }
        Ok(opened)
    }

    /// Reads one more sample in, unless all of them are.
    fn load(&mut self) -> bool {
        let Source::Streamed(stream) = &mut self.source else {
            return false;
        };
        let mut frame = Frame::default();
        while !stream.ended {
            if !stream.file.next_frame(&mut frame).unwrap_or_default() {
                stream.ended = true;
            } else if frame.track == stream.track {
                self.samples.push(Sample {
                    key: frame.is_keyframe.unwrap_or(self.samples.is_empty()),
                    shown: frame.timestamp as i64,
                    bytes: Bytes::Here(frame.data),
                });
                return true;
            }
        }
        false
    }

    /// The sample at `index` with its bytes, or `None` past the last one.
    pub fn read(&mut self, index: usize) -> Option<(&Sample, Vec<u8>)> {
        while self.samples.len() <= index && self.load() {}
        let sample = self.samples.get(index)?;
        let bytes = match (&sample.bytes, &self.source) {
            (Bytes::Here(bytes), _) => bytes.clone(),
            (Bytes::At(at, len), Source::Indexed(file)) => {
                let mut bytes = vec![0; *len];
                file.read_exact_at(&mut bytes, *at).ok()?;
                bytes
            }
            (Bytes::At(..), Source::Streamed(_)) => return None,
        };
        Some((sample, bytes))
    }

    /// The whole picture to start from to show what is on screen at `seconds`.
    pub fn key_before(&mut self, seconds: f64) -> usize {
        let at = (seconds * self.scale) as i64;
        while self.samples.last().is_none_or(|last| last.shown <= at) && self.load() {}
        self.samples
            .iter()
            .rposition(|sample| sample.key && sample.shown <= at)
            .unwrap_or_default()
    }
}
