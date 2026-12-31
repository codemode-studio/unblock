//! What a message points at: a file, a folder, a thread, an issue, a pull request, a skill, a model,
//! a machine or a secret kept out of it. In a message each is what the agent reads, a Markdown link or `$skill`,
//! and in a text field one pill whose id is that. A `/command` opens nothing, so it stays text.

use std::{
    borrow::Cow,
    cell::RefCell,
    collections::{BTreeSet, HashSet},
    ops::Range,
};

use rune::{Color, PillStyle, Pixels, TextEdit, TextHighlight};

const LABEL: usize = 38;
const THREAD: &str = "unblock://thread/";
const BOT: &str = "unblock://bot/";
const ROUTINE: &str = "unblock://routine/";
/// Each followed by the name of its icon: `unblock://model/claude/…`, `unblock://machine/laptop/…`.
const MODEL: &str = "unblock://model/";
const MACHINE: &str = "unblock://machine/";
/// Only in what a view draws: a message says `$name`.
const SKILL: &str = "unblock://skill/";
/// The file a pasted secret is in instead of the message.
const SECRET: &str = "un-secret://v1/";
/// A longer word than this names nothing.
const QUERY: usize = 200;

thread_local! {
    /// The skills on offer, as a message writes them: `$verify`.
    static KNOWN: RefCell<HashSet<String>> = RefCell::default();
}

pub fn know<'a>(names: impl IntoIterator<Item = &'a str>) {
    KNOWN.with_borrow_mut(|known| {
        for name in names {
            if !known.contains(name) {
                known.insert(name.to_owned());
            }
        }
    });
}

#[derive(Debug, PartialEq)]
enum Kind {
    File,
    Folder,
    Thread,
    Bot,
    Routine,
    Issue,
    Pull,
    Skill,
    Model,
    Machine,
    Secret,
}

struct Link<'a> {
    kind: Kind,
    label: Cow<'a, str>,
}

/// The references in `text`, in order.
pub fn all(text: &str) -> Vec<Range<usize>> {
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(next) = text[at..].find(['[', '$']) {
        let start = at + next;
        let end = match text.as_bytes()[start] {
            b'[' => link_end(&text[start..]),
            _ => name_end(text, start),
        };
        match end {
            Some(length) => {
                found.push(start..start + length);
                at = start + length;
            }
            None => at = start + 1,
        }
    }
    found
}

fn link_end(text: &str) -> Option<usize> {
    let close = label_end(text)?;
    let href = text[close..].strip_prefix("](")?;
    let end = href.find(|c: char| c == ')' || c.is_whitespace())?;
    let length = close + 2 + end + 1;
    (href[end..].starts_with(')') && parse(&text[..length]).is_some()).then_some(length)
}

/// Where the label that `text` starts with ends, its brackets escaped.
fn label_end(text: &str) -> Option<usize> {
    let mut escaped = false;
    for (at, c) in text.char_indices().skip(1) {
        match c {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            ']' => return Some(at),
            '[' | '\n' => return None,
            _ => {}
        }
    }
    None
}

fn name_end(text: &str, start: usize) -> Option<usize> {
    if !opens(&text[..start]) {
        return None;
    }
    let word = text[start..].split(char::is_whitespace).next()?;
    let name = word.trim_end_matches(['.', ',', ';', ':', '!', '?', ')']);
    KNOWN
        .with_borrow(|known| known.contains(name))
        .then_some(name.len())
}

/// Whether a name can start after `before`.
fn opens(before: &str) -> bool {
    before.is_empty() || before.ends_with(char::is_whitespace)
}

