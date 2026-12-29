# Writing an extension

An Unblock extension is a folder named by its id with an `extension.json` manifest and a TypeScript entry (`src/index.ts`). Built-in extensions in [`extensions/`](../extensions/) and user extensions in a space use the same SDK. There is no build step: the kernel runs TypeScript directly, and saving a file reloads the extension in place.

Sections marked **(Planned)** describe the target contract for the desktop/web UI, localization, and Settings modal. Those contracts are not implemented yet and will land once the view host and Settings UI settle.

```mermaid
flowchart LR
  subgraph Folder["extensions/&lt;id&gt;/"]
    MANIFEST["extension.json"]
    KERNEL["src/index.ts<br/>kernel half"]
    VIEWS["views/*.js<br/>Settings views"]
    LOCALES["locales/*.json<br/>strings"]
  end
  KERNEL -->|"Command / Stream / Setting / Point"| HOST["Kernel host:<br/>dispatch, store, access"]
  VIEWS -->|"ui.* / slots / settings UI"| WIN["Window host:<br/>Rune views, theme, I18n"]
  VIEWS <-->|"commands & streams"| HOST
  LOCALES --> WIN
  LOCALES --> HOST
```

## 1. Lay out the folder

```text
greeting/
  extension.json
  src/
    index.ts
  locales/          # optional translations with en.json baseline
    en.json
  views/            # optional pages, panels and Settings views
    panel.js
  icons/            # optional SVG icons
    greeting.svg
```

```json
{
  "name": "Greeting",
  "version": "0.1.0",
  "description": "Says hello from the CLI, palette and MCP",
  "capabilities": []
}
```

- The folder name is the extension's id. Use kebab-case (`^[a-z][a-z0-9-]*$`).
- `entry` defaults to `src/index.ts`.
- `capabilities` unlocks host facilities beyond the defaults: `secrets`, `settings` (other extensions' settings), `credentials`, `devices`, `links`, and `commands` (calling other extensions' commands unattended).
- `offers` (built-ins only) lists modules other extensions may import, resolved to the built-in's own copies.
- Name commands, settings, and streams `<id>.camelCase`, and extension points `<id>/kebab-case`.

## 2. Define the kernel half

An extension exports `Extension.make({ activate })`. Everything registered during `activate` is tied to the extension's Effect Scope and cleaned up automatically on reload or removal.

```ts
import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Hello = Command.make("greeting.hello", {
  title: "Say hello",
  description: "Returns a greeting for the given name.",
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ message: Schema.String }),
  access: "read",
  expose: ["palette", "cli", "agent"],
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Command.handle(Hello, ({ name }) => Effect.succeed({ message: `Hello, ${name}` }));
  }),
});
```

| SDK module                                                 | Purpose                                                                                             |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| [`Command`](../packages/sdk/src/command.ts)                | Define and handle an action served to the UI, `un` CLI, MCP, and automations                        |
| [`Stream`](../packages/sdk/src/stream.ts)                  | Publish a snapshot followed by sequenced changes that clients can resume with `after`               |
| [`ExtensionPoint`](../packages/sdk/src/extension-point.ts) | Define a typed registry (`make`), add implementations (`contribute`), or expose a service (`offer`) |
| [`Setting`](../packages/sdk/src/setting.ts)                | Declare typed preferences with defaults, layers, and secret fields                                  |
| [`Store`](../packages/sdk/src/store.ts) / `Collection`     | Persist namespaced typed collections (indexed and watchable) or single key-value entries            |
| [`Secrets`](../packages/sdk/src/secrets.ts)                | Store named secrets outside settings files (requires `"secrets"` capability)                        |
| [`Calls`](../packages/sdk/src/calls.ts)                    | Invoke another extension's command or subscribe to its stream (requires `"commands"` capability)    |

