import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** What a model may name beside itself: its geometry, its materials and the images on them. */
const PARTS: Readonly<Record<string, string>> = {
  ".bin": "application/octet-stream",
  ".mtl": "text/plain",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};
const typeOf = (path: string) => PARTS[NodePath.extname(path).toLowerCase()];
export const isPart = (path: string) => typeOf(path) !== undefined;

const EXPORT_MS = 180_000;
const BLENDER_PLACES = [
  "/usr/bin/blender",
  "/usr/local/bin/blender",
  "/Applications/Blender.app/Contents/MacOS/Blender",
];

/** A model that can't be shown, with why. */
export class Unshowable extends Error {}

export interface Found {
  readonly path: string;
  readonly sizeBytes: number;
  readonly modifiedAt: number;
}

/** Finds the file at a path when the caller may read it. */
type Find = (path: string) => Promise<Found | null>;

export interface Whole {
  /** What tells this copy from an older one. */
  readonly key: ReadonlyArray<string | number>;
  readonly modifiedAt: number;
  readonly name: string;
  /** The names of the images and materials it is shown without. */
  readonly without: ReadonlyArray<string>;
  readonly write: (to: string, signal: AbortSignal) => Promise<void>;
}

const nameOf = (path: string) => NodePath.basename(path.replaceAll("\\", "/"));

const decoded = (uri: string) => {
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
};

/** The parts of the model `file`, which together may be no larger than `most`. */
const partsOf = (file: Found, find: Find, most: number) => {
  const parts = new Map<string, Found | null>();
  let size = file.sizeBytes;
  const folder = NodePath.dirname(file.path);
  return {
    all: () => [...parts.values()].filter((part) => part !== null),
    /**
     * The part written as `name` in a file of the folder `from`, there or beside that file or the
     * model, as when it came from another machine.
     */
    async at(name: string, from = folder) {
      const written = name.replaceAll("\\", "/");
      if (!isPart(written)) return null;
      for (const path of new Set([
        NodePath.resolve(from, written),
        NodePath.resolve(folder, written),
        NodePath.join(from, NodePath.basename(written)),
        NodePath.join(folder, NodePath.basename(written)),
      ])) {
        const known = parts.get(path);
        if (known) return known;
        const part = known === null ? null : await find(path).catch(() => null);
        parts.set(path, part);
        if (part === null) continue;
        size += part.sizeBytes;
        if (size > most) throw new Unshowable(`${nameOf(file.path)} is too large to show here.`);
        return part;
      }
      return null;
    },
  };
};

const dataOf = async ({ path }: Found) =>
  `data:${typeOf(path)};base64,${(await NodeFS.promises.readFile(path)).toString("base64")}`;

interface Named {
  uri?: unknown;
}
const isExternal = (part: Named): part is { uri: string } =>
  typeof part.uri === "string" && !part.uri.startsWith("data:");

interface Gltf {
  buffers?: Array<Named>;
  images?: Array<Named>;
}

const GLB_START = 20;
const GLB_MAGIC = 0x46546c67;
const GLB_JSON = 0x4e4f534a;

/** The glTF in a binary one and where the rest of it starts, or null when it isn't one. */
const inGlb = async (path: string) => {
  const file = await NodeFS.promises.open(path);
  try {
    const start = Buffer.alloc(GLB_START);
    const { bytesRead } = await file.read(start, 0, GLB_START, 0);
    if (
      bytesRead < GLB_START ||
      start.readUInt32LE(0) !== GLB_MAGIC ||
      start.readUInt32LE(4) !== 2 ||
      start.readUInt32LE(16) !== GLB_JSON
    )
      return null;
    const size = start.readUInt32LE(12);
    if (GLB_START + size > (await file.stat()).size) return null;
    const json = Buffer.alloc(size);
    await file.read(json, 0, size, GLB_START);
    return { json: json.toString("utf8"), rest: GLB_START + size };
  } finally {
    await file.close();
  }
};

const asGlb = (json: string, rest: Buffer) => {
  const size = Buffer.byteLength(json);
  const padded = Math.ceil(size / 4) * 4;
  const start = Buffer.alloc(GLB_START + padded, " ");
  start.writeUInt32LE(GLB_MAGIC, 0);
  start.writeUInt32LE(2, 4);
  start.writeUInt32LE(start.length + rest.length, 8);
  start.writeUInt32LE(padded, 12);
  start.writeUInt32LE(GLB_JSON, 16);
  start.write(json, GLB_START);
  return Buffer.concat([start, rest]);
};

