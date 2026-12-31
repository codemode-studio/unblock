use base64::{Engine, engine::general_purpose::STANDARD};
use qrcodegen::{QrCode, QrCodeEcc};
use rune::{Image, ImageCache, Pixels, SurfaceFit};
use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

const PROJECT_ICONS: [(&str, &[u8]); 4] = [
    (
        "fixture-icon://unblock",
        include_bytes!("../fixtures/project-icons/unblock.png"),
    ),
    (
        "fixture-icon://vorea",
        include_bytes!("../fixtures/project-icons/vorea.png"),
    ),
    (
        "fixture-icon://monodrive",
        include_bytes!("../fixtures/project-icons/monodrive.png"),
    ),
    (
        "provider-icon://antigravity",
        include_bytes!("../../../assets/providers/antigravity.png"),
    ),
];

const MAX_CACHED_IMAGES: usize = 128;
const MAX_QR_PAYLOAD_BYTES: usize = 2048;
const QR_QUIET_ZONE_MODULES: usize = 4;
const QR_TARGET_MIN_PX: usize = 376;

const FULL_SIDE: f32 = 744.;
const TILE_SIDES: [f32; 3] = [96., 192., 384.];

struct Loaded {
    revision: Arc<AtomicU64>,
    waker: Arc<Mutex<Option<rune::Waker>>>,
    cache: ImageCache,
    handles: RefCell<HandleRing>,
    file_revisions: RefCell<HashMap<(PathBuf, Option<u32>), String>>,
}

thread_local! {
    static FIXTURE_FILES: RefCell<HashMap<PathBuf, String>> = RefCell::default();
    static LOADED: Loaded = {
        let revision = Arc::new(AtomicU64::new(0));
        let waker: Arc<Mutex<Option<rune::Waker>>> = Arc::default();
        let decoded = revision.clone();
        let wake = waker.clone();
        Loaded {
            revision,
            waker,
            cache: ImageCache::new(Arc::new(move || {
                decoded.fetch_add(1, Ordering::AcqRel);
                if let Ok(guard) = wake.lock()
                    && let Some(waker) = guard.as_ref()
                {
                    waker();
                }
            })),
            handles: RefCell::default(),
            file_revisions: RefCell::default(),
        }
    };
}

#[derive(Default)]
struct HandleRing {
    map: HashMap<String, Image>,
    order: VecDeque<String>,
}

impl HandleRing {
    fn get(&self, key: &str) -> Option<&Image> {
        self.map.get(key)
    }

    fn insert(&mut self, key: String, value: Image) {
        if let Some(slot) = self.map.get_mut(&key) {
            *slot = value;
            return;
        }
        while self.order.len() >= MAX_CACHED_IMAGES {
            if let Some(evicted) = self.order.pop_front() {
                self.map.remove(&evicted);
            }
        }
        self.order.push_back(key.clone());
        self.map.insert(key, value);
    }
}

pub fn set_waker(waker: rune::Waker) {
    LOADED.with(|loaded| {
        if let Ok(mut guard) = loaded.waker.lock() {
            *guard = Some(waker);
        }
    });
}

pub fn revision() -> u64 {
    LOADED.with(|loaded| loaded.revision.load(Ordering::Acquire))
}

pub fn get(src: &str) -> Option<&'static Pixels> {
    static IMAGES: LazyLock<HashMap<&str, Pixels>> = LazyLock::new(|| {
        PROJECT_ICONS
            .iter()
            .map(|(src, bytes)| (*src, decode_png(bytes)))
            .collect()
    });
    IMAGES.get(src)
}

/// The logo of the provider `name`, when it is a picture and not an icon.
pub fn provider(name: &str) -> Option<Pixels> {
    get(&format!("provider-icon://{name}")).cloned()
}

pub fn serve_fixture_file(path: impl Into<PathBuf>, src: String) {
    FIXTURE_FILES.with(|files| files.borrow_mut().insert(path.into(), src));
}

pub fn resolve_image(src: &str, cwd: Option<&str>) -> Option<Image> {
    resolve_image_at(src, cwd, None)
}

