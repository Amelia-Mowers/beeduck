import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanType } from '../shared/filetypes.ts';
import { csvValue, locateCsv, locateJson, schemaCheck, schemaProblems, validate } from '../shared/schema.ts';

const ENEMIES = {
  type: 'object',
  additionalProperties: { $ref: '#/$defs/enemy' },
  $defs: {
    enemy: {
      type: 'object',
      required: ['health', 'weapon'],
      additionalProperties: false,
      properties: {
        health: { type: 'integer', minimum: 1, maximum: 999 },
        weapon: { enum: ['sword', 'maul', 'bow'] },
        speed: { type: 'number', exclusiveMinimum: 0 },
        name: { type: 'string', minLength: 1, maxLength: 20, pattern: '^[A-Z]' },
        drops: { type: 'array', items: { type: 'string' }, maxItems: 2, uniqueItems: true },
      },
    },
  },
};
test('schema: the cases the game\'s checker is also held to', async () => {
  const { readFileSync } = await import('node:fs');
  const cases = JSON.parse(readFileSync(new URL('./schema-cases.json', import.meta.url), 'utf8')) as { name: string; schema: unknown; json?: string; csv?: string; expect: string[] }[];
  for (const entry of cases) {
    const root = entry.csv !== undefined ? locateCsv(entry.csv) : locateJson(entry.json!);
    assert.deepEqual(validate(root, entry.schema, { rows: entry.csv !== undefined }).map((problem) => problem.message), entry.expect, entry.name);
  }
});

/** What is wrong, with the text each problem points at. */
const said = (text: string, schema: unknown, rows = false): [string, string][] =>
  validate(rows ? locateCsv(text) : locateJson(text), schema, { rows }).map((problem) => [text.slice(problem.from, problem.to), problem.message]);

test('schema: a file that fits has no problems', () => {
  assert.deepEqual(said('{"slime":{"health":30,"weapon":"sword","speed":0.5,"name":"Slime","drops":["gel"]}}', ENEMIES), []);
  assert.deepEqual(said('{}', ENEMIES), []);
});

test('schema: each problem names the value and points at its characters', () => {
  const text = `{
  "slime": { "health": 0, "weapon": "spoon", "speed": 0, "name": "slime king of the green marsh", "drops": ["gel", "gel", "eye"] },
  "bat": { "health": 2.5, "wings": 2 },
  "boss": "big"
}`;
  assert.deepEqual(said(text, ENEMIES), [
    ['0', 'slime.health must be at least 1, but it is 0'],
    ['"spoon"', 'slime.weapon must be one of "sword", "maul", "bow", but it is "spoon"'],
    ['0', 'slime.speed must be more than 0, but it is 0'],
    ['"slime king of the green marsh"', 'slime.name must be at most 20 characters long, but it is 29'],
    ['"slime king of the green marsh"', 'slime.name does not match the pattern ^[A-Z]'],
    ['[', 'slime.drops must have at most 2 entries, but it has 3'],
    ['"gel"', 'slime.drops[1] is the same as an earlier entry; entries must all differ'],
    ['{', 'bat has no "weapon", which is required'],
    ['2.5', 'bat.health must be a whole number, but it is not whole'],
    ['"wings"', 'bat has "wings", which the schema does not list'],
    ['"big"', 'boss must be an object, but it is text'],
  ]);
});

test('schema: a table is checked row by row, with cells read as a game reads them', () => {
  const schema = { type: 'array', items: { type: 'object', required: ['id', 'damage'], properties: { id: { type: 'string', minLength: 1 }, damage: { type: 'number', minimum: 0 }, two_handed: { type: 'boolean' } } } };
  const text = 'id,name,damage,two_handed\nsword,Sword,7,false\nmaul,"Maul, ""the big one""",-2,yes\n,Fist\n';
  assert.deepEqual(said(text, schema, true), [
    ['-2', 'Row 2, damage must be at least 0, but it is -2'],
    ['yes', 'Row 2, two_handed must be true or false, but it is text'],
    [',', 'Row 3 has no "damage", which is required'],
    [',', 'Row 3, id must not be empty'],
  ]);
  assert.deepEqual([csvValue('7'), csvValue(' 12.5 '), csvValue('true'), csvValue('1e3'), csvValue('07a'), csvValue('')], [7, 12.5, true, 1000, '07a', '']);
});

