// The edit: cuts the takes into one film. Each beat is a designed frame (a
// caption, the editor and the running game side by side) with the footage laid
// into it; title cards open and close it.
//
//   trailer/edit.sh [folder holding the takes]      writes <folder>/trailer.mp4
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DESKTOP, PAIR, PHONE } from './layout.ts';

const root = join(import.meta.dirname, '..');
const out = resolve(process.argv[2] ?? join(import.meta.dirname, 'out'));
const work = join(out, 'edit');
mkdirSync(work, { recursive: true });

type Box = { x: number; y: number; width: number; height: number };
type Beat = { name: string } & ({ card: 'open' | 'close'; seconds: number } | { take: string; from: number; caption: string; phone?: boolean;
  /** Two editors side by side and no game. */ pair?: boolean;
  /** The editor alone, with no game running. */ solo?: boolean;
  /** Where in the take the demo ends, if before the take does. */ to?: number });

/**
 * The film, in order. Every demo shows one thing and is introduced by a card
 * that says what to watch for, so nobody has to read and watch at once.
 * `from` is where in the take the demo starts; it runs to the take's end.
 */
const BEATS: Beat[] = [
  { name: '0-open', card: 'open', seconds: 4 },
  { name: '1-together', take: 'together', from: 0.8, pair: true, caption: 'Everyone on the team edits the same files <b>at the same time.</b>' },
  { name: '2-dialogue', take: 'dialogue', from: 1, caption: 'What they change shows up in the game <b>while it is running.</b>' },
  { name: '3-jump', take: 'jump', from: 1, caption: 'Send the game to <b>any line of a conversation.</b>' },
  { name: '4-variables', take: 'variables', from: 1, caption: 'Change a variable in the running game <b>from the editor.</b>' },
  { name: '5-preview', take: 'preview', from: 0.6, solo: true, caption: 'Play a conversation in the browser, <b>with no game running.</b>' },
  { name: '6-balance', take: 'balance', from: 0.5, to: 10, caption: 'Balance the game <b>from a table.</b>' },
  { name: '7-mistake', take: 'mistake', from: 0.8, caption: 'If a change would break the game, the game says why <b>and keeps the last version that worked.</b>' },
  { name: '8-phone', take: 'phone', from: 1, phone: true, caption: 'Fix a typo <b>from a phone.</b>' },
  { name: '9-playtest', take: 'playtest', from: 0.8, caption: 'Tag a version for a playtest. <b>The build stays on it while the team keeps editing.</b>' },
  { name: '10-close', card: 'close', seconds: 5 },
];
const CAPTION_SECONDS = 2.8;
const MUSIC = join(import.meta.dirname, 'music/happy-clappy-loop.wav');

