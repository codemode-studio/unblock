# Unblock

Unblock is a development environment for people who work through coding agents. Each machine runs a TypeScript kernel on Effect 4. The Rust desktop and web app, phone app, `un` CLI and MCP clients share one protocol. macOS and Linux come first. Windows is planned. Before writing code, read the relevant sections of [ARCHITECTURE.md](ARCHITECTURE.md) and ask before departing from the design. Start UI work with [DESIGN.md](DESIGN.md).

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

- **Commands and access.** Follow the action from the user's entry point to the command and back to the visible result. Exercise it through `un run` and, when exposed to agents, MCP. Check refused callers too. Derive choices from the capabilities providers and connectors declare. Check what happens when none qualify.
- **Built-ins and space extensions.** Grow the SDK for shared needs. Reload and delete the extension and check for leftover registrations. A failed reload must leave the last good version and other extensions working.
- **Contracts.** Space extensions and Rust clients depend on the Schemas and socket JSON. Add fields. Ask before removing or renaming one.
- **Views.** Find every place the user can do the same thing, including shortcuts and hand-built copies. Fix the shared component and move affected copies onto it. Use theme tokens and shared nodes on desktop and web. Extend the contract for missing capabilities. The phone runs no views and needs commands and streams.
- **Settings and scope.** Change a setting while the views that use it are open. Check they update in place. Give two spaces or machines different values, switch away and back, then clear the override. Check inheritance and isolation.
- **Recovery.** Test failure and the way back. Switch selections before a read returns and check that the old reply cannot replace the new selection. Disconnect during a write and check the result after reconnecting. A lost reply can hide a successful write. Retry automatically only if the command deduplicates requests, using the original id and input.
- **Speed.** Compare changes to startup, dispatch, protocol, streams, thread reads or the CLI against the preceding commit using the Namespace benchmark in `.github/workflows/bench.yml`. Use `only` for the affected scenarios. For desktop rendering, check frame times against 6.06 ms at 165 Hz. Fix or report regressions and flag missing measurements.
- **Docs.** Rerun the `hello` example in [docs/development.md](docs/development.md#try-an-extension) for SDK or CLI changes. Correct any guidance the change invalidates.

## Layout

- `packages/contracts/` holds Schemas and depends only on Effect. `packages/sdk/` defines the extension API.
- `packages/kernel/` implements the SDK without Node imports. Supply platform services at the boundary.
- `packages/client/` speaks the protocol. `apps/cli/` wires the kernel to Node and serves the CLI and MCP.
- `apps/app/` hosts Rune. The shell and extension views share controls from `apps/app/views/`. Keep feature behavior in the owning extension.
- `extensions/` holds built-ins. They may import Node and workspace packages, never `@unblock/kernel`.
- Packages with `port.json`, and `apps/app`, track upstream files and patches. Keep local orchestration glue in `packages/orchestration/src/host/`.
- `scripts/` owns repository tooling. `.github/workflows/` defines CI and the manual benchmark.

## Running

Use Node 22.20 or newer, Bun for Tear and Vite+ (`vp`) for all tasks. Install with `vp i --frozen-lockfile`. Packages export TypeScript directly.

- Check `vp run scratch list` first. Reuse a suitable kernel and leave it running. Otherwise choose an unused name and run `vp run scratch up <name> --scripted --fake-agents`. Scratch kernels keep the real `HOME`, so keep work inside the scratch folder.
- Use the printed export in a subshell, then try `vp run un status` and `vp run un run themes.list`. For a test repository, add `--repo` at startup and use `vp run scratch git <name> -- <args>` to isolate the user's Git settings.
- Finish with `vp run scratch down <name>` only for a kernel you created. It stops the kernel and deletes that scratch folder.
- Develop in this checkout. The user's daily build runs from a pinned checkout (`vp run stable path`). Leave it, its `.a` and `.b` slots and its kernel alone unless asked. It may instead be a download in `~/.local/share/unblock/app`; leave that alone too. Test the updater with `UNBLOCK_STABLE_DIR` and `UNBLOCK_HOME` under `.scratch/`, and a download in a container with `scripts/download/try.sh`.
- Read [apps/app/AGENTS.md](apps/app/AGENTS.md) before using `vp run dev`. It defaults to the real workspace and can start the stable kernel. Adding `--kernel` runs this checkout's kernel and can migrate storage one way. For verification use a scratch home. Existing view files reload in place. Rebuild for Rust or new view files. A failed reload leaves the previous view on screen.

## Verifying

- Run `vp run verify:desktop <journeys>` in a graphical session for desktop and thread integration changes. Name only the journeys the change touches: `threads`, `bots`, `terminal`, `browser`, `pages`, `media`, `models`, `gallery`, `page-comments`, `page-sizes`, `secrets`, `mcp-servers`, `agent-updates`, `sign-in`, `extensions`, `machines`, `pairing`, `citations`, `side-chats`, `subagents`, `automations`, `github-triggers` or `workflows`. Without a name it runs them all. Update the inspector steps when a flow changes. Check the screenshots and element trees for overflow even when the run passes. A fixture can prove layout. Use the scratch kernel to check command effects and persistence.
- For inbox and thread creation changes, run `vp run verify:inbox`. It drives the CLI and MCP against an isolated kernel, Git checkout, fake GitHub and scripted agent, then restarts offline and cleans up.
- For threads on linked machines, run `vp run verify:linked`. It links two isolated kernels and drives one real window through a thread on the other, a new thread placed there and that machine going away. A second pair of kernels then does the same for bots; run that part alone with `node scripts/verify-linked-bots.mjs`.
- For each run, check exit zero, `complete: true`, `revision` and `dirty` in the printed `.scratch/proof/` report. Verify the integrated change after combining work. Say which paths ran, which used fixtures and what remains unverified.
- Iterate with `vp test run <file>`, or `cargo test --locked <name>` in `apps/app`. When the change is finished, run `vp run check <your files and folders>` once. It checks them in a clean copy without anyone else's edits and runs only the tests they can break: the packages that read them, the CLI tests most likely to fail, Tear and the desktop app. A change without server code starts no kernel, and one without views or Rust compiles nothing.
- Never run the whole CLI suite for an ordinary change, and never export the tree or copy Cargo's builds by hand. `vp run check:all` is for changes to the test tooling, the lockfile or the kernel's core.
- `vp run check` takes its own turns, so don't wrap it in `scripts/heavy`. Agents share this machine: start any other heavy work through `scripts/heavy <kind> <command>`, with `suite` for window checks once `cargo build --locked --bin unblock` has run, `rust` for anything that compiles the desktop app and `alone` for benchmarks and frame times. Queue each step by itself. Run single files and filtered tests directly.
- While a job waits or runs, get on with the rest of the task. Never sit in a loop that polls it.
- Test the affected item at the boundary. A count across the whole window can pass when the wrong row updates. Use `apps/cli/test/` for real kernel loading, protocol and CLI behavior. Use `withShortFolder` for long Unix socket paths.
- Name the regression and extend existing coverage first. See the test fail for the intended reason on the original code before fixing a bug. For Tear, plant a bug, reproduce the failure with its replay token and restore the code.
- Skip tests that restate a type, implementation, incidental wording or another test. Use `TestClock`, a `Deferred` or an observed event instead of sleeps, polling or elapsed time. Write `extension.json` last and await its version on `extension.watch`.
- Reproduce a flake locally in the smallest affected suite before spending more CI time. Fix it or remove it. Never hide it with retries, skips or longer timeouts. Isolate cases that share a kernel so a timeout cannot strand the others.
- `apps/cli/test/budgets.test.ts` caps wire bytes and counts. Measure and explain any increase. Keep heavy imports off the startup path.

## Conventions

- Use Effect subpath namespaces, `Context.Service` with layers, branded ids and Schemas for wire, storage, CLI and MCP. Infer types. `vite.config.ts` enforces `typescript/no-explicit-any` in our code. Default to no comments.
- Keep platform and provider quirks in adapters. Transports decode, call one command and map errors. Expected failures use `Schema.TaggedError` with a plain message saying what happened and how to recover.
- A cached row must still act on the item it shows. Include data used by handlers in the cache key or version. Check selection and actions after inserting, removing or reordering rows.
- Use kebab-case paths, PascalCase module namespaces, `extensionId.camelCase` for commands, settings and streams, and `extensionId/kebab-case` for points.
- Preserve upstream paths in ports. Record edits with the patch command in `scripts/port.ts` and explain why. Keep upstream branding out of the product.

## CI

- Never keep a thread open for CI. Once the affected checks pass here and the push lands, report and end. Don't watch the run, wait for it or schedule a look at it.
- A push runs only what it can break since the last commit that passed, on x86_64. The whole suite runs on x86_64 and macOS once a release, before it publishes. Never add a job that runs it more often.
- Before a push, look once at the last finished run on `main` with `gh run list --workflow ci.yml --branch main --limit 5`. If an earlier change of yours broke it, put the fix in this push.
- Batch finished work into one push. Each push cancels the run before it, and runner time costs money.

## Pull requests

- Commit or open a PR only when asked. Use conventional titles such as `feat(kernel): reload an extension when its files change`.
- One request per PR. Describe the problem and fix, then give `## Proof` from the final head. For UI, runtime and CLI changes, show a recording or before and after screenshots. Host them in the user's R2 bucket and keep them out of Git. For backend changes, include end-to-end output. Explain any proof gap.

## Documentation

Most changes need no documentation. Agents can read the code. Rewrite cross-package decisions in `ARCHITECTURE.md` where they belong. Keep plans, research and scratch files in the ignored `.scratch/`. Keep feature inventories and file maps out of this guide.

[docs/site/](docs/site/) holds the user docs at codemode.studio/unblock/docs. They name the app's labels, commands and defaults, so correct the page in the same change that alters one. A new page also goes in `sidebar.json`. The website builds them from `main` once a day.

## Design

[DESIGN.md](DESIGN.md) is the source of truth. Paper is only a reference. Use tokens from `extensions/themes/` and real icons from `assets/`. Keep the [native catalog](apps/app/examples/components/) on the same helpers as the app. Regenerate app icon PNGs from their Icon Composer projects with `scripts/icons` on a Mac.
