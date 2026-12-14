# Architecture

Status: build step 1 is implemented (the extension host, extension points,
commands, themes, the protocol over a local socket and the `un` command), and
step 2 (access levels and callers, streams, the store, settings and secrets,
`un mcp` over stdio, the `extensions` extension). Step 3 is implemented too:
T3 Code's orchestration core is ported, the `threads` extension exposes it as
commands and streams, `agent-claude` runs real Claude Code turns through it,
a thread's agent calls our tools over MCP, and a thread in a Git repository
runs in its own worktree with checkpoints. Of step 4, a kernel's key, the
listener for other devices, pairing and device levels, the `un` command as a
remote client, routes and Tailscale, kernel links, and continuing a thread
on a linked machine that has its repository are implemented. Everything else
is the agreed design, not code. Interface sketches are not compiled; they show
shape and naming.

## The shape

Unblock is three things that only meet through one protocol:

- **Kernel.** One long-lived process per machine (`un serve`). It owns state,
  runs agents, and hosts extensions. Effect 4, TypeScript, Node.
- **Extensions.** Folders the kernel loads at runtime. Every feature is one,
  including the built-in ones: threads, agents, inbox, automations, bots,
  machines.
- **Clients.** A native app for desktop and web; a separate, smaller phone
  app; the `un` command; agents over MCP; other kernels. A client holds no
  logic. It calls commands and subscribes to streams, and the desktop and web
  app also runs the views extensions ship.

The kernel stays small. It knows how to load extensions, keep their
registrations, store data, run commands, and talk to clients. It does not know
what a thread, an inbox item or an automation is.

## Decisions

| Decision                  | Choice                                                                                 | Why                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language and core library | TypeScript, Effect 4.2.1                                                               | T3 Code (4.2.0) and OpenCode (4.1.0) both run on Effect 4. Scopes give unload and undo for free; Schema gives one contract for wire, storage, CLI and MCP.                                                                                                                                                                                                                                            |
| Orchestration             | T3 Code's orchestration-v2, ported file by file                                        | It is the baseline, and its fixes must stay easy to carry over. See Orchestration.                                                                                                                                                                                                                                                                                                                    |
| Agents                    | Built-in extensions, ported from T3 Code's provider adapters                           | One extension point for every agent, ours or a user's.                                                                                                                                                                                                                                                                                                                                                |
| Runtime                   | Node, same as T3 Code                                                                  | Ported code and tests run unchanged. Node loads `.ts` files directly, which is what hot-loading extensions needs.                                                                                                                                                                                                                                                                                     |
| Packages and tasks        | Vite+ (`vp`) for every task, over pnpm workspaces with a catalog                       | One tool for install, run, test, lint and format, and the one T3 Code uses.                                                                                                                                                                                                                                                                                                                           |
| Package builds            | None. Packages export `src/*.ts`                                                       | Both references do this. Tests never wait on a build.                                                                                                                                                                                                                                                                                                                                                 |
| Wire protocol             | Effect RPC as JSON-RPC 2.0, over WebSocket, and over a Unix socket on the same machine | The app is Rust. JSON-RPC needs no Effect on the other end.                                                                                                                                                                                                                                                                                                                                           |
| Extension isolation       | In process, one Scope per extension                                                    | Same as OpenCode. Fast, simple, hot-reloadable. Not a sandbox; see Trust.                                                                                                                                                                                                                                                                                                                             |
| Extension UI              | Views: JavaScript in the app, against one generated contract. They only draw           | opencode-rune does this on the same toolkit: instant interactions, hot reload, and the engine exists. Its plugins also act; ours don't. See Views.                                                                                                                                                                                                                                                    |
| The app                   | One Rune client for desktop and web; a separate, minimal phone app                     | The phone must stay small, so it does not carry the desktop's views and panels. It speaks the same protocol.                                                                                                                                                                                                                                                                                          |
| The client's structure    | opencode-rune's lanes, client kernel, guardrails and reusable crates, copied           | It keeps a large Rune app shallow and quick to build. A feature is a view until a view proves too slow. See The app.                                                                                                                                                                                                                                                                                  |
| The timeline              | Our own crate on Rune, its behavior ported from T3 Code's web client                   | T3 Code's is the best timeline we know, and our thread data is already its shape. See The app.                                                                                                                                                                                                                                                                                                        |
| Platforms                 | macOS and Linux first. Windows is planned                                              | Nothing in the kernel may assume a POSIX-only path without a platform module beside it.                                                                                                                                                                                                                                                                                                               |
| Reaching machines         | The user's own network: Tailscale, SSH, LAN, or a tunnel on their own account          | We run no relay and no tunnel service. See Machines.                                                                                                                                                                                                                                                                                                                                                  |
| People                    | Spaces with members, hosted on the owner's machines                                    | Neither reference has members. It needs no server of ours.                                                                                                                                                                                                                                                                                                                                            |
| Cloud computers           | Other companies' machines, created through an extension point                          | We orchestrate; we do not host. boat.dev first.                                                                                                                                                                                                                                                                                                                                                       |
| Name                      | Unblock, at `unblock.build`. The short form is `un`                                    | `un` stands alone next to a separator: the command (`unblock` is a second name for it), `~/.un`, the MCP server `un` and its `un_*` tools, `un/` branches, `refs/un/`. `unblock` goes inside identifiers and wherever the name must be unmistakable: `@unblock/*`, `unblockFoo`, `UNBLOCK_*` variables, `unblock.json`, protocol strings and service tags. Glued to a word, `un` reads as a negation. |
| License                   | MIT, with a trademark notice, as T3 Code                                               | The code is free to fork; the name and marks are not. The notice is still to be written.                                                                                                                                                                                                                                                                                                              |
| Storage                   | SQLite through `effect/sql`                                                            | Both references.                                                                                                                                                                                                                                                                                                                                                                                      |

## What we take from each reference

- **T3 Code** (MIT): orchestration, the provider adapters, the wire contract for
  threads, streaming and reconnect rules, machines (its "environments"),
  pairing and scopes, kernel-to-kernel links, thread handoff, the Tailscale
  package, git worktrees and checkpoints, the code host and issue tracker
  packages, the service conventions, the toolchain, and the timeline: what its
  web client's timeline does (`apps/web/src/components/chat/`) is ported into
  our own Rust crate. What it lacks: any extension API. Providers, forges and
  trackers are compiled in.
- **OpenCode 2** (MIT): built-in features are plugins using the same context as
  third-party ones; registrations are owned by the plugin's Scope; reload keeps
  the last good version; each plugin gets namespaced storage.
- **opencode-rune** (MIT): OpenCode's desktop app on Rune. The model for views
  (JavaScript in the app against `crates/opencode-plugin-spec/contract.json`),
  the client's structure (`ARCHITECTURE.md`: three lanes, a client kernel,
  guardrail scripts), and the reusable crates listed under The app. Those are
  copied into our repository, not imported: they are not published to any
  registry, they link to each other by path, and `crates/opencode-ui`,
  `crates/opencode-code-view`, `crates/terminal` and
  `crates/opencode-plugin-runtime` each depend on `crates/opencode-kit`,
  OpenCode's server client and session model, which we cut out. Not taken: its
  app shell and feature crates (`apps/desktop`, `features/`), written against
  OpenCode's server; `opencode-kit`; its timeline (`crates/session-view`); the
  reach its plugins have (see Views); and its rule of no automated tests.
- **browse** (MIT): an MCP server and CLI that let agents drive the user's real
  browser, with their logins, and hand a tab back when a person is needed.
- **Rune** (MIT, pre-release): the app toolkit, with `rune-psychoscript`, the
  JavaScript engine views run on. The one thing the client imports: a Git
  dependency pinned to a commit, as opencode-rune pins it (its `Cargo.toml`).
- **Zed** (GPL host; ideas only, no code): a manifest the host can read without
  running code; capabilities declared in the manifest and granted by the user.
- **Monocode** (MIT): the automation and inbox data models.
- **Cua Driver** (MIT): the tools an agent uses to see and act on a desktop,
  on Linux, macOS and Windows. Installed, not ported. It has no live view for
  a person; that part is ours. See A computer of its own.

## Kernel primitives

These are the whole kernel. Everything else is an extension built on them.

1. **Extension host.** Finds, loads, reloads and unloads extensions.
2. **Extension points.** Typed registries. An extension defines a point; others
   contribute to it.
3. **Commands.** The one unit of "do something", reachable from the app, the
   `un` command, MCP and automations from a single definition.
4. **Streams.** A typed subscription an extension defines: a snapshot, then
   changes in order. The thread and sidebar feeds are streams.
5. **Store.** Typed collections and a key-value store per extension, with a
   change feed.
6. **Bus.** Typed events, durable or not. Triggers and hooks listen here.
7. **Settings and secrets.** Schema-described settings per scope. Secrets
   behind a capability.
8. **Scheduler.** Durable timers with a missed-run policy.
9. **Protocol.** The fixed set of RPCs every client speaks.
10. **HTTP routes.** An extension can add a route to the kernel's HTTP server:
    a webhook, a file download, another app's protocol. Only the kernel's own
    `/mcp` route is built; the `http/route` point needs routes that come and
    go with their extension (one catch-all route that looks contributions up
    per request), and a rule for who a request on such a route is.
11. **MCP server.** Commands marked for agents, served as tools.
12. **Themes.** Values for the design tokens, contributed by extensions and
    resolved to one for every token.
13. **Views.** The kernel does not draw. It serves each extension's view files
    to the app and says when they change.

Threads are not on this list. They are an extension, and the one that proves
the list is enough.

### Extension host

An extension is a folder with up to two halves:

```text
cost-on-rows/
  extension.json     name, version, description, entry
  src/index.ts       kernel half: Extension.make({ activate }), on Effect
  views/             view half: JavaScript the app runs (see Views)
```

