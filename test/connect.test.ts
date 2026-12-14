// Connecting a game engine's editor through the browser: the editor shows a
// code, someone signed in chooses one of their projects and approves, and the
// editor collects that project and a read token of theirs.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { PLANS } from '../shared/plans.ts';
import * as helpers from './helpers.ts';

const server = helpers.testServer(150, { BEEDUCK_PLANS: '1' });
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(server.base, method, path, opts);
let mia: string, dana: string, mine: string, shared: string, danas: string;

before(async () => {
  await server.start();
  mia = await helpers.signIn(server.base, 'mia');
  dana = await helpers.signIn(server.base, 'dana');
  mine = (await call('POST', '/api/projects', { cookie: mia, body: { name: 'Warlord' } })).data.project.id;
  shared = (await call('POST', '/api/projects', { cookie: dana, body: { name: 'Apple jam' } })).data.project.id;
  danas = (await call('POST', '/api/projects', { cookie: dana, body: { name: 'Private' } })).data.project.id;
  await call('POST', `/api/projects/${shared}/members`, { cookie: dana, body: { login: 'mia', role: 'viewer' } });
});
after(server.stop);

const start = async (): Promise<{ code: string; secret: string }> => (await call('POST', '/api/connect-start', { body: {} })).data;
const claim = (code: string, secret: string) => call('POST', '/api/connect-claim', { body: { code, secret } });

test('connect: the page lists the person\'s own projects, and the editor gets the one they choose with a token of theirs', async () => {
  const { code, secret } = await start();
  assert.match(code, /^[A-Z0-9]{8}$/);
  assert.equal((await call('GET', `/api/link?code=${code}`)).status, 401);
  const seen = (await call('GET', `/api/link?code=${code}`, { cookie: mia })).data;
  assert.deepEqual(seen, { connect: true, state: 'pending', projects: [{ id: shared, name: 'Apple jam' }, { id: mine, name: 'Warlord' }] });
  assert.equal((await claim(code, secret)).status, 202);

  // A project this person is not in cannot be chosen, and neither can nothing.
  assert.equal((await call('POST', '/api/link-approve', { cookie: mia, body: { code, project: danas } })).status, 400);
  assert.equal((await call('POST', '/api/link-approve', { cookie: mia, body: { code } })).status, 400);
  assert.equal((await claim(code, secret)).status, 202);

  assert.equal((await call('POST', '/api/link-approve', { cookie: mia, body: { code, project: shared } })).status, 200);
  assert.equal((await call('POST', '/api/link-approve', { cookie: mia, body: { code, project: mine } })).status, 409);
  assert.deepEqual((await call('GET', `/api/link?code=${code}`, { cookie: mia })).data.project, { id: shared, name: 'Apple jam' });
  // Seeing the code is not enough: only the editor that started it holds the secret.
  assert.equal((await claim(code, 'guess')).status, 410);
  const got = await claim(code, secret);
  assert.equal(got.status, 200);
  assert.deepEqual(got.data.project, { id: shared, name: 'Apple jam' });
  assert.match(got.data.token, new RegExp(`^bd_${shared}_`));
  assert.equal((await fetch(`${server.base}/raw/${shared}/manifest`, { headers: { authorization: `Bearer ${got.data.token}` } })).status, 200);
  // The token is the approver's: it is listed as theirs, and stops when they leave the project.
  const listed = (await call('GET', `/api/projects/${shared}/tokens`, { cookie: mia })).data.tokens as { label: string }[];
  assert.ok(listed.some((entry) => /^Game editor/.test(entry.label)));
  assert.equal((await claim(code, secret)).status, 410, 'collected once');
  await call('DELETE', `/api/projects/${shared}/members/mia`, { cookie: dana });
  assert.equal((await fetch(`${server.base}/raw/${shared}/manifest`, { headers: { authorization: `Bearer ${got.data.token}` } })).status, 401);
});

test('connect: refused, or answered by someone who then leaves the project, gives the editor nothing', async () => {
  const refused = await start();
  assert.equal((await call('POST', '/api/link-deny', { cookie: mia, body: { code: refused.code } })).status, 200);
  assert.equal((await claim(refused.code, refused.secret)).status, 403);
  assert.equal((await claim(refused.code, refused.secret)).status, 410);

  await call('POST', `/api/projects/${shared}/members`, { cookie: dana, body: { login: 'mia', role: 'viewer' } });
  const left = await start();
  assert.equal((await call('POST', '/api/link-approve', { cookie: mia, body: { code: left.code, project: shared } })).status, 200);
  await call('DELETE', `/api/projects/${shared}/members/mia`, { cookie: dana });
  assert.equal((await claim(left.code, left.secret)).status, 403);
  assert.equal((await call('POST', '/api/connect-claim', { body: {} })).status, 410);
});

test('connect: someone with no project yet names a new one on the page, within what their plan allows', async () => {
  const nova = await helpers.signIn(server.base, 'nova');
  const first = await start();
  assert.deepEqual((await call('GET', `/api/link?code=${first.code}`, { cookie: nova })).data.projects, []);
  assert.equal((await call('POST', '/api/link-approve', { cookie: nova, body: { code: first.code, name: '   ' } })).status, 400);
  assert.equal((await call('POST', '/api/link-approve', { cookie: nova, body: { code: first.code, name: 'First game' } })).status, 200);
  const got = await claim(first.code, first.secret);
  assert.equal(got.data.project.name, 'First game');
  const projects = (await call('GET', '/api/projects', { cookie: nova })).data.projects as { id: string; name: string }[];
  assert.deepEqual(projects.map((project) => project.name), ['First game']);
  assert.equal(projects[0].id, got.data.project.id);

  for (let i = 1; i < PLANS.free.projects; i++) await call('POST', '/api/projects', { cookie: nova, body: { name: `p${i}` } });
  const full = await start();
  const refused = await call('POST', '/api/link-approve', { cookie: nova, body: { code: full.code, name: 'One too many' } });
  assert.equal(refused.status, 403);
  assert.match(refused.data.error, /can own 5 projects/);
  // Still waiting: they can choose one they have instead.
  assert.equal((await call('POST', '/api/link-approve', { cookie: nova, body: { code: full.code, project: got.data.project.id } })).status, 200);
});
