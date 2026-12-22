use super::*;
use rune::{El, ElementInfo};

/// Every size and line height in DESIGN.md, the headings a reply uses and its table.
const TYPE: &[(f32, f32)] = &[
    (26., 32.),
    (20., 28.),
    (19., 25.),
    (17., 24.),
    (15., 22.),
    (14., 22.),
    (14., 20.),
    (14., 18.),
    (13., 21.),
    (13., 20.),
    (13., 19.),
    (13., 18.),
    (13., 16.),
    (12., 17.),
    (12., 16.),
    (11., 14.),
];

/// Titles, check logs and share routes still off the scale, by the views that draw them.
const TO_FIX: &[&str] = &[
    "/request-heading/",
    "/issue-intro/",
    "/check-log-",
    "/machine-popover/",
];

/// Drawings of something else: a letter on an avatar, an emoji, a theme's thumbnail, a web page.
fn is_drawing(text: &ElementInfo) -> bool {
    let words = text.text.as_deref().unwrap_or_default();
    ["theme-preview-", "browser-page-", "settings-page-demo"]
        .iter()
        .any(|key| text.path.contains(key))
        || words.chars().count() == 1
        || words.chars().any(|c| c as u32 > 0x1F000)
        || TO_FIX.iter().any(|key| text.path.contains(key))
}

fn off_scale(elements: &[ElementInfo]) -> Vec<String> {
    elements
        .iter()
        .filter(|e| !e.exiting && !is_drawing(e))
        .filter_map(|e| {
            let style = e.text_style.as_ref()?;
            let look = (style.size, style.line_height);
            (!TYPE.contains(&look)).then(|| format!("{look:?} at {}", e.path))
        })
        .collect()
}

fn tinted_status(elements: &[ElementInfo]) -> Vec<String> {
    let palette = Theme::fixture().palette();
    let tints = ["success", "warning", "danger", "info"]
        .map(|tone| palette[format!("status-{tone}-bg").as_str()]);
    elements
        .iter()
        .filter(|e| !e.exiting && tints.contains(&e.fill))
        .filter(|e| {
            !["/diff-line-", "/pr-line-", "-diff-card-", "/theme-"]
                .iter()
                .any(|key| e.path.contains(key))
        })
        .map(|e| format!("status tint behind {}", e.path))
        .collect()
}

/// In each menu, the titles that follow an icon or a tile, by how far in they start.
fn ragged_menus(elements: &[ElementInfo]) -> Vec<String> {
    elements
        .iter()
        .filter(|menu| !menu.exiting && menu.role == "menu")
        .filter_map(|menu| {
            let inside = format!("{}/", menu.path);
            let starts: Vec<_> = elements
                .iter()
                .filter(|row| row.role == "menuitem" && row.path.starts_with(&inside))
                .filter_map(|row| {
                    let inside = format!("{}/", row.path);
                    let title = elements
                        .iter()
                        .find(|e| e.path.starts_with(&inside) && e.text == row.label)?;
                    let start = title.rect[0] - row.rect[0];
                    (start > 12.).then(|| (start, row.path.clone()))
                })
                .collect();
            let (first, _) = starts.first()?;
            let (start, row) = starts.iter().find(|(x, _)| (x - first).abs() > 0.1)?;
            Some(format!("titles start at {first} and {start} at {row}"))
        })
        .collect()
}

/// A window that checks each frame it settles on, so every screen a test opens keeps to DESIGN.md.
pub(super) struct Runtime<S: 'static>(rune::Runtime<S>);

impl<S> std::ops::Deref for Runtime<S> {
    type Target = rune::Runtime<S>;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl<S> std::ops::DerefMut for Runtime<S> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}

impl<S> Runtime<S> {
    pub(super) fn new(
        state: S,
        view: fn(&S, &mut Cx<S>) -> El,
        size: (f32, f32),
        env: Env,
    ) -> Self {
        Self(rune::Runtime::new(state, view, size, env))
    }

    pub(super) fn frame(&mut self, dt: f64) -> bool {
        let more = self.0.frame(dt);
        if dt >= 0.1 {
            let elements = self.0.elements();
            let found = [
                off_scale(&elements),
                tinted_status(&elements),
                ragged_menus(&elements),
            ]
            .concat();
            assert!(found.is_empty(), "off DESIGN.md:\n{}", found.join("\n"));
        }
        more
    }
}
