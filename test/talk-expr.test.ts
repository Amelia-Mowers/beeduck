// The editor's own reading of expressions: the cases in talk-expr-cases.json marked "both" are also
// worked out by Godot (test/talk-godot.test.ts), so a variable means the same in the preview and the game.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { asLiteral, type Data, dataMisses, evaluate, float, gameNames, int, literal, readData, toText, type Value } from '../shared/talk-expr.ts';

const cases = JSON.parse(readFileSync(new URL('./talk-expr-cases.json', import.meta.url), 'utf8')) as { vars: Record<string, unknown>; both: [string, string | null][]; preview: [string, string | null][] };
export const vars = new Map<string, Value>(Object.entries(cases.vars).map(([name, value]) => [name, typeof value === 'number' ? (Number.isInteger(value) ? int(value) : float(value)) : value as Value]));

for (const [code, expected] of [...cases.both, ...cases.preview]) {
  test(`expression: ${code}`, () => {
    const result = evaluate(code, vars);
    assert.equal(result.ok ? toText(result.value) : null, expected, result.ok ? undefined : result.why);
  });
}

test('expression: what is the game\'s is named, and a failure says why', () => {
  assert.deepEqual(gameNames('gold > 5 and player.has(key) or str(flags.x) == name', vars), ['player', 'key', 'flags']);
  assert.deepEqual(gameNames('max(gold, 2) + abs(gold) > 0 and preview', vars), []);
  const unknown = evaluate('player.gold > 5', vars);
  assert.ok(!unknown.ok && unknown.why.includes('"player" is the game\'s'));
});

test('expression: plain values as written after var, and back again', () => {
  assert.deepEqual([literal('10'), literal('-2.5'), literal('true'), literal('"a \\"b\\""'), literal('gold'), literal('1 + 1'), literal("'x'")], [int(10), float(-2.5), true, 'a "b"', null, null, null]);
  assert.deepEqual([asLiteral(int(10)), asLiteral(float(2)), asLiteral(false), asLiteral('a "b"')], ['10', '2.0', 'false', '"a \\"b\\""']);
});

test('expression: the project\'s data is read by name, row and column, and what is not in it is said', () => {
  const items = readData('items', 'csv', '', [['id', ' name', 'damage', 'two'], ['sword', 'Sword', '7', 'true'], ['maul', 'Maul', '12.5', 'false'], ['']])!;
  const enemies = readData('enemies', 'json', '{"slime":{"health":30,"speed":1.5,"drops":["goo","coin"],"note":null},"7.0":7.0}')!;
  assert.equal(readData('broken', 'json', '{'), null);
  const names = new Map<string, Value | Data>([...vars, ['items', items], ['enemies', enemies], ['weapon', 'sword']]);
  const says = (code: string): string => { const result = evaluate(code, names); return result.ok ? toText(result.value) : `no: ${result.why}`; };
  assert.deepEqual([
    'items.sword.damage', 'items[weapon].damage / 2', 'items.maul.damage', 'items["maul"].name + "!"', 'items.sword.two and not items.maul.two',
    'enemies.slime.drops[1]', 'enemies.slime.drops[-1]', 'enemies.slime.drops.size()', 'items.size()', 'enemies["7.0"]',
    '"goo" in enemies.slime.drops', '"axe" in items', 'items.has(weapon)', 'enemies.slime.get("armour", 0)', 'enemies.slime.get("health", 0)',
  ].map(says), ['7', '3', '12.5', 'Maul!', 'true', 'coin', 'coin', '2', '2', '7', 'true', 'false', 'true', '0', '30']);
  assert.deepEqual(['items.swrod.damage', 'enemies.slime', 'enemies.slime.note', 'enemies.slime.drops[5]', 'items[player.weapon].damage', 'items.sword.damage.x', 'items.keys()'].map(says), [
    'no: items has no "swrod"', 'no: enemies.slime is a whole table here: name one value in it, as in enemies.slime.name', 'no: enemies.slime.note is empty',
    'no: enemies.slime.drops has 2 in it, so there is no enemies.slime.drops[5]', 'no: "player" is the game\'s to know, so the preview cannot tell', 'no: A plain value has nothing inside it to read',
    'no: The preview reads data with .get(), .has() and .size(): it does not know .keys() with 0 in the brackets',
  ]);
  // What is missing is found wherever it is written, even where the answer does not hang on it; what the game decides is not guessed at.
  assert.deepEqual(dataMisses('gold > 100 and items.nope.x > 1 or enemies.slime.drops[9]', names), ['items has no "nope"', 'enemies.slime.drops has 2 in it, so there is no enemies.slime.drops[9]']);
  assert.deepEqual(dataMisses('items[player.weapon].damage + items.get("axe", 0)', names), []);
  assert.deepEqual(gameNames('items.sword.damage > enemies.slime.health and player.alive', names), ['player']);
});
