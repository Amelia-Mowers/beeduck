// The per-address request limit, the health check, and the message sent to
// the operator when a request fails unexpectedly.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { alerter, rateLimiter } from '../server/guard.ts';
import * as helpers from './helpers.ts';

// A stand-in for the operator's chat webhook: it keeps what it is sent.
const received: string[] = [];
const webhook = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  received.push(JSON.parse(body).content);
  res.writeHead(204).end();
});

const ADMIN_KEY = 'a-test-key-that-is-long-enough-to-count-0123';
const server = helpers.testServer(150, { BEEDUCK_ADMIN_KEY: ADMIN_KEY });
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(server.base, method, path, opts);

before(async () => {
  await new Promise<void>((resolve) => webhook.listen(0, '127.0.0.1', resolve));
  server.settings.BEEDUCK_RATE_LIMIT = '40';
  server.settings.BEEDUCK_ALERT_WEBHOOK = `http://127.0.0.1:${(webhook.address() as AddressInfo).port}/hook`;
  await server.start();
});
after(async () => { await server.stop(); webhook.close(); });

test('the limiter counts per key and starts again each minute', () => {
  const limiter = rateLimiter(2);
  assert.deepEqual([limiter.allow('a', 0), limiter.allow('a', 1), limiter.allow('a', 2), limiter.allow('b', 2)], [true, true, false, true]);
  assert.equal(limiter.allow('a', 61_000), true, 'a new minute');
  assert.equal(rateLimiter(0).allow('a'), true, '0 means no limit');
});

test('the same failure is reported once, and a flood is cut off', () => {
  const sent: string[] = [];
  const alerts = alerter('http://hook.example', (async (_url: unknown, init: RequestInit) => { sent.push(JSON.parse(String(init.body)).text); return new Response(); }) as typeof fetch);
  alerts.report(new Error('broken'), 'GET /api/x', 0);
  alerts.report(new Error('broken'), 'GET /api/x', 1000);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /BeeDuck failed on GET \/api\/x\nError: broken/);
  alerts.report(new Error('broken'), 'GET /api/x', 700_000);
  assert.equal(sent.length, 2, 'again after ten minutes');
  for (let i = 0; i < 30; i++) alerts.report(new Error(`different ${i}`), 'GET /api/x', 700_001);
  assert.equal(sent.length, 10, 'no more than ten an hour');
  alerter(undefined).report(new Error('nowhere to send'), 'GET /'); // no webhook: nothing happens
});

test('the health check answers', async () => {
  assert.deepEqual((await call('GET', '/api/health')).data, helpers.TARGET === 'node' ? { ok: true } : { ok: true, build: 'test-build' });
});

test('an unexpected failure is hidden from the visitor and reported to the operator', async () => {
  const failed = await call('POST', '/api/dev-error');
  assert.deepEqual([failed.status, failed.data], [500, { error: 'Internal error' }]);
  await helpers.eventually(() => assert.equal(received.length, 1));
  assert.match(received[0], /^BeeDuck failed on POST \/api\/dev-error\nError: A test failure, asked for on purpose/);
  await call('POST', '/api/dev-error');
  await sleep(300);
  assert.equal(received.length, 1, 'the same failure is not sent twice');
  // A request that is merely wrong is not a failure.
  assert.equal((await call('GET', '/api/projects/nope')).status, 401);
  await sleep(100);
  assert.equal(received.length, 1);
});

test('one address is limited, sign-in sooner than the rest, and cannot name itself another address', async () => {
  // Sign-in: 30 a minute.
  const signIns: number[] = [];
  for (let i = 0; i < 32; i++) signIns.push((await call('GET', '/auth/nobody')).status);
  assert.deepEqual([signIns.slice(0, 30).every((status) => status !== 429), signIns[30], signIns[31]], [true, 429, 429]);
  // Everything else still works until the address has used its 40.
  assert.equal((await call('GET', '/api/health')).status, 200);
  const rest: number[] = [];
  // On Cloudflare the address comes from cf-connecting-ip, which Cloudflare's network sets itself and a visitor
  // cannot. The local stand-in for that network passes the header through, so it is left out of that run.
  const claims = (i: number): Record<string, string> => ({ 'x-beeduck-client': `10.0.0.${i}`, 'x-forwarded-for': `10.0.2.${i}`, ...(helpers.TARGET === 'node' ? { 'cf-connecting-ip': `10.0.1.${i}` } : {}) });
  for (let i = 0; i < 12; i++) rest.push((await call('GET', '/api/health', { headers: claims(i) })).status);
  assert.equal(rest.at(-1), 429, 'claiming to be someone else does not help');
  const refused = await call('GET', '/api/me');
  assert.deepEqual([refused.status, refused.headers.get('retry-after')], [429, '60']);
  await assert.rejects(helpers.connect(server.base, 'abcdef', null), /refused 429/, 'joining a live document counts too');
});

