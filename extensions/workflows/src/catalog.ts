import type { AccessLevel } from "@unblock/contracts/caller";
import * as Schema from "effect/Schema";

import * as Workflow from "./workflow.ts";

export const TemplateId = Schema.Literals([
  "ship-release",
  "fix-bug",
  "update-dependencies",
  "land-stack",
  "second-opinion",
]);
export type TemplateId = typeof TemplateId.Type;

/** A template as a card and its setup page show it. */
export const Listed = Schema.Struct({
  id: TemplateId,
  category: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  symbol: Schema.String,
  /** What starts it unless someone picks otherwise. */
  trigger: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  /** The least it works at, and what it gets unless someone picks more. */
  accessMode: Workflow.Descriptor.fields.accessMode,
  /** Whether more than that level is of any use to it. */
  choosesAccess: Schema.Boolean,
  /** What each agent it needs a model for does. Two names take two different models. */
  models: Schema.Array(Schema.String),
  outline: Schema.Array(Workflow.StepOutline),
});
export type Listed = typeof Listed.Type;

interface Module {
  readonly outline: ReadonlyArray<Workflow.StepOutline>;
  readonly Settings: Schema.Codec<unknown, unknown>;
}

export interface Template extends Omit<Listed, "id" | "outline" | "accessMode"> {
  readonly accessMode: AccessLevel;
  /** The files of `templates/` it is made of, beside its own. */
  readonly files: ReadonlyArray<string>;
  /** The fields of its settings that hold `models`, in the same order. */
  readonly modelFields: ReadonlyArray<string>;
  readonly load: () => Promise<Module>;
}

export const templates: Record<TemplateId, Template> = {
  "ship-release": {
    category: "Releases",
    title: "Ship a release",
    summary: "Write the notes, ask you, tag, wait for CI and publish.",
    symbol: "globe",
    accessMode: "auto",
    choosesAccess: true,
    models: ["Model"],
    modelFields: ["model"],
    files: ["command.ts", "other-people.ts", "repository.ts", "settings.ts"],
    load: () => import("./templates/ship-release.ts"),
  },
  "fix-bug": {
    category: "Bugs",
    title: "Fix a reported bug",
    summary: "Reproduce it, fix it in a worktree and ask before merging.",
    symbol: "debug",
    trigger: { kind: "github.issueOpened" },
    accessMode: "auto",
    choosesAccess: true,
    models: ["Model"],
    modelFields: ["model"],
    files: ["command.ts", "other-people.ts", "pull-requests.ts", "repository.ts", "settings.ts"],
    load: () => import("./templates/fix-bug.ts"),
  },
  "update-dependencies": {
    category: "Maintenance",
    title: "Update dependencies",
    summary: "Take the safe updates, run the checks and open a pull request.",
    symbol: "update",
    trigger: { kind: "schedule", timeOfDay: "08:00", weekdays: [1] },
    accessMode: "auto",
    choosesAccess: true,
    models: ["Model"],
    modelFields: ["model"],
    files: ["command.ts", "other-people.ts", "pull-requests.ts", "repository.ts", "settings.ts"],
    load: () => import("./templates/update-dependencies.ts"),
  },
  "land-stack": {
    category: "Code review",
    title: "Land a stack",
    summary: "Merge each pull request in order, waiting for CI between them.",
    symbol: "merge",
    accessMode: "auto",
    choosesAccess: false,
    models: [],
    modelFields: [],
    files: ["command.ts", "other-people.ts", "pull-requests.ts", "repository.ts", "settings.ts"],
    load: () => import("./templates/land-stack.ts"),
  },
  "second-opinion": {
    category: "Code review",
    title: "Second opinion",
    summary: "Two agents review a change, and a third compares them.",
    symbol: "find",
    trigger: { kind: "github.reviewRequested" },
    accessMode: "auto-accept-edits",
    choosesAccess: false,
    models: ["First reviewer", "Second reviewer"],
    modelFields: ["first", "second"],
    files: ["command.ts", "other-people.ts", "pull-requests.ts", "repository.ts", "settings.ts"],
    load: () => import("./templates/second-opinion.ts"),
  },
};

export const list = async (): Promise<ReadonlyArray<Listed>> =>
  Promise.all(
    TemplateId.literals.map(async (id) => {
      const { load, files: _files, modelFields: _fields, ...template } = templates[id];
      return { id, ...template, outline: (await load()).outline };
    }),
  );
