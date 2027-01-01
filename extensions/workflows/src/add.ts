import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs/promises";

import { AccessLevel, type Caller, localPerson, mayGrant, rank } from "@unblock/contracts/caller";
import { type Calls, Collection, Command, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Catalog from "./catalog.ts";
import { Model } from "./templates/settings.ts";

const MOST_TITLE = 120;
const MOST_ID = 60;
const START = "workflows.start";
const SELF: Calls.As = { who: "automation", level: "full-access" };

const Trigger = Schema.StructWithRest(Schema.Struct({ kind: Schema.String }), [
  Schema.Record(Schema.String, Schema.Json),
]);

export const Add = Command.make("workflows.add", {
  title: "Add a workflow from a template",
  description:
    "Adds a ready-made workflow from workflows.templates to a project, with the automation that starts it, or nothing. No code to write: what is left out follows the project and the template.",
  access: "write",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    template: Catalog.TemplateId,
    project: Schema.String.annotate({ description: "A project's folder, title or id." }),
    title: Schema.optional(Schema.String.annotate({ description: "What to call it." })),
    models: Schema.optional(
      Schema.Array(Model).annotate({
        description: "One for each of the template's models, from threads.providers.",
      }),
    ),
    accessMode: Schema.optional(AccessLevel),
    triggers: Schema.optional(
      Schema.Array(Trigger).annotate({
        description:
          "What starts it, as automations.create takes them. An empty list leaves starting it to you.",
      }),
    ),
    key: Schema.optional(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({
        description: "Names this request, so sending it again adds nothing more.",
      }),
    ),
  }),
  output: Schema.Struct({
    workflow: Schema.String,
    title: Schema.String,
    change: Schema.String.annotate({ description: "What extensions.undo takes back." }),
    automationId: Schema.optional(Schema.String),
  }),
});
const added = {
  key: Schema.String,
  workflow: Schema.String,
  title: Schema.String,
  automationId: Schema.optional(Schema.String),
};

/** A workflow being added: what a kernel that stops halfway finishes or takes back at its next start. */
const Adding = Schema.Struct({
  ...added,
  files: Schema.Record(Schema.String, Schema.String),
});
type Adding = typeof Adding.Type;

/** One that was added, with the change that added it: undoing that takes the automation along. */
const Added = Schema.Struct({ ...added, change: Schema.String });
type Added = typeof Added.Type;

const Additions = Collection.make("additions", {
  schema: Schema.Union([Adding, Added]),
  key: "key",
});

const Project = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  workspaceRoot: Schema.String,
  defaultModelSelection: Schema.optional(Schema.NullOr(Model)),
  repositoryIdentity: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        canonicalKey: Schema.String,
        displayName: Schema.optional(Schema.String),
      }),
    ),
  ),
});
type Project = typeof Project.Type;

const Provider = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  available: Schema.Boolean,
  installed: Schema.optional(Schema.Boolean),
  auth: Schema.optional(Schema.Struct({ status: Schema.String })),
  models: Schema.optional(Schema.Array(Schema.Struct({ slug: Schema.String }))),
  unattended: Schema.optional(Schema.Struct({ allowed: Schema.Boolean, notice: Schema.String })),
});

const Automation = Schema.Struct({
  id: Schema.String,
  action: Schema.optional(
    Schema.Struct({
      command: Schema.optional(Schema.String),
      input: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    }),
  ),
});

const Change = Schema.Struct({ id: Schema.String });
const Changes = Schema.Union([
  Schema.TaggedStruct("Snapshot", { documents: Schema.Array(Change) }),
  Schema.TaggedStruct("Put", { document: Change }),
  Schema.TaggedStruct("Deleted", { key: Schema.String }),
]);

const refuse = (reason: string) => Effect.fail(new Command.Failure({ reason }));
const explain = (error: { readonly message: string }) =>
  error instanceof Command.Failure ? error : new Command.Failure({ reason: error.message });

const oneLine = (text: string) => text.replaceAll(/\s+/g, " ").trim();
const cut = (text: string, most: number) => [...text].slice(0, most).join("").trim();

/** The first of `make(1)`, `make(2)` and so on that `taken` doesn't have. */
const firstFree = (make: (count: number) => string, taken: (made: string) => boolean) => {
  for (let count = 1; ; count++) {
    const made = make(count);
    if (!taken(made)) return made;
  }
};

const slug = (text: string) =>
  text
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");

const sameModel = (a: typeof Model.Type, b: typeof Model.Type) =>
  a.instanceId === b.instanceId && a.model === b.model;

