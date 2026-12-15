// Comments and line notes, kept beside a file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { archive, cleanStatuses, DEFAULT_STATUSES, findQuote, mentions, newId, quoteAt, readNotes, reply, setLine, startThread, stateOfLine } from '../shared/notes.ts';
import { readView, writeBack } from '../shared/view.ts';
import type { TextEdit } from '../shared/board.ts';
import type { Project } from '../shared/md.ts';

const apply = (text: string, edits: TextEdit[]): string => [...edits].sort((a, b) => b.from - a.from).reduce((now, edit) => now.slice(0, edit.from) + edit.insert + now.slice(edit.to), text);
const isDefault = (id: string): boolean => id === 'draft';
const watch = (id: string): boolean => id === 'final';

test('comments: threads, replies and archiving are lines added to the file, and nothing is deleted', () => {
  let file = '';
  file = apply(file, startThread(file, 'k3f9q2', { key: 'b2b2b2' }, { by: 'mia', at: 10, text: 'Too long?' }));
  file = apply(file, startThread(file, 'm4m4m4', null, { by: 'dana', at: 11, text: 'About the whole file. @mia look' }));
  file = apply(file, reply(file, 'k3f9q2', { by: 'dana', at: 12, text: 'Cut it.' }));
  assert.equal(file.split('\n').length, 4, 'one thing per line');
  let notes = readNotes(file);
  assert.deepEqual(notes.threads.map((thread) => [thread.id, thread.on, thread.by, thread.text, thread.replies.map((said) => said.text), thread.archived]),
    [['k3f9q2', { key: 'b2b2b2' }, 'mia', 'Too long?', ['Cut it.'], null], ['m4m4m4', null, 'dana', 'About the whole file. @mia look', [], null]]);
  file = apply(file, archive(file, 'k3f9q2', true, { by: 'mia', at: 13 }));
  assert.deepEqual(archive(file, 'k3f9q2', true, { by: 'mia', at: 14 }), [], 'archived once');
  notes = readNotes(file);
  assert.deepEqual(notes.threads[0].archived, { by: 'mia', at: 13 });
  assert.match(file, /Too long\?/, 'the words are still in the file');
  file = apply(file, archive(file, 'k3f9q2', false, { by: 'mia', at: 15 }));
  assert.equal(readNotes(file).threads[0].archived, null);
  // What cannot be read is left alone and counted; a reply above its thread still finds it.
  const odd = readNotes('not json\n{"reply":"k3f9q2","by":"a","at":2,"text":"early"}\n{"thread":"k3f9q2","by":"b","at":1,"text":"first"}\n{"reply":"zzzzzz","by":"a","at":3,"text":"lost"}\n');
  assert.equal(odd.unread, 2);
  assert.deepEqual(odd.threads[0].replies.map((said) => said.text), ['early']);
  assert.deepEqual(mentions('@dana can you check, and @Sam-2? mail me at a@b.c'), ['dana', 'sam-2']);
  assert.match(newId(() => 3), /^[a-z0-9]{6}$/);
});

test('comments: quoted words are found again after the text around them changes', () => {
  const text = 'The maul hits hard. The maul is slow. Nothing else is.';
  const on = quoteAt(text, 24, 28) as { quote: string; before: string; after: string };
  assert.equal(on.quote, 'maul');
  assert.deepEqual(findQuote(text, on), { from: 24, to: 28 });
  assert.deepEqual(findQuote(`Intro. ${text}`, on), { from: 31, to: 35 }, 'moved along');
  assert.deepEqual(findQuote('The maul hits hard. The maul is very slow.', on), { from: 24, to: 28 }, 'the nearer of two by what is around it');
  assert.equal(findQuote('The axe hits hard.', on), null, 'gone');
  assert.equal(findQuote('A maul. One more maul', { quote: 'maul', before: 'xx', after: 'yy' }), null, 'in two places and neither looks right');
});

