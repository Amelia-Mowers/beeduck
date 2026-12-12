// A first take, to prove the stage: the designer raises the boss's health and
// the bar in the running game stretches.
import { setTimeout as sleep } from 'node:timers/promises';
import { openStage } from './stage.ts';

const out = process.argv[2] ?? 'trailer/out';
const stage = await openStage({ out, editor: { x: 0, y: 0, width: 960, height: 1080 }, game: { x: 960, y: 270, width: 960, height: 540 } });
try {
  stage.startGame();
  await stage.show('data/enemies.json');
  await sleep(2500);
  stage.startRecording('proof');
  await sleep(2500);
  await stage.caretAfter('"health": 120');
  await sleep(600);
  await stage.erase(3);
  await stage.type('200', 220);
  await sleep(5000);
  await stage.stopRecording();
  console.log('page errors:', JSON.stringify(stage.errors));
} finally {
  await stage.close();
}
