//! Lays pictures of different shapes out as one block: two beside or above each other, three or four
//! as one large beside or above the rest, more as rows of two or three.
//!
//! From OpenCode's `packages/desktop/crates/session-view/src/media/bento.rs`, MIT License, Copyright
//! (c) 2025 opencode. The licence is in `extensions/themes/LICENSE.opencode`.

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

/// Shapes are laid out within this range. A stranger one shows whole in its tile.
const MIN_ASPECT: f32 = 0.2;
const MAX_ASPECT: f32 = 8.;
/// A tile that would cut away more than this shows its picture whole instead.
const MAX_CROP: f32 = 0.3;
const WIDE: f32 = 1.6;
const CLOSE: f32 = 1e-6;

pub fn bottom(frames: &[Frame]) -> f32 {
    frames.iter().fold(0., |most, f| f32::max(most, f.y + f.h))
}

/// How much of a picture of shape `aspect` is cut away when it fills a tile of `w` by `h`.
fn crop(w: f32, h: f32, aspect: f32) -> f32 {
    let ratio = (w / h) / aspect;
    1. - ratio.min(1. / ratio)
}

/// Whether a picture of shape `aspect` shows whole in its tile rather than filling it.
pub fn shows_whole(w: f32, h: f32, aspect: f32) -> bool {
    !(MIN_ASPECT..=MAX_ASPECT).contains(&aspect) || crop(w, h, aspect) > MAX_CROP
}

/// Shares `room` by shape, with none under `floor`.
fn row_widths(aspects: &[f32], room: f32, floor: f32) -> Vec<f32> {
    let mut held = vec![false; aspects.len()];
    loop {
        let open: f32 = (aspects.iter().zip(&held))
            .filter(|(_, held)| !**held)
            .map(|(aspect, _)| aspect)
            .sum();
        let taken = floor * held.iter().filter(|held| **held).count() as f32;
        let left = (room - taken).max(0.);
        let widths: Vec<f32> = (aspects.iter().zip(&held))
            .map(|(aspect, held)| if *held { floor } else { left * aspect / open })
            .collect();
        let before = held.clone();
        for (held, width) in held.iter_mut().zip(&widths) {
            *held |= *width < floor - CLOSE;
        }
        if held == before {
            return widths;
        }
    }
}

struct Layout {
    aspects: Vec<f32>,
    width: f32,
    gap: f32,
    max_height: f32,
    min_tile: f32,
}

impl Layout {
    fn count(&self) -> usize {
        self.aspects.len()
    }

    fn row(&self, range: std::ops::Range<usize>, y: f32) -> Vec<Frame> {
        let aspects = &self.aspects[range];
        let across = aspects.len();
        let room = self.width - self.gap * (across - 1) as f32;
        let widths = row_widths(aspects, room, self.min_tile.min(room / across as f32));
        let heights = || widths.iter().zip(aspects).map(|(w, aspect)| w / aspect);
        let shortest = heights().fold(f32::INFINITY, f32::min);
        let tallest = heights().fold(0., f32::max);
        let floor = if self.count() >= 5 && across == 3 {
            self.min_tile
        } else {
            self.min_tile.max(self.width * 0.3)
        };
        let h = (shortest * tallest).sqrt().max(floor).min(self.max_height);
        let mut x = 0.;
        (widths.iter().enumerate())
            .map(|(index, w)| {
                let last = index + 1 == across;
                let w = if last { self.width - x } else { *w };
                let frame = Frame { x, y, w, h };
                x += w + self.gap;
                frame
            })
            .collect()
    }

    fn column(&self) -> Vec<Frame> {
        let mut y = 0.;
        (self.aspects.iter())
            .map(|aspect| {
                let h = self.width / aspect;
                let frame = Frame { x: 0., y, w: self.width, h };
                y += h + self.gap;
                frame
            })
            .collect()
    }

