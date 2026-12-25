// The film as a pure function of time. Picture and sound both read it, so the curve on screen is
// always the curve you hear: nothing here is animated twice.
import type { Band } from '@/lib/audio';
import { BUILTIN_PRESETS } from '@/lib/builtins';
import { flatBands, presetToBands } from '@/lib/sound-profile';

export const FPS = 60;
export const DURATION = 28;

export const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
export const seg = (t: number, a: number, b: number) => clamp01((t - a) / (b - a));
export const mix = (a: number, b: number, p: number) => a + (b - a) * p;
export const inOut = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
export const out = (p: number) => 1 - Math.pow(1 - p, 4);
/** Settles with one small overshoot; t in seconds since the start. */
export const spring = (t: number, f = 2.4, damp = 6.5) => (t <= 0 ? 0 : 1 - Math.exp(-damp * t) * Math.cos(2 * Math.PI * f * 0.5 * t));

export type Lang = 'en' | 'ru';
export const COPY: Record<Lang, Record<string, string[]>> = {
  en: {
    flat: ['This tab', 'sounds flat.'],
    fixed: ['Now it', 'doesn’t.'],
    bands: ['Eleven bands.', 'Drag any', 'of them.'],
    presets: ['Or start', 'with a', 'preset.'],
    off: ['Off.'],
    on: ['On.'],
    sites: ['Every site keeps its own sound.'],
    end: ['Free equalizer for Chrome.', 'Open source.']
  },
  ru: {
    flat: ['Во вкладке', 'плоский звук.'],
    fixed: ['Уже нет.'],
    bands: ['11 полос.', 'Тяните', 'любую.'],
    presets: ['Или', 'возьмите', 'пресет.'],
    off: ['Выкл.'],
    on: ['Вкл.'],
    sites: ['У каждого сайта свой звук.'],
    end: ['Бесплатный эквалайзер', 'для Chrome.', 'Открытый код.']
  }
};

export const BASS = 2; // the band the crescent holds in the opening
export const AIR = 8;
export const SWEEP = 6;

export const PRESET_AT: Array<{ t: number; name: string }> = [
  { t: 12.5, name: 'Vocal' },
  { t: 13.5, name: 'Movie' },
  { t: 14.5, name: 'Warm' },
  { t: 15.5, name: 'Bass Boost' }
];
export const BYPASS: [number, number] = [17, 18.5];
export const SAVE_AT = 20.75;
export const PAN: [number, number] = [21.5, 22.1];
export const END = 25;

export const presetBands = (name: string) => presetToBands(BUILTIN_PRESETS[name]);
const set = (bands: Band[], i: number, patch: Partial<Band>) => bands.map((b, j) => (j === i ? { ...b, ...patch } : b));
const hz = (a: number, b: number, p: number) => a * Math.pow(b / a, p);

export const presetAt = (t: number) => PRESET_AT.filter((p) => p.t <= t).at(-1)?.name ?? '';

function shaped(t: number): Band[] {
  let b = flatBands();
  const up = inOut(seg(t, 4, 5.4));
  if (up > 0) b = set(b, BASS, { frequency: hz(80, 112, up), gain: 10 * up });
  const air = inOut(seg(t, 6, 7.1));
  if (air > 0) b = set(b, AIR, { frequency: hz(5120, 6800, air), gain: 5 * air });
  // The sweep: up, left, across to the right, then down to rest.
  if (t > 9) {
    const g = 7.5 * inOut(seg(t, 9, 9.6)) - 4.5 * inOut(seg(t, 10.8, 11.4));
    const f = 1280 * Math.pow(520 / 1280, inOut(seg(t, 9.1, 9.8))) * Math.pow(3600 / 520, inOut(seg(t, 9.7, 10.8))) * Math.pow(2300 / 3600, inOut(seg(t, 10.8, 11.4)));
    b = set(b, SWEEP, { frequency: f, gain: g });
  }
  return b;
}

/** The curve stored for the music tab: what the popup shows. */
export function musicBands(t: number): Band[] {
  const name = presetAt(t);
  return name ? presetBands(name) : shaped(t);
}
export const bypassed = (t: number) => t >= BYPASS[0] && t < BYPASS[1];
/** What the music tab actually plays. Bypass sends a flat curve, exactly as the popup does. */
export const musicHeard = (t: number) => (bypassed(t) ? flatBands() : musicBands(t));
export const movieBands = () => presetBands('Movie');

/** Same curve, eased between steps, for the scenery only. */
export function sceneBands(t: number): Band[] {
  const steps = [...PRESET_AT.map((p) => p.t), ...BYPASS];
  const last = steps.filter((s) => s <= t).at(-1);
  const now = musicHeard(t);
  if (last === undefined || t - last > 0.6) return now;
  const from = musicHeard(last - 1e-3);
  const p = spring(t - last, 2.2, 9);
  return now.map((b, i) => ({ ...b, frequency: hz(from[i].frequency, b.frequency, clamp01(p)), gain: mix(from[i].gain, b.gain, p) }));
}

/** Tab levels: one tab at a time, crossing over while the camera moves between windows. */
export const musicLevel = (t: number) => (t < END - 0.02 ? 1 - seg(t, PAN[0], PAN[1]) : 1);
export const movieLevel = (t: number) => seg(t, PAN[0] - 0.1, PAN[1]) * (1 - seg(t, END - 0.12, END + 0.25));
