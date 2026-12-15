// The editor's preview of a conversation: the same plays the game is held to, where they
// need nothing but variables, and what the preview does where a line asks for the game.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { type Data, float, int, readData, type Value } from '../shared/talk-expr.ts';
import { readCsv } from '../shared/csv.ts';
import { parse } from '../shared/talk.ts';
import { Memory, Play, readText, type Shown } from '../shared/talk-play.ts';

type Step = 'advance' | 'back' | { choose: number } | { edit: string } | { edit_file: [string, string] } | { chance: number } | { memory: Record<string, number> };
const plays = JSON.parse(readFileSync(new URL('./talk-plays.json', import.meta.url), 'utf8')) as { name: string; text: string; at?: string[]; before?: Record<string, number>; values?: Record<string, number>; chance?: number; files?: Record<string, string>; section?: string; steps: Step[]; expect: { said: unknown[][]; state?: { memory?: Record<string, unknown> } } }[];

/** What the file played and the other files of its project declare. */
const declared = (text: string, files: Record<string, string> = {}): Map<string, Value> => new Map([text, ...Object.values(files)].flatMap((file) => parse(file).vars.map((found) => [found.name, found.value] as [string, Value])));
function start(text: string, at?: string, files: Record<string, string> = {}, chance: () => number = () => 0, before: Record<string, number> = {}, given: Record<string, number> = {}, keys?: string[]): { play: Play; memory: Memory } {
  const memory = new Memory();
  memory.declare(declared(text, files));
  memory.watched = new Set([text, ...Object.values(files)].flatMap((file) => parse(file).watched));
  // The file played has no path, as a dialogue the game makes from text has none; the files it imports are read as they are when asked for.
  const play = new Play(parse(text), memory, '', (path) => path in files ? parse(files[path]) : null);
  // The data files it names are the demo game's own, as the game reads them from its local copy.
  play.data = new Map(parse(text).data.flatMap((named) => {
    const file = new URL(`../godot/content/${named.path}`, import.meta.url);
    if (!existsSync(file)) return [];
    const content = readFileSync(file, 'utf8');
    const data = readData(named.name, named.path.endsWith('.csv') ? 'csv' : 'json', content, readCsv(content).map((row) => row.cells.map((cell) => cell.value)));
    return data ? [[named.name, data] as [string, Data]] : [];
  }));
  play.chance = chance;
  for (const [name, value] of Object.entries(before)) memory.set(name, int(value));
  // Picked up from a saved place: straight to the line, as the game does.
  if (keys) play.jumpTo(keys[keys.length - 1]); else play.begin(at, new Map(Object.entries(given).map(([name, value]) => [name, int(value)])));
  return { play, memory };
}
/** What the game's record says of a line: who, the words, the choices, and where it is when it is inside a section. */
const look = (line: Shown | null): unknown[] => line ? [line.speaker, line.plain, line.choices.map((choice) => choice.allowed ? choice.plain : `(${choice.plain})`), ...(line.sections.length > 0 ? [{ all: line.properties, label: line.label, sections: line.sections }] : [])] : [];

for (const entry of plays.filter((play) => /^(variables: declared|back:|choices after a condition|sections:|data:|imports:|random:|temp:|once:|walk:)/.test(play.name))) {
  test(`preview, as in the game: ${entry.name}`, () => {
    const files = { ...entry.files };
    let text = entry.text;
    let chance = entry.chance ?? 0;
    const { play, memory } = start(entry.text, entry.section, files, () => chance, entry.before, entry.values, entry.at);
    const said: unknown[][] = [['shown', ...look(play.line)]];
    for (const step of entry.steps) {
      const before = play.line;
      // What the game says: a line shown when the conversation moves, changed when the one on screen reads differently.
      const differs = (): boolean => JSON.stringify(look(play.line)) !== JSON.stringify(look(before));
      const move = (name: string, done: boolean): void => { if (done && play.line) said.push(['shown', ...look(play.line)]); else if (done && play.finished) said.push(['ended', play.reason]); said.push([name, done]); };
      if (step === 'advance') move('advance', play.advance());
      else if (step === 'back') move('back', play.back());
      else if ('walk' in step) {
        // The game shows the line the walk ends on, wherever that is.
        const walk = step.walk as { start: { section: string; picks: number[]; keep?: boolean } | null; acts: { choose?: string; picks: number[] }[]; target: string };
        const arrived = play.follow({ ...walk, assumed: new Map() }) && play.isOn(walk.target);
        if (play.line) said.push(['shown', ...look(play.line)]);
        said.push(['walk', arrived]);
      }
      else if ('choose' in step) move('choose', play.choose(step.choose));
      else if ('chance' in step) chance = step.chance;
      else if ('edit' in step || 'edit_file' in step) {
        if ('edit' in step) text = step.edit; else files[step.edit_file[0]] = step.edit_file[1];
        memory.declare(declared(text, files));
        play.adopt(parse(text));
        if (play.line && play.line.key !== before?.key) said.push(['shown', ...look(play.line)]);
        else if (differs()) said.push(['changed', ...look(play.line)]);
        said.push(['edit', true]);
      } else {
        for (const [name, value] of Object.entries(step.memory)) memory.set(name, int(value));
        play.refresh();
        if (differs()) said.push(['changed', ...look(play.line)]);
      }
    }
    // The game's record also holds the tags of each line shown, and its problems: neither is compared here.
    const expected = entry.expect.said.filter((line) => line[0] !== 'problem').map((line) => line[0] === 'shown' || line[0] === 'changed' ? [...line.slice(0, 4), ...line.slice(4).filter((more) => typeof more === 'object' && more !== null && 'sections' in more)] : line);
    assert.deepEqual(said, expected);
    if (entry.expect.state?.memory) assert.deepEqual(Object.fromEntries([...memory.values].map(([name, value]) => [name, typeof value === 'object' ? value.n : value])), entry.expect.state.memory);
  });
}

