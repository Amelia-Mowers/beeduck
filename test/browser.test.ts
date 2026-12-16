// The app in a real browser, worked as a person works it: clicks where things
// are on screen, keys typed into whatever has the caret. These are the tests
// that see what the others cannot: that a caret shows on a teammate's screen,
// that a panel opens, that nothing on the page crashed quietly.
//
// Needs Chromium on the PATH (nix shell nixpkgs#chromium); skipped without it.
// Every test ends with `clean`: no page reported an error, wrote to
// console.error, or opened a native dialog.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as helpers from './helpers.ts';
import { hasBrowser, openBrowser, type Browser, type Page } from './browser.ts';

const root = join(import.meta.dirname, '..');
const server = helpers.testServer(100_000, { BEEDUCK_STATIC: join(root, 'web/dist') });
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(server.base, method, path, opts);
const { eventually } = helpers;
let browser: Browser;
const cookies: Record<string, string> = {};
const opened: Page[] = [];
const links: { close: () => Promise<void> }[] = [];

before(async () => {
  if (!hasBrowser) return;
  // The Node server serves the app as built; the Cloudflare run builds it itself first.
  if (helpers.TARGET === 'node') assert.equal(spawnSync('node', [join(root, 'web/build.mjs')], { stdio: 'ignore' }).status, 0, 'the app builds');
  await server.start();
  browser = await openBrowser();
  for (const login of ['mia', 'dana', 'sam']) cookies[login] = await helpers.signIn(server.base, login);
});
after(async () => {
  if (!hasBrowser) return;
  for (const link of links) await link.close().catch(() => {});
  await browser.close();
  await server.stop();
});

/** Someone at their own browser. Closed, and checked for trouble, by `clean`. */
async function person(login: string | null, options: { phone?: boolean } = {}): Promise<Page> {
  const page = await browser.person(server.base, login, options);
  opened.push(page);
  return page;
}
/** End of a test: nothing went wrong on any page that was open, and they are closed. */
async function clean(): Promise<void> {
  const trouble = opened.flatMap((page) => page.problems);
  for (const page of opened.splice(0)) await page.close();
  assert.deepEqual(trouble, [], 'no page reported an error, wrote to console.error or opened a native dialog');
}

const ENEMIES = '{\n  "warlord": { "name": "The Warlord", "health": 120 },\n  "slime": { "health": 30, "speed": 1.5 }\n}\n';
const ITEMS = 'id,name,damage\nsword,Sword,7\nmaul,Maul,12.5\n';
const TALK = '~ start\nOld Marlow: Welcome, traveller.\n- What closed it?\n    Old Marlow: The Warlord holds the bridge.\n- Goodbye.\n    Old Marlow: Mind the slimes.\n';

/** A project of mia's with files in it, and a connection that reads what the server holds. */
async function project(name: string, files: Record<string, string>, members: Record<string, 'editor' | 'viewer'> = {}) {
  const id: string = (await call('POST', '/api/projects', { cookie: cookies.mia, body: { name } })).data.project.id;
  for (const [login, role] of Object.entries(members)) assert.equal((await call('POST', `/api/projects/${id}/members`, { cookie: cookies.mia, body: { login, role } })).status, 200);
  const link = await helpers.connect(server.base, id, cookies.mia);
  links.push(link);
  for (const [path, content] of Object.entries(files)) link.write(path, content);
  const version = async (): Promise<number> => (await call('GET', `/api/projects/${id}`, { cookie: cookies.mia })).data.project.version;
  if (Object.keys(files).length) await eventually(async () => assert.ok(await version() >= 1));
  /** What the server's copy of a file says. */
  const text = (path: string): string | undefined => link.files.get(path)?.toString();
  const token = async (): Promise<string> => (await call('POST', `/api/projects/${id}/tokens`, { cookie: cookies.mia, body: { label: 'test' } })).data.token;
  return { id, link, text, version, token };
}
/** Open a file of a project and wait for its editor or table. */
async function open(page: Page, id: string, path: string): Promise<void> {
  await page.goto(`/app#/p/${id}/${path}`);
  await page.until(`document.querySelector('.stage .cm-content, .stage .grid') && document.querySelector('.crumb .leaf')?.textContent === ${JSON.stringify(path.split('/').at(-1))}`, `${path} to open`);
}
const lineWith = (page: Page, selector: string): Promise<string[]> => page.js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.closest('.cm-line')?.textContent ?? '')`);

const skip = !hasBrowser;

test('browser: a new person makes a project and a file by hand, types, and it is saved', { skip }, async () => {
  const nova = await person('nova');
  await nova.goto('/app');
  await nova.until(`document.querySelector('.projects-page')`, 'the projects page');
  assert.ok(await nova.sees('.empty-note', 'You have no projects yet'));
  await nova.fill('input', 'New project', 'First game');
  await nova.click('button', 'Create project');
  await nova.until(`location.hash.startsWith('#/p/') && document.querySelector('.project-title')?.textContent === 'First game'`, 'the new project to open');
  await nova.until(nova.find('h2', 'Add the first file'), 'the empty project to offer a first file');

  await nova.fill('input', 'File path', 'data/enemies.json');
  await nova.click('button', 'Create file');
  await nova.until(`document.querySelector('.stage .cm-content') && document.querySelector('.crumb .leaf')?.textContent === 'enemies.json'`, 'the new file to open');
  assert.ok(await nova.sees('.tree .row.current', 'enemies.json'));
  await nova.click('.cm-content');
  await nova.type('{"slime": {"health": 30}}');
  await nova.until(`/^Saved · version \\d+$/.test(document.querySelector('.saved')?.textContent ?? '')`, 'the file to be saved');
  const id = (await nova.js('location.hash')).split('/')[2];
  const novaCookie = await helpers.signIn(server.base, 'nova');
  const token = (await call('POST', `/api/projects/${id}/tokens`, { cookie: novaCookie, body: { label: 'check' } })).data.token;
  await eventually(async () => assert.deepEqual((await call('GET', `/raw/${id}/files/data/enemies.json`, { headers: { authorization: `Bearer ${token}` } })).data, { slime: { health: 30 } }));

  // Back on the projects page it is listed, and a reload comes back to the same file.
  await nova.goto(`/app#/p/${id}/data/enemies.json`);
  await nova.reload();
  await nova.until(`document.querySelector('.cm-content')?.textContent.includes('"health": 30')`, 'the file to show again after a reload');
  await nova.click('a.brand');
  await nova.until(`document.querySelector('.projects-page')?.textContent.includes('First game')`, 'the project in the list');
  await clean();
});

test('browser: two people in one file see each other type, and see each other\'s caret, selection and name', { skip }, async () => {
  const made = await project('Together', { 'data/enemies.json': ENEMIES }, { dana: 'editor' });
  const mia = await person('mia');
  const dana = await person('dana');
  await Promise.all([open(mia, made.id, 'data/enemies.json'), open(dana, made.id, 'data/enemies.json')]);

  // Each is shown at the top of the other's screen.
  await mia.until(`document.querySelector('.peers .avatar[title="dana is here"]')`, 'dana to show as here');
  await dana.until(`document.querySelector('.peers .avatar[title="mia is here"]')`, 'mia to show as here');

  // A caret each, on different lines: each sees the other's, with the name, on the right line.
  await mia.caretAfter('"health": 120');
  await dana.caretAfter('"speed": 1.5');
  await eventually(async () => assert.deepEqual(await dana.carets(), ['mia']));
  await eventually(async () => assert.deepEqual(await mia.carets(), ['dana']));
  assert.match((await lineWith(dana, '.cm-ySelectionCaret'))[0], /The Warlord/);
  assert.match((await lineWith(mia, '.cm-ySelectionCaret'))[0], /slime/);

  // What one types arrives on the other's screen and on the server, and the caret moves with it.
  await mia.type('0');
  await dana.until(`document.querySelector('.cm-content').textContent.includes('"health": 1200')`, 'mia\'s typing to reach dana');
  await dana.type('5');
  await mia.until(`document.querySelector('.cm-content').textContent.includes('"speed": 1.55')`, 'dana\'s typing to reach mia');
  await eventually(() => assert.equal(made.text('data/enemies.json'), ENEMIES.replace('120', '1200').replace('1.5', '1.55')));

  // A selection shows as a selection.
  await mia.caretAfter('The Warlord', 'Warlord'.length);
  await dana.until(`document.querySelector('.cm-ySelection')`, 'mia\'s selection to show for dana');
  assert.match((await lineWith(dana, '.cm-ySelection'))[0], /The Warlord/);

  // It keeps working: the caret follows through many moves, not just the first.
  for (const place of ['"slime"', '"name"', '"speed"', '"warlord"']) {
    await mia.caretAfter(place);
    await eventually(async () => assert.ok((await lineWith(dana, '.cm-ySelectionCaret'))[0]?.includes(place), `mia's caret follows to ${place}`));
  }

  // Moving to another file takes the caret away; leaving the project takes the name away.
  await dana.goto('/app');
  await mia.until(`!document.querySelector('.peers .avatar[title="dana is here"]') && !document.querySelector('.cm-ySelectionCaret')`, 'dana to be gone from mia\'s screen');
  await clean();
});

test('browser: the line a game is on is marked, and carets are still shared while it moves', { skip }, async () => {
  const made = await project('Marked', { 'dialogue/intro.bdtalk': TALK, 'data/enemies.json': ENEMIES }, { dana: 'editor' });
  const mia = await person('mia');
  const dana = await person('dana');
  await Promise.all([open(mia, made.id, 'dialogue/intro.bdtalk'), open(dana, made.id, 'dialogue/intro.bdtalk')]);
  await eventually(() => assert.match(made.text('dialogue/intro.bdtalk') ?? '', /^\[[a-z0-9]{6}\] Old Marlow: Welcome/m));
  const keys = [...made.text('dialogue/intro.bdtalk')!.matchAll(/\[([a-z0-9]{6})\]/g)].map((found) => found[1]);
  const token = await made.token();
  const at = (key: string | null) => call('POST', `/raw/${made.id}/position`, { headers: { authorization: `Bearer ${token}` }, body: { path: 'dialogue/intro.bdtalk', key } });

  await mia.caretAfter('Welcome, traveller.');
  await dana.caretAfter('Mind the slimes.');
  await eventually(async () => assert.deepEqual([await mia.carets(), await dana.carets()], [['dana'], ['mia']]));
  for (const [key, line] of [[keys[0], 'Welcome, traveller.'], [keys[2], 'The Warlord holds the bridge.'], [keys[4], 'Mind the slimes.']]) {
    assert.equal((await at(key)).status, 200);
    for (const page of [mia, dana]) {
      await eventually(async () => assert.deepEqual(await page.js(`[...document.querySelectorAll('.cm-line.talk-here')].map((l) => { const copy = l.cloneNode(true); for (const tag of copy.querySelectorAll('.cm-ySelectionCaret')) tag.remove(); return [copy.textContent.trim(), l.dataset.game]; })`), [[`Old Marlow: ${line}`, '▶ mia']]));
    }
    // The mark is drawn by the same presence that carries carets: moving it must not cost anyone theirs.
    await mia.caretAfter(line);
    await eventually(async () => assert.ok((await lineWith(dana, '.cm-ySelectionCaret'))[0]?.includes(line)));
    assert.deepEqual(await mia.carets(), ['dana']);
  }
  // In another file there is no mark; the conversation ending takes it away.
  await open(dana, made.id, 'data/enemies.json');
  assert.equal(await dana.js(`document.querySelectorAll('.talk-here').length`), 0);
  await at(null);
  await mia.until(`!document.querySelector('.talk-here')`, 'the mark to go when the conversation ends');
  await clean();
});

