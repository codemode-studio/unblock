---
title: Projects and worktrees
description: Give each thread its own copy of the code, and keep the commands you run often at hand.
---

A project is a repository or folder your threads work in. Add one from the command palette or **Settings → Projects**.

![A project's settings, with its name, icon, space, default model and workspace](images/project.webp)

## Where a thread works

| Working copy         | Use it for                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------- |
| **New worktree**     | Most work. The thread gets its own folder and branch, so several agents can work on one repository at once. |
| **Current checkout** | Work on the files you have open, such as uncommitted changes.                                               |

New worktrees are the default. Change that in **Settings → Threads → Workspace**, or for one project on its own page.

The button at the right, below the message field, sets both for one thread. With **Current checkout**, picking a branch switches your folder to it. With **New worktree**, it only sets the branch the worktree starts from, which is otherwise the one you have checked out.

You can also start a thread with **no project**, for questions that need no code. It gets a folder of its own.

A new worktree has only what Git tracks. Files it ignores, such as `.env` and `node_modules`, aren't in it. Keep a script that creates them, or tell the agent how in the repository's `AGENTS.md` or `CLAUDE.md`.

## Scripts

Scripts are commands you run often, such as starting a dev server. Add them in **Settings → Projects →** your project **→ Scripts**, and run one in a terminal from the thread's details. A script with a preview address can also open it in the [browser](/unblock/docs/browser).

## Branches

Open the thread's details from its header to see its folder and branch, find or switch branches, or create one. Unblock won't switch a branch while another thread is running in the same folder.

## Clean up worktrees

Deleting a thread deletes its worktree. To find ones left behind:

```sh
un run threads.worktrees
```

Each says which thread uses it and whether it has changes or commits that exist nowhere else. Unblock refuses to remove one with unsaved work unless you insist.
