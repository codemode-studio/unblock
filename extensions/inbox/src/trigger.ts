import * as AutomationsTrigger from "@unblock/extension-automations/trigger";
import type { Calls } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type * as Engine from "./engine.ts";
import { type Item, listed } from "./model.ts";
import * as Source from "./source.ts";

export const TriggerEvent = Schema.Literals(["arrived", "updated", "any"]);
export type TriggerEvent = typeof TriggerEvent.Type;

const isKind = Schema.is(Source.Kind);
const isReason = Schema.is(Source.Reason);
const isState = Schema.is(Source.State);
const isTriggerEvent = Schema.is(TriggerEvent);

const ALLOWED_FIELDS = new Set([
  "id",
  "kind",
  "itemKind",
  "reason",
  "state",
  "repository",
  "project",
  "on",
]);

const invalid = (message: string) => Effect.fail(new AutomationsTrigger.Invalid({ message }));

const checked = Effect.fnUntraced(function* (
  trigger: AutomationsTrigger.Trigger,
): Effect.fn.Return<AutomationsTrigger.Trigger, AutomationsTrigger.Invalid> {
  for (const [key, value] of Object.entries(trigger)) {
    if (value !== undefined && !ALLOWED_FIELDS.has(key)) {
      return yield* invalid(
        `Unknown inbox.item trigger field ${key}. Allowed fields are itemKind, reason, state, repository, project and on.`,
      );
    }
  }
  const kept: Record<string, Schema.Json> = { id: trigger.id, kind: trigger.kind };
  if (trigger.itemKind !== undefined) {
    if (!isKind(trigger.itemKind)) {
      return yield* invalid("itemKind must be pull_request or issue.");
    }
    kept.itemKind = trigger.itemKind;
  }
  if (trigger.reason !== undefined) {
    if (!isReason(trigger.reason)) {
      return yield* invalid("reason must be review_requested, assigned, mentioned or authored.");
    }
    kept.reason = trigger.reason;
  }
  if (trigger.state !== undefined) {
    if (!isState(trigger.state)) {
      return yield* invalid("state must be open, closed, merged or draft.");
    }
    kept.state = trigger.state;
  }
  if (trigger.repository !== undefined) {
    if (
      typeof trigger.repository !== "string" ||
      trigger.repository.trim() !== trigger.repository ||
      trigger.repository.length === 0 ||
      trigger.repository.length > 200 ||
      /\s/.test(trigger.repository)
    ) {
      return yield* invalid(
        "repository must be a repository name without spaces, such as donnes/unblock.",
      );
    }
    kept.repository = trigger.repository;
  }
  if (trigger.project !== undefined) {
    if (
      typeof trigger.project !== "string" ||
      trigger.project.trim() !== trigger.project ||
      trigger.project.length === 0 ||
      trigger.project.length > 200
    ) {
      return yield* invalid("project must be a non-empty project id.");
    }
    kept.project = trigger.project;
  }
  if (trigger.on !== undefined) {
    if (!isTriggerEvent(trigger.on)) {
      return yield* invalid("on must be arrived, updated or any.");
    }
    kept.on = trigger.on;
  }
  return kept as AutomationsTrigger.Trigger;
});

const targetProjectOf = (armed: AutomationsTrigger.Armed): string | undefined => {
  if (typeof armed.trigger.project === "string") return armed.trigger.project;
  if (typeof armed.trigger.repository === "string") return undefined;
  return armed.projectId;
};

const itemMatches = (
  item: Item,
  projects: ReadonlyArray<string>,
  armed: AutomationsTrigger.Armed,
  targetProject: string | undefined,
): boolean => {
  if (item.goneAt !== null) return false;
  const { trigger } = armed;
  if (typeof trigger.itemKind === "string" && item.kind !== trigger.itemKind) return false;
  if (typeof trigger.reason === "string" && item.reason !== trigger.reason) return false;
  if (typeof trigger.state === "string" && item.state !== trigger.state) return false;
  if (
    typeof trigger.repository === "string" &&
    item.repository.toLowerCase() !== trigger.repository.toLowerCase()
  ) {
    return false;
  }
  if (targetProject !== undefined) {
    return projects.includes(targetProject) || item.project === targetProject;
  }
  return true;
};

export const matchChange = (
  armed: AutomationsTrigger.Armed,
  change: Engine.ItemChange,
): AutomationsTrigger.Firing | undefined => {
  const targetProject = targetProjectOf(armed);
  if (!itemMatches(change.item, change.projects, armed, targetProject)) return undefined;
  const matchedBefore =
    change.previous !== undefined &&
    itemMatches(change.previous, change.projects, armed, targetProject);
  const event: "arrived" | "updated" = matchedBefore ? "updated" : "arrived";
  const on = isTriggerEvent(armed.trigger.on) ? armed.trigger.on : "arrived";
  if (on !== "any" && on !== event) return undefined;
  const { item } = change;
  const project =
    targetProject !== undefined
      ? targetProject
      : change.projects.includes(armed.projectId)
        ? armed.projectId
        : item.project;
  return {
    automationId: armed.automationId,
    triggerId: armed.trigger.id,
    eventKey: `${item.id}@${item.updatedAt}:${item.reason}:${item.state}`,
    data: {
      event,
      id: item.id,
      ref: listed(item).ref,
      source: item.source,
      account: item.account,
      kind: item.kind,
      number: item.number,
      title: item.title,
      url: item.url,
      repository: item.repository,
      project,
      state: item.state,
      reason: item.reason,
      updatedAt: item.updatedAt,
    },
  };
};

