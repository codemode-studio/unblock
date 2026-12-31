//! The icon of a file, by its name: Pierre's set with T3 Code's additions, which
//! `scripts/file-icons.mjs` gathers.

use std::{cell::RefCell, collections::HashMap, sync::LazyLock};

use rune::{Color, Pixels, el};
use rune_psychoscript::HostNode;
use serde::Deserialize;

#[derive(Deserialize)]
struct Icon {
    svg: String,
    light: String,
    dark: String,
}

#[derive(Deserialize)]
struct Icons {
    icons: HashMap<String, Icon>,
    names: HashMap<String, String>,
    extensions: HashMap<String, String>,
}

static ICONS: LazyLock<Icons> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../assets/files/icons.json")).expect("the file icons")
});

/// Sharp at 16 points on a display of three times the density.
pub const SIDE: u32 = 48;

fn named(path: &str) -> &'static str {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    if let Some(icon) = ICONS.names.get(&name) {
        return icon;
    }
    name.match_indices('.')
        .find_map(|(dot, _)| ICONS.extensions.get(&name[dot + 1..]))
        .or_else(|| ICONS.extensions.get(&name))
        .map_or("default", String::as_str)
}

/// The icon of the file at `path`, in the colors for a `dark` background or a light one.
pub fn of(path: &str, dark: bool) -> Option<Pixels> {
    thread_local! {
        static DRAWN: RefCell<HashMap<(&'static str, bool), Pixels>> = RefCell::default();
    }
    let name = named(path);
    DRAWN.with_borrow_mut(|drawn| {
        if let Some(pixels) = drawn.get(&(name, dark)) {
            return Some(pixels.clone());
        }
        let icon = ICONS.icons.get(name)?;
        let color = if dark { &icon.dark } else { &icon.light };
        let svg = icon.svg.replace("currentColor", color);
        let (width, height, rgba) = rune::image::svg_rgba(svg.as_bytes(), SIDE).ok()?;
        let pixels = Pixels::from_rgba(width, height, rgba);
        drawn.insert((name, dark), pixels.clone());
        Some(pixels)
    })
}

/// Whether what is written in `text` stands on a dark background.
pub fn on_dark(text: Color) -> bool {
    text.luminance() > 0.5
}

pub fn node() -> HostNode {
    HostNode::new("fileIcon", |args| {
        let path = args.string("path").ok_or("Missing file")?;
        let size = args.number("size").ok_or("Missing file icon size")? as f32;
        let text = args.palette("text-strong").ok_or("Missing text color")?;
        let icon = el().size(size, size);
        Ok(match of(path, on_dark(text)) {
            Some(pixels) => icon.pixels(&pixels),
            None => icon,
        })
    })
    .props(|name| matches!(name, "path" | "size"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_has_the_icon_of_its_whole_name_before_that_of_its_ending() {
        for (path, icon) in [
            ("packages/sync/src/index.ts", "typescript"),
            ("src/queue.test.ts", "typescript-test"),
            ("tsconfig.json", "typescript"),
            ("tsconfig.base.json", "json"),
            ("CLAUDE.md", "claude"),
            ("docs/README.md", "markdown"),
            ("LICENSE", "text"),
            (".gitignore", "git"),
            ("pnpm-lock.yaml", "pnpm"),
            ("Makefile", "default"),
        ] {
            assert_eq!(named(path), icon, "{path}");
        }
    }

    #[test]
    fn every_icon_can_be_drawn() {
        for (name, icon) in &ICONS.icons {
            for color in [&icon.dark, &icon.light] {
                let svg = icon.svg.replace("currentColor", color);
                let (_, _, rgba) = rune::image::svg_rgba(svg.as_bytes(), SIDE).unwrap();
                assert!(rgba.iter().skip(3).step_by(4).any(|a| *a > 0), "{name}: {svg}");
            }
        }
    }
}
