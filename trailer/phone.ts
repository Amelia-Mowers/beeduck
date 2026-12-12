// Hands for filming the editor as a phone. A real phone cannot be filmed
// repeatably, so the take is made in a phone-sized browser window that answers
// to touch, with two things drawn on top by this file and not by the product:
// a dot where each finger lands, and an on-screen keyboard that takes up the
// bottom of the screen the way a real one does.
import { setTimeout as sleep } from 'node:timers/promises';

type Page = { send: (method: string, params?: object) => Promise<any>; js: (expression: string) => Promise<any> };

const KEYBOARD_HEIGHT = 292;

/** Runs in the page: builds the keyboard and the finger dot. */
const PROPS = `(() => {
  if (window.__phone) return;
  const style = document.createElement('style');
  style.textContent = \`
    html.kb-open, html.kb-open body { height: calc(100% - ${KEYBOARD_HEIGHT}px) !important; }
    html.kb-open #app { height: 100% !important; }
    .kb { position: fixed; left: 0; right: 0; bottom: 0; height: ${KEYBOARD_HEIGHT}px; box-sizing: border-box; padding: 8px 3px 30px; background: #1d1f24; z-index: 9998;
      display: flex; flex-direction: column; gap: 9px; transform: translateY(100%); transition: transform .28s cubic-bezier(.2,.8,.2,1); font: 500 21px/1 system-ui, "Nunito", sans-serif; user-select: none; }
    html.kb-open .kb { transform: none; }
    .kb-row { display: flex; justify-content: center; gap: 6px; flex: 1; }
    .kb-key { flex: 1 1 0; max-width: 34px; border-radius: 6px; background: #5a5d66; color: #fff; display: grid; place-items: center; box-shadow: 0 1px 0 #0009; position: relative; }
    .kb-key.wide { max-width: 50px; background: #383a41; font-size: 15px; }
    .kb-key.space { max-width: none; flex: 5 1 0; font-size: 15px; color: #c9cbd1; }
    .kb-key.down { background: #8a8d96; }
    .kb-key.down:not(.wide):not(.space)::after { content: attr(data-key); position: absolute; left: -8px; right: -8px; bottom: 100%; height: 52px; border-radius: 8px 8px 0 0; background: #8a8d96;
      display: grid; place-items: center; font-size: 28px; }
    .finger { position: fixed; width: 44px; height: 44px; margin: -22px 0 0 -22px; border-radius: 50%; background: #ffffff55; border: 2px solid #ffffffaa; z-index: 9999; pointer-events: none;
      opacity: 0; transform: scale(.6); transition: opacity .25s, transform .25s; }
    .finger.on { opacity: 1; transform: none; transition-duration: .06s; }\`;
  document.head.append(style);
  const layouts = {
    letters: ['qwertyuiop', 'asdfghjkl', '⇧zxcvbnm⌫', ['123', ',', 'space', '.', '⏎']],
    capitals: ['QWERTYUIOP', 'ASDFGHJKL', '⇧ZXCVBNM⌫', ['123', ',', 'space', '.', '⏎']],
    symbols: ['1234567890', '-/:;()$&@"', ['#+=', '.', ',', '?', '!', "'", '⌫'], ['ABC', ',', 'space', '.', '⏎']],
  };
  const kb = document.createElement('div');
  kb.className = 'kb';
  document.body.append(kb);
  const finger = document.createElement('div');
  finger.className = 'finger';
  document.body.append(finger);
  let layout = '';
  const draw = (name) => {
    if (name === layout) return;
    layout = name;
    kb.replaceChildren(...layouts[name].map((row) => {
      const line = document.createElement('div');
      line.className = 'kb-row';
      for (const key of row) {
        const cap = document.createElement('div');
        cap.className = 'kb-key' + (key === 'space' ? ' space' : key.length > 1 || '⇧⌫⏎'.includes(key) ? ' wide' : '');
        cap.dataset.key = key;
        cap.textContent = key;
        line.append(cap);
      }
      return line;
    }));
  };
  draw('letters');
  const keyFor = (letter) => letter === ' ' ? 'space' : letter === '\\n' ? '⏎' : letter;
  const layoutFor = (letter) => /[a-z ,.\\n]/.test(letter) ? (layout === 'capitals' ? 'letters' : layout === 'symbols' && ' ,.\\n'.includes(letter) ? 'symbols' : 'letters') : /[A-Z]/.test(letter) ? 'capitals' : letter === '⌫' ? layout : 'symbols';
  window.__phone = {
    open(on) { document.documentElement.classList.toggle('kb-open', on); window.dispatchEvent(new Event('resize')); },
    /** Show the layout the letter is on and say where its key is. */
    key(letter) {
      draw(layoutFor(letter));
      const cap = [...kb.querySelectorAll('.kb-key')].find((k) => k.dataset.key === keyFor(letter));
      if (!cap) return null;
      const box = cap.getBoundingClientRect();
      cap.classList.add('down');
      setTimeout(() => cap.classList.remove('down'), 110);
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    },
    touch(x, y) { finger.style.left = x + 'px'; finger.style.top = y + 'px'; finger.classList.add('on'); setTimeout(() => finger.classList.remove('on'), 140); },
  };
})()`;

