// The editor's own reading of expressions: the cases in talk-expr-cases.json marked "both" are also
// worked out by Godot (test/talk-godot.test.ts), so a variable means the same in the preview and the game.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { asLiteral, evaluate, float, gameNames, int, literal, toText, type Value } from '../shared/talk-expr.ts';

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
