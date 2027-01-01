use crate::{icons, images, reference, theme, view::Motion, window::Window};
use rune::{
    Color, Cursor, El, Image, InlineAlign, InlineBox, PopupItem, PopupMenu, TextStyle, Tx, col, el,
    row, text,
};
use rune_kit::{
    InputEdit, InputTransform, Markdown, MarkdownStyle,
    markdown::{Case, Highlight, InlineDecorations, MissingImage, StreamSourceKey, TableShrink},
    syntax::{Syntax, SyntaxTheme},
};
use rune_psychoscript::{Data, HostNode, Press};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeSet, HashMap, HashSet},
    path::Path,
    rc::Rc,
};

const DELEGATE_HEIGHT: f32 = 18.;

#[derive(Clone)]
pub struct LightboxImage {
    pub src: String,
    pub alt: String,
    pub image: Image,
    /// A smaller copy to show until `image` is decoded.
    pub preview: Option<Image>,
}

#[derive(Default)]
pub struct MarkdownState {
    wrapped: RefCell<HashSet<String>>,
    copied: RefCell<HashMap<String, f64>>,
    blocks: RefCell<HashMap<String, BlockStarts>>,
    epochs: Cell<u64>,
    palettes: Cell<u64>,
    pub(crate) passage: RefCell<Passage>,
}

/// The text last selected in a document that listens for it, which a field that takes the focus
/// clears. Its marks and place let it stay in view while something is written about it.
#[derive(Default)]
pub(crate) struct Passage {
    pub root: String,
    pub marks: Vec<rune::TextMark>,
    pub place: Option<PassagePlace>,
}

#[derive(Clone, Copy)]
pub(crate) struct PassagePlace {
    pub first: [f32; 4],
    pub last: [f32; 4],
    pub root: Option<[f32; 4]>,
}

struct BlockStarts {
    len: usize,
    digest: u64,
    starts: Rc<[usize]>,
    epoch: u64,
}

fn digest(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

impl MarkdownState {
    pub fn poll(&self, now: f64, tx: &mut rune::Tx) -> bool {
        let mut copied = self.copied.borrow_mut();
        let before = copied.len();
        copied.retain(|_, due| *due > now);
        if let Some(next) = copied.values().copied().reduce(f64::min) {
            tx.wake_at(next);
        }
        copied.len() != before
    }

    /// Where each top-level block of `src` starts. A source that only grew since `id` last asked
    /// is parsed from its last two blocks on: text added to the last line can join it to the block
    /// before, as a table's next row does, and moves no block before those.
    fn block_starts(&self, id: &str, src: &str) -> (Rc<[usize]>, StreamSourceKey) {
        let key = |epoch| StreamSourceKey::new(digest(id), epoch, src.len());
        let mut blocks = self.blocks.borrow_mut();
        let grown = blocks.get(id).filter(|known| {
            src.len() >= known.len
                && src.is_char_boundary(known.len)
                && digest(&src[..known.len]) == known.digest
        });
        let epoch = grown.map(|known| known.epoch).unwrap_or_else(|| {
            self.epochs.set(self.epochs.get() + 1);
            self.epochs.get()
        });
        let starts: Rc<[usize]> = match grown {
            Some(known) if known.len == src.len() => return (known.starts.clone(), key(epoch)),
            Some(known) => {
                let settled = &known.starts[..known.starts.len().saturating_sub(2)];
                let from = known.starts.get(settled.len()).copied().unwrap_or(0);
                let tail = top_level_block_starts(&src[from..]);
                settled
                    .iter()
                    .copied()
                    .chain(tail.into_iter().map(|start| start + from))
                    .collect()
            }
            None => top_level_block_starts(src).into(),
        };
        if blocks.len() >= 1024 {
            blocks.clear();
        }
        blocks.insert(
            id.to_owned(),
            BlockStarts {
                len: src.len(),
                digest: digest(src),
                starts: starts.clone(),
                epoch,
            },
        );
        (starts, key(epoch))
    }

    fn is_wrapped(&self, key: &str) -> bool {
        self.wrapped.borrow().contains(key)
    }

    fn toggle_wrap(&self, key: String) {
        let mut wrapped = self.wrapped.borrow_mut();
        if !wrapped.remove(&key) {
            wrapped.insert(key);
        }
    }

    fn is_copied(&self, key: &str) -> bool {
        self.copied.borrow().contains_key(key)
    }

    fn mark_copied(&self, key: String, until: f64) {
        self.copied.borrow_mut().insert(key, until);
    }

    /// Rebuilds the frames around code and diagrams, which are kept until their key changes.
    pub(crate) fn repaint(&self) {
        self.palettes.set(self.palettes.get().wrapping_add(1));
    }

    fn copy_digest(&self, prefix: &str) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        let copied = self.copied.borrow();
        let mut keys: Vec<&str> = copied
            .keys()
            .filter(|k| k.starts_with(prefix))
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        keys.hash(&mut h);
        h.finish()
    }

    fn wrap_digest(&self, prefix: &str) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        let wrapped = self.wrapped.borrow();
        let mut keys: Vec<&str> = wrapped
            .iter()
            .filter(|k| k.starts_with(prefix))
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        keys.hash(&mut h);
        h.finish()
    }
}

#[derive(Clone, Copy)]
struct Palette {
    bg_base: Color,
    bg_weak: Color,
    surface_1: Color,
    surface_2: Color,
    surface_3: Color,
    surface_4: Color,
    surface_hover: Color,
    surface_press: Color,
    text_strong: Color,
    text_weak: Color,
    text_weaker: Color,
    text_interactive: Color,
    text_machine: Color,
    border_strong: Color,
    border_base: Color,
    border_weak: Color,
    accent: Color,
    status_success: Color,
    status_warning: Color,
    status_danger: Color,
    status_info: Color,
    status_success_bg: Color,
    status_danger_bg: Color,
    md_heading: Color,
    md_strong: Color,
    md_quote: Color,
    md_code: Color,
    scrim: Color,
    radius: theme::Radius,
}

