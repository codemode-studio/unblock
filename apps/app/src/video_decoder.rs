//! Turns H.264 into pictures. Everything about which decoder does it stays here.

#[cfg(target_os = "macos")]
#[cfg_attr(test, allow(dead_code))]
pub mod apple;
#[cfg(target_os = "linux")]
#[cfg_attr(test, allow(dead_code))]
pub mod cisco;

pub enum Pixels {
    /// Brightness, then the two color planes interleaved.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    Planes([Vec<u8>; 2]),
    #[cfg(target_os = "macos")]
    Buffer(apple::Buffer),
}

/// One picture, as the GPU takes it.
pub struct Picture {
    pub width: u32,
    pub height: u32,
    pub pixels: Pixels,
}

/// The bytes don't decode, so nothing after them does until the next whole picture.
#[derive(Debug)]
pub struct Damaged;

pub trait Decoder {
    /// Decodes one picture's bytes, writing into `spare` where it needs memory of its own. `None`
    /// when they hold no picture yet.
    fn decode(&mut self, bytes: &[u8], spare: [Vec<u8>; 2]) -> Result<Option<Picture>, Damaged>;
}

/// The units between Annex B's start codes.
#[cfg_attr(test, allow(dead_code))]
fn units(bytes: &[u8]) -> Vec<&[u8]> {
    let starts: Vec<usize> = (0..bytes.len().saturating_sub(2))
        .filter(|at| bytes[*at..].starts_with(&[0, 0, 1]))
        .map(|at| at + 3)
        .collect();
    let ends = starts.iter().skip(1).map(|next| next - 3);
    starts
        .iter()
        .zip(ends.chain([bytes.len()]))
        .map(|(start, end)| {
            let unit = &bytes[*start..end];
            &unit[..unit
                .iter()
                .rposition(|byte| *byte != 0)
                .map_or(0, |last| last + 1)]
        })
        .filter(|unit| !unit.is_empty())
        .collect()
}

#[cfg(all(target_os = "macos", not(test)))]
pub use apple::open;
#[cfg(all(target_os = "linux", not(test)))]
pub use cisco::open;
#[cfg(test)]
pub use fake::open;

#[cfg(not(any(target_os = "linux", target_os = "macos", test)))]
pub fn open(_: &std::path::Path) -> Result<Box<dyn Decoder>, String> {
    Err("Live screens aren’t available on this system yet.".into())
}

/// Reads `WIDTHxHEIGHT` as a picture of that size, and anything else as damaged.
#[cfg(test)]
mod fake {
    use super::{Damaged, Decoder, Picture, Pixels};

    struct Fake;

    #[allow(clippy::unnecessary_wraps)]
    pub fn open(_: &std::path::Path) -> Result<Box<dyn Decoder>, String> {
        Ok(Box::new(Fake))
    }

    impl Decoder for Fake {
        fn decode(&mut self, bytes: &[u8], _: [Vec<u8>; 2]) -> Result<Option<Picture>, Damaged> {
            let text = std::str::from_utf8(bytes).map_err(|_| Damaged)?;
            let (width, height) = text.split_once('x').ok_or(Damaged)?;
            let (width, height): (u32, u32) = (
                width.parse().map_err(|_| Damaged)?,
                height.parse().map_err(|_| Damaged)?,
            );
            let pixels = (width * height) as usize;
            Ok(Some(Picture {
                width,
                height,
                pixels: Pixels::Planes([vec![0; pixels], vec![128; pixels / 2]]),
            }))
        }
    }
}
