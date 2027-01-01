#![cfg(target_arch = "wasm32")]

use unblock_app::window::{Launch, app};
use wasm_bindgen::prelude::wasm_bindgen;

#[wasm_bindgen(start)]
pub fn start() {
    app(Launch::Fixture, None).run();
}