The folder name is the extension's id. `extension.json` is data so the host
can list, validate and, later, ask for permissions without running code. An
icon and an SDK range join it when something enforces them. `capabilities`
lists what an extension may do beyond the defaults: `secrets` (read its own
secrets), `settings` (reach other extensions' settings), `credentials`
(issue bearer tokens that call the kernel as a caller it names), `devices`
and `links` (see Machines), and `commands` (run other extensions' commands
and subscribe to their streams through the SDK's `Calls`, as an automation or
a bot at a level it names; see Trust for what that reaches).

Rules:

- Everything `activate` registers is owned by the extension's Scope. Unloading
  closes the Scope and every registration disappears. No extension writes
  cleanup code.
- A process an extension starts through the SDK's `ChildProcessSpawner` ends
  with the scope that started it, a command's or the extension's: it gets
  SIGTERM, and SIGKILL two seconds later. A `kill` that names its own
  `forceKillAfter` takes that, else the command's own, else the two seconds;
  a command opts out with `forceKillAfter: Duration.infinity`, which waits
  with no limit, and asks for a longer grace with a longer time. Each signal
  is sent to the process's group, which it leads unless its command sets
  `detached: false`, so what it started ends with it. So no program that
  ignores SIGTERM keeps a command, an unload or a stop waiting; a built-in's
  layers spawn through that service too, never through a `NodeServices` of
  their own, and a built-in that uses `node:child_process` directly gets no
  bound from the kernel and names its own (`github/src/gh.ts`,
  `projects/src/files.ts` and `index.ts`,
  `orchestration/src/host/thread-moves.ts`, `terminal/src/daemon.ts`).
- Sources, in order: built in (`extensions/` in this repo), the user's own
  (`~/.un/extensions`), a space's (`~/.un/spaces/<space>/extensions`), a
  project's (`.un/extensions`). A later source with the same id replaces an
  earlier one. That is how a user customizes a built-in extension: copy it
  and edit. Only the built-in and space sources are implemented.
- A file change reloads that extension only, in both halves. If the new
  version fails to load, the last good version stays active and the error is
  shown. A watcher's event only makes the host look: it reloads when the
  extension's own files (outside `node_modules` and dot-folders) differ in
  path, size, time or inode from what it last tried to load, since macOS
  reports writes made shortly before a watcher started. A reading in which a
  file changed in the millisecond it began or later equals no other, so the
  next event reloads.
- On macOS the host's watcher runs on a worker thread of its own. Node watches
  a folder there through FSEvents, and libuv keeps one event stream per event
  loop, recreated whenever any watcher on that loop starts or stops; a change
  made at that instant is never reported, and `git`'s watchers start and stop
  often. A worker thread has its own loop, so its watch loses nothing to them.
  The kernel hands the host `apps/cli/src/worker-watch.ts` through
  `ExtensionHostConfig.watcher` and imports that module only on macOS;
  elsewhere it gives none, no worker starts, and the host waits for the file
  system's watcher before its first scan. A given watcher is not waited for:
  the kernel loads from a scan and is ready, and once the worker says it
  watches, after the first loads, the host reads its folders again. The worker
  runs from its source text, so it loads none of our modules and no
  TypeScript, which keeps it small and quick to start. It follows a watched
  folder given as a symbolic link. Its error or exit, or its folder removed or
  replaced, fails the stream, and the host restarts it and reads again;
  closing the stream terminates it, waiting at most a second. Other watchers
  stay on the main thread: `git`'s and an extension's own watch, so they still
  lose a change at such an instant.
- One load queue for the whole host, so two loads never interleave.
- **The extensions found at start load in the background.** The host is built
  before any of them loads, so the protocol is served while they do (see
  Protocol), and `Start` (`packages/kernel/src/start.ts`) counts them and says
  when the last has loaded or failed: that is when the kernel has started,
  `Extensions.started` resolves, then what waited for the start runs. A load
  that dies still starts the kernel, logging why. A stop during the start
  interrupts the load first, then unloads what had loaded.
  `ExtensionHost.layer`, which tests and the benchmark build, returns once
  started; the kernel builds `layerStarting`.
- The user's extension folder, and each space's, is a Git repository. Edits
  are live as soon as they are saved; they become a change when they are
  recorded, one commit per change (see MCP and the `un` command). "Undo"
  reverts it and reloads; "Keep" marks it reviewed. The change card's `+18 −2`
  is that commit's diff. What was already in the folder on first use is
  recorded as a starting point that cannot be undone. The repository's
  `.git` must be a real folder, an extension's folder may not hold a `.git`,
  and `node_modules/` is ignored from the start.
- A manifest's `entry` must be inside the extension's folder.

What does not hot reload: the app's Rust crates, the kernel itself and the
contracts. Those need a new build. State an extension holds only in memory is
lost on reload, so anything worth keeping goes in the store.

### What can be turned off

Turning an extension off unloads it, so everything it registered is gone until
it is turned on again. How far the user can go depends on where the extension
comes from. Any of them can be modified.

| Kind                                | Turn off | Remove                          |
| ----------------------------------- | -------- | ------------------------------- |
| Required                            | No       | No                              |
| Built in                            | Yes      | No: its files ship with the app |
| From the catalog, or the user's own | Yes      | Yes                             |

- **Required** is a short list: what the user could not get back from losing
  using the app alone, and what an app for coding makes no sense without.
  - `shell`: the window.
  - `threads`: the conversations and the agents' runs.
  - `themes`: every view reads its tokens.
  - `extensions`: the page and the commands that turn things back on.
  - `machines`: pairing, and who may reach this computer.
  - `spaces`: people and roles.
  - `git`: `threads` needs it for the worktree of each thread and for
    checkpoints.
  - `source-control`: pull requests, checks, issues and accounts, under every
    code host.
  - `connections`: the signed-in accounts that code hosts and trackers use.
- **A required extension says so** with `"required": true` in its
  `extension.json`. The host honors that only from the built-in source, so
  nothing installed can make itself permanent, and the kernel still knows no
  feature by name. Not built yet: `ExtensionManifest` has no `required`, so a
  space extension can still replace `machines` (unloading it closes the
  listener and every device's connection, which its tests use).
- **Built in** is every other extension that ships with the app. Its manifest
  says whether it starts on (the agents, `github`, `tailscale`, `terminal`) or
  off until the user asks for it (another code host, a language). Asking for
  one that is off downloads nothing.
- **The last two are not listed on the Extensions page.** `source-control`
  and `connections` are layers under the extensions a user knows
  (GitHub, Linear), with nothing of their own to turn on, so their manifests
  say `"listed": false`. One appears only once the user has modified it, so
  that it can be reset.
- **Turning every agent off is allowed.** A new thread then says to turn one
  on.
- **What is on is a setting,** changed by `extensions.enable` and
  `extensions.disable`.
- **Modifying a built-in extension**, a required one included, is the copy
  that Extension host describes. The original stays in the app. If the copy
  fails to load, at start or on reload, the original loads and the error is
  shown. `extensions.reset` deletes the copy, and `un run extensions.reset`
  does it from a terminal when the window is what broke.
- **A copy stops receiving the app's updates.** It records the version it was
  copied from. When the app ships a newer original, the Extensions page says
  so and shows the difference, and the user merges it or resets.

### Extension points

```ts
export interface ExtensionPoint<Descriptor, Implementation> {
  readonly id: string;
}

export const contribute: <D, I>(
  point: ExtensionPoint<D, I>,
  contribution: { readonly descriptor: D; readonly implementation: I },
) => Effect.Effect<void, never, Scope.Scope | ExtensionContext | Registry>;
```

Descriptors are data and can be listed over the protocol; implementations are
functions and stay in the kernel. The kernel keeps a frozen copy of each
descriptor, so it cannot change after it is checked.

- A point's id names the extension that defines it: `threads/provider`
  belongs to `threads`.
- Any extension can read the descriptors of any point. It gets
  implementations only for a point it defines, and for its own contributions
  to another's. Nobody but the kernel gets the implementations of commands,
  streams, settings and themes, so no extension can run another's command
  past its access level.

Points the kernel defines: `command`, `stream`, `setting`, `event`,
`theme`, `language`, `http/route`. Points extensions define:

| Point                     | Defined by       | A contribution is                                        |
| ------------------------- | ---------------- | -------------------------------------------------------- |
| `threads/provider`        | `threads`        | An agent: Claude Code, Codex, anything over ACP          |
| `threads/item`            | `threads`        | A kind of transcript item                                |
| `machines/route`          | `machines`       | A way to reach a kernel: Tailscale, SSH, a tunnel        |
| `machines/computer`       | `machines`       | A company that rents computers: boat.dev, Railway        |
| `source-control/provider` | `source-control` | A code host: GitHub, GitLab, Azure DevOps                |
| `threads/issues`          | `threads`        | What names an issue for a thread: the code hosts' issues |
| `connections/service`     | `connections`    | A signed-in service and its accounts                     |
| `inbox/source`            | `inbox`          | Where inbox items come from                              |
| `automations/trigger`     | `automations`    | What can start an automation                             |
| `workflows/definition`    | `workflows`      | A workflow: a name, a version, an access mode and a body |
| `import/source`           | `import`         | Another app whose projects and threads can be brought in |

### Commands

```ts
export const Greet = Command.make("hello.greet", {
  title: "Say hello",
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ message: Schema.String }),
  access: "read", // "read" | "write" | "destructive" | "admin"
  expose: ["palette", "cli", "agent"],
});

yield * Command.handle(Greet, ({ name }, caller) => Effect.succeed({ message: `Hello, ${name}` }));
```

- One definition gives a palette entry, `un run hello.greet --input '{"name":"Ana"}'`,
  an MCP tool, an automation action and a button target.
- **A caller's level decides which commands it may run.** Read only and ask
  for approval run `read`; accept edits adds `write`; approve for me adds
  `destructive`; full access adds `admin`, which marks a command that changes
  the app or this machine's setup. The level ids are T3 Code's: `read-only`,
  `approval-required`, `auto-accept-edits`, `auto`, `full-access`. A refused
  command says which level it needs.
- A command exposed to agents takes an object as input and has an id of 64
  characters or fewer, because MCP clients reject a whole tool list over one
  bad tool. `expose` may also name `link`: such a command is reached by a
  linked machine's connection (see Kernel links), and with `link` alone by
  no other agent; the same input and id rules apply.
- A command that says `acceptsAutomations` is one an automation's command
  action may run (see Automations); every other command is refused to one.
  `command.list` shows the flag.
- A command that says `listedToAgents` is one a thread's agent needs in
  nearly every thread (`threads.create`, `read`, `send` and `wait`). A client
  that asks for the short tool list is listed only those, and `searchTools`
  and `callTool` find and run the rest (see MCP and the `un` command); every
  other client is listed every command exposed to agents.
- A command's id starts with its extension's id, so two extensions cannot
  claim the same one.
- Every invocation carries a `Caller`: who (a person, an agent, an extension,
  an automation, a bot, another kernel), at which level, in which space, from
  which thread, on which machine the work runs (`machine`), and, for a remote
  connection, the paired device it proved it is (`device`). A level only
  narrows. `access` plus the caller decides whether approval is needed.
- A handler is a service call. Transports decode, call one command and map
  errors. No logic lives in an RPC handler or an MCP tool.

### Streams, store and bus

```ts
const Runs = Collection.make("runs", {
  schema: AutomationRun,
  key: "id",
  indexes: ["automationId", "startedAt"],
});

const runs = yield * Store.collection(Runs);
const live = runs.watch({ where: { automationId } }); // snapshot, then changes

export const PullRequestOpened = Event.make("github.pull_request.opened", {
  payload: PullRequestRef,
  durable: true,
});
```

- A stream has an input Schema and an item Schema, and is subscribed by id like
  a command is invoked. It declares `access` as a command does, the kernel
  checks the caller's level before subscribing, and the handler receives
  `(input, { after, caller })`. Items carry a sequence number, and a subscription can
  resume after one: if nothing was missed it gets only what is new, and if
  anything was missed it gets a fresh snapshot. There is no replay. A
  sequence kept only in memory starts at the kernel's start time, so resuming
  against a restarted kernel always gets a fresh snapshot.
- Collections are namespaced by extension id. An extension cannot read
  another's collection without it being exported.
- No extension writes SQL migrations. Collections are documents with declared
  indexes; a schema change is a new Schema version with a decoder for the old
  one. This keeps unload and undo safe.
- Orchestration does not use generic collections. It has its own tables,
  following T3 Code.
- The store's database runs in WAL with `synchronous = NORMAL`, as the
  orchestration database does, so a write commits without syncing to disk:
  the last transactions before a power loss or an OS crash can be lost, while
  a crash of the kernel loses nothing and the database stays consistent.
- **Bus.** A durable event is stored with a sequence number and delivered at
  least once: each subscriber keeps the last sequence it handled, so a restart
  resumes where it stopped, and handlers must tolerate a repeat. Other events
  live in memory only.
- **Scheduler.** Not built in the kernel. `automations` keeps its own: when
  each trigger is next due is stored with the automation, one timer sleeps
  until the earliest, and a late one is handed to the automation's grace
  policy (see Automations). The kernel's scheduler is built when a second
  extension needs timers.

### Settings and secrets

A setting is a choice someone made: the theme, the default model, which GitHub
account a space uses, when worktrees are cleaned up. A secret is a value that
must never be shown or leaked: an API key, a token, a webhook's signing
secret, this machine's private key.

Settings:

- **Each setting is declared once,** with a Schema and a default, by the
  extension that owns it, under that extension's id. Nothing has to be saved
  for a default to apply.
- **Settings are the user's, not a space's.** There is one set for the whole
  install: theme, keybindings, default model, how threads behave. A second
  space does not start from zero.
- **A space overrides only what must differ.** Out of the box that is its
  accounts, its agent sign-ins, its MCP servers and its own extensions. The
  user may override anything else for one space, such as a different theme to
  tell Work from Personal at a glance.
- **A project may override** a listed set of settings, as T3 Code allows.
- **The narrowest wins:** project, then space, then the user's.
- **The device** keeps what belongs to one screen (font size, sidebar width,
  which notifications). The app stores those itself and the kernel never sees
  them.
- **They are readable files:** the user's in `~/.un/`, a space's overrides in
  its folder, so both travel when they are brought to another machine.
- **Changing a setting is a command,** so an agent can do it when its access
  allows, and every client hears the change on a stream.
- **Keybindings are settings.** A binding ties a key to a command id, with a
  condition for when it applies, and the user can rebind any of them.

Secrets:

- **A field is marked secret in its Schema** (`Setting.Secret`), and the
  extension's manifest lists `secrets` in its capabilities. Its value is stored apart from
  the settings file, which only records that a value exists.
- **Where a secret may sit.** It is a direct field of the setting's object,
  optional or nullable if needed. Anywhere else (the whole value, nested, in
  a list) the setting is refused when it is declared. Sending `"stored"` back
  keeps the saved secret, and an empty value removes it.
- **Other extensions' settings** are out of reach unless the manifest lists
  the `settings` capability, which the `settings` extension does.
- **Where they are kept,** as in T3 Code. The kernel keeps one file per
  secret in a folder only the user can read, because it often runs with no one
  logged in, where a keychain is locked. The app keeps its own credentials
  (its device key, its saved links) in the operating system's keychain, and
  the phone in its secure store. A secret may also be a reference to a
  password manager (`op://vault/item/field`), read when it is needed.
- **When permission is needed, the user is asked.** If the operating system
  wants consent to use the keychain, the user sees that prompt, and an
  extension that wants to read its secrets for the first time asks too.
  Nothing works around either.
- **A secret never leaves the kernel as a value.** Clients see "stored". Logs
  and errors are scrubbed. An extension reads only its own secrets, and only
  when its manifest declares it.
- **A process gets a secret at start, in its environment,** and nowhere else:
  an MCP server's key, the GitHub token of a thread.
- **An extension's own named secrets.** Where a setting's fixed fields cannot
  hold a secret, such as one per variable of each MCP server, the SDK's
  `Secrets` keeps a value under a name the extension chooses (letters,
  digits, `.`, `_` and `-`), one file each in
  `<space>/secrets/<extension id>/`, through the same store as settings'
  secrets. It needs the `secrets` capability, no client or other extension
  reads one, and an extension being tried by `extensions.check` reads them
  and changes none. They are the extension's stored data: they survive its
  removal, as its store and data folder do, and the person removes them.
- **When an agent needs a secret from the user** it asks through a command.
  The user types it into a private field, the value goes to the store behind a
  one-use reference, and it never enters the conversation.
- **Secrets are not part of a space import** unless the user chooses it.

### Views

A view is JavaScript that the app runs to draw part of the window. It lives in
an extension's `views/` folder, the kernel serves it, and the app runs it on
`rune-psychoscript`, the engine opencode-rune's plugins use. A view builds the
app's native elements directly, so an interaction never waits on the kernel.

```js
// extensions/threads/views/details.js (a sketch)
const { view, ui } = require("@unblock/view");

module.exports = view.define("threads.details", {
  fits: ["popover", "panel.right"],
  render: ({ thread }) =>
    ui.col({ gap: "md" }, [
      ui.text(thread.title, { size: "title" }),
      ui.button({
        text: "Open pull request",
        onPress: () => view.run("github.pr.open", { thread: thread.id }),
      }),
    ]),
});
```

A view can do three things: draw with the contract's nodes, read streams and
settings, and run commands. Files, processes, the network and secrets are out
of its reach; anything that needs them is a command in the kernel half. That
keeps a view safe to hot reload.

**This is where we part from opencode-rune.** Its plugins read and change
files, run programs and reach the network through their services, behind one
prompt before a plugin first runs
(`crates/opencode-plugin-spec/docs/writing-a-plugin.md`). Ours cannot. When
every effect is a command, an agent, the phone app, a bot or another machine
can do the same thing with no window open, and the sandbox and the audit have
one place to look (see Trust). So an OpenCode plugin does not run in our app
unchanged: its drawing carries over, and its effects become commands.

**The contract** is one source in `packages/contracts`: the nodes a view may
draw, the tokens it may name, and the few services it may call. The TypeScript
declarations view authors see, a JSON schema, its docs and the Rust decoders
in the app are generated from it by the generator copied from opencode-rune
(see The app), and it only gains entries.

**A render is kept by a version.** A view wraps what it draws in a memo keyed
by a version that changes only when the drawing should, so an unchanged frame
runs no JavaScript, as opencode-rune's `view.Memo` does.

**What the spike found the view host must do** on `rune-psychoscript`:

- Keep the last good drawing of a view on screen when it throws or runs out
  of time. The engine's default replaces it with an error card.
- Give long lists to the app, not to the script: past about 5,000 rows a
  script-held list slows down on every append.
- Pass radii and font sizes from the theme itself; the engine resolves only
  colors and shadows by name.
- Tell view authors what the language lacks: `Intl`, `Proxy`, `Reflect`,
  private fields and `eval`. Dates and numbers are formatted by the app.
- Limit regular expressions: the engine cannot interrupt one that runs away.

**How much a user can change**, from cheapest to deepest:

1. **Theme.** Colors, fonts, radii and background images. Data only.
2. **Layout.** Every view has an id and a default place. A layout setting
   moves a view to another slot it fits, reorders or hides it. Moving thread
   details from a floating popover to the right panel is this, with no code.
3. **Add.** Any extension can put a view in a slot: a sidebar section, a
   badge on a thread row, a header item, a composer accessory, a right-panel
   tab, a page, a settings page.
4. **Replace.** The shell is itself built-in views: sidebar, thread row,
   header, thread details, page frame. A space extension that defines a view
   with the same id replaces it. Changing how a thread row looks is this.
5. **Feature crates.** What a view cannot do well is Rust in the app (see The
   app): the timeline, the composer's editor, the terminal, the browser pane,
   the code and diff views. A feature crate still offers commands, settings
   and slots, so a view places it, sizes it, themes it and fills its slots (an
   item renderer per transcript kind, message actions, composer accessories),
   and an agent runs its commands. An extension cannot replace a feature crate
   or rewrite its insides. That is what moving a feature to Rust costs the
   user, so a feature moves only when a view has proved too slow.

**The boundaries**, which keep this from spreading through the codebase:

- No CSS and no free-form styling. A view names tokens and node properties.
- No native code in an extension, and no per-frame scripting: hover, focus and
  motion are node properties.
- An extension cannot reach into another's view. It fills a slot or replaces
  the whole view by id.
- A new need is met by adding a slot, a token or a reusable node to the
  contract. Never by a special case in the app, and never by a node or service
  that only wraps one feature crate for a thin view around it: a feature crate
  draws its own insides.
- A view has one half, in each window. A second half that lives once per
  process, like an opencode-rune plugin's app half, is not decided; it waits
  for a view that needs process-wide state.
- Slots belong to extensions. The app defines one, `window`. `shell` fills it
  and defines `sidebar.section`, `page`, `panel.right` and `popover`;
  `threads` defines `sidebar.thread-row`, `thread.header`, `thread.item` and
  `composer.accessory`.

**Which kernel's views.** The app has one home kernel: the local one on a
desktop, or the machine the web app was opened from. Its space
supplies the views, themes and layout. Threads on other machines arrive as
data from those machines and are drawn by the home kernel's views.

### Themes

A theme is a contribution to the `theme` point: an id, a name, a dark variant,
a light variant or both, and optionally fonts and radii. A variant gives colors
by token. The tokens live in `packages/contracts/src/theme.ts`: opencode-rune's
56 view tokens by the same names, so a drawing made for its plugins carries
over, and three of ours. The default theme's dark values are the Paper file's.

- Views name tokens and never a raw color, so every theme reaches every view.
- A theme may leave any token out. A missing token takes the value of the
  token it falls back to (`themeFallbacks`), then the default theme's. A theme
  with one variant shows it in both appearances. So adding a token never
  breaks a theme someone wrote, as long as the token has a fallback or a value
  in the default theme, which a test holds.
- `themes.resolve` returns a value for every token, font and radius of one
  theme in one appearance. Clients draw with that and hold no fallback logic.
- Elevation is three named levels a node asks for (`raised`, `floating`,
  `overlay`). The app owns their shadows; a theme does not set them yet.
- A theme may set a background image or color for the window, the sidebar and
  the thread area. Not built yet.
- The user picks one theme for light and one for dark, or pins one. That
  choice is a setting (`themes.selected`), so an agent can change it with a command.
- Code and diff colors are a token group of their own, added with those views.

### Protocol

```ts
// packages/contracts/src/rpc.ts
const Listing = Schema.Union([
  Schema.Struct({ caller: Schema.optional(Caller), schemas: Schema.optional(ListedSchemas) }),
  Schema.Void,
]); // ListedSchemas: "input" | "all"

export class KernelRpcs extends RpcGroup.make(
  Rpc.make("kernel.hello", {
    payload: ClientHello, // { protocol: Int, caller?: Caller }
    success: KernelHello, // { protocol, version, machine: { id, name? }, caller: CallerSummary, starting? }
    error: Schema.Union([ProtocolUnsupported, LinkGone, CredentialInvalid]),
  }),
  Rpc.make("command.list", {
    payload: Listing,
    success: Schema.Array(CommandEntry), // CommandDescriptor with input and output optional
    error: Schema.Union([CredentialInvalid, ConnectionBusy, KernelStopping]),
  }),
  Rpc.make("command.invoke", {
    payload: CommandInvocation, // { id, input, caller? }
    success: Schema.Unknown,
    error: Schema.Union([CommandError, ConnectionBusy, CredentialInvalid, KernelStopping]),
  }),
  Rpc.make("stream.list", {
    payload: Listing,
    success: Schema.Array(StreamEntry), // StreamDescriptor with input and item optional
    error: Schema.Union([CredentialInvalid, ConnectionBusy, KernelStopping]),
  }),
  Rpc.make("stream.subscribe", {
    payload: StreamSubscription, // { id, input, after?, caller? }
    success: StreamItem, // { sequence, item }
    error: Schema.Union([StreamError, ConnectionBusy, CredentialInvalid, KernelStopping]),
    stream: true,
  }),
  Rpc.make("extension.list", {
    success: Schema.Array(ExtensionStatus),
    error: Schema.Union([CommandFenced, CredentialInvalid]),
  }),
  Rpc.make("extension.watch", {
    success: ExtensionEvent,
    error: Schema.Union([CommandFenced, ConnectionBusy, CredentialInvalid]),
    stream: true,
  }),
  Rpc.make("kernel.status", {
    success: KernelInfo, // { version, pid, startedAt }
    error: CredentialInvalid,
  }),
  Rpc.make("kernel.stop", {
    payload: KernelStop, // { caller? }
    error: Schema.Union([StopRefused, CredentialInvalid]),
  }),
) {}
```

`CallerSummary` is `{ who, level, device?: { id, kind: "client" | "link" }, fenced }`.
`view.watch`, which streams views to the app, comes with the view contract.

- The set is fixed and small. Extensions add commands and streams, never RPCs.
- **`kernel.hello`, `kernel.status` and `kernel.stop` are the kernel's own,** so they answer
  even when every extension failed to load. `kernel.status` gives the
  version, pid and start time, which the host provides as `KernelProcess`
  (`apps/cli` gives Node's). `kernel.stop` ends the kernel through the same
  scope a stop signal closes: extensions unload in order, listeners close,
  running threads are left for the next start to recover, and the Unix
  socket, opened first, closes last, so a kernel that stopped answering has
  finished stopping. Only a person at full access on the Unix socket may call
  it: it refuses a remote device, any caller naming a `thread` or a
  `device`, an agent and a lower level, each with its own sentence. It is not
  a command, so no MCP session, local or over HTTP, can reach it.
- Two transports carry it. A WebSocket at `/ws` serves the app on every
  platform, the `un` command on another computer and other kernels; it is a
  listener of its own, off until `machines.listen` turns it on, bound to
  127.0.0.1 by default, with TLS 1.3 inside it (see Getting access). The MCP
  HTTP server never leaves loopback. A Unix socket serves the `un` command
  and local agents, with the file's permissions as the credential. It lives in the
  user's runtime folder under a name made from the home's real path, because a
  socket's path may be at most 107 bytes. That folder must be a real folder
  owned by the user with mode 700; the kernel and every client check it and
  refuse otherwise.
- **Each transport sets a ceiling for its callers,** and there is no default.
  The Unix socket's is the local user at full access. On the WebSocket the
  ceiling is per connection: the device's level, as
  `{ who: "person", level, device }`, and changing it ends the connection. A
  caller sent by a client can only lower the level, and the identity a client
  claims counts only on the local user's transport. On the WebSocket a client
  may only narrow `who` from a person to an agent, never set `thread`,
  `space` or `device`; `un mcp --machine` does, so the kernel holds a remote
  MCP session to the commands exposed to agents.
- **A thread's credential narrows the Unix socket.** A request on it may
  carry the header `unblock-credential` with a credential the kernel issued
  to a thread; the kernel resolves it on each request, as `/mcp` resolves a
  bearer, and runs the request as that caller, which the request's own
  caller can only narrow further. An unknown or revoked credential, or one on
  any other transport, fails with `CredentialInvalid` and runs nothing.
- **The kernel's HTTP server** listens on 127.0.0.1 only, on a free port
  chosen at start, and is a service the host provides (`apps/cli` gives it
  Node's). Its ceiling for a request is the caller of the bearer token the
  request carries, and MCP over HTTP has no field for sending another. A
  request is checked in this order before MCP reads it: its `Host` must name
  this server (127.0.0.1 or localhost with its port), it must carry no
  `Origin` (web pages are refused, and no CORS header is ever sent), and its
  `Authorization` must hold a live token; the first two fail with 403, the
  last with 401.
- **Credentials.** `Credentials.issue(caller)` in the SDK, behind the
  `credentials` capability, returns a random 256-bit token, the address
  to send it to and the kernel's local socket. The token lives in the kernel's memory only, is compared in
  constant time, and stops working when the issuing Scope closes or its
  `revoke` runs. `caller` may be an Effect the kernel runs on every request,
  so a bearer's level can follow something that changes, such as a thread's
  access mode.
- **The kernel owns its points.** For `command`, `stream`, `setting` and
  `theme` it takes the owner from the extension that contributed, checks the
  descriptor against its contract, and requires the id to start with that
  extension's id. Theme ids are therefore `themes.dark`, not `dark`.
- `command.list` returns every command's descriptor and `stream.list` every
  stream's, without their JSON Schemas unless asked: `schemas: "input"` adds
  each one's input, and `schemas: "all"` also a command's output and a
  stream's item. Every command's schemas together are over 600 KB, so a client
  asks only for what it uses. A client may send a caller, narrowed as `command.invoke`'s is. Both list
  through one filter (`Commands.listedFor`): a caller with an origin is held
  to its link's level as it is now, a fenced one sees only what accepts links
  and its level reaches, and one whose link is gone sees nothing; any other
  caller sees everything and is refused at the call. The `un` command lists
  streams from `stream.list` (`un watch` with no stream), and `un mcp` its
  tool list from `command.list` with `schemas: "input"`; a thread's agent's
  MCP server reads the kernel's commands directly.
- **A kernel answers from the moment it accepts connections.** While it
  starts, pings, `kernel.hello`, `kernel.status`, `kernel.stop`,
  `extension.list` and `extension.watch` answer at once; `command.list`,
  `command.invoke`, `stream.list`, `stream.subscribe` and MCP's tool list and
  calls, on the socket, the WebSocket and `/mcp` alike, wait until it has
  started and then run exactly as they would have, with the caller's level,
  fence and credential checked then. A wait ends when the kernel has
  started, when the caller leaves, or when the kernel stops first, which
  fails it with `KernelStopping`. So a command that exists once loaded is
  never refused as unknown, and one no extension has is refused once the
  kernel has started. A client learns how far a start is from `kernel.hello`'s
  `starting` (`{ extensions, loaded }`, absent once started), sees each
  extension load on `extension.watch`, and waits for the start with any
  waiting call, such as `command.list`. A waiting call holds no lock and no
  place among its connection's running commands; 64 may wait per connection
  (per thread over `/mcp`) and 1,024 in all, and the next one is refused with
  `ConnectionBusy` (`limit: "starting"`). Once started, the gate is one
  boolean read per call. `un serve --detach` still returns only once the
  kernel has started, and `un status` says `starting, 9 of 16 extensions
  loaded` (with `--json`, `starting`) and leaves out what needs commands;
  `un ext list` puts the same line before the extensions loaded so far.
- **`kernel.hello` is a client's first call** on any transport. The client
  sends the protocol it speaks (`PROTOCOL_VERSION`, now 1) and may send a
  caller, narrowed as for `command.list`. The kernel answers with its
  protocol, its version, the machine's id (its key) and name, and what the
  connection acts as after the kernel's rules: who, level, the device and its
  kind when there is one, and whether it is fenced. It never names a thread,
  a space, a path or the pid, so it answers a fenced link too, as
  `kernel.status` does. A client on another protocol gets
  `ProtocolUnsupported`, whose message says which side to update. The name
  is the `machines.name` setting: `machines` hands the kernel how to read it
  with `Machine.provideName`, and `name` is absent while no extension does.
- Contracts only gain fields. Renaming or removing one needs a decision.

### MCP and the `un` command

- The kernel serves MCP over HTTP at `/mcp` and over stdio through `un mcp`,
  using `effect/ai/McpServer`. Tools are the commands exposed to agents, named
  by the command id with each `.` as `_`, from one definition both transports
  use (`McpTools` in the kernel). Over stdio a client is told when the tool
  list changes.
- **A client that asks is listed a few tools and searches for the rest,** as
  T3 Code does. A request that sends the `un-tool-exposure` header
  (`deferred` or `deferred-proxy`, which the ported ACP adapters and the
  stdio bridge send for the agents that freeze their tool list per turn) is
  listed the commands marked `listedToAgents` it may reach, plus
  `searchTools` and `callTool`; upstream's two modes get the same list here,
  because our HTTP transport cannot push a changed one. Every other client
  is listed every command it may reach, without those two: Claude Code and
  Codex defer tools themselves, show each tool's own name in a thread's
  activity and keep their per-tool permission rules. Both stay callable by
  name for every client. The kernel reads only the header, never which
  agent sent it.
- **A client can name the tools it is listed.** A request that sends
  `un-direct-tools` with tool names separated by commas is listed only those
  it may reach. Codex's second, direct-only registration sends
  `threads_wait,threads_delegate`, so its code mode runs those blocking
  calls as plain tool calls; its main registration disables the two.
- `searchTools` takes a query and ranks the commands exposed to agents that
  this caller may reach (the same exposure and link fence as a call). Terms
  under 3 characters and common stop words are ignored, and words are
  compared with a trailing `s` stripped. A term in the id's words counts
  most, then one inside the tool's name, then one in its title or
  description; a command that matches more terms comes first. An exact tool
  name or command id answers only that tool, and nothing matching answers a
  one-line hint with an example query. Commands the caller can run come
  before those above its level, which name the level they need. It answers
  at most 8, each with its description and input schema, within 8 KB: a
  schema is left out before a tool is, a note says to search a tool's exact
  name for it, and a first tool over the cap alone keeps only the start of
  its description. `callTool` takes a tool's name and its `arguments` and
  runs it through the same path as a call by name, so caller, level, fences
  and input decoding are the same. Each command's search entry is made once
  per descriptor, and `un mcp` keeps its listing until an extension
  changes. Over HTTP the protocols both share have no stream for the
  server to push on, so a client sees a new tool on its next `tools/list`,
  and can call a tool by name as soon as its extension loads.
- `un mcp --level <level>` sets the level every call is made with, and
  defaults to read only. The user grants a level by writing it in their
  agent's MCP config. `un mcp` lists every tool, so an outside agent's
  per-tool permission rules keep working; `--tools search` gives the short
  list instead.
- Each provider session of a thread gets its own credential, issued by
  `threads` and injected into the agent's MCP config under the name `un`. A
  tool call arrives with the caller `{ who: "agent", thread, machine }` at the
  level of the thread's access mode as it is at that call. The credential is
  revoked with the session or the extension. Claude Code puts servers it is
  given ahead of its own config files, so a thread's `un` replaces one the
  user added by hand: inside a thread the agent acts as that thread, never at
  the fixed level of a hand-added `un mcp`. What the agent is told says only
  that it works in a thread and that `un` gives it the app's commands; an
  ACP agent that asked for the short list is also told to find the others
  with `searchTools` and run them with `callTool`, and its terminal fallback
  finds a tool with `acp-mcp-call searchTools` and runs it by name.
  Each session's config also names `readOnlyTools`, the tools a read-only
  caller may run (`Command.readOnlyTools`: the commands exposed to agents
  with `read` access), which Claude Code pre-approves in a read-only sandbox
  in place of upstream's list of its own tools.
- `un` is a plain command, not a terminal interface: `un serve`,
  `un stop`, `un status`, `un logs`, `un run <command>`, `un watch [stream]`,
  `un ext list`, `un pair`, `un approve`, `un connect`, `un link`, `un links`,
  `un unlink`, `un open`. `--machine <alias|address>` (or
  `UNBLOCK_MACHINE`) points `run`, `watch`, `ext list`, `mcp`, `pair` and `approve`
  at a paired machine, tried at each saved address in turn; what they print
  is the same; `link`, `links` and `unlink` take none, since only a person
  at the machine itself may link. `un connect` with no address lists the machines this
  machine's routes see, with the command to run for each one running
  Unblock, and takes a name a route sees, dialling it only when it answered
  as Unblock. `un pair` prints the best address for the device, and
  `un approve` each request's route, address and the route's hint. It lists and calls commands,
  so it never falls behind the app or MCP. No terminal interface is planned.
- **A kernel is started, checked and stopped by its home, never by pid.**
  `un serve` runs it in the terminal. `un serve --detach` starts it as a
  process of its own, waits until it has started, every extension found at
  start loaded or failed (or prints the kernel's own startup error and exits
  1), and prints one line of JSON:
  `pid`, `home`, `socket`, `log`, `version`. A second start on a home whose
  kernel runs exits 1 saying so. `un stop` calls `kernel.stop` and returns
  once the kernel closes a connection it holds open, which the kernel does
  last, after its socket stopped answering: the socket server stops
  listening before it closes a single connection. With no kernel running it
  says so and exits 0. A stop, by `un stop` or a signal, first destroys
  each local connection whose client stopped reading, since the protocol's
  shutdown waits for what it writes. It then interrupts the commands in
  flight on the socket and agents' MCP requests, with the HTTP server's
  20-second grace off: a command on the socket whose handler cannot be
  interrupted, such as the part of `threads.delegate` that records a task,
  is waited for, and an MCP request's is not. Then the extensions unload
  one after another, in the reverse of the order each was last loaded in;
  each logs at debug as it starts and finishes, counting what it added to
  its scope after it activated, and one still unloading after 10 seconds is
  named in a warning. Last, every HTTP connection is closed, busy or not.
  A stop that has not finished after 60 seconds, or that a second SIGTERM or
  SIGINT cuts short, logs one error naming the extensions still unloading
  and exits with code 1, so nobody has to `kill -9` a kernel that hangs.
  `un stop` waits 65 seconds; when the kernel gave up it prints that line
  and the log's path and exits 1, and a kernel still answering after that
  is an error naming its pid and log.
  `un status` prints one line, or with `--json` one object:
  `running`, `home`, `socket`, `log`, and when running `pid`, `version`,
  `startedAt`, `uptimeSeconds`, `starting` while it starts, `extensions` (`active` ids, and `failed`
  with each error and whether its last good version still runs), `machines`
  (the listener, routes, devices paired, connected and waiting, and links
  with how many expired) and `threads` (runs in progress and threads waiting
  for input). Those two come from `machines.status`, `machines.devices`,
  `machines.links` and `threads.list`, and are
  null when their extension is not loaded or the kernel is starting. These four act on this home only
  and take no `--machine`.
- **The home is closed to other local users.** It holds every space's
  database, with the threads' conversations, and the moves in flight. `un
  serve` makes the home with mode 700, and at each start narrows a home this
  user owns to 700 (the folder only, never what is inside), so files inside
  made with the default modes stay out of other users' reach.
- **Exit codes.** Every `un` command exits 0 on success and 1 when it fails,
  printing one line to stderr and no stack. Ctrl-C or SIGTERM ends any of
  them with 130. `un status` exits 3 when no kernel runs on the home.
- **Logs.** A kernel logs at `info` unless `--log-level` (error, warn, info,
  debug) says otherwise, or `UNBLOCK_LOG_LEVEL` when the flag is not given.
  At `debug` it logs each command's start and end with its id, the caller's
  kind, level, thread and device, its outcome (`ok`, an error's tag,
  `interrupted`) and duration; each extension's load, reload, removal and
  failure; and each remote connection's admission or refusal and end. Never a
  command's input or output, a secret, a pairing code or phrase, or an
  error's message from a command. In a terminal `un serve` prints Effect's
  readable format; piped, one logfmt line per entry. A detached kernel
  appends logfmt lines, and its own stdout and stderr, to
  `<home>/logs/kernel.log`; past 5 MB it is copied to `kernel.log.1` and
  emptied in place. The kernel's lines go to the file off its thread
  (`log-file.ts`): one asynchronous write of up to 64 KiB at a time, the lines
  logged meanwhile waiting in memory for the next, so a slow disk never
  stalls the kernel. Stopping waits for every line; an exit that skips the
  stop (`process.exit`, an uncaught exception) writes what waits
  synchronously from Node's `exit` event, where the batch in flight may
  appear twice, and a `SIGKILL` loses the lines not yet written, at most the
  batch in flight and those waiting. `UNBLOCK_LOG_FILE` names that file for the kernel
  `--detach` starts. `un logs [--lines N] [--level L] [--follow]` prints the
  end of it, both files read as one, and follows it until Ctrl-C.
- An agent outside the app (Claude Code in a terminal) uses `un mcp` or
  `un run`. This is how "ask any agent to change Unblock" works.
- **An outside agent signs in with a level,** which the user grants once:
  read only, ask for approval, accept edits, approve for me, or full access,
  the same five T3 Code has. The level decides which commands it may call,
  through each command's `access`. There is no prompt per call: a refused
  command says which level it needs. Changing settings, projects or links
  takes full access: those commands declare `access: "admin"`.
- **Inside a thread** the same rule holds with the thread's access mode as the
  level, and a child thread can never have a broader one than its parent.
  A command that takes a thread id decides whether a thread's agent may name
  another thread: `threads.read`, `threads.history`, `threads.list`,
  `threads.diff` and `threads.wait` read any thread, while `threads.send`, `interrupt` and
  `respond` take only the caller's own and the tasks it delegated (see
  Delegating), and every other command that changes a thread only the
  caller's own. `threads.wait` is the one that refuses
  the caller's own thread, which would never end while its agent waits. A thread's agent leaves `threadId` out to mean its own
  thread; any other caller has to pass it.
- **No caller hands an agent more access than it has.** For every caller,
  `threads.create` and `threads.setAccessMode` refuse an access mode above
  the caller's level, no thread's agent raises one, and
  `threads.send` and `threads.respond` refuse a thread whose access mode is
  above it. A thread's own agent never answers its own requests.
- **Work that came through a link** is fenced below full access: it reaches
  only commands and streams that accept links, which today are `threads`';
  it reads every thread there and changes only the threads its own link
  started (see Kernel links). A thread's
  agent calls another machine with `machines.call`, which never chains.
- **The Unix socket is the user.** `un run` typed in a terminal acts with the
  user's full rights, as anything in their terminal already can.
- **`un` in a thread's shell is that thread's agent.** `threads` hands each
  provider session's MCP credential to the agent's process as
  `UNBLOCK_THREAD_CREDENTIAL`, with the issuing kernel's socket as
  `UNBLOCK_THREAD_SOCKET` (through the MCP session's
  `agentDeviceEnvironment`, which the Claude adapter adds to Claude Code's
  environment), and `un` presents it as `unblock-credential` on every
  request to that kernel and to no other local kernel, so `un run`, `watch`, `ext list`, `status`,
  `stop`, `pair`, `approve`, `link`, `links`, `unlink`, `mcp` and `connect`'s
  lookups run at the thread's mode, link origin and fence. A credential the
  kernel doesn't know fails closed: "This shell belongs to a thread whose
  credential is no longer valid here". `--machine` and `UNBLOCK_MACHINE` are
  refused there; another machine is reached with `machines.call`. This keeps
  honest agents within their thread and is not a boundary (see Kernel
  links).
- Managing extensions is itself an extension, `extensions`. Its commands are
  what an agent uses to change the app: `extensions.list`,
  `extensions.create`, `extensions.check`, `extensions.diff`,
  `extensions.commit`, `extensions.undo`, `extensions.keep`, and the stream
  `extensions.changes`. The same extension owns the Extensions page, turning
  extensions on and off (see What can be turned off), and installing from the
  catalog (see Trust); those three are not built. It lives outside the kernel
  and reaches Git and the typechecker through the SDK's file and process
  services.
- **How an agent changes the app.** `create` makes a folder from a working
  template and returns its path. The agent edits files there with its own
  tools, and each save is live at once. `check` typechecks against the SDK,
  for at most two minutes, with a type checker it kills once a caller leaves
  (SIGTERM, then SIGKILL a second later: TypeScript 7's `tsc` ignores
  SIGTERM, and one left with no reader would block the command's end and the
  kernel's stop), refuses any file the compiler pulls in from outside the extension's folder,
  the SDK, the contracts, `effect`, the modules built-in extensions offer and
  TypeScript's own libraries, and tries
  an activation with its own registry, a store that keeps nothing and
  settings it cannot change, for at most ten seconds. `check` runs the
  extension's code, so it takes full access like `create` and `commit`.
  `diff` only reads and never creates the repository. `commit` records the edits as
  one change, with who made it, and is refused while `check` finds problems.
  `undo` reverts one change, and undoing the one that created an extension
  removes it.
- The SDK ships a skill that teaches an agent to write an extension, generated
  from the SDK's types and the view contract.

### The user's MCP servers

A user registers their own MCP servers once (a database tool, a design tool,
an issue tracker), and the threads they choose can use them whatever agent
runs there. The built-in `mcp-servers` extension keeps them and runs them.

- **The kernel is the only client of a user's server.** Upstream hands each
  enabled server to the agent's own program as its configuration when a
  session starts, its secrets in place, and proxies through its own endpoint
  only HTTP servers it signed in to. We run every server from the kernel and
  give agents two commands instead: `mcp-servers.tools` (on the short list)
  lists the tools of the servers the thread is offered, and
  `mcp-servers.call` runs one. That keeps one place in control and works the
  same for every provider: each call is a command, so the thread's access
  mode, the link fence and the offering are checked on every call; a server's
  secrets go only into the server's process, never an agent's program; and the
  agent's tool list holds two tools however many servers and tools exist.
  What it costs: an agent sees the user's tools through those two tools, not
  as its own, so its harness's per-tool permission rules do not apply to
  them; the kernel's do.
- **What a server is.** A program started over stdio (`command`, `args` and
  `env`, each variable a plain `value` or a `secret`), or an HTTP server
  (`url` and `headers`, each header a plain string or a `secret`), never
  both: `mcp-servers.set` refuses a server that names both or neither. At
  most 50, named as upstream names them (lowercase, digits, `-`, `_`, up to
  48). They live in
  the extension's own store, not in a setting, because `settings.set` is open
  to anything at full access, an agent included, and a setting cannot hold a
  secret per variable.
- **Only a person at full access adds, changes, offers or removes one.**
  `mcp-servers.set`, `remove` and `offer` are `admin` and exposed to the
  palette and the CLI only, so the kernel refuses every other caller: an
  agent and a machine over a link (held as agents), and an automation, bot or
  extension (`Calls` refuses admin commands). An agent cannot propose one
  either; there is no approval flow yet, so it asks the person, who runs the
  command. `mcp-servers.list` reads them for anyone with a read level,
  secrets shown as `{ "secret": "stored" }`. A project's switch is refused
  for an id no project has.
- **Who gets which server: nobody until the person says.** A new server is
  offered to no thread. `mcp-servers.offer` turns it on or off for every
  thread (the server's `enabled`), for a project, or for one thread, and the
  narrowest wins, as upstream's project and thread overrides do. A delegated
  task with no switch of its own gets what the thread that delegated it gets;
  a fork and a workflow's step follow their project like any thread. A thread
  a link started, at any level, and a thread that arrived from another
  machine and was not adopted get none, and neither does any caller that came
  through a link. Switching a server, changing it or removing it stops its
  processes; they start again on the next call where it is still offered.
- **Who uses a thread's servers.** A thread's agent uses only its own
  thread's. A person names a thread and needs the `auto` level, since both
  commands start programs: a paired device narrowed below it cannot start
  them. Automations and bots are refused; they reach a server through a
  thread's agent.
- **Below `auto`, only the tools the person chose.** A thread below the
  `auto` access mode runs only the tools the person listed in the server's
  `readOnlyTools` when they added or changed it (none by default), and is
  refused any other with how a person allows it; at `auto` and above every
  tool of an offered server runs, as a shell command would. The server's own
  `readOnlyHint` is only shown in the listing, for the person to choose by:
  a server, or a launcher that fetches its newest release, can change it at
  any listing.
- **One process per server and thread, started when the thread first needs
  it, never in a folder an agent or a repository controls.** A thread's
  worktree is where an agent at `auto-accept-edits` writes without approval,
  and launchers read code and configuration from the folder they start in
  (`npx` reads `./.npmrc`, `python -m` puts it first on its path, servers load
  `.env`), so a server starts in a folder of its own,
  `<data>/servers/<server>`, which the extension makes and removes with the
  server. It learns the thread's folder only as data, in
  `UNBLOCK_THREAD_FOLDER` (Effect's client speaks no roots on the protocol
  version it uses). Its environment is the user's, as the kernel was given
  it, less every `UNBLOCK_*` variable (the kernel's own and a thread's
  credential), plus the server's variables: the user's shell environment
  otherwise reaches it, as with any MCP client. It runs on the spawner the
  host gives extensions (killed two seconds after a stop), through Effect's
  `McpClient` over stdio, loaded only on first use. It stops after ten
  minutes without a call, when its thread is deleted, at unload and at
  `un stop`; a kernel killed with SIGKILL closes its input, which ends a
  server that follows the protocol, and leaves behind one that ignores that.
  A program that cannot start is reported as such. Kernel startup only
  subscribes to thread deletions.
- **An HTTP server gets one session per thread, and only what a person
  named.** Effect's `McpClient` speaks streamable HTTP: each message is a
  POST whose answer is JSON or an SSE stream read up to its response, a
  session id the server assigns is sent back, and closing sends the session's
  `DELETE`, which Effect bounds at five seconds. It opens no GET stream
  for messages the server starts, resumes no stream, and has no fallback to
  the older HTTP+SSE transport. It runs on `fetch` through Effect's
  `FetchHttpClient`, loaded with the transport (`src/http.ts`) only for the
  first HTTP session. A session opens when the thread's agent first lists or
  calls, and closes as a process stops. The URL is `https://`, or `http://`
  only to `127.0.0.1`, `[::1]` or `localhost`, refused at `set` otherwise,
  since a header's secret would cross the network in clear text; it holds no
  user or password. A redirect is never followed, to the same origin or
  another, for every request the transport makes: the client sends with
  `redirect: "manual"` and fails a 3xx, and the call says the server
  redirected and to which origin, so a header goes only where the person
  named. Nothing about the thread leaves the machine: no thread id, folder
  or project in a header, the URL or the client's info, and no trace header
  (propagation is off). A 401 or 403 is reported as the server refusing the
  headers it was sent, with `mcp-servers.set` as the fix.
- **At most 16 at once, processes and sessions together**, a new one
  stopping the least recently used idle one, and refused while every one is
  busy. A session costs the kernel little, but the cap bounds what the kernel
  keeps open for threads and what servers keep for it, and an idle session
  stopped for room costs one `initialize` to open again, so one cap and one
  eviction order serve both.
- **Bounded.** Each `tools` and `call` takes `timeoutSeconds` (60 by default,
  300 at most) for the whole call, starting or connecting included, and the
  caller has its answer at that limit: a listing asks four servers at a time
  within that one limit and names each server that had not answered by then,
  which is stopped. Each call and listing runs on a fiber in the runtime's own
  set and the caller only joins it, so a call that runs out of time, or whose
  caller leaves, is interrupted in the background, where its process is
  stopped or its session ended too: Effect's client bounds the cancel it sends
  and the session's `DELETE` at five seconds each, and the process is killed
  two seconds after it is asked to stop. Unloading the extension or `un stop`
  closes those sessions and then interrupts that set and waits for it, so a
  server that never answers holds a stop only those seconds. A message over
  1 MB stops the server or ends the session: an HTTP answer in JSON is read
  only up to that bound, and an event stream is bounded per event, and as a
  whole only by `timeoutSeconds`. A server that exits mid-call is reported and
  started again on the next call.
  A result reaches the agent as text, images, audio and binary resources left
  out with a note, cut at 32,000 characters with `truncated`; a listing gives
  input schemas only when one server is named and fits 24,000 characters,
  dropping schemas, then tools. What a server returns is untrusted text, given
  to the agent as a tool's result.
- **Secrets.** A secret variable is kept with `Secrets` as
  `<space>/secrets/mcp-servers/<server>.env.<VARIABLE>` (a variable's name is
  at most 64 characters), and a secret header as
  `<server>.header.<header>` (a header's name is kept in lowercase, up to 64
  letters, digits, `-` and `_`, never one the client sets itself or `fetch`
  refuses, and its value only tab, visible ASCII and `\x80`-`\xff`, each
  refused at `set` with the header's name), never returned by a read and never
  logged (the kernel logs no command's input). The URL can be a secret too,
  for one that carries a token: kept as `<server>.url`, checked by the same
  rule as a plain one, and listed as `{ "secret": "stored", "origin" }`, its
  scheme, host and port. A server that echoes one in a result, a tool's
  description or an error has each of its secret values replaced with
  `[secret]` before the agent sees it, and with them a secret header's part
  after its first space (the token after `Bearer`) and a secret URL's path and
  query, each when 8 characters or more, so it never reaches a thread's
  events; an HTTP failure reaches the agent as its status or the transport's
  own description, never the request. Sending `{ "secret": "stored" }` keeps
  it, leaving the variable or header out or sending the URL plain removes it,
  and removing the server removes them all.
- **Not built.** OAuth sign-in for remote servers (upstream's client sign-in
  and its gateway), the older HTTP+SSE transport, a GET stream for messages
  an HTTP server starts and resuming a cut stream (Effect's transport has
  neither),
  importing the servers agents' own config files name, prompts and resources,
  roots, telling a thread's agent in its instructions which servers it has,
  leaving `mcp-servers.tools` off the short list of a thread offered none
  (the kernel builds the short list from each command's fixed
  `listedToAgents`; it would need a per-thread question to the extension on
  every listing), and a view.

## Orchestration

T3 Code's orchestration-v2 is the baseline: the pipeline, the wire contract and
the behavior a user feels in the composer and the transcript.

```text
command ──▶ Orchestrator ──▶ EventSink ──▶ EffectWorker ──▶ provider adapter
            decides events    one SQLite     runs outbox         │
            no I/O            transaction    effects             │
               ▲                                                 │
               └──────────── results come back as commands ◀─────┘
```

### How it is ported

At T3 Code commit `21ac11ad` the folder `apps/server/src/orchestration-v2` is
about 128,000 lines without tests: `Orchestrator.ts` 19,000 in one function,
the Claude adapter 17,000, `ProjectionStore.ts` 12,000. Its big files hold
every feature interleaved, so none can be cut down without editing it in
dozens of places. They are ported whole, and what we have not built (side
chats, delegating to another machine) is simply not exposed as commands. The Git driver
is ported the same way: status, review diffs, commit and push sit in its files
unreachable from any command. So is upstream's archive: `thread.archive`,
`thread.unarchive`, `archivedAt`, the `archive` shell location and the
snapshot's `archivedThreads` remain in the ported contracts, unreached,
because nothing of ours dispatches them.

**A ported file starts as upstream's file plus a header, and may then be
changed.** Staying close to upstream keeps its fixes cheap to carry over, but
it is a means: where our design or our naming needs a file to differ, it
differs, and the difference is recorded. `vp run port` copies it
from the clone, adds the header naming the upstream path and commit,
rewrites import specifiers that name upstream's packages, and applies the
manifest's `renames`: ordered rules that replace T3 Code's names (the
product, environment variables, constants, tool names, prefixes, folders)
with `Unblock`, `unblock` and `un` in source files and file names. Data files, such as
recorded provider transcripts, are copied unchanged. What keeps an upstream
name: the header, the license, upstream links and package names in
`port.json`, and strings another program defines. Each ported package has a
`port.json` listing every file and where it came from.

- `port verify` rebuilds every file from the clone and fails on any
  difference, and on a missing clone unless told to skip. It is part of
  `vp run check`.
- `port status --against <commit>` lists what changed upstream since each
  file was copied, and `port update` carries a change over.
- A difference from upstream is a recorded patch with a one-line reason,
  which the tool re-applies when a file is updated. An agent carrying an
  upstream change over reads both and reconciles them where the patch no
  longer applies.
- A ported test of upstream code we did not change in a way that matters is
  listed under `portOnly` and runs only when the port changed
  (`vp run test:port`, and `vp run check` and CI decide by the diff). A
  patch of ours is proven by a test of our own that runs every time.

**Catching up is routine.** Every ported file and stand-in is current with
one upstream commit, now `fc9d1b57`: each records the commit it was last
copied at, and none differs between that commit and `fc9d1b57`, so
`port status --against fc9d1b57` lists nothing.
A catch-up fetches the clone, then moves one package at a time: first the
unpatched files, then each patched file alone, reading upstream's diff and
our patch side by side, since a patch that still applies can still collide
in meaning; a patch that no longer applies is re-applied by hand and
re-recorded with its old reason. Files upstream deleted are removed with
`port remove`, and the tests that replace them are ported with `add --at`.
Each stand-in's upstream diff is read for what our code relies on before
`update` moves its commit, until `status` lists nothing. `vp run check`
passes after each step, and a step that moves a hot path is benchmarked
against the commit before it.

**Our packages mirror upstream's**, and depend on each other one way only:

| Ours                                    | Upstream                         |
| --------------------------------------- | -------------------------------- |
| `packages/orchestration-contracts`      | `packages/contracts`             |
| `packages/orchestration-shared`         | `packages/shared`                |
| `packages/provider-core`                | `packages/provider-core`         |
| `packages/source-control-core`          | `packages/source-control-core`   |
| `packages/orchestration-client-runtime` | `packages/client-runtime`        |
| `packages/effect-acp`                   | `packages/effect-acp`            |
| `packages/provider-acp`                 | `packages/provider-acp`          |
| `packages/provider-acp-registry`        | `packages/provider-acp-registry` |
| `packages/provider-kiro`                | `packages/provider-kiro`         |
| `packages/provider-fx`                  | `packages/provider-fx`           |
| `packages/orchestration`                | `apps/server/src` (see below)    |

`source-control-core` holds, so far, upstream's `shared/definition.ts` and
`server/SourceControlProvider.ts`, which repository identity reads remote
hosts with; it depends on contracts, shared and `effect`, and step 5 ports the
rest. For moving threads, `packages/orchestration` ports
`peer/handoff/HandoffGit.ts`, `orchestration-v2/ThreadImportService.ts` and
`project/RepositoryIdentityResolver.ts` with their tests, and shared gains
`cloneUrl.ts` and `sourceControl.ts`. No code host is registered yet: the
stand-in `sourceControl/sourceControlDefinitions.ts` recognizes upstream's
public hosts by name only, and a repository's key is its normalized remote
URL on every machine.

- **Whole import chains come along.** Anything in upstream's contracts,
  shared code and provider core that a ported file imports is ported too,
  including T3 Code's settings contracts and its markdown code. Unused code
  is acceptable; a hand-written substitute that drifts from upstream is not.
- **Upstream's client is the exception.** Its thread list rules sit in
  `packages/client-runtime` on top of about seventy client files (connections,
  RPC, atoms, translations), so only the leaf rule files are ported
  (`threadSettled`, `threadSort`, `threadInbox`, `threadStatus` and the
  `models` they read), with thin stand-ins for the client code `models`
  imports. The partition into sections that `threadList.ts` does is written
  in `extensions/threads/src/sidebar-rows.ts`, naming the upstream file and
  commit it follows, and its tests check each section's order against the
  ported sorters, so an upstream change to either shows.
- **The database is upstream's.** All its migrations are ported unchanged
  with its migration runner and its SQLite client, so the ported queries find
  every index they name and a new upstream migration ports one to one. The
  orchestration database is its own file, apart from the kernel's store.
- These packages may import Node, as upstream's do. They are not the kernel.

**Where upstream's server ends, stand-ins begin.** `packages/orchestration/src`
mirrors `apps/server/src`, so the ported files' relative imports resolve
unchanged. A server file outside `orchestration-v2` that they import is
ported whole when it is small and self-contained (persistence, metrics, error
types). Otherwise it gets a stand-in at the same path: a hand-written file
exporting exactly the names the ported code uses, as a service with the
smallest honest behavior (settings return upstream's defaults; a checkpoint
store says no folder is a repository). Stand-ins are listed in `port.json`,
so `port status` reports when upstream changes the file one copies.

The stand-ins are the seams where our own things plug in:

- the provider instance registry becomes the `threads/provider` point;
- the MCP session registry and gateway become our MCP server;
- settings, projects, worktrees, checkpoints and the Git driver become our
  `settings`, projects and `git` extensions;
- item kinds become the `threads/item` point.

`packages/orchestration/src/host/OrchestrationRuntime.ts` is ours: it
composes the ported services and the stand-ins into one layer, given a
folder for the database, the adapters and the host's hooks. It stands in for
upstream's `runtimeLayer.ts`. At shutdown it prepares the continuation of
runs in flight, as upstream's startup module does, and it prunes the outbox.
It runs upstream's continuation worker over one queue it gives the adapters
and the orchestrator, so a background task or a delegated task that ends
wakes its thread with a run. Upstream's production layer also runs guest
shares and the workers listed under **Not there yet**; none of them is
ported.

**What is proven.** A test drives the ported orchestrator on a freshly
migrated database with a scripted provider: a message starts a run that
streams text and a tool item, a second message queues, a steer reaches the
turn, an interrupt settles the thread, and an approval is asked and answered.
Upstream's own tests for the ported files run beside it.

**Known departures from our own rules**, still to be dealt with:

- The ported core names specific providers in a few places
  (`ProviderTurnStartService.ts`, `Orchestrator.ts`,
  `RestartBackgroundNote.ts`), against the rule that orchestration reads
  declared capabilities only.
- Ported files keep upstream's vocabulary (environment, provider). Names are
  mapped at the seams.

**What is built on it.**

- A built-in extension can offer modules to every other extension through
  `offers` in its manifest; the loader resolves them to its own copies and
  `check` allows them. `threads` offers `@unblock/extension-threads/provider` and
  the packages its types name (`@unblock/orchestration-contracts`,
  `@unblock/provider-core`, `@unblock/orchestration`), so an agent in a space folder
  contributes as `agent-claude` does.
- An extension reads the implementations of its own contributions and of
  every contribution to a point it defines. The extension that defines a
  point may also `ExtensionPoint.offer` a contribution on it, which every
  extension may call and no other extension can make: how `git` gives
  `source-control` its folder rule on `git/checkouts` without importing it.
- `extensions/threads` runs the orchestrator in its own data folder and
  defines `threads/provider`. Its commands are `threads.create`, `send`,
  `interrupt`, `respond`, `list`, `olderSettled`, `read`, `get`, `history`,
  `providers`, `setModel`, `setAccessMode`, `branches`, `browse`, `diff`,
  `rollback`, `settle`, `unsettle`, `setAutoSettle`, `pin`, `unpin`, `reorder`,
  `snooze`, `unsnooze`, `rename`, `visit`, `markUnread`, `delete`, `worktrees`,
  `removeWorktree`, `attachmentBegin`, `attachmentChunk`, `attachmentFinish`,
  `handoffOptions`, `handoff`, `handoffCancel`, `adopt`, `delegate`,
  `taskStatus` and `taskCancel`,
  and the link-only `importTargets`, `uploadBegin`, `uploadChunk`,
  `uploadFinish`, `uploadCancel`, `import` and `importCancel` (see Continuing
  on another machine); its streams are `threads.shell` and
  `threads.thread`, served through the ported stream and wire modules, with
  sequences that survive a restart, and `threads.sidebar`, built on the same
  shell data. `un watch <stream>` prints any stream in a terminal.
- `threads.send` goes through the ported `ThreadManagementService.sendToThread`
  with a mode of `auto`, `queue`, `steer` or `restart`, and answers with the
  run the message went to and whether it started, queued, steered or
  restarted it. A sender may choose the `messageId`, 1 to 128 letters,
  digits, `.`, `_`, `:` or `-`. The stored message id is `sent:` and a hash
  of the thread and that id, so it never names a message the kernel made or
  one in another thread, and the command id is `send:` and a hash of the
  thread, that id and the text, mode and model. A send repeated with the
  same id and the same request, after a lost connection, is answered from
  the first one's receipt and sends nothing; the same id with anything else
  changed is refused.
  `threads.interrupt` with no run stops the running one and answers
  `no_active_run` when nothing runs.
- `threads.wait` is how a caller waits for a thread instead of polling, as
  T3 Code's thread wait tool is (`apps/server/src/mcp/toolkits/orchestrator/`). It returns once the thread's run has ended
  or failed, or the thread waits for a person's answer or approval, or after
  `timeoutSeconds` (30 by default, at most 300; 0 only looks) with `timedOut`
  true. An idle thread returns at once, unless `afterSequence`, the
  `sequence` an earlier call returned, asks for a change after it, so nothing
  between two calls is missed. It answers the thread's status, the latest run,
  the pending request ids, the sequence and `next`, one sentence on what to
  call next. It reads the thread's shell, and waits on the orchestrator's
  stored events for runs, requests and deletion, re-reading the shell on each;
  it never polls, and a caller that goes away (Ctrl-C on `un run`) interrupts
  it. With `untilDelegatedWorkSettled`, once the run ended it also waits,
  through upstream's `waitForThread`, for the tasks the thread delegated and
  the runs their results wake, and answers `resultRun`, the run with the
  thread's final answer. Upstream's option to wait for a run's output is left
  out: a run that owes its output ends as completed with `owesOutput`, and the
  caller sends again and waits once more.
- **A message can ask for a typed result,** as upstream's can.
  `threads.send` takes `outputSchema`, a JSON Schema (at most 32,000
  characters, checked by the ported `runOutput.ts`), stored with the run,
  which then runs as its own turn, never a steer; its prompt ends with
  upstream's instructions, naming `threads_submitOutput`. `threads.submitOutput`
  (`{ json }`, JSON text) is for a thread's own agent only, at `read` so an
  agent at any level can answer, and takes the value for its running run, or
  the run an earlier turn still owes, through upstream's `submitRunOutput`; a
  value that does not fit is refused with what did not fit. It is found by
  the tool search, not listed up front. A result is at most 32,000
  characters, the schema's own cap: a larger one is refused with that limit
  and the advice to write a file and return its path. `threads.read`'s recent
  runs and `threads.wait` carry the value as `output`, and `owesOutput` while a
  run asked for one has none: a run that ended so ended without it, and `next`
  says a later turn can still submit it. `threads.read` always keeps the
  newest run, leaving its `output` out with a note naming `threads.wait` when
  it does not fit. The schema itself reaches no client: `threads.read`,
  `threads.wait` and `threads.list` never carry it, and `threads.thread` and
  `threads.get` send it as `{}`, the flag upstream's clients read, since the
  ported `OrchestrationV2Run` has no other field to say a run asked. `threads.create` takes no first
  message, so the schema goes on the send.
- What an agent reads is sized for its context, as upstream's MCP tools are:
  `threads.list` pages compact rows (ten by default), most recently updated
  first and then by id as SQLite compares text; the order, the `settled`,
  `owner` and `waitingForPerson` filters and the cursor run in SQL over the
  active shell index of migration 98, or, for the default list without step
  threads, over our own index (`thread-list-index.ts`)
  (`packages/orchestration/src/host/thread-list-page.ts`), and only the
  page's threads are decoded, so a page costs the same at 30 threads as at
  3,000. `threads.read` gives
  the thread, its recent runs and a page of its items cut to 30,000 bytes,
  the size past which Claude Code saves a tool result to a file, and says how
  to read the rest. `threads.get` is the full detail snapshot the
  `threads.thread` stream starts with, for clients and the CLI; agents are
  not offered it. `threads.history` pages the timeline back from where that
  snapshot ends (its `historyCursor`, or nothing), through upstream's
  `getThreadHistoryPage`, with at most 256 KiB of items a page: a longer
  upstream page is cut from its oldest end and its cursor moved to the cut. A
  model choice is advertised as an agent's `instanceId` and a model `slug`,
  both from `threads.providers`; `threads.create`, `threads.send` and
  `threads.setModel` refuse an agent that is not available or a model it does
  not list.
- A contribution to `threads/provider` is a descriptor (name, driver,
  capabilities, whether it is available and why not, its models, the access
  modes it supports, whether it writes short text) and an Effect that builds
  the adapter with the runtime's services, with a second one that builds its
  text generation (upstream's `ProviderTextGeneration`, which `fromRunner`
  makes from a function that answers a prompt with JSON) when the descriptor
  says `textGeneration`. Agents come and go while the kernel runs: the runtime keeps a
  live set of adapters and serves upstream's registry interface from it. A
  run on an agent whose extension unloads fails with a message that says so.
- The first extension to offer an agent id keeps it; another offering the
  same id is listed by `threads.providers` as unavailable, with why. A new
  contribution from the same extension replaces the offer for new sessions
  and leaves running ones alone, and an unavailable one refuses new sessions
  with its reason. An adapter that fails or takes over 30 seconds to build is
  listed as unavailable. A thread in an access mode its agent does not list
  runs as approval-required, as upstream's registry does.
- A run a kernel restart cut short continues while
  `threads.continueAfterRestart` is on; otherwise it is cancelled with a
  notice in the thread.
- The machine id recorded in sessions is made once per installation and kept
  in `threads`' data folder. When machines exist it becomes the machine's id
  in the `machines` extension, and the stored one is its first value.
- A thread in a Git repository gets its own worktree from `threads.create`:
  in `threads`' `worktrees` folder, on a new `un/<hex>` branch from the
  project's current branch or a named one, optionally fetched first. The
  folder is recorded as a project, so a deleted worktree is made again before
  the next turn, from its branch. A folder that is not a repository, or
  workspace `folder`, runs in the folder itself, as upstream's root launch
  does. The hand-written `host/thread-workspaces.ts` follows upstream's launch
  service for this; branch names written by a model, setup scripts and task
  folders are not there yet.
- A `folder` below a repository's root, such as a package of a monorepo, gets
  a worktree of the whole repository, and its agent starts in the same
  folder inside it, which `threads.create`, `threads.read` and `threads.get`
  name as `agentFolder` beside `worktreePath`. The runtime policy keeps the
  worktree's root, so checkpoints, diffs, rollbacks and removal cover the
  whole worktree; the runtime hands each agent adapter the policy with its
  folder moved to the subfolder and the worktree's root among its extra
  roots, so the agent may still write anywhere in the worktree, which also
  holds after a worktree is made again. Every member of an adapter's session
  is sorted in `OrchestrationRuntime.ts` by whether it carries that folder,
  so a member upstream adds fails typecheck until it is sorted. Upstream
  starts the agent at the worktree's root. A subfolder that
  is not tracked in the base branch is refused before anything is made.
- Submodules follow the `threads.worktreeSubmodules` setting, `none` by
  default, `top-level` or `recursive` as upstream's `worktreeSubmodules`,
  read whenever a worktree is made or made again; a project's `unblock.json` is
  never read for it. Turning it on fetches from the submodules' remotes and
  writes their URLs into the repository's shared Git config. A failure leaves
  the thread created and is reported in `threads.create`'s `submodules`.
  Removing a worktree with submodules checked out first checks each of them,
  recursively, for uncommitted changes and for commits no branch or
  remote-tracking ref has, then removes it with Git's `--force`, which Git
  otherwise needs for any worktree with submodules.
- Checkpoints are taken at the thread's start and after each turn under
  `refs/un/`; `threads.diff` reads a turn's patch or the thread's since it
  started, `threads.rollback` restores a turn's files and rewinds the
  conversation, refused for a thread in its project folder, and
  `threads.delete` removes the worktree, its branch and its checkpoint refs
  with the thread, and says how many refs it removed. A rollback keeps
  what the worktree held just before it under the thread's `before-rollback`
  ref, which its output names and the next rollback replaces, and
  `threads.rollback` with turn `beforeRollback` puts those files back,
  keeping what it replaces in the same ref. Rollback is refused while a run
  of the thread is unfinished; delete stops the run first, as below. Both are
  refused to the thread's own agent; removal is refused while the worktree has uncommitted changes, or it or the `un/…`
  branch removal deletes has commits that no other local branch and no
  remote-tracking ref has, unless `discardChanges` says to drop them. A
  worktree stays while another thread works in it or in a folder inside it,
  or is being started there: from before its worktree is made until its
  thread is recorded, `ThreadWorkspaces` counts its folders as in use, which
  one kernel per home makes exact. Files Git
  ignores, such as `node_modules` and `.env`, are deleted with the worktree
  without `discardChanges`, as `git worktree remove` does; the result's
  `ignoredFiles` counts them and names the first. A refusal from Git itself,
  such as a locked worktree, reaches the caller with Git's reason. Reading is by level, acting is own-thread:
  any caller at `read` can read any thread's diff, as with `threads.read`.
- `threads.settle` and `threads.unsettle` dispatch upstream's
  `thread.settle` and `thread.unsettle`, and upstream's refusals reach the
  caller as they are: a thread is not settled while it runs, has a queued
  message or waits on an approval or question. `threads.list` lists the
  threads that are not settled, by upstream's rule (`settledOverride` is
  `settled` or `settledAt` is set), and with `settled` the settled ones;
  `threads.read` says `settled`, and `threads.get` and `threads.shell` carry
  upstream's fields.
- **A thread can be forked,** as upstream's timeline forks a response
  (`apps/web/src/components/chat/useTimelineRewind.ts`, through
  `forkThreadFromRun` in `packages/client-runtime/src/operations/commands.ts`)
  and its thread transfer MCP tool forks at the latest stable point
  (`apps/server/src/mcp/toolkits/thread/handlers.ts`). `threads.fork`
  (`extensions/threads/src/fork.ts`, `write`, open to agents) dispatches
  upstream's `thread.fork` from a run that ended, the one named or the latest
  completed: the fork is a new thread with the source's agent, model, access
  mode, project and link origin, `lineage` naming the source as its parent
  (`relationshipToParent` `fork`) and the source's root, and `forkedFrom` the
  run; its timeline shows the source's items up to that run, and its first
  turn forks the agent's own session natively when the agent can (Claude and
  Codex), or is given the conversation otherwise, as upstream decides
  (`CommandPolicy.decideForkExecution`). Upstream's fork works in its
  source's worktree; ours gets its own, so deleting either never takes the
  other's files: a new `un/…` branch from the commit the run's checkpoint was
  taken on, with that checkpoint's files restored, uncommitted
  (`ThreadWorkspaces.prepareFork`), or from the source's HEAD when the run
  kept no checkpoint, which `files` says. The worktree is made first and
  `thread.fork` carries it (`workspace`, a recorded patch of the ported
  command and `Orchestrator.ts`), so the fork is created in it and never
  recorded in its source's. Its submodules are checked out as
  `threads.worktreeSubmodules` says when it forks, and `submodules` says how,
  as `threads.create` does. A thread in its project folder
  forks into the same folder, as upstream's does. Deleting a fork removes its
  worktree and branch; deleting its source leaves each fork its own, as
  upstream deletes only subagents and side chats with a thread. Refused: a
  delegated task (fork the thread that delegated it), a side chat, a step of
  an extension's run (its run decides what it does), a thread moving or moved
  away, a thread that arrived from another machine until a person adopts it
  (a fork of it could never be adopted, so it would stay fenced for good),
  and, from a link, any thread its own link did not start, or one outside
  `threads.linkFolders` when the link is below full access, so a fork from a
  link is that link's and stays fenced as its source is; a link's fork counts
  against its thread caps. A fork keeps its source's link origin whoever makes
  it, so a person here who forks a thread a link started makes a thread that
  link may read and drive and that counts against its caps. As with any change, a thread's agent
  forks only its own thread, and the caller needs the source's access mode.
  `threads.mergeBack` (`write`, open to agents) dispatches upstream's
  `thread.merge_back` from a fork into its parent, up to the run named or its
  latest stable one: the parent's next turn gets what the fork did since it
  forked as context. Files stay on the fork's branch: upstream merges no
  files either, and merging a branch is Git's. It is refused while the parent
  has a run in progress or queued (upstream's rule), for a thread that is no
  fork, and when the parent was deleted; the caller drives the fork and needs
  the parent's access mode and, from a link, a parent its link started, so a
  fork's own agent may merge it back. A client tells a fork from its source by
  `forkOf { threadId, runId }` on `threads.list` rows, `threads.read` and
  `threads.sidebar` rows (the shell stream carries upstream's `lineage` and
  `forkedFrom`), and finds a thread's forks with `threads.list` `forksOf`.
  Side chats (upstream's hidden forks that share the worktree and go with
  their thread) are not built.
- **A thread can be a step of another extension's run,** as a workflow's
  agent step is upstream. `threads.create` takes `owner { extension,
  reference }`, recorded as upstream's `workflowRun` (the extension as
  `workflow`, the reference as `runId` and `step`), which also sets
  `lineage.workflowStep`. Only an extension running commands through `Calls`
  as an automation or a bot sets it, and only with its own id: `Calls` stamps
  the caller with the calling extension (`Caller.extension`, which only
  `Calls` and a credential an extension issued carry: the kernel drops it from
  the caller a client sends, even the local user's, and `Calls` refuses at run
  time any caller kind but automation or bot, which a JavaScript extension
  could otherwise name).
  A person, an agent or a link is refused. Such a thread has no row in
  `threads.sidebar` (upstream's list rules hide it) and is left out of
  `threads.list` unless the caller names `owner` (an extension, and a
  reference for one run); `threads.list` with `waitingForPerson` lists every
  thread with a pending approval or question, steps included, which is where
  a step's requests reach a person until the owning extension shows its
  runs. List rows and `threads.read` say `owner`. Reading, waiting, sending,
  settling and deleting it are as for any thread. Steps outlive the extension
  that made them: `threads.list` with `owner {}` lists every step on the
  machine and `owner { extension }` those of one extension, removed or not, and
  a person deletes each with `threads.delete`; `un status --json` counts the
  unsettled ones as `threads.steps`.
- A thread also settles by itself after `threads.autoSettleAfterDays` days
  without activity (1 to 90, default 7, 0 turns it off): the runtime runs
  upstream's `ThreadSettlementService`, which sweeps each minute, after each
  run, and when the setting changes, and dispatches `thread.auto-settle` by
  upstream's rule, so a pinned or snoozed thread, one that runs, waits for an
  answer or has a message queued behind its run, and one whose
  `threads.setAutoSettle` (`thread.auto-settle.set`, with settle's checks) is
  off stay where they are. It settles a moved thread, which only reads here,
  as upstream does, and leaves alone one still moving (`departing`), which
  `threads.settle` refuses too. Its pull request half reads no code host yet (the stand-ins
  find no pull request and no merge), and its settle scripts never run: the
  runtime's `ProjectSetupScriptRunner` is a stand-in that reports no script.
- The rest of a thread's place in the sidebar is upstream's too, one command
  each in `extensions/threads/src/lifecycle.ts` beside settle: `threads.pin`
  (with an optional `orderKey`) and `unpin`, `threads.reorder` with section
  `pinned` or `active` and the `orderKey` upstream sorts that section by,
  `threads.snooze` until a time and `unsnooze`, and `threads.rename`, each
  dispatching `thread.pin`, `thread.unpin`, `thread.pin.reorder` or
  `thread.active.reorder`, `thread.snooze`, `thread.unsnooze` and
  `thread.metadata.update`, at settle's level, with settle's checks, and
  upstream's refusals as they are. A thread's own agent may rename its thread
  and nothing else of these. `threads.visit` and `threads.markUnread`
  dispatch `thread.visit` (at the kernel's time) and `thread.mark-unread`,
  which move `lastVisitedAt` on the shell: a thread is unread while it is
  before `latestRunCompletedAt`. They record what a person has seen, so they
  are not offered to agents, work from a link is an agent, and any caller
  that is not a person is refused.
- **A thread's title** follows upstream's rules. `threads.send` seeds it from
  the first message with upstream's `deriveThreadTitleSeed` (whitespace
  folded to one line, cut at 50 characters), so a thread is never left as
  "New thread" once it has a message, and then an agent writes one in the
  background. The runtime asks the thread's own agent when its descriptor
  says `textGeneration`, and otherwise the first other agent offered that
  does, which is given no model and chooses its own; with none, or when writing fails or takes over 30 seconds, the seed
  stays, and the send and the turn never wait on it. A title given before
  the first message, or with `threads.rename` at any time, is the user's:
  nothing generated replaces it, and a title being written when the user
  renames is dropped. `threads.rename` with `regenerate: true` and no title
  dispatches upstream's `regenerateTitle`, which writes a new one from the
  whole conversation and replaces even the user's; a failure lands in the
  shell's `lastTitleRegeneration`. Each regeneration is a model call on the
  owner's account, so work from a link, at any level, is refused it. Each change reaches `threads.shell`,
  `threads.sidebar`, `threads.list` and `threads.read`.
- `agent-claude` writes text with upstream's `ClaudeTextGeneration`: the
  user's `claude -p` on upstream's small title model (Haiku), with no tools,
  hooks or slash commands, in a folder of its own under `threads`' data folder
  so no project's or folder's settings apply, and with the thread credential
  variables taken out of its environment.
- `threads.delete` deletes the thread for good with what it created. Upstream
  deletes its subagent threads and side chats with it; then the worktree
  Unblock made for it is removed, files Git ignores included, with its
  `un/…` branch and its checkpoint refs. The work removal would lose, as
  above, is checked before anything is touched, unless `discardChanges`. A
  run in progress is then stopped, as T3 Code stops it, and the delete waits,
  on the thread's `run.updated` events, until no run is in progress and each
  stopped run's checkpoint is written, so nothing works in the folder when it
  goes; the loss check runs again, then the thread is deleted and its
  worktree removed. A run that has not ended within 30 seconds on the
  kernel's clock keeps the thread, and the refusal says to stop it first.
  Upstream keeps
  the branch; we delete it, but only a branch Unblock named for the thread,
  never one the user made, never the checkout of a thread that works in its
  project folder (whose run delete stops, as upstream does), and never a
  remote branch. A worktree another surviving thread works in, or holds the
  project folder of, stays with its branch, as upstream's
  `getOrphanedWorktreePathForThread` decides, and the result says so.
  Neither a thread's own agent nor a caller below the thread's access mode
  can settle or delete it.
- `threads.worktrees` lists every folder in the worktrees folder with its
  repository, branch, the threads that work in it, whether it has uncommitted
  changes, and how many commits no other branch has. `unused` follows
  upstream's orphan report: no thread uses it or is being started in it, and
  the folder has not changed for an hour. Nothing removes one on its own:
  `threads.removeWorktree` with its `path` removes one no thread uses, and
  its `un/…` branch, after resolving links, only when it is a folder in the
  worktrees folder and a registered worktree of its repository, with the
  same refusals and no wait for that hour. Such a worktree is left when the
  last thread that kept a shared worktree goes, or a removal after a delete
  failed. Only a caller without a thread,
  the person or `un mcp`, removes by path, at the command's `destructive`
  level; a thread's agent never does. The worker process that removes a
  worktree's folder refuses any path that is not absolute and normalized or
  whose `.git` is not a file. Upstream's
  budgeted size measurement is not ported.
- `extensions/agent-claude` contributes Claude Code through the ported
  adapter. It finds the `claude` program, asks it whether it is signed in,
  never reads its credential files, and lists the bundled models that fit
  the installed version. A thread is a normal Claude Code session: the
  user's login, settings and project instructions load.
- `extensions/agent-codex` contributes Codex the same way, through the
  ported `CodexAdapterV2` over the ported `effect-codex-app-server` client.
  Its status asks `codex app-server` itself, as upstream's probe does:
  whether it runs, whether an account is signed in, and the models it lists,
  with the bundled manifest's Codex models when it cannot be asked. It writes
  text with upstream's `CodexTextGeneration` (`codex exec`). Managed ChatGPT
  accounts are not ported. The adapter, the probe and the text writer load from
  `src/runtime.ts` the first time one is needed, so the kernel starts
  without them, and each agent extension waits for the SDK's
  `Extensions.started` before its first probe.
- `extensions/agent-acp` contributes the agents that speak the Agent Client
  Protocol, through upstream's ACP adapter (`packages/provider-acp`) and its
  registry driver (`packages/provider-acp-registry`), which carries each
  agent's quirks (Claude Agent, Copilot, Devin, Droid, Kimi, OMP, OpenCode,
  Mistral Vibe) keyed by its command. Upstream lets a user pick agents from
  the online ACP registry and installs them with npx, uvx or a download;
  here every agent is a local program and the registry is never fetched. A
  short list of known agents (gemini, claude-agent-acp, copilot, opencode,
  goose, qwen, kimi, vibe-acp, auggie, kiro-cli, fx), each with the
  arguments the ACP registry or upstream's own driver gives it, is listed
  when its program is found on PATH or set in `agent-acp.programs`, but no
  agent's program is started until the user turns it on in
  `agent-acp.enabled`: one that is off is listed from the PATH lookup alone
  and offered to no thread. `agent-acp.agents` adds the user's own with
  their arguments, and those are always on. Kiro and fx run on their own
  ported adapters (`packages/provider-kiro`, `packages/provider-fx`) over
  the same ACP adapter, and read their sign-in and models from their own
  commands as upstream's drivers do. The others' status is upstream's ACP
  probe: it starts the agent, opens a session and reads its models, its
  commands and whether it needs a sign-in. Probes run only for agents that
  are on, after `Extensions.started`. An ACP agent reaches the thread's MCP
  server through `un acp-mcp-bridge`, and its processes, like Claude's and
  Codex's, get the thread's credential and kernel socket.
- Every agent's descriptor says whether its program is `installed`, its
  `version` and its `auth`, with `reason` saying what to do when it cannot
  run; `threads.providers` leaves the account's email out for a thread's
  agent and a link below full access. Claude and Codex report subscription
  limits during turns (and Codex's probe reads them); the extension keeps
  the latest with `Provider.reportedUsageLimits()` and `threads.providers`
  lists them as `usageLimits`. A turn's token usage and a session's context
  usage are kept by the ported orchestration on its provider turns and
  threads, and reach a client on `threads.thread`.

**Proven live** with the owner's own Claude Code, through the `un` command
only: a reply streamed, a steer and a queued message, an interrupt, an
approval that created a file, after a kernel restart the same Claude
session resumed with its context, and a thread's agent called `threads_list`
on the kernel's MCP server and found its own thread. Upstream's recorded Claude transcripts
replay too: 39 of 40 cases pass.

**Delegating.** A thread's agent starts a subagent on a task with
`threads.delegate`, as upstream's `delegate_task` does: from its turn in
progress, on any agent and model `threads.providers` lists (its own by
default), in its folder or (`isolation: "worktree"`) a worktree of its own
made from its commit, which the parent reads with `threads.diff`. Mode
`async`, the default, goes on, and the task's end wakes the parent with its
result, starting a run when its run already ended, through the ported
orchestrator's completion delivery and upstream's continuation worker; mode
`wait` answers the result in the same call within 45 seconds, and a wait that
ends without it makes the task wake the parent instead. `threads.taskStatus`
reads a task and `threads.taskCancel` stops it and its own tasks and takes its
queued messages away; a task that already ended keeps its result and stops
reporting back. `packages/orchestration/src/host/delegated-tasks.ts` follows
upstream's `OrchestratorMcpService` for these, and the commands are
`extensions/threads/src/delegation.ts`. The rules:

- A child never runs above its parent's access mode or the caller's level
  (upstream's `delegatedTaskModes.ts`, ported), and an agent's own session
  mode is picked only at full access. Lowering a thread's access mode lowers
  every task below it that runs above the new mode, in the same command;
  raising it raises none. Upstream does not cascade.
- Work a link started stays inside the link's fence: the task inherits the
  parent's `linkOrigin`, so it is that link's thread, counts against its caps,
  and a worktree of its own is made only for a repository inside
  `threads.linkFolders`.
- A thread two tasks below the thread that started the work cannot delegate,
  and a thread has at most eight tasks running, counted and requested under a
  lock per parent so calls that arrive together cannot pass it. Upstream has
  neither limit; its instructions only tell a child to delegate when its task
  says to, which ours say too. A retry with the same `requestId` answers the
  task the first call started, without the checks, as upstream's does.
- A task's ids keep one length at any depth: its command ids carry a hash of
  its parent's thread id, not the id itself.
- A parent's agent may send to and interrupt its own tasks and answer their
  questions, never their approvals, as upstream's thread tools let it; it
  reads any thread. Another thread's agent reaches none of them, and only the
  thread that delegated a task reads or cancels it.
- Stopping a thread with `threads.interrupt` stops its tasks, as upstream's
  Stop does, and deleting it deletes them and theirs, removing the worktrees
  each had of its own with the same loss checks as its own; one refusal names
  every one with unsaved work.
- A task's question wakes its parent through upstream's
  `DelegatedTaskQuestionReactor`, which the runtime runs, unless the parent is
  waiting on it in mode `wait`, which the question ends.

Upstream's remote delegation to a linked environment, workflows, spawn
groups, task analytics and `orchestrator_capabilities` are not ported:
`threads.providers` lists what a delegating agent chooses from.

**Not there yet:**

- A thread's agent calls our commands, but the upstream tools its
  instructions used to name (schedules, pull-request links, the preview
  browser) are not served.
- Setup scripts, generated branch names, task folders, a sweeper that removes
  unused worktrees on its own, and the copy-on-write worktree cache.
- An agent whose extension loads after `threads` misses the recovery of
  runs interrupted by a restart.
- Upstream workers the host does not run: `WorktreeBranchSync`,
  `UsageLimitRecoveryWorker`, scheduled tasks, `ResourceCleanupService`
  beyond its attachment cleanup, `DatabaseStorage`, `storageCleanup.ts` and
  `DatabaseMaintenance.ts` (see "What a kernel keeps on disk" for what
  stands in for them). Workflows run in their own extension (see
  Workflows).
- Most of Codex live, and any ACP agent live. On 2026-12-12 one live Codex
  turn ran through `un` on the owner's own Codex sign-in, in a scratch
  repository: a thread created at `approval-required`, one message, a
  streamed one-word answer, and the run completed in about 3.5 seconds.
  Codex's tool calls, approvals, interrupts and resume have run only against
  recorded transcripts and the fake `codex`, and ACP agents only against
  recorded transcripts and a fake ACP agent.
- Antigravity, Cursor, Pi and Muse have no extension, and OpenCode runs over
  ACP rather than its own server protocol.
- Sign-in started from Unblock, and installing an agent: each agent says
  whether its program is installed and signed in and what to do, and the
  user does it.
- Attachments: a document (docx, xlsx) reaches the agent without the
  extracted text upstream writes beside it.
- Idle compaction: upstream's `IdleCompactionService.ts` and
  `IdleCompaction.ts` (not ported) send `/compact` to an idle Claude thread
  shortly before its prompt cache expires, or when its scheduled task fires
  again after expiry. Porting it needs a capability in place of their check
  for the `claudeAgent` driver, `automations` in place of upstream's
  scheduled tasks, and a timer kept off startup. The ported Claude adapter
  already answers Claude's own resume-compaction question from the
  `idleCompaction` setting, which is upstream's default.
- Of pull requests, a thread is tied to its own branch's and to any other of
  its folder's repository (see "Pull requests on threads" under Code hosts);
  stacks, a project's tracked repositories and pull requests of another
  repository are not.

### What a kernel keeps on disk

A kernel runs for months, so what its home keeps has to stop growing once
nothing can reach it. Measured on a scratch kernel with the scripted agent
on 2026-12-13 (33 threads, 303 turns with a 20 KB tool output, reasoning,
a written file and a streamed answer each, attachments every fourth turn,
three forks, 15 threads deleted and 7 settled, terminals), the threads
database held 51 MB, 160 KB a turn, against 12 MB of attachments and 1.3 MB
of worktrees:

| What                                                      | Size                               | Bounded by                                                                                | What a deleted thread leaves                                                                                    |
| --------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `orchestration_events`                                    | 24 MB, 45%                         | nothing; upstream's prune is off here                                                     | its `thread.created`, its tombstone and its stream's head (about 10 rows, 9 KB)                                 |
| conversation (`orchestration_v2_projection_*`, positions) | 18 MB                              | the threads that exist                                                                    | runs, attempts, provider turns and checkpoints' records (about 30 rows, kept by upstream for usage and cleanup) |
| message search index                                      | 1.9 MB                             | the messages                                                                              | nothing                                                                                                         |
| effect outbox                                             | 0.4 MB                             | `pruneSettled`, settled effects past 7 days                                               | a failed effect, as the marker upstream keeps                                                                   |
| command receipts                                          | 0.1 MB, 200 B a command            | nothing, as upstream keeps them for idempotency                                           | its receipts                                                                                                    |
| free pages                                                | 16 MB after the deletes            | the cleanup below; nothing before it                                                      | its freed pages                                                                                                 |
| write-ahead log                                           | up to `journal_size_limit`, 128 MB | the limit, and the cleanup's checkpoint                                                   | —                                                                                                               |
| attachments                                               | 200 KB a file                      | their threads                                                                             | nothing: deletion removes them, a fork's source's with the fork                                                 |
| checkpoint refs and objects                               | 11 refs a thread of 10 turns       | the threads; objects only by the user's own `git gc`                                      | nothing of its refs; its loose objects until the user's Git collects them                                       |
| worktrees                                                 | the threads                        | `threads.delete`, `threads.removeWorktree`                                                | nothing, or a shared worktree `threads.worktrees` lists                                                         |
| handoff files                                             | moves in flight                    | removed when a move ends; uploads expire, tombstones after 30 days                        | —                                                                                                               |
| terminal daemon folders                                   | 3 small files                      | removed by the daemon as it exits, even after the kernel is killed                        | —                                                                                                               |
| kernel log                                                | 2 files                            | rotation with one backup (`log-file.ts`)                                                  | —                                                                                                               |
| compile cache                                             | 2 MB a Node version                | one folder per Node version, rewritten in place                                           | —                                                                                                               |
| kernel store (`data.db`)                                  | KBs                                | each extension's caps (automations keep 100 runs, workflows 100 finished runs a workflow) | —                                                                                                               |

What upstream does, at `fc9d1b57`: `orchestration-v2/ProjectionMaintenance.ts`
(ported, and reached here only through the `thread-content.purge` effect a
delete enqueues) purges a deleted thread's conversation, keeping a source a
live fork, a pending merge-back or a live parent's task still reads, and
`pruneEventStore` deletes the events older than a day that the projections
already cover, then sweeps deleted threads a purge skipped.
`persistence/DatabaseStorage.ts` (not ported) runs that prune six hours
apart and gives up to 1,024 free pages back each minute with
`incremental_vacuum` in batches of four; databases are made with
`auto_vacuum = INCREMENTAL` (the `Sqlite.ts` stand-in does too).
`persistence/DatabaseMaintenance.ts` (not ported) runs a whole `VACUUM` only
offline, from upstream's doctor command or on a restart a person asks for in Settings.
`storageCleanup.ts` (not ported) removes worktrees, browser artifacts and
rotated logs by age, every rule off by default. None of it touches a live
thread's conversation except the event prune.

What is built, in `threads`, where the data lives
(`extensions/threads/src/storage.ts` over
`packages/orchestration/src/host/storage-maintenance.ts`):

- **A pass**, ten minutes after `Extensions.started` and then each hour,
  one at a time, logging one line with what it removed and how long it took.
  It does at most 20 threads, 500 attachment files, 8,192 pages and 30
  seconds, and the next pass takes up the rest. Its three steps run on their
  own: one that fails is named with why in one warning a pass, and the
  others still run. Each purge runs under a timeout of the time the pass has
  left; its statements commit one by one, so a purge the limit, a stop or a
  crash cut short leaves what it did, and the next pass finds what is left.
  It costs, when there is nothing to do, one read of the deleted threads
  with upstream's sweep rule (indexed lookups for each), one read of every
  thread's id, a listing of the attachments folder and
  `PRAGMA freelist_count`; the purge's check of every live thread runs only
  for threads that are due.
  1. Purges deleted threads with something left, found by upstream's sweep
     rule in `purgeableThreads` (the title, the title in `thread.created`
     and `thread.deleted`, a guest share, leftover events and effects,
     content rows), except those upstream's checks keep: a source a live
     fork shows, a pending merge-back, a live parent's task, pending work.
     Both rules are copied into `storage-maintenance.ts`, since the ported
     file offers neither. A thread whose purge fails, or that is kept, waits
     2 hours before an automatic pass tries it again, doubling to a day, in
     memory; `threads.cleanup` tries every thread.
  2. Removes attachment files whose thread is gone or purged once they are a
     day old (so a thread being made or arriving keeps its files): only
     regular files named as upstream's attachment store names them, directly
     in an attachments folder whose real path is inside the threads data
     folder, never a link and never a pending upload, which
     `attachment-uploads.ts` sweeps; it reads the threads again just before
     removing.
  3. Gives free pages back with `incremental_vacuum`, four pages a statement
     two milliseconds apart as upstream does, so a turn waits at most for
     one small statement, then empties the write-ahead log with a
     `TRUNCATE` checkpoint at `busy_timeout = 0`, which never waits for a
     reader and does a passive checkpoint when one is in the log. Without
     it the log keeps the size of the pages the vacuum moved (16 MB given
     back grew it to 41 MB). Giving back 16 MB took 2.4 seconds on the
     scratch kernel.
     A whole `VACUUM` never runs: the database is incremental from its first
     migration, so it is never needed.
- **`threads.pruneEventHistory`**, off: when on, a pass runs upstream's
  `pruneEventStore` (the first pass marks, a pass a day later deletes the
  covered events) in place of step 1, at a tenth of the time it runs, as
  upstream does, and within the time the pass has left. Its own sweep
  purges every deleted thread it can, so the 20-thread limit and the wait
  before a failing thread is tried again do not apply with it on, and a
  thread whose purge keeps failing fails that step each pass. It would take
  about 45% of the database, but it is history of live threads: a client
  resuming from before the boundary gets a snapshot (`thread-stream.ts` and
  `ShellStream.ts` read the boundary), and the events can no longer rebuild
  a conversation. Our own readers of stored events (a fork's worktree among
  them) have not been checked against a pruned history, which is why it
  stays off.
- **`threads.storage`** (admin, palette and CLI, not agents) reports the
  database by kind (conversation, event history, search index, bookkeeping,
  free pages) from `dbstat`, one table or index a read, so a read holds one
  snapshot for as long as its table takes and the biggest, the event
  history, the longest; the log, attachments, moves' files and worktrees,
  read with asynchronous calls 64 at a time; and what a cleanup would do:
  the deleted threads it would purge, those it keeps because something
  still reads them, orphaned attachment files and free pages.
  **`threads.cleanup`** (admin) runs a pass now. Agents get neither:
  cleaning removes nothing a thread can reach, so an agent has no reason
  to, and the report reads the whole database.
- Never removed, with event history pruning off: a thread that exists,
  settled or not, its conversation,
  checkpoints and their refs, attachments and worktree; the user's Git
  objects (the kernel's own Git runs with automatic maintenance off, and
  objects a deleted thread's checkpoints left are the user's `git gc`'s);
  logs and the compile cache, which are bounded already; another
  extension's data. The tests in `storage-maintenance.test.ts` compare
  every row of a live and a settled thread before and after, and
  `apps/cli/test/storage.test.ts` their diffs, files and a rollback.
- No SDK change: only `threads` needs a schedule, since everything else in
  the home is bounded by its owner already. A second extension with its own
  cleanup would make the case for one in the SDK.

### What a client sees

Two streams as in T3 Code (`orchestration.subscribeShell` and
`orchestration.subscribeThread`), and the sidebar T3 Code's client computes
from the first:

- **The sidebar stream** (`threads.sidebar`) feeds the sidebar, so a view,
  the phone app and an agent read the same list without computing it. Each
  thread's section and order come from the kernel, computed with rules ported
  from T3 Code's client (see "Upstream's client is the exception"): a
  snapshot of rows, the projects they are in and the older settled counts,
  then one `row.updated` or `row.removed` per change, so a thread that
  changes section moves in one item. A row carries its section, an
  `orderKey` its section sorts by (then `threadId`), whether it needs the
  user and why, unread, woke, working with `workingSince`, `updatedAt`,
  `wakesAt`, `settledAt` and the facts a hover card shows. A delegated task
  has no row of its own; an approval it, or a task below it, waits on makes
  its parents' rows need the user, while its questions are its parent
  agent's to answer, as upstream's thread list rolls them up. The kernel keeps
  one timer, on its clock, for the next snooze to end; ages and elapsed times
  are the client's to compute from `updatedAt` and `workingSince`. Every
  caller, a link's included, sees the same rows. The sidebar's sequences are
  its own: each subscription numbers its items from one counter that starts
  at the clock in microseconds, and the kernel keeps, for the last 256
  batches it sent, the rows, projects and counts the client held after each.
  A client resuming after one of those gets the difference between that and
  a fresh computation, then `resumed`: a client that missed nothing gets
  `resumed` alone, about 50 bytes, where a snapshot of 48 threads is 17 KB.
  A sequence the kernel no longer holds (older, from inside a batch, or from
  before a restart) gets a snapshot.
- **The shell stream** carries upstream's thread shells: a snapshot of active
  threads, then `thread.updated`, `thread.patched` and `thread.removed`. The
  snapshot is upstream's bounded one (`omitOlderSettled`): it keeps the 25 most recently
  settled threads and any pinned, snoozed or live one, and counts the older
  settled threads per project under `olderSettled`; `threads.olderSettled`
  pages them, newest settle first, below the snapshot's cut. Work from a link
  below full access gets no counts, and only its own threads from either.
- **The thread stream** feeds an open thread: a snapshot, then events with a
  sequence number, then text deltas (an offset and a chunk).
- **Assistant text** is delivered by paragraph by default: up to the last
  Markdown block boundary, at most one delivery per 400 ms, flushed after
  800 ms idle. Updates to one item within 50 ms collapse into the latest,
  and an answer's final message waits there for its turn item, so the final
  chunk reaches a client once, as one delta for both. When the final item
  carries what a delta cannot (Claude's `phase: "final_answer"`), the item
  arrives whole and the message as a delta.
  Each delivery is kept in memory as its item's latest text in
  `AssistantTextHub` (`packages/orchestration/src/host/`), for the run
  attempt that delivered it, until the item's final snapshot or the end of
  that attempt's ingestion; it holds 64 streaming items and evicts the least
  recently delivered past that.
- **Storing streamed text.** Ingestion (`RunExecutionService`, with its
  ledger from `AssistantTextHub.makeLedger`) stores an item's first streaming
  delivery, so its record, position and `streaming` exist, its final
  snapshot, and a delivery that does not extend the item's previous one (a
  provider rewrite), which reaches every client at once as a full event. A
  delivery in between reaches only the hub, and the item's latest
  text is stored when it has waited 30 seconds unstored (a deadline from the
  first unstored delivery, which fires while the agent waits too), when the
  hub evicts the item, before the run's terminal write, and when ingestion
  ends for any reason, Stop and `un stop` included. Such a store of the root
  thread's text is written only while the run is still running, so it never
  reopens an answer something else closed. What closes an answer without the
  agent closes it through the hub (`AssistantTextHub.close`): Stop's
  settlement and the ended turns of native subagents (`Orchestrator.ts`), and
  the run's terminal write (`RunExecutionService.ts`), which closes the run's
  answers still streaming when it ended without a final snapshot (completed,
  interrupted, failed or its event stream lost), each item with the run's
  status.
  The closed item takes the latest delivered text, and from then on the hub
  refuses text for it: nothing later is shown live, held or stored as
  streaming, so what a client was shown is never more than what the closed
  item keeps, and a late store never reopens it. Text the agent sent after
  Stop read the answer, which nobody was shown, is dropped; a final snapshot
  the agent sends after that is still stored, closed. The items a provider
  handoff gives the next agent carry the hub's text too. Shutdown waits for
  every ingestion to store its text before it settles the runs. A normal `un
  stop` keeps every delivered paragraph; a crashed kernel loses up to 30
  seconds of delivered text on top of text not yet delivered. Commands that read a
  running thread (`threads.read`, `threads.history`, find) may see its text
  up to 30 seconds old.
- **Live text on the thread stream.** A client that passes `acceptLiveText`
  with `acceptTextDeltas` gets each delivery from the hub, in text deltas
  marked `live` that repeat the last sequence sent; it applies one only to a
  streaming record whose text is `offset` long, and ignores it otherwise.
  The stream's encoder sends a stored snapshot older than the text a client
  was sent live as an empty delta, and a provider rewrite, which is stored at
  once, as the full event, so the client's text never shrinks except at a
  rewrite and is never behind what a client without the flag shows. A resume with `after` while the
  thread has streaming text takes a snapshot, followed by the live text. A
  client without the flag, such as plain `un watch threads.thread`, sees a
  streaming answer only as it is stored: at its first delivery, at 30-second
  checkpoints and at the end.
- **Reconnect** resumes after the last sequence the client applied. The kernel
  replays a short gap (128 events or 1 MiB for a thread) and sends a fresh
  snapshot for a longer one. A delta that does not fit forces a snapshot.
- **Where a thread sits in the sidebar** follows T3 Code: pinned, active,
  working, snoozed or settled, with Working on as upstream's default.
  Pinned is a section of its own; a view may draw it at the top of Active.
  There is no archive: a thread is kept, settled when done, or deleted for
  good with its worktree and branch. A thread that
  needs the user returns to active.
  Snooze lasts until a time, and ends early when the thread needs an answer or
  fails. A thread settles by hand, or by itself after
  `threads.autoSettleAfterDays` idle days. Settling when its pull request
  merges or closes waits for code hosts, and running a project's settle
  script in its worktree waits until the fence covers it.
- **Groups and tags** are upstream's, stored on the thread as its projection
  keeps them (`group: { id, name }` and `tags`), with Thread groups, a Labs
  beta upstream (`threadGroupsEnabled`), always on. A group is a label, not a
  record: the threads that carry one id form it, across projects and
  machines, a thread is in at most one, groups do not nest, and a group whose
  last thread leaves is gone. People make groups; upstream also makes one by
  itself when a thread is forked, so a fork joins its source's group, and a
  source with none gets a new one named after it. Tasks and a run's steps
  take no group, as they list under what started them. Tags are exact
  strings, at most 64 characters. A group's name and a tag also hold a
  visible character and no bidirectional control character, as views show
  them. A thread that moved to another machine is in no group here.
  `threads.group` puts a thread in a group,
  by an id from `threads.list` (taking the group's name) or a new one by its
  name alone, or takes it out; `threads.editGroup` renames or dissolves a
  group across every thread in it, refused unless the caller may change each
  one; `threads.tag` adds or removes a tag. `threads.group` and
  `threads.editGroup` run one at a time, so a check and its writes are one
  step, and a rename or dissolve that fails partway names the threads it left.
  A thread holds at most 8 tags, a group at most 50 threads and Unblock at
  most 100 groups, each refused before anything is stored. A fork joins its
  source's group, or makes one for both, outside those caps, as upstream's
  fork is never refused: each fork is one `threads.fork` that makes a thread
  and its worktree, so a group grows past 50 or the groups past 100 only one
  fork at a time. Each is `write`
  and held as pin and rename are: at the thread's access mode, and from a
  link only on threads it started. Only `threads.group` reaches agents, as
  upstream's own thread-group tool alone does (its tool kit has no tag tool): a
  thread's agent groups and ungroups only its own thread, as our agents act
  only on their own threads where upstream's may organize any thread within
  their access, and never moves it from one group to another without
  ungrouping it first, upstream's rule that moving is the person's call, nor
  into a group whose unsettled threads are all snoozed, which upstream's
  orchestrator would snooze it with, so an agent never hides its own work.
  `threads.pin` and `threads.reorder` take an `orderKey` of letters and
  digits, as clients make them, so no key sorts inside a group's block.
  Work from a link reaches the kernel as agents, so it too can only group.
  `threads.list` filters by `group` (its id) and `tag` in SQL on the default
  page's index, and its items and `threads.read` carry `group` and `tags`
  when the thread has them. In the sidebar, a row carries `tags` only when it
  has some and `group` as before; the kernel puts upstream's client order
  into `orderKey`, so a client needs none of it: a pinned member keeps its
  group's active threads in Pinned, a grouped thread never moves to Working,
  and a group's rows list together in their own order, before every
  ungrouped row in Active, Working and Snoozed and at their first member's
  place in Pinned and Settled, ties going by thread id as upstream's sorters
  break them. A row's `orderKey` depends on stored data alone, so a restart
  gives the same keys: where upstream's client remembers when a group's first
  thread returned before the group formed, the kernel places the group as a
  client that never saw that return does. A view draws a group's heading above its first
  row and counts the rows that follow with its id. Which groups are collapsed
  stays the view's, as upstream keeps it in the client's local storage, and
  so do upstream's hidden tags (`hideTaggedThreads`), a client setting.
  Upstream's server has no saved searches or smart groups.
- **Budgets** are T3 Code's: bounded snapshots and history pages, no raw tool
  output in snapshots, live command output on its own stream.

### What the composer does

- Sending is one command, `message.dispatch`, with text, attachments, model and
  how to deliver it. A client uploads each attachment first in chunks of
  160 KiB with `threads.attachmentBegin`, `attachmentChunk` and
  `attachmentFinish` (images to 10 MiB, other files to 50 MiB, as upstream
  caps them), and `threads.send` takes their ids; it accepts only the
  sender's own finished uploads, claims them for the thread in its data
  folder, and they are removed with the thread.
  The command is acknowledged once the intent is stored, and
  a resend with the same id is answered from its receipt.
- With no run active, it starts one. With a run active, it steers the agent if
  the provider can be steered, and queues otherwise. The user can also choose
  queue, steer or restart. `threads.send` does the same with its `mode`.
- Queued messages can be edited, reordered, cancelled, started now or turned
  into a steer: `threads.queue` reads them in the order they will be sent and
  whether the queue is paused, and `threads.editQueued`, `moveQueued`,
  `cancelQueued`, `startQueued` and `steerQueued` dispatch upstream's
  `queued-run.*`, `queue.resume` and `queued-message.promote-to-steer`. They
  take what `threads.send` takes, refuse a moved or settled thread, and a
  thread's own agent may reorder its queue and steer itself with a queued
  message but not edit, cancel, start or resume it: those are the person's
  words and the person's stop.
- `run.interrupt` stops the active run; `threads.interrupt` reaches it, and
  with `holdQueue` pauses the queue as the app's Stop does.
- Access mode (ask, accept edits, approve for me, full access) belongs to the
  thread, not to a message, and so does the model. `threads.setModel` and
  `threads.setAccessMode` dispatch upstream's `thread.model-selection.set` and
  `thread.runtime-mode.set`, which apply from the next turn. Raising the mode
  needs the new mode's level, as starting a thread at it does, and no
  thread's agent raises one; lowering is open to anyone who may drive the
  thread. An agent whose capabilities say it cannot switch mode within a
  session has its session ended, and the result says so with `newSession`;
  since ending the session would stop a running turn, that change is refused
  while a run is in progress.
- The new-thread screen picks a folder with `threads.browse`: a folder's
  subfolders (up to 500, read without blocking the kernel and stopping at
  the cap, hidden ones last, each marked when it is a Git repository; a
  symbolic link to a folder is listed under its own path, but left out for
  work from a link) and the projects threads already work
  in. `threads.branches` lists a repository's current branch, its default
  (origin's HEAD) and up to 100 local and remote-tracking branches, current
  and default first, then by last commit, from `ThreadWorkspaces`. Both take
  the level starting a thread takes. Work from a link below full access
  browses only inside `threads.linkFolders`, starting from those folders,
  sees only local branches of a repository there, and gets `threads.create`'s
  one refusal for anything else.
- **Approvals and questions** are runtime requests: the provider asks, the
  thread stream carries the request, and `runtime-request.respond` answers it.
  A request is cancelled when its turn ends.
- Orchestration reads a provider's declared capabilities, never its name.

### Agents, models and usage

Vocabulary from T3 Code: a driver is the integration for one kind of agent, an
instance is one configured agent with its own settings, and an adapter
translates that agent's protocol. A user can have several instances of one
driver, such as two Claude accounts, each pointed at its own config folder.
Instances belong to a space, so Personal and Work keep separate sign-ins.

- **Signing in uses the agent's own login.** Unblock runs the agent's sign-in
  command and shows its link; it never reads or stores what that command
  saves. An API key the user pastes goes to secrets. Each instance reports
  whether it is installed and signed in, and says what to do when it is not.
- **Models come from the agent,** merged with a model list the agent's
  extension ships and can refresh. A model's options are described as data: a
  choice or a switch, with a role such as reasoning effort or mode. The model
  picker draws its effort and mode controls from those descriptions and knows
  no model by name.
- **A thread stores its selection:** instance, model and options. Changing it
  mid-thread applies on the next turn when the agent can, and otherwise starts
  a new session seeded with the history. `threads.setModel` is the one command
  for both, as upstream's thread configure MCP tool is: it dispatches
  `thread.model-selection.set` for another model of the same agent and
  `provider.switch` for another agent (`modelSelectionCommandType`), which
  upstream's `ProviderSwitchService` plans; the next turn opens a session on
  the new agent with the conversation handed over, and the switch is refused
  while a run is in progress and for an agent that is off, not installed or
  signed out, with the agent's own reason.
- **Favorites, hidden models and their order** are space settings. The default
  model is a space setting a project can override.
- **Usage.** Each turn records its tokens. A thread shows how full its context
  is and an estimated cost from a public price table. Where an agent reports
  subscription limits, the Usage page shows them, and a thread that hits one
  waits and resumes when it resets.
- **The user's own MCP servers** are kept by the built-in `mcp-servers`
  extension and run by the kernel, never handed to an agent's program: see
  The user's MCP servers. Unblock never edits an agent's own config files, and
  its own MCP server is the only one a session is given.
- **Skills.** Unblock lists the skills each agent reports and lets the user turn
  one off for a space, a project or a thread. It does not write them.
- **The composer's menus** are assembled, not hard-coded: `/` offers Unblock's
  commands, the agent's commands and its skills; `@` offers threads, machines,
  models, projects and files; `#` offers pull requests.
- **Writing text for a person.** An agent whose descriptor on
  `threads/provider` says `textGeneration` hands `threads` a writer
  (`OrchestrationRuntime.TextWriter`, built beside its adapter and kept in the
  runtime's `Writers`), which writes a thread's title, and, when the
  descriptor also says `textFromCode`, a commit message, a pull request's
  title and body and a branch name, with upstream's prompts
  (`textGenerationOperations.fromRunner`). Only an agent whose writer runs no
  command and reads no file declares `textFromCode`: Claude Code does (its
  writer runs with `--tools ""`); Codex writes titles only, since its writer
  runs `codex exec` read-only, which may still run commands that read any of
  the user's files, and stays out until a run with no command execution can be
  proven. The ACP agents cannot write yet (upstream writes only through Codex,
  Claude, OpenCode and Antigravity, whose writers we have not ported). A title
  comes from the thread's own agent when it can write and any agent otherwise,
  always on the small model the writer picks itself. Everything else is
  written only when a person asks for it, by `git.writeCommitMessage`,
  `source-control.writePullRequest` and `threads.writeBranchName`. Each returns
  text and changes nothing: `git.commit`, `source-control.create` and
  `git.createBranch` take the text, after the person has read and edited it,
  as upstream's flows do not (they write and commit or open in one call). The
  `threads.writer` setting names the agent and optionally its model, Claude
  Code by default; no other agent, a space extension's included, writes unless
  the setting names it. A setting that names an agent that cannot write from
  code, is off, not installed or signed out, or lacks the model is refused with
  the agents that can. Every writer runs in one empty folder, `writer` in
  `threads`' data folder, never in the repository or a thread's worktree, so
  the agent's program loads none of a repository's own instructions or
  settings; the prompt carries all it needs. At most four writers run at once
  across the kernel; a fifth is refused. `timeoutSeconds` (default 120, at
  most 170, under the 180 seconds after which upstream's writers stop
  themselves) bounds reading the changes and the writing together; past it, or
  when the caller leaves, the agent's program is stopped with its process
  group. Empty output is a failure, not upstream's placeholder ("Update
  project files"), and what is returned is cut to what the command that takes
  it accepts: a commit message at 10,000 characters, a pull request's title at
  256 and body at 65,536. Upstream's other generated texts, review guides and
  transcript cleanup, are not reached by any command. `threads` contributes
  the writer to `git/writer`, which `git` defines and refuses to use while
  more than one extension contributes to it, naming them, and offers it as
  `threads/writer`, which only `threads` can supply and `source-control` reads.
- **Prompt suggestions are off** until a client shows them: the host turns
  off upstream's `promptSuggestionsEnabled`, which asks the agent to predict
  the next prompt after every completed turn and spends the user's tokens.

## Projects

A project is a folder on a machine that threads work in. It follows T3 Code.

- **What it holds:** a title and icon, its folder, its repository identity when
  it is a repository, and its defaults (model, working in the folder or in a
  worktree, scripts).
- **How one is made:** add a folder, create a new one (Unblock makes the folder
  and the repository), clone one, or keep a thread's work as a project. A
  thread with no project lives in a scratch folder.
- **A project need not be a repository,** and can hold several: Unblock finds the
  repositories one level down, and a worktree thread gets one worktree per
  chosen repository on the thread's branch.
- **The same project on two machines** is recognised by its repository
  identity. Nothing else is shared; each machine has its own record.
- **Its settings** are overrides in the space's settings, keyed by project.
- **What the repository itself should carry** lives in a checked-in file,
  `.un/project.json`, read and never written by Unblock: the setup script for a
  new worktree, scripts to run when a thread settles, which sub-repositories
  to ignore, and a custom worktree layout.
- **Commands from that file need the user's say.** An agent can edit a
  checked-in file, so each exact command is approved once by the user, an
  edited command asks again, and an agent cannot approve one.
- **What is built.** The `projects` extension holds `projects.list`, `get`,
  `add`, `create` (a new folder with a repository and one empty commit),
  `update` (title, icon, default model, local folder or worktree, scripts,
  pin, archive) and `remove` (refused while the project keeps threads; its
  folder is never touched). The records stay in the orchestrator `threads`
  owns: `projects` defines the `projects/store` point and `threads`
  contributes to it, so `add` gives the record a thread started there gets,
  and `threads.shell` streams the projects. `get` reads the repository
  identity, the repositories one folder down, less those the file ignores,
  and what `.un/project.json` lists; nothing runs its commands yet. Keeping a
  thread's work as a project, a scratch folder, settings keyed by project and
  one worktree per chosen repository are still to come. None of these
  commands is exposed to agents.
- **A project's files.** `projects.listEntries`, `searchEntries`, `readFile`
  and `writeFile` take a folder (`cwd`) and a path inside it, which may not
  lead out of it through `..` or a symbolic link. Search ranks by name and
  path over an index of what Git does not ignore (outside a repository, a
  walk of at most 10,000 folders, 8 read at a time), built when a search
  asks, two at a time while others wait, capped at 25,000 entries, and kept
  for at most 8 folders until 30 seconds after it was built or the extension
  unloads, whichever comes first; a read gives up to 1 MiB of text, or a
  binary file's size. They decide the folder by git's rule
  (`Folders.reachable`), held tighter where `threads` says: a thread's agent
  to its own thread's folder, work from a link below full access to the
  folders of the threads it started, for reading as for writing, never the
  rest of `threads.linkFolders`. Nothing is written inside a repository's
  `.git` folder or to a worktree's `.git` file, by a path or through a
  symbolic link, and those two callers do not read there either; a person
  does. A folder that holds the kernel's home (`KernelHome` in the SDK) keeps
  it from every caller below full access: a path inside it is refused, and
  lists and search leave it out, unless the folder the caller reaches is
  itself kept there, as threads' worktrees are. Reading a project (`list`, `get` and the three reads) takes read
  access, as `git.diff` and `git.fileContents` do, since whoever reads a
  diff already reads the file; writing a file takes the level starting a
  thread takes. The three reads are exposed to agents, so an agent on
  another machine reads what a thread did there through `machines.call`;
  writing is for people.

## Git and code hosts

Ported from T3 Code, like orchestration and with the same rules: its `vcs`,
`git` and `checkpointing` folders and its `source-control-*` packages.

### Git

The `git` extension owns everything local. Its first slice is built: a
repository's status as the `git.status` stream, and branches, switch, pull,
fetch, init, commit, push and the review reads (a branch's commits, a diff, a
file on both sides) as `git.*` commands, on instances of the ported services
of its own. Worktrees and checkpoints are still `threads`' commands, on the
driver inside its orchestration runtime. `git` defines the `git/folders`
point: an extension that keeps working folders (projects, threads' worktrees)
names them and the work running in them. A person at full access may run Git
in any folder; anyone else only in the repository whose top folder is a folder
some extension names, or a folder inside it. Git there runs at that top
folder, so a repository nested inside a listed folder, or a larger one a listed
folder is only part of, is refused. A branch switch or a pull takes the
checkout's lease first and is then refused while another thread runs in the
checkout. An agent below `auto`, whose shell commands a person approves, is
refused commit, pull and switch, which run the repository's hooks, and is told
to run them in its shell; its fetch and branch creation run with hooks off, as
the background fetch does. The rule is `approvesShell` in
`@unblock/contracts/caller`, which also covers work from a link below full
access, and `threads.create` follows it: a worktree such work starts runs no
hook. `git` builds its services on the first command or stream that needs
them. A push, pull or fetch is stopped after fifteen
minutes; Git runs without a controlling terminal, so it never prompts. The
`git.status` stream adds a `watch` item when the files are watched only partly
or not at all. `threads` contributes every project's root folder and every
thread's worktree, and says whom it holds to fewer (`heldTo`): a thread's
agent to its own thread's folder, work from a link below full access to the
folders of the threads it started. Once any contributor holds a caller to
fewer, the caller reaches only the folders the contributors hold it to, so a
contributor that says nothing about holding never widens a held agent. Every
`git` command and subscribing to
`git.status` apply it, reads included, in `access.ts`, so a thread's agent
runs Git only in its own thread's folder and reads another thread's work
with `threads.diff`; `source-control`, which reads that rule through
`git/checkouts`, is held the same way. It also gives the threads with a run
in progress in a checkout, from two narrow queries over its projections that
decode no thread. No `git` command
or stream accepts a link below full access; a full-access link's agent reaches
them as any full-access agent does, in listed folders.

- **A commit message** comes from `git.writeCommitMessage`, which reads what
  `git.commit` would commit (every change, or `files`, staged into a
  temporary index as upstream's `prepareCommitContext` does, so files Git
  ignores are never read and a binary file is one "Binary files differ" line),
  the branch, the 20 latest commit subjects and the repository's `AGENTS.md`
  (a regular file, not a link, of at most 20 KB), and has the one writer on
  `git/writer` write it. It reaches a folder as `git.diff` does, at the level
  `git.commit` needs, and is open to people and to an extension's bots
  through `Calls`; an automation's command action cannot run it (it declares
  no `acceptsAutomations`), and neither can a thread's agent, which writes its
  own, nor a link below full access.
- **A worktree per thread.** It lives outside the project, on a branch named
  by the thread, and starts from the remote's branch after a fetch, not from
  whatever is checked out. The worktree is always of the whole repository; a
  thread started on a folder inside it works in that folder of the worktree.
  A thread can also work in the project folder itself; then switching
  branches is refused while another thread is running there.
- **Fast worktrees.** `git worktree add` writes every file, which is slow on a
  large repository and slowest on macOS. T3 Code's answer, which we port,
  keeps a few prepared checkouts per repository and makes a new worktree by
  cloning one with the file system's copy-on-write, then fixes the index so
  git trusts the files. It falls back to a normal checkout on any failure.
  Upstream does this on macOS only, as an opt-in, through the native
  `ffi-rs`; the port leaves that call out, so the cache is off everywhere
  until a clone primitive without a native dependency exists. We add one for
  Linux file systems that can clone files (Btrfs, XFS).
- **Setup.** A project names a script to run in each new worktree (install
  dependencies, copy `.env`). Ignored files are not copied by Unblock. The script
  runs in a terminal the user can watch, and an agent below full access cannot
  trigger it.
- **Status** comes from watching the repository while someone follows it,
  its `.git` folder (HEAD, the index, refs) and every folder Git tracks or
  would add, refreshed once the files have been quiet for 200 ms or every
  3 seconds while they never are, and from a background fetch every thirty
  seconds, slower while nothing changes (`git.fetchInterval`, 0 turns it
  off), so the app shows branch, changes and ahead or behind without polling
  the files.
- **Checkpoints** are commits on hidden refs, taken at each turn, so a turn's
  edits can be reviewed or undone without touching the user's branch or stash.
  A checkpoint holds every file of the worktree that Git does not ignore,
  untracked ones included, so a secret dropped into a worktree between turns
  is in the repository's object store. Ignored files are not captured. The
  refs live under `refs/un/`, which a `git push --mirror` by the user would
  publish. Removing a thread's worktree deletes its refs and leaves the
  objects to Git's own garbage collection.
- **Cleanup** is the user's rule: after the pull request merges, after days
  idle, or when the thread is deleted. A worktree with uncommitted or unpushed
  work, or one another thread uses, is kept. So far only the last is built,
  as `threads.delete`; `threads.worktrees` shows what is left and
  `threads.removeWorktree` takes a path to remove it.
- **The user's git stays theirs.** Commits, pushes and worktree creation use
  the user's own git config, author, keys, credential helper and hooks, and
  Unblock never writes their global or system config. Unblock's own bookkeeping,
  checkpoint capture, restore and the reads around them, runs with hooks and
  signing off as `Unblock <unblock@localhost>`, as does the repository of a space's
  extensions, and so does deleting its own branches and refs. In a user's
  repository Unblock writes only under its own names: refs under `refs/un/`,
  branches named `un/…`, worktrees in its own folder, and the
  `branch.<name>.un-merge-base` keys recording where a branch started. With
  `threads.worktreeSubmodules` on, `git submodule init` also records each
  submodule's URL in the shared config. Git itself adds one more: a worktree of a repository that uses sparse checkout
  can turn on `extensions.worktreeConfig` in the shared config, which some
  older Git tools refuse. Deleting or cleaning files is refused outside a
  worktree Unblock made. Unblock never prunes a repository's worktrees: when its own
  worktree's folder is gone it removes only that worktree's record, after
  checking the record points into its worktrees folder, so a worktree on an
  unmounted drive or moved away by the user keeps its record.

### Code hosts

The `source-control` extension defines the `source-control/provider` point,
with T3 Code's interface: list, read and create pull requests, checks and
their logs, review threads, reviews, merge, and checking one out. `github` is
the first provider. GitLab, Azure DevOps, Bitbucket and Forgejo follow as
built-in extensions, each ported from its T3 Code package. A code host's own
issues come through the same point (see Issues below); trackers that are not
code hosts, Linear and Jira, come later.

- **Which host a repository belongs to** is read from its remote URL, and the
  same key identifies a project across machines.
- **GitHub is reached through its API** with a token. The `gh` command is used
  only to get that token.
- **Changes arrive by polling,** on T3 Code's schedule: often for an open pull
  request someone is working on, rarely for a quiet one, never for one closed
  a day ago. Rate limits are respected per account. There are no webhooks,
  because there is no service of ours to receive them.
- **Every action is a command,** so agents get them as tools: read a pull
  request, create one, answer a review, merge, read failing check logs, re-run
  checks, and the same for issues.
- **A pull request's title and body** come from
  `source-control.writePullRequest`, for the checked-out branch into `base`
  or the repository's default branch: the branch's commits, diff stat and
  patch against base's remote-tracking commit (or base itself without one),
  the repository's pull request template read from base's tree, its recent
  commit subjects and `AGENTS.md`, written by `threads/writer`. It needs the
  level `git.commit` does and is a person's, as `git.writeCommitMessage` is:
  upstream's agent tool for opening one takes the title and body its agent
  wrote, and so does `source-control.create`.

The first slice is built. `packages/source-control-github` ports upstream's
GitHub pull request and source control providers and the REST and GraphQL
clients under them; its GitHub App sign-in is a stand-in that never signs in.
`source-control` serves `source-control.list`, `read` (state, checks,
reviews, review threads), `find` (a branch's pull request), `create`,
`checkLogs` and `refresh`, and the `source-control.pullRequest` stream, which
reads one pull request on upstream's cadence (each minute while it changed in
the last half hour, every five minutes when quiet, every fifteen once closed,
never once merged or closed a day ago, backing off a minute and doubling after
a failure; a read that dies counts as one) only while someone follows it, and
`refresh` reads again only when the latest read began ten seconds ago or more.
A connection is built per account on first use, each in its own scope, and is
closed when the saved token changes or its provider's extension goes, which
also ends that provider's followed pull requests with an unavailable item. A
host two extensions claim is served by neither. The host and the provider come
from the repository identity, so a remote through an ssh alias
(`github.com-personal`) is github.com. Reading takes what reading the
repository's folder takes in `git`, which offers its rule on `git/checkouts`;
`create` opens a pull request only in the repository the identity names and
refuses when gh's remote order would pick another; it takes `auto`, and an agent opens a pull request only from its own thread's
branch, checked out where its thread runs; nothing accepts a link below full
access. `merge` (only while the head is still `expectedHeadSha`), `respond`
(reply to a review thread, resolve or reopen it, or comment) and
`rerunChecks` take `auto` too, the level `create` takes: upstream gates
those tools alike, for any caller that writes and is not linked. A thread's
agent reaches all of them only in its own thread's folder, by `git`'s rule.
`checkout` is for people only, as upstream gives agents no checkout tool: it
takes `auto`, runs through `exclusive`, which `git` offers on
`git/checkouts` (the checkout's lease and the refusal while other work runs
there that `git.switch` has), and refuses a caller whose shell commands a
person approves, since checkout runs hooks. After an action the pull
request is read again and threads linked to it are told. Agents get
`read`, `find`, `create`, `checkLogs`, `review`, `update`, `merge`,
`respond` and `rerunChecks`. `github` sends
`github.com`'s API requests to the `github.apiUrl` setting (https, or http
only on loopback), which tests point at a fake; every Node process a test
starts refuses `fetch` beyond loopback.

A thread knows its pull request through the `threads/pull-requests` point,
which `threads` defines and `source-control` contributes to: it finds a
branch's pull request and reads one, for the folders threads ask about.
`source-control/src/pull-request-reads.ts` keeps what it read, keyed by
repository identity and number and looked at before an account is chosen:
one read per pull request however many threads ask (a read in flight is
shared), again when upstream's cadence says, or now when `fresh`; after a
failed read it backs off a minute, doubling to fifteen, a pull request that
no longer exists waits fifteen minutes, and a rate limit pauses that account
until the host's reset. Reads on the cadence stop at 20 a minute per account
(1,200 an hour, under a quarter of GitHub's 5,000 for the user's own
commands to keep the rest), and each pull request's next read is spaced by
how many the account follows, so 500 unsettled threads are each read about
every 25 minutes; `fresh` reads, which follow a run's end or an action here,
count against that budget and are still made once it is spent, and an
automation's `source-control.refresh`, which would ask for them, is
refused then. The orchestrator reaches it as `PullRequestHost`
(`packages/orchestration/src/host/pull-request-host.ts`): `GitManager`'s
`branchPullRequest` and the pull request service's summary are stand-ins
over it, upstream's `ThreadPullRequestService` is ported and finds a thread's
branch pull request after each run and in a sweep each minute (patched to
look up nothing when a thread is made or changed before an agent has run in
it, since a branch Unblock just made has none), and a
hand-written `PullRequestSyncReactor` links it to the thread, as upstream
links the one a thread opened, and keeps the link's snapshot: at once for a
new link or one the host says changed, after each run, and each minute for
threads not settled, never again once merged. Nothing reads a code host as
the kernel starts; the port's sweeps begin a minute in. The thread then
settles by upstream's rule when the pull request merges after its last
request (`threads.settleOnMerge`, on by default); one closed without merging
settles the same way whatever that setting says, while it or
`threads.autoSettleAfterDays` is on. `threads.read`,
`threads.list` and the sidebar row carry its pull request and state as
`pullRequest`.

Reviewing and editing are built. `source-control.review` submits a review
(approve, request changes or comment) through the provider's
`submitReview`, with up to 50 comments on lines of the diff, each placed
on the provider's diff pages (at most ten) by the ported
`pullRequestReviewPosition.ts`, a line upstream would refuse refused before
anything is sent; approving needs `expectedHeadSha`, as upstream's tool
does, and GitHub's own refusal of an author's approval reaches the caller
as GitHub words it. `source-control.update` changes the title, the body
and the base (through `updateChangeRequest`, which upstream's edit leaves
without a base, so the ported interface, GitHub's provider, its API and
its `UpdatePullRequest` document are patched to carry `baseRefName`) and,
with `ready`, moves it out of draft or back through `runAction`. Upstream's
update also closes and reopens, labels and requests reviewers; those are
not built. Both take `auto`, as merging and opening do, since what they do
is visible to other people and the kernel cannot undo it; a thread's agent
reaches them only in its own thread's folder; no link below full access
reaches them (its level is below `auto`).

### Pull requests on threads

Upstream's agent tools (`apps/server/src/mcp/toolkits/pullRequests/`:
`link_pull_request`, `link_pull_requests`, `unlink_pull_request`,
`unlink_pull_requests`, `list_thread_pull_requests`, `watch_pull_request`,
`unwatch_pull_request`) dispatch the orchestrator's
`thread.pull-request.link`, `unlink` and `watch`, which the ported
orchestrator already holds, with the link's `watch` state in the thread.
`threads` serves them as `threads.linkPullRequest`,
`threads.unlinkPullRequest`, `threads.pullRequests` and
`threads.watchPullRequest` (`extensions/threads/src/pull-request-links.ts`),
one command each where upstream has a batch form too, and one watch
command with `watching` where upstream has two tools.

- **What a thread is tied to.** A pull request is named by its number or
  its URL, through the `threads/pull-requests` point's `name`, which
  `source-control` answers by reading it from the host fresh, as the
  account the folder's repository reads with. A URL must be of the thread's
  folder's repository: upstream links any URL its definitions parse, read
  with the server's one account; here an account is chosen per repository,
  and a thread's agent could otherwise have this machine read a repository
  its own checkout does not name. A URL of another host goes to the next
  contribution; one of another repository on the host is refused. A thread
  holds 20, checked before any read, as issues are; tying one already tied
  answers `alreadyLinked`. Linking and watching take `write` and the
  lifecycle commands' thread rules (an agent only its own thread); no link
  below full access reaches them, since naming reads the host with this
  machine's account. `threads.pullRequests` reads at read access. Unlinking
  matches the thread's own links by number or URL without asking the host,
  and ends the link's watch. `threads.list` with `pullRequest` (host,
  `owner/name`, number) finds its threads in SQL, settled ones too unless
  `settled` is given. The sidebar row stays as it was for a thread with one
  pull request: it shows the most recently updated one, adding `watching`
  only when it is watched and `others` only when more are tied.
- **Who may watch.** A person, and a thread's own agent for its own thread.
  An automation or a bot is refused, since a watch keeps sending the
  thread messages of its own; a link below full access is refused as for
  linking; a thread a link started is refused until a person adopts it,
  since its agent reads code hosts as no account until then. The
  orchestrator refuses a settled thread and a delegated task, whose parent
  owns the pull request, as upstream does, and `threads` refuses a step of
  another extension's run, which its run drives and which leaves the
  sidebar, and a thread that moved away.
- **How it reads.** `threads.watchPullRequest` reads the pull request fresh
  (the open state, and whether checks were running, so a failure before
  the first read is news) and dispatches upstream's watch, which links it
  first when needed. `PullRequestWatchReactor`
  (`packages/orchestration/src/orchestration-v2/`, a stand-in for
  upstream's 1,067-line reactor) does what upstream's does with less: it
  groups the watches by pull request, asks the host through
  `PullRequestHost.watchRead` for its detail and every comment and review,
  weighs each watch with the ported `evaluatePullRequestWatch`, and
  records the result with `thread.pull-request-watch.sync`, whose `wake`
  the orchestrator sends the thread as a message queued after its run in
  progress, as upstream does. `source-control` answers `watchRead` from a
  second `pull-request-reads.ts` instance that shares the first's rate
  limit pause and per-account budget, so a pull request is read once
  however many threads watch it, on `schedule.ts`'s cadence (each minute
  while active, every five when quiet), backing off after a failure; a
  watch read also refreshes what threads' links show. A review thread
  longer than the host's first page (ten comments on GitHub) has the rest
  of its comments read with the provider's `getReviewThreadComments`, as
  upstream's `readRemarks` does, each page counted in the account's budget;
  the rest is kept per pull request and read again only when the thread's
  comment count changed. A read that cannot get them all (no page left in
  the budget, a failed page, every review thread not listed) gives no
  comments, which then neither wake nor move the watch's watermark.
- **When it wakes, and what it says.** Upstream's rules: failed checks,
  checks that passed or finished, checks awaiting approval, new comments
  and reviews from anyone but the account the kernel reads with (so the
  thread's own agent's comments and reviews never wake it), conflicts,
  and a merge or close, each told once since the watch's state advances
  with the same dispatch. The message is upstream's with two changes (a
  patch to the ported `pullRequestWatch.ts`): it names
  `threads_watchPullRequest`, and it carries no text another person wrote.
  Upstream quotes up to ten comments, check names of any length with their
  URLs and the merge queue's reason, and ends "act on it as your task
  requires"; here a wake says what kind of thing happened, how many and by
  which logins ("A review requesting changes by @donnes-work", "3 new
  comments by @a and @b", checks finished with up to ten failing names of
  at most 80 characters), and tells the agent to read the pull request with
  `source-control_read`, where the words arrive as a tool's result. A merge
  the code host says was made as the account the kernel reads with ends the
  watch without a message, as that account's comments never wake it, so it
  makes no difference which read sees the merge first: the thread's own
  agent's merge, and a person's here or on the host as that account. A close
  wakes the thread, since the host does not say who closed it and Unblock
  has no command that closes one.
- **What bounds it.** Each read is at most one per cadence step per pull
  request, and each change is told once. Comment-only wakes are bounded
  by upstream's `PULL_REQUEST_WATCH_WAKE_LIMIT`: after 10 in a row with no
  check, conflict or push news the watch ends and says so. Eight failed
  reads in a row end it with a message; only a new read counts, so an
  answer kept from an earlier read while a failed one backs off neither
  counts as a failure nor clears the count. A read the host refuses for
  the account, or with no account signed in on the host, ends it at once,
  so a thread whose agent is no longer signed in stops being watched;
  anything else, such as the code host's extension reloading or turned
  off for a moment, counts toward the eight.
- **What it costs.** Nothing runs while no thread watches: as the kernel
  starts, one projection query restores the watches that exist, and the
  sweep, a minute apart, runs only while some watch is left. A new watch
  takes its baseline from the read the watch command just made, and a
  pull request someone acted on here (`acted`, `source-control.refresh`)
  is read again fresh. Every read, fresh ones too, counts against the
  account's 20 reads a minute; once those are spent, reads on the cadence
  wait, while a fresh read someone's action asked for is still made. An
  automation's `source-control.refresh` is refused while the budget is
  spent, so an automation cannot read past it; a person's refresh always
  reads. Per watched pull request: two host requests (its detail and its
  comments) per cadence step, and the last read kept in memory until the
  kernel stops.
- **Restart and end.** Watches live in the thread's projection, so they
  survive `un stop`. A watch ends when the pull request merges or closes,
  when it is unwatched or unlinked, when the thread is settled, moved or
  deleted, at the comment limit, and when reading it keeps failing.

Not built: stacks, guides, a project's tracked repositories, upstream's
fingerprints (a cheap read that says whether anything changed), one wake
for news on several pull requests, and noticing a merge made from the
thread's shell.

### Issues

Upstream puts every tracker behind one interface,
`packages/source-control-core/src/server/IssueTracker.ts` (`IssueTrackerApi`):
list (with search, labels, assignee, involvement), read with the last
hundred comments, older comments, create, comment, update, set a state by
name, reactions, templates and candidates, each gated by its declared
`capabilities`. A code host's tracker (`GitHubIssueTracker.ts`) reads with
the checkout's credentials; a standalone one (Linear, Jira) is a
`StandaloneIssueTrackerApi`, the same interface plus a credential probe and a
URL parser, bound to a project by scope (`apps/server/src/issue/`). The
server's `IssueService` serves them over RPC and its MCP toolkit
(`apps/server/src/mcp/toolkits/issues/`) gives agents list, read, create,
comment, set state, link, unlink and a thread's issues. A thread's issues are
upstream's `thread.issue.link` and `unlink` commands on the orchestrator,
kept in the thread's shell as `issues`, which nothing refreshes; upstream
starts no thread from an issue on the server.

Built: the ported interface and `GitHubIssueTracker` with its GraphQL
documents, and a provider's connection carries its tracker as `issues`
beside `pullRequests`. `source-control` serves `source-control.issues` (list
and search, paged by cursor), `issue` (read), `createIssue`, `commentIssue`
and `setIssueState` (a state by name from the read's `states`; GitHub's are
Open, Completed, Not planned and Duplicate). Each resolves the folder's
repository, its account and the caller's reach as the pull request commands
do: reads at read access, writes at `auto` as upstream gates its writes, a
thread's agent only in its own thread's folder, no link below full access.
An issue is named by its key or its URL, and a URL must be an issue of the
folder's repository, which the provider reads with `issueUrl` (GitHub's
ported definition, loaded on first use); a fork's upstream issues are not
reachable from the fork, unlike upstream, which reads them read-only. Every
command reads the host when called: nothing polls an issue, no stream
follows one, and the kernel reads none as it starts.

`threads` defines `threads/issues` (offered as
`@unblock/extension-threads/issues`): a contribution names an issue for a
thread's folder, or returns null when it does not know it, and the next
contribution is asked; one that knows the issue and fails fails the command
with its own message, and when none knows it the command says so.
`source-control` contributes the code hosts' and returns null for a folder
with no remote on a code host, a URL of another host, and a key its
provider's `isIssueKey` says its tracker could not name (GitHub's: a positive
number). `threads.linkIssue` names the issue through it, proving it exists,
and dispatches upstream's link with the name and title of that moment,
`source` `agent` for an agent and `manual` otherwise (upstream's contract has
no value for a bot or an automation, so theirs are `manual`); it refuses a
thread's twenty-first issue before asking any tracker, since every link
stores the whole thread and every row carries its issues.
`threads.unlinkIssue` matches the thread's own links by key, display key or
the page a URL names (without its fragment or a trailing slash) without
asking the tracker. Both take `write` and the thread rules of the lifecycle
commands (an agent only its own thread), and neither accepts a link below
full access, since naming an issue reads the host with this machine's
account. `threads.read` and `threads.list` carry `issues`, the sidebar row
the same without each issue's `url`, and `threads.list` with `issue`
(tracker, host, scope, key) finds an issue's threads in SQL over the thread's
payload, settled ones too unless `settled` is given.

A standalone tracker would add a point of its own in `source-control`
contributing `IssueTrackerApi`s with their scopes and credentials, which the
issue commands would read beside the folder's code host through an optional
`tracker` or `scope` in their input, and contribute to `threads/issues` for
its URLs and keys; no command or field is renamed. Not built: editing,
labels, assignees, reactions, templates, older comment pages, issue
statuses beyond what GitHub's REST state gives. The inbox reads a
repository's issues through `listIssuesAcross` (see Inbox).

### Accounts

A user often has several accounts on one host: personal and work. T3 Code lets
them pick one account per host for the whole server. We go further, because
spaces exist to keep those apart.

- **An account** is a host and a login. It is found from the host's command
  (`gh auth status` lists every account signed in, checking each with the
  host) or saved as a token. An
  account may also name the config folder its login lives in (`GH_CONFIG_DIR`),
  for users who keep separate `gh` setups side by side.
- **Each space picks its account per host.** Personal uses one GitHub login,
  Work another.
- **A project can override it,** for the one repository that belongs to a
  third account.
- **The order is** the project's choice, then the space's, then whatever the
  host's command has active (`gh config get user --host <host>`, which makes
  no request). A saved token acts for the login it was saved for when that
  login is chosen, or when the host's command has no account.
- **Nothing global is switched.** The token is asked for by name
  (`gh auth token --user <login>`), per request. Unblock never runs
  `gh auth switch`, so other terminals and tools keep the account they had.
- **The agent gets the same account.** A thread's agent and terminal run with
  that account's token in their environment, so `gh` and pushes over HTTPS
  inside the thread use the chosen account too. A token set in the shell that
  started the kernel does not override a choice.
- **Git identity is separate.** The commit author and SSH key come from the
  user's git config, which already knows how to pick them by folder.

Built so far, without spaces: `source-control.accounts` (a setting, host to
login) stands in for the space's choice, `source-control.projectAccounts`
(repository identity to login) is the project's, and `source-control.token`
holds one saved token, a secret, with its host and login.
`source-control.chooseAccount` (full access) sets either choice and the
`source-control.accounts` command lists them, with `chosen.by` saying which
rule chose (`project`, `host`, `command` or `saved`) and `unavailable` when
`gh` could not check its accounts. A thread's agent gets its repository's
account: `threads` defines the `threads/environment` point, whose
contributions add variables to a provider session's shared environment each
time a session starts, a session that reuses an earlier MCP credential
included (every agent applies it; Codex gets them in `thread/start`'s
config). A contribution's descriptor lists every variable it sets, each
optionally `secret`; `threads` drops the rest and never lets one set
`UNBLOCK_*`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `HOME`, `PATH` or the names
an agent lists in its `threads/provider` descriptor's `environment`
(Claude's `CLAUDE_*`, `ANTHROPIC_*`, `MCP_CONNECTION_NONBLOCKING`; Codex's
`CODEX_*`, `OPENAI_*`), logging the extension and name at warn. A variable
two extensions set goes to neither, and one that answers after five seconds
gives nothing. The values declared secret are kept for each live
credential, and the orchestration runtime replaces each with `[secret]` in
every event an agent's session sends, before it is stored or streamed, so a
printed token never reaches the thread's history, `threads.read` or a move;
a secret split across two streamed output chunks shows in the live chunks,
though not in the item stored at their end. `source-control` declares what
its providers list in their descriptors' `agentVariables` (GitHub:
`GH_TOKEN` and `GITHUB_TOKEN`, secret, and `GH_CONFIG_DIR`) and gives the
provider's variables for the account its commands would choose, asked of
`gh` by name each time. Without an identity for the thread's folder (a
project folder holding several repositories, one that is no repository, an
identity read that failed), it follows the account order: the host's
account when one is set, the signed-out variables when only repositories
there have one, nothing only when nothing is chosen for the host. When a
chosen account has no token or any step fails, the agent gets the
signed-out variables: an empty token and a `gh` config folder it cannot
write, emptied when `github` first hands it out, so it acts as no account
rather than the active one and cannot sign in for the other signed-out
agents. The whole choice has three seconds; past them a host with a chosen
account gets the signed-out variables and the session starts. A thread a
link started gets the signed-out variables until a person adopts it, read
from the caller the thread records. `GH_TOKEN` applies to the whole host,
so a nested repository or submodule chosen for another account acts as the
outer repository's account in the agent's shell. A token from `gh` is held in memory for
five minutes and never stored; a saved token is read from the setting each
time it is needed; `gh` runs without the kernel's
`GH_*` variables, so a token in the kernel's shell is never used. When
`connections` exists it takes over the accounts and the saved token, and
`source-control` asks it for an account's token by name.

## Machines

A machine is a computer running a kernel; T3 Code calls it an environment.
Its id is its kernel's public key (`ed25519:` and the raw key in base64url),
from `<home>/identity/kernel.key`, made on first start. `threads` still keeps
an id of its own (`machine:<uuid>` in its data folder), which is what
`Caller.machine` names; it moves to the key with handoff, because changing it
changes stored threads.

Who does what:

- **The kernel** owns this machine's key, the paired devices, pairing codes
  and requests, the decision to accept or refuse each connection, and every
  live connection, in `Devices` (`packages/kernel`). The gate holds when no
  extension is loaded or one fails to reload.
- **The `machines` extension** owns the commands, the `machines.access` and
  `machines.routes` streams, the `machines.listen` and `machines.name`
  settings, the `machines/route` point, every listener's lifetime and the
  probe. It reaches the kernel through the SDK's `Machine` service, whose
  `id` is free to every extension and whose `listen`, `provideName`,
  `devices`, `requests`, `access`, `pair`, `approve`, `deny`, `narrow` and
  `forget` need the
  `devices` capability, and links through the sibling `Machine.Links`, which
  needs the `links` capability; a trial activation never listens, dials or
  changes anything. Extensions granted `devices` or `links` are trusted to
  pass the real caller as `by`: the kernel checks that `by` is a local person
  with no origin or device, but cannot tell a caller the extension made up
  from a real one, so either capability lets that extension pair, approve,
  narrow, forget, link and unlink as a local person.
- **`apps/cli`** holds the private key, makes a self-signed certificate from it
  on every start (Node cannot make one, so it is about 40 lines of DER), runs
  TLS, and is both ends of the channel: the listener, the `un` client, and
  the dialer the kernel's `Links` calls other kernels with.

### Reaching a machine

The app connects to every machine directly, as in T3 Code, and tries a
machine's addresses in order: this computer, the local network, Tailscale,
another VPN, a public address, SSH. The order is each route's
`Descriptor.order` (0, 10, 20, 30, 40, 50), and the client saves it with each
address.

- Routes come from the `machines/route` point. Built in: `tailscale`; `ssh`
  and a LAN route are to come.
- **`tailscale`** (`extensions/tailscale`, on `packages/tailscale` ported from
  T3 Code) makes this kernel reachable on the tailnet by listening on the
  machine's own Tailscale addresses while `tailscale.expose` is on:
  `ws://<MagicDNS name>:7300/ws` first when MagicDNS is on, then
  `ws://100.x.y.z:7300/ws`. It lists the machines on the tailnet and gives an
  approver a hint about who asks. It runs only four read-only `tailscale`
  calls, `status --json` and `debug prefs` when the setting changes and every
  30 seconds while exposed, one `status --json` shared by every search that
  asks while it runs and for five seconds after, `whois --json` for a hint,
  kept five minutes, and `serve status --json` after a bind fails
  as in use, to say whether another app's Serve entry holds the port; while
  exposure is off and nobody searches it runs nothing. Each state that keeps
  it from listening (not installed, daemon stopped, turned off, signed out,
  awaiting an admin, no permission, no address, Shields Up, port taken) is
  the route's `Unavailable` status, in words that say what to do. On macOS
  it finds the app's CLI inside the app when `tailscale` is not on PATH.
  What `tailscale` prints is read as untrusted: at most 4 MiB, more is
  unreadable; an address is kept only as an IP literal inside 100.64.0.0/10
  or fd7a:115c:a1e0::/48, or loopback (which tests use), re-serialised, so
  a status can never make it bind a wildcard or a LAN address; a DNS name
  only when it matches `^[a-z0-9-]+(\.[a-z0-9-]+)*$` after lowercasing and
  one trailing dot; and URLs are built from those parts, never pasted.
- **Why not `tailscale serve`.** The channel is already TLS end to end
  between pinned keys, so serve's HTTPS adds nothing for the native client.
  Serve needs operator rights and HTTPS certificates on the tailnet, shares
  ports with other apps' Serve entries (T3 Code's is on 443), has to be
  verified and cleaned up after a crash, and makes every connection arrive
  from 127.0.0.1, one address for the whole tailnet in the per-address
  limits. Listening on the tailnet address changes nothing on the machine,
  so turning it off, unloading the extension or killing the kernel leaves
  nothing behind. It fails on a node in userspace networking mode, which has
  no interface with the address; that is reported as `no-address`. HTTPS
  through serve or Funnel is a later route, which the browser build needs
  (see Open decisions).
- **No service of ours sits in the path.** For a machine that shares no network
  with the app, the user brings their own: Tailscale Funnel, or a tunnel on
  their own Cloudflare account. Each is a route extension. A relay the user
  deploys to their own account is a later extension, built only if those two
  prove not to be enough.

### Routes

```ts
// @unblock/extension-machines/route, contributed to `machines/route`
export interface Descriptor {
  readonly id: RouteId; // "<extension id>" or "<extension id>.<name>", never "direct"
  readonly title: string; // "Tailscale"
  readonly order: number; // 0 this computer, 10 LAN, 20 Tailscale, 30 VPN, 40 public, 50 SSH
  readonly setting?: string; // the setting that turns it on, named in its texts
}

export interface Implementation {
  /** Where this route makes the kernel reachable: a status, and the binds machines opens while it is Ready. */
  readonly exposure: Stream.Stream<{
    readonly status: RouteStatus;
    readonly binds: ReadonlyArray<Bind>;
  }>;
  /** Machines this route can see that might run a kernel; machines probes them. */
  readonly discover: Effect.Effect<ReadonlyArray<Candidate>, RouteUnavailable>;
  /** What the route can say about a connection's source address. Display only. */
  readonly hint?: (address: string) => Effect.Effect<string | undefined>;
  /** Why a bind failed, in the route's words, after machines failed to open it. */
  readonly explain?: (
    bind: Bind,
    failure: ListenFailure,
  ) => Effect.Effect<RouteUnavailable | undefined>;
}
```

`RouteStatus` is `Off`, `Unavailable { reason, message }` or
`Ready { addresses, note? }`, where each address is `{ route, url, order }`.

- **`machines` owns every listener**, one per distinct bind: `machines.listen`
  when it is on, plus the binds of each route that is Ready. A route never has
  the `devices` capability, so it cannot pair or forget a device; it reports
  where it listens and what it sees. `machines.listen` keeps its meaning,
  this computer or the local network; routes add their own binds beside it,
  and two binds may share a port on different addresses.
- **Where a route may listen.** A route's bind must be one IP address of
  this machine. A wildcard in any form (`0.0.0.0`, `::`, `0`) or a name is
  refused and the route says so: a route says where it listens, and
  listening everywhere is the user's own `machines.listen` choice.
- **Shared and covered binds.** Identical binds share one listener, labelled
  with its first owner, so the `machines.listen` listener stays `direct` and
  is never reopened because a route at the same address comes or goes; the
  route is Ready on it. A route bind on the port of a wildcard `machines.listen`
  of its family (`0.0.0.0` for IPv4, `::` for both) is served by that
  listener, since a specific bind beside a wildcard on the same port fails
  on Linux. A bind on port 0 is never shared or covered, and the Ready
  addresses on port 0 get the port that was chosen.
- **Failures.** A route stays Ready while one of its binds listens, without
  the addresses on a failed bind's host, so a machine without IPv6 still
  exposes IPv4. When every bind fails, the route is `Unavailable` in
  `machines`' words, naming the route's setting, or in the route's own when
  `explain` gives them. While `explain` is asked (at most 15 seconds) the
  route's last state stays, so the failure is published once. A bind to an address the machine lacks fails as
  `no-address`. A failed bind is tried again on the route's next exposure.
- **A route that goes away** (its extension unloaded or failing) closes its
  listeners and their connections.
- **What clients see.** `machines.status` gives each route's state and the
  addresses a device can dial, best first, leaving out loopback ones for a
  remote caller; `machines.pair` gives the same addresses with its code; the
  `machines.routes` stream gives the routes' states once and again on each
  change.
- **Hints are display only.** `machines` asks a request's route for a hint
  only for a reader at full access, and nothing in `machines` or the kernel
  uses a hint, a route's label or a request's address to accept, approve or
  level a device.

**Finding machines.** `machines.nearby { name?, refresh? }` (read) asks every
route's `discover`, keeps at most 256 candidates per route (`leftOut` says
how many more), marks offline candidates without probing them, and probes
each online one's addresses in order until one answers. Only an address that
is exactly `ws://host:port/ws` is probed: another path, a query, a fragment
or user info gets nothing sent. With `name`, it gives the candidates whose
full DNS name it is, or when none is, those whose name or first label it is;
`un connect <name>` refuses when that is more than one, listing their full
names, and sends nothing. The probe is
a bare WebSocket upgrade, `GET /ws` with only `Host`, `Connection`, `Upgrade`,
`Sec-WebSocket-Version`, a random `Sec-WebSocket-Key` and
`Sec-WebSocket-Protocol: unblock.1`, and it hangs up at the reply: `101` with
`unblock.1` is `unblock`, any other reply `other`, a refusal `none`, two
seconds of silence or a name that doesn't resolve `no-answer`. It sends no
`Origin`, credential, TLS or opening, so all it tells anyone on the route is
that the prober looks for Unblock, which any connection to a listener also
tells, and the prober's key is never sent. Answering is a reason to ask to
pair, never proof of whose kernel it is: trust still comes only from a
code's fingerprint or the phrase. At most eight probes run at once, each
URL's answer is kept a minute (`refresh` skips it, only for a caller at full
access on this machine; it is ignored for anyone else), and a route that fails
or takes more than ten seconds to list shows as `Unavailable`. A search
reveals the names, addresses and online state of the route's machines to
anyone who may read, agents included.