test('schema: anyOf, oneOf, allOf, not, const and references to the whole schema', () => {
  const tree = { type: 'object', properties: { value: { anyOf: [{ type: 'number' }, { type: 'string', maxLength: 3 }] }, kids: { type: 'array', items: { $ref: '#' } }, kind: { const: 'node' }, mode: { oneOf: [{ type: 'number' }, { minimum: 5 }] }, code: { allOf: [{ type: 'string' }, { not: { enum: ['root'] } }] } } };
  assert.deepEqual(said('{"value":"abc","kind":"node","mode":"x","code":"leaf","kids":[{"value":1,"kids":[]}]}', tree), []);
  assert.deepEqual(said('{"value":"abcd","kind":"leaf","mode":7,"code":"root","kids":[{"value":true}]}', tree).map(([, message]) => message), [
    'value fits none of the 2 forms the schema allows (nearest: value must be a number, but it is text)',
    'kind must be "node"',
    'mode fits 2 of the forms the schema allows, and must fit exactly one',
    'code is a value the schema rules out',
    'kids[0].value fits none of the 2 forms the schema allows (nearest: kids[0].value must be a number, but it is true or false)',
  ]);
  assert.deepEqual(said('[1]', false).map(([, message]) => message), ['This file is not allowed here']);
  assert.deepEqual(said('[1]', true), []);
});

test('schema: a schema that refers to itself forever, or a flood of problems, stops', () => {
  assert.deepEqual(said('1', { $ref: '#' }), []);
  const many = JSON.stringify(Array.from({ length: 5000 }, () => 'x'));
  assert.equal(validate(locateJson(many), { items: { type: 'number' } }).length, 100);
});

test('schema: what the checker does not apply is said on the schema file itself', () => {
  const text = '{ "type": "objekt", "if": {}, "properties": { "a": { "minimum": "1", "format": "date" }, "b": 3 }, "required": "a", "$ref": "other.json", "pattern": "(", "description": "fine", "$defs": { "x": { "enum": 1 } } }';
  assert.deepEqual(schemaProblems(locateJson(text)).map((problem) => [text.slice(problem.from, problem.to), problem.message]), [
    ['"objekt"', 'A type is one of object, array, string, number, integer, boolean, null'],
    ['"if"', 'BeeDuck does not check "if". It is ignored.'],
    ['"1"', '"minimum" takes a number'],
    ['"format"', 'BeeDuck does not check "format". It is ignored.'],
    ['3', 'A schema is an object of rules, or true (anything) or false (nothing)'],
    ['"a"', '"required" takes a list of property names'],
    ['"other.json"', 'BeeDuck follows references inside this file only, written "#/$defs/name"'],
    ['"("', 'This pattern is not a valid regular expression, so it is ignored'],
    ['1', '"enum" takes a list of allowed values'],
  ]);
  assert.deepEqual(schemaProblems(locateJson(JSON.stringify(ENEMIES))), []);
});

test('schema: a missing or broken schema is said once, and nothing is checked', () => {
  assert.match(schemaCheck('json', '{"a":1}', 'schemas/x.json', null)[0].message, /schemas\/x\.json, which does not exist/);
  assert.match(schemaCheck('json', '{"a":1}', 'schemas/x.json', '{ nope')[0].message, /not valid JSON/);
  assert.match(schemaCheck('json', '{"a":1}', 'schemas/x.json', '[1]')[0].message, /is not a schema/);
  assert.deepEqual(schemaCheck('json', '   ', 'schemas/x.json', null), []);
  assert.deepEqual(schemaCheck('json', '{"a":1}', 's.json', '{"properties":{"a":{"type":"string"}}}').map((p) => p.message), ['a must be text, but it is a number']);
  assert.deepEqual(schemaCheck('csv', 'a\nx\n', 's.json', '{"items":{"properties":{"a":{"type":"number"}}}}').map((p) => p.message), ['Row 1, a must be a number, but it is text']);
});

test('schema: positions survive escapes, nesting and odd spacing', () => {
  const text = '{ "a\\"b" : [ 1 , { "c" : "x\\\\" } ] ,\n "d":null,"e":-1.5e2 }';
  const root = locateJson(text);
  assert.equal(root.kind, 'object');
  if (root.kind !== 'object') return;
  assert.deepEqual(root.entries.map((entry) => [entry.key, text.slice(entry.value.from, entry.value.to)]), [['a"b', '[ 1 , { "c" : "x\\\\" } ]'], ['d', 'null'], ['e', '-1.5e2']]);
});

test('schema: a type keeps its schema path only when it holds data and the path is a project path', () => {
  const base = { id: 'enemy', name: 'Enemy', patterns: ['*.enemy'], grammar: 'json', live: true };
  assert.equal(cleanType({ ...base, format: 'json', schema: 'schemas/enemy.schema.json' })?.schema, 'schemas/enemy.schema.json');
  assert.equal(cleanType({ ...base, format: 'csv', schema: 'a.json' })?.schema, 'a.json');
  for (const bad of ['', '../outside.json', '/etc/passwd', 'a//b', 'a\\b', 'x'.repeat(201), 7, null]) assert.equal('schema' in cleanType({ ...base, format: 'json', schema: bad })!, false, String(bad));
  assert.equal('schema' in cleanType({ ...base, format: '', schema: 'schemas/enemy.schema.json' })!, false, 'text is not checked against a schema');
});
