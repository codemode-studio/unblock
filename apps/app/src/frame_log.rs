use crate::{browser_surface::refresh_rate, window::Window};
use rune::{FrameEncoded, FrameOutcome, FramePresented, FrameSkip, FrameStage, StageBoundary};
use std::{
    cell::RefCell,
    fs::File,
    io::{BufWriter, Write},
    path::{Path, PathBuf},
    rc::Rc,
    sync::mpsc,
    thread,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

const STAGE_COUNT: usize = 16;

const STAGE_NAMES: [&str; STAGE_COUNT] = [
    "redraw",
    "displayLink",
    "acquire",
    "runtime",
    "view",
    "commit",
    "layout",
    "text",
    "glyphAtlas",
    "paint",
    "apply",
    "upload",
    "encode",
    "submit",
    "present",
    "textWarm",
];

fn stage_index(stage: FrameStage) -> Option<usize> {
    match stage {
        FrameStage::Redraw => Some(0),
        FrameStage::DisplayLink => Some(1),
        FrameStage::Acquire => Some(2),
        FrameStage::Runtime => Some(3),
        FrameStage::View => Some(4),
        FrameStage::Commit => Some(5),
        FrameStage::Layout => Some(6),
        FrameStage::Text => Some(7),
        FrameStage::GlyphAtlas => Some(8),
        FrameStage::Paint => Some(9),
        FrameStage::Apply => Some(10),
        FrameStage::Upload => Some(11),
        FrameStage::Encode => Some(12),
        FrameStage::Submit => Some(13),
        FrameStage::Present => Some(14),
        FrameStage::TextWarm => Some(15),
        _ => None,
    }
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

fn epoch_ms_now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
        * 1000.0
}

#[derive(Default)]
struct StageAccumulator {
    seq: Option<u64>,
    starts: [Option<Instant>; STAGE_COUNT],
    depths: [u32; STAGE_COUNT],
    ns: [u64; STAGE_COUNT],
    calls: [u32; STAGE_COUNT],
    fallback_start: Option<Instant>,
    fallback_depth: u32,
    fallback_ns: u64,
    fallback_calls: u32,
}

impl StageAccumulator {
    fn reset(&mut self, seq: Option<u64>) {
        self.seq = seq;
        self.starts = [None; STAGE_COUNT];
        self.depths = [0; STAGE_COUNT];
        self.ns = [0; STAGE_COUNT];
        self.calls = [0; STAGE_COUNT];
        self.fallback_start = None;
        self.fallback_depth = 0;
        self.fallback_ns = 0;
        self.fallback_calls = 0;
    }

    fn record(
        &mut self,
        seq: Option<u64>,
        stage: FrameStage,
        boundary: StageBoundary,
        at: Instant,
    ) {
        let Some(seq) = seq else {
            return;
        };
        if self.seq != Some(seq) {
            self.reset(Some(seq));
        }
        if stage == FrameStage::SystemFontFallback {
            match boundary {
                StageBoundary::Begin => {
                    if self.fallback_depth == 0 {
                        self.fallback_start = Some(at);
                    }
                    self.fallback_depth = self.fallback_depth.saturating_add(1);
                }
                StageBoundary::End => {
                    self.fallback_depth = self.fallback_depth.saturating_sub(1);
                    if self.fallback_depth == 0
                        && let Some(start) = self.fallback_start.take()
                    {
                        self.fallback_ns = self
                            .fallback_ns
                            .saturating_add(at.saturating_duration_since(start).as_nanos() as u64);
                        self.fallback_calls = self.fallback_calls.saturating_add(1);
                    }
                }
            }
            return;
        }
        let Some(idx) = stage_index(stage) else {
            return;
        };
        match boundary {
            StageBoundary::Begin => {
                if self.depths[idx] == 0 {
                    self.starts[idx] = Some(at);
                }
                self.depths[idx] = self.depths[idx].saturating_add(1);
            }
            StageBoundary::End => {
                self.depths[idx] = self.depths[idx].saturating_sub(1);
                if self.depths[idx] == 0
                    && let Some(start) = self.starts[idx].take()
                {
                    self.ns[idx] = self.ns[idx]
                        .saturating_add(at.saturating_duration_since(start).as_nanos() as u64);
                    self.calls[idx] = self.calls[idx].saturating_add(1);
                }
            }
        }
    }

    fn take_maps(
        &mut self,
        seq: u64,
    ) -> (
        serde_json::Map<String, serde_json::Value>,
        serde_json::Map<String, serde_json::Value>,
    ) {
        let mut stages = serde_json::Map::new();
        let mut calls = serde_json::Map::new();
        if self.seq == Some(seq) {
            for i in 0..STAGE_COUNT {
                if self.calls[i] > 0 {
                    let ms = round3(self.ns[i] as f64 / 1_000_000.0);
                    stages.insert(STAGE_NAMES[i].to_owned(), serde_json::json!(ms));
                    calls.insert(STAGE_NAMES[i].to_owned(), serde_json::json!(self.calls[i]));
                }
            }
            if self.fallback_calls > 0 {
                let ms = round3(self.fallback_ns as f64 / 1_000_000.0);
                stages.insert("systemFontFallback".to_owned(), serde_json::json!(ms));
                calls.insert(
                    "systemFontFallback".to_owned(),
                    serde_json::json!(self.fallback_calls),
                );
            }
        }
        self.reset(None);
        (stages, calls)
    }
}

struct Collector {
    origin: Instant,
    last_drawn_start: Option<Instant>,
    stages: StageAccumulator,
    tx: mpsc::Sender<String>,
}

impl Collector {
    fn on_stage(
        &mut self,
        seq: Option<u64>,
        stage: FrameStage,
        boundary: StageBoundary,
        at: Instant,
    ) {
        self.stages.record(seq, stage, boundary, at);
    }

    fn on_encoded(&mut self, fe: &FrameEncoded) {
        let outcome = match fe.outcome() {
            FrameOutcome::Drawn => "drawn",
            FrameOutcome::Unchanged => "unchanged",
            FrameOutcome::Skipped => "skipped",
            _ => "other",
        };
        let t_ms = round3(fe.at().saturating_duration_since(self.origin).as_secs_f64() * 1000.0);
        let epoch_ms = round3(epoch_ms_now());
        let (stages, stage_calls) = self.stages.take_maps(fe.seq());

        let mut obj = serde_json::Map::new();
        obj.insert("type".to_owned(), serde_json::json!("frame"));
        obj.insert("seq".to_owned(), serde_json::json!(fe.seq()));
        obj.insert("tMs".to_owned(), serde_json::json!(t_ms));
        obj.insert("epochMs".to_owned(), serde_json::json!(epoch_ms));
        obj.insert("outcome".to_owned(), serde_json::json!(outcome));

        if let Some(skip) = fe.skipped() {
            let reason = match skip {
                FrameSkip::Timeout => "timeout",
                FrameSkip::Covered => "covered",
                FrameSkip::Surface => "surface",
                _ => "other",
            };
            obj.insert("skipped".to_owned(), serde_json::json!(reason));
        }

        if let Some(update_ms) = fe.update_ms() {
            obj.insert("updateMs".to_owned(), serde_json::json!(round3(update_ms)));
        }
        if let Some(encode_ms) = fe.encode_ms() {
            obj.insert("encodeMs".to_owned(), serde_json::json!(round3(encode_ms)));
        }
        if let (Some(u), Some(e)) = (fe.update_ms(), fe.encode_ms()) {
            obj.insert("cpuMs".to_owned(), serde_json::json!(round3(u + e)));
        }
        if let Some(pr) = fe.present_returned() {
            let present_ms = pr.saturating_duration_since(fe.at()).as_secs_f64() * 1000.0;
            obj.insert(
                "presentMs".to_owned(),
                serde_json::json!(round3(present_ms)),
            );
        }
        if fe.outcome() == FrameOutcome::Drawn
            && let Some(started) = fe.started()
        {
            if let Some(prev) = self.last_drawn_start {
                let dt = started.saturating_duration_since(prev).as_secs_f64() * 1000.0;
                obj.insert("interFrameMs".to_owned(), serde_json::json!(round3(dt)));
            }
            self.last_drawn_start = Some(started);
        }
        if let Some(itf) = fe.input_to_frame() {
            obj.insert(
                "inputToFrameMs".to_owned(),
                serde_json::json!(round3(itf.as_secs_f64() * 1000.0)),
            );
        }
        if let Some(hz) = fe.refresh_hz() {
            obj.insert("refreshHz".to_owned(), serde_json::json!(round3(hz)));
        }
        if let Some(cache) = fe.cache_counts() {
            obj.insert(
                "cache".to_owned(),
                serde_json::json!({
                    "memoHits": cache.memo_hits,
                    "memoMisses": cache.memo_misses,
                    "paintHits": cache.paint_hits,
                    "paintMisses": cache.paint_misses,
                }),
            );
        }
        if !stages.is_empty() {
            obj.insert("stages".to_owned(), serde_json::Value::Object(stages));
            obj.insert(
                "stageCalls".to_owned(),
                serde_json::Value::Object(stage_calls),
            );
        }

        let line = serde_json::Value::Object(obj).to_string();
        let _ = self.tx.send(line);
    }

    fn on_presented(&mut self, fp: &FramePresented) {
        let presented_at = fp.presented_at();
        let t_ms = presented_at
            .map(|at| round3(at.saturating_duration_since(self.origin).as_secs_f64() * 1000.0));
        let line = serde_json::json!({
            "type": "presented",
            "seq": fp.seq(),
            "tMs": t_ms,
            "epochMs": round3(epoch_ms_now()),
            "presented": presented_at.is_some(),
        })
        .to_string();
        let _ = self.tx.send(line);
    }
}

fn spawn_writer(path: &Path) -> std::io::Result<mpsc::Sender<String>> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    let file = File::create(path)?;
    let (tx, rx) = mpsc::channel::<String>();
    thread::Builder::new()
        .name("unblock-frame-log".into())
        .spawn(move || {
            let mut writer = BufWriter::new(file);
            while let Ok(line) = rx.recv() {
                let _ = writeln!(writer, "{line}");
                while let Ok(more) = rx.try_recv() {
                    let _ = writeln!(writer, "{more}");
                }
                let _ = writer.flush();
            }
            let _ = writer.flush();
        })?;
    Ok(tx)
}

