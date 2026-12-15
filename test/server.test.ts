import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import { ranged } from '../server/range.ts';
import { colorFor, lightFor } from '../shared/presence.ts';
import * as helpers from './helpers.ts';

const server = helpers.testServer();
const start = (): Promise<void> => server.start();
let app: helpers.App;
let base: string;

// A stand-in for GitHub and Google: it hands out a token for one known code and says who the token belongs to.
const people: Record<string, unknown> = {
  'gh-code': { id: 42, login: 'Octo-Cat' },
  'g-code': { sub: 'g-1', email: 'Nat.Han@example.com', email_verified: true },
  'g-unconfirmed': { sub: 'g-2', email: 'someone@example.com', email_verified: false },
};
const provider = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const reply = (status: number, value: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (req.url === '/token') {
    const form = new URLSearchParams(body);
    return reply(200, form.get('client_secret') === 'test-secret' && people[form.get('code') ?? ''] ? { access_token: `token-for-${form.get('code')}` } : { error: 'bad_verification_code' });
  }
  const person = people[(req.headers.authorization ?? '').replace('Bearer token-for-', '')];
  return person ? reply(200, person) : reply(401, {});
});

before(async () => {
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const fake = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  for (const name of ['GITHUB', 'GOOGLE']) {
    Object.assign(server.settings, { [`${name}_CLIENT_ID`]: 'test-id', [`${name}_CLIENT_SECRET`]: 'test-secret', [`${name}_AUTHORIZE_URL`]: `${fake}/authorize`, [`${name}_TOKEN_URL`]: `${fake}/token`, [`${name}_USER_URL`]: `${fake}/user` });
  }
  await start(); app = server.app; base = server.base;
});
after(async () => { await server.stop(); provider.closeAllConnections(); provider.close(); });
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(base, method, path, opts);
const signIn = (login: string) => helpers.signIn(base, login);
const connect = (projectId: string, cookie: string | null, headers?: Record<string, string>) => helpers.connect(base, projectId, cookie, headers);

let mia: string, sam: string, eve: string, projectId: string, token: string;
const { eventually } = helpers;
let waitToken = '';
/** Wait until the server serves `path` with this text (null: until it serves no such file). */
async function served(path: string, text: string | null): Promise<void> {
  waitToken ||= (await call('POST', `/api/projects/${projectId}/tokens`, { cookie: mia, body: { label: 'test waits' } })).data.token;
  await eventually(async () => {
    // Read as text: a JSON file must match to the letter, not as a parsed value.
    const got = await fetch(`${base}/raw/${projectId}/files/${path}`, { headers: { authorization: `Bearer ${waitToken}` } });
    const body = await got.text();
    if (text === null) assert.equal(got.status, 404, `${path} is still served`);
    else assert.deepEqual([got.status, body], [200, text]);
  });
}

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
  await eventually(() => assert.equal(b.files.get('dialogue/intro.txt')?.toString(), '~ start\nNathan: Hello.\n'));
  // Concurrent edits to the same file merge.
  a.files.get('dialogue/intro.txt')!.insert(0, '# from mia\n');
  const theirs = b.files.get('dialogue/intro.txt')!;
  theirs.insert(theirs.length, 'Coco: Hi from sam.\n');
  b.write('data/enemies.json', '{"slime":{"health":30}}');
  b.write('../escape.txt', 'nope');
  const merged = '# from mia\n~ start\nNathan: Hello.\nCoco: Hi from sam.\n';
  await eventually(() => {
    assert.equal(a.files.get('dialogue/intro.txt')?.toString(), merged);
    assert.equal(b.files.get('dialogue/intro.txt')?.toString(), merged);
  });
  await served('data/enemies.json', '{"slime":{"health":30}}');
  await a.close();
  await b.close();
});

