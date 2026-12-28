import { ExtensionId } from "@unblock/contracts/extension";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { place, type Placing, recover, standing } from "../src/placing.ts";
import type { Source } from "../src/updates.ts";
import { empty, ground, type Place } from "./ground.ts";

const id = Schema.decodeSync(ExtensionId)("cost");
const from = (url: string): Source => ({
  extension: id,
  url,
  ref: { kind: "branch", name: "main" },
  commit: "c",
  tree: "t",
});

interface Move {
  readonly was?: { readonly tree: string; readonly on: boolean; readonly url?: string };
  readonly crashed?: true;
  readonly to?: { readonly tree: string; readonly on: boolean; readonly url?: string };
}
const moves: Readonly<Record<string, Move>> = {
  "a new one": { to: { tree: "new", on: true } },
  "a new one that is off": { to: { tree: "new", on: false } },
  "a new one from Git": { to: { tree: "new", on: true, url: "a" } },
  "another version": { was: { tree: "old", on: true }, to: { tree: "new", on: true } },
  "another version, off": { was: { tree: "old", on: true }, to: { tree: "new", on: false } },
  "another version of one that is off": {
    was: { tree: "old", on: false },
    to: { tree: "new", on: true },
  },
  "another version of one that crashed": {
    was: { tree: "old", on: true },
    crashed: true,
    to: { tree: "new", on: true },
  },
  "another branch with the same files": {
    was: { tree: "old", on: true, url: "a" },
    to: { tree: "old", on: true, url: "b" },
  },
  "a removal": { was: { tree: "old", on: true, url: "a" } },
};

const CRASH = Symbol("crash");

/** A computer with `move.was` on it, and `move` on its way in. */
const prepare = ({ was, to, crashed }: Move) => {
  const at = empty();
  if (was !== undefined) {
    Object.assign(at, { head: was.tree, folder: was.tree, source: was.url });
    at.on = was.on && crashed !== true;
    at.running = at.on ? was.tree : undefined;
    if (crashed) at.crashed = { on: true };
  }
  at.staged = to?.tree;
  const placing: Placing = {
    extension: id,
    on: to?.on ?? false,
    title: "Update",
    ...(to && { tree: to.tree }),
    ...(to?.url === undefined ? {} : { source: from(to.url) }),
    was: {
      on: was?.on ?? false,
      crashed: crashed === true,
      ...(was && { tree: was.tree }),
      ...(was?.url === undefined ? {} : { source: from(was.url) }),
    },
  };
  return { at, placing };
};

/** What lasts, and what a person sees. */
const seen = ({ head, folder, source, on, crashed, placing, listed }: Place) => ({
  head,
  folder,
  source,
  on: folder === undefined ? false : on,
  crashed: folder === undefined ? undefined : crashed,
  placing,
  listed: [...listed],
});

/** Runs `effect` until the power goes just before step `end`, and answers whether it finished. */
const until = async (
  at: Place,
  move: Move,
  end: number,
  effect: (on: ReturnType<typeof ground>) => Effect.Effect<unknown, { readonly message: string }>,
  breaks = false,
) => {
  let steps = 0;
  const problems: Array<string> = [];
  const on = ground(
    at,
    (run) => Effect.suspend(() => (steps++ === end ? Effect.die(CRASH) : Effect.sync(run))),
    (tree, source) => {
      if (tree === "new" && move.to?.url !== undefined && source === undefined) {
        problems.push("code from Git loaded as the person's own");
      }
      if (tree === "old" && move.crashed) problems.push("the version that crashed ran again");
      if (tree === "old" && move.was?.on === false) problems.push("the version that is off ran");
      return breaks && tree === "new" ? "It is broken." : undefined;
    },
  );
  const exit = await Effect.runPromiseExit(effect(on));
  expect(problems).toEqual([]);
  return { finished: exit._tag === "Success", steps };
};

