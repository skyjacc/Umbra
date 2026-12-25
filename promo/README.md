# Store and README media

Sources for the store tile, marquee and screenshots, the demo video and the README animation. Nothing
here is part of the extension build or the store package.

| Command | Result in `promo/out/` |
|---|---|
| `node promo/sound.mjs 0.8` | soundtrack, spectra and peak levels |
| `node promo/film.mjs --lang en` | film frames, 1920 × 1080 at 60 fps (`--lang ru` for Russian) |
| `node promo/covers.mjs` | store tile, marquee, YouTube covers and six store screenshots |
| `node promo/build.mjs --lang en` | `umbra-en.mp4`, `umbra-en.gif` |

Run them in that order from the repository root; `ffmpeg` has to be on `PATH`. Renders are not
committed, except the two README animations: copy `umbra-en.gif` and `umbra-ru.gif` to
`docs/demo-en.gif` and `docs/demo-ru.gif`. Type-check with `npx tsc --noEmit -p promo`.

- `src/script.ts` is the whole film as a function of time. The picture and the sound both read the
  band values from it.
- The popup on screen is the shipped interface. `src/engine.ts` replaces its state hook, and
  `src/popup.tsx` drives its clock and turns CSS transitions off, so every frame can be redrawn.
- The music is synthesised in `src/audio.ts`, then played through `buildChain` and the output limiter
  from `public/`. `build.mjs` then adds one constant gain for the whole film and nothing else.
- Keep the source mix free of saturation and compression. Any distortion there is lifted by the EQ and
  turns into a rasp. Check: a render at half the level must be exactly half the signal.
- `mix.example` and `film.example` are reserved names, not real sites.
