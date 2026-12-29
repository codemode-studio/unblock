import { isIP } from "node:net";

import type * as Provider from "@unblock/extension-ssh/provider";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const SandboxId = Schema.String.check(
  Schema.isPattern(/^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/),
);
const Sandbox = Schema.Struct({
  id: SandboxId,
  name: Schema.String,
  state: Schema.String,
  access: Schema.optional(Schema.Literals(["owner", "use", "view"])),
  snapshots: Schema.optional(Schema.Boolean),
  ip: Schema.optional(Schema.NullOr(Schema.String)),
  sshEndpoint: Schema.optional(Schema.NullOr(Schema.String)),
  awakeSince: Schema.optional(Schema.NullOr(Schema.String)),
  dataExpiredAt: Schema.optional(Schema.NullOr(Schema.String)),
});
const ok = Schema.Literal(true);
const Page = Schema.Struct({
  ok,
  sandboxes: Schema.Array(Sandbox),
  pageInfo: Schema.optional(
    Schema.Struct({ hasMore: Schema.Boolean, nextCursor: Schema.NullOr(Schema.NonEmptyString) }),
  ),
});
const Details = Schema.Struct({ ok, sandbox: Sandbox });
const Account = Schema.Struct({ ok, user: Schema.Struct({ zeroDataRetention: Schema.Boolean }) });
const Action = Schema.Struct({ ok, id: SandboxId, status: Schema.NonEmptyString });
const Access = Schema.Struct({
  ok,
  success: Schema.optional(ok),
  machineIp: Schema.optional(Schema.NullOr(Schema.String)),
  sshEndpoint: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isPattern(/^[0-9.]+:[0-9]{1,5}$/))),
  ),
  sshUser: Schema.Literal("user"),
  hostKey: Schema.NonEmptyString,
});

const failure = (reason: string) => new Command.Failure({ reason });
const uncertain = () =>
  failure("Boat did not confirm the request. Refresh the sandbox status before trying again.");

const request = <A>(
  token: Redacted.Redacted<string>,
  path: string,
  schema: Schema.Decoder<A>,
  body?: object,
) =>
  Effect.gen(function* () {
    const { status, json } = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(`https://boat.dev/api/v1${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            Authorization: `Bearer ${Redacted.value(token)}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: "error",
          signal,
        });
        if (!response.ok) {
          await response.body?.cancel();
          return { status: response.status, json: undefined };
        }
        const data: unknown = await response.json();
        return { status: response.status, json: data };
      },
      catch: uncertain,
    });
    if (status === 401)
      return yield* failure("Boat rejected this session. Sign out and sign in again.");
    if (status === 403 && path === "/me") {
      return yield* failure(
        "Allow account access when signing in so Unblock can verify disk retention.",
      );
    }
    if (status === 403)
      return yield* failure(
        "Boat denied access. Check the permissions you granted for this sandbox.",
      );
    if (status === 404)
      return yield* failure("Boat could not find this sandbox. Refresh the list.");
    if (status === 409)
      return yield* failure("Boat refused the request in this state. Refresh the sandbox status.");
    if (status === 429)
      return yield* failure("Boat’s request limit was reached. Wait before refreshing.");
    return yield* Schema.decodeUnknownEffect(schema)(json).pipe(Effect.mapError(uncertain));
  });

const stateOf = (sandbox: typeof Sandbox.Type): Provider.Resource["state"] => {
  switch (sandbox.state) {
    case "ready":
    case "running":
    case "idle":
      return "running";
    case "archived":
      return sandbox.dataExpiredAt || sandbox.snapshots === false ? "unavailable" : "stopped";
    case "init":
    case "provisioning":
    case "provisioned":
    case "cloning":
      return "starting";
    case "archiving":
      return "stopping";
    default:
      return "unavailable";
  }
};

const address = (ip?: string | null, endpoint?: string | null) => {
  const [host, portText] = endpoint?.split(":") ?? [ip, "22"];
  const port = Number(portText);
  return host && isIP(host) && Number.isInteger(port) && port > 0 && port <= 65535
    ? { host, port, user: "user" }
    : undefined;
};

const recoverable = (sandbox: typeof Sandbox.Type) =>
  sandbox.access === "owner" && sandbox.snapshots === true;

