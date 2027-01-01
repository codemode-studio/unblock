---
title: Back up and restore
description: Copy a space's threads, settings and secrets, and bring them back.
---

:::caution
A backup holds the space's secrets and isn't encrypted. Keep it somewhere private, and restore only backups you made, because Unblock runs the extensions saved in them.
:::

## Back up a space

Unblock has to be stopped while it copies. Runs in progress end. Use your own terminal app, because these commands refuse to run inside a thread.

```sh
un stop --space default
un backup "$HOME/un-backup" --space default
```

The folder must not exist yet. Open Unblock again when it's done.

| In the backup                                | Not in the backup                                    |
| -------------------------------------------- | ---------------------------------------------------- |
| Threads, bots and automations                | Your repositories and worktrees                      |
| The space's settings, secrets and extensions | Settings and secrets shared by all spaces            |
|                                              | This computer's keys and its links to other machines |

Push or copy your repositories separately.

## Restore it

Unblock won't restore over a space that exists. Try the backup in a new folder first:

```sh
export UNBLOCK_HOME="$HOME/un-recovered"
un restore "$HOME/un-backup" --space default
un serve --detach
un run threads.list
```

Starting it also starts its automations, which can run agents. Stop it with `un stop` in the same terminal when you've looked.

To keep using the restored space:

- Leave the original stopped, so the same automations don't run twice.
- Check that your projects and worktrees are still at the same paths.
- Sign in to your agents if they ask, and pair your machines again.

Bots keep their notes and start a new conversation. To find the earlier ones:

```sh
un run threads.list --input '{"owner":{"extension":"bots"}}'
```
