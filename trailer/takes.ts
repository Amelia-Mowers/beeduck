// The trailer's takes. Each films one beat of the story on the stage and
// writes <name>.mkv; the edit is made from these afterwards.
//
//   trailer/record.sh trailer/takes.ts <output folder> [take ...]
//
// The desktop takes need TRAILER_SCREEN=2560x900 and the phone take
// TRAILER_SCREEN=2240x1600; trailer/film.sh sets both.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openStage, type Stage } from './stage.ts';

const out = process.argv[2] ?? 'trailer/out';
const wanted = process.argv.slice(3);

/** Where the two windows sit on the screen, for the edit to cut them out. */
export const DESKTOP = { editor: { x: 0, y: 0, width: 1260, height: 900 }, game: { x: 1280, y: 90, width: 1280, height: 720 } };
export const PHONE = { editor: { x: 0, y: 0, width: 780, height: 1600 }, game: { x: 880, y: 440, width: 1280, height: 720 } };

const content = (path: string): string => readFileSync(join(import.meta.dirname, '../godot/content', path), 'utf8');

const TAKES: Record<string, { phone?: boolean; film: (stage: Stage) => Promise<void> }> = {
  // The writer changes a line and the knight says the new one.
  hook: { film: async (stage) => {
    stage.startGame();
    await stage.show('dialogue/intro.json');
    await sleep(3000);
    stage.startRecording('hook');
    await sleep(2500);
    await stage.caretAfter('I expected someone taller.');
    await sleep(500);
    await stage.erase('I expected someone taller.'.length, 45);
    await stage.type('Your reign ends tonight.', 95);
    await sleep(15_000);
  } },

  // Two people in one file: the designer makes the boss tougher while a teammate makes it hit harder.
  together: { film: async (stage) => {
    stage.startGame();
    const dana = await stage.peer('dana');
    await stage.show('data/enemies.json');
    dana.goTo('data/enemies.json', '"damage": 6');
    await sleep(3000);
    stage.startRecording('together');
    await sleep(2500);
    await stage.caretAfter('"health": 120');
    await sleep(500);
    await Promise.all([
      (async () => { await stage.erase(3, 160); await stage.type('260', 260); })(),
      (async () => { await sleep(900); await dana.retype('data/enemies.json', '"damage": 6', 1, '11', 320); })(),
    ]);
    await sleep(9000);
    await dana.leave();
  } },

  // Tuning numbers in a table while the fight runs.
  tuning: { film: async (stage) => {
    stage.startGame();
    await stage.show('data/items.csv');
    await sleep(3000);
    stage.startRecording('tuning');
    await sleep(2500);
    await stage.click('input[data-row="1"][data-column="2"]');
    await sleep(500);
    await stage.type('18', 300);
    await sleep(8000);
  } },

  // A line is pointed at a line that does not exist. The game says so in the
  // editor and carries on with the last good script; then it is put right.
  mistake: { film: async (stage) => {
    stage.startGame();
    await stage.show('dialogue/intro.json');
    await sleep(4000);
    stage.startRecording('mistake');
    await sleep(2000);
    await stage.caretAfter('"next": "taunt');
    await sleep(500);
    await stage.erase(5, 120);
    await stage.type('tuant', 160);
    await sleep(9000);
    await stage.erase(5, 120);
    await stage.type('taunt', 160);
    await sleep(7000);
  } },

  // A typo fixed from a phone.
  phone: { phone: true, film: async (stage) => {
    stage.seed.write('dialogue/intro.json', content('dialogue/intro.json').replace('someone taller', 'someone tallre'));
    stage.startGame();
    await stage.show('');
    await sleep(3000);
    stage.startRecording('phone');
    await sleep(1500);
    await stage.phone.tap('button', 'Show files');
    await stage.phone.tap('.tree a.row-main', 'intro.json');
    await sleep(1200);
    await stage.phone.tapAfter('tallre');
    await sleep(500);
    await stage.phone.thumbs('⌫⌫er');
    await sleep(1200);
    await stage.phone.closeKeyboard();
    await sleep(12_000);
  } },

  // The state is tagged for a playtest. A build set to that tag keeps playing
  // it while the team carries on editing.
  playtest: { film: async (stage) => {
    await stage.show('data/enemies.json');
    await sleep(2000);
    stage.startRecording('playtest');
    await sleep(1500);
    await stage.click('button', 'Snapshots');
    await sleep(800);
    await stage.click('.panel input');
    await stage.type('playtest-1', 110);
    await stage.press('Enter', 13);
    await sleep(1500);
    stage.startGame({ BEEDUCK_SOURCE: 'snapshot:playtest-1' });
    await sleep(4500);
    await stage.click('button', 'Snapshots');
    await stage.caretAfter('"health": 120');
    await stage.erase(3, 160);
    await stage.type('999', 260);
    await sleep(8000);
  } },
};

for (const [name, take] of Object.entries(TAKES)) {
  if (wanted.length && !wanted.includes(name)) continue;
  if (Boolean(take.phone) !== (process.env.TRAILER_SCREEN === '2240x1600')) continue;
  const stage = await openStage(take.phone ? { out, phone: true, ...PHONE } : { out, scale: 1.5, ...DESKTOP });
  try {
    await take.film(stage);
    await stage.stopRecording();
    console.log(`${name}: filmed${stage.errors.length ? `, page errors: ${JSON.stringify(stage.errors)}` : ''}`);
  } catch (error) {
    console.log(`${name}: FAILED: ${error instanceof Error ? error.message : error}`);
  } finally {
    await stage.close();
  }
}
