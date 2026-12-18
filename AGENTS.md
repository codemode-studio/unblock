# Unblock

Unblock is a development environment for people who work through coding agents. Each machine runs a TypeScript kernel on Effect 4. The Rust desktop and web app, phone app, `un` CLI and MCP clients share one protocol. macOS and Linux come first. Windows is planned. Before writing code, read the relevant sections of [ARCHITECTURE.md](ARCHITECTURE.md) and ask before departing from the design.

## Non-negotiables

1. **Everything is an extension.** Even the window frame starts as a view. Use a Rust feature crate only for OS access or a measured performance problem. Views still place and configure it. Built-ins use the same SDK as space extensions. The kernel knows nothing about threads or inbox items.
2. **Agents are users too.** Define each action once as a command. The UI, CLI, MCP and automations call it under the caller's permissions. Clients hold no business logic.
3. **The user's setup stays theirs.** Each change an agent makes to the user's setup is a commit the user can inspect, undo or keep. Tie registrations to the extension's Scope so only its stored data survives removal.

## How we build

Go after big ideas with small, plain systems. Existing complexity isn't a reason to keep it, and impressive architecture isn't a reason to add it. Find the constraint that actually matters and build the least that makes the right behavior obvious. Think before cutting, and keep the scope to what was asked.

Treat these as defaults. When one gets in the way of the task, say which and why, and wait for a yes before working around it.

## Glossary

- **You** are the agent reading this file. The **user** is the person using Unblock.
- An **agent** is a coding agent using Unblock through a thread, the CLI or MCP. A **provider** is the harness behind its driver.
- A **thread** is one conversation with an agent. A **run** is one stretch of work in it.
- A **machine** runs a **kernel**, the process that owns state and hosts extensions. A **client** speaks its protocol.
- A **space** separates extensions, settings, accounts, threads and people. Older code may say profile.
- An **extension** is a folder named by its id with an `extension.json` and a TypeScript entry. An **extension point** is a typed registry others contribute to.
- A **command** defines an action. A **stream** delivers a snapshot followed by ordered changes.
- A **view** draws in a named **slot**, reads streams and settings, and calls commands. A **theme** supplies tokens for colors, fonts and radii.

## Sharp edges

1. **Killing by pattern.** Other agents and apps share this machine. Never use `pkill -f`, `killall` or a PID found by name or path. Stop a kernel with `un stop` on its own home. For anything else, stop only the process whose own PID you captured at launch. Killing its `vp` wrapper leaves it running.
2. **Live data.** The installed CLI defaults to `~/.un`. Never start a kernel or run tests there. Use a named scratch home below. Check inherited `UNBLOCK_HOME` before using `vp run un`, which otherwise defaults to `.scratch/home` and can reach real accounts.
3. **Real apps and accounts.** Read the user's T3 Code and Monocode data only when asked. Never post, merge, run or delete anything there. Use fake agents, GitHub and Tailscale in tests. Use personal examples such as unblock and monodrive, never work projects or real credentials.
4. **Reference code.** Cite paths under `refs/src/` for claims about upstream. Never commit or import those clones. Check licenses before porting, keep copyright and provenance headers and bring the tests. Take ideas only from Zed's GPL host.

## Done means everywhere

A change usually breaks by working where you tried it and nowhere else. Before you call it done, go through this list and say which entries the change touched:

- **Commands and access.** Exercise the command through `un run` and, when exposed to agents, MCP. Check refused callers too. Select providers by declared capabilities, never by name.
- **Built-ins and space extensions.** Grow the SDK for shared needs. Reload and delete the extension and check for leftover registrations. A failed reload must leave the last good version and other extensions working.
- **Contracts.** Space extensions and Rust clients depend on the Schemas and socket JSON. Add fields. Ask before removing or renaming one.
- **Views.** Use theme tokens and shared nodes and services on desktop and web. Extend the contract for missing capabilities. The phone runs no views and needs commands and streams.
- **Speed.** Compare changes to startup, dispatch, protocol, streams, thread reads or the CLI against the preceding commit using the Blacksmith benchmark in `.github/workflows/bench.yml`. Fix or report regressions. Flag missing measurements.
- **Docs.** Rerun the README's `hello` example for SDK or CLI changes. Correct any guidance the change invalidates.

## Layout

- `packages/contracts/` holds Schemas and depends only on Effect. `packages/sdk/` defines the extension API.
- `packages/kernel/` implements the SDK without Node imports. Supply platform services at the boundary.
- `packages/client/` speaks the protocol. `apps/cli/` wires the kernel to Node and serves the CLI and MCP.
- `extensions/` holds built-ins. They may import Node and workspace packages, never `@unblock/kernel`.
- Packages with `port.json` track upstream files and patches. Keep local orchestration glue in `packages/orchestration/src/host/`.
- `scripts/` owns repository tooling. `.github/workflows/` defines CI and the manual benchmark.

