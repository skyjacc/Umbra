import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import type { ReactNode } from 'react';
import type { Band } from '@/lib/audio';
import { Mark } from './mark';
import { SHADOW, line, place, response, under } from './curve';
import type { PopupFrame } from './popup';
import {
  AIR, BASS, BYPASS, COPY, DURATION, END, FPS, PAN, PRESET_AT, SAVE_AT, SWEEP, bypassed, clamp01, inOut, mix, movieBands, musicBands, out, presetAt, sceneBands, seg, spring,
  type Lang
} from './script';
import './brand.css';
import './film.css';

const W = 1920, H = 1080, BINS = 2048;
const lang = (new URLSearchParams(location.search).get('lang') === 'ru' ? 'ru' : 'en') as Lang;
localStorage.UMBRA_LANG = lang;
const copy = COPY[lang];

// ---------------------------------------------------------------- colour of the field, scene by scene
type Rgb = [number, number, number];
const hex = (h: string): Rgb => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb;
const PALETTE = {
  day: ['#8f97ff', '#4a45d6', '#ffffff', '#12112a'],
  paper: ['#e4e6ff', '#a2a9ff', '#4a45d6', '#12112a'],
  off: ['#1d1c38', '#12112a', '#5d5c86', '#8c8bb5'],
  deep: ['#4a45d6', '#3a34b8', '#8f97ff', '#ffffff'],
  title: ['#a0a7ff', '#12112a', '#12112a', '#a0a7ff']
} as const;
const FIELDS: Array<[number, keyof typeof PALETTE, number]> = [
  [0, 'day', 0], [11.9, 'paper', 0.35], [16.2, 'day', 0.35], [BYPASS[0], 'off', 0.12], [BYPASS[1], 'day', 0.12], [19.9, 'deep', 0.35], [END - 0.08, 'title', 0.14]
];
function field(t: number): string[] {
  const i = FIELDS.findLastIndex((f) => f[0] <= t);
  const now = PALETTE[FIELDS[i][1]], from = PALETTE[FIELDS[Math.max(0, i - 1)][1]];
  const p = FIELDS[i][2] ? seg(t, FIELDS[i][0], FIELDS[i][0] + FIELDS[i][2]) : 1;
  return now.map((c, j) => { const a = hex(from[j]), b = hex(c); return `rgb(${a.map((v, k) => Math.round(mix(v, b[k], p))).join()})`; });
}

// ---------------------------------------------------------------- the horizon
function horizon(t: number) {
  const toPopup = inOut(seg(t, 7.7, 8.4)), toSites = inOut(seg(t, 19.8, 20.3));
  let zero = mix(mix(730, 880, toPopup), 1300, toSites), k = mix(24, 15, toPopup);
  let bands = sceneBands(t);
  if (t >= END - 0.1) {
    const p = spring(t - END + 0.1, 1.5, 5);
    zero = mix(1300, 517, out(seg(t, END - 0.12, END + 0.28)));
    k = 21.6;
    bands = SHADOW.map((b) => ({ ...b, gain: b.gain * p }));
  }
  // Beside the popup the whole response fits into the open part of the frame; past it the line runs on.
  const w = mix(W, 846, toPopup * (1 - (t >= END - 0.1 ? 1 : 0)));
  const db = response(bands, 384);
  const y = (x: number) => { const u = clamp01(x / w) * 384, i = Math.min(383, Math.floor(u)); return zero - mix(db[i], db[i + 1], u - i) * k; };
  return { db, zero, k, y };
}

// ---------------------------------------------------------------- popups
interface Slot { frame: HTMLIFrameElement | null; host: string }
const slots: Record<'a' | 'b' | 'c', Slot> = { a: { frame: null, host: 'mix.example' }, b: { frame: null, host: 'mix.example' }, c: { frame: null, host: 'film.example' } };
const POPUP = { x: 846, y: 70, s: 1.62 };
const WINDOW = { x: 140, y: 200 };
const DOCKED = { x: WINDOW.x + 1640 - 775 - 30, y: WINDOW.y + 120, s: 1.25 };

const popupY = (t: number) => (t < 14 ? mix(1160, POPUP.y, spring(t - 7.7, 1.6, 6.5)) : mix(POPUP.y, 1200, Math.pow(seg(t, 19.75, 20.15), 2)));
const windowsY = (t: number) => (t < 23 ? mix(1000, 0, spring(t - 19.95, 1.4, 6.5)) : 1100 * Math.pow(seg(t, END - 0.3, END), 2));
const panX = (t: number) => -W * inOut(seg(t, PAN[0], PAN[1]));

