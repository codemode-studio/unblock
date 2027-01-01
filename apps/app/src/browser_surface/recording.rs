//! A video of a page. The engine takes its pictures, and an empty page beside it, which has
//! Chromium's encoders, makes the video of them.

use super::{page::Name, tell_page, text};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use browser_pane::BrowserHost;
use rune::time::Instant;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

/// Pictures asked for before the first of them came. Each takes some 70 ms, which is four at 60 a
/// second.
const AHEAD: usize = 6;
/// How often a page that stands still is drawn again, and the video so far is saved.
const STILL: Duration = Duration::from_millis(250);
const SAVES: Duration = Duration::from_secs(1);
/// How long the encoder may take to begin and to finish.
const PATIENCE: Duration = Duration::from_secs(20);
/// How long a video stays where it was made, for the message it went to.
const KEPT: Duration = Duration::from_secs(24 * 60 * 60);

macro_rules! script {
    ($name:literal) => {
        include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../extensions/browser/views/",
            $name
        ))
    };
}

/// Runs the module in `script` with `input`. `then` is what to do with its answer.
fn run(script: &str, input: &Value, then: &str) -> Value {
    json!({
        "expression": format!(
            "(() => {{ const module = {{}}; {script}\nconst made = module.exports({input}); {then} }})()"
        ),
        "returnByValue": true,
    })
}

struct Shot {
    picture: u64,
    presses: u64,
    taken: Option<Value>,
    pressed: Option<Value>,
}

enum Step {
    /// The encoder's page opens.
    Opens,
    Records,
    /// The last pictures are on their way. Then the encoder finishes.
    Stops,
    Finishes(u64),
}

pub(super) struct Recording {
    pub(super) name: Name,
    page: u64,
    encoder: u64,
    step: Step,
    /// Someone wants it over, which the first picture still comes before.
    ends: bool,
    began: Instant,
    asked_at: Instant,
    pub(super) options: Value,
    every: Duration,
    next_at: Instant,
    shots: VecDeque<Shot>,
    /// The picture and presses drawn last, and when.
    last: (Value, Value),
    drawn_at: Instant,
    saving: Option<u64>,
    saved_at: Instant,
    path: PathBuf,
    file: File,
    webm: bool,
}

impl Recording {
    pub(super) fn start(
        host: &mut BrowserHost,
        name: Name,
        page: u64,
        folder: &Path,
        options: Value,
    ) -> Result<Self, String> {
        let failed = |error: std::io::Error| format!("The recording can’t be saved: {error}");
        let folder = folder.join("recordings");
        fs::create_dir_all(&folder).map_err(failed)?;
        forget_old(&folder);
        let path = folder.join(format!(
            "{}.part",
            super::tunnel::secret().unwrap_or_default()
        ));
        let file = File::create_new(&path).map_err(failed)?;
        let encoder = host.open_tab("about:blank");
        host.pre_resize_tab(encoder, 320., 240., 1.);
        for id in [encoder, page] {
            host.set_tab_unthrottled(id, true);
        }
        let now = Instant::now();
        let rate = options["rate"].as_f64().unwrap_or(30.).clamp(1., 60.);
        Ok(Self {
            name,
            page,
            encoder,
            step: Step::Opens,
            ends: false,
            began: now,
            asked_at: now,
            options,
            every: Duration::from_secs_f64(1. / rate),
            next_at: now,
            shots: VecDeque::new(),
            last: (Value::Null, Value::Null),
            drawn_at: now,
            saving: None,
            saved_at: now,
            path,
            file,
            webm: false,
        })
    }

    /// Whole seconds recorded so far, or nothing once it stops.
    pub(super) fn seconds(&self) -> Option<u64> {
        (!self.ends).then(|| self.began.elapsed().as_secs())
    }

    pub(super) fn stop(&mut self) {
        if !self.ends {
            self.ends = true;
            self.asked_at = Instant::now();
        }
    }

    /// Goes on with it. Returns the finished video, or when to look again.
    pub(super) fn step(
        &mut self,
        host: &mut BrowserHost,
        now: Instant,
    ) -> Result<Result<PathBuf, String>, Instant> {
        let outcome = self.go_on(host, now);
        let over = match outcome {
            Ok(None) => {
                let waits = self.ends || matches!(self.step, Step::Opens);
                if !waits || now < self.asked_at + PATIENCE {
                    let soon = now + Duration::from_millis(50);
                    return Err(match self.step {
                        Step::Records if self.shots.len() < AHEAD => self.next_at,
                        _ => soon,
                    });
                }
                Err("The browser took too long to make the video.".to_owned())
            }
            Ok(Some(path)) => Ok(path),
            Err(error) => Err(error),
        };
        if over.is_err() {
            let _ = fs::remove_file(&self.path);
        }
        tell_page(
            host,
            self.page,
            run(script!("presses.js"), &json!(false), ""),
        );
        host.close_tab(self.encoder);
        Ok(over)
    }

