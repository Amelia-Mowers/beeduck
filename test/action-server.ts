// For .github/workflows/check-action.yml: a BeeDuck server on this machine with
// two projects, one whose content is good and one with a broken file, so the
// check action can be run against both. Writes their ids and tokens to the file
// named by GITHUB_ENV (or prints them) and keeps serving until it is stopped.
import { appendFileSync } from 'node:fs';
import * as helpers from './helpers.ts';

const server = helpers.testServer();
await server.start();
const cookie = await helpers.signIn(server.base, 'builder');
const lines: string[] = [`BD_SERVER=${server.base}`];
for (const [name, files] of Object.entries({
  GOOD: { 'data/enemies.json': '{"slime":{"health":40}}', 'data/items.csv': 'id,name\nsword,Sword\n', 'dialogue/intro.txt': 'Hello.\n' },
  BAD: { 'data/enemies.json': '{\n  "slime": {\n    "health": \n}', 'data/items.csv': 'id,name\nsword,Sword\n' },
})) {
  const id: string = (await helpers.call(server.base, 'POST', '/api/projects', { cookie, body: { name } })).data.project.id;
  const token: string = (await helpers.call(server.base, 'POST', `/api/projects/${id}/tokens`, { cookie, body: { label: 'check' } })).data.token;
  const client = await helpers.connect(server.base, id, cookie);
  for (const [path, text] of Object.entries(files)) client.write(path, text);
  await helpers.eventually(async () => {
    const last = Object.keys(files).at(-1)!;
    if ((await helpers.call(server.base, 'GET', `/api/projects/${id}/file?path=${last}`, { cookie })).status !== 200) throw new Error('not saved yet');
  });
  await client.close();
  lines.push(`BD_${name}_PROJECT=${id}`, `BD_${name}_TOKEN=${token}`);
}
// How the workflow asks what the server recorded: the newest report on a file, as the editor would see it.
lines.push(`BD_COOKIE=${cookie}`);
if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, lines.join('\n') + '\n');
else console.log(lines.join('\n'));
console.log('ready');
