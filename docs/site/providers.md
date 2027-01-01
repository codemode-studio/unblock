---
title: Agents and accounts
description: Connect Claude Code, Codex, Grok Build, Antigravity and agents that speak ACP.
---

Unblock doesn't include a model or sell usage. It runs the coding agents you already have, signed in with your own accounts.

## Connect an agent

Install the agent, then sign in from **Settings → Providers** or your terminal:

| Agent       | Sign in             |
| ----------- | ------------------- |
| Claude Code | `claude auth login` |
| Codex       | `codex login`       |
| Grok Build  | `grok login`        |
| Antigravity | `agy login`         |

Claude Code signs in through its own program, which Unblock opens in a terminal over the page. Follow it there and in your browser. Unblock only shows the terminal and refreshes the agent once you're signed in.

If Unblock still shows the agent as signed out, refresh it:

```sh
un run agent-claude.refresh
```

The other ids are `agent-codex`, `agent-grok` and `agent-antigravity`.

If Unblock can't find an agent you've installed, set the path to its program on its page in **Settings → Providers**.

## Update an agent

A line at the bottom of the sidebar says when a new version of an agent is out. Press it to open **Settings → Providers**, where **Update** installs one and **Update 2 agents** installs all of them.

Unblock runs the installer the agent came from and checks the version afterwards. You can update while an agent works: its turn goes on in the version it started with. Codex can't be replaced during a turn, so its update asks you to finish or stop the turn first. A thread you start meanwhile waits for the update. If the installer fails, its page says why and you can try again.

Unblock updates Claude Code, Codex, Grok Build, Antigravity, GitHub Copilot, OpenCode and fx when they came from their own installer or from a package manager that works without your password, such as npm, Homebrew or mise. For any other install, the page says which program to update yourself.

An agent that came from Omarchy's or Arch's repositories is updated with the rest of the system. Its update icon, **Update with Omarchy**, opens a terminal that runs `omarchy update`. On Arch it is **Update with pacman** and runs `sudo pacman -Syu`. You review the update there and type your password. Unblock offers it once the repositories have the new version and never runs it by itself. On Arch, install `pacman-contrib` so Unblock can look.

From a terminal:

```sh
un run threads.providerUpdates --input '{"fresh":true}'
un run threads.updateProviders --input '{"only":["codex"]}'
```

Without `only`, the second command updates every agent it can. For agents from the system's packages, `un run threads.openSystemUpdate` opens the terminal.

Turn on **Settings → Providers → Install updates automatically** to get each version a day after its release, once no agent is working. Turn off **Check for updates** to stop looking.

## Other agents

Unblock also runs agents that speak the [Agent Client Protocol](https://agentclientprotocol.com). It knows Gemini CLI, GitHub Copilot, OpenCode, Goose, Qwen Code, Kimi, Mistral Vibe, Auggie, Kiro and fx. They're off until you turn them on in **Settings → Providers**, where you can also add your own with a program and its arguments.

What an agent can do in Unblock depends on what it supports. For example, one may not accept messages while it works.

Some agents' terms limit [automations](/unblock/docs/automations), [bots](/unblock/docs/bots) and [workflows](/unblock/docs/workflows):

- **Kimi** allows only interactive use, so they can't use it.
- **Qwen Code** doesn't allow them on Alibaba's Coding Plan or Token Plan. Use an API key instead.
- **Kiro** doesn't allow automation tools other than its own. Unblock shows a warning and leaves the choice to you.

## Use more than one account

Add an identity to run the same agent under another account, such as one for work and one of your own. Each has a name, a color and its own folder for its sign-in, and its models appear separately in the model picker.

To keep two accounts fully apart, threads and settings included, use [spaces](/unblock/docs/spaces).

## Choose default models

In **Settings → Providers**, set the model for new threads and a fallback for when its provider is out of usage. You can also hide models you don't use and reorder the rest.

## When usage runs out

A thread that reaches its provider's limit can wait and go on once the limit resets, or you can switch its model. Choose what happens by default in **Settings → Threads**.
