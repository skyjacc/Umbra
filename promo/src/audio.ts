// Two original "tabs" are synthesised here, then played through Umbra's own chain: buildChain and
// the limiter come out of public/offscreen.js unchanged. The film never fakes a before or an after.
import { DURATION, END, FPS, movieBands, movieLevel, musicHeard, musicLevel } from './script';
import { flatBands } from '@/lib/sound-profile';
import type { Band } from '@/lib/audio';

const SR = 48000;
const LEN = DURATION * SR;
const BEAT = 0.5;
const midi = (n: number) => 440 * Math.pow(2, (n - 69) / 12);

let seed = 7;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;

function noiseBuffer(ctx: BaseAudioContext, sec: number) {
  const b = ctx.createBuffer(1, Math.ceil(sec * SR), SR);
  const d = b.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = rnd();
  return b;
}
function room(ctx: BaseAudioContext, sec: number, tone: number) {
  const b = ctx.createBuffer(2, Math.ceil(sec * SR), SR);
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < d.length; i++) {
      const x = i / d.length;
      lp += (rnd() - lp) * (tone * (1 - 0.7 * x));
      d[i] = lp * Math.pow(1 - x, 2.6) * Math.min(1, i / 300);
    }
  }
  const n = ctx.createConvolver();
  n.buffer = b;
  return n;
}

type Dest = AudioNode;
const gainNode = (ctx: BaseAudioContext, v: number, to: Dest) => { const g = ctx.createGain(); g.gain.value = v; g.connect(to); return g; };
const panned = (ctx: BaseAudioContext, p: number, to: Dest) => { const n = ctx.createStereoPanner(); n.pan.value = p; n.connect(to); return n; };
const filter = (ctx: BaseAudioContext, type: BiquadFilterType, f: number, q: number, to: Dest, g = 0) => {
  const n = ctx.createBiquadFilter(); n.type = type; n.frequency.value = f; n.Q.value = q; n.gain.value = g; n.connect(to); return n;
};
/** Attack and decay with no corners: the gain never jumps, and every voice is silent before it stops. */
function env(ctx: BaseAudioContext, t: number, a: number, peak: number, d: number, to: Dest) {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(peak, t + a);
  g.gain.setTargetAtTime(0, t + a, d / 3);
  g.connect(to);
  return g;
}
/** `d` is the decay given to env; the oscillator runs on until that decay is 80 dB down. */
function tone(ctx: BaseAudioContext, type: OscillatorType, f: number, t: number, d: number, to: AudioNode, detune = 0) {
  const o = ctx.createOscillator();
  o.type = type; o.frequency.value = f; o.detune.value = detune;
  o.connect(to); o.start(t); o.stop(t + 0.03 + d * 3.1);
  return o;
}

