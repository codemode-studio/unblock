use rune::Color;
use serde::Deserialize;
use std::{collections::HashMap, sync::LazyLock};

pub(crate) const FONTS: &[&[u8]; 2] = &[
    include_bytes!("../fonts/Geist-Variable.ttf"),
    include_bytes!("../fonts/GeistMono-Variable.ttf"),
];

pub(crate) mod radius {
    pub(crate) const SM: f32 = 4.;
    pub(crate) const LG: f32 = 8.;
    pub(crate) const PANEL: f32 = 12.;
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