function popupFrames(t: number): Record<'a' | 'b' | 'c', PopupFrame | null> {
  const preset = presetAt(t);
  const base = { bypassed: false, notice: '', hasRule: false, edited: false, hold: null, view: 'eq' };
  return {
    a: t < 7.6 || t > 20.2 ? null : {
      ...base, host: slots.a.host, bands: musicBands(t), preset, bypassed: bypassed(t), edited: t > 9,
      view: t >= 12 && t < 16.25 ? 'presets' : 'eq', hold: t >= 9 && t < 11.45 ? SWEEP : null, sound: soundAt(t, music)
    },
    b: t < 19.8 || t > 22.3 ? null : {
      ...base, host: slots.b.host, bands: musicBands(t), preset, hasRule: t >= SAVE_AT, notice: t >= SAVE_AT ? 'note.savedForSite' : '', sound: soundAt(t, music)
    },
    c: t < 21.4 || t > 25.2 ? null : { ...base, host: slots.c.host, bands: movieBands(), preset: 'Movie', hasRule: true, sound: soundAt(t, movie) }
  };
}

// ---------------------------------------------------------------- sound data
let music = new Int8Array(0), movie = new Int8Array(0), peaks = new Float32Array(0);
const index = (t: number) => Math.min(DURATION * FPS - 1, Math.round(t * FPS));
const soundAt = (t: number, src: Int8Array) => ({ fft: src.subarray(index(t) * BINS, (index(t) + 1) * BINS), peak: peaks[index(t)] });
const BARS = 72;
/** Loudest bin around each bar, on the graph's own frequency scale. */
const barLevels = (t: number) => {
  const { fft } = soundAt(t, music);
  return Array.from({ length: BARS }, (_, i) => {
    const bin = (p: number) => (Math.pow(p, 4) * 22050 * 4096) / 48000, a = bin((i + 0.05) / BARS), b = bin((i + 0.95) / BARS), c = bin((i + 0.5) / BARS);
    const j = Math.min(BINS - 2, Math.floor(c));
    let m = mix(fft[j], fft[j + 1], c - j);
    for (let q = Math.ceil(a); q <= Math.min(BINS - 1, b); q++) m = Math.max(m, fft[q]);
    // Nothing lives below about 25 Hz; the far left of the scale tapers off instead of repeating one bin.
    return clamp01((m + 100) / 78) * inOut(seg((i + 0.5) / BARS, 0.05, 0.22));
  });
};

// ---------------------------------------------------------------- pointer
type Pt = [number, number];
/** A point on a control: its centre, or fx/fy across it, so the arrow does not sit on the label. */
const inPopup = (slot: 'a' | 'b', sel: string, nth = 0, fx = 0.5, fy = 0.5): Pt => {
  const el = slots[slot].frame?.contentDocument?.querySelectorAll(sel)[nth];
  if (!el) return [W / 2, H / 2];
  const r = el.getBoundingClientRect();
  const at = slot === 'a' ? { ...POPUP, y: popupY(tNow) } : { ...DOCKED, x: DOCKED.x + panX(tNow), y: DOCKED.y + windowsY(tNow) };
  return [at.x + (r.left + r.width * fx) * at.s, at.y + (r.top + r.height * fy) * at.s];
};
let tNow = 0;
let hz: ReturnType<typeof horizon>;
const handleAt = (t: number, i: number): Pt => { const b = musicBands(t)[i]; const x = place(b.frequency) * W; return [x, hz.y(x)]; };
const pill = (name: string) => inPopup('a', `button.preset-apply[title="${name}"]`, 0, 0.7, 1.05);
/** Where the pointer is headed, and when it gets there. Between stops it eases; on a stop it follows. */
const PATH: Array<[number, number, (t: number) => Pt]> = [
  [0, 3.1, () => [1240, 1160]],
  [3.9, 5.45, (t) => handleAt(t, BASS)],
  [5.95, 7.2, (t) => handleAt(t, AIR)],
  [7.8, 8.3, () => [1500, 1000]],
  [8.9, 11.5, () => inPopup('a', 'circle.eq-band', SWEEP)],
  [11.95, 12.05, () => inPopup('a', '[data-tab="presets"]', 0, 0.6, 0.55)],
  ...PRESET_AT.map((p): [number, number, (t: number) => Pt] => [p.t - 0.08, p.t + 0.35, () => pill(p.name)]),
  [16.2, 16.3, () => inPopup('a', '[data-tab="eq"]', 0, 0.6, 0.55)],
  [16.9, 18.9, () => inPopup('a', 'header button', 1, 0.62, 0.72)],
  [19.6, 20.1, () => [1500, 1200]],
  [20.65, 21.4, () => inPopup('b', '[data-testid="eq-actions"] button', 1, 0.62, 0.78)],
  [22.0, 30, () => [1500, 1200]]
];
function pointer(t: number): Pt {
  const i = PATH.findLastIndex((s) => s[0] <= t);
  const [, leave, at] = PATH[i];
  if (t <= leave || i === PATH.length - 1) return at(t);
  const next = PATH[i + 1], p = inOut(seg(t, leave, next[0])), a = at(leave), b = next[2](t);
  const bow = Math.sin(Math.PI * p) * Math.min(60, Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.08);
  return [mix(a[0], b[0], p) + bow, mix(a[1], b[1], p) - bow * 0.4];
}
const CLICKS = [12, ...PRESET_AT.map((p) => p.t), 16.25, ...BYPASS, SAVE_AT];
const HOLDS: Pt[] = [[4, 5.4], [6, 7.1], [9, 11.45]];