const list = Effect.fnUntraced(function* (
  token: Redacted.Redacted<string>,
  retention: Effect.Effect<boolean>,
) {
  const visible: (typeof Sandbox.Type)[] = [];
  const query = new URLSearchParams({ limit: "200", include: "awakeSince" });
  const seen = new Set<string>();
  while (true) {
    const { sandboxes, pageInfo } = yield* request(token, `/sandboxes?${query}`, Page);
    for (const sandbox of sandboxes) {
      if (sandbox.access !== "view") visible.push(sandbox);
    }
    if (!pageInfo?.hasMore) break;
    const cursor = pageInfo.nextCursor;
    if (!cursor || seen.has(cursor))
      return yield* failure("Boat returned an incomplete list. Refresh it.");
    query.set("cursor", cursor);
    seen.add(cursor);
  }
  const byName = Map.groupBy(visible, (row) => row.name);
  const keepsDisk =
    visible.some((row) => stateOf(row) === "running" && recoverable(row)) && (yield* retention);
  return visible.map((row) => ({
    ssh: address(row.ip, row.sshEndpoint),
    instance: row.awakeSince ?? undefined,
    canStop: keepsDisk && recoverable(row) && stateOf(row) === "running",
    id: row.id,
    name: byName.get(row.name)?.length === 1 ? row.name : `${row.name} (${row.id})`,
    state: stateOf(row),
  }));
});

const inspect = Effect.fnUntraced(function* (token: Redacted.Redacted<string>, id: string) {
  if (!Schema.is(SandboxId)(id)) return yield* failure("Choose a valid Boat sandbox.");
  const { sandbox } = yield* request(token, `/sandboxes/${id}?include=awakeSince`, Details);
  if (sandbox.id !== id || sandbox.access === "view") {
    return yield* failure("Check your access to this Boat sandbox and refresh the list.");
  }
  return sandbox;
});

const authorize = Effect.fnUntraced(function* (
  token: Redacted.Redacted<string>,
  id: string,
  key: string,
) {
  const sandbox = yield* inspect(token, id);
  if (stateOf(sandbox) !== "running") {
    return yield* failure("The Boat sandbox must be running before you can connect.");
  }
  const { machineIp, sshEndpoint, sshUser, hostKey } = yield* request(
    token,
    `/sandboxes/${id}/sshkey`,
    Access,
    { key },
  );
  const ssh = address(machineIp, sshEndpoint);
  if (!ssh) {
    return yield* failure(
      "Boat did not return a usable SSH address. Check the sandbox network settings.",
    );
  }
  return {
    ...ssh,
    user: sshUser,
    hostKey,
    ...(sandbox.awakeSince && { instance: sandbox.awakeSince }),
  };
});

const change = Effect.fnUntraced(function* (
  token: Redacted.Redacted<string>,
  id: string,
  action: "stop" | "resume",
) {
  const sandbox = yield* inspect(token, id);
  const state = stateOf(sandbox);
  if (action === "stop") {
    if (state === "stopped" || state === "stopping") return;
    if (state !== "running") return yield* failure("Choose a running Boat sandbox to stop.");
    if (!recoverable(sandbox)) {
      return yield* failure(
        "Unblock can only stop your own Boat sandboxes with snapshots enabled. Otherwise the disk may be erased.",
      );
    }
    const { user } = yield* request(token, "/me", Account);
    if (user.zeroDataRetention) {
      return yield* failure(
        "Stopping would erase this sandbox. Check zero data retention in Boat.",
      );
    }
  } else {
    if (state === "running" || state === "starting") return;
    if (state !== "stopped") return yield* failure("Choose a stopped Boat sandbox to resume.");
  }
  const result = yield* request(token, `/sandboxes/${id}/${action}`, Action, {});
  if (result.id !== id) return yield* uncertain();
});

export const make = (
  access: (
    action: Provider.Permission,
  ) => Effect.Effect<Redacted.Redacted<string>, Command.Failure>,
) => {
  const run = <A>(
    action: Provider.Permission,
    operation: (token: Redacted.Redacted<string>) => Effect.Effect<A, Command.Failure>,
  ) =>
    Effect.flatMap(access(action), (token) =>
      operation(token).pipe(
        Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.fail(uncertain()) }),
      ),
    );

  return {
    list: () =>
      run("canList", (token) =>
        list(
          token,
          access("canStop").pipe(
            Effect.flatMap((granted) => request(granted, "/me", Account)),
            Effect.map(({ user }) => !user.zeroDataRetention),
            Effect.catch(() => Effect.succeed(false)),
          ),
        ),
      ),
    authorize: (id: string, key: string) => run("canConnect", (token) => authorize(token, id, key)),
    stop: (id: string) => run("canStop", (token) => change(token, id, "stop")),
    resume: (id: string) => run("canResume", (token) => change(token, id, "resume")),
  };
};
