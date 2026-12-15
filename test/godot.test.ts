// End-to-end test of the Godot addon: a headless game against a real server.
// Skipped when no `godot` binary is on PATH.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_TYPES } from '../shared/filetypes.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import * as helpers from './helpers.ts';

const project = join(import.meta.dirname, '..', 'godot');
const hasGodot = spawnSync('godot', ['--version']).status === 0;
// A game polling four times a second needs the limit a real server has.
const server = helpers.testServer(100_000);
const cache = mkdtempSync(join(tmpdir(), 'beeduck-godot-cache-'));
let cookie: string, projectId: string, token: string, port: number;
let client: Awaited<ReturnType<typeof helpers.connect>>;
let game: ChildProcess | null = null;
let events: any[] = [];

function launch(env: Record<string, string> = {}): void {
  events = [];
  game = spawn('godot', ['--headless', '--path', project, 'res://tests/probe.tscn'], {
    env: {
      ...process.env, BEEDUCK_SERVER: server.base, BEEDUCK_PROJECT: projectId, BEEDUCK_TOKEN: token,
      BEEDUCK_CACHE_DIR: cache, BEEDUCK_POLL_SECONDS: '0.25', ...env,
    },
    // GODOT_STDERR=1 shows the engine's own errors when a test needs debugging.
    stdio: ['ignore', 'pipe', process.env.GODOT_STDERR ? 'inherit' : 'ignore'],
  });
  let buffer = '';
  game.stdout!.on('data', (chunk: Buffer) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const line of lines) if (line.startsWith('BD|')) events.push(JSON.parse(line.slice(3)));
  });
}

async function quit(): Promise<void> {
  if (!game) return;
  const exited = new Promise((resolve) => game!.on('exit', resolve));
  game.kill();
  await exited;
  game = null;
}

/** Wait until the game has printed an event matching the test, and return it. */
async function seen(what: string, match: (event: any) => boolean, from = 0): Promise<any> {
  for (let waited = 0; waited < 15_000; waited += 50) {
    const found = events.slice(from).find(match);
    if (found) return found;
    await sleep(50);
  }
  assert.fail(`the game never reported: ${what}\nevents: ${JSON.stringify(events.slice(-8), null, 1)}`);
}
const enemies = (check: (event: any) => boolean) => (event: any) => event.kind === 'enemies' && check(event);
const file = (path: string, text: string) => (event: any) => event.kind === 'file' && event.path === path && event.text === text;
const status = (check: (event: any) => boolean) => (event: any) => event.kind === 'status' && check(event);

before(async () => {
  if (!hasGodot) return;
  assert.equal(spawnSync('godot', ['--headless', '--path', project, '--import'], { timeout: 120_000 }).status, 0, 'godot --import');
  await server.start();
  port = server.app.port;
  cookie = await helpers.signIn(server.base, 'mia');
  projectId = (await helpers.call(server.base, 'POST', '/api/projects', { cookie, body: { name: 'Jam game' } })).data.project.id;
  token = (await helpers.call(server.base, 'POST', `/api/projects/${projectId}/tokens`, { cookie, body: { label: 'godot' } })).data.token;
  client = await helpers.connect(server.base, projectId, cookie);
  client.write('dialogue/intro.txt', '~ start\nNathan: Hello from the cloud.\n');
  client.write('data/enemies.json', '{"slime":{"health":40,"speed":1.5}}');
  client.write('data/items.csv', 'id,name,damage\nsword,Sword,7\n');
  client.write('scripts/player.gd', 'extends Node\n');
  await sleep(80);
});
after(async () => {
  await quit();
  if (hasGodot) {
    await client?.close().catch(() => {});
    await server.stop();
  }
  rmSync(cache, { recursive: true, force: true });
});

test('cloud: the game has the cloud version from its very first reading', { skip: !hasGodot }, async () => {
  launch();
  await seen('cloud source', status((e) => e.source === 'cloud'));
  assert.equal((await seen('a first reading', enemies(() => true))).health, 40, 'loaded before the first frame, not the local copy and not nothing');
  await seen('the cloud value through property syntax', enemies((e) => e.health === 40));
  await seen('the cloud dialogue as raw text', file('dialogue/intro.txt', '~ start\nNathan: Hello from the cloud.\n'));
  await seen('a confirmed version', status((e) => e.version >= 1 && !e.stale));
});

test('cloud: an edit shows through properties, held references and the changed signal', { skip: !hasGodot }, async () => {
  const from = events.length;
  const before = events.findLast((e) => e.kind === 'enemies').changed_signals;
  client.write('data/enemies.json', '{"slime":{"health":55,"speed":2},"bat":{"health":12}}');
  const event = await seen('the new health', enemies((e) => e.health === 55), from);
  assert.equal(event.held_reference, 55, 'a Dictionary taken before the edit was updated in place');
  assert.equal(event.same_object, true);
  assert.equal(event.has_bat, true);
  assert.ok(event.changed_signals > before, 'the relay emitted changed');
});

test('cloud: a CSV file reads as rows keyed by its first column', { skip: !hasGodot }, async () => {
  const from = events.length;
  client.write('data/items.csv', 'id,name,damage,two_handed\nsword,Sword,9,false\nmaul,"Maul, ""big""",12.5,true\n');
  const event = await seen('the new sword damage', (e) => e.kind === 'items' && e.sword_damage === 9, from);
  assert.deepEqual(event.ids, ['sword', 'maul']);
  assert.deepEqual(event.maul, { id: 'maul', name: 'Maul, "big"', damage: 12.5, two_handed: true });
});

test('cloud: data that does not parse is held at the last good values', { skip: !hasGodot }, async () => {
  let from = events.length;
  client.write('data/enemies.json', '{"slime":{"health":');
  const held = await seen('the parse error', enemies((e) => e.error !== ''), from);
  assert.equal(held.health, 55);
  await seen('the error in the status', status((e) => Object.keys(e.errors).length === 1), from);

  from = events.length;
  client.write('data/enemies.json', '{"slime":{"health":45}}');
  assert.equal((await seen('the fixed value', enemies((e) => e.health === 45), from)).error, '');
  await seen('errors cleared', status((e) => Object.keys(e.errors).length === 0), from);
});

test('cloud: engine scripts are never taken live', { skip: !hasGodot }, async () => {
  const from = events.length;
  client.write('scripts/player.gd', 'extends Node\nfunc _ready(): OS.crash("nope")\n');
  client.write('notes.txt', 'marker');
  await seen('the later text file', (e) => e.kind === 'file' && e.path === 'notes.txt' && e.text === 'marker', from);
  assert.equal(events.some((e) => e.kind === 'file' && e.path === 'scripts/player.gd'), false);
});

