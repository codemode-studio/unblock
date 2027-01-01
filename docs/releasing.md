# Releasing Unblock

## Tags

The [Release workflow](../.github/workflows/release.yml) makes the tags:

- **Nightly**, daily or by hand: the newest `main` commit whose CI passed, when it is ahead of the last nightly, as `vX.Y.Z-nightly.N`. `X.Y.Z` is the version after the newest stable release.
- **Stable**, by hand only: the latest nightly's commit as the `X.Y.Z` it previewed, so stable ships only what nightly already ran. To cut one, run Actions → Release → Run workflow on `main` with track `stable`, and a version to use another number.

`node scripts/release.ts nightly|stable` prints the tag a run would make without pushing it.

A push to `main` runs only the tests it can break, on x86_64 Linux. The whole suite runs on x86_64 Linux and macOS for the tag, with the package tests on arm64 Linux too, and nothing is published until it passes.

## Publishing

A tag publishes only while the repository variable `PUBLISH_DOWNLOADS` is `true` (Settings → Secrets and variables → Actions → Variables). Each new tag then also [builds the download](../.github/workflows/download.yml) for both processors, tries it on clean systems, attests it and publishes a GitHub release. A build stops on a dependency whose licence doesn't allow shipping it.

The macOS app goes out in the same release only when it lived through its [trial](../.github/workflows/download-mac.yml) and Apple notarized it. Otherwise the release is for Linux alone and says so. Signing needs `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` as secrets of the environment `mac-signing`, which only `main` may use.

Installed copies run only what `release.yml` signed on `main` in this repository. Before renaming either one, ship a version that also accepts the new name.

## Build a download yourself

On Linux with podman and Node, on the kind of processor it is for:

```sh
node scripts/download/build.ts          # .scratch/download/out/, from the last commit
scripts/download/try.sh <file> ubuntu:20.04 archlinux:latest   # use it on clean systems
sh .scratch/download/out/install.sh <file>
```

On a Mac with Xcode 26 and Rust, `build.ts` leaves the app in an archive, and `scripts/download/package-mac.sh Unblock.app Unblock.dmg` signs it for that Mac alone. `try-mac.ts` lives through an install of it, and takes over the Mac's own Unblock, so it runs only on CI.

## The browser engine

The browser engine has [a workflow of its own](../.github/workflows/engine.yml), run by hand when `scripts/engine/` changes. It builds and signs the engine, and with a tag such as `browser-engine-158.0.7.59` it also publishes it.

Then write the names, sizes and hashes from its `SHA256SUMS` in `apps/app/crates/browser-pane/src/source.rs`: the app takes no other engine.
