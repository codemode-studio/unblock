//! Citations of a reply. In a message each is a Markdown link the kernel reads
//! (`packages/orchestration-shared/src/assistantCitations.ts`), in a text field one pill whose id is
//! that link, and in a sent message a card. A comment on something a page shows, a page note, is one
//! too, with a link of its own (`packages/orchestration-shared/src/pageNotes.ts`), and so is what a
//! terminal printed (`packages/orchestration-shared/src/terminalQuotes.ts`).

use std::borrow::Cow;
use std::ops::Range;

use rune::{Color, Cx, El, TextEdit, TextHighlight};
use rune_psychoscript::HostNode;

use crate::window::Window;
use crate::{icons, reference};

const QUOTE: &str = "[Assistant quote](un-citation://v1/";
const PAGE_NOTE: &str = "[Page note](un-page://v1/";
const TERMINAL: &str = "[Terminal quote](un-terminal://v1/";
const LABEL: usize = 38;
/// Ends every label, for the pencil the field draws over it.
const PENCIL: char = '\u{2003}';
/// How much of the reply around a passage a citation carries, in UTF-16 units as the kernel counts.
const CONTEXT: usize = 32;

/// `edit` as the message it stands for.
pub fn message(edit: &TextEdit) -> Cow<'_, str> {
    let mut out = String::new();
    let mut at = 0;
    for (range, link) in edit.pills() {
        out.push_str(&edit.text[at..range.start]);
        out.push_str(link);
        at = range.end;
    }
    if at == 0 {
        return Cow::Borrowed(&edit.text);
    }
    out.push_str(&edit.text[at..]);
    Cow::Owned(out)
}

/// Where the caret of `edit` is in its `message`, in UTF-16 units.
pub fn caret(edit: &TextEdit) -> usize {
    let units = |text: &str| text.encode_utf16().count();
    edit.pills()
        .filter(|(range, _)| range.end <= edit.focus)
        .fold(units(&edit.text[..edit.focus]), |at, (range, link)| {
            at + units(link) - units(&edit.text[range])
        })
}

/// Replaces what `edit` holds with `message`, its caret at the end.
pub fn fill(edit: &mut TextEdit, message: &str) {
    if holds_pill(message) {
        edit.replace_text("");
        insert(edit, message);
    } else {
        edit.replace_text(message);
    }
}

pub fn edit_of(message: &str) -> TextEdit {
    let mut edit = TextEdit::default();
    fill(&mut edit, message);
    edit
}

pub fn holds_pill(text: &str) -> bool {
    !pills(text).is_empty()
}

/// The citations and references in `text`, in order.
fn pills(text: &str) -> Vec<Range<usize>> {
    let mut found: Vec<_> = links(text).chain(reference::all(text)).collect();
    found.sort_by_key(|range| range.start);
    found
}

/// Puts `text` in place of the selection, its citations and references as pills.
pub fn insert(edit: &mut TextEdit, text: &str) {
    let mut at = 0;
    for range in pills(text) {
        if at < range.start {
            edit.insert(&text[at..range.start]);
        }
        let link = &text[range.clone()];
        edit.insert_pill(link, &label(link));
        at = range.end;
    }
    if at < text.len() {
        edit.insert(&text[at..]);
    }
}

/// Puts `link` where the caret is, apart from what is around it, or in place of the pill `at`. Plain
/// text in place of a pill stays plain.
pub fn cite(edit: &mut TextEdit, link: &str, at: Option<usize>) {
    if let Some((range, _)) = at.and_then(|at| edit.pills().nth(at)) {
        if !holds_pill(link) {
            edit.set_selection(range.start, range.end);
            return edit.insert(link);
        }
        edit.replace_with_pill(range, link, &label(link));
    } else {
        let caret = edit.focus;
        edit.set_selection(caret, caret);
        let after_pill = edit.pills().any(|(range, _)| range.end == caret);
        if after_pill || edit.text[..caret].ends_with(|c: char| !c.is_whitespace()) {
            edit.insert(" ");
        }
        edit.insert_pill(link, &label(link));
    }
    space_after(edit);
}