test('cloud: a custom file type reads as properties once the project says it is JSON', { skip: !hasGodot }, async () => {
  const { DEFAULT_TYPES } = await import('../shared/filetypes.ts');
  let from = events.length;
  client.write('bosses/final.enemy', '{"health": 900}');
  client.write('notes.txt', 'marker 2');
  await seen('the later text file', file('notes.txt', 'marker 2'), from);
  assert.equal(events.some((e) => e.kind === 'boss' && e.health !== null), false, 'a file of no known kind is text, not properties');

  client.setTypes([
    { id: 'enemy', name: 'Enemy stats', patterns: ['*.enemy'], grammar: 'json', format: 'json' },
    // A project cannot make engine scripts live, whatever its table says.
    { id: 'gdscript', name: 'GDScript', patterns: ['*.gd'], grammar: '', format: '' },
    ...DEFAULT_TYPES.filter((type) => type.id !== 'gdscript'),
  ]);
  assert.equal((await seen('the boss', (e) => e.kind === 'boss' && e.health !== null, from)).health, 900);

  // The same contents, read differently: choosing "Text" for the file stops it being data.
  from = events.length;
  client.setFileType('bosses/final.enemy', 'text');
  client.write('notes.txt', 'marker 3');
  await seen('the later text file', file('notes.txt', 'marker 3'), from);
  client.setFileType('bosses/final.enemy', null);
  client.write('bosses/final.enemy', '{"health": 950}');
  assert.equal((await seen('the edited boss', (e) => e.kind === 'boss' && e.health === 950, from)).health, 950);
  assert.equal(events.some((e) => e.kind === 'file' && e.path === 'scripts/player.gd'), false);
});

test('cloud: the game reports how each version went, and a last-good game skips the broken one', { skip: !hasGodot }, async () => {
  const reported = async (want: (status: any) => boolean): Promise<any> => {
    for (let waited = 0; waited < 10_000; waited += 100) {
      const found = (await helpers.call(server.base, 'GET', `/api/projects/${projectId}/reports?path=data/enemies.json`, { cookie })).data;
      if (want(found)) return found;
      await sleep(100);
    }
    assert.fail('the server never had the expected report');
  };
  client.write('data/enemies.json', '{"slime":{"health":47}}');
  const passed = await reported((s) => s.report?.ok === true && s.current === s.lastGood);
  assert.match(passed.report.labels.engine, /^Godot 4/);

  client.write('data/enemies.json', '{"slime":{"health":47},\n  "bat": {');
  const failed = await reported((s) => s.report?.ok === false);
  assert.equal(failed.lastGood, passed.current);
  assert.equal(failed.report.diagnostics[0].source, 'godot');
  assert.equal(failed.report.diagnostics[0].range.start.line, 1, 'the engine says which line');

  client.write('data/enemies.json', '{"slime":{"health":45}}');
  const fixed = await reported((s) => s.report?.ok === true && s.current === s.lastGood);

  // A game that only takes checked content starts on the version that passed.
  // The newest text is broken, as reported by another machine (a CI run, say).
  await quit();
  client.write('data/enemies.json', '{"slime":{"health":');
  await sleep(100);
  const version = (await helpers.call(server.base, 'GET', `/api/projects/${projectId}`, { cookie })).data.project.version;
  await helpers.call(server.base, 'POST', `/raw/${projectId}/reports`, { headers: { authorization: `Bearer ${token}` }, body: { version, files: [{ path: 'data/enemies.json', ok: false }] } });
  assert.equal((await reported((s) => s.report?.ok === false)).lastGood, fixed.current);
  launch({ BEEDUCK_SOURCE: 'good' });
  assert.equal((await seen('the last good health', enemies((e) => e.health === 45))).error, '');
  assert.match((await seen('a status', status((e) => e.version > 0))).describe, /cloud, last good/);

  await quit();
  client.write('data/enemies.json', '{"slime":{"health":45}}');
  await sleep(100);
  launch();
  await seen('the current value', enemies((e) => e.health === 45));
});

test('cloud: a rule of the game\'s own holds back content and is reported with the place to mark', { skip: !hasGodot }, async () => {
  const status = async (): Promise<any> => (await helpers.call(server.base, 'GET', `/api/projects/${projectId}/reports?path=data/enemies.json`, { cookie })).data;
  const until = async (want: (s: any) => boolean): Promise<any> => {
    let found: any;
    for (let waited = 0; waited < 10_000; waited += 100) {
      found = await status();
      if (want(found)) return found;
      await sleep(100);
    }
    assert.fail(`the server never had the expected report; it has ${JSON.stringify(found)}`);
  };
  const from = events.length;
  client.write('data/enemies.json', '{"slime":{\n  "health":-5}}');
  const held = await seen('the broken rule', enemies((e) => e.error !== ''), from);
  assert.deepEqual([held.health, held.error], [45, 'A slime needs health above zero']);
  const failed = await until((s) => s.report?.ok === false);
  assert.deepEqual(failed.report.diagnostics, [{
    range: { start: { line: 1, character: 2 }, end: { line: 1, character: 10 } }, severity: 1, message: 'A slime needs health above zero', source: 'godot',
  }]);
  client.write('data/enemies.json', '{"slime":{"health":45}}');
  await until((s) => s.report?.ok === true);
  await seen('the error cleared', enemies((e) => e.error === '' && e.health === 45), from);
});

test('cloud: the project\'s schema holds back content in the game, and loosening the schema lets it through', { skip: !hasGodot }, async () => {
  const report = async (): Promise<any> => (await helpers.call(server.base, 'GET', `/api/projects/${projectId}/reports?path=data/enemies.json`, { cookie })).data.report;
  const typesBefore = client.doc.getMap('settings').get('types');
  const schema = (most: number): string => JSON.stringify({ type: 'object', properties: { slime: { type: 'object', required: ['health'], properties: { health: { type: 'integer', minimum: 1, maximum: most } } } } });
  const from = events.length;
  client.write('schemas/enemy.schema.json', schema(100));
  client.setTypes(DEFAULT_TYPES.map((type) => (type.format === 'json' ? { ...type, schema: 'schemas/enemy.schema.json' } : type)));
  await sleep(300);

  client.write('data/enemies.json', '{"slime":{"health":500}}');
  const held = await seen('the value the schema refuses', enemies((e) => e.error !== ''), from);
  assert.deepEqual([held.health, held.error], [45, 'slime.health must be at most 100, but it is 500']);
  await helpers.eventually(async () => assert.deepEqual((await report())?.diagnostics.map((d: { message: string }) => d.message), ['slime.health must be at most 100, but it is 500']), 10_000);

  // The schema changes and the file does not: the game looks at the file again and takes it.
  client.write('schemas/enemy.schema.json', schema(1000));
  const taken = await seen('the value once the schema allows it', enemies((e) => e.error === '' && e.health === 500), from);
  assert.equal(taken.held_reference, 500);
  await helpers.eventually(async () => assert.equal((await report())?.ok, true), 10_000);

  // A schema that is not JSON checks nothing, and does not take the file away from the game.
  client.write('schemas/enemy.schema.json', '{ nope');
  client.write('data/enemies.json', '{"slime":{"health":45}}');
  await seen('the file with a broken schema', enemies((e) => e.error === '' && e.health === 45), from);
  if (typeof typesBefore === 'string') client.doc.getMap('settings').set('types', typesBefore); else client.doc.getMap('settings').delete('types');
  // Leave only once the game has taken the last of this, so nothing of it arrives during the next test.
  await sleep(200);
  const last: number = (await helpers.call(server.base, 'GET', `/api/projects/${projectId}`, { cookie })).data.project.version;
  await seen('the game on the newest version', status((e) => e.version === last), from);
  await sleep(200);
});

