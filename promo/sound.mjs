// node promo/sound.mjs [level] — renders the soundtrack through Umbra's own filters and limiter.
import { createServer } from 'vite';
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const server = await createServer({ configFile: here('./vite.config.ts'), logLevel: 'error' });
await server.listen();
const browser = await chromium.launch({ ...(process.env.UMBRA_AUDIT_CHROMIUM ? { executablePath: process.env.UMBRA_AUDIT_CHROMIUM } : {}) });
const page = await browser.newPage();
page.on('pageerror', (e) => console.error(String(e)));
page.on('console', (m) => m.type() === 'error' && console.error(m.text()));
await page.goto('http://localhost:5199/audio.html');
await page.waitForFunction(() => window.ready);
console.log(await page.evaluate((l) => window.render(l), Number(process.argv[2] || 1)));
await browser.close();
await server.close();
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', here('./out/sound/mix.f32'), '-c:a', 'pcm_s24le', here('./out/sound/mix.wav')]);