/// The image at `src` with only the pixels a tile `size` points on its longer side draws. The
/// renderer drops icons from the window once the images it holds pass 48 MiB, which a few
/// screenshots reach at full size.
pub fn resolve_image_at(src: &str, cwd: Option<&str>, size: Option<f32>) -> Option<Image> {
    if src.contains('\0') {
        return None;
    }
    if let Some(payload) = src.strip_prefix("qr:") {
        if payload.is_empty() || payload.len() > MAX_QR_PAYLOAD_BYTES {
            return None;
        }
        return LOADED.with(|loaded| {
            let key = format!("qr:{}", sha256_hex(payload.as_bytes()));
            if let Some(entry) = loaded.handles.borrow().get(&key) {
                return Some(entry.clone());
            }
            let (side, rgba) = render_qr_rgba(payload)?;
            let img = loaded.cache.rgba(side, side, rgba);
            loaded.handles.borrow_mut().insert(key, img.clone());
            Some(img)
        });
    }
    let trimmed = src.trim();
    if trimmed.is_empty() {
        return None;
    }
    let fixture = resolve_local_path(trimmed, cwd)
        .and_then(|path| FIXTURE_FILES.with(|files| files.borrow().get(&path).cloned()));
    if let Some(fixture) = fixture {
        return resolve_image_at(&fixture, None, size);
    }
    let tile = size.and_then(|size| TILE_SIDES.into_iter().find(|side| size <= *side));
    let variant = tile.map(|side| side as u32);
    LOADED.with(|loaded| {
        let cache = &loaded.cache;
        let once = |key: String, load: &dyn Fn() -> Option<Image>| {
            if let Some(entry) = loaded.handles.borrow().get(&key) {
                return Some(entry.clone());
            }
            let img = load()?;
            loaded.handles.borrow_mut().insert(key, img.clone());
            Some(img)
        };
        if let Some(bytes) = PROJECT_ICONS
            .iter()
            .find_map(|(k, v)| (*k == trimmed).then_some(*v))
        {
            return once(format!("builtin:{trimmed}"), &|| Some(cache.load(bytes)));
        }
        if trimmed.starts_with("data:") {
            let key = format!("data:{variant:?}:{}", sha256_hex(trimmed.as_bytes()));
            return once(key, &|| decode_data_url(cache, trimmed, tile));
        }
        let load = |path: &Path| match tile {
            Some(side) => cache.file_resized(path, [side; 2], 2.0, SurfaceFit::Fill),
            None => cache.file(path, FULL_SIDE, 2.0),
        };
        once(
            format!("file:{variant:?}:{}\0{trimmed}", cwd.unwrap_or_default()),
            &|| {
                resolve_in_folder(trimmed, cwd)
                    .filter(|path| {
                        std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0)
                    })
                    .map(|path| {
                        let revision = trimmed.split_once('?').map_or("", |(_, query)| query);
                        let before = loaded
                            .file_revisions
                            .borrow_mut()
                            .insert((path.clone(), variant), revision.to_owned());
                        if before.is_some_and(|before| before != revision) {
                            cache.evict(load(&path).id());
                        }
                        load(&path)
                    })
            },
        )
    })
}

pub fn resolve_in_folder(src: &str, folder: Option<&str>) -> Option<PathBuf> {
    let root = std::fs::canonicalize(folder.filter(|f| !f.is_empty())?).ok()?;
    let path = std::fs::canonicalize(resolve_local_path(src, folder)?).ok()?;
    path.starts_with(&root).then_some(path)
}

pub fn resolve_local_path(src: &str, cwd: Option<&str>) -> Option<PathBuf> {
    let trimmed = src.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let raw = if let Some(rest) = trimmed.strip_prefix("file://") {
        let rest = rest.strip_prefix("localhost").unwrap_or(rest);
        percent_decode(rest)
    } else if trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("mailto:")
        || trimmed.starts_with("data:")
        || trimmed.starts_with("qr:")
        || trimmed.starts_with('#')
    {
        return None;
    } else {
        percent_decode(trimmed)
    };
    let clean = raw.split(['?', '#']).next().unwrap_or(&raw);
    let path = Path::new(clean);
    if path.is_absolute() {
        return Some(path.to_path_buf());
    }
    let base = cwd.filter(|c| !c.is_empty())?;
    Some(Path::new(base).join(path))
}

