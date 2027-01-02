---
title: Settings
description: How settings apply to all spaces, one space or one project, and how to change them from a terminal.
---

Most changes apply at once, with no restart.

## Where a value comes from

A setting uses the closest value it finds:

1. The project's, for settings that can differ by project
2. This space's
3. The one shared by all spaces
4. Unblock's default

A reset arrow appears beside a value you changed. It goes back to the next one in the list.

## Find a setting

| Page               | What's there                                                       |
| ------------------ | ------------------------------------------------------------------ |
| **Appearance**     | Theme, light and dark, fonts                                       |
| **Shortcuts**      | [Keyboard shortcuts](/unblock/docs/shortcuts)                      |
| **Notifications**  | What notifies you, and the sounds                                  |
| **Spaces**         | [Spaces](/unblock/docs/spaces)                                     |
| **Providers**      | [Agents and accounts](/unblock/docs/providers), default models     |
| **Projects**       | Each project's name, model, working copy and scripts               |
| **Threads**        | Default permissions and working copy, settling, snoozing, storage  |
| **Tools & MCP**    | [MCP servers](/unblock/docs/mcp-servers)                           |
| **Browser**        | Where links and pages open, page size, recordings and sign-ins     |
| **Devices**        | Whether agents can use them                                        |
| **Source control** | Accounts on GitHub and other code hosts                            |
| **Machines**       | This computer's name, who can reach it, starting with the computer |
| **About**          | Version, updates and the update track                              |

## From a terminal

Each setting has an id. List them with their descriptions, then read, change or reset one:

```sh
un run settings.list
un run settings.get --input '{"id":"threads.defaultPermissions"}'
un run settings.set --input '{"id":"threads.defaultPermissions","value":"auto"}'
un run settings.reset --input '{"id":"threads.defaultPermissions"}'
```

An agent with full access can do the same, so you can also just ask: "make new threads ask before running commands".