    fn large_beside(&self) -> Vec<Frame> {
        let (large, rest) = (self.aspects[0], &self.aspects[1..]);
        let gaps = self.gap * (rest.len() - 1) as f32;
        let inverse: f32 = rest.iter().map(|aspect| 1. / aspect).sum();
        let beside = (self.width - self.gap - large * gaps) / (1. + large * inverse);
        let share = ((self.width - self.gap - beside) / self.width).clamp(0.45, 0.72);
        let lead = self.width * share;
        let h = lead / large;
        let mut frames = vec![Frame { x: 0., y: 0., w: lead, h }];
        let mut y = 0.;
        for (index, aspect) in rest.iter().enumerate() {
            let last = index + 1 == rest.len();
            let tall = if last { h - y } else { (h - gaps) / aspect / inverse };
            let x = lead + self.gap;
            frames.push(Frame { x, y, w: self.width - x, h: tall });
            y += tall + self.gap;
        }
        frames
    }

    fn large_above(&self) -> Vec<Frame> {
        let h = (self.width / self.aspects[0]).min(self.width * 0.75);
        let mut frames = vec![Frame { x: 0., y: 0., w: self.width, h }];
        frames.extend(self.row(1..self.count(), h + self.gap));
        frames
    }

    /// Rows of up to three, broken where they crop the least and are the most alike.
    fn rows(&self) -> Vec<Frame> {
        let cost = |range: std::ops::Range<usize>| {
            let across = range.len() as f32;
            let frames = self.row(range.clone(), 0.);
            let target = self.width / across * if across == 1. { 0.5 } else { 0.95 };
            let off = (frames[0].h - target) / self.width;
            let cropped = frames.iter().zip(&self.aspects[range]);
            off * off + cropped.map(|(f, a)| 4. * crop(f.w, f.h, *a).powi(2)).sum::<f32>()
        };
        let mut best = vec![(0., 0)];
        for end in 1..=self.count() {
            let mut pick = (f32::INFINITY, 0);
            for size in 1..=end.min(3) {
                let from = end - size;
                if size > 1 || self.aspects[from] >= 1.7 {
                    let total = best[from].0 + cost(from..end);
                    if total < pick.0 {
                        pick = (total, from);
                    }
                }
            }
            best.push(pick);
        }
        let mut breaks = vec![self.count()];
        while let Some(&end) = breaks.last().filter(|end| **end > 0) {
            breaks.push(best[end].1);
        }
        breaks.reverse();
        let mut frames = Vec::new();
        for pair in breaks.windows(2) {
            let y = if frames.is_empty() { 0. } else { bottom(&frames) + self.gap };
            frames.extend(self.row(pair[0]..pair[1], y));
        }
        frames
    }

    fn capped(&self, mut frames: Vec<Frame>) -> Vec<Frame> {
        let scale = self.max_height / bottom(&frames);
        if scale < 1. {
            for f in &mut frames {
                let gap = if f.y > 0.5 { self.gap * (1. - scale) } else { 0. };
                f.y = f.y * scale + gap;
                f.h = (f.h * scale - gap).max(1.);
            }
        }
        frames
    }

    fn cost(&self, frames: &[Frame]) -> f32 {
        let crops = || (frames.iter().zip(&self.aspects)).map(|(f, a)| crop(f.w, f.h, *a));
        let most = crops().fold(0., f32::max);
        let height = match self.count() {
            2 => 0.7,
            3 => 0.85,
            _ => 0.95,
        };
        let off = bottom(frames) / self.width - height;
        let small = |f: &Frame| {
            let short = (self.min_tile - f.w.min(f.h)) / self.width;
            if short > CLOSE { 40. * short * short + 1. } else { 0. }
        };
        4. * most * most
            + 2. * crops().sum::<f32>() / self.count() as f32
            + off * off
            + frames.iter().map(small).sum::<f32>()
    }
}