- Use Effect 4 subpath imports (`effect/Effect`, `effect/Schema`, `effect/Stream`) and Effect services (`FileSystem`, `Path`, `ChildProcessSpawner`, `DataDirectory`) instead of importing `@unblock/kernel`.
- Pick the lowest `access` level that fits: `read`, `write`, `destructive`, or `admin`.
- Any command exposed to `"agent"` or `"link"` must take an object input (`Schema.Struct`) and have an id of 64 characters or fewer.
- Only set `listedToAgents: true` for commands an agent needs in almost every thread; everything else stays discoverable via tool search.
- Set `acceptsAutomations: true` only for commands safe to run unattended, and `acceptsLinks: true` only when the handler checks `caller.origin`.
- Return expected failures with `new Command.Failure({ reason })` explaining what happened and how to recover.

## 3. Add settings and Settings modal UI

### Declaring settings (Available today)

Declare preferences with [`Setting.make`](../packages/sdk/src/setting.ts) and `Setting.declare`. Mark secret fields with `Setting.Secret` so the kernel stores them apart from the settings file and masks them as `"stored"` on read.

```ts
import { Extension, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Format = Setting.make("greeting.format", {
  title: "Greeting format",
  description: "Controls whether greetings include a timestamp.",
  schema: Schema.Literals(["short", "full"]),
  default: "short",
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(Format);
    const current = yield* Setting.get(Format);
    void current;
  }),
});
```

Today, settings resolve across `default` → `user` → `space` layers. While there is only one space, the last two are one: what it saves goes to `user`, and what its `space` layer held moves there. Set `mergesKeys` on a record whose keys you read from both layers. Settings are served through `settings.list`, `settings.get`, `settings.set`, `settings.reset`, and the `settings.changes` stream.

A saved value stays on its computer. Add `sync: true` when a person would want the same value on their other computers, as for a color or a sort order. The value is sent and shown as it is, so such a setting must have no place for a secret. Leave it out for programs, folders, addresses, accounts, limits and permissions. The kernel refuses it on a setting with a secret or with `machine` among its `ui.scopes`.

### Adding options and sections to the Settings modal

Extensions integrate with the Settings modal in two tiers so agents and authors can add options cleanly without hardcoding per-extension logic into the desktop shell:

1. **Schema-driven options (default, no view code).** Pass an additive `ui` object on `Setting.make` or as the second argument to `Setting.declare(setting, ui)`. Locale keys (`labelKey`, `hintKey`, `sectionKey`, `placeholderKey`, `emptyLabelKey`, `countKey`, `zeroLabelKey`, `sensitiveLabelKey`, plus per-option `labelKey` and per-field `labelKey`/`placeholderKey`) are resolved from the extension's `locales/` folder (`locales/en.json` baseline) when the setting is declared.

```ts
import { Extension, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Format = Setting.make("greeting.format", {
  title: "Greeting format",
  description: "Controls whether greetings include a timestamp.",
  schema: Schema.Literals(["short", "full"]),
  default: "short",
  ui: {
    page: "greeting",
    sectionKey: "section.format",
    sectionOrder: 10,
    order: 10,
    scopes: ["user", "space"],
    labelKey: "setting.format.label",
    hintKey: "setting.format.hint",
    control: "segmented",
    options: [
      { value: "short", labelKey: "setting.format.option.short" },
      { value: "full", labelKey: "setting.format.option.full" },
    ],
  },
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declarePage({
      id: "greeting",
      titleKey: "page.greeting.title",
      icon: "grid",
      navGroup: "Extensions",
      order: 400,
    });
    yield* Setting.declare(Format);
  }),
});
```

- **Standard controls:** `control` supports `"auto"` (inferred from JSON Schema), `"switch"`, `"segmented"`, `"select"` (with optional `allowCustom: "integer" | "number" | "string"`), `"text"`, `"integer"`, `"number"`, `"string-list"`, `"string-record"`, `"fields"` (structured multi-field objects with optional inline `toggle: true` switch and declarative `summary`), and `"json"`.
- **Privacy:** Set `sensitive: true` and `sensitiveLabelKey` on any setting that can hold personal data (account names, local paths, hostnames, custom endpoints). The Settings UI masks non-empty values behind the blurred, randomized `ui.redacted({})` mask with an explicit Reveal/Hide toggle and automatically re-hides on page, machine, or session changes. Never put secrets in plain settings — use `Setting.Secret` (which is excluded from Settings UI reads).
- **Metadata-free fallback:** Space extensions that omit `ui` and `locales/` still work; the Settings modal places their settings under `Extensions` using their `extensionId`, `title`, and JSON Schema.