const ProjectList = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      workspaceRoot: Schema.String,
    }),
  ),
});
const decodeProjectList = Schema.decodeUnknownOption(ProjectList);

export interface TriggerDependencies {
  readonly sources?: Effect.Effect<
    ReadonlyArray<{ readonly implementation: Source.Implementation }>
  >;
  readonly calls?: Calls.Calls["Service"];
}

export const make = (
  subscribeChanges: Effect.Effect<PubSub.Subscription<Engine.ItemChange>, never, Scope.Scope>,
  deps?: TriggerDependencies,
): {
  readonly descriptor: AutomationsTrigger.Descriptor;
  readonly implementation: AutomationsTrigger.Implementation;
} => ({
  descriptor: {
    kind: "inbox.item",
    title: "Inbox item",
    description:
      "When a pull request or issue arrives in the inbox or updates upstream. Optional filters: itemKind, reason, state, repository, project, and on (arrived, updated or any; defaults to arrived).",
    icon: "inbox",
    fields: [
      {
        name: "itemKind",
        defaultValue: "issue",
        label: "Type",
        kind: "select",
        emptyLabel: "Any",
        options: [
          { value: "pull_request", label: "Pull request" },
          { value: "issue", label: "Issue" },
        ],
      },
      {
        name: "reason",
        defaultValue: "assigned",
        label: "Reason",
        kind: "select",
        emptyLabel: "Any",
        options: [
          {
            value: "review_requested",
            label: "Review requested",
            replacedBy: "github.reviewRequested",
          },
          { value: "assigned", label: "Assigned" },
          { value: "mentioned", label: "Mentioned" },
          { value: "authored", label: "Authored" },
        ],
      },
      {
        name: "state",
        defaultValue: "open",
        label: "State",
        kind: "select",
        emptyLabel: "Any",
        options: [
          { value: "open", label: "Open" },
          { value: "merged", label: "Merged" },
          { value: "closed", label: "Closed" },
          { value: "draft", label: "Draft" },
        ],
      },
      {
        name: "repository",
        label: "Repository",
        kind: "select",
        emptyLabel: "Any repository",
        placeholder: "Search repositories (owner/repo)",
        dynamicOptions: true,
        allowCustom: true,
      },
    ],
  },
  implementation: {
    check: checked,
    options: ({ field, query }) => {
      if (field === "repository") {
        if (deps?.sources === undefined) return Effect.succeed({ options: [] });
        return Effect.gen(function* () {
          const all = yield* deps.sources!;
          const seen = new Set<string>();
          const options: Array<AutomationsTrigger.FieldOption> = [];
          const notes: Array<string> = [];
          for (const source of all) {
            if (source.implementation.repositories === undefined) continue;
            const res = yield* source.implementation
              .repositories(query)
              .pipe(
                Effect.catch(() => Effect.succeed<Source.RepositoryOptionsResult>({ options: [] })),
              );
            if (res.note !== undefined && res.note !== "") notes.push(res.note);
            for (const opt of res.options) {
              const key = opt.value.toLowerCase();
              if (seen.has(key)) continue;
              seen.add(key);
              options.push({
                value: opt.value,
                label: opt.label,
                ...(opt.description === undefined ? {} : { description: opt.description }),
              });
            }
          }
          return {
            options,
            ...(notes.length > 0 ? { note: notes[0] } : {}),
          };
        });
      }
      if (field === "project" && deps?.calls !== undefined) {
        return deps.calls.run("projects.list", {}, { who: "automation", level: "read-only" }).pipe(
          Effect.map((raw) => {
            const decoded = decodeProjectList(raw);
            if (Option.isNone(decoded)) return { options: [] };
            const needle = query?.trim().toLowerCase() ?? "";
            return {
              options: decoded.value.projects
                .filter(
                  (project) =>
                    needle === "" ||
                    project.title.toLowerCase().includes(needle) ||
                    project.workspaceRoot.toLowerCase().includes(needle),
                )
                .map((project) => ({
                  value: project.id,
                  label: project.title,
                  description: project.workspaceRoot,
                })),
            };
          }),
          Effect.catch(() => Effect.succeed({ options: [] })),
        );
      }
      return Effect.succeed({ options: [] });
    },
    follow: (armed, fire) =>
      Effect.gen(function* () {
        const current = yield* Ref.make<ReadonlyArray<AutomationsTrigger.Armed>>([]);
        const ready = yield* Deferred.make<void>();
        const subscription = yield* subscribeChanges;
        yield* armed.pipe(
          Stream.runForEach((list) =>
            Ref.set(current, list).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
          ),
          Effect.forkScoped,
        );
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runForEach((change) =>
            Effect.gen(function* () {
              yield* Deferred.await(ready);
              for (const each of yield* Ref.get(current)) {
                const firing = matchChange(each, change);
                if (firing !== undefined) yield* fire(firing);
              }
            }),
          ),
          Effect.forkScoped,
        );
      }),
  },
});
