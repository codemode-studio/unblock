---
name: verify
description: Verify Unblock inbox and thread changes through the desktop, kernel, CLI, Git and stdio MCP. Use before a PR or when reproducing an integration failure.
---

## Launch and drive

From the repository root, use Node 22.20+ with Vite+. Run `vp i --frozen-lockfile` if dependencies are missing. Each run owns a scratch home, Git repository, kernel and scripted agent. Neither needs credentials.

- `vp run verify:inbox` checks the [inbox journeys](features/README.md) through the CLI and stdio MCP with a loopback GitHub fixture.
- `vp run verify:desktop` needs Rust and a graphical session. Rune's inspector drives a real window through live text, approvals and thread creation. It checks that Steer reaches the active run, queued input starts after Stop, and both messages survive a kernel restart. The CLI checks persisted state and the scripted agent reports what it received. See [desktop checks](../../../apps/app/AGENTS.md) for fixture mode.

## Doctor

Run `vp run scratch list`. Match the printed name to the home in the evidence. During verification, `UNBLOCK_HOME="$PWD/.scratch/tmp/<name>/home" vp run un status --json` should show projects, threads, scripted, source-control, github and inbox active. The runner checks them before work and after restarting.

## Evidence and cleanup

Require exit zero and `complete: true` in the printed `.scratch/proof/` JSON. Check the revision and dirty flag before attributing a result to a commit. Inspect the command replies and kernel PIDs, plus GitHub operations for inbox runs. Desktop runs keep screenshots and Rune element trees in the matching directory. GitHub and model responses are fixtures.

The runner stops its services and deletes the scratch home, keeping evidence local. If interrupted, use `vp run scratch down <name>` only for the run you started.
