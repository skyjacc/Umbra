import { bandDbAtY, biquadCoefficients, freqToX, xToFreq, EQ_W, type Band } from '@/lib/audio';

const SR = 48000;

/** The curve of the store tile: the edge of a shadow, with a dip for the crescent to rest in. */
export const SHADOW: Band[] = [
  { frequency: 60, gain: 14, q: 0.7071, type: 'lowshelf' },
  { frequency: 520, gain: -13, q: 0.42, type: 'peaking' },
  { frequency: 5200, gain: 11, q: 0.6, type: 'peaking' }
];

/** Response in dB at an evenly spaced set of graph positions, 0…1 across the graph. */
export function response(bands: Band[], n: number): number[] {
  const coeffs = bands.map((b) => biquadCoefficients(b.type, b.frequency, b.q, b.gain, SR));
  return Array.from({ length: n + 1 }, (_, i) => {
    const f = Math.min(SR / 2 - 1, xToFreq((i / n) * (EQ_W - 1)));
    const y = Math.sin((Math.PI * f) / SR) ** 2;
    return coeffs.reduce((sum, c) => sum + bandDbAtY(c, y), 0);
  });
}

export const place = (f: number) => freqToX(f) / EQ_W;

export function line(db: number[], w: number, zero: number, perDb: number, x0 = 0): string {
  const n = db.length - 1;
  return 'M' + db.map((v, i) => `${(x0 + (i / n) * w).toFixed(2)} ${(zero - v * perDb).toFixed(2)}`).join(' L');
}
export const under = (d: string, w: number, h: number, x0 = 0) => `${d} L${x0 + w} ${h} L${x0} ${h} Z`;
