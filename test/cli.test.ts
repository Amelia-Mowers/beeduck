import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CliError, run, safeTarget } from '../cli/beeduck.ts';
import * as helpers from './helpers.ts';

const server = helpers.testServer();
const repo = mkdtempSync(join(tmpdir(), 'beeduck-repo-'));
let cookie: string, projectId: string, token: string;
let client: Awaited<ReturnType<typeof helpers.connect>>;

/** Run the tool in the fake game repo and capture what it prints. */
async function beeduck(...argv: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  try {
    return { code: await run(argv, repo, (line) => lines.push(line)), out: lines.join('\n') };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return { code: error.code, out: error.message };
  }
}
const local = (path: string): string => readFileSync(join(repo, 'content', path), 'utf8');

before(async () => {
  await server.start();
  cookie = await helpers.signIn(server.base, 'mia');
  projectId = (await helpers.call(server.base, 'POST', '/api/projects', { cookie, body: { name: 'Jam game' } })).data.project.id;
  token = (await helpers.call(server.base, 'POST', `/api/projects/${projectId}/tokens`, { cookie, body: { label: 'cli' } })).data.token;
  client = await helpers.connect(server.base, projectId, cookie);
  client.write('dialogue/intro.txt', '~ start\nNathan: Hello.\n');
  client.write('data/enemies.json', '{"slime":{"health":30}}\n');
  await sleep(80);
});
after(async () => {
  await client.close();
  await server.stop();
  rmSync(repo, { recursive: true, force: true });
});

test('commands explain what is missing', async () => {
  assert.match((await beeduck('pull')).out, /No beeduck\.json here/);
  assert.match((await beeduck('init')).out, /Usage: beeduck init/);
  assert.match((await beeduck('init', '--server', 'nope', '--project', projectId)).out, /full address/);
  assert.match((await beeduck('init', '--server', server.base, '--project', projectId, '--dir', '..')).out, /inside this one/);
  assert.match((await beeduck('frobnicate')).out, /Unknown command/);
});

test('init writes the config and keeps the token out of git', async () => {
  writeFileSync(join(repo, '.gitignore'), '.godot/');
  const result = await beeduck('init', '--server', `${server.base}/`, '--project', projectId);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(repo, 'beeduck.json'), 'utf8')), { server: server.base, project: projectId, dir: 'content' });
  assert.equal(readFileSync(join(repo, '.gitignore'), 'utf8'), '.godot/\n.beeduck-token\n');
  assert.match((await beeduck('init', '--server', server.base, '--project', projectId)).out, /already exists/);
  assert.match((await beeduck('pull')).out, /No token found/);
  assert.match((await beeduck('pull', '--token', 'bd_wrong_token')).out, /refused the token/);
  writeFileSync(join(repo, '.beeduck-token'), token + '\n');
});

test('first pull writes the files and a lock file', async () => {
  assert.match((await beeduck('status')).out, /Nothing pulled yet[\s\S]*Added upstream:\n  data\/enemies\.json\n  dialogue\/intro\.txt/);
  const result = await beeduck('pull');
  assert.equal(result.code, 0);
  assert.equal(local('dialogue/intro.txt'), '~ start\nNathan: Hello.\n');
  assert.equal(local('data/enemies.json'), '{"slime":{"health":30}}\n');
  const lock = JSON.parse(readFileSync(join(repo, 'beeduck.lock'), 'utf8'));
  assert.equal(lock.project, projectId);
  assert.deepEqual(Object.keys(lock.files), ['data/enemies.json', 'dialogue/intro.txt']);
  assert.deepEqual(lock.types, {
    'data/enemies.json': { type: 'json', format: 'json', live: true },
    'dialogue/intro.txt': { type: 'text', format: '', live: true },
  }, 'the lock says what each file is, for the game\'s local copy');
  assert.match((await beeduck('status')).out, /Up to date\./);
  assert.match((await beeduck('pull')).out, /Already at version/);
});

