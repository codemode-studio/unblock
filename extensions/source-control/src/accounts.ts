import { Command, type ExtensionPoint, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Provider from "./provider.ts";

export const HostAccounts = Setting.make("source-control.accounts", {
  title: "Account on each code host",
  description:
    'The login Unblock acts as on each host, such as {"github.com": "donnes-personal"}. A host left out uses the account its command has active.',
  schema: Schema.Record(Schema.String, Schema.String),
  default: {},
  ui: {
    page: "accounts",
    sectionKey: "section.sourceControl",
    sectionOrder: 10,
    order: 20,
    scopes: ["user", "space"],
    labelKey: "setting.accounts.label",
    control: "string-record",
    emptyLabelKey: "setting.accounts.empty",
    countKey: "setting.accounts.count",
    sensitive: true,
    sensitiveLabelKey: "setting.accounts.sensitive",
    hidden: true,
  },
});

export const ProjectAccounts = Setting.make("source-control.projectAccounts", {
  title: "Account for a repository",
  description:
    'The login Unblock acts as for one repository, keyed by its identity, such as {"github.com/donnes/monodrive": "donnes-work"}. It outranks the host\'s account.',
  schema: Schema.Record(Schema.String, Schema.String),
  default: {},
  ui: {
    page: "accounts",
    sectionKey: "section.sourceControl",
    sectionOrder: 10,
    order: 30,
    scopes: ["user", "space", "project"],
    labelKey: "setting.projectAccounts.label",
    hintKey: "setting.projectAccounts.hint",
    control: "string-record",
    emptyLabelKey: "setting.projectAccounts.empty",
    countKey: "setting.projectAccounts.count",
    sensitive: true,
    sensitiveLabelKey: "setting.projectAccounts.sensitive",
    hidden: true,
  },
});

export const SavedToken = Setting.make("source-control.token", {
  title: "Saved token",
  description:
    "A token for one account on a host, for an account the host's command is not signed in to.",
  schema: Schema.Struct({
    host: Schema.String,
    login: Schema.String,
    token: Schema.optional(Setting.Secret),
  }),
  default: { host: "github.com", login: "" },
});

export type ProviderContribution = ExtensionPoint.Contribution<
  Provider.Descriptor,
  Provider.Implementation
>;

export const Chooser = Schema.Literals(["project", "host", "command", "saved"]);

export interface Chosen extends Provider.Account {
  readonly by: typeof Chooser.Type;
}

const unavailable = (error: Provider.Unavailable) => new Command.Failure({ reason: error.reason });

const readSetting = <A>(setting: Setting.Setting<A>) =>
  Setting.get(setting).pipe(Effect.orElseSucceed(() => setting.default));

const savedFor = (host: string, login: string | undefined) =>
  readSetting(SavedToken).pipe(
    Effect.map((saved) =>
      saved.token !== undefined &&
      saved.token.trim() !== "" &&
      saved.host === host &&
      saved.login !== "" &&
      (login === undefined || saved.login === login)
        ? { login: saved.login, token: Redacted.make(saved.token.trim()) }
        : undefined,
    ),
  );

/**
 * What the settings choose on `host`: the host's account, and whether any
 * repository there has one of its own, read without asking the host.
 */
export const chosenOn = (host: string) =>
  Effect.all({ projects: readSetting(ProjectAccounts), hosts: readSetting(HostAccounts) }).pipe(
    Effect.map(({ projects, hosts }) => ({
      host: hosts[host],
      repositories: Object.keys(projects).some((key) => key.startsWith(`${host}/`)),
    })),
  );

/** The login the settings choose for the repository keyed `key` on `host`, if any. */
export const chooseFor = (host: string, key: string) =>
  Effect.all({ projects: readSetting(ProjectAccounts), hosts: readSetting(HostAccounts) }).pipe(
    Effect.map(({ projects, hosts }) => projects[key] ?? hosts[host]),
  );

/** The token saved for `login` on `host` as it is when asked for, so a rotated or cleared one is never used. */
const savedToken = (host: string, login: string) =>
  savedFor(host, login).pipe(
    Effect.flatMap((saved) =>
      saved === undefined
        ? Effect.fail(
            new Provider.Unavailable({
              reason: `No token is saved for ${login} on ${host} any more. Save one in source-control.token, or choose another account with source-control.chooseAccount.`,
            }),
          )
        : Effect.succeed(saved.token),
    ),
  );

export const NO_ACCOUNT = "No account is signed in on";

/**
 * The account to act as on `host`, for the repository keyed `key` when there
 * is one: the repository's choice, then the host's, then the account the
 * host's command has active. A saved token acts for the login it was saved
 * for when that login is chosen, or when the host's command has no account.
 * A token is asked for on each use.
 */
export const choose = Effect.fnUntraced(function* (
  provider: ProviderContribution,
  host: string,
  key: string | undefined,
) {
  const settings = yield* Setting.Settings;
  const projects = yield* readSetting(ProjectAccounts);
  const hosts = yield* readSetting(HostAccounts);
  const byProject = key === undefined ? undefined : projects[key];
  const wanted = byProject ?? hosts[host];
  const savedAccount = (login: string, by: typeof Chooser.Type): Chosen => ({
    host,
    login,
    source: "saved",
    by,
    token: savedToken(host, login).pipe(Effect.provideService(Setting.Settings, settings)),
  });
  const commandAccount = (login: string, by: typeof Chooser.Type): Chosen => ({
    host,
    login,
    source: "command",
    by,
    token: provider.implementation.token(host, login),
  });
  if (wanted !== undefined) {
    const by = byProject !== undefined ? "project" : "host";
    const saved = yield* savedFor(host, wanted);
    return saved === undefined ? commandAccount(wanted, by) : savedAccount(saved.login, by);
  }
  const active = yield* provider.implementation.active(host).pipe(Effect.mapError(unavailable));
  if (active !== null) return commandAccount(active, "command");
  const saved = yield* savedFor(host, undefined);
  if (saved !== undefined) return savedAccount(saved.login, "saved");
  const command = provider.descriptor.command;
  return yield* new Command.Failure({
    reason: `${NO_ACCOUNT} ${host}.${command === undefined ? "" : ` Run \`${command} auth login --hostname ${host}\` in a terminal,`} or save a token in source-control.token.`,
  });
});
