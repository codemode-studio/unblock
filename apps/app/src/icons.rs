use std::{cell::RefCell, collections::HashMap};

use rune::{Anim, Curve, Easing, Icon, Pixels, el, icon, row};
use rune_psychoscript::HostNode;

const WORKING_DOT_INSET: f32 = 0.19;

struct IconEntry {
    name: &'static str,
    regular: Icon,
    solid: Option<Icon>,
}

macro_rules! myna_icon {
    ($name:literal) => {
        IconEntry {
            name: $name,
            regular: Icon::svg($name, include_str!(concat!("../icons/regular/", $name, ".svg"))),
            solid: Some(Icon::svg(
                concat!($name, "-solid"),
                include_str!(concat!("../icons/solid/", $name, ".svg")),
            )),
        }
    };
}

macro_rules! myna_solid {
    ($name:literal) => {
        IconEntry {
            name: $name,
            regular: Icon::svg($name, include_str!(concat!("../icons/solid/", $name, ".svg"))),
            solid: None,
        }
    };
}

macro_rules! brand_icon {
    ($name:literal, $path:literal) => {
        IconEntry {
            name: $name,
            regular: Icon::svg($name, include_str!($path)),
            solid: None,
        }
    };
}

static ICONS: &[IconEntry] = &[
    myna_icon!("steer"),
    myna_icon!("queue"),
    myna_icon!("sort"),
    myna_icon!("filter"),
    myna_icon!("accept-edits"),
    myna_icon!("ask"),
    myna_icon!("at"),
    myna_icon!("check"),
    myna_icon!("full-access"),
    myna_icon!("mode"),
    myna_icon!("preset"),
    myna_icon!("fast"),
    myna_icon!("ultrafast"),
    myna_icon!("ultracode"),
    myna_icon!("grip"),
    myna_icon!("hash"),
    myna_icon!("key"),
    myna_icon!("extensions"),
    brand_icon!("opencode", "../../../assets/providers/opencode.svg"),
    brand_icon!("codex", "../../../assets/providers/codex.svg"),
    brand_icon!("grokBuild", "../../../assets/providers/grok-build.svg"),
    brand_icon!("gemini", "../../../assets/providers/gemini.svg"),
    brand_icon!("goose", "../../../assets/providers/goose.svg"),
    brand_icon!("qwen", "../../../assets/providers/qwen.svg"),
    brand_icon!("kimi", "../../../assets/providers/kimi.svg"),
    brand_icon!("mistral-vibe", "../../../assets/providers/mistral-vibe.svg"),
    brand_icon!("auggie", "../../../assets/providers/auggie.svg"),
    brand_icon!("copilot", "../../../assets/providers/copilot.svg"),
    brand_icon!("kiro", "../../../assets/providers/kiro.svg"),
    brand_icon!("fx", "../../../assets/providers/fx.svg"),
    brand_icon!("pi", "../../../assets/providers/pi.svg"),
    brand_icon!("muse", "../../../assets/providers/muse.svg"),
    brand_icon!("ollama", "../../../assets/providers/ollama.svg"),
    brand_icon!("openrouter", "../../../assets/providers/openrouter.svg"),
    brand_icon!("acp", "../../../assets/providers/acp.svg"),
    myna_icon!("unread"),
    myna_icon!("agent"),
    myna_icon!("bot"),
    myna_icon!("circuitry"),
    myna_icon!("close"),
    myna_icon!("expand"),
    myna_icon!("restore"),
    myna_icon!("grid"),
    myna_icon!("globe"),
    myna_icon!("link"),
    myna_icon!("unlink"),
    myna_icon!("phone"),
    myna_icon!("home"),
    myna_icon!("recents"),
    myna_icon!("power"),
    myna_icon!("frame"),
    myna_icon!("tools"),
    myna_icon!("comment"),
    brand_icon!("quote", "../../../assets/icons/quote.svg"),
    brand_icon!("point", "../../../assets/icons/point.svg"),
    brand_icon!("rotate", "../../../assets/icons/rotate.svg"),
    myna_icon!("chat"),
    myna_icon!("commit"),
    myna_icon!("copy"),
    myna_icon!("delete"),
    myna_icon!("diff"),
    myna_icon!("find"),
    myna_icon!("handoff"),
    brand_icon!("laptop", "../../../assets/icons/laptop.svg"),
    brand_icon!("mini-pc", "../../../assets/icons/mini-pc.svg"),
    brand_icon!("workstation", "../../../assets/icons/workstation.svg"),
    brand_icon!("linux", "../../../assets/brands/linux.svg"),
    myna_icon!("cloud"),
    myna_icon!("merge"),
    myna_icon!("move"),
    myna_icon!("passed"),
    myna_icon!("pin"),
    myna_icon!("issue"),
    myna_icon!("issue-closed"),
    myna_icon!("pull-request"),
    myna_icon!("regenerate"),
    myna_icon!("rename"),
    myna_icon!("edit"),
    myna_icon!("theme"),
    myna_icon!("palette"),
    myna_icon!("thought"),
    myna_icon!("to-thread"),
    myna_icon!("account"),
    myna_icon!("settings"),
    myna_icon!("bell"),
    myna_icon!("keyboard"),
    myna_icon!("terminal"),
    myna_icon!("access"),
    myna_icon!("attach"),
    myna_icon!("context"),
    myna_icon!("done"),
    myna_icon!("failed"),
    myna_icon!("send"),
    myna_icon!("stop"),
    myna_icon!("arrow-down"),
    myna_icon!("attention"),
    myna_icon!("blocked"),
    myna_icon!("calendar"),
    myna_icon!("calendar-down"),
    myna_icon!("calendar-up"),
    myna_icon!("automations"),
    myna_icon!("branch"),
    myna_icon!("clock"),
    myna_icon!("compose"),
    myna_icon!("details"),
    myna_icon!("down"),
    myna_icon!("up"),
    myna_icon!("eye"),
    myna_icon!("eye-off"),
    myna_icon!("file"),
    myna_icon!("code"),
    myna_icon!("image"),
    myna_icon!("markdown"),
    myna_icon!("collapse-all"),
    myna_icon!("left"),
    myna_icon!("reload"),
    myna_icon!("info"),
    myna_icon!("book"),
    myna_icon!("hammer"),
    myna_icon!("build"),
    myna_icon!("configure"),
    myna_icon!("debug"),
    myna_icon!("lint"),
    myna_icon!("revert"),
    myna_icon!("open-file"),
    myna_icon!("lock"),
    myna_icon!("forward"),
    brand_icon!("github", "../../../assets/brands/github.svg"),
    brand_icon!("gitlab", "../../../assets/brands/gitlab.svg"),
    brand_icon!("jira", "../../../assets/brands/jira.svg"),
    brand_icon!("linear", "../../../assets/brands/linear.svg"),
    brand_icon!("t3code", "../../../assets/brands/t3code.svg"),
    brand_icon!("mcp", "../../../assets/brands/mcp.svg"),
    brand_icon!("sentry", "../../../assets/brands/sentry.svg"),
    brand_icon!("cloudflare", "../../../assets/brands/cloudflare.svg"),
    brand_icon!("boat", "../../../assets/brands/boat.svg"),
    brand_icon!("tailscale", "../../../assets/brands/tailscale.svg"),
    brand_icon!("simlock", "../../../assets/brands/simlock.svg"),
    brand_icon!("expo", "../../../assets/brands/expo.svg"),
    myna_icon!("events"),
    myna_icon!("import"),
    myna_icon!("servers"),
    myna_icon!("workflows"),
    myna_icon!("play"),
    myna_icon!("camera"),
    myna_icon!("video"),
    myna_icon!("pause"),
    myna_icon!("audio"),
    myna_icon!("volume"),
    myna_icon!("mute"),
    myna_icon!("test"),
    myna_icon!("folder"),
    myna_icon!("group"),
    myna_icon!("inbox"),
    myna_icon!("machines"),
    myna_icon!("more"),
    myna_icon!("panel"),
    myna_icon!("minus"),
    myna_icon!("plus"),
    myna_icon!("right"),
    myna_icon!("search"),
    myna_icon!("settled"),
    myna_icon!("sidebar"),
    myna_icon!("snoozed"),
    myna_icon!("snooze"),
    myna_icon!("spinner"),
    myna_icon!("waiting"),
    myna_icon!("update"),
    myna_icon!("update-all"),
    myna_icon!("usage"),
    myna_icon!("gauge"),
    myna_solid!("working"),
    brand_icon!("claude", "../../../assets/providers/claude.svg"),
];

