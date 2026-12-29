import { spawn } from "node:child_process";
import * as NodeCrypto from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const git = (root: string, args: ReadonlyArray<string>) =>
  Effect.callback<Buffer, Command.Failure>((resume) => {
    const child = spawn("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    const out: Array<Buffer> = [];
    let said = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      said = (said + chunk.toString("utf8")).slice(-1024);
    });
    child.on("error", (error) =>
      resume(Effect.fail(new Command.Failure({ reason: `Couldn't run git: ${error.message}` }))),
    );
    child.on("close", (code) =>
      resume(
        code === 0 ? Effect.succeed(Buffer.concat(out)) : Effect.fail(notCheckout(root, said)),
      ),
    );
  });

const notCheckout = (root: string, why: string) =>
  new Command.Failure({
    reason: `This machine's Unblock at ${root} must be a Git checkout to send it: ${why.trim()}`,
  });

const manifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      commit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
      serverSha256: Schema.String,
    }),
  ),
);

const digest = (archive: Buffer) => NodeCrypto.createHash("sha256").update(archive).digest("hex");

export const of = Effect.fnUntraced(function* (root: string) {
  const file = join(root, "release.json");
  if (existsSync(file)) {
    return yield* Effect.tryPromise({
      try: async () => {
        const { commit, serverSha256 } = manifest(await readFile(file, "utf8"));
        const archive = await readFile(join(root, "server.tar.gz"));
        if (digest(archive) !== serverSha256) throw new Error("Checksum mismatch");
        return { commit, archive, sha256: serverSha256 };
      },
      catch: () =>
        new Command.Failure({
          reason: "Couldn't verify the server archive. Update or reinstall Unblock and try again.",
        }),
    });
  }
  const inside = (yield* git(root, ["rev-parse", "--show-prefix"])).toString("utf8").trim();
  if (inside !== "") {
    return yield* notCheckout(root, "it is a folder inside another one.");
  }
  const commit = (yield* git(root, ["rev-parse", "HEAD"])).toString("utf8").trim();
  const archive = yield* git(root, ["archive", "--format=tar.gz", commit]);
  return { commit, archive, sha256: digest(archive) };
});
