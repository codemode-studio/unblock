import { spawn } from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as Cloud from "./cloud.ts";

/** An alias from the user's SSH config, or `user@host`, optionally followed by a port. */
export const Host = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}(?::[1-9]\d{0,4})?$/),
    Schema.makeFilter((host) => Number(host.split(":")[1] ?? 22) <= 65535, {
      message: "Enter a port from 1 to 65535.",
    }),
  ),
);
export type Host = typeof Host.Type;
export type Target = Host | Cloud.Target;

export const label = (target: Target) => (typeof target === "string" ? target : target.alias);

export const Problem = Schema.Literals([
  "host-key",
  "auth",
  "unknown-host",
  "unreachable",
  "lost",
  "refused",
]);
export type Problem = typeof Problem.Type;

export class SshFailed extends Schema.TaggedError<SshFailed>()("SshFailed", {
  host: Schema.String,
  problem: Problem,
  /** What the other machine refused, in its own words, when `problem` is "refused". */
  reason: Schema.optional(Schema.String),
  message: Schema.String,
}) {}

/**
 * Where SSH keeps the connection it shares between our calls, beside the
 * kernel's socket: a path under the kernel's home can pass the socket limit.
 */
const controlDirectory = () => {
  const runtime = process.env.XDG_RUNTIME_DIR;
  const base = runtime !== undefined && runtime !== "" ? runtime : "/tmp";
  const directory = NodePath.join(base, `un-${NodeOS.userInfo().uid}`);
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = NodeFS.statSync(directory);
  if (stat.uid !== NodeOS.userInfo().uid || (stat.mode & 0o077) !== 0) {
    throw new Error(`${directory} must belong to you and nobody else may read it.`);
  }
  return directory;
};

const common = [
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "RequestTTY=no",
  "-o",
  "ForwardAgent=no",
  "-o",
  "ForwardX11=no",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=3",
];

const options = (control: string, host: Host) => [
  ...common,
  "-o",
  "ControlMaster=auto",
  "-o",
  /**
   * One shared connection per alias and address: an alias naming another's address still has its
   * host key checked, and one repointed elsewhere doesn't reuse the old connection.
   */
  `ControlPath=${NodePath.join(control, "ssh-" + NodeCrypto.createHash("sha256").update(host).digest("hex").slice(0, 12) + "-%C")}`,
  "-o",
  "ControlPersist=600",
];

const destination = (host: Host) => {
  const colon = host.indexOf(":");
  return colon < 0 ? [host] : ["-p", host.slice(colon + 1), host.slice(0, colon)];
};

/** The arguments that run `command` on `host`; `-W` forwards for a dial instead. */
export const args = (host: Target, command: ReadonlyArray<string>) => {
  if (typeof host === "string")
    return [...options(controlDirectory(), host), ...command, ...destination(host)];
  const { endpoint, identity, knownHosts, alias } = host;
  const pinned = knownHosts.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  return [
    "-F",
    "/dev/null",
    ...common,
    "-o",
    "IdentityAgent=none",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    `UserKnownHostsFile="${pinned}"`,
    "-o",
    `HostKeyAlias=${alias}`,
    "-i",
    identity,
    "-l",
    endpoint.user,
    "-p",
    String(endpoint.port),
    ...command,
    endpoint.host,
  ];
};

