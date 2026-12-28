import { spawn } from "node:child_process";
import * as NodeCrypto from "node:crypto";

import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";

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

/** The commit checked out at `root`, and the archive of it that goes to the other machine. */
export const of = Effect.fnUntraced(function* (root: string) {
  const inside = (yield* git(root, ["rev-parse", "--show-prefix"])).toString("utf8").trim();
  if (inside !== "") {
    return yield* notCheckout(root, "it is a folder inside another one.");
  }
  const commit = (yield* git(root, ["rev-parse", "HEAD"])).toString("utf8").trim();
  const archive = yield* git(root, ["archive", "--format=tar.gz", commit]);
  const sha256 = NodeCrypto.createHash("sha256").update(archive).digest("hex");
  return { commit, archive: new Uint8Array(archive), sha256 };
});
