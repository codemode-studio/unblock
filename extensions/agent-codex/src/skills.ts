import * as NodeOS from "node:os";

import * as Provider from "@unblock/extension-threads/provider";
import type { CodexSettings } from "@unblock/orchestration-contracts";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { makeCodexSkillsProbe } from "@unblock/orchestration/provider/CodexProvider";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";

import { codexHostEnvironment } from "./environment.ts";

const GOAL = { name: "goal", description: "Keep working toward a goal until it is done" };

/** Reads skills from one Codex, kept a while for the next folder. */
export const make = Effect.map(
  makeCodexSkillsProbe(),
  (probe) => (settings: CodexSettings, folder: string | undefined) =>
    Effect.gen(function* () {
      const { environment, homePath } = yield* codexHostEnvironment(settings.homePath);
      const skills = yield* probe({
        binaryPath: expandHomePath(settings.binaryPath, yield* HostProcess.HomeDirectory),
        homePath,
        launchArgs: settings.launchArgs,
        cwd: folder ?? NodeOS.homedir(),
        environment,
      });
      return Provider.offeredFrom({ skills, slashCommands: [GOAL] });
    }),
);
