import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, expect, it } from "vite-plus/test";

import * as Project from "../src/project.ts";

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const ONE = "11111111-2222-3333-4444-555555555555";
const TWO = "AAAAAAAA-2222-3333-4444-555555555555";
const json = (id: string) => JSON.stringify({ expo: { extra: { eas: { projectId: id } } } });

it.each([
  ["app.json at the root", { "app.json": json(ONE) }, ONE],
  ["an app in a monorepo", { "apps/phone/app.json": json(TWO) }, TWO.toLowerCase()],
  ["a config in code", { "app.config.ts": `extra: { eas: { projectId: "${ONE}" } }` }, ONE],
  ["two apps", { "apps/a/app.json": json(ONE), "apps/b/app.json": json(TWO) }, undefined],
  [
    "a config that works it out",
    { "app.json": json(ONE), "app.config.js": "extra: { eas: { projectId: process.env.ID } }" },
    undefined,
  ],
  ["none", { "package.json": "{}" }, undefined],
])("knows the project of %s", (_, files, expected) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-expo-"));
  folders.push(folder);
  for (const [name, text] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(folder, name)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(folder, name), text);
  }
  expect(Project.of(folder)).toBe(expected);
});
