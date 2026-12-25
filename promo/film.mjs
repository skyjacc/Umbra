// node promo/film.mjs --lang en --out promo/out/film-en [--from 0 --to 28 --step 1 --jobs 6]
// Draws the film frame by frame. Frames depend only on their number, so any slice can be redone alone.
import { createServer } from 'vite';
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; };
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const FPS = 60, lang = arg('lang', 'en'), out = arg('out', here(`./out/film-${lang}`)), step = +arg('step', 1);
const list = arg('at', '') ? arg('at').split(',').map((s) => Math.round(+s * FPS)) : Array.from({ length: Math.ceil((+arg('to', 28) - +arg('from', 0)) * FPS / step) }, (_, i) => Math.round(+arg('from', 0) * FPS) + i * step);
const jobs = Math.min(+arg('jobs', 6), list.length);
await mkdir(out, { recursive: true });
const server = await createServer({ configFile: here('./vite.config.ts'), logLevel: 'error' });
await server.listen();
let done = 0;
await Promise.all(Array.from({ length: jobs }, async (_, j) => {
  const mine = list.slice(Math.floor(j * list.length / jobs), Math.floor((j + 1) * list.length / jobs));
  const browser = await chromium.launch({ ...(process.env.UMBRA_AUDIT_CHROMIUM ? { executablePath: process.env.UMBRA_AUDIT_CHROMIUM } : {}), args: ['--force-color-profile=srgb'] });
  const p = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  p.on('pageerror', (e) => { console.error(String(e)); process.exitCode = 1; });
  p.on('console', (m) => m.type() === 'error' && console.error(m.text()));
  await p.goto(`http://localhost:5199/film.html?lang=${lang}`);
  await p.waitForFunction(() => window.ready, null, { timeout: 60000 });
  const cdp = await p.context().newCDPSession(p);
  // Pressed bands, the open view and the peak meter carry over from earlier frames: play up to here first.
  await p.evaluate(([n, fps]) => { for (let i = 0; i < n; i++) window.seek(i / fps); }, [mine[0], FPS]);
  let last = mine[0] - 1;
  for (const f of mine) {
    await p.evaluate(([a, b, fps]) => { for (let i = a; i <= b; i++) window.seek(i / fps); }, [last + 1, f, FPS]);
    last = f;
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 97 });
    await writeFile(`${out}/f${String(arg('at', '') ? f : (f - list[0]) / step).padStart(5, '0')}.jpg`, Buffer.from(data, 'base64'));
    if (++done % 200 === 0) console.log(`${done}/${list.length}`);
  }
  await browser.close();
}));
await server.close();