describe("putting a version in place", () => {
  it.each(Object.entries(moves))(
    "leaves %s wholly in place or not at all, whichever steps the power goes between",
    async (_, move) => {
      const whole = prepare(move);
      const before = seen(whole.at);
      const { steps } = await until(whole.at, move, -1, (on) => place(on, whole.placing));
      const after = seen(whole.at);
      expect(after).toMatchObject({ head: move.to?.tree, folder: move.to?.tree });
      expect(after.on).toBe(move.to?.on ?? false);

      const outcomes = new Set<string>();
      for (let first = 0; first <= steps; first++) {
        for (let second = -1; second < 12; second++) {
          const { at, placing } = prepare(move);
          await until(at, move, first, (on) => place(on, placing));
          for (const end of [second, -1]) {
            const note = at.placing;
            if (note !== undefined) await until(at, move, end, (on) => recover(on, note));
          }
          const now = seen(at);
          expect([before, after], `after steps ${first} and ${second}`).toContainEqual(now);
          outcomes.add(JSON.stringify(now));
        }
      }
      expect(outcomes.size).toBe(2);
    },
  );

  it.each(Object.entries(moves).filter(([, { to }]) => to?.on && to.tree === "new"))(
    "takes back %s when it doesn't start, through a crash too",
    async (_, move) => {
      const whole = prepare(move);
      const before = seen(whole.at);
      const { steps } = await until(whole.at, move, -1, (on) => place(on, whole.placing), true);
      expect(seen(whole.at)).toEqual(before);
      for (let first = 0; first < steps; first++) {
        const { at, placing } = prepare(move);
        await until(at, move, first, (on) => place(on, placing), true);
        const note = at.placing;
        if (note !== undefined) await until(at, move, -1, (on) => recover(on, note), true);
        expect(seen(at), `after step ${first}`).toEqual(before);
      }
    },
  );

  it.each([false, true])(
    "keeps one off that a person turns off at any step on its way in, when it breaks: %s",
    async (breaks) => {
      const starts = (tree: string) => (breaks && tree === "new" ? "It is broken." : undefined);
      let steps = Infinity;
      for (let when = 0; when < steps; when++) {
        const { at, placing } = prepare(moves["another version"]!);
        let step = 0;
        const on = ground(
          at,
          (run) =>
            Effect.sync(() => {
              if (step++ === when) Object.assign(at, { on: false, running: undefined });
              return run();
            }),
          starts,
        );
        await Effect.runPromise(place(on, placing));
        steps = step;
        expect(at, `turned off at step ${when}`).toMatchObject({ on: false, running: undefined });
      }
    },
  );

  it("leaves a folder that a person changed after the crash alone", async () => {
    const move = moves["another version"]!;
    const { at, placing } = prepare(move);
    await until(at, move, 5, (on) => place(on, placing));
    at.folder = "edited by hand";
    await until(at, move, -1, (on) => recover(on, placing));
    expect(at).toMatchObject({ folder: "edited by hand", head: "old", placing: undefined });
  });

  it("leaves a version that doesn't start again off for that, not by the person's choice", async () => {
    const move = moves["another version"]!;
    const { at, placing } = prepare(move);
    await until(at, move, 4, (on) => place(on, placing));
    at.folder = undefined;
    const on = ground(at, Effect.sync, () => "It is broken.");
    await Effect.runPromise(recover(on, placing));
    expect(at).toMatchObject({ folder: "old", on: false, crashed: { on: true } });
  });

  it("tells a removal only from what is neither recorded nor there, with no work under way", () => {
    const here = { recorded: true, folder: true, loaded: true, placing: false };
    const nothing = { recorded: false, folder: false, loaded: false, placing: false };
    expect([here, nothing].map(standing)).toEqual(["here", "none"]);
    expect([here, nothing].map((each) => standing({ ...each, placing: true }))).toEqual([
      "unclear",
      "unclear",
    ]);
    expect(standing({ ...here, folder: false })).toBe("unclear");
    expect(standing({ ...here, loaded: false })).toBe("unclear");
  });
});
