# Unblock

Unblock is an agentic development environment for people who work through coding agents: threads, bots, automations, an inbox and machines in one app, where every feature is an extension and the user changes the app by asking an agent. A kernel in TypeScript on Effect 4 runs on each machine and hosts extensions. Clients (a native app in Rust for desktop and web, a separate minimal phone app, the `un` command, agents over MCP) speak one protocol and hold no logic. macOS and Linux first; Windows is planned. The command is `un` (`unblock` is a second name for it), and an installed Unblock keeps its home in `~/.un`.

The first two build steps exist: the extension host, commands with access levels, streams, the store, settings and secrets, themes, the protocol, the CLI, `un mcp`, and the `extensions` extension that lets an agent create, check, record and undo extensions. Step 3 is built: the `threads` extension serves the ported orchestrator as commands and two streams, with agents contributed through `threads/provider`; each thread's agent calls the kernel's commands over MCP on a loopback HTTP server with a credential of its own; and a thread in a Git repository runs in its own worktree, with a checkpoint after each turn that can be read as a diff or rolled back to. The first slice of step 4 is built: the `machines` extension turns on a listener that carries TLS 1.3 inside a WebSocket, pairs devices by code or by approval and narrows or forgets them, and the `un` command on another computer pairs with `un connect` and runs commands there with `--machine`. Routes are built too: `machines` defines the `machines/route` point and owns every listener and the probe that finds kernels, and the `tailscale` extension makes a kernel reachable on its tailnet by listening on the machine's Tailscale addresses, lists the tailnet's machines and hints to approvers who asks; `un connect` lists them, takes a tailnet name, keeps each machine's addresses in order and tries them in turn. The kernel owns the paired devices and the accept decision (`Devices`). `ARCHITECTURE.md` is the agreed design for the rest. Read it before writing code, and ask before departing from it.

## Non-negotiables

1. **Everything is an extension.** That includes the app shell: the window frame, sidebar, thread rows and header are views from extensions. A feature is a view first. It becomes a Rust feature crate in the app only when a view is measurably too slow or it needs the operating system, and a feature crate still registers commands, settings and slots that views place and configure. An extension can replace a view and cannot replace a feature crate, so nothing moves to Rust before a view proves too slow. A built-in feature lives in `extensions/` and gets no private door into the kernel: it never imports `@unblock/kernel`. It may import Node and other packages of this workspace, such as the ported orchestration packages, as a user's own extension may import Node. If a feature needs something the SDK lacks, the SDK grows. The kernel never learns what a thread or an inbox item is.
2. **Agents are users too.** Anything a person can do in the window, an agent can do through the CLI or MCP, including changing the app itself. That only works when the behavior is a command, and the UI, the CLI and the MCP tool all call that one command.
3. **The user's setup stays theirs.** Every change an agent makes to the app is a commit the user can see, undo or keep. Unloading an extension removes everything it registered, because registrations belong to the extension's Scope. Nothing survives an extension's removal except its own stored data.

## How we build

Go after big ideas with small, plain systems. Existing complexity isn't a reason to keep it, and impressive architecture isn't a reason to add it. Find the constraint that actually matters and build the least that makes the right behavior obvious. Think before cutting, and keep the scope to what was asked.

Treat these as defaults. When one gets in the way of the task, say which and why, and wait for a yes before working around it.

## Glossary

- **you** means the agent reading this file.
- **user** means the person using Unblock.
- **agent** means a coding agent that reaches Unblock through a thread, the CLI or MCP. That may include you.
- **kernel** means the long-lived process on one machine that owns state and hosts extensions.
- **client** means anything that speaks the protocol to a kernel: the desktop app, the CLI, an agent over MCP.
- **extension** means a folder with an `extension.json` and a TypeScript entry that the kernel loads at runtime. The folder's name is its id.
- **extension point** means a typed registry an extension defines and others contribute to.
- **command** means the one definition of an action, reachable from the UI, the CLI, MCP and automations. Its id starts with its extension's id: `themes.list`.
- **view** means JavaScript in an extension's `views/` folder that the app runs to draw part of the window. A **slot** is a named place a view goes. A view can only draw, read streams and settings, and run commands.
- **stream** means a typed subscription an extension defines: a snapshot, then changes in order.
- **theme** means a named value for every color, font and radius token, contributed by an extension.
- **thread** means one conversation with an agent; a **run** is one stretch of agent work inside it, as in T3 Code.
- **provider** means an agent harness such as Claude Code or Codex, reached through a driver.
- **machine** means a computer running a kernel; T3 Code calls it an environment. A **space** is a separate setup with its own extensions, settings, accounts, threads and people (Personal, Work); the code and older notes may still say profile.

