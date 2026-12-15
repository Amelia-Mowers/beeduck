// BeeDuck Talk: the parser and the rules for keys. The cases in talk-cases.json
// are shared with the game's parser, so the two cannot drift apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyEdits, importProblems, keyEdits, keysIn, newKey, parse, validKey, variableProblems, withoutKeys, type Node } from '../shared/talk.ts';
import { int, readData } from '../shared/talk-expr.ts';

type Case = { name: string; text: string; sections?: unknown; vars?: unknown; data?: unknown; imports?: unknown; problems: number; says?: string };
const cases = JSON.parse(readFileSync(new URL('./talk-cases.json', import.meta.url), 'utf8')) as Case[];

/** The tree without line numbers, which the cases leave out. */
const bare = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(bare);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== 'line').map(([name, inner]) => [name, bare(inner)]));
};

for (const entry of cases) {
  test(`talk: ${entry.name}`, () => {
    const talk = parse(entry.text);
    assert.equal(talk.problems.length, entry.problems, JSON.stringify(talk.problems));
    if (entry.says) assert.ok(talk.problems.some((problem) => problem.message.includes(entry.says!)), JSON.stringify(talk.problems));
    if (entry.sections) assert.deepEqual(bare(talk.sections), entry.sections);
    if (entry.vars) assert.deepEqual(talk.vars.map((found) => ({ name: found.name, value: typeof found.value === 'object' ? found.value.n : found.value, ...(found.temp ? { temp: true } : {}) })), entry.vars);
    if (entry.data) assert.deepEqual(talk.data.map((found) => ({ name: found.name, path: found.path })), entry.data);
    if (entry.imports) assert.deepEqual(talk.imports.map((found) => ({ name: found.name, path: found.path })), entry.imports);
    for (const problem of talk.problems) assert.ok(problem.from >= 0 && problem.to > problem.from && problem.from <= entry.text.length);
  });
}

/** Keys in a fixed order, so a test can say which line got which. */
const counter = (): (() => string) => { let n = 0; return () => `k${String(++n).padStart(5, '2')}`.replace(/1/g, 'b').replace(/0/g, 'c'); };
const keyed = (text: string, taken = new Set<string>(), mayKeep?: (key: string) => boolean): string => applyEdits(text, keyEdits(text, taken, counter(), mayKeep));

test('talk keys: a new key is six characters with no vowels, a letter and a digit', () => {
  for (let i = 0; i < 200; i++) {
    const key = newKey((n) => Math.floor(Math.random() * n));
    assert.match(key, /^[bcdfghjkmnpqrstvwxz2-9]{6}$/);
    assert.ok(validKey(key));
  }
  assert.ok(!validKey('shhhhh') && !validKey('222222') && !validKey('abc123') && !validKey('k3f9x'));
});

test('talk keys: lines, choices and jump-and-returns get keys; nothing else does', () => {
  const out = keyed('~ gate\n# note\nGuard: Halt.\n- A friend.\n    $> guard.trust += 1\n    =>< rules\n    => END\nif x\n    Guard: Hm.\n\n~ rules\nNo running.\n');
  const lines = out.split('\n');
  const has = lines.map((line) => /^\s*\[[a-z0-9]{6}\] /.test(line));
  assert.deepEqual(has, [false, false, true, true, false, true, false, false, true, false, false, true, false]);
  assert.match(lines[5], /^    \[[a-z0-9]{6}\] =>< rules$/, 'the key goes after the indentation');
  assert.equal(new Set(keysIn(out)).size, 5);
  assert.equal(parse(out).problems.length, 0);
  assert.equal(keyed(out), out, 'a file with every key right is left alone');
});

test('talk keys: the second of two lines with one key gets a new one; a key in use elsewhere is replaced', () => {
  const out = keyed('[b2b2b2] One.\n[b2b2b2] Two.\n');
  assert.match(out, /^\[b2b2b2\] One\.\n\[(?!b2b2b2)[a-z0-9]{6}\] Two\.\n$/);
  const elsewhere = keyed('[b2b2b2] One.\n', new Set(['b2b2b2']));
  assert.doesNotMatch(elsewhere, /b2b2b2/);
});

test('talk keys: a key nobody was given is replaced', () => {
  const out = keyed('[b2b2b2] One.\n[c3c3c3] Two.\n', new Set(), (key) => key === 'b2b2b2');
  assert.match(out, /^\[b2b2b2\] One\.\n\[(?!c3c3c3)[a-z0-9]{6}\] Two\.\n$/);
});

