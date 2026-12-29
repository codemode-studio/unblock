// Ported from OpenCode Rune (https://github.com/anomalyco/opencode-rune),
// features/terminal-surface/src/{input,paste}.rs at commit 015fd9139798e77a7f8a1de9cf5e7d4be256acb8.
// Copyright (c) 2026 Anomaly. MIT License: see apps/app/crates/terminal/LICENSE.
// Changed for Unblock: the chords are chosen here and what they do is left to the surface.

use super::PASTE_SHOWN;
use rune::{Key, KeyEvent, Mods};
use terminal::{GhosttyKey, GhosttyKey as G, KeyAction, KeyInput};

/// What a paste does: goes to the program as this text, or waits for the person.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Paste {
    Send(String),
    Ask,
}

/// What pasting `text` does in a program that has (`bracketed`) or hasn't asked for bracketed paste.
pub(super) fn judge(text: &str, bracketed: bool) -> Paste {
    if text.contains("\x1b[201~") {
        return Paste::Ask;
    }
    if bracketed {
        return Paste::Send(text.to_owned());
    }
    let body = without_last_break(text);
    let runs = body.contains(['\n', '\r']) || body.chars().any(|c| c.is_control() && c != '\t');
    if runs { Paste::Ask } else { Paste::Send(body.to_owned()) }
}

/// `text` without one line break at its end.
pub(super) fn without_last_break(text: &str) -> &str {
    text.strip_suffix("\r\n").or_else(|| text.strip_suffix(['\n', '\r'])).unwrap_or(text)
}

/// The paste's lines as the question shows them: control characters as their pictures (`␛`, `␃`).
pub(super) fn shown(text: &str) -> (Vec<String>, usize) {
    let picture = |c: char| match c {
        '\t' => ' ',
        c if (c as u32) < 0x20 => char::from_u32(0x2400 + c as u32).unwrap_or('?'),
        '\u{7f}' => '\u{2421}',
        c => c,
    };
    let mut shown = Vec::with_capacity(PASTE_SHOWN.0);
    let mut count = 0usize;
    for line in without_last_break(text).split('\n') {
        count += 1;
        if shown.len() < PASTE_SHOWN.0 {
            let l = line.strip_suffix('\r').unwrap_or(line);
            let mut chars = l.chars();
            let mut s = String::with_capacity(l.len().min(PASTE_SHOWN.1));
            for c in chars.by_ref().take(PASTE_SHOWN.1) {
                s.push(picture(c));
            }
            if chars.next().is_some() {
                s.push('…');
            }
            shown.push(s);
        }
    }
    (shown, count)
}

/// The key of the platform's own shortcuts: ⌘ on macOS, Super elsewhere.
pub(super) fn logo_held(mods: Mods) -> bool {
    mods.logo || (cfg!(target_os = "macos") && mods.cmd)
}

/// Whether this chord is the shell's even where the app has a shortcut on it: Ctrl and one
/// character, off macOS, where Ctrl is the app's key too.
pub(super) fn belongs_to_shell(event: &KeyEvent) -> bool {
    let mods = event.mods;
    !cfg!(target_os = "macos")
        && mods.ctrl
        && !mods.alt
        && !mods.shift
        && !mods.logo
        && matches!(event.key, Key::Command(_) | Key::Text(_))
}

/// A character the keyboard layout typed with AltGr (Ctrl+Alt on Windows, where Rune hands a
/// Ctrl chord over as text only when the layout made a character with it) or with macOS's
/// Option: text, the modifiers spent on it. Alt alone elsewhere stays Meta, as in every
/// terminal; Linux's AltGr arrives with no Alt at all.
pub(super) fn layout_text(ev: &KeyEvent) -> Option<&str> {
    let Key::Text(s) = &ev.key else { return None };
    let m = ev.mods;
    let spent = if cfg!(target_os = "macos") { m.alt && !m.ctrl && !m.cmd } else { m.ctrl && m.alt };
    (spent && !s.is_empty() && !s.chars().any(char::is_control)).then_some(s.as_str())
}

