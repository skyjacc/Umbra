// Dev-only page server for the store and README media. It never touches the extension build:
// the root vite.config.ts does not know this folder exists.
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { createReadStream, createWriteStream, mkdirSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The popup is the shipped one, component for component. Only its state hook is replaced, so the
// film can put the interface in a given state for a given frame instead of capturing a live tab.
const scriptedEngine = (): Plugin => ({
  name: 'umbra-promo-engine',
  enforce: 'pre',
  resolveId(source, importer) {
    if (source === './useEngine' && importer?.endsWith('/src/popup/App.tsx')) return here('./src/engine.ts');
    return null;
  }
});

// The soundtrack page hands its samples and spectra back to disk; the film page reads them.
const soundFiles = (): Plugin => ({
  name: 'umbra-promo-sound',
  configureServer(server) {
    const dir = here('./out/sound/');
    mkdirSync(dir, { recursive: true });
    server.middlewares.use((req, res, next) => {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname === '/save' && req.method === 'POST') {
        req.pipe(createWriteStream(dir + basename(url.searchParams.get('name') || 'x'))).on('finish', () => res.end('ok'));
      } else if (url.pathname.startsWith('/sound/')) {
        createReadStream(dir + basename(url.pathname)).on('error', () => { res.statusCode = 404; res.end(); }).pipe(res);
      } else next();
    });
  }
});

export default defineConfig({
  root: here('.'),
  publicDir: here('../public'),
  resolve: { alias: { '@': here('../src') } },
  css: { postcss: here('..') },
  plugins: [scriptedEngine(), soundFiles(), react()],
  server: { port: 5199, strictPort: true, hmr: false, fs: { allow: [here('..')] } }
});