test('cloud: a report says which commit of the game made it, and the addon states one version everywhere', { skip: !hasGodot }, async () => {
  const git = (...args: string[]): string => spawnSync('git', ['-C', project, ...args], { encoding: 'utf8' }).stdout.trim();
  client.write('data/enemies.json', '{"slime":{"health":47}}');
  const report = await helpers.eventually(async () => {
    const found = (await helpers.call(server.base, 'GET', `/api/projects/${projectId}/reports?path=data/enemies.json`, { cookie })).data.report;
    assert.equal(found?.ok, true);
    assert.equal(typeof found.labels.commit, 'string');
    return found;
  }, 10_000);
  assert.equal(report.labels.commit, git('rev-parse', '--short=12', 'HEAD'));
  assert.equal(report.labels.dirty, git('status', '--porcelain', '--untracked-files=no') !== '');
  const version = /version="([^"]+)"/.exec(readFileSync(join(project, 'addons/beeduck/plugin.cfg'), 'utf8'))![1];
  assert.equal(report.labels.plugin, version);
  client.write('data/enemies.json', '{"slime":{"health":45}}');
  await seen('the value put back', enemies((e) => e.health === 45), events.length);
});

test('offline: the game keeps the last version and says it is stale', { skip: !hasGodot }, async () => {
  let from = events.length;
  await client.close();
  await server.app.close();
  const offline = await seen('a stale status', status((e) => e.stale === true), from);
  assert.equal(offline.source, 'cloud');
  assert.match(offline.describe, /offline, using cached version/);
  assert.equal(events.slice(from).some((e) => e.kind !== 'status'), false, 'content did not change when the server went away');

  from = events.length;
  await server.start(port);
  await seen('a fresh status again', status((e) => e.stale === false), from);
  await quit();
});

test('offline start: the cache is used, not the local copy', { skip: !hasGodot }, async () => {
  await server.app.close();
  launch();
  const first = await seen('the first reading', enemies(() => true));
  assert.equal(first.health, 45, 'the cached cloud value, not 30 from the local copy');
  const state = await seen('the status', status(() => true));
  assert.equal(state.stale, true);
  assert.ok(state.version >= 1);
  await quit();
  await server.start(port);
});

test('snapshot: a named snapshot is loaded and later edits are ignored', { skip: !hasGodot }, async () => {
  assert.equal((await helpers.call(server.base, 'POST', `/api/projects/${projectId}/snapshots`, { cookie, body: { name: 'playtest-1' } })).status, 201);
  client = await helpers.connect(server.base, projectId, cookie);
  client.write('data/enemies.json', '{"slime":{"health":99}}');
  await sleep(80);
  launch({ BEEDUCK_SOURCE: 'snapshot:playtest-1' });
  await seen('the snapshot value', enemies((e) => e.health === 45));
  const state = await seen('snapshot status', status((e) => e.source === 'snapshot' && !e.stale && e.version >= 1));
  assert.match(state.describe, /snapshot playtest-1/);
  await sleep(700);
  assert.equal(events.some(enemies((e) => e.health === 99)), false);
  await quit();
});

test('local: the committed copy is used and the server is never contacted', { skip: !hasGodot }, async () => {
  launch({ BEEDUCK_SOURCE: 'local', BEEDUCK_SERVER: 'http://127.0.0.1:9' });
  await seen('the local value', enemies((e) => e.health === 30));
  const state = await seen('local status', status(() => true));
  assert.deepEqual([state.source, state.version, state.stale], ['local', 0, false]);
  await quit();
});

/** Start a game that asks for one value, with the given settings, and return what BeeDuck says about it. */
test('scripts: live only where this computer allowed them; a change swaps in while the game runs; broken text never does', { skip: !hasGodot }, async () => {
  await quit();
  client = await helpers.connect(server.base, projectId, cookie);
  const typesBefore = client.doc.getMap('settings').get('types');
  const script = (answer: string): string => `extends RefCounted\nvar kept = 0\nfunc answer():\n\treturn ${answer}\n`;
  const report = async (): Promise<any> => (await helpers.call(server.base, 'GET', `/api/projects/${projectId}/reports?path=scripts/ability.gd`, { cookie })).data.report;
  client.write('scripts/ability.gd', script('1'));
  client.setTypes(DEFAULT_TYPES);
  await sleep(200);
  const said = (check: (e: any) => boolean) => (e: any) => e.kind === 'script' && check(e);

  // A computer can still say no, and then the script never arrives.
  launch({ PROBE_SCRIPT: 'scripts/ability.gd', BEEDUCK_SCRIPTS: 'off' });
  const refused = await seen('the script on a computer that turned live scripts off', said(() => true));
  assert.deepEqual([refused.live, refused.loaded], [false, false]);
  await quit();

  // Otherwise the project's own setting is what makes its scripts live, as with any other file type.
  launch({ PROBE_SCRIPT: 'scripts/ability.gd' });
  const first = await seen('the script, live because the project says so', said((e) => e.loaded));
  assert.deepEqual([first.live, first.answer, first.error], [true, 1, '']);
  await helpers.eventually(async () => assert.equal((await report())?.ok, true), 10_000);

  // An edit: the same script object takes the new code, and an object made earlier keeps its values.
  let from = events.length;
  client.write('scripts/ability.gd', script('2'));
  const swapped = await seen('the new code', said((e) => e.answer === 2), from);
  assert.deepEqual([swapped.older_object, swapped.older_kept, swapped.error], [2, 7, '']);

  // Text that does not compile is reported with its line and never swapped in.
  from = events.length;
  client.write('scripts/ability.gd', 'extends RefCounted\nvar kept = 0\nfunc answer():\n\treturn 3 +\n');
  const held = await seen('the broken script held back', said((e) => e.error !== ''), from);
  assert.deepEqual([held.answer, held.older_object], [2, 2]);
  assert.match(held.error, /^line 4: Expected expression/);
  const failed = await helpers.eventually(async () => { const found = await report(); assert.equal(found?.ok, false); return found; }, 10_000);
  assert.equal(failed.diagnostics[0].range.start.line, 3);
  assert.match(failed.diagnostics[0].message, /^Expected expression/);

  from = events.length;
  client.write('scripts/ability.gd', script('4'));
  const mended = await seen('the mended script', said((e) => e.answer === 4), from);
  assert.deepEqual([mended.older_object, mended.error], [4, '']);
  await helpers.eventually(async () => assert.equal((await report())?.ok, true), 10_000);

  await quit();
  if (typeof typesBefore === 'string') client.doc.getMap('settings').set('types', typesBefore); else client.doc.getMap('settings').delete('types');
  client.files.delete('scripts/ability.gd');
  await sleep(200);
});