test('line notes: a status or an owner is one line by key, and the default status is no line at all', () => {
  let file = '';
  file = apply(file, setLine(file, 'b2b2b2', { status: 'final' }, 'Halt!', isDefault, watch));
  assert.equal(file, '{"line":"b2b2b2","status":"final","final":"Halt!"}\n');
  file = apply(file, setLine(file, 'b2b2b2', { owner: 'dana' }, 'Halt, you!', isDefault, watch));
  assert.equal(file, '{"line":"b2b2b2","status":"final","owner":"dana","final":"Halt!"}\n', 'an owner does not say the words are right');
  assert.deepEqual(stateOfLine(readNotes(file).lines.get('b2b2b2'), 'Halt, you!', DEFAULT_STATUSES), { status: DEFAULT_STATUSES.list[2], owner: 'dana', changed: true });
  file = apply(file, setLine(file, 'b2b2b2', { status: 'final' }, 'Halt, you!', isDefault, watch));
  assert.equal(stateOfLine(readNotes(file).lines.get('b2b2b2'), 'Halt, you!', DEFAULT_STATUSES).changed, false, 'said final again');
  file = apply(file, setLine(file, 'c3c3c3', { status: 'outline' }, 'x', isDefault, watch));
  file = apply(file, setLine(file, 'b2b2b2', { status: 'draft' }, 'x', isDefault, watch));
  assert.equal(file, '{"line":"b2b2b2","owner":"dana"}\n{"line":"c3c3c3","status":"outline"}\n');
  file = apply(file, setLine(file, 'b2b2b2', { owner: '' }, 'x', isDefault, watch));
  assert.equal(file, '{"line":"c3c3c3","status":"outline"}\n', 'nothing to say about it: no line');
  assert.deepEqual(stateOfLine(undefined, 'x', DEFAULT_STATUSES), { status: DEFAULT_STATUSES.list[1], owner: '', changed: false });
  assert.equal(cleanStatuses({ list: [{ id: 'todo', name: 'To do', color: 'pink' }, { id: 'bad id' }], default: 'nope' }).default, 'todo');
  assert.equal(cleanStatuses('x'), DEFAULT_STATUSES);
});

test('views: "from lines" is every line of dialogue with its status and owner, and writes them beside the file', () => {
  const texts = new Map<string, string>([
    ['gate.bdtalk', '[b2b2b2] Guard: Halt! The bridge is closed.\n[c3c3c3] - Ask why.\n    [d4d4d4] Guard: Slimes.\n'],
    ['gate.bdtalk.comments', '{"line":"b2b2b2","status":"final","owner":"dana","final":"Halt!"}\n{"thread":"k3f9q2","on":{"key":"d4d4d4"},"by":"mia","at":1,"text":"?"}\n'],
    ['act2/market.bdtalk', '[f5f5f5] Merchant: Pears!\n'],
  ]);
  const project: Project = { paths: () => [...texts.keys()], text: (path) => texts.get(path), format: (path) => (path.endsWith('.bdtalk') ? 'talk' : ''), names: () => new Map() };
  const view = readView('queue.view', 'from lines\nshow speaker, text, status, owner, changed, words, comments, file\n', project);
  assert.deepEqual(view.problems, []);
  assert.deepEqual(view.answer.rows.map((row) => row.cells), [
    ['Merchant', 'Pears!', 'draft', '', 'false', '1', '0', 'market'],
    ['Guard', 'Halt! The bridge is closed.', 'final', 'dana', 'true', '5', '0', 'gate'],
    ['', 'Ask why.', 'draft', '', 'false', '2', '0', 'gate'],
    ['Guard', 'Slimes.', 'draft', '', 'false', '1', '1', 'gate'],
  ]);
  assert.deepEqual(readView('q.view', 'from lines in act2\nwhere status == "draft"\ncount\n', project).answer.footer, ['1 row']);
  const row = view.answer.rows[3];
  const written = writeBack(row, 'status', 'Final', project);
  assert.ok('path' in written && written.path === 'gate.bdtalk.comments');
  assert.match(apply(texts.get('gate.bdtalk.comments')!, 'edits' in written ? written.edits : []), /\{"line":"d4d4d4","status":"final","final":"Slimes\."\}\n$/);
  const owner = writeBack(view.answer.rows[0], 'owner', '@sam', project);
  assert.deepEqual(owner, { path: 'act2/market.bdtalk.comments', edits: [{ from: 0, to: 0, insert: '{"line":"f5f5f5","owner":"sam"}\n' }] }, 'a file that is not there yet is written from nothing');
  assert.ok('why' in writeBack(row, 'status', 'shipped', project));
  assert.ok('why' in writeBack(row, 'text', 'x', project));
});
