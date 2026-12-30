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
tools on macOS. The first build downloads Zig into `~/.cache` to compile the
terminal's Ghostty core.

```sh
git clone https://github.com/codemode-studio/unblock.git && cd unblock
vp i --frozen-lockfile
vp run check    # format check, lint, typecheck, then the tests your changes can break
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

## Install on Linux

One download, with no compiler, Node or access to this repository:

```sh
curl -fsSL https://github.com/codemode-studio/unblock/releases/latest/download/install.sh | sh
```

That is the stable release, and there is none yet. For a nightly, take the
`install.sh` of [one](https://github.com/codemode-studio/unblock/releases) and run
it with `UNBLOCK_TRACK=nightly`.

It runs on x86_64 and arm64 with glibc 2.31 or later, such as Ubuntu 20.04, Debian
11, Fedora or Arch, and needs Git. It installs for you alone, without root:

- `~/.local/share/unblock/app` holds the version in use and the one before.
- `~/.local/bin/un` and `unblock` run the command.
- Unblock is in your app launcher, and `unblock://` links open in it.

Your data stays in `~/.un`. `un uninstall` removes everything else.

## Install on a Mac

Download the `.dmg` from [Releases](https://github.com/codemode-studio/unblock/releases)
and drag Unblock to Applications. It needs a Mac with Apple silicon, macOS 13.5 or
later and Git, which `xcode-select --install` brings. Opening it puts `un` and
`unblock` in `~/.local/bin`, for you to add to your `PATH`, and `unblock://` links
open in it. A copy you run from the disk image can't update.

- Nothing changes inside the app. The version before is in
  `~/Library/Application Support/Unblock`, and your data in `~/.un`.
- macOS asks before Unblock, or an agent it runs, first reads your Desktop,
  Documents or Downloads, or reaches your local network. It names Unblock, unless
  you started the kernel from a terminal, which it then names instead.
- `un uninstall` removes the app and everything else but your data.

To move from the `~/Applications/Unblock.app` that `vp run stable pin` installs, quit
it, run `vp run stable stop`, delete it, then install this one. It opens the same
spaces and threads.

## First start

The first time Claude Code is ready to use, Unblock downloads Anthropic's Claude
Agent SDK from npm, because its licence doesn't let a download carry it. Unblock
checks it against the hash it was built with and keeps it in `~/.un/cache`.
Settings → Providers says so while it downloads, and what to do without internet.

## Updates

Unblock looks for a release every hour on the update track, Stable or Nightly in
Settings → About. It downloads one beside the running version, unless the
connection is metered, and only unpacks it once GitHub's attestation proves this
repository's release workflow built it on `main`. The button at the bottom of the
sidebar then shows what changed and asks before it installs. It updates linked
machines too, this one last. Installing closes the window, stops every space's
kernel, copies their databases, and starts them in the new version. If one doesn't
start, or a built-in that worked doesn't load, the version before comes back with
its data and About says why.

The same steps are `un run updater.check`, `updater.prepare` and
`updater.restart`, or `updater.update` for every machine. An Unblock from a package manager is updated there.

To go back yourself, stop every kernel with `un stop` (add `--space <id>` for each
other space). On a Mac, replace the app with the one in
`~/Library/Application Support/Unblock/versions`. On Linux, point `current` at the
other folder in `versions`:

```sh
ln -sfn versions/0.1.0 ~/.local/share/unblock/app/current
```

An older version refuses threads a newer one has migrated, so back the space up
first.

## Build a download

On Linux with podman and Node, on the kind of processor it is for:

```sh
node scripts/download/build.ts          # .scratch/download/out/, from the last commit
scripts/download/try.sh <file> ubuntu:20.04 archlinux:latest   # use it on clean systems
sh .scratch/download/out/install.sh <file>
```

On a Mac with Xcode 26 and Rust, `build.ts` leaves the app in an archive, and
`scripts/download/package-mac.sh Unblock.app Unblock.dmg` signs it for that Mac alone.
`try-mac.ts` lives through an install of it, and takes over the Mac's own Unblock, so
it runs only on CI.

## Running it from a checkout

Built-in extensions and the desktop's views load from the checkout, so an
Unblock run from the development checkout changes with every merge. To develop
Unblock and still use it daily, install the download, or run your own from a second
checkout, pinned to a commit you choose:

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

The stable checkout updates from release tags on origin. Download builds the
release in `stable.a` or `stable.b` next to the checkout, which becomes a link to
the one in use. `vp run stable check|prepare|switch` does the same from a terminal. Only a kernel started by `vp run stable start`, or by
the stable window, can update itself. To pin a commit by hand, close the window and run
`vp run stable stop && vp run stable pin <ref> && vp run stable start`.

### Releases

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

A push to `main` runs only the tests it can break, on x86_64 Linux. The whole suite runs
on every platform for the tag, and nothing is published until it passes.

A tag publishes nothing until the repository variable `PUBLISH_DOWNLOADS` is
`true` (Settings → Secrets and variables → Actions → Variables). From then on each
new tag also [builds the download](.github/workflows/download.yml) for both
processors, tries it on clean systems, attests it and publishes a GitHub release.
A build stops on a dependency whose licence doesn't allow shipping it.

The macOS app goes out in the same release only when it lived through its
[trial](.github/workflows/download-mac.yml) and Apple notarized it. Otherwise the
release is for Linux alone and says so. Signing needs `CSC_LINK`,
`CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` as
secrets of the environment `mac-signing`, which only `main` may use.

Installed copies run only what `release.yml` signed on `main` in this repository.
Before renaming either one, ship a version that also accepts the new name.

The browser engine has [a workflow of its own](.github/workflows/engine.yml), run by hand
when `scripts/engine/` changes. It builds and signs the engine, and with a tag such as
`browser-engine-158.0.7.58` it also publishes it. Then write the names, sizes and hashes
from its `SHA256SUMS` in `apps/app/crates/browser-pane/src/source.rs`: the app takes no
other engine.

The [AUR workflow](.github/workflows/aur.yml) then brings `unblock-nightly-bin`, and
`unblock-bin` once there is a stable release, up to the newest one. It does nothing
until the repository variable `PUBLISH_AUR` is `true`, and needs `AUR_SSH_KEY` as a
secret of the environment `aur`, which only `main` may use.
`scripts/aur/try.sh <file>` installs, upgrades and removes the package on a clean Arch.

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

## License

MIT; see [LICENSE](LICENSE). Code from other projects keeps its own notice, in
the `LICENSE-*` file beside it.
