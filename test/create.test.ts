// Making a project from a folder with the command-line tool: the tool says
// what it would send and shows a code, someone approves it in the browser, and
// only then are the files sent. The project is that person's.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CliError, run } from '../cli/beeduck.ts';
import { PLANS } from '../shared/plans.ts';
import * as helpers from './helpers.ts';

const server = helpers.testServer(150, { BEEDUCK_PLANS: '1' });
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(server.base, method, path, opts);
const repos: string[] = [];
let mia: string;

before(async () => {
  process.env.BEEDUCK_LOGIN_POLL_MS = '40';
  await server.start();
  mia = await helpers.signIn(server.base, 'mia');
});
after(async () => {
  delete process.env.BEEDUCK_LOGIN_POLL_MS;
  await server.stop();
  for (const repo of repos) rmSync(repo, { recursive: true, force: true });
});

function repoWith(files: Record<string, string | Buffer>): string {
  const repo = mkdtempSync(join(tmpdir(), 'beeduck-create-'));
  repos.push(repo);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  return repo;
}

/** Start the tool; resolves with the code once it has printed it. `done` is the tool's exit code, or its error. */
async function startCreate(repo: string, args: string[] = ['--create', 'Warlord']) {
  const lines: string[] = [];
  const done = run(['init', ...args, '--server', server.base], repo, (line) => lines.push(line)).then((code) => code, (error: unknown) => error);
  const code = await Promise.race([
    helpers.eventually(() => { const found = /\b([A-Z0-9]{4})-([A-Z0-9]{4})\b/.exec(lines.join('\n')); assert.ok(found); return found[1] + found[2]; }),
    done.then((result) => { throw result instanceof Error ? result : new Error(`ended with ${result}: ${lines.join('\n')}`); }),
  ]);
  return { code, done, lines, said: () => lines.join('\n') };
}

const TALK = '~ start\nOld Marlow: Welcome.\n- Hello.\n    Old Marlow: Mind the slimes.\n';