## Sharp edges

1. **Killing by pattern.** Never `pkill -f`, `killall`, or kill a PID you found by matching a name or path. The user runs T3 Code, Monocode and other agents on this machine, and your own process has this path in its arguments. Kill only a PID you captured when you started the process. `vp` doesn't pass a stop signal on to what it runs, so killing a background `vp run un serve` leaves the kernel alive: start a background kernel with `node` (see Running).
2. **The user's `~/.un`.** An installed Unblock keeps the user's spaces there: their extensions, settings and data. Never start a kernel or run a test against it. `vp run un` uses `.scratch/home`, and tests make their own home under `.scratch/tmp`. `node apps/cli/src/main.ts` without `UNBLOCK_HOME` uses `~/.un`, so always set it.
3. **The user's real apps.** T3 Code and Monocode on this machine and on the Mac hold real threads and automations, many of them for work. Read them only when asked, and never post, merge, run or delete anything in them. Never copy a work project's name into code, tests, docs or designs: example data uses personal projects only (unblock, monodrive, vorea, fsearch, bot-box, configs).
4. **Reference code.** `refs/src/` holds clones of T3 Code, OpenCode, Rune, opencode-rune (OpenCode's desktop app on Rune) and browse (agents driving the user's real browser), all MIT. It is gitignored: never commit it or import from it. When you port a file, keep its copyright notice and say in the file's header where it came from. Check the license before porting from anywhere else; Zed's host is GPL, so take ideas from it and never code.

## Done means everywhere

A change usually breaks by working where you tried it and nowhere else. Before you call it done, go through this list and say which entries the change touched:

- **Command, CLI, MCP, UI.** New behavior is a command. It is reachable from `un run`, and as an MCP tool when it is exposed to agents, before any button does.
- **Built in and third party.** If a built-in extension needed it, a space extension can use it too: it goes in `@unblock/sdk`.
- **Unload and reload.** What an extension registers goes through its Scope. Reload the extension, then delete it, and check that nothing it registered is left.
- **Failure paths.** A failing extension never takes down the kernel or another extension, and its last good version stays loaded.
- **Contracts.** Extensions in a user's space and the Rust client are written against the Schemas in `packages/contracts` and the JSON on the socket. Add fields; ask before renaming or removing one.
- **Themes.** A view names theme tokens, never a literal color, font or radius, so every theme applies to it.
- **Desktop and web.** A view uses only the view contract's nodes and services, so it runs in both builds of the app. The phone app is separate and minimal: it runs no views, so what a phone user needs is a command and a stream. A need the contract lacks becomes a slot, a token or a reusable node there, never a special case in the app and never a node that only wraps one feature crate.
- **Every provider.** Orchestration reads declared capabilities, never a provider's name.
- **Docs.** The README's `hello` example works as written. Run it again when the SDK or the CLI changes, and rewrite the part of `ARCHITECTURE.md` the change made wrong.

## Layout

