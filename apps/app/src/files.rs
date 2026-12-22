use crate::window::Window;
use base64::{Engine, engine::general_purpose::STANDARD};
use rune::{El, FileDialogOptions};
use rune_psychoscript::{Data, Host, HostNode, JsResult, Val, spawn_blocking};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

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

const OPENABLE: [&str; 21] = [
    "aac", "aiff", "avi", "flac", "m2t", "m2ts", "m4a", "m4v", "mkv", "mov", "mp3", "mp4", "oga",
    "ogg", "ogv", "opus", "pdf", "wav", "weba", "webm", "webm-audio",
];

pub fn open_media() -> HostNode {
    HostNode::new("openMedia", |args| {
        let [child]: [El; 1] = std::mem::take(&mut args.children)
            .try_into()
            .map_err(|_| "Expected one child")?;
        let path = PathBuf::from(args.string("path").ok_or("Missing path")?);
        let openable = path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| OPENABLE.contains(&extension.to_ascii_lowercase().as_str()));
        if !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) || !openable {
            return Err("Expected the absolute path of a recording or PDF".into());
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
        let node = child.disabled(false).focusable(true).on_press(
            move |_: &mut Window, tx: &mut rune::Tx| {
                let _ = tx.open_url(&press_url);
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
    .props(|p| matches!(p, "key" | "url" | "autoOpen"))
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
    .props(|p| matches!(p, "onPick" | "title" | "directory" | "extensions" | "filterName"))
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
                tx.open_folder(
                    FileDialogOptions {
                        title: "Choose folder".into(),
                        add_to_recent: false,
                        ..Default::default()
                    },
                    move |window: &mut Window, answer, tx| {
                        let (name, value) = match answer {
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

#[derive(Default)]
struct Batch {
    paths: Vec<PathBuf>,
    bytes: Vec<u8>,
    generation: u64,
}

#[derive(Clone, Default)]
pub struct Picker(Arc<Mutex<Batch>>);

impl Picker {
    pub fn node(self) -> HostNode {
        HostNode::new("pickFiles", move |args| {
            let [child]: [El; 1] = std::mem::take(&mut args.children)
                .try_into()
                .map_err(|_| "Expected one child")?;
            let Some(on_pick) = args.press_later("onPick") else {
                return Ok(child);
            };
            let picker = self.clone();
            Ok(child.disabled(false).focusable(true).on_press(
                move |_: &mut Window, tx: &mut rune::Tx| {
                    let on_pick = on_pick.clone();
                    let picker = picker.clone();
                    tx.open_files(
                        FileDialogOptions {
                            title: "Attach files".into(),
                            add_to_recent: false,
                            ..Default::default()
                        },
                        move |window: &mut Window, answer, tx| {
                            let field = match answer {
                                Ok(None) => return,
                                Ok(Some(paths)) if paths.len() <= 100 => {
                                    let mut batch = picker.0.lock().unwrap();
                                    batch.generation += 1;
                                    batch.paths = paths;
                                    batch.bytes = vec![];
                                    ("count", Data::Integer(batch.paths.len() as i64))
                                }
                                Ok(Some(_)) => (
                                    "error",
                                    Data::String("Choose up to 100 files at a time.".into()),
                                ),
                                Err(_) => (
                                    "error",
                                    Data::String("Could not open the file picker.".into()),
                                ),
                            };
                            on_pick.run(window, tx, vec![field]);
                        },
                    );
                },
            ))
        })
        .props(|p| p == "onPick")
    }

    pub fn register(&self, host: &mut Host<'_>) -> JsResult<()> {
        let picker = self.clone();
        let read = host.async_function("readPicked", move |_, args, done| {
            let index = args
                .first()
                .and_then(|v| v.as_f64())
                .unwrap_or(f64::INFINITY) as usize;
            let picker = picker.clone();
            let (path, generation) = {
                let mut batch = picker.0.lock().unwrap();
                batch.bytes = vec![];
                (batch.paths.get(index).cloned(), batch.generation)
            };
            spawn_blocking(move || {
                let result = path
                    .as_deref()
                    .ok_or("Choose the file again.".to_string())
                    .and_then(read_file);
                match result {
                    Ok((info, bytes)) => {
                        let mut batch = picker.0.lock().unwrap();
                        if generation == batch.generation {
                            batch.bytes = bytes;
                            drop(batch);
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
            let mut batch = picker.0.lock().unwrap();
            let Some(offset) = args.get(0).as_f64() else {
                batch.generation += 1;
                batch.bytes = vec![];
                batch.paths.clear();
                return Ok(Val::UNDEFINED);
            };
            let start = offset as usize;
            let len = (args.get(1).as_f64().unwrap_or_default() as usize).min(256 * 1024);
            let Some(bytes) = batch.bytes.get(start..) else {
                return Ok(Val::UNDEFINED);
            };
            Ok(Data::String(STANDARD.encode(&bytes[..bytes.len().min(len)])).to_val(ctx))
        });
        host.register_module("@unblock/pickedChunk", chunk);
        Ok(())
    }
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
    if bytes.is_empty() || bytes.len() as u64 > max {
        return Err(invalid());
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
