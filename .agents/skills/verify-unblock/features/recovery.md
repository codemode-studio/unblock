# Recover and resume

## Sub-features

Partial failure, durable links and the first message.

## How to get to it (user POV)

If starting returns `linkError`, use the returned thread ID and the item's URL with `threads.linkIssue`. Continue with `threads.send`.

## Driving it with vp run verify:inbox

The fixture withdraws one issue, then restores it. Check for exactly three threads after relinking and again after a restart with GitHub offline. Match the send and wait run IDs and read the user message and scripted reply in `threads.get`.

## Gotchas

Starting again creates another thread. The retry must use the original ID. The scripted agent substitutes for model execution.