test('create: a folder becomes a project of the person who approves it, and the folder is left set up and pulled', async () => {
  const repo = repoWith({
    'content/data/enemies.json': '{"slime":{"health":40}}\n',
    'content/dialogue/intro.bdtalk': TALK,
    'content/art/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]),
    'content/data/enemies.json.uid': 'uid://abc\n',
    'content/.hidden': 'x',
    'project.godot': 'outside the content folder',
  });
  const before = (await call('GET', '/api/projects', { cookie: mia })).data.projects.length;
  const asked = await startCreate(repo);
  assert.match(asked.said(), /new project named "Warlord" .* from 2 files in content\//);
  assert.match(asked.said(), /Left out[^]*\.hidden[^]*art\/logo\.png[^]*data\/enemies\.json\.uid/);
  assert.match(asked.said(), /Nothing has been sent yet/);

  // The page says what is asked, and nothing exists until it is approved.
  const seen = await call('GET', `/api/link?code=${asked.code}`, { cookie: mia });
  assert.deepEqual(seen.data, { create: { name: 'Warlord', files: 2, bytes: Buffer.byteLength(TALK) + 24 }, state: 'pending' });
  assert.equal((await call('GET', '/api/projects', { cookie: mia })).data.projects.length, before);
  assert.equal((await call('GET', `/api/link?code=${asked.code}`)).status, 401);

  assert.equal((await call('POST', '/api/link-approve', { cookie: mia, body: { code: asked.code } })).status, 200);
  assert.equal(await asked.done, 0, asked.said());

  const projects = (await call('GET', '/api/projects', { cookie: mia })).data.projects as { id: string; name: string }[];
  const made = projects.find((project) => project.name === 'Warlord')!;
  assert.ok(made, 'the project is in the approver\'s list');
  const config = JSON.parse(readFileSync(join(repo, 'beeduck.json'), 'utf8'));
  assert.deepEqual(config, { server: server.base, project: made.id, dir: 'content' });
  assert.match(readFileSync(join(repo, '.gitignore'), 'utf8'), /^\.beeduck-token$/m);

  // The files are in the project as one version by the approver; dialogue lines gained keys, and the pull brought them back.
  const lock = JSON.parse(readFileSync(join(repo, 'beeduck.lock'), 'utf8'));
  assert.equal(lock.version, 1);
  assert.deepEqual(Object.keys(lock.files), ['data/enemies.json', 'dialogue/intro.bdtalk']);
  assert.equal(readFileSync(join(repo, 'content/data/enemies.json'), 'utf8'), '{"slime":{"health":40}}\n');
  const keyed = readFileSync(join(repo, 'content/dialogue/intro.bdtalk'), 'utf8');
  assert.match(keyed, /^~ start\n\[[a-z0-9]{6}\] Old Marlow: Welcome\.\n\[[a-z0-9]{6}\] - Hello\.\n    \[[a-z0-9]{6}\] Old Marlow: Mind the slimes\.\n$/);
  assert.match(asked.said(), /Wrote:\n\s+dialogue\/intro\.bdtalk\n/);
  assert.ok(existsSync(join(repo, 'content/art/logo.png')), 'a file that was left out is not touched');
  const history = (await call('GET', `/api/projects/${made.id}/history?path=dialogue/intro.bdtalk`, { cookie: mia })).data.history as { version: number; authors: string[] }[];
  assert.deepEqual(history.map((entry) => [entry.version, entry.authors]), [[1, ['mia']]]);

  // The token is the approver's own, and a second pull has nothing to do.
  const tokens = (await call('GET', `/api/projects/${made.id}/tokens`, { cookie: mia })).data.tokens as { label: string; mine?: boolean; login?: string }[];
  assert.equal(tokens.length, 1);
  assert.match(tokens[0].label, /^Command line/);
  const again: string[] = [];
  assert.equal(await run(['pull'], repo, (line) => again.push(line)), 0);
  assert.match(again.join('\n'), /Already at version 1/);
  // The code is spent.
  assert.equal((await call('GET', `/api/link?code=${asked.code}`, { cookie: mia })).status, 404);
});

test('create: refused in the browser, nothing is sent and nothing is written', async () => {
  const repo = repoWith({ 'content/a.json': '{}' });
  const asked = await startCreate(repo);
  assert.equal((await call('POST', '/api/link-deny', { cookie: mia, body: { code: asked.code } })).status, 200);
  const error = await asked.done;
  assert.ok(error instanceof CliError);
  assert.match(error.message, /refused in the browser/);
  assert.ok(!existsSync(join(repo, 'beeduck.json')) && !existsSync(join(repo, '.beeduck-token')) && !existsSync(join(repo, 'beeduck.lock')));
});

test('create: the files are taken only from the tool that was approved, and only the ones that were approved', async () => {
  const start = await call('POST', '/api/create-start', { body: { name: 'Sneaky', files: 1, bytes: 2 } });
  assert.equal(start.status, 201);
  const { code, secret } = start.data;
  const finish = (files: unknown, key = secret) => fetch(`${server.base}/api/create-finish?code=${code}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ files }) });
  // Before anyone has answered, nothing is taken.
  assert.equal((await finish({ 'a.json': '{}' })).status, 202);
  assert.equal((await call('POST', '/api/create-claim', { body: { code, secret } })).status, 202);
  await call('POST', '/api/link-approve', { cookie: mia, body: { code } });
  assert.equal((await call('POST', '/api/link-approve', { cookie: mia, body: { code } })).status, 409);
  // Someone who saw the code but does not hold the secret gets nowhere.
  assert.equal((await finish({ 'a.json': '{}' }, 'guess')).status, 410);
  // More than was approved, or paths the editor cannot hold, make nothing.
  assert.equal((await finish({ 'a.json': '{}', 'b.json': '{}' })).status, 409);
  assert.equal((await finish({ '../a.json': '{}' })).status, 400);
  assert.equal((await finish({ 'a.json': 7 })).status, 400);
  const names = async (): Promise<string[]> => ((await call('GET', '/api/projects', { cookie: mia })).data.projects as { name: string }[]).map((project) => project.name);
  assert.ok(!(await names()).includes('Sneaky'));
  const made = await finish({ 'a.json': '{}' });
  assert.equal(made.status, 201);
  assert.ok((await names()).includes('Sneaky'));
  // Once made, the same request makes nothing more.
  assert.equal((await finish({ 'a.json': '{}' })).status, 410);
});

test('create: a folder past the plan\'s limits, or an account with no room for a project, is refused with the reason', async () => {
  const many: Record<string, string> = {};
  for (let i = 0; i <= PLANS.free.files; i++) many[`content/f${i}.txt`] = 'x';
  const repo = repoWith(many);
  const asked = await startCreate(repo, ['--create', 'Too many']);
  await call('POST', '/api/link-approve', { cookie: mia, body: { code: asked.code } });
  const error = await asked.done;
  assert.ok(error instanceof CliError);
  assert.match(error.message, new RegExp(`has ${PLANS.free.files + 1} files, and a project of this account can hold ${PLANS.free.files}`));
  assert.ok(!existsSync(join(repo, 'beeduck.json')));

  // An account that already owns all it may: approving says so, and the tool is not told yes.
  const full = await helpers.signIn(server.base, 'full');
  for (let i = 0; i < PLANS.free.projects; i++) assert.equal((await call('POST', '/api/projects', { cookie: full, body: { name: `p${i}` } })).status, 201);
  const second = await startCreate(repoWith({ 'content/a.json': '{}' }));
  const refused = await call('POST', '/api/link-approve', { cookie: full, body: { code: second.code } });
  assert.equal(refused.status, 403);
  assert.match(refused.data.error, /can own 5 projects/);
  await call('POST', '/api/link-deny', { cookie: full, body: { code: second.code } });
  assert.ok((await second.done) instanceof CliError);
});

test('create: the tool refuses a folder it cannot stand behind, before asking anything', async () => {
  const set = repoWith({ 'content/a.json': '{}', 'beeduck.json': '{}' });
  await assert.rejects(run(['init', '--create', '--server', server.base], set, () => {}), /already exists: this folder is set up/);
  await assert.rejects(run(['init', '--create', '--server', server.base], repoWith({ 'other/a.json': '{}' }), () => {}), /There is no folder content\/ here/);
  await assert.rejects(run(['init', '--create', '--dir', '..', '--server', server.base], repoWith({}), () => {}), /--dir must be a folder inside this one/);
  await assert.rejects(run(['init', '--create', '--server', 'http://example.com'], repoWith({ 'content/a.json': '{}' }), () => {}), /not HTTPS/);
  const linked = repoWith({ 'content/a.json': '{}', 'secret.txt': 'private' });
  symlinkSync(join(linked, 'secret.txt'), join(linked, 'content/b.txt'));
  await assert.rejects(run(['init', '--create', '--server', server.base], linked, () => {}), /b\.txt is a link/);
  assert.equal((await call('POST', '/api/create-start', { body: { name: '', files: 0, bytes: 0 } })).status, 400);
  assert.equal((await call('POST', '/api/create-start', { body: { name: 'x', files: -1, bytes: 0 } })).status, 400);
});

test('create: an empty folder makes an empty project, named after the game folder when no name is given', async () => {
  const repo = repoWith({});
  mkdirSync(join(repo, 'content'));
  const asked = await startCreate(repo, ['--create']);
  await call('POST', '/api/link-approve', { cookie: mia, body: { code: asked.code } });
  assert.equal(await asked.done, 0, asked.said());
  const config = JSON.parse(readFileSync(join(repo, 'beeduck.json'), 'utf8'));
  const project = (await call('GET', `/api/projects/${config.project}`, { cookie: mia })).data.project;
  assert.equal(project.version, 0);
  assert.match(project.name, /^beeduck-create-/);
});