impl Palette {
    fn from_map(map: &theme::Palette) -> Self {
        let get = |k: &str, fallback: Color| map.get(k).copied().unwrap_or(fallback);
        let hex = |s: &str| rune::color::hex(s).unwrap_or(Color::WHITE);
        let text_strong = get("text-strong", Color::WHITE);
        let text_weak = get("text-weak", text_strong.alpha(0.7));
        let text_weaker = get("text-weaker", text_strong.alpha(0.5));
        let text_interactive = get("text-interactive", hex("#A2BCFF"));
        let bg_base = get("bg-base", hex("#161616"));
        let bg_weak = get("bg-weak", hex("#080808"));
        let surface_1 = get("surface-1", hex("#242424"));
        let surface_2 = get("surface-2", hex("#2E2E2E"));
        let surface_3 = get("surface-3", hex("#3A3A3A"));
        let surface_4 = get("surface-4", hex("#5C5C5C"));
        let surface_hover = get("surface-hover", Color::WHITE.alpha(0.06));
        let surface_press = get("surface-press", Color::WHITE.alpha(0.1));
        let border_strong = get("border-strong", Color::WHITE.alpha(0.2));
        let border_base = get("border-base", Color::WHITE.alpha(0.1));
        let border_weak = get("border-weak", Color::WHITE.alpha(0.08));
        let accent = get("accent", hex("#3B5CF6"));
        let status_success = get("status-success", hex("#6BD586"));
        let status_warning = get("status-warning", hex("#F2CF76"));
        let status_danger = get("status-danger", hex("#F17471"));
        let status_info = get("status-info", hex("#7698FD"));
        let status_success_bg = get("status-success-bg", status_success.alpha(0.16));
        let status_danger_bg = get("status-danger-bg", status_danger.alpha(0.16));
        Self {
            bg_base,
            bg_weak,
            surface_1,
            surface_2,
            surface_3,
            surface_4,
            surface_hover,
            surface_press,
            text_strong,
            text_weak,
            text_weaker,
            text_interactive,
            text_machine: get("text-machine", text_interactive),
            border_strong,
            border_base,
            border_weak,
            accent,
            status_success,
            status_warning,
            status_danger,
            status_info,
            status_success_bg,
            status_danger_bg,
            md_heading: get("markdown-heading", text_strong),
            md_strong: get("markdown-strong", text_strong),
            md_quote: get("markdown-quote", text_weak),
            md_code: get("markdown-code", text_interactive),
            scrim: get("scrim", Color::BLACK.alpha(0.6)),
            radius: map.radius,
        }
    }

    fn is_dark(&self) -> bool {
        (0.2126 * self.bg_base.r + 0.7152 * self.bg_base.g + 0.0722 * self.bg_base.b) < 0.5
    }
}

pub(crate) fn syntax_theme_for_colors(colors: &theme::Palette) -> SyntaxTheme {
    syntax_theme(&Palette::from_map(colors))
}

fn syntax_theme(p: &Palette) -> SyntaxTheme {
    let base = SyntaxTheme::neutral(p.is_dark());
    base.with(Syntax::Keyword, p.text_interactive)
        .with(Syntax::String, p.status_success)
        .with(Syntax::Number, p.status_warning)
        .with(Syntax::Comment, p.text_weaker)
        .with(Syntax::Type, p.status_warning.mix(p.text_strong, 0.2))
        .with(Syntax::Function, p.status_info.mix(p.text_strong, 0.15))
        .with(
            Syntax::Property,
            p.text_strong.mix(p.text_interactive, 0.25),
        )
        .with(Syntax::Punctuation, p.text_weak)
        .with(Syntax::Operator, p.text_weak)
        .with(Syntax::Inserted, p.status_success)
        .with(Syntax::Deleted, p.status_danger)
        .with(Syntax::Heading, p.md_heading)
        .with(Syntax::Link, p.text_interactive)
}

fn markdown_style(p: &Palette, max_width: Option<f32>, (sans, mono): (f32, f32)) -> MarkdownStyle {
    let body = TextStyle::new(sans, 400.0).lh(22.0);
    let h1 = TextStyle::new(sans + 6., 600.0).lh(28.0);
    let h2 = TextStyle::new(sans + 3., 600.0).lh(24.0);
    let h3 = TextStyle::new(sans + 1., 600.0).lh(22.0);
    let h4 = TextStyle::new(sans, 600.0).lh(20.0);
    let code = TextStyle::new(mono, 400.0).mono().lh(21.0);
    let table_font = TextStyle::new(sans - 1., 400.0).lh(20.0);

    let mut style = MarkdownStyle::neutral(p.is_dark())
        .text(p.text_strong)
        .muted(p.text_weak)
        .link(p.text_interactive)
        .link_underline(p.text_interactive.alpha(0.38))
        .link_hover(p.text_interactive)
        .inline_code_bg(p.surface_press)
        .inline_code_text(p.md_code)
        .inline_code_font(0.9, 400.0)
        .inline_code_pad(4.0)
        .code_block(p.surface_1.alpha(0.), Color::TRANSPARENT)
        .code_block_text(p.text_strong)
        .plain_code_text(p.text_strong)
        .code_block_font(code)
        .code_block_padding(12.0, 10.0)
        .code_block_radius(0.0)
        .body_font(body)
        .heading_font(1, h1)
        .heading_font(2, h2)
        .heading_font(3, h3)
        .heading_font(4, h4)
        .heading_color(p.md_heading)
        .strong_weight(600.0)
        .strong_color(p.md_strong)
        .quote(p.border_strong, 2.5, 12.0, p.md_quote)
        .rule(p.border_weak)
        .list(24.0, 4.0)
        .list_markers_outside(false)
        .paragraph_margin(0.0, 10.0)
        .heading_margin(1, 20.0, 8.0)
        .heading_margin(2, 18.0, 6.0)
        .heading_margin(3, 14.0, 4.0)
        .heading_margin(4, 12.0, 4.0)
        .image_margin(10.0, 10.0)
        .code_margin(8.0, 10.0)
        .table_radius(p.radius.md)
        .table_margin(10.0, 12.0)
        .table(p.border_weak, p.surface_1)
        .table_outline(Some(p.border_base))
        .table_rules(p.border_weak)
        .table_header_fill(p.surface_1)
        .table_header_text(p.text_strong)
        .table_header_rule(p.border_base)
        .table_header_weight(500.0)
        .table_row_hover(Some(p.surface_hover))
        .table_font(table_font)
        .table_cell_padding(12.0, 8.0)
        .table_scroll_bar(p.surface_3, p.surface_4)
        .table_full_width(true)
        .table_shrink(TableShrink::Proportional)
        .diff(
            theme::over(p.status_success_bg, p.surface_1),
            theme::over(p.status_danger_bg, p.surface_1),
        )
        .diff_text(p.status_success, p.status_danger)
        .diff_hunk(p.text_interactive)
        .syntax_theme(syntax_theme(p))
        .selection(p.accent.alpha(0.32))
        .highlight_bg(p.status_warning.alpha(0.22))
        .highlight_fg(Some(p.text_strong))
        .highlight_current_bg(p.status_warning.alpha(0.38))
        .highlight_current_fg(Some(p.text_strong))
        .highlight_current_ring(Some((p.status_warning, 1.0)))
        .diagram_surface(p.bg_weak, Color::TRANSPARENT, p.surface_1)
        .diagram(p.surface_1, p.border_strong, p.text_weak)
        .diagram_note(p.surface_2, p.border_base)
        .diagram_hover(p.text_interactive, true)
        .diagram_font(TextStyle::new(12.0, 400.0).lh(16.0))
        .diagram_max_width(max_width.unwrap_or(720.0).max(240.0));

    if let Some(w) = max_width.filter(|w| w.is_finite() && *w > 120.0) {
        style = style.text_width(w);
    }
    style
}

