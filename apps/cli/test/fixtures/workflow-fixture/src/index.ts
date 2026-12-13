import * as NodeFS from "node:fs";

import * as Workflow from "@unblock/extension-workflows/Workflow";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const Counted = Schema.Struct({ counter: Schema.String });

/** Appends `name` to the counter file, so a test sees each time a step really ran. */
const count = (counter: string, name: string) =>
  Effect.sync(() => {
    NodeFS.appendFileSync(counter, `${name}\n`);
    return name;
  });

const steps = Workflow.define(
  "steps",
  { version: 1, accessMode: "auto-accept-edits", payload: Counted, returns: Schema.String },
  ({ counter }) =>
    Effect.gen(function* () {
      yield* Workflow.title("Counted steps");
      yield* Workflow.step("first", { returns: Schema.String }, count(counter, "first"));
      const go = yield* Workflow.wait("go", { returns: Schema.String });
      yield* Workflow.sleep("nap", "1 millis");
      const second = yield* Workflow.step(
        "second",
        { returns: Schema.String },
        count(counter, "second"),
      );
      return `${Option.getOrElse(go, () => "nothing")} then ${second}`;
    }),
);

const flaky = Workflow.define(
  "flaky",
  { version: 1, accessMode: "auto-accept-edits", payload: Counted, returns: Schema.String },
  ({ counter }) =>
    Effect.gen(function* () {
      yield* Workflow.step("before", { returns: Schema.String }, count(counter, "before"));
      return yield* Workflow.step(
        "flaky",
        { returns: Schema.String },
        Effect.flatMap(count(counter, "flaky"), () =>
          NodeFS.existsSync(`${counter}.ok`)
            ? Effect.succeed("recovered")
            : Effect.fail("the dependency is down"),
        ),
      );
    }),
);

const asks = Workflow.define(
  "asks",
  { version: 1, accessMode: "auto-accept-edits", payload: Counted, returns: Schema.String },
  ({ counter }) =>
    Effect.gen(function* () {
      const answer = yield* Workflow.ask("approve", {
        title: "Go on?",
        choices: ["yes", "no"],
      });
      const choice = Option.match(answer, {
        onNone: () => "none",
        onSome: (given) => given.choice,
      });
      yield* Workflow.step("after", { returns: Schema.String }, count(counter, `after ${choice}`));
      return choice;
    }),
);

const naps = Workflow.define(
  "naps",
  { version: 1, accessMode: "auto-accept-edits", payload: Counted, returns: Schema.String },
  ({ counter }) =>
    Effect.gen(function* () {
      yield* Workflow.sleep("long", "4 seconds");
      return yield* Workflow.step("woke", { returns: Schema.String }, count(counter, "woke"));
    }),
);

const echo = Workflow.define(
  "echo",
  {
    version: 1,
    accessMode: "auto-accept-edits",
    payload: Schema.Struct({ text: Schema.String, size: Schema.optional(Schema.Number) }),
    returns: Schema.Number,
  },
  ({ text, size }) =>
    Effect.gen(function* () {
      const echoed = yield* Workflow.step(
        "echo",
        { returns: Schema.String },
        Effect.succeed(size === undefined ? text : "x".repeat(size)),
      );
      yield* Workflow.ask("approve", {
        title: `Keep ${echoed.slice(0, 31_000)}?`,
        choices: ["yes", "no"],
        data: { text: echoed },
      });
      return echoed.length;
    }),
);

const throws = Workflow.define(
  "throws",
  { version: 1, accessMode: "auto-accept-edits", payload: Schema.Struct({}) },
  () =>
    Effect.gen(function* () {
      yield* Workflow.step("fine", { returns: Schema.Null }, Effect.succeed(null));
      throw new Error("the body broke");
    }),
);

const wrong = Workflow.define(
  "wrong",
  {
    version: 1,
    accessMode: "auto-accept-edits",
    payload: Schema.Struct({}),
    returns: Schema.Number,
  },
  () => Effect.succeed("not a number" as unknown as number),
);

