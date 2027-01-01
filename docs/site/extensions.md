---
title: Extensions
description: Change Unblock by asking an agent, or add extensions other people made.
---

Everything in Unblock is an extension, from the sidebar to the terminal. You can turn built-in ones off, add your own, and change the app while it runs.

## Ask an agent

In any thread with full access:

```text
Build an extension that shows my open pull requests in the sidebar.
```

It appears as soon as the agent saves it. Each change is a card in the thread, where you can look at it and choose **Keep** or **Undo**. If a change doesn't load, the version that worked stays.

To write one by hand, see [Write an extension](/unblock/docs/write-an-extension).

## Add one from elsewhere

In **Extensions**, choose **Add extension** and give a source:

| Source                           | Updates | What its code can reach                         |
| -------------------------------- | ------- | ----------------------------------------------- |
| A folder on your computer        | No      | Everything your user account can                |
| A Git URL or GitHub `owner/repo` | Yes     | Only its own folder, plus what Unblock gives it |

An extension from Git runs in a sandbox with no network, programs or other files. On Linux the sandbox needs `bubblewrap`.

:::caution
Add a folder only if you trust its code. It runs with no sandbox.
:::

Unblock looks for updates when it starts and every six hours. An update that asks for more than it had waits for your approval. To stop updates, turn off **Update extensions automatically**.

## Turn off, remove and restore

Built-in extensions can be turned off but not removed. Removing one of yours keeps the data it stored, and the last 20 you removed can be restored.

If an extension you added stops Unblock from responding, Unblock restarts with it turned off and says why in **Extensions**.
