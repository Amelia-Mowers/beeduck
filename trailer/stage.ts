// The stage the trailer is filmed on: a throwaway server holding the demo
// project, the editor in a real browser window and the game in a real window,
// side by side on one screen that is captured live. Because both run in real
// time on the same screen, what is typed and what the game does stay in step.
//
// Run through trailer/record.sh, which supplies the virtual screen and tools.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import { startApp } from '../server/app.ts';
import { stripeFrom } from '../server/env.ts';
import * as helpers from '../test/helpers.ts';
import { phoneHands } from './phone.ts';

const root = join(import.meta.dirname, '..');
const [screenWidth, screenHeight] = (process.env.TRAILER_SCREEN ?? '1920x1080').split('x').map(Number);
export const SCREEN = { width: screenWidth, height: screenHeight };

export type Stage = Awaited<ReturnType<typeof openStage>>;

/** Files of the demo project, as the team would have them at the start of the afternoon. */
const CONTENT = ['data/enemies.json', 'data/party.json', 'data/items.csv', 'dialogue/intro.bdtalk'];

export async function openStage(options: { out: string; editor: { x: number; y: number; width: number; height: number }; game: { x: number; y: number; width: number; height: number }; theme?: string;
  /** Film the editor as a phone: the window is drawn at twice the detail and answers to touch. */
  phone?: boolean;
  /** How many screen dots one unit of the page takes: above 1 makes everything in the editor larger. */
  scale?: number }) {
  const scale = options.scale ?? (options.phone ? 2 : 1);
  const work = mkdtempSync(join(tmpdir(), 'beeduck-trailer-'));
  mkdirSync(options.out, { recursive: true });
  const children: ChildProcess[] = [];
  const app = await startApp({ dbPath: join(work, 'trailer.db'), port: 0, devLogin: true, flushMs: 30, rawRateLimit: 100_000, staticDir: join(root, 'web/dist'), plans: process.env.BEEDUCK_PLANS === '1',
    // Real payment settings only when a check asks for them by name.
    stripe: process.env.STAGE_STRIPE === '1' ? stripeFrom(Object.fromEntries(readFileSync(join(root, '.env'), 'utf8').split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]))) : undefined });
  const base = `http://127.0.0.1:${app.port}`;
  const cookie = await helpers.signIn(base, 'mia');
  const projectId: string = (await helpers.call(base, 'POST', '/api/projects', { cookie, body: { name: 'Warlord demo' } })).data.project.id;
  const token: string = (await helpers.call(base, 'POST', `/api/projects/${projectId}/tokens`, { cookie, body: { label: 'game' } })).data.token;
  const seed = await helpers.connect(base, projectId, cookie);
  for (const path of CONTENT) seed.write(path, readFileSync(join(root, 'godot/content', path), 'utf8'));
  await sleep(300);

  // Windows must open on the virtual screen being filmed, not on the desktop of whoever runs this.
  const screenOnly = { ...process.env };
  delete screenOnly.WAYLAND_DISPLAY;

  // ---- the game ----
  spawnSync('godot', ['--headless', '--path', join(root, 'godot'), '--import'], { timeout: 120_000 });
  /** Start the demo game on one of its scenes: talk, health or damage. */
  const startGame = (scene: string, env: Record<string, string> = {}): ChildProcess => {
    const game = spawn('godot', ['--path', join(root, 'godot'), '--rendering-driver', 'opengl3', '--position', `${options.game.x},${options.game.y}`, '--resolution', `${options.game.width}x${options.game.height}`, '--', `--scene=${scene}`], {
      env: { ...screenOnly, BEEDUCK_SERVER: base, BEEDUCK_PROJECT: projectId, BEEDUCK_TOKEN: token, BEEDUCK_SOURCE: 'cloud', BEEDUCK_CACHE_DIR: join(work, 'cache'), BEEDUCK_POLL_SECONDS: '0.2', ...env },
      stdio: 'ignore',
    });
    children.push(game);
    return game;
  };

  // ---- the editor ----
  const errors: string[] = [];
  const windows: { cdp: WebSocket }[] = [];
  /** A browser window showing the editor, signed in as `login`, with hands to work it. */
  const browser = async (login: string, box: { x: number; y: number; width: number; height: number }) => {
    const debugPort = 9300 + Math.floor(Math.random() * 500) + windows.length;
    const chrome = spawn('chromium', [
      '--no-sandbox', '--test-type', '--disable-gpu', '--ozone-platform=x11', '--no-first-run', '--no-default-browser-check', '--disable-infobars', '--hide-scrollbars', `--force-device-scale-factor=${scale}`,
      `--remote-debugging-port=${debugPort}`, `--user-data-dir=${join(work, `chrome-${login}`)}`,
      `--window-position=${Math.round(box.x / scale)},${Math.round(box.y / scale)}`, // Window places and sizes are given in the page's own units, which on the phone are half a screen dot.
      `--window-size=${Math.round(box.width / scale)},${Math.round(box.height / scale)}`, `--app=${base}/blank`,
    ], { stdio: 'ignore', env: screenOnly });
    children.push(chrome);
    let target: any;
    for (let i = 0; i < 80 && !target; i++) {
      await sleep(250);
      try { target = (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find((t: any) => t.type === 'page'); } catch { /* not up yet */ }
    }
    if (!target) throw new Error('the browser did not start');
    const cdp = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve) => cdp.on('open', resolve));
    let id = 0;
    const pending = new Map<number, (value: any) => void>();
    cdp.on('message', (raw: Buffer) => {
      const message = JSON.parse(String(raw));
      if (message.id) pending.get(message.id)?.(message.result ?? message);
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    });
    const send = (method: string, params: object = {}): Promise<any> => new Promise((resolve) => { pending.set(++id, resolve); cdp.send(JSON.stringify({ id, method, params })); });
    const js = async (expression: string): Promise<any> => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'page script failed');
      return result.result?.value;
    };
    await send('Runtime.enable');
    await send('Page.enable');
    // Each window behaves as the one in front, so every person's own caret shows.
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (options.phone) {
      await send('Emulation.setDeviceMetricsOverride', { width: 0, height: 0, deviceScaleFactor: 0, mobile: true });
      await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    }
    // The window may still be on its opening page: go to the server and wait until it has answered.
    await send('Page.navigate', { url: `${base}/blank` });
    for (let i = 0; i < 40 && !(await js(`location.origin === ${JSON.stringify(base)} && document.readyState !== 'loading'`).catch(() => false)); i++) await sleep(150);
    await js(`fetch('/api/dev-login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({login:${JSON.stringify(login)}})}).then(()=>{ ${options.theme ? `localStorage.setItem('beeduck-theme', ${JSON.stringify(options.theme)});` : ''} })`);

    /** Open a file of the project in the editor. */
    const show = async (path: string): Promise<void> => {
      await send('Page.navigate', { url: `${base}/app#/p/${projectId}${path ? `/${path}` : ''}` });
      await sleep(1500);
    };
    /** Put the caret just after the first place `text` appears in the open file; `select` also selects that many characters before it. */
    const caretAfter = async (text: string, select = 0): Promise<void> => {
      const found = await js(`(()=>{
        const content=document.querySelector('.cm-content'); const walker=document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
        let all=''; const nodes=[]; for(let n; (n=walker.nextNode());){ nodes.push([n, all.length]); all+=n.data; }
        const lines=[...content.querySelectorAll('.cm-line')].map(l=>l.textContent).join('\\n');
        const at=all.indexOf(${JSON.stringify(text)}); if(at<0) return false; const end=at+${text.length};
        const [node,start]=nodes.findLast(([,s])=>s<end); const sel=getSelection(); content.focus(); sel.collapse(node, end-start);
        const from=end-${select}; if(${select}){ const [first,firstStart]=nodes.findLast(([,s])=>s<=from); sel.setBaseAndExtent(first, from-firstStart, node, end-start); } return true; })()`);
      if (!found) throw new Error(`"${text}" is not on screen in the editor`);
      await sleep(200);
    };
    /** Type like a person: one key at a time, a little unevenly. */
    const type = async (text: string, pace = 90): Promise<void> => {
      for (const letter of text) {
        await send('Input.insertText', { text: letter });
        await sleep(pace * (0.6 + Math.random() * 0.8));
      }
    };
    const erase = async (count: number, pace = 70): Promise<void> => {
      for (let i = 0; i < count; i++) {
        for (const kind of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type: kind, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
        await sleep(pace);
      }
    };

    /** Rest the mouse on the first element matching `selector`, as someone does to read what a mark says. */
    const hover = async (selector: string): Promise<void> => {
      const at = await js(`(()=>{ const e=document.querySelector(${JSON.stringify(selector)}); if(!e) return null; const b=e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
      if (!at) throw new Error(`nothing to point at: ${selector}`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x - 30, y: at.y + 20 });
      await sleep(60);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    };
    /** Press a key that is not a letter, such as Enter. */
    const press = async (key: string, code: number): Promise<void> => {
      for (const kind of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type: kind, key, code: key, windowsVirtualKeyCode: code, text: key === 'Enter' && kind === 'keyDown' ? '\r' : undefined });
      await sleep(200);
    };
    /** Click the first visible element matching `selector` whose text or label includes `text`. */
    const click = async (selector: string, text = ''): Promise<void> => {
      const found = await js(`(()=>{ const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find((e)=>e.getClientRects().length && (e.textContent.includes(${JSON.stringify(text)}) || (e.getAttribute('aria-label')??'').includes(${JSON.stringify(text)}))); if(!e) return false; e.click(); if (e.matches('input')) { e.focus(); e.select(); } return true; })()`);
      if (!found) throw new Error(`nothing to click: ${selector} "${text}"`);
      await sleep(400);
    };
    return { send, js, show, caretAfter, type, erase, hover, press, click, cdp };
  };
  const main = await browser('mia', options.editor);
  const { send, js } = main;
  windows.push(main);
  /** A second person at their own browser window, signed in and on the project. */
  const second = async (login: string, box: { x: number; y: number; width: number; height: number }) => {
    await helpers.signIn(base, login);
    await helpers.call(base, 'POST', `/api/projects/${projectId}/members`, { cookie, body: { login } });
    const theirs = await browser(login, box);
    windows.push(theirs);
    return theirs;
  };

  // ---- the camera ----
  let camera: ChildProcess | null = null;
  const startRecording = (name: string): void => {
    camera = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'x11grab', '-draw_mouse', '0', '-framerate', '30', '-video_size', `${SCREEN.width}x${SCREEN.height}`, '-i', process.env.DISPLAY!,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', 'yuv444p', join(options.out, `${name}.mkv`)], { stdio: ['pipe', 'ignore', 'inherit'] });
  };
  const stopRecording = async (): Promise<void> => {
    if (!camera) return;
    const done = new Promise((resolve) => camera!.on('exit', resolve));
    camera.stdin!.write('q');
    await done;
    camera = null;
  };

  const close = async (): Promise<void> => {
    await stopRecording();
    for (const window of windows) window.cdp.close();
    for (const child of children) child.kill();
    await seed.close().catch(() => {});
    await app.close().catch(() => {});
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    writeFileSync(join(options.out, 'page-errors.json'), JSON.stringify(errors, null, 1));
  };

  /**
   * Someone else on the team, working from their own machine: their name and
   * caret show in the editor being filmed, and what they type arrives live.
   */
  const peer = async (login: string) => {
    const theirCookie = await helpers.signIn(base, login);
    await helpers.call(base, 'POST', `/api/projects/${projectId}/members`, { cookie, body: { login } });
    const link = await helpers.connect(base, projectId, theirCookie);
    const awareness = new awarenessProtocol.Awareness(link.doc);
    let hash = 0;
    for (const char of login) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    const color = `hsl(${hash % 360} 60% 40%)`;
    awareness.on('update', ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 1);
      encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness, [...added, ...updated, ...removed]));
      if (link.ws.readyState === 1) link.ws.send(encoding.toUint8Array(encoder));
    });
    awareness.setLocalStateField('user', { name: login, color, colorLight: color.replace('40%)', '40% / .25)') });
    const caret = (text: Y.Text, at: number): void => {
      const place = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, at));
      awareness.setLocalStateField('cursor', { anchor: place, head: place });
    };
    /** Put their caret after the first place `after` appears in a file. */
    const goTo = (path: string, after: string): void => {
      const text = link.files.get(path)!;
      caret(text, text.toString().indexOf(after) + after.length);
    };
    /** Delete `remove` characters before the place after `after`, then type `insert` at a person's pace. */
    const retype = async (path: string, after: string, remove: number, insert: string, pace = 200): Promise<void> => {
      const text = link.files.get(path)!;
      const start = text.toString().indexOf(after) + after.length;
      if (start < after.length) throw new Error(`"${after}" is not in ${path}`);
      // The place is held relative to the text around it, because other people are typing in the same file.
      const place = Y.createRelativePositionFromTypeIndex(text, start - remove, -1);
      const here = (): number => Y.createAbsolutePositionFromRelativePosition(place, link.doc)!.index;
      caret(text, here() + remove);
      await sleep(500);
      for (let left = remove; left > 0; left--) { text.delete(here() + left - 1, 1); caret(text, here() + left - 1); await sleep(90); }
      let typed = 0;
      for (const letter of insert) { text.insert(here() + typed, letter); typed++; caret(text, here() + typed); await sleep(pace * (0.6 + Math.random() * 0.8)); }
    };
    const leave = async (): Promise<void> => { awareness.setLocalState(null); await sleep(100); await link.close().catch(() => {}); };
    return { goTo, retype, leave };
  };

  const phone = phoneHands({ send, js });

  return { ...main, second, phone, peer, base, projectId, token, cookie, seed, startGame, startRecording, stopRecording, close, errors };
}