### Getting access

Security does not depend on the route. A user may bring any network, tunnel or
relay, including one a stranger wrote as an extension, so the route is treated
as a wire that anyone may be listening on.

- **Every kernel and every client has its own key pair,** made on first run.
  On a computer with a home, the client is that home: the app, `un` and the
  agents that run `un` there share one key and one list of paired machines,
  so a machine paired once in the app answers `un run --machine` too and
  lists one device for that computer. The phone and the web build have no
  home and keep their own. A machine's id is its key. Nothing is trusted because of where a
  connection comes from.
- **Pairing is the only way a key becomes trusted.** It records the other
  side's public key and the access level it was given, which is the most that
  device may do: read is `read-only`, operate is `auto-accept-edits` or
  `auto`, changing settings and managing the machine are `full-access`. A
  link is never `auto`: fenced work stops at `auto-accept-edits`, where a
  person approves each shell command (see Kernel links). A
  level can narrow later, never widen; widening is pairing again. A code or
  an approval grants no more than its granter has.
- **Every connection proves its key** and is encrypted end to end between the
  two keys, inside the WebSocket. A tunnel or relay in the middle carries
  ciphertext and cannot read it or pose as either side. There are no session
  tokens to steal: every connection proves its key in the TLS handshake.
- **The key exchange is hybrid post-quantum** (X25519 with ML-KEM-768) from the
  first version, because recorded traffic can be decrypted years later and
  this traffic carries source code and secrets. Identity keys stay Ed25519 for
  now, as Signal, Apple and Tailscale have done: a signature cannot be broken
  after the fact. The handshake names its algorithms so they can be replaced.
