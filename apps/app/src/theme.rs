use rune::Color;
use serde::Deserialize;
use std::{collections::HashMap, sync::LazyLock};

pub(crate) const FONTS: &[&[u8]; 2] = &[
    include_bytes!("../fonts/Geist-Variable.ttf"),
    include_bytes!("../fonts/GeistMono-Variable.ttf"),
];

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