fn glyph_el(
    entry: &'static IconEntry,
    size: f32,
    color: rune::Color,
    hover_group_color: Option<rune::Color>,
    active: Option<bool>,
    reduced: bool,
) -> rune::El {
    if entry.name == "working" {
        let mut dot = icon(&entry.regular, size - 2. * (size * WORKING_DOT_INSET).round()).color(color);
        if let Some(hover) = hover_group_color {
            dot = dot.group_color(hover);
        }
        return row().w(size).h(size).center().shrink_by(0.).child(dot);
    }
    if let (Some(active), Some(solid)) = (active, &entry.solid) {
        let fade_in: Anim = if reduced {
            Anim::INSTANT
        } else {
            Curve::tween(0.14, Easing::EASE_OUT).into()
        };
        let fade_out: Anim = if reduced {
            Anim::INSTANT
        } else {
            Curve::tween(0.16, Easing::EASE_IN).into()
        };
        let mut regular_layer = icon(&entry.regular, size)
            .color(color)
            .absolute(0., 0.)
            .animated_changes()
            .instant_entrances()
            .frame_motion(Anim::INSTANT)
            .opacity(if active { 0. } else { 1. })
            .opacity_motion(if active { fade_out } else { fade_in });
        let mut solid_layer = icon(solid, size)
            .role("presentation")
            .color(color)
            .absolute(0., 0.)
            .animated_changes()
            .instant_entrances()
            .frame_motion(Anim::INSTANT)
            .opacity(if active { 1. } else { 0. })
            .opacity_motion(if active { fade_in } else { fade_out });
        if let Some(hover) = hover_group_color {
            regular_layer = regular_layer.group_color(hover);
            solid_layer = solid_layer.group_color(hover);
        }
        return el()
            .w(size)
            .h(size)
            .shrink_by(0.)
            .children([regular_layer, solid_layer]);
    }
    let mut glyph = icon(&entry.regular, size).color(color);
    if let Some(hover) = hover_group_color {
        glyph = glyph.group_color(hover);
    }
    glyph
}

