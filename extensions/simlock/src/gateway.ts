// Which models and phones are offered follows T3 Code's apps/server/src/device/SimlockDeviceHost.ts.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as NodeCrypto from "node:crypto";

import type { Pool } from "@unblock/extension-device/source";

const ANSWER_MOST = 15_000;
/** Longer than the gateway itself waits for a free device. */
const LEASE_MOST = 7 * 60_000;
const CATALOG_KEPT = 60_000;
const NEEDED = ["stream", "input", "agent-device"] as const;
const LEASABLE = new Set(["ready", "leased", "reclaiming"]);

export interface Account {
  readonly url: string;
  readonly token: string;
}

interface Catalog {
  readonly platforms: ReadonlyArray<{
    readonly platform: string;
    readonly modelRuntimes?: Readonly<Record<string, ReadonlyArray<string>>>;
    readonly modelClasses?: Readonly<Record<string, string>>;
    readonly modelWorkers?: Readonly<Record<string, ReadonlyArray<string>>>;
    readonly virtualDevices?: false;
  }>;
}

interface Status {
  readonly daemon?: { readonly mode?: string };
  readonly devices?: ReadonlyArray<{
    readonly spec: {
      readonly platform: string;
      readonly model: string;
      readonly osVersion: string;
    };
    readonly state: string;
    readonly physical?: boolean;
    readonly class?: string;
    readonly workerId?: string;
  }>;
  readonly workers?: ReadonlyArray<{
    readonly id: string;
    readonly connection: string;
    readonly drained: boolean;
    readonly capabilities?: ReadonlyArray<{ readonly name: string; readonly state: string }>;
  }>;
}

export interface Model extends Pool.Model {
  readonly model: string;
  /** The version of a phone's own system. Two phones of one model can differ in it. */
  readonly version?: string;
}

export interface Lease {
  readonly id: string;
  readonly platform: Model["platform"];
  /** What each request to agent-device says to mean this device. */
  readonly target: Readonly<Record<string, string>>;
}

export class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const isPlatform = (platform: string): platform is Model["platform"] =>
  platform === "ios" || platform === "android";
const isHandheld = (kind: string | undefined) =>
  kind === undefined || kind === "phone" || kind === "tablet";
const isUsable = (worker: NonNullable<Status["workers"]>[number]) =>
  worker.connection === "connected" && !worker.drained;

/** The models a worker can make now. Watches, TVs and cars are of no use here. */
export const virtualOf = ({ platforms }: Catalog): ReadonlyArray<Model> =>
  platforms.flatMap(({ platform, modelRuntimes = {}, modelClasses, modelWorkers, ...rest }) =>
    !isPlatform(platform) || rest.virtualDevices === false
      ? []
      : Object.entries(modelRuntimes)
          .filter(
            ([model, runtimes]) =>
              runtimes.length > 0 &&
              modelWorkers?.[model]?.length !== 0 &&
              isHandheld(modelClasses?.[model]),
          )
          .map(([model]) => ({
            id: `simlock:${platform}:${model}`,
            name: model,
            platform,
            kind: platform === "ios" ? "simulator" : "emulator",
            model,
          })),
  );

/** One entry for each model and version of the phones that can be lent now. */
export const phonesOf = ({ devices = [], workers }: Status): ReadonlyArray<Model> => {
  const usable = new Set(workers?.filter(isUsable).map(({ id }) => id));
  const phones = new Map<string, Model>();
  for (const { spec, state, physical, workerId, class: kind } of devices) {
    const { platform, model, osVersion } = spec;
    if (physical !== true || !isPlatform(platform) || !isHandheld(kind)) continue;
    if (!LEASABLE.has(state) || (workerId !== undefined && !usable.has(workerId))) continue;
    const id = `simlock:${platform}@${osVersion}:${model}`;
    phones.set(id, {
      id,
      name: `${model} (${platform === "ios" ? "iOS" : "Android"} ${osVersion})`,
      platform,
      kind: "phone",
      model,
      version: osVersion,
    });
  }
  return [...phones.values()];
};

export type Gateway = ReturnType<typeof make>;

const turnOn = (program: string, name: string) =>
  `${program} config set capabilities.${name}.enabled true`;

const leasePath = (id: string) => `/v1/leases/${encodeURIComponent(id)}`;

