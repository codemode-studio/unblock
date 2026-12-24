import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type { AddressInfo } from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

import { afterEach, expect, it, vi } from "vite-plus/test";

import { CLAUDE_SDK } from "./claude-sdk-location.ts";
import { fetchNpmPackage } from "./npm-package.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const tarOf = (files: Readonly<Record<string, string>>) => {
  const blocks: Array<Buffer> = [];
  for (const [name, contents] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    header.write(`package/${name}`, 0);
    header.write(contents.length.toString(8).padStart(11, "0"), 124);
    header.write("0", 156);
    const body = Buffer.alloc(Math.ceil(contents.length / 512) * 512);
    body.write(contents);
    blocks.push(header, body);
  }
  return NodeZlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
};

/** A registry on this machine serving `archive`, which can be swapped, and the package it stands for. */
const registry = async () => {
  const archive = tarOf({ "index.mjs": "export default 1;\n", "lib/more.mjs": "export {};\n" });
  const served = { archive };
  const server = NodeHttp.createServer((_request, response) => response.end(served.archive));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const stop = () => server.close();
  cleanups.push(stop);
  vi.stubEnv("npm_config_registry", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "npm-package-"));
  cleanups.push(() => NodeFS.rmSync(folder, { recursive: true, force: true }));
  const integrity = `sha512-${NodeCrypto.createHash("sha512").update(archive).digest("base64")}`;
  return { served, stop, folder, wanted: { name: "@acme/thing", version: "1.2.3", integrity } };
};

it("keeps a package for later without internet, and mends its files before they load", async () => {
  const { stop, folder, wanted } = await registry();
  const unpacked = await fetchNpmPackage(wanted, folder);
  const entry = NodePath.join(unpacked, "index.mjs");
  NodeFS.writeFileSync(entry, "export default 'someone else';\n");
  stop();

  expect(await fetchNpmPackage(wanted, folder)).toBe(unpacked);
  expect(NodeFS.readFileSync(entry, "utf8")).toBe("export default 1;\n");
  expect(NodeFS.existsSync(NodePath.join(unpacked, "lib/more.mjs"))).toBe(true);
});

it("unpacks nothing when the registry sends another package", async () => {
  const { served, folder, wanted } = await registry();
  served.archive = tarOf({ "index.mjs": "export default 'altered';\n" });
  await expect(fetchNpmPackage(wanted, folder)).rejects.toThrow("so it wasn’t used");
  expect(NodeFS.readdirSync(folder)).toEqual([]);
});

it("says the registry can't be reached", async () => {
  const { stop, folder, wanted } = await registry();
  stop();
  await expect(fetchNpmPackage(wanted, folder)).rejects.toThrow(
    /^127\.0\.0\.1:\d+ couldn’t be reached \(.+\)\.$/,
  );
});

it("fetches the Claude Agent SDK this repository is locked to", () => {
  const lockfile = NodeFS.readFileSync(
    NodeURL.fileURLToPath(new URL("../../../../pnpm-lock.yaml", import.meta.url)),
    "utf8",
  );
  expect(lockfile).toContain(
    `  '${CLAUDE_SDK.name}@${CLAUDE_SDK.version}':\n    resolution: {integrity: ${CLAUDE_SDK.integrity}}`,
  );
});