const asksLater = Workflow.define(
  "asks-later",
  { version: 1, accessMode: "auto-accept-edits", payload: Counted, returns: Schema.String },
  () =>
    Effect.gen(function* () {
      yield* Workflow.wait("go", { returns: Schema.String });
      const answer = yield* Workflow.ask("approve", { title: "Go on?", choices: ["yes", "no"] });
      return Option.match(answer, { onNone: () => "none", onSome: (given) => given.choice });
    }),
);

const agent = Workflow.define(
  "agent",
  {
    version: 1,
    accessMode: "auto-accept-edits",
    payload: Schema.Struct({ project: Schema.String }),
    returns: Schema.String,
  },
  ({ project }) =>
    Effect.map(
      Workflow.agent("review", {
        brief: "Review what changed.",
        project,
        model: { instanceId: "scripted", model: "scripted-model" },
        workspace: { type: "root" },
      }),
      (reviewed) => reviewed.value,
    ),
);

const typed = Workflow.define(
  "typed",
  {
    version: 1,
    accessMode: "auto-accept-edits",
    payload: Schema.Struct({ project: Schema.String }),
    returns: Schema.Number,
  },
  ({ project }) =>
    Effect.map(
      Workflow.agent("count", {
        brief: "Count the files.",
        project,
        model: { instanceId: "scripted", model: "scripted-model" },
        workspace: { type: "root" },
        returns: Schema.Struct({ count: Schema.Number, note: Schema.optional(Schema.String) }),
      }),
      (counted) => counted.value.count,
    ),
);

const loop = Workflow.define(
  "loop",
  { version: 1, accessMode: "read-only", payload: Counted },
  ({ counter }) =>
    Effect.gen(function* () {
      for (let index = 0; ; index++) {
        yield* Workflow.step(
          `step-${index}`,
          { returns: Schema.String },
          count(counter, `step-${index}`),
        );
      }
    }),
);

const high = Workflow.define(
  "high",
  { version: 1, accessMode: "full-access", payload: Schema.Struct({}) },
  () => Workflow.step("only", { returns: Schema.Null }, Effect.succeed(null)),
);

const Calling = Schema.Struct({ command: Schema.String, input: Schema.Json });

/** A step that runs a command as the run, at its workflow's access mode. */
const calling = (name: string, accessMode: "read-only" | "full-access") =>
  Workflow.define(name, { version: 1, accessMode, payload: Calling }, ({ command, input }) =>
    Workflow.step(
      "call",
      { returns: Schema.Json },
      Effect.map(Workflow.call(command, input), () => null),
    ),
  );

const relay = Workflow.define(
  "relay",
  {
    version: 1,
    accessMode: "full-access",
    payload: Schema.Struct({ counter: Schema.String, runId: Schema.String }),
    returns: Schema.Number,
  },
  ({ counter, runId }) =>
    Workflow.step(
      "relay",
      { returns: Schema.Number },
      Effect.gen(function* () {
        let sent = 0;
        while (!NodeFS.existsSync(`${counter}.stop`)) {
          yield* Effect.exit(
            Workflow.call("scripted.call", {
              command: "workflows.signal",
              input: { runId, wait: "later", value: sent, id: `${counter}-${sent}` },
              who: "bot",
              level: "full-access",
            }),
          );
          if (sent === 0) yield* count(counter, "relaying");
          sent++;
        }
        return sent;
      }),
    ),
);

const slow = Workflow.define(
  "slow",
  { version: 1, accessMode: "auto-accept-edits", payload: Schema.Struct({}) },
  () =>
    Effect.gen(function* () {
      yield* Workflow.title("Working");
      yield* Workflow.step("work", { returns: Schema.Void }, Effect.sleep("120 seconds"));
    }),
);

export default Extension.make({
  activate: Effect.all(
    [
      steps,
      flaky,
      asks,
      asksLater,
      throws,
      wrong,
      echo,
      naps,
      agent,
      typed,
      loop,
      high,
      relay,
      slow,
      calling("call-low", "read-only"),
      calling("call-high", "full-access"),
    ],
    { discard: true },
  ),
});