fn log_path() -> Option<PathBuf> {
    std::env::var_os("UNBLOCK_FRAME_LOG")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

pub(crate) fn attach(app: rune::App<Window>) -> rune::App<Window> {
    let app = app.on_frame_encoded(|frame| refresh_rate(frame.refresh_hz()));
    let Some(path) = log_path() else {
        return app;
    };
    let tx = match spawn_writer(&path) {
        Ok(tx) => tx,
        Err(error) => {
            eprintln!("frame-log {}: {error}", path.display());
            return app;
        }
    };
    let collector = Rc::new(RefCell::new(Collector {
        origin: Instant::now(),
        last_drawn_start: None,
        stages: StageAccumulator::default(),
        tx,
    }));
    let stage_ref = Rc::clone(&collector);
    let encoded_ref = Rc::clone(&collector);
    let presented_ref = collector;
    app.on_frame_stage(move |ev| {
        stage_ref
            .borrow_mut()
            .on_stage(ev.seq(), ev.stage(), ev.boundary(), ev.at());
    })
    .on_frame_encoded(move |fe| {
        refresh_rate(fe.refresh_hz());
        encoded_ref.borrow_mut().on_encoded(fe);
    })
    .on_frame_presented(move |fp| {
        presented_ref.borrow_mut().on_presented(fp);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn stage_accumulator_sums_repeated_stages_and_avoids_double_counting_nested_pairs() {
        let mut acc = StageAccumulator::default();
        let t0 = Instant::now();
        acc.record(Some(7), FrameStage::Layout, StageBoundary::Begin, t0);
        acc.record(
            Some(7),
            FrameStage::Text,
            StageBoundary::Begin,
            t0 + Duration::from_micros(100),
        );
        acc.record(
            Some(7),
            FrameStage::Text,
            StageBoundary::Begin,
            t0 + Duration::from_micros(150),
        );
        acc.record(
            Some(7),
            FrameStage::Text,
            StageBoundary::End,
            t0 + Duration::from_micros(200),
        );
        acc.record(
            Some(7),
            FrameStage::Text,
            StageBoundary::End,
            t0 + Duration::from_micros(400),
        );
        acc.record(
            Some(7),
            FrameStage::Text,
            StageBoundary::Begin,
            t0 + Duration::from_micros(500),
        );
        acc.record(
            Some(7),
            FrameStage::Text,
            StageBoundary::End,
            t0 + Duration::from_micros(700),
        );
        acc.record(
            Some(7),
            FrameStage::Layout,
            StageBoundary::End,
            t0 + Duration::from_micros(1000),
        );

        let (stages, calls) = acc.take_maps(7);
        assert_eq!(stages["layout"], serde_json::json!(1.0));
        assert_eq!(calls["layout"], serde_json::json!(1));
        assert_eq!(stages["text"], serde_json::json!(0.5));
        assert_eq!(calls["text"], serde_json::json!(2));

        let (after_stages, after_calls) = acc.take_maps(7);
        assert!(after_stages.is_empty());
        assert!(after_calls.is_empty());
    }

    #[test]
    fn stage_accumulator_ignores_stale_sequence_and_tracks_system_font_fallback() {
        let mut acc = StageAccumulator::default();
        let t0 = Instant::now();
        acc.record(Some(3), FrameStage::View, StageBoundary::Begin, t0);
        acc.record(
            Some(3),
            FrameStage::View,
            StageBoundary::End,
            t0 + Duration::from_micros(250),
        );
        acc.record(
            Some(4),
            FrameStage::SystemFontFallback,
            StageBoundary::Begin,
            t0 + Duration::from_micros(300),
        );
        acc.record(
            Some(4),
            FrameStage::SystemFontFallback,
            StageBoundary::End,
            t0 + Duration::from_micros(800),
        );

        let (stages, calls) = acc.take_maps(4);
        assert!(!stages.contains_key("view"));
        assert_eq!(stages["systemFontFallback"], serde_json::json!(0.5));
        assert_eq!(calls["systemFontFallback"], serde_json::json!(1));
    }
}
