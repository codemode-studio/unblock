import type { Caller } from "@unblock/contracts/caller";
import {
  type EnvironmentId,
  isListedThreadLineage,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@unblock/orchestration-contracts";
import { presentThreadShell } from "@unblock/orchestration-client-runtime/state/models";
import { backgroundWorkHoldsCompletion } from "@unblock/orchestration-shared/orchestrationV2PendingBackgroundWork";
import { Setting, Stream as UnblockStream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ShellStream from "./shell-stream.ts";

export const Category = Schema.Literals(["approval", "completed", "failed"]);
export type Category = typeof Category.Type;

export const Urgency = Schema.Literals(["normal", "time-sensitive"]);
export type Urgency = typeof Urgency.Type;

/** The desktop app plays these by name, from `apps/app/sounds/`. */
export const Sound = Schema.Literals([
  "none",
  "felt",
  "rise",
  "climb",
  "repeat",
  "denied",
  "uh-oh",
  "wilt",
  "sour",
]);
export type Sound = typeof Sound.Type;

const Position = Schema.Literals([
  "top-left",
  "top-center",
  "top-right",
  "bottom-left",
  "bottom-center",
  "bottom-right",
]);

export const Item = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ready") }),
  Schema.Struct({
    kind: Schema.Literal("notify"),
    id: Schema.String,
    category: Category,
    threadId: ThreadId,
    title: Schema.String,
    body: Schema.String,
    urgency: Urgency,
    sound: Schema.Boolean,
    tone: Schema.optional(Sound),
    onlyWhenUnfocused: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("dismiss"),
    id: Schema.String,
    threadId: ThreadId,
  }),
]);
export type Item = typeof Item.Type;

export const NotificationsStream = UnblockStream.make("threads.notifications", {
  title: "Thread notifications",
  description:
    "Live notification and dismissal events when a thread needs approval or input, completes a run, or fails.",
  access: "read",
  acceptsLinks: true,
  input: Schema.Struct({}),
  item: Item,
});

export const NotifyEnabled = Setting.make("threads.notifyEnabled", {
  title: "Desktop notifications",
  description: "Show native notifications for thread events.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "notifications",
    sectionKey: "section.notifications",
    sectionOrder: 10,
    order: 10,
    scopes: ["user"],
    labelKey: "setting.notifyEnabled.label",
    hintKey: "setting.notifyEnabled.hint",
    control: "switch",
  },
});

export const NotifyApprovals = Setting.make("threads.notifyApprovals", {
  title: "Notify on approvals and questions",
  description: "Notify when an agent pauses for approval or input.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "notifications",
    sectionKey: "section.notifications",
    sectionOrder: 10,
    order: 20,
    scopes: ["user"],
    labelKey: "setting.notifyApprovals.label",
    control: "switch",
  },
});

export const NotifyCompleted = Setting.make("threads.notifyCompleted", {
  title: "Notify when runs finish",
  description: "Notify when a thread finishes working.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "notifications",
    sectionKey: "section.notifications",
    sectionOrder: 10,
    order: 30,
    scopes: ["user"],
    labelKey: "setting.notifyCompleted.label",
    control: "switch",
  },
});

export const NotifyFailed = Setting.make("threads.notifyFailed", {
  title: "Notify when runs fail",
  description: "Notify when a thread run fails.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "notifications",
    sectionKey: "section.notifications",
    sectionOrder: 10,
    order: 40,
    scopes: ["user"],
    labelKey: "setting.notifyFailed.label",
    control: "switch",
  },
});

const soundSetting = (options: {
  readonly id: string;
  readonly title: string;
  readonly labelKey: string;
  readonly beside: Setting.Setting<boolean>;
  readonly order: number;
  readonly sound: Sound;
}) =>
  Setting.make(options.id, {
    title: options.title,
    description: "The sound that plays with this notification.",
    sync: true,
    schema: Sound,
    default: options.sound,
    ui: {
      page: "notifications",
      sectionKey: "section.notifications",
      sectionOrder: 10,
      order: options.order,
      scopes: ["user"],
      labelKey: options.labelKey,
      control: "sound",
      beside: options.beside.id,
      options: Sound.literals.map((value) => ({
        value,
        labelKey: `setting.notificationSound.option.${value}`,
      })),
    },
  });

export const ApprovalsSound = soundSetting({
  id: "threads.notifyApprovalsSound",
  title: "Sound for approvals and questions",
  labelKey: "setting.notifyApprovalsSound.label",
  beside: NotifyApprovals,
  order: 21,
  sound: "rise",
});

export const CompletedSound = soundSetting({
  id: "threads.notifyCompletedSound",
  title: "Sound for completed runs",
  labelKey: "setting.notifyCompletedSound.label",
  beside: NotifyCompleted,
  order: 31,
  sound: "felt",
});

