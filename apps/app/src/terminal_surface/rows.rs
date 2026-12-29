// Ported from OpenCode Rune (https://github.com/anomalyco/opencode-rune),
// features/terminal-surface/src/grid/{rows,metrics}.rs at commit 015fd9139798e77a7f8a1de9cf5e7d4be256acb8.
// Copyright (c) 2026 Anomaly. MIT License: see apps/app/crates/terminal/LICENSE.
// Changed for Unblock: rows are kept by content in one map per terminal, and the cell comes from
// the theme's code font.

use super::draw::{draw_cell_art, draw_special_underline};
use rune::{Color, Family, GridRow, LineCap, Shape, Span, TextStyle};
use std::{collections::HashMap, rc::Rc, sync::Arc};
use terminal::{CellFlags, RenderedCell, TerminalRow, TerminalSnapshot, UnderlineKind};

/// The size of a cell in points, a whole number of device pixels each way, and the text in it.
#[derive(Clone, Copy, PartialEq)]
pub(super) struct Cells {
    pub(super) w: f32,
    pub(super) h: f32,
    pub(super) scale: f32,
    pub(super) style: TextStyle,
    font_epoch: u64,
}

impl Cells {
    pub(super) fn measure(size: f32, scale: f32) -> Self {
        let mut style = TextStyle::new(size, 400.).lh((size * 1.35).round());
        style.family = Family::Mono;
        style.features = "'calt' 0, 'liga' 0";
        let advance = rune::text::advance("MMMMMMMMMM", style) / 10.;
        let advance = if advance > 1. { advance } else { size * 0.6 };
        let w = (advance * scale).round().max(1.) / scale;
        let h = (style.line_px() * scale).round().max(1.) / scale;
        Self {
            w,
            h,
            scale,
            style: style.tracking(w - advance).lh(h),
            font_epoch: rune::text::font_epoch(),
        }
    }
}

/// The rows a terminal last drew. A row still on screen is handed back as it was, so scrolling
/// shapes only the lines that came in.
#[derive(Default)]
pub(super) struct Rows {
    look: Option<(Cells, Color)>,
    drawn: Option<Arc<TerminalSnapshot>>,
    rows: Vec<Rc<GridRow>>,
    known: HashMap<(u128, u64), Rc<GridRow>>,
}

impl Rows {
    pub(super) fn build(
        &mut self,
        snapshot: &Arc<TerminalSnapshot>,
        cells: &Cells,
        selection: Color,
    ) -> Vec<Rc<GridRow>> {
        let look = Some((*cells, selection));
        if self.look != look {
            *self = Self {
                look,
                ..Self::default()
            };
        }
        if self
            .drawn
            .as_ref()
            .is_some_and(|drawn| Arc::ptr_eq(drawn, snapshot))
        {
            return self.rows.clone();
        }
        let mut known = HashMap::with_capacity(snapshot.screen_rows.len());
        self.rows = snapshot
            .screen_rows
            .iter()
            .map(|row| {
                let key = (row.id, row.content_hash);
                let built = self.known.get(&key).cloned().unwrap_or_else(|| {
                    Rc::new(grid_row(
                        row,
                        selection,
                        cells.w,
                        cells.h,
                        cells.scale,
                        cells.style,
                    ))
                });
                known.insert(key, built.clone());
                built
            })
            .collect();
        self.known = known;
        self.drawn = Some(snapshot.clone());
        self.rows.clone()
    }
}