test('preview: what is the game\'s is skipped, counted as false or left as written, and said with its line', () => {
  const { play, memory } = start('var gold = 3\n[b2b2b2] Guard: {{gold}} of {{purse.max}}. \\{{not a value}}\n$> purse.gold -= 1\nif purse.open\n    [c3c3c3] Open.\nelif preview or purse.open\n    [d4d4d4] In the preview.\nif not preview or purse.open\n    [k5k5k5] Never here.\n[f6f6f6] - Pay. [if gold >= 5]\n[g7g7g7] - Beg. [show_if purse.gold == 0]\n[h8h8h8] - Steal. [if gold < 5 and purse.open]\n    set gold += 100\n[j9j9j9] Done {{gold}}.\n');
  assert.deepEqual(look(play.line), ['Guard', '3 of {{purse.max}}. {{not a value}}', []]);
  assert.ok(play.advance());
  assert.deepEqual(look(play.line), ['', 'In the preview.', []]);
  assert.ok(play.advance());
  assert.deepEqual(look(play.line), ['', 'In the preview.', ['(Pay.)', '(Steal.)']], 'a hidden choice is hidden, a choice that cannot be judged cannot be taken');
  assert.ok(play.advance(), 'with no choice to take, it goes on');
  assert.deepEqual(look(play.line), ['', 'Done 3.', []]);
  assert.deepEqual(play.said.map((said) => [said.line, said.message.replace(/, so .*|: .*|(?<=^\$>) .*/s, ''), said.skipped ?? false]), [
    [1, '"purse" is the game\'s to know', false],
    [2, '$>', true],
    [3, '"purse" is the game\'s to know', false],
    [7, '"purse" is the game\'s to know', false],
    [10, '"purse" is the game\'s to know', false],
    [11, '"purse" is the game\'s to know', false],
    [9, 'None of the choices here can be taken', false],
  ]);
  assert.ok(play.advance());
  assert.deepEqual([play.finished, play.reason, play.line], [true, '', null]);
  // Back puts the variables as they were when the conversation left that line: a value set by hand
  // while it was showing is kept, and what changed after is not.
  const again = start('var gold = 3\n[b2b2b2] One {{gold}}.\nset gold += 1\n[c3c3c3] Two {{gold}}.\n');
  again.memory.set('gold', int(40));
  again.play.advance();
  assert.equal(again.play.line?.plain, 'Two 41.');
  again.memory.set('gold', int(7));
  again.play.back();
  assert.equal(again.play.line?.plain, 'One 40.');
  void memory;
});

test('preview: jumps, returns, sections, a set that cannot be done, and a line jumped to by key', () => {
  const { play, memory } = start('var gold = 3\nvar name = "Ash"\n~ start\n[b2b2b2] Start.\n=> aside\n[c3c3c3] After the aside.\nset gold = "lots"\nset gold /= 0\nset name += 1\nset gold = purse.gold\nset gold *= 2.5\n=> END\n~ aside\n[d4d4d4] Aside.\n=> nowhere\n');
  play.advance();
  assert.deepEqual([play.line?.plain, play.line?.label], ['Aside.', 'aside']);
  play.advance();
  assert.match(play.reason, /no label or section named nowhere/);
  assert.ok(play.jumpTo('c3c3c3'));
  assert.ok(!play.jumpTo('zzzzzz'));
  play.advance();
  assert.ok(play.finished);
  assert.deepEqual(play.said.map((said) => said.line), [6, 7, 8, 9]);
  assert.deepEqual(memory.values.get('gold'), float(7.5), 'a number may become a fraction');
});

test('preview: a line\'s words, as the game reads them', () => {
  assert.deepEqual(readText('Plain [b]bold [wave=3]both[/wave][/b] \\[not] [#ping] [#mood=sad, shake]end[br]x'), {
    plain: 'Plain bold both [not] end\nx',
    parts: [{ text: 'Plain ', properties: {} }, { text: 'bold ', properties: { b: true } }, { text: 'both', properties: { b: true, wave: '3' } }, { text: ' [not] end\nx', properties: {} }],
    marks: [{ at: 22, name: 'ping', value: true }, { at: 22, name: 'mood', value: 'sad' }, { at: 22, name: 'shake', value: true }],
  });
});

test('preview: a line is taken as seen or not by hand, and going back takes that back', () => {
  const memory = new Memory();
  memory.setSeen('b2b2b2', true);
  const mark = memory.mark();
  memory.setSeen('b2b2b2', false);
  memory.setSeen('c3c3c3', true);
  assert.deepEqual([...memory.seen], ['c3c3c3']);
  memory.undoTo(mark);
  assert.deepEqual([...memory.seen], ['b2b2b2']);
});