/// Where each of two or more pictures of these shapes goes in a block `width` wide.
pub fn frames(ratios: &[f32], width: f32, gap: f32) -> Vec<Frame> {
    let count = ratios.len();
    let layout = Layout {
        aspects: ratios.iter().map(|r| r.clamp(MIN_ASPECT, MAX_ASPECT)).collect(),
        width,
        gap,
        max_height: (width * 1.2).min(600.),
        min_tile: (width * 0.2).max(56.),
    };
    let options = match count {
        0 | 1 => return Vec::new(),
        2 => {
            let above = layout.capped(layout.column());
            let extra = if layout.aspects.iter().all(|a| *a >= WIDE) { 0. } else { 0.25 };
            vec![(layout.capped(layout.row(0..2, 0.)), 0.), (above, extra)]
        }
        3 => vec![
            (layout.capped(layout.large_beside()), 0.),
            (layout.capped(layout.large_above()), 0.),
        ],
        4 => vec![
            (layout.capped(layout.large_beside()), 0.),
            (layout.capped(layout.large_above()), 0.),
            (layout.capped(layout.rows()), 0.),
        ],
        5 | 6 => {
            let mut frames = layout.row(0..3, 0.);
            frames.extend(layout.row(3..count, bottom(&frames) + gap));
            return layout.capped(frames);
        }
        _ => return layout.rows(),
    };
    let priced = options.into_iter().map(|(frames, extra)| (layout.cost(&frames) + extra, frames));
    priced
        .min_by(|a, b| a.0.total_cmp(&b.0))
        .map_or_else(Vec::new, |(_, frames)| frames)
}

#[cfg(test)]
mod tests {
    use super::*;

    const GAP: f32 = 4.;
    const SHAPES: [f32; 7] = [0.1, 0.46, 0.75, 1., 1.78, 2.4, 20.];

    /// Every block of up to seven of these shapes, taken in a few orders.
    fn blocks() -> impl Iterator<Item = (Vec<f32>, f32)> {
        (2..=7).flat_map(|count| {
            (0..SHAPES.len()).flat_map(move |first| {
                [1, 2, 3].into_iter().flat_map(move |step| {
                    let shapes: Vec<f32> = (0..count)
                        .map(|index| SHAPES[(first + index * step) % SHAPES.len()])
                        .collect();
                    [240., 452., 744.].map(|width| (shapes.clone(), width))
                })
            })
        })
    }

    #[test]
    fn tiles_fill_the_width_without_touching_each_other() {
        for (shapes, width) in blocks() {
            let tiles = frames(&shapes, width, GAP);
            assert_eq!(tiles.len(), shapes.len());
            let right = tiles.iter().fold(0., |most, f| f32::max(most, f.x + f.w));
            assert!((right - width).abs() < 0.1, "{shapes:?} at {width}: {tiles:?}");
            for (index, a) in tiles.iter().enumerate() {
                assert!(a.w >= 1. && a.h >= 1. && a.x >= 0., "{shapes:?} at {width}: {tiles:?}");
                for b in &tiles[index + 1..] {
                    let apart_x = f32::max(b.x - (a.x + a.w), a.x - (b.x + b.w));
                    let apart_y = f32::max(b.y - (a.y + a.h), a.y - (b.y + b.h));
                    let apart = apart_x.max(apart_y);
                    assert!(apart > GAP - 0.1, "{shapes:?} at {width}: {tiles:?}");
                }
            }
        }
    }

    #[test]
    fn tall_screens_go_beside_each_other_and_wide_ones_above() {
        let phones = frames(&[0.46, 0.46], 744., GAP);
        assert_eq!(phones[0].y, phones[1].y);
        let strips = frames(&[4., 4.], 744., GAP);
        assert_eq!(strips[0].x, strips[1].x);
        let lead = frames(&[1.6, 1.6, 1.6], 744., GAP);
        assert!(lead[0].w > lead[1].w && lead[0].w * lead[0].h > 2. * lead[1].w * lead[1].h);
    }
}
