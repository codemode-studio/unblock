import {
  Calls,
  Command,
  Extension,
  ExtensionPoint,
  Extensions,
  Machine,
  Secrets,
  Setting,
  Stream as SdkStream,
} from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CommandAction from "./command.ts";
import * as Commands from "./commands.ts";
import * as Engine from "./engine.ts";
import * as Kinds from "./kinds.ts";
import * as ThreadFinished from "./thread-finished.ts";
import * as Threads from "./threads.ts";
import * as Trigger from "./trigger.ts";
import * as Webhook from "./webhook.ts";

/** A kind another extension adds is named after it, so two never claim one name. */
const named = (kinds: ReadonlyArray<Engine.Kind>) =>
  kinds.filter(
    (kind) =>
      kind.extensionId === "automations" || kind.descriptor.kind.startsWith(`${kind.extensionId}.`),
  );

const MaxRunning = Setting.make("automations.maxRunning", {
  title: "Runs at once",
  description:
    "How many automation runs may be in flight at once across every automation. The rest wait as pending, in the order they came due.",
  schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  default: 4,
  ui: {
    page: "automations",
    sectionKey: "section.automations",
    sectionOrder: 10,
    order: 10,
    scopes: ["user", "machine"],
    labelKey: "setting.maxRunning.label",
    hintKey: "setting.maxRunning.hint",
    control: "integer",
  },
});

const WebhookHost = Setting.make("automations.webhookHost", {
  title: "Webhook bind host",
  description:
    "The address the loopback webhook listener binds when a webhook automation is enabled. Defaults to 127.0.0.1.",
  schema: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(255)),
  default: "127.0.0.1",
  ui: {
    page: "automations",
    sectionKey: "section.automations",
    sectionOrder: 10,
    order: 20,
    scopes: ["user", "machine"],
    labelKey: "setting.webhookHost.label",
    mono: true,
  },
});

const WebhookPort = Setting.make("automations.webhookPort", {
  title: "Webhook bind port",
  description:
    "The TCP port for incoming webhooks when a webhook automation is enabled. 0 chooses an available port automatically.",
  schema: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 })),
  default: 0,
  ui: {
    page: "automations",
    sectionKey: "section.automations",
    sectionOrder: 10,
    order: 30,
    scopes: ["user", "machine"],
    labelKey: "setting.webhookPort.label",
    control: "integer",
    zeroLabelKey: "setting.webhookPort.zero",
  },
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "automations",
      titleKey: "page.automations.title",
      icon: "automations",
      navGroupKey: "navGroup.workspace",
      order: 130,
      scopes: ["user", "machine"],
    });
    yield* Setting.declare(MaxRunning);
    yield* Setting.declare(WebhookHost);
    yield* Setting.declare(WebhookPort);
    const calls = yield* Calls.Calls;
    const machine = yield* Machine.Machine;
    const secrets = yield* Secrets.Secrets;
    const { started } = yield* Extensions.Extensions;
    const context = yield* Effect.context<Extension.Services>();

    const webhookBind = Effect.all({
      host: Setting.get(WebhookHost).pipe(
        Effect.orElseSucceed(() => WebhookHost.default),
        Effect.provideContext(context),
      ),
      port: Setting.get(WebhookPort).pipe(
        Effect.orElseSucceed(() => WebhookPort.default),
        Effect.provideContext(context),
      ),
    });
    const webhookBindChanges = Stream.unwrap(Setting.changes()).pipe(
      Stream.filter(
        ({ item }) =>
          item._tag === "Changed" &&
          (item.setting.id === WebhookHost.id || item.setting.id === WebhookPort.id),
      ),
      Stream.as(undefined),
      Stream.catch(() => Stream.empty),
      Stream.provideContext(context),
    );
    const webhooks = yield* Webhook.make({
      secrets,
      bind: webhookBind,
      bindChanges: webhookBindChanges,
    });

    const shellListed = ExtensionPoint.watch(SdkStream.point).pipe(
      Stream.map((all) => all.some((each) => each.descriptor.id === "threads.shell")),
      Stream.provideContext(context),
    );
    for (const kind of [
      Kinds.Schedule,
      ThreadFinished.make(calls, shellListed),
      webhooks,
      Kinds.Manual,
    ]) {
      yield* ExtensionPoint.contribute(Trigger.point, kind);
    }
    const kinds = ExtensionPoint.contributions(Trigger.point).pipe(
      Effect.map(named),
      Effect.provideContext(context),
    );

    const engine = yield* Deferred.make<Engine.Engine>();
    const isStream = (id: string) =>
      ExtensionPoint.descriptors(SdkStream.point).pipe(
        Effect.map((all) => all.some((each) => each.descriptor.id === id)),
        Effect.provideContext(context),
      );
    const commandNamed: CommandAction.Named = (id) =>
      ExtensionPoint.descriptors(Command.point).pipe(
        Effect.map((all) => all.find((each) => each.descriptor.id === id)?.descriptor),
        Effect.provideContext(context),
      );
    yield* Commands.register({
      engine,
      machine: machine.id,
      calls,
      kinds,
      named: commandNamed,
      isStream,
      webhooks,
    });
    yield* Effect.gen(function* () {
      yield* started;
      const ready = yield* Engine.make({
        threads: Threads.make(
          calls,
          ExtensionPoint.watch(Command.point).pipe(
            Stream.map((all) => all.some((each) => each.descriptor.id === "threads.wait")),
            Stream.provideContext(context),
          ),
        ),
        commands: CommandAction.make(calls, commandNamed),
        kinds,
        maxRunning: Setting.get(MaxRunning).pipe(
          Effect.orElseSucceed(() => MaxRunning.default),
          Effect.provideContext(context),
        ),
        kindChanges: ExtensionPoint.watch(Trigger.point).pipe(
          Stream.map(named),
          Stream.provideContext(context),
        ),
        beforeTriggersAdded: (automationId, triggers) =>
          Effect.forEach(
            triggers.filter((trigger) => trigger.kind === "webhook"),
            (trigger) =>
              webhooks
                .resetCredentials(automationId, trigger.id)
                .pipe(Effect.mapError((error) => new Engine.Refused({ message: error.message }))),
            { discard: true },
          ),
        afterTriggersRemoved: (automationId, triggers) =>
          Effect.forEach(
            triggers.filter((trigger) => trigger.kind === "webhook"),
            (trigger) =>
              webhooks
                .cleanup(automationId, trigger.id)
                .pipe(Effect.mapError((error) => new Engine.Refused({ message: error.message }))),
            { discard: true },
          ),
      });
      yield* ready.start;
      yield* Deferred.succeed(engine, ready);
    }).pipe(Effect.forkScoped);
  }),
});
