import { once } from "node:events";

import type { LinkState } from "@unblock/contracts/link";
import type { ShortCode } from "@unblock/contracts/machine";
import * as CodeExchange from "@unblock/kernel/code-exchange";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import * as LocalNetwork from "../../../extensions/machines/src/local-network.ts";
import {
  connectWith,
  finished,
  invoke,
  listenOn,
  newHome,
  spawnUnblock,
  startKernel,
  status,
  un,
} from "./machines-kernel.ts";
import { terminating } from "./relay.ts";
import {
  codeState,
  devicesOf,
  hostile,
  link,
  listening,
  newKey,
  NOT_OPEN,
  other,
  share,
  typeAt,
  WRONG,
} from "./short-codes.ts";

const SLOW = { timeout: 60_000 };

describe("pairing two machines with a short code", () => {
  it(
    "links with the right code, once, and with a new code links the same machine again",
    SLOW,
    async () => {
      const [mac, pc] = await Promise.all([listening("mac"), startKernel("pc")]);
      const first = await share(mac);
      expect(await link(pc, mac.url, first.shortCode, "mac")).toBe("auto-accept-edits");
      expect(await link(pc, mac.url, first.shortCode)).toBe(NOT_OPEN);
      expect(await codeState(mac)).toBe("used, 0 wrong");
      const { machine } = await mac.run(status);
      const { links } = (await pc.run(invoke("machines.links", { refresh: true }))) as {
        readonly links: ReadonlyArray<LinkState>;
      };
      expect(links).toMatchObject([{ name: "mac", machine, level: "auto-accept-edits" }]);

      const again = await share(mac, "full-access");
      expect(await link(pc, mac.url, again.shortCode, "mac")).toBe("full-access");
      expect(await devicesOf(mac)).toEqual([expect.stringMatching(/: link at full-access$/)]);
    },
  );

  it(
    "cancels a code after five wrong tries from any device, and forgets it when the kernel restarts, but never the count",
    SLOW,
    async () => {
      const mac = await listening("mac");
      const { shortCode, link: invitation } = await share(mac);
      const same = newKey();
      const seen: Array<string | undefined> = [];
      for (const key of [same, same, newKey(), same, newKey()]) {
        expect(await typeAt(mac.url, other(shortCode), key)).toBe(WRONG);
        await expect.poll(() => codeState(mac)).not.toBe(seen.at(-1) ?? "open, 0 wrong");
        seen.push(await codeState(mac));
      }
      expect(seen).toEqual([
        "open, 1 wrong",
        "open, 2 wrong",
        "open, 3 wrong",
        "open, 4 wrong",
        "cancelled, 5 wrong",
      ]);
      expect(await typeAt(mac.url, shortCode)).toBe(NOT_OPEN);
      const pasted = await finished(
        spawnUnblock(newHome("paste"), ["connect", "-", "--as", "mac"], {
          input: `${invitation}\n`,
        }),
      );
      expect(pasted.stdout).toContain("Paired with");

      const next = await share(mac);
      const exited = once(mac.process, "exit");
      mac.process.kill();
      await exited;
      const restarted = await startKernel("mac", mac.home);
      await restarted.run(listenOn(0));
      const { listen } = await restarted.run(status);
      if (listen._tag !== "Listening") throw new Error("The restarted kernel isn't listening.");
      expect(await typeAt(listen.url, next.shortCode)).toBe(NOT_OPEN);
      expect(await codeState(restarted)).toBeUndefined();
    },
  );

  it("lets in one of two devices that type the right code at once", SLOW, async () => {
    const mac = await listening("mac");
    const { shortCode } = await share(mac);
    const race = await Promise.all([typeAt(mac.url, shortCode), typeAt(mac.url, shortCode)]);
    expect(race.toSorted()).toEqual([NOT_OPEN, "auto-accept-edits"]);
    expect(await devicesOf(mac)).toEqual(["visitor: client at auto-accept-edits"]);
  });

  it(
    "defeats someone in the middle who relays the right code between two sessions, and shows the owner the try",
    SLOW,
    async () => {
      const [mac, pc] = await Promise.all([listening("mac"), startKernel("pc")]);
      const { shortCode } = await share(mac);
      const middle = await terminating(mac.url, newKey());
      try {
        expect(await link(pc, middle.url, shortCode)).toBe(WRONG);
        const heard = Buffer.concat(middle.fromDevice).toString();
        expect(JSON.parse(heard)).toEqual({ _tag: "Code", start: expect.any(String) });
        expect(await devicesOf(mac)).toEqual([]);
        await expect.poll(() => codeState(mac)).toBe("open, 1 wrong");
        expect(await link(pc, mac.url, shortCode)).toBe("auto-accept-edits");
      } finally {
        await middle.close();
      }
    },
  );

  it(
    "gives a hostile machine one guess and nothing to test the code with, not even this one's name",
    SLOW,
    async () => {
      const pc = await startKernel("pc");
      const code = "K7M4QX" as ShortCode;
      const answers: Array<{ readonly start: string; readonly session: CodeExchange.Session }> = [];
      const machine = await hostile(async (line, session) => {
        const { start } = JSON.parse(line) as { readonly start: string };
        answers.push({ start, session });
        const { response } = await Effect.runPromise(
          CodeExchange.challenge(other(code), start, session),
        );
        return { _tag: "Challenge", response };
      });
      const old = await hostile(async () => ({
        _tag: "Refused",
        reason: "malformed",
        message: "",
      }));
      try {
        expect(await link(pc, machine.url, code)).toBe(WRONG);
        expect(machine.heard.map((line) => Object.keys(JSON.parse(line) as object))).toEqual([
          ["_tag", "start"],
        ]);
        const { links } = (await pc.run(invoke("machines.links"))) as {
          readonly links: ReadonlyArray<unknown>;
        };
        expect(links).toEqual([]);
        expect(await link(pc, old.url, code)).toBe(
          "That machine runs an older Unblock that can't take a code. Update it, or use its pairing link.",
        );
      } finally {
        machine.close();
        old.close();
      }
    },
  );

  it.skipIf(LocalNetwork.addresses().length === 0)(
    "prints the code from `un pair`, and takes one piped to `un connect` and `un link` in any case and spacing",
    SLOW,
    async () => {
      const [mac, pc] = await Promise.all([listening("mac", "0.0.0.0"), startKernel("pc")]);
      const url = mac.url.replace("0.0.0.0", "127.0.0.1");
      const printed = async () => {
        const { stdout } = await un(mac.home, "pair", "--level", "auto-accept-edits");
        return /instead: ([2-9A-Z]{3} [2-9A-Z]{3})$/m.exec(stdout)?.[1] ?? "";
      };
      const device = await connectWith(newHome("device"), url, (await printed()).toLowerCase());
      expect(device).toMatchObject({ code: 0, stdout: expect.stringContaining("Paired with") });
      const dashed = (await printed()).replace(" ", "-");
      const linked = await finished(
        spawnUnblock(pc.home, ["link", url, "--as", "mac"], { input: `${dashed}\n` }),
      );
      expect(linked).toMatchObject({
        code: 0,
        stdout: expect.stringContaining("Linked to mac at auto-accept-edits."),
      });
      const wrong = await connectWith(newHome("device"), url, "K7M 4QX");
      expect(wrong).toMatchObject({ code: 1, stderr: expect.stringContaining(NOT_OPEN) });
    },
  );
});
