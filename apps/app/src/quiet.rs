//! Whether the desktop lets a notification make a sound, where Unblock plays it itself.

/// Whether nothing on this desktop asks for quiet.
pub fn alerts_allowed() -> bool {
    match rune_notify::interruptions_allowed() {
        Some(allowed) => allowed,
        None => !desktop_is_quiet(),
    }
}

#[cfg(not(target_os = "linux"))]
fn desktop_is_quiet() -> bool {
    false
}

/// GNOME and Omarchy keep Do Not Disturb to themselves instead of telling apps.
#[cfg(target_os = "linux")]
fn desktop_is_quiet() -> bool {
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default();
    if desktop.split(':').any(|name| name == "GNOME") {
        return GNOME_SWITCHES
            .iter()
            .any(|(schema, key)| says("gsettings", &["get", schema, key], "false"));
    }
    says("omarchy-shell", &["notifications", "isDnd"], "on")
}

/// GNOME's switches for Do Not Disturb, system sounds, and Unblock's notifications and their sound.
#[cfg(target_os = "linux")]
const GNOME_SWITCHES: [(&str, &str); 5] = {
    const APP: &str = "org.gnome.desktop.notifications.application:/org/gnome/desktop/notifications/application/studio-codemode-unblock/";
    [
        ("org.gnome.desktop.notifications", "show-banners"),
        ("org.gnome.desktop.sound", "event-sounds"),
        (APP, "enable"),
        (APP, "show-banners"),
        (APP, "enable-sound-alerts"),
    ]
};

#[cfg(target_os = "linux")]
fn says(program: &str, args: &[&str], answer: &str) -> bool {
    std::process::Command::new(program)
        .args(args)
        .output()
        .is_ok_and(|out| out.stdout.trim_ascii() == answer.as_bytes())
}
