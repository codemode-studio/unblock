import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { expect, it } from "vite-plus/test";

import { DeviceId, sizeOf } from "../src/devices.ts";

it("offers every device, at the size the kernel gives its pages", () => {
  const mod: {
    exports: { kind: string; devices: { id: DeviceId; width: number; height: number }[] }[];
  } = { exports: [] };
  NodeVM.runInNewContext(
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../views/devices.js"), "utf8"),
    { module: mod },
  );
  const offered = mod.exports.flatMap(({ kind, devices }) =>
    devices.map(({ id, width, height }) => ({ device: id, kind, width, height })),
  );
  expect(offered).toEqual(DeviceId.literals.map((id) => sizeOf(id)));
});
