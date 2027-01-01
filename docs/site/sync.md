---
title: Sync your setup
description: Keep settings, extensions and projects the same on your computers.
---

Sync keeps your setup the same on two linked computers. They send it to each other directly.

Turn it on with **Sync setup** on a machine's page under **Machines**. It needs a [link](/unblock/docs/machines) with full access.

![Turning on sync for a linked machine](images/sync.webp)

## What syncs

| Syncs                                      | Stays on each computer                             |
| ------------------------------------------ | -------------------------------------------------- |
| Most settings, such as theme and shortcuts | Settings about one computer, such as program paths |
| Extensions                                 | Accounts and sign-ins                              |
| Projects, matched by repository            | Threads                                            |
| MCP servers, without their keys            | Secrets                                            |
| Automations                                | Bots                                               |

An extension from your other computer runs here only after you approve its code. An MCP server that needs a key waits until you add it here.

## Conflicts and undo

If both computers changed the same thing, Unblock asks you to choose a version. You can undo a synced change, which undoes it on both.

To leave something out, choose **Keep separate** for it on a machine.

## See what would change

```sh
un run sync.status
```
