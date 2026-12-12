// The edit: cuts the takes into one film. Each beat is a designed frame (a
// caption, the editor and the running game side by side) with the footage laid
// into it; title cards open and close it.
//
//   trailer/edit.sh [folder holding the takes]      writes <folder>/trailer.mp4
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DESKTOP, PHONE } from './layout.ts';

const root = join(import.meta.dirname, '..');
const out = resolve(process.argv[2] ?? join(import.meta.dirname, 'out'));
const work = join(out, 'edit');
mkdirSync(work, { recursive: true });

type Box = { x: number; y: number; width: number; height: number };
type Beat = { name: string; seconds: number } & ({ card: 'open' | 'close' } | { take: string; from: number; caption: string; phone?: boolean });

/** The film, in order. `from` is where in the take the beat starts. */
const BEATS: Beat[] = [
  { name: '0-problem', card: 'open', seconds: 5 },
  { name: '1-hook', take: 'hook', from: 1.5, seconds: 11, caption: 'Write a line. <b>Hear it in the game.</b>' },
  { name: '2-together', take: 'together', from: 1.5, seconds: 10, caption: 'The whole team, in the same files, <b>at the same time.</b>' },
  { name: '3-tuning', take: 'tuning', from: 1.5, seconds: 8, caption: 'Tune the numbers <b>while the fight is running.</b>' },
  { name: '4-mistake', take: 'mistake', from: 1.5, seconds: 14, caption: 'Break something? The game says where, <b>and keeps playing the last version that worked.</b>' },
  { name: '5-phone', take: 'phone', from: 2.5, seconds: 11, phone: true, caption: 'Fix a typo <b>from your phone.</b>' },
  { name: '6-playtest', take: 'playtest', from: 1, seconds: 13, caption: 'Tag a version for the playtest. <b>Keep editing; the build stays put.</b>' },
  { name: '7-close', card: 'close', seconds: 6 },
];

// Where the footage sits in the 1920x1080 frame.
const PLACE = {
  desktop: { editor: { x: 48, y: 268, width: 924, height: 660 }, game: { x: 988, y: 350, width: 884, height: 497 } },
  phone: { editor: { x: 330, y: 206, width: 400, height: 820 }, game: { x: 880, y: 340, width: 980, height: 551 } },
};

const font = (file: string): string => `file://${join(root, 'web/dist/fonts', file)}`;
const logo = readFileSync(join(root, 'assets/logo-wordmark-dark.svg'), 'utf8').replace('<svg ', '<svg class="logo" ');
const BG = '#1d2021';

/** A page drawn at 1920x1080 and saved as a picture. `clear` leaves the background see-through. */
function picture(name: string, body: string, clear = false): string {
  const html = `<!doctype html><meta charset="utf-8"><style>
    @font-face { font-family: Nunito; font-weight: 200 1000; src: url("${font('nunito-latin.woff2')}") format("woff2"); }
    html, body { margin: 0; width: 1920px; height: 1080px; overflow: hidden; background: ${clear ? 'transparent' : BG}; color: #fbf1c7; font-family: Nunito, sans-serif; }
    .caption { position: absolute; left: 48px; right: 48px; top: 56px; height: 180px; display: flex; align-items: center; font-size: 56px; line-height: 1.16; font-weight: 600; letter-spacing: -.01em; color: #d5c4a1; text-wrap: balance; }
    .caption b { color: #fabd2f; font-weight: 800; }
    .logo { position: absolute; left: 48px; bottom: 34px; height: 56px; width: auto; }
    .tag { position: absolute; font-size: 22px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #7c6f64; }
    .hole { position: absolute; overflow: hidden; }
    .hole i { position: absolute; inset: 0; border-radius: var(--r); box-shadow: 0 0 0 60px ${BG}; }
    .hole u { position: absolute; inset: 0; border-radius: var(--r); border: 2px solid #504945; box-sizing: border-box; }
    .bezel { position: absolute; border-radius: 56px; background: #0d0e0f; border: 2px solid #504945; box-shadow: 0 30px 80px #0008; }
    .notch { position: absolute; width: 110px; height: 8px; border-radius: 4px; background: #3c3836; }
    .card { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; text-align: center; gap: 34px; }
    .card h1 { margin: 0; font-size: 84px; line-height: 1.1; font-weight: 800; letter-spacing: -.02em; max-width: 1500px; text-wrap: balance; }
    .card h1 em { font-style: normal; color: #fabd2f; }
    .card p { margin: 0; font-size: 40px; font-weight: 600; color: #a89984; }
    .card .logo { position: static; height: 190px; }
    .card .where { font-size: 32px; font-weight: 700; color: #d5c4a1; letter-spacing: .01em; }
  </style>${body}`;
  const page = join(work, `${name}.html`);
  const file = join(work, `${name}.png`);
  writeFileSync(page, html);
  const made = spawnSync('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', '--window-size=1920,1080',
    ...(clear ? ['--default-background-color=00000000'] : []), `--screenshot=${file}`, `file://${page}`], { stdio: 'ignore', timeout: 60_000 });
  if (made.status !== 0) throw new Error(`could not draw ${name}`);
  return file;
}

