# Start a thread

## Sub-features

Worktree creation, existing checkout, model selection and caller permissions.

## How to get to it (user POV)

Pass an inbox item ID, model selection and access mode to `un run inbox.startThread` or the `inbox_startThread` MCP tool.

## Driving it with vp run verify:inbox

Match the CLI issue thread's folder to `git worktree list --porcelain`. Check that the MCP pull request thread uses the original folder. Each thread must have the correct URL and zero messages and runs.

## Gotchas

The MCP session runs at `auto`. Its first request asks for full access and must fail with only the original issue thread in `threads.list`.
