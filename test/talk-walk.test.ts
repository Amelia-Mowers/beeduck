// Ways through a dialogue file to a line (shared/talk-walk.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../shared/talk.ts';
import { Memory, Play } from '../shared/talk-play.ts';
import { differing, waysTo } from '../shared/talk-walk.ts';
import { int } from '../shared/talk-expr.ts';

const TEXT = `var gold = 10
var met = false
~ start
[b2b2b2] Guard: Halt.
[c3c3c3] - Pay. [if gold >= 5]
    set gold -= 5
    set met = true
    [d4d4d4] Guard: Thanks.
[f5f5f5] - Sneak.
    if player.sneaky()
        [g6g6g6] Guard: Hm?
    else
        [h7h7h7] Guard: Oi!
        => start
[j8j8j8] % Guard: Cold.
[k9k9k9] % Guard: Wet.
[m2m2m2] Guard: Go on in.
[n3n3n3] - Loop. => start
[p4p4p4] - In.
    [q5q5q5] Guard: Inside. {{gold}}
=> END
~ cellar [entry]
[r6r6r6] Guard: Dark.
`;
const world = (): { memory: Memory; trial: Play } => {
  const memory = new Memory();
  memory.declare(new Map<string, ReturnType<typeof int> | boolean>([['gold', int(10)], ['met', false]]));
  return { memory, trial: new Play(parse(TEXT), memory.copy()) };
};
const said = (way: { acts: { text?: string; picks: number[] }[] }): string => way.acts.map((act) => (act.text ?? '·') + (act.picks.length ? `[${act.picks}]` : '')).join(' > ');

test('walk: every different state a conversation can arrive at a line in, by the shortest route to each', () => {
  const { trial } = world();
  const found = waysTo(trial, { section: '' }, 'q5q5q5');
  assert.equal(found.capped, false);
  // Paying, or sneaking with the game saying yes, or round the loop: five states, shortest first.
  assert.deepEqual(found.ways.slice(0, 2).map(said), ['Pay. > ·[0] > · > In.', 'Sneak. > ·[0] > · > In.']);
  assert.deepEqual(found.ways.map((way) => [way.values.get('gold'), way.values.get('met'), way.assumed.get('player.sneaky()') ?? null]),
    [[int(5), true, null], [int(10), false, true], [int(0), true, null], [int(5), true, true], [int(0), true, true]]);
  assert.deepEqual(differing(found.ways), ['gold', 'met']);
});

test('walk: both sides of a condition only the game can answer, each % line, and a line nothing leads to', () => {
  const { trial } = world();
  const hm = waysTo(trial, { section: '' }, 'g6g6g6').ways;
  assert.deepEqual([said(hm[0]), [...hm[0].assumed]], ['Sneak.', [['player.sneaky()', true]]]);
  assert.ok(hm.every((way) => way.assumed.get('player.sneaky()') === true));
  assert.ok(waysTo(trial, { section: '' }, 'h7h7h7').ways.every((way) => way.assumed.get('player.sneaky()') === false));
  // The second of the two % lines: the pick is part of the route.
  assert.equal(said(waysTo(trial, { section: '' }, 'k9k9k9').ways[0]), 'Pay. > ·[1]');
  // Nothing jumps to the cellar, so from the start there is no way; started there, it is where the conversation is.
  assert.deepEqual(waysTo(trial, { section: '' }, 'r6r6r6'), { ways: [], capped: false });
  assert.deepEqual(waysTo(trial, { section: 'cellar' }, 'r6r6r6').ways.map((way) => [way.start, way.acts]), [[{ section: 'cellar', picks: [] }, []]]);
});

test('walk: a route is walked from where the preview is, a line at a time, and gone back through', () => {
  const { memory, trial } = world();
  const live = new Play(parse(TEXT), memory);
  live.begin('');
  live.choose(0);
  assert.equal(live.line?.plain, 'Thanks.');
  const found = waysTo(trial, live.snapshot(), 'q5q5q5');
  assert.equal(said(found.ways[0]), '·[0] > · > In.');
  assert.equal(live.follow(found.ways[0]), true);
  assert.equal(live.line?.plain, 'Inside. 5');
  assert.equal(live.back(), true);
  assert.equal(live.line?.plain, 'Go on in.');
  // From the top, with the game taken to say yes: the variables start over, and the answer is listed.
  const sneaking = waysTo(trial, { section: '' }, 'q5q5q5').ways[1];
  assert.equal(live.follow(sneaking), true);
  assert.equal(live.line?.plain, 'Inside. 10');
  assert.ok(live.said.some((note) => note.message.startsWith('Taken as true on the way here')));
});

test('walk: a file that counts without end is given up on, and says so', () => {
  const text = 'var n = 0\n~ start\n[b2b2b2] A: Again.\nset n += 1\n=> start\n[c3c3c3] A: Never.\n';
  const memory = new Memory();
  memory.declare(new Map([['n', int(0)]]));
  const found = waysTo(new Play(parse(text), memory), { section: '' }, 'c3c3c3', { states: 50, ways: 6, acts: 200 });
  assert.deepEqual([found.ways.length, found.capped], [0, true]);
});