- `packages/contracts` is Schemas only and depends on nothing but `effect`.
- `packages/sdk` is everything an extension may import.
- `packages/kernel` implements the SDK and must not import Node. It takes its file system, extension loader, SQL client, settings files, secret store, transport and HTTP server as services.
- `packages/client` speaks the protocol; the CLI and tests use it.
- `apps/cli` is the `un` binary and the only place wired to Node: the module hooks that load extensions, the Unix socket, the HTTP server on 127.0.0.1, the command line.
- `extensions/` holds built-in extensions. They never import `@unblock/kernel` (non-negotiable 1); Node and workspace packages are allowed. `extensions/threads` runs the ported orchestrator in its own data folder, keeps threads' worktrees in its `worktrees` folder, and defines the `threads/provider` point; an agent's extension imports `@unblock/extension-threads/Provider` to contribute to it. `extensions/agent-claude` contributes Claude Code through the ported Claude adapter, on the user's own `claude` program and sign-in. `extensions/machines` holds the `machines.*` commands, the `machines.access` and `machines.routes` streams and the `machines.listen` setting, and keeps every listener open (`src/listeners.ts`); it reaches the kernel through the SDK's `Machine` service with the `devices` capability. It defines the `machines/route` point in `src/Route.ts`, which it offers to space extensions as `@unblock/extension-machines/Route`, and probes for kernels in `src/probe.ts`. A route reports where it listens and what it sees and never gets the `devices` capability; `apps/cli/test/fixtures/loopback-route` is the worked example. `extensions/tailscale` is the first route: its settings are `tailscale.expose` and `tailscale.program`, it runs only the read-only `tailscale` calls in `src/route.ts` and none while exposure is off, and parses their output by hand in `src/tailnet.ts`.
- In `apps/cli`, the channel is `channel/` (the certificate made from the key, TLS options, one capped line), `NodeRemoteListener.ts` (the kernel's end) and `remote.ts` (the client's end, which checks the kernel's key before it writes anything). `identity.ts` keeps the kernel's and the client's keys under `<home>/identity/`, and `knownMachines.ts` the machines a home paired with, in `<home>/machines.json`.
- Packages ported from T3 Code, one per upstream package, each with its own `port.json`, `patches/` and `LICENSE-T3CODE`: `packages/orchestration-contracts` (upstream `packages/contracts`), `packages/orchestration-shared` (`packages/shared`, with its `Net.ts` and `hostClassification.ts`), `packages/tailscale` (`packages/tailscale`, whole, its serve code unused for now), `packages/provider-core` (`packages/provider-core`), `packages/provider-testing` (`packages/provider-testing`, test support), `packages/effect-acp`, `packages/effect-codex-app-server` and `packages/source-control-definitions` (so far only a stand-in or a single file each), and `packages/orchestration` (`apps/server/src`, whose `src/` mirrors upstream's paths so ported files' relative imports resolve unchanged). Where a ported file imports upstream code we don't port, a hand-written stand-in sits at the mirrored path, listed under `standins` in `port.json`. Dependencies point one way: contracts ← shared ← provider-core ← orchestration, and contracts ← shared ← tailscale; effect-acp, effect-codex-app-server and source-control-definitions depend only on `effect`, and provider-testing only on contracts and shared. Some of their files import `node:*`, so they are not kernel code.
- `packages/orchestration/src/host/` is hand-written, not ported: `OrchestrationRuntime.ts` composes the ported services into one layer for a host (it stands in for upstream's `runtimeLayer.ts`), builds the adapters a host hands it with the runtime's services, and keeps the set of adapters a host adds and withdraws while it runs (`Adapters`), `ThreadWorkspaces.ts` gives a new thread its project record and its own worktree and removes it again, `testing/ScriptedProvider.ts` is a provider adapter tests script, and `testing/liveClaude.ts` is the live Claude smoke run.
- `scripts/` holds repository tools, such as `port.ts` behind `vp run port`.
- `ARCHITECTURE.md` lists the packages and extensions still to come, with their dependency rules. Follow it when adding one.
- `assets/` holds the provider and brand icons the Paper prototype uses. Exported screens don't belong in the repo.
- `refs/src/` holds the reference clones (rule 4). Clone another reference there when a task needs it.

## Running

- `vp` (Vite+) runs every task, as in T3 Code. pnpm is underneath; don't call it directly. `vp i` installs the workspace. Node 22.20 or newer.
- `vp run un <arguments>` runs the CLI from source with its state in `.scratch/home`: `vp run un serve` starts a kernel, and `vp run un ext list`, `vp run un run <command> --input '<json>'` and `vp run un watch <stream> --input '<json>' [--after <sequence>]` talk to it. `watch` prints one JSON line per item.
- `vp run un serve` is for a person at a terminal. To run a kernel in the background, use `UNBLOCK_HOME=$PWD/.scratch/home node apps/cli/src/main.ts serve &`, keep `$!`, wait for the `Kernel listening` line, and `kill` that PID when you are done (rule 1).
- One kernel runs per home, and a second `serve` on the same home exits with an error. `vp run un ext list` tells you whether one is running. Use a kernel that is already there, and leave running what you didn't start.
- A dev kernel's space extensions go in `.scratch/home/spaces/default/extensions/<id>/`. To run threads without a real agent, copy `apps/cli/test/fixtures/scripted` there as `scripted`: it contributes an agent that does what its `scripted.*` commands say, importing what `threads` offers in its manifest's `offers`. Copy `extension.json` last.
- Pairing two dev homes: turn listening on in A with `vp run un run settings.set --input '{"id":"machines.listen","value":{"enabled":true,"host":"127.0.0.1","port":0}}'`, read the address from `machines.status`, make a code with `un pair [--level L]` there, and run `un connect <address> --as a` with B's `UNBLOCK_HOME`, giving the code on stdin (`echo <code> | …`) or in `UNBLOCK_PAIRING_CODE`. Then `un run --machine a …` (or `UNBLOCK_MACHINE=a`) talks to A; `run`, `watch`, `ext list`, `mcp`, `pair` and `approve` take `--machine`. `un connect <address> --request` asks instead, and `un approve [request --level L | --deny]` answers on A. Port 0 picks a new port at each start, so a saved address goes stale; use a fixed port to keep one, or run `un connect <new address>` from B with no code, which updates the address of a machine it already paired with (a code or `--request` pairs it again).
- Exposing a dev kernel through a route without a real tailnet: copy `apps/cli/test/fixtures/loopback-route` into the space as `loopback-route` (its `extension.json` last) and turn on `loopback-route.expose`, or put the fake `tailscale` first on PATH (`PATH=$PWD/apps/cli/test/fixtures/fake-tailscale:$PATH`), write its tailnet under `<home>/fake-tailscale/` (`status.json` with `Self.TailscaleIPs` `["127.0.0.1"]`; see `apps/cli/test/fakeTailscale.ts`) and turn on `tailscale.expose`. Never run the real `tailscale`, by hand or from a kernel under test: this computer's tailnet and Serve entries are real.
- `vp run port` ports upstream files and keeps them provable: `add <upstream path>… [--to <dir>]`, `verify`, `status --against <commit>`, `update <file>… --to <commit>`, and `patch <file> --reason "<why>"`. A package's `port.json` records each file's upstream path and commit, and its `patches/` holds the deliberate changes. Its `standins` are recorded the same way: `verify` checks they exist, and `status` reports when the upstream file a stand-in copies has changed. Its `renames` replace T3 Code's names with ours (`un`, `unblock`, `Unblock`) in every ported source file and file name; after changing a rule, `update` the files at their commit to regenerate them. After changing a ported file, record the change with `patch`; an unrecorded change fails `verify`. `patch` replaces the file's recorded reason, so a second change keeps the first reason in its own. `vp run check` runs `verify`, which needs the clone at `refs/src/t3code`, in this checkout or, from a worktree, in the main one: without it `verify` fails, unless `--skip-missing-clone` or `PORT_SKIP_MISSING_CLONE=1` says to skip.

## Verifying

- `vp run check` runs everything: format check, lint, typecheck and tests. Run it before you say a change is done. `vp check` without `run` is Vite+'s own command and only formats and lints; `vp check --fix` fixes what it can.
- While iterating, run `vp test run <file>` from the repo root, `vp run --filter @unblock/kernel test` for one package, and `vp run typecheck`.
- Tests run real `git` on scratch repositories with the developer's Git setup switched off: `vite.config.ts` gives them a scratch HOME and global config, no system config, no prompts, and a ceiling at `.scratch/` so a scratch folder never finds this repository (`scripts/gitIsolation.test.ts`). Never run `git` from a test without that environment, and never against this repository.
- `packages/kernel/test` drives the host with a stand-in loader over real folders. `apps/cli/test` starts a real kernel process and talks to its socket. Extend the second when a change touches loading, the protocol or the CLI. `apps/cli/test/threads.test.ts` drives threads end to end through the scripted agent in `apps/cli/test/fixtures/scripted`. `apps/cli/test/machines.test.ts` pairs real kernels and `un` processes on scratch homes, listening on port 0 with the address read from `machines.status`, and puts the relay in `relay.ts` between them; `channel.test.ts` runs the listener, TLS and keys in process. `apps/cli/test/tailscale.test.ts` runs the tailscale route and `un connect` by name end to end, each kernel with its own fake tailnet; `extensions/tailscale/test` covers the parsing and, on `TestClock`, the 30-second follower and the hint cache. Kernels in `apps/cli/test` find a fake `claude` and a fake `tailscale` first on PATH (`fakeClaude.ts`, `fakeTailscale.ts`), so no test starts Claude Code or reaches the real tailscaled; every test fails if a kernel ran `tailscale` with any call but the fake's four read-only ones.
- Tear (`@anomaly/tear`) generates inputs and action sequences and shrinks a failure to a replay token. `extensions/threads/test/threadRead.test.ts` is a property test that runs in Vitest; a failure prints `PBT_REPLAY=tpbt1_…`, which replays with `vp test run <file> -t '<name>$'`, and is saved in `.tear-failures/` to run first next time. `packages/kernel/test/Devices.tear.ts` is a model test of `Devices`, its connections going through `Remote.accept`, with two actions at a time on Tear's Effect scheduler; `vp run tear` runs it (part of `vp run check`) and needs Bun on PATH. Replay a failure with the `tear test … --replay tpbt1_…` line it prints; look further with `--seed N`, `--runs N` or `--schedule pct`, and record into `.scratch/` with `--record`. A Tear test counts only once it has been seen to fail on a planted bug: break the code in the working tree, see the failure and its token, replay it, restore.
- `node packages/orchestration/src/host/testing/liveClaude.ts` runs one real Claude Code turn and one approval through the orchestration runtime, on the user's own Claude login, in a scratch folder under `.scratch/tmp`. It is not part of `vp run check`; run it only when asked or when the Claude adapter's wiring changes.
- To see a change in the real thing, start a dev kernel, put an extension in its space folder and call it with `vp run un run`.
- Wait on what the kernel reports (`extension.watch`), never on time. Write an extension's `extension.json` last and wait for its `version`, so a reload that read half the files cannot satisfy the wait.
- Test behavior that can break: command dispatch, extension load and unload, contract decoding, orchestration decisions. Skip tests for types, wiring and copy. Extend an existing test before adding one. A bug fix's test fails before the fix, for the reason the bug describes. No sleeps, polling or wall-clock assertions; use `TestClock` or await a `Deferred`.
- A claim about a reference ("T3 Code does X") needs the file path under `refs/src/`.

## Conventions

- Effect 4 with namespace imports from subpaths: `import * as Effect from "effect/Effect"`. Services are `Context.Service` classes with a `layer`. `refs/src/t3code/docs/internals/02_effect-services.md` is the reference.
- Agent orchestration is ported from T3 Code's `apps/server/src/orchestration-v2`, file by file, and agents will carry upstream fixes over. Stay close to upstream because that keeps the carrying cheap, but closeness is a means, not a rule: change a ported file when our design or our naming needs it, and record the change so it stays visible. Keep the header that names the upstream path and commit, and port a file's tests with it. T3 Code's names don't ship: `scripts/upstreamNames.test.ts` fails on one outside the provenance headers, upstream links, references in docs and recorded data, and lists what it allows.
- Schemas are the contract. Wire, storage, CLI and MCP shapes all come from an Effect Schema, and ids are branded.
- An expected failure is a `Schema.TaggedError` whose `message` says what happened and, when the user can fix it, what to do: "The kernel isn't running. Start it with `un serve`." The CLI prints that line and no stack.
- Transports stay thin: decode, call one command, map errors.
- Complexity belongs at the boundary, in provider adapters and platform code. The kernel core and views stay simple.
- Inferred types over annotations, no `any` (the lint in `vite.config.ts` rejects it), and no comment by default.
- Packages export `src/*.ts` directly. There is no build step between packages.
- A file that is one named module or service, imported as a whole, is capitalized after it: `Command.ts` gives `Command.make`, `ExtensionHost.ts` gives `ExtensionHost.layer`. Everything else is lowercase: the Schemas in `packages/contracts`, entry points, scripts and helpers. Effect and T3 Code name files the same way.

## Pull requests

- Never commit or open a PR unless the user asks.
- Conventional commit titles in plain language, such as `feat(kernel): reload an extension when its files change`.
- The body states the problem, then the fix, then how it was verified.
- One request is one PR.

## Documentation

Most changes need no documentation. Agents can read the code. `ARCHITECTURE.md` holds the decisions that span packages; rewrite the part that changed instead of appending to it. Plans, research notes and scratch files stay out of the repo, in the gitignored `.scratch/`.

## Design

The UI is prototyped in the Paper file "Unblock". Its Components page is the source for the view contract's nodes, and its tokens are the default theme in `extensions/themes`. Use the real provider and brand icons from `assets/`, never drawn stand-ins.