test('raw files need a project token and are plain text', async () => {
  const path = `/raw/${projectId}/files/dialogue/intro.txt`;
  assert.equal((await call('GET', path)).status, 401);
  assert.equal((await call('GET', path, { cookie: mia })).status, 401, 'a session is not a token');
  assert.equal((await call('POST', `/api/projects/${projectId}/tokens`, { cookie: sam, body: { label: 'x', shared: true } })).status, 403, 'only the owner makes a token that belongs to nobody');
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
  const auth = { authorization: `Bearer ${token}` };
  const path = `/raw/${projectId}/files/dialogue/intro.txt`;
  await served('dialogue/intro.txt', '~ start\nNathan: Rewritten.\n');
  await served('data/enemies.json', null);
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
  await served('data/stats.json', '{}');
  const before = (await call('GET', `/api/projects/${projectId}`, { cookie: mia })).data.project.version;
  assert.deepEqual(await kinds(), {
    'bosses/final.enemy': ['', '', true], // nothing matches: plain text
    'data/stats.json': ['json', 'json', true],
    'dialogue/intro.txt': ['text', '', true],
    'scripts/player.gd': ['gdscript', '', true],
  });

  // A custom type: JSON underneath, whatever the file is called.
  const { DEFAULT_TYPES } = await import('../shared/filetypes.ts');
  client.setTypes([{ id: 'enemy', name: 'Enemy stats', patterns: ['*.enemy'], grammar: 'json', format: 'json' }, ...DEFAULT_TYPES]);
  await eventually(async () => assert.deepEqual((await kinds())['bosses/final.enemy'], ['enemy', 'json', true]));
  const after = (await call('GET', `/api/projects/${projectId}`, { cookie: mia })).data.project.version;
  assert.equal(after, before + 1, 'changing types makes a new version');
  assert.deepEqual((await kinds(`?version=${before}`))['bosses/final.enemy'], ['', '', true], 'old versions keep their types');

  // One file can be given a type that its name does not suggest.
  client.setFileType('dialogue/intro.txt', 'markdown');
  client.setFileType('nope.txt', 'json');
  client.setFileType('data/stats.json', 'no-such-type');
  await eventually(async () => assert.deepEqual((await kinds())['dialogue/intro.txt'], ['markdown', 'markdown', true]));
  assert.deepEqual((await kinds())['data/stats.json'], ['json', 'json', true], 'a choice of an unknown type is ignored');

  // A table that does not validate counts as the defaults.
  client.setTypes([{ id: 'Bad Id', name: 'x', patterns: ['*'], grammar: '', format: 'json' }]);
  await eventually(async () => assert.deepEqual((await kinds())['bosses/final.enemy'], ['', '', true]));
  assert.deepEqual((await kinds())['data/stats.json'], ['json', 'json', true]);
  client.doc.getMap('settings').delete('types');
  client.setFileType('dialogue/intro.txt', null);
  client.files.delete('bosses/final.enemy');
  client.files.delete('scripts/player.gd');
  client.files.delete('data/stats.json');
  await served('data/stats.json', null);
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

test('compile reports mark a file and decide the last good version', async () => {
  const auth = { authorization: `Bearer ${token}` };
  const client = await connect(projectId, mia);
  const versionNow = async (): Promise<number> => (await call('GET', `/api/projects/${projectId}`, { cookie: mia })).data.project.version;
  const entry = async (query: string): Promise<any> => {
    const manifest = (await call('GET', `/raw/${projectId}/manifest${query}`, { headers: auth })).data;
    return { ...manifest.files.find((f: any) => f.path === 'data/stats.json'), manifestVersion: manifest.version };
  };
  const report = (version: number, ok: boolean, diagnostics: unknown[] = []) =>
    call('POST', `/raw/${projectId}/reports`, { headers: auth, body: { version, labels: { engine: 'Godot 4.6', dirty: false, nonsense: 'dropped' }, files: [{ path: 'data/stats.json', ok, diagnostics }, { path: 'not/there.json', ok: false }] } });
  const status = async (): Promise<any> => (await call('GET', `/api/projects/${projectId}/reports?path=data/stats.json`, { cookie: mia })).data;

  client.write('data/stats.json', '{"a": 1}');
  await served('data/stats.json', '{"a": 1}');
  const good = await versionNow();
  assert.deepEqual(await status(), { current: good, report: null, lastGood: null }, 'nothing reported yet');
  assert.equal((await entry('?good=file')).version, good, 'a file nobody reported on is served as it is');

  assert.equal((await call('POST', `/raw/${projectId}/reports`, { cookie: mia, body: { version: good, files: [] } })).status, 401, 'reports need a token');
  assert.equal((await report(good + 50, true)).status, 400);
  const posted = await report(good, true);
  assert.deepEqual([posted.status, posted.data.recorded], [200, 1], 'a file that is not in the version is skipped');
  let now = await status();
  assert.deepEqual([now.report.ok, now.report.labels, now.lastGood], [true, { engine: 'Godot 4.6', dirty: false }, good]);

  client.write('data/stats.json', '{"a": ');
  await served('data/stats.json', '{"a": ');
  const bad = await versionNow();
  assert.equal((await status()).report, null, 'the new text has no report yet');
  assert.equal((await entry('?good=file')).version, good, 'unreported text is not served while a passed version exists');
  await report(bad, false, [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 6 } }, severity: 1, message: 'Unexpected end of file', source: 'godot' }, { message: '' }]);
  now = await status();
  assert.deepEqual([now.current, now.report.ok, now.lastGood], [bad, false, good]);
  assert.deepEqual(now.report.diagnostics, [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 6 } }, severity: 1, message: 'Unexpected end of file', source: 'godot' }]);

  const latest = await entry('');
  const perFile = await entry('?good=file');
  const whole = await entry('?good=project');
  assert.deepEqual([latest.version, perFile.version, whole.manifestVersion], [bad, good, good]);
  assert.equal(perFile.manifestVersion, bad, 'per file, the rest of the project stays current');
  assert.notEqual(perFile.sha256, latest.sha256);
  assert.deepEqual((await call('GET', `/raw/${projectId}/files/data/stats.json?version=${perFile.version}`, { headers: auth })).data, { a: 1 });
  assert.equal((await call('GET', `/raw/${projectId}/manifest?good=maybe`, { headers: auth })).status, 400);

  // The same reporter changing its mind replaces its report.
  await report(bad, true);
  assert.equal((await entry('?good=file')).version, bad);
  client.files.delete('data/stats.json');
  await served('data/stats.json', null);
  await client.close();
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

