// A real browser for tests: headless Chromium driven over its debugging
// protocol. Each person gets a browser profile of their own (their own cookies
// and storage) in one browser, so two people can be in a project at once.
//
// Everything a page reports as wrong is kept in `problems`: an uncaught error,
// anything written with console.error (which is where the editor reports a part
// of itself that crashed), and any native dialog, which the app must never open.
// Tests end by checking it is empty.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';

export const hasBrowser = spawnSync('chromium', ['--version']).status === 0;

const freePort = (): Promise<number> => new Promise((resolve) => {
  const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => resolve(port)); });
});

export type Page = Awaited<ReturnType<Browser['person']>>;
export type Browser = Awaited<ReturnType<typeof openBrowser>>;

const KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: 'Enter', vk: 13, text: '\r' }, Backspace: { code: 'Backspace', vk: 8 }, Delete: { code: 'Delete', vk: 46 }, Escape: { code: 'Escape', vk: 27 }, Tab: { code: 'Tab', vk: 9 },
  ArrowUp: { code: 'ArrowUp', vk: 38 }, ArrowDown: { code: 'ArrowDown', vk: 40 }, ArrowLeft: { code: 'ArrowLeft', vk: 37 }, ArrowRight: { code: 'ArrowRight', vk: 39 }, Home: { code: 'Home', vk: 36 }, End: { code: 'End', vk: 35 },
  a: { code: 'KeyA', vk: 65 }, b: { code: 'KeyB', vk: 66 }, i: { code: 'KeyI', vk: 73 }, k: { code: 'KeyK', vk: 75 }, z: { code: 'KeyZ', vk: 90 },
};