/// Leaves the caret behind a space after the pill it is at.
pub fn space_after(edit: &mut TextEdit) {
    match edit.text[edit.focus..].chars().next() {
        Some(next) if next.is_whitespace() => edit.set_caret(edit.focus + next.len_utf8()),
        _ => edit.insert(" "),
    }
}

/// The text of `edit` with its pills blanked out byte for byte, so nothing in one reads as Markdown.
pub fn without_labels(edit: &TextEdit) -> Cow<'_, str> {
    let mut out = Cow::Borrowed(edit.text.as_str());
    for (range, _) in edit.pills() {
        let blank = "x".repeat(range.len());
        out.to_mut().replace_range(range, &blank);
    }
    out
}

/// Names where the field `field` shows its citation `at`.
pub fn key(field: &str, at: usize) -> String {
    format!("{field}-citation-{at}")
}

fn pencil_key(field: &str, at: usize) -> String {
    format!("{field}-citation-{at}-edit")
}

/// Unseen marks that let a view read where each citation and its pencil are.
pub fn highlights(edit: &TextEdit, field: &str) -> Vec<TextHighlight> {
    let mark = |range, key| {
        TextHighlight::new(range, Color::TRANSPARENT)
            .pad(0.)
            .key(key)
    };
    edit.pills()
        .enumerate()
        .filter(|(_, (_, link))| is_citation(link))
        .flat_map(|(at, (range, _))| {
            let pencil = range.end - PENCIL.len_utf8()..range.end;
            [
                mark(range, key(field, at)),
                mark(pencil, pencil_key(field, at)),
            ]
        })
        .collect()
}

/// The pencils of the citations in view, over the `field` in the container of `id`.
pub fn pencils(edit: &TextEdit, id: &str, field: &str, color: Color, cx: &Cx<Window>) -> Vec<El> {
    const SIZE: f32 = 13.;
    if !edit.pills().any(|(_, link)| is_citation(link)) {
        return Vec::new();
    }
    let Some([left, top, _, height]) = cx.window_layout(&format!("{id}-field")) else {
        return Vec::new();
    };
    edit.pills()
        .enumerate()
        .filter(|(_, (_, link))| is_citation(link))
        .filter_map(|(at, _)| {
            let [x, y, w, h] = cx.window_layout(&pencil_key(field, at))?;
            let (x, y) = (x + (w - SIZE) / 2. - left, y + (h - SIZE) / 2. - top);
            let seen = y >= 0. && y + SIZE <= height;
            let pencil = seen.then(|| icons::render("rename", SIZE, color))??;
            Some(pencil.absolute(x, y).inert())
        })
        .collect()
}

fn links(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    let mut at = 0;
    std::iter::from_fn(move || {
        let opens =
            [QUOTE, PAGE_NOTE, TERMINAL].map(|open| Some((text[at..].find(open)?, open.len())));
        let (next, open) = opens.into_iter().flatten().min()?;
        let start = at + next;
        let href = start + open;
        let end = text[href..].find(|c: char| c == ')' || c.is_whitespace());
        let end = href + end.filter(|end| text[href + end..].starts_with(')'))? + 1;
        at = end;
        Some(start..end)
    })
}

fn is_citation(link: &str) -> bool {
    [QUOTE, PAGE_NOTE, TERMINAL]
        .iter()
        .any(|open| link.starts_with(open))
}

/// The page notes and secrets in `edit`, each by its place among the pills.
pub fn notes(edit: &TextEdit) -> Vec<(usize, String)> {
    edit.pills()
        .enumerate()
        .filter(|(_, (_, link))| link.starts_with(PAGE_NOTE) || reference::is_secret(link))
        .map(|(at, (_, link))| (at, link.to_owned()))
        .collect()
}

