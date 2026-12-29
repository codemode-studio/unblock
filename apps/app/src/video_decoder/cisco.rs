//! Cisco's OpenH264, loaded from the kernel's home and only when it is a build Cisco published.

use super::{Damaged, Decoder, Picture, Pixels, units};
use openh264::{
    OpenH264API,
    decoder::{DecodeOptions, DecodedYUV, Decoder as Library, DecoderConfig, Flush},
    formats::YUVSource,
};
use std::path::Path;

const FILE: &str = "cache/libopenh264.so";

struct Cisco(Library);

fn library(home: &Path) -> Result<Library, String> {
    let file = home.join(FILE);
    if !file.is_absolute() || !file.exists() {
        return Err("The video decoder isn’t installed.".into());
    }
    let api = OpenH264API::from_blob_path(&file)
        .map_err(|_| "The video decoder isn’t one Unblock can use.")?;
    Library::with_api_config(api, DecoderConfig::new())
        .map_err(|_| "The video decoder didn’t start.".into())
}

pub fn open(home: &Path) -> Result<Box<dyn Decoder>, String> {
    Ok(Box::new(Cisco(library(home)?)))
}

fn read(
    library: &mut Library,
    bytes: &[u8],
    spare: [Vec<u8>; 2],
) -> Result<Option<Picture>, Damaged> {
    let options = DecodeOptions::new().flush_after_decode(Flush::NoFlush);
    library
        .decode_with_options(bytes, options)
        .map_err(|_| Damaged)?
        .map(|picture| copied(&picture, spare))
        .transpose()
}

fn copied(
    picture: &DecodedYUV<'_>,
    [mut luma, mut chroma]: [Vec<u8>; 2],
) -> Result<Picture, Damaged> {
    let (width, height) = picture.dimensions();
    let (stride, stride_u, stride_v) = picture.strides();
    let (half_width, half_height) = (width / 2, height / 2);
    if half_width == 0
        || half_height == 0
        || stride < width
        || stride_u < half_width
        || stride_v < half_width
    {
        return Err(Damaged);
    }
    luma.clear();
    chroma.clear();
    for line in picture.y().chunks(stride).take(height) {
        luma.extend_from_slice(line.get(..width).ok_or(Damaged)?);
    }
    let lines = picture
        .u()
        .chunks(stride_u)
        .zip(picture.v().chunks(stride_v));
    for (u, v) in lines.take(half_height) {
        let (u, v) = (
            u.get(..half_width).ok_or(Damaged)?,
            v.get(..half_width).ok_or(Damaged)?,
        );
        chroma.extend(u.iter().zip(v).flat_map(|(u, v)| [*u, *v]));
    }
    Ok(Picture {
        width: width as u32,
        height: height as u32,
        pixels: Pixels::Planes([luma, chroma]),
    })
}

impl Decoder for Cisco {
    fn decode(&mut self, bytes: &[u8], spare: [Vec<u8>; 2]) -> Result<Option<Picture>, Damaged> {
        let relabelled = with_baseline(bytes);
        read(&mut self.0, relabelled.as_deref().unwrap_or(bytes), spare)
    }
}

/// Decodes the pictures of a file, which come out in the order they are shown.
pub struct Reel(Library);

impl Reel {
    pub fn open(home: &Path) -> Result<Self, String> {
        library(home).map(Self)
    }

    /// `None` while the library waits for the pictures that go before this one.
    pub fn decode(&mut self, bytes: &[u8]) -> Result<Option<Picture>, Damaged> {
        read(&mut self.0, bytes, <[Vec<u8>; 2]>::default())
    }

    /// The pictures still held back once the last one is in.
    pub fn finish(&mut self) -> Vec<Picture> {
        let left = self.0.flush_remaining().unwrap_or_default();
        left.iter()
            .filter_map(|picture| copied(picture, <[Vec<u8>; 2]>::default()).ok())
            .collect()
    }
}

const PARAMETERS: u8 = 7;