/** A Simlock gateway as one agent token sees it. */
export const make = ({ url, token }: Account) => {
  const { host } = new URL(url);
  const base = url.replace(/\/+$/, "");
  const headers = { authorization: `Bearer ${token}` };

  const send = async (path: string, init: RequestInit = {}) => {
    const answer = await fetch(`${base}${path}`, {
      // The token is for this address alone.
      redirect: "error",
      signal: AbortSignal.timeout(ANSWER_MOST),
      ...init,
      headers: { ...headers, "content-type": "application/json" },
    }).catch((error: unknown) => {
      if (init.signal?.aborted === true) throw error;
      throw new Error(`${host} can't be reached.`);
    });
    const body: unknown = await answer.json().catch(() => undefined);
    return { status: answer.status, ok: answer.ok, body };
  };
  const ask = async <A>(path: string, init?: RequestInit) => {
    const { status, ok, body } = await send(path, init);
    if (status === 401 || status === 403) {
      throw new Refused(status, `${host} refused the agent token.`);
    }
    if (!ok) throw new Refused(status, `${host} answered ${status}.`);
    if (body === undefined) throw new Error(`${host} isn't a Simlock gateway.`);
    return body as A;
  };

  /** Checks that the address and the token are good for lending devices. */
  const check = async () => {
    const { role } = await ask<{ readonly role?: string }>("/v1/identity").catch((error) => {
      if (error instanceof Refused && error.status === 404) {
        throw new Error(`${host} isn't a Simlock gateway.`);
      }
      throw error;
    });
    if (role !== "agent" && role !== "operator") {
      throw new Error("This token can't borrow devices. Make one with the agent role.");
    }
  };

  /** The commands that turn on what Unblock needs of the gateway and of its workers. */
  const missing = async () => {
    const { daemon, workers = [] } = await ask<Status>("/v1/status");
    const isServed = async (capability: (typeof NEEDED)[number]) => {
      const { status, body } = await send(
        capability === "agent-device" ? "/v1/agent-device/health" : `/v1/leases/none/${capability}`,
      );
      return status !== 404 || (body as { error?: unknown } | undefined)?.error !== undefined;
    };
    const served = await Promise.all(NEEDED.map(isServed));
    const connected = workers.filter(({ connection }) => connection === "connected");
    const isOff = (name: string) =>
      connected.length > 0 &&
      connected.every(
        ({ capabilities = [] }) =>
          !capabilities.some((each) => each.name === name && each.state !== "off"),
      );
    const program = daemon?.mode === "gateway" ? "simlock --gateway" : "simlock";
    return {
      gateway: NEEDED.filter((_, index) => !served[index]).map((name) => turnOn(program, name)),
      workers: NEEDED.filter(isOff).map((name) => turnOn("simlock", name)),
    };
  };

  let kept: { readonly at: number; readonly models: ReadonlyArray<Model> } | undefined;
  const models = async () => {
    if (kept !== undefined && Date.now() - kept.at < CATALOG_KEPT) return kept.models;
    const [catalog, status] = await Promise.all([
      ask<Catalog>("/v1/catalog"),
      ask<Status>("/v1/status").catch(() => undefined),
    ]);
    const all = [...virtualOf(catalog), ...(status === undefined ? [] : phonesOf(status))];
    // One that lists nothing, or no phones, is usually waiting for its workers.
    if (all.length > 0 && status !== undefined) kept = { at: Date.now(), models: all };
    return all;
  };

  /**
   * Asks as agent-device does, since a token may hold only one lease it asked for over the
   * gateway's own route. The gateway takes back what was meant for a request that ended.
   */
  const lease = async (
    { model, platform, version }: Model,
    signal: AbortSignal,
  ): Promise<Lease> => {
    const id = NodeCrypto.randomBytes(16).toString("hex");
    const scope = { runId: `un-${id}`, leaseProvider: "proxy", clientId: "unblock", leaseId: id };
    const backend = `${platform}-instance`;
    const { status, body } = await send("/v1/agent-device/rpc", {
      method: "POST",
      signal: AbortSignal.any([signal, AbortSignal.timeout(LEASE_MOST)]),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "agent_device.lease.allocate",
        params: {
          ...scope,
          session: `un-${id}`,
          tenantId: "proxy",
          backend,
          platform,
          device: model,
          ...(version === undefined ? {} : { physical: true, osVersion: version }),
        },
      }),
    });
    const { result, error } = (body ?? {}) as {
      readonly result?: { readonly data?: { readonly lease?: { readonly deviceKey?: string } } };
      readonly error?: { readonly message?: string };
    };
    const deviceKey = result?.data?.lease?.deviceKey;
    if (deviceKey === undefined) {
      throw new Error(error?.message ?? `${host} answered ${status}.`);
    }
    return {
      id,
      platform,
      target: { ...scope, tenant: "proxy", leaseBackend: backend, deviceKey, platform },
    };
  };

  return {
    host,
    headers,
    check,
    missing,
    models,
    lease,
    agentDevice: { url: `${base}/v1/agent-device`, token },
    /** Whether the lease goes on. */
    renew: async (id: string) =>
      ask(`${leasePath(id)}/renew`, { method: "POST", body: "{}" }).then(
        () => true,
        (error: unknown) => !(error instanceof Refused && error.status === 404),
      ),
    end: async (id: string) => {
      await ask(leasePath(id), { method: "DELETE" }).catch((error: unknown) => {
        if (!(error instanceof Refused && error.status === 404)) throw error;
      });
    },
    screen: (id: string) => ({
      stream: `${base}${leasePath(id)}/stream`,
      input: `${base.replace(/^http/, "ws")}${leasePath(id)}/input`,
      headers,
    }),
  };
};
