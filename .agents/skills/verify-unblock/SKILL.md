---
name: verify-unblock
description: Verify Unblock inbox and thread changes through the running kernel, CLI, Git and stdio MCP. Use before a PR or when reproducing an inbox failure.
---

## Launch and drive

From the repository root, use Node 22.20+ with Vite+. Run `vp i --frozen-lockfile` if dependencies are missing. Run `vp run verify:inbox`. Each run owns a fresh scratch home, a Git repository, a kernel, a loopback GitHub fixture and a scripted agent. It needs no credentials. See the [feature map](features/README.md) for the assertions.

## Doctor

Run `vp run scratch list`. Match the printed name to the home in the evidence. During verification, `UNBLOCK_HOME="$PWD/.scratch/tmp/<name>/home" vp run un status --json` should show projects, threads, scripted, source-control, github and inbox active. The runner checks them before work and after restarting.

## Evidence and cleanup

Require exit zero and `complete: true` in the printed `.scratch/proof/in-*.json`. Check the revision and dirty flag before attributing a result to a commit. Inspect the command replies, worktree list, GitHub operations and kernel PIDs. GitHub and model responses are fixtures. This run covers neither live accounts nor the desktop UI.

The runner stops its services and deletes the scratch home, keeping evidence local. If interrupted, use `vp run scratch down <name>` only for the run you started.
