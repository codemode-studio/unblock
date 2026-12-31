import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import * as Identity from "../src/identity.ts";
import * as Remote from "../src/remote.ts";
import { invoke, status } from "./machines-kernel.ts";

/** Runs commands on the kernel at `home` as the person at a phone paired there with full access. */
export const pairPhone = (home: string) =>
  Effect.gen(function* () {
    const { code } = (yield* invoke("machines.pair", { kind: "client", level: "full-access" })) as {
      code: string;
    };
    const { listen } = yield* status;
    const { client } = yield* Remote.connect({
      url: listen._tag === "Listening" ? listen.url : "",
      key: yield* Identity.load(NodePath.join(home, "phone.key")),
      pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
      open: { _tag: "Redeem", code, name: "phone" },
    });
    const kernel = Context.get(client, KernelClient.KernelClient);
    return (id: string, input: object) => kernel["command.invoke"]({ id, input });
  });
