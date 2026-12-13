import * as NodeChildProcess from "node:child_process";

import * as Provider from "@unblock/extension-source-control/provider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * gh with nothing from the kernel's environment that could change which
 * account it reads or print what it holds: no token, host or debug variable,
 * and never a prompt.
 */
const environment = () => {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(?:GH|GITHUB)_/.test(name)) continue;
    env[name] = value;
  }
  return { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" };
};

const run = (args: ReadonlyArray<string>) =>
  Effect.callback<
    {
      readonly code: number;
      readonly stdout: string;
      readonly missing: boolean;
      readonly timedOut: boolean;
    },
    never
  >((resume) => {
    const child = NodeChildProcess.execFile(
      "gh",
      args,
      {
        env: environment(),
        timeout: 10_000,
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        const missing = error !== null && "code" in error && error.code === "ENOENT";
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        const timedOut = error !== null && error.killed === true;
        resume(Effect.succeed({ code, stdout: String(stdout), missing, timedOut }));
      },
    );
    return Effect.sync(() => child.kill("SIGKILL"));
  });

const notInstalled = new Provider.Unavailable({
  reason:
    "GitHub's command gh is not installed. Install it from https://cli.github.com and run `gh auth login`, or save a token in source-control.token.",
});

/** gh's answer to `args`, failing when gh is missing or gave none within ten seconds. */
const answer = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const result = yield* run(args);
    if (result.missing) return yield* notInstalled;
    if (result.timedOut) {
      return yield* new Provider.Unavailable({
        reason: `gh did not answer within ten seconds. Run \`gh ${args.join(" ")}\` in a terminal to see why.`,
      });
    }
    return result;
  });

const Status = Schema.fromJsonString(
  Schema.Struct({
    hosts: Schema.Record(
      Schema.String,
      Schema.Array(
        Schema.Struct({
          state: Schema.String,
          error: Schema.optional(Schema.String),
          active: Schema.Boolean,
          host: Schema.String,
          login: Schema.String,
        }),
      ),
    ),
  }),
);

/**
 * The accounts gh is signed in to on `host`, from `gh auth status --json hosts`,
 * which checks each one with GitHub.
 */
export const signedIn = (host: string) =>
  Effect.gen(function* () {
    const result = yield* answer(["auth", "status", "--json", "hosts"]);
    const status = yield* Schema.decodeEffect(Status)(result.stdout).pipe(Effect.option);
    const accounts = (Option.isSome(status) ? (status.value.hosts[host] ?? []) : []).filter(
      (account) => LOGIN.test(account.login),
    );
    const checked = accounts.filter((account) => account.state === "success");
    const failed = accounts.find((account) => account.state !== "success");
    if (checked.length === 0 && failed !== undefined) {
      return yield* new Provider.Unavailable({
        reason: `gh could not check its accounts on ${host}${failed.error === undefined ? "" : ` (${failed.error.trim()})`}. ${host} may be unreachable: try again, or run \`gh auth status\` in a terminal.`,
      });
    }
    return checked.map((account) => ({ login: account.login, active: account.active }));
  });

/** The login gh uses on `host` when none is named, from its config, without a request. */
export const active = (host: string) =>
  Effect.gen(function* () {
    if (!HOST.test(host)) return null;
    const result = yield* answer(["config", "get", "user", "--host", host]);
    const login = result.stdout.trim();
    return result.code === 0 && LOGIN.test(login) ? login : null;
  });

/** The token of `login` on `host`, asked of gh by name so its active account never matters. */
export const token = (host: string, login: string) =>
  Effect.gen(function* () {
    if (!HOST.test(host) || !LOGIN.test(login)) {
      return yield* new Provider.Unavailable({
        reason: `${login} on ${host} is not an account gh can name.`,
      });
    }
    const result = yield* answer(["auth", "token", "--hostname", host, "--user", login]);
    const value = result.stdout.trim();
    if (result.code !== 0 || value === "") {
      return yield* new Provider.Unavailable({
        reason: `gh is not signed in to ${login} on ${host}. Run \`gh auth login --hostname ${host}\` for that account, or choose another with source-control.chooseAccount.`,
      });
    }
    return Redacted.make(value);
  });
