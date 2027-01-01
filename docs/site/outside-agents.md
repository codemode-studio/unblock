---
title: Control Unblock from outside
description: Let an agent or script outside the app start threads and read your projects.
---

Agents inside Unblock can already use it. To let one outside do the same, add Unblock to it as an MCP server:

```sh
claude mcp add unblock -- un mcp --level auto-accept-edits
```

For agents with a JSON config file:

```json
{
  "mcpServers": {
    "unblock": {
      "command": "un",
      "args": ["mcp", "--level", "auto-accept-edits"]
    }
  }
}
```

Then ask it something like "start a thread in unblock that fixes the failing tests". Unblock has to be running.

## Options

| Flag             | What it does                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `--level`        | What the agent may do. The default is `read-only`. See [the levels](/unblock/docs/permissions#what-agents-may-do-in-unblock). |
| `--tools search` | Lists a few tools, with one to search for the rest. Use it if all of them fill the agent's context.                           |
| `--space`        | The [space](/unblock/docs/spaces) to use                                                                                      |
| `--machine`      | A [paired machine](/unblock/docs/machines) to use instead of this one                                                         |

## From a script

Every action in Unblock is a command you can [run from a terminal](/unblock/docs/cli), with JSON in and out.
