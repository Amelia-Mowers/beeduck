// Ways through a dialogue file to a line: every different state a conversation can
// arrive there in, with the shortest route to each. The search plays the file with
// the preview's own runner, so a route found is one the preview can walk.
//
// Where the file leaves something open, both sides are tried: each % line that
// could be said, and both answers to a condition only the game can give.
import type { Value } from './talk-expr.ts';
import type { Play, Snap } from './talk-play.ts';

/** One step a person takes: go on from the line, or take a choice. `picks` says which % lines are said on the way to the next line. */
export type Act = { choose?: string; text?: string; picks: number[] };
export type Way = {
  /** Set when the route starts a conversation over, with every variable at its start; null when it goes on from where one is. */
  start: { section: string; picks: number[]; /** The variables stay as they are: only temp ones start again, as when a game starts a conversation. */ keep?: boolean } | null;
  acts: Act[];
  /** What the conversation holds when it arrives. */
  values: Map<string, Value>;
  seen: Set<string>;
  /** What conditions that need the game were taken as, by their code. */
  assumed: Map<string, boolean>;
};
export type Walked = { ways: Way[]; /** The search gave up before trying everything. */ capped: boolean };
export type Caps = { states: number; ways: number; acts: number };

const held = (snap: Snap): string => JSON.stringify([[...snap.values].sort(([a], [b]) => (a < b ? -1 : 1)), [...snap.seen].sort()]);
const taken = (assumed: ReadonlyMap<string, boolean>): string => JSON.stringify([...assumed].sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * The ways from a place to the line with a key. `play` is one to try things in: it is left
 * anywhere. `from` is a snapshot to go on from, or a section to start over at ('' is the start of the file).
 */
export function waysTo(play: Play, from: Snap | { section: string; keep?: boolean }, target: string, caps: Caps = { states: 4000, ways: 6, acts: 200 }): Walked {
  type Place = { snap: Snap; assumed: Map<string, boolean>; start: Way['start']; acts: Act[] };
  type Try = { picks: number[]; assumed: Map<string, boolean> };
  const ways = new Map<string, Way>();
  const visited = new Set<string>();
  const queue: Place[] = [];
  let capped = false;

  /** Do one thing from a place, every way it can turn out, and hand each outcome on. */
  const each = (assumed: Map<string, boolean>, act: () => boolean, arrive: (picks: number[], assumed: Map<string, boolean>) => void): void => {
    const tries: Try[] = [{ picks: [], assumed }];
    for (let n = 0; tries.length > 0 && n < 64; n++) {
      const trying = tries.pop()!;
      const used: number[] = [];
      const counts: number[] = [];
      const answers = new Map(trying.assumed);
      const met: string[] = [];
      play.pick = (count) => { const pick = Math.min(trying.picks[used.length] ?? 0, count - 1); used.push(pick); counts.push(count); return pick; };
      play.assume = (code) => { if (!answers.has(code)) { answers.set(code, false); met.push(code); } return answers.get(code); };
      const done = act();
      play.pick = null;
      // The other % lines that could have been said, and the other answer to each condition first met here.
      for (let at = trying.picks.length; at < used.length; at++) for (let pick = 1; pick < counts[at]; pick++) tries.push({ picks: [...used.slice(0, at), pick], assumed: trying.assumed });
      met.forEach((code, at) => tries.push({ picks: trying.picks, assumed: new Map([...trying.assumed, ...met.slice(0, at).map((before): [string, boolean] => [before, false]), [code, true]]) }));
      if (done) arrive(used, answers);
    }
  };
  const reached = (place: Place): void => {
    if (play.finished || !play.line) return;
    const snap = play.snapshot();
    if (play.isOn(target)) {
      const key = `${held(snap)}|${taken(new Map([...place.assumed].filter(([, answer]) => answer)))}`;
      if (!ways.has(key)) ways.set(key, { start: place.start, acts: place.acts, values: snap.values, seen: snap.seen, assumed: place.assumed });
      return;
    }
    const key = `${snap.id}|${snap.stack.join(',')}|${held(snap)}|${taken(place.assumed)}`;
    if (visited.has(key) || place.acts.length >= caps.acts) return;
    if (visited.size >= caps.states) { capped = true; return; }
    visited.add(key);
    queue.push({ ...place, snap });
  };

  if ('section' in from) {
    const first = play.memory.copy();
    if (!from.keep) first.reset();
    each(new Map(), () => { play.memory.put(first.values, first.seen); play.begin(from.section); return true; },
      (picks, assumed) => reached({ snap: play.snapshot(), assumed, start: { section: from.section, picks, ...(from.keep ? { keep: true } : {}) }, acts: [] }));
  } else {
    each(new Map(), () => { play.restore(from); return true; }, (_picks, assumed) => reached({ snap: from, assumed, start: null, acts: [] }));
  }
  while (queue.length > 0 && ways.size < caps.ways && !capped) {
    const place = queue.shift()!;
    // What can be done here, as the place's own answers have it.
    play.assume = (code) => place.assumed.get(code);
    play.restore(place.snap);
    const choices = (play.line?.choices ?? []).filter((choice) => choice.allowed).map((choice) => ({ key: choice.key, text: choice.plain }));
    for (const choice of choices.length > 0 ? choices : [null]) {
      each(place.assumed, () => {
        play.restore(place.snap);
        return choice ? play.choose(play.line?.choices.findIndex((found) => found.key === choice.key) ?? -1) : play.advance();
      }, (picks, assumed) => reached({ snap: place.snap, assumed, start: place.start, acts: [...place.acts, choice ? { choose: choice.key, text: choice.text, picks } : { picks }] }));
    }
  }
  play.pick = null;
  play.assume = null;
  return { ways: [...ways.values()].sort((a, b) => a.acts.length - b.acts.length), capped: capped || queue.length > 0 };
}

/** Among several ways, the variables that do not end the same in all of them: what tells the ways apart. */
export function differing(ways: Way[]): string[] {
  const names = new Set<string>();
  for (const way of ways) for (const [name, value] of way.values) if (ways.some((other) => JSON.stringify(other.values.get(name)) !== JSON.stringify(value))) names.add(name);
  return [...names].sort();
}
