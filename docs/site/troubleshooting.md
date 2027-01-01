---
title: Troubleshooting
description: Find out what's wrong, and fix the common problems.
---

Start with these two. The first says whether Unblock's kernel runs, and the second prints its log.

```sh
un status
un logs --lines 100
```

The log is also at `~/.un/logs/kernel.log`. If you share it, check it for private paths and names first.

## An agent isn't signed in

Sign in from **Settings → Providers**, or from your terminal, such as with `claude auth login`, and then refresh the agent. If it isn't found at all, set the path to its program there. See [Agents and accounts](/unblock/docs/providers).

## A new worktree is missing files

A worktree has only what Git tracks, so `.env` and installed packages aren't in it. See [Projects and worktrees](/unblock/docs/projects#where-a-thread-works).

## No updates show up

There are only nightly builds for now. Set **Settings → About → Update track** to **Nightly**. On a Mac, a copy you run from the disk image can't update, so move it to Applications.

## Pull requests or issues are missing

Connect your account in **Settings → Source control**, or run `gh auth login`. If you have more than one GitHub account, check that the right one is chosen for the repository.

## Another machine can't be reached

- Check that it's awake and that `un status` there says it's listening for devices.
- If it isn't listening, choose who can reach it in **Settings → Machines** on that computer.
- An invitation works once and for five minutes. Make a new one if it ran out.

See [Machines](/unblock/docs/machines).

## An Android device doesn't show up

Check that `adb devices` lists it. If Unblock can't find the Android SDK, set `ANDROID_HOME` to its folder and restart Unblock.

## Unblock uses a lot of disk space

See what takes it:

```sh
un run threads.storage
un run threads.worktrees
```

Then run **Clean up thread storage** from the command palette, and remove worktrees you no longer need.

## The app broke after a change to an extension

Undo the change in **Extensions**. If the app doesn't get that far, find the change's id and undo it from a terminal. `un watch` keeps running until you press <kbd>Ctrl</kbd> <kbd>C</kbd>.

```sh
un watch extensions.changes
un run extensions.undo --input '{"change":"<change id>"}'
```

## Report a problem

[Open an issue](https://github.com/codemode-studio/unblock/issues) with what you did, what happened, and the version from `un status`.
