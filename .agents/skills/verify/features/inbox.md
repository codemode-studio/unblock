# Read and mark an item

## Sub-features

Project discovery, refresh and seen state.

## How to get to it (user POV)

Add a Git checkout with `projects.add`, run `inbox.refresh` and open `inbox.list`.

## Driving it with vp run verify:inbox

Check that two issues and a pull request match the fixture URLs. After `inbox.markSeen`, one item has a timestamp and `unread` drops from three to two. Check both again after the offline restart.

## Gotchas

A missing origin or account leaves the inbox empty. Check the refresh result and the recorded GitHub operations.
