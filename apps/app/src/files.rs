use crate::window::Window;
use base64::{Engine, engine::general_purpose::STANDARD};
use rune::{DragOperations, DropFeedback, El, FileDialogOptions, time::SystemTime};
use rune_psychoscript::{Data, Host, HostNode, JsResult, Val, spawn_blocking};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

#[cfg(target_arch = "wasm32")]
pub fn open_folder() -> HostNode {
    crate::web::hidden("openFolder")
}

#[cfg(not(target_arch = "wasm32"))]
pub fn open_folder() -> HostNode {
    HostNode::new("openFolder", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let path = Path::new(args.string("folder").ok_or("Missing folder")?);
        if !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) {
            return Err("Expected an absolute folder path".into());
        }
        let folder = path.join("");
        Ok(child.disabled(false).focusable(true).on_press(
            move |_: &mut Window, tx: &mut rune::Tx| {
                let _ = tx.open_path(&folder);
            },
        ))
    })
    .props(|p| p == "folder")
}

const IMAGES: [&str; 15] = [
    "apng", "avif", "bmp", "gif", "heic", "heif", "ico", "jfif", "jpeg", "jpg", "png", "svg",
    "tif", "tiff", "webp",
];
const RECORDED: [&str; 24] = [
    "aac",
    "aiff",
    "avi",
    "flac",
    "m2t",
    "m2ts",
    "m4a",
    "m4b",
    "m4r",
    "m4v",
    "mkv",
    "mov",
    "mp3",
    "mp4",
    "oga",
    "ogg",
    "ogv",
    "opus",
    "pdf",
    "wav",
    "wave",
    "weba",
    "webm",
    "webm-audio",
];

/// Whether `path` is named as a video, a recording or a PDF.
pub fn is_media(path: &Path) -> bool {
    named_as(path, &RECORDED)
}

fn named_as(path: &Path, extensions: &[&str]) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extensions.contains(&extension.to_ascii_lowercase().as_str()))
}

#[cfg(target_arch = "wasm32")]
pub fn open_media() -> HostNode {
    crate::web::hidden("openMedia")
}

#[cfg(not(target_arch = "wasm32"))]
pub fn open_media() -> HostNode {
    HostNode::new("openMedia", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let path = PathBuf::from(args.string("path").ok_or("Missing path")?);
        let shown = is_media(&path) || named_as(&path, &IMAGES);
        if !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) || !shown {
            return Err("Expected the absolute path of an image, a recording or a PDF".into());
        }
        Ok(child.disabled(false).focusable(true).on_press(
            move |_: &mut Window, tx: &mut rune::Tx| {
                let _ = tx.open_path(&path);
            },
        ))
    })
    .props(|p| p == "path")
}

pub fn open_url() -> HostNode {
    HostNode::new("openUrl", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let url = args
            .string("url")
            .filter(|u| !u.is_empty())
            .ok_or("Missing url")?
            .to_owned();
        if !(url.starts_with("http://")
            || url.starts_with("https://")
            || url.starts_with("mailto:"))
        {
            return Err("Expected an http, https, or mailto URL".into());
        }
        let auto_open =
            args.flag("autoOpen") && (url.starts_with("http://") || url.starts_with("https://"));
        let press_url = url.clone();
        let follow = args.press_later("onFollow");
        let node = child.disabled(false).focusable(true).on_press(
            move |window: &mut Window, tx: &mut rune::Tx| {
                crate::markdown::follow_link(window, &press_url, follow.as_ref(), tx);
            },
        );
        if let Some(key) = args.string("key").filter(|k| !k.is_empty()) {
            let mut wrapper = rune::row().key(key).child(node);
            if auto_open {
                wrapper = wrapper.on_mount(move |_: &mut Window, tx: &mut rune::Tx| {
                    let _ = tx.open_url(&url);
                });
            }
            Ok(wrapper)
        } else if auto_open {
            Ok(node.on_mount(move |_: &mut Window, tx: &mut rune::Tx| {
                let _ = tx.open_url(&url);
            }))
        } else {
            Ok(node)
        }
    })
    .props(|p| matches!(p, "key" | "url" | "autoOpen" | "onFollow"))
}

