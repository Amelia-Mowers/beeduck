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
import * as helpers from '../test/helpers.ts';
import { DESKTOP, PAIR, PHONE } from './layout.ts';
import { openStage, type Stage } from './stage.ts';

const out = process.argv[2] ?? 'trailer/out';
const wanted = process.argv.slice(3);

const content = (path: string): string => readFileSync(join(import.meta.dirname, '../godot/content', path), 'utf8');

/** A shop written with a variable and a data file, so it plays the same in the game and in the editor's preview. */
const SHOP = `data items = "data/items.csv"
var gold = 12

~ start
Old Marlow: A sword does {{items.sword.damage}} damage. It costs 10 gold, and you have {{gold}}.
- Buy it. [if gold >= 10]
    set gold -= 10
    Old Marlow: A fine choice. That leaves you {{gold}} gold.
- Not today.
    Old Marlow: Come back when you are ready.
=> start
`;

const TAKES: Record<string, { phone?: boolean; film: (stage: Stage) => Promise<void> }> = {
  // Dialogue: the writer rewrites the end of a line, and the character takes back the old words and says the new ones.
  dialogue: { film: async (stage) => {
    stage.startGame('talk');
    await stage.show('dialogue/intro.bdtalk');
    await sleep(4000);
    stage.startRecording('dialogue');
    await sleep(2200);
    await stage.caretAfter('The road north is closed.');
    await sleep(600);
    await stage.erase('closed.'.length, 110);
    await sleep(500);
    await stage.type('crawling with slimes.', 105);
    await sleep(4000);
  } },

  // Jump: the writer puts the caret on a line further on and sends the game there, without playing up to it.
  jump: { film: async (stage) => {
    stage.startGame('talk');
    await stage.show('dialogue/intro.bdtalk');
    await sleep(4500);
    stage.startRecording('jump');
    await sleep(2600);
    await stage.caretAfter('Nobody has crossed in a month.');
    await sleep(1300);
    await stage.click('button', 'Jump game here');
    await sleep(5200);
  } },

  // Variables: the editor shows what the running game remembers, and the writer changes it from there.
  variables: { film: async (stage) => {
    stage.seed.write('dialogue/intro.bdtalk', SHOP);
    await sleep(300);
    stage.startGame('talk');
    await stage.show('dialogue/intro.bdtalk');
    await sleep(5000);
    stage.startRecording('variables');
    await sleep(2400);
    await stage.click('.cm-content .talk-value');
    await sleep(700);
    await stage.erase(2, 160);
    await stage.type('50', 320);
    await sleep(500);
    await stage.press('Enter', 13);
    await sleep(5500);
  } },

  // Preview: the writer plays the conversation in the editor, with no game running.
  preview: { film: async (stage) => {
    stage.seed.write('dialogue/intro.bdtalk', SHOP);
    await sleep(300);
    await stage.show('dialogue/intro.bdtalk');
    await sleep(3000);
    stage.startRecording('preview');
    await sleep(1800);
    await stage.click('button.tool', 'Preview');
    await sleep(3400);
    await stage.click('.talk-play-choices button', 'Buy it');
    await sleep(4200);
  } },

  // Together: two people at their own screens, in one file. Each rewrites a different line and sees the other's words arrive.
  together: { film: async (stage) => {
    const dana = await stage.second('dana', PAIR.second);
    await Promise.all([stage.show('dialogue/intro.bdtalk'), dana.show('dialogue/intro.bdtalk')]);
    await sleep(3000);
    stage.startRecording('together');
    await sleep(1500);
    // Each writes where the line above is short, so the other's name tag never sits on top of words.
    await stage.caretAfter('Old Marlow', 'Old Marlow'.length);
    await dana.caretAfter('holds the bridge', 'the bridge'.length);
    await sleep(900);
    await Promise.all([
      stage.type('Marlow the Ferryman', 135),
      (async () => { await sleep(700); await dana.type('the bridge and the mill', 125); })(),
    ]);
    await sleep(2500);
  } },

  // Balance: the sword does almost nothing; its damage is raised in the table and the fight turns.
  balance: { film: async (stage) => {
    stage.seed.write('data/items.csv', content('data/items.csv').replace('sword,Sword,7', 'sword,Sword,1'));
    await sleep(300);
    stage.startGame('damage');
    await stage.show('data/items.csv');
    await sleep(4000);
    stage.startRecording('balance');
    await sleep(4200);
    await stage.click('input[data-row="1"][data-column="2"]');
    await sleep(700);
    await stage.type('30', 350);
    await sleep(7000);
  } },

  // Mistake: a value the game cannot use. The game says why in the editor and keeps the last version that worked.
  mistake: { film: async (stage) => {
    stage.startGame('health');
    await stage.show('data/enemies.json');
    await sleep(4500);
    stage.startRecording('mistake');
    await sleep(1800);
    await stage.caretAfter('"health": 120', 3);
    await sleep(600);
    await stage.type('0', 200);
    for (let waited = 0; waited < 8000 && !(await stage.js(`document.querySelector('.game-says')?.hidden === false`)); waited += 200) await sleep(200);
    await sleep(5500);
  } },

  // Phone: a typo in a line of dialogue, fixed from a phone.
  phone: { phone: true, film: async (stage) => {
    stage.seed.write('dialogue/intro.bdtalk', content('dialogue/intro.bdtalk').replace('traveller', 'travellre'));
    await sleep(300);
    stage.startGame('talk');
    await stage.show('');
    await sleep(4000);
    stage.startRecording('phone');
    await sleep(1500);
    await stage.phone.tap('button', 'Show files');
    await stage.phone.tap('.tree a.row-main', 'intro.bdtalk');
    await sleep(1200);
    await stage.phone.tapAfter('travellre');
    await sleep(500);
    await stage.phone.thumbs('⌫⌫er');
    await sleep(5000);
  } },

  // Playtest: the state is tagged, and a build set to that tag stays on it while the team keeps editing.
  playtest: { film: async (stage) => {
    await helpers.call(stage.base, 'POST', `/api/projects/${stage.projectId}/snapshots`, { cookie: stage.cookie, body: { name: 'playtest-1' } });
    stage.startGame('health', { BEEDUCK_SOURCE: 'snapshot:playtest-1' });
    await stage.show('data/enemies.json');
    await sleep(4500);
    stage.startRecording('playtest');
    await sleep(1500);
    await stage.click('button', 'Snapshots');
    await sleep(2800);
    await stage.click('button', 'Snapshots');
    await sleep(700);
    await stage.caretAfter('"health": 120', 3);
    await sleep(500);
    await stage.type('999', 300);
    await sleep(4500);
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
