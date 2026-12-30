import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { invoke, repository, scripted, why } from "./scripted-kernel.ts";
import { computer, link, SLOW } from "./sync-kernels.ts";

const over = <A>(command: string, input: object) =>
  invoke<{ output: A }>("machines.call", { machine: "studio", command, input });

it(
  "switches and creates branches, groups a thread and asks for a new title on a linked machine, as far as the link reaches",
  SLOW,
  async () => {
    const [here, limited, studio] = await Promise.all([
      computer("macbook"),
      computer("limited"),
      computer("studio"),
    ]);
    await link(here, studio, "studio", "full-access");
    await link(limited, studio, "studio", "auto-accept-edits");
    const folder = repository(NodePath.join(studio.home, "monodrive"));
    const { threadId } = await studio.run(
      invoke<{ threadId: string }>("threads.create", {
        folder,
        workspace: { type: "folder" },
        modelSelection: scripted,
        accessMode: "full-access",
      }),
    );
    const refs = async () => {
      const { output } = await here.run(
        over<{ refs: ReadonlyArray<{ name: string; current: boolean }> }>("git.refs", { folder }),
      );
      return Object.fromEntries(output.refs.map(({ name, current }) => [name, current]));
    };

    const [main = ""] = Object.keys(await refs());
    await here.run(over("git.createBranch", { folder, name: "offline-queue", switch: true }));
    expect(await refs()).toEqual({ [main]: false, "offline-queue": true });
    await here.run(over("git.switch", { folder, name: main }));
    expect(await refs()).toEqual({ [main]: true, "offline-queue": false });

    const { output } = await here.run(
      over<{ group: { id: string; name: string } }>("threads.group", {
        threadId,
        group: { name: "Sync" },
      }),
    );
    expect(output.group.name).toBe("Sync");
    const left = await here.run(over("threads.group", { threadId, group: null }));
    expect(left.output).toEqual({ group: null });

    await here.run(over("threads.rename", { threadId, regenerate: true }));
    const switching = over("git.switch", { folder, name: "offline-queue" });
    expect(await limited.run(why(switching))).toContain("git.switch");
    expect(await refs()).toMatchObject({ [main]: true });
  },
);
