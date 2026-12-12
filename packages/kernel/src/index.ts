import * as Layer from "effect/Layer";

import * as Commands from "./Commands.ts";
import * as Credentials from "./Credentials.ts";
import * as Devices from "./Devices.ts";
import * as ExtensionHost from "./ExtensionHost.ts";
import * as Http from "./Http.ts";
import * as Links from "./Links.ts";
import * as Registry from "./Registry.ts";
import * as Remote from "./Remote.ts";
import * as Rpc from "./Rpc.ts";
import * as Settings from "./Settings.ts";
import * as Store from "./Store.ts";
import * as Streams from "./Streams.ts";

export * as Commands from "./Commands.ts";
export * as Credentials from "./Credentials.ts";
export * as Devices from "./Devices.ts";
export * as ExtensionHost from "./ExtensionHost.ts";
export * as ExtensionLoader from "./ExtensionLoader.ts";
export * as Http from "./Http.ts";
export * as KernelProcess from "./KernelProcess.ts";
export * as Links from "./Links.ts";
export * as MachineIdentity from "./MachineIdentity.ts";
export * as McpTools from "./McpTools.ts";
export * as Registry from "./Registry.ts";
export * as Remote from "./Remote.ts";
export * as RemoteDialer from "./RemoteDialer.ts";
export * as RemoteListener from "./RemoteListener.ts";
export * as Rpc from "./Rpc.ts";
export * as Settings from "./Settings.ts";
export * as Store from "./Store.ts";
export * as Streams from "./Streams.ts";

/**
 * The whole kernel. The caller provides how extensions are found and loaded,
 * the file system, the SQL database, where settings, secrets and paired
 * devices are kept, this machine's identity, the protocol transport and the
 * caller its clients act as, the HTTP server it serves MCP on, how it
 * listens for remote devices, where links are kept and how other machines
 * are dialed, and the process it runs in.
 */
export const layer = Layer.mergeAll(Rpc.layer, Http.layer, Remote.layer).pipe(
  Layer.provideMerge(ExtensionHost.layer),
  Layer.provideMerge(Layer.mergeAll(Commands.layer, Streams.layer)),
  Layer.provideMerge(
    Layer.mergeAll(Store.layer, Settings.layer, Credentials.layer, Devices.layer, Links.layer),
  ),
  Layer.provideMerge(Registry.layer),
);
