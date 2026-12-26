import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { bunzip2 } from "./bunzip2.ts";

/** Cisco pays the patent fees only for its own builds, and only when they come from Cisco. */
const VERSION = "2.7.0";
const BUILDS: Partial<
  Record<NodeJS.Architecture, { name: string; packed: string; library: string }>
> = {
  x64: {
    name: `libopenh264-${VERSION}-linux64.8.so`,
    packed: "44ad0dd2c5af2bac84d26f89f2eb4e268708b8739323d15d33837f7221ce4980",
    library: "1522f873a482923c5ec018a4415e1866898197528828c50f90fd300c94620df3",
  },
  arm64: {
    name: `libopenh264-${VERSION}-linux-arm64.8.so`,
    packed: "74c7a1d02003d80daf2b4bc7bbb02f73e5548debd4c158b495e1f83d80ebd136",
    library: "9ac664b0154fd0868491c2a904397b8a05779874c0603b8b1f16ad15de1ffd82",
  },
};
const HOST = "ciscobinary.openh264.org";
const DOWNLOAD_MOST = 60_000;

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** Puts Cisco's H.264 decoder where a Linux window looks for it, `cache/libopenh264.so` in `home`. */
export const make = (home: string) => {
  const build = BUILDS[process.arch];
  const file = NodePath.join(home, "cache", "libopenh264.so");
  const isThere = () => {
    try {
      return sha256(NodeFS.readFileSync(file)) === build?.library;
    } catch {
      return false;
    }
  };

  const download = async () => {
    if (build === undefined) throw new Error(`Cisco has no H.264 decoder for ${process.arch}.`);
    if (isThere()) return;
    const packed = await fetch(`https://${HOST}/${build.name}.bz2`, {
      signal: AbortSignal.timeout(DOWNLOAD_MOST),
    }).then(
      async (response) => new Uint8Array(await response.arrayBuffer()),
      () => {
        throw new Error(`The video decoder couldn't be downloaded: ${HOST} can't be reached.`);
      },
    );
    if (sha256(packed) !== build.packed) {
      throw new Error(
        `What ${HOST} sent isn't the decoder Unblock was built with, so it wasn't used.`,
      );
    }
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(`${file}.${process.pid}`, bunzip2(packed), { mode: 0o600 });
    NodeFS.renameSync(`${file}.${process.pid}`, file);
  };

  let getting: Promise<void> | undefined;
  return {
    isThere,
    /** Downloads it, or waits with whoever already does. */
    get: () => (getting ??= download().finally(() => (getting = undefined))),
  };
};