export const FailedSound = soundSetting({
  id: "threads.notifyFailedSound",
  title: "Sound for failed runs",
  labelKey: "setting.notifyFailedSound.label",
  beside: NotifyFailed,
  order: 41,
  sound: "denied",
});

export const NotifySound = Setting.make("threads.notifySound", {
  title: "Play notification sound",
  description: "Play a sound with notifications.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "notifications",
    sectionKey: "section.notifications",
    sectionOrder: 10,
    order: 50,
    scopes: ["user"],
    labelKey: "setting.notifySound.label",
    control: "switch",
  },
});

export const NotifyOnlyWhenUnfocused = Setting.make("threads.notifyOnlyWhenUnfocused", {
  title: "Only when Unblock is unfocused",
  description: "Suppress desktop notifications while the Unblock window is focused.",
  sync: true,
  schema: Schema.Boolean,
  default: true,
  ui: {
    page: "notifications",
    sectionKey: "section.notifications",
    sectionOrder: 10,
    order: 60,
    scopes: ["user"],
    labelKey: "setting.notifyOnlyWhenUnfocused.label",
    hintKey: "setting.notifyOnlyWhenUnfocused.hint",
    control: "switch",
  },
});

export const ToastPosition = Setting.make("threads.toastPosition", {
  title: "Where notifications show in the window",
  description: "The edge of the window where notices such as Undo stack up.",
  sync: true,
  schema: Position,
  default: "bottom-right",
  ui: {
    page: "notifications",
    sectionKey: "section.inAppNotifications",
    sectionOrder: 20,
    order: 10,
    scopes: ["user"],
    labelKey: "setting.toastPosition.label",
    control: "select",
    options: Position.literals.map((value) => ({
      value,
      labelKey: `setting.toastPosition.option.${value}`,
    })),
  },
});

export const declareSettings = Effect.gen(function* () {
  yield* Setting.declarePage({
    id: "notifications",
    titleKey: "page.notifications.title",
    icon: "bell",
    order: 40,
    scopes: ["user"],
    keywords: ["alerts", "desktop", "sound", "approvals", "runs", "toast", "position"],
  });
  yield* Setting.declare(NotifyEnabled);
  yield* Setting.declare(NotifyApprovals);
  yield* Setting.declare(NotifyCompleted);
  yield* Setting.declare(NotifyFailed);
  yield* Setting.declare(ApprovalsSound);
  yield* Setting.declare(CompletedSound);
  yield* Setting.declare(FailedSound);
  yield* Setting.declare(NotifySound);
  yield* Setting.declare(NotifyOnlyWhenUnfocused);
  yield* Setting.declare(ToastPosition);
});

interface Tracked {
  readonly approval: boolean;
  readonly input: boolean;
  readonly endedRunId: string | null;
}

const ENDED = new Set(["completed", "failed", "interrupted", "cancelled"]);

const trackedOf = (environmentId: EnvironmentId, shell: OrchestrationV2ThreadShell): Tracked => {
  const presented = presentThreadShell(environmentId, shell, null);
  return {
    approval: Boolean(presented.hasPendingApprovals),
    input: Boolean(presented.hasPendingUserInput),
    endedRunId: ENDED.has(shell.status) ? shell.latestRunId : null,
  };
};

const applyPatch = (
  current: OrchestrationV2ThreadShell,
  patch: Extract<OrchestrationV2ShellStreamItem, { readonly kind: "thread.patched" }>["patch"],
): OrchestrationV2ThreadShell => ({
  ...current,
  ...patch,
});

