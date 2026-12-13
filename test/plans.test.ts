// The limits of a free account: what it stops, and that it never takes anything away.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as helpers from './helpers.ts';
import { PLANS } from '../shared/plans.ts';

const server = helpers.testServer(150, { BEEDUCK_PLANS: '1' });
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(server.base, method, path, opts);
before(() => server.start());
after(server.stop);

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const version = async (id: string, cookie: string): Promise<number> => (await call('GET', `/api/projects/${id}`, { cookie })).data.project.version;
const project = async (cookie: string, name = 'Game'): Promise<string> => {
  const made = await call('POST', '/api/projects', { cookie, body: { name } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  return made.data.project.id;
};

test('plans: the limits are the ones agreed', () => {
  assert.deepEqual(PLANS.free, { projects: 5, files: 100, bytes: 2 * 1024 * 1024, editors: 3 });
});

test('plans: a free account owns five projects; shared ones do not count; paying lifts it and lapsing keeps everything', async () => {
  const ana = await helpers.signIn(server.base, 'ana');
  const ben = await helpers.signIn(server.base, 'ben');
  assert.equal((await call('GET', '/api/me', { cookie: ana })).data.limits.plan, 'free');
  const shared = await project(ben, 'Shared');
  assert.equal((await call('POST', `/api/projects/${shared}/members`, { cookie: ben, body: { login: 'ana' } })).status, 200);
  for (let n = 1; n <= 5; n++) await project(ana, `Game ${n}`);
  const sixth = await call('POST', '/api/projects', { cookie: ana, body: { name: 'Game 6' } });
  assert.equal(sixth.status, 403);
  assert.match(sixth.data.error, /A free account can own 5 projects/);

  assert.equal((await call('POST', '/api/dev-plan', { cookie: ana, body: { plan: 'paid' } })).status, 200);
  await project(ana, 'Game 6');
  // The subscription ends: all six projects are still there and open, and a seventh is refused.
  await call('POST', '/api/dev-plan', { cookie: ana, body: { plan: 'free' } });
  const list = (await call('GET', '/api/projects', { cookie: ana })).data.projects;
  assert.equal(list.length, 7);
  assert.equal(list.filter((entry: { mine: number }) => entry.mine).length, 6);
  for (const entry of list) assert.equal((await call('GET', `/api/projects/${entry.id}`, { cookie: ana })).status, 200);
  assert.equal((await call('POST', '/api/projects', { cookie: ana, body: { name: 'Game 7' } })).status, 403);
});

test('plans: three people can edit a free project, the owner included; viewers are not counted', async () => {
  const owner = await helpers.signIn(server.base, 'cleo');
  for (const login of ['dev1', 'dev2', 'dev3', 'art1', 'art2']) await helpers.signIn(server.base, login);
  const id = await project(owner);
  const add = (login: string, role?: string) => call('POST', `/api/projects/${id}/members`, { cookie: owner, body: { login, role } });
  assert.equal((await add('dev1')).status, 200);
  assert.equal((await add('dev2')).status, 200);
  const third = await add('dev3');
  assert.equal(third.status, 403);
  assert.match(third.data.error, /free account can have 3 people who can edit, the owner included/);
  assert.equal((await add('dev3', 'viewer')).status, 200);
  assert.equal((await add('art1', 'viewer')).status, 200);
  assert.equal((await add('art2', 'viewer')).status, 200);
  // A viewer cannot be promoted past the limit, a repeat add changes nothing, and freeing a place makes room.
  const role = (login: string, as: string) => call('PATCH', `/api/projects/${id}/members/${login}`, { cookie: owner, body: { role: as } });
  assert.equal((await role('dev3', 'editor')).status, 403);
  assert.equal((await role('dev1', 'editor')).status, 200, 'an editor stays an editor');
  assert.equal((await role('dev2', 'viewer')).status, 200);
  assert.equal((await role('dev3', 'editor')).status, 200);
  const members = (await call('GET', `/api/projects/${id}`, { cookie: owner })).data;
  assert.equal(members.members.filter((member: { role: string }) => member.role === 'editor').length, 3);
  assert.deepEqual(members.limits, { ...PLANS.free, plan: 'free' });

  // Paying lifts it; when that ends the editors stay editors, and no more can be added.
  await call('POST', '/api/dev-plan', { cookie: owner, body: { plan: 'paid' } });
  assert.equal((await role('dev2', 'editor')).status, 200);
  await call('POST', '/api/dev-plan', { cookie: owner, body: { plan: 'free' } });
  assert.equal((await call('GET', `/api/projects/${id}`, { cookie: owner })).data.members.filter((member: { role: string }) => member.role === 'editor').length, 4);
  assert.equal((await role('art1', 'editor')).status, 403);
});

test('plans: a free project holds 100 files; past that it can be edited and trimmed but not grown', async () => {
  const cookie = await helpers.signIn(server.base, 'dot');
  const id = await project(cookie);
  const client = await helpers.connect(server.base, id, cookie);
  const saved = (path: string) => call('GET', `/api/projects/${id}/file?path=${encodeURIComponent(path)}`, { cookie });
  client.doc.transact(() => { for (let n = 1; n <= 100; n++) client.write(`data/${n}.json`, '{}'); });
  await helpers.eventually(async () => assert.equal((await saved('data/100.json')).status, 200));
  const full = await version(id, cookie);

  client.write('data/101.json', '{}');
  await pause(400);
  assert.equal(await version(id, cookie), full, 'the 101st file is not recorded');
  assert.equal((await saved('data/101.json')).status, 404);

  // Deleting makes room, and what was waiting is then recorded along with later edits.
  client.files.delete('data/1.json');
  await helpers.eventually(async () => assert.equal((await saved('data/101.json')).status, 200));
  client.write('data/2.json', '{"edited":true}');
  await helpers.eventually(async () => assert.equal((await saved('data/2.json')).data.content, '{"edited":true}'));
  await client.close();
});

test('plans: a paid project that lapses over the limit keeps every file, takes edits, and refuses growth', async () => {
  const cookie = await helpers.signIn(server.base, 'eve');
  const id = await project(cookie);
  await call('POST', '/api/dev-plan', { cookie, body: { plan: 'paid' } });
  const client = await helpers.connect(server.base, id, cookie);
  const saved = (path: string) => call('GET', `/api/projects/${id}/file?path=${encodeURIComponent(path)}`, { cookie });
  client.doc.transact(() => { for (let n = 1; n <= 120; n++) client.write(`data/${n}.json`, '{}'); });
  // One message may carry 2 MB at most, so the text arrives in three files.
  for (const part of [1, 2, 3]) client.write(`big${part}.txt`, 'x'.repeat(800_000));
  await helpers.eventually(async () => assert.equal((await saved('big3.txt')).status, 200), 15_000);
  await call('POST', '/api/dev-plan', { cookie, body: { plan: 'free' } });

  assert.equal((await saved('data/120.json')).status, 200, 'nothing is taken away');
  // Over the size limit, an edit that does not make the project larger is still recorded.
  client.write('data/7.json', '[]');
  await helpers.eventually(async () => assert.equal((await saved('data/7.json')).data.content, '[]'), 15_000);
  const before = await version(id, cookie);
  client.write('data/121.json', '{}');
  await pause(600);
  assert.equal(await version(id, cookie), before, 'a new file is not recorded while over the limit');
  // Trimming under both limits lets the project grow again.
  client.doc.transact(() => { for (const part of [1, 2, 3]) client.files.delete(`big${part}.txt`); for (let n = 1; n <= 30; n++) client.files.delete(`data/${n}.json`); });
  await helpers.eventually(async () => assert.equal((await saved('data/121.json')).status, 200), 15_000);
  await client.close();
});

test('plans: the switch for marking an account paid is not there without development sign-in rights', async () => {
  assert.equal((await call('POST', '/api/dev-plan', { body: { plan: 'paid' } })).status, 401);
});
