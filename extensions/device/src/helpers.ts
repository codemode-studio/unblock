import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { fetchNpmPackage, type NpmPackage } from "@unblock/orchestration/host/npm-package";

import * as Program from "./program.ts";
import { SCRCPY } from "./scrcpy.ts";

const DOWNLOAD_MOST = 60_000;
const AGENT_DEVICE = {
  name: "agent-device",
  version: "0.22.0",
  integrity:
    "sha512-NFcWfsypSHlH1uZ7AejwtC5RLzmYTHyvPoqNezdgr5ONB/tie5ZeFni8Di5ZXkKSMf0EegM8BnjkcUercghngg==",
} as const satisfies NpmPackage;

const SERVE_SIM = {
  name: "serve-sim",
  version: "0.1.50",
  integrity:
    "sha512-TOfpfTcXsyZ8BIZHK+2PTSQkKdrDXxl/M59wdrxszCks/APZx+5bccnoWlNfmZOqI4mqSNAXBgTv7e3lORBFWg==",
} as const satisfies NpmPackage;

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** Runs `get` once until it fails, so the next use tries again. */
const once = <A>(get: () => Promise<A>) => {
  let got: Promise<A> | undefined;
  return () =>
    (got ??= get().catch((error: unknown) => {
      got = undefined;
      throw error;
    }));
};

/**
 * A Node that may load a library someone else signed. The one in Unblock's own app is hardened
 * against that, so a copy is signed again on this Mac, for the helper that needs it alone.
 */
const openNode = async (folder: string) => {
  const own = process.execPath;
  const codesign = Program.make("/usr/bin/codesign");
  const isHardened = async (file: string) => {
    const shown = codesign.both(["--display", "--verbose=2", file]);
    // One that isn't signed at all is refused here, and loads anything.
    const { stderr } = await shown.catch(() => ({ stderr: "" }));
    return /flags=\S*\bruntime\b/.test(stderr);
  };
  if (!(await isHardened(own))) return own;
  const { size, mtimeMs } = NodeFS.statSync(own);
  const copy = NodePath.join(folder, "node", `${process.version}-${size}-${Math.round(mtimeMs)}`);
  if (NodeFS.existsSync(copy)) return copy;
  NodeFS.rmSync(NodePath.dirname(copy), { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.dirname(copy), { recursive: true, mode: 0o700 });
  const fresh = `${copy}.${process.pid}`;
  NodeFS.copyFileSync(own, fresh, NodeFS.constants.COPYFILE_FICLONE);
  await codesign.run(["--force", "--sign", "-", fresh]);
  NodeFS.renameSync(fresh, copy);
  return copy;
};

/** The programs this extension uses on devices, each fetched once, checked and kept in `folder`. */
export const make = (folder: string) => {
  const scrcpyServer = once(async () => {
    const name = `scrcpy-server-v${SCRCPY.version}`;
    const file = NodePath.join(folder, name);
    if (NodeFS.existsSync(file) && sha256(NodeFS.readFileSync(file)) === SCRCPY.sha256) return file;
    const url = `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY.version}/${name}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_MOST) }).catch(() => {
      throw new Error(
        "The first Android screen needs a small download, and github.com can't be reached.",
      );
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!response.ok || sha256(bytes) !== SCRCPY.sha256) {
      throw new Error(
        "What github.com sent isn't the file Unblock was built with, so it wasn't used.",
      );
    }
    NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(`${file}.${process.pid}`, bytes, { mode: 0o600 });
    NodeFS.renameSync(`${file}.${process.pid}`, file);
    return file;
  });

  const agentDevice = once(async () => {
    const unpacked = await fetchNpmPackage(AGENT_DEVICE, NodePath.join(folder, "agent-device"));
    return NodePath.join(unpacked, "dist", "src", "index.js");
  });

  const serveSim = once(async () => {
    const unpacked = await fetchNpmPackage(SERVE_SIM, NodePath.join(folder, "serve-sim"));
    const settings = NodePath.join(unpacked, "dist", "simax", "serve-sim-ax-settings");
    // npm packs it without leave to run.
    NodeFS.chmodSync(settings, 0o700);
    return {
      node: await openNode(folder),
      module: NodePath.join(unpacked, "dist", "native", "serve-sim-native.node"),
      settings,
    };
  });

  return { scrcpyServer, agentDevice, serveSim };
};
