// A take to prove the phone harness: a typo in a line of dialogue is fixed
// from a phone and the character says the corrected line.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openStage } from './stage.ts';

const out = process.argv[2] ?? 'trailer/out';
const stage = await openStage({ out, phone: true, editor: { x: 0, y: 0, width: 780, height: 1600 }, game: { x: 880, y: 440, width: 1280, height: 720 } });
try {
  const script = readFileSync(join(import.meta.dirname, '../godot/content/dialogue/intro.json'), 'utf8');
  stage.seed.write('dialogue/intro.json', script.replace('someone taller', 'someone tallre'));
  stage.startGame();
  await stage.show('');
  await sleep(2500);
  stage.startRecording('phone');
  await sleep(1200);
  await stage.phone.tap('button', 'Show files');
  await stage.phone.tap('.tree a.row-main', 'intro.json');
  await sleep(1200);
  await stage.phone.tapAfter('tallre');
  await sleep(500);
  await stage.phone.thumbs('⌫⌫er');
  await sleep(1200);
  await stage.phone.closeKeyboard();
  await sleep(6000);
  await stage.stopRecording();
  console.log('page errors:', JSON.stringify(stage.errors));
} finally {
  await stage.close();
}
