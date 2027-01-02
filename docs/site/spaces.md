---
title: Spaces
description: Keep work and personal threads, accounts and settings apart on one computer.
---

A space has its own threads, settings, accounts, extensions and people. Make one for work and one for yourself, and nothing from one shows up in the other.

Switch spaces from the sidebar. Add one in **Settings → Spaces**, and open a space there to rename it, change its color or delete it.

## Settings in a space

A setting applies to all spaces until you change it for one. Each setting shows which value is in use, and its reset arrow goes back to the shared one. See [Settings](/unblock/docs/settings).

A space's page in **Settings → Spaces** has the ones its projects start from: default model, permissions, workspace, GitHub account and merge method. Its **Projects** tab lists the space's projects and what each one overrides. A stopped space has to start before you can change these.

## From the terminal

```sh
un space list
un space create work --name "Work"
```

`un` talks to the `default` space. Name another with `--space`, or set `UNBLOCK_SPACE` for a whole terminal session:

```sh
un run threads.list --space work
```

:::caution
`un space remove` deletes the space with its threads and settings. [Back it up](/unblock/docs/backup) first if you may want it again. You can't remove the default space or the one you're in.
:::

## What spaces don't separate

Spaces run as the same user on your computer, so an agent with full access in one can read files that belong to another. To keep people or untrusted work apart, use separate user accounts or computers.
