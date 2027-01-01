<p align="center">
  <img src="assets/app-icons/unblock-1024.png" alt="" width="96" />
</p>

<h1 align="center">Unblock</h1>

<p align="center">
  <strong>All your coding agents, in one place.</strong>
</p>

<p align="center">
  Threads, bots and automations share one app, on every computer you run agents on.<br />
  Every feature is an extension, so you change the app by asking an agent.
</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a>
  &nbsp;·&nbsp;
  <a href="#guides">Guides</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/codemode-studio/unblock/releases">Releases</a>
</p>

<p align="center">
  <img src="public/unblock-review.webp" width="1436" alt="Unblock with its demo data: bots and threads in the sidebar, an agent's review of a branch in the middle and the branch's diff on the right" />
</p>

## What it does

- **Threads.** Give an agent a task in its own Git worktree. Approve what it asks for, steer it or stop it, with the diff, a terminal, a browser and phone simulators beside the conversation.
- **Bots.** Named agents that remember, and do routine work on a schedule.
- **Automations and workflows.** Start work on a schedule or an event, and run steps that survive a restart.
- **Inbox.** The GitHub pull requests and issues that need you, each one a click from a thread.
- **Machines.** Link your computers and run threads on any of them from one window.

Unblock runs on your computers, and your threads, settings and secrets stay there. It uses the agents you already have, with your own sign-ins: Claude Code, Codex, Grok Build and Antigravity, and others over the [Agent Client Protocol](https://agentclientprotocol.com), such as Gemini CLI, GitHub Copilot CLI, OpenCode, Goose, Qwen Code and Kimi CLI.

## Install

Unblock is early and changes fast. There are nightly builds and no stable release yet.

**macOS** 13.5 or later, with Apple silicon: download the `.dmg` from [Releases](https://github.com/codemode-studio/unblock/releases) and drag Unblock to Applications.

**Linux** on x86_64 or arm64, without root:

```sh
curl -fsSL https://raw.githubusercontent.com/codemode-studio/unblock/main/scripts/download/install.sh | UNBLOCK_TRACK=nightly sh
```

Both need Git. See [Install](https://codemode.studio/unblock/docs/install) for supported systems, what goes where and how to uninstall.

## Make it yours

The built-in features use the same SDK as the ones you add. Ask for a change in a thread and it's live when the agent saves it. Each change is a commit you can inspect, keep or undo.

Agents outside Unblock can do it too. With Unblock running, add its MCP server to the agent, such as Claude Code:

```sh
claude mcp add unblock -- un mcp --level full-access
```

Full access lets that agent change extensions and run anything you can. Leave `--level` out and it can only read.

To write one by hand, start with [Writing an extension](docs/writing-an-extension.md).

## Guides

- **[Using Unblock](https://codemode.studio/unblock/docs):** installing, threads, bots, machines, backups and the rest
- **[Writing an extension](docs/writing-an-extension.md):** commands, settings, storage, views and workflows
- **[Development](docs/development.md):** building from source and running your own checkout every day
- **[Releasing](docs/releasing.md):** nightlies, stable releases and the download
- **[Architecture](ARCHITECTURE.md)** and **[design](DESIGN.md):** how the code and the interface work

## Build it yourself

You need Git, Node 22.20 or newer, [Vite+](https://viteplus.dev), Rust and a C compiler.

```sh
git clone https://github.com/codemode-studio/unblock.git && cd unblock
vp i --frozen-lockfile
vp run desktop
```

See [Development](docs/development.md) for the rest and [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

MIT; see [LICENSE](LICENSE). Code from other projects keeps its own notice, in the `LICENSE-*` file beside it. Agent orchestration follows [T3 Code](https://github.com/pingdotgg/t3code).

## Trademarks and forks

The MIT License applies only to the source code. It doesn't grant any rights to DS Technologies LLC's trademarks or branding, including the Unblock name, the **un** mark and the app icons.

If you fork, redistribute or build on Unblock's source code:

- **Use your own branding.** Replace the Unblock name, the **un** mark and the app icons in any public fork, redistributed build, website, package or app store listing.
- **Make it clear that your project is unofficial.** Say prominently that it isn't affiliated with or endorsed by DS Technologies LLC.

Using our name, mark or icons in a way that suggests official status or affiliation is trademark infringement, and we will act against projects that pose as an official version of Unblock.

See [TRADEMARK.md](TRADEMARK.md) for the full policy, including what you can do without asking.