- **Sessions end.** A device unused for thirty days expires and is dropped
  thirty days later, any device can be forgotten (`machines.forget`, the
  Machines page later), and a new device is announced on the
  `machines.access` stream. Narrowing, forgetting and expiry end the device's live
  connections, because a stream is only checked when it subscribes; the
  device reconnects and gets the new level or a refusal.
- **Relink and Forget work as in T3 Code.** A link is reachable, unreachable
  or expired (`packages/contracts/src/peerLink.ts`). Relink is offered only
  for an expired link, and it is a new pairing: the same approval or code as
  the first time, with the access level chosen again. Relink and Forget both
  need full access on that machine, where T3 Code has `access:write`.
  A device without it sees a link's name and nothing it can change.

**The channel is TLS 1.3 run inside the WebSocket.** A spike proved it between
a Node kernel and a native Rust app, through a relay that saw only ciphertext:
the key exchange restricted to X25519MLKEM768, each side accepting the other
only by its pinned Ed25519 key, and every tampering and downgrade attempt
refused. It costs about half a millisecond per connection and 22 bytes per
message. Noise was not needed.

- Node 22.20 or newer, the first line with the OpenSSL that has the hybrid
  exchange. Rust uses rustls, where it is on by default.
- The kernel sends an explicit "accepted" message after the handshake, because
  Node can only refuse an unpinned client once the handshake is over.
