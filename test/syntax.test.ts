// Every grammar the editor ships must load, its highlight query must compile,
// and incremental parsing must give the same tree as parsing from scratch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Parser } from 'web-tree-sitter';
import { EditorState } from '@codemirror/state';
// @ts-expect-error a plain JavaScript build script
import { buildGrammars } from '../web/build.mjs';
import { editTree, embedded, highlights, loadGrammar, syntaxErrors, type Grammar, type Reader } from '../web/src/syntax.ts';
import { dataProblems } from '../web/src/checks.ts';
import { DEFAULT_TYPES } from '../shared/filetypes.ts';

const dir = mkdtempSync(join(tmpdir(), 'beeduck-grammars-'));
const read: Reader = async (file) => readFileSync(join(dir, file));
let ids: string[] = [];
before(async () => { ids = (await buildGrammars(dir)).map((grammar: { id: string }) => grammar.id); });
after(() => rmSync(dir, { recursive: true, force: true }));

const SAMPLES: Record<string, string> = {
  json: '{ "slime": { "health": 40, "tags": ["a", true, null] } }',
  yaml: 'slime:\n  health: 40\n  tags: [a, b]\n',
  toml: '[slime]\nhealth = 40\nname = "Slime"\n',
  lua: 'local function hit(e, n)\n  e.health = e.health - n -- ouch\n  return e\nend\n',
  python: 'def hit(enemy, n=1):\n    """Hurt it."""\n    return enemy.health - n\n',
  javascript: 'export function hit(enemy, n = 1) {\n  return `left ${enemy.health - n}`; // ouch\n}\n',
  typescript: 'export function hit(enemy: Enemy, n: number = 1): number {\n  return enemy.health - n;\n}\n',
  csharp: 'public partial class Player : Node {\n  [Export] public int Health = 40;\n  public override void _Ready() { GD.Print("hi"); }\n}\n',
  html: '<!doctype html>\n<p class="note">Hello <b>there</b></p>\n',
  gdscript: '@tool\nclass_name Abilities extends RefCounted\n\nsignal hit(amount: int)\nconst MAX := 9\n@export var power: float = 1.5\n\nfunc damage(level: int, bonus := 0) -> int:\n\t# twice the level\n\tif level > MAX and not is_instance_valid(self):\n\t\treturn 0\n\tvar name := &"slash"\n\tprint("hit %s" % name, $Sprite.position.x)\n\treturn level * 2 + bonus\n',
  css: '.note > b { color: #d79921; margin: 0 4px; }\n',
};

test('every shipped grammar loads, parses a sample cleanly, and highlights it', async () => {
  assert.deepEqual([...ids].sort(), Object.keys(SAMPLES).sort(), 'each grammar has a sample here');
  for (const id of ids) {
    const grammar = await loadGrammar(id, read);
    const parser = new Parser();
    parser.setLanguage(grammar.language);
    const tree = parser.parse(SAMPLES[id])!;
    assert.deepEqual(syntaxErrors(tree), [], `${id}: the sample parses without errors`);
    const classes = new Set(highlights(grammar, tree, 0, SAMPLES[id].length).map((range) => range.cls));
    assert.ok(classes.size >= 3, `${id}: expected several kinds of highlight, got ${[...classes].join(', ')}`);
    tree.delete();
    parser.delete();
  }
});

test('the default file types only name grammars that exist', () => {
  for (const type of DEFAULT_TYPES) if (type.grammar) assert.ok(ids.includes(type.grammar), `${type.id} names the grammar ${type.grammar}`);
});

test('highlighting follows the query: the later pattern wins for the same node', async () => {
  const classesIn = async (id: string, text: string): Promise<Record<string, string>> => {
    const grammar = await loadGrammar(id, read);
    const parser = new Parser();
    parser.setLanguage(grammar.language);
    const tree = parser.parse(text)!;
    const found = Object.fromEntries(highlights(grammar, tree, 0, text.length).map((range) => [text.slice(range.from, range.to), range.cls]));
    tree.delete();
    parser.delete();
    return found;
  };
  const json = await classesIn('json', SAMPLES.json);
  assert.equal(json['"slime"'], 'ts-string', 'the later (string) pattern wins over the earlier key pattern, as upstream has it');
  assert.equal(json['"a"'], 'ts-string');
  assert.equal(json['40'], 'ts-number');
  assert.equal((await classesIn('javascript', SAMPLES.javascript))['hit'], 'ts-function');
});

