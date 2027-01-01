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

If Unblock still shows the agent as signed out, refresh it:

```sh
un run agent-claude.refresh
```

The other ids are `agent-codex`, `agent-grok` and `agent-antigravity`.

If Unblock can't find an agent you've installed, set the path to its program on its page in **Settings → Providers**.

## Other agents

Unblock also runs agents that speak the [Agent Client Protocol](https://agentclientprotocol.com). It knows Gemini CLI, GitHub Copilot, OpenCode, Goose, Qwen Code, Kimi, Mistral Vibe, Auggie, Kiro and fx. They're off until you turn them on in **Settings → Providers**, where you can also add your own with a program and its arguments.

What an agent can do in Unblock depends on what it supports. For example, one may not accept messages while it works.

## Use more than one account

Add an identity to run the same agent under another account, such as one for work and one of your own. Each has a name, a color and its own folder for its sign-in, and its models appear separately in the model picker.

To keep two accounts fully apart, threads and settings included, use [spaces](/unblock/docs/spaces).

## Choose default models

In **Settings → Providers**, set the model for new threads and a fallback for when its provider is out of usage. You can also hide models you don't use and reorder the rest.

## When usage runs out

A thread that reaches its provider's limit can wait and go on once the limit resets, or you can switch its model. Choose what happens by default in **Settings → Threads**.