pub fn icon_names() -> impl Iterator<Item = &'static str> {
    ICONS.iter().map(|entry| entry.name)
}

pub fn named(name: &str) -> &'static Icon {
    let entry = ICONS.iter().find(|entry| entry.name == name);
    &entry.expect("a known icon").regular
}

/// The logo `name` as a picture when it has colors of its own, which a tint would paint over.
pub fn colored(name: &str) -> Option<Pixels> {
    thread_local! {
        static DRAWN: RefCell<HashMap<&'static str, Pixels>> = RefCell::default();
    }
    let entry = ICONS.iter().find(|entry| entry.name == name)?;
    let svg = entry.regular.body;
    if svg.contains("currentColor") {
        return None;
    }
    DRAWN.with_borrow_mut(|drawn| {
        if let Some(pixels) = drawn.get(entry.name) {
            return Some(pixels.clone());
        }
        let (width, height, rgba) =
            rune::image::svg_rgba(svg.as_bytes(), crate::file_icons::SIDE).ok()?;
        let pixels = Pixels::from_rgba(width, height, rgba);
        drawn.insert(entry.name, pixels.clone());
        Some(pixels)
    })
}

/// `name` when there is an icon of that name.
pub fn known(name: &str) -> Option<&'static str> {
    let entry = ICONS.iter().find(|entry| entry.name == name)?;
    Some(entry.name)
}

pub fn render(name: &str, size: f32, color: rune::Color) -> Option<rune::El> {
    ICONS
        .iter()
        .find(|entry| entry.name == name)
        .map(|entry| glyph_el(entry, size, color, None, None, false))
}

pub fn node() -> HostNode {
    HostNode::new("icon", |args| {
        let name = args.string("name").ok_or("Missing icon name")?;
        let entry = ICONS
            .iter()
            .find(|entry| entry.name == name)
            .or_else(|| {
                args.string("fallback")
                    .and_then(|name| ICONS.iter().find(|entry| entry.name == name))
            })
            .ok_or_else(|| format!("Unknown icon {name}"))?;
        let size = args.number("size").ok_or("Missing icon size")? as f32;
        if !size.is_finite() || size <= 0. {
            return Err("Invalid icon size".into());
        }
        let color = args
            .string("color")
            .and_then(|name| args.palette(name))
            .ok_or("Unknown icon color")?;
        let hover_group_color = args
            .string("hoverGroupColor")
            .and_then(|name| args.palette(name));
        let active = args.data("active").and_then(|d| d.as_bool());
        Ok(glyph_el(
            entry,
            size,
            color,
            hover_group_color,
            active,
            args.reduced_motion(),
        ))
    })
    .props(|key| matches!(key, "name" | "size" | "color" | "fallback" | "active"))
}