function Pointer({ t }: { t: number }) {
  const [x, y] = pointer(t);
  const click = CLICKS.findLast((c) => c <= t);
  const press = Math.max(...CLICKS.map((c) => clamp01(1 - Math.abs(t - c) / 0.09)), ...HOLDS.map(([a, b]) => Math.min(seg(t, a - 0.1, a), 1 - seg(t, b, b + 0.12))));
  const r = click === undefined ? 1 : seg(t, click, click + 0.4);
  const [cx, cy] = r < 1 ? pointer(click!) : [0, 0];
  return (
    <>
      {r < 1 && <svg style={{ left: cx - 80, top: cy - 80 }} width={160} height={160}><circle cx={80} cy={80} r={mix(12, 62, out(r))} fill="none" stroke="#fff" strokeWidth={6 * (1 - r)} /></svg>}
      <svg style={{ left: x - 5, top: y - 4, transform: `scale(${1 - 0.12 * press})`, transformOrigin: '5px 4px', filter: 'drop-shadow(0 5px 8px rgba(10,8,40,.45))', overflow: 'visible' }} width={60} height={80} viewBox="-1.6 -1.3 19 25.3">
        <path d="M0 0V17.4L4.1 13.6L6.7 19.7L9.5 18.5L6.9 12.5H12.4Z" fill="#0c0b1c" stroke="#fff" strokeWidth={1.5} strokeLinejoin="round" />
      </svg>
    </>
  );
}

// ---------------------------------------------------------------- pieces
function Headline({ t, lines, from, to, x, y, size, color, gap = 0.08 }: { t: number; lines: string[]; from: number; to: number; x: number; y: number; size: number; color: string; gap?: number }) {
  if (t < from || t >= to) return null;
  const q = seg(t, to - 0.2, to);
  return (
    <div className="headline" style={{ left: x, top: y, fontSize: size, color, opacity: 1 - q, transform: `translateY(${-28 * q}px)` }}>
      {lines.map((l, i) => {
        const p = out(seg(t, from + i * gap, from + i * gap + 0.5));
        return <span key={i} style={{ opacity: p, transform: `translateY(${(1 - p) * size * 0.4}px)`, filter: p < 1 ? `blur(${(1 - p) * 12}px)` : undefined }}>{l}</span>;
      })}
    </div>
  );
}

function Popup({ id, x, y, s, show }: { id: 'a' | 'b' | 'c'; x: number; y: number; s: number; show: boolean }) {
  return (
    <div className="popup" style={{ position: 'absolute', left: 0, top: 0, transform: `translate(${x}px, ${y}px) scale(${s})`, visibility: show ? 'visible' : 'hidden' }}>
      <iframe ref={(f) => { slots[id].frame = f; }} src="/popup.html" title={id} />
    </div>
  );
}

function Browser({ x, y, host, dot, children }: { x: number; y: number; host: string; dot: string; children: ReactNode }) {
  return (
    <div className="window" style={{ position: 'absolute', left: x, top: y }}>
      <div className="tabs">
        <div className="lights"><i /><i /><i /></div>
        <div className="tab"><b style={{ background: dot }} />{host}
          <svg width={20} height={20} viewBox="0 0 20 20"><rect x={1} y={1} width={18} height={18} rx={4} fill="#3b6ff5" /><rect x={5} y={5} width={10} height={10} rx={2} fill="#fff" /></svg>
        </div>
      </div>
      <div className="bar">
        <svg width={92} height={24} fill="none" stroke="#6f70a8" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round"><path d="M12 4L4 12L12 20M4 12H20" /><path d="M80 6A9 9 0 1 0 83 12M83 3V8H78" /></svg>
        <div className="url">{host}</div>
        <div className="ext"><img src="/icon48.png" alt="" /></div>
        <svg width={6} height={26} fill="#6f70a8"><circle cx={3} cy={4} r={2.6} /><circle cx={3} cy={13} r={2.6} /><circle cx={3} cy={22} r={2.6} /></svg>
      </div>
      <div className="page">{children}</div>
    </div>
  );
}

