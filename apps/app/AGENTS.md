# Verify the desktop app

Start with `tear-pbt` and Rune’s in-memory `Runtime<Window>` for layout and interaction invariants across window sizes and input sequences.

Before a UI PR, run `node apps/app/verify.mjs` from the repository root in a graphical desktop session. It builds the locked Rust binary, opens a real window, drives only that window through Rune’s private inspector socket and closes it. Leave the window unobscured and avoid interacting with it during the run.

The command exits nonzero on a failed assertion. Inspect the PNGs and matching element trees in the printed `.scratch/app/verify-*/` directory for clipping, focus and selection. Keep the evidence local. For a changed flow, extend the checks using element keys and observed UI state.

Reserve `cua-driver` for third-party apps or OS behavior the inspector cannot observe, such as native menus or window manager interactions.

The app uses fixtures. Approvals and messages exercise the UI without running commands or contacting a provider. The terminal replays local output, Browser opens recorded pages and pull request actions change only the running app.

For a manual panel check, open “Review the Effect 4 upgrade.” Open Files and several documents, narrow the panel and scroll the tabs with the wheel. In Linked items, use Build on #208 or MON-42. Choose the suggested project or another one and check the new thread’s project, linked issue and unsent draft. Inbox currently exposes sidebar controls. Report the gap until an inbox item can start a thread.

## Component reference

From `apps/app`, run `cargo run --locked --example components` to open the standalone Rune window. Search by name or behavior and press Enter to open the first match. The pattern pages share a local fixture session. Relaunch to reset it.

Keep the catalog in `examples/components/` so the desktop binary never imports it. Add variants to `examples.js` using the shared view helpers. Register new pages in `index.js`. Exercise the catalog with `cargo test --locked --example components`.