2. **Custom settings sections or pages (when a schema row is not enough).** Register a Settings page via `Setting.declarePage` or a custom section inside an existing page via `Setting.declareSection({ id, page, titleKey, view, settings, searchTerms, props })`. All page and section registrations are tied to the extension's Effect Scope, delivered through `settings.ui` and `settings.changes` snapshots, and automatically cleaned up on reload or removal. Custom views still read settings and write through `settings.set` or extension commands so CLI, MCP, and phone clients stay in sync.

**Guidance for agents:**

- Prefer a schema-driven `Setting.declare` entry whenever standard controls fit the user's request.
- Contribute a custom Settings section or page only when richer UI is needed (for example, a live model picker or CLI account picker).
- Always back custom settings UI with declared settings or commands so the same configuration remains inspectable and editable from `un`, MCP, and phone clients.

## 4. Keep state

| State                         | Use                                                                     | Survives reload / removal |
| ----------------------------- | ----------------------------------------------------------------------- | ------------------------- |
| Typed records you query/watch | `Collection.make` + `Store.collection`                                  | Survives both             |
| Single typed value            | `Store.value`                                                           | Survives both             |
| User or space preferences     | `Setting.make` + `Setting.declare`                                      | Survives both             |
| Fixed secret fields           | `Setting.Secret` inside a setting struct (requires `"secrets"` to read) | Survives both             |
| Dynamic named secrets         | `Secrets` service (requires `"secrets"`)                                | Survives both             |
| Files on disk                 | `DataDirectory` + Effect `FileSystem`                                   | Survives both             |
| Ephemeral in-memory state     | `Ref` / `PubSub` created in `activate`                                  | Reset on reload           |

## 5. Add icons, pages, panels and Settings views

Place the extension icon in `icons/icon.svg`, or set `"icon": "logo"` in `extension.json` to select `icons/logo.svg`. Use lowercase kebab-case file names. A built-in icon name also works. Each SVG can be up to 64 KiB.

For a custom page or section, declare the same view id in the Settings contribution and the manifest. For example, an extension named `demo` can add the following field to `extension.json`.

```json
{
  "views": [{ "id": "demo.overview", "entry": "views/overview.js" }]
}
```

The desktop loads the local module in an isolated Rune VM. Keep each file under 256 KiB. `render` is called with Rune's view and then the contribution's id, title and description. Use the shared theme tokens from [DESIGN.md](../DESIGN.md).

```js
const ui = require("@rune/ui");
module.exports = {
  render: (_view, { title }) => ui.text(title, { size: 14, lineHeight: 18, color: "text-strong" }),
};
```

A Settings view renders content only. Keep editable controls in declarative settings rows. The local CLI exposes active assets through `un run extensions.icons` and `un run extensions.views`.

### A page or a panel

Give a view a `slot` to show it on its own. A `page` fills the main pane and gets an entry in the sidebar and the command palette. A `panel` is a tab in the right panel of every thread. The app draws the title and icon around it, and both default to the extension's own.

```json
{
  "views": [
    {
      "id": "standup.board",
      "entry": "views/board.js",
      "slot": "page",
      "title": "Standup",
      "icon": "calendar-down",
      "stream": "standup.notes"
    }
  ]
}
```

- **Read:** `stream` names one of the extension's own streams. Send the whole state as each item, as a `SubscriptionRef` does, since the view draws the latest one.
- **Draw:** `render(view, input)` gets Rune's view and then `{ id, title, width, height, item }`. A panel's input also has `thread` with its `threadId` and `projectId`. `item` is `null` until the stream answers. Colors are theme tokens. Give text both `size` and `lineHeight`: 14 and 18 for a title, 14 and 22 for reading, 13 and 16 for a control, 12 and 16 for a detail. The app scrolls what doesn't fit.
- **Act:** `run(command, input)` from `@unblock/extension` calls one of the extension's own commands as the person at the window. Read the result from the stream. A refusal shows above the view.

