---
title: Subagents
description: Split a task between agents, even from different providers, and follow each one.
---

An agent can hand part of its work to another agent. The subagent works in a thread of its own, and its result wakes the thread that asked.

## Start one

Ask for it in your message:

```text
Have Codex review this change while you write the tests. Fix what it finds.
```

To choose the exact model, mention it with `@`. The model's name in your message then shows how long the subagent has worked and how it ended.

A subagent can use any agent you're signed in to, not only the one running the thread. It can share the thread's folder or get its own worktree, and never has more access than the thread that started it.

## Follow the work

Open the **Subagents** tab in the right panel. It lists the ones at work first, and nests any they started. Open one to read its conversation, send it a message or stop it.

![The Subagents tab listing two subagents and one nested under them](images/subagents.webp)

Some agents run subagents of their own. Those appear here too, but don't take messages.

## When to use one

- **A second opinion** from a different model
- **Independent parts**, such as two packages that don't touch
- **Long reading** whose details you don't want in the main thread's context

Each subagent uses your provider's quota, so splitting a small task costs more than it saves.
