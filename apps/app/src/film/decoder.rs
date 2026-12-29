//! Turns a track's samples into pictures. H.264 takes Cisco's library, and the rest is built in.

use super::track::{Codec, Sample};
use crate::video_decoder::{Picture, Pixels, cisco::Reel};
use heifer_av1_dec::{Decoder as Av1, FrameParser, SamplePlanes};
use rusty_vp9::Vp9Decoder;
use std::{cmp::Reverse, collections::BinaryHeap, path::Path};
use vp8_decoder::Decoder as Vp8;

const START: [u8; 4] = [0, 0, 0, 1];
const AV1_THREADS: usize = 4;
/// What comes before the first unit in an `av1C` box.
const AV1_CONFIG: usize = 4;
const NO_COLOR: u8 = 128;

pub type Timed = (i64, Picture);

pub enum Decoder {
    H264(Box<H264>),
    Vp8(Box<Vp8>),
    Vp9(Box<Vp9Decoder>),
    Av1(Box<(FrameParser, Av1)>),
}

impl Decoder {
    /// `home` is where the kernel puts Cisco's library.
    pub fn open(codec: &Codec, home: &Path) -> Result<Self, String> {
        Ok(match codec {
            Codec::H264(config) => Self::H264(Box::new(H264::open(config, home)?)),
            Codec::Vp8 => Self::Vp8(Box::default()),
            Codec::Vp9 => Self::Vp9(Box::default()),
            Codec::Av1(config) => {
                let units = config.get(AV1_CONFIG..).unwrap_or_default();
                let parser = FrameParser::from_config(units).unwrap_or_default();
                Self::Av1(Box::new((parser, Av1::new().with_threads(AV1_THREADS))))
            }
        })
    }

    /// The picture `bytes` completes, which for H.264 may be an earlier sample's. A sample that
    /// doesn't decode gives none.
    pub fn decode(&mut self, sample: &Sample, bytes: &[u8]) -> Option<Timed> {
        let picture = match self {
            Self::H264(decoder) => return decoder.decode(sample, bytes),
            Self::Vp8(decoder) => {
                let picture = decoder.decode(bytes).ok()??;
                let planes = [
                    (picture.y, picture.y_stride),
                    (picture.u, picture.uv_stride),
                    (picture.v, picture.uv_stride),
                ];
                packed(picture.width, picture.height, planes, (true, true), |x| x)
            }
            Self::Vp9(decoder) => {
                decoder.push(bytes, None).ok()?;
                let picture = decoder.next_frame().ok()?;
                let halved = (picture.subsampling_x == 1, picture.subsampling_y == 1);
                let [y, u, v] = &picture.planes[..] else {
                    return None;
                };
                let strides = [0, 1, 2].map(|plane| picture.strides[plane]);
                let (width, height) = (picture.width, picture.height);
                if picture.bit_depth == 8 {
                    let planes = [(&y[..], strides[0]), (u, strides[1]), (v, strides[2])];
                    packed(width, height, planes, halved, |x| x)
                } else {
                    let [y, u, v] = [y, u, v].map(|plane| {
                        let (pairs, _) = plane.as_chunks::<2>();
                        pairs
                            .iter()
                            .map(|pair| u16::from_le_bytes(*pair))
                            .collect::<Vec<_>>()
                    });
                    let planes = [
                        (&y[..], strides[0] / 2),
                        (&u[..], strides[1] / 2),
                        (&v[..], strides[2] / 2),
                    ];
                    let extra = picture.bit_depth - 8;
                    packed(width, height, planes, halved, |x| (x >> extra) as u8)
                }
            }
            Self::Av1(decoder) => {
                let (parser, decoder) = &mut **decoder;
                let mut shown = None;
                for frame in parser.parse(bytes).ok()? {
                    shown = decoder.decode_native(&frame).ok()?.or(shown);
                }
                let picture = shown?;
                let halved = (picture.subsampling_x, picture.subsampling_y);
                let (width, height) = (picture.width, picture.height);
                let extra = picture.bit_depth - 8;
                match &picture.planes {
                    SamplePlanes::U8(planes) => {
                        packed(width, height, tight(planes, width, halved.0), halved, |x| x)
                    }
                    SamplePlanes::U16(planes) => {
                        let planes = tight(planes, width, halved.0);
                        packed(width, height, planes, halved, |x| (x >> extra) as u8)
                    }
                }
            }
        };
        Some((sample.shown, picture?))
    }

    /// The pictures still held back once the last sample is in.
    pub fn finish(&mut self) -> Vec<Timed> {
        match self {
            Self::H264(decoder) => decoder.finish(),
            _ => Vec::new(),
        }
    }
}

/// Planes without padding between their rows. A picture without color has only the first.
fn tight<S>(planes: &[Vec<S>], width: u32, halved: bool) -> [(&[S], usize); 3] {
    let width = width as usize;
    let color = if halved { width.div_ceil(2) } else { width };
    let plane = |index: usize| planes.get(index).map_or(&[][..], |plane| &plane[..]);
    [(plane(0), width), (plane(1), color), (plane(2), color)]
}

