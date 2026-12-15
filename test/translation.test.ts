// The translation table (shared/translation.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../shared/talk.ts';
import { addLocale, change, counts, dropGone, gather, readTable, setText, settle, STARTER, writeTable } from '../shared/translation.ts';

const gate = (text: string) => [{ path: 'dialogue/gate.bdtalk', talk: parse(text) }];
const GATE = '[b2b2b2] Guard: Halt, "friend".\n[c3c3c3] - Pay.\n    [d4d4d4] Guard: Thanks.\n$> door.open()\n';

test('translation: lines are brought in by key, in the order of the files, with who says them', () => {
  const first = gather(readTable(STARTER), gate(GATE));
  assert.deepEqual([first.added, first.changed, first.gone], [4, 0, 0]);
  assert.equal(writeTable(first.table), 'keys,_file,_speaker,en,_stale\nspeaker/Guard,,,Guard,\nb2b2b2,dialogue/gate.bdtalk,Guard,"Halt, ""friend"".",\nc3c3c3,dialogue/gate.bdtalk,,Pay.,\nd4d4d4,dialogue/gate.bdtalk,Guard,Thanks.,\n');
  // What is written reads back the same.
  assert.deepEqual(readTable(writeTable(first.table)), first.table);
});

test('translation: words that change mark their translations stale, a line that goes is kept as gone, and typing settles', () => {
  let table = gather(readTable(STARTER), gate(GATE)).table;
  table = addLocale(table, 'fr') as typeof table;
  table = addLocale(table, 'de') as typeof table;
  assert.equal(addLocale(table, 'fr'), 'The table already has fr.');
  assert.equal(typeof addLocale(table, 'French'), 'string');
  table = setText(setText(setText(table, 'b2b2b2', 'fr', 'Halte.'), 'd4d4d4', 'fr', 'Merci.'), 'c3c3c3', 'fr', 'Payer.');
  assert.deepEqual(counts(table, 'fr'), { done: 3, missing: 1, stale: 0, gone: 0 });
  assert.deepEqual(counts(table, 'de'), { done: 0, missing: 4, stale: 0, gone: 0 });
  // The guard says something else, and the thanks are cut.
  const next = gather(table, gate(GATE.replace('Halt, "friend".', 'Stop.').replace('    [d4d4d4] Guard: Thanks.\n', '')));
  assert.deepEqual([next.added, next.changed, next.gone], [0, 1, 1]);
  assert.equal(writeTable(next.table), 'keys,_file,_speaker,en,fr,de,_stale\nspeaker/Guard,,,Guard,,,\nb2b2b2,dialogue/gate.bdtalk,Guard,Stop.,Halte.,,fr\nc3c3c3,dialogue/gate.bdtalk,,Pay.,Payer.,,\nd4d4d4,dialogue/gate.bdtalk,Guard,Thanks.,Merci.,,gone\n');
  assert.deepEqual(counts(next.table, 'fr'), { done: 1, missing: 1, stale: 1, gone: 1 });
  // Still right as it is, or typed again: no longer stale. The line that is back is no longer gone.
  assert.deepEqual(counts(settle(next.table, 'b2b2b2', 'fr'), 'fr').stale, 0);
  assert.deepEqual(counts(setText(next.table, 'b2b2b2', 'fr', 'Stop.'), 'fr').stale, 0);
  const again = gather(next.table, gate(GATE));
  assert.deepEqual([again.back, counts(again.table, 'fr').gone], [1, 0]);
  assert.equal(dropGone(next.table).entries.length, 3);
});

test('translation: columns of notes are kept, a bad language is said, and one change turns a text into another', () => {
  const table = readTable('keys,_file,_speaker,en,French,_note,_stale\nb2b2b2,a.bdtalk,,Hi,Salut,check tone,\nb2b2b2,a.bdtalk,,Hi,Salut,,\n');
  assert.equal(table.problems.length, 2);
  assert.match(writeTable(table), /^keys,_file,_speaker,en,French,_note,_stale\nb2b2b2,a\.bdtalk,,Hi,Salut,check tone,\n$/);
  assert.deepEqual(change('a,b,c\n', 'a,xx,c\n'), [{ from: 2, to: 3, insert: 'xx' }]);
});