/// Rune reports a dialog the desktop failed to open as one the person cancelled. Nobody cancels
/// one this soon after asking for it.
const CANCEL_MIN: Duration = Duration::from_millis(250);

const NOT_OPENED: &str = if cfg!(target_os = "linux") {
    "The desktop’s file dialog didn’t open. Restart xdg-desktop-portal, then try again."
} else {
    "The system’s file dialog didn’t open. Try again."
};

fn never_opened(asked: SystemTime, tx: &rune::Tx) -> bool {
    tx.wall_time()
        .duration_since(asked)
        .is_ok_and(|open| open < CANCEL_MIN)
}

pub fn pick_file() -> HostNode {
    HostNode::new("pickFile", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let Some(on_pick) = args.press_later("onPick") else {
            return Ok(child);
        };
        let title = args
            .string("title")
            .filter(|s| !s.is_empty())
            .unwrap_or("Choose file")
            .to_owned();
        let directory = args
            .string("directory")
            .filter(|s| !s.is_empty() && !s.contains('\0'))
            .map(PathBuf::from)
            .filter(|p| p.is_absolute());
        let filter_name = args
            .string("filterName")
            .filter(|s| !s.is_empty())
            .unwrap_or("Files")
            .to_owned();
        let filters = args
            .string("extensions")
            .map(|raw| {
                raw.split(',')
                    .map(|ext| ext.trim().trim_start_matches('.').to_owned())
                    .filter(|ext| !ext.is_empty())
                    .collect::<Vec<_>>()
            })
            .filter(|exts| !exts.is_empty())
            .map(|exts| vec![(filter_name, exts)])
            .unwrap_or_default();
        Ok(child.disabled(false).focusable(true).on_press(
            move |_: &mut Window, tx: &mut rune::Tx| {
                let on_pick = on_pick.clone();
                let asked = tx.wall_time();
                tx.open_file(
                    FileDialogOptions {
                        title: title.clone(),
                        directory: directory.clone(),
                        filters: filters.clone(),
                        add_to_recent: false,
                        ..Default::default()
                    },
                    move |window: &mut Window, answer, tx| {
                        let (name, value) = match answer {
                            Ok(None) if never_opened(asked, tx) => ("error", NOT_OPENED.into()),
                            Ok(None) => return,
                            Ok(Some(path)) => match path.to_str() {
                                Some(file) if path.is_absolute() => ("file", file.to_owned()),
                                _ => ("error", "Choose a local file with a valid path.".into()),
                            },
                            Err(_) => ("error", "Could not open the file picker.".into()),
                        };
                        on_pick.run(window, tx, vec![(name, Data::String(value))]);
                    },
                );
            },
        ))
    })
    .props(|p| {
        matches!(
            p,
            "onPick" | "title" | "directory" | "extensions" | "filterName"
        )
    })
}

pub fn pick_folder() -> HostNode {
    HostNode::new("pickFolder", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let Some(on_pick) = args.press_later("onPick") else {
            return Ok(child);
        };
        Ok(child.disabled(false).focusable(true).on_press(
            move |_: &mut Window, tx: &mut rune::Tx| {
                let on_pick = on_pick.clone();
                let asked = tx.wall_time();
                tx.open_folder(
                    FileDialogOptions {
                        title: "Choose folder".into(),
                        add_to_recent: false,
                        ..Default::default()
                    },
                    move |window: &mut Window, answer, tx| {
                        let (name, value) = match answer {
                            Ok(None) if never_opened(asked, tx) => ("error", NOT_OPENED.into()),
                            Ok(None) => return,
                            Ok(Some(path)) => match path.to_str() {
                                Some(folder) if path.is_absolute() => ("folder", folder.to_owned()),
                                _ => ("error", "Choose a local folder with a valid path.".into()),
                            },
                            Err(_) => ("error", "Could not open the folder picker.".into()),
                        };
                        on_pick.run(window, tx, vec![(name, Data::String(value))]);
                    },
                );
            },
        ))
    })
    .props(|p| p == "onPick")
}