/** Go through sign-in with a provider as a browser would, answering as the stand-in provider does for `code`. */
async function signInWith(name: string, code: string, tamper = false): Promise<{ location: string | null; cookie: string | null }> {
  const sent = await fetch(`${base}/auth/${name}`, { redirect: 'manual' });
  assert.equal(sent.status, 302);
  const to = new URL(sent.headers.get('location')!);
  assert.ok(to.pathname === '/authorize' && to.searchParams.get('client_id') === 'test-id' && to.searchParams.get('redirect_uri')!.endsWith(`/auth/${name}/callback`));
  const state = to.searchParams.get('state')!;
  const stateCookie = sent.headers.getSetCookie().find((cookie) => cookie.startsWith('bd_oauth='))!;
  assert.match(stateCookie, /HttpOnly; SameSite=Lax/);
  const back = await fetch(`${base}/auth/${name}/callback?code=${code}&state=${tamper ? 'f'.repeat(32) : state}`, { redirect: 'manual', headers: { cookie: stateCookie.split(';')[0] } });
  assert.equal(back.status, 302);
  return { location: back.headers.get('location'), cookie: back.headers.getSetCookie().find((cookie) => cookie.startsWith('bd_session=') )?.split(';')[0] ?? null };
}

test('sign-in with GitHub and Google makes one account per person', async () => {
  assert.deepEqual((await call('GET', '/api/me')).data.providers, ['github', 'google']);
  const first = await signInWith('github', 'gh-code');
  assert.equal(first.location, '/app');
  assert.equal((await call('GET', '/api/me', { cookie: first.cookie! })).data.user.login, 'octo-cat');
  const again = await signInWith('github', 'gh-code');
  assert.deepEqual((await call('GET', '/api/me', { cookie: again.cookie! })).data.user, (await call('GET', '/api/me', { cookie: first.cookie! })).data.user, 'the same person gets the same account');

  // Someone already has the name Google would have given: the newcomer gets the next free one.
  await signIn('nat-han');
  const google = await signInWith('google', 'g-code');
  assert.equal((await call('GET', '/api/me', { cookie: google.cookie! })).data.user.login, 'nat-han-2');
});

