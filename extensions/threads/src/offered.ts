import * as NodeFS from "node:fs/promises";

import { ProviderInstanceId, TrimmedNonEmptyString } from "@unblock/orchestration-contracts";
import * as Folders from "@unblock/extension-git/folders";
import { Command } from "@unblock/sdk";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { realFolder, refuse } from "./commands.ts";
import { reachedBy } from "./media.ts";
import * as Provider from "./provider.ts";

const WAITS = "20 seconds";

const Skills = Command.make("threads.skills", {
  title: "List an agent's skills and commands",
  description:
    "The skills an agent finds for work in folder, and the commands it takes. A message uses a skill as $name, and a command by starting with /name.",
  access: "read",
  expose: ["cli", "link"],
  acceptsLinks: true,
  input: Schema.Struct({
    instanceId: ProviderInstanceId.annotate({
      description: "The agent's id in threads.providers.",
    }),
    folder: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))),
  }),
  output: Provider.Offered,
});

type Skill = Provider.Offered["skills"][number];

/** `skill` with where its file really is, or without a path when `reached` leaves that out. */
const located = (
  { path, ...skill }: Skill,
  reached: Effect.Success<ReturnType<typeof reachedBy>>,
) =>
  path === undefined
    ? Effect.succeed(skill)
    : Effect.promise(() => NodeFS.realpath(path).catch(() => undefined)).pipe(
        Effect.map((real) =>
          real !== undefined &&
          (reached === "any" || reached.some((each) => Folders.isWithin(real, each)))
            ? { ...skill, path: real }
            : skill,
        ),
      );

/** What an agent offers a person writing to it, read where the thread works. */
export const register = Effect.fnUntraced(function* (
  folders: Folders.Implementation,
  offeredBy: (
    id: ProviderInstanceId,
  ) => Effect.Effect<NonNullable<Provider.Implementation["offered"]> | undefined>,
) {
  yield* Command.handle(Skills, ({ instanceId, folder }, caller) =>
    Effect.gen(function* () {
      const real = folder === undefined ? undefined : yield* realFolder(folder);
      const reached = yield* reachedBy(caller, folders);
      if (
        real !== undefined &&
        reached !== "any" &&
        !reached.some((each) => Folders.isWithin(real, each))
      ) {
        return yield* refuse(`This caller may not read ${folder}.`);
      }
      const read = yield* offeredBy(instanceId);
      if (read === undefined) return { skills: [], commands: [] };
      const offered = yield* read(real).pipe(
        Effect.timeout(WAITS),
        Effect.catchCause((cause) =>
          Effect.logWarning(`${instanceId} could not list its skills.`, Cause.squash(cause)).pipe(
            Effect.andThen(refuse("The agent’s skills could not be read. Try again.")),
          ),
        ),
      );
      return {
        ...offered,
        skills: yield* Effect.forEach(offered.skills, (skill) => located(skill, reached)),
      };
    }),
  );
});
