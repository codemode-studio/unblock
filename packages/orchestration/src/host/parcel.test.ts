import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Parcel from "./parcel.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../../.scratch/tmp/", import.meta.url));

const scratch = Effect.acquireRelease(
  Effect.sync(() => {
    NodeFS.mkdirSync(SCRATCH, { recursive: true });
    return NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(SCRATCH, "parcel-")));
  }),
  (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
);

const refusal = <A, R>(effect: Effect.Effect<A, Parcel.ParcelRefused, R>) =>
  Effect.map(Effect.flip(effect), (error) => error.reason);

const notes = (root: string) => {
  const folder = NodePath.join(root, "notes");
  NodeFS.mkdirSync(NodePath.join(folder, "daily", "empty"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(folder, "MEMORY.md"), "Donald likes short answers.\n");
  NodeFS.writeFileSync(NodePath.join(folder, "daily", "2026-12-30.md"), "");
  NodeFS.writeFileSync(NodePath.join(folder, "check.sh"), "exit 0\n", { mode: 0o755 });
  return folder;
};

/** A parcel as another machine could make it, naming what `pack` never would. */
const forged = (target: string, files: ReadonlyArray<{ path: string; text: string }>) => {
  const bytes = files.map(({ text }) => Buffer.from(text));
  const index = Buffer.from(
    JSON.stringify({
      version: 1,
      folders: [],
      files: files.map(({ path }, at) => ({
        path,
        size: bytes[at]!.length,
        sha256: NodeCrypto.createHash("sha256").update(bytes[at]!).digest("hex"),
      })),
    }),
  );
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(index.length));
  NodeFS.writeFileSync(target, Buffer.concat([...bytes, index, length]));
  return target;
};

it.effect("a folder arrives as it was, and a repeat leaves it while a changed one is refused", () =>
  Effect.gen(function* () {
    const root = yield* scratch;
    const file = NodePath.join(root, "parcel");
    yield* Parcel.pack(file, [
      { path: "manifest.json", bytes: new TextEncoder().encode("{}") },
      { path: "folder", folder: notes(root) },
    ]);
    const parcel = yield* Parcel.open(file);
    const to = NodePath.join(root, "there");
    yield* parcel.folder("folder", to);
    yield* parcel.folder("folder", to);
    assert.strictEqual(yield* parcel.text("manifest.json"), "{}");
    assert.deepStrictEqual(NodeFS.readdirSync(to, { recursive: true }).toSorted(), [
      "MEMORY.md",
      "check.sh",
      "daily",
      "daily/2026-12-30.md",
      "daily/empty",
    ]);
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(to, "MEMORY.md"), "utf8"),
      "Donald likes short answers.\n",
    );
    assert.notStrictEqual(NodeFS.statSync(NodePath.join(to, "check.sh")).mode & 0o100, 0);

    NodeFS.writeFileSync(NodePath.join(to, "MEMORY.md"), "Something newer.\n");
    assert.include(yield* refusal(parcel.folder("folder", to)), "already there");
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(to, "MEMORY.md"), "utf8"),
      "Something newer.\n",
    );
  }).pipe(Effect.scoped),
);

it.effect("packs no link, inside the folder or as the folder itself", () =>
  Effect.gen(function* () {
    const root = yield* scratch;
    const folder = notes(root);
    const file = NodePath.join(root, "parcel");
    NodeFS.symlinkSync("/etc/hostname", NodePath.join(folder, "host"));
    assert.include(
      yield* refusal(Parcel.pack(file, [{ path: "folder", folder }])),
      "host is a link",
    );
    const linked = NodePath.join(root, "linked");
    NodeFS.symlinkSync(folder, linked);
    assert.include(
      yield* refusal(Parcel.pack(file, [{ path: "folder", folder: linked }])),
      "is a link",
    );
    assert.isFalse(NodeFS.existsSync(file));
  }).pipe(Effect.scoped),
);

it.effect("refuses a parcel that names a path outside its folder, writing nothing", () =>
  Effect.gen(function* () {
    const root = yield* scratch;
    for (const path of ["folder/../../escaped", "/etc/escaped", "folder/./a", "folder//a"]) {
      const file = forged(NodePath.join(root, "parcel"), [{ path, text: "x" }]);
      assert.include(yield* refusal(Parcel.open(file)), "outside its own folder", path);
    }
  }).pipe(Effect.scoped),
);

it.effect("keeps nothing of a folder with a changed byte", () =>
  Effect.gen(function* () {
    const root = yield* scratch;
    const file = NodePath.join(root, "parcel");
    yield* Parcel.pack(file, [{ path: "folder", folder: notes(root) }]);
    const handle = NodeFS.openSync(file, "r+");
    NodeFS.writeSync(handle, "X", 3);
    NodeFS.closeSync(handle);
    const parcel = yield* Parcel.open(file);
    const to = NodePath.join(root, "there");
    assert.include(yield* refusal(parcel.folder("folder", to)), "damaged");
    assert.isFalse(NodeFS.existsSync(to));
  }).pipe(Effect.scoped),
);
