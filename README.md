# Unblock

An agentic development environment where threads, bots and automations live in
one place, and every feature is an extension. You change the app by asking an
agent, from inside it or from any other agent.

The command is `un` (`unblock` also works), and its home is `~/.un`.

## Status

The kernel loads extensions from folders, reloads them when their files
change, and runs their commands from the CLI. Extensions have streams, a
store, settings and secrets. `un mcp` serves the commands to coding agents as
MCP tools, and an agent can create, check, record and undo extensions through
it. Threads run on T3 Code's orchestration core. The Rune desktop can open
threads on a local kernel, stream replies, approve requests, stop runs and
start a thread in another project. See [ARCHITECTURE.md](ARCHITECTURE.md).

## Principles

- **Everything in one place.** Threads, bots, automations, inbox and machines
  share one app and one model.
- **Everything is an extension.** Built-in features use the same SDK as the
  ones you add.
- **Agents change the app.** Describe what you want in a thread, or from
  another agent through the `un` CLI or MCP. The change is live, and you can
  undo it.
- **Easy to use.**

## Shape

- A kernel runs on each machine. It owns state, runs agents and hosts
  extensions. TypeScript on Effect 4.
- Extensions are TypeScript folders the kernel loads and reloads at runtime.
- Clients (an app for desktop and web, a smaller phone app, the `un` command,
  agents over MCP) speak one protocol and hold no logic.

Agent orchestration follows [T3 Code](https://github.com/pingdotgg/t3code).

## Development

Requires Node 22.20 or newer and [Vite+](https://viteplus.dev) (`vp`), which
runs every task here and drives pnpm underneath. The desktop app needs Rust
through rustup, which installs the toolchain `apps/app` pins.

```sh
vp i --frozen-lockfile
vp run check    # format check, lint, typecheck, tests, then Clippy and tests for the Rust desktop app
```

With Rust and a graphical desktop, run `vp run verify:desktop` to try the
full thread flow against a temporary kernel, Git checkout and scripted agent.
It opens a real window, tests reconnecting after a restart, and saves
screenshots and a report in `.scratch/proof/`. No provider account is needed.
See [desktop development](apps/app/AGENTS.md) for manual and fixture modes.

Run a kernel from source and talk to it. `vp run un` keeps its state in
`.scratch/home` unless `UNBLOCK_HOME` is set.

```sh
vp run un serve               # in one terminal
vp run un ext list            # in another
vp run un run themes.list
vp run un watch settings.changes   # follow any stream, one JSON item per line
```

An extension is a folder in `.scratch/home/spaces/default/extensions/`:

```text
hello/
  extension.json     { "name": "Hello", "version": "0.1.0" }
  src/index.ts
```

```ts
import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Greet = Command.make("hello.greet", {
  title: "Say hello",
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ message: Schema.String }),
  access: "read",
  expose: ["palette", "cli", "agent"],
});

export default Extension.make({
  activate: Command.handle(Greet, ({ name }) => Effect.succeed({ message: `Hello, ${name}` })),
});
```

Save it and `vp run un run hello.greet --input '{"name":"Ana"}'` answers.
Edit it and the next call uses the new code. Delete the folder and the command
is gone.

## Layout

- `apps/cli` is the `un` binary: the kernel (`serve`) and the commands that
  talk to it.
- `packages/contracts` holds the Schemas every side shares, `packages/sdk` is
  what an extension imports, `packages/kernel` runs extensions, and
  `packages/client` speaks the protocol.
- `extensions/` holds the built-in extensions. They use the same SDK as yours.
- `ARCHITECTURE.md` holds the architecture. `assets/` holds provider and brand icons, and `assets/app-icons/` the app icon.
