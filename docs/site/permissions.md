---
title: Permissions and secrets
description: Decide what an agent may do without asking, and give it keys without putting them in the chat.
---

:::caution[New threads start with full access]
Until you change it, a new thread's agent runs commands and edits files without asking. Change the default in **Settings → Threads → Permissions**.
:::

## Access modes

Choose a mode for each thread in the message field.

| Mode                 | Edits files    | Runs commands                                                            |
| -------------------- | -------------- | ------------------------------------------------------------------------ |
| **Ask for approval** | Asks           | Asks                                                                     |
| **Accept edits**     | Without asking | Asks                                                                     |
| **Approve for me**   | Without asking | The agent's own review allows routine commands and asks about risky ones |
| **Full access**      | Without asking | Without asking                                                           |

A change applies from the agent's next turn. An agent can never raise its own access.

Agents enforce these modes themselves, so details differ. If an agent doesn't support the mode you chose, Unblock uses **Ask for approval**.

A worktree keeps an agent's edits apart from yours. It is not a sandbox: with full access, an agent can reach anything your user account can.

## Answer a request

When an agent asks, the thread is marked in the sidebar and a card opens over the message field:

- **Approve** allows this one.
- **Always allow this session** also allows requests like it until the session ends.
- **Decline** refuses. Type in the message field first to say what to do instead.

Unblock can notify you when a thread needs you, finishes or fails. Choose which, and their sounds, in **Settings → Notifications**.

## Secrets

Don't paste keys into a message. When an agent needs one, it can ask for it, and Unblock shows a private field. What you type is saved in a file only your user account can read. The agent uses it in commands by its path, and Unblock hides the value if it turns up in the thread.

This lowers the chance of a leak, and doesn't rule it out. A key given to an agent can still be used by any command it runs, so prefer ones with narrow access that you can revoke.

## What agents may do in Unblock

Agents can also use Unblock itself, for example to start a thread or create an automation. The thread's mode limits that too:

| Level               | Allows                                                                 |
| ------------------- | ---------------------------------------------------------------------- |
| `read-only`         | Read threads, settings and projects                                    |
| `approval-required` | The same as `read-only`                                                |
| `auto-accept-edits` | Create and change things, such as threads and automations              |
| `auto`              | Actions that are hard to undo, such as merging                         |
| `full-access`       | Everything an agent may do, including managing extensions and settings |

Some things only a person can do: answer an approval, give a secret, undo or keep a change to an extension, and sign in to a service.
