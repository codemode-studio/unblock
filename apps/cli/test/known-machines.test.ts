import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { gen, property } from "@anomaly/tear/pbt";
import { createVitestPropTest } from "@anomaly/tear/pbt/vitest";
import { MachineId } from "@unblock/contracts/machine";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterAll, describe, expect, it } from "vite-plus/test";

import * as KnownMachines from "../src/known-machines.ts";

const propTest = createVitestPropTest(it);

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));
NodeFS.mkdirSync(SCRATCH, { recursive: true });
const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "known-machines-"));
afterAll(() => NodeFS.rmSync(folder, { recursive: true, force: true }));
let files = 0;
const newFile = () => NodePath.join(folder, `machines-${(files += 1)}.json`);

const KEYS = [0, 1, 2].map((index) =>
  Schema.decodeSync(MachineId)(`ed25519:${"A".repeat(42)}${index}`),
);
const ALIASES = ["workbox", "vorea", "fsearch"] as const;
const URLS = [
  "ws://127.0.0.1:7301/ws",
  "ws://workbox.example.ts.net:7300/ws",
  "ws://127.0.0.1:7302/ws",
  "ws://[::1]:7303/ws",
  ...Array.from({ length: 6 }, (_, index) => `ws://127.0.0.1:${7310 + index}/ws`),
];
const JUNK = [
  "ws://user:secret@127.0.0.1:7305/ws",
  "ws://127.0.0.1:7306/other",
  "ws://127.0.0.1:7307/ws?x=1",
  "http://127.0.0.1:7308/ws",
];

const step = gen.record({
  key: gen.int(0, 2),
  alias: gen.constantFrom(...ALIASES),
  reached: gen.int(0, 3),
  listed: gen.array(gen.constantFrom(...URLS, ...JUNK), { maxLength: 12 }),
});

const saving = (
  file: string,
  input: {
    readonly key: number;
    readonly alias: (typeof ALIASES)[number];
    readonly reached: number;
    readonly listed: ReadonlyArray<string>;
  },
) =>
  KnownMachines.save(
    file,
    { alias: input.alias, id: KEYS[input.key]!, level: "read-only", pairedAt: 0 },
    { url: URLS[input.reached]!, route: "given", order: 0 },
    input.listed.map((url) => ({ url, route: "tailscale", order: 20 })),
  );

const recordsOf = (file: string) =>
  NodeFS.existsSync(file)
    ? (
        JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
          machines: ReadonlyArray<KnownMachines.KnownMachine>;
        }
      ).machines
    : [];

describe("the machines a home paired with", () => {
  propTest(
    "keeps every alias on its key and every record, unless a save re-pairs that alias at an address its record had, and saves each address for one machine",
    property(gen.array(step, { minLength: 1, maxLength: 8 }), (steps, cx) => {
      const file = newFile();
      const check = Effect.fnUntraced(function* (each: (typeof steps)[number]) {
        const before = recordsOf(file);
        const reached = URLS[each.reached]!;
        const id = KEYS[each.key]!;
        const holder = before.find((record) => record.alias === each.alias && record.id !== id);
        const replacing =
          holder !== undefined &&
          KnownMachines.addressesOf(holder).some((address) => address.url === reached);
        const saved = yield* Effect.result(saving(file, each));
        const after = recordsOf(file);
        cx.collect(saved._tag === "Failure" ? "refused" : replacing ? "replaced" : "saved");

        const kept = before
          .filter((record) => record.id !== id && !(replacing && record === holder))
          .map((record) => ({ id: record.id, alias: record.alias }));
        const urls = after.flatMap((record) =>
          KnownMachines.addressesOf(record).map((address) => address.url),
        );
        expect({
          kept: kept.filter(
            (record) =>
              !after.some((found) => found.id === record.id && found.alias === record.alias),
          ),
          saved:
            saved._tag === "Success" ? after.find((record) => record.id === id)?.alias : "refused",
          refusedUnchanged:
            saved._tag === "Failure" ? JSON.stringify(after) === JSON.stringify(before) : true,
          sharedUrls: urls.filter((url, index) => urls.indexOf(url) !== index),
          savedForm: urls.filter((url) => !/^wss?:\/\/[^/@?#]+\/ws$/.test(url)),
          most: Math.max(0, ...after.map((record) => KnownMachines.addressesOf(record).length)),
        }).toEqual({
          kept: [],
          saved: holder !== undefined && !replacing ? "refused" : each.alias,
          refusedUnchanged: true,
          sharedUrls: [],
          savedForm: [],
          most: expect.toSatisfy((count: number) => count <= 8),
        });
      });
      return Effect.runPromise(Effect.forEach(steps, check, { discard: true }));
    })
      .cover("replaced", 0)
      .cover("refused", 0),
  );
});