```js
const ui = require("@rune/ui");
const { run } = require("@unblock/extension");

module.exports = {
  render: (_view, { item, width }) =>
    ui.col({ w: width, gap: 8 }, [
      ...(item?.notes ?? []).map((note) =>
        ui.text(note, { size: 14, lineHeight: 22, color: "text-strong" }),
      ),
      ui.row({ key: "clear", role: "button", onPress: () => run("standup.clear", {}) }, [
        ui.text("Clear", { size: 13, lineHeight: 16, color: "text-weak" }),
      ]),
    ]),
};
```

A view has 20 ms and 4 MB for each drawing, and no access to files, the network or other extensions. One that fails shows why in its own space and leaves the rest of the window alone. Removing or turning off the extension closes its pages and tabs.

Automation trigger kinds can provide form fields and a live options resolver through [automations/trigger](../extensions/automations/src/trigger.ts). The editor gets its choices from `automations.triggerOptions`. For example, the Inbox trigger delegates repository lookup to the selected source control provider. Kinds that share a `source` are listed together in a submenu, as [GitHub’s](../extensions/github/src/triggers.ts) are.

## 6. Speak the user's language (`locales/`)

Built-in and space extensions ship a `locales/` folder with `locales/en.json` as the baseline catalog and optional `<lang>.json` files for additional languages.

```json
{
  "greeting.title": "Greeting",
  "greeting.format.label": "Greeting format",
  "greeting.count.one": "{{count}} greeting sent",
  "greeting.count.other": "{{count}} greetings sent"
}
```

- **Format:** Flat JSON objects mapping keys to strings, with `{{name}}` placeholders and CLDR plural suffixes (`key.one`, `key.other`, etc.).
- **Lookup and formatting:** The kernel loads `locales/*.json` into `ExtensionContext`, and `@unblock/sdk` exports `I18n` (`I18n.t`, `I18n.format`, `I18n.lookup`) resolving `locales/<lang>.json` → `locales/en.json` → fallback → key. `Setting.declare`, `Setting.declarePage`, and `Setting.declareSection` resolve `*Key` fields automatically from the extension's locale catalogs.
- **Validation:** `extensions.check` verifies that when `locales/` is present, `locales/en.json` exists and every catalog in `locales/` is valid flat string JSON. Invalid locale catalogs fail reload while preserving the last working extension version.

## 7. Check, test, and record changes

