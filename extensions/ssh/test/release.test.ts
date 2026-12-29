import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as Effect from "effect/Effect";
import { afterAll, expect, it } from "vite-plus/test";

import * as Release from "../src/release.ts";

const checkout = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-release-"));
afterAll(() => NodeFS.rmSync(checkout, { recursive: true, force: true }));

const git = (...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-c", "user.name=Un", "-c", "user.email=un@example.invalid", ...args], {
    cwd: checkout,
    encoding: "utf8",
    env: { PATH: process.env["PATH"], GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();

it("sends the checkout it runs from, never the one around a copy that has none of its own", async () => {
  git("init", "-q");
  NodeFS.writeFileSync(NodePath.join(checkout, "unblock.txt"), "the release");
  git("add", ".");
  git("commit", "-q", "-m", "start");
  const copy = NodePath.join(checkout, "copy");
  NodeFS.mkdirSync(copy);

  const release = await Effect.runPromise(Release.of(checkout));
  expect(release.commit).toBe(git("rev-parse", "HEAD"));
  expect(NodeZlib.gunzipSync(release.archive).toString("utf8")).toContain("the release");

  const refused = await Effect.runPromise(Effect.flip(Release.of(copy)));
  expect(refused.message).toContain(`Unblock at ${copy} must be a Git checkout to send it`);
});

it("sends only a download's verified server archive even inside an unrelated checkout", async () => {
  const app = NodeFS.mkdtempSync(NodePath.join(checkout, "app-"));
  const commit = "a".repeat(40);
  const archive = NodeZlib.gzipSync("the packaged server");
  const serverSha256 = createHash("sha256").update(archive).digest("hex");
  NodeFS.writeFileSync(
    NodePath.join(app, "release.json"),
    JSON.stringify({ commit, serverSha256 }),
  );
  const file = NodePath.join(app, "server.tar.gz");
  NodeFS.writeFileSync(file, archive);
  const sent = await Effect.runPromise(Release.of(app));
  expect(sent.commit).toBe(commit);
  expect(Buffer.from(sent.archive)).toEqual(archive);
  NodeFS.writeFileSync(file, "damaged");
  expect((await Effect.runPromise(Effect.flip(Release.of(app)))).message).toContain(
    "server archive",
  );
  NodeFS.unlinkSync(file);
  expect((await Effect.runPromise(Effect.flip(Release.of(app)))).message).toContain(
    "server archive",
  );
});