pub(super) fn key_input(ev: &KeyEvent) -> Option<KeyInput> {
    let m = ev.mods;
    let ctrl = m.ctrl || (!cfg!(target_os = "macos") && m.cmd);
    let (key, text, unshifted) = match &ev.key {
        Key::Enter => (GhosttyKey::Enter, None, Some('\r' as u32)),
        Key::Backspace => (GhosttyKey::Backspace, None, Some(0x7f)),
        Key::Delete => (GhosttyKey::Delete, None, None),
        Key::Tab => (GhosttyKey::Tab, None, Some('\t' as u32)),
        Key::Escape => (GhosttyKey::Escape, None, Some(0x1b)),
        Key::Up => (GhosttyKey::ArrowUp, None, None),
        Key::Down => (GhosttyKey::ArrowDown, None, None),
        Key::Left => (GhosttyKey::ArrowLeft, None, None),
        Key::Right => (GhosttyKey::ArrowRight, None, None),
        Key::Home => (GhosttyKey::Home, None, None),
        Key::End => (GhosttyKey::End, None, None),
        Key::PageUp => (GhosttyKey::PageUp, None, None),
        Key::PageDown => (GhosttyKey::PageDown, None, None),
        Key::Function(n @ 1..=12) => (F_KEYS[(n - 1) as usize], None, None),
        // Off macOS a Ctrl chord arrives as `Key::Command` (Ctrl is the primary key there); the shell
        // reads it as the control character.
        Key::Command(c) => {
            let (gk, base_cp) = char_to_ghostty_key(*c);
            (gk, None, Some(base_cp))
        }
        Key::Text(s) if !s.is_empty() => {
            let mut chars = s.chars();
            let first = chars.next()?;
            if chars.next().is_none() {
                let folded = if ctrl {
                    match first {
                        '\0' => ' ',
                        '\u{01}'..='\u{1a}' => char::from(first as u8 + 0x60),
                        _ => first,
                    }
                } else {
                    first
                };
                let (gk, base_cp) = char_to_ghostty_key(folded);
                let txt = (!ctrl && !m.alt && !logo_held(m)).then(|| s.clone());
                (gk, txt, Some(base_cp))
            } else {
                (GhosttyKey::Unidentified, Some(s.clone()), Some(first as u32))
            }
        }
        _ => return None,
    };

    Some(KeyInput {
        key,
        action: KeyAction::Press,
        shift: m.shift,
        ctrl,
        alt: m.alt,
        cmd: logo_held(m),
        text,
        unshifted_codepoint: unshifted,
    })
}

const F_KEYS: [GhosttyKey; 12] = [G::F1, G::F2, G::F3, G::F4, G::F5, G::F6, G::F7, G::F8, G::F9, G::F10, G::F11, G::F12];
const LETTERS: [GhosttyKey; 26] = [
    G::A, G::B, G::C, G::D, G::E, G::F, G::G, G::H, G::I, G::J, G::K, G::L, G::M, G::N, G::O, G::P, G::Q, G::R,
    G::S, G::T, G::U, G::V, G::W, G::X, G::Y, G::Z,
];
const DIGITS: [GhosttyKey; 10] =
    [G::Digit0, G::Digit1, G::Digit2, G::Digit3, G::Digit4, G::Digit5, G::Digit6, G::Digit7, G::Digit8, G::Digit9];
/// The US layout's shifted digit row, indexed by the digit it shares a key with.
const SHIFTED_DIGITS: &str = ")!@#$%^&*(";

/// The US-layout key `ch` is on and that key's unshifted codepoint.
pub(super) fn char_to_ghostty_key(ch: char) -> (GhosttyKey, u32) {
    let lower = ch.to_ascii_lowercase();
    if lower.is_ascii_lowercase() {
        return (LETTERS[usize::from(lower as u8 - b'a')], lower as u32);
    }
    if let Some(d) = ch.to_digit(10).or_else(|| SHIFTED_DIGITS.find(ch).map(|i| i as u32)) {
        return (DIGITS[d as usize], '0' as u32 + d);
    }
    let (gk, base) = match ch {
        ' ' => (G::Space, ' '),
        '-' | '_' => (G::Minus, '-'),
        '=' | '+' => (G::Equal, '='),
        '[' | '{' => (G::BracketLeft, '['),
        ']' | '}' => (G::BracketRight, ']'),
        '\\' | '|' => (G::Backslash, '\\'),
        ';' | ':' => (G::Semicolon, ';'),
        '\'' | '"' => (G::Quote, '\''),
        ',' | '<' => (G::Comma, ','),
        '.' | '>' => (G::Period, '.'),
        '/' | '?' => (G::Slash, '/'),
        '`' | '~' => (G::Backquote, '`'),
        _ => return (G::Unidentified, ch as u32),
    };
    (gk, base as u32)
}