const written = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const templateFile = (file: string) =>
  NodeFS.readFile(new URL(`./templates/${file}`, import.meta.url), "utf8");

const filesOf = (
  id: Catalog.TemplateId,
  title: string,
  settings: unknown,
): Effect.Effect<Record<string, string>> =>
  Effect.promise(async () => {
    const { files, summary } = Catalog.templates[id];
    const manifest = { name: title, version: "0.1.0", description: summary, icon: "workflows" };
    return {
      "extension.json": written(manifest),
      "settings.json": written(settings),
      "src/index.ts": await templateFile(`${id}.ts`),
      ...Object.fromEntries(
        await Promise.all(
          files.map(async (file) => [`src/${file}`, await templateFile(file)] as const),
        ),
      ),
    };
  });

export interface Options {
  readonly calls: Calls.Calls["Service"];
  /** The names and titles of the workflows there are. */
  readonly defined: Effect.Effect<ReadonlyArray<{ readonly name: string; readonly title: string }>>;
  /** Succeeds once the kernel has loaded the extensions it started with. */
  readonly started: Effect.Effect<void>;
}

export const make = Effect.fnUntraced(function* ({ calls, defined, started }: Options) {
  const additions = yield* Store.collection(Additions);
  const oneAtATime = yield* Semaphore.make(1);
  const following = yield* Latch.make((yield* additions.query()).length > 0);

  const call = <A>(
    command: string,
    input: unknown,
    as: Calls.As,
    output: Schema.Codec<A, unknown>,
  ) =>
    calls
      .run(command, input, as)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(output)), Effect.mapError(explain));

  const projectNamed = (named: string, as: Calls.As) =>
    Effect.gen(function* () {
      const { projects } = yield* call(
        "projects.list",
        {},
        as,
        Schema.Struct({ projects: Schema.Array(Project) }),
      );
      const exact = projects.find((each) => each.id === named || each.workspaceRoot === named);
      if (exact !== undefined) return exact;
      const titled = projects.filter((each) => each.title.toLowerCase() === named.toLowerCase());
      const [only] = titled;
      if (only !== undefined && titled.length === 1) return only;
      return yield* refuse(
        only === undefined
          ? `There is no project ${named}. These are the projects: ${projects.map((each) => `${oneLine(each.title)} (${each.workspaceRoot})`).join(", ") || "none"}.`
          : `${titled.length} projects are called ${named}. Name one by its folder: ${titled.map((each) => each.workspaceRoot).join(", ")}.`,
      );
    });

  /** The models it was given, each one there is, or as many as it needs of those that are ready. */
  const modelsFor = (
    { models: names }: Catalog.Template,
    given: ReadonlyArray<typeof Model.Type> | undefined,
    project: Project,
    as: Calls.As,
  ) =>
    Effect.gen(function* () {
      if (names.length === 0) return [];
      const providers = yield* call("threads.providers", {}, as, Schema.Array(Provider));
      const barred = ({ instanceId }: typeof Model.Type) => {
        const limit = providers.find((each) => each.id === instanceId)?.unattended;
        return limit?.allowed === false ? limit.notice : undefined;
      };
      const known = ({ instanceId, model }: typeof Model.Type) => {
        const provider = providers.find((each) => each.id === instanceId);
        const listed = provider?.models;
        return provider !== undefined && (!listed || listed.some(({ slug: one }) => one === model));
      };
      if (given !== undefined) {
        if (given.length !== names.length) {
          return yield* refuse(
            `This template takes ${names.length === 1 ? "one model" : `${names.length} models`}: ${names.join(", ")}.`,
          );
        }
        const missing = given.find((each) => !known(each));
        if (missing !== undefined) {
          return yield* refuse(
            `There is no model ${missing.model} of ${missing.instanceId}. threads.providers lists them.`,
          );
        }
        const refused = given.map(barred).find((reason) => reason !== undefined);
        if (refused !== undefined) return yield* refuse(refused);
        if (given.some((each, at) => given.findIndex((one) => sameModel(one, each)) !== at)) {
          return yield* refuse("Choose two different models.");
        }
        return given;
      }
      const setting = yield* call(
        "settings.get",
        { id: "threads.defaultModel" },
        as,
        Schema.Struct({ value: Schema.NullOr(Model) }),
      ).pipe(
        Effect.map(({ value }) => value),
        Effect.orElseSucceed(() => null),
      );
      const ready = providers.filter(
        (each) =>
          each.available &&
          each.installed !== false &&
          each.auth?.status !== "unauthenticated" &&
          each.unattended?.allowed !== false,
      );
      const all = ready.map(({ id, models = [] }) =>
        models.map(({ slug: model }) => ({ instanceId: id, model })),
      );
      const wished = [project.defaultModelSelection, setting].flatMap((each) =>
        each && known(each) && barred(each) === undefined ? [each] : [],
      );
      const [first = all.flat()[0]] = wished;
      if (first === undefined) {
        return yield* refuse("No agent is ready. Connect a provider in Settings first.");
      }
      if (names.length === 1) return [first];
      const others = all.filter(([each]) => each?.instanceId !== first.instanceId);
      const second = [...others, ...all].flat().find((each) => !sameModel(each, first));
      return second === undefined
        ? yield* refuse("It needs two different models, and only one is ready. Connect another.")
        : [first, second];
    });

  const startedBy = (workflow: string) =>
    Effect.map(
      call("automations.list", {}, SELF, Schema.Struct({ automations: Schema.Array(Automation) })),
      ({ automations }) =>
        automations.filter(
          ({ action }) => action?.command === START && action.input?.["workflow"] === workflow,
        ),
    );

  const removeAutomation = (automationId: string) =>
    call("automations.remove", { automationId }, SELF, Schema.Unknown);

  /** Takes back what was made of an addition that did not get to its end. */
  const takeBack = (addition: Adding) =>
    Effect.gen(function* () {
      for (const { id } of yield* startedBy(addition.workflow)) yield* removeAutomation(id);
      yield* additions.delete(addition.key);
    });

  /** Adds the extension, the last thing that can fail, and keeps what undoing it takes along. */
  const finish = (addition: Adding, as: Calls.As) =>
    Effect.gen(function* () {
      const { files, ...rest } = addition;
      const change = yield* call(
        "extensions.add",
        {
          id: addition.workflow,
          title: `Add “${addition.title}”`,
          files,
          byPersonHere: as.for !== undefined && localPerson(as.for) && as.for.thread === undefined,
        },
        as,
        Change,
      );
      const done = { ...rest, change: change.id };
      yield* additions.put(done);
      yield* following.open;
      return done;
    });

  const add = (input: typeof Add.input.Type, caller: Caller) =>
    Effect.gen(function* () {
      const template = Catalog.templates[input.template];
      const accessMode = input.accessMode ?? template.accessMode;
      if (rank(accessMode) < rank(template.accessMode)) {
        return yield* refuse(
          `“${template.title}” needs the ${template.accessMode} level for what it does, and ${accessMode} is below it.`,
        );
      }
      if (!mayGrant(caller, accessMode)) {
        return yield* refuse(
          `“${template.title}” works at ${accessMode}, which needs that level; this caller has ${caller.level}.`,
        );
      }
      const as: Calls.As = { who: "automation", level: caller.level, for: caller };
      const project = yield* projectNamed(input.project, as);
      const models = yield* modelsFor(template, input.models, project, as);

      const workflows = yield* defined;
      const extensions = yield* call(
        "extensions.list",
        {},
        as,
        Schema.Array(Schema.Struct({ id: Schema.String })),
      );
      const titles = new Set(workflows.map((each) => each.title.toLowerCase()));
      const place = cut(oneLine(project.title), MOST_TITLE / 2);
      const wanted = input.title === undefined ? undefined : oneLine(input.title);
      if (wanted === "") return yield* refuse("Enter a name.");
      if (wanted !== undefined && wanted.length > MOST_TITLE) {
        return yield* refuse(`A name is at most ${MOST_TITLE} characters.`);
      }
      if (wanted !== undefined && titles.has(wanted.toLowerCase())) {
        return yield* refuse(
          `There is already a workflow called “${wanted}”. Choose another name.`,
        );
      }
      const title =
        wanted ??
        firstFree(
          (count) =>
            [
              template.title,
              ...(count > 1 ? [`in ${place}`] : []),
              ...(count > 2 ? [String(count - 1)] : []),
            ].join(" "),
          (made) => titles.has(made.toLowerCase()),
        );
      const names = new Set([
        ...workflows.map((each) => each.name),
        ...extensions.map((each) => each.id),
        ...(yield* additions.query()).map((each) => each.workflow),
      ]);
      const stem = slug(cut(`${input.template}-${slug(project.title)}`, MOST_ID));
      const workflow = firstFree(
        (count) => (count === 1 ? stem : `${stem}-${count}`),
        (made) => names.has(made),
      );

      const { Settings } = yield* Effect.promise(() => template.load());
      const settings = yield* Schema.decodeUnknownEffect(Settings)({
        name: workflow,
        title,
        project: project.workspaceRoot,
        accessMode,
        ...Object.fromEntries(template.modelFields.map((field, at) => [field, models[at]])),
      }).pipe(Effect.mapError(explain));

      const identity = project.repositoryIdentity;
      const repository = identity?.canonicalKey.startsWith("github.com/")
        ? { repository: identity.displayName ?? identity.canonicalKey.slice("github.com/".length) }
        : {};
      const { trigger } = template;
      const triggers =
        input.triggers ??
        (trigger === undefined
          ? []
          : [
              String(trigger["kind"]).startsWith("github.")
                ? { ...repository, ...trigger }
                : trigger,
            ]);

      const addition: Adding = {
        key: input.key ?? NodeCrypto.randomUUID(),
        workflow,
        title,
        files: yield* filesOf(input.template, title, settings),
      };
      return yield* Effect.gen(function* () {
        yield* additions.put(addition);
        const automation =
          triggers.length === 0
            ? undefined
            : (yield* call(
                "automations.create",
                {
                  name: title,
                  triggers,
                  projectId: project.id,
                  accessMode,
                  action: {
                    kind: "command",
                    command: START,
                    input: { workflow },
                    dataField: "input",
                  },
                },
                as,
                Schema.Struct({ automation: Schema.Struct({ id: Schema.String }) }),
              )).automation;
        return yield* finish(
          { ...addition, ...(automation === undefined ? {} : { automationId: automation.id }) },
          as,
        );
      }).pipe(
        Effect.onError(() =>
          Effect.ignore(takeBack(addition), {
            log: "Warn",
            message: "Could not take back a workflow that was not added",
          }),
        ),
        Effect.uninterruptible,
      );
    });

  const isThere = (workflow: string) =>
    Effect.map(
      call(
        "extensions.list",
        {},
        SELF,
        Schema.Array(Schema.Struct({ id: Schema.String, source: Schema.String })),
      ),
      (all) => all.some((each) => each.id === workflow && each.source === "space"),
    );

  /** Finishes or takes back what a kernel that stopped was adding. */
  const settle = (addition: Adding | Added) =>
    Effect.gen(function* () {
      if ("change" in addition) return addition;
      if (!(yield* isThere(addition.workflow))) {
        yield* takeBack(addition);
        return undefined;
      }
      const [automation] = yield* startedBy(addition.workflow);
      return yield* finish(
        { ...addition, ...(automation === undefined ? {} : { automationId: automation.id }) },
        SELF,
      );
    });

  const handler = (input: typeof Add.input.Type, caller: Caller) =>
    Effect.gen(function* () {
      const known = input.key === undefined ? Option.none() : yield* additions.get(input.key);
      const before = Option.isSome(known) ? yield* settle(known.value) : undefined;
      const { workflow, title, change, automationId } = before ?? (yield* add(input, caller));
      return { workflow, title, change, ...(automationId === undefined ? {} : { automationId }) };
    }).pipe(oneAtATime.withPermit, Effect.mapError(explain));

  const undone = (addition: Added) =>
    Effect.gen(function* () {
      if (addition.automationId !== undefined) {
        yield* Effect.ignore(removeAutomation(addition.automationId));
      }
      yield* additions.delete(addition.key);
      yield* Effect.logDebug("Took the automation of an undone workflow along");
    });

  /** Removes the automation of a workflow whose adding was undone, also while this was off. */
  const followUndo = calls.watch("extensions.changes", {}, SELF).pipe(
    Stream.mapEffect(({ item }) => Schema.decodeUnknownEffect(Changes)(item)),
    Stream.runForEach((item) =>
      Effect.gen(function* () {
        if (item._tag === "Put") return;
        const kept =
          item._tag === "Snapshot" ? new Set(item.documents.map((each) => each.id)) : undefined;
        for (const addition of yield* additions.query()) {
          if ("files" in addition) continue;
          const { change } = addition;
          if (item._tag === "Deleted" ? item.key !== change : kept?.has(change)) continue;
          yield* undone(addition);
        }
      }).pipe(oneAtATime.withPermit),
    ),
  );

  yield* started.pipe(
    Effect.andThen(following.await),
    Effect.andThen(
      Effect.flatMap(additions.query(), (all) => Effect.forEach(all, settle)).pipe(
        oneAtATime.withPermit,
        Effect.ignore({ log: "Warn", message: "Could not settle an added workflow" }),
      ),
    ),
    Effect.andThen(
      Effect.repeat(
        Effect.ignore(followUndo, { log: "Warn", message: "Could not follow undone workflows" }),
        Schedule.spaced("5 seconds"),
      ),
    ),
    Effect.forkScoped,
  );

  return handler;
});