test('push: an edit reaches a game that asks only once a minute, because the server tells it', { skip: !hasGodot }, async () => {
  await quit();
  client = await helpers.connect(server.base, projectId, cookie);
  client.write('data/enemies.json', '{"slime":{"health":61}}');
  await sleep(150);
  launch({ BEEDUCK_POLL_SECONDS: '60' });
  await seen('the starting value', enemies((e) => e.health === 61));
  await sleep(600);  // the game is now waiting on the server
  let from = events.length;
  let started = Date.now();
  client.write('data/enemies.json', '{"slime":{"health":62}}');
  await seen('the edit, pushed', enemies((e) => e.health === 62), from);
  assert.ok(Date.now() - started < 3000, `arrived in ${Date.now() - started} ms without waiting for the next ask`);
  // And again: after being told once, the game goes back to waiting.
  from = events.length;
  started = Date.now();
  client.write('data/enemies.json', '{"slime":{"health":63}}');
  await seen('the second edit, pushed', enemies((e) => e.health === 63), from);
  assert.ok(Date.now() - started < 3000);
  await quit();

  // With push turned off the same game hears nothing until it asks.
  launch({ BEEDUCK_POLL_SECONDS: '60', BEEDUCK_PUSH: 'false' });
  await seen('the starting value again', enemies((e) => e.health === 63));
  await sleep(600);
  from = events.length;
  client.write('data/enemies.json', '{"slime":{"health":45}}');
  await sleep(2000);
  assert.equal(events.slice(from).some(enemies((e) => e.health === 45)), false);
  await quit();
});

async function explained(settings: Record<string, string>, path: string, key = ''): Promise<{ source: string; found: boolean; text: string }> {
  const env: Record<string, string | undefined> = { ...process.env, BEEDUCK_CACHE_DIR: mkdtempSync(join(tmpdir(), 'beeduck-explain-')), EXPLAIN_PATH: path, EXPLAIN_KEY: key };
  for (const name of ['BEEDUCK_TOKEN', 'BEEDUCK_SERVER', 'BEEDUCK_PROJECT', 'BEEDUCK_SOURCE']) delete env[name];
  const child = spawn('godot', ['--headless', '--path', project, 'res://tests/explain_probe.tscn'], { env: { ...env, ...settings }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 });
  let output = '';
  child.stdout!.on('data', (chunk: Buffer) => { output += chunk; });
  await new Promise((resolve) => child.on('exit', resolve));
  rmSync(env.BEEDUCK_CACHE_DIR!, { recursive: true, force: true });
  const line = output.split('\n').find((l) => l.startsWith('BD|'));
  assert.ok(line, `the game said nothing:\n${output}`);
  return JSON.parse(line.slice(3));
}

test('every way a value can be missing gets its own explanation', { skip: !hasGodot }, async () => {
  await quit();
  const cloud = { BEEDUCK_SERVER: server.base, BEEDUCK_PROJECT: projectId, BEEDUCK_TOKEN: token };
  client.write('data/enemies.json', '{"slime":{"health":40},"bat":{"health":12}}');
  client.write('data/broken.json', '{"oops": ');
  client.write('notes/readme.md', 'hello');
  client.write('scripts/not_pulled.gd', 'extends Node\n');
  await sleep(200);
  await helpers.call(server.base, 'POST', `/api/projects/${projectId}/snapshots`, { cookie, body: { name: 'explained' } });

  // Nothing wrong: the value is there and there is nothing to explain.
  assert.deepEqual(await explained(cloud, 'data/enemies.json', 'slime'), { source: 'cloud', found: true, text: '' });

  // Not set up. The local copy is used, and the message says what to do in the editor.
  const fresh = await explained({}, 'data/missing.json', 'slime');
  assert.equal(fresh.source, 'local');
  assert.match(fresh.text, /cannot read data\/missing\.json\. This game is not connected to a BeeDuck project yet\..*BeeDuck tab.*and choose Connect\./);
  assert.match((await explained({ BEEDUCK_PROJECT: projectId }, 'data/missing.json', 'slime')).text, new RegExp(`set to BeeDuck project ${projectId}, but no read token is saved on this computer`));
  assert.match((await explained({ BEEDUCK_SOURCE: 'local' }, 'data/missing.json', 'slime')).text, /content source is the local copy.*beeduck pull/);

  // A token names its project, so a token with no project ID saved still connects.
  assert.deepEqual(await explained({ BEEDUCK_SERVER: server.base, BEEDUCK_TOKEN: token }, 'data/enemies.json', 'slime'), { source: 'cloud', found: true, text: '' });
  assert.match((await explained({ BEEDUCK_SERVER: server.base, BEEDUCK_TOKEN: 'pasted-the-wrong-thing' }, 'data/missing.json', 'slime')).text, /does not look like a BeeDuck token/);

  // Set up, but the server cannot be used.
  assert.match((await explained({ ...cloud, BEEDUCK_SERVER: 'http://127.0.0.1:9' }, 'data/enemies2.json', 'slime')).text, /could not reach http:\/\/127\.0\.0\.1:9, and nothing was fetched earlier/);
  assert.match((await explained({ ...cloud, BEEDUCK_TOKEN: `bd_${projectId}_${'0'.repeat(48)}` }, 'data/enemies2.json', 'slime')).text, /refused the read token.*Choose Connect on the BeeDuck tab in the editor to get a new one/);
  assert.match((await explained({ ...cloud, BEEDUCK_SOURCE: 'snapshot:nope' }, 'data/enemies2.json', 'slime')).text, /no snapshot named "nope"/);

  // Connected, but the thing asked for is not there or cannot be used.
  assert.match((await explained(cloud, 'enemies.json', 'slime')).text, /no file with that path in project .*Its files: .*data\/enemies\.json/);
  assert.match((await explained({ ...cloud, BEEDUCK_SOURCE: 'snapshot:explained' }, 'enemies.json', 'slime')).text, /in snapshot "explained" of project/);
  assert.match((await explained(cloud, 'data/enemies.json', 'ghost')).text, /data\/enemies\.json has no "ghost"\. It has: slime, bat\./);
  assert.match((await explained(cloud, 'data/broken.json', 'oops')).text, /cannot use data\/broken\.json: line \d+.*No earlier version of it worked/);
  assert.match((await explained(cloud, 'notes/readme.md', 'title')).text, /is not a data file.*BeeDuck\.get_text\(\)/);
  assert.match((await explained(cloud, '', 'slime')).text, /has no path/);
  // In the project, but not loading live here (engine code, on a computer that turned live scripts off): the game reads the local copy.
  assert.match((await explained({ ...cloud, BEEDUCK_SCRIPTS: 'off' }, 'scripts/not_pulled.gd')).text, /It is in the project, but it is not a file that loads live.*beeduck pull/);
});

