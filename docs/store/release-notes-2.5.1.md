# Umbra EQ 2.5.1

A bug-fix release. The equalizer stays on while a page loads ads and players, and a sound that could not be saved is no longer lost without a word.

## Fixed

- The equalizer no longer switches off when an ad or an embedded player loads inside the page, or when the page is reloaded. Moving to another site still stops capture.
- An edit made just before the tab moves to another site is saved to the site it was made on.
- When the browser refuses to save a sound, preset, rule or reset, Umbra says so. An unsaved edit comes back the next time the popup opens, unless another unsaved edit has replaced it.
- Rules match `localhost` and other one-word hosts, IP addresses, patterns typed with `www.` or a port, and endings such as `co.uk`. The first matching rule still wins.
- The peak meter turns red when the sound reaches the output limit.
- Clicking a graph point without moving it saves nothing, and the right mouse button no longer starts a drag.
- Long notices wrap instead of being cut off, preset buttons have names for screen readers, and import errors are translated.

The full list is in the [changelog](https://github.com/skyjacc/Umbra/blob/main/CHANGELOG.md).

## Updating from 2.5.0

Presets, site rules and the current sound are kept. Permissions and the data Umbra stores are the same as in 2.5.0.

## Known limitations

- Chrome 116 or later is required. Protected media and browser-internal pages may not work, and Chrome may restrict fullscreen during capture.
- Each new capture requires the user to invoke Umbra for that tab.
- Auto Gain estimates EQ compensation; it does not measure loudness. The limiter is not a true-peak limiter and cannot repair distortion already present in the source.
- Audio is processed locally and is not recorded or uploaded. Presets and site rules can sync through Chrome. See the [privacy policy](https://github.com/skyjacc/Umbra/blob/main/PRIVACY.md).

The release package is `umbra-eq-2.5.1.zip`. Publishing this GitHub Release does **not** mean that Chrome Web Store has reviewed or published 2.5.1. Check the [store listing](https://chromewebstore.google.com/detail/plkncppcgglcjdkmcdeajhbfccbnnoee?utm_source=github&utm_medium=referral&utm_campaign=release_2_5_1) for its currently available version.