const Track = ({ p, y, bg, fg, x = 70, w = 620 }: { p: number; y: number; bg: string; fg: string; x?: number; w?: number }) => (
  <div className="track" style={{ left: x, top: y, width: w, background: bg }}><i style={{ width: w * p, background: fg }} /></div>
);

function MusicPage({ t }: { t: number }) {
  const beat = Math.exp(-((t % 0.5) / 0.14));
  return (
    <div style={{ position: 'absolute', inset: 0, background: '#fff' }}>
      <svg style={{ position: 'absolute', left: 70, top: 56, borderRadius: 28 }} width={620} height={500} viewBox="0 0 620 500">
        <rect width={620} height={500} fill="#ff8a5c" />
        <circle cx={420} cy={190} r={118 + 7 * beat} fill="#ffd9a8" />
        {[0, 1, 2, 3].map((i) => {
          const y = 270 + i * 62, a = 20 - i * 2, s = t * (1.1 + i * 0.25) + i * 1.7;
          const d = Array.from({ length: 32 }, (_, j) => `${j * 20} ${(y + Math.sin(j * 0.42 + s) * a).toFixed(1)}`).join(' L');
          return <path key={i} d={`M${d} L620 500 L0 500 Z`} fill={['#f26a4f', '#d44b57', '#9b3364', '#54235f'][i]} />;
        })}
      </svg>
      <div style={{ position: 'absolute', left: 70, top: 586, fontSize: 46, fontWeight: 700, letterSpacing: '-0.035em', color: '#1b1a3a' }}>Low Tide</div>
      <Track p={0.31 + t * 0.004} y={668} bg="#e6e7f8" fg="#f26a4f" />
    </div>
  );
}

const peak = (frequency: number, gain: number, q: number): Band => ({ frequency, gain, q, type: 'peaking' });
const RIDGES: Array<{ b: Band[]; zero: number; k: number; fill: string; v: number }> = [
  { b: [peak(300, 15, 0.42), peak(7600, 9, 0.6)], zero: 520, k: 17, fill: '#5a5fc4', v: 6 },
  { b: [peak(90, 11, 0.45), peak(2300, 13, 0.5)], zero: 560, k: 16, fill: '#3b3796', v: 13 },
  { b: [peak(700, 7, 0.5), peak(10500, 13, 0.5)], zero: 620, k: 16, fill: '#221e60', v: 24 },
  { b: [peak(40, 4, 0.5), peak(1500, 5, 0.6)], zero: 690, k: 14, fill: '#0e0d26', v: 42 }
];
function MoviePage({ t }: { t: number }) {
  const u = t - 21.4;
  return (
    <div style={{ position: 'absolute', inset: 0, background: '#07070f' }}>
      <svg style={{ position: 'absolute', left: 0, top: 0 }} width={1640} height={850}>
        <rect y={60} width={1640} height={650} fill="#8d8ff0" />
        <circle cx={500} cy={230 - u * 9} r={78} fill="#ffe9c4" />
        <svg y={60} width={1640} height={650}>{RIDGES.map((r, i) => <path key={i} transform={`translate(${-u * r.v} -60)`} d={under(line(response(r.b, 160), 1840, r.zero, r.k), 1840, 760)} fill={r.fill} />)}</svg>
      </svg>
      <Track p={0.52 + u * 0.004} y={676} bg="rgba(255,255,255,.28)" fg="#fff" />
    </div>
  );
}