/// A terminal row as the grid draws it: background and selection runs, the narrow cells' text
/// in one styled line, cells that must sit exactly on their column (wide, emoji, other scripts)
/// on their own, and box drawing, curly and double underlines and strikethrough as vectors.
fn grid_row(
    row_data: &TerminalRow,
    selection: Color,
    cell_w: f32,
    cell_h: f32,
    scale: f32,
    base_style: TextStyle,
) -> GridRow {
    let mut shape = Shape::new();
    let mut line_text = String::with_capacity(row_data.cells.len());
    let mut line_spans: Vec<Span> = Vec::new();
    let mut pinned: Vec<(u16, u16, String, TextStyle, Color)> = Vec::new();

    for (idx, cell) in row_data.cells.iter().enumerate() {
        let col_idx = idx as u16;
        if cell.flags.contains(CellFlags::WIDE_SPACER_TAIL) || cell.flags.contains(CellFlags::INVISIBLE) {
            line_text.push(' ');
            continue;
        }
        let fg = foreground(cell);
        if cell.flags.contains(CellFlags::STRIKETHROUGH) {
            let x0 = f32::from(col_idx) * cell_w;
            let x1 = x0 + f32::from(cell.width.max(1)) * cell_w;
            let ym = (cell_h * 0.52).round();
            shape = shape.line([x0, ym], [x1, ym], 1.0, LineCap::Butt, fg);
        }
        if !matches!(cell.underline, UnderlineKind::None | UnderlineKind::Single) {
            let ul_c = cell.underline_color.map_or(fg, |c| c.to_rune());
            shape = draw_special_underline(
                shape,
                cell.underline,
                f32::from(col_idx) * cell_w,
                f32::from(cell.width.max(1)) * cell_w,
                cell_h,
                ul_c,
            );
        }
        let single = cell.grapheme.single_char();
        if let Some(ch) = single
            && draw_cell_art(&mut shape, ch, f32::from(col_idx) * cell_w, cell_w, cell_h, scale, fg)
        {
            line_text.push(' ');
            continue;
        }
        // Wide glyphs, emoji and other scripts sit exactly on their cells, so a fallback font's
        // advances can't move the columns after them.
        if cell.width != 1 || !is_grid_safe_monospaced(single) {
            line_text.push(' ');
            if !cell.grapheme.is_empty() && single != Some(' ') {
                let mut cell_style = base_style;
                if cell.flags.contains(CellFlags::BOLD) {
                    cell_style.weight = 700.0;
                }
                if cell.flags.contains(CellFlags::ITALIC) {
                    cell_style.italic = true;
                }
                pinned.push((col_idx, u16::from(cell.width.max(1)), row_data.cell_string(cell), cell_style, fg));
            }
            continue;
        }
        let byte_start = line_text.len();
        if let Some(ch) = single {
            line_text.push(ch);
        } else {
            line_text.push(' ');
        }
        let byte_end = line_text.len();
        let weight = cell.flags.contains(CellFlags::BOLD).then_some(700.0);
        let italic = cell.flags.contains(CellFlags::ITALIC);
        let underline = (cell.underline == UnderlineKind::Single)
            .then(|| cell.underline_color.map_or(fg, |c| c.to_rune()));
        if let Some(last) = line_spans.last_mut()
            && last.end as usize == byte_start
            && last.color == Some(fg)
            && last.weight == weight
            && last.italic == italic
            && last.underline == underline
        {
            last.end = byte_end as u32;
        } else {
            let mut sp = Span::new(byte_start, byte_end).color(fg);
            sp.weight = weight;
            sp.italic = italic;
            sp.underline = underline;
            line_spans.push(sp);
        }
    }
    let trimmed_len = line_text.trim_end_matches(' ').len();
    line_text.truncate(trimmed_len);
    line_spans.retain_mut(|sp| {
        if sp.start as usize >= trimmed_len {
            return false;
        }
        sp.end = sp.end.min(trimmed_len as u32);
        sp.end > sp.start
    });

    // A line the terminal wrapped at the edge reads on into the next row as one line.
    let mut row = GridRow::new(line_text, line_spans, base_style).wraps(row_data.wrapped);
    for span in &row_data.bg_spans {
        if let Some(bg) = span.color {
            row = row.fill(span.start_col, span.end_col, bg.to_rune());
        }
        if span.selected {
            row = row.fill(span.start_col, span.end_col, selection);
        }
    }
    for (col, width, text, style, fg) in pinned {
        row = row.cell(col, width, text, style, fg);
    }
    row.shape(shape)
}

pub(super) fn foreground(cell: &RenderedCell) -> Color {
    let c = cell.fg.to_rune();
    if cell.flags.contains(CellFlags::FAINT) {
        c.alpha(0.55)
    } else {
        c
    }
}

fn is_grid_safe_monospaced(single: Option<char>) -> bool {
    let Some(ch) = single else { return false };
    ch.is_ascii_graphic() || ch == ' ' || ('\u{00A0}'..='\u{024F}').contains(&ch)
}