test('talk keys: a key is taken off a line that should not have one, and out of the middle of a line', () => {
  assert.equal(keyed('[b2b2b2] # was a line\n[c3c3c3] $> x = 1\n[d4d4d4] => END\n~ END2\n'), '# was a line\n$> x = 1\n=> END\n~ END2\n');
  assert.equal(keyed('[b2b2b2] One. [c3c3c3] Two.\n'), '[b2b2b2] One. Two.\n', 'joining two lines keeps the first key');
  assert.match(keyed('Guard: [shhhhh] quiet\n'), /^\[[a-z0-9]{6}\] Guard: \[shhhhh\] quiet\n$/, 'ordinary bracketed text is not a key');
});

test('talk keys: ordinary typing does not cost a line its key', () => {
  assert.match(keyed('[b2b2b2] \nOne.\n'), /^\[b2b2b2\] \n\[(?!b2b2b2)[a-z0-9]{6}\] One\.\n$/, 'a line emptied of its text keeps its key, to be rewritten');
  assert.equal(keyed('[b2b2b2]\n'), '[b2b2b2]\n');
  assert.equal(keyed('Oh, [b2b2b2] One.\n'), '[b2b2b2] Oh, One.\n', 'typing in front of the key');
  assert.match(keyed('[b2b2b2] One.\n\n\nTwo.\n'), /^\[b2b2b2\] One\.\n\n\n\[(?!b2b2b2)[a-z0-9]{6}\] Two\.\n$/, 'a new line below is a new line');
});

test('talk keys: copied and pasted text carries no keys', () => {
  assert.equal(withoutKeys('[b2b2b2] One.\n    [c3c3c3] - Two. [shhhhh]\n=> END'), 'One.\n    - Two. [shhhhh]\n=> END');
});

test('talk: spans cover the key, the speaker, tags, values and targets, in the right places', () => {
  const text = '    [k3f9x2] Guard: [#stern] You have {{gold}}.\n=>< rules\n~ rules\n';
  const talk = parse(text);
  const cut = (kind: string): string[] => talk.lines.flatMap((line) => line.spans).filter((span) => span.kind === kind).map((span) => text.slice(span.from, span.to));
  assert.deepEqual(cut('key'), ['[k3f9x2] ']);
  assert.deepEqual(cut('speaker'), ['Guard:']);
  assert.deepEqual(cut('tag'), ['[#stern]']);
  assert.deepEqual(cut('code'), ['{{gold}}']);
  assert.deepEqual(cut('target'), ['rules']);
  assert.deepEqual(cut('keyword'), ['=><']);
  assert.deepEqual(cut('section'), ['~ rules']);
});

test('talk: BBCode and tags in the middle of a line are coloured, and stay in the text for the game', () => {
  const text = '[k3f9x2] Guard: [#stern, #mood=angry] [b]Halt.[/b] [#wait=0.5] Who [color=red]goes[/color] \\[there] at 10:30?\n[b7d2rt] - [i]Run.[/i] [if fast]\n';
  const talk = parse(text);
  const cut = (kind: string): string[] => talk.lines.flatMap((line) => line.spans).filter((span) => span.kind === kind).map((span) => text.slice(span.from, span.to));
  assert.deepEqual(cut('tag'), ['[#stern, #mood=angry]', '[#wait=0.5]']);
  assert.deepEqual(cut('markup'), ['[b]', '[/b]', '[color=red]', '[/color]', '\\[', '[i]', '[/i]']);
  assert.deepEqual(talk.problems, []);
  const line = talk.sections[0].body[0];
  assert.ok(line.kind === 'line');
  assert.deepEqual(line.tags, ['stern', 'mood=angry']);
  assert.equal(line.text, '[b]Halt.[/b] [#wait=0.5] Who [color=red]goes[/color] \\[there] at 10:30?');
  assert.equal(line.choices[0].text, '[i]Run.[/i]');
});

test('talk: every line number in the tree points at its own line', () => {
  const text = '~ a\n[b2b2b2] One.\n[c3c3c3] - Pick.\n    $> x = 1\n';
  const talk = parse(text);
  const first = talk.sections[0].body[0] as Extract<Node, { kind: 'line' }>;
  assert.equal(first.line, 1);
  assert.equal(first.choices[0].line, 2);
  assert.equal(first.choices[0].body[0].line, 3);
});

