import { type ClaudeSettings } from "@unblock/orchestration-contracts";
import * as Provider from "@unblock/extension-threads/provider";
import { discoverClaudeSkills } from "@unblock/orchestration/provider/Drivers/ClaudeSkills";
import * as Effect from "effect/Effect";

import { claudeHostEnvironment } from "./environment.ts";

const GOAL = {
  name: "goal",
  description: "Keep working toward a goal until it is done",
};

export const offeredBy = (settings: ClaudeSettings, folder: string | undefined) =>
  Effect.gen(function* () {
    const { environment, homePath } = yield* claudeHostEnvironment(settings.homePath);
    const skills = yield* discoverClaudeSkills({ ...settings, homePath }, folder, environment);
    return Provider.offeredFrom({ skills, slashCommands: [GOAL] });
  });