#[allow(clippy::too_many_arguments)]
fn header_button(
    key: String,
    (title, state): (&str, &str),
    icon_name: &str,
    icon_color: Color,
    text_color: Color,
    (hover_fill, active_fill): (Color, Option<Color>),
    radius: f32,
) -> El {
    let mut r = row()
        .key(key)
        .role("button")
        .label(state)
        .help(state)
        .focusable(true)
        .h(22.0)
        .px(7.0)
        .gap(5.0)
        .center_y()
        .radius(radius)
        .cursor(Cursor::Pointer)
        .hover_fill(hover_fill);
    if let Some(fill) = active_fill {
        r = r.fill(fill);
    }
    if let Some(glyph) = icons::render(icon_name, 12.0, icon_color) {
        r = r.child(glyph);
    }
    r.child(
        text(title)
            .font(TextStyle::new(12.0, 500.0).lh(16.0))
            .color(text_color),
    )
}

fn frame_card(key: String, title: &str, p: Palette, actions: Vec<El>, body: El) -> El {
    let header = row().w_full().h(32.0).px(12.0).gap(8.0).center_y().child(
        text(title)
            .font(TextStyle::new(12.0, 400.0).mono().lh(16.0))
            .color(p.text_weaker)
            .grow(1.0),
    );
    col()
        .key(key)
        .w_full()
        .fill(p.surface_1)
        .radius(p.radius.panel)
        .border(0.5, p.border_base)
        .clip_rounded(p.radius.panel)
        .child(header.child(crate::view::toolbar_actions().children(actions)))
        .child(el().w_full().h(1.0).fill(p.border_weak))
        .child(body)
}

struct AlertSpec {
    title: &'static str,
    icon: &'static str,
    accent: Color,
}

fn detect_alert(quote_text: &str, p: Palette) -> Option<(AlertSpec, &str)> {
    let trimmed = quote_text.trim_start();
    let kinds: [(&str, AlertSpec); 5] = [
        (
            "[!NOTE]",
            AlertSpec {
                title: "Note",
                icon: "attention",
                accent: p.text_weak,
            },
        ),
        (
            "[!TIP]",
            AlertSpec {
                title: "Tip",
                icon: "done",
                accent: p.text_weak,
            },
        ),
        (
            "[!IMPORTANT]",
            AlertSpec {
                title: "Important",
                icon: "attention",
                accent: p.text_weak,
            },
        ),
        (
            "[!WARNING]",
            AlertSpec {
                title: "Warning",
                icon: "attention",
                accent: p.text_weak,
            },
        ),
        (
            "[!CAUTION]",
            AlertSpec {
                title: "Caution",
                icon: "failed",
                accent: p.text_weak,
            },
        ),
    ];
    for (marker, spec) in kinds {
        if let Some(rest) = trimmed.strip_prefix(marker)
            && (rest.is_empty() || rest.starts_with(char::is_whitespace))
        {
            return Some((spec, rest.trim()));
        }
    }
    None
}

fn strip_line_suffix(url: &str) -> &str {
    if let Some((head, tail)) = url.rsplit_once("#L")
        && !tail.is_empty()
        && tail
            .bytes()
            .all(|b| b.is_ascii_digit() || b == b'-' || b == b'L')
    {
        return head;
    }
    if let Some((head, tail)) = url.rsplit_once(':')
        && !tail.is_empty()
        && tail.bytes().all(|b| b.is_ascii_digit())
    {
        return head;
    }
    url
}

fn top_level_block_starts(src: &str) -> Vec<usize> {
    use pulldown_cmark::{Event, Options, Parser, Tag};
    let opts = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let mut starts = Vec::new();
    let mut depth = 0usize;
    let line_start = |at: usize| {
        let clamped = at.min(src.len());
        src[..clamped].rfind('\n').map_or(0, |i| i + 1)
    };
    for (event, range) in Parser::new_ext(src, opts).into_offset_iter() {
        match event {
            Event::Start(
                Tag::Paragraph
                | Tag::Heading { .. }
                | Tag::BlockQuote(_)
                | Tag::CodeBlock(_)
                | Tag::List(_)
                | Tag::Table(_)
                | Tag::HtmlBlock,
            ) => {
                if depth == 0 {
                    let s = line_start(range.start);
                    if starts.last() != Some(&s) {
                        starts.push(s);
                    }
                }
                depth += 1;
            }
            Event::End(
                pulldown_cmark::TagEnd::Paragraph
                | pulldown_cmark::TagEnd::Heading(_)
                | pulldown_cmark::TagEnd::BlockQuote(_)
                | pulldown_cmark::TagEnd::CodeBlock
                | pulldown_cmark::TagEnd::List(_)
                | pulldown_cmark::TagEnd::Table
                | pulldown_cmark::TagEnd::HtmlBlock,
            ) => {
                depth = depth.saturating_sub(1);
            }
            Event::Rule if depth == 0 => {
                let s = line_start(range.start);
                if starts.last() != Some(&s) {
                    starts.push(s);
                }
            }
            _ => {}
        }
    }
    if starts.is_empty() && !src.trim().is_empty() {
        starts.push(0);
    }
    starts
}