test('editor panel: checks the form, tests the connection, and saves the token outside project.godot', { skip: !hasGodot }, async () => {
  await quit();
  const root = mkdtempSync(join(tmpdir(), 'beeduck-dock-'));
  writeFileSync(join(root, 'beeduck.json'), JSON.stringify({ server: 'http://old.example', project: 'old', dir: 'data', live: ['json'] }));
  writeFileSync(join(root, '.gitignore'), '.godot/');
  // A server the token was never approved for: it notes everything it is sent.
  const heard: string[] = [];
  const other = createServer((req, res) => { heard.push(`${req.url} ${req.headers.authorization ?? 'no token'}`); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"version":1,"files":[]}'); });
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
  const elsewhere = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  const env = { ...process.env, BEEDUCK_DOCK_ROOT: root, DOCK_SERVER: server.base, DOCK_TOKEN: token, DOCK_OTHER: elsewhere };
  for (const name of ['BEEDUCK_TOKEN', 'BEEDUCK_SERVER', 'BEEDUCK_PROJECT', 'BEEDUCK_SOURCE']) delete (env as any)[name];
  // Not spawnSync: the server runs in this process and must keep answering.
  const child = spawn('godot', ['--headless', '--path', project, 'res://tests/dock_probe.tscn'], { env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 });
  let output = '';
  child.stdout!.on('data', (chunk: Buffer) => { output += chunk; });
  await new Promise((resolve) => child.on('exit', resolve));
  const steps: Record<string, any> = {};
  for (const line of output.split('\n')) if (line.startsWith('BD|')) { const event = JSON.parse(line.slice(3)); steps[event.step] = event; }
  try {
    assert.match(steps['no token'].message, /Paste a read token/);
    assert.match(steps['bad shape'].message, /does not look like/);
    assert.match(steps['refused'].message, /refused the token/);
    assert.equal(steps['filled'].project, projectId);
    assert.match(steps['unsaved'].message, /^Connected\. Version \d+, \d+ file\(s\)\..*Not saved yet/);
    assert.match(steps['saved'].message, /^$/);
    assert.deepEqual([steps['unsaved'].note, steps['saved'].note, steps['edited'].note], [true, false, true], 'the page says "Not saved" exactly while the form differs from what is on disk');
    assert.equal(steps['saved'].field, '', 'the token is cleared from the form after saving');
    assert.equal(steps['saved'].source, 'cloud');
    assert.deepEqual([steps['reloaded'].server, steps['reloaded'].project, steps['reloaded'].field], [server.base, projectId, '']);
    assert.match(steps['reloaded'].message, /^Connected\./);
    assert.match(steps['forgotten'].message, /Paste a read token/);
    // The token is saved with the server it was approved for, and is not sent to any other.
    assert.equal(steps['token file'].text, `${token}\nserver ${server.base}\n`);
    assert.match(steps['moved'].message, new RegExp(`name the server ${elsewhere}, but the read token on this computer was approved for ${server.base}, so it was not sent`));
    assert.deepEqual([steps['moved'].note, steps['moved back'].note], [true, false]);
    assert.match(steps['moved'].warning, /save only if you trust that server/);
    assert.deepEqual(heard, [], 'the other server heard nothing');
    assert.match(steps['plain http'].message, /Use an https:\/\/ address/);
    assert.match(steps['not an address'].message, /should look like https:\/\/beeduck\.app/);
    assert.match(steps['moved back'].message, /^Connected\./);

    assert.deepEqual(JSON.parse(readFileSync(join(root, 'beeduck.json'), 'utf8')), { server: server.base, project: projectId, dir: 'data', live: ['json'] });
    assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), '.godot/\n.beeduck-token\n');
    assert.equal(existsSync(join(root, '.beeduck-token')), false, 'forgetting removes the file');
    assert.ok(!readFileSync(join(project, 'project.godot'), 'utf8').includes(token), 'the token never reaches project.godot');
  } finally {
    other.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('editor panel: Connect opens a page, and the answer given there fills in and saves the project and a token', { skip: !hasGodot }, async () => {
  await quit();
  const root = mkdtempSync(join(tmpdir(), 'beeduck-connect-'));
  const env = { ...process.env, BEEDUCK_DOCK_ROOT: root, DOCK_SERVER: server.base };
  for (const name of ['BEEDUCK_TOKEN', 'BEEDUCK_SERVER', 'BEEDUCK_PROJECT', 'BEEDUCK_SOURCE']) delete (env as any)[name];
  const child = spawn('godot', ['--headless', '--path', project, 'res://tests/dock_connect_probe.tscn'], { env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 });
  const steps: Record<string, any> = {};
  const pages: any[] = [];
  // The person in the browser: the first time they choose this project, the second they refuse, the third they name a new one.
  const answers = [
    (code: string) => helpers.call(server.base, 'POST', '/api/link-approve', { cookie, body: { code, project: projectId } }),
    (code: string) => helpers.call(server.base, 'POST', '/api/link-deny', { cookie, body: { code } }),
    (code: string) => helpers.call(server.base, 'POST', '/api/link-approve', { cookie, body: { code, name: 'Made from the editor' } }),
  ];
  let pending = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith('BD|')) continue;
      const event = JSON.parse(line.slice(3));
      if (event.step !== 'page') { steps[event.step] = event; continue; }
      pages.push(event);
      const code = /#\/link\/([A-Z0-9]{8})$/.exec(event.url)?.[1] ?? '';
      void (async () => {
        if (pages.length === 1) seen = (await helpers.call(server.base, 'GET', `/api/link?code=${code}`, { cookie })).data;
        await answers[pages.length - 1]?.(code);
      })();
    }
  });
  let seen: any = null;
  await new Promise((resolve) => child.on('exit', resolve));
  try {
    assert.equal(steps['start'].button, 'Connect');
    assert.equal(steps['start']['by hand'], false, 'the token field is out of the way until asked for');
    // The page address and the code are shown in the editor, and the page lists the person's projects.
    assert.match(pages[0].url, new RegExp(`^${server.base}/app#/link/[A-Z0-9]{8}$`));
    assert.match(pages[0].code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(pages[0].url.endsWith(pages[0].code.replace('-', '')), true);
    assert.equal(pages[0].shown, true);
    assert.match(pages[0].note, /Check that it shows this code, choose your project there/);
    assert.equal(seen.connect, true);
    assert.ok(seen.projects.some((entry: any) => entry.id === projectId));

    assert.match(steps['chosen'].message, /^Connected to .+\. The game reads it the next time it starts\.$/);
    assert.equal(steps['chosen'].project, projectId);
    assert.equal(steps['chosen'].field, '', 'the token is not left in the form');
    assert.equal(steps['chosen']['code shown'], false);
    assert.equal(steps['chosen'].button, 'Connect to another project');
    assert.match(steps['chosen'].note, new RegExp(`connected to project ${projectId}`));
    assert.deepEqual(JSON.parse(steps['chosen'].config), { server: server.base, project: projectId, dir: 'content' });
    const saved = /^(bd_[A-Za-z0-9]+_[A-Za-z0-9]+)\nserver (.+)\n$/.exec(steps['chosen'].token)!;
    assert.equal(saved[2], server.base);
    // The token works, and is the person's own.
    assert.equal((await fetch(`${server.base}/raw/${projectId}/manifest`, { headers: { authorization: `Bearer ${saved[1]}` } })).status, 200);
    const tokens = (await helpers.call(server.base, 'GET', `/api/projects/${projectId}/tokens`, { cookie })).data.tokens as any[];
    assert.ok(tokens.some((entry) => /^Game editor/.test(entry.label)));

    // Refused: nothing changes.
    assert.match(steps['refused'].message, /refused in the browser\. Nothing was changed/);
    assert.equal(steps['refused'].token, steps['chosen'].token);
    assert.equal(steps['refused'].config, steps['chosen'].config);

    // A new project named in the browser: the game is moved to it.
    assert.match(steps['new'].message, /^Connected to Made from the editor\./);
    const made = JSON.parse(steps['new'].config).project;
    assert.notEqual(made, projectId);
    assert.ok(steps['new'].token.startsWith(`bd_${made}_`));
    assert.equal((await helpers.call(server.base, 'GET', `/api/projects/${made}`, { cookie })).data.project.name, 'Made from the editor');

    assert.match(steps['cancelled'].message, /^Cancelled\. Nothing was changed\./);
    assert.deepEqual([steps['cancelled'].disabled, steps['cancelled']['code shown']], [false, false]);
    assert.match(steps['plain http'].message, /Use an https:\/\/ address/);
    assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), '.beeduck-token\n');
    assert.ok(!readFileSync(join(project, 'project.godot'), 'utf8').includes(saved[1]), 'the token never reaches project.godot');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a token is sent only to the server it was approved for, and only encrypted or to this computer', { skip: !hasGodot }, async () => {
  const cases: [string, string, RegExp][] = [
    ['https://beeduck.app', 'https://beeduck.app', /^$/],
    ['https://BeeDuck.app:443/', 'https://beeduck.app', /^$/],
    ['http://127.0.0.1:4477', 'http://127.0.0.1:4477', /^$/],
    ['http://localhost:4477', 'http://localhost:4477', /^$/],
    ['https://evil.example', 'https://beeduck.app', /approved for https:\/\/beeduck\.app, so it was not sent/],
    ['https://beeduck.app:8443', 'https://beeduck.app', /so it was not sent/],
    ['http://127.0.0.1:4478', 'http://127.0.0.1:4477', /so it was not sent/],
    ['http://beeduck.app', 'http://beeduck.app', /not HTTPS/],
    ['http://127.0.0.1.evil.example', 'http://127.0.0.1.evil.example', /not HTTPS/],
    ['http://localhost:80@evil.example', 'http://localhost:80@evil.example', /not a server address/],
    ['https://beeduck.app@evil.example', 'https://beeduck.app', /not a server address/],
    ['https://beeduck.app/path', 'https://beeduck.app', /not a server address/],
    ['', 'https://beeduck.app', /not a server address/],
  ];
  const env = { ...process.env, CREDENTIAL_CASES: JSON.stringify(cases.map(([to, approved]) => [to, approved])), CREDENTIAL_FILE: '\n bd_a_b \nserver https://mine.example\nscripts a \n' };
  const run = spawnSync('godot', ['--headless', '--path', project, 'res://tests/credentials_probe.tscn'], { env, encoding: 'utf8', timeout: 60_000 });
  const line = run.stdout.split('\n').find((l) => l.startsWith('BD|'));
  assert.ok(line, `the probe said nothing:\n${run.stdout}`);
  const said = JSON.parse(line.slice(3));
  cases.forEach(([to, approved, expected], i) => assert.match(said.results[i], expected, `${approved} -> ${to}`));
  assert.deepEqual(said.parsed, { token: 'bd_a_b', server: 'https://mine.example' }, 'a scripts line written by addon 0.2 is ignored');
  assert.equal(said.composed, 'bd_a_b\nserver https://example.com\n');

  // The game's schema checker says the same sentences as the editor's, case for case.
  const casesPath = join(import.meta.dirname, 'schema-cases.json');
  const shaped = spawnSync('godot', ['--headless', '--path', project, 'res://tests/schema_probe.tscn'], { env: { ...process.env, SCHEMA_CASES: casesPath }, encoding: 'utf8', timeout: 60_000 });
  const shapedLine = shaped.stdout.split('\n').find((l) => l.startsWith('BD|'));
  assert.ok(shapedLine, `the schema probe said nothing:\n${shaped.stdout}\n${shaped.stderr}`);
  const shapedCases = JSON.parse(readFileSync(casesPath, 'utf8')) as { name: string; expect: string[] }[];
  (JSON.parse(shapedLine.slice(3)) as string[][]).forEach((found, i) => assert.deepEqual(found, shapedCases[i].expect, shapedCases[i].name));

  // In the game: a server that is not HTTPS gets no token, and the game says why.
  const refused = await explained({ BEEDUCK_SERVER: 'http://content.example', BEEDUCK_PROJECT: projectId, BEEDUCK_TOKEN: token }, 'data/nowhere.json', 'slime');
  assert.equal(refused.source, 'local');
  assert.match(refused.text, /http:\/\/content\.example is not HTTPS/);
});