fn parse(source: &str) -> Option<Link<'_>> {
    if let Some(name) = source.strip_prefix('$') {
        let label = Cow::Borrowed(name);
        return Some(Link {
            kind: Kind::Skill,
            label,
        });
    }
    let close = label_end(source)?;
    let label = unescaped(&source[1..close]);
    let href = source[close..].strip_prefix("](")?.strip_suffix(')')?;
    let kind = kind_of(href)?;
    let label = match kind {
        Kind::Issue | Kind::Pull => {
            let number = label.split(' ').next()?;
            if number.strip_prefix('#') != href.rsplit('/').next() {
                return None;
            }
            Cow::Owned(number.to_owned())
        }
        Kind::File | Kind::Folder if name_of(&path_of(href)) != label => return None,
        _ => label,
    };
    Some(Link { kind, label })
}

fn path_of(href: &str) -> String {
    crate::citation::decoded(&href.replace('+', "%2B"))
}

fn name_of(path: &str) -> &str {
    let path = path.trim_end_matches('/');
    path.rsplit('/').next().unwrap_or(path)
}

/// What a link in a message goes to, when that is something a person can point at.
fn kind_of(href: &str) -> Option<Kind> {
    for (scheme, kind) in [
        (THREAD, Kind::Thread),
        (BOT, Kind::Bot),
        (ROUTINE, Kind::Routine),
        (SKILL, Kind::Skill),
        (MODEL, Kind::Model),
        (MACHINE, Kind::Machine),
        (SECRET, Kind::Secret),
    ] {
        if let Some(id) = href.strip_prefix(scheme) {
            return (!id.is_empty()).then_some(kind);
        }
    }
    if href.starts_with("https://") || href.starts_with("http://") {
        let (place, number) = href.rsplit_once('/')?;
        if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        return match place.rsplit('/').next()? {
            "issues" => Some(Kind::Issue),
            "pull" | "merge_requests" => Some(Kind::Pull),
            _ => None,
        };
    }
    let named = !href.contains(':') && !href.starts_with('#') && !name_of(href).is_empty();
    named.then(|| match href.ends_with('/') {
        true => Kind::Folder,
        false => Kind::File,
    })
}

fn unescaped(label: &str) -> Cow<'_, str> {
    if !label.contains('\\') {
        return Cow::Borrowed(label);
    }
    let mut out = String::with_capacity(label.len());
    let mut chars = label.chars();
    while let Some(c) = chars.next() {
        out.push(if c == '\\' {
            chars.next().unwrap_or(c)
        } else {
            c
        });
    }
    Cow::Owned(out)
}

pub fn label(source: &str) -> Option<String> {
    let label = parse(source)?.label;
    if label.chars().count() <= LABEL {
        return Some(label.into_owned());
    }
    let mut out: String = label.chars().take(LABEL).collect();
    out.truncate(out.trim_end().len());
    out.push('…');
    Some(out)
}

/// The web address of the issue or pull request `source` points at.
pub fn address(source: &str) -> Option<&str> {
    let link = parse(source)?;
    matches!(link.kind, Kind::Issue | Kind::Pull).then_some(())?;
    source.rsplit_once("](")?.1.strip_suffix(')')
}

pub fn icon(source: &str) -> Option<&'static str> {
    let kind = parse(source)?.kind;
    Some(symbol(&kind, href_of(source)))
}

/// Where the reference `source` leads, or `source` when it is a skill.
fn href_of(source: &str) -> &str {
    let href = source.rsplit_once("](").map(|(_, href)| href);
    href.and_then(|href| href.strip_suffix(')'))
        .unwrap_or(source)
}

/// The icon the link to a model or a machine names.
fn own_icon(href: &str) -> &str {
    let rest = href
        .strip_prefix(MODEL)
        .or_else(|| href.strip_prefix(MACHINE));
    rest.and_then(|rest| rest.split('/').next())
        .unwrap_or_default()
}

fn symbol(kind: &Kind, href: &str) -> &'static str {
    match kind {
        Kind::Model => crate::icons::known(own_icon(href)).unwrap_or("agent"),
        Kind::Machine => crate::icons::known(own_icon(href)).unwrap_or("machines"),
        Kind::File => "file",
        Kind::Folder => "folder",
        Kind::Thread => "chat",
        Kind::Bot => "bot",
        Kind::Routine => "clock",
        Kind::Issue => "issue",
        Kind::Pull => "pull-request",
        Kind::Skill => "book",
        Kind::Secret => "key",
    }
}