fn shown_image(source: &Data) -> Option<rune::Image> {
    images::resolve_image(source.get("src").as_str()?, source.get("cwd").as_str())
}

/// What the link that loads an image from the web starts with, before the image's address.
const LOAD_IMAGE: &str = "unblock-image:";

fn is_web(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

/// Follows a pressed link to the web: where `follow` takes it, or to the default browser without one
/// or with ⌘ or Ctrl held.
pub(crate) fn follow_link(window: &mut Window, url: &str, follow: Option<&Press>, tx: &mut Tx) {
    match follow.filter(|_| !tx.mods().primary()) {
        Some(follow) => follow.run(window, tx, vec![("href", Data::String(url.to_owned()))]),
        None => {
            let _ = tx.open_url(url);
        }
    }
}

/// What a right-click on the link to `url` offers, and what its copy item copies.
pub(crate) fn link_menu(url: &str, here: bool) -> Option<(PopupMenu, String)> {
    let menu = PopupMenu::new();
    let copy = |title: &str| PopupItem::new("copy", title);
    if is_web(url) {
        let menu = match here {
            true => menu.item(PopupItem::new("here", "Open in Unblock")),
            false => menu,
        };
        let menu = menu.item(PopupItem::new("browser", "Open in default browser"));
        return Some((menu.item(copy("Copy link")), url.to_owned()));
    }
    if let Some(address) = url.strip_prefix("mailto:") {
        return Some((menu.item(copy("Copy address")), address.to_owned()));
    }
    if reference::is_thread(url) {
        return Some((menu.item(copy("Copy link")), url.to_owned()));
    }
    let path = reference::path(strip_line_suffix(url))?;
    Some((menu.item(copy("Copy path")), path))
}

/// Does what was `picked` of [`link_menu`] with the link to `url`.
pub(crate) fn pick_link(
    window: &mut Window,
    picked: &str,
    url: String,
    copied: String,
    open_here: Option<Press>,
    tx: &mut Tx,
) {
    match picked {
        "here" => {
            if let Some(open) = open_here {
                open.run(window, tx, vec![("href", Data::String(url))]);
            }
        }
        "browser" => {
            let _ = tx.open_url(&url);
        }
        "copy" => tx.copy(copied),
        _ => {}
    }
}

fn is_pill(url: &str) -> bool {
    let url = url.trim();
    url.starts_with("t3-context://") || url.starts_with(LOAD_IMAGE)
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum WebImage {
    Loading,
    Loaded,
    Failed,
}

/// The host an address leads to, without the user name that can make it look like another.
fn host_of(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let authority = rest.split(['/', '\\', '?', '#']).next().unwrap_or(rest);
    authority.rsplit('@').next().unwrap_or(authority)
}

fn escaped(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '&' | '<' | '>' | '\\' | '[' | ']' | '(' | ')' | '*' | '_' | '`' | '|' | '~' => {
                format!("&#{};", c as u32)
            }
            c => c.to_string(),
        })
        .collect()
}

fn offer_of(url: &str, state: Option<WebImage>) -> String {
    let host = escaped(host_of(url));
    match state {
        Some(WebImage::Loading) => format!("Loading image from {host}…"),
        Some(WebImage::Failed) => {
            format!(
                "[Try image from {host} again](<{LOAD_IMAGE}{}>)",
                escaped(url)
            )
        }
        _ => format!("[Load image from {host}](<{LOAD_IMAGE}{}>)", escaped(url)),
    }
}

/// Puts a link that loads it in the place of each image from the web that isn't loaded, since
/// only asking for it already tells its site, and one in the place of each `$name` of `skills`.
fn link_up(
    images: Option<std::collections::BTreeMap<String, WebImage>>,
    skills: BTreeSet<String>,
) -> InputTransform {
    let key = (images.clone(), skills.clone());
    InputTransform::new(move |text| {
        use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd, TextMergeWithOffset};
        let mut edits = Vec::new();
        let mut link = None;
        let mut offers = Vec::new();
        let mut in_code = false;
        let events = Parser::new_ext(text, Options::ENABLE_TABLES).into_offset_iter();
        for (event, range) in TextMergeWithOffset::new(events) {
            match event {
                Event::Start(Tag::CodeBlock(_)) => in_code = true,
                Event::End(TagEnd::CodeBlock) => in_code = false,
                Event::Text(_) if !skills.is_empty() && !in_code && link.is_none() => {
                    edits.extend(
                        reference::named(text, range, &skills)
                            .into_iter()
                            .map(|(range, link)| InputEdit::new(range, link)),
                    );
                }
                Event::Start(Tag::Link { .. }) => link = Some(range),
                Event::Start(Tag::Image { dest_url, .. }) if is_web(&dest_url) => {
                    let Some(known) = &images else { continue };
                    let state = known.get(dest_url.as_ref()).copied();
                    if state == Some(WebImage::Loaded) {
                        continue;
                    }
                    let offer = offer_of(&dest_url, state);
                    if link.is_some() {
                        offers.push(offer);
                    } else {
                        edits.push(InputEdit::new(range, offer));
                    }
                }
                Event::End(TagEnd::Link) => {
                    if let Some(range) = link.take()
                        && !offers.is_empty()
                    {
                        edits.push(InputEdit::new(range, std::mem::take(&mut offers).join(" ")));
                    }
                }
                _ => {}
            }
        }
        edits
    })
    .key(key)
}