test('sign-in refuses a reply it did not ask for, an unknown code and an unconfirmed address', async () => {
  assert.deepEqual(await signInWith('github', 'gh-code', true), { location: '/app?signin=failed', cookie: null });
  assert.deepEqual(await signInWith('github', 'made-up'), { location: '/app?signin=failed', cookie: null });
  assert.deepEqual(await signInWith('google', 'g-unconfirmed'), { location: '/app?signin=failed', cookie: null });
  assert.equal((await fetch(`${base}/auth/github/callback?code=gh-code&state=${'a'.repeat(32)}`, { redirect: 'manual' })).headers.get('location'), '/app?signin=failed', 'no cookie from this browser');
  assert.equal((await fetch(`${base}/auth/gitlab`, { redirect: 'manual' })).status, 404);
});

test('a caret cannot carry another member\'s name', async () => {
  const a = await connect(projectId, sam);
  const closed = new Promise<number>((resolve) => a.ws.on('close', (code: number) => resolve(code)));
  const awareness = new awarenessProtocol.Awareness(a.doc);
  awareness.setLocalStateField('user', { name: 'mia' });
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness, [a.doc.clientID]));
  a.ws.send(encoding.toUint8Array(encoder));
  assert.equal(await closed, 1008);
  awareness.destroy();
});

test('presence that is not a person\'s own is refused before anyone else sees it', async () => {
  const watcher = await connect(projectId, mia);
  const seen: string[] = [];
  watcher.ws.on('message', (data: ArrayBuffer) => { if (new Uint8Array(data)[0] === 1) seen.push(Buffer.from(data).toString('latin1')); });
  const watching = new awarenessProtocol.Awareness(watcher.doc);
  const say = (ws: { send(data: Uint8Array): void }, awareness: awarenessProtocol.Awareness, ids: number[]): void => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness, ids));
    ws.send(encoding.toUint8Array(encoder));
  };
  watching.setLocalState({ user: { name: 'mia', color: colorFor('mia'), colorLight: lightFor('mia') }, cell: { path: 'data/items.csv', row: 1, column: 2 } });
  say(watcher.ws, watching, [watcher.doc.clientID]);

  const bad: Record<string, unknown>[] = [
    { user: { name: 'sam', color: 'red; background: url(https://elsewhere.example/MARK)' } },
    { user: { name: 'sam', color: colorFor('sam'), colorLight: 'MARK' } },
    { user: { name: 'sam', color: colorFor('mia') } },
    { user: { name: 'sam', extra: 'MARK' } },
    { user: { name: 'sam' }, banner: 'MARK' },
    { user: { name: 'sam' }, cell: { path: 'x'.repeat(201), row: 0, column: 0 } },
    { user: { name: 'sam' }, cell: { path: 'MARK', row: -1, column: 0 } },
    { user: { name: 'sam' }, cursor: { anchor: 'MARK', head: {} } },
  ];
  for (const state of bad) {
    const peer = await connect(projectId, sam);
    const closed = new Promise<number>((resolve) => peer.ws.on('close', (code: number) => resolve(code)));
    const awareness = new awarenessProtocol.Awareness(peer.doc);
    awareness.setLocalState(state);
    say(peer.ws, awareness, [peer.doc.clientID]);
    assert.equal(await closed, 1008, JSON.stringify(state));
    awareness.destroy();
  }
  // Nor may anyone speak under the number of someone else's caret.
  const thief = await connect(projectId, sam);
  const stolen = new Promise<number>((resolve) => thief.ws.on('close', (code: number) => resolve(code)));
  const inner = encoding.createEncoder();
  encoding.writeVarUint(inner, 1);
  encoding.writeVarUint(inner, watcher.doc.clientID);
  encoding.writeVarUint(inner, 99);
  encoding.writeVarString(inner, 'null');
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint8Array(encoder, encoding.toUint8Array(inner));
  thief.ws.send(encoding.toUint8Array(encoder));
  assert.equal(await stolen, 1008);

  // An honest one is passed on as it was sent.
  const honest = await connect(projectId, sam);
  const mine = new awarenessProtocol.Awareness(honest.doc);
  mine.setLocalState({ user: { name: 'sam', color: colorFor('sam'), colorLight: lightFor('sam') }, cursor: null, cell: null });
  say(honest.ws, mine, [honest.doc.clientID]);
  await eventually(() => assert.ok(seen.some((message) => message.includes(colorFor('sam')))));
  // The usual client also sends back what it was told about others. That changes nothing and costs it nothing.
  const echoed = new Promise<string>((resolve) => { honest.ws.on('close', () => resolve('closed')); setTimeout(() => resolve('open'), 300); });
  say(honest.ws, watching, [watcher.doc.clientID]);
  assert.equal(await echoed, 'open');
  assert.equal(seen.some((message) => message.includes('MARK') || message.includes('x'.repeat(50))), false, 'nothing refused reached the other person');
  assert.equal(watcher.ws.readyState, 1, 'whose own caret is still theirs');
  for (const made of [watching, mine]) made.destroy();
  await Promise.all([watcher.close(), honest.close()]);
});

