//! What Ctrl+click (⌘-click on macOS) on terminal output opens: the cell's OSC 8 link, else a web
//! address or a file reference in the line under the pointer, joined across soft wraps.
//!
//! | Under the pointer | Opens |
//! | --- | --- |
//! | An OSC 8 hyperlink | Its URI |
//! | `https://…`, `http://…`, `file://…` (balanced brackets kept, trailing punctuation dropped) | The address |
//! | `src/a.rs:12:5`, `src/a.rs:12`, `src\a.ts(12,5)`, `File "a.py", line 9`, a bare `src/a.rs` | The file in the side viewer at that line, resolved against the shell's folder |

use terminal::{CellFlags, TerminalSnapshot};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    Url(String),
    File { path: String, line: Option<u32> },
}

/// The line under (`col`, `row`): its text, joined across soft wraps, and for each char the
/// viewport cell it starts in; `at` is the byte offset of the char under the pointer.
struct Line {
    text: String,
    cells: Vec<(u16, u16)>,
    at: usize,
}

fn line_at(snap: &TerminalSnapshot, col: u16, row: u16) -> Option<Line> {
    let rows = &snap.screen_rows;
    let r = usize::from(row);
    rows.get(r)?;
    let mut first = r;
    while first > 0 && rows[first - 1].wrapped {
        first -= 1;
    }
    let mut last = r;
    while rows[last].wrapped && last + 1 < rows.len() {
        last += 1;
    }
    let cap: usize = rows[first..=last].iter().map(|row_data| row_data.cells.len()).sum();
    let (mut text, mut cells, mut at, mut last_char_byte) = (String::with_capacity(cap), Vec::with_capacity(cap), None, 0usize);
    for (ri, row_data) in rows.iter().enumerate().take(last + 1).skip(first) {
        for (ci, cell) in row_data.cells.iter().enumerate() {
            let here = (ci as u16, ri as u16);
            if cell.flags.contains(CellFlags::WIDE_SPACER_TAIL) {
                if here == (col, row) {
                    at = Some(last_char_byte);
                }
                continue;
            }
            if here == (col, row) {
                at = Some(text.len());
            }
            if let Some(ch) = cell.grapheme.single_char() {
                last_char_byte = text.len();
                text.push(ch);
                cells.push(here);
            } else if cell.grapheme.is_empty() {
                last_char_byte = text.len();
                text.push(' ');
                cells.push(here);
            } else {
                let cluster = row_data.cluster_str(cell.grapheme);
                if cluster.is_empty() {
                    last_char_byte = text.len();
                    text.push(' ');
                    cells.push(here);
                } else {
                    // Combining marks ride on their cell.
                    for ch in cluster.chars() {
                        last_char_byte = text.len();
                        text.push(ch);
                        cells.push(here);
                    }
                }
            }
        }
    }
    Some(Line { text, cells, at: at? })
}

#[inline]
fn is_token_stop(c: char) -> bool {
    c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '<' | '>' | '|')
}

/// Fast O(1) rejection when (`col`, `row`) is out of bounds or holds a token-stop cell (empty
/// space or quote/angle/pipe) that can never belong to a plain URL or file reference.
#[inline]
fn cell_is_plain_stop(snap: &TerminalSnapshot, col: u16, row: u16) -> bool {
    let Some(cell) = snap
        .screen_rows
        .get(usize::from(row))
        .and_then(|r| r.cells.get(usize::from(col)))
    else {
        return true;
    };
    if cell.flags.contains(CellFlags::WIDE_SPACER_TAIL) {
        return false;
    }
    match cell.grapheme.single_char() {
        Some(ch) => is_token_stop(ch),
        None => cell.grapheme.is_empty(),
    }
}

/// Returns `row_data.text` directly when `row` is a single non-wrapped row whose cells map 1:1
/// (1 ASCII byte == 1 display column, width 1) with zero wide/spacer/multi-codepoint clusters.
fn single_row_ascii_text(snap: &TerminalSnapshot, col: u16, row: u16) -> Option<&str> {
    let rows = &snap.screen_rows;
    let r = usize::from(row);
    let row_data = rows.get(r)?;
    if usize::from(col) >= row_data.cells.len() {
        return None;
    }
    if (r > 0 && rows[r - 1].wrapped) || (row_data.wrapped && r + 1 < rows.len()) {
        return None;
    }
    if row_data.text.len() != row_data.cells.len() || !row_data.text.is_ascii() {
        return None;
    }
    let simple = row_data.cells.iter().all(|cell| {
        !cell.flags.contains(CellFlags::WIDE_SPACER_TAIL)
            && !cell.flags.contains(CellFlags::WIDE)
            && cell.width <= 1
            && cell.grapheme.slice_range().is_none()
    });
    simple.then_some(row_data.text.as_str())
}

