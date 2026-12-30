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
  readonly write: (to: string, signal: AbortSignal) => Promise<void>;
}

const nameOf = (path: string) => NodePath.basename(path);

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
    /** The part written as `name`, there or beside the model, as when it came from another machine. */
    async at(name: string) {
      const written = name.replaceAll("\\", "/");
      if (!isPart(written)) return null;
      for (const path of new Set([
        NodePath.resolve(folder, written),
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

const gltf = async (file: Found, find: Find, most: number): Promise<Whole | null> => {
  const name = nameOf(file.path);
  const text = await NodeFS.promises.readFile(file.path, "utf8");
  let model: { buffers?: Array<Named>; images?: Array<Named> };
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
  for (const buffer of buffers) {
    const part = await parts.at(decoded(buffer.uri));
    if (part === null) throw new Unshowable(`${name} needs ${buffer.uri}, which isn't there.`);
    inlined.push([buffer, part]);
  }
  for (const image of images) inlined.push([image, await parts.at(decoded(image.uri))]);
  return whole(file, parts.all(), name, async () => {
    for (const [named, part] of inlined) named.uri = part === null ? BLANK : await dataOf(part);
    return JSON.stringify(model);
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

const obj = async (file: Found, find: Find, most: number): Promise<Whole | null> => {
  const text = await NodeFS.promises.readFile(file.path, "utf8");
  const libraries = [...text.matchAll(LIBRARY)].map(([, names = ""]) => names);
  if (libraries.length === 0) return null;
  const parts = partsOf(file, find, most);
  const written: Array<string> = [];
  for (const names of new Set(libraries)) {
    const one = await parts.at(names);
    const found = one === null ? await Promise.all(names.split(/\s+/).map(parts.at)) : [one];
    for (const library of new Set(found)) {
      if (library !== null) written.push(await NodeFS.promises.readFile(library.path, "utf8"));
    }
  }
  const materials = written.join("\n").replaceAll("\r\n", "\n");
  const textures = new Map<string, Found | null>();
  for (const [, , , path = ""] of materials.matchAll(TEXTURE)) {
    if (!textures.has(path)) textures.set(path, await parts.at(path));
  }
  return whole(file, parts.all(), nameOf(file.path), async () => {
    const data = new Map<string, string>();
    for (const [path, part] of textures) if (part) data.set(path, await dataOf(part));
    const alone = materials.replace(TEXTURE, (_, map: string, options: string, path: string) => {
      const image = data.get(path);
      return image ? map + (options.match(KEPT_OPTION) ?? []).join("") + image : "";
    });
    const library = `mtllib data:text/plain;base64,${Buffer.from(alone).toString("base64")}\n`;
    return (written.length > 0 ? library : "") + text.replace(LIBRARY, "");
  });
};

const whole = (
  file: Found,
  parts: ReadonlyArray<Found>,
  name: string,
  written: () => Promise<string>,
): Whole => {
  const from = [file, ...parts];
  return {
    key: from.flatMap(({ path, sizeBytes, modifiedAt }) => [path, sizeBytes, modifiedAt]),
    modifiedAt: Math.max(...from.map(({ modifiedAt }) => modifiedAt)),
    name,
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

const exported = async (from: string, to: string, signal: AbortSignal) => {
  const name = nameOf(from);
  const blender = await findBlender();
  if (blender === null) throw new Unshowable(`Install Blender to see ${name}.`);
  const script = `import bpy; bpy.ops.export_scene.gltf(filepath=${JSON.stringify(to)}, export_format='GLB')`;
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

const blend = (file: Found): Whole => ({
  key: ["blend", file.path, file.sizeBytes, file.modifiedAt],
  modifiedAt: file.modifiedAt,
  name: `${NodePath.parse(file.path).name}.glb`,
  write: (to, signal) => exported(file.path, to, signal),
});

/** How to make the model `file` one file the viewer can read, or null when it already is. */
export const wholeOf = async (file: Found, find: Find, most: number): Promise<Whole | null> => {
  if (file.sizeBytes > most)
    throw new Unshowable(`${nameOf(file.path)} is too large to show here.`);
  switch (NodePath.extname(file.path).toLowerCase()) {
    case ".gltf":
      return gltf(file, find, most);
    case ".obj":
      return obj(file, find, most);
    case ".blend":
      return blend(file);
    default:
      return null;
  }
};