// Where the footage sits in the 1920x1080 frame. The game is shown at exactly
// three quarters of its size, so each pixel of its art stays a whole square.
const PLACE = {
  desktop: { editor: { x: 24, y: 225, width: 882, height: 630 }, game: { x: 936, y: 270, width: 960, height: 540 } },
  solo: { editor: { x: 372, y: 104, width: 1176, height: 840 }, game: { x: 0, y: 0, width: 0, height: 0 } },
  pair: { editor: { x: 52, y: 225, width: 882, height: 630 }, game: { x: 986, y: 225, width: 882, height: 630 } },
  phone: { editor: { x: 330, y: 130, width: 400, height: 820 }, game: { x: 880, y: 270, width: 960, height: 540 } },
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
    .card h1 em, .card h1 b { font-style: normal; color: #fabd2f; }
    .card h1.say { font-size: 76px; font-weight: 700; color: #d5c4a1; max-width: 1400px; }
    .card h1.say b { font-weight: 800; }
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
const fade = (seconds: number): string => `fade=t=in:st=0:d=0.3,fade=t=out:st=${(seconds - 0.3).toFixed(2)}:d=0.3`;
const still = (file: string, seconds: number, to: string): void => run(['-loop', '1', '-t', String(seconds), '-i', file, '-vf', fade(seconds), ...ENCODE, to]);
const length = (file: string): number => Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).stdout.toString());
const corner = logo.replace('class="logo"', 'class="logo" style="left:auto;right:48px"');

const parts: string[] = [];
let total = 0;
for (const beat of BEATS) {
  const file = join(work, `${beat.name}.mp4`);
  if ('card' in beat) {
    const card = beat.card === 'open'
      ? picture(beat.name, `<div class="card"><h1>Changing one line of a game<br>shouldn’t take <em>three people.</em></h1></div>`)
      : picture(beat.name, `<div class="card">${logo}<div class="where">Open source · github.com/Amelia-Mowers/beeduck</div></div>`);
    still(card, beat.seconds, file);
    total += beat.seconds;
  } else {
    // First the card that says what to watch for...
    const said = join(work, `${beat.name}-caption.mp4`);
    still(picture(`${beat.name}-caption`, `<div class="card"><h1 class="say">${beat.caption}</h1></div>${corner}`), CAPTION_SECONDS, said);
    parts.push(said);
    // ...then the demo, with nothing to read but the screen itself.
    const place = beat.phone ? PLACE.phone : beat.solo ? PLACE.solo : beat.pair ? PLACE.pair : PLACE.desktop;
    // In the pair, the second person's editor stands where the game otherwise does.
    const source = beat.phone ? PHONE : beat.pair ? { editor: PAIR.editor, game: PAIR.second } : DESKTOP;
    const take = join(out, `${beat.take}.mkv`);
    const seconds = Math.floor(((beat.to ?? length(take) - 0.2) - beat.from) * 10) / 10;
    const bezel = beat.phone ? `<div class="bezel" style="${at(place.editor, 16)}"></div>` : '';
    const tags = `<div class="tag" style="left:${place.editor.x + (beat.phone ? -16 : 0)}px;top:${place.editor.y + place.editor.height + (beat.phone ? 34 : 16)}px">${beat.pair ? 'One person’s screen' : 'The editor'}</div>${beat.solo ? '' : `<div class="tag" style="left:${place.game.x}px;top:${place.game.y + place.game.height + 16}px">${beat.pair ? 'Their teammate’s screen' : 'The game, running'}</div>`}`;
    const under = picture(`${beat.name}-under`, `${bezel}${tags}${corner}`);
    const over = picture(`${beat.name}-over`, `${hole(place.editor, beat.phone ? 40 : 14)}${beat.solo ? '' : hole(place.game, 14)}`, true);
    const cut = (from: Box, to: Box, label: string, pixel = false): string =>
      `crop=${from.width}:${from.height}:${from.x}:${from.y},scale=${to.width}:${to.height}:flags=${pixel ? 'neighbor' : 'lanczos'}[${label}]`;
    run(['-loop', '1', '-t', String(seconds), '-i', under, '-ss', String(beat.from), '-t', String(seconds), '-i', take, '-loop', '1', '-t', String(seconds), '-i', over,
      '-filter_complex', [
        ...(beat.solo
          ? [`[1:v]${cut(source.editor, place.editor, 'editor')}`, `[0:v][editor]overlay=${place.editor.x}:${place.editor.y}[two]`]
          : [`[1:v]split[a][b]`, `[a]${cut(source.editor, place.editor, 'editor')}`, `[b]${cut(source.game, place.game, 'game', !beat.pair)}`,
            `[0:v][editor]overlay=${place.editor.x}:${place.editor.y}[one]`, `[one][game]overlay=${place.game.x}:${place.game.y}[two]`]), `[two][2:v]overlay=0:0,${fade(seconds)}[film]`,
      ].join(';'), '-map', '[film]', '-t', String(seconds), ...ENCODE, file]);
    total += CAPTION_SECONDS + seconds;
  }
  parts.push(file);
  console.log(`cut ${beat.name}`);
}
writeFileSync(join(work, 'parts.txt'), parts.map((part) => `file '${part}'`).join('\n'));
run(['-f', 'concat', '-safe', '0', '-i', join(work, 'parts.txt'), '-c', 'copy', join(work, 'silent.mp4')]);
run(['-i', join(work, 'silent.mp4'), '-stream_loop', '-1', '-i', MUSIC,
  '-filter_complex', `[1:a]volume=0.55,afade=t=in:st=0:d=1,afade=t=out:st=${(total - 3).toFixed(1)}:d=3[a]`,
  '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-t', total.toFixed(1), '-movflags', '+faststart', join(out, 'trailer.mp4')]);
console.log(`wrote ${join(out, 'trailer.mp4')} (${Math.round(total)} seconds)`);
