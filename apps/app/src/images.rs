use base64::{Engine, engine::general_purpose::STANDARD};
use rune::{Image, ImageCache, Pixels};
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

struct Loaded {
    revision: Arc<AtomicU64>,
    waker: Arc<Mutex<Option<rune::Waker>>>,
    cache: ImageCache,
    handles: RefCell<HandleRing>,
}

thread_local! {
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
        }
    };
}

#[derive(Default)]
struct HandleRing {
    map: HashMap<String, Option<Image>>,
    order: VecDeque<String>,
}

impl HandleRing {
    fn get(&self, key: &str) -> Option<&Option<Image>> {
        self.map.get(key)
    }

    fn insert(&mut self, key: String, value: Option<Image>) {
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

pub fn resolve_image(src: &str, cwd: Option<&str>) -> Option<Image> {
    let trimmed = src.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    LOADED.with(|loaded| {
        let cache = &loaded.cache;
        let once = |key: String, load: &dyn Fn() -> Option<Image>| {
            if let Some(entry) = loaded.handles.borrow().get(&key) {
                return entry.clone();
            }
            let img = load();
            loaded.handles.borrow_mut().insert(key, img.clone());
            img
        };
        if let Some(bytes) = PROJECT_ICONS
            .iter()
            .find_map(|(k, v)| (*k == trimmed).then_some(*v))
        {
            return once(format!("builtin:{trimmed}"), &|| Some(cache.load(bytes)));
        }
        if trimmed.starts_with("data:") {
            let key = format!("data:{}", blake3_hex(trimmed.as_bytes()));
            return once(key, &|| decode_data_url(cache, trimmed));
        }
        once(
            format!("file:{}\0{trimmed}", cwd.unwrap_or_default()),
            &|| {
                resolve_in_folder(trimmed, cwd)
                    .filter(|path| {
                        std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0)
                    })
                    .map(|path| cache.file(&path, 744.0, 2.0))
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

fn decode_data_url(cache: &ImageCache, url: &str) -> Option<Image> {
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
    Some(cache.load_mime(bytes, mime, 744.0, 2.0))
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

fn blake3_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(16);
    for b in &digest[..8] {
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
    fn fixture_projects_name_icons_the_binary_carries() {
        let sidebar: serde_json::Value =
            serde_json::from_str(include_str!("../fixtures/threads.sidebar.json")).unwrap();
        let icons: Vec<&str> = sidebar["projects"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|project| project["faviconPath"].as_str())
            .collect();
        assert_eq!(icons.len(), 3);
        assert!(icons.iter().all(|src| get(src).is_some()), "{icons:?}");
    }

    #[test]
    fn images_load_only_from_inside_the_folder_the_view_names() {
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
        let results = [
            shown("in.png", Some(&folder)),
            shown(&inside, Some(&folder)),
            shown(&escaped, Some(&folder)),
            shown("../outside/out.png", Some(&folder)),
            shown("link.png", Some(&folder)),
            shown(&inside, None),
        ];
        std::fs::remove_dir_all(&base).unwrap();
        assert_eq!(results, [true, true, false, false, false, false]);
    }
}
