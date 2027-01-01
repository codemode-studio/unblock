---
title: Workflows
description: Run a job with several steps that waits for answers and survives restarts.
---

A workflow is a job with fixed steps, such as shipping a release. Some steps run an agent, some run code, and some ask you a question. If Unblock restarts, the workflow goes on from the step it was at. If a step fails, it pauses until you retry it.

Use an [automation](/unblock/docs/automations) when one prompt is enough, and a workflow when the order matters or a person has to decide something on the way.

## Start from a template

Open **Automations → Workflows** and choose one:

| Template               | What it does                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------- |
| **Ship a release**     | Checks the default branch, writes the notes, asks you to publish, then tags, waits for CI and publishes |
| **Fix a reported bug** | Reads an issue, reproduces the bug, opens a pull request with a fix and asks you to merge it            |
| **Land a stack**       | Asks you to land a stack of pull requests, then merges each one once its checks pass                    |
| **Second opinion**     | Has two models review a pull request without seeing each other's review, then compares them             |

Pick its project, models and permissions, and optionally what starts it.

## Follow a run

The run shows each step and what it returned, with a link to any thread it started. Questions wait for you there. Only a person can answer them, so an agent can't approve its own release.

## Limits

Four runs can go or wait at the same time, and one run can take 200 steps. A run that reaches the limit pauses. Change both by [setting id](/unblock/docs/settings): `workflows.maxRunning` and `workflows.maxSteps`.

## Write your own

A workflow is an [extension](/unblock/docs/extensions) written in TypeScript, so the easiest way is to ask an agent:

```text
Build a workflow that bumps the version, waits for CI, asks me to approve the notes and then publishes the release.
```

The [extension guide](https://github.com/codemode-studio/unblock/blob/main/docs/writing-an-extension.md) has the details.
