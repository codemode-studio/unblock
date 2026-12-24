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

Requires Git, Node 22.20 or newer and [Vite+](https://viteplus.dev) (`vp`), which
runs every task here and drives pnpm underneath. The desktop app needs Rust
through rustup, which installs the toolchain `apps/app` pins, and a C compiler to
link it: `build-essential` on Ubuntu, `base-devel` on Arch or Xcode's command line
tools on macOS.

```sh
git clone https://github.com/codemode-studio/unblock.git && cd unblock
vp i --frozen-lockfile
vp run check    # format check, lint, typecheck, tests, then Clippy and tests for the Rust desktop app
```

With Rust and a graphical desktop, `vp run desktop` opens the same home as
`vp run un` (use an absolute `UNBLOCK_HOME` to override it). The window
starts a missing kernel and leaves it running when closed. Reopening restores
your last page, thread or new-thread project and sidebar layout in that space.
Use `vp run un stop` to stop the kernel. Use `vp run desktop --fixture` for
a self-contained demo. Run `vp run verify:persistent` to test reopening and
background runs with an isolated scripted agent.

Run `vp run verify:desktop` to try the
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

## Using Unblock daily

Built-in extensions and the desktop's views load from the checkout, so an
Unblock run from the development checkout changes with every merge. Develop
here and run your own Unblock from a second checkout, pinned to a commit you
choose:

```sh
vp run stable pin      # a git worktree at origin/main, installed, its desktop built in release mode
vp run stable start    # the kernel on ~/.un from that checkout, then its window
vp run stable status   # the pinned commit, how far it is behind origin/main, its CI state, the kernel
```

`pin` takes another ref and refuses a commit whose CI failed unless you pass
`--force`. It reads CI through a signed-in `gh` and pins without that check when
there is none. The first pin compiles the desktop, which takes a few minutes, and
with Rust and its caches needs about 6 GB of disk. For a `un` that follows the
stable checkout, alias it to the path `vp run stable path` prints:
`alias un='node ~/.local/share/unblock/stable/apps/cli/src/main.ts'`.

On macOS, `pin` and each update also install `~/Applications/Unblock.app`. On
Linux they add Unblock to the app launcher. Either way `unblock://` links, such as
a pairing link from Share, open in it.
Open it from the Dock, Launchpad or Spotlight instead of `vp run stable start`.

### Updates

The stable checkout updates itself from release tags on origin. Settings →
About shows the running version and the newest release on the update track,
Stable or Nightly. Download fetches that release and builds it beside the
running one, in `stable.a` or `stable.b` next to the checkout, which becomes a
link to the one in use. Restart to update closes the window, stops the kernel,
switches the link, starts the new kernel and opens its window. When the new
kernel does not start, the checkout goes back to the version before and About
says why. The same steps are `un run updater.check`, `updater.prepare` and
`updater.restart`, or `vp run stable check|prepare|switch` from a terminal.
Only a kernel started by `vp run stable start`, or by the stable window, can
update itself. To pin a commit by hand, close the window and run
`vp run stable stop && vp run stable pin <ref> && vp run stable start`.

The [Release workflow](.github/workflows/release.yml) makes the tags:

- **Nightly**, daily or by hand: the newest `main` commit whose CI passed, when
  it is ahead of the last nightly, as `vX.Y.Z-nightly.N`. `X.Y.Z` is the
  version after the newest stable release.
- **Stable**, by hand only: the latest nightly's commit as the `X.Y.Z` it
  previewed, so stable ships only what nightly already ran. To cut one, run
  Actions → Release → Run workflow on `main` with track `stable`, and a
  version to use another number.

`node scripts/release.ts nightly|stable` prints the tag a run would make
without pushing it.

## Back up and recover a space

Close its windows, finish any runs and stop editing the space. From a local
shell outside a thread, stop the kernel and choose a new backup directory
outside the spaces folder. Use the same `--space` on every command.

```sh
un stop --space default
un backup "$HOME/un-backup" --space default
```

The private directory contains the space's databases, attachments, bot
memory, extensions, settings, secrets and desktop state. **It is unencrypted.**
Keep it private and back up your project repositories and Git worktrees
separately. User-wide settings and credentials, space display names, machine
keys, paired devices and links stay with the original home.

To recover without overwriting the original, use a fresh home. Restore
checks the SHA-256 digest and SQLite integrity before installing the space.
It refuses an existing space directory and leaves the kernel stopped.

```sh
export UNBLOCK_HOME="$HOME/un-recovered"
un restore "$HOME/un-backup" --space default
```

Restore only backups you trust. A checksum detects damage. Anyone who can
replace the files can replace the checksum too. Starting the kernel loads
the saved extensions and can resume automations. Keep the original stopped
and check that saved project and worktree paths still point where intended.
When the memory folder moves, bots keep their notes and start fresh chats.
Use `un serve --space default` in the recovery home, sign in to providers
as needed and pair devices again. To find earlier bot chats, run
`un run threads.list --input '{"owner":{"extension":"bots"}}'` in the same home.

## Layout

- `apps/cli` is the `un` binary: the kernel (`serve`) and the commands that
  talk to it.
- `packages/contracts` holds the Schemas every side shares, `packages/sdk` is
  what an extension imports, `packages/kernel` runs extensions, and
  `packages/client` speaks the protocol.
- `extensions/` holds the built-in extensions. They use the same SDK as yours.
- `ARCHITECTURE.md` holds the architecture. `assets/` holds provider and brand icons, and `assets/app-icons/` the app icon.
