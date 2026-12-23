# Architecture

Start in [`extensions/`](extensions/). A window, the `un` CLI, an agent over MCP and an automation can all use the same feature under their own permissions. Put the action in a command and publish the state clients need as a stream. The kernel keeps running when the last window closes.

[Workspace layout](#workspace-layout) · [Choosing a layer](#choosing-a-layer) · [Where new code goes](#where-new-code-goes) · [Dependencies and guardrails](#dependencies-and-guardrails)

## Workspace layout

Start with the feature, then follow its dependencies only as far as the change requires. [`pnpm-workspace.yaml`](pnpm-workspace.yaml) defines the workspace. Packages export TypeScript directly.

### `extensions/`

Built-ins use the same SDK as extensions in a user's space. A folder's name is its id. The host reads `extension.json` before running the entry, normally `src/index.ts`. A space can replace a built-in by id.

| Extension                                                                                                            | Owns                                                                                 | Integration point                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [threads](extensions/threads/)                                                                                       | Conversations, runs, delegation, worktrees, checkpoints, handoff and the sidebar     | Runs the orchestrator and defines `threads/provider`                                                                                                                                          |
| [agent-claude](extensions/agent-claude/), [agent-codex](extensions/agent-codex/), [agent-acp](extensions/agent-acp/) | Provider sessions, model selection and agent capabilities                            | Contribute drivers to `threads/provider`                                                                                                                                                      |
| [agent-grok](extensions/agent-grok/), [agent-antigravity](extensions/agent-antigravity/)                             | Grok Build and Antigravity sessions over ACP, on their own sign-ins                  | Contribute drivers to `threads/provider`                                                                                                                                                      |
| [projects](extensions/projects/)                                                                                     | Project folders, file access and repository discovery                                | Defines `projects/store`, implemented by `threads`                                                                                                                                            |
| [git](extensions/git/)                                                                                               | Local Git operations and folder access                                               | Offers `git/checkouts` to other extensions                                                                                                                                                    |
| [source-control](extensions/source-control/), [github](extensions/github/)                                           | Host selection, accounts, issues, pull requests and checks                           | GitHub implements `source-control/provider`                                                                                                                                                   |
| [inbox](extensions/inbox/)                                                                                           | Refresh, local marks, automation triggers and starting a linked thread               | `source-control` contributes to `inbox/source`; `inbox.item` contributes to `automations/trigger`                                                                                             |
| [automations](extensions/automations/), [workflows](extensions/workflows/)                                           | Automations decide when work starts. Workflows resume a sequence of steps            | `automations/trigger` for schedules and events, workflow definitions in space extensions                                                                                                      |
| [bots](extensions/bots/)                                                                                             | Named persistent agents, editable memory folders, bot messaging, coding threads      | Owns chat threads via `threads.create` `owner` and runs routines through `automations`                                                                                                        |
| [events](extensions/events/)                                                                                         | A persistent event bus for the space, with topic wildcards and live streams          | Contributes published events to `automations/trigger`                                                                                                                                         |
| [machines](extensions/machines/), [tailscale](extensions/tailscale/)                                                 | Listeners, pairing, links and discovery                                              | Tailscale contributes addresses to `machines/route`                                                                                                                                           |
| [ssh](extensions/ssh/)                                                                                               | Machines set up over the user's own SSH, and the forwards that reach them            | Installs a release there, then links to it through `Machine.Links`                                                                                                                            |
| [mcp-servers](extensions/mcp-servers/)                                                                               | The user's external tools, credentials and per-thread sessions                       | Brokers stdio and HTTP servers for eligible threads                                                                                                                                           |
| [browser](extensions/browser/)                                                                                       | Each thread's browser tabs, headless Chromium CDP interaction, and the Browser panel | Agents inspect and drive isolated per-thread pages via `browser.snapshot`, `browser.act`, `browser.screenshot`, and `browser.eval`; desktop tabs also report state via `browser.reportStatus` |
| [terminal](extensions/terminal/)                                                                                     | Shells, replay, watchers and control                                                 | Starts its own `@opencode/pty` daemon on demand                                                                                                                                               |
| [extensions](extensions/extensions/), [settings](extensions/settings/), [themes](extensions/themes/)                 | Changes to the user's setup                                                          | Record and undo edits, resolve preferences and theme tokens                                                                                                                                   |
| [spaces](extensions/spaces/)                                                                                         | The spaces on this machine, and which one each kernel serves                         | Lists, creates, updates and removes spaces through `spaces.*` commands                                                                                                                        |
| [shortcuts](extensions/shortcuts/)                                                                                   | Keyboard shortcuts: T3 Code's defaults and the rules saved over them                 | Keeps rules in the `shortcuts.rules` setting and streams the resolved list to clients                                                                                                         |
| [updater](extensions/updater/)                                                                                       | The stable checkout's version and its updates from release tags                      | Runs `scripts/stable.ts` to check, build beside the running version and switch at restart                                                                                                     |
| [import](extensions/import/)                                                                                         | Projects, conversations and schedules brought in from other coding tools             | Defines `import/source`, with sources for T3 Code, Claude Code and Codex                                                                                                                      |

### `packages/`

| Package                                                                                                                                                                                                                                      | Responsibility                                                         | Boundary                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [contracts](packages/contracts/src/)                                                                                                                                                                                                         | Shared Schemas for callers, commands, streams and RPCs                 | Depends only on Effect                                                                   |
| [sdk](packages/sdk/src/)                                                                                                                                                                                                                     | Services and types extension authors use                               | Depends on contracts. No host implementation                                             |
| [kernel](packages/kernel/src/)                                                                                                                                                                                                               | Extension lifecycle, registry, dispatch, storage and access checks     | Implements the SDK without Node imports or feature knowledge                             |
| [client](packages/client/src/)                                                                                                                                                                                                               | Protocol client and subscriptions                                      | Can talk to a running kernel without loading it                                          |
| [orchestration](packages/orchestration/), [orchestration-contracts](packages/orchestration-contracts/), [orchestration-shared](packages/orchestration-shared/), [orchestration-client-runtime](packages/orchestration-client-runtime/)       | T3 Code's event log, projections, thread formats and client operations | Local integration lives in [`orchestration/src/host/`](packages/orchestration/src/host/) |
| [provider-core](packages/provider-core/), [provider-fx](packages/provider-fx/)                                                                                                                                                               | Common driver interfaces and runtime                                   | Provider-specific behavior stays in adapters                                             |
| [effect-acp](packages/effect-acp/), [provider-acp](packages/provider-acp/), [provider-acp-registry](packages/provider-acp-registry/), [provider-kiro](packages/provider-kiro/), [effect-codex-app-server](packages/effect-codex-app-server/) | Provider protocols, discovery and integrations                         | Detecting an ACP program must not start it before the user enables it                    |
| [source-control-core](packages/source-control-core/), [source-control-definitions](packages/source-control-definitions/), [source-control-github](packages/source-control-github/), [tailscale](packages/tailscale/)                         | Code host and network integrations                                     | Extensions select the account, route and caller policy                                   |

### `apps/` and `scripts/`

[`apps/cli/`](apps/cli/src/) is both the Node host and a client. [`serve.ts`](apps/cli/src/serve.ts) builds the kernel's Effect layers. [`cli.ts`](apps/cli/src/cli.ts) and [`mcp.ts`](apps/cli/src/mcp.ts) adapt requests to the protocol. Keep server imports off the client startup path.

[`scripts/`](scripts/) owns development tooling, including isolated kernels, port verification and benchmarks. The [desktop app](apps/app/) uses Rune. Its [view model](#views) keeps business logic in extensions. Web and phone clients are planned.

## Choosing a layer

Use the first row that fits. A feature can span layers when each has a distinct job.

| Change                                  | Start here                                                              | Example                                          |
| --------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------ |
| Add behavior a user or agent can invoke | An existing or new extension                                            | `inbox.startThread` creates and links a thread   |
| Let another extension supply behavior   | A typed extension point in the consuming feature                        | The inbox accepts sources without knowing GitHub |
| Add a facility every extension needs    | A service in `packages/sdk` and its implementation in `packages/kernel` | The store isolates each extension's collections  |
| Change how clients reach the kernel     | `packages/contracts`, `packages/client` and the transport adapters      | Resume a subscription after a disconnect         |

An extension point has a public, frozen descriptor and a private implementation. Select a contribution by declared capability. Only the point owner and the contributor can access its implementation unless the owner explicitly offers a service. The kernel alone dispatches registered commands and streams. A built-in lists modules that other extensions can import in its manifest's `offers` field.

### Creating an extension

Use [the built-in template](extensions/extensions/src/template.ts) to try a command without changing a workspace package. In a named scratch kernel with its printed environment exported, run the following at full access. See [Running](AGENTS.md#running) for isolation and cleanup.

```sh
vp run un run extensions.create --input '{"id":"greeting"}'
vp run un run extensions.check --input '{"id":"greeting"}'
vp run un run greeting.hello --input '{"name":"Ana"}'
vp run un run extensions.commit --input '{"id":"greeting","title":"Add a greeting"}'
```

The generated command returns `"Hello, Ana"`. To customize it, edit `src/index.ts` in the folder returned by `extensions.create` before checking and recording it. Files go live on save. Each agent change belongs in a separate commit in the space's extension repository so the user can inspect, keep or undo it. See [Writing an extension](docs/writing-an-extension.md) for the full authoring guide (and [the README](README.md#development) for a minimal command example).

### Views

The desktop bundles its [shell](apps/app/views/shell/) and [thread views](extensions/threads/views/) in separate `rune-psychoscript` VMs. The shared [kit](apps/app/views/) builds Rune elements. The host places icons and slots such as `sidebar.thread-row` using the [view contract](packages/contracts/src/view.ts). A built-in's top-level `views/` belongs to the desktop bundle. Rebuild the app after changing it. Editing those files leaves the running kernel extension alone. Space extensions can declare local settings views under `views/` and SVG icons under `icons/`. The desktop loads those assets on demand and renders each contributed view in an isolated VM with display metadata only. Declarative settings remain available when the view cannot load.

The [desktop client](apps/app/src/kernel.rs) runs `un serve --ensure` on its connection worker. The CLI serializes launches per home and space, reusing the local kernel or starting it detached. Closing the window leaves runs alive. The desktop keeps navigation IDs and panel layout in the space’s private `desktop.json`. Each launch reconciles that selection against fresh data. A refused connection to a stale socket can trigger a restart. Removing the socket during a deliberate stop leaves the open window offline. Explicit `--kernel-socket PATH` only attaches to that socket and, with `--session FILE`, keeps that window's navigation and drafts in a file of its own. Use `--fixture` for [visual tests](apps/app/fixtures/). Release builds draw the views built into the binary. A debug build started with `UNBLOCK_DEV_VIEWS` naming a checkout reads them from there and loads an edited view in place: a view that fails to load keeps running as it was, and a loaded one opens a new connection to the kernel and restores the window's session.

The shell follows `threads.sidebar`. The selected thread follows `threads.thread` and invokes commands on the same connection. Reconnect by requesting fresh snapshots. A lost reply leaves the outcome of a command unknown, so never replay it automatically.

The home kernel will supply views, layout and theme for a window. Remote machines supply data. The smaller Expo phone app uses the same protocol and native encrypted channel with its own screens.

| Client layer       | When to use it                              | What belongs there                                                                                         |
| ------------------ | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Extension view     | Default, including the window frame         | JavaScript running in `rune-psychoscript`, composing nodes, reading streams and settings, calling commands |
| Rust feature crate | OS access or a measured performance problem | Native work such as a virtualized timeline. A view still places and configures it                          |
| Shared crate       | Several features need the same facility     | Reusable rendering, input or storage primitives. Feature crates never depend on one another                |

The app provides the `window` slot. The shell fills it and exposes smaller slots. A view can fill a compatible slot or replace a whole view by id. Keep files, processes, network and secrets behind commands. Generate types, documentation and Rust decoders from one additive view contract. Every extension will ship a `locales/` folder and be able to contribute options or custom sections to the Settings modal; see [Writing an extension](docs/writing-an-extension.md).

A view names the shortcut commands it handles while it is on screen. The app follows `shortcuts.bindings`, finds the command a key is bound to and runs the newest view that names it. Conditions such as `terminalFocus` come from the views too, so the app knows no feature. Shortcut labels and the command palette read the same list.

Cache renders by version and keep the last good drawing on failure. Native nodes own focus, motion and long lists. Preserve the timeline's scroll anchor during streaming, folding, pagination and reconnects. Keep drafts and selection local. The kernel decides how messages enter a run.

### Themes

A theme supplies light or dark variants or both. Resolve fallbacks before drawing so every view gets complete colors, fonts and radii. The app draws the shadow for each named elevation. A window follows `themes.resolved`, so a theme that changes redraws it in place. On Omarchy, the themes extension offers the desktop's look as `themes.omarchy` and replaces it on each switch. Add a reusable node, slot or token when the contract falls short. See [DESIGN.md](DESIGN.md).

## Where new code goes

| Adding or changing                     | Start with                                                                                 | Follow it to                                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| A command, including an MCP tool       | [`Command.make` and `Command.handle`](packages/sdk/src/command.ts) in the owning extension | [Inbox commands](extensions/inbox/src/index.ts) for input, output, exposure and caller checks                                              |
| Live state                             | [`Stream.make` and `Stream.handle`](packages/sdk/src/stream.ts)                            | [Thread stream](extensions/threads/src/thread-stream.ts) for snapshot, sequence and resume                                                 |
| An extension point                     | [`ExtensionPoint.make`](packages/sdk/src/extension-point.ts) in the consumer               | [Inbox source contract](extensions/inbox/src/source.ts) and [its code host implementation](extensions/source-control/src/inbox.ts)         |
| A preference or secret                 | [`Setting`](packages/sdk/src/setting.ts) or [`Secrets`](packages/sdk/src/secrets.ts)       | [Kernel settings](packages/kernel/src/settings.ts) and [Node secret storage](apps/cli/src/file-secret-store.ts)                            |
| An agent or model capability           | [Thread provider contract](extensions/threads/src/provider.ts)                             | The agent extension and its driver. For process variables see [the environment point](extensions/threads/src/environment.ts)               |
| A provider for issues or pull requests | [Code host contract](extensions/source-control/src/provider.ts)                            | [GitHub](extensions/github/src/index.ts) and [account selection](extensions/source-control/src/accounts.ts)                                |
| A new way to start work                | [Trigger contract](extensions/automations/src/trigger.ts)                                  | [Thread completion trigger](extensions/automations/src/thread-finished.ts) or [workflow definitions](extensions/workflows/src/workflow.ts) |
| A way to reach another machine         | [Route contract](extensions/machines/src/route.ts)                                         | [Listeners](extensions/machines/src/listeners.ts) and [the Node adapter](apps/cli/src/node-remote-listener.ts)                             |
| A local or remote transport            | [Fixed RPC group](packages/contracts/src/rpc.ts)                                           | [Dispatch](packages/kernel/src/rpc.ts), [client](packages/client/src/index.ts) and [host](apps/cli/src/serve.ts)                           |
| A regression test                      | The package that owns the behavior                                                         | [CLI integration tests](apps/cli/test/) when real loading, permissions, persistence or transport matters                                   |

### Following a command through the system

Consider [`inbox.startThread`](extensions/inbox/src/index.ts). The same path serves the CLI, a future window and an eligible agent.

1. The transport decodes the request. The kernel resolves the caller, checks exposure and access, then invokes the handler.
2. The inbox checks that the chosen checkout matches the item's repository and account. It calls `threads.create` at the caller's level and links the stored issue or pull request URL.
3. If linking fails, return the new thread id and the link error. The caller can retry just the link. Starting preserves the item's marks and sends no message.
4. The inbox derives active thread links on list. A local change needs no network refresh. The [end-to-end check](scripts/verify-inbox.ts) exercises CLI and MCP against a real kernel, then restarts offline.

Keep the same ownership on refresh. The source groups repositories by account. The inbox owns seen, done and snoozed state. Missing results from a failed account, unreadable repository or truncated search cannot establish that an item closed. Background searches and pull request watches share a budget of 20 reads per minute per account.

### Streams and recovery

[`KernelRpcs`](packages/contracts/src/rpc.ts) uses newline-delimited JSON-RPC 2.0 over a Unix socket or an encrypted WebSocket. Start with `kernel.hello` to check protocol version, identity, caller and startup state. Request Schemas only when needed. Keep wire changes additive.

`scratch up` sets `UNBLOCK_TEST_KERNEL=1` on the kernel. Its `kernel.hello` reply includes `testKernel: true` so clients launched from any shell can identify the test session. This flag only labels the connection and grants no permissions.

A subscriber applies a snapshot, then ordered changes. Resume with `after` set to the last sequence applied. Send a new snapshot whenever continuity is uncertain, including after a restart for an in-memory sequence. Hold at most 256 events for a subscriber that stops reading, then replace them with a fresh snapshot. A connection from another machine has up to eight chunks of a stream on their way at once.

| Data                    | Owner                                                                                                                         | Recovery rule                                                                                                                                                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Thread list and sidebar | [Shell](extensions/threads/src/shell-stream.ts) and [sidebar](extensions/threads/src/sidebar.ts)                              | Bound the initial list, page older settled threads and compute attention in the kernel. Clients compute elapsed time                                                                                                 |
| Conversation            | [Thread stream](extensions/threads/src/thread-stream.ts)                                                                      | Replay gaps up to 128 events or 1 MiB. Otherwise replace the snapshot                                                                                                                                                |
| Streaming answer        | [Assistant text hub](packages/orchestration/src/host/assistant-text-hub.ts)                                                   | Live deltas repeat the durable sequence. Apply only at the expected offset. Store first text, rewrites and final text. Flush dirty text every 30 seconds, on eviction and before shutdown. A crash can lose the tail |
| Terminal                | [Terminal extension](extensions/terminal/)                                                                                    | Replay bytes from an offset or redraw if the gap exceeds the daemon's buffer. Many watchers can attach, one controls input and size. An ended watcher can resume until 256 later ones have ended                     |
| Stored state            | [Store](packages/kernel/src/store.ts) and [orchestration maintenance](packages/orchestration/src/host/storage-maintenance.ts) | Use namespaced collections for extensions. Keep orchestration's event log and projections separate. Protect live forks and pending work during cleanup. Event pruning defaults off                                   |

### Work that outlives the caller

- **Thread.** Retry `threads.send` with the original message id and input to recover its receipt, and `threads.create` with its `requestId` to get the thread and worktree it already made. Changed input with the same id fails. Steer when supported or queue. Claim only the sender's finished uploads. Follow the run across continuations with `threads.wait`. A typed result requires its own turn.
- **Delegation.** Share the parent's folder or start a worktree from its commit. Deliver completion once to the waiting call or wake the parent. Limit delegation to two levels and eight concurrent tasks per thread. Cancellation and reduced permissions propagate to children.
- **Automation.** Persist the next due time. After sleep, run at most once within the grace period. Allow one active run per automation and four across the machine by default. The webhook server accepts 64 connections and handles 16 requests at once, with 10 seconds for headers and 30 seconds per request. Limit follow-ups to one generation. Resume a thread action with its message id. Fail an interrupted command action because repeating it could duplicate side effects.
- **Workflow.** Schedule it through automations. Replay the body using named steps as journal keys. Completed steps reuse stored results. Interrupted steps can repeat. Pause failures by default. Only a person can answer a question. Use signals between runs and refuse recursive `workflows.*` calls. Keep results and workflow payloads within 32,000 characters each.
- **Handoff.** [Thread moves](packages/orchestration/src/host/thread-moves.ts) lock the idle source before sending history, attachments and Git changes. Record `confirmingImport` before import can arrive. The destination deduplicates by link, thread and move id. After a lost reply, keep the source read-only until the destination confirms import or cancellation. Force can leave two live copies. Retain the source worktree until explicit discard.

### Kernel lifecycle

Allow 30 seconds each for module import and activation. Import extensions concurrently at startup and serialize activation. A timeout stops the host waiting for an import. Node can still finish evaluating the module. No timeout fires while extension code blocks the main thread, so a watchdog thread kills a kernel that stays blocked for 30 seconds, and its runs stop with it. Set `UNBLOCK_STALL_LIMIT` in seconds, or `0` to turn the watchdog off under a debugger. It names the extension from the import, activation or unload in progress, or from the blocked call stack. The next start turns a blamed space extension off and shows why until someone turns it on again. A built-in or unnamed stall only restarts. Tie registrations, credentials, subscriptions and child processes to their owning Effect Scope. Reload just the changed extension. Keep the last working version on failure. Unloading releases resources while stored data survives.

The CLI supplies the host with required extensions and built-in dependencies. Space extensions declare dependencies in `extension.json` through `requires`. The host persists disabled IDs per space, skips loading disabled extensions and refuses to disable dependencies still in use. Clients follow `extension.watch` for availability and which extensions can be disabled.

During startup, serve hello, status, stop and extension discovery immediately. Hold command, stream and MCP requests until loading finishes, then check authority. Bound waiting requests and fail them if the kernel stops.

Run `un stop` against the kernel's own home. The [local socket adapter](apps/cli/src/local-socket-server.ts) borrows Effect's connection handling (see [license](apps/cli/LICENSE-EFFECT)) because `NodeSocketServer.make` keeps the listener and live sockets private. Drop stalled connections before the protocol waits for writes. Stop listening before disconnecting the remaining clients, so `un stop` can safely check the socket. The [stop](apps/cli/test/kernel-stop.test.ts) and [lifecycle](apps/cli/test/lifecycle.test.ts) tests cover these cases. Unload extensions in reverse load order. A second termination signal or 60 seconds forces a failed exit with diagnostics.

## Dependencies and guardrails

Arrows show the direction of imports. The CLI hosts the kernel and can also act as a client. The host loads extensions at runtime. Neither the kernel nor its protocol imports a feature.

```mermaid
flowchart TD
    CLI["apps/cli"] --> Client["packages/client"]
    CLI --> Kernel["packages/kernel"]
    CLI --> SDK["packages/sdk"]
    Extensions["extensions/*"] --> SDK
    Extensions --> Features["Orchestration, providers and integrations"]
    Extensions --> Contracts["packages/contracts"]
    Kernel --> SDK
    Kernel --> Contracts
    Client --> Contracts
    SDK --> Contracts
    Contracts --> Effect["Effect 4"]
```

### Automated checks

Run `vp run check` before handing back a change. [The root scripts](package.json) and [CI](.github/workflows/ci.yml) define the checks.

| Check                                                                                                             | What it protects                                                                                     |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| [Format and lint](vite.config.ts), typecheck                                                                      | Conventions and package contracts. The lint rules reject explicit `any` in our code                  |
| [Extension host](packages/kernel/test/extension-host.test.ts) and [CLI integration](apps/cli/test/kernel.test.ts) | Activation, scoped cleanup, reload and behavior across process boundaries                            |
| [Wire budgets](apps/cli/test/budgets.test.ts)                                                                     | Bytes and item counts on real kernel responses. Explain a raised ceiling in the change that needs it |
| [Tear schedules](packages/kernel/test/devices.tear.ts)                                                            | Concurrent device, link and thread-move operations. Reproduce a failure with its replay token        |
| [Port verification](scripts/port.ts) and [conditional upstream tests](scripts/port-tests.ts)                      | Reproduce ported files and run the upstream suites affected by a change                              |

Timing runs separately. Compare against the preceding commit with the [Blacksmith benchmark](.github/workflows/bench.yml) for changes to startup, dispatch, protocol, streams, thread reads or CLI performance. Report missing measurements. Keep wall-clock assertions out of tests.

### Rules to check in review

**Authority.** Every transport sets a ceiling. A caller can narrow it. Check access again at execution and subscription. Ownership, exposure and person-only rules still apply.

| Caller level                       | Highest command access |
| ---------------------------------- | ---------------------- |
| `read-only` or `approval-required` | `read`                 |
| `auto-accept-edits`                | `write`                |
| `auto`                             | `destructive`          |
| `full-access`                      | `admin`                |

- **Agents.** A session credential narrows MCP and `un` in the thread's shell. Reject revoked credentials. Agents can read other threads but generally change only their own. They can start threads and automations anywhere on the machine at or below their own level, and change automations within it. They can message, interrupt and answer delegated tasks. They cannot approve themselves, wait on themselves or raise their authority. A thread agent can list its project's inbox items only.
- **MCP.** Commands exposed to agents or links take object inputs and ids up to 64 characters. Honor a client's request for deferred tools. For external servers, require a full-access person to configure offers. Default to none. Below `auto` trust only the person's read-only list. Bound each per-thread session and include connection time in call deadlines. Programs that Claude Code's own config names as servers start on first use through [`McpGateway`](packages/orchestration/src/mcp/McpGateway.ts), whose loopback routes answer only the session they were made for.
- **Unattended work.** SDK `Calls` stamps the extension id and refuses admin operations for bots and automations. Command actions require `acceptsAutomations`. Keep trigger data and other people's review text out of instructions. A workflow's access mode limits its calls and agents. Its TypeScript runs as the OS user.
- **Local trust.** The local socket normally represents the user at full access. Only a local person at that level can stop the kernel. In-process extensions and provider tools can reach the user's files and socket. A process can unset its thread credential. Treat those programs as trusted code.
- **Secrets.** Mark direct secret fields in settings or use named secrets. A headless kernel needs private files that work with a locked keychain. Clients should use platform secure storage. Redact declared values and each session's own credential across sessions before persistence and streaming. A secret split across live chunks can still leak.

**Files and accounts.** A project can contain multiple repositories. Removing a project keeps its folder and fails while it has threads. Resolve paths and symlinks inside the allowed folder. Keep Git metadata out of file edits and protect the kernel home. Limit agent file access to its thread's folder. Repository scripts need a person's approval of the exact command.

- Respect the user's Git identity, helpers and hooks subject to shell permissions. Use a separate identity with hooks and signing disabled for bookkeeping. Checkpoints under `refs/un/` capture non-ignored untracked files too. A mirror push can publish them.
- Remove only Unblock worktrees with no other thread using them. Require explicit discard for uncommitted changes or unique commits. Ignored files disappear with a removed worktree even without that flag.
- Resolve accounts by repository, host, then active CLI login. Bind saved tokens to their named login. Fail a missing explicit choice and give the agent a signed-out environment. Never switch global accounts. Refuse ambiguous host claims or inconsistent remotes. Link pull requests only from the thread's repository.
- Generating text from a diff sends code to a provider. Require an explicit request and the configured `textFromCode` writer with no file or command tools. Run outside the checkout and return a draft for a separate action.

**Machines.** Remote listening defaults off. Clients connect directly over routes the user controls. No Unblock relay. Use TLS 1.3 inside the WebSocket with X25519MLKEM768 and pinned Ed25519 identities. Discovery hints convey no trust. Pair clients by approval or single-use fingerprint-bound code. One pairing link carries the code and every address another machine can dial, and Share, `un pair`, `un connect -` and `un link -` all use it. Keep it out of command lines. Dial the addresses best first and start the next when one is silent for a quarter second. Only the first to prove its key gets the opening, so a code or a call goes to one address. Refuse connections if the device store is unsafe. Close a connection that sends a request line over 1 MiB. A device paired by an agent acts as an agent. Narrowing or forgetting a device ends its connections and what the agents of its threads are watching. Revoking a thread's credential ends its streams too. A machine that was away when it was unlinked is asked again for thirty days. The request names the pairing it ends, so it can never end a later one. A failed listener is tried again every few seconds, since a port or a network can come back after the kernel started.

- A kernel link is one-way. Only a local person at full access can issue a linkable invitation or manage links. With an explicit level that permits links, one invitation can pair a client or link a machine. The recipient chooses the connection when redeeming the code. Either use consumes the same invitation. Explicit client and link codes stay restricted to that use. Omitted levels, device-bound invitations without an explicit kind and `auto` issue client codes only. Recheck the grant on every call, prohibit chaining and preserve the origin on descendants. A thread's agent stays a thread's agent there, under a thread id scoped to the link, and the link's fence decides which threads it may change. A lost response can mean a remote command ran. Check before retrying.
- **Limited links can read every conversation and its tool output.** Below full access, cap calls at `auto-accept-edits`, require `acceptsLinks` and limit edits to threads that link started. New work requires a Git worktree under `threads.linkFolders`, empty by default. Withhold accounts and external MCP servers until adoption. Shell safety relies on provider approval prompts.
- A limited import needs an allowed checkout and unused branch. Refuse missing base commits, changes to hooks or declared provider configuration, and colliding paths. Disable filters and hooks. Never fetch for a limited link. Only a person on the destination can adopt the thread.
- **Setting up a machine over SSH.** Only a local person outside a thread runs `ssh.provision` and `ssh.remove`; agents, devices, links and automations are refused before `ssh` runs. Use the user's own `ssh`, config, keys and agent in batch mode, and never accept an unknown host key. Ship this checkout's commit, since the other machine may not reach its origin, with a pinned Node checked against its digest. Install beside the release in use, switch with the last good one kept, and leave a refused or interrupted setup either untouched or resumable by running it again. The kernel there listens on loopback only. This machine reaches it through `ssh -W` over a shared connection, so the link's own pinned TLS runs inside SSH and nothing listens on a network. A dial that finds the kernel there down starts it, within the ten seconds a machine that took the connection has to answer. The link code is bound to this machine's key and travels only on SSH's output. Everything the setup writes there sits under one folder, which records the kernel it runs. `ssh.remove` deletes that folder, and the kernel's home only when asked, and only when that kernel is the one set up from here.
- **Threads on a linked machine.** `machines.watch` follows one stream there under the rules of `machines.call`, and `machines.linked` says which machines are linked. All streams to a machine share one connection. While it is away the stream says so once, dials again at most thirty seconds apart, and starts over from a snapshot, which shows that it is back. A client merges each machine's `threads.sidebar` with its own and sends whatever names a thread to the machine that thread runs on. A lost answer from a machine reads as a lost connection, so the client checks or repeats it with the same id. Over a full-access link, what the person there types counts as typed by the user; an agent's call never does. A command an agent may not run stays closed to links unless it lists `link` in `expose`. The browser and terminal stay with their own machine.
- **Placing a new thread.** `threads.place` starts a thread here or on a linked machine; `threads.create` stays here. A named machine always wins. Auto chooses only among machines the user lets it use in `threads.placement`, where a linked machine is only-when-named until set. At decision time it asks each, at the caller's own level and fence, whether it has a checkout of the repository the caller may use, the agent and model, and how many runs it has per CPU, and picks the most free room. A load average is no signal: in a container it is the host's, and it lags new work by a minute. The choice and folder are stored before the thread is sent, so a retry with the same requestId goes to the same machine and returns the same thread. Auto moves to the next machine only when one refused before making anything, never after a lost answer. Work from a link is refused, and a paired device starts threads here.

**Ports.** Keep source paths, attribution, licenses and tests with copied code. Track upstream sources and naming changes in [`port.json`](packages/orchestration/port.json). Record intentional differences as patches. We port `packages/orchestration/src/orchestration/` from `refs/src/t3code/apps/server/src/orchestration-v2/`. Reference clones stay out of imports and Git.

### Planned boundaries

- **Spaces.** Keep accounts, credentials, extensions and conversations separate. Sync setup changes as commits. Threads stay on their machine unless moved. The owner signs membership changes and caps permissions. Guests suggest messages in a single thread.
- **Extension UI, locales and settings.** Every built-in and space extension ships a `locales/` folder (`en.json` baseline, flat keys, `{{name}}` placeholders and CLDR plurals) used by views and declarative metadata, verified by `extensions.check`. Extensions contribute to the Settings modal in two tiers: declarative UI metadata on `Setting.declare` for standard rows across user, space, project and machine scopes, and a Settings UI extension point for custom sections inside existing pages or dedicated settings pages. Keep state and validation in commands and settings so CLI and phone clients keep working. See [Writing an extension](docs/writing-an-extension.md).
- **Model presets.** Store the provider, model and options together. Each space owns its presets, model order and visibility. Projects can override the space’s default model.
- **Extension trust.** Require approval of exact files from a project or imported space. Isolate community code from Node, grant capabilities explicitly and verify catalog artifacts by hash. Preserve a CLI recovery path for broken built-in overrides.
- **Other clients.** Scope extension routes by owner, default to loopback and authenticate before dispatch. Run the integrated browser beside the project. Access to the user's signed-in browser is opt-in. Cloud machines come later as another way to reach a machine.
- **Bots and imports.** Reuse threads and automations for bots. Keep memory editable in the space. Import by stable id without modifying source data. Preserve model preferences and MCP server settings where they map. Leave imported schedules off and start fresh provider sessions.
- **Distribution.** Update on request and retain the old runtime and data until migration succeeds. The stable checkout follows `vX.Y.Z` and `vX.Y.Z-nightly.N` tags from the [release workflow](.github/workflows/release.yml); see [Updates](README.md#updates). Packaged builds, signing and hosted binaries come later. Keep diagnostics local. No telemetry.

Open work includes proving the encrypted channel and view engine in WebAssembly, testing the timeline and composer under load, and validating desktop capture and input. Forced cancellation and worktree retention after a move still need a final policy. The intended license is MIT, pending the owner's copyright and trademark notice.
