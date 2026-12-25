# 2.5.1 release validation

**Status recorded 2026-12-25:** prepared, not tagged and not submitted to Chrome Web Store. The public listing shows 2.5.0.

## Automated checks — 2026-12-25

Run on macOS with Node 25.9.0 after a clean `npm ci`. CI repeats them on Windows with Node 24 for the pull request and for the tag.

| Check | Result |
|---|---|
| Dependency audit | 0 reported vulnerabilities |
| TypeScript | Passed |
| Unit and DOM regression tests | 579 passed across 27 files |
| Native filter-response comparison | 6,075 comparisons; maximum error 0.00001404 dB |
| Native AudioWorklet renders | 15 scenarios across 44.1, 48 and 96 kHz |
| Production build | Passed; dependency licenses included |
| Built-extension UI smoke | Passed; no page errors |
| Package contents | Version 2.5.1 in the manifest, worker, engine and popup; the same four permissions as 2.5.0; no debug or development-server markers; both locales within the store limits |

## Capture in real Chromium

The packaged files ran in Chromium against local test pages that play a tone and contain a frame. Chrome APIs were not mocked. The test copy of the manifest had host access added, because the probe starts capture without a click on the toolbar button.

| Scenario | Result |
|---|---|
| Frame navigation, `pushState`, reload, same-site link, Back | Capture stayed on each time |
| Moving to another site | Capture stopped |
| Output peak on start, after navigation, on another site, and after Stop and Start | 0.891 of full scale each time, which is the −1 dBFS ceiling |

## Update from 2.5.0

A preset, a site rule and a global curve were made through the 2.5.0 popup. The same browser profile was then opened with 2.5.1. Stored data was identical, and the popup showed the same presets, rule and band values.

## Not checked

- Capture started by a real click on the toolbar button. Go through the Pre-submit list in [DEPLOY.md](../../DEPLOY.md) before uploading to the store.
- YouTube and other streaming sites, protected media, fullscreen, and subjective listening.
- Browsers other than Chromium.

## Package

The store package is built by CI from the `v2.5.1` tag and attached to the GitHub Release. Record its size and SHA-256 here once it exists.
