use serde::Deserialize;

#[derive(Deserialize)]
struct Snapshot {
    bindings: Vec<Rule>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rule {
    command: String,
    shortcut: Shortcut,
    when_ast: Option<When>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Shortcut {
    key: String,
    meta_key: bool,
    ctrl_key: bool,
    shift_key: bool,
    alt_key: bool,
    mod_key: bool,
}

impl Shortcut {
    fn chord(&self) -> Option<rune::Chord> {
        let key = match self.key.as_str() {
            " " => "space",
            "+" => "plus",
            "," => "comma",
            key => key,
        };
        let held = [
            (self.mod_key, "mod"),
            (self.meta_key, "super"),
            (self.ctrl_key, "ctrl"),
            (self.alt_key, "alt"),
            (self.shift_key, "shift"),
        ];
        let names: Vec<&str> = held
            .into_iter()
            .filter_map(|(on, name)| on.then_some(name))
            .chain([key])
            .collect();
        rune::Chord::parse(&names.join("+")).ok()
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum When {
    Identifier { name: String },
    Not { node: Box<When> },
    And { left: Box<When>, right: Box<When> },
    Or { left: Box<When>, right: Box<When> },
}

impl When {
    fn holds(&self, context: &dyn Fn(&str) -> bool) -> bool {
        match self {
            Self::Identifier { name } => match name.as_str() {
                "true" => true,
                "false" => false,
                name => context(name),
            },
            Self::Not { node } => !node.holds(context),
            Self::And { left, right } => left.holds(context) && right.holds(context),
            Self::Or { left, right } => left.holds(context) || right.holds(context),
        }
    }
}

struct Binding {
    command: String,
    chord: rune::Chord,
    when: Option<When>,
}

/// The shortcut rules in force, least important first, as `shortcuts.list` answers them.
#[derive(Default)]
pub(crate) struct Keymap {
    bindings: Vec<Binding>,
}

impl Keymap {
    pub(crate) fn from_snapshot(snapshot: &serde_json::Value) -> Result<Self, serde_json::Error> {
        let snapshot = Snapshot::deserialize(snapshot)?;
        Ok(Self {
            bindings: snapshot
                .bindings
                .into_iter()
                .filter_map(|rule| {
                    Some(Binding {
                        chord: rule.shortcut.chord()?,
                        command: rule.command,
                        when: rule.when_ast,
                    })
                })
                .collect(),
        })
    }

    /// The command of the last rule for this chord whose condition holds.
    pub(crate) fn command(
        &self,
        event: &rune::KeyEvent,
        tx: &rune::Tx,
        context: &dyn Fn(&str) -> bool,
    ) -> Option<&str> {
        self.bindings
            .iter()
            .rev()
            .filter(|binding| binding.chord.matches_tx(event, tx))
            .find(|binding| binding.when.as_ref().is_none_or(|when| when.holds(context)))
            .map(|binding| binding.command.as_str())
    }

    /// The commands a further key press would reach while exactly `mods` are held.
    pub(crate) fn within_reach(
        &self,
        mods: rune::Mods,
        context: &dyn Fn(&str) -> bool,
    ) -> Vec<String> {
        let held = held_mods(mods);
        if held.is_empty() {
            return Vec::new();
        }
        self.bindings
            .iter()
            .filter(|binding| binding.chord.mods_on(rune::KeyPlatform::current()) == held)
            .filter(|binding| binding.when.as_ref().is_none_or(|when| when.holds(context)))
            .map(|binding| binding.command.clone())
            .collect()
    }
}

/// The held modifiers in the order `Chord::mods_on` lists a chord's.
fn held_mods(mods: rune::Mods) -> Vec<rune::ChordMod> {
    use rune::ChordMod;
    let mac = cfg!(target_os = "macos");
    [
        (mods.ctrl && mac, ChordMod::Ctrl),
        (mods.cmd && !mac, ChordMod::Primary),
        (mods.alt, ChordMod::Alt),
        (mods.shift, ChordMod::Shift),
        (mods.cmd && mac, ChordMod::Primary),
        (mods.logo && !mac, ChordMod::Super),
    ]
    .into_iter()
    .filter_map(|(on, name)| on.then_some(name))
    .collect()
}

/// The key a person pressed, as a rule spells it (`mod+shift+k`), or `None` for a key that
/// cannot be a shortcut on its own.
pub(crate) fn spelled(event: &rune::KeyEvent, tx: &rune::Tx) -> Option<String> {
    use rune::Key;
    let named = |name: &str| Some(name.to_owned());
    let key = match &event.key {
        Key::Command(typed) => Some(tx.key_base().unwrap_or(*typed).to_string()),
        Key::Text(text) => {
            let mut typed = text.chars();
            match (tx.key_base().or(typed.next()), typed.next()) {
                (Some(' '), _) => named("space"),
                (Some(one), None) => Some(one.to_lowercase().collect()),
                _ => None,
            }
        }
        Key::Function(number) => Some(format!("f{number}")),
        Key::Enter => named("enter"),
        Key::Tab => named("tab"),
        Key::Escape => named("escape"),
        Key::Backspace => named("backspace"),
        Key::Delete => named("delete"),
        Key::Insert => named("insert"),
        Key::Home => named("home"),
        Key::End => named("end"),
        Key::PageUp => named("pageup"),
        Key::PageDown => named("pagedown"),
        Key::Left => named("arrowleft"),
        Key::Right => named("arrowright"),
        Key::Up => named("arrowup"),
        Key::Down => named("arrowdown"),
        _ => None,
    }?;
    let mods = event.mods;
    let mac = cfg!(target_os = "macos");
    let held = [
        (mods.cmd, "mod"),
        (mods.logo && !mac, "meta"),
        (mods.ctrl && mac, "ctrl"),
        (mods.alt, "alt"),
        (mods.shift, "shift"),
    ];
    let mut parts: Vec<&str> = held
        .into_iter()
        .filter_map(|(on, name)| on.then_some(name))
        .collect();
    parts.push(&key);
    Some(parts.join("+"))
}

#[cfg(test)]
mod tests {
    use super::Shortcut;

    fn chord(key: &str) -> Option<rune::Chord> {
        Shortcut {
            key: key.to_owned(),
            meta_key: false,
            ctrl_key: false,
            shift_key: false,
            alt_key: false,
            mod_key: true,
        }
        .chord()
    }

    #[test]
    fn every_key_the_shortcuts_extension_accepts_makes_a_chord() {
        let source = include_str!("../../../extensions/shortcuts/src/bindings.ts");
        let listed = source
            .split("NAMED_KEYS: ReadonlyArray<string> = [")
            .nth(1)
            .and_then(|rest| rest.split("...Array").next())
            .expect("bindings.ts lists the named keys");
        let named: Vec<String> = listed
            .split('"')
            .skip(1)
            .step_by(2)
            .map(str::to_owned)
            .chain((1..=24).map(|number| format!("f{number}")))
            .collect();
        assert!(named.iter().any(|key| key == "arrowdown"), "{named:?}");
        let dropped: Vec<&str> = named
            .iter()
            .map(String::as_str)
            .chain(["k", "1", " ", "+", ",", "-", "/", "["])
            .filter(|key| chord(key).is_none())
            .collect();
        assert!(dropped.is_empty(), "{dropped:?}");
        assert!(chord("notakey").is_none());
    }
}