/// The byte range inside `text` covered by a URL or file reference within `text[start..end]`.
fn link_byte_range(text: &str, start: usize, end: usize) -> Option<(usize, usize)> {
    let word = &text[start..end];
    let rest = &text[end..];
    match url_slice(word) {
        Some((offset, u)) => Some((start + offset, start + offset + u.len())),
        None if parse_file(word, rest).is_some() => {
            Some((start, start + word.trim_end_matches(['.', ',', ';', ':', ')', ']']).len()))
        }
        None => None,
    }
}

/// The web address or file reference under (`col`, `row`).
pub fn at(snap: &TerminalSnapshot, col: u16, row: u16) -> Option<Target> {
    if cell_is_plain_stop(snap, col, row) {
        return None;
    }
    if let Some(text) = single_row_ascii_text(snap, col, row) {
        let (start, end) = token(text, usize::from(col))?;
        let word = &text[start..end];
        if let Some((_, url)) = url_slice(word) {
            return Some(Target::Url(url.to_owned()));
        }
        return file(word, &text[end..]);
    }
    let line = line_at(snap, col, row)?;
    let (start, end) = token(&line.text, line.at)?;
    let word = &line.text[start..end];
    if let Some((_, url)) = url_slice(word) {
        return Some(Target::Url(url.to_owned()));
    }
    file(word, &line.text[end..])
}

/// The cells of the link under (`col`, `row`), a run per row (row, first column, the column past
/// its last): the cell's OSC 8 run, else the address or file reference [`at`] reads there. Empty
/// off a link.
pub fn span(snap: &TerminalSnapshot, col: u16, row: u16) -> Vec<(u16, u16, u16)> {
    let Some(cells) = snap.screen_rows.get(usize::from(row)).map(|r| &r.cells) else { return Vec::new() };
    let linked = |i: usize| cells.get(i).is_some_and(|c| c.flags.contains(CellFlags::HYPERLINK));
    if linked(usize::from(col)) {
        let (mut a, mut b) = (usize::from(col), usize::from(col) + 1);
        while a > 0 && linked(a - 1) {
            a -= 1;
        }
        while linked(b) {
            b += 1;
        }
        return vec![(row, a as u16, b as u16)];
    }
    if cell_is_plain_stop(snap, col, row) {
        return Vec::new();
    }
    if let Some(text) = single_row_ascii_text(snap, col, row) {
        let Some((start, end)) = token(text, usize::from(col)) else {
            return Vec::new();
        };
        let Some((byte_from, byte_end)) = link_byte_range(text, start, end) else {
            return Vec::new();
        };
        return if byte_from < byte_end {
            vec![(row, byte_from as u16, byte_end as u16)]
        } else {
            Vec::new()
        };
    }
    let Some(line) = line_at(snap, col, row) else { return Vec::new() };
    let Some((start, end)) = token(&line.text, line.at) else { return Vec::new() };
    let Some((byte_from, byte_end)) = link_byte_range(&line.text, start, end) else {
        return Vec::new();
    };
    let (char_from, char_end) = if line.text.is_ascii() {
        (byte_from, byte_end)
    } else {
        let from = line.text[..byte_from].chars().count();
        (from, from + line.text[byte_from..byte_end].chars().count())
    };
    let mut runs: Vec<(u16, u16, u16)> = Vec::new();
    for &(c, r) in &line.cells[char_from..char_end.min(line.cells.len())] {
        let width = snap.screen_rows.get(usize::from(r)).and_then(|row| row.cells.get(usize::from(c))).map_or(1, |cell| u16::from(cell.width.max(1)));
        match runs.last_mut() {
            Some(run) if run.0 == r && c < run.2 + 1 => run.2 = run.2.max(c + width),
            _ => runs.push((r, c, c + width)),
        }
    }
    runs
}

/// The byte range of non-space characters around `at`, without the quotes and brackets that wrap it.
fn token(text: &str, at: usize) -> Option<(usize, usize)> {
    let ch = text.get(at..)?.chars().next()?;
    if is_token_stop(ch) {
        return None;
    }
    let mut start = text[..at]
        .char_indices()
        .rev()
        .take_while(|&(_, c)| !is_token_stop(c))
        .last()
        .map_or(at, |(i, _)| i);
    let end = text[at..]
        .char_indices()
        .find(|&(_, c)| is_token_stop(c))
        .map_or(text.len(), |(i, _)| at + i);
    // An opening bracket before the word, and its closer, aren't part of it (`(see x.rs:3)`).
    while start < end && matches!(text.as_bytes()[start], b'(' | b'[' | b'{') {
        start += 1;
    }
    Some((start, end)).filter(|(s, e)| s < e && *s <= at)
}

