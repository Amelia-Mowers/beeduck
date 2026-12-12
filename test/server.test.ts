import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import * as helpers from './helpers.ts';

const server = helpers.testServer();
const start = (): Promise<void> => server.start();
let app: helpers.App;
let base: string;
before(async () => { await start(); app = server.app; base = server.base; });
after(server.stop);
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(base, method, path, opts);
const signIn = (login: string) => helpers.signIn(base, login);
const connect = (projectId: string, cookie: string | null, headers?: Record<string, string>) => helpers.connect(base, projectId, cookie, headers);

let mia: string, sam: string, eve: string, projectId: string, token: string;

test('accounts and projects', async () => {
  assert.equal((await call('GET', '/api/projects')).status, 401);
  assert.equal((await call('POST', '/api/dev-login', { body: { login: 'Not Valid!' } })).status, 400);
  [mia, sam, eve] = await Promise.all([signIn('mia'), signIn('sam'), signIn('eve')]);
  const created = await call('POST', '/api/projects', { cookie: mia, body: { name: 'Jam game' } });
  assert.equal(created.status, 201);
  projectId = created.data.project.id;
  assert.equal((await call('GET', `/api/projects/${projectId}`, { cookie: sam })).status, 404, 'projects are private');
  assert.equal((await call('POST', `/api/projects/${projectId}/members`, { cookie: sam, body: { login: 'sam' } })).status, 404);
  assert.equal((await call('POST', `/api/projects/${projectId}/members`, { cookie: mia, body: { login: 'sam' } })).status, 200);
  assert.equal((await call('GET', `/api/projects/${projectId}`, { cookie: sam })).data.members.length, 2);
});

test('cross-site requests are refused', async () => {
  const res = await call('POST', '/api/projects', { cookie: mia, body: { name: 'x' }, headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
  await assert.rejects(connect(projectId, mia, { origin: 'https://evil.example' }), /refused 403/);
});

test('sync needs a signed-in member', async () => {
  await assert.rejects(connect(projectId, null), /refused 401/);
  await assert.rejects(connect(projectId, eve), /refused 404/);
});

test('two people edit one project live', async () => {
  const a = await connect(projectId, mia);
  const b = await connect(projectId, sam);
  a.write('dialogue/intro.txt', '~ start\nNathan: Hello.\n');
  await sleep(50);
  assert.equal(b.files.get('dialogue/intro.txt')?.toString(), '~ start\nNathan: Hello.\n');
  // Concurrent edits to the same file merge.
  a.files.get('dialogue/intro.txt')!.insert(0, '# from mia\n');
  const theirs = b.files.get('dialogue/intro.txt')!;
  theirs.insert(theirs.length, 'Coco: Hi from sam.\n');
  b.write('data/enemies.json', '{"slime":{"health":30}}');
  b.write('../escape.txt', 'nope');
  await sleep(100);
  const merged = '# from mia\n~ start\nNathan: Hello.\nCoco: Hi from sam.\n';
  assert.equal(a.files.get('dialogue/intro.txt')?.toString(), merged);
  assert.equal(b.files.get('dialogue/intro.txt')?.toString(), merged);
  await a.close();
  await b.close();
});

test('raw files need a project token and are plain text', async () => {
  const path = `/raw/${projectId}/files/dialogue/intro.txt`;
  assert.equal((await call('GET', path)).status, 401);
  assert.equal((await call('GET', path, { cookie: mia })).status, 401, 'a session is not a token');
  assert.equal((await call('POST', `/api/projects/${projectId}/tokens`, { cookie: sam, body: { label: 'x' } })).status, 403);
  token = (await call('POST', `/api/projects/${projectId}/tokens`, { cookie: mia, body: { label: 'godot' } })).data.token;
  const auth = { authorization: `Bearer ${token}` };
  const res = await call('GET', path, { headers: auth });
  assert.equal(res.status, 200);
  assert.equal(res.data, '# from mia\n~ start\nNathan: Hello.\nCoco: Hi from sam.\n');
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await call('GET', `/raw/${projectId}/files/..%2Fescape.txt`, { headers: auth })).status, 404);
  assert.equal((await call('GET', `/raw/${projectId}/files/nope.txt`, { headers: auth })).status, 404);

  const manifest = (await call('GET', `/raw/${projectId}/manifest`, { headers: auth })).data;
  assert.deepEqual(manifest.files.map((f: any) => f.path), ['data/enemies.json', 'dialogue/intro.txt']);

  const other = (await call('POST', '/api/projects', { cookie: sam, body: { name: 'Other' } })).data.project.id;
  assert.equal((await call('GET', `/raw/${other}/manifest`, { headers: auth })).status, 401, 'tokens are per project');
});