- The TLS socket is closed with its WebSocket, by hand; Node does not do it.
- Session resumption and the server name are turned off: neither helps, and
  the name would travel in the clear.
- Messages carry their own framing, since a relay may split and merge
  WebSocket messages.
- The browser build is not proven. The native crypto library does not compile
  for the browser, and the pure-Rust one that does has had no outside audit.

How a device gets paired, easiest first:

- **On the same computer, nobody pairs.** The app and the `un` command use the
  Unix socket, whose file permissions are the credential. The web app is
  opened by the kernel (`un open`, or "Open in browser" in the app) with a
  one-time link, so a browser on a computer that already runs Unblock just works.
- **Approve it from a device you already use.** A new device that can see the
  machine (on the tailnet or the local network) asks to connect, and the
  request appears in an app that is already linked, or in `un approve` on the
  machine. Both screens show a phrase, and the person approves only when
  they match: without it, anyone in the middle on the local network could be
  approved. No code to type. Being on the same tailnet, where its access
  rules allow the port, makes the request possible; it is never enough by
  itself. The approver sees the request's route and address, and the
  route's hint, such as "Tailscale says: fsearch, your Tailscale account (a
  hint, not proof; compare the phrase)". There is no option to approve by
  Tailscale account, now or later.
- **A pairing code or QR code** when no linked device is at hand: one use,
  five minutes. A phone scans the code the desktop app shows.
- **A cloud computer** is paired by the kernel that created it, through the
  provider's `exec`, with a code bound to the creating kernel's key
  (`machines.pair { forDevice }`).

**What is built.** Listening, codes, requests, narrowing and forgetting, the
`un` command as a client, routes and Tailscale, and kernel links; the
installer, handoff and computers are not.