/// A mark that differs between different lists of notes.
pub fn marked(notes: &[(usize, String)]) -> u64 {
    use std::hash::{BuildHasher, BuildHasherDefault, DefaultHasher};
    BuildHasherDefault::<DefaultHasher>::default().hash_one(notes)
}

/// The icon of the pill whose id is `link`.
pub fn icon(link: &str) -> &'static str {
    if link.starts_with(PAGE_NOTE) {
        return "point";
    }
    if link.starts_with(TERMINAL) {
        return "terminal";
    }
    reference::icon(link).unwrap_or("quote")
}

fn label(link: &str) -> String {
    if !is_citation(link)
        && let Some(label) = reference::label(link)
    {
        return label;
    }
    let field = |name: &str| {
        link.trim_end_matches(')')
            .split_once('?')?
            .1
            .split('&')
            .filter_map(|pair| pair.split_once('='))
            .find(|(key, _)| *key == name)
            .map(|(_, value)| flat(&decoded(value)))
            .filter(|value| !value.is_empty())
    };
    let shown = field("comment")
        .or_else(|| field("text"))
        .or_else(|| field("name"))
        .unwrap_or_else(|| "Citation".to_owned());
    let mut out: String = shown.chars().take(LABEL).collect();
    if out.len() < shown.len() {
        out.truncate(out.trim_end().len());
        out.push('…');
    }
    out.push('\u{a0}');
    out.push(PENCIL);
    out
}