pub fn is(href: &str) -> bool {
    kind_of(href).is_some()
}

/// Whether the pill whose id is `source` stands for a secret.
pub fn is_secret(source: &str) -> bool {
    parse(source).is_some_and(|link| link.kind == Kind::Secret)
}

pub fn is_thread(href: &str) -> bool {
    matches!(kind_of(href), Some(Kind::Thread))
}

/// The file or folder `href` names.
pub fn path(href: &str) -> Option<String> {
    let href = href.strip_prefix("file://").unwrap_or(href);
    matches!(kind_of(href)?, Kind::File | Kind::Folder).then(|| path_of(href))
}

/// What the name of the link to `href` leaves out: a path, or an address.
pub fn help(href: &str) -> Option<String> {
    match kind_of(href)? {
        Kind::File | Kind::Folder => Some(path_of(href)),
        Kind::Issue | Kind::Pull => Some(href.to_owned()),
        Kind::Thread
        | Kind::Bot
        | Kind::Routine
        | Kind::Skill
        | Kind::Model
        | Kind::Machine
        | Kind::Secret => None,
    }
}

/// Each `$name` of `skills` in `text[range]`, with the link a sent message draws in its place.
pub fn named(
    text: &str,
    range: Range<usize>,
    skills: &BTreeSet<String>,
) -> Vec<(Range<usize>, String)> {
    text[range.clone()]
        .match_indices('$')
        .filter_map(|(at, _)| {
            let start = range.start + at;
            if !opens(&text[..start]) {
                return None;
            }
            let name = text[start + 1..range.end]
                .split(|c: char| {
                    !(c.is_ascii_lowercase() || c.is_ascii_digit() || ":_-".contains(c))
                })
                .next()?
                .trim_end_matches([':', '_', '-']);
            let stop = start + 1 + name.len();
            let next = text[stop..].chars().next();
            let ends = next.is_none_or(|c| !c.is_alphanumeric() && !"/(=".contains(c));
            (ends && skills.contains(name))
                .then(|| (start..stop, format!("[{name}]({SKILL}{name})")))
        })
        .collect()
}

/// The colors references are drawn in.
#[derive(Clone, Copy)]
pub struct Inks {
    pub link: Color,
    pub machine: Color,
    pub dark: bool,
}

impl Inks {
    pub fn key(self) -> impl std::hash::Hash {
        let bits = |c: Color| [c.r, c.g, c.b, c.a].map(f32::to_bits);
        (self.dark, bits(self.link), bits(self.machine))
    }
}

/// How a sent message draws the link to `href`, when it is a reference: as the field did.
pub fn drawn(href: &str, inks: Inks) -> Option<(PillStyle, Option<Pixels>)> {
    let kind = kind_of(href)?;
    let image = match kind {
        Kind::File => crate::file_icons::of(&path_of(href), inks.dark),
        Kind::Model => {
            let logo = own_icon(href);
            crate::images::provider(logo).or_else(|| crate::icons::colored(logo))
        }
        _ => None,
    };
    let color = match kind {
        Kind::Machine => inks.machine,
        _ => inks.link,
    };
    let look = look(color).icon(crate::icons::named(symbol(&kind, href)));
    Some((look, image))
}

/// How a text field draws the pill whose id is `source`, when it is a reference.
pub fn pill(source: &str, inks: Inks) -> Option<(PillStyle, Option<Pixels>)> {
    match source.strip_prefix('$') {
        Some(name) => drawn(&format!("{SKILL}{name}"), inks),
        None => parse(source).and_then(|_| drawn(href_of(source), inks)),
    }
}

