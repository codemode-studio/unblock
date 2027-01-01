#[cfg_attr(target_arch = "wasm32", path = "web/browser_surface.rs")]
mod browser_surface;
mod canvas;
#[cfg(not(target_arch = "wasm32"))]
mod chime;
mod citation;
mod reference;
mod extension_views;
mod file_icons;
mod files;
#[cfg(target_os = "linux")]
mod film;
mod floating;
#[cfg_attr(target_arch = "wasm32", path = "web/frame_log.rs")]
mod frame_log;
#[cfg_attr(target_arch = "wasm32", path = "web/html_page.rs")]
mod html_page;
mod icons;
mod image_zoom;
mod images;
mod kernel;
mod keymap;
mod markdown;
#[cfg_attr(target_arch = "wasm32", path = "web/notifications.rs")]
pub mod notifications;
mod pasted_key;
#[cfg_attr(target_arch = "wasm32", path = "web/pdf.rs")]
mod pdf;
#[cfg_attr(target_arch = "wasm32", path = "web/persistent.rs")]
mod persistent;
#[cfg_attr(target_arch = "wasm32", path = "web/player.rs")]
mod player;
mod popup;
#[cfg(not(any(target_os = "macos", target_arch = "wasm32")))]
mod quiet;
#[cfg(not(target_arch = "wasm32"))]
mod surface_link;
#[cfg_attr(target_arch = "wasm32", path = "web/terminal_surface.rs")]
mod terminal_surface;
mod theme;
mod toaster;
#[cfg(not(target_arch = "wasm32"))]
mod video_decoder;
#[cfg_attr(target_arch = "wasm32", path = "web/video_surface.rs")]
mod video_surface;
mod view;
pub mod views;
mod waker;
#[cfg(target_arch = "wasm32")]
mod web;
pub mod window;

/// The app's bundle id on macOS and the name of its launcher entry on Linux.
pub const APP_ID: &str = "studio.codemode.unblock";

pub use icons::icon_names;
pub use persistent::is_installed;

#[cfg(test)]
fn scratch_path(name: &str) -> std::path::PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::path::Path::new("../../.scratch");
    std::fs::create_dir_all(base).unwrap();
    base.join(format!("{name}-{}-{stamp}", std::process::id()))
}