    fn go_on(&mut self, host: &mut BrowserHost, now: Instant) -> Result<Option<PathBuf>, String> {
        match self.step {
            Step::Opens => {
                let opened = host
                    .tab(self.encoder)
                    .is_some_and(|tab| tab.engine_confirmed() && !tab.loading);
                if opened {
                    let begin = run(
                        script!("recorder.js"),
                        &self.options,
                        "globalThis.recorder = made;",
                    );
                    tell_page(host, self.encoder, begin);
                    (self.began, self.next_at) = (now, now);
                    self.step = Step::Records;
                }
                Ok(None)
            }
            Step::Records => {
                self.draw(host, now)?;
                if self.ends && self.last.0.is_string() {
                    self.step = Step::Stops;
                    self.asked_at = now;
                } else {
                    self.ask(host, now);
                }
                self.save(host, now)?;
                Ok(None)
            }
            Step::Stops => {
                // The page may be gone, and its last pictures with it.
                let _ = self.draw(host, now);
                if self.shots.is_empty() || now > self.asked_at + SAVES {
                    self.save(host, now)?;
                    if self.saving.is_some() {
                        return Ok(None);
                    }
                    let stop = json!({
                        "expression": "globalThis.recorder.stop()",
                        "awaitPromise": true,
                        "returnByValue": true,
                    });
                    let call = host.send_cdp(self.encoder, "Runtime.evaluate", stop, None)?;
                    self.step = Step::Finishes(call);
                }
                Ok(None)
            }
            Step::Finishes(call) => {
                let Some(answer) = host.take_cdp_response(call) else {
                    return Ok(None);
                };
                self.write(&value_of(answer)?)?;
                if self.file.metadata().map_or(0, |file| file.len()) == 0 {
                    return Err("The page could not be recorded.".to_owned());
                }
                let end = if self.webm { "webm" } else { "mp4" };
                let path = self.path.with_extension(end);
                fs::rename(&self.path, &path).map_err(|error| error.to_string())?;
                Ok(Some(path))
            }
        }
    }

    fn ask(&mut self, host: &mut BrowserHost, now: Instant) {
        if now < self.next_at || self.shots.len() >= AHEAD {
            return;
        }
        self.next_at = (self.next_at + self.every).max(now);
        let presses = run(script!("presses.js"), &json!(true), "return made;");
        let take = json!({"format": "jpeg", "quality": 90, "optimizeForSpeed": true});
        let asked = (
            host.send_cdp(self.page, "Runtime.evaluate", presses, None),
            host.send_cdp(self.page, "Page.captureScreenshot", take, None),
        );
        if let (Ok(presses), Ok(picture)) = asked {
            self.shots.push_back(Shot {
                picture,
                presses,
                taken: None,
                pressed: None,
            });
        }
    }

    /// Gives the encoder what came, in the order it was asked for.
    fn draw(&mut self, host: &mut BrowserHost, now: Instant) -> Result<(), String> {
        while let Some(shot) = self.shots.front_mut() {
            if shot.taken.is_none() {
                let answer = host.take_cdp_response(shot.picture);
                // A page that is between two documents has no picture, and the next one does.
                shot.taken =
                    answer.map(|answer| answer.map_or(Value::Null, |mut it| it["data"].take()));
            }
            if shot.pressed.is_none() {
                let answer = host.take_cdp_response(shot.presses);
                shot.pressed = answer.map(|answer| value_of(answer).unwrap_or_default());
            }
            if shot.taken.is_none() || shot.pressed.is_none() {
                return Ok(());
            }
            let Some(shot) = self.shots.pop_front() else {
                return Ok(());
            };
            let next = (
                shot.taken.unwrap_or_default(),
                shot.pressed.unwrap_or_default(),
            );
            let moved = next.0 != self.last.0 && next.0.is_string();
            if !moved && next.1 == self.last.1 && now < self.drawn_at + STILL {
                continue;
            }
            let picture = if moved { &next.0 } else { &Value::Null };
            let frame = json!({
                "expression": format!("globalThis.recorder.frame({picture}, {})", next.1),
            });
            let call = host.send_cdp(self.encoder, "Runtime.evaluate", frame, None)?;
            host.cancel_cdp(call);
            if moved {
                self.last.0 = next.0;
            }
            self.last.1 = next.1;
            self.drawn_at = now;
        }
        Ok(())
    }

    fn save(&mut self, host: &mut BrowserHost, now: Instant) -> Result<(), String> {
        if let Some(call) = self.saving {
            if let Some(answer) = host.take_cdp_response(call) {
                self.saving = None;
                self.saved_at = now;
                self.write(&value_of(answer)?)?;
            }
        } else if now >= self.saved_at + SAVES && matches!(self.step, Step::Records) {
            let take = json!({"expression": "globalThis.recorder.take()", "returnByValue": true});
            self.saving = Some(host.send_cdp(self.encoder, "Runtime.evaluate", take, None)?);
        }
        Ok(())
    }

    fn write(&mut self, made: &Value) -> Result<(), String> {
        self.webm |= text(&made["type"]).starts_with("video/webm");
        for part in made["parts"].as_array().into_iter().flatten() {
            let bytes = STANDARD
                .decode(text(part))
                .map_err(|error| error.to_string())?;
            self.file
                .write_all(&bytes)
                .map_err(|error| format!("The recording can’t be saved: {error}"))?;
        }
        Ok(())
    }
}

/// What a script answered, or what it threw.
fn value_of(answer: Result<Value, Value>) -> Result<Value, String> {
    let mut answer = answer.map_err(|error| text(&error["message"]))?;
    match answer["exceptionDetails"]["exception"]["description"].as_str() {
        Some(thrown) => Err(thrown.to_owned()),
        None => Ok(answer["result"]["value"].take()),
    }
}

/// Deletes the videos nobody waits for anymore.
fn forget_old(folder: &Path) {
    let now = SystemTime::now();
    for file in fs::read_dir(folder).into_iter().flatten().flatten() {
        let made = file.metadata().and_then(|file| file.modified());
        if made.is_ok_and(|made| now.duration_since(made).is_ok_and(|age| age > KEPT)) {
            let _ = fs::remove_file(file.path());
        }
    }
}