/// Which of the models a sent message names `href` is, as its view numbered them: `…#0`.
pub fn model_at(href: &str) -> Option<usize> {
    href.strip_prefix(MODEL)?.rsplit_once('#')?.1.parse().ok()
}

/// An icon and a name in one color.
pub fn look(color: Color) -> PillStyle {
    PillStyle::new()
        .bg(Color::TRANSPARENT)
        .fg(color)
        .pad_x(0.)
        .margin_x(0.)
}

/// The word at the caret that starts to name something: `@`, `#`, `$` or `/` and what follows.
#[derive(Clone, Debug, PartialEq)]
pub struct Trigger {
    pub sign: char,
    pub query: String,
    pub range: Range<usize>,
}

pub fn trigger(edit: &TextEdit) -> Option<Trigger> {
    if edit.is_composing() || edit.anchor != edit.focus {
        return None;
    }
    let (text, caret) = (edit.text.as_str(), edit.focus);
    let after_pill = edit
        .pills()
        .map(|(range, _)| range.end)
        .filter(|end| *end <= caret)
        .last()
        .unwrap_or_default();
    let word = text[..caret]
        .rfind(char::is_whitespace)
        .map_or(0, |at| {
            at + text[at..].chars().next().map_or(0, char::len_utf8)
        })
        .max(after_pill);
    let opened = text[word..caret].trim_start_matches(['(', '"', '\'']);
    let start = caret - opened.len();
    let sign = opened.chars().next()?;
    let query = &opened[sign.len_utf8()..];
    let rest = text[caret..].split(char::is_whitespace).next()?;
    let line = text[..start].rfind('\n').map_or(0, |at| at + 1);
    let names = match sign {
        '@' => !query.contains('@'),
        '#' => !query.contains('#'),
        '$' => {
            !query.starts_with(|c: char| c.is_ascii_digit() || matches!(c, '.' | '$' | '{' | '('))
        }
        '/' => {
            text[..start].trim().is_empty()
                && after_pill == 0
                && !query.contains('/')
                && !rest.contains('/')
        }
        _ => false,
    };
    let in_code = text[line..start].matches('`').count() % 2 == 1
        || crate::view::cursor_in_unclosed_fence(text, caret);
    (names && !in_code && query.len() <= QUERY).then(|| Trigger {
        sign,
        query: query.to_owned(),
        range: start..caret,
    })
}

/// Names where the field `field` has its trigger, for the menu to open at.
pub fn mark(edit: &TextEdit, field: &str) -> Option<TextHighlight> {
    let Trigger { sign, range, .. } = trigger(edit)?;
    let mark = range.start..range.start + sign.len_utf8();
    Some(
        TextHighlight::new(mark.clone(), Color::TRANSPARENT)
            .pad(0.)
            .key(format!("{field}-trigger-{}", mark.start)),
    )
}

