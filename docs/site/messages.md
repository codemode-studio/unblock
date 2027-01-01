---
title: Write messages
description: Mention files, models and machines, attach files, steer or queue follow-ups, and rewind.
---

## Mention things

Type one of these in the message field and pick from the menu:

| Type | To name                                         |
| ---- | ----------------------------------------------- |
| `@`  | A file, folder or thread, a model, or a machine |
| `#`  | An issue or pull request                        |
| `$`  | A skill                                         |
| `/`  | A command or skill, at the start of a message   |

Naming a **model** hands that part of the work to a [subagent](/unblock/docs/subagents) running it. Naming a **machine** has the work done on that [linked machine](/unblock/docs/machines). For example, "Have `@Opus` review this, then run the benchmark on `@studio`".

## Attach files

Paste or drop images, videos and other files into the field. Each uploads by itself, and one that fails can be retried without losing the message.

If you paste something that looks like a key or token, Unblock keeps it out of the message and gives the agent a private file instead. If it isn't a secret, choose **Paste as text**. See [Secrets](/unblock/docs/permissions#secrets).

## Send while the agent works

| Press                                                             | What happens                                            |
| ----------------------------------------------------------------- | ------------------------------------------------------- |
| <kbd>Enter</kbd>                                                  | **Steer.** The agent reads the message now and adjusts. |
| <kbd>Ctrl</kbd> <kbd>Enter</kbd> or <kbd>⌘</kbd> <kbd>Enter</kbd> | **Queue.** The message waits until the run ends.        |
| **Stop**                                                          | The run ends.                                           |

Queued messages wait on the island over the message field. Press its count to edit, reorder, remove or send one now. An agent that can't be steered gets the message in the queue.

Press <kbd>↑</kbd> at the start of the field to bring back messages you sent in the thread.

## Choose a model

Press <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>M</kbd> or <kbd>⌘</kbd> <kbd>Shift</kbd> <kbd>M</kbd> to open the model picker. Save a model with its effort and speed as a preset to reach it quickly.

You can switch models in the middle of a thread. Switching to another agent starts a new session that is given the conversation so far, and has to wait until the current run ends.

Set defaults in **Settings → Providers → New threads**. A project can have its own.

## Quote a reply

Select text in a reply and choose **Cite** to answer that passage. You can also quote output from the [terminal](/unblock/docs/terminal) and comment on a page in the [browser](/unblock/docs/browser).

## Rewind

Rewinding takes the conversation back to before one of your messages. Choose **Rewind conversation** to keep your files, or **Rewind and revert files** to undo every file change since that message too.

## See what fills the context

Press the context meter in the thread's header. The **Context** tab shows how full the agent's context is, what fills it and what each turn added. **Compact** frees space.