test('history, authors, snapshots and old versions', async () => {
  const history = (await call('GET', `/api/projects/${projectId}/history?path=dialogue/intro.txt`, { cookie: mia })).data.history;
  assert.ok(history.length >= 1);
  assert.ok(history.flatMap((h: any) => h.authors).includes('mia'));
  const first = history.at(-1).version;

  const snap = await call('POST', `/api/projects/${projectId}/snapshots`, { cookie: sam, body: { name: 'playtest-1' } });
  assert.equal(snap.status, 201);
  assert.equal((await call('POST', `/api/projects/${projectId}/snapshots`, { cookie: sam, body: { name: 'playtest-1' } })).status, 409);

  const a = await connect(projectId, mia);
  a.write('dialogue/intro.txt', '~ start\nNathan: Rewritten.\n');
  a.files.delete('data/enemies.json');
  await sleep(100);
  const auth = { authorization: `Bearer ${token}` };
  const path = `/raw/${projectId}/files/dialogue/intro.txt`;
  assert.equal((await call('GET', path, { headers: auth })).data, '~ start\nNathan: Rewritten.\n');
  assert.match((await call('GET', `${path}?snapshot=playtest-1`, { headers: auth })).data, /Coco: Hi from sam/);
  assert.equal((await call('GET', `${path}?version=${first}`, { headers: auth })).data, '~ start\nNathan: Hello.\n');
  assert.equal((await call('GET', `${path}?version=9999`, { headers: auth })).status, 404);
  assert.equal((await call('GET', `/raw/${projectId}/files/data/enemies.json`, { headers: auth })).status, 404, 'deleted now');
  assert.equal((await call('GET', `/raw/${projectId}/files/data/enemies.json?snapshot=playtest-1`, { headers: auth })).status, 200, 'still in the snapshot');
  await a.close();
});

