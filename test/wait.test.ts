// Waiting for the next version: a reader holds one request open and is
// answered the moment the project changes, so it need not keep asking.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as helpers from './helpers.ts';

const server = helpers.testServer(100_000, { BEEDUCK_WAIT_MS: '700' });
before(() => server.start());
after(server.stop);

async function setUp(login: string) {
  const cookie = await helpers.signIn(server.base, login);
  const id: string = (await helpers.call(server.base, 'POST', '/api/projects', { cookie, body: { name: 'Game' } })).data.project.id;
  const token: string = (await helpers.call(server.base, 'POST', `/api/projects/${id}/tokens`, { cookie, body: { label: 'game' } })).data.token;
  const client = await helpers.connect(server.base, id, cookie);
  const wait = async (after: unknown, bearer: string | null = token) => {
    const started = Date.now();
    const res = await helpers.call(server.base, 'GET', `/raw/${id}/wait?after=${after}`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
    return { status: res.status, version: res.data?.version as number, took: Date.now() - started };
  };
  const version = async (): Promise<number> => (await helpers.call(server.base, 'GET', `/api/projects/${id}`, { cookie })).data.project.version;
  return { id, token, client, wait, version };
}

test('wait: answered at once when the reader is behind, and only with a token for the project', async () => {
  const game = await setUp('ana');
  game.client.write('a.txt', 'one');
  await helpers.eventually(async () => assert.equal(await game.version(), 1));
  assert.deepEqual([(await game.wait(0)).status, (await game.wait(0)).version], [200, 1]);
  assert.ok((await game.wait(0)).took < 400, 'no waiting when there is already something newer');
  assert.equal((await game.wait(0, null)).status, 401);
  assert.equal((await game.wait(0, 'bd_000000000000_nope')).status, 401);
  for (const bad of ['', 'x', '-1', '1.5']) assert.equal((await game.wait(bad)).status, 400, `after=${bad}`);
  const other = await setUp('ben');
  assert.notEqual((await game.wait(0, other.token)).status, 200, 'another project\'s token is refused');
  await game.client.close();
  await other.client.close();
});

test('wait: held until the next version is recorded, and released unchanged after a while', async () => {
  const game = await setUp('cleo');
  game.client.write('a.txt', 'one');
  await helpers.eventually(async () => assert.equal(await game.version(), 1));

  const quiet = await game.wait(1);
  assert.deepEqual([quiet.status, quiet.version], [200, 1]);
  assert.ok(quiet.took >= 600 && quiet.took < 3000, `held about as long as the server waits, was ${quiet.took} ms`);

  const pending = game.wait(1);
  await new Promise((resolve) => setTimeout(resolve, 150));
  game.client.write('a.txt', 'two');
  const told = await pending;
  assert.deepEqual([told.status, told.version], [200, 2]);
  assert.ok(told.took < 600, `answered when the edit was recorded, not when the wait ran out: ${told.took} ms`);

  // A change to the file types is a new version too.
  const settings = game.wait(2);
  await new Promise((resolve) => setTimeout(resolve, 100));
  game.client.setTypes([{ id: 'note', name: 'Note', patterns: ['*.txt'], grammar: '', format: '', live: true }]);
  assert.equal((await settings).version, 3);
  await game.client.close();
});

test('wait: many readers are all told, and one project cannot hold more than its share of open requests', async () => {
  const game = await setUp('dot');
  game.client.write('a.txt', 'one');
  await helpers.eventually(async () => assert.equal(await game.version(), 1));
  const held = Array.from({ length: 32 }, () => game.wait(1));
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal((await game.wait(1)).status, 429, 'the 33rd is told to ask now and then instead');
  game.client.write('a.txt', 'two');
  const answers = await Promise.all(held);
  assert.deepEqual([...new Set(answers.map((answer) => `${answer.status} ${answer.version}`))], ['200 2']);
  // The places are free again.
  assert.equal((await game.wait(1)).status, 200);
  await game.client.close();
});