export const subscribe = (
  environmentId: EnvironmentId,
  settings: Setting.Settings["Service"],
  caller: Caller,
) => {
  const readPrefs = Effect.all({
    enabled: Setting.get(NotifyEnabled),
    approvals: Setting.get(NotifyApprovals),
    completed: Setting.get(NotifyCompleted),
    failed: Setting.get(NotifyFailed),
    sound: Setting.get(NotifySound),
    approvalsSound: Setting.get(ApprovalsSound),
    completedSound: Setting.get(CompletedSound),
    failedSound: Setting.get(FailedSound),
    onlyWhenUnfocused: Setting.get(NotifyOnlyWhenUnfocused),
  }).pipe(
    Effect.provideService(Setting.Settings, settings),
    Effect.orElseSucceed(() => ({
      enabled: true,
      approvals: true,
      completed: true,
      failed: true,
      sound: true,
      approvalsSound: ApprovalsSound.default,
      completedSound: CompletedSound.default,
      failedSound: FailedSound.default,
      onlyWhenUnfocused: true,
    })),
  );

  return Stream.unwrap(
    Effect.sync(() => {
      const shells = new Map<string, OrchestrationV2ThreadShell>();
      const tracked = new Map<string, Tracked>();
      let seq = 0;
      const emit = (item: Item): UnblockStream.Sequenced<Item> => ({
        sequence: ++seq,
        item,
      });

      const handleShell = (shell: OrchestrationV2ThreadShell) =>
        Effect.gen(function* () {
          shells.set(shell.id, shell);
          if (!isListedThreadLineage(shell.lineage))
            return [] as ReadonlyArray<UnblockStream.Sequenced<Item>>;

          const prev = tracked.get(shell.id);
          const next = trackedOf(environmentId, shell);
          tracked.set(shell.id, next);
          if (prev === undefined && ENDED.has(shell.status) && !next.approval && !next.input) {
            return [] as ReadonlyArray<UnblockStream.Sequenced<Item>>;
          }

          const out: Array<UnblockStream.Sequenced<Item>> = [];
          const prefs = yield* readPrefs;
          const title = shell.title || "Unblock";
          const approvalId = `approval:${shell.id}`;

          const wasWaiting = prev ? prev.approval || prev.input : false;
          const nowWaiting = next.approval || next.input;
          if (!wasWaiting && nowWaiting && prefs.enabled && prefs.approvals) {
            out.push(
              emit({
                kind: "notify",
                id: approvalId,
                category: "approval",
                threadId: shell.id,
                title,
                body: next.approval ? "Waiting for your approval" : "Waiting for your input",
                urgency: "time-sensitive",
                sound: prefs.sound && prefs.approvalsSound !== "none",
                tone: prefs.approvalsSound,
                onlyWhenUnfocused: prefs.onlyWhenUnfocused,
              }),
            );
          } else if (wasWaiting && !nowWaiting) {
            out.push(emit({ kind: "dismiss", id: approvalId, threadId: shell.id }));
          }

          const runId = shell.latestRunId;
          if (
            runId !== null &&
            runId !== prev?.endedRunId &&
            (shell.status === "completed" || shell.status === "failed")
          ) {
            if (shell.status === "failed" && prefs.enabled && prefs.failed) {
              out.push(
                emit({
                  kind: "notify",
                  id: `run:${shell.id}:${runId}`,
                  category: "failed",
                  threadId: shell.id,
                  title,
                  body: "Run failed",
                  urgency: "time-sensitive",
                  sound: prefs.sound && prefs.failedSound !== "none",
                  tone: prefs.failedSound,
                  onlyWhenUnfocused: prefs.onlyWhenUnfocused,
                }),
              );
            } else if (
              shell.status === "completed" &&
              !backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) &&
              prefs.enabled &&
              prefs.completed
            ) {
              out.push(
                emit({
                  kind: "notify",
                  id: `run:${shell.id}:${runId}`,
                  category: "completed",
                  threadId: shell.id,
                  title,
                  body: "Finished working",
                  urgency: "normal",
                  sound: prefs.sound && prefs.completedSound !== "none",
                  tone: prefs.completedSound,
                  onlyWhenUnfocused: prefs.onlyWhenUnfocused,
                }),
              );
            }
          }

          return out;
        });

      return ShellStream.subscribe({}, undefined, caller).pipe(
        Stream.mapEffect(({ item }) => {
          switch (item.kind) {
            case "snapshot": {
              shells.clear();
              tracked.clear();
              for (const shell of item.snapshot.threads) {
                shells.set(shell.id, shell);
                if (isListedThreadLineage(shell.lineage)) {
                  tracked.set(shell.id, trackedOf(environmentId, shell));
                }
              }
              return Effect.succeed<ReadonlyArray<UnblockStream.Sequenced<Item>>>([
                emit({ kind: "ready" }),
              ]);
            }
            case "thread.updated":
              return handleShell(item.thread);
            case "thread.patched": {
              const existing = shells.get(item.threadId);
              if (existing === undefined) {
                return Effect.succeed<ReadonlyArray<UnblockStream.Sequenced<Item>>>([]);
              }
              return handleShell(applyPatch(existing, item.patch));
            }
            case "thread.removed": {
              shells.delete(item.threadId);
              const prev = tracked.get(item.threadId);
              tracked.delete(item.threadId);
              if (prev && (prev.approval || prev.input)) {
                return Effect.succeed<ReadonlyArray<UnblockStream.Sequenced<Item>>>([
                  emit({
                    kind: "dismiss",
                    id: `approval:${item.threadId}`,
                    threadId: item.threadId,
                  }),
                ]);
              }
              return Effect.succeed<ReadonlyArray<UnblockStream.Sequenced<Item>>>([]);
            }
            default:
              return Effect.succeed<ReadonlyArray<UnblockStream.Sequenced<Item>>>([]);
          }
        }),
        Stream.flatMap((items) => Stream.fromIterable(items)),
      );
    }),
  );
};
