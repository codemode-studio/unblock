use std::sync::OnceLock;
use std::sync::mpsc::{RecvTimeoutError, Sender, channel};
use std::time::Duration;

use rune::{AudioClip, AudioClipPlayer, AudioOutputSpec, SampleFormat};

/// How long the output takes to play what it was already given.
const TAIL: Duration = Duration::from_millis(400);

struct Chime {
    sound: &'static Sound,
    allowed: fn() -> bool,
}

pub struct Sound {
    pub name: &'static str,
    bytes: &'static [u8],
}

macro_rules! sound {
    ($name:literal) => {
        Sound {
            name: $name,
            bytes: include_bytes!(concat!("../sounds/", $name, ".flac")),
        }
    };
}

static SOUNDS: [Sound; 8] = [
    sound!("felt"),
    sound!("rise"),
    sound!("climb"),
    sound!("repeat"),
    sound!("denied"),
    sound!("uh-oh"),
    sound!("wilt"),
    sound!("sour"),
];

/// The sound called `name`, or Felt for one this app does not have yet.
pub fn named(name: &str) -> &'static Sound {
    SOUNDS
        .iter()
        .find(|sound| sound.name == name)
        .unwrap_or(&SOUNDS[0])
}

fn open(sound: &Sound) -> Option<AudioClipPlayer> {
    let clip = AudioClip::decode(sound.bytes.to_vec()).ok()?;
    let spec = AudioOutputSpec::new(SampleFormat::F32, clip.sample_rate(), clip.channels())
        .app_name("Unblock");
    AudioClipPlayer::open_with_spec(clip, spec).ok()
}

/// Plays one sound at a time and closes the output after it, since an open one holds the machine's.
fn player() -> &'static Sender<Chime> {
    static PLAYER: OnceLock<Sender<Chime>> = OnceLock::new();
    PLAYER.get_or_init(|| {
        let (sender, chimes) = channel::<Chime>();
        std::thread::spawn(move || {
            let mut next = chimes.recv().ok();
            while let Some(chime) = next.take() {
                let playing = (chime.allowed)().then(|| open(chime.sound)).flatten();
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

/// Plays the sound of a notification, unless the system asks for quiet. macOS plays its own.
#[cfg(not(target_os = "macos"))]
pub fn alert(name: &str) {
    let _ = player().send(Chime {
        sound: named(name),
        allowed: crate::quiet::alerts_allowed,
    });
}

/// Plays a sound the person asked to hear.
pub fn preview(name: &str) {
    let _ = player().send(Chime {
        sound: named(name),
        allowed: || true,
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
            let sound = named(name);
            assert_eq!(sound.name, name, "{name} would play Felt");
            let clip = AudioClip::decode(sound.bytes.to_vec()).unwrap();
            assert!(clip.duration() < Duration::from_secs(2), "{name} is long");
        }
    }
}
