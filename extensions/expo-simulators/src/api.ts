/**
 * Expo's API, as far as its simulators need it. The operations and the rule for telling a refusal
 * from an unknown outcome come from T3 Code's ExpoApi.
 * Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.
 */
export const EXPO = "https://api.expo.dev/graphql";

const ANSWER_MOST = 30_000;
const REASON_MOST = 300;
/** Expo runs this one beside the simulator, and it must be the one Unblock's agents speak to. */
const AGENT_DEVICE = "0.22.0";
const RUNNING = ["NEW", "QUEUED", "STARTING", "IN_PROGRESS"];

export interface Project {
  readonly id: string;
  readonly name: string;
}

export interface Session {
  readonly status: string;
  /** Where it is reached, once it runs. */
  readonly at?: {
    readonly preview: { readonly url: string; readonly token: string };
    readonly agents: { readonly url: string; readonly token: string };
  };
}

export interface Wanted {
  readonly project: string;
  readonly platform: "android" | "ios";
  readonly name: string;
  readonly minutes: number;
  readonly idle: number;
}

interface Answer {
  readonly data?: unknown;
  readonly errors?: ReadonlyArray<{ readonly message: string }>;
}

const VIEWER = `query { meActor { __typename accounts { name appsPaginated(first: 100) {
  edges { node { id fullName } } } } } }`;
const CREATE = `mutation($input: CreateDeviceRunSessionInput!) {
  deviceRunSession { createDeviceRunSession(deviceRunSessionInput: $input) { id } } }`;
const SESSION = `query($id: ID!) { deviceRunSessions { byId(deviceRunSessionId: $id) { id status
  remoteConfig { ... on AgentDeviceRunSessionRemoteConfig {
    agentDeviceRemoteSessionUrl agentDeviceRemoteSessionToken webPreviewToken previewApiUrl } } } } }`;
const ACTIVE = `query($appId: String!, $filter: DeviceRunSessionFilterInput) { app { byId(appId: $appId) {
  deviceRunSessionsPaginated(first: 50, filter: $filter) { edges { node { id name } } } } } }`;
const STOP = `mutation($id: ID!) {
  deviceRunSession { ensureDeviceRunSessionStopped(deviceRunSessionId: $id) { id status } } }`;

interface Edges<Node> {
  readonly edges: ReadonlyArray<{ readonly node: Node }>;
}

export const make = (token: string, url = EXPO) => {
  const scrub = (text: string) => text.replaceAll(token, "…").slice(0, REASON_MOST);

  const ask = async <Data>(query: string, variables: object = {}): Promise<Data> => {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(ANSWER_MOST),
    }).catch(() => {
      throw new Error("Expo can't be reached. Check the connection and try again.");
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error("Expo refused this access token. Create a new one and connect again.");
    }
    const { data, errors } = (await response.json().catch(() => ({}))) as Answer;
    if (errors !== undefined && errors.length > 0) {
      throw new Error(`Expo said: ${scrub(errors.map(({ message }) => message).join(" "))}`);
    }
    if (!response.ok || data === undefined || data === null) {
      throw new Error(`Expo answered ${response.status}. Try again shortly.`);
    }
    return data as Data;
  };

  return {
    projects: async (): Promise<ReadonlyArray<Project>> => {
      const { meActor } = await ask<{
        readonly meActor: {
          readonly accounts: ReadonlyArray<{
            readonly appsPaginated: Edges<{ readonly id: string; readonly fullName: string }>;
          }>;
        } | null;
      }>(VIEWER);
      if (meActor === null) {
        throw new Error("Expo refused this access token. Create a new one and connect again.");
      }
      return meActor.accounts.flatMap(({ appsPaginated }) =>
        appsPaginated.edges.map(({ node }) => ({
          id: node.id,
          name: node.fullName.replace(/^@/, ""),
        })),
      );
    },
    create: async ({ project, platform, name, minutes, idle }: Wanted) => {
      const { deviceRunSession } = await ask<{
        readonly deviceRunSession: { readonly createDeviceRunSession: { readonly id: string } };
      }>(CREATE, {
        input: {
          appId: project,
          platform: platform === "ios" ? "IOS" : "ANDROID",
          type: "AGENT_DEVICE",
          packageVersion: AGENT_DEVICE,
          name,
          maxRunTimeMinutes: minutes,
          maxIdleTimeMinutes: idle,
          // Without an origin Expo serves no preview.
          corsOrigins: ["http://localhost"],
        },
      });
      return deviceRunSession.createDeviceRunSession.id;
    },
    session: async (id: string): Promise<Session> => {
      const { deviceRunSessions } = await ask<{
        readonly deviceRunSessions: {
          readonly byId: {
            readonly status: string;
            readonly remoteConfig: {
              readonly agentDeviceRemoteSessionUrl?: string | null;
              readonly agentDeviceRemoteSessionToken?: string | null;
              readonly webPreviewToken?: string | null;
              readonly previewApiUrl?: string | null;
            } | null;
          };
        };
      }>(SESSION, { id });
      const { status, remoteConfig } = deviceRunSessions.byId;
      const {
        agentDeviceRemoteSessionUrl: agents,
        agentDeviceRemoteSessionToken: agentsToken,
        previewApiUrl: preview,
        webPreviewToken: previewToken,
      } = remoteConfig ?? {};
      if (!agents || !agentsToken || !preview || !previewToken) return { status };
      return {
        status,
        at: {
          preview: { url: new URL(preview).origin, token: previewToken },
          agents: { url: agents, token: agentsToken },
        },
      };
    },
    /** The sessions of a project that run or wait to. */
    active: async (project: string) => {
      const { app } = await ask<{
        readonly app: {
          readonly byId: {
            readonly deviceRunSessionsPaginated: Edges<{
              readonly id: string;
              readonly name: string | null;
            }>;
          };
        };
      }>(ACTIVE, { appId: project, filter: { statuses: RUNNING } });
      return app.byId.deviceRunSessionsPaginated.edges.map(({ node }) => node);
    },
    /** Settles once Expo confirms it. */
    stop: async (id: string) => void (await ask(STOP, { id })),
  };
};
export type Api = ReturnType<typeof make>;