test('a language embedded in another is parsed and highlighted as a layer', async () => {
  const [html, javascript, css] = await Promise.all(['html', 'javascript', 'css'].map((id) => loadGrammar(id, read)));
  const known: Record<string, Grammar> = { javascript, css };
  const text = '<p>Hi</p>\n<script>\n  const speed = 2; // fast\n</script>\n<style>p { color: red; }</style>\n<script>function go() { return speed }</script>\n';
  const parser = new Parser();
  parser.setLanguage(html.language);
  const tree = parser.parse(text)!;
  const inner = new Parser();

  const none = embedded(html, tree, text, inner, () => undefined);
  assert.deepEqual([none.layers.length, none.missing.sort()], [0, ['css', 'javascript']], 'languages not loaded yet are reported, not guessed');

  const { layers, missing } = embedded(html, tree, text, inner, (name) => known[name]);
  assert.deepEqual(missing, []);
  assert.deepEqual(layers.map((layer) => layer.grammar.id).sort(), ['css', 'javascript']);
  const script = layers.find((layer) => layer.grammar.id === 'javascript')!;
  const found = Object.fromEntries(highlights(script.grammar, script.tree, 0, text.length).map((range) => [text.slice(range.from, range.to), range.cls]));
  assert.equal(found['const'], 'ts-keyword');
  assert.equal(found['// fast'], 'ts-comment');
  assert.equal(found['function'], 'ts-keyword', 'both script blocks are in the one layer');
  assert.equal(found['Hi'], undefined, 'nothing outside the script is touched');
  assert.deepEqual(layers.flatMap((layer) => syntaxErrors(layer.tree)), []);

  const broken = text.replace('const speed = 2;', 'const = ;');
  const brokenTree = parser.parse(broken)!;
  const errors = embedded(html, brokenTree, broken, inner, (name) => known[name]).layers.flatMap((layer) => syntaxErrors(layer.tree));
  assert.ok(errors.length >= 1 && errors.every((error) => error.from > broken.indexOf('<script>') && error.from < broken.indexOf('</script>')), JSON.stringify(errors));
});

test('syntax errors are found where the text breaks', async () => {
  const grammar = await loadGrammar('json', read);
  const parser = new Parser();
  parser.setLanguage(grammar.language);
  const text = '{\n  "a": 1\n  "b": 2\n}';
  const errors = syntaxErrors(parser.parse(text)!);
  assert.ok(errors.length >= 1);
  assert.ok(errors.every((error) => error.from > 0 && error.to < text.length - 1), JSON.stringify(errors));
  assert.deepEqual(syntaxErrors(parser.parse('{ "a": [1, 2] }')!), []);
});

test('incremental parsing matches a parse from scratch, through random edits', async () => {
  for (const id of ['json', 'python', 'javascript']) {
    const grammar = await loadGrammar(id, read);
    const parser = new Parser();
    parser.setLanguage(grammar.language);
    let state = EditorState.create({ doc: SAMPLES[id] });
    let tree = parser.parse(state.doc.toString())!;
    let seed = 7;
    const random = (n: number): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const pieces = ['x', '\n', '  ', '"é😀"', '{', '}', ':', ',', '\n\n\t', '1', ''];
    for (let step = 0; step < 150; step++) {
      // One or two changes per transaction, as multiple cursors or a remote edit would make.
      const length = state.doc.length;
      const a = random(length + 1);
      const changes = [{ from: a, to: Math.min(length, a + random(4)), insert: pieces[random(pieces.length)] }];
      if (random(3) === 0 && changes[0].to < length) {
        const b = changes[0].to + random(length - changes[0].to) + 1;
        changes.push({ from: Math.min(b, length), to: Math.min(length, b + random(6)), insert: pieces[random(pieces.length)] });
      }
      const tr = state.update({ changes });
      editTree(tree, tr.changes, state.doc, tr.state.doc);
      const next = parser.parse(tr.state.doc.toString(), tree)!;
      tree.delete();
      tree = next;
      state = tr.state;
      const fresh = parser.parse(state.doc.toString())!;
      assert.equal(tree.rootNode.toString(), fresh.rootNode.toString(), `${id}: step ${step}`);
      fresh.delete();
    }
    tree.delete();
    parser.delete();
  }
});

test('strict data checks catch what a forgiving grammar lets through', () => {
  assert.deepEqual(dataProblems('json', ''), []);
  assert.deepEqual(dataProblems('json', '{"a": [1, 2]}'), []);
  const missingComma = '{\n  "a": 1\n  "b": 2\n}';
  const [problem] = dataProblems('json', missingComma);
  assert.equal(problem.severity, 'error');
  assert.equal(problem.from, missingComma.indexOf('"b"'));
  assert.equal(dataProblems('json', '{"a": 1,}').length, 1, 'a trailing comma');
  assert.match(dataProblems('json', '12')[0].message, /object or an array/);
  assert.deepEqual(dataProblems('csv', 'id,name\nsword,"Sword, big"\n\nmaul,Maul\n'), []);
  const ragged = dataProblems('csv', 'id,name\nsword\nmaul,Maul,9\n');
  assert.deepEqual(ragged.map((p) => [p.severity, p.message]), [
    ['warning', 'This row has 1 cell; the header row has 2'],
    ['warning', 'This row has 3 cells; the header row has 2'],
  ]);
  assert.match(dataProblems('csv', 'id,name\nsword,"Sword\n')[0].message, /never closed/);
  assert.deepEqual(dataProblems('', 'anything {'), []);
});
