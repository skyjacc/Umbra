# 2.5.1 release validation

**Status recorded 2026-12-25:** tagged `v2.5.1` and published as a [GitHub release](https://github.com/skyjacc/Umbra/releases/tag/v2.5.1). The Chrome Web Store submission is not recorded yet; the public listing shows 2.5.0.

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

## Manual check

The maintainer checked the build by hand before the tag was pushed and approved the release. Individual steps were not written down, so the items below stay listed as having no recorded result.

## No recorded result

- Capture started by a real click on the toolbar button.
- YouTube and other streaming sites, protected media, fullscreen, and subjective listening.
- Browsers other than Chromium.

## Package

CI built the store package from tag `v2.5.1` (commit `ab6f3054b3f4761f349d0ff8e6d2e11159282c8c`) and attached it to the GitHub release. The [tag run](https://github.com/skyjacc/Umbra/actions/runs/51783948717) passed, including the check that the manifest version matches the tag.

- Package: `umbra-eq-2.5.1.zip`, 675,538 bytes.
- SHA-256: `69db8c53a19f2f084810deb006a68b715afccd9fcc978df8db15ba694bb435b9`.

The checks above ran on a local build of the same source. The published file has the same size; its contents were not compared separately.