// ---------------------------------------------------------------- the frame
function Film({ t }: { t: number }) {
  const [sky, deep, stroke, ink] = field(t);
  const d = 'M' + Array.from({ length: 491 }, (_, i) => `${i * 4 - 20} ${hz.y(i * 4 - 20).toFixed(2)}`).join(' L');
  const bars = 1 - seg(t, 7.6, 8);
  const levels = bars > 0 ? barLevels(t) : [];
  const hx = place(musicBands(t)[BASS].frequency) * W;
  const hr = 94 * spring(t - 3.2, 2.2, 8) * (1 - inOut(seg(t, 7.55, 7.9)));
  const ax = place(musicBands(t)[AIR].frequency) * W, ar = 40 * spring(t - 5.6, 2.2, 8) * (1 - inOut(seg(t, 7.55, 7.9)));
  const moon = t > END ? mix(-640, 20, spring(t - END - 0.06, 1.3, 6)) : -640;
  const wy = windowsY(t), wx = panX(t), sites = t > 19.8 && t < END + 0.05;
  const side = { x: 92, y: 118 };
  return (
    <>
      <svg className="field" width={W} height={H}>
        <rect width={W} height={H} fill={sky} />
        <path d={under(d, W + 40, H + 400, -20)} fill={deep} />
        {bars > 0 && levels.map((v, i) => {
          const x = ((i + 0.5) / BARS) * W, h = v * 230;
          return <rect key={i} x={x - 8} y={hz.y(x) - h - 10} width={16} height={h} rx={8} fill="#fff" opacity={0.42 * bars} />;
        })}
        <path d={d} fill="none" stroke={stroke} strokeWidth={t > END - 0.1 ? 2 : mix(20, 14, seg(t, 7.7, 8.4))} strokeLinejoin="round" />
        {ar > 1 && <><circle cx={ax} cy={hz.y(ax)} r={ar} fill="#12112a" /><circle cx={ax} cy={hz.y(ax)} r={ar * 0.3} fill="#fff" /></>}
        {hr > 1 && <><circle cx={hx} cy={hz.y(hx)} r={hr} fill="#12112a" /><Mark id="h" size={hr * 1.84} x={hx - hr * 0.86} y={hz.y(hx) - hr * 0.98} color="#fff" ring={false} /></>}
        {moon > -600 && <Mark id="e" size={571} x={540} y={moon} color="#fff" ring={false} />}
      </svg>

      <Headline t={t} lines={copy.flat} from={-0.6} to={4.6} x={760} y={128} size={lang === 'ru' ? 158 : 172} color={ink} />
      <Headline t={t} lines={copy.fixed} from={5.0} to={7.8} x={760} y={128} size={172} color={ink} />
      <Headline t={t} lines={copy.bands} from={8.3} to={11.95} {...side} size={104} color={ink} />
      <Headline t={t} lines={copy.presets} from={12.15} to={16.3} {...side} size={104} color={ink} />
      <Headline t={t} lines={copy.off} from={BYPASS[0]} to={BYPASS[1]} {...side} size={230} color={ink} />
      <Headline t={t} lines={copy.on} from={BYPASS[1]} to={19.9} {...side} size={230} color={ink} />

      <Popup id="a" {...POPUP} y={popupY(t)} show={t > 7.6 && t < 20.2} />

      <div style={{ inset: 0, visibility: sites ? 'visible' : 'hidden' }}>
        <div style={{ position: 'absolute', transform: `translate(${wx}px, ${wy}px)` }}>
          <Browser {...WINDOW} host="mix.example" dot="#f26a4f"><MusicPage t={t} /></Browser>
          <Popup id="b" {...DOCKED} show={sites} />
          <Browser x={WINDOW.x + W} y={WINDOW.y} host="film.example" dot="#3b3796"><MoviePage t={t} /></Browser>
          <Popup id="c" {...DOCKED} x={DOCKED.x + W} show={sites} />
        </div>
      </div>
      <Headline t={t} lines={copy.sites} from={20.15} to={END} x={WINDOW.x} y={64} size={92} color="#fff" />

      <Headline t={t} lines={['Umbra EQ']} from={END + 0.05} to={99} x={86} y={792} size={208} color="#fff" />
      <Headline t={t} lines={copy.end} from={END + 0.45} to={99} x={1140} y={lang === 'ru' ? 772 : 837} size={64} color={ink} />
      {t > 3 && t < 22.1 && <Pointer t={t} />}
    </>
  );
}

const root = createRoot(document.getElementById('root')!);
const draw = (t: number) => { tNow = t; hz = horizon(t); flushSync(() => root.render(<div id="stage"><Film t={t} /></div>)); };

(window as any).seek = (t: number) => {
  const frames = popupFrames(t);
  for (const id of ['a', 'b', 'c'] as const) { const f = frames[id]; if (f) (slots[id].frame!.contentWindow as any).draw(t * 1000, f); }
  draw(t);
};
(async () => {
  const get = async (n: string) => (await fetch('/sound/' + n)).arrayBuffer();
  music = new Int8Array(await get('music.fft')); movie = new Int8Array(await get('movie.fft')); peaks = new Float32Array(await get('peaks.f32'));
  draw(0);
  await document.fonts.ready;
  while (!(['a', 'b', 'c'] as const).every((id) => (slots[id].frame?.contentWindow as any)?.ready)) await new Promise((r) => setTimeout(r, 30));
  (window as any).ready = true;
})();
