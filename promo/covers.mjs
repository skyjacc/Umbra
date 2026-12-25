// node promo/covers.mjs — store tile, marquee, YouTube covers and store screenshots, in promo/out/store/.
import { createServer } from 'vite';
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';

const here = (p) => fileURLToPath(new URL(p, import.meta.url)), out = here('./out/store');
await mkdir(out, { recursive: true });
const server = await createServer({ configFile: here('./vite.config.ts'), logLevel: 'error', server: { port: 5201 } });
await server.listen();
const browser = await chromium.launch({ ...(process.env.UMBRA_AUDIT_CHROMIUM ? { executablePath: process.env.UMBRA_AUDIT_CHROMIUM } : {}), args: ['--force-color-profile=srgb'] });
const jobs = [['tile', 'en', 440, 280, 'tile-440x280'], ['marquee', 'en', 1400, 560, 'marquee-1400x560']];
for (const l of ['en', 'ru']) {
  jobs.push(['youtube', l, 1280, 720, `youtube-${l}-1280x720`]);
  ['eq', 'rules', 'presets'].forEach((v, i) => jobs.push([v, l, 1280, 800, `screenshot-${l}-${i + 1}-${v}`]));
}
for (const [v, l, width, height, name] of jobs) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.on('pageerror', (e) => { console.error(name, String(e)); process.exitCode = 1; });
  await page.goto(`http://localhost:5201/covers.html?v=${v}&lang=${l}`);
  await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
  await page.screenshot({ path: `${out}/${name}.png`, omitBackground: false });
  await page.close();
}
await browser.close();
await server.close();