/// The planes as the GPU takes them: 8 bits a sample, color at half the size each way and an even
/// width and height.
fn packed<S: Copy>(
    width: u32,
    height: u32,
    [(y, stride), (u, stride_u), (v, stride_v)]: [(&[S], usize); 3],
    (halved_x, halved_y): (bool, bool),
    narrow: impl Fn(S) -> u8 + Copy,
) -> Option<Picture> {
    let (width, height) = (width & !1, height & !1);
    let (w, h) = (width as usize, height as usize);
    if w == 0 || h == 0 {
        return None;
    }
    let mut luma = Vec::with_capacity(w * h);
    for line in y.chunks(stride).take(h) {
        luma.extend(line.get(..w)?.iter().map(|sample| narrow(*sample)));
    }
    let mut chroma = Vec::with_capacity(w * h / 2);
    if u.is_empty() {
        chroma.resize(w * h / 2, NO_COLOR);
    } else {
        let (step_x, step_y) = (2 - usize::from(halved_x), 2 - usize::from(halved_y));
        let across = w / 2 * step_x;
        let lines = u.chunks(stride_u).zip(v.chunks(stride_v));
        for (u, v) in lines.step_by(step_y).take(h / 2) {
            let (u, v) = (u.get(..across)?, v.get(..across)?);
            let pairs = u.iter().step_by(step_x).zip(v.iter().step_by(step_x));
            chroma.extend(pairs.flat_map(|(u, v)| [narrow(*u), narrow(*v)]));
        }
    }
    (luma.len() == w * h && chroma.len() == w * h / 2).then_some(Picture {
        width,
        height,
        pixels: Pixels::Planes([luma, chroma]),
    })
}

pub struct H264 {
    reel: Reel,
    /// The headers every whole picture starts with.
    headers: Vec<u8>,
    /// How many bytes say how long each unit is.
    prefix: usize,
    /// When the pictures inside the library are shown. It hands the earliest over first.
    waiting: BinaryHeap<Reverse<i64>>,
}

/// Splits off a unit whose length comes first, in `prefix` bytes.
fn unit(bytes: &[u8], prefix: usize) -> Option<(&[u8], &[u8])> {
    let (length, rest) = bytes.split_at_checked(prefix)?;
    let length = length
        .iter()
        .fold(0, |length, byte| length << 8 | usize::from(*byte));
    rest.split_at_checked(length)
}

/// The length of the prefixes and the headers in an `avcC` box.
fn configured(config: &[u8]) -> Option<(usize, Vec<u8>)> {
    let [_, _, _, _, lengths, count, rest @ ..] = config else {
        return None;
    };
    let mut headers = Vec::new();
    let mut read = |count: u8, mut rest| {
        for _ in 0..count {
            let (header, after) = unit(rest, 2)?;
            headers.extend(START.iter().chain(header));
            rest = after;
        }
        Some(rest)
    };
    let (count, rest) = read(count & 31, rest)?.split_first()?;
    read(*count, rest)?;
    Some((usize::from(lengths & 3) + 1, headers))
}

impl H264 {
    fn open(config: &[u8], home: &Path) -> Result<Self, String> {
        let (prefix, headers) = configured(config).ok_or("This video can’t be read.")?;
        Ok(Self {
            reel: Reel::open(home)?,
            headers,
            prefix,
            waiting: BinaryHeap::new(),
        })
    }

    fn timed(&mut self, picture: Picture) -> Option<Timed> {
        self.waiting.pop().map(|Reverse(shown)| (shown, picture))
    }

    fn decode(&mut self, sample: &Sample, stored: &[u8]) -> Option<Timed> {
        let bytes = started(stored, self.prefix, sample.key.then_some(&self.headers));
        self.waiting.push(Reverse(sample.shown));
        match self.reel.decode(&bytes) {
            Ok(picture) => self.timed(picture?),
            Err(_) => {
                self.waiting.retain(|waiting| waiting.0 != sample.shown);
                None
            }
        }
    }

    fn finish(&mut self) -> Vec<Timed> {
        let left = self.reel.finish();
        left.into_iter()
            .filter_map(|picture| self.timed(picture))
            .collect()
    }
}

/// The units in `stored` as the library takes them, after `headers`: with start codes in place of
/// lengths.
fn started(stored: &[u8], prefix: usize, headers: Option<&Vec<u8>>) -> Vec<u8> {
    let mut bytes = headers.cloned().unwrap_or_default();
    let mut rest = stored;
    while let Some((unit, after)) = unit(rest, prefix) {
        bytes.extend(START.iter().chain(unit));
        rest = after;
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::{super::track::Track, *};

    #[test]
    fn h264_is_handed_over_with_its_headers_and_start_codes() {
        for name in ["turned.mp4", "h264.mkv"] {
            let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/film");
            let mut track = Track::open(&folder.join(name)).unwrap();
            let (sample, stored) = track.read(0).unwrap();
            assert!(sample.key, "{name}");
            let Codec::H264(config) = &track.codec else {
                panic!("{name} isn't H.264");
            };
            let (prefix, headers) = configured(config).unwrap();
            let bytes = started(&stored, prefix, Some(&headers));
            let kinds: Vec<_> = bytes
                .windows(5)
                .filter(|five| five.starts_with(&START))
                .map(|five| five[4] & 31)
                .filter(|kind| *kind != 6)
                .collect();
            assert_eq!(kinds, [7, 8, 5], "{name}");
        }
    }
}
