import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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
  // A token given directly is for the public server unless its server is named with it.
  assert.match((await beeduck('pull', '--token', 'bd_wrong_token')).out, /approved for https:\/\/beeduck\.app\. Nothing was sent/);
  assert.match((await beeduck('pull', '--token', 'bd_wrong_token', '--server', server.base)).out, /refused the token/);
  // So is a token file written by hand; "trust" approves this project's server for it, on this computer.
  writeFileSync(join(repo, '.beeduck-token'), token + '\n');
  assert.match((await beeduck('status')).out, /approved for https:\/\/beeduck\.app\. Nothing was sent\. If you trust .* run "beeduck trust"/);
  assert.match((await beeduck('trust')).out, new RegExp(`will be sent to ${server.base} and nowhere else`));
  assert.equal(readFileSync(join(repo, '.beeduck-token'), 'utf8'), `${token}\nserver ${server.base}\n`);
  if (process.platform !== 'win32') assert.equal(statSync(join(repo, '.beeduck-token')).mode & 0o077, 0, 'only its owner can read the token');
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

test('the token goes only to the server it was approved for, whatever the config says', async () => {
  // A server that should never hear from us: it notes every request and whether a token came with it.
  const heard: string[] = [];
  const other = createServer((req, res) => { heard.push(`${req.url} ${req.headers.authorization ?? 'no token'}`); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"project":"x","version":1,"files":[]}'); });
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
  const elsewhere = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  const config = join(repo, 'beeduck.json');
  const good = readFileSync(config, 'utf8');
  const tokenFile = readFileSync(join(repo, '.beeduck-token'), 'utf8');
  const before = JSON.stringify([local('dialogue/intro.txt'), readFileSync(join(repo, 'beeduck.lock'), 'utf8')]);
  const point = (address: string): void => writeFileSync(config, JSON.stringify({ ...JSON.parse(good), server: address }));
  try {
    // The config now names another server, as a pulled commit could make it.
    point(elsewhere);
    for (const argv of [['status'], ['pull'], ['pull', '--force'], ['pull', '--force', '--snapshot', 'playtest-1']]) {
      assert.match((await beeduck(...argv)).out, /Nothing was sent/, argv.join(' '));
    }
    // The same for a token from the environment or the command line, unless that server is named with it.
    process.env.BEEDUCK_TOKEN = token;
    assert.match((await beeduck('status')).out, /token from BEEDUCK_TOKEN was approved for https:\/\/beeduck\.app/);
    process.env.BEEDUCK_SERVER = server.base;
    assert.match((await beeduck('pull', '--force')).out, /Nothing was sent/);
    delete process.env.BEEDUCK_TOKEN;
    delete process.env.BEEDUCK_SERVER;
    assert.match((await beeduck('pull', '--force', '--token', token, '--server', server.base)).out, /Nothing was sent/);
    // First use: a token saved by hand, never approved for anything.
    writeFileSync(join(repo, '.beeduck-token'), token + '\n');
    assert.match((await beeduck('pull', '--force')).out, /Nothing was sent/);
    assert.deepEqual(heard, [], 'the other server heard nothing at all');

    // Plain HTTP to another machine is refused outright, even once "trusted".
    point('http://content.example');
    assert.match((await beeduck('trust')).out, /not HTTPS/);
    assert.match((await beeduck('pull', '--force', '--token', token, '--server', 'http://content.example')).out, /not HTTPS/);
    point('https://user:secret@content.example');
    assert.match((await beeduck('status')).out, /user name or password/);

    // Approving the other server here, by hand, is what sends it there.
    point(elsewhere);
    assert.equal((await beeduck('trust')).code, 0);
    await beeduck('status');
    assert.deepEqual(heard, [`/raw/${projectId}/manifest?comments=1 Bearer ${token}`]);
    assert.equal(JSON.stringify([local('dialogue/intro.txt'), readFileSync(join(repo, 'beeduck.lock'), 'utf8')]), before, 'no file changed through any of it');
  } finally {
    delete process.env.BEEDUCK_TOKEN;
    delete process.env.BEEDUCK_SERVER;
    writeFileSync(config, good);
    writeFileSync(join(repo, '.beeduck-token'), tokenFile);
    other.close();
  }
  assert.equal((await beeduck('status')).code, 0);
});

test('nothing is written or deleted through a link', { skip: process.platform === 'win32' }, async () => {
  const outside = mkdtempSync(join(tmpdir(), 'beeduck-outside-'));
  const content = join(repo, 'content');
  const listing = (): string => JSON.stringify(readdirSync(outside, { recursive: true }).sort().map((name) => [name, statSync(join(outside, String(name))).isFile() ? readFileSync(join(outside, String(name)), 'utf8') : 'folder']));
  assert.equal((await beeduck('pull', '--force')).code, 0);
  try {
    // A linked folder: a new file upstream would land outside the content folder.
    mkdirSync(join(outside, 'target'));
    writeFileSync(join(outside, 'target', 'keep.txt'), 'mine');
    symlinkSync(join(outside, 'target'), join(content, 'linked'));
    client.write('linked/new.txt', 'from the cloud');
    client.write('plain/also-new.txt', 'from the cloud');
    await sleep(80);
    const untouched = listing();
    for (const argv of [['pull'], ['pull', '--force']]) {
      assert.match((await beeduck(...argv)).out, /content\/linked is a link to somewhere else/, argv.join(' '));
      assert.equal(listing(), untouched);
      assert.equal(existsSync(join(content, 'plain')), false, 'and nothing else was written either');
    }
    rmSync(join(content, 'linked'));
    client.files.delete('linked/new.txt');
    await sleep(80);
    assert.equal((await beeduck('pull')).code, 0);
    assert.equal(local('plain/also-new.txt'), 'from the cloud');

    // A linked file: a change upstream would overwrite what it points at.
    writeFileSync(join(outside, 'precious.txt'), 'from the cloud');
    rmSync(join(content, 'plain', 'also-new.txt'));
    symlinkSync(join(outside, 'precious.txt'), join(content, 'plain', 'also-new.txt'));
    client.write('plain/also-new.txt', 'changed upstream');
    await sleep(80);
    for (const argv of [['pull'], ['pull', '--force']]) assert.match((await beeduck(...argv)).out, /also-new\.txt is a link to somewhere else/, argv.join(' '));
    assert.equal(readFileSync(join(outside, 'precious.txt'), 'utf8'), 'from the cloud');

    // A folder swapped for a link: a deletion upstream would delete outside.
    mkdirSync(join(outside, 'plain'));
    writeFileSync(join(outside, 'plain', 'also-new.txt'), 'from the cloud');
    rmSync(join(content, 'plain'), { recursive: true });
    symlinkSync(join(outside, 'plain'), join(content, 'plain'));
    client.files.delete('plain/also-new.txt');
    await sleep(80);
    for (const argv of [['pull'], ['pull', '--force']]) assert.match((await beeduck(...argv)).out, /content\/plain is a link to somewhere else/, argv.join(' '));
    assert.equal(readFileSync(join(outside, 'plain', 'also-new.txt'), 'utf8'), 'from the cloud');
    rmSync(join(content, 'plain'));

    // The content folder itself as a link.
    rmSync(content, { recursive: true });
    mkdirSync(join(outside, 'all'));
    symlinkSync(join(outside, 'all'), content);
    assert.match((await beeduck('pull', '--force')).out, /content is a link to somewhere else/);
    assert.deepEqual(readdirSync(join(outside, 'all')), []);
    rmSync(content);
    // Back to where the tests before this one left the folder.
    assert.equal((await beeduck('pull', '--force', '--version', '1')).code, 0);
    assert.equal(local('dialogue/intro.txt'), '~ start\nNathan: Hello.\n');
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test('runs as a program', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [join(import.meta.dirname, '../cli/beeduck.ts'), 'status'], { cwd: repo });
  assert.match(stdout, /Pulled: version 1\./);
  await assert.rejects(promisify(execFile)(process.execPath, [join(import.meta.dirname, '../cli/beeduck.ts'), 'nope'], { cwd: repo }), /beeduck: Unknown command/);
});
