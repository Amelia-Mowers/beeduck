// Jump to line: a member asks, in the editor, for their running game to go to a line
// of dialogue. The request reaches games reading with that person's own tokens only.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as helpers from './helpers.ts';

const server = helpers.testServer(150, { BEEDUCK_WAIT_MS: '400' });
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(server.base, method, path, opts);
let owner = '', editor = '', stranger = '', quiet = '', id = '';
const tokens: Record<string, string> = {};
const wait = async (token: string, query = ''): Promise<any> => (await fetch(`${server.base}/raw/${id}/wait?after=999999${query}`, { headers: { authorization: `Bearer ${token}` } })).json();

before(async () => {
  await server.start();
  [owner, editor, stranger, quiet] = await Promise.all(['olive', 'ed', 'sly', 'vic'].map((login) => helpers.signIn(server.base, login)));
  id = (await call('POST', '/api/projects', { cookie: owner, body: { name: 'Game' } })).data.project.id;
  await call('POST', `/api/projects/${id}/members`, { cookie: owner, body: { login: 'ed', role: 'viewer' } });
  await call('POST', `/api/projects/${id}/members`, { cookie: owner, body: { login: 'vic', role: 'editor' } });
  tokens.olive = (await call('POST', `/api/projects/${id}/tokens`, { cookie: owner, body: { label: 'mine' } })).data.token;
  tokens.ed = (await call('POST', `/api/projects/${id}/tokens`, { cookie: editor, body: { label: 'mine' } })).data.token;
  tokens.build = (await call('POST', `/api/projects/${id}/tokens`, { cookie: owner, body: { label: 'ci', shared: true } })).data.token;
});
after(server.stop);

test('jump: reaches the asker\'s own waiting game at once, and nobody else\'s', async () => {
  const waits = { olive: wait(tokens.olive), ed: wait(tokens.ed), build: wait(tokens.build) };
  await new Promise((resolve) => setTimeout(resolve, 100));
  const began = Date.now();
  const asked = await call('POST', `/api/projects/${id}/jump`, { cookie: owner, body: { path: 'dialogue/gate.bdtalk', key: 'k3f9x2' } });
  assert.deepEqual([asked.status, asked.data.games], [200, 1]);
  const heard = await waits.olive;
  assert.ok(Date.now() - began < 300, 'answered when asked, not when the wait ran out');
  assert.deepEqual([heard.jump.path, heard.jump.key], ['dialogue/gate.bdtalk', 'k3f9x2']);
  assert.equal((await waits.ed).jump, undefined);
  assert.equal((await waits.build).jump, undefined, 'a build machine\'s token belongs to nobody');

  // Taken once: a game that says it has it hears nothing more of it. One that has not is told straight away.
  assert.equal((await wait(tokens.olive, `&jump=${heard.jump.seq}`)).jump, undefined);
  assert.equal((await wait(tokens.olive, '&jump=0')).jump.key, 'k3f9x2');
});

test('jump: a viewer can ask for their own game; nobody listening is said so; bad requests are refused', async () => {
  const nobody = await call('POST', `/api/projects/${id}/jump`, { cookie: quiet, body: { path: 'a.bdtalk', key: 'b2b2b2' } });
  assert.deepEqual([nobody.status, nobody.data.games], [200, 0], 'someone with no game running is told so');
  const asked = await call('POST', `/api/projects/${id}/jump`, { cookie: editor, body: { path: 'a.bdtalk', key: 'b2b2b2' } });
  assert.equal(asked.status, 200);
  assert.equal((await wait(tokens.ed)).jump.key, 'b2b2b2');
  // A game that asked a moment ago is between two waits, not gone.
  assert.equal((await call('POST', `/api/projects/${id}/jump`, { cookie: editor, body: { path: 'a.bdtalk', key: 'b2b2b2' } })).data.games, 1);
  assert.equal((await call('POST', `/api/projects/${id}/jump`, { cookie: stranger, body: { path: 'a.bdtalk', key: 'b2b2b2' } })).status, 404);
  assert.equal((await call('POST', `/api/projects/${id}/jump`, { body: { path: 'a.bdtalk', key: 'b2b2b2' } })).status, 401);
  for (const body of [{ path: 'a.bdtalk', key: 'nope' }, { path: '../x', key: 'b2b2b2' }, { key: 'b2b2b2' }]) {
    assert.equal((await call('POST', `/api/projects/${id}/jump`, { cookie: owner, body })).status, 400);
  }
});
