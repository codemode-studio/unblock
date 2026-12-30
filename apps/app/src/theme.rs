use rune::color::{extended_srgb_decode, extended_srgb_encode};
use rune::{Color, HelpKey, HelpLook, Shadow, Side, TextStyle};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::LazyLock};

pub(crate) const FONTS: &[&[u8]; 2] = &[
    include_bytes!("../fonts/Geist-Variable.ttf"),
    include_bytes!("../fonts/GeistMono-Variable.ttf"),
];

/// The icons a shell's prompt draws with, loaded when the first one is.
pub(crate) const ICON_FONTS: &[&[u8]] = &[include_bytes!("../fonts/OpenMono-Icons.ttf")];

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
pub(crate) struct Radius {
    pub(crate) xs: f32,
    pub(crate) sm: f32,
    pub(crate) md: f32,
    pub(crate) lg: f32,
    pub(crate) xl: f32,
    pub(crate) panel: f32,
}

/// A theme's colors by token, and the corners drawn with them.
#[derive(Clone, PartialEq)]
pub(crate) struct Palette {
    pub(crate) colors: HashMap<String, Color>,
    pub(crate) radius: Radius,
}

/// `tint` drawn on `surface` as the window blends it, for a renderer that blends in linear light.
pub(crate) fn over(tint: Color, surface: Color) -> Color {
    let blend = |top, bottom| {
        let [top, bottom] = [top, bottom].map(extended_srgb_encode);
        extended_srgb_decode(bottom + (top - bottom) * tint.a)
    };
    Color {
        r: blend(tint.r, surface.r),
        g: blend(tint.g, surface.g),
        b: blend(tint.b, surface.b),
        a: surface.a,
    }
}

impl std::ops::Deref for Palette {
    type Target = HashMap<String, Color>;

    fn deref(&self) -> &Self::Target {
        &self.colors
    }
}

pub(crate) fn help_look(palette: &Palette) -> HelpLook {
    let light = palette["bg-base"].luminance() > palette["text-strong"].luminance();
    let fill = palette["surface-inverse"];
    let ink = palette["text-on-inverse"];
    HelpLook::system(!light)
        .fill(fill)
        .ink(ink)
        .ring(0., Color::TRANSPARENT)
        .radius(palette.radius.md)
        .padding(10., 5.)
        .font(TextStyle::new(12., 500.).lh(16.))
        .max_width(Some(280.))
        .gap(4.)
        .margin(8.)
        .delay(0.35)
        .skip_delay(0.3)
        .on_focus(true)
        .fade(0.12, 0.08, 0.95)
        .side(Side::Top)
        .arrow(4.5)
        .keycaps(
            ink.alpha(0.14),
            ink.alpha(0.85),
            TextStyle::new(11., 500.).lh(11.),
            false,
        )
        .keycap_shape(16., 4., 3., 2., 6.)
        .keycap_icon(HelpKey::modifier_icon)
        .shadows([Shadow {
            x: 0.,
            y: 2.,
            blur: 8.,
            spread: 0.,
            color: Color::BLACK.alpha(if light { 0.14 } else { 0.32 }),
            inset: false,
        }])
}

pub(crate) type Colors = std::rc::Rc<std::cell::RefCell<Palette>>;

#[derive(Deserialize)]
pub struct Theme {
    pub fonts: HashMap<String, String>,
    pub colors: HashMap<String, String>,
    pub(crate) radius: Radius,
}

impl Theme {
    pub fn fixture() -> &'static Self {
        static THEME: LazyLock<Theme> = LazyLock::new(|| {
            serde_json::from_str(include_str!("../fixtures/themes.resolve.json"))
                .expect("themes.resolve")
        });
        &THEME
    }
    pub(crate) fn palette(&self) -> Palette {
        Palette {
            colors: self
                .colors
                .iter()
                .map(|(key, value)| (key.clone(), rune::color::hex(value).expect("theme color")))
                .collect(),
            radius: self.radius,
        }
    }
}
