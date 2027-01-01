---
title: Automations
description: Start a thread on a schedule, when something happens on GitHub, or from your own scripts.
---

An automation starts a thread by itself. It has a prompt, a project, a model and a mode, plus whatever starts it. Open them with <kbd>Ctrl</kbd> <kbd>U</kbd> or <kbd>⌘</kbd> <kbd>U</kbd>.

## Create one

Describe what should run and when, and an agent sets it up:

```text
Every weekday at 9, look at yesterday's failed CI runs on main and open a pull request for the ones that are flaky tests.
```

You can also start from scratch or from a template, such as **Review new pull requests**, **Fix failing CI**, **Triage new issues** or **Update dependencies**.

## What can start it

| Trigger               | Starts a run                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Schedule**          | Every few minutes, at a time on chosen weekdays, once, or on a cron expression                                            |
| **A thread finishes** | When a thread in the project ends its work                                                                                |
| **GitHub**            | When a pull request is opened or labeled, a review is requested, a check fails, an issue is opened, or a branch is pushed |
| **Webhook**           | When something sends an authenticated HTTP request                                                                        |
| **Event topic**       | When an extension or script publishes a matching event, such as `ci.failed` or `ci.*`                                     |
| **Called with**       | When you or a script runs it                                                                                              |

An automation can have more than one trigger. GitHub triggers need a [connected account](/unblock/docs/review#connect-github).

Schedules run on your machine, so Unblock has to be running. **Missed while off** decides whether a schedule that passed in the meantime still runs once, and how late is too late.

### Webhooks

Save the automation to get its address and token. By default only programs on the same computer can reach it. The sender puts the token in the request:

```sh
curl -X POST "$WEBHOOK_URL" \
  -H "Authorization: Bearer $WEBHOOK_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"version":"1.4.0"}'
```

For services that sign their requests, you can also require an HMAC-SHA256 signature.

## Where it works

- **Working copy**: a new worktree for each run, or the project's own folder.
- **Thread**: a new one each run, or the same one every time, so the agent remembers earlier runs.
- **Runs on**: this computer, or a [linked machine](/unblock/docs/machines).

The mode you choose limits the agent as in any thread. With **Ask for approval**, a run stops and waits for you when it needs permission. See [Permissions](/unblock/docs/permissions).

## Runs

Select an automation to see its runs and open their threads. **Run now** starts one at once. Unblock keeps the last 100 runs, and deleting an automation keeps the threads it started.

Four runs can go at the same time. The rest wait their turn. To change that:

```sh
un run settings.set --input '{"id":"automations.maxRunning","value":2}'
```

To start an automation from a script, find its id and run it:

```sh
un run automations.list
un run automations.run --input '{"automationId":"<automation id>"}'
```
