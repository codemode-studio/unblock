mod browser_surface;
mod canvas;
mod chime;
mod citation;
mod reference;
mod extension_views;
mod file_icons;
mod files;
#[cfg(target_os = "linux")]
mod film;
mod floating;
mod frame_log;
mod html_page;
mod icons;
mod image_zoom;
mod images;
mod kernel;
mod keymap;
mod markdown;
pub mod notifications;
mod pasted_key;
mod pdf;
mod persistent;
mod player;
mod popup;
#[cfg(not(target_os = "macos"))]
mod quiet;
mod surface_link;
mod terminal_surface;
mod theme;
mod toaster;
mod video_decoder;
mod video_surface;
mod view;
pub mod views;
mod waker;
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
