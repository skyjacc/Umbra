// node promo/build.mjs --lang en — joins rendered frames and the soundtrack: a video for YouTube and a silent loop for the README.
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, rm, symlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; };
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const lang = arg('lang', 'en'), frames = here(`./out/film-${lang}`);
const ff = (...a) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...a], { stdio: 'inherit' });
// ffmpeg's own AAC encoder leaves audible noise around 1-3 kHz on this music; Apple's is 5-10 dB cleaner.
const aac = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().includes('aac_at') ? 'aac_at' : 'aac';
const size = (p) => console.log(p.split('/').at(-1), (statSync(p).size / 1e6).toFixed(2) + ' MB');

// One gain for the whole film, so nothing changes between "Off" and "On" except Umbra.
// No limiter or any other shaping: the gain leaves 1.3 dB of headroom at level 0.8.
const video = here(`./out/umbra-${lang}.mp4`);
ff('-framerate', '60', '-i', `${frames}/f%05d.jpg`, '-i', here('./out/sound/mix.wav'),
  '-vf', 'format=gbrp,scale=out_range=tv:out_color_matrix=bt709,format=yuv420p',
  '-af', 'volume=2.4dB',
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '14', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
  '-c:a', aac, '-b:a', '320k', '-shortest', '-movflags', '+faststart', video);
size(video);

// The README loop keeps the scenes that read without sound, a little faster. [from, to, speed] in film seconds.
const CUT = [[2.7, 11.6, 1.2], [12.02, 16.1, 1.2], [20.35, 27.3, 1.15]];
const FPS = 20, dir = here(`./out/loop-${lang}`);
await rm(dir, { recursive: true, force: true });
await mkdir(dir, { recursive: true });
let n = 0;
for (const [a, b, v] of CUT) for (let t = a; t < b; t += v / FPS) {
  const src = `${frames}/f${String(Math.round(t * 60)).padStart(5, '0')}.jpg`;
  if (existsSync(src)) await symlink(src, `${dir}/l${String(n++).padStart(4, '0')}.jpg`);
}
console.log(`loop: ${n} frames, ${(n / FPS).toFixed(1)} s`);
const gif = here(`./out/umbra-${lang}.gif`);
ff('-framerate', String(FPS), '-i', `${dir}/l%04d.jpg`, '-vf',
  'format=gbrp,scale=880:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle', '-loop', '0', gif);
size(gif);