test('browser: seen() is given a line picked by its words, shows them where the key is, and goes there; a jump is offered the labels of imported files', { skip }, async () => {
  const made = await project('Picked', {
    'dialogue/gate.bdtalk': 'import "dialogue/market.bdtalk" as market\n[b2b2b2] Guard: Halt.\nif ',
    'dialogue/market.bdtalk': '~ stalls\n[f5f5f5] Seller: Fresh pears!\n',
  });
  const mia = await person('mia');
  await open(mia, made.id, 'dialogue/gate.bdtalk');
  const gate = (): string => made.text('dialogue/gate.bdtalk') ?? '';
  const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
  await mia.until(`document.querySelectorAll('.cm-content .cm-line').length === 3`, 'the file');
  await mia.js(`(() => { const view = document.querySelector('.cm-content'); view.focus(); const lines = view.querySelectorAll('.cm-line'); getSelection().selectAllChildren(lines[lines.length - 1]); getSelection().collapseToEnd(); })()`);
  // The lines of the file and of the files it imports are offered by their words; the key is what is written.
  await mia.type('seen("pear');
  await mia.until(`document.querySelector('.cm-tooltip-autocomplete li')?.textContent.includes('Seller: Fresh pears!')`, 'the line to be offered by its words');
  await pause(250);
  await mia.press('Enter');
  await eventually(() => assert.match(gate(), /\nif seen\("f5f5f5"\)$/));
  // Where the key is, the words of the line are shown.
  await mia.until(`document.querySelector('.talk-chip')?.textContent === 'Seller: Fresh pears!'`, 'the words in place of the key');
  assert.deepEqual(await mia.js(`[...document.querySelectorAll('.cm-lintRange-error')].map((e) => e.textContent)`), []);
  // A jump is offered this file's labels and those of the files it imports, under their names here.
  await mia.press('Enter');
  await mia.type('=> mar');
  await mia.until(`document.querySelector('.cm-tooltip-autocomplete li')?.textContent === 'market/stalls'`, 'the label of the imported file');
  await pause(250);
  await mia.press('Enter');
  await eventually(() => assert.match(gate(), /=> market\/stalls$/));
  // Clicking the words goes to the line, in the file it is in, and the way back is offered.
  await mia.js(`document.querySelector('.talk-chip').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
  await mia.until(`document.querySelector('.crumb .leaf')?.textContent === 'market.bdtalk'`, 'the file the line is in');
  await mia.until(`!document.querySelector('.tool.return')?.hidden`, 'the way back');
  if (process.env.BEEDUCK_SHOT_PICK) { await mia.click('.tool.return'); await mia.until(`document.querySelector('.talk-chip')`, 'the gate again'); writeFileSync(process.env.BEEDUCK_SHOT_PICK, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64')); }
});

test('browser: a dialogue file is played in the editor with the project\'s variables, which can be set there; a running game\'s are shown and set too', { skip }, async () => {
  const SHOP = 'var gold = 10\n@shop [#location=shop]\nKeeper: [#calm] You have {{gold}} of {{purse.max}}.\n@end shop\n$> purse.open()\nset gold -= 3\n- Pay [b]now[/b]. [if gold >= 5]\n    set met = true\n    Keeper: Paid, {{gold}} left. {{met}}\n- Leave.\n    Keeper: Bye. {{items.sword.damage}} {{items.swrod.x}}\ndata items = "data/items.csv"\nimport "dialogue/flags.bdtalk" as flags\n';
  const made = await project('Played', { 'dialogue/flags.bdtalk': 'var met = false\n', 'dialogue/shop.bdtalk': SHOP, 'data/items.csv': ITEMS });
  const mia = await person('mia');
  await open(mia, made.id, 'dialogue/shop.bdtalk');
  await eventually(() => assert.match(made.text('dialogue/shop.bdtalk') ?? '', /\[[a-z0-9]{6}\] Keeper: Bye/));
  const text = (selector: string): Promise<string[]> => mia.js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent)`);
  // What asks the game is marked; what needs only variables is not. With nothing playing, no values are shown.
  await eventually(async () => assert.deepEqual(await text('.talk-game'), ['{{purse.max}}']));
  assert.deepEqual(await text('.talk-now'), []);
  assert.ok(!(await mia.sees('.talk-play:not([hidden])')));
  // The project's data is read by the name the file gives it: not the game's, and a row that is not there is marked.
  await eventually(async () => assert.deepEqual(await text('.cm-lintRange-error'), ['{{items.swrod.x}}']));

  // The preview: the first line, the value it could not fill said with its line, and the variable beside where it is declared.
  await mia.click('.filebar .tool', 'Preview');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent === 'You have 10 of {{purse.max}}.'`, 'the first line in the preview');
  assert.deepEqual([await text('.talk-play-speaker'), await text('.talk-now'), await text('.talk-play-var')], [['Keeper'], ['now 10'], ['gold 10', 'met false']]);
  assert.deepEqual(await text('.talk-play-props span'), ['location=shop', 'calm'], 'the section\'s properties and the line\'s own');
  assert.match((await text('.talk-note')).join('\n'), /^Line 3"purse" is the game's to know/);
  assert.deepEqual(await mia.js(`[...document.querySelectorAll('.cm-line.talk-here')].map((l) => l.dataset.game)`), ['▶ preview']);
  // On: the $> line is skipped and said, set takes three, and the choices are offered with their words' properties.
  await mia.click('.talk-play-choices button', 'Continue');
  await mia.until(`document.querySelectorAll('.talk-play-choices button').length === 2`, 'the choices');
  assert.deepEqual([await text('.talk-play-choices button'), await text('.talk-play-choices .talk-b'), await text('.talk-now')], [['Pay now.', 'Leave.'], ['now'], ['now 7']]);
  assert.match((await text('.talk-notes > summary')).join(), /1 line that talks to the game was skipped/);
  // BEEDUCK_SHOT=<file> keeps a picture of the preview, to look at.
  if (process.env.BEEDUCK_SHOT) writeFileSync(process.env.BEEDUCK_SHOT, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  // A value set by hand, beside the declaration: the choice that needs five can no longer be taken.
  await mia.click('.talk-now .talk-value');
  await mia.type('2\n');
  await mia.until(`document.querySelector('.talk-play-choices button')?.disabled === true`, 'the choice to close');
  assert.deepEqual(await text('.talk-now'), ['now 2']);
  // Not a number: it stays to be put right, and Escape gives up.
  await mia.click('.talk-play-var .talk-value', '2');
  await mia.type('lots\n');
  assert.ok(await mia.sees('.talk-value-input[aria-invalid="true"]'));
  await mia.press('Escape');
  assert.deepEqual(await text('.talk-play-var'), ['gold 2', 'met false']);
  // Back takes the changes back; then through the choice, where a variable from another file is set.
  await mia.click('.talk-play-bar .tool', '◀ Back');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent.startsWith('You have 10')`, 'the first line again');
  await mia.click('.talk-play-choices button', 'Continue');
  await mia.click('.talk-play-choices button', 'Pay now.');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent === 'Paid, 7 left. true'`, 'the line after the choice');
  // Edited while it plays: the line on screen follows.
  await mia.caretAfter('Paid, ');
  await mia.type('thanks, ');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent === 'Paid, thanks, 7 left. true'`, 'the edit to show in the preview');
  await mia.click('.talk-play-choices button', 'Continue');
  await mia.until(`document.querySelector('.talk-play-end')?.textContent === 'The conversation ended.'`, 'the end');
  await mia.click('.talk-play-bar .tool', 'Close');
  await mia.until(`document.querySelector('.talk-play').hidden && !document.querySelector('.talk-now')`, 'the preview to close');

  // A running game of mia's: its values are shown in the same place, and setting one or going back is asked of it.
  const token = await made.token();
  const key = /\[([a-z0-9]{6})\] Keeper: \[#calm\] You have/.exec(made.text('dialogue/shop.bdtalk')!)![1];
  const headers = { authorization: `Bearer ${token}` };
  await call('POST', `/raw/${made.id}/position`, { headers, body: { path: 'dialogue/shop.bdtalk', key, vars: { gold: 4, met: true }, back: true } });
  await eventually(async () => assert.deepEqual(await text('.talk-now'), ['now 4']));
  const asked = async (): Promise<any[]> => (await (await fetch(`${server.base}/raw/${made.id}/wait?after=999999&ask=0`, { headers })).json()).asks ?? [];
  await mia.click('.talk-now .talk-value');
  await mia.type('25\n');
  // Game, beside Preview, shows the game in the same panel with the same controls: the two are never open together.
  await mia.click('.filebar .tool', 'Game');
  await mia.until(`document.querySelector('.talk-play-bar strong')?.textContent === 'Your game' && document.querySelector('.filebar .tool[aria-pressed="true"]')?.textContent === 'Game'`, 'the panel on the game');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent.includes('You have')`, 'the line the game is on');
  assert.deepEqual(await text('.talk-play-var'), ['gold 4', 'met true']);
  assert.deepEqual(await text('.talk-play-bar .tool'), ['◀ Back', 'Restart', 'Go here', 'Path here ▾', 'Close']);
  assert.equal(await mia.js(`[...document.querySelectorAll('.talk-play-bar .tool')].find((b) => b.textContent === 'Restart').disabled`), true, 'an addon that does not say what it has seen is not asked to start again');
  if (process.env.BEEDUCK_SHOT_GAME) writeFileSync(process.env.BEEDUCK_SHOT_GAME, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  await mia.click('.talk-play-bar .tool', '◀ Back');
  await eventually(async () => assert.deepEqual((await asked()).map((ask) => ask.back ?? ask.set), [{ name: 'gold', value: 25 }, true]));
  // The other file declares met: its value shows there, and true and false swap with a click.
  await open(mia, made.id, 'dialogue/flags.bdtalk');
  await eventually(async () => assert.deepEqual(await text('.talk-now'), ['now true']));
  await mia.click('.talk-now .talk-value');
  await eventually(async () => assert.deepEqual((await asked()).at(-1)?.set, { name: 'met', value: false }));
  await clean();
});

test('browser: what is marked once says whether it has been seen, in the preview and in a running game, and can be told otherwise', { skip }, async () => {
  const made = await project('Once', { 'talk.bdtalk': '~ start\nGuard: Welcome. [once]\nonce\n    Guard: Sit down.\nGuard: Well?\n- Again. [once]\n    Guard: No.\n~ later [entry]\nGuard: Later.\n', 'other.bdtalk': 'Nobody: Nothing.\n' });
  const mia = await person('mia');
  await open(mia, made.id, 'talk.bdtalk');
  await eventually(() => assert.match(made.text('talk.bdtalk') ?? '', /\[[a-z0-9]{6}\] - Again/));
  const keyOf = (line: string): string => new RegExp(`\\[([a-z0-9]{6})\\] ${line}`).exec(made.text('talk.bdtalk')!)![1];
  const states = (): Promise<string[]> => mia.js(`[...document.querySelectorAll('.talk-seen .talk-value')].map((e) => e.textContent)`);
  assert.deepEqual(await states(), [], 'nothing is said while nothing is playing');
  await mia.click('.filebar .tool', 'Preview');
  // The first line is showing: it has been seen, and the block and the choice have not.
  await eventually(async () => assert.deepEqual(await states(), ['seen', 'not seen', 'not seen']));
  // Told that the block has been gone through, the preview passes it over.
  await mia.click('.talk-seen .talk-value', 'not seen');
  await eventually(async () => assert.deepEqual(await states(), ['seen', 'seen', 'not seen']));
  await mia.click('.talk-play-choices button', 'Continue');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent.startsWith('Well?')`, 'the line after the block');
  if (process.env.BEEDUCK_SHOT_ONCE) writeFileSync(process.env.BEEDUCK_SHOT_ONCE, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  // The file marks a place to start from, so Restart asks where: the start of the file, or there.
  await mia.click('.talk-play-bar .tool', 'Restart ▾');
  assert.deepEqual(await mia.js(`[...document.querySelectorAll('.talk-starts .tool')].map((b) => b.textContent)`), ['The start of the file', 'later']);
  await mia.click('.talk-starts .tool', 'later');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent.startsWith('Later.')`, 'the preview started at the entry');
  await eventually(async () => assert.deepEqual(await states(), ['not seen', 'not seen', 'not seen']));
  await mia.click('.talk-play-bar .tool', 'Restart ▾');
  await mia.click('.talk-starts .tool', 'The start of the file');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent.startsWith('Welcome.')`, 'the preview started at the top, under the first header');
  await mia.click('.talk-play-bar .tool', 'Close');
  await eventually(async () => assert.deepEqual(await states(), []));

  // A running game of mia's says what it has seen, and is asked to take a line as seen or not.
  const headers = { authorization: `Bearer ${await made.token()}` };
  await call('POST', `/raw/${made.id}/position`, { headers, body: { path: 'talk.bdtalk', key: keyOf('Guard: Well'), vars: {}, seen: [keyOf('Guard: Welcome')], back: false } });
  await eventually(async () => assert.deepEqual(await states(), ['seen', 'not seen', 'not seen']));
  await mia.click('.talk-seen .talk-value', 'seen');
  const asked = async (): Promise<any[]> => (await (await fetch(`${server.base}/raw/${made.id}/wait?after=999999&ask=0`, { headers })).json()).asks ?? [];
  await eventually(async () => assert.deepEqual((await asked()).map((ask) => ask.seen), [{ key: keyOf('Guard: Welcome'), on: false }]));
  // A key pressed in the game asks to be shown here: the editor goes to the line the game is on, whatever file is open.
  await open(mia, made.id, 'other.bdtalk');
  const answer = await call('POST', `/raw/${made.id}/position`, { headers, body: { path: 'talk.bdtalk', key: keyOf('Guard: Later'), vars: {}, seen: [], back: false, show: 1 } });
  assert.ok(answer.data.editors >= 1, 'the game is told an editor of this person is open');
  await mia.until(`location.hash.endsWith('talk.bdtalk') && document.querySelector('.cm-activeLine')?.textContent.includes('Guard: Later.')`, 'the editor on the game\'s line');
  // What it asked before a page opened is not acted on by that page.
  await mia.goto(`/app#/p/${made.id}/other.bdtalk`);
  await mia.until(`document.querySelector('.cm-content')?.textContent.includes('Nobody')`, 'the other file');
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.match(await mia.js(`location.hash`), /other\.bdtalk$/);
  // With no editor open, the game opens the browser at an address that leads to the line.
  await mia.js(`location.hash = '#/p/${made.id}/talk.bdtalk?at=${keyOf('Guard: Well')}'`);
  await mia.until(`!location.hash.includes('?') && document.querySelector('.cm-activeLine')?.textContent.includes('Guard: Well?')`, 'the line the address names');
  // And in a page that opens there, as the browser does when the game opens it.
  await mia.goto('/');
  await mia.js(`location.href = '/app#/p/${made.id}/talk.bdtalk?at=${keyOf('Guard: Later')}'`);
  await mia.until(`!location.hash.includes('?') && document.querySelector('.cm-activeLine')?.textContent.includes('Guard: Later.')`, 'the line, in a page opened at the address');
  // The game is asked to start again: as it started, at the start of the file, or at a place the file marks.
  await mia.click('.filebar .tool', 'Game');
  await mia.click('.talk-play-bar .tool', 'Restart ▾');
  assert.deepEqual(await mia.js(`[...document.querySelectorAll('.talk-starts .tool')].map((b) => b.textContent)`), ['As the game started it', 'The start of the file', 'later']);
  await mia.click('.talk-starts .tool', 'later');
  await eventually(async () => assert.deepEqual((await asked()).at(-1)?.restart, { path: 'talk.bdtalk', section: 'later' }));
  await clean();
});

test('browser: the preview walks to a line through the choices and sets on the way, and asks which way when they end differently', { skip }, async () => {
  const TALK = 'var gold = 10\n~ start\nGuard: Halt.\n- Pay. [if gold >= 5]\n    set gold -= 5\n    Guard: Thanks.\n- Sneak.\n    if player.sneaky()\n        Guard: Hm?\n    else\n        Guard: Oi!\n        => END\nGuard: Go on in.\nGuard: Inside. {{gold}}\n=> END\n~ cellar [entry]\nGuard: Dark.\n';
  const made = await project('Walked', { 'gate.bdtalk': TALK });
  const mia = await person('mia');
  await open(mia, made.id, 'gate.bdtalk');
  await eventually(() => assert.match(made.text('gate.bdtalk') ?? '', /\[[a-z0-9]{6}\] Guard: Dark/));
  await mia.click('.filebar .tool', 'Preview');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent === 'Halt.'`, 'the first line');
  const walk = async (from: string): Promise<void> => { await mia.click('.talk-play-bar .tool', 'Path here ▾'); if (process.env.BEEDUCK_SHOT_MENU) writeFileSync(process.env.BEEDUCK_SHOT_MENU, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64')); await mia.click('.talk-starts .tool', from); };
  // One way there: it is walked at once, and the set on the way is done.
  await mia.caretAfter('Guard: Thanks.');
  await walk('From where the preview is');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent === 'Thanks.'`, 'the line walked to');
  assert.deepEqual(await mia.js(`[...document.querySelectorAll('.talk-play-var')].map((e) => e.textContent)`), ['gold 5']);
  // Two ways from the top, which end differently: paying, or sneaking if the game says yes. The preview asks which.
  await mia.caretAfter('Guard: Inside.');
  await walk('From the start of the file');
  await mia.until(`document.querySelectorAll('.talk-way').length === 2`, 'the two ways');
  assert.deepEqual(await mia.js(`[...document.querySelectorAll('.talk-way')].map((e) => e.textContent)`),
    ['3 stepsPay. · ends with gold 5', '3 stepsSneak. · ends with gold 10 · if the game says yes to player.sneaky()']);
  if (process.env.BEEDUCK_SHOT_WAYS) writeFileSync(process.env.BEEDUCK_SHOT_WAYS, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  await mia.click('.talk-way', 'Sneak.');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent === 'Inside. 10'`, 'the line, by the way chosen');
  // Each line on the way can be gone back through.
  await mia.click('.talk-play-bar .tool', '◀ Back');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent === 'Go on in.'`, 'the line before');
  // Nothing leads to the cellar from here; from its own start it is one step away.
  await mia.caretAfter('Guard: Dark.');
  await walk('From where the preview is');
  await mia.until(`document.querySelector('.toasts')?.textContent.includes('There is no way to that line from where the preview is')`, 'the answer that there is no way');
  await walk('From cellar');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent === 'Dark.'`, 'the cellar');

  // The same in a running game of mia's: the ways are worked out from what the game holds, and the game is handed the route.
  const keyOf = (line: string): string => new RegExp(`\\[([a-z0-9]{6})\\] ${line}`).exec(made.text('gate.bdtalk')!)![1];
  const headers = { authorization: `Bearer ${await made.token()}` };
  const asked = async (): Promise<any[]> => (await (await fetch(`${server.base}/raw/${made.id}/wait?after=999999&ask=0`, { headers })).json()).asks ?? [];
  await call('POST', `/raw/${made.id}/position`, { headers, body: { path: 'gate.bdtalk', key: keyOf('Guard: Halt'), vars: { gold: 3 }, seen: [], back: false } });
  await mia.click('.filebar .tool', 'Game');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent === 'Halt.'`, 'the line the game is on');
  // With 3 gold the game cannot pay, so the one way in is to sneak, if the game says yes.
  await mia.caretAfter('Guard: Inside.');
  await walk('From where the game is');
  await eventually(async () => assert.deepEqual((await asked()).at(-1)?.walk, { path: 'gate.bdtalk', target: keyOf('Guard: Inside'), start: null, acts: [{ choose: keyOf('- Sneak'), picks: [] }, { picks: [] }, { picks: [] }] }));
  // While the game walks, the panel says how far it has to go, and can stop it; a walk that did not arrive says why.
  await call('POST', `/raw/${made.id}/position`, { headers, body: { path: 'gate.bdtalk', key: keyOf('Guard: Hm'), vars: { gold: 3 }, seen: [], back: true, walk: { left: 2, said: '' } } });
  await mia.until(`document.querySelector('.talk-ways[role="status"]')?.textContent.includes('2 steps to go')`, 'the walk in progress');
  await mia.click('.talk-ways .tool', 'Stop');
  await eventually(async () => assert.equal((await asked()).at(-1)?.stop, true));
  await call('POST', `/raw/${made.id}/position`, { headers, body: { path: 'gate.bdtalk', key: keyOf('Guard: Oi'), vars: { gold: 3 }, seen: [], back: true, walk: { left: 0, said: 'The game went another way at "Halt.".' } } });
  await mia.until(`document.querySelector('.talk-walk-said')?.textContent.includes('went another way')`, 'why the walk did not arrive');
  if (process.env.BEEDUCK_SHOT_GAMEWALK) writeFileSync(process.env.BEEDUCK_SHOT_GAMEWALK, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  await clean();
});