export function phoneHands(page: Page) {
  const ready = (): Promise<void> => page.js(PROPS);
  const touch = async (x: number, y: number): Promise<void> => {
    await page.js(`window.__phone.touch(${x}, ${y})`);
    await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await sleep(60);
    await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };

  /** Tap the first element matching `selector` whose text or label includes `text`. */
  const tap = async (selector: string, text = ''): Promise<void> => {
    await ready();
    const at = await page.js(`(() => { const found = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.getClientRects().length && (e.textContent.includes(${JSON.stringify(text)}) || (e.getAttribute('aria-label') ?? '').includes(${JSON.stringify(text)})));
      if (!found) return null; found.scrollIntoView({ block: 'nearest' }); const box = found.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 }; })()`);
    if (!at) throw new Error(`nothing to tap: ${selector} "${text}"`);
    await touch(at.x, at.y);
    await sleep(450);
  };

  /** Tap in the open file just after the first place `text` appears; the keyboard comes up. */
  const tapAfter = async (text: string): Promise<void> => {
    await ready();
    const at = await page.js(`(() => { const content = document.querySelector('.cm-content'); const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      let all = ''; const nodes = []; for (let n; (n = walker.nextNode());) { nodes.push([n, all.length]); all += n.data; }
      const start = all.indexOf(${JSON.stringify(text)}); if (start < 0) return null; const end = start + ${text.length};
      const [node, first] = nodes.findLast(([, s]) => s < end); const range = document.createRange(); range.setStart(node, end - first); range.collapse(true);
      const box = range.getClientRects()[0] ?? node.parentElement.getBoundingClientRect(); getSelection().removeAllRanges(); getSelection().addRange(range); content.focus();
      return { x: box.left, y: box.top + box.height / 2 }; })()`);
    if (!at) throw new Error(`"${text}" is not on screen in the editor`);
    await page.js(`window.__phone.touch(${at.x}, ${at.y})`);
    await sleep(250);
    await page.js(`window.__phone.open(true)`);
    await sleep(500);
    await page.js(`document.querySelector('.cm-content').focus(); document.getSelection().focusNode?.parentElement?.scrollIntoView({ block: 'center' })`);
    await sleep(300);
  };

  /** Type with thumbs on the drawn keyboard. "⌫" deletes one character. */
  const thumbs = async (text: string, pace = 210): Promise<void> => {
    await ready();
    for (const letter of text) {
      const at = await page.js(`window.__phone.key(${JSON.stringify(letter)})`);
      if (at) await page.js(`window.__phone.touch(${at.x}, ${at.y})`);
      await sleep(70);
      if (letter === '⌫') {
        for (const kind of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type: kind, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      } else await page.send('Input.insertText', { text: letter });
      await sleep(pace * (0.7 + Math.random() * 0.6));
    }
  };

  const closeKeyboard = async (): Promise<void> => { await ready(); await page.js(`window.__phone.open(false); document.activeElement?.blur()`); await sleep(400); };

  return { tap, tapAfter, thumbs, closeKeyboard };
}
