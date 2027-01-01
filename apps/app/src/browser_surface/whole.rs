//! A picture of a page with what lies below its window. The engine only draws what is in the window
//! and repeats it for the rest, so the page is as tall as what is on it while its picture is taken.

use browser_pane::{BrowserHost, device::Device};
use serde_json::{Value, json};

/// The most pixels Chromium draws on one side.
const MOST: f32 = 16_384.;

/// The tallest screen the engine emulates. A taller page is drawn without, at the same width.
const EMULATED: f32 = 4_096.;

/// Waits in a page that grew until it is drawn at its height, with the images that came into view.
const RESTS: &str = "(async () => {
  const end = performance.now() + 2000;
  const rest = (ms) => new Promise((done) => setTimeout(done, ms));
  const waits = () =>
    innerHeight < HEIGHT - 2 || [...document.images].some((image) => !image.complete);
  do await rest(100);
  while (waits() && performance.now() < end);
})()";

/// Scrolls a page back to where it was once it is as small as before.
const RETURNS: &str = "(async () => {
  const end = performance.now() + 2000;
  while (innerHeight > HEIGHT + 2 && performance.now() < end)
    await new Promise((done) => setTimeout(done, 16));
  scrollTo({ left: LEFT, top: TOP, behavior: 'instant' });
})()";

enum Step {
    Measures,
    Rests,
    Taken,
}

pub(super) struct Whole {
    pub(super) page: u64,
    call: u64,
    step: Step,
    /// What the page goes back to.
    size: Option<(f32, f32, f32)>,
    /// What it is emulated as, which alone says how tall it is.
    device: Option<Device>,
    scrolled: (f64, f64),
}

impl Whole {
    pub(super) fn start(host: &mut BrowserHost, page: u64, density: f32) -> Result<Self, String> {
        let call = host.send_cdp(page, "Page.getLayoutMetrics", json!({}), None)?;
        let tab = host.tab(page);
        let device = tab.and_then(|tab| tab.device.clone());
        let size = match &device {
            Some(device) => Some((device.width.into(), device.height.into(), density)),
            None => tab.and_then(|tab| tab.laid_viewport()),
        };
        Ok(Self {
            page,
            call,
            step: Step::Measures,
            size,
            device,
            scrolled: (0., 0.),
        })
    }

    /// Goes on with it. Returns what the engine answered once the picture is there.
    pub(super) fn step(&mut self, host: &mut BrowserHost) -> Option<Result<Value, Value>> {
        let answer = host.take_cdp_response(self.call)?;
        let next = match self.step {
            Step::Measures => {
                let Ok(measured) = &answer else {
                    return Some(answer);
                };
                let seen = &measured["cssVisualViewport"];
                let at = |side: &str| seen[side].as_f64().unwrap_or_default();
                self.scrolled = (at("pageX"), at("pageY"));
                let css = measured["cssContentSize"]["height"]
                    .as_f64()
                    .unwrap_or_default();
                let zoom = host.tab(self.page).map_or(1., |tab| tab.zoom);
                let css = match self.size {
                    Some((width, height, scale)) => {
                        let tall = ((css * zoom) as f32).ceil().min(MOST / scale).max(height);
                        self.resize(host, width, tall, scale);
                        f64::from(tall) / zoom
                    }
                    None => 0.,
                };
                self.step = Step::Rests;
                let rests = json!({
                    "expression": RESTS.replace("HEIGHT", &css.floor().to_string()),
                    "awaitPromise": true,
                });
                host.send_cdp(self.page, "Runtime.evaluate", rests, None)
            }
            Step::Rests => {
                self.step = Step::Taken;
                let take = json!({"format": "png"});
                host.send_cdp(self.page, "Page.captureScreenshot", take, None)
            }
            Step::Taken => {
                self.leave(host);
                return Some(answer);
            }
        };
        match next {
            Ok(call) => {
                self.call = call;
                None
            }
            Err(error) => {
                self.leave(host);
                Some(Err(json!({"message": error})))
            }
        }
    }

    fn resize(&self, host: &mut BrowserHost, width: f32, height: f32, scale: f32) {
        host.embed_resize(self.page, width, height, scale);
        if let Some(device) = &self.device {
            let emulated = (height <= EMULATED).then(|| Device {
                height: height as u16,
                ..device.clone()
            });
            host.set_device(self.page, emulated);
        }
    }

    fn leave(&self, host: &mut BrowserHost) {
        if let Some((width, height, scale)) = self.size {
            self.resize(host, width, height, scale);
            let zoom = host.tab(self.page).map_or(1., |tab| tab.zoom);
            let (left, top) = self.scrolled;
            let returns = RETURNS
                .replace("HEIGHT", &(f64::from(height) / zoom).to_string())
                .replace("LEFT", &left.to_string())
                .replace("TOP", &top.to_string());
            super::tell_page(host, self.page, json!({"expression": returns}));
        }
    }
}
