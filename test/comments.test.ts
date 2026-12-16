// Comments sent to the server by someone who may not edit, and what machines are given of them.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as helpers from './helpers.ts';
import { readNotes } from '../shared/notes.ts';

const server = helpers.testServer();
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(server.base, method, path, opts);
let owner = '', viewer = '', stranger = '', id = '', token = '';

before(async () => {
  await server.start();
  [owner, viewer, stranger] = await Promise.all(['olive', 'vera', 'sly'].map((login) => helpers.signIn(server.base, login)));
  id = (await call('POST', '/api/projects', { cookie: owner, body: { name: 'Game' } })).data.project.id;
  await call('POST', `/api/projects/${id}/members`, { cookie: owner, body: { login: 'vera', role: 'viewer' } });
  token = (await call('POST', `/api/projects/${id}/tokens`, { cookie: owner, body: { label: 'mine' } })).data.token;
});
after(server.stop);

test('comments: a viewer comments and replies through the server, which writes it beside the file under their name', async () => {
  const link = await helpers.connect(server.base, id, owner);
  link.write('gate.bdtalk', '[b2b2b2] Guard: Halt!\n');
  await helpers.eventually(async () => assert.equal((await call('GET', `/api/projects/${id}`, { cookie: owner })).data.project.version, 1));
  const said = await call('POST', `/api/projects/${id}/comments`, { cookie: viewer, body: { path: 'gate.bdtalk', on: { key: 'b2b2b2' }, text: ' Too shouty? ', by: 'olive' } });
  assert.equal(said.status, 200);
  // Everyone with the project open has it at once, as they have any other change.
  await helpers.eventually(async () => assert.equal(readNotes(link.files.get('gate.bdtalk.comments')?.toString()).threads.length, 1));
  const again = await call('POST', `/api/projects/${id}/comments`, { cookie: viewer, body: { path: 'gate.bdtalk', reply: said.data.thread, text: 'Or not.' } });
  assert.equal(again.status, 200);
  await helpers.eventually(async () => {
    const [thread] = readNotes(link.files.get('gate.bdtalk.comments')?.toString()).threads;
    assert.deepEqual([thread.on, thread.by, thread.text, thread.replies.map((reply) => [reply.by, reply.text])], [{ key: 'b2b2b2' }, 'vera', 'Too shouty?', [['vera', 'Or not.']]]);
  });
  // A viewer's own writes to the project are still dropped.
  const theirs = await helpers.connect(server.base, id, viewer);
  theirs.write('gate.bdtalk', 'mine now\n');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(link.files.get('gate.bdtalk')!.toString(), '[b2b2b2] Guard: Halt!\n');
  for (const [cookie, body, status] of [
    [stranger, { path: 'gate.bdtalk', text: 'hi' }, 404],
    [viewer, { path: 'nope.bdtalk', text: 'hi' }, 404],
    [viewer, { path: 'gate.bdtalk.comments', text: 'hi' }, 400],
    [viewer, { path: 'gate.bdtalk', text: '  ' }, 400],
    [viewer, { path: 'gate.bdtalk', text: 'x'.repeat(4001) }, 400],
    [viewer, { path: 'gate.bdtalk', text: 'hi', on: { key: 'not a key' } }, 400],
    [viewer, { path: 'gate.bdtalk', text: 'hi', reply: 'zzzzzz' }, 404],
  ] as const) assert.equal((await call('POST', `/api/projects/${id}/comments`, { cookie, body })).status, status, JSON.stringify(body).slice(0, 80));
  await link.close();
  await theirs.close();
});

test('comments: a game is not given them, and a tool that asks is', async () => {
  const headers = { authorization: `Bearer ${token}` };
  await helpers.eventually(async () => {
    const asked = await (await fetch(`${server.base}/raw/${id}/manifest?comments=1`, { headers })).json() as { files: { path: string }[] };
    assert.deepEqual(asked.files.map((file) => file.path), ['gate.bdtalk', 'gate.bdtalk.comments']);
  });
  const plain = await (await fetch(`${server.base}/raw/${id}/manifest`, { headers })).json() as { files: { path: string }[] };
  assert.deepEqual(plain.files.map((file) => file.path), ['gate.bdtalk']);
});

test('comments: when someone last looked is kept for them by the server, the same from every machine', async () => {
  const began = Date.now();
  // Here for the first time: everything said before now has been looked at.
  const first = await call('GET', `/api/projects/${id}/seen`, { cookie: viewer });
  assert.equal(first.status, 200);
  assert.ok(first.data.feed >= began && Object.keys(first.data.files).length === 0);
  assert.deepEqual((await call('GET', `/api/projects/${id}/seen`, { cookie: viewer })).data, first.data, 'and it stays so');
  // A file's comments looked at, from one machine; another signed in as the same person is told.
  const file = await call('POST', `/api/projects/${id}/seen`, { cookie: viewer, body: { path: 'gate.bdtalk' } });
  assert.ok(file.data.files['gate.bdtalk'] >= began && file.data.feed === first.data.feed);
  const elsewhere = await helpers.signIn(server.base, 'vera');
  assert.deepEqual((await call('GET', `/api/projects/${id}/seen`, { cookie: elsewhere })).data, file.data);
  // The feed looked at: that covers every file.
  const feed = await call('POST', `/api/projects/${id}/seen`, { cookie: elsewhere, body: { path: null } });
  assert.ok(feed.data.feed >= file.data.files['gate.bdtalk'] && Object.keys(feed.data.files).length === 0);
  // Each person's own; not for strangers; not for nonsense.
  assert.notDeepEqual((await call('GET', `/api/projects/${id}/seen`, { cookie: owner })).data.feed, undefined);
  assert.equal((await call('GET', `/api/projects/${id}/seen`, { cookie: stranger })).status, 404);
  assert.equal((await call('POST', `/api/projects/${id}/seen`, { cookie: viewer, body: { path: '../x' } })).status, 400);
});