test('browser: dialogue keys stay out of sight while lines are written, split, emptied and joined', { skip }, async () => {
  const made = await project('Dialogue', { 'dialogue/intro.bdtalk': TALK, 'data/enemies.json': ENEMIES });
  const mia = await person('mia');
  await open(mia, made.id, 'dialogue/intro.bdtalk');
  const raw = (): string => made.text('dialogue/intro.bdtalk') ?? '';
  await eventually(() => assert.equal([...raw().matchAll(/\[[a-z0-9]{6}\]/g)].length, 5));
  // The file holds a key on each line; the screen shows none, and colours the parts.
  await mia.until(`!document.querySelector('.cm-content').textContent.includes('[')`, 'keys to be hidden');
  assert.equal(await mia.shown(), TALK.trimEnd() + '\n');
  assert.ok(await mia.js(`document.querySelector('.talk-speaker')?.textContent === 'Old Marlow:' && document.querySelector('.talk-section')?.textContent.includes('start')`));
  const keyOf = (line: string): string => new RegExp(`\\[([a-z0-9]{6})\\] ${line.replace(/[.?]/g, '\\$&')}`).exec(raw())?.[1] ?? '';
  const welcome = keyOf('Old Marlow: Welcome');

  // A new line gets a key of its own from the server, without it showing.
  await mia.caretAfter('Welcome, traveller.');
  await mia.type('\nOld Marlow: The road is closed.');
  await eventually(() => assert.match(raw(), /\[[a-z0-9]{6}\] Old Marlow: The road is closed\./));
  assert.ok(!(await mia.shown()).includes('['), await mia.shown());
  assert.equal(keyOf('Old Marlow: Welcome'), welcome, 'the line above kept its key');

  // Rewording a line keeps its key; so does emptying it and writing it again without leaving it.
  const closed = keyOf('Old Marlow: The road is closed');
  await mia.caretAfter('The road is closed.');
  for (let i = 0; i < 'Old Marlow: The road is closed.'.length; i++) await mia.press('Backspace');
  await eventually(() => assert.match(raw(), new RegExp(`^\\[${closed}\\] ?$`, 'm')));
  await mia.type('Old Marlow: Nobody crosses.');
  await eventually(() => assert.match(raw(), new RegExp(`\\[${closed}\\] Old Marlow: Nobody crosses\\.`)));

  // Backspace at the start of a line joins it to the one above, which keeps its key; nothing of a key is left on screen or in the line.
  await mia.caretAfter('Nobody crosses.');
  await mia.press('Home');
  await mia.press('Backspace');
  await eventually(() => assert.match(raw(), new RegExp(`\\[${welcome}\\] Old Marlow: Welcome, traveller\\.Old Marlow: Nobody crosses\\.\\n`)));
  // The joined line's own key is taken out by the server, so it can show for the moment that takes.
  await mia.until(`!document.querySelector('.cm-content').textContent.includes('[')`, 'the joined line\'s key to go');
  assert.equal([...raw().matchAll(/\[[a-z0-9]{6}\]/g)].length, 5);

  // A jump to a section that is not there is marked as a problem.
  await mia.caretAfter('Mind the slimes.');
  await mia.type('\n=> nowhere');
  await mia.until(`document.querySelector('.cm-lintRange-error, .cm-lint-marker-error')`, 'the bad jump to be marked');

  // Game is offered in a dialogue file and nowhere else, and says so when no game of this person's is running.
  await mia.click('.filebar .tool', 'Game');
  await mia.until(`document.querySelector('.talk-play-end')?.textContent.includes('No game of yours is running')`, 'the panel to say no game is running');
  await mia.caretAfter('Mind the slimes.');
  await mia.press('Enter', { control: true });
  await mia.until(`document.querySelector('.toasts')?.textContent.includes('No game of yours is listening')`, 'the answer that no game is listening');
  await open(mia, made.id, 'data/enemies.json');
  assert.ok(!(await mia.sees('.filebar .tool', 'Game')));
  assert.ok(!(await mia.sees('.talk-play:not([hidden])')));
  await clean();
});

test('browser: a CSV file is a table; a cell changed by one person changes for the other, who sees where they are', { skip }, async () => {
  const made = await project('Table', { 'data/items.csv': ITEMS }, { dana: 'editor' });
  const mia = await person('mia');
  const dana = await person('dana');
  await Promise.all([open(mia, made.id, 'data/items.csv'), open(dana, made.id, 'data/items.csv')]);
  const cell = (page: Page, row: number, column: number): Promise<string> => page.js(`document.querySelector('.grid input[data-row="${row}"][data-column="${column}"]')?.value`);
  assert.deepEqual([await cell(mia, 0, 2), await cell(mia, 1, 1), await cell(mia, 2, 2)], ['damage', 'Sword', '12.5']);

  await mia.fill('.grid input[data-row="1"][data-column="2"]', '', '30');
  await mia.press('Enter');
  await eventually(() => assert.equal(made.text('data/items.csv'), ITEMS.replace('Sword,7', 'Sword,30')));
  await eventually(async () => assert.equal(await cell(dana, 1, 2), '30'));
  // Dana sees which cell mia is in, by name.
  await mia.click('.grid input[data-row="2"][data-column="1"]');
  await dana.until(`document.querySelector('.grid .peer-name')?.textContent === 'mia'`, 'mia\'s cell to be marked for dana');

  // A row added in the table is a line added to the file.
  await dana.click('.grid-actions button', 'Add row');
  await eventually(() => assert.equal(made.text('data/items.csv')!.trimEnd().split('\n').length, 4));
  await mia.until(`document.querySelector('.grid input[data-row="3"][data-column="0"]')`, 'the new row to reach mia');

  // The same file as text, and back.
  await mia.click('.seg button', 'Text');
  await mia.until(`document.querySelector('.stage .cm-content')?.textContent.includes('sword,Sword,30')`, 'the file as text');
  await mia.click('.seg button', 'Table');
  await mia.until(`document.querySelector('.stage .grid')`, 'the table again');
  await clean();
});

test('browser: a mistake is marked where it is, and what the game says about a file is shown on it', { skip }, async () => {
  const made = await project('Mistakes', { 'data/enemies.json': ENEMIES });
  const mia = await person('mia');
  await open(mia, made.id, 'data/enemies.json');
  assert.equal(await mia.js(`document.querySelectorAll('.cm-lintRange-error').length`), 0);
  await mia.caretAfter('"health": 120');
  await mia.type(',,');
  await mia.until(`document.querySelector('.cm-lintRange-error, .cm-lint-marker-error')`, 'the broken JSON to be marked');
  await mia.press('Backspace');
  await mia.press('Backspace');
  await mia.until(`!document.querySelector('.cm-lintRange-error, .cm-lint-marker-error')`, 'the mark to go once it is mended');

  // The game reports on the version it loaded: a problem shows on the file, in the game's words.
  const token = await made.token();
  const version = await made.version();
  const report = (ok: boolean) => call('POST', `/raw/${made.id}/reports`, { headers: { authorization: `Bearer ${token}` }, body: { version, labels: { engine: 'Godot 4.7' },
    files: [{ path: 'data/enemies.json', ok, diagnostics: ok ? [] : [{ line: 2, message: 'The Warlord needs health above zero.' }] }] } });
  assert.equal((await report(false)).status, 200);
  await mia.until(`document.querySelector('.game-says') && !document.querySelector('.game-says').hidden && document.querySelector('.game-says').textContent.includes('The Warlord needs health above zero.')`, 'what the game said to show');
  assert.ok(await mia.sees('.filebar .pill', 'problem'));
  assert.equal((await report(true)).status, 200);
  await mia.until(`document.querySelector('.game-says').hidden && document.querySelector('.filebar .pill')?.textContent.includes('passed')`, 'the file to show as passed');
  await clean();
});