test('members can be removed, and lose their live connection', async () => {
  const live = await connect(projectId, sam);
  const closed = new Promise<number>((resolve) => live.ws.on('close', (code: number) => resolve(code)));
  assert.equal((await call('DELETE', `/api/projects/${projectId}/members/mia`, { cookie: sam })).status, 403, 'a member cannot remove someone else');
  assert.equal((await call('DELETE', `/api/projects/${projectId}/members/mia`, { cookie: mia })).status, 400, 'the owner stays');
  assert.equal((await call('DELETE', `/api/projects/${projectId}/members/sam`, { cookie: mia })).status, 200);
  assert.equal(await closed, 1008);
  assert.equal((await call('GET', `/api/projects/${projectId}`, { cookie: sam })).status, 404);
  await assert.rejects(connect(projectId, sam), /refused 404/);
  assert.equal((await call('POST', `/api/projects/${projectId}/members`, { cookie: mia, body: { login: 'sam' } })).status, 200);
});

test('a viewer reads everything and changes nothing', async () => {
  const made = (await call('POST', '/api/projects', { cookie: mia, body: { name: 'Look, do not touch' } })).data.project.id;
  const spare = (await call('POST', `/api/projects/${made}/tokens`, { cookie: mia, body: { label: 'game' } })).data.token;
  const file = async (path: string): Promise<[number, string]> => {
    const got = await fetch(`${base}/raw/${made}/files/${path}`, { headers: { authorization: `Bearer ${spare}` } });
    return [got.status, await got.text()];
  };
  assert.equal((await call('POST', `/api/projects/${made}/members`, { cookie: mia, body: { login: 'eve', role: 'boss' } })).status, 400);
  assert.equal((await call('POST', `/api/projects/${made}/members`, { cookie: mia, body: { login: 'eve', role: 'viewer' } })).status, 200);
  const seen = (await call('GET', `/api/projects/${made}`, { cookie: eve })).data;
  assert.deepEqual([seen.canEdit, seen.isOwner, seen.members.find((m: { login: string }) => m.login === 'eve').role], [false, false, 'viewer']);
  assert.equal((await call('GET', `/api/projects/${made}`, { cookie: mia })).data.canEdit, true);

  const owner = await connect(made, mia);
  owner.write('notes.txt', 'from the owner');
  await eventually(async () => assert.deepEqual(await file('notes.txt'), [200, 'from the owner']));

  // The viewer receives the files and later edits, but what they write stays on their side.
  const viewer = await connect(made, eve);
  assert.equal(viewer.files.get('notes.txt')?.toString(), 'from the owner');
  viewer.write('notes.txt', 'from the viewer');
  viewer.write('sneaked.txt', 'in');
  viewer.setTypes([]);
  // The same changes sent by hand, with the message's numbers written every way the decoder accepts.
  const widths = (n: number): number[][] => [[n], [0x80 | n, 0x00], [0x80 | n, 0x80, 0x00]];
  let forged = 0;
  for (const family of widths(0)) {
    for (const operation of [...widths(1), ...widths(2)]) {
      const scratch = new Y.Doc();
      scratch.getMap('files').set(`forged-${forged++}.txt`, new Y.Text('in'));
      const encoder = encoding.createEncoder();
      for (const byte of [...family, ...operation]) encoding.writeUint8(encoder, byte);
      encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(scratch));
      viewer.ws.send(encoding.toUint8Array(encoder));
    }
  }
  assert.equal(forged, 18);
  owner.write('second.txt', 'after the viewer tried');
  await eventually(async () => assert.deepEqual(await file('second.txt'), [200, 'after the viewer tried']));
  assert.deepEqual(await file('notes.txt'), [200, 'from the owner']);
  assert.equal((await file('sneaked.txt'))[0], 404);
  assert.equal(owner.files.has('sneaked.txt'), false);
  assert.deepEqual([...owner.files.keys()].sort(), ['notes.txt', 'second.txt'], 'nothing forged arrived');
  assert.equal(viewer.ws.readyState, 1, 'the viewer is still connected and reading');
  const fresh = await connect(made, mia);
  assert.deepEqual([...fresh.files.keys()].sort(), ['notes.txt', 'second.txt'], 'nothing forged was stored');
  await fresh.close();
  assert.equal((await file('forged-0.txt'))[0], 404);
  await eventually(() => assert.equal(viewer.files.get('second.txt')?.toString(), 'after the viewer tried'));
  const history = (await call('GET', `/api/projects/${made}/history`, { cookie: eve })).data;
  assert.ok(JSON.stringify(history).includes('mia') && !JSON.stringify(history).includes('eve'), 'the viewer is nobody\'s author');

  // Reading through the site works; the things that change the project do not.
  assert.equal((await call('GET', `/api/projects/${made}/file?path=notes.txt`, { cookie: eve })).status, 200);
  assert.equal((await call('POST', `/api/projects/${made}/snapshots`, { cookie: eve, body: { name: 'mine' } })).status, 403);
  assert.equal((await call('PATCH', `/api/projects/${made}/members/eve`, { cookie: eve, body: { role: 'editor' } })).status, 403);
  assert.equal((await call('PATCH', `/api/projects/${made}`, { cookie: eve, body: { name: 'Mine' } })).status, 403);

  // Made an editor, their open connection ends, and the next one can write.
  const closed = new Promise<number>((resolve) => viewer.ws.on('close', (code: number) => resolve(code)));
  assert.equal((await call('PATCH', `/api/projects/${made}/members/eve`, { cookie: mia, body: {} })).status, 400);
  assert.equal((await call('PATCH', `/api/projects/${made}/members/mia`, { cookie: mia, body: { role: 'viewer' } })).status, 400, 'the owner always edits');
  assert.equal((await call('PATCH', `/api/projects/${made}/members/eve`, { cookie: mia, body: { role: 'editor' } })).status, 200);
  assert.equal(await closed, 1008);
  const editor = await connect(made, eve);
  editor.write('allowed.txt', 'now it counts');
  await eventually(async () => assert.deepEqual(await file('allowed.txt'), [200, 'now it counts']));
  assert.equal((await call('POST', `/api/projects/${made}/snapshots`, { cookie: eve, body: { name: 'mine' } })).status, 201);
  await Promise.all([owner.close(), editor.close()]);
  await call('DELETE', `/api/projects/${made}`, { cookie: mia });
});

