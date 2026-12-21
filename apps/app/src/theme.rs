use rune::{Color, HelpKey, HelpLook, Shadow, Side, TextStyle};
use serde::Deserialize;
use std::{collections::HashMap, sync::LazyLock};

pub(crate) const FONTS: &[&[u8]; 2] = &[
    include_bytes!("../fonts/Geist-Variable.ttf"),
    include_bytes!("../fonts/GeistMono-Variable.ttf"),
];

pub(crate) mod radius {
    pub(crate) const SM: f32 = 4.;
    pub(crate) const MD: f32 = 6.;
    pub(crate) const LG: f32 = 8.;
    pub(crate) const PANEL: f32 = 12.;
}

pub(crate) fn help_look(palette: &HashMap<String, Color>) -> HelpLook {
    let light = palette["bg-base"].luminance() > palette["text-strong"].luminance();
    let fill = palette["surface-inverse"];
    let ink = palette["text-on-inverse"];
    HelpLook::system(!light)
        .fill(fill)
        .ink(ink)
        .ring(0., Color::TRANSPARENT)
        .radius(radius::MD)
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

pub(crate) type Colors = std::rc::Rc<std::cell::RefCell<HashMap<String, Color>>>;

#[derive(Deserialize)]
pub struct Theme {
    pub fonts: HashMap<String, String>,
    pub colors: HashMap<String, String>,
    pub radius: HashMap<String, f32>,
}

impl Theme {
    pub fn fixture() -> &'static Self {
        static THEME: LazyLock<Theme> = LazyLock::new(|| {
            serde_json::from_str(include_str!("../fixtures/themes.resolve.json"))
                .expect("themes.resolve")
        });
        &THEME
    }
    pub fn palette(&self) -> HashMap<String, Color> {
        self.colors
            .iter()
            .map(|(key, value)| (key.clone(), rune::color::hex(value).expect("theme color")))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::{Theme, radius};

    #[test]
    fn radius_constants_match_the_theme() {
        let scale = &Theme::fixture().radius;
        assert_eq!(
            [radius::SM, radius::LG, radius::PANEL],
            [scale["sm"], scale["lg"], scale["panel"]]
        );
    }
}
