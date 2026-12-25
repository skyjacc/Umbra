// Every still image: the store tile, the marquee, the YouTube cover and the store screenshots.
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import type { ReactNode } from 'react';
import type { PresetBands } from '@/lib/presets';
import { Mark } from './mark';
import { SHADOW, line, response } from './curve';
import type { PopupFrame } from './popup';
import { FPS, SWEEP, musicBands, type Lang } from './script';
import './brand.css';

const query = new URLSearchParams(location.search);
const lang = (query.get('lang') === 'ru' ? 'ru' : 'en') as Lang;
const view = query.get('v') || 'tile';
localStorage.UMBRA_LANG = lang;

const SKY = '#a0a7ff', INK = '#12112a';
const db = response(SHADOW, 400);

/** `span` is how wide the curve is drawn; past it the ground simply runs on. */
function Scene({ w, h, zero, k, span = w, moon, children }: { w: number; h: number; zero: number; k: number; span?: number; moon: { x: number; y: number; size: number }; children?: ReactNode }) {
  const d = line(db, span, zero, k) + (span < w ? ` L${w} ${(zero - db[400] * k).toFixed(2)}` : '');
  return (
    <div id="art" style={{ position: 'relative', width: w, height: h, overflow: 'hidden', background: SKY }}>
      <svg width={w} height={h} style={{ position: 'absolute', inset: 0 }}>
        <path d={`${d} L${w} ${h} L0 ${h} Z`} fill={INK} />
        <Mark id="m" size={moon.size} x={moon.x} y={moon.y} color="#fff" ring={false} />
      </svg>
      {children}
    </div>
  );
}
const Text = ({ x, y, size, color = '#fff', weight = 750, lines, lead = 1.04 }: { x: number; y: number; size: number; color?: string; weight?: number; lines: string[]; lead?: number }) => (
  <div style={{ position: 'absolute', left: x, top: y, fontSize: size, fontWeight: weight, lineHeight: lead, letterSpacing: weight > 600 ? '-0.042em' : '-0.018em', color, whiteSpace: 'nowrap' }}>
    {lines.map((l) => <div key={l}>{l}</div>)}
  </div>
);

const COPY = {
  en: {
    youtube: 'Equalizer for Chrome',
    eq: [['Tune', 'the sound', 'of this tab.'], ['11 bands, precise controls,', 'live spectrum.']],
    rules: [['Your sites.', 'Your sound.'], ['Saved rules apply', 'after you start EQ.']],
    presets: [['Find a preset.', 'Make it yours.'], ['Four built-in presets.', 'Save your own sound.']],
    mine: 'My sound'
  },
  ru: {
    youtube: 'Эквалайзер для Chrome',
    eq: [['Настройте', 'звук этой', 'вкладки.'], ['11 полос, точная настройка,', 'живой спектр.']],
    rules: [['Свой звук', 'для каждого', 'сайта.'], ['Вы включаете обработку.', 'Правило выбирает пресет.']],
    presets: [['Выберите', 'пресет.', 'Настройте', 'под себя.'], ['Четыре готовых пресета.', 'Сохраняйте свои настройки.']],
    mine: 'Мой звук'
  }
}[lang];

/** The moment of the soundtrack the pictures stop at: its bands and its spectrum belong together. */
const STOP = 11.4;
const mine = musicBands(STOP);
const saved: PresetBands = { frequencies: mine.map((b) => b.frequency), gains: mine.map((b) => b.gain), qs: mine.map((b) => b.q) };

let popup: HTMLIFrameElement | null = null;
function Shot({ name }: { name: 'eq' | 'rules' | 'presets' }) {
  const [title, sub] = COPY[name] as string[][];
  const size = title.length > 3 ? 62 : 72;
  return (
    <Scene w={1280} h={800} zero={606} k={7.6} span={600} moon={{ x: 134, y: 436, size: 196 }}>
      <Text x={52} y={58} size={size} color={INK} lines={title} />
      <Text x={55} y={58 + title.length * size * 1.04 + 20} size={26} weight={520} lead={1.36} color="#2b2a5c" lines={sub} />
      <Text x={52} y={722} size={40} lines={['Umbra EQ']} />
      <div style={{ position: 'absolute', left: 0, top: 0, width: 620, height: 580, transform: 'translate(546px, 81px) scale(1.1)', transformOrigin: '0 0', borderRadius: 11, overflow: 'hidden', boxShadow: '0 0 0 1px rgba(160,167,255,.28), 0 34px 70px -18px rgba(12,10,48,.6), 0 5px 16px rgba(12,10,48,.28)' }}>
        <iframe ref={(f) => { popup = f; }} src="/popup.html" title="popup" style={{ width: 620, height: 580, border: 0, display: 'block' }} />
      </div>
    </Scene>
  );
}

function Art() {
  if (view === 'tile') return (
    <Scene w={440} h={280} zero={134} k={5.6} moon={{ x: 118, y: 5, size: 148 }}>
      <Text x={24} y={207} size={54} lines={['Umbra EQ']} />
    </Scene>
  );
  if (view === 'marquee') return (
    <Scene w={1400} h={560} zero={254} k={11.2} moon={{ x: 402, y: -4, size: 300 }}>
      <Text x={46} y={406} size={112} lines={['Umbra EQ']} />
      <Text x={1000} y={428} size={42} color={SKY} lines={['Free equalizer', 'for Chrome']} />
    </Scene>
  );
  if (view === 'youtube') return (
    <Scene w={1280} h={720} zero={300} k={12.4} moon={{ x: 352, y: 4, size: 352 }}>
      <Text x={56} y={478} size={140} lines={['Umbra EQ']} />
      <Text x={62} y={622} size={54} color={SKY} lines={[COPY.youtube]} />
    </Scene>
  );
  return <Shot name={view as 'eq' | 'rules' | 'presets'} />;
}

flushSync(() => createRoot(document.getElementById('root')!).render(<Art />));

(async () => {
  await document.fonts.ready;
  if (popup) {
    const w = () => popup!.contentWindow as any;
    while (!w()?.ready) await new Promise((r) => setTimeout(r, 30));
    const fft = new Int8Array(await (await fetch('/sound/music.fft')).arrayBuffer()), peaks = new Float32Array(await (await fetch('/sound/peaks.f32')).arrayBuffer());
    const rule = (id: string, pattern: string, preset: string) => ({ id, patterns: [pattern], mode: 'preset' as const, preset, enabled: true });
    const frame: PopupFrame = {
      bands: mine, bypassed: false, preset: COPY.mine, host: 'mix.example', hasRule: false, notice: '', edited: false, presets: { [COPY.mine]: saved },
      rules: view === 'rules' ? [{ ...rule('r1', 'mix.example', COPY.mine) }, rule('r2', 'film.example', 'Movie')] : undefined,
      view, hold: view === 'eq' ? SWEEP : null, sound: { fft: null, peak: 0 }
    };
    if (view === 'rules') frame.hasRule = true;
    // A second and a half of real playback, so the spectrum and the peak meter have settled.
    for (let i = 0; i < 90; i++) { const f = Math.round(STOP * FPS) - 89 + i; w().draw((i * 1000) / 60, { ...frame, sound: { fft: fft.subarray(f * 2048, (f + 1) * 2048), peak: peaks[f] } }); }
  }
  (window as any).ready = true;
})();