test('browser: history shows each version and who made it, an old one opens read-only, and a snapshot is made', { skip }, async () => {
  const made = await project('History', { 'data/enemies.json': ENEMIES }, { dana: 'editor' });
  const mia = await person('mia');
  const dana = await person('dana');
  await open(dana, made.id, 'data/enemies.json');
  await dana.caretAfter('"health": 120');
  await dana.type('0');
  await eventually(async () => assert.equal(await made.version(), 2));

  await open(mia, made.id, 'data/enemies.json');
  await mia.click('button.tool', 'History');
  // The two saves were minutes apart: one sitting, by both of them, which opens out into its saves.
  await mia.until(`document.querySelectorAll('.panel .list .item').length === 2`, 'the current file and one sitting in the list');
  const entries: string[] = await mia.js(`[...document.querySelectorAll('.panel .list .item')].map((e) => e.textContent)`);
  assert.match(entries[0], /^Current/);
  assert.match(entries[1], /^Today, \d\d:\d\d.*dana, mia/);
  await mia.click('.panel .session-saves', '2 saves');
  await mia.until(`document.querySelectorAll('.panel .session .list .item').length === 2`, 'the two saves');
  // The first version, as it was: it cannot be typed into.
  await mia.js(`[...document.querySelectorAll('.panel .session .list .item')].at(-1).click()`);
  await mia.until(`document.querySelector('.cm-content')?.textContent.includes('"health": 120 }') && document.querySelector('.cm-content').getAttribute('contenteditable') === 'false'`, 'version 1, read-only');
  // The second, as the change it made: the line as it became is marked, and the line it replaced is shown struck out.
  await mia.js(`document.querySelector('.panel .session .list .item').click()`);
  await mia.until(`document.querySelector('.cm-line.change-added')?.textContent.includes('1200') && document.querySelector('.change-removed')?.textContent.includes('"health": 120 }')`, 'what dana changed');
  assert.equal(await mia.js(`document.querySelectorAll('.cm-line.change-added').length`), 1);
  assert.equal(await mia.js(`document.querySelector('.notice .change-count').textContent`), '+1 −1');
  assert.equal(await mia.js(`document.querySelector('.change-words')?.textContent`), '0');
  if (process.env.BEEDUCK_SHOT_HISTORY) writeFileSync(process.env.BEEDUCK_SHOT_HISTORY, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  await mia.click('.notice label', 'Show changes');
  await mia.until(`!document.querySelector('.change-added') && document.querySelector('.cm-content')?.textContent.includes('1200')`, 'the same version without the marks');
  await mia.click('.panel .item', 'Current');
  await mia.until(`document.querySelector('.cm-content')?.textContent.includes('"health": 1200') && document.querySelector('.cm-content').getAttribute('contenteditable') === 'true'`, 'the live file again');
  await mia.click('.panel button', 'Close panel');
  await mia.gone('.panel', '', 'the panel to close');

  await mia.click('button.tool', 'Snapshots');
  await mia.fill('.panel input', 'Snapshot name', 'not a name');
  await mia.click('.panel button', 'Create');
  await mia.until(`document.querySelector('.panel .field-error') && !document.querySelector('.panel .field-error').hidden`, 'a bad name to be refused on the page');
  await mia.fill('.panel input', 'Snapshot name', 'playtest-1');
  await mia.click('.panel button', 'Create');
  await mia.until(`document.querySelector('.panel .list')?.textContent.includes('playtest-1')`, 'the snapshot in the list');
  // A game set to that snapshot gets the project as it was then.
  const token = await made.token();
  assert.equal((await call('GET', `/raw/${made.id}/manifest?snapshot=playtest-1`, { headers: { authorization: `Bearer ${token}` } })).data.version, 2);
  await clean();
});

test('browser: the Access panel shows a new token once, and a viewer can read but not change anything', { skip }, async () => {
  const made = await project('Access', { 'data/enemies.json': ENEMIES });
  const mia = await person('mia');
  const sam = await person('sam');
  await open(mia, made.id, 'data/enemies.json');
  await mia.click('button.tool', 'Access');
  await mia.fill('.panel input', 'New token', 'godot-laptop');
  await mia.click('.panel form:has(input[placeholder^="Which computer"]) button', 'Create');
  const shownToken: string = await mia.until(`document.querySelector('.panel .secret')?.textContent`, 'the new token to be shown');
  assert.match(shownToken, new RegExp(`^bd_${made.id}_`));
  assert.equal((await fetch(`${server.base}/raw/${made.id}/manifest`, { headers: { authorization: `Bearer ${shownToken}` } })).status, 200);
  assert.ok(await mia.sees('.panel', 'godot-laptop'));
  // Closing the panel takes the token off the page; opening it again does not bring it back.
  await mia.click('.panel button', 'Close panel');
  await mia.gone('.panel', '', 'the panel to close');
  assert.ok(!(await mia.js('document.body.innerHTML')).includes(shownToken));
  await mia.click('button.tool', 'Access');
  await mia.until(`document.querySelector('.panel')?.textContent.includes('godot-laptop')`, 'the token to be listed by its label');
  assert.ok(!(await mia.js('document.body.innerHTML')).includes(shownToken));

  // Someone who is not in the project cannot open it.
  await sam.goto(`/app#/p/${made.id}/data/enemies.json`);
  await sam.until(`!document.querySelector('.cm-content') && /not|No such|cannot/i.test(document.body.innerText)`, 'the project to be refused to a stranger');

  // Added as a viewer: they can read it, and nothing they do changes it.
  await mia.fill('.panel input', 'Add a person', 'sam');
  await mia.js(`(() => { const pick = document.querySelector('.panel select[aria-label="What they can do"]'); pick.value = 'viewer'; pick.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await mia.click('.panel form:has(input[placeholder="their user name"]) button', 'Add');
  await mia.until(`[...document.querySelectorAll('.panel .list .item')].some((e) => e.textContent.includes('sam'))`, 'sam in the list of people');
  await sam.goto('/app');
  await open(sam, made.id, 'data/enemies.json');
  await sam.until(`document.querySelector('.cm-content').textContent.includes('The Warlord')`, 'the file to show for the viewer');
  await sam.caretAfter('"health": 120');
  await sam.type('999');
  await sam.press('Backspace');
  assert.ok(!(await sam.sees('.tree-head button', 'New file')), 'a viewer is not offered a new file');
  assert.ok(!(await sam.sees('.tree button', 'Delete')), 'or a way to delete one');
  await new Promise((done) => setTimeout(done, 400));
  assert.equal(made.text('data/enemies.json'), ENEMIES);
  assert.ok((await sam.shown()).includes('"health": 120 }'));

  // Removed from the project: their open page closes it.
  assert.equal((await call('DELETE', `/api/projects/${made.id}/members/sam`, { cookie: cookies.mia })).status, 200);
  await sam.until(`!document.querySelector('.cm-content')`, 'the project to close for someone removed from it', 15_000);
  await clean();
});

test('browser: files are made, renamed and deleted from the tree, and the other person\'s screen follows', { skip }, async () => {
  const made = await project('Tree', { 'data/enemies.json': ENEMIES, 'notes.txt': 'hello\n' }, { dana: 'editor' });
  const mia = await person('mia');
  const dana = await person('dana');
  await Promise.all([open(mia, made.id, 'notes.txt'), open(dana, made.id, 'notes.txt')]);

  await mia.click('.tree button', 'New file in data/');
  await mia.until(`document.activeElement?.matches('.tree input')`, 'a field for the new file\'s name');
  await mia.type('items.csv');
  await mia.press('Enter');
  await mia.until(`document.querySelector('.crumb .leaf')?.textContent === 'items.csv'`, 'the new file to open');
  await dana.until(`[...document.querySelectorAll('.tree .row-main')].some((e) => e.title === 'data/items.csv')`, 'the new file to appear for dana');
  // A name that is taken, or not a path, is refused on the page.
  await mia.click('.tree-head button', 'New file');
  await mia.until(`document.activeElement?.matches('.tree input')`, 'a field for a new file');
  await mia.press('a', { control: true });
  await mia.type('notes.txt');
  await mia.press('Enter');
  await mia.until(`[...document.querySelectorAll('.tree .field-error')].some((e) => !e.hidden && e.textContent)`, 'a taken name to be refused');
  await mia.press('Escape');

  await mia.click('.tree button', 'Rename or move notes.txt');
  await mia.until(`document.activeElement?.matches('.tree input') && document.activeElement.value === 'notes.txt'`, 'the name to be editable');
  await mia.press('a', { control: true });
  await mia.type('docs/readme.txt');
  await mia.press('Enter');
  await eventually(() => assert.deepEqual([made.text('notes.txt'), made.text('docs/readme.txt')], [undefined, 'hello\n']));
  // Dana had the file open under its old name: it closes for her, and the tree shows where it went.
  await dana.until(`document.querySelector('.stage')?.innerText.includes('No file open') && [...document.querySelectorAll('.tree .row-main')].some((e) => e.title === 'docs/readme.txt')`, 'dana\'s screen to follow the rename');
  await dana.click('.tree a.row-main', 'readme.txt');
  await dana.until(`document.querySelector('.stage .cm-content')?.textContent.includes('hello')`, 'the renamed file to open for dana');

  // Deleting happens at once and can be undone from the note it leaves.
  await mia.click('.tree button', 'Delete data/enemies.json');
  await eventually(() => assert.equal(made.text('data/enemies.json'), undefined));
  await mia.click('.toasts button', 'Undo');
  await eventually(() => assert.equal(made.text('data/enemies.json'), ENEMIES));
  await dana.until(`[...document.querySelectorAll('.tree .row-main')].some((e) => e.title === 'data/enemies.json')`, 'the file to be back for dana');
  await mia.click('.tree button', 'Delete data/enemies.json');
  await eventually(() => assert.equal(made.text('data/enemies.json'), undefined));
  await dana.until(`![...document.querySelectorAll('.tree .row-main')].some((e) => e.title === 'data/enemies.json')`, 'the file to go from dana\'s tree');
  await clean();
});

test('browser: on a phone the files are a drawer, and a typo is fixed with the thumbs', { skip }, async () => {
  const made = await project('Phone', { 'dialogue/intro.bdtalk': TALK.replace('traveller', 'travellre'), 'data/items.csv': ITEMS });
  const mia = await person('mia', { phone: true });
  await mia.goto(`/app#/p/${made.id}`);
  await mia.until(`document.querySelector('.workspace')`, 'the project to open');
  // Nothing is wider than the screen.
  assert.ok(await mia.js(`document.documentElement.scrollWidth <= innerWidth`), 'the page fits the phone\'s width');
  assert.ok(await mia.js(`document.querySelector('.tree').inert`));
  await mia.click('button', 'Show or hide files');
  await mia.until(`document.querySelector('.workspace').classList.contains('files-open')`, 'the drawer to open');
  await new Promise((done) => setTimeout(done, 400)); // it slides in
  await mia.click('.tree a.row-main', 'intro.bdtalk');
  await mia.until(`document.querySelector('.stage .cm-content')?.textContent.includes('travellre')`, 'the file to open');
  await mia.until(`!document.querySelector('.workspace').classList.contains('files-open')`, 'the drawer to close once a file is chosen');
  assert.ok(await mia.js(`document.querySelector('.tree').inert`));
  await mia.click('button.tool', 'History');
  await mia.until(`document.querySelector('.main').inert && document.activeElement.matches('.panel-head button')`, 'focus inside the mobile history panel');
  await mia.press('Escape');
  await mia.until(`!document.querySelector('.main').inert && document.activeElement.title === 'History'`, 'return to History');
  await mia.caretAfter('travellre');
  await mia.press('Backspace');
  await mia.press('Backspace');
  await mia.type('er');
  await eventually(() => assert.match(made.text('dialogue/intro.bdtalk') ?? '', /Welcome, traveller\./));
  assert.ok(await mia.js(`document.documentElement.scrollWidth <= innerWidth`));
  // A table fits too, scrolling inside itself.
  await mia.goto(`/app#/p/${made.id}/data/items.csv`);
  await mia.until(`document.querySelector('.stage .grid')`, 'the table');
  assert.ok(await mia.js(`document.documentElement.scrollWidth <= innerWidth`), 'the table does not widen the page');
  await clean();
});

test('browser: the three requests a tool can make are answered on a page that says what is asked', { skip }, async () => {
  const made = await project('Linked', { 'data/enemies.json': ENEMIES });
  const mia = await person('mia');
  const pretty = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;

  // beeduck login: a read token for a project that exists.
  const login = (await call('POST', '/api/link-start', { body: { project: made.id } })).data;
  await mia.goto(`/app#/link/${login.code}`);
  await mia.until(`document.querySelector('.link-code')?.textContent === ${JSON.stringify(pretty(login.code))}`, 'the code to show');
  assert.ok(await mia.sees('h1', 'Give a command-line tool a read token?'));
  assert.ok(await mia.sees('.lede b', 'Linked'));
  await mia.click('button', 'Approve');
  await mia.until(`document.querySelector('h1')?.textContent === 'Approved'`, 'the approval to show');
  assert.match((await call('POST', '/api/link-claim', { body: login })).data.token, new RegExp(`^bd_${made.id}_`));

  // The addon's Connect: choose a project, or name a new one.
  const connect = (await call('POST', '/api/connect-start', { body: {} })).data;
  await mia.goto(`/app#/link/${connect.code}`);
  await mia.until(`document.querySelector('h1')?.textContent === 'Connect your game to a project?'`, 'the connect page');
  assert.equal(await mia.js(`document.querySelector('.link-code').textContent`), pretty(connect.code));
  assert.ok(await mia.js(`[...document.querySelectorAll('#link-project option')].some((o) => o.textContent === 'Linked')`));
  assert.ok(!(await mia.sees('#link-new-name')), 'the name field shows only for a new project');
  await mia.js(`(() => { const pick = document.querySelector('#link-project'); pick.value = ''; pick.dispatchEvent(new Event('change')); })()`);
  await mia.click('button.primary', 'Connect');
  await mia.until(`[...document.querySelectorAll('.field-error')].some((e) => !e.hidden && e.textContent === 'Give the new project a name.')`, 'a new project with no name to be refused');
  await mia.fill('#link-new-name', '', 'From the editor');
  await mia.click('button.primary', 'Connect');
  await mia.until(`document.querySelector('h1')?.textContent === 'Connected'`, 'the connection to show');
  assert.equal((await call('POST', '/api/connect-claim', { body: connect })).data.project.name, 'From the editor');

  // beeduck init --create: refuse it, and nothing is made.
  const create = (await call('POST', '/api/create-start', { body: { name: 'From a folder', files: 12, bytes: 48_300 } })).data;
  await mia.goto(`/app#/link/${create.code}`);
  await mia.until(`document.querySelector('h1')?.textContent === 'Make a project from a folder?'`, 'the create page');
  assert.ok(await mia.sees('.lede', '12 files (47 KB)'));
  await mia.click('button', 'Refuse');
  await mia.until(`document.querySelector('h1')?.textContent === 'Refused'`, 'the refusal to show');
  assert.equal((await call('POST', '/api/create-claim', { body: create })).status, 403);

  // A code nobody is waiting on, and a link cut short.
  await mia.goto('/app#/link/ZZZZZZZZ');
  await mia.until(`document.querySelector('h1')?.textContent === 'Nothing to approve'`, 'an unknown code to be said so');
  await mia.goto(`/app#/p/${made.id}/data/%E0%A4%A`);
  await mia.until(`document.querySelector('h1')?.textContent === 'This link is broken'`, 'a broken link to be said so');
  await clean();
});

test('browser: signed out there is a sign-in page; a link to approve waits for sign-in; signing out clears every tab', { skip }, async () => {
  const made = await project('Private', { 'data/enemies.json': ENEMIES });
  const nobody = await person(null);
  await nobody.goto('/app');
  await nobody.until(`document.querySelector('.signin-card')`, 'the sign-in card');
  assert.ok(!(await nobody.js('document.body.innerText')).includes('Private'));
  // A project's address shows nothing of the project.
  await nobody.goto(`/app#/p/${made.id}/data/enemies.json`);
  await nobody.until(`document.querySelector('.signin-card')`, 'the sign-in card in place of the project');
  assert.ok(!(await nobody.js('document.body.innerText')).includes('Warlord'));

  // Two tabs of one person: signing out in one closes the project in the other.
  const mia = await person('mia');
  await open(mia, made.id, 'data/enemies.json');
  const second: Page = await mia.tab();
  opened.push(second);
  await open(second, made.id, 'data/enemies.json');
  await mia.click('button.account');
  await mia.click('.menu button, .menu a', 'Sign out');
  await mia.until(`document.querySelector('.signin-card')`, 'the sign-in card after signing out');
  await second.until(`document.querySelector('.signin-card') && !document.querySelector('.cm-content')`, 'the other tab to clear too');
  await clean();
});

test('browser: light and dark, and the choice is kept', { skip }, async () => {
  const made = await project('Themes', { 'data/enemies.json': ENEMIES });
  const mia = await person('mia');
  await open(mia, made.id, 'data/enemies.json');
  const background = (): Promise<string> => mia.js(`getComputedStyle(document.body).backgroundColor`);
  await mia.click('button.account');
  await mia.click('.menu button', 'Dark');
  const dark = await background();
  await mia.click('.menu button', 'Light');
  await mia.until(`getComputedStyle(document.body).backgroundColor !== ${JSON.stringify(dark)}`, 'the page to turn light');
  const light = await background();
  const bright = (color: string): number => color.match(/\d+/g)!.slice(0, 3).reduce((sum, part) => sum + Number(part), 0);
  assert.ok(bright(light) > bright(dark) + 200, `light (${light}) is lighter than dark (${dark})`);
  // The editor's own colours follow, and text stays readable against the page.
  const ink = await mia.js(`getComputedStyle(document.querySelector('.cm-content')).color`);
  assert.ok(bright(light) - bright(ink) > 250, `text (${ink}) stands out on light (${light})`);
  await mia.reload();
  await mia.until(`document.querySelector('.cm-content')`, 'the file after a reload');
  assert.equal(await background(), light, 'the choice is kept');
  await clean();
});

test('browser: homepage demo edits and switches files locally and shares its theme with docs', { skip }, async () => {
  const visitor = await person(null);
  await visitor.goto('/');
  await visitor.click('#mode');
  const theme = await visitor.js('document.documentElement.dataset.theme');
  if (process.env.BEEDUCK_SHOT_HOME) for (const id of ['boards', 'translations']) { await visitor.js(`document.getElementById('${id}').scrollIntoView({ block: 'center' })`); await visitor.until(`document.querySelector('#${id} video').currentTime > 2.5`, 'the clip playing'); writeFileSync(`${process.env.BEEDUCK_SHOT_HOME}-${id}.png`, Buffer.from((await visitor.send('Page.captureScreenshot')).data, 'base64')); }
  await visitor.click('#try');
  await visitor.until("document.querySelector('.talk-play-text') && document.activeElement.matches('.cm-content')", 'the editable first line');
  // The sample's two dialogue files import each other, and nothing in them is marked as wrong.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(await visitor.js(`document.querySelectorAll('#demo .cm-lintRange-error, #demo .cm-lint-marker-error').length`), 0);
  await visitor.type('A new crossing');
  await visitor.until("document.querySelector('.talk-play-text')?.textContent.includes('A new crossing')", 'the live preview to update');
  await visitor.click('#fares');
  await visitor.until("document.querySelector('.grid input')", 'the fares table');
  await visitor.click('#return');
  await visitor.until("document.querySelector('.talk-play-text')?.textContent.includes('A new crossing')", 'the local edit to survive switching files');
  await visitor.until("document.querySelector('.saved')?.textContent.includes('version 2')", 'a local revision');
  await visitor.click('button', 'History');
  await visitor.click('.panel .session-saves', '2 saves');
  await visitor.js(`[...document.querySelectorAll('.panel .session .list .item')].at(-1).click()`);
  await visitor.click('button', 'Restore this version');
  await visitor.until("document.querySelector('.talk-play-text')?.textContent.includes('last ferry')", 'the original greeting to return');
  assert.equal(await visitor.js("performance.getEntriesByType('resource').some(r=>new URL(r.name).pathname.startsWith('/api/'))"), false);
  await visitor.goto('/docs/godot');
  assert.equal(await visitor.js('document.documentElement.dataset.theme'), theme);
  await clean();
});

test('browser: the site\'s pages load clean, their links lead somewhere, and code samples are coloured', { skip }, async () => {
  const visitor = await person(null);
  const pages = ['/', '/privacy', '/terms', ...readdirSync(join(root, 'web/site/docs')).filter((name) => name.endsWith('.html')).map((name) => `/docs/${name.replace('.html', '')}`)];
  const links = new Set<string>();
  for (const path of pages) {
    await visitor.goto(path);
    assert.ok(await visitor.js(`document.querySelector('h1')?.textContent.length > 0`), `${path} has a heading`);
    assert.ok(await visitor.js(`document.documentElement.scrollWidth <= innerWidth`), `${path} fits the window`);
    for (const href of await visitor.js(`[...document.querySelectorAll('a[href^="/"]')].map((a) => a.getAttribute('href').split('#')[0])`) as string[]) links.add(href);
    if (await visitor.js(`document.querySelectorAll('pre code[class^="lang-"]').length`)) {
      assert.ok(await visitor.js(`[...document.querySelectorAll('pre code[class^="lang-"]')].every((code) => code.querySelector('[class^="hl-"]'))`), `${path}: every sample that names its language is coloured`);
    }
  }
  for (const href of links) assert.equal((await fetch(server.base + href)).status, 200, `the link ${href} leads somewhere`);
  // On a phone the landing page still fits.
  const phone = await person(null, { phone: true });
  await phone.goto('/');
  assert.ok(await phone.js(`document.documentElement.scrollWidth <= innerWidth`), 'the landing page fits a phone');
  await clean();
});

test('browser: a person changes their user name; a taken one is refused with one that is free; teammates see the new name', { skip }, async () => {
  const made = await project('Names', { 'data/enemies.json': ENEMIES }, { dana: 'editor' });
  const robin = await person('robin');
  const robinCookie = await helpers.signIn(server.base, 'robin');
  assert.equal((await call('POST', `/api/projects/${made.id}/members`, { cookie: cookies.mia, body: { login: 'robin' } })).status, 200);
  const dana = await person('dana');
  await Promise.all([open(robin, made.id, 'data/enemies.json'), open(dana, made.id, 'data/enemies.json')]);
  await robin.caretAfter('"health": 120');
  await eventually(async () => assert.deepEqual(await dana.carets(), ['robin']));
  // A second tab of robin's, left open in the project.
  const other: Page = await robin.tab();
  opened.push(other);
  await open(other, made.id, 'data/enemies.json');
  // And their phone: another browser altogether, which hears of the change only from the server.
  const phone = await person('robin', { phone: true });
  await open(phone, made.id, 'data/enemies.json');

  await robin.click('button.account');
  await robin.click('.menu a', 'User name');
  await robin.until(`document.querySelector('h1')?.textContent === 'User name' && document.querySelector('.account-page input')?.value === 'robin'`, 'the page with the name they have');
  // Someone else's name: refused on the page, with one that is free.
  await robin.fill('.account-page input', '', 'dana');
  await robin.click('.account-page button', 'Save');
  await robin.until(`[...document.querySelectorAll('.account-page .field-error')].some((e) => !e.hidden && e.textContent === 'Someone else has that name. "dana-2" is free.')`, 'the taken name to be refused');
  // Capitals are lowered as it is saved.
  await robin.fill('.account-page input', '', 'Wren');
  await robin.click('.account-page button', 'Save');
  await robin.until(`document.querySelector('button.account .label')?.textContent === 'wren' && document.querySelector('.account-page input')?.value === 'wren'`, 'the new name to show');
  assert.equal((await call('GET', '/api/me', { cookie: robinCookie })).data.user.login, 'wren');

  // The other tab starts again under the new name, and dana sees the caret under it.
  await other.until(`document.querySelector('button.account .label')?.textContent === 'wren' && document.querySelector('.stage .cm-content')`, 'the other tab to follow');
  await phone.until(`document.querySelector('button.account .avatar')?.textContent === 'W' && document.querySelector('.stage .cm-content')`, 'the phone to follow');
  await other.caretAfter('"speed": 1.5');
  await eventually(async () => assert.deepEqual(await dana.carets(), ['wren']));
  await other.type('5');
  await eventually(() => assert.match(made.text('data/enemies.json') ?? '', /"speed": 1\.55/));
  await dana.until(`document.querySelector('.peers .avatar[title="wren is here"]') && !document.querySelector('.peers .avatar[title="robin is here"]')`, 'dana to see wren, not robin, as here');
  await clean();
});

test('browser: a dialogue starter opens a playable conversation and file search finds it', { skip }, async () => {
  const made = await project('Starter', {});
  const mia = await person('mia');
  await mia.goto(`/app#/p/${made.id}`);
  await mia.click('.starter-list button', 'Dialogue');
  await mia.until(mia.find('.cm-content', 'The last ferry'), 'the starter dialogue to open');
  await mia.click('.filebar button', 'Preview');
  assert.ok(await mia.js(`(() => {
    const state = document.querySelector('.file-state');
    const pill = state.querySelector('.pill');
    const saved = state.querySelector('.saved');
    const stage = document.querySelector('.stage');
    const original = saved.textContent;
    const before = stage.getBoundingClientRect().top;
    pill.hidden = false;
    pill.textContent = 'Game: passed';
    saved.textContent = 'Saved · version 12345';
    const after = stage.getBoundingClientRect().top;
    pill.hidden = true;
    saved.textContent = original;
    return before === after;
  })()`), 'the file stays put when save and game states change');
  await mia.click('.talk-play-choices button', 'Where is the pier?');
  await mia.until(mia.find('.talk-play-text', 'Follow the lanterns'), 'the starter branch to play');
  await mia.fill('.file-filter', 'Find a file', 'missing');
  await mia.until(mia.find('.tree-note', 'No matching files'), 'an empty search result');
  await mia.press('Escape');
  await mia.until(mia.find('.row-main', 'intro.bdtalk'), 'Escape to clear the filter');
  await clean();
});

test('browser: a GDScript file is coloured, and a line that does not parse is marked', { skip }, async () => {
  const SCRIPT = '@tool\nclass_name Abilities extends RefCounted\n\nsignal hit(amount: int)\nconst MAX := 9\n@export var power: float = 1.5\n\n\nfunc damage(level: int, bonus := 0) -> int:\n\t# Twice the level, and whatever the sword adds.\n\tif level > MAX and not is_instance_valid(self):\n\t\treturn 0\n\tvar move := &"slash"\n\tprint("hit %s" % move, $Sprite.position.x)\n\treturn level * 2 + bonus\n';
  const made = await project('Scripted', { 'scripts/abilities.gd': SCRIPT });
  const mia = await person('mia');
  await mia.goto(`/app#/p/${made.id}/scripts/abilities.gd`);
  const text = (selector: string): Promise<string[]> => mia.js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent)`);
  await mia.until(`document.querySelector('.cm-content .ts-keyword')`, 'the script to be coloured');
  const has = async (selector: string, words: string[]): Promise<void> => { const found = await text(`.cm-content ${selector}`); for (const word of words) assert.ok(found.includes(word), `${word} as ${selector}, among ${found.join(' ')}`); };
  await has('.ts-keyword', ['func', 'var', 'return', 'if', 'and', 'extends', 'signal']);
  await has('.ts-function', ['damage', 'print', 'hit']);
  await has('.ts-type', ['Abilities', 'RefCounted', 'int', 'float']);
  await has('.ts-parameter', ['level', 'bonus']);
  await has('.ts-comment', ['# Twice the level, and whatever the sword adds.']);
  await has('.ts-number', ['9', '1.5', '2']);
  assert.equal(await mia.js(`document.querySelectorAll('.cm-lintRange-error').length`), 0);
  if (process.env.BEEDUCK_SHOT_GD) writeFileSync(process.env.BEEDUCK_SHOT_GD, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  made.link.write('scripts/abilities.gd', SCRIPT.replace('return 0', 'return (0'));
  await mia.until(`document.querySelector('.cm-lintRange-error, .cm-lint-marker-error')`, 'the unclosed bracket to be marked');
  await mia.close();
});

const GDD: Record<string, string> = {
  'docs/GDD.md': '---\nitem: maul\ntier: 2\ntags: [design, core]\n---\n# Lantern Coast\n\nA game about **ferries**, *fog* and ~~sharks~~ `tide.gd`. See [[Combat]] and [[Combat#Damage|how damage works]], the [item table](../data/items.csv#maul), [the site](https://example.com) and [[Nowhere]]. #design\n\n## The maul\n\nThe {{items[item].name}} does {{items[item].damage}} damage, or {{items[item].damage * tier}} at tier {{tier}}. Missing: {{items.axe.damage}}\n\n- [ ] tune the maul\n- [x] write this page\n- a plain point\n\n> [!warning] Not final\n> Numbers will move.\n\n| Enemy | Health |\n| --- | --- |\n| Slime | 30 |\n| Bat | {{tier * 6}} |\n\n```query\nfrom data/items.csv\nwhere damage > 5\nsort damage desc\nshow name, damage\ncount\n```\n\n![[item-card | item=sword]]\n\n---\n\nThe end.\n',
  'docs/Combat.md': '# Combat\n\n## Damage\n\nHits take health.\n',
  'docs/item-card.md': '---\nitem: maul\n---\n**{{items[item].name}}**: {{items[item].damage}} damage\n',
  'data/items.csv': 'id,name,damage,two_handed\nsword,Sword,7,false\nmaul,Maul,12.5,true\ndagger,Dagger,3,false\n',
  'dialogue/names.bdtalk': 'data items = "data/items.csv"\n',
};

test('browser: a document is drawn without its markup, shows live values, and its links lead somewhere', { skip }, async () => {
  const made = await project('Design', GDD);
  const mia = await person('mia');
  await mia.goto(`/app#/p/${made.id}/docs/GDD.md`);
  const text = (selector: string): Promise<string[]> => mia.js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent)`);
  await mia.until(`document.querySelector('.cm-editor.md-visual .md-h1')`, 'the document to be drawn');
  // Markup is drawn as what it means: the heading has no #, the bold no stars, and the properties are a small table.
  await eventually(async () => assert.deepEqual(await text('.md-h1'), ['Lantern Coast']));
  assert.deepEqual(await text('.md-strong'), ['ferries']);
  assert.deepEqual(await text('.md-prop-name'), ['item', 'tier', 'tags']);
  // Values come from the table the project's dialogue named, and from the document's own properties.
  await eventually(async () => assert.deepEqual(await text('.cm-line .md-value'), ['Maul', '12.5', '25.0', '2', '{{items.axe.damage}}']));
  assert.deepEqual(await text('.md-block .md-table td'), ['Slime', '30', 'Bat', '12', 'Maul', '12.5', 'Sword', '7']);
  assert.deepEqual(await text('.md-query .md-footer'), ['2 rows']);
  // The embedded card is the same document with another item handed to it.
  assert.deepEqual(await text('.md-embed .md-page'), ['Sword: 7 damage']);
  assert.deepEqual(await text('.cm-content .md-link'), ['Combat', 'how damage works', 'item table', 'the site', 'Nowhere']);
  assert.deepEqual(await text('.cm-content .md-broken'), ['Nowhere']);
  if (process.env.BEEDUCK_SHOT_MD_AT) { await mia.js(`document.querySelector('.cm-scroller').scrollTop = ${Number(process.env.BEEDUCK_SHOT_MD_AT)}`); await new Promise((done) => setTimeout(done, 300)); }
  if (process.env.BEEDUCK_SHOT_MD) writeFileSync(process.env.BEEDUCK_SHOT_MD, Buffer.from((await mia.send('Page.captureScreenshot', { captureBeyondViewport: true })).data, 'base64'));

  // The table changes, and the document says the new number without being touched.
  made.link.write('data/items.csv', GDD['data/items.csv'].replace('12.5', '20'));
  await eventually(async () => assert.deepEqual((await text('.cm-line .md-value')).slice(0, 3), ['Maul', '20', '40']));

  // A checkbox is ticked in place, and the text says so.
  await mia.click('.md-check');
  await eventually(async () => assert.match(await made.text('docs/GDD.md') ?? '', /- \[x\] tune the maul/));

  // As written: the same text with nothing hidden. The choice is the reader's own and is kept.
  await mia.click('.seg button', 'Text');
  await mia.until(`document.querySelector('.cm-editor.md-source') && !document.querySelector('.md-h1') && document.querySelector('.cm-content').textContent.includes('# Lantern Coast')`, 'the document as written');
  // Written out, the link that leads nowhere is marked where it stands.
  await eventually(async () => assert.deepEqual(await text('.cm-lintRange-error'), ['[[Nowhere]]']));
  await mia.click('.seg button', 'Visual');
  await mia.until(`document.querySelector('.cm-editor.md-visual .md-h1')`, 'the document drawn again');

  // A link goes to the file, and to the place in it.
  await mia.click('.cm-content .md-link', 'how damage works');
  await mia.until(`location.hash.endsWith('/docs/Combat.md') && document.querySelector('.crumb .leaf')?.textContent === 'Combat.md'`, 'the linked document to open');
  await mia.goto(`/app#/p/${made.id}/docs/GDD.md`);
  await mia.until(`document.querySelector('.md-query .md-row')`, 'the document again');
  await mia.click('.md-query .md-row td', 'Sword');
  await mia.until(`location.hash.endsWith('/data/items.csv')`, 'the row\'s table to open');
  await mia.close();
});