async function song(): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, LEN, SR);
  // The "thin mix": the low end of the recording itself is held back before any EQ sees it.
  // Filters and gains only. Nothing here may clip, saturate or compress, or it rasps once Umbra lifts it.
  const mixBus = filter(ctx, 'lowshelf', 170, 0.7, ctx.destination, -9);
  const wet = room(ctx, 1.9, 0.22);
  wet.connect(gainNode(ctx, 0.5, mixBus));
  const duck = gainNode(ctx, 1, mixBus); // everything that breathes with the kick
  const noise = noiseBuffer(ctx, 2);
  const hiss = (t: number, d: number, to: AudioNode) => { const n = ctx.createBufferSource(); n.buffer = noise; n.connect(to); n.start(t, Math.abs(rnd()) * 1.2, 0.03 + d * 3.1); };

  // F – Am – C – G, one bar each, moving by small steps.
  const chords = [[57, 60, 64, 69], [57, 60, 64, 67], [55, 60, 64, 67], [55, 59, 62, 69]];
  const roots = [41, 45, 48, 43];
  const lead = [[72, 76, 79, 76, 72, 69], [72, 76, 79, 81, 79, 76], [72, 76, 79, 84, 79, 76], [71, 74, 79, 83, 79, 74]];

  const echo = ctx.createDelay(1); echo.delayTime.value = BEAT * 0.75;
  echo.connect(filter(ctx, 'lowpass', 2400, 0.5, gainNode(ctx, 0.3, echo)));
  echo.connect(gainNode(ctx, 0.45, panned(ctx, 0.4, duck)));

  // Electric piano out of plain sines: a body, its octave and a short soft bell.
  const keys = (t: number, notes: number[], vel: number, d: number) => notes.forEach((n, i) => {
    const p = panned(ctx, (i - 1.5) * 0.2, duck), at = t + i * 0.008, f = midi(n);
    const e = env(ctx, at, 0.007, vel * 0.1, d, p);
    e.connect(gainNode(ctx, 0.35, wet));
    tone(ctx, 'sine', f, at, d, e);
    tone(ctx, 'sine', f * 2, at, d * 0.6, env(ctx, at, 0.006, vel * 0.04, d * 0.6, p));
    tone(ctx, 'sine', f * 4, at, 0.22, env(ctx, at, 0.004, vel * 0.03, 0.22, p));
  });

  const bars = Math.floor(END / 2);
  for (let bar = 0; bar <= bars; bar++) {
    const t0 = bar * 2;
    const c = chords[bar % 4], r = roots[bar % 4];
    const at = (beat: number) => t0 + beat * BEAT;
    const inside = (t: number) => t < END - 0.01;

    // Pad.
    if (inside(t0)) c.forEach((n, i) => [-4, 4].forEach((cents) => {
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(0.03, t0 + 0.6); g.gain.setTargetAtTime(0, Math.min(t0 + 1.8, END - 0.05), 0.11);
      g.connect(panned(ctx, cents / 8, filter(ctx, 'lowpass', 3200, 0.5, duck))); g.connect(gainNode(ctx, 0.5, wet));
      tone(ctx, 'triangle', midi(n + (i ? 12 : 0)), t0, 0.9, g, cents);
    }));
    [[0, 1, 1.5], [1.5, 0.7, 0.8], [2.75, 0.85, 1], [3.5, 0.55, 0.6]].forEach(([b, v, d]) => inside(at(b)) && keys(at(b), c, v, d));

    // Bass: there from the first beat, but thin, because this is the tab that sounds flat.
    [[0, 0, 1], [1.5, 0, 0.55], [2, 0, 0.6], [2.75, 7, 0.5], [3.5, 0, 0.5]].forEach(([b, up, d]) => {
      const t = at(b); if (!inside(t)) return;
      const f = midi(r + up), e = env(ctx, t, 0.012, 0.2, d, duck);
      tone(ctx, 'sine', f, t, d, e);
      tone(ctx, 'sine', f * 2, t, d, gainNode(ctx, 0.2, e));
      tone(ctx, 'sine', f * 3, t, d, gainNode(ctx, 0.07, e));
    });

    // Lead line: soft mallets with an echo.
    [0, 3, 6, 8, 11, 14].forEach((step, i) => {
      const t = t0 + (step * BEAT) / 4; if (!inside(t)) return;
      const f = midi(lead[bar % 4][i]);
      const e = env(ctx, t, 0.004, i % 3 ? 0.075 : 0.1, 0.36, panned(ctx, i % 2 ? -0.3 : 0.25, duck));
      e.connect(gainNode(ctx, 0.5, echo)); e.connect(gainNode(ctx, 0.35, wet));
      tone(ctx, 'triangle', f, t, 0.36, e);
      tone(ctx, 'sine', f * 4, t, 0.09, env(ctx, t, 0.003, 0.035, 0.09, duck));
    });

    for (let b = 0; b < 4; b++) {
      const t = at(b); if (!inside(t)) continue;
      // Kick, and a dip that eases in and out around it.
      const o = tone(ctx, 'sine', 52, t, 0.3, env(ctx, t, 0.004, 0.3, 0.3, mixBus));
      o.frequency.setValueAtTime(130, t); o.frequency.setTargetAtTime(52, t, 0.022);
      duck.gain.setTargetAtTime(0.62, Math.max(0, t - 0.004), 0.012); duck.gain.setTargetAtTime(1, t + 0.07, 0.09);
      // Brushed backbeat.
      if (b % 2) { const n = env(ctx, t, 0.004, 0.24, 0.16, mixBus); n.connect(gainNode(ctx, 0.5, wet)); hiss(t, 0.16, filter(ctx, 'bandpass', 2200, 0.6, n)); }
      // Shaker.
      for (let q = 0; q < 4; q++) {
        const h = t + (q * BEAT) / 4 + (q % 2 ? 0.014 : 0); if (!inside(h)) continue;
        const d = q === 2 ? 0.15 : 0.06;
        hiss(h, d, filter(ctx, 'highpass', 6200, 0.6, env(ctx, h, 0.005, q === 2 ? 0.2 : q === 0 ? 0.1 : 0.14, d, panned(ctx, 0.2, mixBus))));
      }
    }
  }
  // Last chord, left to ring over the title.
  keys(END, [53, 57, 60, 64, 67, 72], 1.05, 3);
  keys(END + 0.05, [76, 79, 84], 0.7, 2.6);
  tone(ctx, 'sine', midi(41), END, 2.4, env(ctx, END, 0.012, 0.22, 2.4, mixBus));
  { const o = tone(ctx, 'sine', 50, END, 0.45, env(ctx, END, 0.004, 0.3, 0.45, mixBus)); o.frequency.setValueAtTime(130, END); o.frequency.setTargetAtTime(50, END, 0.024); }
  hiss(END, 0.5, filter(ctx, 'highpass', 5500, 0.6, env(ctx, END, 0.01, 0.1, 1.3, mixBus)));
  return ctx.startRendering();
}