test('talk: a conversation in the game keeps its place while the dialogue file is edited', { skip: !hasGodot }, async () => {
  await quit();
  const path = 'dialogue/gate.bdtalk';
  const text = (): string => client.files.get(path)!.toString();
  const keyOf = (line: string): string => new RegExp(`\\[([a-z0-9]{6})\\] ${line}`).exec(text())![1];
  client.write(path, '~ gate\nGuard: Halt. You have {{purse.gold}} gold.\n- A friend.\n- Leave. => END\n');
  await helpers.eventually(() => { assert.match(text(), /^~ gate\n\[[a-z0-9]{6}\] Guard: Halt/); });
  const halt = keyOf('Guard: Halt');
  launch({ PROBE_TALK: path });
  const talked = (what: string, check: (event: any) => boolean = () => true) => (event: any) => event.kind === 'talk' && event.what === what && check(event);
  const first = await seen('the first line, with the key the server wrote', talked('shown'));
  assert.deepEqual([first.key, first.speaker, first.text, first.choices, first.position], [halt, 'Guard', 'Halt. You have 12 gold.', ['A friend.', 'Leave.'], [halt]]);

  // The editor is told which line the game is on, and whose game it is.
  await helpers.eventually(() => { assert.deepEqual(client.games(), { mia: { path, key: halt, seen: [] } }); });

  // A line added above and the line itself reworded: the same place, shown again.
  let from = events.length;
  const file = client.files.get(path)!;
  client.doc.transact(() => {
    file.insert(text().indexOf('Halt.'), 'Stop! ');
    file.insert(text().indexOf('['), 'Narrator: A gate.\n');
  });
  const changed = await seen('the reworded line', talked('changed'), from);
  assert.deepEqual([changed.key, changed.text], [halt, 'Stop! Halt. You have 12 gold.']);
  assert.ok(!events.slice(from).some(talked('shown')), 'the conversation did not move');

  // Text with a problem is not taken, the game says why, and the editor is told where.
  from = events.length;
  file.insert(file.length, '=> nowhere\n$> purse.gold +\n');
  const report = async (): Promise<any> => (await helpers.call(server.base, 'GET', `/api/projects/${projectId}/reports?path=${path}`, { cookie })).data.report;
  await helpers.eventually(async () => {
    const found = await report();
    assert.equal(found?.ok, false);
    assert.deepEqual(found.diagnostics.map((d: any) => [d.range.start.line, d.message.replace(/:.*/, '')]), [[5, 'There is no label or section named nowhere in this file'], [6, 'Godot cannot read "purse.gold +"']]);
  });
  await seen('the problem as the game has it', status((e) => /line 6: There is no label or section named nowhere/.test(e.errors[path] ?? '')), from);

  // Jump to line: asked for in the editor by the person whose token the game reads with.
  from = events.length;
  const friend = keyOf('- A friend');
  const mine = (await helpers.call(server.base, 'POST', `/api/projects/${projectId}/jump`, { cookie, body: { path, key: friend } })).data;
  assert.equal(mine.games, 1, 'a game between two waits still counts as listening, and the request is kept for it');
  const jumped = await seen('the line jumped to', talked('shown'), from);
  assert.equal(jumped.key, halt, 'a choice\'s key shows the line it belongs to');
  await seen('the request, for a game with no conversation running', talked('jump', (e) => e.path === path && e.key === friend), from);

  // The line on screen is deleted: back to the line before it.
  from = events.length;
  client.doc.transact(() => {
    const at = text().indexOf('=> nowhere');
    file.delete(at, text().length - at);
    const start = text().indexOf(`[${halt}]`);
    file.delete(start, text().indexOf('\n', start) + 1 - start);
  });
  const back = await seen('the line before the deleted one', talked('shown'), from);
  assert.deepEqual([back.speaker, back.text, back.choices], ['Narrator', 'A gate.', ['A friend.', 'Leave.']]);
  await helpers.eventually(async () => { assert.equal((await report())?.ok, true); });
  await quit();
});