pub fn node(
    palette_map: theme::Colors,
    motion: Rc<Motion>,
    state: Rc<MarkdownState>,
    sizes: Rc<std::cell::Cell<(f32, f32)>>,
) -> HostNode {
    HostNode::new("markdown", move |args| {
        let palette = Palette::from_map(&palette_map.borrow());
        let src = args.string("text").unwrap_or_default().to_owned();
        if src.is_empty() {
            return Ok(el().w_full().h(0.0));
        }
        let doc_id = args.string("id").unwrap_or("md").to_owned();
        let cwd = args.string("cwd").map(str::to_owned);
        let sources = match args.data("images") {
            Some(Data::Map(sources)) => sources,
            _ => Default::default(),
        };
        let images_coming = sources.values().any(|source| match source {
            Data::Map(source) if source.is_empty() => true,
            source => shown_image(source).is_some_and(|image| !image.is_ready()),
        });
        let streaming = args.flag("streaming");
        let web_only = args.flag("webOnly");
        let references = args.flag("references");
        let selectable = args
            .data("selectable")
            .and_then(|d| d.as_bool())
            .unwrap_or(true);
        let max_width = args.number("maxWidth").map(|n| n as f32);
        let on_link = args.press_later("onLink");
        let on_open_here = args.press_later("onOpenHere");
        let on_follow = args.press_later("onFollow");
        let on_media = args.press_later("onMedia");
        let on_load_image = args.press_later("onLoadImage");
        let elsewhere = args.flag("elsewhere");
        let skills: BTreeSet<String> = match args.data("skills") {
            Some(Data::List(names)) => names
                .iter()
                .filter_map(|name| name.as_str().map(str::to_owned))
                .collect(),
            _ => Default::default(),
        };
        // How each model the message names is getting on, drawn beside its name.
        let delegates: HashMap<usize, (f32, El)> = match args.data("delegates") {
            Some(Data::List(slots)) => slots
                .iter()
                .filter_map(|slot| {
                    let at = slot.get("at").as_f64()? as usize;
                    Some((at, slot.get("width").as_f64()? as f32))
                })
                .collect::<Vec<_>>()
                .into_iter()
                .zip(args.children.drain(..))
                .map(|((at, width), node)| (at, (width, node)))
                .collect(),
            _ => Default::default(),
        };
        let web_images = (on_load_image.is_some() && src.contains("![") && src.contains("http"))
            .then(|| {
                sources
                    .iter()
                    .filter(|(url, _)| is_web(url))
                    .map(|(url, source)| {
                        let state = match source {
                            Data::Map(source) if source.is_empty() => WebImage::Loading,
                            Data::Map(_) => WebImage::Loaded,
                            _ => WebImage::Failed,
                        };
                        (url.to_string(), state)
                    })
                    .collect()
            });
        let on_preview_html = args.press_later("onPreviewHtml");
        let on_select = args.press_later("onSelect");
        let highlight_query = args
            .string("highlightQuery")
            .filter(|q| !q.is_empty())
            .map(str::to_owned);
        let highlight_occurrence = args.number("highlightOccurrence").map(|n| n as usize);
        let highlight_key = args
            .string("highlightKey")
            .filter(|k| !k.is_empty())
            .map(str::to_owned);

        let style = markdown_style(&palette, max_width, sizes.get());
        let (block_starts, stream) = state.block_starts(&doc_id, &src);
        let mut highlights = Vec::new();
        let mut active_block = None;
        if let Some(query) = &highlight_query {
            let matches = Markdown::find(&src, query, Case::Insensitive);
            let active = highlight_occurrence
                .filter(|occ| *occ < matches.len())
                .or((!matches.is_empty()).then_some(0));
            if let Some(key) = highlight_key
                && let Some(range) = active.and_then(|idx| matches[idx].first())
            {
                active_block = block_starts
                    .iter()
                    .copied()
                    .rfind(|&start| start <= range.start)
                    .or_else(|| block_starts.first().copied())
                    .map(|start| (start, key));
            }
            highlights = matches
                .into_iter()
                .enumerate()
                .map(|(idx, ranges)| {
                    let hl = if active == Some(idx) {
                        Highlight::current()
                    } else {
                        Highlight::new()
                    };
                    (ranges, hl)
                })
                .collect();
        }
        let mut md = Markdown::for_stream(stream)
            .streaming(streaming)
            .selectable(selectable)
            .scroll_wide(true)
            .wrap_anywhere(true)
            .windowed(true)
            .missing_image(if images_coming {
                MissingImage::AltText
            } else {
                MissingImage::Glyph
            });
        if !highlights.is_empty() {
            md = md.highlights(highlights);
        }
        if !skills.is_empty() || web_images.is_some() {
            md = md.input_transform(link_up(web_images, skills));
        }
        md = md.block_keys(block_starts.iter().enumerate().map(
            |(idx, &start)| match &active_block {
                Some((active, key)) if *active == start => (start, key.clone()),
                _ => (start, format!("{doc_id}-{idx}")),
            },
        ));

        // Style t3-context:// links as subtle inline pills with tooltips
        md = md
            .link_style(move |url| {
                if is_pill(url) {
                    let resting = rune::Span::new(0, 0)
                        .color(palette.text_interactive)
                        .weight(500.0)
                        .bg(palette.surface_2, 4.0);
                    let hover = rune::LinkPaint::new()
                        .color(palette.text_strong)
                        .bg(palette.surface_3)
                        .ring(palette.border_strong, 0.5);
                    Some((resting, hover))
                } else {
                    None
                }
            })
            .link_ring(move |url| is_pill(url).then_some((palette.border_base, 0.5)))
            .link_help(move |url| {
                let trimmed = url.trim();
                if references && reference::is(trimmed) {
                    return reference::help(trimmed);
                }
                if let Some(rest) = trimmed.strip_prefix("t3-context://") {
                    return (!rest.is_empty()).then(|| rest.to_owned());
                }
                if trimmed.starts_with("unblock://") {
                    return Some(trimmed.to_owned());
                }
                trimmed.strip_prefix(LOAD_IMAGE).map(str::to_owned)
            });

        if references {
            let inks = reference::Inks {
                link: palette.text_interactive,
                machine: palette.text_machine,
                dark: crate::file_icons::on_dark(palette.text_strong),
            };
            md = md
                .link_pill(move |url| reference::drawn(url, inks))
                .link_pill_key(inks.key());
        }
        if !delegates.is_empty() {
            md = md.on_inline_text(move |text, _| {
                let mut out = InlineDecorations::new();
                for (_, end, href) in text.links() {
                    let at = reference::model_at(href);
                    if let Some((width, node)) = at.and_then(|at| delegates.get(&at)) {
                        let slot = InlineBox::new(*width, DELEGATE_HEIGHT)
                            .align(InlineAlign::TextCenter)
                            .keep_with_prev(true);
                        out.push_box_at(*end, slot, node.clone());
                    }
                }
                out
            });
        }

        md = md.on_link_secondary(move |_: &mut Window, url, point: rune::PointerPress, tx| {
            let open_here = on_open_here.clone();
            let Some((menu, copied)) = link_menu(url.trim(), open_here.is_some()) else {
                return;
            };
            let href = url.trim().to_owned();
            tx.popup_menu(menu, point, move |window: &mut Window, picked, tx| {
                if let Some(picked) = picked {
                    pick_link(window, picked, href, copied, open_here, tx);
                }
            });
        });

        let link_cwd = cwd.clone();
        md = md.on_link_tx::<Window>(move |window, url, tx| {
            let trimmed = url.trim();
            if let Some(image) = trimmed.strip_prefix(LOAD_IMAGE) {
                if let Some(handler) = &on_load_image {
                    handler.run(window, tx, vec![("src", Data::String(image.to_owned()))]);
                }
                return;
            }
            if is_web(trimmed) {
                let follow = if web_only { &on_link } else { &on_follow };
                follow_link(window, trimmed, follow.as_ref(), tx);
                return;
            }
            if !web_only && trimmed.starts_with("mailto:") {
                let _ = tx.open_url(trimmed);
                return;
            }
            if web_only {
                return;
            }
            if trimmed.starts_with("t3-context://") || trimmed.starts_with("unblock://") {
                if let Some(handler) = &on_link {
                    handler.run(window, tx, vec![("href", Data::String(trimmed.to_owned()))]);
                }
                return;
            }
            let stripped = strip_line_suffix(trimmed);
            let in_workspace = link_cwd.as_deref().is_some_and(|dir| {
                let raw = stripped.strip_prefix("file://").unwrap_or(stripped);
                let p = Path::new(raw);
                !p.is_absolute() || p.starts_with(Path::new(dir))
            });
            if (in_workspace || elsewhere)
                && let Some(handler) = &on_link
            {
                handler.run(window, tx, vec![("href", Data::String(trimmed.to_owned()))]);
                return;
            }
            if let Some(path) = images::resolve_local_path(stripped, link_cwd.as_deref())
                && path.exists()
            {
                if let Some(handler) = on_media.as_ref().filter(|_| crate::files::is_media(&path)) {
                    let path = path.to_string_lossy().into_owned();
                    handler.run(window, tx, vec![("path", Data::String(path))]);
                } else {
                    let _ = tx.open_path(&path);
                }
                return;
            }
            if let Some(handler) = &on_link {
                handler.run(window, tx, vec![("href", Data::String(trimmed.to_owned()))]);
            }
        });

        // Inline & block images via ImageCache + click-to-zoom lightbox
        let image_cwd = cwd.clone();
        let sources = Rc::new(sources);
        let shown = sources.clone();
        md = md
            .images(move |img_src| {
                if web_only {
                    return None;
                }
                match shown.get(img_src) {
                    Some(source) => shown_image(source),
                    None if elsewhere => None,
                    None => images::resolve_image(img_src, image_cwd.as_deref()),
                }
            })
            .image_frame(move |img_el, frame| {
                let src_owned = sources
                    .get(frame.src)
                    .and_then(|source| source.get("src").as_str())
                    .unwrap_or(frame.src)
                    .to_owned();
                let alt_owned = if frame.alt.is_empty() {
                    frame.src.rsplit('/').next().unwrap_or_default().to_owned()
                } else {
                    frame.alt.to_owned()
                };
                let img_owned = frame.image.clone();
                img_el
                    .radius(palette.radius.lg)
                    .border(0.5, palette.border_base)
                    .on_press(move |window: &mut Window, tx: &mut rune::Tx| {
                        window.open_lightbox(
                            LightboxImage {
                                src: src_owned.clone(),
                                alt: alt_owned.clone(),
                                image: img_owned.clone(),
                                preview: None,
                            },
                            tx,
                        );
                    })
            });

        // Per-block wrap state
        let wrap_prefix = format!("{doc_id}:wrap:");
        let wrap_state = state.clone();
        let wrap_prefix_fn = wrap_prefix.clone();
        md = md
            .code_wrap_key(state.wrap_digest(&wrap_prefix))
            .code_wrap(move |index, _| wrap_state.is_wrapped(&format!("{wrap_prefix_fn}{index}")));

        // Code block card header (language + optional HTML preview + wrap + copy)
        let copy_prefix = format!("{doc_id}:copy:");
        let frame_key = (
            state.palettes.get(),
            state.copy_digest(&copy_prefix),
            state.wrap_digest(&wrap_prefix),
            on_preview_html.is_some(),
        );
        let code_state = state.clone();
        let code_motion = motion.clone();
        let code_doc_id = doc_id.clone();
        let code_preview_cb = on_preview_html.clone();
        md = md.code_frame_key(frame_key).code_frame(move |card, frame| {
            let lang = frame.language.unwrap_or("text");
            let copy_key = format!("{code_doc_id}:copy:code:{}", frame.index);
            let wrap_key = format!("{code_doc_id}:wrap:{}", frame.index);
            let is_copied = code_state.is_copied(&copy_key);
            let is_wrapped = frame.wrapped;

            let mut actions = Vec::new();
            if let Some(preview_cb) = &code_preview_cb
                && matches!(lang.to_ascii_lowercase().as_str(), "html" | "htm" | "svg")
            {
                let preview_cb = preview_cb.clone();
                let source = frame.source.to_owned();
                let language = lang.to_owned();
                let idx = frame.index;
                let btn = header_button(
                    format!("{code_doc_id}-preview-{idx}"),
                    ("Preview", "Preview"),
                    "eye",
                    palette.text_interactive,
                    palette.text_interactive,
                    (palette.surface_hover, None),
                    palette.radius.lg,
                )
                .on_press(move |window: &mut Window, tx: &mut rune::Tx| {
                    preview_cb.run(
                        window,
                        tx,
                        vec![
                            ("index", Data::Integer(idx as i64)),
                            ("language", Data::String(language.clone())),
                            ("source", Data::String(source.clone())),
                        ],
                    );
                });
                actions.push(btn);
            }

            {
                let st = code_state.clone();
                let mo = code_motion.clone();
                let wk = wrap_key.clone();
                let btn = header_button(
                    format!("{code_doc_id}-wrap-{}", frame.index),
                    ("Wrap", if is_wrapped { "Wrapped" } else { "Wrap" }),
                    "details",
                    if is_wrapped {
                        palette.text_strong
                    } else {
                        palette.text_weaker
                    },
                    if is_wrapped {
                        palette.text_strong
                    } else {
                        palette.text_weak
                    },
                    (
                        palette.surface_hover,
                        is_wrapped.then_some(palette.surface_2),
                    ),
                    palette.radius.lg,
                )
                .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                    st.toggle_wrap(wk.clone());
                    mo.invalidate_media();
                    tx.instant();
                });
                actions.push(btn);
            }

            {
                let st = code_state.clone();
                let mo = code_motion.clone();
                let ck = copy_key.clone();
                let source = frame.source.to_owned();
                let btn = header_button(
                    format!("{code_doc_id}-copy-code-{}", frame.index),
                    ("Copy", if is_copied { "Copied" } else { "Copy" }),
                    if is_copied { "check" } else { "copy" },
                    if is_copied {
                        palette.status_success
                    } else {
                        palette.text_weaker
                    },
                    if is_copied {
                        palette.status_success
                    } else {
                        palette.text_weak
                    },
                    (palette.surface_hover, None),
                    palette.radius.lg,
                )
                .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                    tx.copy(source.clone());
                    let due = tx.clock() + 1.6;
                    st.mark_copied(ck.clone(), due);
                    mo.invalidate_media();
                    tx.wake_at(due);
                });
                actions.push(btn);
            }

            frame_card(
                format!("{code_doc_id}-code-card-{}", frame.index),
                lang,
                palette,
                actions,
                card,
            )
        });

        // Diff block frame
        let diff_state = state.clone();
        let diff_motion = motion.clone();
        let diff_doc_id = doc_id.clone();
        md = md.diff_frame(move |card, frame| {
            let copy_key = format!("{diff_doc_id}:copy:diff:{}", frame.index);
            let is_copied = diff_state.is_copied(&copy_key);
            let st = diff_state.clone();
            let mo = diff_motion.clone();
            let source = frame.source.to_owned();
            let copy_btn = header_button(
                format!("{diff_doc_id}-copy-diff-{}", frame.index),
                ("Copy", if is_copied { "Copied" } else { "Copy" }),
                if is_copied { "check" } else { "copy" },
                if is_copied {
                    palette.status_success
                } else {
                    palette.text_weaker
                },
                if is_copied {
                    palette.status_success
                } else {
                    palette.text_weak
                },
                (palette.surface_hover, None),
                palette.radius.lg,
            )
            .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                tx.copy(source.clone());
                let due = tx.clock() + 1.6;
                st.mark_copied(copy_key.clone(), due);
                mo.invalidate_media();
                tx.wake_at(due);
            });
            frame_card(
                format!("{diff_doc_id}-diff-card-{}", frame.index),
                "diff",
                palette,
                vec![copy_btn],
                card,
            )
        });

        // Mermaid diagram frame
        let diag_state = state.clone();
        let diag_motion = motion.clone();
        let diag_doc_id = doc_id.clone();
        md = md
            .diagram_frame_key((state.palettes.get(), state.copy_digest(&copy_prefix)))
            .diagram_frame(move |card, frame| {
                let copy_key = format!("{diag_doc_id}:copy:diagram:{}", frame.index);
                let is_copied = diag_state.is_copied(&copy_key);
                let st = diag_state.clone();
                let mo = diag_motion.clone();
                let source = frame.source.to_owned();
                let copy_btn = header_button(
                    format!("{diag_doc_id}-copy-diagram-{}", frame.index),
                    ("Copy", if is_copied { "Copied" } else { "Copy" }),
                    if is_copied { "check" } else { "copy" },
                    if is_copied {
                        palette.status_success
                    } else {
                        palette.text_weaker
                    },
                    if is_copied {
                        palette.status_success
                    } else {
                        palette.text_weak
                    },
                    (palette.surface_hover, None),
                    palette.radius.lg,
                )
                .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                    tx.copy(source.clone());
                    let due = tx.clock() + 1.6;
                    st.mark_copied(copy_key.clone(), due);
                    mo.invalidate();
                    tx.wake_at(due);
                });
                frame_card(
                    format!("{diag_doc_id}-diagram-card-{}", frame.index),
                    "mermaid",
                    palette,
                    vec![copy_btn],
                    card,
                )
            });

        // GitHub Alert Callouts via quote_frame
        md = md.quote_frame(move |quote, frame| {
            let Some((spec, rest)) = detect_alert(frame.text, palette) else {
                return quote;
            };
            let mut header = row().center_y().gap(6.0);
            if let Some(glyph) = icons::render(spec.icon, 14.0, spec.accent) {
                header = header.child(glyph);
            }
            header = header.child(
                text(spec.title)
                    .font(TextStyle::new(13.0, 500.0).lh(18.0))
                    .color(spec.accent),
            );
            let body_el = if rest.is_empty() {
                quote
            } else {
                text(rest.to_owned())
                    .font(TextStyle::new(14.0, 400.0).lh(22.0))
                    .color(palette.text_strong)
                    .wrap()
            };
            row()
                .w_full()
                .child(el().w(2.0).h_full().fill(palette.border_strong))
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .pl(12.0)
                        .gap(2.0)
                        .child(header)
                        .child(body_el),
                )
        });

        let root_key = format!("md-root-{doc_id}");
        let selected = state.clone();
        let root = col()
            .key(root_key.clone())
            .w_full()
            .child(md.render_str(&style, &src));
        Ok(match on_select {
            Some(on_select) => root.on_selection_change(move |window: &mut Window, change, tx| {
                if change.dragging() {
                    return tx.live_only();
                }
                if let Some(selection) = change.selection() {
                    *selected.passage.borrow_mut() = Passage {
                        root: root_key.clone(),
                        marks: selection.texts().iter().map(|t| t.mark()).collect(),
                        place: None,
                    };
                }
                let text = change.selection().map(|s| s.text().to_owned());
                let text = text.unwrap_or_default();
                let place = crate::citation::place(&src, &text);
                on_select.run(
                    window,
                    tx,
                    vec![
                        ("text", Data::String(text)),
                        ("start", Data::Number(place.start as f64)),
                        ("end", Data::Number(place.end as f64)),
                        ("prefix", Data::String(place.prefix)),
                        ("suffix", Data::String(place.suffix)),
                    ],
                );
            }),
            None => root,
        })
    })
    .props(|p| {
        matches!(
            p,
            "id" | "text"
                | "cwd"
                | "webOnly"
                | "references"
                | "skills"
                | "delegates"
                | "streaming"
                | "selectable"
                | "maxWidth"
                | "highlightQuery"
                | "highlightOccurrence"
                | "highlightKey"
                | "elsewhere"
                | "images"
                | "onLink"
                | "onFollow"
                | "onOpenHere"
                | "onLoadImage"
                | "onMedia"
                | "onPreviewHtml"
                | "onSelect"
        )
    })
}