/** What a failed `ssh` said, as the user can act on it. */
export const explain = (host: string, stderr: string): SshFailed => {
  const said = (pattern: RegExp) => pattern.test(stderr);
  if (said(/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/)) {
    return new SshFailed({
      host,
      problem: "host-key",
      message: `SSH doesn't know ${host}'s host key yet, or it changed. Run \`ssh ${destination(host).join(" ")}\` once in a terminal and check the fingerprint it shows, then try again.`,
    });
  }
  if (said(/Permission denied|Too many authentication failures/)) {
    return new SshFailed({
      host,
      problem: "auth",
      message: `${host} refused your SSH key. Make sure \`ssh ${destination(host).join(" ")}\` signs in without a password prompt, with a key in your agent or SSH config, then try again.`,
    });
  }
  if (said(/Could not resolve hostname|Name or service not known/)) {
    return new SshFailed({
      host,
      problem: "unknown-host",
      message: `SSH can't find ${host}. Use a host from your SSH config, or user@address.`,
    });
  }
  if (said(/Connection refused|timed out|No route to host|Network is unreachable/)) {
    return new SshFailed({
      host,
      problem: "unreachable",
      message: `${host} doesn't answer on SSH. Check it is on and reachable, then try again.`,
    });
  }
  return new SshFailed({
    host,
    problem: "lost",
    message: `The SSH connection to ${host} ended before the step finished. Try again; what already finished there is kept.`,
  });
};

const OUTPUT_LIMIT = 4 * 1024 * 1024;

export interface Ran {
  readonly stdout: string;
}

/**
 * Runs `remote` there through the user's own `ssh`, its config, keys and agent.
 * Exit 3 is the remote script refusing a step; its words come back as `refused`.
 */
export const run = (
  target: Target,
  remote: string,
  stdin?: Uint8Array,
): Effect.Effect<Ran, SshFailed> =>
  Effect.callback<Ran, SshFailed>((resume, signal) => {
    const host = label(target);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("ssh", [...args(target, []), remote], {
        stdio: ["pipe", "pipe", "pipe"],
        signal,
      });
    } catch (error) {
      resume(
        Effect.fail(
          new SshFailed({
            host,
            problem: "unreachable",
            message: `Couldn't run ssh: ${error instanceof Error ? error.message : String(error)}`,
          }),
        ),
      );
      return;
    }
    const out: Array<Buffer> = [];
    const err: Array<Buffer> = [];
    let size = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= OUTPUT_LIMIT) out.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (err.reduce((total, each) => total + each.length, 0) < 65536) err.push(chunk);
    });
    child.on("error", (error) =>
      resume(
        Effect.fail(
          new SshFailed({
            host,
            problem: "unreachable",
            message: `Couldn't run ssh: ${error.message}`,
          }),
        ),
      ),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin === undefined ? undefined : Buffer.from(stdin));
    child.on("close", (code) => {
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      if (code === 0) return resume(Effect.succeed({ stdout }));
      const refused = /^refused (\S+) (.*)$/m.exec(stderr);
      if (code === 3 && refused !== null) {
        return resume(
          Effect.fail(
            new SshFailed({
              host,
              problem: "refused",
              reason: refused[1] ?? "other",
              message: `${host} ${refused[2] ?? "refused the step."}`,
            }),
          ),
        );
      }
      if (code === 255) {
        const problem = explain(host, stderr);
        if (
          typeof target !== "string" &&
          (problem.problem === "host-key" || problem.problem === "auth")
        ) {
          return resume(
            Effect.fail(
              new SshFailed({
                host,
                problem: problem.problem,
                message:
                  "SSH could not verify the cloud machine or its access key. Check the resource and reconnect.",
              }),
            ),
          );
        }
        return resume(Effect.fail(problem));
      }
      const last = stderr.trim().split("\n").at(-1) ?? "";
      resume(
        Effect.fail(
          new SshFailed({
            host,
            problem: "refused",
            reason: "failed",
            message: `A step failed on ${host}${last === "" ? "" : `: ${last.slice(0, 300)}`}`,
          }),
        ),
      );
    });
  });

/** Ends the connection SSH keeps to `host` for our calls, if one is open. */
export const closeShared = (host: Host) =>
  Effect.promise(
    () =>
      new Promise<void>((done) => {
        const child = spawn("ssh", args(host, ["-O", "exit"]), { stdio: "ignore" });
        child.on("error", () => done());
        child.on("close", () => done());
      }),
  );