/// Puts `source` in place of the trigger at the caret, or takes the trigger out when it is empty.
/// A lone `@` or `$` starts a name instead, apart from the word before the caret.
pub fn complete(edit: &mut TextEdit, source: &str) {
    if matches!(source, "@" | "$") {
        let before = &edit.text[..edit.anchor.min(edit.focus)];
        let sign = match opens(before) {
            true => source.to_owned(),
            false => format!(" {source}"),
        };
        return edit.insert(&sign);
    }
    let range = trigger(edit).map_or(edit.focus..edit.focus, |trigger| trigger.range);
    let Some(label) = label(source) else {
        edit.set_selection(range.start, range.end);
        edit.insert(source);
        if !source.is_empty() {
            crate::citation::space_after(edit);
        }
        return;
    };
    if source.starts_with('$') {
        know([source]);
    }
    edit.replace_with_pill(range, source, &label);
    crate::citation::space_after(edit);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::citation::{edit_of, message};

    const FILE: &str = "[offline-queue.ts](packages/sync/src/offline-queue.ts)";
    const FOLDER: &str = "[(app)](apps/%28app%29/)";
    const THREAD: &str = r"[Fix \[one\] bug](unblock://thread/thread:1)";
    const ISSUE: &str = "[#154 Edits are lost](https://github.com/monodrive/app/issues/154)";

    #[test]
    fn a_message_keeps_what_it_points_at_through_a_field() {
        know(["$verify"]);
        let text = format!("Is {FILE} in {FOLDER}, {THREAD} or {ISSUE}? Use $verify.");
        let edit = edit_of(&text);
        assert_eq!(
            edit.text,
            "Is offline-queue.ts in (app), Fix [one] bug or #154? Use verify."
        );
        assert_eq!(message(&edit), text);
    }

    #[test]
    fn what_only_looks_like_a_reference_stays_text() {
        know(["$verify"]);
        for text in [
            "[a link](https://example.com)",
            "[docs](packages/sync/README.md)",
            "[#12 Notes](https://example.com/notes/12)",
            "costs $5, $HOME or a$verify",
            "/compact",
            "[open",
            "[x](",
        ] {
            assert_eq!(edit_of(text).pills().count(), 0, "{text}");
        }
    }

    fn at_end(text: &str) -> Option<(char, String)> {
        let mut edit = TextEdit::new(text);
        edit.set_caret(text.len());
        trigger(&edit).map(|found| (found.sign, found.query))
    }

    #[test]
    fn a_word_that_names_something_opens_the_menu() {
        for (text, sign, query) in [
            ("@", '@', ""),
            ("Look at @packages/sync", '@', "packages/sync"),
            ("Look (@index", '@', "index"),
            ("Fixes #15", '#', "15"),
            ("with $ver", '$', "ver"),
            ("/com", '/', "com"),
        ] {
            assert_eq!(at_end(text), Some((sign, query.to_owned())), "{text}");
        }
        for text in [
            "",
            "mail ana@home.example",
            "costs $5",
            "echo ${HOME",
            "## ",
            "##",
            "see /compact",
            "/etc/hosts",
            "`@index",
            "```\n@index",
            "done @index ",
        ] {
            assert_eq!(at_end(text), None, "{text}");
        }
    }

    #[test]
    fn a_choice_takes_the_place_of_what_was_typed() {
        let mut edit = TextEdit::new("Is @off the bug");
        edit.set_caret("Is @off".len());
        complete(&mut edit, FILE);
        assert_eq!(message(&edit), format!("Is {FILE} the bug"));
        assert!(edit.text[edit.focus..].starts_with("the bug"));
        assert_eq!(trigger(&edit), None);

        let mut edit = TextEdit::new("/mod");
        edit.set_caret(4);
        complete(&mut edit, "");
        assert_eq!(message(&edit), "");

        let mut edit = TextEdit::new("/com");
        edit.set_caret(4);
        complete(&mut edit, "/compact");
        assert_eq!(edit.text, "/compact ");
        assert_eq!((edit.pills().count(), edit.focus), (0, edit.text.len()));
    }

    #[test]
    fn a_sent_message_links_the_skills_that_open_and_leaves_the_rest() {
        let skills = ["verify", "release-notes", "path"].map(String::from).into();
        let found = |text: &str| -> Vec<String> {
            named(text, 0..text.len(), &skills)
                .into_iter()
                .map(|(range, _)| text[range].to_owned())
                .collect()
        };
        assert_eq!(
            found("Run $verify, then $release-notes and $unread."),
            ["$verify", "$release-notes"]
        );
        assert!(found("It costs $5 or a$b, $HOME and $path/to too").is_empty());
        assert!(found("/verify now").is_empty());
        assert_eq!(
            named("$verify", 0..7, &skills)[0].1,
            "[verify](unblock://skill/verify)"
        );
        assert!(is("unblock://skill/verify"));
        assert_eq!(help("apps/%28app%29/"), Some("apps/(app)/".into()));
        assert!(!is("https://example.com/docs") && !is("mailto:a@b.c") && !is("#part"));
    }
}