export async function openBrowser() {
  const dir = mkdtempSync(join(tmpdir(), 'beeduck-browser-'));
  const port = await freePort();
  const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio',
    `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, 'about:blank'], { stdio: 'ignore' });
  let address = '';
  for (let waited = 0; !address; waited += 100) {
    try { address = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl; } catch { /* not up yet */ }
    if (!address) {
      if (chrome.exitCode !== null || waited > 30_000) throw new Error('the browser did not start');
      await sleep(100);
    }
  }
  const socket = new WebSocket(address);
  await new Promise((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); });
  let id = 0;
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  const heard = new Map<string, (method: string, params: any) => void>();
  socket.on('message', (raw: Buffer) => {
    const message = JSON.parse(String(raw));
    if (message.id) {
      const asked = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) asked?.reject(new Error(message.error.message)); else asked?.resolve(message.result);
    } else if (message.sessionId) heard.get(message.sessionId)?.(message.method, message.params);
  });
  const ask = (method: string, params: object = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
    waiting.set(++id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  /**
   * Someone at a browser of their own, signed in as `login` (or not signed in, with null).
   * `phone` gives them a phone's screen and touch.
   */
  const person = async (base: string, login: string | null, options: { phone?: boolean } = {}, inContext?: string) => {
    const browserContextId: string = inContext ?? (await ask('Target.createBrowserContext')).browserContextId;
    const { targetId } = await ask('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await ask('Target.attachToTarget', { targetId, flatten: true });
    const problems: string[] = [];
    heard.set(sessionId, (method, params) => {
      if (method === 'Runtime.exceptionThrown') problems.push(`uncaught: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`);
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') problems.push(`console.error: ${params.args.map((arg: any) => arg.description ?? arg.value).join(' ')}`.slice(0, 600));
      if (method === 'Page.javascriptDialogOpening') {
        problems.push(`a native ${params.type} dialog opened: ${params.message}`);
        void ask('Page.handleJavaScriptDialog', { accept: false }, sessionId).catch(() => {});
      }
    });
    const send = (method: string, params: object = {}): Promise<any> => ask(method, params, sessionId);
    await send('Runtime.enable');
    await send('Page.enable');
    // Every window behaves as the one in front, as each person's is on their own machine.
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await send('Emulation.setDeviceMetricsOverride', options.phone ? { width: 390, height: 800, deviceScaleFactor: 2, mobile: true } : { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    if (options.phone) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'], browserContextId }).catch(() => {});

    /** Run script in the page and return what it gives. */
    const js = async (expression: string): Promise<any> => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'page script failed');
      return result.result?.value;
    };
    /** Wait until script in the page gives something truthy, and return it. */
    const until = async (expression: string, what = expression, timeout = 8000): Promise<any> => {
      const deadline = Date.now() + timeout;
      for (;;) {
        // An element found counts as found: it cannot itself be sent back from the page.
        const value = await js(`(() => { const value = (${expression}); return value instanceof Node ? true : value; })()`).catch(() => undefined);
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`never happened: ${what}\nThe page showed: ${String(await js('document.body.innerText').catch(() => '(nothing)')).slice(0, 700)}`);
        await sleep(50);
      }
    };
    /** Go to an address of the server and wait for the page to be there. */
    const goto = async (path: string): Promise<void> => {
      await send('Page.navigate', { url: base + path });
      await until(`location.href === ${JSON.stringify(base + path)} && document.readyState === 'complete'`, `the page ${path} to load`);
    };
    const reload = async (): Promise<void> => {
      await js(`window.__before = true`);
      await send('Page.reload');
      await until(`!window.__before && document.readyState === 'complete'`, 'the page to reload');
    };

    const VISIBLE = `(e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden'`;
    /** The first visible element matching `selector` whose text, label or title includes `text`. As script that gives the element. */
    const find = (selector: string, text = ''): string => `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => (${VISIBLE})(e) && [e.textContent, e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('placeholder'), e.value, ...[...(e.labels ?? [])].map((label) => label.textContent)].some((said) => typeof said === 'string' && said.includes(${JSON.stringify(text)})))`;
    /** Whether such an element is on screen. */
    const sees = (selector: string, text = ''): Promise<boolean> => js(`Boolean(${find(selector, text)})`);
    /** Click it with the mouse, where it is on screen, as a person would. */
    const click = async (selector: string, text = ''): Promise<void> => {
      const at = await until(`(() => { const e = ${find(selector, text)}; if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`, `something to click: ${selector} "${text}"`);
      if (options.phone) {
        await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
        await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount: 1 });
      }
    };
    /** Type into whatever has the caret. */
    const type = async (text: string): Promise<void> => {
      for (const letter of text) {
        if (letter === '\n') await press('Enter'); else await send('Input.insertText', { text: letter });
      }
    };
    /** Press a named key, with Control or Shift held if asked. */
    const press = async (key: string, held: { control?: boolean; shift?: boolean } = {}): Promise<void> => {
      const known = KEYS[key];
      if (!known) throw new Error(`no such key in the test keyboard: ${key}`);
      const modifiers = (held.control ? 2 : 0) | (held.shift ? 8 : 0);
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: known.code, windowsVirtualKeyCode: known.vk, modifiers, ...(known.text && !modifiers ? { text: known.text } : {}) });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: known.code, windowsVirtualKeyCode: known.vk, modifiers });
    };
    /** Click into a field and replace what it holds. */
    const fill = async (selector: string, label: string, text: string): Promise<void> => {
      await click(selector, label);
      await press('a', { control: true });
      await type(text);
    };

    // ---- the text editor ----
    /** What the editor shows, line by line, as a person reads it (hidden keys are not in it). */
    const shown = (): Promise<string> => js(`[...document.querySelectorAll('.cm-content .cm-line')].map((line) => { const copy = line.cloneNode(true); for (const tag of copy.querySelectorAll('.cm-ySelectionCaret')) tag.remove(); return copy.textContent; }).join('\\n')`);
    /** Put the caret just after the first place `text` shows in the editor; `select` also selects that many characters before it. */
    const caretAfter = async (text: string, select = 0): Promise<void> => {
      await until(`(() => {
        const content = document.querySelector('.cm-content'); if (!content) return false;
        const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
        let all = ''; const nodes = []; for (let n; (n = walker.nextNode());) { nodes.push([n, all.length]); all += n.data; }
        const at = all.indexOf(${JSON.stringify(text)}); if (at < 0) return false; const end = at + ${text.length};
        const [node, start] = nodes.findLast(([, s]) => s < end); const selection = getSelection(); content.focus(); selection.collapse(node, end - start);
        const from = end - ${select}; if (${select}) { const [first, firstStart] = nodes.findLast(([, s]) => s <= from); selection.setBaseAndExtent(first, from - firstStart, node, end - start); }
        return true; })()`, `"${text}" to show in the editor`);
      await sleep(60);
    };
    /** Other people's carets in the editor, by name. */
    const carets = (): Promise<string[]> => js(`[...document.querySelectorAll('.cm-ySelectionCaret .cm-ySelectionInfo')].map((e) => e.textContent).sort()`);

    await goto('/blank-for-tests');
    if (login !== null && !inContext) await js(`fetch('/api/dev-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: ${JSON.stringify(login)} }) }).then((res) => { if (!res.ok) throw new Error('sign-in failed'); })`);
    // Loading that page was a "not found", which the browser itself notes; it is not the app's doing.
    problems.length = 0;
    const close = async (): Promise<void> => {
      heard.delete(sessionId);
      await (inContext ? ask('Target.closeTarget', { targetId }) : ask('Target.disposeBrowserContext', { browserContextId })).catch(() => {});
    };
    /** Wait until nothing matching is on screen any more. */
    const gone = (selector: string, text = '', what = `${selector} "${text}" to go`): Promise<unknown> => until(`!(${find(selector, text)})`, what);
    /** Another tab of the same browser: the same person, the same cookies and storage. */
    const tab = (): Promise<any> => person(base, login, options, browserContextId);
    return { send, js, until, goto, reload, sees, click, type, press, fill, shown, caretAfter, carets, problems, close, find, gone, tab };
  };

  const close = async (): Promise<void> => {
    socket.close();
    const gone = new Promise((resolve) => chrome.on('exit', resolve));
    chrome.kill();
    await Promise.race([gone, sleep(3000)]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  };
  return { person, close };
}
