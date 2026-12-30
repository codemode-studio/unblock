const extensions = {
  image: "png apng jpg jpeg jfif gif webp avif heic heif bmp ico svg tif tiff",
  video: "mp4 m4v mov webm mkv avi ogv m2t m2ts",
  audio: "mp3 wav wave ogg oga opus m4a m4b m4r aac flac aiff weba webm-audio",
  pdf: "pdf",
  model: "glb gltf stl obj blend",
  page: "html htm",
};

const kinds = new Map(
  Object.entries(extensions).flatMap(([kind, names]) =>
    names.split(" ").map((name) => [name, kind]),
  ),
);

/** What the app shows the file at `path` as, or null when it is only text or can't be shown. */
const fileKind = (path) => kinds.get(path.slice(path.lastIndexOf(".") + 1).toLowerCase()) ?? null;

module.exports = { fileKind, kinds };
