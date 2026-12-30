import * as NodeFS from "node:fs";

import { expect, it } from "vite-plus/test";

import { Sound } from "../src/notifications.ts";

const folder = new URL("../../../apps/app/sounds/", import.meta.url);

it("offers exactly the sounds the desktop app ships", () => {
  const shipped = NodeFS.readdirSync(folder).map((file) => file.replace(/\.flac$/, ""));
  expect(Sound.literals.filter((name) => name !== "none").toSorted()).toEqual(shipped.toSorted());
});