/// `bytes` with a High profile header at their start relabelled Baseline, or `None` when there is
/// nothing to relabel. The library mixes up long-term reference pictures in every other profile,
/// and Apple's encoder uses them: <https://github.com/cisco/openh264/issues/4064>.
fn with_baseline(bytes: &[u8]) -> Option<Vec<u8>> {
    let at = bytes.iter().position(|byte| *byte != 0)? + 1;
    if at < 3 || bytes[at - 1] != 1 || bytes.get(at)? & 31 != PARAMETERS {
        return None;
    }
    let header = units(bytes).first().copied()?;
    let relabelled = as_baseline(header)?;
    Some([&bytes[..at], &relabelled[..], &bytes[at + header.len()..]].concat())
}

/// Only the label changes: a header with High features Baseline has no words for stays as it is.
fn as_baseline(header: &[u8]) -> Option<Vec<u8>> {
    const HIGH: u8 = 100;
    const BASELINE: u8 = 66;
    /// 4:2:0 color, 8 bits each for brightness and color, no lossless mode and no scaling lists.
    const PLAIN: [bool; 7] = [false, true, false, true, true, false, false];

    let [kind, HIGH, limits, level, packed @ ..] = header else {
        return None;
    };
    if kind & 31 != PARAMETERS {
        return None;
    }
    let mut zeros = 0;
    let bits: Vec<bool> = packed
        .iter()
        .filter(|byte| {
            let escape = zeros >= 2 && **byte == 3;
            zeros = if **byte == 0 { zeros + 1 } else { 0 };
            !escape
        })
        .flat_map(|byte| (0..8).rev().map(move |at| byte >> at & 1 == 1))
        .collect();
    let id = 2 * bits.iter().position(|bit| *bit)? + 1;
    let rest = bits.get(id..)?.strip_prefix(&PLAIN)?;
    let stop = rest.iter().rposition(|bit| *bit)?;
    let mut out = vec![*kind, BASELINE, *limits, *level];
    let mut zeros = usize::from(*level == 0);
    for eight in [&bits[..id], &rest[..=stop]].concat().chunks(8) {
        let byte = eight
            .iter()
            .zip((0..8).rev())
            .fold(0, |byte, (bit, at)| byte | u8::from(*bit) << at);
        if zeros >= 2 && byte <= 3 {
            out.push(3);
            zeros = 0;
        }
        out.push(byte);
        zeros = if byte == 0 { zeros + 1 } else { 0 };
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What an iPhone simulator sends, and the header the library decodes it right with.
    #[test]
    fn an_apple_header_is_relabelled_and_the_picture_after_it_is_not() {
        let apple = [
            0x27, 0x64, 0x00, 0x33, 0xac, 0x13, 0x14, 0x3c, 0x04, 0xc0, 0x14, 0x9e, 0x6a, 0x9a,
            0x81, 0x01, 0x01, 0x03, 0xc2, 0x01, 0x08, 0xf8,
        ];
        let baseline = [
            0x27, 0x42, 0x00, 0x33, 0x89, 0x8a, 0x1e, 0x02, 0x60, 0x0a, 0x4f, 0x35, 0x4d, 0x40,
            0x80, 0x80, 0x81, 0xe1, 0x00, 0x84, 0x7c,
        ];
        for start in [&[0, 0, 0, 1][..], &[0, 0, 1]] {
            let after = [start, &[0x28, 0xee, 0x3c, 0xb0], start, &[0x65, 1, 2]].concat();
            let sent = [start, &apple, &after].concat();
            let relabelled = [start, &baseline, &after].concat();
            assert_eq!(with_baseline(&sent), Some(relabelled));
            assert_eq!(with_baseline(&after), None);
        }
    }

    /// Bytes that would read as the start of a unit are escaped in both, at different places.
    #[test]
    fn escaped_bytes_stay_escaped() {
        let header = [0x67, 100, 0, 0, 3, 0b1010_1100, 0, 0, 3, 1, 0x80];
        assert_eq!(
            as_baseline(&header),
            None,
            "the header's own bytes come first"
        );
        let header = [0x67, 100, 0, 31, 0b1010_1100, 0, 0, 3, 1, 0x80];
        let out = as_baseline(&header).unwrap();
        assert!(!out.windows(3).any(|three| matches!(three, [0, 0, 0..=2])));
        assert_eq!(out, [0x67, 66, 0, 31, 0b1000_0000, 0, 0, 0b1100_0000]);
    }
}