async function movie(): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, LEN, SR);
  const wet = room(ctx, 3.2, 0.12); wet.connect(gainNode(ctx, 0.6, ctx.destination));
  const dry = gainNode(ctx, 0.7, ctx.destination);
  const noise = noiseBuffer(ctx, 5);
  const T = 21.2;
  // Low strings, slowly opening. Triangles, not saws: a stack of low saws growls.
  const open = filter(ctx, 'lowpass', 300, 0.5, dry); open.connect(gainNode(ctx, 0.6, wet));
  open.frequency.setValueAtTime(300, T); open.frequency.exponentialRampToValueAtTime(2600, END);
  [38, 45, 50, 57, 62, 65].forEach((n, i) => [-5, 5].forEach((cents) => {
    const g = ctx.createGain(); g.connect(panned(ctx, (i - 2.5) * 0.2, open));
    g.gain.setValueAtTime(0, T); g.gain.linearRampToValueAtTime(0.045, T + 0.9); g.gain.linearRampToValueAtTime(0.065, END - 0.1); g.gain.setTargetAtTime(0, END - 0.1, 0.07);
    tone(ctx, 'triangle', midi(n), T, 1.5, g, cents);
  }));
  // Drums in a big room.
  for (const [t, v] of [[22, 1], [23, 0.55], [23.5, 0.7], [24, 1], [24.5, 0.75]]) {
    const e = env(ctx, t, 0.006, 0.42 * v, 0.7, dry); e.connect(gainNode(ctx, 0.4, wet));
    const o = tone(ctx, 'sine', 48, t, 0.7, e); o.frequency.setValueAtTime(95, t); o.frequency.setTargetAtTime(48, t, 0.045);
  }
  // A single bell line over the top.
  [[22.25, 74], [22.75, 77], [23.25, 81], [24.25, 79]].forEach(([t, n]) => {
    const e = env(ctx, t, 0.006, 0.11, 1.2, dry); e.connect(gainNode(ctx, 0.8, wet));
    tone(ctx, 'sine', midi(n), t, 1.2, e); tone(ctx, 'sine', midi(n) * 3, t, 0.4, env(ctx, t, 0.005, 0.012, 0.4, dry));
  });
  // Wind.
  const w = ctx.createBufferSource(); w.buffer = noise; w.loop = true;
  const wind = ctx.createGain(); wind.gain.setValueAtTime(0, T); wind.gain.linearRampToValueAtTime(0.03, 22.6); wind.gain.setTargetAtTime(0, END - 0.1, 0.07); wind.connect(dry);
  const wf = filter(ctx, 'bandpass', 700, 0.9, wind); wf.frequency.setValueAtTime(500, T); wf.frequency.linearRampToValueAtTime(1300, END); w.connect(wf); w.start(T); w.stop(END + 0.6);
  return ctx.startRendering();
}

const key = (b: Band[]) => b.map((x) => `${x.frequency.toFixed(3)}/${x.gain.toFixed(3)}`).join();

