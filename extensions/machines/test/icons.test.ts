import * as NodeFS from "node:fs";

import { expect, it } from "vite-plus/test";

interface MachineIcons {
  readonly here: () => string;
  readonly linked: (name: string) => string;
  readonly setHere: (machine: { machine: string; detected?: string }) => void;
  readonly readLinks: () => void;
  readonly answers: (name: string) => void;
  readonly receive: (frame: { id: string; result: unknown }) => boolean;
}

const source = new URL("../../../apps/app/views/shell/machine-icons.js", import.meta.url);

/** The view module as the app loads it, with the calls it makes and what the setting holds. */
const load = (chosen: Record<string, string>) => {
  const module: { exports?: (options: object) => MachineIcons } = {};
  new Function("module", NodeFS.readFileSync(source, "utf8"))(module);
  const calls: Array<{ id: string; command: string; input: unknown }> = [];
  const icons = module.exports!({
    chosen: () => chosen,
    invoke: (command: string, input: unknown) => {
      const id = String(calls.length);
      calls.push({ id, command, input });
      return id;
    },
  });
  return { icons, calls };
};

const links = {
  links: [
    { name: "pc", machine: "pc-id", level: "full-access" },
    { name: "box", machine: "box-id", level: "full-access" },
  ],
};

it("shows the icon chosen for a machine even while it is away, or else what it was detected as", () => {
  const { icons, calls } = load({ "pc-id": "workstation" });
  icons.setHere({ machine: "mac-id", detected: "laptop" });
  icons.answers("box");
  icons.readLinks();
  icons.receive({ id: calls[0]!.id, result: links });

  expect(icons.here()).toBe("laptop");
  expect(icons.linked("pc")).toBe("workstation");
  expect(icons.linked("box")).toBe("machines");
  expect(calls.slice(1).map(({ input }) => input)).toEqual([
    { machine: "box-id", command: "machines.status" },
  ]);
  icons.receive({ id: calls[1]!.id, result: { output: { detected: "server" } } });
  expect(icons.linked("box")).toBe("servers");
});
