// User names: anyone can change theirs. A name is taken if it is someone's
// now or was before, so a name never comes to mean a different person.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as helpers from './helpers.ts';

const server = helpers.testServer();
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(server.base, method, path, opts);
const { eventually } = helpers;
const rename = (cookie: string, login: unknown) => call('PUT', '/api/me', { cookie, body: { login } });
const nameOf = async (cookie: string): Promise<string> => (await call('GET', '/api/me', { cookie })).data.user.login;

before(async () => { await server.start(); });
after(server.stop);

test('names: a person changes their user name; the old one stays theirs and still finds them', async () => {
  const mia = await helpers.signIn(server.base, 'mia');
  const dana = await helpers.signIn(server.base, 'dana');
  const changed = await rename(mia, 'amelia');
  assert.equal(changed.status, 200);
  assert.equal(changed.data.user.login, 'amelia');
  assert.equal(await nameOf(mia), 'amelia', 'the same sign-in is now under the new name');
  // Saving the name they already have changes nothing and is not an error.
  assert.equal((await rename(mia, 'amelia')).status, 200);

  // Dana adds her by the old name and gets the same person, listed under the new one.
  const project = (await call('POST', '/api/projects', { cookie: dana, body: { name: 'Jam' } })).data.project.id;
  assert.equal((await call('POST', `/api/projects/${project}/members`, { cookie: dana, body: { login: 'mia' } })).status, 200);
  const people = (await call('GET', `/api/projects/${project}`, { cookie: dana })).data.members as { login: string }[];
  assert.deepEqual(people.map((person) => person.login), ['amelia', 'dana']);
  assert.equal((await call('GET', `/api/projects/${project}`, { cookie: mia })).status, 200);

  // Signing in again finds the account, whatever it is called now.
  assert.equal(await nameOf(await helpers.signIn(server.base, 'mia')), 'amelia');
  // And she can go back.
  assert.equal((await rename(mia, 'mia')).status, 200);
  assert.equal(await nameOf(mia), 'mia');
  assert.equal((await rename(mia, 'amelia')).status, 200);
});

test('names: a name someone has, or had, cannot be taken; the answer offers one that is free', async () => {
  const sam = await helpers.signIn(server.base, 'sam');
  for (const taken of ['dana', 'amelia', 'mia']) {
    const refused = await rename(sam, taken);
    assert.equal(refused.status, 409, `${taken} is refused`);
    assert.equal(refused.data.error, `Someone else has that name. "${taken}-2" is free.`);
  }
  assert.equal(await nameOf(sam), 'sam');
  // The name offered really is free, and once taken the next offer moves on.
  assert.equal((await rename(sam, 'mia-2')).status, 200);
  const eve = await helpers.signIn(server.base, 'eve');
  assert.equal((await rename(eve, 'mia')).data.error, 'Someone else has that name. "mia-3" is free.');
  // Nobody can pass for the service.
  for (const kept of ['admin', 'beeduck', 'support']) {
    const refused = await rename(eve, kept);
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /^That name is not available\. "[a-z]+-2" is free\.$/);
  }
  // A new sign-in cannot take a name that is someone's either.
  assert.equal((await call('POST', '/api/dev-login', { body: { login: 'amelia' } })).status, 409);
});

test('names: only 2 to 30 lowercase letters, digits and dashes', async () => {
  const eve = await helpers.signIn(server.base, 'eve');
  for (const bad of ['', 'a', 'Eve', 'eve smith', 'eve_smith', '-eve', 'eve-', 'ève', 'a'.repeat(31), 'eve/../x', '<b>eve</b>', 7, null, ['eve']]) {
    assert.equal((await rename(eve, bad)).status, 400, `${JSON.stringify(bad)} is refused`);
  }
  assert.equal(await nameOf(eve), 'eve');
  for (const good of ['e2', 'a'.repeat(30)]) assert.equal((await rename(eve, good)).status, 200, `${good} is allowed`);
  assert.equal((await rename(null as unknown as string, 'nobody')).status, 401);
});

test('names: three new names in 30 days, then only names they already had', async () => {
  const kit = await helpers.signIn(server.base, 'kit');
  for (const next of ['kit-a', 'kit-b', 'kit-c']) assert.equal((await rename(kit, next)).status, 200);
  const refused = await rename(kit, 'kit-d');
  assert.equal(refused.status, 429);
  assert.match(refused.data.error, /3 times in 30 days/);
  assert.equal(await nameOf(kit), 'kit-c');
  assert.equal((await rename(kit, 'kit')).status, 200, 'going back to a name of their own is still allowed');
});

test('names: history, an open project and a running game follow the new name', async () => {
  const ren = await helpers.signIn(server.base, 'ren');
  const project = (await call('POST', '/api/projects', { cookie: ren, body: { name: 'Renamed' } })).data.project.id;
  const link = await helpers.connect(server.base, project, ren);
  link.write('notes.txt', 'written as ren\n');
  const history = async (): Promise<{ version: number; authors: string[] }[]> => (await call('GET', `/api/projects/${project}/history`, { cookie: ren })).data.history;
  await eventually(async () => assert.deepEqual((await history()).map((row) => row.authors), [['ren']]));

  let closed = '';
  link.ws.on('close', (_code: number, reason: Buffer) => { closed = reason.toString(); });
  assert.equal((await rename(ren, 'wren')).status, 200);
  // The open connection was under the old name: it is ended, to come back under the new one.
  await eventually(() => assert.equal(closed, 'name changed'));
  // What was written as ren is shown as written by wren.
  assert.deepEqual((await history()).map((row) => row.authors), [['wren']]);
  const again = await helpers.connect(server.base, project, ren);
  again.write('notes.txt', 'written as ren\nand as wren\n');
  await eventually(async () => assert.deepEqual((await history()).map((row) => row.authors), [['wren'], ['wren']]));
  again.close();
});

test('names: deleting the account lets go of every name it held', async () => {
  const pat = await helpers.signIn(server.base, 'pat');
  assert.equal((await rename(pat, 'patricia')).status, 200);
  const lee = await helpers.signIn(server.base, 'lee');
  assert.equal((await rename(lee, 'pat')).status, 409);
  assert.equal((await call('DELETE', '/api/me', { cookie: pat })).status, 200);
  assert.equal((await rename(lee, 'pat')).status, 200);
  assert.equal((await rename(lee, 'patricia')).status, 200);
});