pub fn decoded(value: &str) -> String {
    let mut out = Vec::with_capacity(value.len());
    let mut rest = value.as_bytes();
    while let Some((&byte, after)) = rest.split_first() {
        let hex = (byte == b'%')
            .then(|| after.get(..2))
            .flatten()
            .and_then(|hex| u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok());
        out.push(match hex {
            Some(byte) => byte,
            None if byte == b'+' => b' ',
            None => byte,
        });
        rest = if hex.is_some() { &after[2..] } else { after };
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Where a passage is in the reply it was selected in, as the kernel's selector says it.
#[derive(Debug, PartialEq)]
pub struct Place {
    pub start: usize,
    pub end: usize,
    pub prefix: String,
    pub suffix: String,
}

pub fn place(reply: &str, passage: &str) -> Place {
    let units = |text: &str| text.encode_utf16().count();
    let (reply, passage) = (flat(&plain(reply)), flat(passage));
    let Some(at) = reply.find(&passage) else {
        return Place {
            start: 0,
            end: units(&passage),
            prefix: String::new(),
            suffix: String::new(),
        };
    };
    let (before, after) = (&reply[..at], &reply[at + passage.len()..]);
    let within = |chars: &mut dyn Iterator<Item = char>| {
        let mut left = CONTEXT;
        chars
            .take_while(|c| {
                let fits = c.len_utf16() <= left;
                left = left.saturating_sub(c.len_utf16());
                fits
            })
            .collect::<Vec<_>>()
    };
    let start = units(before);
    Place {
        start,
        end: start + units(&passage),
        prefix: within(&mut before.chars().rev())
            .into_iter()
            .rev()
            .collect(),
        suffix: within(&mut after.chars()).into_iter().collect(),
    }
}

fn plain(source: &str) -> String {
    use pulldown_cmark::{Event, Options, Parser};
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let mut out = String::new();
    for event in Parser::new_ext(source, options) {
        match event {
            Event::Text(text) | Event::Code(text) => out.push_str(&text),
            Event::SoftBreak | Event::HardBreak => out.push(' '),
            Event::End(end) if !inline(&end) => out.push(' '),
            _ => {}
        }
    }
    out
}

fn inline(end: &pulldown_cmark::TagEnd) -> bool {
    use pulldown_cmark::TagEnd;
    matches!(
        end,
        TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough | TagEnd::Link | TagEnd::Image
    )
}

/// Two lines of the cited `text`, marked between what stood `before` and `after` it.
pub fn node() -> HostNode {
    HostNode::new("citedPassage", |args| {
        let of = |name: &str| flat_keeping_ends(args.string(name).unwrap_or_default());
        let (before, text, after) = (of("before"), of("text"), of("after"));
        let color = |name: &str| args.palette(name).ok_or_else(|| format!("Missing {name}"));
        let (weak, strong, mark) = (
            color("text-weak")?,
            color("text-strong")?,
            color("surface-3")?,
        );
        let size = args.number("size").ok_or("Missing passage size")? as f32;
        let line = args
            .number("lineHeight")
            .ok_or("Missing passage line height")? as f32;
        let corner = args.number("corner").ok_or("Missing passage corner")? as f32;
        let lead = if before.is_empty() { "" } else { "…" };
        let tail = if after.is_empty() { "" } else { "…" };
        let start = lead.len() + before.len();
        let cited = start..start + text.len();
        let marked = !before.is_empty() || !after.is_empty();
        let whole = format!("{lead}{before}{text}{after}{tail}");
        let spans = if marked {
            vec![rune::Span::new(cited.start, cited.end).color(strong)]
        } else {
            Vec::new()
        };
        let mut passage = rune::rich(whole, spans)
            .w_full()
            .font(rune::TextStyle::new(size, 400.).lh(line))
            .color(weak)
            .max_lines(2);
        if marked {
            passage = passage.text_highlight(TextHighlight::new(cited, mark).radius(corner));
        }
        Ok(passage)
    })
    .props(|p| {
        matches!(
            p,
            "before" | "text" | "after" | "size" | "lineHeight" | "corner"
        )
    })
}

fn flat_keeping_ends(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        let c = if c.is_whitespace() { ' ' } else { c };
        if c != ' ' || !out.ends_with(' ') {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINK: &str = "[Assistant quote](un-citation://v1/here/t/m?text=Ship%20it%20*now*&start=0&end=11&prefix=&suffix=)";

    #[test]
    fn a_message_comes_back_from_a_field_as_it_went_in() {
        for text in [
            String::new(),
            "No citation, [a link](https://example.com)".to_owned(),
            format!("Before {LINK} after {LINK}\nand {LINK}"),
            "[Assistant quote](un-citation://v1/cut".to_owned(),
        ] {
            assert_eq!(message(&edit_of(&text)), text);
        }
        let edit = edit_of(&format!("Before {LINK}"));
        assert_eq!(edit.text, "Before Ship it *now*\u{a0}\u{2003}");
        assert!(!without_labels(&edit).contains('*'));
        assert_eq!(without_labels(&edit).len(), edit.text.len());
    }

    #[test]
    fn a_citation_stands_apart_from_the_words_around_the_caret() {
        let mut edit = TextEdit::new("Checkthis");
        edit.set_caret(5);
        cite(&mut edit, LINK, None);
        assert_eq!(message(&edit), format!("Check {LINK} this"));
        let commented = LINK.replace("&suffix=", "&suffix=&comment=Why%3F");
        cite(&mut edit, &commented, Some(0));
        assert_eq!(message(&edit), format!("Check {commented} this"));
        assert_eq!(edit.text, "Check Why?\u{a0}\u{2003} this");
        assert!(edit.text[edit.focus..].starts_with("this"));
        edit.set_caret(edit.focus - 1);
        cite(&mut edit, LINK, None);
        assert_eq!(message(&edit), format!("Check {commented} {LINK} this"));
    }

    #[test]
    fn a_passage_is_placed_in_the_reply_as_it_reads() {
        let reply = "It **stops** a [single](https://example.com) command.\n\n- Still `open`: 🎈 it moves\n- Then rests";
        let place = place(reply, "open: 🎈 it\nmoves");
        assert_eq!(place.prefix, "t stops a single command. Still ");
        assert_eq!(place.suffix, " Then rests");
        assert_eq!((place.start, place.end), (33, 50));
    }
}
