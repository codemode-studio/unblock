---
title: Bots
description: Keep an agent around that remembers, runs routines and starts threads for you.
---

A bot is one long conversation with an agent that has a name, instructions and a memory. Use a thread for a piece of work, and a bot for something ongoing, such as watching a project's issues or keeping notes on a topic.

![A bot's conversation, with its routines and memory beside it](images/bot.webp)

## Create a bot

Press **New bot** in the sidebar, then set:

- **Instructions**: what it's for. They go with every message it gets.
- **Model** and **Permissions**: as for a thread.
- **Lives on**: the [machine](/unblock/docs/machines) that keeps the bot and its memory.
- **Threads run on**: where the coding threads it starts do their work.

## Memory

A bot keeps its notes as plain text files. You can read and edit them, and so can the bot. Its index is in every conversation, and it opens the other notes when it needs them.

With **Daily memory** on, the bot tidies its notes once a day at the time you pick. It needs a mode that can edit files without asking.

## Routines

A routine is a message the bot gets by itself, on a schedule or when an event happens.

```text
Every Friday at 16:00, list what merged this week and what is still waiting for review.
```

## Work with others

Type `@` in a bot's message field to name another bot, a thread or a routine. Bots can message each other and start coding threads. A thread a bot starts never has more access than the bot.

A chain of bots messaging each other stops after three, so two bots can't talk forever.

## Move or delete a bot

Moving a bot to another machine takes its conversation, notes and routines along. If its machine is offline, the bot shows **Away** and your messages wait for it.

Deleting a bot keeps its memory files on disk.