test('a database from before member roles gains them, and its members stay editors', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { openDb } = await import('../server/node-db.ts');
  const path = join(mkdtempSync(join(tmpdir(), 'beeduck-old-')), 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, provider_id TEXT NOT NULL, login TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, UNIQUE (provider, provider_id));
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id INTEGER NOT NULL REFERENCES users(id), version INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE members (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (project_id, user_id));
    INSERT INTO users VALUES (1, 'dev', '1', 'mia', 0);
    INSERT INTO projects VALUES ('abc', 'Old', 1, 0, 0);
    INSERT INTO members VALUES ('abc', 1);`);
  old.close();
  for (let opened = 0; opened < 2; opened++) {
    const db = openDb(path);
    assert.deepEqual({ ...(db.prepare('SELECT project_id, role FROM members').get() as object) }, { project_id: 'abc', role: 'editor' });
    assert.deepEqual({ ...(db.prepare('SELECT login, plan FROM users').get() as object) }, { login: 'mia', plan: 'free' }, 'and its accounts gain a plan');
    db.close();
  }
});

test('recovery is for the holder of the admin key, on Cloudflare only', async () => {
  const admin = (path: string, key: string | null, body: unknown = {}): Promise<Response> => fetch(`${server.base}/api/admin/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: server.base, ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) });
  for (const key of [null, 'wrong', ADMIN_KEY.slice(0, -1)]) {
    for (const path of ['bookmark', 'restore', 'check', 'plan', 'grant']) assert.notEqual((await admin(path, key, { text: 'x', time: Date.now() - 1000, login: 'x', plan: 'paid', admin: true })).status, 200, `${path} with ${key}`);
  }
  if (helpers.TARGET !== 'worker') return assert.notEqual((await admin('check', ADMIN_KEY)).status, 200, 'the Node server has no such routes');
  assert.deepEqual(await (await admin('check', ADMIN_KEY, { text: 'one' })).json(), { marks: ['one'] });
  assert.deepEqual(await (await admin('check', ADMIN_KEY)).json(), { marks: ['one'] });
  assert.deepEqual(await (await admin('check', ADMIN_KEY, { text: null })).json(), { marks: [] });
  assert.equal((await admin('restore', ADMIN_KEY, {})).status, 400);
  assert.equal((await admin('restore', ADMIN_KEY, { time: Date.now() - 40 * 24 * 60 * 60 * 1000 })).status, 400);
  assert.equal((await fetch(`${server.base}/api/admin/check`, { headers: { authorization: `Bearer ${ADMIN_KEY}` } })).status, 404, 'only POST');
});

test('a live connection stops sending and receiving when its sign-in runs out', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const Y = await import('yjs');
  const encoding = await import('lib0/encoding');
  const syncProtocol = await import('y-protocols/sync');
  const { openDb } = await import('../server/node-db.ts');
  const { Room } = await import('../server/sync.ts');
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'beeduck-room-')), 'room.db'));
  db.exec("INSERT INTO users (id, provider, provider_id, login, created_at) VALUES (1, 'dev', '1', 'mia', 0); INSERT INTO projects VALUES ('abc', 'P', 1, 0, 0);");
  const room = new Room(db, 'abc', 10_000);
  const socket = () => {
    const state = { sent: 0, closed: '' };
    return { state, send: () => { state.sent++; }, close: (_code?: number, reason?: string) => { state.closed = reason ?? 'closed'; }, get open() { return state.closed === ''; } };
  };
  const change = (path: string): Uint8Array => {
    const scratch = new Y.Doc();
    scratch.getMap('files').set(path, new Y.Text('x'));
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    syncProtocol.writeUpdate(encoder, Y.encodeStateAsUpdate(scratch));
    return encoding.toUint8Array(encoder);
  };
  const [short, long] = [socket(), socket()];
  const shortReceive = room.connect(short, { login: 'mia', canEdit: true, session: 'short', expiresAt: Date.now() + 150 });
  const longReceive = room.connect(long, { login: 'mia', canEdit: true, session: 'long', expiresAt: Date.now() + 60_000 });
  shortReceive(change('while-good.txt'));
  assert.equal(room.currentFiles().has('while-good.txt'), true);
  await sleep(200);
  // Receiving: a change by someone else is not sent to it, and it is closed.
  const before = short.state.sent;
  longReceive(change('from-long.txt'));
  assert.deepEqual([short.state.sent, short.state.closed], [before, 'session ended']);
  // Sending: what it sends after that changes nothing.
  shortReceive(change('too-late.txt'));
  assert.deepEqual([...room.currentFiles().keys()].sort(), ['from-long.txt', 'while-good.txt']);
  assert.equal(long.state.closed, '');

  // And one that only ever sends: its first message after the time is refused.
  const quiet = socket();
  const quietReceive = room.connect(quiet, { login: 'mia', canEdit: true, session: 'quiet', expiresAt: Date.now() + 50 });
  await sleep(80);
  quietReceive(change('quiet-late.txt'));
  assert.deepEqual([room.currentFiles().has('quiet-late.txt'), quiet.state.closed], [false, 'session ended']);
  room.close();
  db.close();
});
