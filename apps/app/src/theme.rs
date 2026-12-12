use rune::Color;
use serde::Deserialize;
use std::{collections::HashMap, sync::LazyLock};

#[derive(Deserialize)]
pub struct Theme {
    pub fonts: HashMap<String, String>,
    pub colors: HashMap<String, String>,
    pub radius: HashMap<String, f32>,
}

impl Theme {
    pub fn fixture() -> &'static Self {
        static THEME: LazyLock<Theme> = LazyLock::new(|| {
            let [theme]: [Theme; 1] =
                serde_json::from_str(include_str!("../fixtures/themes.list.json"))
                    .expect("themes.list");
            theme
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