test('talk: what a file asks of the project\'s variables and data is checked against the whole project', () => {
  const items = readData('items', 'csv', '', [['id', 'damage'], ['sword', '7']]);
  const text = 'import "vars.bdtalk" as vars\ndata items = "data/items.csv"\ndata lost = "data/lost.json"\ndata gold = "g.json"\nvar items = 1\n'
    + 'Guard: {{items.sword.damage}} {{items.swrod.damage}} {{lost.anything}}\nif items.sword.dmg > 1 or player.x\n    set gold = items.sword.damage + player.x\nset items = 1\n$> items.sword.damage = 2\n$> gold = 2\n- Go. [if items.axe.damage > 1]\n';
  const found = variableProblems(parse(text), 'a.bdtalk', new Map([['gold', { value: int(1), path: 'vars.bdtalk' }]]), new Map([
    ['items', { path: 'data/items.csv', from: 'a.bdtalk', value: items }],
    ['lost', { path: 'data/lost.json', from: 'a.bdtalk', value: null, why: 'data/lost.json is not a file in this project' }],
  ]));
  assert.deepEqual(found.map((problem) => [text.slice(0, problem.from).split('\n').length, problem.message]), [
    [3, 'data/lost.json is not a file in this project'],
    [4, 'There is already a variable named gold, in vars.bdtalk'],
    [5, 'items already names a data file, in a.bdtalk'],
    [6, 'items has no "swrod".'],
    [7, 'items.sword has no "dmg".'],
    [8, 'A set line works with variables and data only, and "player" is neither. To change the game, use $>.'],
    [9, 'items is the project\'s data, which dialogue reads and does not change. Edit data/items.csv to change it.'],
    [10, 'items is the project\'s data, which dialogue reads and does not change. Edit data/items.csv to change it.'],
    [11, 'gold is a variable: change it with "set gold = 2", so the change can be undone.'],
    [12, 'items has no "axe".'],
  ]);
});

test('talk: a file names the variables and data it declares and those of the files it imports, and no others', () => {
  const declared = new Map([['gold', { value: int(1), path: 'vars.bdtalk' }], ['pears', { value: int(2), path: 'market.bdtalk' }], ['mine', { value: int(0), path: 'a.bdtalk' }]]);
  const named = new Map([['items', { path: 'data/items.csv', from: 'market.bdtalk', value: readData('items', 'csv', '', [['id', 'damage'], ['sword', '7']]) }]]);
  const text = 'import "vars.bdtalk" as vars\nvar mine = 0\nGuard: {{gold}} {{mine}} {{pears}}\nset pears += gold\nif items.sword.damage > pears\n    set mine = gold\n';
  const lines = (found: { from: number; message: string }[]): [number, string][] => found.map((problem) => [text.slice(0, problem.from).split('\n').length, problem.message]);
  const fix = 'At the top of the file: import "market.bdtalk" as market';
  assert.deepEqual(lines(variableProblems(parse(text), 'a.bdtalk', declared, named)), [
    [3, `pears is declared in market.bdtalk, which this file does not import. ${fix}.`],
    [4, `pears is declared in market.bdtalk, which this file does not import. ${fix}.`],
    [5, `pears is declared in market.bdtalk, which this file does not import. ${fix}.`],
    [5, `items is declared in market.bdtalk, which this file does not import. ${fix}.`],
  ]);
  // With the import, nothing is wrong: what market.bdtalk imports in turn would still be out of reach.
  assert.deepEqual(variableProblems(parse(`import "market.bdtalk" as market\n${text}`), 'a.bdtalk', declared, named), []);

  // What an import names has to be there, not be the file itself, and have the label a jump asks for.
  const other = parse('~ stalls\n@inside\nSeller: Pears!\n@end inside\n');
  const jumps = 'import "market.bdtalk" as market\nimport "gone.bdtalk" as gone\nimport "a.bdtalk" as me\n=> market/stalls\n=>< market/inside\n=> market/nowhere\n=> gone/away\n';
  assert.deepEqual(importProblems(parse(jumps), 'a.bdtalk', (path) => path === 'market.bdtalk' ? other : null).map((problem) => [jumps.slice(0, problem.from).split('\n').length, problem.message]), [
    [2, 'There is no dialogue file at gone.bdtalk in this project. An import gives the file\'s whole path.'],
    [3, 'A file does not import itself: its own labels are jumped to by name alone.'],
    [6, 'market.bdtalk has no label or section named nowhere'],
  ]);

  // seen("key") asks about a line of this file or of a file it imports: only those keys are kept track of there.
  const keyed = parse('[f5f5f5] Seller: Pears!\n');
  const asks = 'import "market.bdtalk" as market\n[b2b2b2] Guard: Hm.\nif seen("b2b2b2") and seen("f5f5f5") and seen("zzzzzz")\n    [c3c3c3] Guard: Ha.\n# seen("nope")\n';
  assert.deepEqual(parse(asks).watched, ['b2b2b2', 'f5f5f5', 'zzzzzz']);
  assert.deepEqual(importProblems(parse(asks), 'a.bdtalk', (path) => path === 'market.bdtalk' ? keyed : null).map((problem) => [asks.slice(problem.from, problem.to), problem.message]), [
    ['zzzzzz', 'No line of this file, or of a file it imports, has the key zzzzzz.'],
  ]);
});
