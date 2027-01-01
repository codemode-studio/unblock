---
title: Update or uninstall
description: Choose an update track, install updates, go back a version and remove Unblock.
---

## Choose a track

**Settings → About → Update track** has two choices:

- **Stable** is for releases that ran as a nightly first. There is none yet.
- **Nightly** is the newest build that passed its tests, at most one a day.

## Install an update

Unblock checks every hour and downloads an update beside the version you're running, unless your connection is metered. It unpacks one only after GitHub confirms that this project's release workflow built it. When one is ready, a button appears at the bottom of the sidebar. Rest on it to read what changed and press it to install.

Installing closes the window, stops every space, copies their databases and starts them in the new version. Linked machines update first and this one last. If the new version doesn't start, or a built-in extension that worked doesn't load, Unblock goes back to the one before, with its data, and **Settings → About** says why.

From a terminal:

```sh
un run updater.check
un run updater.prepare
un run updater.restart
```

`updater.update` updates every linked machine. If you installed Unblock with a system package manager, update it there.

## Go back a version

:::caution
An older version refuses threads that a newer one has migrated. [Back up the space](/unblock/docs/backup) first.
:::

Stop every kernel with `un stop`, adding `--space <id>` for each space other than the default. Then:

- **On Linux**, point `current` at the other folder in `versions`:

  ```sh
  ls ~/.local/share/unblock/app/versions
  ln -sfn versions/<version> ~/.local/share/unblock/app/current
  ```

- **On a Mac**, replace the app with the one in `~/Library/Application Support/Unblock/versions`.

## Uninstall

```sh
un uninstall
```

This removes the app, the command and the launcher entry. Your threads, spaces and settings stay in `~/.un`. Delete that folder yourself if you want them gone too.
