---
title: MCP servers
description: Give every agent the same tools, and choose which threads get them.
---

Add an MCP server once in **Settings → Tools & MCP**, and any agent in Unblock can use it.

## Add a server

Choose **Add server**, then one of:

- **Command**: a program on your computer, with its command, arguments and environment.
- **URL**: a server that speaks streamable HTTP, with any headers it needs. Older servers that only speak SSE don't work.

If your agents already have servers in their own config files, import them from there.

Keys go in the secret fields. Unblock keeps them apart from your settings, so they aren't shown or synced.

### Servers that need a sign-in

For a server that uses OAuth, press **Sign in** and finish in your browser. If it doesn't register apps by itself, choose **Manual** and enter a client ID. Register `http://127.0.0.1/callback` as the redirect address.

## Choose who gets it

A new server is off until you offer it. Turn it on for every thread, for one project or for one thread. The closest choice wins: a thread's over its project's, and a project's over the server's.

## What agents may run

With **Approve for me** or **Full access**, an agent can use all of the server's tools. In the modes below those, it can use only the tools named in the server's `readOnlyTools`, which starts empty.

## Use Unblock from another agent

That's the other way around. See [Control Unblock from outside](/unblock/docs/outside-agents).