Use the built-in `extensions.*` commands (via `un run` or MCP) in a space or a named scratch kernel. See [Running](../AGENTS.md#running) for scratch kernel isolation.

```sh
vp run un run extensions.create --input '{"id":"greeting"}'
vp run un run extensions.check --input '{"id":"greeting"}'
vp run un run greeting.hello --input '{"name":"Ana"}'
vp run un run extensions.diff
vp run un run extensions.commit --input '{"id":"greeting","title":"Add a greeting"}'
```

- **Live reload:** Edits to files in a space extension reload automatically. If a reload fails, the kernel keeps the last working version active and reports the error in `extensions.list`.
- **What `extensions.check` verifies:** Valid `extension.json`, no nested `.git` directory, strict TypeScript typecheck against the SDK, allowed imports only (Node built-ins, `@unblock/sdk`, `@unblock/contracts`, `effect`, modules listed in built-ins' `offers`, and the extension's own files — never `@unblock/kernel`), and an isolated dry-run activation.
- **Where it broke:** `extensions.check` names the file and line of a type error, a crash while activating, and a view that does not parse. When the app is showing a view that fails to draw, it adds that error too, until the extension next loads. A command that crashes answers with the error and the line in the extension it came from. `un logs` prints what the extension logged.
- **In a thread:** The user sees each change the thread's agent records as a card in that thread, live until they undo or keep it. Only a person can do either, so an agent repairs a bad change by recording another.
- **Undoable history:** Always run `extensions.check` before `extensions.commit`. Each agent change goes in its own commit so the user can inspect (`extensions.diff`), keep (`extensions.keep`), or revert (`extensions.undo`) it cleanly. `extensions.remove` moves a space extension out of the extension folder as one more change `extensions.undo` brings back whole, ignored files included; what it stored stays in the space's `data` folder.

## 8. Write a workflow

A workflow is a list of steps that survives a restart, asks a person when it must, and waits at a step that failed until someone tries it again. It is a space extension like any other: scaffold it with `extensions.create`, replace `src/index.ts`, then check and commit it. People read it, run it and answer it under Automations → Workflows. They see the titles you write here, never the code.

Check `workflows.templates` first: `workflows.add` adds a ready-made workflow for shipping a release, fixing a reported bug, updating dependencies, landing a stack or getting a second opinion, with nothing to write. What a person chose is in its `settings.json`; the rest is ordinary code to change like your own.

```ts
import * as NodeChildProcess from "node:child_process";
import { promisify } from "node:util";

import * as Workflow from "@unblock/extension-workflows/workflow";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const PROJECT = "/home/ana/code/vorea";
const MODEL = { instanceId: "claude", model: "claude-opus-5-6" };

const execFile = promisify(NodeChildProcess.execFile);
const git = (...args: ReadonlyArray<string>) =>
  Effect.tryPromise(async () => (await execFile("git", args, { cwd: PROJECT })).stdout.trim());

const shipRelease = Workflow.define(
  "ship-release",
  {
    version: 1,
    title: "Ship a release",
    project: PROJECT,
    accessMode: "auto",
    payload: Schema.Struct({ tag: Schema.optional(Schema.String) }),
    outline: [
      {
        name: "check",
        kind: "step",
        title: "Check that nothing is uncommitted",
        doing: "Checking for uncommitted changes",
        done: "Checked for uncommitted changes",
      },
      {
        name: "notes",
        kind: "agent",
        title: "Write the release notes",
        doing: "Writing the release notes",
        done: "Wrote the release notes",
      },
      {
        name: "publish",
        kind: "ask",
        title: "Ask me to publish",
        choices: ["Publish", "Not yet"],
        stopsAt: "Not yet",
      },
      {
        name: "tag",
        kind: "step",
        title: "Tag and push",
        doing: "Tagging and pushing",
        done: "Tagged and pushed",
      },
    ],
  },
  (input) =>
    Effect.gen(function* () {
      const tag = yield* Workflow.step(
        "check",
        { returns: Schema.String },
        Effect.gen(function* () {
          if ((yield* git("status", "--porcelain")) !== "") {
            return yield* Effect.fail("The project has uncommitted changes.");
          }
          return input.tag ?? `v${new Date().toISOString().slice(0, 10)}`;
        }),
      );
      yield* Workflow.title(`Release ${tag}`);
      const notes = yield* Workflow.agent("notes", {
        brief: `Write the release notes of ${tag} from the commits since the last tag. Answer with the notes alone, as Markdown.`,
        project: PROJECT,
        model: MODEL,
        workspace: { type: "root" },
      });
      const answer = yield* Workflow.ask("publish", {
        title: `Publish ${tag}?`,
        choices: ["Publish", "Not yet"],
        data: notes.value,
      });
      if (Option.isNone(answer) || answer.value.choice === "Not yet") {
        return yield* Workflow.stop("Nothing was published.");
      }
      yield* Workflow.step(
        "tag",
        { returns: Schema.String },
        Effect.gen(function* () {
          yield* git("tag", "--force", "--annotate", tag, "--message", notes.value);
          yield* git("push", "origin", tag);
          return tag;
        }),
      );
    }),
);

export default Extension.make({ activate: shipRelease });
```

An extension with several workflows activates them with `Effect.all([first, second], { discard: true })`.

| In the body                                                        | What it does                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Workflow.step(name, { returns, retry }, effect)`                  | Runs code and stores its result. A failure is retried by `retry: { times }`, then pauses the run at this step                                                                                                                                            |
| `Workflow.agent(name, { brief, project, model, workspace })`       | Starts an agent in a thread and gives `{ value, thread }`. Take `model` from `threads.providers`. `workspace` is `{ type: "root" }` or `{ type: "worktree", baseRef }`. `returns` asks for data, and `thread` continues an earlier step's thread instead |
| `Workflow.ask(name, { title, choices, data, links, timeout })`     | Asks a person. `data` is what they decide on. Gives `None` when `timeout` passes                                                                                                                                                                         |
| `Workflow.wait(name, { returns, channel, timeout })`               | Waits for `workflows.signal`, or for `Workflow.signal` in another run's step                                                                                                                                                                             |
| `Workflow.sleep(name, "10 minutes")`                               | Waits, across restarts                                                                                                                                                                                                                                   |
| `Workflow.title(text)`, `Workflow.stop(why)`, `Workflow.skip(why)` | Names the run, or ends it by the workflow's own decision                                                                                                                                                                                                 |
| `Workflow.step.try`, `Workflow.agent.try`                          | Give `{ outcome: "done", value }` or `{ outcome: "failed", reason }` instead of pausing                                                                                                                                                                  |

- **Outline:** list the steps in order with the names the body uses. `title` says what a step does; `doing` and `done` say it while it runs and after. A run shows the steps that really ran, so an outline that drifts from the code is visible. A step left out is shown by its name, and so is each step of a loop, such as `merge-1`: give those names a person can read.
- **Results:** a step's result is shown to people. Return text, Markdown, a list or an object with a few plain fields, at most 32,000 characters. Write anything larger to a file and return its path. A field whose name ends in `Id`, such as `commitId`, is kept for the body and not shown.
- **What replays:** after a restart, a failure or a wait, the body runs again from the top, and a finished step gives its stored result. Keep everything that reads the clock, files or the network inside a step. A step that was cut off runs again, so make it safe to repeat. Every step name is unique in a run.
- **Versions:** a run keeps the version it started with. After changing the order of steps or what one returns, raise `version`, and keep the old definition beside the new one while it has unfinished runs (`workflows.runs`).
- **Access:** `accessMode` is the most the run's commands and agents may do, and the level a caller needs to start it. Pick the lowest that works: `auto-accept-edits` runs `write` commands, `auto` also `destructive` ones. Use `full-access` only when the user asked for it.
- **Commands:** inside a step, `Workflow.call(command, input)` runs any command at the workflow's level except `admin` and `workflows.*` ones, such as `source-control.read`, `source-control.commitChecks` and `source-control.merge`. Only an agent opens a pull request, with `source-control.create` from its own thread's branch. The step's own code runs as the user.
- **What starts it:** a workflow has no triggers. Run now starts it with `{}`, so make every payload field optional. To start it by itself, create an automation with `automations.create`, `accessMode` as high as the workflow's and this action. `dataField` hands the run what the trigger reported as its payload; `automations.triggers` lists the kinds.

```json
{
  "kind": "command",
  "command": "workflows.start",
  "input": { "workflow": "ship-release" },
  "dataField": "input"
}
```

Try it with `workflows.start`, then read the run with `workflows.get` and `"readable": true`, which shows the steps as the user sees them. Only a person answers a question.

## 9. Share it on Git

People add an extension from its repository with a Git URL or `owner/repo`, and it updates itself from there. Added that way, it runs in a sandbox: a process of its own with no network, programs or files beyond its own folder. Test yours by adding it from its repository before you share it.

| Works                                                                                      | Doesn't                                                                                      |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Commands, streams, settings, Settings pages and sections, themes, views, icons and locales | Points that take code, such as agents, triggers, workflows and inbox sources                 |
| `Store`, `Collection` and, with `"secrets"`, `Secrets`                                     | `settings`, `credentials`, `devices` and `links` in `capabilities`                           |
| Reading its own folder, and reading and writing files in `DataDirectory`                   | `fetch`, sockets, other files, child processes, worker threads, native addons, `process.env` |
| With `"commands"`, reading other extensions' commands and streams through `Calls`          | Running other extensions' commands that change something                                     |
| `ExtensionPoint` for what the extension itself contributes                                 | `KernelHome`, `Extensions`, and seeing what other extensions contributed                     |

One message between the extension and the kernel, such as a command's answer, holds up to 4 MB, and one setting up to 64 KB. A Mac needs nothing more. A Linux machine needs `bubblewrap`, or Node 26.15.1 or later. Someone who trusts an extension that needs more can clone its repository and add the folder, which gives it full access and no updates.