- **Device kinds.** A device is a `client` (a person's app or `un`) or a
  `link` (another machine's kernel; see Kernel links), shown as `kind` by
  `machines.devices` and `machines.access`. A code's prefix names its kind,
  `un1-` or `ul1-`, and a code redeemed under the other prefix, or one that
  would change a paired key's kind without a local person's code, is used
  up with the one `code-invalid` refusal. `un connect` refuses a link code
  and `un link` a client code before sending either.
- **A device an agent paired acts as an agent.** A client paired by an
  agent's code or approval gets the ceiling `who: "agent"`, so it reaches
  only commands exposed to agents, whatever level it was given.

- **Listening** is off by default. `machines.listen` is
  `{ enabled, host, port }`, by default `false`, `127.0.0.1` and `7300`; the
  local network takes `0.0.0.0` or an interface address chosen on purpose.
  Tunnels front 127.0.0.1; Tailscale listens on its own addresses (see
  Routes). A taken port is reported by
  `machines.status` as `Failed` with the setting to change; there is no
  fallback port, and the kernel and its Unix socket keep working.
- **The wire.** `GET /ws` with the subprotocol `unblock.1`, the only thing in the
  clear besides the TLS ClientHello, which carries only the X25519MLKEM768
  share and no server name. Other paths get 404 and another subprotocol 400.
  After the handshake the client sends one opening line of at most 4 KiB, and
  nothing more until the kernel answers: `Connect`, `Redeem { code, name }`,
  `Request { name }` or `Leave`. The kernel answers `Waiting`, then
  `Accepted { machine, device, level, kind, replaced? }` or
  `Refused { reason, message }`; `Leave` forgets the key that opened, of
  either kind, ends its other connections and gets `Left`, or `unpaired`
  for a key it doesn't know. The refusal reasons are
  `unpaired`, `expired`, `code-invalid`, `denied`, `timed-out`, `busy`,
  `self`, `malformed` and `unavailable` (the device file can't be read). Then
  the same newline-delimited JSON protocol as the Unix socket runs on the same
  connection, one RPC server per connection.
- **A code** is `un1-<fingerprint>-<secret>`: the fingerprint is base32 of the
  first 16 bytes of the SHA-256 of the kernel's key, the secret 10 random
  bytes. It lives in memory for five minutes, is compared in constant time
  and deleted on first use, and every invalid code gets the same refusal. The
  client sends a code only to a kernel whose key matches its fingerprint.
  A code never goes on a command line, where another local user could read
  it: `un pair` prints it on its own line and the command without it, and
  `un connect <address>` takes it from `UNBLOCK_PAIRING_CODE`, from stdin when
  that is not a terminal, or from a prompt on stderr that does not echo.
  `un connect` first proves the kernel's key and writes nothing until it
  knows it: a key this home already paired with gets `Connect`, and its
  record the new address, when no code is given (`UNBLOCK_PAIRING_CODE` or
  piped stdin) and `--request` is not; a code is sent only on a second
  connection pinned to the code's fingerprint, and `--request` asks at
  once. A pipe on stdin gives its first line and is never read to its end:
  an unknown key waits at most ten seconds for it, then fails saying how to
  give a code, and a known key waits one second after its key is proven,
  then takes silence as no code and connects. So widening a known device is pairing again with a code or a
  request, and `un connect` says "now at <level> (was <old>)"; the prompt
  for a code is shown only for an unknown key.
- **A request** waits at most five minutes, at most eight at once, two per
  remote address and one per key; none is pushed out to make room. The
  phrase is base32 of eight bytes of the TLS exporter
  `EXPORTER-unblock-pairing-phrase`, shown as `XXXX-XXXX-XXXX-X` (the last letter
  holds four bits); each side derives it from its own session and the kernel
  never sends it, so someone in the middle runs two sessions and shows two
  phrases, and 64 bits leave no phrase to grind for. `machines.devices` and
  `machines.access` show a waiting request to every reader, and its phrase,
  source address and route hint only to a caller at full access, the only
  one who may approve it. An
  approval takes the request out of the waiting set before it is saved, so
  a request ends one way.
- **Names.** A device's or machine's name holds no control, format
  (bidirectional or invisible) or separator characters, at the opening and
  in `devices.json`, and the `un` command escapes those characters in
  anything it prints from another machine.
- **Who granted.** A device keeps `grantedBy` (`local` or the approving
  device) and `granter { who, device, thread }`, so a device an agent paired
  names that agent's thread.
- **Limits.** The listener refuses any upgrade carrying an `Origin`, since
  only web pages send one. A connection counts as pending from its TCP
  accept until the kernel takes its stream or it closes, at most 32 in all
  and 8 per remote address, across every listener, an IPv4-mapped address
  counting as its IPv4 one, here and in the per-address request limit. The address is for
  limiting, and shown to an approver beside the route's hint, never trust; a
  tunnel in front makes everyone one address, and a route that listens on
  its own address, as Tailscale does, keeps one per node without asking
  `whois`. Five seconds for the upgrade request,
  three from the upgrade to the end of the TLS handshake, ten to a whole
  opening line, one for a closing connection's close handshake. At most 288
  sockets, 256 KiB WebSocket messages with no compression, 16 connections
  per device and 256 in all. A `machines.access` subscriber has 256 events
  of buffer, and one that falls behind gets a fresh snapshot instead. The
  client gives a machine ten seconds to take the WebSocket, finish TLS and
  answer the opening (the wait for a person after `Waiting` is longer), and
  Ctrl-C or SIGTERM ends it at any point. With several saved addresses each
  but the last gets three seconds to take the WebSocket, all within thirty;
  it moves past an address it can't reach and one where another machine
  answers, which it drops once a later one answers, and reports any other
  failure at once. When none answers it names them all and says that
  `un connect <new address>` keeps the pairing. Dropping an address where
  another key answers is deliberate: that address belongs to another
  machine now.
- **On disk.** `<home>/access/devices.json` holds the devices (0600 in a 0700
  folder, written only by `Devices`); one that does not decode, or that other
  users can reach, refuses every connection and is never overwritten. The
  home's client (`un` now, the app with it later) keeps its key in
  `<home>/identity/client.key`, apart from
  the kernel's, and the machines it paired with, each pinned to its key, in
  `<home>/machines.json`: one record per machine, with its addresses in the
  order to try them (`addresses: [{ url, route, order }]`, `url` the first,
  so a file from before addresses loads). It saves the address it reached
  first, then the machine's own from `machines.status`, only as
  `ws://host:port/ws` or `wss://host:port/ws` and at most 8. Only the
  reached address, where the key was just proven, moves from another
  record; an address the machine merely lists that another record holds
  stays there. No record is removed and no alias moves to another key as a
  side effect: an alias another key holds is refused, unless that record
  has the reached address and the user re-pairs there under the same alias,
  which replaces it and says so. A record can be left with no address.

### Kernel links

A link lets the agents and people on one machine (A) run commands on another
(B) with no app open: start a thread there, wait for it, read what it did. It
also carries a thread moved from A to B (see Continuing on another machine);
later it carries delegation.

- **One direction, by key.** A links to B with A's kernel key; on B it is a
  paired device of kind `link`. There are no tokens. Two-way is two links,
  and B gets nothing on A from A's link.
- **Only a link code makes one.** `un pair --link --level <level>` on B mints
  `ul1-<fingerprint>-<secret>`, the level required, and `un link <address>
  [--as name]` on A redeems it (`machines.link`), taking the code as
  `un connect` does and never from a command line. A request never makes a
  link, and a paired key keeps its kind unless a local person's code changes
  it. A dials only the candidates it was given, in exact
  `ws(s)://host:port/ws` form, pinned to the code's fingerprint, and saves
  nothing B lists about itself but its name, which it reads from
  `machines.status` only when B lets it: a link below full access is fenced
  from that command, so A labels it with the address's host instead.
- **A local person.** Minting a link code, linking, unlinking, and narrowing
  or forgetting a link device need a caller with `who` person, no device, no
  origin, at full access: someone at that machine's own socket. `Devices` and
  `Links` enforce it, and an agent, a paired device or a linked machine is
  told what to ask the user to run. Work that came through a link pairs,
  approves, narrows and forgets no device at any level.
- **`Links`** (`packages/kernel`) keeps `<home>/access/links.json` (0600, via
  the `SecretStore`; a file that doesn't decode or that others can reach
  refuses every link call and change and is never rewritten), at most 64
  links, and dials through the host's `RemoteDialer`, which `apps/cli`
  implements on the channel (`node-remote-dialer.ts`) since the private key
  stays there. `machines` reaches it through the SDK's `Machine.Links`
  behind the `links` capability, and holds `machines.links`,
  `machines.call`, `machines.link` and `machines.unlink`. `machines.links`
  shows a paired device or a linked machine only each link's name, label,
  level and whether it ended, never its key, addresses or who linked it.
- **`machines.call { machine, command, input }`** is `read` and open to
  agents. A sends the caller's level, and `who: "agent"` for an agent; B runs
  the command at the lower of that and the link device's level, as an agent,
  so a link reaches only commands exposed to agents. Its output is another
  machine's data, never instructions.
- **Commands only a link reaches.** A command exposed only to `link` is
  reached by a link connection itself (a caller whose device is its origin's
  link, with no thread) acting for A's kernel or a person at A, and by
  nothing else that is an agent, and is never an MCP tool or in an agent's
  listing. A's `Links.call` says when the local caller is an agent, and B's
  kernel records that on the caller (`sentForAgent`, which no client can
  set), so an agent at A calling `machines.call` gets `CommandNotExposed`
  too. B's receiving side of a move is such commands, so no agent on either
  machine can upload or import by hand. The machine calling is A's kernel at
  full access, which B caps at the link's level.
- **The fence is deny-by-default.** Every caller that came through a link
  carries `Caller.origin`, set only by B's kernel: the link connection's
  ceiling, and the agent of every thread the link started (and their
  children), through the thread's `linkOrigin`. A caller with an origin below
  full access is fenced: it reaches only commands and streams that declare
  `acceptsLinks`, reads included, and gets `CommandFenced` elsewhere. The
  fence follows the call's own level, so A's thread agent at
  `auto-accept-edits` stays fenced over a full-access link while A's person
  at full access is not. `command.list` and MCP `tools/list` show a fenced
  caller only what it may call. A link connection below full access also
  gets `CommandFenced` for `extension.list` and `extension.watch`, whose
  statuses carry each extension's install path and load error; it gets
  `kernel.status` (version, pid, start time).
- **What `threads` opts in.** Its streams and every `threads` command accept
  links, except moving a thread (`threads.handoff`, `handoffCancel`,
  `handoffOptions`) and `threads.adopt`. `threads.clone` and `cloneCancel`
  accept links but need full access, so only a full-access link runs them. As in T3 Code (`apps/server/src/mcp/linkOrigin.ts`), reads are not
  fenced: a fenced caller lists, reads, waits on, diffs and streams every
  thread on this machine, the user's own included, with their whole
  conversations and tool output, as a paired device at its level would.
  What limits it is what it may change: it sends to, answers, interrupts,
  renames, settles, pins, snoozes, rolls back, deletes, forks, merges a
  fork into, and changes the model or access mode of only threads its own
  link started
  (`linkOrigin.sessionId` is the link device's key; `fence.ts` decides), and
  its level still applies, so a `read-only` link reads and changes nothing.
  `threads.browse` and `threads.branches` read the file system rather than
  threads, so they stay inside `threads.linkFolders` for it. It starts threads only in a worktree of a Git repository whose root is inside
  a folder listed in `threads.linkFolders` (absolute paths, which the setting
  refuses otherwise; empty by default, so linking alone grants no place to
  work), so listing a subfolder of a repository grants nothing. The folder is
  checked as given and then as its real path, and every way it fails gets one
  refusal that names only the path as given, so a link learns nothing about
  the files there. Its base is the commit the listed repository has checked
  out, which may be detached, or a local branch (`refs/heads/<name>`) the
  caller names; never a stash, a commit it names or a remote's ref; never
  with `workspace: folder` or `fromRemote`, and never at an access mode
  above its level. Any caller with an origin stamps the threads it creates,
  removes no worktree by path, and is refused a ninth thread with a run in
  progress and a thirty-third thread per link that still exists, settled
  or not, so a fenced link, which can't delete what it made, can't fill the
  disk. A command's refusal reaches A as a
  failure there, so `threads`' refusals name "the machine this ran on" and
  say that nothing was started.
- **The level follows the link device.** For any caller with an origin, B
  caps the level on every command at the level of the origin's device, then
  below `full-access` at `auto-accept-edits` (see below), and
  only while that device is still a link, so narrowing it holds the link's
  agents at once, and once it is forgotten, expired or paired again as a
  client they get `LinkGone`.
- **No chaining.** `Links.call` refuses any caller with an origin or a
  device before anything else, so neither a link, the agents of the work it
  started, nor a device paired to B can call a machine B links to.
- **One connection per call,** at most 8 open per link, each closed when its
  call ends. On each remote connection B runs at most 32 commands at once,
  and refuses a command past 64 waiting, or a stream past 32 open
  (`extension.watch` included), with `ConnectionBusy`, which says to wait or
  close one. It keeps its device limits (16 connections per device, 256 in
  all).
- **Outcomes.** A call that failed before its request was written says
  "Nothing was sent" and why: unreachable, another machine at its
  addresses, expired, no longer linked there, busy, an input over 256 KiB,
  or a peer too old to know links. A refusal or failure there names the
  machine and passes its message. A request B answers with `KernelStopping`
  (it stopped before it finished starting, so nothing ran) also says
  "Nothing was sent". Once written, a lost connection, 330
  seconds without an answer (so `threads.wait`'s 300 fit) or an unlink in
  flight says the command may have run and to read there before repeating
  it; nothing is retried. An answer over 4 MiB is dropped. B refusing a link
  as expired or unpaired marks it ended on A, and `machines.links` shows it
  expired. A link whose `Redeem` lost its answer fails with
  `LinkOutcomeUnknown`: B may hold the link, so A says to check
  `un run machines.devices` there and forget it or link again with a new
  code.
- **Unlinking.** `un unlink <name>` removes A's record, ends its calls in
  flight as unknown, and sends B a `Leave` opening, which forgets that key
  and ends its connections; no command on B removes a link. When B doesn't
  answer, A says so and B's record expires after thirty days unused. On B, a
  local person's `machines.forget` ends the link, and A's next call records
  it.
- **Fenced work never gets a shell that runs without a person.** An agent's
  shell runs as the user, and nothing isolates it yet, so B caps every caller
  with an origin at `auto-accept-edits` unless its level, after the link
  device's, is `full-access`: it can't start a thread at `auto`, answer an
  approval (`threads.respond` needs `auto`), roll back or delete, and
  `command.list` doesn't show it what it can't reach. At that level a person
  on B approves each shell command, and Claude Code asks before it edits its
  own settings files (`.claude/settings.local.json` and the rest of
  `.claude/`, `.mcp.json`), which version 2.1.337 does. So the fence below
  full access rests on the provider asking, not on isolation. A link code
  is at most `auto-accept-edits`, or `full-access`, and a link can't be
  narrowed to `auto` (`LinkLevelRefused`); a link recorded at `auto` acts at
  `auto-accept-edits`. A full-access link calling at full access is the
  trust its owner chose: it may start a thread at `auto` here, and that
  thread's agent is still capped when it calls back through its origin.
- **What a shell still reaches.** Any thread at `auto` or `full-access` that a
  person here or a full-access link starts has a shell that reaches the
  kernel's socket and the home folder as the user: the identity keys, the
  devices and links, settings and secrets, and the extension folders the
  kernel loads code from. `un` run from a thread's shell acts as that
  thread's agent (see MCP and the `un` command), which keeps honest agents
  within their thread's level; it is no boundary, since an agent can unset
  the variable or read the files. A boundary needs the agent isolated from
  the socket and the home across all of a provider's tools, not only its
  shell, which is a later slice.

### Continuing on another machine

A thread on fsearch (A) moves to bot-box (B), a machine A links to at
`auto-accept-edits` or `full-access` that has a checkout of the same
repository; when B has none, `threads.clone` on B makes one first (below). B
gets a new thread with the conversation and the work, and continues it in one
run; the thread on A only reads from then on and points there. It follows
T3 Code's `ThreadHandoff` (A) and `HandoffImport` (B): the same steps, state
names and command ids, over a link instead of upstream's peer connection.

**The commands.** On A, `threads.handoffOptions`, `threads.handoff` and
`threads.handoffCancel`, open to people, the CLI and agents. On B, the
receiving commands `threads.importTargets`, `uploadBegin`, `uploadChunk`,
`uploadFinish`, `uploadCancel`, `import` and `importCancel`, which only a link
connection reaches (see Kernel links), `threads.adopt`, for a person at B,
and `threads.clone` and `threads.cloneCancel`, which need full access.

**The steps** (`packages/orchestration/src/host/thread-moves.ts` on A,
`thread-arrivals.ts` on B, `extensions/threads/src/handoff.ts` for both):

1. **Options.** `threads.handoffOptions { threadId }` answers from A alone:
   each link, its level, and whether it and the thread can move at all.
   With `machine`, it asks that one machine for targets, so only then does B
   learn the repository's key, the folder inside it, the agent and the model.
   Each option carries `sends` and `stays` (below).
2. **Check and find the project there.** `threads.handoff` refuses, before
   anything is packed: the thread's own agent and its subagents (with the
   command to ask the user to run), a caller with an origin, a paired device
   that is an agent's or below full access, a thread that arrived over a limited link and was not adopted, a move already
   under way, a link that is missing, ended or below `auto-accept-edits`, a
   folder that is not a Git repository with a commit or has no remote, a
   thread with a run, a queued message or a pending request ("Stop it, then
   move it"), an agent B doesn't offer, and a repository B has no checkout of
   in a folder it knows. B finds checkouts by repository identity, a key made
   from the remote (ported `RepositoryIdentityResolver`), among
   `threads.linkFolders`, their subfolders and its projects; a fenced caller
   only inside `threads.linkFolders`. Several matches need `project`. With
   no checkout there, the option carries `missing { repository, url }` and
   the option's reason and the refusal say how to clone it (below).
3. **`departing`** is written with upstream's command id. From here no turn
   starts, and the thread refuses sends, renames, model and mode changes,
   rollbacks, deletes and settles.
4. **Pack** with the ported `HandoffGit.pack` into
   `<threads data>/handoff/outgoing/<handoffId>/` (mode 700, its files 600):
   a bundle of the commits its base remote lacks (`origin`, else the
   branch's remote; with neither, the commits no remote has, so a repository
   without any remote sends its whole history and `sends` says so) plus a
   snapshot commit of the working tree, the newest 2,000 user and
   assistant messages, at most 4 MiB, as a history file that names each
   message's attachments, and those attachments' bytes one after another as
   a third file, written in chunks off the event loop. A move never fails
   for its attachments: it carries the newest that fit beside the work
   within 50 MiB, at most 100, each one B would keep as a local upload,
   and an attachment left behind, or whose file is gone here, is named in
   its message's text instead. Its record,
   `state.json`, is written last; a restart with it never packs again, so
   the same snapshot is sent. At each start A removes the folders of moves
   that are no longer `departing`.
5. **Upload** each file in numbered chunks of 160 KiB, base64, up to 4 calls
   in flight per link across all moves. `uploadBegin` answers which chunks
   are missing, so a cut or a restart on either side sends only those. Each
   call is retried up to 3 times (1, 4 and 16 seconds) when nothing was sent
   or its answer was lost; then the move fails. A call not sent because the
   link already has 8 calls open waits and tries again for as long as the
   upload made progress in the last 5 minutes.
6. **`confirmingImport`** is written before the import is sent, and from then
   on the thread is released only by B's word or a forced cancel.
7. **Import.** B takes the import's lock, keyed by a thread id derived from
   the link's key, the source thread and the handoff id, so a repeat finds the
   same thread and answers it (`created: false`) before checking anything
   else. A new import is checked against the link's caps (8 running, 32
   kept), the target, the agent (missing refuses; a missing model falls back
   to the agent's first, reported as `modelReplaced`), the attachments:
   at most 100, each passing the checks a local upload passes (1 byte up to
   its type's cap, the type decided by its MIME type, not by A) through
   `attachment-record.ts`, and together the bytes uploaded, or the import is
   refused. They are streamed from the upload into B's attachment store
   (mode 600) under new ids of the arriving thread whose ending is the
   stored file's extension, so deleting the thread finds them, and removed
   again when the import does not land, whether it failed or was
   interrupted. Then it is applied with
   `HandoffGit.apply` into a new worktree in `threads`' worktrees folder, and
   written with the ported `ThreadImportService`: upstream's run-less
   imported history, then one continuation run whose prompt says the
   conversation is the other machine's account, not a decision made on B.
   The run and that paragraph are always there; when A sends no prompt, B
   asks the agent to continue where it left off. The imported messages keep
   their attachments, and each names in its text where B keeps them, since
   the history reaches an agent as text only, so the agent opens a file when
   it needs it. The continuation carries only the last user message's
   attachments, and only when A says (`resumesLastMessage`) that the run
   that message started was interrupted or failed when the thread moved;
   upstream's resumed turn carries none (`RestartContinuation.ts`,
   `ProviderContinuationService.ts`). Upstream imports history with no
   attachments, and the three ported files that carry them have recorded
   patches. Deleting the thread removes them as it does any thread's.
   The thread is stamped with A's `linkOrigin` at the caller's capped level,
   and its mode is the lower of A's and that level. Its uploads are deleted
   once it exists.
8. **`departed`** points at B's thread. `threads.wait` on A returns with the
   pointer and says to wait there through `machines.call`. A keeps the
   worktree and its `un/…` branch until the departed thread is deleted with
   `discardChanges`.

**Cloning a repository B lacks.** The move itself never clones, as in
T3 Code, where cloning is its own tool on the receiving server, one that
needs full access (`apps/server/src/mcp/toolkits/project/handlers.ts`). `threads.clone { url, folder?, timeoutSeconds? }`
runs on B: over a full-access link through `machines.call`, or by a person
or an agent at full access there; a link below full access is refused by
its level. It uses B's own Git access, its SSH keys and agent and its
credential helper; only the URL travels. It accepts `https://`, `http://`,
`ssh://` and `user@host:path`, never a local path, `file:`, a transport
helper such as `ext::` or anything starting with `-`, and credentials in the
URL reach Git and nothing else: answers and errors carry the URL without
them, and nothing logs it. The checkout goes in `folder` (`~` is the kernel user's home)
or `<threads.cloneFolder>/<name>`, where the setting is empty by default,
meaning the home folder, and `<name>` is the URL's last path segment without
`.git`, as T3 Code's `getCloneDirectoryName` and `addProjectBaseDirectory`
(`packages/client-runtime/src/operations/projects.ts`). Git runs as T3 Code's
`runClone` (`apps/server/src/sourceControl/SourceControlRepositoryService.ts`):
`git clone --progress -- <url> <name>` in the parent folder, with
`GIT_TERMINAL_PROMPT=0`, stdin closed and no deadline, its progress parsed by
the ported `gitCloneProgress.ts`. It clones into a hidden sibling,
`.<name>.un-clone-<hex>`, and renames it into place, so a failed or cancelled
clone, or one the extension's unloading stops, leaves nothing at the
destination, and a clone removes such folders a dead kernel left for the same
destination; a temporary folder it can't remove is named in the error. Once
renamed, the clone is done: a cancel then answers that none ran, and a
checkout it couldn't record as a project is done with an `error` saying so,
recorded by the next call. One clone runs per destination, keyed by the
destination's real path even while part of it doesn't exist yet: the same URL
joins it, another is refused. A folder that already holds a checkout of that repository (the same
identity, or the same remote URL) is done at once, so a call whose answer was
lost is simply made again; any other non-empty folder or a file is refused.
A finished checkout becomes a project, as a thread's folder does
(`ThreadWorkspaces.ensureProject`), so `threads.importTargets` finds it. It
answers like `threads.handoff`: `{ clone: { path, url, repository?, state,
progress?, error? }, done, next }`, after `timeoutSeconds` with `done` false
while it goes on. A failure gives Git's last lines and, when Git could not
authenticate, says this machine needs Git access to that host.
`threads.cloneCancel { folder }` stops one. `missing.url` is the thread's
remote without credentials, with an SSH host alias (`git@github-personal:…`)
replaced by the host the repository's identity resolved it to with `ssh -G`,
and the user and port `ssh -G` gives for the alias when the URL names none
(`ssh://user@host:port/path` for a port other than 22).
Below full access, a person on B clones into a folder `threads.linkFolders`
lists, since a fenced import lands only there.

**What is sent and what stays.** `sends` names what B's owner will be able to
read: the conversation (how many messages, whether older ones stay, and how
many of the newest attachments and how large, fewer when the work leaves less
room),
the commits the bundle carries, counted against the same remote it leaves
out (`origin`, the branch's remote, or every remote) or the whole history
when there is no remote, staged and unstaged changes, untracked files Git
doesn't ignore, and tracked files an ignore rule matches. `stays`: untracked
files Git ignores (`.env`, `node_modules`), checkpoints, and by name the
attachments a move leaves behind even with no work beside them.
`threads.handoff` returns the same `sends`, for a caller that skipped the
options.

**States.** Upstream's: `departing` (with `confirmingImport` once the import
may have been sent), `departed` and `failed`; `pending` stays unused until
agents can propose a move. Before `confirmingImport` every failure is
definite: the move fails, its uploads are cancelled on B, and the thread is
released, and an internal error says so. After it, an import B refused or
failed is settled by asking B with `importCancel`: the thread departs when B
names it, is released when B says it is cancelled, and stays `departing`
otherwise. An import whose answer was lost, or an internal error, is retried
at once and then every 30 seconds and at each start of A's kernel, and only
B's answer settles it. Each move settles on its own fiber, so one
stuck machine holds up no other move. `threads.read`, `threads.list`, the
shell and the sidebar row carry the move (`state`, `machine`, B's `threadId`
or the `error`); B's row carries `arrived { from, fenced }`.

**Cancel and force.** `threads.handoffCancel` stops the move's fiber and waits
for it before it reads the state. One cancel of a thread runs at a time; a
second waits, and when the first changed the move it answers with that, and
every answer is read from the state the cancel left. A move never sent is released at once. One
whose import may have landed asks B with `importCancel`, under the import's
lock: B names the thread that arrived (the move becomes `departed`) or says
it is cancelled (the thread is released). While B still holds an upload of
that move, it first writes a tombstone that refuses that import for 30 days;
without one the import could never land, so B writes nothing.
When B can't be asked, the cancel says it cannot know and stays read-only;
`force` releases it anyway as `failed` with "Cancelled without word from
bot-box; it may hold a copy." A failed move is dismissed; a departed one is
refused. Cancelling a move in flight needs full access.

**What a fenced arrival may not carry.** Over a link below full access, the
arrival lands fenced and capped at `auto-accept-edits`, only in a repository
under `threads.linkFolders`, and:

- it lands on a new `un/<hex>` branch unless A's is a `un/<hex>` name B doesn't
  have, so it never moves a branch B has; an unfenced import fast-forwards
  only, as upstream;
- it never fetches: missing base commits refuse it, where upstream fetches
  from B's remotes with B's credentials;
- it changes no file an agent on B declares as its configuration
  (`configPaths` in the `threads/provider` descriptor; `agent-claude`
  declares `.claude/` and `.mcp.json`, `agent-codex` `.codex/`) and no
  relative `core.hooksPath`, checked on the tree and on the files as checked out; a refused import
  releases the thread on A with B's line. An agent's extension that declares
  no `configPaths` has nothing protected here, so every agent extension
  must declare the files that configure it;
- it runs with `fetch.fsckObjects`, external filters off, no hooks, no LFS
  smudge and no new submodule URLs, refuses paths that collide on B's file
  system, and checks out at most 4 GiB and 200,000 files and folders;
- its agent folder must resolve inside the new worktree. A symlink inside
  the arrived tree may still point outside it: Git never writes through
  one, and the agent's own file tools must resolve it before they write.

**Adopt.** A thread that arrived over a limited link keeps its link's fence and
can't move on. `threads.adopt`, which only a person at B may run, makes it a
normal thread of B; then it may move on from B like any other.

**Linked machines run the same version of Unblock for now.** Nobody runs a
released version yet, so there is no fallback for an older one: when B does
not read what A sends, the move fails saying so and asks to update both.

**Limits** (B unless noted): a bundle and the attachments of 50 MiB together
(A refuses a bundle past that when it packs, saying to push the branch first,
and leaves attachments behind rather than refuse), at most 100 attachments,
read from the upload as a stream, a history of
4 MiB; 6 uploads and 110 MiB waiting per link, 24 and 512 MiB in the kernel; 1 GiB of free space
left after an upload, and a checkout within the free space; uploads expire 10
minutes after their last chunk and a failed import keeps them until then, so
a retry of a lost answer can use them; every upload is the link's own and is
checked against its sha256 and, for a bundle, the bundle signature. Uploads
are kept in `<threads data>/handoff/uploads/` (mode 700, their files 600).

**Ported and hand-written.** Ported from T3 Code: `HandoffGit.ts` (with a
recorded patch for the fenced checks and our snapshot author),
`ThreadImportService.ts`, `RepositoryIdentityResolver.ts`, `gitCloneProgress.ts`,
contracts' `projectClone.ts`, shared `cloneUrl.ts` and `sourceControl.ts`, and
`packages/source-control-core`. Hand-written: `thread-moves.ts` in place of
upstream's `ThreadHandoff.ts`, which sits on its peer links, MCP toolkits and
signed-URL uploads; `thread-arrivals.ts` in place of `HandoffImport.ts`, whose
attachment store we don't have; `repository-clones.ts` in place of upstream's
clone in `SourceControlRepositoryService.ts` and `ProjectCloneTracker.ts`,
which sit on its provider registry and Git driver; and the commands in
`handoff.ts` and `clone.ts`. `repository-clones.test.ts` covers the clone. `thread-moves.test.ts` and `thread-arrivals.test.ts` cover each
side, `packages/orchestration/test/thread-moves.tear.ts` models moves against a
model of B, and `apps/cli/test/handoff.test.ts` moves threads between two real
kernels through a relay that cuts and holds connections.

**Next.** For cloning: choosing SSH or HTTPS and falling back from one to the
other, the ghq `host/owner/repo` layout, copying ignored files after a clone,
a progress stream, and lending a token to a machine without Git access, from
the project's account (step 5) or the SSH agent on an SSH route. Later, the user chooses
whether a linked machine gets their space: the extensions repository and
settings as one choice, secrets as a second, never written to a bundle.

### Cloud computers

Some users would rather rent a computer than own a second one, and want
short-lived ones for single threads. Unblock orchestrates other companies'
machines and runs none.

```ts
// @unblock/sdk, contributed to `machines/computer`
export interface ComputerProvider {
  readonly capabilities: {
    readonly fork: boolean;
    readonly snapshot: boolean;
    readonly publicUrl: boolean;
  };
  readonly create: (spec: ComputerSpec) => Effect.Effect<Computer, ComputerError>;
  readonly stop: (id: ComputerId) => Effect.Effect<void, ComputerError>;
  readonly resume: (id: ComputerId) => Effect.Effect<Computer, ComputerError>;
  readonly remove: (id: ComputerId) => Effect.Effect<void, ComputerError>;
  readonly exec: (id: ComputerId, command: string) => Effect.Effect<ExecResult, ComputerError>;
}
```

- **One computer per thread**, like Amp's orbs: the composer's machine picker
  offers "New computer", and the thread starts there with the project cloned
  and the agent ready. A running thread can also be handed to one.
- **From nothing to a machine**: create it, run the kernel's installer through
  `exec`, start the kernel, read a pairing code through `exec`, link it. No
  code is typed by anyone.
- **Fast second starts.** After a project's first setup (clone, dependencies)
  the computer is saved as a snapshot where the provider can, and later
  computers for that project start from it.
- **Asleep when idle.** A computer made for one thread stops a few minutes
  after its run ends and nobody is connected, and resumes when a message is
  sent, with its files and services as they were. A resumed computer may have
  a new address, so its route is asked from the provider each time.
- **Watching it.** The terminal, files and changes panels talk to the kernel on
  that computer, the same as for any machine. A port the agent serves there
  can be opened as a link, through the provider or the route.
- **Getting the work back.** Push a branch, hand the thread back to a machine
  you own, or fetch its changes into a local checkout as a branch. Mirroring
  changes live into a checkout is not planned yet.
- **Joining the tailnet unattended** belongs here, not to the route: the
  computer runs `tailscale up --auth-key=…` through the provider's `exec`,
  with a short-lived key in the environment (`TS_AUTHKEY`) or a file, never
  on a command line, and `tailscale.expose` is set through `settings.set`
  over `exec`. The `tailscale` extension never runs `up` or `login`. A
  computer in userspace networking mode needs a later route that forwards
  a Tailscale port to the loopback listener (`tailscale.forward`).
- **`boat`** is the first provider: Linux VMs with create, stop, resume, fork
  and exec, billed by the second. **`railway`** follows for an always-on
  kernel; it runs a container, not a VM.
- **Installing a kernel** there is the same one command as anywhere; see
  below.

### Running, installing and updating the kernel

None of this is built. It follows T3 Code except where noted.

- **The kernel is a background service by default.** It starts at login,
  restarts after a crash, and keeps running when the app closes, because bots,
  automations and a thread someone else is watching need it. T3 Code's default
  is the opposite: the desktop app owns the server and stops it. The service
  is a launchd agent on macOS, a systemd user unit on Linux and a scheduled
  task on Windows, managed by `un service install`, `status`, `restart` and
  `uninstall`.
- **One kernel per home.** Its Unix socket is the lock: a start finds a socket
  that answers and exits saying so, and removes one left by a kernel that died.
  It also removes, before it is ready, up to 256 other kernels' sockets in
  its folder (files named as a kernel's socket is) older than ten seconds
  whose connection is refused, and nothing that answers, is not such a
  socket, or is new enough to belong to a kernel that is just starting.
  This, `un serve --detach`, `un stop`, `un status` and `un logs` are built
  (see MCP and the `un` command); the service and everything below are not.
- **It keeps the machine awake while a run is active,** and lets it sleep
  otherwise. Closing a laptop's lid still sleeps it.
- **After a crash, a restart or an update,** threads pick up where they were
  unless they were waiting on the user. A thread that fails to recover three
  times in a row waits for a message.
- **Install is one command and needs nothing on the machine.** It downloads a
  single self-contained program for that platform, checks it against a
  published checksum, and puts it under `~/.un/runtime/`. The app runs the
  same script over SSH, and a computer provider runs it through `exec`.
  Releases are files on GitHub, so there is no server of ours here either.
- **Updates happen when the user asks,** from the app or `un update`, never
  silently. The new version starts as a trial beside a snapshot of the
  database; it must finish its migrations and come up before it is committed,
  and a failed trial restores the snapshot and the old version. A small
  launcher that rarely changes does the swap.
- **The app and each kernel compare versions when they connect.** The app
  offers to update a kernel that is behind and says so when it is the one that
  is behind.
- **Two channels,** stable and nightly.
- **No telemetry.** Nothing is sent anywhere, crash reports included; a
  service such as Sentry receiving our errors would be telemetry too. It is
  out of scope for now. What went wrong stays in the logs on the machine.
- **Logs** are a file per kernel, rotated with one backup, at a level the
  user chooses and never with a secret (see MCP and the `un` command). A
  Diagnostics page that shows live logs, processes and memory is not built.

## Spaces and people

A space keeps one part of a user's work apart from another: its own accounts,
agent sign-ins, threads, bots, automations and, when wanted, extensions. Personal and Work are spaces. A space can also have
people in it, which neither T3 Code nor OpenCode offers: T3 Code has guest
links to a single thread and no identities, and OpenCode has one shared
password.

- **One kernel serves every space on its machine** and never mixes them. A
  space is a folder, `~/.un/spaces/<id>/`, with its database, its own
  extensions, its setting overrides, its secrets, its attachments and its
  bots' memory.
- **A space has one id on every machine that holds it.** Its extensions and
  overrides are one git repository, and so are the user's own extensions and
  settings. Bringing either to another machine is a clone, and later changes
  move between machines as commits over their link. Two machines that changed
  the same thing get an ordinary conflict to resolve. Threads and their data
  stay on the machine they ran on, and the app merges the lists.
- **A space lives on its owner's machines.** There is still no server of ours.
  A member's app connects to those machines over a route, like any device, and
  the space is reachable while one of its machines is on. An always-on
  computer is what keeps a shared space available.
- **A person is a name, a picture and a key.** Each of their devices is paired
  under them, the same ways any device is paired. Nothing is trusted because a
  device says who it is.
- **Identity people already have.** An invitation can name a GitHub username,
  and the invited device proves it by signing in to GitHub; the kernel checks
  the answer with GitHub and keeps nothing but the verified name. A Tailscale
  login works the same way on a shared tailnet. This gives a verified identity
  without accounts or a server of ours. A person with no verified identity is
  shown as unverified.
- **An invitation** is a link or QR code good for one use and a short time. It
  names the space, a machine to reach it on, and the role being offered.
  Accepting it pairs the person's device and adds them to the space.
- **Roles** set what a person may do, and they can only narrow:

  | Role   | Sees                | May do                                                                         |
  | ------ | ------------------- | ------------------------------------------------------------------------------ |
  | Owner  | Everything          | Everything, including inviting, removing and changing roles                    |
  | Member | The space's threads | Start threads, write, answer approvals, up to an access mode the owner sets    |
  | Guest  | One thread          | Read it and suggest messages, which wait for a member to send them, as T3 Code |

- **Everything says who did it.** A command's `Caller` carries the person, so
  a message, an approval and a merge each record their author. The transcript
  shows it, the agent is told ("Message from Ana"), and what a guest writes
  reaches the agent as untrusted text. T3 Code's sessions have no person in
  them; this is ours to add, and it is added to `Caller` from the first
  version so nothing has to be migrated.
- **Presence.** A thread shows who is looking at it and who is typing, as a
  stream beside the thread stream. T3 Code only counts viewers.
- **Mentions and notifications.** Writing `@name` in a thread notifies that
  person, and so does a thread that needs their answer. Notifications reach
  the app and the phone (see Phone for push). Someone who was offline gets theirs when a device
  of theirs next connects, because they are kept in the space.
- **An audit view.** A page over the authorship already recorded: who ran,
  approved, merged, invited, changed a role or linked a machine, and when,
  filtered by person or thread. It adds no new data, only a way to read it.
- **Two people in one thread** follow the composer's rules: messages queue in
  the order they arrive, and each keeps its author.
- **Spaces are walls.** A member of one space sees nothing of another, on the
  same machine or not. Scopes are granted per space.
- **Whose subscription and whose GitHub.** A run uses the agents and accounts
  of the machine it runs on. On the owner's machine that is the owner's
  subscription and the space's accounts, and the invitation says so. The
  owner limits a member by the access mode set when inviting; there is no
  extra approval of a member's first run.
- **The member list is a document the owner signs,** not a side effect of who
  paired with which machine. Every machine holding the space checks a person
  against that list. In the first version only the owner's machines hold a
  space. Because membership is already separate from pairing, letting a
  member add their own machine later, so their threads use their own
  subscription, is a small step and not a redesign. A commit made for a
  member credits them as co-author.
- **Removing someone** revokes their devices' keys for that space at once and
  ends their open streams.

## The app

One Rune client with two builds, and a separate phone app.

- **Desktop**: macOS and Linux, then Windows.
- **Web**: the same client compiled for the browser, served by the kernel
  itself, so there is nothing to host. It needs WebGPU.

The client takes opencode-rune's structure (`ARCHITECTURE.md` there) and not
its features.

**Three lanes.** A feature takes the first that fits:

1. **A view** in an extension: the default, hot reloaded and replaceable. See
   Views.
2. **A feature crate**, when a view is measurably too slow or the feature needs
   the operating system: a GPU surface, an OS engine, heavy local indexing. It
   still offers commands, settings and slots.
3. **A shared crate**, when the code is reusable by other crates.

opencode-rune has 17 built-in plugins and 29 feature crates (`plugins/`,
`features/`), among them find, mentions, the panel strip, the palette,
settings, notifications, window restore and the narrow layout. We do not start
from that list. Each of those is a view here until it proves too slow, because
an extension can replace a view and cannot replace a feature crate.

**The client kernel** holds the registries every feature registers into: state
slots, overlays and key bands, commands, and per-frame systems, checked once
at startup. It lives in the app and owns nothing the kernel owns.

**Where each piece comes from.** Copied pieces sit in our repository at a
recorded commit with their license and origin, and are carried forward with
`vp run port` and recorded patches, like the T3 Code packages. Their tie to
`opencode-kit` is cut on the way in.

| Piece               | Source                                                                            |
| ------------------- | --------------------------------------------------------------------------------- |
| Timeline            | Ours, after T3 Code's web client; see below                                       |
| Composer editor     | Decided with the timeline; see Open decisions                                     |
| Design system       | opencode-rune `crates/opencode-ui`                                                |
| Code and diff views | opencode-rune `crates/opencode-code-view`                                         |
| Terminal            | opencode-rune `crates/terminal`; see Terminal                                     |
| Browser pane, later | opencode-rune `crates/browser-pane`; see Browser                                  |
| Client kernel       | opencode-rune `crates/opencode-kernel`                                            |
| Contract generator  | opencode-rune `crates/opencode-plugin-spec`                                       |
| View runtime        | opencode-rune `crates/opencode-plugin-runtime`, on `rune-psychoscript`            |
| UI automation       | opencode-rune `crates/rune-drive`: the element tree and screenshots, for an agent |
| Toolkit             | Rune, imported                                                                    |

**The timeline** is our own crate. What it does comes from T3 Code's web
client (`apps/web/src/components/chat/MessagesTimeline.tsx` and the files
beside it), and it is drawn on Rune. Our thread data is already T3 Code's
shape, so no adapter sits between two models. opencode-rune's
`crates/session-view` is at most a reference for virtualizing a long list on
Rune. Its spike comes first; see Open decisions.

**Guardrails**, as scripts that run in `vp run check`, after opencode-rune's
`scripts/guardrails.sh`:

- **Dependencies flow only downward:** the app on feature crates, feature
  crates on shared crates, and no feature crate on another.
- **Size limits:** a cap on a file's lines and on a folder's breadth.
- **Phased behavior is an explicit state machine:** a state, an event, and a
  step that returns effects.

### Phone

A separate app in React Native with Expo, the toolkit T3 Code's phone app
uses. Rune does build for Android and, partly, for iOS, but no app is known to
ship on either, and its iOS text editing is unfinished. The phone app is not
in the first version; it is the next thing built after the desktop and web
builds.

- **It is a client like any other:** the same protocol, the same encrypted
  channel, the same streams.
- **How it is put together.** The screens and state are TypeScript and use
  `packages/contracts` and `packages/client`, the same Schemas and protocol
  client the `un` command uses. Only the encrypted channel is native: the
  Rust that the desktop app uses, wrapped as a module, because React Native
  has no TLS it could run inside a WebSocket.
- **Its screens are its own,** not views. It does not run extensions' views;
  a theme still applies to it, and a language pack too.
- **The first release** is what a person away from their desk needs:
  - pair with a machine by scanning its QR code;
  - the thread list across machines, with what needs the user on top;
  - a thread: read it as it streams, write, attach a photo, queue or steer,
    stop a run, answer approvals and questions;
  - start a thread, choosing project, machine and model;
  - notifications while the app is open.
- **After that, in this order,** each already a command and a stream, so each
  is a screen and no kernel work: pull requests and issues; changes and
  files; settling and snoozing; usage; automations; settings;
  terminal; the browser and device previews. That is T3 Code's phone app.
- **Push is added later.** Apple and Google only deliver a push from a server
  holding the app's credentials, which a user's kernel cannot hold; T3 Code
  runs a relay for it. Until we do, the phone notifies while it is open, and
  has no live activity on the lock screen. Nothing has to change to add it: a
  notification is already an event on the bus, and a relay is one more
  extension that forwards it.

### Browser

Three ways to a page, each for a different need, and none of them ours to
invent.

- **The user's real browser**, for anything that needs their logins. browse
  gives every thread's agent tools for it and hands a tab back when a person
  is needed. The `browser` extension adds it to each thread. Until a setting
  of ours turns it on, no agent reaches it: the credential `threads` issues
  carries no `preview` capability, so upstream's Claude adapter never starts
  Claude Code with Claude in Chrome (`CLAUDE_CODE_ENABLE_CFC`), and
  `apps/cli/test/claude-chrome.test.ts` fails if it does.
- **The integrated browser** is a Chromium that the kernel runs on the machine
  and streams to the app, the way T3 Code does for its web and mobile clients:
  the app paints the frames and sends clicks and keys back. One implementation
  serves desktop and web. It opens a dev server on that machine as
  `localhost` with no proxy, also when the machine is remote or rented. Agents
  drive the same tabs through Playwright, with or without an app open, so the
  user can watch an agent browse and take control. The engine is Playwright's
  own download, about 120 MB on the machine, on first use.
- **A native pane on desktop**, later. opencode-rune's Chromium pane draws
  pages on this computer's GPU, which is smoother than a stream. It is an
  upgrade for local pages, not a requirement, and it means building and
  hosting the engine ourselves.

### Terminal

Both ends are ported from OpenCode as a pair, so they already fit: the app's
terminal (opencode-rune's `crates/terminal`) and the program that owns the
shells (OpenCode's `opencode-pty`, a small Rust daemon). The rules around them
are T3 Code's.

- **Shells live in the daemon,** OpenCode's published `@opencode/pty` binary,
  which the `terminal` extension starts on the first terminal, never on the
  path to ready, and owns over one connection. Its runtime folder is under
  the extension's data folder, with a fresh name each start, and its socket
  folder is `un-<uid>` in the runtime folder, else the temporary folder, else
  `/tmp` where the daemon's longer socket path does not fit (on macOS the
  temporary folder is too long, so the daemon's socket is in `/tmp` while the
  kernel's is beside it), so it never meets OpenCode's
  daemons; one it did not start is never adopted. The extension checks the
  socket's path fits before it starts the daemon (it names
  `XDG_RUNTIME_DIR` when it does not), waits on the daemon's registration
  file, keeps the daemon's own error output in the kernel's debug log, and
  removes the runtime folder of a start that failed. Closing the app only
  detaches from a shell. Unloading the extension or stopping the kernel stops
  the daemon by the protocol's `shutdown`, and its shells with it; a crashed
  kernel's daemon stops when it loses its owner. Handing the daemon to the
  next kernel, so shells survive a restart or an update, is not built: the
  daemon offers a handoff ticket, and there is no kernel restart to use it.
- **A terminal belongs to a thread** and starts in the thread's worktree, or
  its project's folder when it has none, which `threads` offers on
  `threads/workspaces`. The shell is the `terminal.shell` setting, else
  `$SHELL`, else `/bin/sh`. Its environment is the kernel's without
  Unblock's variables (but `UNBLOCK_HOME`), the multiplexer and port
  variables T3 Code leaves out and `VITE_*`, with `OPENCODE_PTY_SOCKET_DIR`
  as the kernel had it or unset (the daemon's own value never reaches it, so
  an OpenCode started there keeps its sockets apart), plus the daemon's
  `TERM` and T3 Code's `TERM_PROGRAM` and fish settings. Only a shell its
  thread's agent opened gets the thread's credential, so `un` there acts as
  that agent; the credential is refused once that shell has exited. A
  thread's end closes its terminals: the offer's `removed` gives, of the
  threads the terminal holds shells for, those already gone, then each thread
  deleted from then on (its worktree goes with it), from the committed
  `thread.deleted` events after the latest sequence, and `terminal`
  terminates those shells and drops their credentials, also when `threads`
  comes back after a reload.
- **Attaching** gets a redraw of the screen, made by the same emulator on the
  daemon's side, then live output from a byte offset: the `terminal.output`
  stream, whose sequence is the offset and whose bytes are base64. A
  subscriber that resumes inside the daemon's 2 MiB replay buffer gets only
  the gap; one further behind, as the daemon reports when it attaches, gets
  a fresh redraw. The daemon drops a watcher
  that stays too slow, which ends the stream, and resuming catches up.
- **Several people or devices can watch one terminal.** One of them controls
  it: types and sets the size. The others observe, and anyone allowed can take
  over with `terminal.control`, naming the watcher by the attachment its
  snapshot gave. The kernel makes every attachment id and binds it to the
  caller that subscribed, with whether it may type: only that caller may
  resume as it, take control with it, write or resize as it. A write without
  one takes control for that write and hands it back.
- **Watching and typing are separate permissions.** Watching and reading are
  `read`; opening, typing, resizing, taking control, running and closing are
  the same right as running code on the machine, the `auto` level at which an
  agent's shell commands run without approval. A thread's agent reaches only
  its own thread's terminals, and no command accepts links yet.
- **Project scripts run in a visible terminal**: the setup script of a new
  worktree, and scripts that run when a thread settles. The kernel knows a
  script finished by a marker it prints with the exit code. Not built; the
  marker exists for `terminal.run`.
- **Agents can use what the user sees.** Two commands, so two tools:
  `terminal.read` gives the last rows of a thread's terminal, and
  `terminal.run` types a command into one, the last that runs or a new one,
  between two invisible OSC marks its shell prints, the second with the exit
  status, and returns the status and the last 16 KiB of output, or what came
  by its timeout while the command keeps running. A thread's agent that names
  no terminal gets the last one it opened itself, or a new one, never a
  person's, which it reaches only by naming it. A run holds control of the
  terminal while it waits; a person who takes control ends it with
  `controlTaken`. It refuses a terminal whose foreground program is not the
  shell, and waits for one it opened to show its prompt first. The daemon
  knows a terminal's foreground program only on Linux, where it reads
  `/proc`; elsewhere `terminal.run` cannot refuse a busy terminal and a new
  one is ready once its shell printed. The command's
  own text could read the marks' nonce from the shell's history and forge its
  exit status; only the caller's own command can, so the marks stay. Neither
  reference gives agents both.
- **An agent's own shell calls are not terminals.** Their output is a separate,
  bounded stream that the transcript shows, as in T3 Code.
- **Find, links, the paste check and shell marks** are in the app and need
  nothing from the kernel.

### Languages

English is built in and is the default.

- **Every string has an id.** An extension ships its English strings as data
  and its views ask for a string by id, never by writing text in place.
- **A language is an extension.** It contributes translations to the
  `language` point, for the built-in extensions or for any other. The main
  languages are offered as built-in extensions the user installs; the list
  T3 Code ships is the starting point (German, Spanish, French, Japanese,
  Korean, Polish, Brazilian Portuguese, Russian, Swedish, Chinese).
- **An extension can bring its own translations,** and anyone can add a
  language nobody shipped.
- **A published extension must cover every main language.** A private one
  need not.

### Panels beside a thread

Each is a view in the right panel, contributed by the extension that owns its
data, and each talks to the kernel on the thread's machine. They follow
T3 Code unless noted.

**Files**

- Browse the thread's working folder as a tree, with ignored files marked, and
  open a file in the code view.
- Reading stops at 1 MiB and refuses binary files. Images, PDFs and Markdown
  get a preview.
- Saving an edit needs the right to write files on that machine. A file
  outside the working folder opens read-only.

**Changes**

- Four views of the same work: what the last turn changed (from checkpoints),
  what is uncommitted, the whole branch against its base, and single commits.
- A comment on a line becomes a chip in the composer and reaches the agent
  with the next message. Comments are not stored anywhere else.
- A diff too large to send is cut off with a note, never dropped silently.

**Pull request**

- The thread's pull request: its state, checks with a button to hand a failing
  one to the agent, review threads with replies, and the merge button.
- A thread is tied to a pull request when it opens one, or by its branch.
- Everything here is a code host command, so the agent has the same reach.

**Linked items**

- Issues and other pull requests tied to the thread, from the trackers.

**Subagents and side chats**

- A subagent is a thread another thread started. The panel lists them with
  their state and opens one beside its parent.
- A side chat asks the thread's model a question in a tab of its own, with the
  thread's context but without adding to it.
- What exists so far: a delegated task is a subagent thread, hidden from the
  sidebar's rows as upstream hides it, whose approvals and user-only questions
  show on its parents' rows (`needsYou`); `threads.read` of a parent lists its
  tasks and their state (`tasks`, `taskCount`), and of a task its
  `parentThreadId`. Side chats are not built.

**Device**

- An iOS simulator or Android emulator running on that machine, streamed to
  the panel: the user can tap and type in it.
- The agent gets tools for the same device: list, open, screenshot, tap, type.
- T3 Code builds this on open-source pieces we reuse (`expo-device-hub`,
  `serve-sim`, `agent-device`). iOS simulators need a Mac.

**Computer**

- A machine's desktop, watched live, with a button to take control. It is the
  integrated browser's viewer with a different source of frames. See A
  computer of its own.

**Attachments**

- A file added to a message is uploaded to the machine first, up to 10 MiB
  per image and 50 MiB per file, and kept with the thread. Sending drops the
  upload, so it no longer counts against the sender's 100 uploads and 512 MiB
  waiting. An upload nobody sent is removed after a day, and one an earlier
  run of the kernel left the first time uploads are used after a start.

### Search and the palette

- **Threads** are found by title, branch, pull request and project, and by the
  text of finished messages through a full-text index in each machine's
  database. The app asks every connected machine and merges the answers. The
  same search is a command, so agents have it: `threads.search` runs upstream's
  `ThreadSearch`, which ranks titles, branches and projects from a few fields
  of each thread without decoding it and reads message hits from the index,
  at most 50 a query, each saying what matched with an excerpt. Pull requests
  join once code hosts exist. `threads.find` finds text inside one thread
  through the ported `ThreadFind` and gives each hit's timeline position and a
  `threads.history` cursor whose page ends with it.
- **Files in a project** are found through an index of its paths that skips
  ignored files and follows changes on disk, and file contents through a
  bounded search.
- **The palette** lists commands marked for it, plus threads, projects, files,
  settings and themes. T3 Code writes that list by hand; ours comes from the
  command registry, so an extension's commands appear in it with no extra
  work.

## Features built on this

Each is an extension. The designs are in the Paper file.

### Inbox

The inbox collects work from other services. Agent questions stay on their
threads. The `inbox` extension owns the commands, the `inbox.all` stream
and the `inbox/source` point (`@unblock/extension-inbox/source`). It knows
no code host by name.

- **What it reads.** After `Extensions.started`, the inbox gets this
  machine's active projects through `projects.list` as a read-only
  automation. It gives each source the project ids and folders. A folder
  without a code host remote contributes nothing. The `source-control`
  source groups checkouts by repository and chooses each repository's
  account by repository, then host, then the active login. It records all
  projects that share the repository under that account. A source, account,
  kind, repository and number together identify an item.
- **What a search costs.** On GitHub, a batch of up to 100 repositories on
  one account takes five searches. Two find open pull requests asking for
  the account's review or written by it, and three find open issues assigned
  to it, mentioning it or written by it. `listChangeRequestsAcross` uses
  `rowsOnly` to omit coverage and mergeability lookups.
  `listIssuesAcross` is optional on the ported `IssueTrackerApi`. A
  provider without a shared search reads repositories separately. An item
  appears once, with its strongest reason in this order — review requested,
  assigned, mentioned, authored.
- **Unreadable repositories.** When the first pull request search fails,
  the source probes each half of the batch with that one search, splitting
  only failed groups. It reads the accessible repositories together and
  reports each isolated repository and the host's reason in the account's
  `unread` list. One bad repository in 100 takes at most 20 requests
  including the failed search, 14 probes and five searches. A later read
  skips known refusals until their hourly recheck or a change in the set
  of repositories for the account. Authentication and rate-limit failures
  stop the account's read. A failure in a remaining search keeps the batch
  for a later read.
- **Budget.** Every search and probe counts against the same 20 reads per
  minute per account as threads' pull requests and watches. Work that
  would exceed the budget waits for another read. A person can refresh
  past that budget and still spends it. Nobody bypasses a rate-limit pause.
  When a person joins a background read they get its budget-limited result.
- **When it reads.** The first background read waits a minute after start
  and for the interval since the stored last read. A future timestamp counts
  as now. Reads run every two minutes while someone follows `inbox.all`,
  otherwise every `inbox.pollInterval` seconds (default 300, 0 disables
  background reads). A follower reads immediately if the last read is two
  minutes old. `inbox.refresh` skips a new read within ten seconds of the
  last start. Callers join a read already in progress. The extension owns
  the read so it finishes even if a caller leaves.
- **Partial results.** Sources run concurrently and have a minute each.
  `inbox.list` and `inbox.refresh` report each account's last success,
  errors and unread repositories. Failed or timed-out reads leave the
  affected items and their marks intact. If a project cannot be placed,
  accounts and repositories missing from the result keep their items too.
  Each search returns the newest 100 changes. When searches are cut short,
  an absent item can be closed out only if its change is strictly newer
  than the most recent cutoff among the searches covering its repository.
  A complete read closes out absent items, including those whose projects
  or accounts no longer participate.
- **What the space keeps.** A newer upstream `updatedAt` clears seen and
  done marks. Even your own comment or review can bring an item back
  because the list carries no author of the last change. A snooze ends
  unseen when its timer fires. Reopening clears done and snoozed. Closing
  out an item removes it unless it is done or snoozed, in which case it
  gets a `goneAt` time. An expired snooze on a gone item removes it.
  Before writing changes, the store picks at most 500 items. It evicts
  gone items first, oldest departure first, then unmarked items, then
  seen items, then done or snoozed items, oldest update first in each
  group. Identical reads emit no item changes.
- **Commands and stream.** `inbox.list` filters by kind, reason, state,
  repository and project, includes done and snoozed items only on request
  and returns the newest changes first (50 by default, up to 100, with a
  cursor). `inbox.markSeen`, `inbox.snooze` (within one year),
  `inbox.markDone` and `inbox.reopen` take up to 100 ids and return the
  changed items and missing ids. `inbox.all` sends all stored items,
  including done and snoozed, then individual changes. Only command
  results include the display `ref` such as `unblock#21` and, when a
  local active thread is linked to the item, its `threadId`. The
  `threads/workspaces` offer looks up the whole result in one read by
  kind and page URL. The most recently updated thread wins. A project
  filter restricts the lookup too, including for a thread's agent.
  Relisting picks up link changes without refreshing the code host.
- **Starting a thread.** `inbox.startThread` creates a new thread in the
  item's project or another active checkout the source reported for the
  same repository and account. It calls `threads.create` at the caller's
  level with the chosen agent, model and access mode, then links the stored
  URL through `threads.linkPullRequest` or `threads.linkIssue`. If linking
  fails, the caller gets the new `threadId` and `linkError` so it can retry
  just the link. The item keeps its marks. No message is sent.
- **Who may.** Listing and refreshing take read access. Marks and starting
  a thread require `auto-accept-edits` or higher. Marks touch only this
  space. Agents acting for a person without a thread credential can list,
  refresh, mark and start threads at their level. Their refreshes stay
  within budget like automations'.
  A full-access link acts as a person. Other links are refused. A thread's
  agent may only list items in its project's repositories, including a
  repository shared by several projects. It gets no account reports and
  cannot follow the stream, refresh, mark or start a thread from an item.
  Titles come from strangers.
  Refreshes and marks never wake a thread, send it a message or start one.

Not built: events on a bus for automations (`github.pull_request.opened`,
each claimed once), alerts, trackers that are not code hosts (Linear, Jira,
Sentry) and the view. Accounts come from `source-control`'s settings
until the `connections` extension exists,
chosen per space and per project as described under Accounts.

### Automations

Something that starts a thread, or runs a command, by itself. The model merges T3 Code's
scheduled tasks, OpenCode's automations and Monocode's, which each have part
of it. The `automations` extension builds it (`extensions/automations`).

```ts
Automation {
  id, name, enabled,
  triggers: Trigger[],   // each with an id and its kind's own fields
  prompt, projectId,
  machine,               // this machine; another one or "a new computer" is refused
  modelSelection, accessMode,  // modelSelection and prompt only for a thread action
  action,                // { kind: "thread" } (when absent) | { kind: "command", command, input, dataField? }
  workspace,             // worktree | folder
  threadMode,            // new | continue | fresh-context (refused)
  threadId,              // the thread continue sends to
  missedGraceMinutes,    // 10 by default, as upstream
  createdBy, updatedBy,  // { who: person | agent | bot | …, thread }
  nextRuns, nextRunAt, lastRun,
}

Trigger =
  | { kind: "schedule", everyMinutes }
  | { kind: "schedule", timeOfDay, weekdays, timezone }
  | { kind: "schedule", cron, timezone }
  | { kind: "schedule", once }               // an ISO time with an offset
  | { kind: "thread-finished", projectId }
  | { kind: "manual" }                       // automations.run: the app, `un run`, an agent
  | { kind: "<extension>.<name>", … }        // a kind a space extension adds

AutomationRun {
  id, automationId, triggerId, triggerKind,
  createdAt, scheduledFor, startedAt, finishedAt,
  status,                // pending | running | succeeded | failed | waiting | missed | skipped
  threadId, error, eventKey,
  depth,                 // 0 | 1, see Loops
  data,                  // what the trigger reported, cut at 16 KB
  command, result,       // a command action's command and what it returned, cut at 16 KB
}
```

- **Commands.** `automations.list`, `get`, `create`, `update`,
  `setEnabled`, `remove`, `run` (run now), `runs` (history, latest first)
  and `triggers` (the kinds), and the `automations.all` stream: every
  automation with its next and last run, a snapshot and then each change,
  for a view or a phone. All but `setEnabled` (which `update` covers) and
  `triggers` (whose kinds `create`'s trigger field names) are exposed to
  agents, found through the tool search. `remove` is too, as upstream's
  `delete_scheduled_task` is, at the `auto` level.
- **Triggers** contribute to `automations/trigger`, which the extension
  defines and offers as `@unblock/extension-automations/trigger`. A kind
  `check`s a trigger as it is saved; a timed kind says when it is next due
  (`nextAfter`); a kind that fires on events `follow`s its armed triggers
  and fires them. The built-in three are contributions like any other. A
  kind another extension adds is named `<its id>.<name>`; one that is not
  is ignored. `schedule` uses upstream's `Schedule.ts` (ported to
  `packages/orchestration/src/scheduledTasks/`) for intervals, times of day
  and once, and its own five-field cron in a time zone; both run a wall
  time the clocks repeat once and one they skip once. `thread-finished`
  subscribes to `threads.shell` only while an automation has one armed, and
  fires when a run of a thread in its project ends, including one that
  ended while the stream reconnected (each snapshot after the first is
  compared with what was known). When the stream is lost it waits for
  `threads.shell` to be registered again, watching the stream point, and
  retries on a backoff only while it still is. A schedule that can never
  run (a `once` in the past, a cron with no next time, a time zone that
  does not exist) is refused when it is saved. `event` and `webhook` are
  not built: they need the code hosts' bus events and a public route.
- **A run starts the same way a person's message does:** `projects.get`,
  `threads.create` (unless `continue` has a thread that still exists) and
  `threads.send`, then `threads.wait` until that run ends; completed is
  succeeded, anything else failed, and a run whose thread waits for a
  person's approval or answer ends `waiting`. In `continue` mode a message
  sent while the thread works queues, and `threads.send` answers with the
  queued message's own run, which is the one waited on. The message id is
  `automation.<run id>`. The calls go through the SDK's `Calls`, each
  logged with the extension's and the automation's id,
  as `{ who: "automation" }` at the automation's access mode, or
  `auto-accept-edits` when it is below that, the least that starts a
  thread. Below `auto` the thread's repository hooks stay off, as for any
  agent (`approvesShell`). Nothing about a run is special to
  orchestration. Same thread with fresh context is refused: `threads` has
  no way to start a new provider session in a thread yet.
- **A command action** runs one command with a fixed input instead, through
  `Calls` as `{ who: "automation" }` at the automation's access mode, never
  raised (`extensions/automations/src/command.ts`), and ends succeeded with
  what it returned or failed with the refusal or failure. It is deny by
  default, as links are: an action may name only a command that declares
  `acceptsAutomations` (`git.fetch`, `git.refresh`, `source-control.refresh`,
  `projects.list` so far), one whose unattended, repeated run is the point
  and is safe, never one that starts threads, pairs, links, calls another
  machine, types into a terminal, merges or deletes. Creating or changing
  one, and each run, checks that the command exists (a stream's id is told
  it is a stream), is not `admin`, accepts automations, needs no more than
  that mode (`levelNeeded` in `packages/contracts/src/command.ts`) and, when
  an agent creates or changes the automation, or made or last changed it, is
  exposed to agents, so an agent's automation runs only what that agent could
  call itself. Its `input` is at most 16 KB of JSON, since every reader of the
  automation gets it. The trigger's data reaches the command only in the
  input field `dataField` names, which the input must not already have and
  which cannot be a name `Object.prototype` holds. The thread action is how an
  automation starts a thread. This is how an automation starts a
  workflow (`workflows.start`, which declares `acceptsAutomations`).
- **One run at a time** per automation. A trigger that fires while a run is
  active or waits for a slot is recorded as skipped, not stacked, and never
  shows as the last run, except a `thread-finished` firing for the turn the
  active run sent (its `data.runId`), which waits for that run to end, since
  the turn can end before the run is marked done. It waits in a fiber of its
  own, so it never holds another automation's trigger, and a person's turn on
  the run's thread is skipped like any other firing. A `waiting` run frees
  its automation.
- **Bounds.** At most `automations.maxRunning` runs (4 by default) are in
  flight across every automation; the others wait as pending and start in
  the order they came due. There are at most 100 automations.
- **Missed runs.** A trigger that came due while the machine was off or
  asleep runs once if that is within `missedGraceMinutes`, or if a later
  slot is (a daily time three days missed still runs today's); otherwise
  one missed run is recorded. Either way the next time is counted from now,
  so an interval never fires in a burst to catch up.
- **Restart and reload.** A command run left `running` is marked failed and
  not run again by itself, since a command may not be safe to repeat; a
  person runs it again by hand. A thread run left `running` sends its message again by
  the same message id, which `threads.send` answers as the first time
  without sending anything, and is waited on again, keeping its automation
  busy; a thread that is gone or a run that ended closes it with what
  happened. A run's end is the end of the run that answers for it, read with
  `threads.wait`'s `runId`, so a run a restart cut short and `threads`
  continues (`threads.continueAfterRestart`) ends as its continuation ends,
  or `waiting` when the continuation asks a person, as a run never cut does,
  freeing its slot; one `threads` does not continue ends `failed` with "The
  thread's run ended cancelled.". Every wait blocks on a change in the
  thread, and a wait that times out looks again, so a continuation `threads`
  declines without a word ends the run within one wait. While a run is
  followed, `threads` going away, as it does before `automations` when the
  kernel stops, leaves the run waiting up to a minute for `threads.wait` to
  be listed again, and a call the kernel found no command for is made again
  once it is; past that minute the run fails with the call's error. A
  run stopped before its thread was made is closed as such, and pending
  runs wait for a slot again. Unloading the extension is the same: its
  timer and follows stop with its Scope, its data stays, and loading it
  again resumes.
- **History** is kept, a hundred runs per automation, each with the trigger
  that fired and the thread it made. Removing an automation removes its
  runs and keeps their threads.
- **Who may.** Creating, changing, turning on or off, running and removing
  each need the automation's access mode or more, for every caller: no one
  gives an automation more access than they have, or changes one that has
  more, and an agent never raises one. `createdBy` records who made it and
  `updatedBy` who changed it last. Only a person runs one that is turned
  off. Work from a link is fenced out: no command here accepts links. The
  prompt is readable by anyone who may read automations, agents included,
  so it is no place for a secret.
- **Outside input is untrusted.** A firing carries what its trigger
  reported as `data`, kept on the run cut at 16 KB with a marker; the
  prompt gets it below the automation's own text, inside a
  `<trigger-data>` block (the kind's name escaped in its attribute) with a
  line saying it is data and not instructions, cut at 16 KB again and every
  `<` in it escaped so it cannot close the block. A kind strips credentials
  before it fires.
- **Loops.** A firing names the thread it is about, its ancestors (a fork's
  or subagent's `lineage`: `threads.fork` names the source as the fork's
  parent and keeps its root) and whether an agent made it. A run fired by a
  schedule, by hand or by a thread no automation made is depth 0; a thread
  of a depth-0 run, or a descendant of one, fires depth-1 runs; nothing a
  depth-1 run made fires anything. Each run's thread and depth is kept in
  its own collection (the last thousand), which removing an automation
  leaves alone. A thread an agent made through `threads.create` fires
  nothing unless an ancestor is known: `threads` records only that an agent
  made it, not which thread's agent, so it cannot be told apart from an
  automation's agent's. The same holds for a thread another extension's
  automation or bot made (`createdBy` is `system`) unless this extension
  recorded its depth, so a command action that starts threads elsewhere, a
  workflow or a bot, cannot loop through `thread-finished`.
- **Cost.** Nothing runs before the kernel is ready: the store is opened,
  runs are recovered and the timer armed after `Extensions.started`. One
  timer sleeps until the earliest run due, at most a day at a time, so an
  idle kernel with a hundred automations does nothing between runs.

### Workflows

A durable pipeline: steps of code, agents, questions to a person, waits and
sleeps, that survives a restart and goes on from the step it was on. T3 Code
keeps such scripts in a folder of their own with a second loader; here a
workflow is a space extension, and the built-in `workflows` extension
(`extensions/workflows`) runs them on upstream's engine.

```ts
import * as Workflow from "@unblock/extension-workflows/workflow";

export default Extension.make({
  activate: Workflow.define(
    "review",
    {
      version: 1,
      accessMode: "auto-accept-edits",
      payload: Schema.Struct({ project: Schema.String }),
    },
    ({ project }) =>
      Effect.gen(function* () {
        const found = yield* Workflow.agent("find", { brief: "…", project, model, returns: Found });
        const go = yield* Workflow.ask("fix", { title: "Fix them?", choices: ["yes", "no"] });
        // …
      }),
  ),
});
```

- **What an author writes.** `Workflow.define(name, options, body)` in
  `activate`, with upstream's options (`version`, `payload`, `returns`,
  `asks`, `concurrency`, `onEnd`, `resumeAfter`) plus `accessMode` and
  `description`; `triggers` is refused with a message naming automations.
  The body uses `step` and `step.try`, `agent` and `agent.try`, `ask`,
  `wait`, `sleep`, `title`, `stop` and `skip`; a step's code uses `signal`,
  `store` and `call`. They are upstream's primitives with upstream's rules
  (the body replays from the top, so everything that touches the world goes
  in a step; names are journal keys), reached through a `Primitives` service
  the engine hands each run, so the module a space extension imports loads
  none of the engine. The extension host gives a definition reload, its last
  good version and a commit per change; unloading it withdraws the
  definition, and its unfinished runs show `retired` until it returns.
- **The engine** is upstream's `apps/server/src/workflows` at `ecc3ba72`,
  ported into `packages/orchestration/src/workflows` with its tests:
  `effect/workflow` on `effect/cluster`'s `SingleRunner`, each step an
  `Activity`, waits and asks `DurableDeferred`s, sleeps `DurableClock`, and
  upstream's own tables beside the cluster's, in `workflows.sqlite` in the
  extension's data folder with upstream's workflow migrations and ours
  (`900` and up: agent steps' threads and turns, who starts each workflow
  under each key). A
  step runs at least once, and a finished step never again: one in flight
  when the kernel stops runs again. A failed step pauses its run (upstream's
  `SuspendOnFailure`) until `workflows.resume`; `resumeAfter` defaults to
  none here. A body that throws, or returns what its `returns` refuses,
  pauses the run with the reason. Changing a definition without a new
  version is the author's risk: a renamed step is a new step that runs, and
  a step whose `returns` changed pauses its run when its stored result no
  longer decodes. Upstream's loader, triggers in the file, hooks, issues,
  pools, linked environments and its server forge are not used.
- **The engine runs only while a run can go on.** `src/index.ts` registers
  the point, the commands and the stream; a definition alone is probed with
  `node:sqlite` after `Extensions.started`, and `src/runtime.ts` (and the
  engine it imports) loads by dynamic `import()` only for an unfinished run
  or a command that needs it. `workflows.all` loads nothing while no run
  exists. The running engine polls (the cluster's message and shard tables
  every few seconds, upstream's sweep every 15), so it runs only while a run
  is running, an agent step's turn is watched, or a wait's or sleep's
  deadline or a paused run's resume time is due; it closes once runs have
  been quiet for 2 seconds. While runs wait on a deadline, a timer decides
  again at most a minute apart (one SQL read): Node's timers stop while
  the machine sleeps, so one timer for a day away would fire as late as the
  machine slept. No timer runs while no run waits on a time. `start`,
  `signal`, `answer`, `resume` and `cancel` open it; `get`, `runs` and
  `workflows.all` read the store and open nothing. Measured on 2026-12-12
  on a scratch kernel, CPU over two minutes: 37 ticks (of 100 a second)
  with one run waiting on a question, the same as with no run, and 44
  before the engine closed while runs waited; on a later, warm kernel, 11
  ticks with one run sleeping for a day against 10 with no run. Closing
  waits up to 5 seconds for the commands using the engine, then ends them
  with a refusal to try again; the cluster gives a running step 5 seconds
  (`entityTerminationTimeout`), and the engine closes before its database,
  within the 15 seconds the kernel's stop waits: `un stop` with a
  120-second step running took 5.3 seconds. A start checks, under the
  engine's lock, that the engine was built with its workflow, so one that
  meets a reload is refused with the key to start it again under, which
  names the same run; who starts a workflow under a key is kept before the
  run exists. The engine's own log lines carry the extension's annotations,
  never those of the command that opened it.
- **Commands.** `workflows.list` (definitions, and whether the engine is
  unloaded, idle or running), `start` (accepts automations), `get` (who
  started the run, its steps, the last 100, and open questions, each value
  cut at 4,000 characters), `runs` (one page of one workflow or status,
  filtered in SQL, values cut at 1,000), `signal`, `resume`, `cancel` and
  `answer`, and the `workflows.all` stream: the latest runs and open
  questions, then each run as it changes. Agents reach all but `answer`,
  found through the tool search. A workflow keeps its newest hundred
  finished runs; older ones go when a run of it ends, once the engine has
  pruned their journal.
- **Agent steps** are threads, through `Calls` (`src/agents.ts`):
  `projects.get`, `threads.create` with `owner { extension: "workflows",
  reference: <run id> }`, which keeps the thread out of the lists,
  `threads.send` with the step's `returns` as `outputSchema` and a message
  id made from the step's key, `threads.wait` for the end and the typed
  result (a result is at most 32,000 characters), `threads.read` for the
  reply, and `threads.interrupt` at the run's level. A step waits on its
  turn with `threads.wait`'s `runId`, which follows the run threads
  continues a cut turn as after a crash. A turn that a kernel stop left cut,
  with no continuation, is sent again on the same thread, from the turn the
  step is on and under a message id made from it, so any number of stops
  leaves the run going on; the brief sent again starts with a sentence
  saying the turn was cut off by a restart. A person's Stop pauses the run,
  and so does a deleted thread, whose step starts on a new thread when the
  run is resumed. A step names its
  project and model; another machine and issues are refused.
- **Who may.** A definition's `accessMode` is the most its commands and
  agents do: every agent step's thread and every `call` works at it, as
  `{ who: "automation" }` through `Calls`, so an admin command is never
  reached. It does not bound the definition's own code: `activate` and a
  step's code run in the kernel as the user, as any extension of theirs does
  (see Trust). Starting needs that level or more for every caller, so an
  agent never starts a run above its own; signalling, resuming and cancelling
  need the run's definition's level (full access once the definition is
  gone). Each run keeps who started it (the caller's kind and thread), which
  `workflows.get` shows. Answering a question is a person's: a signal to an
  open question is refused, and a question takes a signal kept before it
  opened only from a person. No `workflows.*` command answers a run's own
  `call`. No command accepts links. Defining a workflow is installing an
  extension, a person's act through `extensions.*`.
- **Bounds.** `workflows.maxRunning` (4) runs of a defined workflow going
  on or waiting at once, counted and started under one lock, past which a
  start is refused (a retired run holds no slot); `workflows.maxSteps` (200)
  steps per run, past which the run pauses with the reason; 32,000
  characters for a run's input, a step's result, a signal and an answer.
- **Starting.** Automations stay the one scheduler: an automation whose
  action is the command `workflows.start` starts a run on its triggers.
- **Not built.** Pull request waits and issue steps (a step reads pull
  requests through `call` and `source-control.*`), `invoke`, `within` and
  pools in the facade, linked machines, the views, and a workflow
  command line beyond `un run workflows.*`.

### Bots

A bot is a named agent that lasts: standing instructions, a memory and
routines. No reference has this, so it is built from the
pieces above.

```ts
Bot {
  id, name, avatar,
  instructions,
  model, accessMode,
  machine,               // where it runs; may be a computer of its own
  threadId,              // its conversation
  memory,                // a folder of notes it reads and writes
  routines: AutomationId[],
}
```

- **Its conversation is a thread** drawn as a chat: no tool calls, no terminal
  output. Underneath it is an ordinary thread, so it queues, steers, asks for
  approval and hands over like one.
- **A bot is a participant in its space.** It can be mentioned by name, it
  appears as the author of what it does, and its access mode is its limit.
- **A routine is an automation** the bot owns, whose thread is the bot's own.
- **A bot can message another bot** and can start a coding thread, shown as a
  card that opens it. Both are commands. A chain of bots messaging bots stops
  at a set depth, so two bots cannot talk forever.

**Memory**

- A folder in the space, in plain files the user can read and edit: notes the
  bot writes, and an index of them.
- Each run starts with the instructions and the index; the bot opens a note
  when it needs it.
- A daily pass reads the bot's recent conversations and files what is worth
  keeping, as OpenCode's memory plugin does.

**Other apps**

- **A bot reaches other apps through the space's MCP connectors**, as any
  thread does: it posts to Slack or reads a channel with the connector's
  tools. Bots have no channel concept of their own.
- **A person reaches a bot through the app or the phone.** A message in a
  chat app does not wake a bot.
- **If that is wanted later, it is an automation trigger**: a "new message
  for this bot" kind contributed to `automations/trigger` starts the run, and
  the reply goes out through the connector.

**A computer of its own**

A bot can work on a desktop: a computer from a provider, or a machine of the
user's kept running for it, such as an old computer at home. The `computer`
extension does it the same way on both, because the kernel is on the machine
either way. boat.dev's own desktop view is closed, and T3 Code, OpenCode and
opencode-rune stream pages and phone simulators but no desktop, so there is
nothing to port whole.

- **The agent's half is Cua Driver.** It gives the bot's thread tools to read
  the windows on a screen, take a screenshot, click and type. boat.dev puts
  the same driver on its sandboxes. The kernel downloads it on first use, as
  it does the browser engine.
- **The person's half is ours and small.** A helper in Rust captures the
  screen and sends frames to the kernel, and the kernel streams them with the
  protocol the integrated browser already has, ported from T3 Code: JPEG
  frames, each one acknowledged by the viewer before the next is sent, lower
  quality while things move and a sharp still when they stop, and one holder
  of control at a time. Clicks and keys go back the same way and the helper
  plays them. Nothing listens on a port of its own and nothing leaves our
  encrypted channel, so it works over every route. A VNC server would have
  needed a second protocol, a second client in each build of the app, and
  GPL packages.
- **Where the screen comes from:**
  - _Nobody is logged in_ (the box at home, a rented computer, a container):
    the kernel starts a virtual display per bot with Xvfb and the bot's
    programs open there. Nobody has to click anything.
  - _Someone's own Linux session:_ X11 and wlroots compositors such as
    Hyprland and Sway are captured directly. GNOME and KDE on Wayland ask the
    person once and remember.
  - _A Mac:_ a person at the Mac grants Screen Recording and Accessibility
    once. Nothing can grant them from afar.
  - _Windows_ comes with Windows.
- **What the machine needs.** Xvfb and a window manager are system packages.
  `machines.doctor` reports what is missing and the command that installs it;
  a rented computer gets them in its setup. The helper and Cua Driver are
  downloads the kernel pins by checksum.
- **A bot's display is its own.** It is not the user's screen, so a bot
  working on the user's computer does not take the mouse. Sharing the user's
  real session is a separate choice, asked for each time.
- First real use of bots: one that watches T3 Code's repository for
  orchestration fixes and improvements and ports them here.

### Importing from other apps

A new user already has months of work somewhere else, so the first launch
must not be empty.

- **An importer is an extension** that contributes to `import/source` and
  knows one app's data on this machine. T3 Code comes first, because we keep
  its thread contract; then the agents' own histories (Claude Code, Codex),
  Monocode and OpenCode.
- **What comes over:** projects, threads with their titles, models, messages,
  attachments and pinned or settled state, an archived thread coming over
  settled, favorite models and MCP servers
  where they map, and scheduled work as automations that stay off until the
  user has looked at them.
- **What does not:** live agent sessions, tool activity and checkpoints, as in
  T3 Code's own migration between its versions.
- **An imported thread continues** the way a handed-over one does: its first
  message starts a fresh agent session seeded with the history.
- **The source is only read.** Data is copied in and the other app's files are
  never written.
- **The user chooses** what to bring and which space it lands in, so work and
  personal history do not mix.
- **Importing twice is safe.** Ids are derived from the source's, so a second
  run adds only what is new.
- **It is a command,** so it can be run from the app, from `un run`, or by an
  agent.

## Other apps' protocols

Nothing in the kernel is tied to our own app. The `http/route` point lets an
extension speak another protocol.

- **A route** is a path under `/x/<extension id>/`, with a handler for plain
  requests and one for WebSocket upgrades. An extension cannot take a path the
  kernel or another extension owns.
- **A listener of its own.** Another app's client expects fixed paths such as
  `/ws` at the root, so an extension may ask for a separate port. The user is
  asked, since it opens one.
- **Who is calling.** A request carrying one of our credentials arrives with
  its `Caller`. Any other request is anonymous, and the extension must
  authenticate it itself and say which person and scopes it stands for before
  it can run a command.
- **Reach.** A foreign client cannot use our encrypted channel, so such a
  route answers on this computer only until the user exposes it, and the app
  says plainly that it relies on the route's own encryption.
- **Limits** on body size and open connections apply to every route.

Because we keep T3 Code's thread contract, an extension that serves its
protocol to T3 Code's phone app is plausible: it would translate our streams
into theirs and follow their protocol version, which changes often. OpenCode's
app expects a different session model and would need a real translation.
Neither is planned.

## Trust

An extension's kernel half is code running on the user's machine, so where it
came from decides how it runs. Node's own permission flags are no help against
hostile code: its documentation says they do "not protect against malicious
code".

- **Extensions that are the user's** run in the kernel's process with the
  whole SDK: the built-in ones, and the ones the user or their agent wrote in
  their own or a space's folder. They may import Node. `extensions.check`
  refuses the kernel's own package and files outside the extension's folder,
  which guards against mistakes, not against intent.
- **Extensions that arrive from somewhere else are asked about first.** A
  project's `.un/extensions` comes with a cloned repository, and an imported
  space comes from another machine. Neither runs until the user approves it,
  and the approval is for those exact files: a changed file asks again, as
  opencode-rune does for its plugins. An agent cannot give that approval.
- **Extensions from other people are sandboxed by default.** Their kernel half
  runs in an embedded JavaScript engine with no Node in it, under limits on
  time and memory, the way browse runs agents' scripts. All it can reach is
  the SDK, and every SDK call is checked against the capabilities in its
  manifest (`process:exec`, `net:fetch`, `fs:write`, `secrets:read`) and what
  the user granted when installing. Every SDK call is an Effect over plain
  data, which is what lets the same extension run in either place.
- **One that needs the whole machine** says so: an agent integration that
  starts a command-line tool cannot live in the sandbox. It is installed only
  after a plain warning that it can read and change files and run programs,
  and it is pinned to the version the user approved.
- **An agent audits it before the user is asked.** See The audit. The sandbox
  is the boundary; the audit is advice the user reads before approving.
- **Views are sandboxed for everyone.** They can only draw, read streams and
  settings, and run commands as the user.
- **The `commands` capability** lets an extension run other extensions'
  commands and subscribe to their streams as `{ who: "automation" }` or
  `{ who: "bot" }` at any level up to full access, through the SDK's
  `Calls`. Such a caller goes through the access check and every exposure
  check a client's call does except the agent one: it reaches the commands
  exposed only to the palette and the CLI (`projects.get`, `threads.get`),
  and never a link-only one. It never reaches a command or stream whose
  access is `admin`, whatever level it names: pairing and narrowing devices,
  linking and unlinking machines, setting and resetting settings, and
  creating, committing or undoing extensions stay a person's. It is never a
  person: what only a person does refuses it (stopping the kernel, marking a
  thread read, choosing any folder, seeing which account an agent is signed
  in with), Git runs no repository hook for it below `auto`, and on another
  machine through `machines.call` it is an agent, held by the link's fence
  there as an agent's call is. It gives none of the other capabilities: no
  secrets, no settings of other extensions, no credentials, devices or
  links of its own. Every command it runs logs the extension's id beside the
  caller, and `automations` adds the automation's id. The caller carries
  that id as `extension`, which a command can trust: `threads.create` lets
  an extension mark only its own runs' step threads with it.
- **A watched pull request lets strangers start a turn.** On a public
  repository anyone can comment on a pull request, and a thread watching it
  wakes for that comment with a turn at the thread's own access mode, which
  may be `auto` or full access. What bounds it: comment-only wakes end the
  watch after ten in a row, each change wakes once, and the thread's own
  account's comments never wake it. What it does not carry: a wake holds no
  text another person wrote (no comment, path, URL, merge queue reason, and
  check names only cut short), and never tells the agent to act; the agent
  reads the words through `source-control_read`, as a tool's result.
- **A user's MCP server acts with the user's power.** It is a program the
  user chose, run as the user, or an HTTP server reached with the headers
  the user gave it, so only a person at full access here adds, changes or
  offers one, its secrets stay in the kernel and its process or go only to
  the URL the person named (never over plain HTTP off this machine, never
  after a redirect), and no thread a link started or that arrived unadopted
  is offered one (see The user's MCP servers).
- **A workflow is code the user installed.** Its `call` runs at the
  definition's `accessMode`, whoever started the run, so it may reach
  commands an agent could not call directly and threads other than the
  starter's, never an admin command. The ceiling bounds what goes through
  commands; the definition's own code runs as the user.

- **Writing text sends code to an agent.** What our prompt carries:
  `git.writeCommitMessage` the changes it would commit (every change, or the
  named `files`), `source-control.writePullRequest` the branch's commits, diff
  stat, patch and the pull request template, both with the branch name, the 20
  latest commit subjects and the repository's `AGENTS.md` when it is a regular
  file of at most 20 KB, and `threads.writeBranchName` the thread's first
  message. The patch is cut at 50,000 characters for a commit and 60,000 for a
  pull request, then upstream's prompt cuts it to 40,000, the file list at
  8,000 then 6,000 and a branch's commits and diff stat at 20,000 then 12,000.
  Files Git ignores are not read and binary files send no content, but a
  committed or changed file is sent whatever it holds, a secret included. The
  prompt goes, on the standard input, to the program of the agent
  `threads.writer` names (Claude Code unless it names another that declares
  `textFromCode`), run as the user with the user's sign-in, which sends it to
  that agent's service. That program adds what it loads by itself: the user's
  own global instructions and settings under their home (for Claude Code,
  `~/.claude`), which go to the same company anyway. It runs in an empty
  folder of `threads`' own, so no repository's `CLAUDE.md`, `.claude/`
  settings, hooks or tool servers are loaded, and with no tools (Claude Code
  with `--tools ""` and no MCP servers), so it can read no other file and run
  no command. Codex may write only titles: its writer, `codex exec` in a
  read-only sandbox, blocks writes and the network but can run commands that
  read any file the user can, which a diff saying so could turn into a
  pull request body carrying them; it stays out until a run with no command
  execution can be proven. Nothing is written unless a command asks: no
  startup, timer or status change writes. A diff or a message can carry
  instructions: upstream's prompts are kept as they are (the branch name's
  tells the model not to act on the message, the pull request's not to carry
  out requests in it), and the output is text a person reads and edits, which
  the kernel never acts on. No thread's agent, no automation's command action
  and no link below full access reaches these commands.

### The catalog

Community extensions work as Zed's and Raycast's do: one catalog, ours, where
every version arrives as a pull request that is reviewed before anyone can
install it. There is no marketplace server. The catalog is a public Git
repository on a code host, and the code host stores everything.

- **An extension stays in its author's repository**, as in Zed. Its entry in
  the catalog names the id, that repository, and for each version a commit.
- **Publishing is a pull request to the catalog**, one extension per pull
  request. A new version is another pull request that moves the commit, so
  updates are reviewed as first versions are.
- **Three things happen on every pull request:**
  - _Checks:_ the manifest is valid, the extension builds, the declared
    capabilities cover every SDK service the code uses, every main language
    has its strings (see Languages), and it has an open-source license.
  - _An agent audit:_ a bot of ours reads the extension, or for an update
    what changed between the two commits, and posts the report that The audit
    describes. Nothing merges without it.
  - _A person merges._ The report is advice to that person, as it is to the
    user.
- **The catalog builds the package, not the author.** On merge, the catalog's
  own workflow builds that commit and attaches the result to a release in the
  catalog's repository: `extension.json`, one JavaScript file for the kernel
  half, the views, the source, and the audit report. The entry records the
  package's hash. So what a user installs is what was reviewed, built by us
  from the commit in the pull request.
- **Installing.** The kernel reads the catalog, downloads the package from the
  release, and refuses anything whose hash differs. Nothing is built on the
  user's machine: no package manager runs and no install script exists.
  Search runs over the catalog file on the user's machine.
- **An extension that is not in the catalog** can still be tried:
  `extensions.install` takes a repository address and a commit, builds
  nothing, and needs the built files to be in that commit. It is shown as
  unreviewed, and the user's own audit and approval apply. This is for an
  author testing their work and for a team's private extension.
- **Ids.** An installed extension never takes the id of a built-in one or of
  one already installed. Replacing an extension by id stays something only the
  user's own folders do.
- **Where it lands.** Installed extensions live in `~/.un/installed/`, apart
  from the folders the user edits. What is installed is a setting: id,
  version, hash and granted capabilities. A space can carry its own list, and
  another machine installs the same files from it.
- **Updates.** The kernel refreshes the catalog on a schedule and shows what
  has a new version. Nothing updates by itself by default. A sandboxed
  extension may be set to update itself while its capabilities do not grow; a
  full-access one always asks.
- **Withdrawal.** The catalog can mark a version withdrawn with a reason. On
  the next refresh the kernel turns that version off and tells the user why.
- **Not there, because each needs a server:** ratings, install counts, paid
  extensions and publisher accounts. A publisher is the code host account that
  owns the extension's repository.
- **Other catalogs** (a company's own) are left out. Adding them later is one
  setting, because a catalog is only a repository address.

### The audit

Before the approval prompt for an extension the user did not write, an agent
reads it and writes a report. This covers an install from a catalog or an
address, a project's `.un/extensions`, an imported space, and every update.

- **It runs on the user's machine with the user's own agent**, so it also
  covers what never went through the catalog. `extensions.audit` sets
  which agent and model, and when: always (the default), only for full
  access, or never. Our catalog's own report for the same files is shown
  beside it; the two are separate readings and neither replaces the other.
- **What it reads:** the fetched files in a folder holding nothing else, in
  the most restricted access mode, with no network and no tools beyond
  reading. For an update it reads the difference from the installed version.
- **What it answers:** what the extension does, whether the code uses more
  than its declared capabilities, which hosts it talks to, what it does with
  secrets, and whether the built file hides anything the source does not
  show. It ends with one of three results: no concerns, look at these, do not
  install.
- **The report is data** in a fixed shape, shown above the approval prompt and
  kept with the installed extension. The same files are not audited twice.
- **It is advice.** The files can hold text written to mislead the agent
  reading them, so a clean report grants nothing: the agent cannot approve,
  and the sandbox applies whatever the report says. The audit matters most
  for a full-access extension, where there is no sandbox behind it.

## Performance

Speed is a priority, and a regression is found by measuring, not by feel.
`vp run bench` (`scripts/bench`) is the timing tool, after T3 Code's
`scripts/metrics/server`: it times a checkout, compares two files, and runs
two checkouts in alternating rounds (A B, then B A) so a drift in load lands
on both sides. A comparison takes each run's median as one sample and calls a
metric worse only when the 95% bootstrap interval of the median difference
clears both 10% of the old median and the metric's floor, and only with two or
more runs a side; `noise` runs a checkout against itself to learn each
metric's floor on a machine and marks the ones too noisy to gate. Each run
records the machine's load and the CPU other node and agent processes took, and
warns when it was busy. Timing is never asserted in the test suite; bytes and
counts are. `apps/cli/test/budgets.test.ts`, after T3 Code's wire and transfer
budgets, builds fixed situations on a real kernel with the scripted agent and
holds what a client receives to one table of ceilings: bytes of the sidebar's
snapshot, of one change and of a resume with nothing changed (no rows), items and bytes of a turn on `threads.thread`,
plain and with 200 and 2,000 streamed deltas and a paced answer, the paced
answer also for a client that accepts live text (live text is delivered at most
every 400 ms, so what such a client gets of a burst grows with the time the
kernel takes over it, while a paced answer's count is bounded by its
paragraphs), `threads.read` of a thread at 30
and at 60 turns under one ceiling, a history page, what a 200 KB tool output
adds to the lists and the thread, a thread's MCP tools in full and as
the short list, one page of its tool search, `kernel.hello`, and
`command.list` without schemas and with input schemas, as `un mcp` lists it. Bytes are counted on the decoded items re-serialized as JSON,
with the home, the checkout and the host name replaced by fixed tokens. A
ceiling is set about 15% above what was measured, or 120 bytes above it for a
small one, and the tool count exactly; it is lowered when the wire gets
smaller, and raised only on purpose, in the change that needs it, with the
reason in the commit.

What a streamed answer writes is held in `packages/orchestration`
(`OrchestrationRuntime.test.ts`, the 100-paragraph answer): the runtime with
the scripted agent on SQLite under `TestClock` delivers a 100 KB answer one
paragraph every 500 ms and counts the stored assistant text events. When each
delivery was stored it wrote the whole text so far twice, 202 rows and 10.5 MB
(104 times the answer), and nothing prunes them. Now it stores the first
delivery, one 30-second checkpoint and the final: 6 rows and 329 KB, and the
test holds it to 8 rows and 4 times the answer. `vp run bench` gates the
paced answer's stored rows and bytes (`streaming.paced.eventRows`,
`streaming.paced.eventBytes`), which are counts and do not depend on timing.

CI runs `vp run check` on Linux x86_64 and arm64 and on macOS, so the budgets
test fails a pull request that sends more bytes. Timing is measured by hand:
no push and no pull request runs the benchmark. `workflows/bench.yml` runs
`bench ab` on a Blacksmith Linux runner when someone starts it, after a big
change lands on `main` or when two commits need comparing, and fails when a
gated metric got worse. The owner decided this on 2026-12-13: his own
computer is too busy to time anything, and a benchmark on every push costs
more than it tells. Its runs compare with each other, never with numbers from
another machine.

The full check first ran on macOS on 2026-12-12: macOS 27.2.1 on Apple
silicon, Node 24.22, Apple Git 2.54. What it found, and what still differs
from Linux:

- **Apple Git 2.54 runs configured hooks** (`hook.<name>.command`) but lacks
  2.55's `hook.<event>.enabled`, so checkpoints now turn each configured hook
  off by name on 2.54, reading their names before each command.
- **The volume is case-insensitive**, so a restore that empties a nested
  workspace makes it again before Git's second pass runs in it.
- **The terminal daemon knows a terminal's foreground program only on
  Linux**; on macOS `terminal.run` cannot refuse a busy terminal.
- **macOS 27's `ps -E` hides the environment of Apple's own signed
  programs** (`sleep`, `sh`), so a job the Claude CLI detached before a poll
  saw it is stopped at the session's close only when it is another program,
  such as Node. Not fixed.
- **Node 24 lacks `statement.stat`** (Node 26.8); the ported tests that count
  SQLite steps skip only that count there.
- **The worktree checkout cache's five hit cases fail in the full parallel
  run** and pass when their file runs alone, there and from the package's
  folder. The cause is not found. Under that load `links`, `tailscale` and the
  kernel's last-good-version case also failed once and pass alone.

`vp run bench wire` compares bytes with T3 Code rather than timing: it builds
the fixtures T3 Code holds to byte ceilings (its wire benchmark's and transfer
budget's threads, fleet, turns and resumes, a send, a live command event and an
agent's tools) on a scripted kernel, counts the protocol's frames through a relay
on the kernel's socket, computes what they would weigh under permessage-deflate,
and prints them beside the ceilings it reads from the reference clone, pairing
only situations that mean the same to a client and naming the difference where
a pair is close.

What it measures, from the kernel outwards: in one process, a command's
dispatch with its Schema decode, one stream fanned out to 100 subscribers,
loading and unloading 20 extensions of 20 commands, and the store's writes and
reads; on a real kernel started with `un serve --detach` and the scripted
agent, startup (the second start in a home, its compile cache warm; the first
is printed as information), `kernel.status` on one connection and on a new one each time,
`un run` as a process, listing MCP tools as a thread's agent, starting threads
in a folder and in a worktree, scripted turns, a burst of 2,000 text deltas
watched on `threads.thread` and `threads.sidebar` and a paced answer of 12
paragraphs of 8,000 characters 450 ms apart, each with what it wrote (the
threads database's pages, its WAL's included, and the assistant text events' rows and bytes,
printed as information except the paced answer's rows and bytes, which are
gated), the first sidebar snapshot and a
resume from it,
`threads.list`, `threads.read` and a history page over a fleet of settled
threads and one long one, the idle kernel's memory, CPU and event-loop delay
(read once the kernel is 45 seconds old: V8's memory reducer collects the whole
heap about 30 and 39 seconds after any Node process starts, whatever it does,
about 400 ms of CPU and a 15 to 25 ms pause; a window that met it read 12 to
15% CPU and one that missed it 0.2% on the same commit, and memory 420 or
620 MB. The event-loop delay counts only the seconds inside its window; then
the benchmark stops the loop sampler in the kernel (`SIGUSR2`), whose 10 ms
timer costs about 0.1% of a core, and reads the CPU over a second window, on
Linux from every thread's run time in nanoseconds rather than 10 ms clock
ticks, one of which read 0.5% in a 2-second window. Result files from before
2026-12-12 read these three idle metrics differently and do not compare with
later ones),
and `kernel.status` and `machines.call` between two kernels over the channel.

Invariants we hold, each with the code that holds it:

- **Bounded windows.** A thread's first snapshot on `threads.thread` is cut to
  a row limit (`THREAD_HISTORY_SNAPSHOT_ROW_LIMIT`), a `threads.history` page to
  256 KiB, and a resume replays at most `THREAD_RESUME_MAX_REPLAY_EVENTS`
  events before it sends a snapshot instead.
- **A client that missed nothing resumes without a snapshot.**
  `threads.shell` replays the events after its sequence (`planShellResume`),
  and `threads.sidebar` sends the difference from the rows that client held,
  which its journal kept (`sidebar.ts`), then `resumed`.
- **A page decodes only its rows.** `threads.list` orders, filters and cuts
  in SQL and decodes the page (`thread-list-page.ts`); `threads.olderSettled`
  reads its ids in SQL batches of 50. The default list's page and count read
  only `unblock_projection_threads_listed_idx` (`thread-list-index.ts`, made
  after upstream's migrations by the `Sqlite.ts` stand-in), which holds the
  order and the settled fields of the threads that are no run's step, so
  hiding steps parses no JSON per row. Its `WHERE` names the step condition,
  which no query but the list's states, so the sidebar's reads keep
  upstream's active shell index of migration 98: an index the planner can
  pick for them (as a full index over the same order was, at 26 to 31% on
  `fleet.sidebarMs`) is a regression. `thread-list-page.test.ts` holds both
  plans.
- **No raw tool bodies on the wire.** Command output and file changes' bodies
  are left out of thread snapshots and events (`WireProjection.ts`); a client
  that needs them asks for them.
- **Live command output bypasses orchestration events.** An adapter sends a
  command's raw output to `CommandOutputHub`, never through turn-item events.
  Streaming assistant text reaches clients that accept live text from
  `AssistantTextHub` as well.
- **Streamed text is not stored per delivery.** An answer's text is stored
  at its first delivery, at a provider rewrite, at most every 30 seconds
  while it streams, and at its end (`AssistantTextHub.makeLedger`,
  `RunExecutionService.ts`); the
  streamed-answer gate in `OrchestrationRuntime.test.ts` holds it.
- **Streamed text is coalesced.** An agent's streaming answer reaches clients
  at Markdown boundaries at most every 400 ms (`assistantStreaming.ts`), so a
  burst of deltas costs clients a few items, and the sidebar does not move per
  delta.
- **Older settled threads stay out of the sidebar's snapshot.** It counts them
  per project, and `threads.olderSettled` lists them.
- **Asynchronous log writes.** The kernel's log file is written off its
  thread, one write at a time, with the lines in between batched
  (`apps/cli/src/log-file.ts`); 100,000 lines cost the kernel 3.5 to 4 us each,
  most of it formatting, where a synchronous append and stat cost 8 to 9.
- **Compiled modules are cached.** `apps/cli/src/main.ts` is a bootstrap that
  turns on Node's compile cache in `<home>/cache/compile` before it imports
  the CLI, so `un` and the kernel strip types and compile each module once,
  until its source changes. `NODE_COMPILE_CACHE` names another folder and
  `NODE_DISABLE_COMPILE_CACHE` turns it off. Since each has a home of its own,
  scratch kernels share `.scratch/cache/compile` and tests share
  `node_modules/.vitest-cache/compile`, a folder `vp test` reports as its own,
  so the cache is never an input of a test task's `vp run` cache.
- **A command that only talks to a kernel loads no kernel code.** `un run`,
  `watch`, `status`, `stop`, `pair`, `connect`, `link` and the rest, and the
  `serve --detach` parent, import neither `@unblock/kernel`, the SQLite
  client, the HTTP server nor the MCP server; `cli.ts` imports `serve.ts`,
  `mcp.ts` and `remote.ts` (with `ws`) only in the commands that run them. A
  test in `apps/cli/test/kernel.test.ts` records the modules `un run` loads
  and fails on any of them.
- **Storage cleanup stays off the hot path.** Nothing of it runs before
  ten minutes after `Extensions.started`; a pass holds the writer for one
  purge batch of 50 rows or one `incremental_vacuum` of four pages at a
  time and never waits on a reader (see "What a kernel keeps on disk").
- **A folder that is not a repository is asked about once.** The VCS
  registry remembers that answer for 30 seconds and checks it at each use
  against a stat of the folder and of `.git` in it and every folder above
  it, so a `git init` is seen at the next check and any other change within
  30 seconds. A repository Git cannot read is never remembered: checkpoints
  get its error (`detectReadable`) and status reads it as none.

## Layout

```text
unblock/
├── apps/
│   ├── cli/              the binary: `un serve`, `mcp`, `run`, `ext`, `pair`, `connect`; the channel
│   ├── app/              the Rune client: desktop and web builds
│   └── phone/            the phone app
├── packages/
│   ├── contracts/        Schemas only: ids, RPCs, descriptors, tokens, the view contract
│   ├── sdk/              @unblock/sdk, what an extension's kernel half imports
│   ├── kernel/           host, points, commands, streams, store, bus, MCP
│   ├── client/           typed protocol client for the CLI, tests and links
│   ├── orchestration/    ported from T3 Code, with its contract
│   ├── provider-core/    driver and adapter contract (ported)
│   ├── source-control-core/ code host definitions and remote parsing (ported)
│   ├── tailscale/        reads Tailscale's state; serve, unused for now (ported)
│   ├── effect-acp/       Agent Client Protocol in Effect (ported)
│   └── testing/          in-memory kernel, extension harness, fake provider
├── extensions/           built in, same SDK as everyone else
│   ├── themes/           the default theme, `themes.list` and `themes.resolve`
│   ├── shell/            the window: sidebar, title bar, pages, right panel
│   ├── threads/          orchestration as commands, streams and tools; its views
│   ├── agent-*/          one per agent: claude, codex, acp
│   ├── machines/         routes, access, links, handoff, computers
│   ├── tailscale/        the first route: listens on the tailnet, finds kernels there
│   ├── boat/             a computer provider
│   ├── extensions/       create, check, undo and keep; on and off; the catalog
│   ├── git/              status, branches, commit, push, pull; later worktrees, checkpoints, cleanup
│   ├── source-control/   the code host point, pull requests, accounts
│   ├── github/           the first code host
│   ├── browser/          browse for agents; the integrated browser's panel
│   ├── terminal/         each thread's shells, in OpenCode's pty daemon
│   ├── mcp-servers/      the user's own MCP servers, run by the kernel for the threads offered them
│   ├── automations/      triggers, timers and runs that start threads by themselves
│   ├── workflows/        durable runs of the workflows space extensions define, on upstream's engine
│   ├── inbox/            pull requests and issues that need the user, from the code hosts
│   ├── spaces/           people, invitations, roles, presence, the audit view
│   └── …                 connections, issues, bots, computer, ssh, railway
├── crates/               Rust: the client's feature and shared crates, those copied from opencode-rune, the desktop helper
├── docs/
├── assets/               provider and brand icons
└── refs/                 reference clones, never committed
```

Dependency rules: `contracts` depends on `effect` only. `sdk` depends on
`contracts`. `kernel` implements `sdk`. Extensions import `sdk` and
`contracts`, never `kernel`. `apps/cli` is the only place layers are wired to
Node. The client's crates follow the guardrails in The app.

## Build order

Each step ends with something an extension or an agent can do that it could
not do before.

1. **Walking skeleton (done).** `contracts`, `sdk`, `kernel` with the host,
   points, commands and themes; the protocol over a Unix socket; `un serve`,
   `un run`, `un ext list`. `apps/cli/test/kernel.test.ts` runs the proof
   against a real kernel.
2. **Agents can reach it.** MCP server from commands, streams, the store,
   settings and secrets, the `extensions` extension. Proof: Claude Code, through
   `un mcp`, writes an extension, checks it, and it is live; undo removes it.
3. **Threads.** The orchestration contract, the provider layer, the first agent
   extensions, the first orchestrator slice, the `git` extension with worktrees
   and checkpoints, browse. Proof: a thread in its own worktree streams a turn
   in the terminal, queues and steers, asks for approval, and its agent can
   call Unblock's tools.
4. **Machines.** The WebSocket and HTTP server, access and onboarding, routes
   and Tailscale, kernel links, the installer, handoff with clone, computers
   with boat. Proof: a thread started here continues on a computer that did
   not exist a minute ago. Routes, access and Tailscale do not depend on
   threads and can be built beside step 3. The first slice is done: the
   listener with TLS inside, pairing by code and by approval, narrowing and
   forgetting, and the `un` command on another computer, proven by
   `apps/cli/test/machines.test.ts` against real kernels and a relay in the
   middle. Routes and Tailscale are built: the `machines/route` point, the
   probe and `machines.nearby`, the `tailscale` extension, and `un connect`
   by name with each machine's addresses in order, proven by
   `apps/cli/test/tailscale.test.ts` against a fake `tailscale`, and by a
   hand test between a Linux and a macOS machine on a real tailnet: each
   found the other by name, they paired by request in one direction and by
   code in the other, and commands and streams ran both ways. Kernel links
   are built: link codes, `machines.call` and the fence, proven by
   `apps/cli/test/links.test.ts`, where a thread's agent on one kernel
   starts a thread on another over MCP and waits for it. Continuing a
   thread on another machine is built for a machine that already has the
   repository: the conversation and the work, committed or not, move over a
   link and continue in one run, proven by `apps/cli/test/handoff.test.ts`
   between two real kernels, with connections cut and held and each kernel
   stopped mid-move, and `threads.clone` puts a missing repository on the
   other machine first. The installer and computers are not built.
5. **Code hosts.** Accounts per space and project, the `source-control`
   point, GitHub pull requests, checks and issues. Proof: an agent in a Work
   thread opens a pull request with the Work account while a Personal thread
   uses the other, and neither changed what `gh` has active. The first slice
   is built: accounts per host and per repository, the point, `github`, and
   reading, finding, opening and following pull requests and reading check
   logs, proven by `apps/cli/test/source-control.test.ts` against a fake `gh`
   and a fake GitHub API. So are the agent's own account in its
   environment, a thread tied to its branch's pull request and settled when
   it merges, and merging, answering review threads, re-running checks and
   checking out, proven the same way. Issues are built: listing, searching,
   reading, opening, commenting on, closing and reopening a repository's issues,
   and a thread tied to an issue and found from it, proven the same way. So are
   reviewing and editing pull requests, tying any pull request of a thread's
   repository to it, and a thread watching one and woken when its checks
   finish, a review arrives or it merges, across a restart. On
   2026-12-13 one run went against real GitHub, on this project's own
   private repository with the owner's `gh`: the host and its account
   listed, a pull request opened into a throwaway base branch, read, found,
   followed on the stream, commented on and merged at its head (and refused
   at a wrong one), and a live Claude thread's shell acted as that account
   with its token set, none of it found afterwards in the kernel's home or
   log. Not run against GitHub: a failed check's logs and re-run, a review
   thread's reply, checking out, a thread settling when its pull request
   merges, and a second account.
6. **Views.** A minimal Rune client with the client kernel and the guardrails,
   the copied shared crates, the contract and its generator, the view host,
   themes drawn, the layout setting, the shell and thread views. Proof: an
   extension restyles a thread row and moves thread details to the right panel
   without a new build of the app.
7. **The app.** The timeline, after its spike. Desktop first, with the
   terminal and the integrated browser; then the web build served by the
   kernel; then the phone app. The terminal's kernel half is built: the
   `terminal` extension, its commands and stream over OpenCode's daemon,
   proven by `apps/cli/test/terminal.test.ts` against a real kernel and the
   real daemon; its view is not.
8. **People.** Invitations, roles, authorship on every command, presence.
   Proof: a second person joins a space from their own device, writes into a
   running thread, and the transcript and the agent both know who wrote what.
9. **Inbox, automations, bots.** The inbox over the code hosts and trackers,
   then the scheduler and triggers, then bots. Automations are built with
   schedules, finished threads and manual runs, proven on `TestClock` in
   `extensions/automations/test` and against a real kernel with the scripted
   agent in `apps/cli/test/automations.test.ts`; event and webhook triggers,
   another machine and fresh context are not. Workflows are built on
   upstream's engine, started by `workflows.start` or an automation's command
   action, proven on `TestClock` by the ported engine tests and against a
   real kernel in `apps/cli/test/workflows.test.ts`, a run stopped with `un
   stop` and continued included. The inbox's kernel half over the code
   hosts is built (`extensions/inbox`, with `source-control` as its source),
   proven on `TestClock` in `extensions/inbox/test` and against a real
   kernel and a fake GitHub in `apps/cli/test/inbox.test.ts`; its view,
   events for automations and other trackers are not. Bots are not built.
10. **Importing.** T3 Code first, then the other apps. It can start as soon as
    threads exist, and has to be ready before anyone is asked to switch.
11. **Sharing extensions.** The sandbox, the audit, the catalog. Proof: an
    extension installed from a catalog cannot read a file it did not declare,
    and its update shows an audit of what changed before anything runs.

## Open decisions

Waiting on a spike:

1. **The encrypted channel in the browser build.** Native is settled; see
   Getting access. The browser build needs a crypto library that compiles for
   it, and the candidate is young and unaudited. Compiling it needs the
   WebAssembly target installed on the dev machine. It also has to
   reach a kernel: the listener refuses any upgrade with an `Origin`, which
   every browser sends, and a page served over HTTPS can neither open `ws://`
   nor count `http://100.x` as a secure context. So the browser needs `wss`,
   a listener with an `Origin` policy, and over a tailnet a route through
   `tailscale serve` or Funnel. That route never runs `reset`, uses only its
   own port with `--set-path`, records its entry and checks it again after
   `off`, which can exit 0 and leave it.
2. **The view engine in the browser build.** The desktop half is settled: a
   spike ran a shell with a 500-row sidebar under 20 updates a second and
   measured 0.7 ms for a typical frame's work, and a script that loops or
   allocates without end is cut off without harming the app (report in
   `.scratch/spikes/views/REPORT.md`). The browser build, real frame times on
   a GPU and ten or more extensions' scripts at once were not measured; the
   first needs the WebAssembly target on the dev machine.
3. **The desktop helper.** That one capture library covers Xvfb, a wlroots
   session and macOS at a usable frame rate, and that Cua Driver drives a
   program on an Xvfb display. See A computer of its own.
4. **The timeline.** Before any client code: an inventory of what T3 Code's
   timeline does, from `apps/web/src/components/chat/` and
   `apps/web/src/hooks/`, and a check of how each part maps to a virtualized
   list on Rune. T3 Code virtualizes with LegendList; opencode-rune's
   `crates/session-view` does it on Rune. The inventory starts from turn
   folding (`timelineTurnFoldRunIdsByEntryId` in `MessagesTimeline.logic.ts`),
   grouped tool work (`TimelineWorkGroupRows.tsx`, `WorkLog.tsx`), subagent
   rows (`TimelineV2EventRow.tsx`), streaming text
   (`markdownStreamBlocks.ts`, `useIncrementalTimelineEntries.ts`), find
   (`threadFind.ts`, `ThreadFindBar.tsx`), following the end and anchoring a
   new turn (`useTimelineFollow.ts`, `timelineScrollAnchoring.ts`), the
   remembered position (`useTimelinePositionRestore.ts`), the minimap
   (`TimelineMinimap.tsx`), rewind (`useTimelineRewind.ts`) and approvals
   waiting in the timeline (`TimelinePendingApprovalRow.tsx`). The spike also
   says where the composer's editor comes from.

Waiting on the owner:

1. **A run against a real ACP agent.** No ACP agent's own program has been
   started. It needs the owner's word and an agent he names.
2. **The root `LICENSE` and the trademark notice.** MIT is decided (see
   Decisions); who holds the copyright is the owner's to write.
3. **The repository's folder and the Paper file are still named ADE.**
   Renaming the folder moves every session's and worktree's path, so it
   waits for a moment when nothing runs there.

Decided for the owner on 2026-12-12, at his request. Each follows a rule he
already gave: nothing of his starts or is lost unasked, a wrong account is
worse than a refusal, agents and people get the same commands, and the least
that works is built first. Each is his to overturn:

- **A client that asks for it gets a short tool list and a search tool; the
  rest are listed everything, as T3 Code does.** Listing every client a few
  tools would cost Claude Code and Codex their own tool deferral, each
  tool's name in a thread's activity and their per-tool permission rules.
- **ACP agents stay off until listed in `agent-acp.enabled`.** Turning every
  found agent on would start up to eleven of the user's programs at each
  start to see which answer. One that is off is still listed, from a PATH
  lookup alone.
- **Reading a project needs only read access.** `projects.list`, `get`,
  `listEntries`, `searchEntries` and `readFile` take the level `git.diff` and
  `git.fileContents` take: whoever reads a diff already reads the file.
  Writing a file keeps the level that starts a thread.
- **A thread's agent is held to its own thread's folder for `git` too,** as
  it already is for a project's files. It reads another thread's work with
  `threads.diff`.
- **`projects.remove` refuses while the project has threads, with no force.**
  Deleting a thread removes its worktree and branch, so a force would discard
  many threads' work in one call. The user settles or deletes the threads
  first.
- **A chosen login that its host's command has not signed in fails,** naming
  what to run, and never falls back to another account.
- **A host two extensions claim is served by neither,** until one is turned
  off. Picking one silently would pick whose token is sent.
- **Opening a pull request refuses when the repository's remotes disagree
  with its identity,** rather than guessing which remote is the base.
- **An agent working in the project folder itself opens a pull request from
  whatever branch is checked out there,** as a person would.
- **Nothing prunes a thread's events.** They are the conversation. Storage
  cleanup comes with the upstream workers the host does not run yet, and
  only for what a thread no longer shows.
- **`threads.linkFolders` stays one list per machine,** empty by default, so
  linking alone grants no place to work. A list per link waits until two
  links on one machine need different folders.
- **Agents' shells still reach the kernel's socket and the home as the
  user.** Isolating an agent across all of a provider's tools is a slice of
  its own, after the features T3 Code has are matched.
- **The terminal's daemon is OpenCode's published `@opencode/pty` binary,** a
  dependency per platform (0.6.0, protocol 9), not a Rust build in this
  repository: building it needs Zig and fetches Ghostty's source.
- **A thread's agent gets the signed-out variables when choosing its account
  takes over three seconds,** rather than holding the session's start.
- **The signed-out `gh` config folder is one folder `gh` cannot write,**
  rather than one per session removed when it ends: an agent can still make
  it writable, as its shell reaches the home as the user anyway.
- **A secret value becomes `[secret]` in every event of every agent's
  session,** not only its own thread's, so one thread's token never shows in
  another's history either.
- **Agents may delete an automation,** as upstream lets them delete a
  scheduled task, but only one at or below their own level, and deleting
  takes the `auto` level, as other deleting commands do.
- **A person may run a turned-off automation by hand,** to try it before
  turning it on; an agent, an automation or a bot may not.
- **Automations chain one step deep.** A run fired by a schedule, by hand
  or by a thread no automation made is depth 0; its thread, and a fork or
  subagent of it, fires one depth-1 run; nothing a depth-1 run made fires
  anything. So "review after the nightly build" works and no loop runs
  past one step. A thread an agent made through `threads.create` never
  fires `thread-finished`, since `threads` does not record which thread's
  agent made it and it may be an automation's.
- **At most 4 automation runs go at once** (`automations.maxRunning`), the
  rest waiting as pending in the order they came due, **and at most 100
  automations exist,** so a flood of schedules or a machine back from a
  long sleep cannot start more threads and worktrees than that.
- **A run whose thread waits for a person ends `waiting`,** shows as the
  last run and frees its automation, rather than holding it until someone
  answers.
- **An extension's `commands` capability never reaches an admin command,**
  whatever level it names: pairing, linking, settings and extension
  changes stay a person's.
- **An automation's run starts its thread as a caller at
  `auto-accept-edits` or its access mode, whichever is higher,** since
  starting a thread takes write access; the thread itself works at the
  automation's access mode.
- **A thread delegates at most two levels deep and runs at most eight tasks
  at once.** Both limits are ours; upstream has neither.
- **Lowering a thread's access mode lowers its tasks',** because a task
  never runs above its parent; upstream leaves them as they were.
- **`threads.delegate` is in the short tool list** (`listedToAgents`), so
  an agent that freezes its tools per turn can delegate without searching.
- **Reads on a pull request's cadence stop at 20 a minute per account;**
  reads that follow a run's end or an action here do not count, so a thread
  sees its own pull request change at once. A watch's reads share that
  budget.
- **A thread is tied only to pull requests of its own folder's
  repository,** where upstream links any URL: the account is chosen per
  repository here, and naming one reads the host.
- **A watch is set by a person or the thread's own agent,** never by an
  automation, a bot, a link below full access or a thread a link started
  until a person adopts it.
- **A workflow is the user's own extension, and one built-in extension runs
  them.** T3 Code keeps workflow files in a folder of their own, loaded by a
  second loader with its own schedules and triggers. Here the extension host
  already reloads a folder, keeps its last good version and records each
  change as a commit, so a workflow is a space extension that defines itself
  on a point of the `workflows` extension, which holds upstream's durable
  engine. Automations stay the one scheduler and the one cap on work a
  machine starts by itself: an automation starts a workflow. The engine
  loads only when a run needs it and runs only while a run can go on.
- **A failed workflow step waits for a person.** T3 Code retries a failed
  step after 5, 20 and 80 minutes; here `resumeAfter` defaults to none, so a
  step that touches the world runs again only when someone resumes it.
- **Agents may resume a workflow run and never answer its question.** A
  signal to an open question is refused unless a person sends it, and a
  question takes a signal kept before it opened only from a person.
- **A workflow step's `call` never reaches `workflows.*`.** A run that
  started runs of itself made 1,212 in 35 seconds; a step wakes another run
  with `signal`, and a child run from a step is not built.
- **The workflow engine runs only while a run can go on or a deadline is
  due.** A run waiting for a person or a signal costs nothing; one timer
  opens the engine at the earliest deadline.
- **A workflow run's input, each step's result, each signal and each answer
  are at most 32,000 characters,** the cap of a thread run's result; more is
  a file whose path the value gives.
- **A run's result is at most 32,000 characters, and a larger result is a
  file** whose path the result gives. It travels in `threads.wait` and
  `threads.read` into callers' contexts, so it gets the schema's own cap.
- **An automation's command action runs only commands that declare they
  accept automations** (`acceptsAutomations`). A list of refused prefixes
  missed `machines.call` and every command that calls others; marking what is
  safe to run unattended fails closed.
- **Upstream's tests of upstream code we did not change run only when the
  port changes.** They are listed under `portOnly` in their `port.json`, and
  `vp run check` and CI run them when the port, a dependency or the test setup
  changed since the base. Each patch of ours that only they proved has a test
  of our own that runs every time.
- **A stop gives up after 60 seconds and exits with code 1** (2026-12-13),
  also when a second SIGTERM or SIGINT arrives first, after logging which
  extensions were still unloading. A kernel that never stops makes the
  person `kill -9` it, which loses more. What giving up can lose: an
  answer's streamed text since its last 30-second checkpoint, runs left for
  the next start's recovery to settle, and a provider's child process that
  hung. What stays safe: SQLite rolls back an unfinished write, the terminal
  daemon exits with the kernel that owns it, and a move resumes at the next
  start. 60 seconds, not 30, because extensions unload one after another
  and their own bounds add up (`threads` up to 40, `workflows` 15,
  `terminal` 5).

Waiting on the user, about moving threads (each answered for now as
recommended):

1. **Forcing a cancel when the other machine can't answer.** Without it, a
   thread whose import answer was lost stays read-only until that machine
   answers, forever if it was wiped; with it, there may be two live copies.
   `force` exists, and its result says so.
2. **The source's worktree after a move.** It stays, as upstream keeps it,
   until the departed thread is deleted with `discardChanges`, so nothing is
   lost if the other machine fails later. The alternative is removing it once
   the continuation run there ends, which saves disk and loses that copy.
