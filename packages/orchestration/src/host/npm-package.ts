import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

const ARCHIVE_MOST = 32 * 1024 * 1024;
const DOWNLOAD_TIMEOUT = 60_000;
const BLOCK = 512;

export interface NpmPackage {
  readonly name: string;
  readonly version: string;
  /** npm's `sha512-…` of the archive, as a lockfile has it. */
  readonly integrity: string;
}

/** Why a package couldn't be fetched, for a person to read. */
export class NpmPackageUnavailable extends Error {
  readonly problem: "offline" | "altered";
  constructor(problem: "offline" | "altered", message: string) {
    super(message);
    this.problem = problem;
  }
}

const isIntact = ({ integrity }: NpmPackage, archive: Buffer) =>
  `sha512-${NodeCrypto.createHash("sha512").update(archive).digest("base64")}` === integrity;

export const archiveName = ({ name, version }: NpmPackage) =>
  `${name.split("/").at(-1)}-${version}.tgz`;

const text = (header: Buffer, start: number, length: number) =>
  header
    .subarray(start, start + length)
    .toString("utf8")
    .replace(/\0.*$/s, "");

/** The regular files of an npm archive, by their path in the package. */
const filesOf = (archive: Buffer) => {
  const tar = NodeZlib.gunzipSync(archive);
  const files = new Map<string, Buffer>();
  for (let at = 0; at + BLOCK <= tar.length && tar[at] !== 0;) {
    const header = tar.subarray(at, at + BLOCK);
    const size = Number.parseInt(text(header, 124, 12), 8);
    const kind = text(header, 156, 1);
    const [, ...rest] = [text(header, 345, 155), text(header, 0, 100)]
      .filter(Boolean)
      .join("/")
      .split("/");
    at += BLOCK;
    if (kind === "" || kind === "0") files.set(rest.join("/"), tar.subarray(at, at + size));
    at += Math.ceil(size / BLOCK) * BLOCK;
  }
  return files;
};

const writeWhole = (file: string, contents: Buffer) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(`${file}.${process.pid}`, contents, { mode: 0o600 });
  NodeFS.renameSync(`${file}.${process.pid}`, file);
};

const readKept = (file: string) => {
  try {
    return NodeFS.readFileSync(file);
  } catch {
    return undefined;
  }
};

const download = async (wanted: NpmPackage, url: string) => {
  const host = new URL(url).host;
  let archive: Buffer;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) });
    if (!response.ok || response.body === null) throw new Error(`it answered ${response.status}`);
    const chunks: Array<Uint8Array> = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > ARCHIVE_MOST) throw new Error("it sent more than the package holds");
      chunks.push(chunk);
    }
    archive = Buffer.concat(chunks);
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    throw new NpmPackageUnavailable(
      "offline",
      `${host} couldn’t be reached (${cause instanceof Error ? cause.message : String(cause)}).`,
    );
  }
  if (!isIntact(wanted, archive)) {
    throw new NpmPackageUnavailable(
      "altered",
      `What ${host} sent for ${wanted.name} ${wanted.version} isn’t the package Unblock was built with, so it wasn’t used.`,
    );
  }
  return archive;
};

/**
 * Puts the exact package `wanted` in `folder` and answers where its files are. The archive is
 * checked against its hash every time and the files made to match it, so nothing else is loaded.
 */
export const fetchNpmPackage = async (wanted: NpmPackage, folder: string) => {
  const registry = (process.env.npm_config_registry || "https://registry.npmjs.org").replace(
    /\/+$/,
    "",
  );
  const kept = NodePath.join(folder, archiveName(wanted));
  const found = readKept(kept);
  const intact = found !== undefined && isIntact(wanted, found) ? found : undefined;
  const archive =
    intact ?? (await download(wanted, `${registry}/${wanted.name}/-/${archiveName(wanted)}`));
  if (intact === undefined) writeWhole(kept, archive);
  const unpacked = NodePath.join(folder, "package");
  for (const [name, contents] of filesOf(archive)) {
    const file = NodePath.join(unpacked, name);
    if (!readKept(file)?.equals(contents)) writeWhole(file, contents);
  }
  return unpacked;
};