async function master(a: AudioBuffer, b: AudioBuffer, level: number) {
  const ctx = new OfflineAudioContext(4, LEN, SR);
  ctx.destination.channelInterpretation = 'discrete';
  const source = (await (await fetch('/offscreen.js')).text()).split(/\/\/ Capture\r?\n/)[0];
  const { buildChain, setupOutputNodes } = new Function('ctx', 'chrome', source + ';audioContext=ctx;return {buildChain,setupOutputNodes};')(
    ctx, { runtime: { getURL: (n: string) => '/' + n } }
  );
  await setupOutputNodes();
  const taps = ctx.createChannelMerger(4); taps.connect(ctx.destination);
  const toEngine = (bands: Band[]) => bands.map((x) => ({ f: x.frequency, g: x.gain, q: x.q }));
  const tab = (buffer: AudioBuffer, first: Band[], heard: ((t: number) => Band[]) | null, vol: (t: number) => number, tap: number) => {
    const e: any = {};
    buildChain(e, toEngine(first), 1);
    const src = ctx.createBufferSource(); src.buffer = buffer;
    const v = ctx.createGain(); v.gain.value = 0;
    src.connect(v); v.connect(e.preGain); src.start();
    for (let i = 0; i < DURATION * FPS; i++) v.gain.setTargetAtTime(vol(i / FPS) * level, i / FPS, 0.004);
    if (heard) {
      let last = key(first);
      for (let i = 0; i < DURATION * FPS; i++) {
        const now = heard(i / FPS), k = key(now);
        if (k === last) continue;
        last = k;
        // The engine's own 12 ms glide (PARAM_TC), scheduled ahead of time.
        now.forEach((x, j) => { e.filters[j].frequency.setTargetAtTime(x.frequency, i / FPS, 0.012); e.filters[j].gain.setTargetAtTime(x.gain, i / FPS, 0.012); });
      }
    }
    const mono = ctx.createGain(); mono.channelCount = 1; mono.channelCountMode = 'explicit';
    e.postGain.connect(mono); mono.connect(taps, 0, tap);
  };
  tab(a, flatBands(), musicHeard, musicLevel, 2);
  tab(b, movieBands(), null, movieLevel, 3);
  return ctx.startRendering();
}

/** AnalyserNode's own recipe — Blackman window, 4096 points, 0.7 smoothing — one frame at a time. */
function spectra(x: Float32Array): Int8Array {
  const N = 4096, half = N / 2, frames = DURATION * FPS;
  const win = Float64Array.from({ length: N }, (_, i) => 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / N) + 0.08 * Math.cos((4 * Math.PI * i) / N));
  const cos = Float64Array.from({ length: half }, (_, i) => Math.cos((2 * Math.PI * i) / N)), sin = Float64Array.from({ length: half }, (_, i) => -Math.sin((2 * Math.PI * i) / N));
  const rev = Uint16Array.from({ length: N }, (_, i) => { let r = 0; for (let b = 0; b < 12; b++) r |= ((i >> b) & 1) << (11 - b); return r; });
  const re = new Float64Array(N), im = new Float64Array(N), held = new Float64Array(half), result = new Int8Array(frames * half);
  for (let f = 0; f < frames; f++) {
    const end = Math.round((f / FPS) * SR);
    for (let i = 0; i < N; i++) { const j = end - N + i; re[rev[i]] = j >= 0 && j < x.length ? x[j] * win[i] : 0; }
    im.fill(0);
    for (let size = 2; size <= N; size *= 2) for (let s = 0; s < N; s += size) for (let k = 0, h = size / 2, step = N / size; k < h; k++) {
      const c = cos[k * step], d = sin[k * step], p = s + k, q = p + h;
      const tr = re[q] * c - im[q] * d, ti = re[q] * d + im[q] * c;
      re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti;
    }
    for (let k = 0; k < half; k++) {
      held[k] = 0.7 * held[k] + 0.3 * (Math.hypot(re[k], im[k]) / N);
      result[f * half + k] = Math.max(-128, Math.min(0, Math.round(20 * Math.log10(held[k] + 1e-9))));
    }
  }
  return result;
}

(window as any).render = async (level: number) => {
  const mixed = await master(await song(), await movie(), level);
  const [l, r, a, b] = [0, 1, 2, 3].map((c) => mixed.getChannelData(c));
  const pcm = new Float32Array(l.length * 2);
  for (let i = 0; i < l.length; i++) { pcm[2 * i] = l[i]; pcm[2 * i + 1] = r[i]; }
  const peaks = new Float32Array(DURATION * FPS);
  for (let f = 0; f < peaks.length; f++) for (let end = Math.round((f / FPS) * SR), i = Math.max(0, end - 4096); i < end; i++) peaks[f] = Math.max(peaks[f], Math.abs(l[i]), Math.abs(r[i]));
  const post = (name: string, data: ArrayBufferView) => fetch('/save?name=' + name, { method: 'POST', body: data as BodyInit });
  await post('mix.f32', pcm); await post('music.fft', spectra(a)); await post('movie.fft', spectra(b)); await post('peaks.f32', peaks);
  return { peak: Math.max(...peaks) };
};
(window as any).ready = true;