fn decode_data_url(cache: &ImageCache, url: &str, tile: Option<f32>) -> Option<Image> {
    let rest = url.strip_prefix("data:")?;
    let (meta, payload) = rest.split_once(',')?;
    let mime = meta.split(';').next().unwrap_or("").trim();
    if !mime.starts_with("image/") {
        return None;
    }
    let is_base64 = meta.split(';').any(|p| p.eq_ignore_ascii_case("base64"));
    let bytes = if is_base64 {
        STANDARD.decode(payload.trim()).ok()?
    } else {
        percent_decode(payload).into_bytes()
    };
    if bytes.is_empty() {
        return None;
    }
    Some(match tile {
        Some(side) if mime != "image/svg+xml" => {
            cache.load_resized(bytes, [side; 2], 2.0, SurfaceFit::Fill)
        }
        _ => cache.load_mime(bytes, mime, tile.unwrap_or(FULL_SIDE), 2.0),
    })
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((h << 4) | l);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn render_qr_rgba(payload: &str) -> Option<(u32, Vec<u8>)> {
    if payload.is_empty() || payload.len() > MAX_QR_PAYLOAD_BYTES {
        return None;
    }
    let qr = QrCode::encode_text(payload, QrCodeEcc::Medium).ok()?;
    let qr_size = usize::try_from(qr.size()).ok()?;
    let total_modules = qr_size + QR_QUIET_ZONE_MODULES * 2;
    let raw_scale = QR_TARGET_MIN_PX.div_ceil(total_modules).max(2);
    let module_px = raw_scale + (raw_scale & 1);
    let side = total_modules.checked_mul(module_px)?;
    let side_u32 = u32::try_from(side).ok()?;

    let mut rgba = vec![255u8; side.checked_mul(side)?.checked_mul(4)?];
    for my in 0..qr_size {
        let py_base = (my + QR_QUIET_ZONE_MODULES) * module_px;
        for mx in 0..qr_size {
            if !qr.get_module(mx as i32, my as i32) {
                continue;
            }
            let px_base = (mx + QR_QUIET_ZONE_MODULES) * module_px;
            for dy in 0..module_px {
                let row_offset = ((py_base + dy) * side + px_base) * 4;
                for dx in 0..module_px {
                    let i = row_offset + dx * 4;
                    rgba[i] = 0;
                    rgba[i + 1] = 0;
                    rgba[i + 2] = 0;
                }
            }
        }
    }
    Some((side_u32, rgba))
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in &digest {
        use std::fmt::Write;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn decode_png(png: &[u8]) -> Pixels {
    let mut reader = png::Decoder::new(std::io::Cursor::new(png))
        .read_info()
        .expect("fixture image");
    let mut rgba = vec![0; reader.output_buffer_size().expect("fixture image size")];
    let info = reader.next_frame(&mut rgba).expect("fixture image frame");
    assert_eq!(
        (info.color_type, info.bit_depth),
        (png::ColorType::Rgba, png::BitDepth::Eight),
        "fixture images are 8-bit RGBA"
    );
    rgba.truncate(info.buffer_size());
    Pixels::from_rgba(info.width, info.height, rgba)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn images_load_once_they_are_there_and_only_from_inside_the_folder_the_view_names() {
        let base = crate::scratch_path("images");
        let (thread, outside) = (base.join("thread"), base.join("outside"));
        std::fs::create_dir_all(&thread).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let png = PROJECT_ICONS[0].1;
        std::fs::write(thread.join("in.png"), png).unwrap();
        std::fs::write(outside.join("out.png"), png).unwrap();
        let absolute = |path: PathBuf| {
            std::fs::canonicalize(path)
                .unwrap()
                .to_string_lossy()
                .into_owned()
        };
        let folder = absolute(thread.clone());
        let shown = |src: &str, folder: Option<&str>| resolve_image(src, folder).is_some();

        let inside = absolute(thread.join("in.png"));
        let escaped = absolute(outside.join("out.png"));
        #[cfg(unix)]
        std::os::unix::fs::symlink(&escaped, thread.join("link.png")).unwrap();
        assert!(!shown("late.png", Some(&folder)));
        std::fs::write(thread.join("late.png"), png).unwrap();
        let results = [
            shown("late.png", Some(&folder)),
            shown("in.png", Some(&folder)),
            shown(&inside, Some(&folder)),
            shown(&escaped, Some(&folder)),
            shown("../outside/out.png", Some(&folder)),
            shown("link.png", Some(&folder)),
            shown(&inside, None),
        ];
        std::fs::remove_dir_all(&base).unwrap();
        assert_eq!(results, [true, true, true, false, false, false, false]);
    }

    #[test]
    fn a_tile_holds_the_pixels_it_draws_and_an_edited_file_replaces_every_size() {
        let folder = crate::scratch_path("tile-pixels");
        std::fs::create_dir_all(&folder).unwrap();
        let picture = |width: u32, height: u32| {
            let mut bytes = Vec::new();
            let mut encoder = png::Encoder::new(&mut bytes, width, height);
            encoder.set_color(png::ColorType::Rgba);
            let mut writer = encoder.write_header().unwrap();
            let pixels = vec![255; (width * height * 4) as usize];
            writer.write_image_data(&pixels).unwrap();
            writer.finish().unwrap();
            bytes
        };
        let sizes = |src: &str| {
            [Some(16.), Some(64.), Some(180.), Some(600.), None].map(|size| {
                let image = resolve_image_at(src, folder.to_str(), size).unwrap();
                image.wait().unwrap()
            })
        };

        let screenshot = picture(1000, 1500);
        std::fs::write(folder.join("shot.png"), &screenshot).unwrap();
        let drawn = [
            [192, 288],
            [192, 288],
            [384, 576],
            [1000, 1500],
            [1000, 1500],
        ];
        assert_eq!(sizes("shot.png?1"), drawn);
        let inline = format!("data:image/png;base64,{}", STANDARD.encode(&screenshot));
        assert_eq!(sizes(&inline), drawn);

        std::fs::write(folder.join("shot.png"), picture(1500, 1000)).unwrap();
        let edited = sizes("shot.png?2");
        std::fs::remove_dir_all(&folder).unwrap();
        assert_eq!(edited, drawn.map(|[width, height]| [height, width]));
    }

    #[test]
    fn common_image_formats_draw_with_what_the_app_is_built_with() {
        for (format, bytes) in [
            (
                "jpeg",
                "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z",
            ),
            (
                "gif",
                "R0lGODlhAgACAPcfMQAAACQAAEgAAGwAAJAAALQAANgAAPwAAAAkACQkAEgkAGwkAJAkALQkANgkAPwkAABIACRIAEhIAGxIAJBIALRIANhIAPxIAABsACRsAEhsAGxsAJBsALRsANhsAPxsAACQACSQAEiQAGyQAJCQALSQANiQAPyQAAC0ACS0AEi0AGy0AJC0ALS0ANi0APy0AADYACTYAEjYAGzYAJDYALTYANjYAPzYAAD8ACT8AEj8AGz8AJD8ALT8ANj8APz8AAAAVSQAVUgAVWwAVZAAVbQAVdgAVfwAVQAkVSQkVUgkVWwkVZAkVbQkVdgkVfwkVQBIVSRIVUhIVWxIVZBIVbRIVdhIVfxIVQBsVSRsVUhsVWxsVZBsVbRsVdhsVfxsVQCQVSSQVUiQVWyQVZCQVbSQVdiQVfyQVQC0VSS0VUi0VWy0VZC0VbS0Vdi0Vfy0VQDYVSTYVUjYVWzYVZDYVbTYVdjYVfzYVQD8VST8VUj8VWz8VZD8VbT8Vdj8Vfz8VQAAqiQAqkgAqmwAqpAAqrQAqtgAqvwAqgAkqiQkqkgkqmwkqpAkqrQkqtgkqvwkqgBIqiRIqkhIqmxIqpBIqrRIqthIqvxIqgBsqiRsqkhsqmxsqpBsqrRsqthsqvxsqgCQqiSQqkiQqmyQqpCQqrSQqtiQqvyQqgC0qiS0qki0qmy0qpC0qrS0qti0qvy0qgDYqiTYqkjYqmzYqpDYqrTYqtjYqvzYqgD8qiT8qkj8qmz8qpD8qrT8qtj8qvz8qgAA/yQA/0gA/2wA/5AA/7QA/9gA//wA/wAk/yQk/0gk/2wk/5Ak/7Qk/9gk//wk/wBI/yRI/0hI/2xI/5BI/7RI/9hI//xI/wBs/yRs/0hs/2xs/5Bs/7Rs/9hs//xs/wCQ/ySQ/0iQ/2yQ/5CQ/7SQ/9iQ//yQ/wC0/yS0/0i0/2y0/5C0/7S0/9i0//y0/wDY/yTY/0jY/2zY/5DY/7TY/9jY//zY/wD8/yT8/0j8/2z8/5D8/7T8/9j8//z8/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQEBAAfACwAAAAAAgACAAAIBgAPCDwQEAA7",
            ),
            (
                "webp",
                "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8Oj3/yC5YXXI1/8gP+QH/ID/+PIAAAA=",
            ),
            (
                "bmp",
                "Qk1GAAAAAAAAADYAAAAoAAAAAgAAAAIAAAABABgAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAD8AAD8AAAAAPwAAPwAAA==",
            ),
        ] {
            let image = resolve_image(&format!("data:image/{format};base64,{bytes}"), None);
            assert_eq!(image.unwrap().wait().unwrap(), [2, 2], "{format}");
        }
    }

    #[test]
    fn qr_images_render_literal_utf8_with_quiet_zone_bounds_and_digest_cache() {
        assert!(resolve_image("qr:", None).is_none());
        assert!(resolve_image("qr:bad\0payload", None).is_none());
        assert!(resolve_local_path("qr:https://example.ts.net/route", Some("/tmp")).is_none());

        let over_limit = format!("qr:{}", "a".repeat(MAX_QR_PAYLOAD_BYTES + 1));
        assert!(resolve_image(&over_limit, None).is_none());

        let at_limit = format!("qr:{}", "a".repeat(MAX_QR_PAYLOAD_BYTES));
        let max_img = resolve_image(&at_limit, None).expect("max payload should resolve");
        let [mw, mh] = max_img.wait().expect("max payload should decode");
        assert_eq!(mw, mh);
        assert!(mw >= QR_TARGET_MIN_PX as u32);

        let payload = "https://mac.tail12345.ts.net/route?token=secret%20value#café ";
        let src = format!("qr:{payload}");
        let img = resolve_image(&src, Some("/a")).expect("valid qr payload");
        let cached = resolve_image(&src, Some("/b")).expect("cached qr payload");
        assert_eq!(img.id(), cached.id());

        let expected_key = format!("qr:{}", sha256_hex(payload.as_bytes()));
        LOADED.with(|loaded| {
            let handles = loaded.handles.borrow();
            assert!(handles.get(&expected_key).is_some());
            assert!(handles.map.keys().all(|k| !k.contains("secret")));
        });

        let decoded_variant = resolve_image(
            "qr:https://mac.tail12345.ts.net/route?token=secret value#café ",
            None,
        )
        .expect("decoded variant");
        let trimmed_variant = resolve_image(
            "qr:https://mac.tail12345.ts.net/route?token=secret%20value#café",
            None,
        )
        .expect("trimmed variant");
        assert_ne!(img.id(), decoded_variant.id());
        assert_ne!(img.id(), trimmed_variant.id());

        let [w, h] = img.wait().expect("qr image decodes");
        assert_eq!(w, h);
        assert!(w >= QR_TARGET_MIN_PX as u32);
        assert!(w.is_multiple_of(2));

        let qr = QrCode::encode_text(payload, QrCodeEcc::Medium).unwrap();
        let qr_size = qr.size() as usize;
        let total_modules = qr_size + QR_QUIET_ZONE_MODULES * 2;
        let side = w as usize;
        assert!(side.is_multiple_of(total_modules));
        let module_px = side / total_modules;
        assert!(module_px >= 2 && module_px.is_multiple_of(2));

        img.with_mip(0, |mw, mh, px| {
            assert_eq!((mw as usize, mh as usize), (side, side));
            let pixel = |x: usize, y: usize| {
                let i = (y * side + x) * 4;
                [px[i], px[i + 1], px[i + 2], px[i + 3]]
            };
            let white = [255, 255, 255, 255];
            let black = [0, 0, 0, 255];

            let quiet_px = QR_QUIET_ZONE_MODULES * module_px;
            for y in 0..side {
                for x in 0..side {
                    if x < quiet_px || x >= side - quiet_px || y < quiet_px || y >= side - quiet_px
                    {
                        assert_eq!(pixel(x, y), white, "quiet zone must be pure white");
                    }
                }
            }
            for my in 0..qr_size {
                for mx in 0..qr_size {
                    let expected = if qr.get_module(mx as i32, my as i32) {
                        black
                    } else {
                        white
                    };
                    let x0 = (mx + QR_QUIET_ZONE_MODULES) * module_px;
                    let y0 = (my + QR_QUIET_ZONE_MODULES) * module_px;
                    assert_eq!(pixel(x0, y0), expected);
                    assert_eq!(pixel(x0 + module_px - 1, y0 + module_px - 1), expected);
                }
            }
        })
        .expect("mip 0 available");

        img.with_mip(1, |mw, mh, px| {
            assert_eq!((mw as usize, mh as usize), (side / 2, side / 2));
            assert!(mw >= 188);
            for &rgba in px.as_chunks::<4>().0 {
                assert!(
                    rgba == [0, 0, 0, 255] || rgba == [255, 255, 255, 255],
                    "1x mip must stay pure black/white without gray module seams: {rgba:?}"
                );
            }
        })
        .expect("mip 1 available");
    }
}