test('browser: links are completed as they are typed, kept through a rename, and listed with the outline and a search', { skip }, async () => {
  const made = await project('Linked', { ...GDD, 'docs/notes.md': '# Notes\n\nStart: \n', 'dialogue/intro.bdtalk': '~ start\n[k3f9x2] Old Marlow: Welcome, traveller.\n' });
  const mia = await person('mia');
  await mia.goto(`/app#/p/${made.id}/docs/notes.md`);
  const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
  const text = (selector: string): Promise<string[]> => mia.js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent)`);
  await mia.until(`document.querySelector('.cm-editor.md-visual .md-h1')`, 'the notes');
  await mia.js(`(() => { const view = document.querySelector('.cm-content'); view.focus(); const line = [...view.querySelectorAll('.cm-line')].find((l) => l.textContent.startsWith('Start:')); getSelection().collapse(line.firstChild, line.textContent.length); })()`);

  // [[ offers the project's files by name; # then offers the places in the one chosen: here a line of dialogue, by its words.
  await mia.type('[[comb');
  await mia.until(`document.querySelector('.cm-tooltip-autocomplete li')?.textContent.includes('Combat')`, 'the file to be offered');
  await pause(250); // a completion is not taken in the instant it appears
  await mia.press('Enter');
  await eventually(async () => assert.match(await made.text('docs/notes.md') ?? '', /Start: \[\[Combat\]\]/));
  await mia.type(' [[intro#welc');
  await mia.until(`document.querySelector('.cm-tooltip-autocomplete li')?.textContent.includes('Old Marlow: Welcome')`, 'the line of dialogue to be offered');
  await pause(250);
  await mia.press('Enter');
  await eventually(async () => assert.match(await made.text('docs/notes.md') ?? '', /\[\[Combat\]\] \[\[intro#k3f9x2\]\]/));
  await mia.type(' {{it');
  await mia.until(`[...document.querySelectorAll('.cm-tooltip-autocomplete li')].some((li) => li.textContent.startsWith('items'))`, 'the data name to be offered');
  await mia.press('Escape');

  // The Links panel: the open file's headings, and every place that links to it.
  await mia.goto(`/app#/p/${made.id}/docs/Combat.md`);
  await mia.until(`document.querySelector('.crumb .leaf')?.textContent === 'Combat.md'`, 'the linked document');
  await mia.click('.topbar .tool', 'Links');
  await mia.until(`document.querySelector('.outline-item')`, 'the outline');
  assert.deepEqual(await text('.outline-item'), ['Combat', 'Damage']);
  assert.deepEqual((await text('.panel .found-line .found-number')).sort(), ['GDD', 'GDD', 'notes']);

  // Renamed and moved, the file keeps its links: each document that named it now names it as it is.
  await mia.click('.tree button', 'Rename or move docs/Combat.md');
  await mia.until(`document.activeElement?.matches('.tree input')`, 'the name to be editable');
  await mia.press('a', { control: true });
  await mia.type('systems/Fighting.md');
  await mia.press('Enter');
  await eventually(async () => {
    assert.match(await made.text('docs/notes.md') ?? '', /Start: \[\[Fighting\]\] \[\[intro#k3f9x2\]\]/);
    assert.match(await made.text('docs/GDD.md') ?? '', /See \[\[Fighting\]\] and \[\[Fighting#Damage\|how damage works\]\]/);
  });

  // Search: words anywhere in the project, or a tag; a result opens the file at that line.
  await mia.click('.topbar .tool', 'Search');
  await mia.until(`document.activeElement?.matches('.panel input[type=search]')`, 'the search box');
  await mia.type('traveller');
  await mia.until(`document.querySelector('.panel .found-line mark')?.textContent === 'traveller'`, 'the line to be found');
  assert.deepEqual(await text('.panel .found-file'), ['dialogue/intro.bdtalk']);
  await mia.click('.panel .found-line');
  await mia.until(`location.hash.endsWith('/dialogue/intro.bdtalk')`, 'the file with the words to open');
  await mia.close();
});

test('browser: on a phone a document fits the screen, drawn or as written', { skip }, async () => {
  const made = await project('Pocket design', GDD);
  const mia = await person('mia', { phone: true });
  await mia.goto(`/app#/p/${made.id}/docs/GDD.md`);
  await mia.until(`document.querySelector('.cm-editor.md-visual .md-h1') && document.querySelector('.md-query')`, 'the document to be drawn');
  assert.ok(await mia.js(`document.documentElement.scrollWidth <= innerWidth`), 'the page fits the phone\'s width');
  assert.ok(await mia.js(`[...document.querySelectorAll('.md-block')].every((block) => block.getBoundingClientRect().right <= innerWidth + 1)`), 'tables and embeds stay inside the screen');
  if (process.env.BEEDUCK_SHOT_PHONE) writeFileSync(process.env.BEEDUCK_SHOT_PHONE, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  await mia.close();
});

test('browser: a table in a document is edited a cell at a time, and Ctrl+B makes bold', { skip }, async () => {
  const made = await project('Tables', { 'notes.md': 'Enemies of the coast\n\n| Enemy | Health |\n| --- | --- |\n| Slime | 30 |\n| Bat | 12 |\n\nLast line\n' });
  const mia = await person('mia');
  await mia.goto(`/app#/p/${made.id}/notes.md`);
  const text = (selector: string): Promise<string[]> => mia.js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent)`);
  const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
  await mia.until(`document.querySelector('.md-block .md-table td')`, 'the table to be drawn');
  // A cell is typed in where it stands; Tab goes on to the next, and the text behind is what changes.
  await mia.click('.md-block .md-table td', '30');
  await mia.until(`document.activeElement?.matches('.md-cell-input') && document.activeElement.value === '30'`, 'the cell to open');
  await mia.type('45');
  await mia.press('Tab');
  await mia.until(`document.activeElement?.matches('.md-cell-input') && document.activeElement.value === 'Bat'`, 'the next cell to open');
  await mia.type('Sea | bat');
  await mia.press('Enter');
  await eventually(async () => assert.equal(await made.text('notes.md'), 'Enemies of the coast\n\n| Enemy | Health |\n| --- | --- |\n| Slime | 45 |\n| Sea \\| bat | 12 |\n\nLast line\n'));
  await mia.press('Escape');
  await pause(100);
  await mia.click('.md-table-add', '+ Row');
  await mia.until(`document.activeElement?.matches('.md-cell-input') && document.querySelectorAll('.md-block .md-table tbody tr').length === 3`, 'the new row to open');
  await mia.type('Crab');
  await mia.press('Tab');
  await mia.until(`document.activeElement?.matches('.md-cell-input') && document.activeElement.value === ''`, 'its second cell');
  await mia.type('8');
  await mia.press('Enter');
  await eventually(async () => assert.match(await made.text('notes.md') ?? '', /\| Sea \\\| bat \| 12 \|\n\| Crab \| 8 \|\n\nLast line/));
  assert.deepEqual(await text('.md-block .md-table td'), ['Slime', '45', 'Sea | bat', '12', 'Crab', '8']);

  // Ctrl+B around a selection, and again to take it off.
  await mia.js(`(() => { const view = document.querySelector('.cm-content'); view.focus(); const line = [...view.querySelectorAll('.cm-line')].find((l) => l.textContent === 'Last line'); const r = document.createRange(); r.setStart(line.firstChild, 0); r.setEnd(line.firstChild, 4); const s = getSelection(); s.removeAllRanges(); s.addRange(r); })()`);
  await pause(150);
  await mia.press('b', { control: true });
  await eventually(async () => assert.match(await made.text('notes.md') ?? '', /\n\*\*Last\*\* line\n$/));
  await mia.press('b', { control: true });
  await eventually(async () => assert.match(await made.text('notes.md') ?? '', /\nLast line\n$/));
  await mia.close();
});

test('browser: a viewer reads a document as it is drawn, and cannot tick its boxes or change its tables', { skip }, async () => {
  const made = await project('Read only design', GDD, { sam: 'viewer' });
  const sam = await person('sam');
  if (process.env.BEEDUCK_SHOT_LIGHT) await sam.goto('/app'), await sam.js(`localStorage.setItem('beeduck.theme', JSON.stringify({ family: 'arcade', mode: 'light' }))`);
  await sam.goto(`/app?fresh=1#/p/${made.id}/docs/GDD.md`);
  await sam.until(`document.querySelector('.cm-editor.md-visual .md-h1') && document.querySelector('.md-query')`, 'the document to be drawn');
  const before = await made.text('docs/GDD.md');
  await sam.click('.md-check');
  await sam.click('.md-block .md-table td', '30');
  assert.ok(!(await sam.js(`!!document.querySelector('.md-cell-input')`)), 'a cell does not open for a viewer');
  assert.ok(!(await sam.js(`!!document.querySelector('.md-table-add')`)), 'a viewer is not offered a new row');
  await new Promise((done) => setTimeout(done, 400));
  assert.equal(await made.text('docs/GDD.md'), before);
  // Links still lead somewhere.
  await sam.click('.md-link', 'Combat');
  await sam.until(`location.hash.endsWith('/docs/Combat.md')`, 'the link to be followed');
  // One press goes back to where the link was, and then there is nothing more to go back to.
  await sam.click('.filebar .return', '← GDD.md');
  await sam.until(`location.hash.endsWith('/docs/GDD.md') && document.querySelector('.md-h1')?.textContent.includes('Lantern Coast')`, 'the document the link was in');
  await sam.until(`document.querySelector('.filebar .return').hidden`, 'the back button to go away');
  if (process.env.BEEDUCK_SHOT_LIGHT) { await sam.goto(`/app?fresh=1#/p/${made.id}/docs/GDD.md`); await sam.until(`document.querySelector('.md-query')`, 'the document again'); writeFileSync(process.env.BEEDUCK_SHOT_LIGHT, Buffer.from((await sam.send('Page.captureScreenshot')).data, 'base64')); }
  await sam.close();
});

test('browser: the homepage demo holds a design document that reads the sample\'s own data', { skip }, async () => {
  const visitor = await person(null);
  await visitor.goto('/');
  // The sample's dialogue has something said about it, and lines with a status: the margin shows both, and the tree does not list where they are kept.
  await visitor.js(`document.getElementById('demo').scrollIntoView()`);
  await visitor.until(`document.querySelector('#demo .note-stripe.status-green') && document.querySelector('#demo .note-stripe.status-red + .note-bubble')?.textContent === '1'`, 'stripes and a comment in the sample');
  assert.equal(await visitor.js(`[...document.querySelectorAll('#demo .tree .row-main')].some((e) => e.title.endsWith('.comments'))`), false);
  await visitor.click('#demo .topbar .tool', 'Comments');
  await visitor.until(`document.querySelector('#demo .thread .thread-on')?.textContent === 'Keeper: It shines for ships that never came home.'`, 'the sample thread');
  await visitor.click('#demo .panel .icon-button', 'Close panel');
  // The documents section's own button opens it.
  await visitor.click('#try-doc');
  await visitor.until(`document.querySelector('#demo .cm-editor.md-visual .md-h1') && document.querySelector('#demo .md-query')`, 'the document to be drawn');
  const text = (selector: string): Promise<string[]> => visitor.js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent)`);
  assert.deepEqual((await text('#demo .md-line .md-value, #demo .cm-line .md-value')).slice(0, 5), ['ferry', 'Moon Bay', '5', '8', '3']);
  assert.deepEqual(await text('#demo .md-query tbody td'), ['Reed Island', '3', '5', 'Moon Bay', '5', '3']);
  assert.equal(await visitor.js(`document.querySelectorAll('#demo .md-broken, #demo .md-value-error, #demo .cm-lintRange').length`), 0, 'nothing in it is broken');
  // A link leads to the scene it names.
  await visitor.click('#demo .md-link', 'the fares table');
  await visitor.until("document.querySelector('#demo .grid input')", 'the fares table');
  await visitor.click('#demo .filebar .return', '← design.md');
  await visitor.until(`document.querySelector('#demo .md-query')`, 'the document, by the back button');
  // Every kind of file the editor has is in the sample: a board with its cards, and a view of the fares table.
  await visitor.click('#demo .tree a.row-main', 'tasks.board');
  await visitor.until(`document.querySelectorAll('#demo .board-lane').length === 3 && document.querySelectorAll('#demo .board-card').length === 4`, 'the sample board');
  if (process.env.BEEDUCK_SHOT_DEMO_BOARD) { await visitor.js(`document.querySelector('#demo').scrollIntoView()`); writeFileSync(process.env.BEEDUCK_SHOT_DEMO_BOARD, Buffer.from((await visitor.send('Page.captureScreenshot')).data, 'base64')); }
  await visitor.click('#demo .tree a.row-main', 'crossings.view');
  await visitor.until(`[...document.querySelectorAll('#demo .view-table tbody td')].map((cell) => cell.textContent).join() === 'Reed Island,3,,Moon Bay,5,'`, 'the sample view');
  await visitor.click('#demo .tree a.row-main', 'design.md');
  await visitor.until(`document.querySelector('#demo .md-query')`, 'the document again');
  if (process.env.BEEDUCK_SHOT_DEMO) { await visitor.click('#demo .md-link', 'the fares table'); await visitor.until("document.querySelector('#demo .grid input')", 'the table again'); await visitor.js(`document.querySelector('#demo').scrollIntoView()`); await new Promise((done) => setTimeout(done, 400)); writeFileSync(process.env.BEEDUCK_SHOT_DEMO, Buffer.from((await visitor.send('Page.captureScreenshot')).data, 'base64')); }
  await clean();
});

test('browser: a new file can be given its kind by choosing it, without knowing the ending', { skip }, async () => {
  const made = await project('Kinds', { 'notes.txt': 'hello\n' });
  const mia = await person('mia');
  await mia.goto(`/app#/p/${made.id}/notes.txt`);
  await mia.click('.tree-head button', 'New file');
  await mia.until(`document.activeElement?.matches('.tree input') && document.querySelectorAll('.kind-pick .chip').length === 9`, 'the name and the kinds');
  await mia.type('docs/plan');
  await mia.click('.kind-pick .chip', 'Document');
  await mia.until(`document.activeElement?.matches('.tree input') && document.activeElement.value === 'docs/plan.md' && document.querySelector('.kind-pick .chip[aria-pressed="true"]')?.textContent === 'Document'`, 'the ending to be written, and the name still being typed');
  // Changing one's mind swaps the ending; typing an ending by hand shows which kind that is.
  await mia.click('.kind-pick .chip', 'Table');
  await mia.until(`document.activeElement.value === 'docs/plan.csv'`, 'the other ending');
  await mia.click('.kind-pick .chip', 'Document');
  await mia.press('Enter');
  await eventually(async () => assert.equal(await made.text('docs/plan.md'), '# Title\n\n'));
  await mia.until(`document.querySelector('.cm-editor.md-visual .md-h1')?.textContent.includes('Title')`, 'the new document, open');
  // A name typed whole is made as it is, with nothing in it.
  await mia.click('.tree-head button', 'New file');
  await mia.until(`document.activeElement?.matches('.tree input')`, 'the name again');
  await mia.press('a', { control: true });
  await mia.type('data/raw.json');
  await mia.until(`document.querySelector('.kind-pick .chip[aria-pressed="true"]')?.textContent === 'Data'`, 'the kind the ending means');
  await mia.press('Enter');
  await eventually(async () => assert.equal(await made.text('data/raw.json'), ''));
  await mia.close();
});

test('browser: a board is columns of cards, and moving a card rewrites only what moved', { skip }, async () => {
  const BOARD = `{
  "version": 1,
  "columns": [
    { "id": "todo", "name": "To do" },
    { "id": "doing", "name": "Doing" },
    { "id": "done", "name": "Done" }
  ],
  "fields": { "priority": ["high", "medium", "low"] },
  "cards": [
    { "id": "c1", "title": "Write the gate scene", "column": "todo", "order": "V", "priority": "low", "notes": "See [[Combat]]" },
    { "id": "c2", "title": "Price the pears", "column": "todo", "order": "k", "owner": "dana", "priority": "high" },
    { "id": "c3", "title": "Lost card", "column": "doingdone", "order": "V" }
  ]
}
`;
  const made = await project('Sprint', { ...GDD, 'sprint.board': BOARD }, { dana: 'editor' });
  const mia = await person('mia');
  await mia.goto(`/app#/p/${made.id}/sprint.board`);
  const titles = (column: string): Promise<string[]> => mia.js(`[...document.querySelectorAll('.board-lane[data-column="${column}"] .board-card h4')].map((e) => e.textContent)`);
  await mia.until(`document.querySelectorAll('.board-lane').length === 4`, 'the three columns, and the one for a card that names none of them');
  assert.deepEqual(await titles('todo'), ['Write the gate scene', 'Price the pears']);
  assert.deepEqual(await titles(''), ['Lost card']);
  const text = async (): Promise<string> => (await made.text('sprint.board')) ?? '';

  // Dragged to another column: the card's column and its key change, and not another character of the file.
  const drag = (card: string, column: string, before: string | null): Promise<void> => mia.js(`(() => {
    const data = new DataTransfer();
    const face = document.querySelector('.board-card[data-card="${card}"]');
    face.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data }));
    const lane = document.querySelector('.board-lane[data-column="${column}"]');
    const over = ${before ? `document.querySelector('.board-card[data-card="${before}"]')` : 'null'};
    const y = over ? over.getBoundingClientRect().top + 2 : lane.getBoundingClientRect().bottom - 2;
    lane.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data, clientY: y }));
    lane.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data, clientY: y }));
    face.dispatchEvent(new DragEvent('dragend', { bubbles: true }));
  })()`);
  await drag('c3', 'doing', null);
  await eventually(async () => assert.match(await text(), /"id": "c3", "title": "Lost card", "column": "doing", "order": "V" \}/));
  await mia.until(`document.querySelectorAll('.board-lane').length === 3`, 'the unsorted column to go');
  await drag('c2', 'todo', 'c1');
  await eventually(async () => assert.deepEqual(await titles('todo'), ['Price the pears', 'Write the gate scene']));
  const after = await text();
  assert.equal(after.replace(/"order": "[^"]+"/g, '"order": ""').replace('"column": "doing", "order": ""', '"column": "doingdone", "order": ""'), BOARD.replace(/"order": "[^"]+"/g, '"order": ""'), 'nothing else in the file changed');

  // A card is added, named and given an owner where it stands; a note's link leads into the project.
  await mia.click('.board-lane[data-column="doing"] .board-add');
  await mia.until(`document.activeElement?.matches('.board-card.editing .board-title-input')`, 'the new card, open');
  await mia.type('Record the keeper');
  await mia.press('Enter');
  await eventually(async () => assert.match(await text(), /\{ "id": "c[a-z]{6}", "title": "Record the keeper", "column": "doing", "order": "W" \}\n  \]/));
  assert.deepEqual(await titles('doing'), ['Lost card', 'Record the keeper']);

  // Ordered by priority, the same column reads high first, and the file's keys are left as they were.
  await mia.js(`(() => { const pick = document.querySelector('.board-order select'); pick.value = 'priority'; pick.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await eventually(async () => assert.match(await text(), /"sort": \{"by":"priority"\}/));
  assert.deepEqual(await titles('todo'), ['Price the pears', 'Write the gate scene']);
  if (process.env.BEEDUCK_SHOT_BOARD) writeFileSync(process.env.BEEDUCK_SHOT_BOARD, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  await mia.click('.board-notes a', 'Combat');
  await mia.until(`location.hash.endsWith('/docs/Combat.md')`, 'the link in the notes of a card to be followed');
  await mia.close();
});

test('browser: a translation table brings in the dialogue\'s lines, is translated a language at a time, and says what has gone stale', { skip }, async () => {
  const made = await project('Translated', { 'dialogue/gate.bdtalk': 'Guard: Halt.\n- Pay.\n    Guard: Thanks.\n', 'lines.translation.csv': 'keys,_file,_speaker,en,_stale\n' });
  const mia = await person('mia');
  await open(mia, made.id, 'dialogue/gate.bdtalk');
  await eventually(() => assert.match(made.text('dialogue/gate.bdtalk') ?? '', /\[[a-z0-9]{6}\] Guard: Thanks/));
  const keyOf = (line: string): string => new RegExp(`\\[([a-z0-9]{6})\\] ${line}`).exec(made.text('dialogue/gate.bdtalk')!)![1];
  await mia.goto(`/app#/p/${made.id}/lines.translation.csv`);
  await mia.until(`document.querySelector('.translation .board-empty')`, 'the empty table');
  await mia.click('.translation-bar .tool', 'Bring in lines');
  await mia.until(`document.querySelectorAll('.translation-table tbody tr').length === 4`, 'the three lines, and who speaks');
  assert.equal(made.text('lines.translation.csv'), `keys,_file,_speaker,en,_stale\nspeaker/Guard,,,Guard,\n${keyOf('Guard: Halt')},dialogue/gate.bdtalk,Guard,Halt.,\n${keyOf('- Pay')},dialogue/gate.bdtalk,,Pay.,\n${keyOf('Guard: Thanks')},dialogue/gate.bdtalk,Guard,Thanks.,\n`);
  // A language to translate into, and a line translated.
  await mia.click('.translation-bar .tool', 'Add a language');
  await mia.type('fr\n');
  await mia.until(`document.querySelector('.translation-bar [role="status"]')?.textContent === '0 of 4 translated'`, 'the count');
  await mia.click('.translation-cell');
  await mia.type('Garde\n');
  await mia.until(`document.querySelector('.translation-bar [role="status"]')?.textContent === '1 of 4 translated'`, 'the name translated');
  await mia.click('tr:nth-child(2) .translation-cell');
  await mia.type('Halte.\n');
  await mia.until(`document.querySelector('.translation-bar [role="status"]')?.textContent === '2 of 4 translated'`, 'the line translated');
  await eventually(() => assert.match(made.text('lines.translation.csv') ?? '', /,Guard,Halt\.,Halte\.,\n/));
  // The guard's words change: brought in again, the translation is marked, and can be said to still hold.
  made.link.write('dialogue/gate.bdtalk', made.text('dialogue/gate.bdtalk')!.replace('Halt.', 'Stop there.'));
  // The change reaches the page a moment after it is written.
  await eventually(async () => {
    await mia.click('.translation-bar .tool', 'Bring in lines');
    assert.equal(await mia.js(`document.querySelector('.translation-bar [role="status"]')?.textContent`), '1 of 4 translated, 1 stale');
  });
  await eventually(() => assert.match(made.text('lines.translation.csv') ?? '', /,Guard,Stop there\.,Halte\.,fr\n/));
  await mia.click('.translation-bar .seg button', 'Stale 1');
  await mia.until(`document.querySelectorAll('.translation-table tbody tr').length === 1`, 'only the stale line');
  if (process.env.BEEDUCK_SHOT_TRANSLATION) writeFileSync(process.env.BEEDUCK_SHOT_TRANSLATION, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  await mia.click('.translation-flag .tool', 'Still right');
  await eventually(() => assert.match(made.text('lines.translation.csv') ?? '', /,Guard,Stop there\.,Halte\.,\n/));
  // The preview of the dialogue plays in the language chosen: the name and the line that have a translation, the rest as written.
  await open(mia, made.id, 'dialogue/gate.bdtalk');
  await mia.click('.filebar .tool', 'Preview');
  await mia.until(`document.querySelector('.talk-play-text')?.textContent === 'Stop there.'`, 'the line as written');
  await mia.js(`(() => { const s = document.querySelector('.talk-play-language'); s.value = 'fr'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await mia.until(`document.querySelector('.talk-play-text')?.textContent === 'Halte.' && document.querySelector('.talk-play-speaker')?.textContent === 'Garde'`, 'the line in French');
  assert.deepEqual(await mia.js(`[...document.querySelectorAll('.talk-play-choices button')].map((b) => b.textContent)`), ['Pay.']);
  if (process.env.BEEDUCK_SHOT_FRENCH) writeFileSync(process.env.BEEDUCK_SHOT_FRENCH, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  await mia.click('.talk-play-bar .tool', 'Close');
  await mia.goto(`/app#/p/${made.id}/lines.translation.csv`);
  await mia.until(`document.querySelector('.translation-table')`, 'the table again');
  // The same file is still a table, and text.
  await mia.click('.filebar .seg button', 'Table');
  await mia.until(`document.querySelector('.grid input')`, 'the plain table');
  await clean();
});

test('browser: comments are made on lines, words and rows, answered by a viewer, archived, and lines are given a status', { skip }, async () => {
  const made = await project('Reviewed', { 'gate.bdtalk': 'Guard: Halt.\n- Pay.\n    Guard: Thanks.\n', 'lore.md': '# Lore\n\nThe maul is slow.\n', 'items.csv': 'id,damage\nmaul,30\nsword,12\n' }, { sam: 'viewer' });
  const mia = await person('mia');
  await open(mia, made.id, 'gate.bdtalk');
  await eventually(() => assert.match(made.text('gate.bdtalk') ?? '', /\[[a-z0-9]{6}\] Guard: Thanks/));
  const keyOf = (line: string): string => new RegExp(`\\[([a-z0-9]{6})\\] ${line}`).exec(made.text('gate.bdtalk')!)![1];
  const notes = (path: string): string => made.text(`${path}.comments`) ?? '';
  const threads = (page: Page): Promise<string[][]> => page.js(`[...document.querySelectorAll('.thread-list > .thread')].map((t) => [t.querySelector('.thread-on').textContent, ...[...t.querySelectorAll('.thread-said')].map((s) => s.querySelector('b').textContent + ': ' + s.querySelector('p').textContent)])`);

  // A comment on the line the cursor is in.
  await mia.click('.cm-line', 'Thanks');
  await mia.click('.topbar .tool', 'Comments');
  await mia.until(`document.querySelector('.thread-target')?.textContent.startsWith('On line 3: Guard: Thanks.')`, 'what the comment would be on');
  await mia.click('.thread-words');
  await mia.type('Too polite? @sam what do you think');
  await mia.press('Enter');
  await mia.until(`document.querySelectorAll('.thread-list > .thread').length === 1`, 'the thread');
  assert.deepEqual(await threads(mia), [['Guard: Thanks.', 'mia: Too polite? @sam what do you think']]);
  await eventually(() => assert.match(notes('gate.bdtalk'), new RegExp(`^\\{"thread":"[a-z0-9]{6}","on":\\{"key":"${keyOf('Guard: Thanks')}"\\},"by":"mia","at":\\d+,"text":"Too polite\\? @sam what do you think"\\}\\n$`)));
  // It is marked in the margin, and the file tree does not list where it is kept.
  await mia.until(`document.querySelector('.note-bubble')?.textContent === '1' && document.querySelector('.note-bubble').closest('.cm-gutterElement') !== null`, 'the mark in the margin');
  assert.deepEqual(await mia.js(`[...document.querySelectorAll('.tree .row-main')].map((e) => e.title)`), ['gate.bdtalk', 'items.csv', 'lore.md']);

  // A viewer cannot change the file, and can answer and start a thread of their own.
  const sam = await person('sam');
  await open(sam, made.id, 'gate.bdtalk');
  await sam.click('.topbar .tool', 'Comments');
  await sam.until(`document.querySelector('.thread .mention.me')?.textContent === '@sam'`, 'the thread, naming them');
  assert.equal(await sam.sees('.thread-archive'), false, 'archiving is for those who can edit');
  await sam.click('.thread-acts button', 'Reply');
  await sam.type('It is fine.');
  await sam.press('Enter');
  await mia.until(`document.querySelectorAll('.thread-said').length === 2`, 'the answer');
  assert.deepEqual(await threads(mia), [['Guard: Thanks.', 'mia: Too polite? @sam what do you think', 'sam: It is fine.']]);
  await sam.click('.cm-line', 'Halt');
  await sam.click('.thread-words');
  await sam.type('Shouty.');
  await sam.click('.thread-new .thread-send');
  await mia.until(`document.querySelectorAll('.thread-list > .thread').length === 2`, 'the viewer\'s thread');
  assert.deepEqual((await threads(mia)).map((thread) => thread[0]), ['Guard: Halt.', 'Guard: Thanks.'], 'in the order of the file');
  assert.ok(await mia.js(`document.querySelector('.thread-new').getBoundingClientRect().top > document.querySelector('.thread-list').getBoundingClientRect().top && Math.abs(document.querySelector('.thread-new').getBoundingClientRect().bottom - document.querySelector('.panel').getBoundingClientRect().bottom) < 2`), 'the box to write in is at the bottom, under what has been said');
  if (process.env.BEEDUCK_SHOT_COMMENTS) writeFileSync(process.env.BEEDUCK_SHOT_COMMENTS, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));

  // Archived: put away, kept, and brought back.
  await mia.click('.thread-archive', 'Archive');
  await mia.until(`document.querySelectorAll('.thread-list > .thread').length === 1 && document.querySelector('.thread-archived summary')?.textContent === 'Archived (1)'`, 'one put away');
  assert.match(notes('gate.bdtalk'), /Shouty\./, 'nothing is deleted');
  assert.match(notes('gate.bdtalk'), /\{"archive":"[a-z0-9]{6}","by":"mia","at":\d+\}/);
  await mia.click('.thread-archived summary');
  await mia.click('.thread-archived .thread-archive', 'Restore');
  await mia.until(`document.querySelectorAll('.thread-list > .thread').length === 2`, 'brought back');

  // The line a thread was on is deleted: the thread stays, and says so.
  made.link.write('gate.bdtalk', made.text('gate.bdtalk')!.replace(/\[[a-z0-9]{6}\] Guard: Halt\.\n/, ''));
  await mia.until(`document.querySelector('.thread-on.gone')?.textContent === 'the text this was about is gone'`, 'the thread whose line is gone');

  // Status: the lines selected are given one, and a stripe in the margin shows every line's.
  await mia.click('.cm-line', 'Thanks');
  await mia.click('.filebar .tool', 'Status ▾');
  await mia.until(`document.querySelector('.status-menu .menu-legend')?.textContent === 'This line is'`, 'the menu, for one line');
  await mia.click('.status-menu .menu .tool', 'Final');
  await mia.until(`document.querySelectorAll('.note-stripe.status-green').length === 1 && document.querySelectorAll('.note-stripe.status-orange').length === 1`, 'a green stripe, and the other line the usual orange');
  await eventually(() => assert.match(notes('gate.bdtalk'), new RegExp(`\\{"line":"${keyOf('Guard: Thanks')}","status":"final","final":"Thanks\\."\\}`)));
  await mia.click('.filebar .tool', 'Status ▾');
  await mia.js(`(() => { const s = document.querySelector('.status-menu select[aria-label="Owner"]'); s.value = 'sam'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await eventually(() => assert.match(notes('gate.bdtalk'), /"status":"final","owner":"sam","final":"Thanks\."/));
  // Its words change after it was called final: the stripe says so.
  await mia.click('.cm-line', 'Thanks');
  await mia.press('End');
  await mia.type('!');
  await mia.until(`document.querySelector('.note-stripe.status-green.changed')`, 'the stripe of a final line that changed');
  if (process.env.BEEDUCK_SHOT_STATUS) writeFileSync(process.env.BEEDUCK_SHOT_STATUS, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));

  // Words of a document: quoted, and tinted where they stand.
  await open(mia, made.id, 'lore.md');
  await mia.click('.filebar .seg button', 'Text');
  await mia.until(`document.querySelector('.cm-content')?.textContent.includes('# Lore')`, 'the document as text');
  await mia.click('.cm-line', 'The maul is slow');
  await mia.press('Home');
  await mia.press('End', { shift: true });
  await mia.until(`document.querySelector('.thread-target')?.textContent === 'On “The maul is slow.”'`, 'the words selected');
  await mia.click('.thread-words');
  await mia.type('Is it?');
  await mia.press('Enter');
  await mia.until(`document.querySelector('.note-quote')?.textContent === 'The maul is slow.'`, 'the words tinted');
  assert.match(notes('lore.md'), /"on":\{"quote":"The maul is slow\.","before":"# Lore\\n\\n","after":"\\n"\}/);

  // A row of a table, by its first cell.
  await open(mia, made.id, 'items.csv');
  await mia.click('.stage input[data-row="2"][data-column="1"]');
  await mia.until(`document.querySelector('.thread-target')?.textContent === 'On the row sword'`, 'the row stood in');
  await mia.click('.thread-words');
  await mia.type('Too weak.');
  await mia.press('Enter');
  await mia.until(`document.querySelector('.thread-list .thread-on')?.textContent === 'Row sword'`, 'the thread on the row');
  assert.match(notes('items.csv'), /"on":\{"row":"sword"\}/);

  // The feed: every thread of the project, the one last spoken in first, each leading to its place.
  await mia.click('.panel .seg button', 'All files');
  await mia.until(`document.querySelectorAll('.feed-entry').length === 4`, 'the four threads');
  const feed = (): Promise<string[][]> => mia.js(`[...document.querySelectorAll('.feed-entry')].map((e) => [e.querySelector('.feed-where').textContent, e.querySelector('.feed-said').textContent])`);
  assert.deepEqual(await feed(), [['items.csv · Row sword', 'mia: Too weak.'], ['lore.md · “The maul is slow.”', 'mia: Is it?'], ['gate.bdtalk', 'sam: Shouty.'], ['gate.bdtalk · Guard: Thanks.!', 'sam: It is fine.']]);
  // Someone else speaks while it is open: their thread comes to the top, marked as new.
  assert.equal((await call('POST', `/api/projects/${made.id}/comments`, { cookie: cookies.sam, body: { path: 'lore.md', text: 'Slower than the sword, @mia?' } })).status, 200);
  await mia.until(`document.querySelector('.feed-entry .feed-new') && document.querySelectorAll('.feed-entry').length === 5`, 'the new thread, marked');
  assert.deepEqual((await feed())[0], ['lore.md', 'sam: Slower than the sword, @mia?']);
  await mia.click('.feed-filters .tool', 'Names me');
  await mia.until(`document.querySelectorAll('.feed-entry').length === 1`, 'only what names them');
  await mia.click('.feed-filters .tool', 'Names me');
  // Closed, the button counts the threads someone else has spoken in since.
  await mia.click('.panel .icon-button', 'Close panel');
  assert.equal(await mia.sees('.topbar .tool .badge'), false, 'all of it was looked at');
  assert.equal((await call('POST', `/api/projects/${made.id}/comments`, { cookie: cookies.sam, body: { path: 'gate.bdtalk', text: 'One more thing.' } })).status, 200);
  await mia.until(`document.querySelector('.topbar .tool .badge')?.textContent === '1'`, 'one unread on the button');
  // What has been looked at is kept by the server: another machine of theirs counts the same one, and no more.
  const phone = await person('mia');
  await open(phone, made.id, 'lore.md');
  await phone.until(`document.querySelector('.topbar .tool .badge')?.textContent === '1'`, 'the same one unread on another machine');
  await mia.click('.topbar .tool', 'Comments');
  await mia.until(`document.querySelector('.feed-entry .feed-new') && !document.querySelector('.topbar .tool .badge')`, 'the feed, and the count gone');
  // Looked at here, it is not new there either, once that machine is looked at again.
  await phone.js(`document.dispatchEvent(new Event('visibilitychange'))`);
  await phone.until(`!document.querySelector('.topbar .tool .badge')`, 'the count gone on the other machine');
  if (process.env.BEEDUCK_SHOT_FEED) writeFileSync(process.env.BEEDUCK_SHOT_FEED, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  // An entry leads to its place, with the file's own threads.
  await mia.click('.feed-entry', 'Row sword');
  await mia.until(`document.querySelector('.crumb .leaf')?.textContent === 'items.csv' && document.querySelector('.thread-list .thread-on')?.textContent === 'Row sword'`, 'the row\'s file and its thread');

  // What is said about a file goes with it when it is renamed.
  await mia.click('.tree button', 'Rename or move items.csv');
  await mia.until(`document.activeElement?.matches('.tree input') && document.activeElement.value === 'items.csv'`, 'the name to be editable');
  await mia.press('a', { control: true });
  await mia.type('data/items.csv');
  await mia.press('Enter');
  await eventually(() => { assert.match(notes('data/items.csv'), /Too weak\./); assert.equal(made.text('items.csv.comments'), undefined); });
  await clean();
});

// The clips of a board and of the translation table on the homepage are made here: see web/site/clips/make.sh.
test('site: the homepage\'s pictures of a board and of translating', { skip: skip || !process.env.BEEDUCK_CLIPS }, async () => {
  const BOARD = JSON.stringify({ version: 1, columns: [{ id: 'todo', name: 'To do' }, { id: 'doing', name: 'Doing' }, { id: 'done', name: 'Done' }], fields: { priority: ['high', 'medium', 'low'] }, cards: [
    { id: 'c1', title: 'Write the gate scene', column: 'todo', order: 'G', priority: 'high', owner: 'mia', tags: ['act1'], notes: 'The guard should recognise you after [[gate]].' },
    { id: 'c2', title: 'Price the pears', column: 'todo', order: 'V', priority: 'low', owner: 'dana', tags: ['economy'] },
    { id: 'c3', title: 'Slime boss is too easy', column: 'todo', order: 'k', priority: 'medium', tags: ['bug', 'balance'] },
    { id: 'c4', title: 'Merchant banter', column: 'doing', order: 'G', priority: 'medium', owner: 'dana', notes: 'Three lines for [[market]], one a day.' },
    { id: 'c5', title: 'French pass on act 1', column: 'doing', order: 'V', priority: 'high', owner: 'sam', tags: ['translation'] },
    { id: 'c6', title: 'Ferry timetable', column: 'done', order: 'G', owner: 'mia' },
    { id: 'c7', title: 'Sword damage curve', column: 'done', order: 'V', owner: 'dana', tags: ['balance'] },
  ] }, null, 2);
  const GATE = '[b2b2b2] Guard: Halt! The bridge is closed.\n[c3c3c3] - Ask why.\n    [d4d4d4] Guard: Slimes. Hundreds of them.\n[f5f5f5] - Offer {{toll}} coins.\n    [g6g6g6] Guard: Keep your money. Nobody crosses tonight.\n[h7h7h7] Marlow: Then we go under it.\n[j8j8j8] Guard: Your funeral, friend.\n';
  const TABLE = 'keys,_file,_speaker,en,fr,_stale\nspeaker/Guard,,,Guard,Garde,\nspeaker/Marlow,,,Marlow,Marlow,\nb2b2b2,gate.bdtalk,Guard,Halt! The bridge is closed.,Halte ! Le pont est fermé.,\nc3c3c3,gate.bdtalk,,Ask why.,Demander pourquoi.,\nd4d4d4,gate.bdtalk,Guard,Slimes. Hundreds of them.,Des slimes. Par centaines.,\nf5f5f5,gate.bdtalk,,Offer {{toll}} coins.,Offrir {{toll}} pièces.,\ng6g6g6,gate.bdtalk,Guard,Keep your money. Nobody crosses tonight.,Garde ton argent. Personne ne passe.,fr\nh7h7h7,gate.bdtalk,Marlow,Then we go under it.,,\nj8j8j8,gate.bdtalk,Guard,"Your funeral, friend.",,\n';
  // BEEDUCK_CLIPS names a folder, which gets the frames of each take and a list of them for ffmpeg.
  {
    const out = process.env.BEEDUCK_CLIPS!;
    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    for (const mode of ['dark', 'light']) {
      const page = await person('mia');
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1150, height: 676, deviceScaleFactor: 1, mobile: false });
      await page.goto('/app');
      await page.js(`localStorage.setItem('beeduck.theme', JSON.stringify({ family: 'arcade', mode: '${mode}' }))`);
      await page.reload();
      // A pointer to be seen, since the pictures are of the page and not of the screen.
      const pointer = async (): Promise<void> => { await page.js(`(() => { document.getElementById('pointer')?.remove(); const p = document.createElement('div'); p.id = 'pointer'; p.style.cssText = 'position:fixed;left:700px;top:520px;z-index:99999;pointer-events:none;width:22px;height:22px;transition:left .5s ease,top .5s ease'; p.innerHTML = '<svg viewBox="0 0 22 22" width="22" height="22"><path d="M3 2l14 8-6 1.6 3.6 6.4-2.6 1.4-3.6-6.4L4 17z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>'; document.body.append(p); })()`); };
      const point = async (selector: string, text = '', dx = 0.5, dy = 0.5): Promise<{ x: number; y: number }> => {
        const at = await page.js(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.includes(${JSON.stringify(text)})); const b = e.getBoundingClientRect(); return { x: b.left + b.width * ${dx}, y: b.top + b.height * ${dy} }; })()`);
        await page.js(`(() => { const p = document.getElementById('pointer'); p.style.left = '${at.x}px'; p.style.top = '${at.y}px'; })()`);
        await pause(560);
        return at;
      };
      const take = async (name: string, act: () => Promise<void>): Promise<void> => {
        const at = await page.js(`(() => { const b = document.querySelector('.main').getBoundingClientRect(); return { x: b.left, y: b.top }; })()`);
        const frames: number[] = [];
        let on = true;
        const filming = (async () => { while (on) { const when = Date.now(); const shot = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 95, clip: { x: at.x, y: at.y, width: 920, height: 620, scale: 1 } }); writeFileSync(join(out, `${name}-${frames.length}.jpg`), Buffer.from(shot.data, 'base64')); frames.push(when); await pause(15); } })();
        await act();
        on = false;
        await filming;
        frames.push(Date.now());
        writeFileSync(join(out, `${name}.txt`), frames.slice(0, -1).map((when, i) => `file '${name}-${i}.jpg'\nduration ${((frames[i + 1] - when) / 1000).toFixed(3)}\n`).join('') + `file '${name}-${frames.length - 2}.jpg'\n`);
      };
      const theme = mode === 'dark' ? 'night' : 'day';
      const fresh = await project('Lantern Coast', { 'tasks.board': BOARD, 'gate.bdtalk': GATE, 'market.bdtalk': 'Merchant: Pears!\n', 'lines.translation.csv': TABLE }, { dana: 'editor', sam: 'editor' });

      // A card is dragged to Doing, and someone else's lands in Done.
      await page.goto(`/app#/p/${fresh.id}/tasks.board`);
      await page.until(`document.querySelectorAll('.board-card').length === 7 && document.documentElement.dataset.theme === 'arcade-${mode}'`, 'the board, in the arcade look');
      await pointer();
      await pause(500);
      await take(`board-${theme}`, async () => {
        await pause(700);
        await point('.board-card', 'Slime boss');
        await pause(250);
        await page.js(`(() => {
          const face = [...document.querySelectorAll('.board-card')].find((e) => e.textContent.includes('Slime boss'));
          const box = face.getBoundingClientRect();
          const ghost = face.cloneNode(true); ghost.id = 'ghost';
          ghost.style.cssText = 'position:fixed;z-index:99998;pointer-events:none;margin:0;width:' + box.width + 'px;left:' + box.left + 'px;top:' + box.top + 'px;transform:rotate(2deg);box-shadow:0 10px 24px rgba(0,0,0,.35);transition:left .7s ease,top .7s ease';
          document.body.append(ghost);
          window.__data = new DataTransfer();
          face.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: window.__data }));
          const lane = document.querySelector('.board-lane[data-column="doing"]').getBoundingClientRect();
          const last = [...document.querySelectorAll('.board-lane[data-column="doing"] .board-card')].at(-1).getBoundingClientRect();
          const p = document.getElementById('pointer'); p.style.transitionDuration = '.7s';
          const x = lane.left + lane.width / 2, y = last.bottom + 34;
          p.style.left = x + 'px'; p.style.top = y + 'px';
          ghost.style.left = (x - box.width / 2) + 'px'; ghost.style.top = (y - box.height / 2) + 'px';
          window.__y = y;
        })()`);
        await pause(380);
        await page.js(`document.querySelector('.board-lane[data-column="doing"]').dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: window.__data, clientY: window.__y }))`);
        await pause(650);
        await page.js(`(() => {
          const lane = document.querySelector('.board-lane[data-column="doing"]');
          lane.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.__data, clientY: window.__y }));
          [...document.querySelectorAll('.board-card')].find((e) => e.textContent.includes('Slime boss') && e.id !== 'ghost')?.dispatchEvent(new DragEvent('dragend', { bubbles: true }));
          document.getElementById('ghost').remove();
          document.getElementById('pointer').style.transitionDuration = '.5s';
        })()`);
        await pause(1300);
        // Dana, somewhere else, finishes the banter.
        const now = (await fresh.text('tasks.board'))!;
        const board = JSON.parse(now);
        Object.assign(board.cards.find((card: { id: string }) => card.id === 'c4'), { column: 'done', order: 'k' });
        const moved = JSON.stringify(board, null, 2);
        fresh.link.write('tasks.board', moved);
        await page.until(`document.querySelectorAll('.board-lane[data-column="done"] .board-card').length === 3`, 'the card someone else moved');
        await pause(2000);
      });

      // A missing line is translated, and a stale one is looked at.
      await page.goto(`/app#/p/${fresh.id}/lines.translation.csv`);
      await page.until(`document.querySelectorAll('.translation-table tbody tr').length === 9`, 'the table');
      await pointer();
      await pause(500);
      await take(`translation-${theme}`, async () => {
        await pause(700);
        const cell = await point('.translation-table tbody tr:nth-child(8) textarea', '', 0.3);
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cell.x, y: cell.y, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cell.x, y: cell.y, button: 'left', clickCount: 1 });
        await pause(300);
        for (const letter of 'Alors on passe dessous.') { await page.type(letter); await pause(55); }
        await pause(500);
        const button = await point('.translation-table button', 'Still right');
        await pause(200);
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: button.x, y: button.y, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: button.x, y: button.y, button: 'left', clickCount: 1 });
        await pause(2200);
      });
    }
  }
  await clean();
});

