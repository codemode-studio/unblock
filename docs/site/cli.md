---
title: Command line
description: Run any Unblock action from a terminal or script with un.
---

`un` comes with the app. It talks to the same kernel, the background process that holds your threads, so a change you make in one shows in the other.

## Run a command

Everything you can do in the app is a command with an id:

```sh
un run themes.list
un run threads.search --input '{"query":"login bug"}'
```

Input and output are JSON, so it works with tools like `jq`. In a thread's terminal, `un` has that thread's access and no more.

## Follow changes

A stream prints the current state, then each change as it happens, one JSON object a line:

```sh
un watch inbox.unread
```

Run `un watch` alone to list the streams.

## All subcommands

| Command                               | What it does                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| `un status`                           | Says whether the kernel runs, and what it's doing. Exits with 3 if it doesn't. |
| `un serve --detach`                   | Starts the kernel in the background                                            |
| `un stop`                             | Stops it                                                                       |
| `un logs --follow`                    | Prints its log as it grows                                                     |
| `un run <command>`                    | Runs a command                                                                 |
| `un watch [stream]`                   | Follows a stream                                                               |
| `un mcp`                              | [Serves commands to an agent](/unblock/docs/outside-agents)                    |
| `un ext list`                         | Lists extensions                                                               |
| `un space`                            | Lists, creates and removes [spaces](/unblock/docs/spaces)                      |
| `un pair`, `un approve`, `un connect` | Pair [devices](/unblock/docs/machines)                                         |
| `un link`, `un links`, `un unlink`    | Link machines                                                                  |
| `un backup`, `un restore`             | [Back up a space](/unblock/docs/backup)                                        |
| `un uninstall`                        | Removes Unblock and keeps your data                                            |

Add `--help` to any of them for its flags.

## Use another space or machine

| Flag               | Environment variable |
| ------------------ | -------------------- |
| `--space work`     | `UNBLOCK_SPACE`      |
| `--machine studio` | `UNBLOCK_MACHINE`    |

`UNBLOCK_HOME` changes the folder Unblock keeps its data in, which is `~/.un`.

## Complete commands with Tab

```sh
un --completions zsh
```

It prints a script for your shell. It also knows `bash` and `fish`.
