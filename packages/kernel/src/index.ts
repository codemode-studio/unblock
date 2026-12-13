import * as Layer from "effect/Layer";

import * as Commands from "./commands.ts";
import * as Credentials from "./credentials.ts";
import * as Devices from "./devices.ts";
import * as ExtensionHost from "./extension-host.ts";
import * as Http from "./http.ts";
import * as Links from "./links.ts";
import * as Registry from "./registry.ts";
import * as Remote from "./remote.ts";
import * as Rpc from "./rpc.ts";
import * as Settings from "./settings.ts";
import * as Start from "./start.ts";
import * as Store from "./store.ts";
import * as Streams from "./streams.ts";

export * as Commands from "./commands.ts";
export * as Credentials from "./credentials.ts";
export * as Devices from "./devices.ts";
export * as ExtensionHost from "./extension-host.ts";
export * as ExtensionLoader from "./extension-loader.ts";
export * as Http from "./http.ts";
export * as KernelProcess from "./kernel-process.ts";
export * as Links from "./links.ts";
export * as MachineIdentity from "./machine-identity.ts";
export * as McpTools from "./mcp-tools.ts";
export * as Registry from "./registry.ts";
export * as Remote from "./remote.ts";
export * as RemoteDialer from "./remote-dialer.ts";
export * as RemoteListener from "./remote-listener.ts";
export * as Rpc from "./rpc.ts";
export * as Settings from "./settings.ts";
export * as Start from "./start.ts";
export * as Store from "./store.ts";
export * as Streams from "./streams.ts";

/**
 * The whole kernel. The caller provides how extensions are found and loaded,
 * the file system, the SQL database, where settings, secrets and paired
 * devices are kept, this machine's identity, the protocol transport and the
 * caller its clients act as, the HTTP server it serves MCP on, how it
 * listens for remote devices, where links are kept and how other machines
 * are dialed, and the process it runs in.
 */
export const layer = Start.stopsWaiting.pipe(
  Layer.provideMerge(Layer.mergeAll(Rpc.layer, Http.layer, Remote.layer)),
  Layer.provideMerge(ExtensionHost.layerStarting),
  Layer.provideMerge(Layer.mergeAll(Commands.layer, Streams.layer)),
  Layer.provideMerge(
    Layer.mergeAll(Store.layer, Settings.layer, Credentials.layer, Devices.layer, Links.layer),
  ),
  Layer.provideMerge(Layer.mergeAll(Registry.layer, Start.layer)),
);
