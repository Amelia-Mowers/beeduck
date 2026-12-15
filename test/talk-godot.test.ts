// BeeDuck Talk in the game: the GDScript parser against the cases the editor's
// parser is held to, and scripted conversations (talk-plays.json) through the
// runner, live edits included. Skipped when no `godot` binary is on PATH.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const project = join(import.meta.dirname, '..', 'godot');
const hasGodot = spawnSync('godot', ['--version']).status === 0;
const casesPath = join(import.meta.dirname, 'talk-cases.json');
const playsPath = join(import.meta.dirname, 'talk-plays.json');
type Play = { name: string; expect: { said: unknown[]; state?: Record<string, unknown> } };

test('talk in Godot: the same cases, and conversations that keep their place through edits', { skip: !hasGodot }, () => {
  assert.equal(spawnSync('godot', ['--headless', '--path', project, '--import'], { timeout: 120_000 }).status, 0, 'godot --import');
  const ran = spawnSync('godot', ['--headless', '--path', project, 'res://tests/talk_probe.tscn'], { env: { ...process.env, BEEDUCK_SOURCE: 'local', TALK_CASES: casesPath, TALK_PLAYS: playsPath, TALK_EXPRESSIONS: join(import.meta.dirname, 'talk-expr-cases.json') }, encoding: 'utf8', timeout: 90_000 });
  const lines = ran.stdout.split('\n').filter((l) => l.startsWith('BD|')).map((l) => JSON.parse(l.slice(3)));
  assert.doesNotMatch(ran.stderr, /SCRIPT ERROR|Parse Error/, ran.stderr);

  const cases = JSON.parse(readFileSync(casesPath, 'utf8')) as { name: string; sections?: unknown; vars?: unknown; data?: unknown; imports?: unknown; problems: number; says?: string }[];
  const parsed = lines.find((l) => l.kind === 'cases')?.parsed as { sections: unknown; vars: unknown; data: unknown; imports: unknown; problems: string[] }[];
  assert.ok(parsed, `the probe said nothing:\n${ran.stdout}\n${ran.stderr}`);
  cases.forEach((entry, i) => {
    assert.equal(parsed[i].problems.length, entry.problems, `${entry.name}: ${JSON.stringify(parsed[i].problems)}`);
    if (entry.says) assert.ok(parsed[i].problems.some((message) => message.includes(entry.says!)), `${entry.name}: ${JSON.stringify(parsed[i].problems)}`);
    if (entry.sections) assert.deepEqual(parsed[i].sections, entry.sections, entry.name);
    if (entry.vars) assert.deepEqual(parsed[i].vars, entry.vars, entry.name);
    if (entry.data) assert.deepEqual(parsed[i].data, entry.data, entry.name);
    if (entry.imports) assert.deepEqual(parsed[i].imports, entry.imports, entry.name);
  });

  // Expressions on variables: Godot's answers are the ones the editor's preview is held to.
  const expressions = JSON.parse(readFileSync(join(import.meta.dirname, 'talk-expr-cases.json'), 'utf8')) as { both: [string, string | null][] };
  assert.deepEqual(lines.find((l) => l.kind === 'expressions')?.answers, expressions.both.map(([, answer]) => answer), JSON.stringify(expressions.both.map(([code]) => code)));

  // The example box: a line with choices (its BBCode rendered), a choice taken, the accept key, and the end.
  const boxed = spawnSync('godot', ['--headless', '--path', project, 'res://tests/talk_box_probe.tscn'], { encoding: 'utf8', timeout: 60_000 });
  const box = boxed.stdout.split('\n').filter((l) => l.startsWith('BD|')).map((l) => JSON.parse(l.slice(3)));
  assert.deepEqual(box, [
    { kind: 'box', what: 'first', speaker: 'Guard', text: 'Halt. You have 12 gold.', buttons: ['A friend.', 'Leave.'] },
    { kind: 'box', what: 'second', text: 'Then pass, friend.', buttons: 0 },
    { kind: 'box', what: 'finished' },
    // Written letter by letter: held at the wait after "One two." with the choices not yet offered...
    { kind: 'box', what: 'held', shown: 8, reached: ['wait'], writing: true, buttons: false },
    // ...then pressing on shows the rest, reaching the marks left, and stays on the line.
    { kind: 'box', what: 'whole', text: 'One two. Three four.', shown: -1, reached: ['wait', 'ping', 'late'], writing: false, buttons: true, on: 'One [wave]two[/wave]. Three four.' },
    // A styled property draws as its BBCode; an unknown one shows as written; a save holds the file and the place.
    { kind: 'box', what: 'styled', text: 'psst x [nope]y[/nope] [z]', place: ['memory', 'path', 'position'], resumed: false, button: 'Go.' },
    { kind: 'box', what: 'freed', problem: ['this dialogue line 1: "main" was given to this conversation, but the object has since been freed. Register it again when it is made, or call BeeDuck.unregister_name("main").'] },
    // Variables go into a save with the place and come back from one; Back shows only when there is a line to go back to.
    { kind: 'box', what: 'memory', back: [false, true], kept: { gold: 7 }, after_back: 'One 10.', restored: 'One 4.', whole: true, later: true, all: { gold: 4, later: true } },
  ], boxed.stdout + boxed.stderr);

  // The demo's talk scene, from the local copy of the content, played with key presses.
  const demoed = spawnSync('godot', ['--headless', '--path', project, 'res://tests/demo_probe.tscn'], { env: { ...process.env, BEEDUCK_SOURCE: 'local' }, encoding: 'utf8', timeout: 60_000 });
  const edit = demoed.stdout.split('\n').find(line => line.startsWith('EDIT|'));
  assert.deepEqual(JSON.parse(edit?.slice(5) ?? 'null'), [true, true, 'Welcome, traveller. The road north is crawling with slimes.'], demoed.stdout + demoed.stderr);
  const demo = demoed.stdout.split('\n').filter((l) => l.startsWith('BD|')).map((l) => JSON.parse(l.slice(3)));
  assert.deepEqual(demo.map((said) => [said.text, said.choices]), [
    ['Welcome, traveller. The road north is closed.', ['What closed it?', 'I\'ll find another way.']],
    ['The Warlord holds the bridge. Nobody has crossed in a month.', []],
    ['Welcome, traveller. The road north is closed.', ['What closed it?', 'Can he be beaten?', 'I\'ll find another way.']],
    ['He has 120 health. Bring a better sword than that one.', []],
  ], demoed.stdout + demoed.stderr);

  const plays = JSON.parse(readFileSync(playsPath, 'utf8')) as Play[];
  const played = lines.filter((l) => l.kind === 'play');
  assert.equal(played.length, plays.length);
  plays.forEach((play, i) => {
    assert.deepEqual(played[i].said, play.expect.said, play.name);
    for (const [name, value] of Object.entries(play.expect.state ?? {})) assert.deepEqual(played[i][name], value, `${play.name}: ${name}`);
  });
});
