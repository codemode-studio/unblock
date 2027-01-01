---
title: Organize threads
description: Read the sidebar at a glance, and pin, snooze, group, settle, search and delete threads.
---

Each thread is one conversation with an agent. You can run many at once, in the same project or different ones.

## Read the sidebar

Threads are in these sections, in this order:

| Section     | What's in it                               |
| ----------- | ------------------------------------------ |
| **Drafts**  | Threads you started writing and never sent |
| **Pinned**  | Threads you keep at the top                |
| **Active**  | Threads that are idle or need you          |
| **Working** | Threads whose agent is running             |
| **Snoozed** | Threads hidden until a time                |
| **Settled** | Threads you're done with                   |

A thread that needs an answer or approval shows an icon at the end of its row. Rest on a row to see its repository, branch, model and pull requests. Drag a row to reorder it within its section.

To list threads under their projects, set **Settings → General → Group threads by** to project.

Hold <kbd>Ctrl</kbd> or <kbd>⌘</kbd> to show a number beside the first nine threads, then press that number to jump to one.

## Snooze a thread

Choose **Snooze** in the thread's menu, then a time or **Custom**. The thread comes back on its own. Change the times offered in **Settings → Threads → Snooze options**.

## Settle a thread

Settling marks a thread as done. It keeps its conversation and worktree, and sending a message brings it back.

Threads also settle on their own when their pull request merges, or after 7 days without activity. Pinned, snoozed and running threads, and ones waiting for you, are left alone. Change both rules in **Settings → Threads → Lifecycle**.

## Group threads

Choose **Move to group** in a thread's menu, then a group or **New group**. You can pin, snooze, settle or rename the whole group at once.

## Find a thread

- <kbd>Ctrl</kbd> <kbd>K</kbd> or <kbd>⌘</kbd> <kbd>K</kbd> searches titles, branches, projects and messages, settled threads included.
- <kbd>Ctrl</kbd> <kbd>F</kbd> or <kbd>⌘</kbd> <kbd>F</kbd> finds text in the open thread.

## Branch off a conversation

- **Side chat.** Ask about a thread without interrupting it. Select text in a reply and choose **Ask in side chat**. The side chat knows the thread's context, and its thread keeps working.
- **Fork thread**, in the command palette. Continue from the last finished run in a new thread with its own worktree and the same files. **Merge fork back** tells the original thread what the fork did.

## Delete a thread

Deleting removes the conversation, its side chats and subagents, and its worktree. Unblock asks first and names any uncommitted changes or commits you'd lose.

Settling is the safer choice when you only want the thread out of the way.

## When an agent runs out of usage

A thread stopped by a usage limit continues by itself once the limit resets. Turn that off, or snooze such threads until then, in **Settings → Threads → Conversation**.
