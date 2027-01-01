# Developing Unblock

Read [CONTRIBUTING.md](../CONTRIBUTING.md) before opening a pull request, [ARCHITECTURE.md](../ARCHITECTURE.md) for how the code is laid out and [AGENTS.md](../AGENTS.md) for how we work.

## Set up

You need Git, Node 22.20 or newer and [Vite+](https://viteplus.dev) (`vp`), which runs every task here and drives pnpm underneath.

The desktop app also needs Rust through rustup, which installs the toolchain `apps/app` pins, and a C compiler to link it: `build-essential` on Ubuntu, `base-devel` on Arch or Xcode's command line tools on macOS. The first build downloads Zig into `~/.cache` to compile the terminal's Ghostty core.

```sh
git clone https://github.com/codemode-studio/unblock.git && cd unblock
vp i --frozen-lockfile
vp run check    # format check, lint, typecheck, then the tests your changes can break
```

## Run the kernel

`vp run un` is the `un` command from source. It keeps its state in `.scratch/home` unless `UNBLOCK_HOME` is set to an absolute path.

```sh
vp run un serve               # in one terminal
vp run un ext list            # in another
vp run un run themes.list
vp run un watch settings.changes   # follow any stream, one JSON item per line
```

## Run the desktop app

With Rust and a graphical desktop:

```sh
vp run desktop              # the window, on the same home as `vp run un`
vp run desktop --fixture    # a self-contained demo
```

The window starts a missing kernel and leaves it running when closed. `vp run un stop` stops it. Reopening restores your last page, thread or new-thread project and sidebar layout in that space.

These checks open a real window against a temporary kernel and a scripted agent, so they need no provider account:

- `vp run verify:desktop` tries the full thread flow with a temporary Git checkout, tests reconnecting after a restart, and saves screenshots and a report in `.scratch/proof/`.
- `vp run verify:persistent` tests reopening and background runs.

See [desktop development](../apps/app/AGENTS.md) for manual and fixture modes.

## Try an extension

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

Save it and `vp run un run hello.greet --input '{"name":"Ana"}'` answers. Edit it and the next call uses the new code. Delete the folder and the command is gone.

[Writing an extension](writing-an-extension.md) covers settings, storage, views and workflows.

## Use your checkout every day

Built-in extensions and the desktop's views load from the checkout, so an Unblock run from the development checkout changes with every merge. To develop Unblock and still use it daily, [install the download](https://codemode.studio/unblock/docs/install), or run your own from a second checkout, pinned to a commit you choose:

```sh
vp run stable pin      # a git worktree at origin/main, installed, its desktop built in release mode
vp run stable start    # the kernel on ~/.un from that checkout, then its window
vp run stable status   # the pinned commit, how far it is behind origin/main, its CI state, the kernel
```

`pin` takes another ref and refuses a commit whose CI failed unless you pass `--force`. It reads CI through a signed-in `gh` and pins without that check when there is none. The first pin compiles the desktop, which takes a few minutes, and with Rust and its caches needs about 6 GB of disk.

On macOS, `pin` and each update also install `~/Applications/Unblock.app`. On Linux they add Unblock to the app launcher. Open it from there instead of `vp run stable start`. Either way `unblock://` links, such as a pairing link from Share, open in it. To move from that Mac app to the download, quit it, run `vp run stable stop` and delete it first. The download opens the same spaces and threads.

For a `un` that follows the stable checkout, alias it to the path `vp run stable path` prints:

```sh
alias un='node ~/.local/share/unblock/stable/apps/cli/src/main.ts'
```

### Update it

The stable checkout updates from release tags on origin. Download builds the release in `stable.a` or `stable.b` next to the checkout, which becomes a link to the one in use. `vp run stable check|prepare|switch` does the same from a terminal. Only a kernel started by `vp run stable start`, or by the stable window, can update itself.

To pin a commit by hand, close the window and run:

```sh
vp run stable stop && vp run stable pin <ref> && vp run stable start
```
