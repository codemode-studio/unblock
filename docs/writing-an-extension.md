# Writing an extension

An Unblock extension is a folder named by its id with an `extension.json` manifest and a TypeScript entry (`src/index.ts`). Built-in extensions in [`extensions/`](../extensions/) and user extensions in a space use the same SDK. There is no build step: the kernel runs TypeScript directly, and saving a file reloads the extension in place.

Sections marked **(Planned)** describe the target contract for the desktop/web UI, localization, and Settings modal. Those contracts are not implemented yet and will land once the view host and Settings UI settle.

```mermaid
flowchart LR
  subgraph Folder["extensions/&lt;id&gt;/"]
    MANIFEST["extension.json"]
    KERNEL["src/index.ts<br/>kernel half"]
    VIEWS["views/*.js<br/>view half (planned)"]
    LOCALES["locales/*.json<br/>strings (planned)"]
  end
  KERNEL -->|"Command / Stream / Setting / Point"| HOST["Kernel host:<br/>dispatch, store, access"]
  VIEWS -->|"ui.* / slots / settings UI"| WIN["Window host (planned):<br/>Rune views, theme, I18n"]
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
  locales/          # planned: required on every extension
    en.json
  views/            # planned: optional UI views
    panel.js
  icons/            # planned: optional SVG icons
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

Today, settings resolve across `default` → `user` → `space` layers and are served through `settings.list`, `settings.get`, `settings.set`, `settings.reset`, and the `settings.changes` stream.

### Adding options and sections to the Settings modal (Planned)

When the Settings modal and view contracts land, extensions will integrate with Settings in two tiers so agents can add user-requested options cleanly without duplicating UI logic:

1. **Schema-driven options (default, no view code).** `Setting.declare` will accept additive UI placement metadata: which Settings page or section the option belongs to, which scopes it supports (user, space, project, machine), locale keys for its label and description, and an optional control hint when the JSON Schema alone is ambiguous. The Settings modal renders the row, scope override indicator, and reset action automatically, while the CLI and phone app keep working from the same Schema.
2. **Custom settings sections or pages (when a schema row is not enough).** A Settings UI extension point will let an extension contribute a view either as a **section inside an existing Settings page** or as a **dedicated page in the Settings sidebar**. That view still reads `settings.changes` and writes through `settings.set` or extension commands so all state and validation stay in the kernel.

**Guidance for agents:**

- Prefer a schema-driven `Setting.declare` entry whenever standard controls (switch, select, text, number, secret) fit the user's request.
- Contribute a custom Settings section or page only when the user asks for richer UI (for example, a live preview, picker, or inspector) or when the interaction cannot be expressed declaratively.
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

## 5. Build views and UI slots (Planned)

The desktop and web app runs extension views in `rune-psychoscript`. The home kernel supplies the views, layout, and theme; remote machines supply data.

- **Declarative UI:** Views compose nodes from the view contract, read streams and settings, and invoke commands. Keep files, processes, network calls, and secrets in the kernel half behind commands.
- **Slots and overrides:** The app provides the `window` slot; the shell fills it and exposes smaller slots (including Settings modal slots). An extension can fill a compatible slot or replace a view by id.
- **Tokens, never literals:** Use semantic theme tokens (`surface-1`, `text-strong`, `status-warning`, etc.) and named elevations (`raised`, `floating`, `overlay`) defined in [`DESIGN.md`](../DESIGN.md) and [`packages/contracts/src/theme.ts`](../packages/contracts/src/theme.ts). Never hardcode hex colors.
- **Fast redraws:** Cache renders by version and notify on local state changes only when visible output changes. On a view failure, the host keeps the last good drawing.
- **Single-source contract:** Once the view contract is defined, TypeScript definitions (`.d.ts`), manifest schema, API reference, and Rust decoders will be generated from one additive contract, checked in CI so nothing drifts.

## 6. Speak the user's language (`locales/`, Planned)

Every extension — **both built-in and space extensions** — must include a `locales/` folder with `locales/en.json` as its baseline catalog and optional `<lang>.json` files for additional languages. `extensions.create` will scaffold `locales/en.json` automatically.

```json
{
  "greeting.title": "Greeting",
  "greeting.format.label": "Greeting format",
  "greeting.count.one": "{{count}} greeting sent",
  "greeting.count.other": "{{count}} greetings sent"
}
```

- **Format:** Flat JSON objects mapping keys to strings, with `{{name}}` placeholders and CLDR plural suffixes (`key.one`, `key.other`, etc.).
- **Lookup and formatting:** An `I18n` service resolves keys in order: `locales/<lang>.json` → `locales/en.json` → key, and provides locale-aware number, date, relative-time, and list formatting.
- **Scope:** Localize both view text and declarative metadata (command titles, setting labels and descriptions, Settings modal section and page titles).
- **Guidance for agents:** Never hardcode user-visible UI strings when adding a view, setting option, or Settings section; add keys to `locales/en.json` and reference them through the localization API. `extensions.check` will require `locales/en.json` and verify that every file in `locales/` is valid JSON.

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
- **Undoable history:** Always run `extensions.check` before `extensions.commit`. Each agent change goes in its own commit so the user can inspect (`extensions.diff`), keep (`extensions.keep`), or revert (`extensions.undo`) it cleanly.