test('signing out ends that sign-in\'s live connections and no other', async () => {
  const made = (await call('POST', '/api/projects', { cookie: mia, body: { name: 'Two tabs' } })).data.project.id;
  const [laptop, phone] = [await signIn('mia'), await signIn('mia')];
  const [a, b, watcher] = [await connect(made, laptop), await connect(made, phone), await connect(made, mia)];
  const closed = new Promise<number>((resolve) => a.ws.on('close', (code: number) => resolve(code)));
  assert.equal((await call('POST', '/api/logout', { cookie: laptop })).status, 200);
  assert.equal(await closed, 1008);
  // The other sign-in still sends and receives; the ended one does neither.
  b.write('kept.txt', 'from the phone');
  await eventually(() => assert.equal(watcher.files.get('kept.txt')?.toString(), 'from the phone'));
  watcher.write('later.txt', 'after the sign-out');
  await eventually(() => assert.equal(b.files.get('later.txt')?.toString(), 'after the sign-out'));
  assert.equal(a.files.has('kept.txt') || a.files.has('later.txt'), false);
  assert.equal(b.ws.readyState, 1);
  await assert.rejects(connect(made, laptop), /refused 401/);
  await Promise.all([b.close(), watcher.close()]);
  await call('DELETE', `/api/projects/${made}`, { cookie: mia });
});

