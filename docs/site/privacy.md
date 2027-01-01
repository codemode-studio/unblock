---
title: Privacy
description: What stays on your computer, and what Unblock sends.
---

Unblock has no account and sends no analytics. Your threads, settings and bots are in `~/.un` on your computer.

Your agents do send data. What you write, and the code they read, goes to the company behind the agent you chose, under your agreement with it.

## What Unblock itself connects to

| Where                                                                  | Why                                                                                               | How to stop it                                             |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| GitHub releases                                                        | Looks for updates every hour                                                                      |                                                            |
| `raw.githubusercontent.com`                                            | Looks for new models every hour                                                                   | Empty `threads.modelListUrl`                               |
| npm, your agents' makers and, on Arch and Omarchy, your pacman mirrors | Looks for new versions of your agents every hour                                                  | Turn off **Check for updates** in **Settings → Providers** |
| Your code host, such as GitHub                                         | Shows pull requests, issues and checks                                                            | Don't connect an account                                   |
| Your repositories' remotes                                             | Fetches every 30 seconds while a repository's status is open                                      | Set `git.fetchInterval` to 0                               |
| npm, GitHub and Cisco                                                  | Downloads the Claude Agent SDK, Android screen tools and a video decoder when you first need them |                                                            |
| LiteLLM's price list on GitHub                                         | Estimates what your usage costs                                                                   |                                                            |

Change a setting by its id as in [Settings](/unblock/docs/settings#from-a-terminal). Extensions you add, and links between your machines, make their own connections.

## Secrets

Secrets are saved in files that only your user account can read. They aren't encrypted, so use disk encryption to protect them if your computer is lost.

Unblock hides the secrets it knows about when they turn up in a thread. See [Permissions and secrets](/unblock/docs/permissions#secrets).

## Usage

The usage page reads the session files your agents keep on your computer. It does so only after you allow it.

## Delete your data

Deleting a thread deletes its conversation and its worktree. To remove everything, uninstall Unblock and then delete `~/.un`. Your agents keep their own copies of sessions in their own folders.