#[cfg(test)]
mod tests {
    use super::{ICONS, glyph_el};
    use rune::{Color, Env, Runtime};
    use std::collections::HashSet;

    #[test]
    fn icons_have_unique_names_and_valid_view_boxes() {
        let mut names = HashSet::new();
        for entry in ICONS {
            assert!(names.insert(entry.name), "duplicate icon {}", entry.name);
            assert!(
                entry.regular.view_box().is_some(),
                "icon {} has missing or invalid viewBox",
                entry.name
            );
            assert!(
                !entry.regular.body.is_empty(),
                "icon {} has empty regular body",
                entry.name
            );
            if let Some(solid) = &entry.solid {
                assert!(
                    solid.view_box().is_some(),
                    "solid icon {} has missing or invalid viewBox",
                    entry.name
                );
                assert!(
                    !solid.body.is_empty(),
                    "solid icon {} has empty body",
                    entry.name
                );
            }
        }
    }

    #[test]
    fn a_settled_icon_is_not_repainted_when_something_else_changes() {
        let repaints = |active: Option<bool>| {
            let entry = ICONS.iter().find(|e| e.name == "inbox").unwrap();
            let mut rt = Runtime::new(
                (entry, active, 10.),
                |&(entry, active, width), _| {
                    rune::row()
                        .child(glyph_el(entry, 16., Color::WHITE, None, active, false))
                        .child(rune::el().w(width).h(10.).fill(Color::WHITE))
                },
                (64., 64.),
                Env::new(true, 1.),
            );
            rt.frame(0.);
            rt.frame(1.);
            rt.update(|state, _| state.2 = 20.);
            rt.frame(1.);
            rt.frame_cache_counts().paint_misses
        };
        let plain = repaints(None);
        assert_eq!(repaints(Some(false)), plain);
        assert_eq!(repaints(Some(true)), plain);
    }

    #[test]
    fn active_icon_crossfades_from_regular_to_solid_and_respects_reduced_motion() {
        let entry = ICONS.iter().find(|e| e.name == "inbox").unwrap();
        let mut rt = Runtime::new(
            (entry, false, false),
            |&(entry, active, reduced), _| {
                rune::el().instant_changes().child(glyph_el(
                    entry,
                    16.,
                    Color::WHITE,
                    None,
                    Some(active),
                    reduced,
                ))
            },
            (64., 64.),
            Env::new(true, 1.),
        );
        rt.frame(0.);
        let icon_roles = rt
            .elements()
            .into_iter()
            .filter(|e| e.role == "icon")
            .count();
        assert_eq!(icon_roles, 1, "active icon stack must expose one icon role");

        rt.update(|state, _| state.1 = true);
        rt.frame(0.05);
        let mid: Vec<_> = rt
            .elements()
            .into_iter()
            .filter(|e| matches!(e.role, "icon" | "presentation"))
            .collect();
        assert_eq!(mid.len(), 2);
        assert!(
            mid[0].opacity > 0. && mid[0].opacity < 1.,
            "regular icon should crossfade mid-transition, got {}",
            mid[0].opacity
        );
        assert!(
            mid[1].opacity > 0. && mid[1].opacity < 1.,
            "solid icon should fade in mid-transition, got {}",
            mid[1].opacity
        );

        rt.frame(0.4);
        let end: Vec<_> = rt
            .elements()
            .into_iter()
            .filter(|e| matches!(e.role, "icon" | "presentation"))
            .collect();
        assert_eq!(end[0].opacity, 0.);
        assert_eq!(end[1].opacity, 1.);

        // Reduced motion snaps immediately.
        let mut reduced = Runtime::new(
            (entry, false, true),
            |&(entry, active, reduced), _| glyph_el(entry, 16., Color::WHITE, None, Some(active), reduced),
            (64., 64.),
            Env::new(true, 1.),
        );
        reduced.frame(0.);
        reduced.update(|state, _| state.1 = true);
        reduced.frame(0.016);
        let snapped: Vec<_> = reduced
            .elements()
            .into_iter()
            .filter(|e| matches!(e.role, "icon" | "presentation"))
            .collect();
        assert_eq!(snapped[0].opacity, 0.);
        assert_eq!(snapped[1].opacity, 1.);
    }
}