/// The room an image smaller than this still gets, to zoom in.
const LIGHTBOX_ROOM: [f32; 2] = [1120., 747.];

pub fn render_lightbox(
    lightbox: &LightboxImage,
    palette_map: &theme::Palette,
    window_size: (f32, f32),
) -> El {
    let p = Palette::from_map(palette_map);
    let caption = if !lightbox.alt.is_empty() {
        lightbox.alt.clone()
    } else {
        Path::new(&lightbox.src)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&lightbox.src)
            .to_owned()
    };

    let (image, size) = match &lightbox.preview {
        Some(preview) if !lightbox.image.is_ready() => (preview, preview.intrinsic_size()),
        _ => (
            &lightbox.image,
            lightbox.image.size().map(|size| size.map(|n| n as f32)),
        ),
    };
    let natural = size
        .filter(|[w, h]| *w > 0. && *h > 0.)
        .unwrap_or([640., 420.]);
    const PADDING: f32 = 16.;
    let largest = [window_size.0 - 64., window_size.1 - 108.].map(|side| side.max(240.));
    let fit = (0..2)
        .map(|axis| (largest[axis] - 2. * PADDING) / natural[axis])
        .fold(1., f32::min);
    let viewport = [0, 1].map(|axis| {
        (natural[axis] * fit + 2. * PADDING).max(LIGHTBOX_ROOM[axis].min(largest[axis]))
    });

    let open_path = images::resolve_local_path(&lightbox.src, None);

    let header = row()
        .w_full()
        .h(40.0)
        .px(14.0)
        .gap(8.0)
        .center_y()
        .fill(p.surface_1)
        .child(
            text(caption.clone())
                .font(TextStyle::new(13.0, 500.0).lh(18.0))
                .color(p.text_strong)
                .truncate()
                .grow(1.0)
                .min_w(0.0),
        );

    let mut actions = crate::view::toolbar_actions();
    if let Some(path) = open_path.filter(|p| p.exists()) {
        actions = actions.child(
            header_button(
                "lightbox-open".into(),
                ("Open", "Open"),
                "open-file",
                p.text_weak,
                p.text_weak,
                (p.surface_hover, None),
                p.radius.lg,
            )
            .on_press(move |_: &mut Window, tx: &mut rune::Tx| {
                let _ = tx.open_path(&path);
            }),
        );
    }

    let close_btn = row()
        .key("lightbox-close")
        .role("button")
        .label("Close image preview")
        .help("Close image preview")
        .help_side(rune::Side::Bottom)
        .focusable(true)
        .w(26.0)
        .h(26.0)
        .center()
        .radius(p.radius.lg)
        .cursor(Cursor::Pointer)
        .hover_fill(p.surface_hover)
        .on_press(|window: &mut Window, tx: &mut rune::Tx| {
            window.close_lightbox(tx);
        });
    let close_btn = match icons::render("close", 14.0, p.text_weak) {
        Some(glyph) => close_btn.child(glyph),
        None => close_btn,
    };
    let header = header.child(actions.child(close_btn));

    let picture = crate::image_zoom::pane(
        "lightbox",
        &caption,
        el().pixels(image.pixels()).radius(p.radius.lg),
        natural,
        viewport,
        PADDING,
    );

    let dialog = col()
        .key("image-lightbox")
        .fill(p.bg_base)
        .radius(p.radius.panel)
        .border(0.5, p.border_base)
        .clip_rounded(p.radius.panel)
        .child(header)
        .child(el().w_full().h(1.0).fill(p.border_weak))
        .child(picture)
        .raise()
        .modal_tx(true, |window: &mut Window, tx: &mut rune::Tx| {
            window.close_lightbox(tx);
        });

    let backdrop = el()
        .key("image-lightbox-scrim")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .fill(p.scrim)
        .a11y_hidden();

    let container = col()
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .center()
        .child(dialog);

    el().key("image-lightbox-layer")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .children([backdrop, container])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn growing_source_keeps_the_block_starts_of_a_full_parse() {
        let source = concat!(
            "# Title\n\nA paragraph that\nwraps.\n\n- one\n- two\n\n  still two\n\n",
            "1. first\n\n   ```rust\n   let x = 1;\n   ```\n\ntext\n\n2. second\n\n",
            "> quote\nlazy line\n\n> [!NOTE]\n> alert\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n",
            "| a | b |\n| - | - |\n| 1 | 2 |\n\nSetext\n======\n\n<div>\nhtml\n</div>\n\n",
            "[ref]: https://example.com\n\n---\n\n    indented code\n\nLast with [ref] and é.\n",
        );
        let state = MarkdownState::default();
        let streamed = state.block_starts("doc", "").1;
        for end in (0..=source.len()).filter(|end| source.is_char_boundary(*end)) {
            let grown = &source[..end];
            let (starts, stream) = state.block_starts("doc", grown);
            assert_eq!(*starts, *top_level_block_starts(grown), "after {grown:?}");
            assert_eq!(stream, streamed.with_len(end));
        }
        let (starts, rewritten) = state.block_starts("doc", "Another answer");
        assert_eq!(*starts, *top_level_block_starts("Another answer"));
        assert_ne!(rewritten.epoch, streamed.epoch);
        assert_ne!(
            state.block_starts("other", "").1.source_id,
            streamed.source_id
        );
    }
}
