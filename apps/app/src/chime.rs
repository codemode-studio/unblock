use std::sync::OnceLock;
use std::sync::mpsc::{RecvTimeoutError, Sender, channel};
use std::time::Duration;

use rune::{AudioClip, AudioClipPlayer, AudioOutputSpec, SampleFormat};

/// How long the output takes to play what it was already given.
const TAIL: Duration = Duration::from_millis(400);

struct Chime {
    name: String,
    alert: bool,
}

/// The sound called `name`, or Felt for one this app does not have yet.
fn bytes(name: &str) -> &'static [u8] {
    match name {
        "rise" => include_bytes!("../sounds/rise.ogg"),
        "climb" => include_bytes!("../sounds/climb.ogg"),
        "repeat" => include_bytes!("../sounds/repeat.ogg"),
        "denied" => include_bytes!("../sounds/denied.ogg"),
        "uh-oh" => include_bytes!("../sounds/uh-oh.ogg"),
        "wilt" => include_bytes!("../sounds/wilt.ogg"),
        "sour" => include_bytes!("../sounds/sour.ogg"),
        _ => include_bytes!("../sounds/felt.ogg"),
    }
}

fn open(name: &str) -> Option<AudioClipPlayer> {
    let clip = AudioClip::decode(bytes(name).to_vec()).ok()?;
    let spec = AudioOutputSpec::new(SampleFormat::F32, clip.sample_rate(), clip.channels())
        .app_name("Unblock");
    AudioClipPlayer::open_with_spec(clip, spec).ok()
}

/// Whether the person asked their system for quiet.
fn quiet() -> bool {
    match rune_notify::interruptions_allowed() {
        Some(allowed) => !allowed,
        None => cfg!(target_os = "linux") && omarchy_is_quiet(),
    }
}

/// Omarchy's notification server keeps Do Not Disturb to its own shell.
fn omarchy_is_quiet() -> bool {
    std::process::Command::new("omarchy-shell")
        .args(["notifications", "isDnd"])
        .output()
        .is_ok_and(|out| out.stdout.trim_ascii() == b"on")
}

/// Plays one sound at a time and closes the output after it, since an open one holds the machine's.
fn player() -> &'static Sender<Chime> {
    static PLAYER: OnceLock<Sender<Chime>> = OnceLock::new();
    PLAYER.get_or_init(|| {
        let (sender, chimes) = channel::<Chime>();
        std::thread::spawn(move || {
            let mut next = chimes.recv().ok();
            while let Some(chime) = next.take() {
                let playing = (!chime.alert || !quiet())
                    .then(|| open(&chime.name))
                    .flatten();
                let Some(playing) = playing else {
                    next = chimes.recv().ok();
                    continue;
                };
                playing.play();
                next = match chimes.recv_timeout(playing.duration() + TAIL) {
                    Ok(chime) => Some(chime),
                    Err(RecvTimeoutError::Timeout) => {
                        drop(playing);
                        chimes.recv().ok()
                    }
                    Err(RecvTimeoutError::Disconnected) => None,
                };
            }
        });
        sender
    })
}

/// Plays the sound of a notification, unless the system asks for quiet.
pub fn alert(name: &str) {
    let _ = player().send(Chime {
        name: name.to_owned(),
        alert: true,
    });
}

/// Plays a sound the person asked to hear.
pub fn preview(name: &str) {
    let _ = player().send(Chime {
        name: name.to_owned(),
        alert: false,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_sound_on_offer_ships_and_decodes() {
        let source = include_str!("../../../extensions/threads/src/notifications.ts");
        let list = source
            .split_once("export const Sound = Schema.Literals([")
            .and_then(|(_, rest)| rest.split_once("])"))
            .unwrap()
            .0;
        let names: Vec<_> = list
            .split('"')
            .skip(1)
            .step_by(2)
            .filter(|name| *name != "none")
            .collect();
        assert!(names.contains(&"felt"));
        for name in names {
            assert!(
                name == "felt" || !std::ptr::eq(bytes(name), bytes("felt")),
                "{name} would play Felt"
            );
            let clip = AudioClip::decode(bytes(name).to_vec()).unwrap();
            assert!(clip.duration() < Duration::from_secs(2), "{name} is long");
        }
    }
}