test('browser: a view with nothing in it asks what to show, and writes the question', { skip }, async () => {
  const made = await project('Asked', {
    'data/tasks.csv': 'id,title,status,owner\ngate,Write the gate,todo,mia\npears,Price the pears,doing,dana\n',
    'docs/plan.md': '# Plan\n\n- [ ] Ship it\n',
    'mine.view': '',
  });
  const mia = await person('mia');
  await mia.goto(`/app#/p/${made.id}/mine.view`);
  await mia.until(`document.querySelector('.view-setup select')`, 'the question of what to show');
  // What can be read: the tables and data files, the folders of documents, the tasks.
  assert.deepEqual(await mia.js(`[...document.querySelectorAll('.view-setup select[aria-label="Source"] option')].map((o) => o.textContent)`), ['Choose what to read…', 'data/tasks.csv', 'Documents in docs', 'Tasks: the checklist items in documents']);
  await mia.js(`(() => { const s = document.querySelector('.view-setup select[aria-label="Source"]'); s.value = 'data/tasks.csv'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await mia.until(`document.querySelectorAll('.view-setup .view-check').length === 4`, 'the columns of the table');
  // Leave a column out, and ask for a board: the column that looks like a status is offered for the lanes.
  await mia.js(`document.querySelector('.view-setup .view-check input').click()`);
  await mia.click('.view-setup .chip', 'A board');
  await mia.until(`document.querySelector('.view-setup select[aria-label="A lane for each"]')?.value === 'status'`, 'the lanes to be by status');
  if (process.env.BEEDUCK_SHOT_SETUP) writeFileSync(process.env.BEEDUCK_SHOT_SETUP, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  await mia.click('.view-setup button', 'Make the view');
  await eventually(() => assert.equal(made.text('mine.view'), 'from data/tasks.csv\nshow title, status, owner\nas board by status: todo, doing\n'));
  await mia.until(`[...document.querySelectorAll('.board-lane h3')].map((h) => h.textContent).join() === 'todo,doing'`, 'the board');
});

test('browser: a view shows other files as a table or a board, and what is changed in it is written where it came from', { skip }, async () => {
  const made = await project('Views', {
    'data/tasks.csv': 'id,title,status,owner\ngate,Write the gate,todo,mia\npears,Price the pears,doing,dana\nlight,The light,todo,dana\n',
    'all.view': 'from data/tasks.csv\nshow title, status, owner\nas table\n',
    'sprint.view': 'from data/tasks.csv\nshow title, owner, status\nas board by status: todo, doing, done\n',
  });
  const mia = await person('mia');
  await mia.goto(`/app#/p/${made.id}/all.view`);
  await mia.until(`document.querySelectorAll('.view-table tbody tr').length === 3`, 'the three rows');
  // A cell is typed in here and lands in the table it was read from.
  await mia.click('.view-table td', 'mia');
  await mia.until(`document.activeElement?.matches('.view-table input')`, 'the cell to open');
  await mia.type('sam');
  await mia.press('Enter');
  await eventually(async () => assert.equal(await made.text('data/tasks.csv'), 'id,title,status,owner\ngate,Write the gate,todo,sam\npears,Price the pears,doing,dana\nlight,The light,todo,dana\n'));
  await mia.until(`[...document.querySelectorAll('.view-table td')].some((cell) => cell.textContent === 'sam')`, 'the answer to follow');

  // The same rows as a board: a card dragged to another lane changes that row's status.
  await mia.goto(`/app#/p/${made.id}/sprint.view`);
  await mia.until(`document.querySelectorAll('.view .board-lane').length === 3`, 'the three lanes, the empty one too');
  const lane = (name: string): Promise<string[]> => mia.js(`[...document.querySelectorAll('.view .board-lane[data-lane="${name}"] .board-card h4')].map((e) => e.textContent)`);
  assert.deepEqual(await lane('todo'), ['Write the gate', 'The light']);
  await mia.js(`(() => {
    const data = new DataTransfer();
    const card = [...document.querySelectorAll('.view .board-card')].find((c) => c.textContent.includes('The light'));
    card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data }));
    const to = document.querySelector('.view .board-lane[data-lane="done"]');
    to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }));
    to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
    card.dispatchEvent(new DragEvent('dragend', { bubbles: true }));
  })()`);
  await eventually(async () => assert.match(await made.text('data/tasks.csv') ?? '', /light,The light,done,dana/));
  await mia.until(`document.querySelector('.view .board-lane[data-lane="done"] .board-card h4')?.textContent === 'The light'`, 'the card in its new lane');
  if (process.env.BEEDUCK_SHOT_VIEW) writeFileSync(process.env.BEEDUCK_SHOT_VIEW, Buffer.from((await mia.send('Page.captureScreenshot')).data, 'base64'));
  // A card opens the row it is.
  await mia.click('.view .board-card', 'Write the gate');
  await mia.until(`location.hash.endsWith('/data/tasks.csv')`, 'the table the card came from');
  await mia.close();
});