test('file types are a project setting, versioned, and travel in the manifest', async () => {
  const auth = { authorization: `Bearer ${token}` };
  const kinds = async (query = ''): Promise<Record<string, unknown>> => {
    const manifest = (await call('GET', `/raw/${projectId}/manifest${query}`, { headers: auth })).data;
    return Object.fromEntries(manifest.files.map((f: any) => [f.path, [f.type, f.format, f.live]]));
  };
  const client = await connect(projectId, mia);
  client.write('bosses/final.enemy', '{"health": 900}');
  client.write('scripts/player.gd', 'extends Node\n');
  client.write('data/stats.json', '{}');
  await sleep(80);
  const before = (await call('GET', `/api/projects/${projectId}`, { cookie: mia })).data.project.version;
  assert.deepEqual(await kinds(), {
    'bosses/final.enemy': ['', '', false], // nothing matches: plain text, not live
    'data/stats.json': ['json', 'json', true],
    'dialogue/intro.txt': ['text', '', true],
    'scripts/player.gd': ['gdscript', '', false],
  });

  // A custom type: JSON underneath, whatever the file is called.
  const { DEFAULT_TYPES } = await import('../shared/filetypes.ts');
  client.setTypes([{ id: 'enemy', name: 'Enemy stats', patterns: ['*.enemy'], grammar: 'json', format: 'json', live: true }, ...DEFAULT_TYPES]);
  await sleep(80);
  assert.deepEqual((await kinds())['bosses/final.enemy'], ['enemy', 'json', true]);
  const after = (await call('GET', `/api/projects/${projectId}`, { cookie: mia })).data.project.version;
  assert.equal(after, before + 1, 'changing types makes a new version');
  assert.deepEqual((await kinds(`?version=${before}`))['bosses/final.enemy'], ['', '', false], 'old versions keep their types');

  // One file can be given a type that its name does not suggest.
  client.setFileType('dialogue/intro.txt', 'markdown');
  client.setFileType('nope.txt', 'json');
  client.setFileType('data/stats.json', 'no-such-type');
  await sleep(80);
  assert.deepEqual((await kinds())['dialogue/intro.txt'], ['markdown', '', true]);
  assert.deepEqual((await kinds())['data/stats.json'], ['json', 'json', true], 'a choice of an unknown type is ignored');

  // A table that does not validate counts as the defaults.
  client.setTypes([{ id: 'Bad Id', name: 'x', patterns: ['*'], grammar: '', format: 'json', live: true }]);
  await sleep(80);
  assert.deepEqual((await kinds())['bosses/final.enemy'], ['', '', false]);
  assert.deepEqual((await kinds())['data/stats.json'], ['json', 'json', true]);
  client.doc.getMap('settings').delete('types');
  client.setFileType('dialogue/intro.txt', null);
  client.files.delete('bosses/final.enemy');
  client.files.delete('scripts/player.gd');
  client.files.delete('data/stats.json');
  await sleep(80);
  await client.close();
});

test('patterns match names or whole paths', async () => {
  const { matches, typeFor, DEFAULT_TYPES, PLAIN } = await import('../shared/filetypes.ts');
  assert.ok(matches('*.json', 'data/enemies.json'));
  assert.ok(!matches('*.json', 'data/enemies.json5'));
  assert.ok(matches('enemies/*.txt', 'enemies/slime.txt'));
  assert.ok(!matches('enemies/*.txt', 'enemies/deep/slime.txt'));
  assert.ok(matches('enemies/**', 'enemies/deep/slime.txt'));
  assert.ok(matches('**/stats.txt', 'stats.txt'));
  assert.ok(matches('**/stats.txt', 'a/b/stats.txt'));
  assert.ok(!matches('a.b', 'aXb'));
  assert.equal(typeFor('x.unknown', { types: DEFAULT_TYPES, overrides: {} }), PLAIN);
  assert.equal(typeFor('x.unknown', { types: DEFAULT_TYPES, overrides: { 'x.unknown': 'csv' } }).format, 'csv');
});

test('export is a zip of the current files', async () => {
  const res = await fetch(`${base}/api/projects/${projectId}/export.zip`, { headers: { cookie: mia } });
  assert.equal(res.status, 200);
  const body = Buffer.from(await res.arrayBuffer());
  assert.equal(body.readUInt32LE(0), 0x04034b50);
  assert.ok(body.includes('dialogue/intro.txt'));
  assert.ok(body.includes('Nathan: Rewritten.'));
  assert.ok(!body.includes('enemies.json'));
  assert.equal((await fetch(`${base}/api/projects/${projectId}/export.zip`, { headers: { cookie: eve } })).status, 404);
});

test('content survives a restart', async () => {
  await app.close();
  await start();
  app = server.app;
  base = server.base;
  const a = await connect(projectId, mia);
  assert.equal(a.files.get('dialogue/intro.txt')?.toString(), '~ start\nNathan: Rewritten.\n');
  assert.equal(a.files.has('data/enemies.json'), false);
  await a.close();
  const res = await call('GET', `/raw/${projectId}/files/dialogue/intro.txt`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.data, '~ start\nNathan: Rewritten.\n');
});

test('raw requests are rate limited per token', async () => {
  const auth = { authorization: `Bearer ${token}` };
  const statuses = await Promise.all(Array.from({ length: 60 }, () => call('GET', `/raw/${projectId}/manifest`, { headers: auth }).then((r) => r.status)));
  assert.ok(statuses.includes(429));
});