test('talk: variables declared in one file are used in another, shown to the editor, and set and stepped back from it', { skip: !hasGodot }, async () => {
  await quit();
  const path = 'dialogue/shop.bdtalk';
  client.write('dialogue/flags.bdtalk', 'var gold = 10\nvar met = false\n');
  client.write(path, '~ shop\nKeeper: You have {{gold}}.\nset gold -= 3\nKeeper: Now {{gold}}.\nKeeper: Only once. [once]\n$> purse.gold = 3\nKeeper: The end. {{purse.gold}}\nimport "dialogue/flags.bdtalk" as flags\n');
  const text = (): string => client.files.get(path)!.toString();
  await helpers.eventually(() => { assert.match(text(), /\[[a-z0-9]{6}\] Keeper: Now/); });
  const keyOf = (line: string): string => new RegExp(`\\[([a-z0-9]{6})\\] ${line}`).exec(text())![1];
  launch({ PROBE_TALK: path, PROBE_LOCALE: 'fr', PROBE_SHOW: '1' });
  const talked = (what: string, check: (event: any) => boolean = () => true) => (event: any) => event.kind === 'talk' && event.what === what && check(event);
  const first = await seen('the first line, with a variable another file declared', talked('shown'));
  assert.equal(first.text, 'You have 10.');
  // The editor is told what the variables hold.
  await helpers.eventually(() => { assert.deepEqual(client.games().mia, { path, key: keyOf('Keeper: You'), vars: { gold: 10, met: false }, seen: [], show: 1 }); });
  // The game asked to be shown in the editor. One of this person's is open, so the browser is not opened for another.
  assert.equal(events.some((event) => event.kind === 'editor'), false);

  // Set from the editor: the game's memory changes, and the line on screen with it.
  let from = events.length;
  const ask = (body: unknown) => helpers.call(server.base, 'POST', `/api/projects/${projectId}/ask`, { cookie, body });
  assert.equal((await ask({ set: { name: 'gold', value: 50 } })).data.games, 1);
  const changed = await seen('the line with the new value', talked('changed'), from);
  assert.equal(changed.text, 'You have 50.');
  await helpers.eventually(() => { assert.equal(client.games().mia?.vars?.gold, 50); });

  // On to another line, then Back from the editor.
  from = events.length;
  await helpers.call(server.base, 'POST', `/api/projects/${projectId}/jump`, { cookie, body: { path, key: keyOf('Keeper: Now') } });
  assert.equal((await seen('the second line', talked('shown'), from)).text, 'Now 50.');
  await helpers.eventually(() => { assert.equal(client.games().mia?.back, true); });
  from = events.length;
  await ask({ back: true });
  assert.equal((await seen('the first line again', talked('shown'), from)).text, 'You have 50.', 'a value set while a line was showing is still there when the conversation comes back to it');

  // A line marked once is taken as seen from the editor, and as not seen again: the game says so.
  await ask({ seen: { key: keyOf('Keeper: Only once'), on: true } });
  await helpers.eventually(() => { assert.deepEqual(client.games().mia?.seen, [keyOf('Keeper: Only once')]); });
  await ask({ seen: { key: keyOf('Keeper: Only once'), on: false } });
  await helpers.eventually(() => { assert.deepEqual(client.games().mia?.seen, []); });

  // Started again from the editor: the first line, and no going back past it.
  await helpers.call(server.base, 'POST', `/api/projects/${projectId}/jump`, { cookie, body: { path, key: keyOf('Keeper: Now') } });
  await helpers.eventually(() => { assert.equal(client.games().mia?.key, keyOf('Keeper: Now')); });
  from = events.length;
  await ask({ restart: { path, section: null } });
  assert.equal((await seen('the first line, started again', talked('shown'), from)).text, 'You have 50.');
  await helpers.eventually(() => { assert.equal(client.games().mia?.back, undefined); });
  // And at the start of the file, which here is under a header.
  await helpers.call(server.base, 'POST', `/api/projects/${projectId}/jump`, { cookie, body: { path, key: keyOf('Keeper: Now') } });
  await helpers.eventually(() => { assert.equal(client.games().mia?.key, keyOf('Keeper: Now')); });
  from = events.length;
  await ask({ restart: { path, section: '' } });
  assert.equal((await seen('the first line, from the start of the file', talked('shown'), from)).text, 'You have 50.');

  // A route from the editor is walked by the game itself: the set and the $> on the way are done, the line marked once is
  // seen, and only the line arrived at is shown.
  from = events.length;
  await ask({ walk: { path, target: keyOf('Keeper: The end'), start: null, acts: [{ picks: [] }, { picks: [] }, { picks: [] }] } });
  assert.equal((await seen('the line walked to', talked('shown'), from)).text, 'The end. 3');
  assert.deepEqual(events.slice(from).filter(talked('shown')).map((event) => event.text), ['The end. 3']);
  await helpers.eventually(() => { assert.deepEqual([client.games().mia?.vars?.gold, client.games().mia?.seen, client.games().mia?.walk], [47, [keyOf('Keeper: Only once')], undefined]); });
  // A route the game cannot take: it stops where it parts, and says so to the editor.
  await ask({ walk: { path, target: keyOf('Keeper: Now'), start: { section: '', picks: [] }, acts: [{ choose: keyOf('Keeper: Now'), picks: [] }] } });
  from = events.length;
  await helpers.eventually(() => { assert.match(client.games().mia?.walk?.said ?? '', /^The game went another way at "You have 47\.": the choice the route takes is not offered/); });

  // A translation table arrives: the game is in French, so the line on screen is said in French, by its key, values and all.
  from = events.length;
  client.write('lines.translation.csv', `keys,_file,en,fr,_stale\n${keyOf('Keeper: You')},${path},You have {{gold}}.,"Vous avez {{gold}}, ""ami"".",\n${keyOf('Keeper: Now')},${path},Now {{gold}}.,,\nspeaker/Keeper,,Keeper,Gardien,\n`);
  const french = await seen('the line in French', talked('changed'), from);
  assert.deepEqual([french.speaker, french.text], ['Gardien', 'Vous avez 47, "ami".']);

  // A new variable, declared while the game runs, is there at once.
  client.files.get('dialogue/flags.bdtalk')!.insert(0, 'var keys = 2\n');
  await helpers.eventually(() => { assert.equal(client.games().mia?.vars?.keys, 2); });
  await quit();
});