const gltf = async (file: Found, find: Find, most: number): Promise<Whole | null> => {
  const name = nameOf(file.path);
  const binary = /\.glb$/i.test(name) ? await inGlb(file.path) : undefined;
  if (binary === null) return null;
  const text = binary?.json ?? (await NodeFS.promises.readFile(file.path, "utf8"));
  let model: Gltf;
  try {
    model = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Unshowable(`${name} is not a glTF model.`);
  }
  const buffers = (model.buffers ?? []).filter(isExternal);
  const images = (model.images ?? []).filter(isExternal);
  if (buffers.length + images.length === 0) return null;
  const parts = partsOf(file, find, most);
  const inlined: Array<readonly [Named, Found | null]> = [];
  const without: Array<string> = [];
  for (const buffer of buffers) {
    const part = await parts.at(decoded(buffer.uri));
    if (part === null) throw new Unshowable(`${name} needs ${buffer.uri}, which isn't there.`);
    inlined.push([buffer, part]);
  }
  for (const image of images) {
    const written = decoded(image.uri);
    const part = await parts.at(written);
    if (part === null) without.push(written);
    inlined.push([image, part]);
  }
  return whole(file, parts.all(), name, without, async () => {
    for (const [named, part] of inlined) named.uri = part === null ? BLANK : await dataOf(part);
    const json = JSON.stringify(model);
    if (binary === undefined) return json;
    return asGlb(json, (await NodeFS.promises.readFile(file.path)).subarray(binary.rest));
  });
};

/** One white pixel, for an image that isn't there. */
const BLANK =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==";

const LIBRARY = /^mtllib[ \t]+(.+?)[ \t]*$/gm;
const TEXTURE =
  /^([ \t]*(?:map_\w+|bump|norm|disp|decal|refl)[ \t]+)((?:-(?:[ost](?:[ \t]+-?[\d.]+){1,3}|mm[ \t]+\S+[ \t]+\S+|\w+[ \t]+\S+)[ \t]+)*)(.+?)[ \t]*$/gim;
/** The options of a texture the viewer reads. */
const KEPT_OPTION = /-(?:[os](?:[ \t]+-?[\d.]+){3}|bm[ \t]+\S+)[ \t]+/g;

interface Library {
  readonly text: string;
  readonly textures: ReadonlyMap<string, Found | null>;
}

const alone = async ({ text, textures }: Library) => {
  const data = new Map<string, string>();
  for (const [path, part] of textures) if (part) data.set(path, await dataOf(part));
  return text.replace(TEXTURE, (_, map: string, options: string, path: string) => {
    const image = data.get(path);
    return image ? map + (options.match(KEPT_OPTION) ?? []).join("") + image : "";
  });
};

const obj = async (file: Found, find: Find, most: number): Promise<Whole | null> => {
  const text = await NodeFS.promises.readFile(file.path, "utf8");
  const named = [...text.matchAll(LIBRARY)].map(([, names = ""]) => names);
  if (named.length === 0) return null;
  const parts = partsOf(file, find, most);
  const without: Array<string> = [];
  const found = new Map<string, Found>();
  for (const names of new Set(named)) {
    const one = await parts.at(names);
    for (const name of one ? [names] : names.split(/\s+/)) {
      const library = one ?? (await parts.at(name));
      if (library) found.set(library.path, library);
      else without.push(name);
    }
  }
  const libraries: Array<Library> = [];
  for (const { path } of found.values()) {
    const written = (await NodeFS.promises.readFile(path, "utf8")).replaceAll("\r\n", "\n");
    const textures = new Map<string, Found | null>();
    for (const [, , , texture = ""] of written.matchAll(TEXTURE)) {
      if (textures.has(texture)) continue;
      const part = await parts.at(texture, NodePath.dirname(path));
      textures.set(texture, part);
      if (part === null) without.push(texture);
    }
    libraries.push({ text: written, textures });
  }
  return whole(file, parts.all(), nameOf(file.path), without, async () => {
    const written: Array<string> = [];
    for (const library of libraries) written.push(await alone(library));
    const inside = Buffer.from(written.join("\n")).toString("base64");
    const library = written.length > 0 ? `mtllib data:text/plain;base64,${inside}\n` : "";
    return library + text.replace(LIBRARY, "");
  });
};

