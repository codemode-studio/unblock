---
title: Review and pull requests
description: Read an agent's changes, commit them, and follow a pull request to merge.
---

## Read the changes

Press <kbd>Ctrl</kbd> <kbd>D</kbd> or <kbd>⌘</kbd> <kbd>D</kbd> to open **Review** beside the thread. Choose what to compare: uncommitted changes, the whole branch or one commit. It follows the files while the agent works and keeps your place.

## Commit

1. Choose **Uncommitted**.
2. Untick the files you want to leave out. A file that appears while you're reading starts unticked.
3. Write a message, or press the sparkle button to have one written.
4. Press **Commit**. **Commit and push** is behind its arrow.

Commits use your own Git identity, signing and hooks.

## Connect GitHub

Unblock uses the account you're signed in to with the [GitHub CLI](https://cli.github.com). Run `gh auth login` if you haven't.

If you have several accounts, choose one in **Settings → Source control**, or a different one for a repository. GitHub is the only code host Unblock supports today.

## Work with a pull request

Ask the agent to open a pull request, and it is linked to the thread. Its tab shows the description, checks, reviews and commits, and lets you review, mark it ready and merge.

From the tab's menu, have the thread **watch** the pull request. The agent wakes when checks finish, a review or comment arrives, or the pull request merges or closes. Ask it to fix what fails and it can work through the review without you.

Unblock merges only the commit you were looking at. If someone pushed in the meantime, it refuses.

## Choose who writes the text

Commit messages, pull request descriptions and branch names are written by a small, fast model. Choose which in **Settings → Providers → Text generation**.
