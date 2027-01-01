---
title: Your first thread
description: Add a project, send an agent a task, review what it changed and commit it.
---

This takes you from an empty window to a reviewed commit. You need [Unblock installed](/unblock/docs/install) and one [agent signed in](/unblock/docs/providers).

## 1. Add a project

Open the command palette with <kbd>Ctrl</kbd> <kbd>K</kbd>, or <kbd>⌘</kbd> <kbd>K</kbd> on a Mac, and add a project. Choose one of:

- **Local folder**, for code already on this computer
- **Git URL**, to clone a repository
- **New project**, for a new folder with a Git repository in it

## 2. Start a thread

Press <kbd>Ctrl</kbd> <kbd>N</kbd> or <kbd>⌘</kbd> <kbd>N</kbd>. Before you write, check the controls around the message field:

- **Model.** The agent and model that will do the work.
- **Access.** What the agent may do without asking. New threads start with **Full access**, which runs commands and edits files with no approval. Choose **Ask for approval** if you want to see each step first. [Permissions](/unblock/docs/permissions) compares the four modes.
- **Working copy.** **New worktree** gives the thread its own branch and files, so your checkout stays as it is. **Current checkout** works in the folder you have open. The button at the right, below the message field, names the branch the thread starts from and lets you pick another.

Ask for something small and checkable, such as:

```text
Find the slowest test in this project, explain why it is slow, and make it faster without changing what it checks.
```

## 3. Answer and steer

A pill over the message field, called the island, says what the thread is doing. When the agent needs you, it opens into a card with the command or question.

![An approval card asking whether to run a command, with Decline, Always allow this session and Approve](images/approval.webp)

You don't have to wait for it to finish. Write a follow-up while it works and press <kbd>Enter</kbd> to steer it, or press **Stop**.

You can also close the window. The agent keeps working while the computer is awake, and Unblock can notify you when it finishes or needs an answer.

## 4. Review the changes

Press <kbd>Ctrl</kbd> <kbd>D</kbd> or <kbd>⌘</kbd> <kbd>D</kbd> to open **Review**. Read the diff, untick any file you don't want, write a message and press **Commit**. The sparkle button writes the message for you.

If the result isn't right, say what to change, or [rewind the conversation](/unblock/docs/messages#rewind) to an earlier message along with the files.

## 5. Finish

Ask the agent to open a pull request, or push from **Review**. When you're done, [settle the thread](/unblock/docs/threads#settle-a-thread) to take it out of your way. It keeps its history.

## Next

- [Organize many threads](/unblock/docs/threads)
- [Work with files, models and machines in a message](/unblock/docs/messages)
