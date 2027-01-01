---
title: Install
description: Install Unblock on Linux or a Mac with Apple silicon, and get through the first start.
---

:::note
Unblock has nightly builds and no stable release yet. After installing one, open **Settings → About** and set **Update track** to **Nightly**, or it won't find updates.
:::

## Linux

You need Git and a system with glibc 2.31 or later, such as Ubuntu 20.04, Debian 11, Fedora or Arch. Unblock runs on x86_64 and arm64.

Run this as yourself, not as root. It installs the newest nightly:

```sh
curl -fsSL https://raw.githubusercontent.com/codemode-studio/unblock/main/scripts/download/install.sh | UNBLOCK_TRACK=nightly sh
```

Then open Unblock from your app launcher.

The installer downloads the build for your processor, checks it against its SHA-256 sum and puts it in your home folder. It needs about 600 MB free.

| Where                           | What                                     |
| ------------------------------- | ---------------------------------------- |
| `~/.local/share/unblock/app`    | The version in use and the one before it |
| `~/.local/bin/un` and `unblock` | The [command line](/unblock/docs/cli)    |
| `~/.un`                         | Your threads, settings and other data    |

## Mac

You need Apple silicon, macOS 13.5 or later, and Git. `xcode-select --install` installs Git if you don't have it.

1. Download the `.dmg` from the newest nightly on the [releases page](https://github.com/codemode-studio/unblock/releases). A release without one is for Linux only, so take the one before it.
2. Drag Unblock to Applications and open it from there. A copy you run from the disk image can't update.
3. To use `un` in a terminal, add `~/.local/bin` to your `PATH`.

macOS asks before Unblock, or an agent it runs, first reads your Desktop, Documents or Downloads, or reaches your local network. It names Unblock, or your terminal if you started Unblock from there.

## Windows

There is no Windows build yet.

## First start

Setup goes through these steps. You can skip it and change everything later in Settings.

1. **Name the space.** A [space](/unblock/docs/spaces) has its own threads, settings and accounts.
2. **Import** projects and conversations from Claude Code, Codex or T3 Code. Their files aren't changed.
3. **Connect your providers.** Sign in to at least one [agent](/unblock/docs/providers).
4. **Choose your models.**
5. **Choose extensions**, such as GitHub, Inbox and Automations.

The first time Claude Code is ready to use, Unblock downloads Anthropic's Claude Agent SDK from npm, because its licence doesn't let Unblock ship it. Stay online until it ends. **Settings → Providers** shows the download, and what to do without internet.

## Next

[Start your first thread](/unblock/docs/first-thread).