## Running

Use Node 22.20 or newer, Bun for Tear and Vite+ (`vp`) for all tasks. Install with `vp i --frozen-lockfile`. Packages export TypeScript directly.

- Check `vp run scratch list` first. Reuse a suitable kernel and leave it running. Otherwise choose an unused name and run `vp run scratch up <name> --scripted --fake-agents`. Scratch kernels keep the real `HOME`, so keep work inside the scratch folder.
- Use the printed export in a subshell, then try `vp run un status` and `vp run un run themes.list`. For a test repository, add `--repo` at startup and use `vp run scratch git <name> -- <args>` to isolate the user's Git settings.
- Finish with `vp run scratch down <name>` only for a kernel you created. It stops the kernel and deletes that scratch folder.
- Develop in this checkout. The user's own Unblock runs on `~/.un` from a pinned checkout (`vp run stable path`), updated from release tags by its `updater` extension or pinned with `vp run stable pin`. Leave that checkout, its `.a` and `.b` slots and its kernel alone unless asked; test the updater with `UNBLOCK_STABLE_DIR` and `UNBLOCK_HOME` under `.scratch/`.
- `vp run dev` opens this checkout's desktop on the user's real workspace, as a client of the kernel that already runs there, and reloads a view when its file changes. Read [apps/app/AGENTS.md](apps/app/AGENTS.md) before using it or `--kernel`.

## Verifying

- Run `vp run verify:desktop` in a graphical session for desktop and thread integration changes. It checks the Rune window against an isolated kernel and records screenshots and CLI results in `.scratch/proof/`. See [apps/app/AGENTS.md](apps/app/AGENTS.md) for fixture checks.
- For inbox and thread creation changes, run `vp run verify:inbox`. It drives the CLI and MCP against an isolated kernel, Git checkout, fake GitHub and scripted agent, then restarts offline and cleans up. Check `complete` and the revision in the printed `.scratch/proof/` JSON.
- Iterate with `vp test run <file>`. Run `vp run check` before calling a change done. It covers format, lint, types, tests, port-only tests when needed, Tear, port verification and the desktop crate's Clippy and tests. Timing runs separately.
- Test behavior at the boundary. Use `apps/cli/test/` for real kernel loading, protocol and CLI behavior. Use `withShortFolder` for Unix sockets that would exceed the platform path limit.
- Name the regression and extend existing coverage first. See the test fail for the intended reason on the original code before fixing a bug. For Tear, plant a bug, reproduce the failure with its replay token and restore the code.
- Skip tests that restate a type, implementation, incidental wording or another test. Use `TestClock`, a `Deferred` or an observed event instead of sleeps, polling or elapsed time. Write `extension.json` last and await its version on `extension.watch`.
- Fix a flaky test when found or remove it. Never hide it with retries, skips or longer timeouts. Isolate cases that share a kernel so a timeout cannot strand the others.
- `apps/cli/test/budgets.test.ts` caps wire bytes and counts. Measure and explain any increase. Keep heavy imports off the startup path.

## Conventions

- Use Effect subpath namespaces, `Context.Service` with layers, branded ids and Schemas for wire, storage, CLI and MCP. Infer types. `vite.config.ts` enforces `typescript/no-explicit-any` in our code. Default to no comments.
- Keep platform and provider quirks in adapters. Transports decode, call one command and map errors. Expected failures use `Schema.TaggedError` with a plain message saying what happened and how to recover.
- Use kebab-case paths, PascalCase module namespaces, `extensionId.camelCase` for commands, settings and streams, and `extensionId/kebab-case` for points.
- Preserve upstream paths in ports. Record edits with the patch command in `scripts/port.ts` and explain why. Keep upstream branding out of the product.

## Pull requests

- Commit or open a PR only when asked. Use conventional titles such as `feat(kernel): reload an extension when its files change`.
- One request per PR. Describe the problem, fix and verification. Host before and after images and short motion clips in the user's R2 bucket, never in Git.

## Documentation

Most changes need no documentation. Agents can read the code. Rewrite cross-package decisions in `ARCHITECTURE.md` where they belong. Keep plans, research and scratch files in the ignored `.scratch/`. Keep feature inventories and file maps out of this guide.

## Design

Read [DESIGN.md](DESIGN.md) before views, Paper screens or prototypes. Use Unblock's Components page in Paper, tokens from `extensions/themes/` and real icons from `assets/`. Regenerate app icon PNGs from their Icon Composer projects with `scripts/icons` on a Mac.
