// Read tokens belong to people: each member makes their own, the owner sees and
// can take away all of them, and a person's token goes when they do.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as helpers from './helpers.ts';
import { MAX_OWN_TOKENS } from '../server/core.ts';

const server = helpers.testServer();
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(server.base, method, path, opts);
let owner = '', editor = '', viewer = '', stranger = '', id = '';
const make = async (cookie: string, body: Record<string, unknown>) => call('POST', `/api/projects/${id}/tokens`, { cookie, body });
const list = async (cookie: string): Promise<{ id: number; label: string; holder: string | null; mine: number }[]> => (await call('GET', `/api/projects/${id}/tokens`, { cookie })).data.tokens;
const reads = async (token: string): Promise<number> => (await fetch(`${server.base}/raw/${id}/manifest`, { headers: { authorization: `Bearer ${token}` } })).status;

before(async () => {
  await server.start();
  [owner, editor, viewer, stranger] = await Promise.all(['olive', 'ed', 'vic', 'sly'].map((login) => helpers.signIn(server.base, login)));
  id = (await call('POST', '/api/projects', { cookie: owner, body: { name: 'Game' } })).data.project.id;
  await call('POST', `/api/projects/${id}/members`, { cookie: owner, body: { login: 'ed', role: 'editor' } });
  await call('POST', `/api/projects/${id}/members`, { cookie: owner, body: { login: 'vic', role: 'viewer' } });
});
after(server.stop);

test('tokens: every member makes their own, sees only their own, and the owner sees all', async () => {
  const mine = await make(editor, { label: 'ed laptop' });
  const theirs = await make(viewer, { label: 'vic laptop' });
  const built = await make(owner, { label: 'CI', shared: true });
  const own = await make(owner, { label: 'olive desktop' });
  assert.deepEqual([mine.status, theirs.status, built.status, own.status], [201, 201, 201, 201]);
  for (const made of [mine, theirs, built, own]) assert.equal(await reads(made.data.token), 200);
  assert.equal((await make(stranger, { label: 'x' })).status, 404, 'not for someone outside the project');
  assert.equal((await make(editor, { label: 'x', shared: true })).status, 403, 'a token that belongs to nobody is the owner\'s to make');
  assert.equal((await make(editor, { label: 'x', shared: 'yes' })).status, 400);

  assert.deepEqual((await list(editor)).map((t) => [t.label, t.holder, t.mine]), [['ed laptop', 'ed', 1]]);
  assert.deepEqual((await list(viewer)).map((t) => t.label), ['vic laptop']);
  assert.deepEqual((await list(owner)).map((t) => [t.label, t.holder, t.mine]), [['ed laptop', 'ed', 0], ['vic laptop', 'vic', 0], ['CI', null, 0], ['olive desktop', 'olive', 1]]);
  assert.equal((await call('GET', `/api/projects/${id}/tokens`, { cookie: stranger })).status, 404);
});

test('tokens: a member revokes their own, the owner revokes anyone\'s', async () => {
  const all = await list(owner);
  const of = (label: string): number => all.find((t) => t.label === label)!.id;
  const gone = (cookie: string, token: number) => call('DELETE', `/api/projects/${id}/tokens/${token}`, { cookie });
  assert.equal((await gone(editor, of('vic laptop'))).status, 404, 'someone else\'s token is not there to revoke');
  assert.equal((await gone(editor, of('CI'))).status, 404);
  assert.equal((await list(owner)).length, 4);
  assert.equal((await gone(editor, of('ed laptop'))).status, 200);
  assert.equal((await gone(owner, of('vic laptop'))).status, 200);
  assert.deepEqual((await list(owner)).map((t) => t.label), ['CI', 'olive desktop']);
  assert.deepEqual(await list(viewer), []);
});

test('tokens: a person\'s token stops when they leave, are removed, or are suspended; the project\'s own does not', async () => {
  const eds = (await make(editor, { label: 'ed again' })).data.token;
  const vics = (await make(viewer, { label: 'vic again' })).data.token;
  const built = (await make(owner, { label: 'CI 2', shared: true })).data.token;
  assert.deepEqual([await reads(eds), await reads(vics), await reads(built)], [200, 200, 200]);

  assert.equal((await call('DELETE', `/api/projects/${id}/members/ed`, { cookie: owner })).status, 200);
  assert.equal(await reads(eds), 401, 'removed by the owner');
  assert.equal((await call('DELETE', `/api/projects/${id}/members/vic`, { cookie: viewer })).status, 200);
  assert.equal(await reads(vics), 401, 'left of their own accord');
  assert.equal(await reads(built), 200);
  assert.equal((await list(owner)).some((t) => t.holder === 'ed' || t.holder === 'vic'), false, 'and their tokens are gone, not merely refused');

  // Added back, the old token does not come back with them.
  await call('POST', `/api/projects/${id}/members`, { cookie: owner, body: { login: 'ed', role: 'editor' } });
  assert.equal(await reads(eds), 401);
});

test('tokens: one person can hold only so many for a project', async () => {
  for (let n = (await list(editor)).length; n < MAX_OWN_TOKENS; n++) assert.equal((await make(editor, { label: `machine ${n}` })).status, 201);
  const refused = await make(editor, { label: 'one too many' });
  assert.equal(refused.status, 403);
  assert.match(refused.data.error, /Revoke one/);
  assert.equal((await make(owner, { label: 'the owner is counted separately' })).status, 201);
});

test('tokens: one made before tokens belonged to people still works, as the project\'s own', async () => {
  if (helpers.TARGET === 'worker') return; // needs the database file
  const { DatabaseSync } = await import('node:sqlite');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const old = `bd_${id}_${'a'.repeat(48)}`;
  const db = new DatabaseSync(join(server.dir, 'test.db'));
  db.prepare('INSERT INTO tokens (project_id, token_hash, label, created_at) VALUES (?, ?, ?, ?)').run(id, createHash('sha256').update(old).digest('hex'), 'from before', Date.now());
  db.close();
  assert.equal(await reads(old), 200);
  assert.deepEqual((await list(owner)).find((t) => t.label === 'from before')!.holder, null);
  assert.equal((await list(editor)).some((t) => t.label === 'from before'), false);
});