#[derive(Clone)]
enum PickedItem {
    Path(PathBuf),
    Image { name: String, png: Vec<u8> },
}

impl PickedItem {
    fn name(&self) -> String {
        match self {
            Self::Path(path) => path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            Self::Image { name, .. } => name.clone(),
        }
    }
}

/// What a view may read, each until it lets go of it, and the bytes of the one it last read.
#[derive(Default)]
struct Held {
    items: BTreeMap<u64, PickedItem>,
    picked: u64,
    bytes: Vec<u8>,
    reading: u64,
}

#[derive(Clone, Default)]
pub struct Picker(Arc<Mutex<Held>>);

type Picked = (&'static str, Data);

pub fn clipboard_has_attachment(content: &rune::ClipboardContent) -> bool {
    !content.files().is_empty() || clipboard_image_attachment(content).is_some()
}

fn clipboard_image_attachment(content: &rune::ClipboardContent) -> Option<&rune::ClipboardImage> {
    let image = content.image()?;
    let trimmed = content.text().trim();
    if trimmed.is_empty() || content.url().is_some_and(|url| url == trimmed) {
        Some(image)
    } else {
        None
    }
}

impl Picker {
    fn hold(&self, items: impl IntoIterator<Item = PickedItem>) -> Picked {
        let mut held = self.0.lock().unwrap();
        let files = items.into_iter().map(|item| {
            held.picked += 1;
            let id = held.picked;
            let pasted = matches!(item, PickedItem::Image { .. });
            let file = serde_json::json!({"pick": id, "name": item.name(), "pasted": pasted});
            held.items.insert(id, item);
            Data::from_json(&file)
        });
        ("files", Data::List(files.collect()))
    }

    /// Holds a picture for a view to read, and names it for that view.
    pub fn hold_picture(&self, name: String, png: Vec<u8>) -> Data {
        Self::only(self.hold([PickedItem::Image { name, png }]))
    }

    /// Holds the file at `path` the same way.
    pub fn hold_file(&self, path: PathBuf) -> Data {
        Self::only(self.hold([PickedItem::Path(path)]))
    }

    fn only((_, files): Picked) -> Data {
        match files {
            Data::List(mut files) => files.pop().unwrap_or_default(),
            _ => Data::Nil,
        }
    }

    pub fn stage_paths(&self, paths: Vec<PathBuf>) -> Picked {
        if paths.len() <= 100 {
            self.hold(paths.into_iter().map(PickedItem::Path))
        } else {
            (
                "error",
                Data::String("Choose up to 100 files at a time.".into()),
            )
        }
    }

    pub fn stage_clipboard(&self, content: &rune::ClipboardContent) -> Option<Picked> {
        if !content.files().is_empty() {
            return Some(self.stage_paths(content.files().to_vec()));
        }
        let image = clipboard_image_attachment(content)?;
        Some(self.hold([PickedItem::Image {
            name: "pasted-image.png".into(),
            png: image.png().to_vec(),
        }]))
    }

    pub fn node(self) -> HostNode {
        HostNode::new("pickFiles", move |args| {
            let [child]: [El; 1] = std::mem::take(&mut args.children)
                .try_into()
                .map_err(|_| "Expected one child")?;
            let Some(on_pick) = args.press_later("onPick") else {
                return Ok(child);
            };
            let on_open = args.press_later("onOpen");
            let picker = self.clone();
            Ok(child.disabled(false).focusable(true).on_press(
                move |window: &mut Window, tx: &mut rune::Tx| {
                    let on_pick = on_pick.clone();
                    let picker = picker.clone();
                    let asked = tx.wall_time();
                    tx.open_files(
                        FileDialogOptions {
                            title: "Attach files".into(),
                            add_to_recent: false,
                            ..Default::default()
                        },
                        move |window: &mut Window, answer, tx| {
                            let field = match answer {
                                Ok(None) if never_opened(asked, tx) => {
                                    ("error", Data::String(NOT_OPENED.into()))
                                }
                                Ok(None) => return,
                                Ok(Some(paths)) => picker.stage_paths(paths),
                                Err(_) => (
                                    "error",
                                    Data::String("Could not open the file picker.".into()),
                                ),
                            };
                            on_pick.run(window, tx, vec![field]);
                        },
                    );
                    if let Some(on_open) = &on_open {
                        on_open.run(window, tx, vec![]);
                    }
                },
            ))
        })
        .props(|p| matches!(p, "onPick" | "onOpen"))
    }

    pub fn drop_node(self) -> HostNode {
        HostNode::new("dropFiles", move |args| {
            let [child]: [El; 1] = std::mem::take(&mut args.children)
                .try_into()
                .map_err(|_| "Expected one child")?;
            let Some(on_drop) = args.press_later("onDrop") else {
                return Ok(child);
            };
            let on_hover = args.press_later("onHover");
            let picker = self.clone();
            let mut node = child
                .on_drop_files(
                    move |window: &mut Window, paths: &[PathBuf], tx: &mut rune::Tx| {
                        if paths.is_empty() {
                            return;
                        }
                        let field = picker.stage_paths(paths.to_vec());
                        on_drop.run(window, tx, vec![field]);
                    },
                )
                .drop_feedback(|_: &Window, _| {
                    DropFeedback::copy().accepts(DragOperations::COPY | DragOperations::MOVE)
                });
            if let Some(on_hover) = on_hover {
                node = node.on_drop_hover(
                    move |window: &mut Window, over: bool, tx: &mut rune::Tx| {
                        on_hover.run(window, tx, vec![("active", Data::Bool(over))]);
                    },
                );
            }
            Ok(node)
        })
        .props(|p| matches!(p, "onDrop" | "onHover"))
    }

    pub fn register(&self, host: &mut Host<'_>) -> JsResult<()> {
        let picker = self.clone();
        let read = host.async_function("readPicked", move |_, args, done| {
            let pick = args.first().and_then(|v| v.as_f64()).unwrap_or_default() as u64;
            let picker = picker.clone();
            let (item, reading) = {
                let mut held = picker.0.lock().unwrap();
                held.bytes = vec![];
                held.reading += 1;
                (held.items.get(&pick).cloned(), held.reading)
            };
            spawn_blocking(move || {
                let result = item
                    .ok_or("Choose the file again.".to_string())
                    .and_then(|item| match item {
                        PickedItem::Path(path) => read_file(&path),
                        PickedItem::Image { name, png } => {
                            encode_attachment(&name, "image/png", png)
                        }
                    });
                match result {
                    Ok((info, bytes)) => {
                        let mut held = picker.0.lock().unwrap();
                        if reading == held.reading {
                            held.bytes = bytes;
                            drop(held);
                            done.complete(info);
                        } else {
                            done.reject("Choose the file again.");
                        }
                    }
                    Err(error) => done.reject(error),
                }
            });
            Ok(())
        })?;
        host.register_module("@unblock/readPicked", read);
        let picker = self.clone();
        let chunk = host.ctx().new_local_fn("pickedChunk", move |ctx, args| {
            let held = picker.0.lock().unwrap();
            let start = args.get(0).as_f64().unwrap_or_default() as usize;
            let len = (args.get(1).as_f64().unwrap_or_default() as usize).min(256 * 1024);
            let Some(bytes) = held.bytes.get(start..) else {
                return Ok(Val::UNDEFINED);
            };
            Ok(Data::String(STANDARD.encode(&bytes[..bytes.len().min(len)])).to_val(ctx))
        });
        host.register_module("@unblock/pickedChunk", chunk);
        let picker = self.clone();
        let release = host.ctx().new_local_fn("releasePicked", move |_, args| {
            let pick = args.get(0).as_f64().unwrap_or_default() as u64;
            let mut held = picker.0.lock().unwrap();
            held.items.remove(&pick);
            if held.items.is_empty() {
                held.bytes = vec![];
            }
            Ok(Val::UNDEFINED)
        });
        host.register_module("@unblock/releasePicked", release);
        Ok(())
    }
}

fn encode_attachment(name: &str, mime: &str, bytes: Vec<u8>) -> Result<(Data, Vec<u8>), String> {
    let (kind, limit) = if mime.starts_with("image/") {
        ("image", 10)
    } else {
        ("file", 50)
    };
    let max = limit * 1024 * 1024;
    if bytes.is_empty() || bytes.len() as u64 > max {
        return Err(format!("Choose a nonempty {kind} up to {limit} MiB."));
    }
    use std::fmt::Write;
    let mut digest = String::with_capacity(64);
    for byte in Sha256::digest(&bytes) {
        write!(digest, "{byte:02x}").unwrap();
    }
    Ok((
        Data::from_json(
            &serde_json::json!({"name":name,"mimeType":mime,"size":bytes.len(),"sha256":digest}),
        ),
        bytes,
    ))
}

fn read_file(path: &Path) -> Result<(Data, Vec<u8>), String> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("Choose a file with a valid name.")?;
    let mime = match path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "md" => "text/markdown",
        "txt" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        _ => "application/octet-stream",
    };
    let (kind, limit) = if mime.starts_with("image/") {
        ("image", 10)
    } else {
        ("file", 50)
    };
    let max = limit * 1024 * 1024;
    let failed = |_| format!("Could not read {name}. Choose a readable file.");
    let not_regular = || format!("Choose a regular file instead of {name}.");
    let invalid = || format!("Choose a nonempty {kind} up to {limit} MiB.");
    let metadata = std::fs::metadata(path).map_err(failed)?;
    if !metadata.is_file() {
        return Err(not_regular());
    }
    if !(1..=max).contains(&metadata.len()) {
        return Err(invalid());
    }
    let file = File::open(path).map_err(failed)?;
    let opened = file.metadata().map_err(failed)?;
    if !opened.is_file() {
        return Err(not_regular());
    }
    if !(1..=max).contains(&opened.len()) {
        return Err(invalid());
    }
    let mut bytes = Vec::with_capacity(opened.len() as usize);
    file.take(max + 1).read_to_end(&mut bytes).map_err(failed)?;
    encode_attachment(name, mime, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn everything_the_views_show_as_media_opens_in_its_own_app() {
        let kinds = include_str!("../views/file-kinds.js");
        for kind in ["image", "video", "audio", "pdf"] {
            let names = kinds.split(&format!("  {kind}: \"")).nth(1).unwrap();
            for name in names.split('"').next().unwrap().split(' ') {
                let path = PathBuf::from(format!("/shown.{name}"));
                let opens = if kind == "image" {
                    named_as(&path, &IMAGES)
                } else {
                    is_media(&path)
                };
                assert!(opens, "{name}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn read_file_follows_regular_symlinks_and_rejects_unsafe_targets() {
        use std::os::unix::fs::symlink;
        let dir = crate::scratch_path("files");
        std::fs::create_dir(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        let target = dir.join("real.txt");
        std::fs::write(&target, b"hello symlink").unwrap();
        let good_link = dir.join("linked.txt");
        symlink(&target, &good_link).unwrap();

        let (info, bytes) = read_file(&good_link).expect("symlink to regular file should succeed");
        assert_eq!(bytes, b"hello symlink");
        assert_eq!(info.get("name").as_str(), Some("linked.txt"));
        assert_eq!(info.get("mimeType").as_str(), Some("text/plain"));

        let subdir = dir.join("subdir");
        std::fs::create_dir(&subdir).unwrap();
        let dir_link = dir.join("dir-link");
        symlink(&subdir, &dir_link).unwrap();
        let err = read_file(&dir_link).unwrap_err();
        assert!(err.contains("Choose a regular file"), "got: {err}");

        let dangling = dir.join("dangling.txt");
        symlink(dir.join("missing.txt"), &dangling).unwrap();
        let err = read_file(&dangling).unwrap_err();
        assert!(err.contains("Could not read"), "got: {err}");

        let loop_a = dir.join("loop-a.txt");
        let loop_b = dir.join("loop-b.txt");
        symlink(&loop_b, &loop_a).unwrap();
        symlink(&loop_a, &loop_b).unwrap();
        let err = read_file(&loop_a).unwrap_err();
        assert!(err.contains("Could not read"), "got: {err}");

        let empty = dir.join("empty.txt");
        std::fs::write(&empty, b"").unwrap();
        let empty_link = dir.join("empty-link.txt");
        symlink(&empty, &empty_link).unwrap();
        let err = read_file(&empty_link).unwrap_err();
        assert!(err.contains("nonempty"), "got: {err}");

        let fifo = dir.join("pipe.txt");
        let mkfifo = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("mkfifo available on unix");
        assert!(mkfifo.success());
        let fifo_link = dir.join("pipe-link.txt");
        symlink(&fifo, &fifo_link).unwrap();
        for p in [&fifo, &fifo_link] {
            let err = read_file(p).unwrap_err();
            assert!(err.contains("Choose a regular file"), "got: {err}");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stage_clipboard_prefers_files_over_image_and_text_and_validates_limits() {
        let picker = Picker::default();
        let image = rune::ClipboardImage::from_rgba(1, 1, &[255, 0, 0, 255]).unwrap();

        let with_files = rune::ClipboardContent::new("ignored.txt")
            .with_files([PathBuf::from("/tmp/a.txt"), PathBuf::from("/tmp/b.txt")])
            .with_image(image.clone());
        assert!(clipboard_has_attachment(&with_files));
        let count = |content| match picker.stage_clipboard(content) {
            Some(("files", Data::List(files))) => files.len(),
            other => panic!("{other:?}"),
        };
        assert_eq!(count(&with_files), 2);

        let too_many =
            rune::ClipboardContent::new("").with_files(vec![PathBuf::from("/tmp/x"); 101]);
        assert!(clipboard_has_attachment(&too_many));
        assert_eq!(
            picker.stage_clipboard(&too_many),
            Some((
                "error",
                Data::String("Choose up to 100 files at a time.".into())
            ))
        );

        let screenshot = rune::ClipboardContent::new("").with_image(image.clone());
        assert!(clipboard_has_attachment(&screenshot));
        assert_eq!(count(&screenshot), 1);

        let url_image = rune::ClipboardContent::new("https://example.com/shot.png")
            .with_url("https://example.com/shot.png")
            .with_image(image.clone());
        assert!(clipboard_has_attachment(&url_image));
        assert_eq!(count(&url_image), 1);

        let spreadsheet = rune::ClipboardContent::new("a\tb\n1\t2")
            .with_html("<table><tr><td>a</td></tr></table>")
            .with_image(image.clone());
        assert!(!clipboard_has_attachment(&spreadsheet));
        assert_eq!(picker.stage_clipboard(&spreadsheet), None);

        let plain = rune::ClipboardContent::new("just text");
        assert!(!clipboard_has_attachment(&plain));
        assert_eq!(picker.stage_clipboard(&plain), None);

        let (info, bytes) =
            encode_attachment("pasted-image.png", "image/png", image.png().to_vec()).unwrap();
        assert_eq!(bytes, image.png());
        assert_eq!(info.get("name").as_str(), Some("pasted-image.png"));
        assert_eq!(info.get("mimeType").as_str(), Some("image/png"));
        assert_eq!(info.get("sha256").as_str().map(str::len), Some(64));

        let empty_err = encode_attachment("pasted-image.png", "image/png", vec![]).unwrap_err();
        assert!(empty_err.contains("nonempty image"), "got: {empty_err}");

        let huge_err = encode_attachment(
            "pasted-image.png",
            "image/png",
            vec![0u8; 10 * 1024 * 1024 + 1],
        )
        .unwrap_err();
        assert!(huge_err.contains("up to 10 MiB"), "got: {huge_err}");
    }
}