const at = (box: Box, grow = 0): string => `left:${box.x - grow}px;top:${box.y - grow}px;width:${box.width + grow * 2}px;height:${box.height + grow * 2}px`;
const hole = (box: Box, radius: number): string => `<div class="hole" style="${at(box)};--r:${radius}px"><i></i><u></u></div>`;

function run(args: string[]): void {
  const done = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
  if (done.status !== 0) throw new Error('ffmpeg failed');
}

const ENCODE = ['-r', '30', '-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-pix_fmt', 'yuv420p'];
const parts: string[] = [];
for (const beat of BEATS) {
  const file = join(work, `${beat.name}.mp4`);
  const fade = `fade=t=in:st=0:d=0.35,fade=t=out:st=${beat.seconds - 0.35}:d=0.35`;
  if ('card' in beat) {
    const card = beat.card === 'open'
      ? picture(beat.name, `<div class="card"><h1>Changing one line of a game<br>shouldn’t take <em>three people.</em></h1><p>The writer asks. The programmer edits. Everyone waits for a build.</p></div>`)
      : picture(beat.name, `<div class="card">${logo}<p>The shared editor your game reads from.</p><div class="where">Open source · github.com/Amelia-Mowers/beeduck</div></div>`);
    run(['-loop', '1', '-t', String(beat.seconds), '-i', card, '-vf', fade, ...ENCODE, file]);
  } else {
    const place = beat.phone ? PLACE.phone : PLACE.desktop;
    const source = beat.phone ? PHONE : DESKTOP;
    const bezel = beat.phone ? `<div class="bezel" style="${at(place.editor, 16)}"></div>` : '';
    const tags = beat.phone ? '' : `<div class="tag" style="left:${place.editor.x}px;top:${place.editor.y + place.editor.height + 16}px">The editor</div><div class="tag" style="left:${place.game.x}px;top:${place.game.y + place.game.height + 16}px">The game, running</div>`;
    const under = picture(`${beat.name}-under`, `<div class="caption"><span>${beat.caption}</span></div>${bezel}${tags}${logo.replace('class="logo"', `class="logo" style="left:auto;right:48px"`)}`);
    const over = picture(`${beat.name}-over`, `${hole(place.editor, beat.phone ? 40 : 14)}${hole(place.game, 14)}`, true);
    const cut = (from: Box, to: Box, label: string, pixel = false): string =>
      `crop=${from.width}:${from.height}:${from.x}:${from.y},scale=${to.width}:${to.height}:flags=${pixel ? 'bicubic' : 'lanczos'}[${label}]`;
    run(['-loop', '1', '-t', String(beat.seconds), '-i', under, '-ss', String(beat.from), '-t', String(beat.seconds), '-i', join(out, `${beat.take}.mkv`), '-loop', '1', '-t', String(beat.seconds), '-i', over,
      '-filter_complex', [
        `[1:v]split[a][b]`, `[a]${cut(source.editor, place.editor, 'editor')}`, `[b]${cut(source.game, place.game, 'game', true)}`,
        `[0:v][editor]overlay=${place.editor.x}:${place.editor.y}[one]`, `[one][game]overlay=${place.game.x}:${place.game.y}[two]`, `[two][2:v]overlay=0:0,${fade}[film]`,
      ].join(';'), '-map', '[film]', '-t', String(beat.seconds), ...ENCODE, file]);
  }
  parts.push(file);
  console.log(`cut ${beat.name}`);
}
writeFileSync(join(work, 'parts.txt'), parts.map((part) => `file '${part}'`).join('\n'));
run(['-f', 'concat', '-safe', '0', '-i', join(work, 'parts.txt'), '-c', 'copy', '-movflags', '+faststart', join(out, 'trailer.mp4')]);
console.log(`wrote ${join(out, 'trailer.mp4')} (${BEATS.reduce((sum, beat) => sum + beat.seconds, 0)} seconds)`);