/** Run the addon's check scene once, as a build machine would, and collect what it said and how it ended. */
function checkOnce(settings: Record<string, string>): Promise<{ code: number | null; out: string }> {
  const env: Record<string, string | undefined> = { ...process.env, BEEDUCK_CACHE_DIR: mkdtempSync(join(tmpdir(), 'beeduck-check-')) };
  for (const name of ['BEEDUCK_TOKEN', 'BEEDUCK_SERVER', 'BEEDUCK_PROJECT', 'BEEDUCK_SOURCE', 'GITHUB_ACTIONS']) delete env[name];
  const child = spawn('godot', ['--headless', '--path', project, 'res://addons/beeduck/check.tscn'], { env: { ...env, ...settings }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 });
  let out = '';
  child.stdout!.on('data', (chunk) => { out += chunk; });
  return new Promise((resolve) => child.on('close', (code) => { rmSync(env.BEEDUCK_CACHE_DIR!, { recursive: true, force: true }); resolve({ code, out }); }));
}

test('check: one headless run checks every file, reports it, and ends with a code a build can act on', { skip: !hasGodot }, async () => {
  await quit();
  const cloud = { BEEDUCK_SERVER: server.base, BEEDUCK_PROJECT: projectId, BEEDUCK_TOKEN: token };
  const report = async (path: string): Promise<any> => (await helpers.call(server.base, 'GET', `/api/projects/${projectId}/reports?path=${path}`, { cookie })).data.report;
  const versionNow = async (): Promise<number> => (await helpers.call(server.base, 'GET', `/api/projects/${projectId}`, { cookie })).data.project.version;

  client.write('data/enemies.json', '{"slime":{"health":40}}');
  client.write('data/items.csv', 'id,name\nsword,Sword\n');
  client.write('schemas/enemy.schema.json', '{"type":"object"}'); // an earlier test leaves this one broken
  client.write('data/broken.json', '{\n  "bat": {\n    "health": \n}');
  await helpers.eventually(async () => assert.equal((await helpers.call(server.base, 'GET', `/api/projects/${projectId}/file?path=data/broken.json`, { cookie })).status, 200));
  const version = await versionNow();

  const bad = await checkOnce({ ...cloud, GITHUB_ACTIONS: 'true' });
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /^data\/broken\.json:\d+: /m, 'the problem, with its file and line');
  assert.match(bad.out, new RegExp(`^::error title=data/broken\\.json \\(version ${version}\\),line=\\d+::`, 'm'), 'and in the shape GitHub shows on the run');
  assert.match(bad.out, new RegExp(`BeeDuck check: version ${version}, \\d+ of \\d+ checked files good\\.`));
  assert.doesNotMatch(bad.out, /not reported/);
  const said = await report('data/broken.json');
  assert.deepEqual([said.ok, said.version, said.labels.plugin], [false, version, '0.5.0']);
  assert.equal((await report('data/enemies.json')).ok, true, 'files that did not change are reported too: the check is of everything');

  client.write('data/broken.json', '{"bat":{"health":12}}');
  await helpers.eventually(async () => assert.ok(await versionNow() > version));
  const good = await checkOnce(cloud);
  assert.equal(good.code, 0, good.out);
  // A build machine states the commit it checked out; the report carries that and not what git says after the import.
  assert.equal((await checkOnce({ ...cloud, BEEDUCK_COMMIT: 'abcdef0123456789abcdef', BEEDUCK_DIRTY: 'false' })).code, 0);
  const labelled = (await report('data/broken.json')).labels;
  assert.deepEqual([labelled.commit, labelled.dirty], ['abcdef012345', false]);
  assert.equal((await checkOnce({ ...cloud, BEEDUCK_COMMIT: 'not a commit; rm -rf' })).code, 0);
  assert.equal('commit' in (await report('data/broken.json')).labels, false, 'a stated commit that is not one is left out');
  assert.doesNotMatch(good.out, /::error/, 'no GitHub lines outside GitHub');
  assert.equal((await report('data/broken.json')).ok, true);

  // No check could be made: a different ending from "checked and found problems".
  const noToken = await checkOnce({ BEEDUCK_SERVER: server.base, BEEDUCK_PROJECT: projectId });
  assert.equal(noToken.code, 2, noToken.out);
  assert.match(noToken.out, /BeeDuck check could not run: .*token/);
  const wrongToken = await checkOnce({ ...cloud, BEEDUCK_TOKEN: `bd_${projectId}_${'0'.repeat(48)}`, GITHUB_ACTIONS: 'true' });
  assert.equal(wrongToken.code, 2, wrongToken.out);
  assert.match(wrongToken.out, /::error title=BeeDuck check could not run::.*refused the token/);
  const unreachable = await checkOnce({ ...cloud, BEEDUCK_SERVER: 'http://127.0.0.1:9' });
  assert.equal(unreachable.code, 2, unreachable.out);
});
