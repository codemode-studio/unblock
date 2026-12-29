# Verify the desktop app

Start with `tear-pbt` and Rune’s in-memory `Runtime<Window>` for layout and interaction invariants across window sizes and input sequences.

Before a UI PR, run `node apps/app/verify.mjs` from the repository root in a graphical desktop session. It builds the locked Rust binary, opens a real window, drives only that window through Rune’s private inspector socket and closes it. Leave the window unobscured and avoid interacting with it during the run.

The command exits nonzero on a failed assertion. Inspect the PNGs and matching element trees in the printed `.scratch/app/verify-*/` directory for clipping, focus and selection. Keep the evidence local. For a changed flow, extend the checks using element keys and observed UI state.

Reserve `cua-driver` for third-party apps or OS behavior the inspector cannot observe, such as native menus or window manager interactions.

For isolated checks, run `vp run verify:persistent` from the root. Normal launch starts or reuses the kernel for the selected home and space and keeps it alive after the window closes. Use the exported scratch environment for manual tests. Pass `--space ID` to select a different local space.

Use `--fixture` to start in fixture mode. Approvals and messages exercise the UI without running commands or contacting a provider. The terminal replays local output, Browser opens recorded pages and pull request actions change only the running app.

Use the Spaces menu at the bottom of the sidebar to group threads by status or project. Settings → General → Show developer tools adds a `</>` button to the left of Update. Test kernels show it by default in orange. Other kernels default to off. It opens Developer Tools with live rendering telemetry, a Performance HUD toggle, kernel and stream diagnostics, MCP and extension status, and workspace state.

For a manual panel check, open “Review the Effect 4 upgrade.” Open Files and several documents, narrow the panel and scroll the tabs with the wheel. In Linked items, use Build on #208 or MON-42. Choose the suggested project or another one and check the new thread’s project, linked issue and unsent draft. The fixture Inbox shows grouping only. Verify Start thread against a scratch kernel with a test issue. Check that it opens a linked thread with an empty composer and keeps the original draft.

## Scratch kernel

Run `vp run verify:desktop` from the root in a graphical session. On Linux with sway installed, it opens the window on a headless sway of its own, because a window the desktop hides draws no frames and the inspector waits on them. It drives the real window through the private inspector against a disposable kernel with a scripted provider. Check the printed `.scratch/proof/` report and its screenshots. Verify that a restart restores one copy of the conversation and that a new project uses its configured model.

For manual checks, pass `--kernel-socket PATH` to the desktop binary using the socket printed by a scripted scratch kernel. The app connects only to that socket. It keeps trying after a disconnect. A lost `threads.send` or `threads.create` goes out again at most twice with its own id, which the kernel answers once. It never replays any other pending command, so check the thread before repeating one. Never use a personal kernel for verification.

Live and fixture threads share the composer and pickers. Settings → Providers controls the default and fallback models. New bots follow that default unless Settings → Bots specifies a model. Settings → Threads controls the desktop defaults for permissions and workspace. A project’s model and checkout preferences take priority. A model picked in a draft stays with that draft. Once its thread starts, it carries over to the project’s next drafts until the default changes. With no defaults, drafts start in a new worktree with full access and can inherit the selected thread’s model. Check that Send keeps the composer visible through the first snapshot. The desktop check verifies the selected worktree and access at the agent, then checks model, effort and access changes against `threads.get`.

For file picker changes, click Attach files in the live window and choose a scratch file. Send it and compare its SHA-256 with `attachments` in `scripted.next-turn`. Rune’s in-memory dialog tests bypass the OS picker and can pass with native dialogs disabled.

## Frame times

`vp run bench frames run` drives a real window against a scripted scratch kernel and reports p50, p95 and p99 frame cost and dropped frames against 165 Hz (6.06 ms) per scenario. It builds the `perf` profile and writes JSON under `.scratch/bench/`. Compare two runs with `vp run bench frames compare <before.json> <after.json>`. Keep the machine quiet and the window unobscured while it runs.

## Dev mode

`vp run dev` builds the desktop from this checkout in debug and opens it on the user's real workspace: the home `~/.un`, or `UNBLOCK_HOME`. It only connects to the kernel that runs there. With none running it starts the stable checkout's kernel, or the installed Unblock's, and says how to get one when there is neither. It keeps its own session in the space's `desktop-dev.json` and `desktop-dev-drafts.json`, so it and a stable desktop can be open on one kernel without overwriting each other's selected thread, layout or drafts.

Every view under `apps/app/views/` and each built-in extension's `views/` is read from the checkout, not from the copy built into the binary. Saving one reloads its view in place within a fraction of a second. The window stays open, reconnects to the kernel and returns to the open thread and page with its drafts. An edit that fails to load or throws while starting leaves the last good view on screen and prints the error to the terminal, as other view errors are. Rust changes and new view files need another `vp run dev`. Release builds ignore `UNBLOCK_DEV_VIEWS` and keep their built-in views.

- `vp run dev --kernel` runs this checkout's unreviewed kernel on the real workspace instead. Its storage migrations are one-way, so take `un backup` first. It refuses while another kernel runs there.
- Add `--no-window` to prepare the kernel without opening the desktop, `--space ID` for another space, and desktop arguments after `--`, such as `vp run dev -- --fixture`.

Kernel core changes need that kernel stopped and started again. Verify dev mode against scratch homes only: set `UNBLOCK_HOME` to a folder under `.scratch/`.

## Component reference

From `apps/app`, run `cargo run --locked --example components` to open the standalone Rune window. Search by name or behavior and press Enter to open the first match. The pattern pages share a local fixture session. Relaunch to reset it.

Keep the catalog in `examples/components/` so the desktop binary never imports it. Add variants to `examples.js` using the shared view helpers. Register new pages in `index.js`. Exercise the catalog with `cargo test --locked --example components`.