fn url_slice(word: &str) -> Option<(usize, &str)> {
    let start = ["https://", "http://", "file://"].iter().filter_map(|p| word.find(p)).min()?;
    let mut url = &word[start..];
    // Trailing punctuation ends a sentence, not the address; a closing bracket stays only when
    // the address opened it (`https://en.wikipedia.org/wiki/Rust_(language)`).
    loop {
        let trimmed = url.trim_end_matches(['.', ',', ';', ':', '!', '?']);
        let trimmed = match trimmed.as_bytes().last().copied() {
            Some(b @ (b')' | b']' | b'}')) => {
                let open = match b { b')' => b'(', b']' => b'[', _ => b'{' };
                let (mut opens, mut closes) = (0usize, 0usize);
                for &x in trimmed.as_bytes() {
                    if x == open {
                        opens += 1;
                    } else if x == b {
                        closes += 1;
                    }
                }
                if opens < closes { &trimmed[..trimmed.len() - 1] } else { trimmed }
            }
            _ => trimmed,
        };
        if trimmed.len() == url.len() {
            break;
        }
        url = trimmed;
    }
    (url.len() > url.find("://")? + 3).then_some((start, url))
}

/// `path:line:col`, `path:line`, `path(line,col)`, `path(line)`, a quoted path followed by
/// `, line N` (Python), or a bare path that looks like one (a separator or an extension).
fn parse_file<'a>(word: &'a str, rest: &str) -> Option<(&'a str, Option<u32>)> {
    let word = word.trim_end_matches(['.', ',', ';', ':', ')', ']']);
    // MSVC and dotnet: `src\a.ts(12,5)`.
    if let Some(open) = word.rfind('(')
        && let Some(nums) = word[open + 1..].strip_suffix(')').or(Some(&word[open + 1..]))
        && let Some(line) = nums.split(',').next().and_then(|n| n.trim().parse::<u32>().ok())
    {
        return looks_like_path(&word[..open]).then_some((&word[..open], Some(line)));
    }
    // `path:12:5` and `path:12`; a drive letter's colon (`C:\x`) isn't one.
    let mut path = word;
    let mut line = None;
    for _ in 0..2 {
        if let Some(i) = path.rfind(':').filter(|&i| i > 1)
            && let Ok(n) = path[i + 1..].parse::<u32>()
        {
            line = Some(n);
            path = &path[..i];
        }
    }
    // Python's `File "a.py", line 9`.
    if line.is_none()
        && let Some(n) = rest.trim_start_matches(['"', '\'']).trim_start().strip_prefix(", line ").or_else(|| rest.trim_start_matches(['"', '\'']).strip_prefix(", line "))
    {
        line = n.split(|c: char| !c.is_ascii_digit()).next().and_then(|d| d.parse().ok());
    }
    looks_like_path(path).then_some((path, line))
}

fn file(word: &str, rest: &str) -> Option<Target> {
    parse_file(word, rest).map(|(path, line)| Target::File { path: path.to_owned(), line })
}

fn looks_like_path(p: &str) -> bool {
    if p.is_empty() || p.len() > 1024 || p.contains("://") {
        return false;
    }
    let name = p.rsplit(['/', '\\']).next().unwrap_or(p);
    let ext = name.rsplit_once('.').is_some_and(|(stem, ext)| !stem.is_empty() && !ext.is_empty() && ext.len() <= 12 && ext.bytes().all(|b| b.is_ascii_alphanumeric()));
    let separated = p.contains(['/', '\\']) && !name.is_empty();
    // A version number or a time isn't a file (`1.2.3`, `12:30`).
    let numeric = name.bytes().all(|b| b.is_ascii_digit() || b == b'.');
    (ext || separated) && !numeric
}

/// The shell's folder: what it said in OSC 7 (`file://host/path`) or OSC 9;9 (a plain path), else
/// `started_in`.
pub fn shell_folder(snap: &TerminalSnapshot, started_in: &str) -> String {
    let said = snap.pwd.trim().trim_matches('"');
    let path = match said.strip_prefix("file://") {
        Some(rest) => rest.find('/').map(|slash| percent_decode(&rest[slash..])),
        None => Some(said.to_owned()),
    };
    path.filter(|path| path.starts_with('/') && !path.starts_with("//"))
        .unwrap_or_else(|| started_in.to_owned())
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    if !b.contains(&b'%') {
        return s.to_owned();
    }
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && let (Some(hi), Some(lo)) = (b.get(i + 1).copied().and_then(hex_nibble), b.get(i + 2).copied().and_then(hex_nibble))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
