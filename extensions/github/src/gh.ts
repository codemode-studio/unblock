import * as NodeChildProcess from "node:child_process";

import * as Provider from "@unblock/extension-source-control/Provider";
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
    { readonly code: number; readonly stdout: string; readonly missing: boolean },
    never
  >((resume) => {
    const child = NodeChildProcess.execFile(
      "gh",
      args,
      { env: environment(), timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        const missing = error !== null && "code" in error && error.code === "ENOENT";
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resume(Effect.succeed({ code, stdout: String(stdout), missing }));
      },
    );
    return Effect.sync(() => child.kill());
  });

const notInstalled = new Provider.Unavailable({
  reason:
    "GitHub's command gh is not installed. Install it from https://cli.github.com and run `gh auth login`, or save a token in source-control.token.",
});

const Status = Schema.fromJsonString(
  Schema.Struct({
    hosts: Schema.Record(
      Schema.String,
      Schema.Array(
        Schema.Struct({
          state: Schema.String,
          active: Schema.Boolean,
          host: Schema.String,
          login: Schema.String,
        }),
      ),
    ),
  }),
);

/** The accounts gh is signed in to on `host`, from `gh auth status --json hosts`. */
export const signedIn = (host: string) =>
  Effect.gen(function* () {
    const result = yield* run(["auth", "status", "--json", "hosts"]);
    if (result.missing) return yield* notInstalled;
    const status = yield* Schema.decodeEffect(Status)(result.stdout).pipe(Effect.option);
    return (Option.isSome(status) ? (status.value.hosts[host] ?? []) : [])
      .filter((account) => account.state === "success" && LOGIN.test(account.login))
      .map((account) => ({ login: account.login, active: account.active }));
  });

/** The token of `login` on `host`, asked of gh by name so its active account never matters. */
export const token = (host: string, login: string) =>
  Effect.gen(function* () {
    if (!HOST.test(host) || !LOGIN.test(login)) {
      return yield* new Provider.Unavailable({
        reason: `${login} on ${host} is not an account gh can name.`,
      });
    }
    const result = yield* run(["auth", "token", "--hostname", host, "--user", login]);
    if (result.missing) return yield* notInstalled;
    const value = result.stdout.trim();
    if (result.code !== 0 || value === "") {
      return yield* new Provider.Unavailable({
        reason: `gh is not signed in to ${login} on ${host}. Run \`gh auth login --hostname ${host}\` for that account, or choose another with source-control.chooseAccount.`,
      });
    }
    return Redacted.make(value);
  });