test('status shows upstream changes and pull applies them, including deletions', async () => {
  client.write('dialogue/intro.txt', '~ start\nNathan: Hello again.\n');
  client.write('dialogue/shop.txt', '~ shop\nKeeper: Welcome.\n');
  client.files.delete('data/enemies.json');
  await sleep(80);
  const status = (await beeduck('status')).out;
  assert.match(status, /Added upstream:\n  dialogue\/shop\.txt/);
  assert.match(status, /Changed upstream:\n  dialogue\/intro\.txt/);
  assert.match(status, /Removed upstream:\n  data\/enemies\.json/);
  assert.match(status, /Run "beeduck pull" to update/);
  assert.equal((await beeduck('pull')).code, 0);
  assert.equal(local('dialogue/intro.txt'), '~ start\nNathan: Hello again.\n');
  assert.equal(existsSync(join(repo, 'content/data')), false, 'the emptied folder is removed too');
});

test('pull refuses to overwrite local edits unless forced', async () => {
  writeFileSync(join(repo, 'content/dialogue/intro.txt'), 'my local tweak\n');
  writeFileSync(join(repo, 'content/dialogue/untracked.txt'), 'made by hand\n');
  // A local edit alone is reported but does not block: upstream has not changed that file.
  assert.match((await beeduck('status')).out, /Edited locally since the last pull:\n  dialogue\/intro\.txt/);

  client.write('dialogue/intro.txt', '~ start\nNathan: Third take.\n');
  client.write('dialogue/untracked.txt', 'made in the editor\n');
  await sleep(80);
  const refused = await beeduck('pull');
  assert.equal(refused.code, 2);
  assert.match(refused.out, /dialogue\/intro\.txt[\s\S]*dialogue\/untracked\.txt[\s\S]*Nothing was changed/);
  assert.equal(local('dialogue/intro.txt'), 'my local tweak\n');
  assert.equal(local('dialogue/untracked.txt'), 'made by hand\n');

  assert.equal((await beeduck('pull', '--force')).code, 0);
  assert.equal(local('dialogue/intro.txt'), '~ start\nNathan: Third take.\n');
  assert.equal(local('dialogue/untracked.txt'), 'made in the editor\n');
});

test('a snapshot or an old version can be pulled', async () => {
  assert.equal((await helpers.call(server.base, 'POST', `/api/projects/${projectId}/snapshots`, { cookie, body: { name: 'playtest-1' } })).status, 201);
  client.write('dialogue/intro.txt', '~ start\nNathan: After the snapshot.\n');
  await sleep(80);
  assert.equal((await beeduck('pull')).code, 0);
  assert.equal(local('dialogue/intro.txt'), '~ start\nNathan: After the snapshot.\n');
  const back = await beeduck('pull', '--snapshot', 'playtest-1');
  assert.match(back.out, /snapshot playtest-1/);
  assert.equal(local('dialogue/intro.txt'), '~ start\nNathan: Third take.\n');
  assert.equal(JSON.parse(readFileSync(join(repo, 'beeduck.lock'), 'utf8')).snapshot, 'playtest-1');
  assert.equal((await beeduck('pull', '--version', '1')).code, 0);
  assert.equal(local('dialogue/intro.txt'), '~ start\nNathan: Hello.\n');
  assert.match((await beeduck('pull', '--snapshot', 'nope')).out, /Not found on the server/);
  assert.match((await beeduck('pull', '--snapshot', 'a', '--version', '1')).out, /not both/);
});

test('paths from the server cannot leave the content folder', () => {
  const root = join(repo, 'content');
  assert.equal(safeTarget(root, 'a/b.txt'), join(root, 'a', 'b.txt'));
  for (const bad of ['../x', '/etc/passwd', 'a/../../x', 'a\\b', 'C:x', '', 'a//b', '.']) {
    assert.throws(() => safeTarget(root, bad), /unsafe file path/, bad);
  }
});

test('runs as a program', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [join(import.meta.dirname, '../cli/beeduck.ts'), 'status'], { cwd: repo });
  assert.match(stdout, /Pulled: version 1\./);
  await assert.rejects(promisify(execFile)(process.execPath, [join(import.meta.dirname, '../cli/beeduck.ts'), 'nope'], { cwd: repo }), /beeduck: Unknown command/);
});