const whole = (
  file: Found,
  parts: ReadonlyArray<Found>,
  name: string,
  without: ReadonlyArray<string>,
  written: () => Promise<string | Buffer>,
): Whole => {
  const from = [file, ...parts];
  return {
    key: from.flatMap(({ path, sizeBytes, modifiedAt }) => [path, sizeBytes, modifiedAt]),
    modifiedAt: Math.max(...from.map(({ modifiedAt }) => modifiedAt)),
    name,
    without: [...new Set(without.map(nameOf))],
    write: async (to) => NodeFS.promises.writeFile(to, await written(), { mode: 0o600 }),
  };
};

const isFile = (path: string) =>
  NodeFS.promises.stat(path).then(
    (stat) => stat.isFile(),
    () => false,
  );

const findBlender = async () => {
  const onPath = (process.env.PATH ?? "").split(NodePath.delimiter).filter(NodePath.isAbsolute);
  for (const path of [
    ...(process.env.UNBLOCK_BLENDER ? [process.env.UNBLOCK_BLENDER] : []),
    ...BLENDER_PLACES,
    ...onPath.map((folder) => NodePath.join(folder, "blender")),
  ]) {
    if (await isFile(path)) return path;
  }
  return null;
};

/** Has Blender open the scene at `from` and run `script`, which writes `to`. */
const inBlender = async (from: string, to: string, script: string, signal: AbortSignal) => {
  const name = nameOf(from);
  const blender = await findBlender();
  if (blender === null) throw new Unshowable(`Install Blender to see ${name}.`);
  const args = [
    "--background",
    "--factory-startup",
    "--disable-autoexec",
    from,
    "--python-exit-code",
    "1",
    "--python-expr",
    script,
  ];
  const done = await new Promise<boolean>((resolve) => {
    NodeChildProcess.execFile(
      blender,
      args,
      { signal, timeout: EXPORT_MS, maxBuffer: 64 * 1024 * 1024 },
      (error) => resolve(error === null),
    );
  });
  if (!done || !(await isFile(to))) throw new Unshowable(`Blender couldn't export ${name}.`);
};

export const isBlend = (path: string) => /\.blend$/i.test(path);

/** Blender names files of its own too, such as brushes, which no model needs. */
const SCENE_IMAGE = /\.(?:png|jpe?g|webp|avif|gif|bmp|tga|tiff?|exr|hdr|dds|psd)$/i;

/** Which files the scene `file` uses beside itself, as JSON that {@link scene} reads. */
export const usedBy = (file: Found): Whole => ({
  key: ["used", file.path, file.sizeBytes, file.modifiedAt],
  modifiedAt: file.modifiedAt,
  name: "used.json",
  without: [],
  write: (to, signal) =>
    inBlender(
      file.path,
      to,
      `import bpy, glob, json
used = set()
for path in bpy.utils.blend_paths(absolute=True):
    used.update(glob.glob(glob.escape(path).replace("<UDIM>", "[0-9]*")) or [path])
open(${JSON.stringify(to)}, "w").write(json.dumps(sorted(used)))`,
      signal,
    ),
});

/** The Blender scene `file` with the files `used` lists, so that it is new when one of them is. */
export const scene = async (file: Found, used: string): Promise<Whole> => {
  const paths: ReadonlyArray<string> = JSON.parse(await NodeFS.promises.readFile(used, "utf8"));
  const parts = await Promise.all(
    paths.map(async (path) => {
      const stat = await NodeFS.promises.stat(path).catch(() => null);
      return { path, sizeBytes: stat?.size ?? -1, modifiedAt: Math.trunc(stat?.mtimeMs ?? -1) };
    }),
  );
  return {
    key: [file, ...parts].flatMap(({ path, sizeBytes, modifiedAt }) => [
      path,
      sizeBytes,
      modifiedAt,
    ]),
    modifiedAt: Math.max(file.modifiedAt, ...parts.map(({ modifiedAt }) => modifiedAt)),
    name: `${NodePath.parse(file.path).name}.glb`,
    without: parts
      .filter(({ path, sizeBytes }) => sizeBytes < 0 && SCENE_IMAGE.test(path))
      .map(({ path }) => nameOf(path)),
    write: (to, signal) =>
      inBlender(
        file.path,
        to,
        `import bpy; bpy.ops.export_scene.gltf(filepath=${JSON.stringify(to)}, export_format='GLB')`,
        signal,
      ),
  };
};

/** How to make the model `file` one file the viewer can read, or null when it already is. */
export const wholeOf = async (file: Found, find: Find, most: number): Promise<Whole | null> => {
  switch (NodePath.extname(file.path).toLowerCase()) {
    case ".glb":
    case ".gltf":
      return gltf(file, find, most);
    case ".obj":
      return obj(file, find, most);
    default:
      return null;
  }
};
