# Verify the desktop app

Before a UI PR, run `node apps/app/verify.mjs` from the repository root in a graphical desktop session. It builds the locked Rust binary, opens a real window, drives only that window through Rune’s private inspector socket and closes it. Leave the window unobscured and avoid interacting with it during the run.

The command exits nonzero on a failed assertion. Inspect the PNGs and matching element trees in the printed `.scratch/app/verify-*/` directory for clipping, focus and selection. Keep the evidence local. For a changed flow, extend the checks using element keys and observed UI state.

The app uses fixtures. Approvals and messages exercise the UI without running commands or contacting a provider. Inbox opens the component gallery. Report that gap until an inbox item can start a thread.
