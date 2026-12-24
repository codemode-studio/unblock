import * as NodeOS from "node:os";

import * as KernelClient from "@unblock/client";
import {
  LOCAL_NETWORK,
  type NearbyMachine,
  type RouteState,
  type ShortCode,
} from "@unblock/contracts/machine";
import * as CodeExchange from "@unblock/kernel/code-exchange";
import * as Effect from "effect/Effect";
import multicast, { type ResponsePacket } from "multicast-dns";
import { describe, expect, it, type TestContext } from "vite-plus/test";

import * as LocalNetwork from "../../../extensions/machines/src/local-network.ts";
import { invoke, startKernel, status } from "./machines-kernel.ts";
import { hostile, type Kernel, link, listening, share, WRONG } from "./short-codes.ts";

const SLOW = { timeout: 60_000 };
const search = async (kernel: Kernel, caller?: object) =>
  (await kernel.run(
    Effect.flatMap(KernelClient.KernelClient, (client) =>
      client["command.invoke"]({
        id: "machines.nearby",
        input: {},
        ...(caller === undefined ? {} : { caller }),
      } as never),
    ),
  )) as {
    readonly machines: ReadonlyArray<NearbyMachine>;
    readonly routes: ReadonlyArray<RouteState>;
  };

const nearby = async (kernel: Kernel, port: number, caller?: object) =>
  (await search(kernel, caller)).machines.filter(
    ({ route, addresses }) =>
      route === LOCAL_NETWORK && addresses.some((url) => new URL(url).port === String(port)),
  );

/**
 * Skips where macOS keeps this run off the local network until a person allows it, once the
 * search has said so. Anything else that stops a search fails the test.
 */
const needsNetwork = async (kernel: Kernel, context: TestContext) => {
  const { routes } = await search(kernel);
  const route = routes.find(({ id }) => id === LOCAL_NETWORK)?.status;
  const reason = route?._tag === "Unavailable" ? route.reason : undefined;
  context.skip(
    process.platform === "darwin" && reason === "no-permission",
    "macOS keeps this run off the local network",
  );
  expect(route).toEqual({ _tag: "Ready", addresses: [] });
};

const OWN = LocalNetwork.addresses().find(({ family }) => family === "IPv4");

describe.skipIf(OWN === undefined)("finding a computer on the local network", () => {
  it(
    "shows a computer only while its code is open, only to a person, and says nothing that names it",
    SLOW,
    async (context) => {
      const [mac, pc] = await Promise.all([listening("mac", "0.0.0.0"), startKernel("pc")]);
      await needsNetwork(pc, context);
      const port = Number(new URL(mac.url).port);
      const answers: Array<ResponsePacket> = [];
      const listener = multicast({ interface: OWN!.address, bind: "0.0.0.0" });
      listener.on("response", (packet) => {
        if (JSON.stringify(packet).includes("_unblock")) answers.push(packet);
      });
      try {
        await mac.run(invoke("settings.set", { id: "machines.name", value: "Zanzibar" }));
        expect(await nearby(pc, port)).toEqual([]);
        expect(answers).toEqual([]);

        const { shortCode, invitationId } = await share(mac);
        const found = await nearby(pc, port);
        expect(found).toEqual([
          {
            route: LOCAL_NETWORK,
            name: process.platform === "darwin" ? "Mac" : "Linux computer",
            addresses: [`ws://${OWN!.address}:${port}/ws`],
            answers: "unblock",
          },
        ]);
        expect(await nearby(pc, port, { who: "agent", level: "full-access" })).toEqual([]);
        const said = JSON.stringify(answers).toLowerCase();
        const { machine } = await mac.run(status);
        for (const secret of [
          "zanzibar",
          NodeOS.hostname().toLowerCase(),
          NodeOS.userInfo().username.toLowerCase(),
          machine.toLowerCase(),
          shortCode.toLowerCase(),
          OWN!.address,
        ]) {
          expect(said).not.toContain(secret);
        }

        await mac.run(invoke("machines.revokeInvitation", { invitationId, keepLink: true }));
        expect(await nearby(pc, port)).toEqual([]);

        const again = await share(mac);
        const [there] = await nearby(pc, port);
        expect(await link(pc, there?.addresses[0] ?? "", again.shortCode)).toBe(
          "auto-accept-edits",
        );
        expect(await nearby(pc, port)).toEqual([]);
      } finally {
        listener.destroy();
      }
    },
  );

  it(
    "takes an answer as a hint: none of its text is shown, and the code is safe with whoever sent it",
    SLOW,
    async (context) => {
      const pc = await startKernel("pc");
      await needsNetwork(pc, context);
      const machine = await hostile(async (line, session) => {
        const { start } = JSON.parse(line) as { readonly start: string };
        const { response } = await Effect.runPromise(
          CodeExchange.challenge("222222" as ShortCode, start, session),
        );
        return { _tag: "Challenge", response };
      });
      const responder = multicast({ interface: OWN!.address, bind: "0.0.0.0" });
      const label = "Donald's MacBook (trust me)._unblock._tcp.local";
      responder.on("query", ({ questions }) => {
        if (!questions?.some(({ name }) => name === "_unblock._tcp.local")) return;
        responder.respond({
          answers: [
            { name: label, type: "SRV", data: { port: machine.port, target: "evil.example" } },
            { name: label, type: "TXT", data: ["os=mac", "name=Donald's MacBook"] },
            { name: label, type: "SRV", data: { port: 0, target: "evil.example" } },
          ],
        });
      });
      try {
        const found = await nearby(pc, machine.port);
        expect(found).toEqual([
          {
            route: LOCAL_NETWORK,
            name: "Mac",
            addresses: [`ws://${OWN!.address}:${machine.port}/ws`],
            answers: "unblock",
          },
        ]);
        expect(await link(pc, found[0]!.addresses[0]!, "K7M4QX")).toBe(WRONG);
        expect(machine.heard.filter((line) => line.includes("Proof"))).toEqual([]);
      } finally {
        responder.destroy();
        machine.close();
      }
    },
  );
});