test('the owner can rename a project; the ID and tokens stay as they were', async () => {
  const made = (await call('POST', '/api/projects', { cookie: mia, body: { name: 'Working title' } })).data.project.id;
  await call('POST', `/api/projects/${made}/members`, { cookie: mia, body: { login: 'sam' } });
  const token = (await call('POST', `/api/projects/${made}/tokens`, { cookie: mia, body: { label: 'game' } })).data.token;
  assert.equal((await call('PATCH', `/api/projects/${made}`, { cookie: sam, body: { name: 'Mine now' } })).status, 403);
  assert.equal((await call('PATCH', `/api/projects/${made}`, { cookie: mia, body: { name: '   ' } })).status, 400);
  assert.equal((await call('PATCH', `/api/projects/${made}`, { cookie: mia, body: { name: 'x'.repeat(81) } })).status, 400);
  assert.equal((await call('PATCH', `/api/projects/${made}`, { cookie: mia, body: { name: ' Slime Quest ' } })).data.name, 'Slime Quest');
  assert.equal((await call('GET', `/api/projects/${made}`, { cookie: sam })).data.project.name, 'Slime Quest');
  assert.equal((await call('GET', `/raw/${made}/manifest`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
  await call('DELETE', `/api/projects/${made}`, { cookie: mia });
});

test('only the owner can delete a project, and nothing of it is left', async () => {
  const made = (await call('POST', '/api/projects', { cookie: mia, body: { name: 'Throwaway' } })).data.project.id;
  await call('POST', `/api/projects/${made}/members`, { cookie: mia, body: { login: 'sam' } });
  const spare = (await call('POST', `/api/projects/${made}/tokens`, { cookie: mia, body: { label: 'game' } })).data.token;
  const live = await connect(made, mia);
  live.write('notes.txt', 'soon gone');
  await eventually(async () => assert.equal((await call('GET', `/raw/${made}/files/notes.txt`, { headers: { authorization: `Bearer ${spare}` } })).status, 200));
  assert.equal((await call('DELETE', `/api/projects/${made}`, { cookie: sam })).status, 403);
  assert.equal((await call('DELETE', `/api/projects/${made}`, { cookie: mia })).status, 200);
  assert.equal((await call('GET', `/api/projects/${made}`, { cookie: mia })).status, 404);
  assert.equal((await call('GET', `/raw/${made}/files/notes.txt`, { headers: { authorization: `Bearer ${spare}` } })).status, 401);
  await assert.rejects(connect(made, mia), /refused 404/);
});

test('part of a file can be asked for, as video players do', () => {
  const body = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const part = (range: string | null) => { const res = ranged(body, range, {}); return [res.status, res.headers.get('content-range')]; };
  assert.deepEqual(part(null), [200, null]);
  assert.deepEqual(part('bytes=2-5'), [206, 'bytes 2-5/10']);
  assert.deepEqual(part('bytes=7-'), [206, 'bytes 7-9/10']);
  assert.deepEqual(part('bytes=-3'), [206, 'bytes 7-9/10']);
  assert.deepEqual(part('bytes=4-99'), [206, 'bytes 4-9/10']);
  assert.deepEqual(part('bytes=12-'), [416, 'bytes */10']);
});

test('requests larger than the limit are refused', async () => {
  const res = await call('POST', '/api/projects', { cookie: mia, body: { name: 'x'.repeat(70_000) } });
  assert.equal(res.status, 413);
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

test('deleting an account removes its projects, its memberships and its sessions', async () => {
  const leaver = await helpers.signIn(base, 'leaver');
  const owned = (await call('POST', '/api/projects', { cookie: leaver, body: { name: 'Leaving soon' } })).data.project.id;
  const spare = (await call('POST', `/api/projects/${owned}/tokens`, { cookie: leaver, body: { label: 'game' } })).data.token;
  await call('POST', `/api/projects/${owned}/members`, { cookie: leaver, body: { login: 'mia' } });
  const shared = (await call('POST', '/api/projects', { cookie: mia, body: { name: 'Stays' } })).data.project.id;
  await call('POST', `/api/projects/${shared}/members`, { cookie: mia, body: { login: 'leaver' } });
  const live = await connect(shared, leaver);
  const closed = new Promise<number>((resolve) => live.ws.on('close', (code: number) => resolve(code)));

  assert.equal((await call('DELETE', '/api/me')).status, 401);
  const gone = await call('DELETE', '/api/me', { cookie: leaver });
  assert.deepEqual([gone.status, gone.data.projectsDeleted], [200, 1]);
  assert.equal((await call('GET', '/api/me', { cookie: leaver })).data.user, null, 'the session no longer works');
  assert.equal((await call('GET', `/api/projects/${owned}`, { cookie: mia })).status, 404, 'a project the account owned is gone, for its members too');
  assert.equal((await call('GET', `/raw/${owned}/manifest`, { headers: { authorization: `Bearer ${spare}` } })).status, 401, 'and so are its tokens');
  const stays = await call('GET', `/api/projects/${shared}`, { cookie: mia });
  assert.equal(stays.status, 200, "someone else's project is untouched");
  assert.equal(JSON.stringify(stays.data).includes('leaver'), false, 'but the account is no longer a member of it');
  assert.equal(await closed, 1008, 'an open connection is closed');
  await call('DELETE', `/api/projects/${shared}`, { cookie: mia });
});

test('raw requests are rate limited per token', async () => {
  const auth = { authorization: `Bearer ${token}` };
  const statuses = await Promise.all(Array.from({ length: 180 }, () => call('GET', `/raw/${projectId}/manifest`, { headers: auth }).then((r) => r.status)));
  assert.ok(statuses.includes(429));
});

test('a game takes every file live but the ones the engine loads itself', async () => {
  const { takenLive } = await import('../shared/filetypes.ts');
  assert.deepEqual(['notes', 'a/b.gd', 'x.weird', 'data/items.csv'].map(takenLive), [true, true, true, true]);
  assert.deepEqual(['main.tscn', 'a/Player.cs', 'fx/glow.gdshader', 'theme.TRES', 'a.b/c.res'].map(takenLive), [false, false, false, false, false]);
});
