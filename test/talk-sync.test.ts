// Keys in dialogue files are written by the server, over the same connection as any other edit.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { call, connect, eventually as until, signIn, testServer } from './helpers.ts';
import { keysIn, parse } from '../shared/talk.ts';

const server = testServer();
before(async () => { await server.start(); });
after(server.stop);

async function project(name: string): Promise<{ id: string; cookie: string }> {
  const cookie = await signIn(server.base, 'writer');
  const made = await call(server.base, 'POST', '/api/projects', { cookie, body: { name } });
  return { id: made.data.project.id, cookie };
}
const eventually = (check: () => boolean): Promise<void> => until(() => { assert.ok(check()); });
const fileOf = (doc: Y.Doc, path: string): Y.Text => {
  const files = doc.getMap('files');
  if (!(files.get(path) instanceof Y.Text)) files.set(path, new Y.Text());
  return files.get(path) as Y.Text;
};

test('talk sync: the server keys a dialogue file as it is typed, and leaves other files alone', async () => {
  const { id, cookie } = await project('keys');
  const a = await connect(server.base, id, cookie);
  fileOf(a.doc, 'gate.bdtalk').insert(0, '~ gate\nGuard: Halt.\n- A friend.\n    $> guard.trust += 1\n- Leave. => END\n');
  fileOf(a.doc, 'notes.txt').insert(0, 'Guard: Halt.\n');
  await eventually(() => keysIn(fileOf(a.doc, 'gate.bdtalk').toString()).length === 3);
  const text = fileOf(a.doc, 'gate.bdtalk').toString();
  assert.match(text, /^~ gate\n\[[a-z0-9]{6}\] Guard: Halt\.\n\[[a-z0-9]{6}\] - A friend\.\n    \$> guard\.trust \+= 1\n\[[a-z0-9]{6}\] - Leave\. => END\n$/);
  assert.equal(parse(text).problems.length, 0);
  assert.equal(fileOf(a.doc, 'notes.txt').toString(), 'Guard: Halt.\n');

  // An edit to a keyed line keeps its key; a line added gets one of its own.
  const before = keysIn(text);
  const file = fileOf(a.doc, 'gate.bdtalk');
  file.insert(file.toString().indexOf('Halt.'), 'Stop! ');
  file.insert(file.length, 'Narration.\n');
  await eventually(() => keysIn(file.toString()).length === 4);
  assert.deepEqual(keysIn(file.toString()).slice(0, 3), before);
  await a.close();
});

test('talk sync: two people adding the same line get two lines with two keys, and both see the same file', async () => {
  const { id, cookie } = await project('pair');
  const a = await connect(server.base, id, cookie);
  const b = await connect(server.base, id, cookie);
  fileOf(a.doc, 'x.bdtalk');
  await eventually(() => b.doc.getMap('files').get('x.bdtalk') instanceof Y.Text);
  fileOf(a.doc, 'x.bdtalk').insert(0, 'Guard: Halt.\n');
  fileOf(b.doc, 'x.bdtalk').insert(0, 'Guard: Halt.\n');
  await eventually(() => keysIn(fileOf(a.doc, 'x.bdtalk').toString()).length === 2 && fileOf(a.doc, 'x.bdtalk').toString() === fileOf(b.doc, 'x.bdtalk').toString());
  const keys = keysIn(fileOf(a.doc, 'x.bdtalk').toString());
  assert.notEqual(keys[0], keys[1]);
  await a.close(); await b.close();
});

test('talk sync: a key is used once in a project, and a copied line gets a new one', async () => {
  const { id, cookie } = await project('once');
  const a = await connect(server.base, id, cookie);
  fileOf(a.doc, 'one.bdtalk').insert(0, '[b2b2b2] One.\n[b2b2b2] Copy of one.\n');
  fileOf(a.doc, 'two.bdtalk').insert(0, '[b2b2b2] Elsewhere.\n');
  await eventually(() => {
    const all = [...keysIn(fileOf(a.doc, 'one.bdtalk').toString()), ...keysIn(fileOf(a.doc, 'two.bdtalk').toString())];
    return all.length === 3 && new Set(all).size === 3;
  });
  assert.match(fileOf(a.doc, 'one.bdtalk').toString(), /^\[b2b2b2\] One\./, 'the first line to have a key keeps it');
  await a.close();
});

test('talk sync: marking a file as dialogue keys it', async () => {
  const { id, cookie } = await project('typed');
  const a = await connect(server.base, id, cookie);
  fileOf(a.doc, 'scene.txt').insert(0, 'Guard: Halt.\n');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(fileOf(a.doc, 'scene.txt').toString(), 'Guard: Halt.\n');
  a.doc.getMap('fileTypes').set('scene.txt', 'talk');
  await eventually(() => keysIn(fileOf(a.doc, 'scene.txt').toString()).length === 1);
  await a.close();
});
