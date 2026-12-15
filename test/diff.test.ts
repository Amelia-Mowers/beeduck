import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedSpan, changeSize, lineChanges } from '../shared/diff.ts';

test('diff: lines added, taken away and rewritten are found where they are', () => {
  assert.deepEqual(lineChanges('a\nb\nc', 'a\nb\nc'), []);
  assert.deepEqual(lineChanges('a\nb\nc', 'a\nx\nb\nc'), [{ at: 1, added: 1, removed: [] }]);
  assert.deepEqual(lineChanges('a\nb\nc', 'a\nc'), [{ at: 1, added: 0, removed: ['b'] }]);
  assert.deepEqual(lineChanges('a\nb\nc', 'a\nB!\nc'), [{ at: 1, added: 1, removed: ['b'] }]);
  assert.deepEqual(lineChanges('', 'a\nb'), [{ at: 0, added: 2, removed: [] }]);
  assert.deepEqual(lineChanges('a\nb', ''), [{ at: 0, added: 0, removed: ['a', 'b'] }]);
  assert.deepEqual(lineChanges('one\ntwo\nthree\nfour\nfive', 'one\n2\nthree\nfive\nsix'), [{ at: 1, added: 1, removed: ['two'] }, { at: 3, added: 0, removed: ['four'] }, { at: 4, added: 1, removed: [] }]);
  assert.deepEqual(changeSize(lineChanges('one\ntwo\nthree\nfour\nfive', 'one\n2\nthree\nfive\nsix')), { added: 2, removed: 2 });
  // Applying the changes to the old text gives the new one.
  const before = 'k\na\nb\nc\nd\ne\nf', after = 'a\nq\nc\nd\nz\nz\nf\ng';
  const lines = after.split('\n');
  const old: string[] = [];
  let at = 0;
  for (const change of lineChanges(before, after)) { old.push(...lines.slice(at, change.at), ...change.removed); at = change.at + change.added; }
  old.push(...lines.slice(at));
  assert.equal(old.join('\n'), before);
  assert.deepEqual(changedSpan('Guard: Halt, stranger.', 'Guard: Halt, traveller.'), { from: 13, to: 20 });
});
