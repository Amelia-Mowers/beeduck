// Signing in the command-line tool through the browser: the tool shows a
// code, the project's owner approves it, and the tool collects a read token.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliError, run } from '../cli/beeduck.ts';
import * as helpers from './helpers.ts';

const server = helpers.testServer();
const call = (method: string, path: string, opts?: Parameters<typeof helpers.call>[3]) => helpers.call(server.base, method, path, opts);
let owner: string, viewer: string, stranger: string, projectId: string;
const repos: string[] = [];

before(async () => {
  process.env.BEEDUCK_LOGIN_POLL_MS = '40';
  await server.start();
  owner = await helpers.signIn(server.base, 'owner');
  viewer = await helpers.signIn(server.base, 'viewer');
  stranger = await helpers.signIn(server.base, 'stranger');
  projectId = (await call('POST', '/api/projects', { cookie: owner, body: { name: 'Jam game' } })).data.project.id;
  await call('POST', `/api/projects/${projectId}/members`, { cookie: owner, body: { login: 'viewer', role: 'viewer' } });
  const client = await helpers.connect(server.base, projectId, owner);
  client.write('data/enemies.json', '{"slime":{"health":40}}');
  await helpers.eventually(async () => assert.equal((await call('GET', `/api/projects/${projectId}`, { cookie: owner })).data.project.version, 1));
  await client.close();
});
after(async () => {
  delete process.env.BEEDUCK_LOGIN_POLL_MS;
  await server.stop();
  for (const repo of repos) rmSync(repo, { recursive: true, force: true });
});

/** A game repo with the tool set up, and a login running in it: resolves with the code once the tool has printed it. */
async function startLogin(project = projectId) {
  const repo = mkdtempSync(join(tmpdir(), 'beeduck-login-'));
  repos.push(repo);
  assert.equal(await run(['init', '--project', project, '--server', server.base], repo, () => {}), 0);
  const lines: string[] = [];
  const finished = run(['login', '--no-browser'], repo, (line) => lines.push(line)).then((code) => ({ code, out: lines.join('\n') }), (error) => {
    if (!(error instanceof CliError)) throw error;
    return { code: error.code, out: error.message };
  });
  const code = await helpers.eventually(() => {
    const found = /([A-Z0-9]{4})-([A-Z0-9]{4})/.exec(lines.join('\n'));
    assert.ok(found, 'the tool has not printed a code yet');
    return found[1] + found[2];
  }).catch(async () => { throw new Error((await finished).out); });
  return { repo, code, finished, printed: () => lines.join('\n') };
}

test('login: the owner approves the code, and the tool has a token that works', async () => {
  const login = await startLogin();
  assert.match(login.printed(), new RegExp(`${server.base}/app#/link/${login.code}`));

  // Who can see the request: members of the project. Who can answer: its owner.
  assert.equal((await call('GET', `/api/link?code=${login.code}`)).status, 401);
  assert.equal((await call('GET', `/api/link?code=${login.code}`, { cookie: stranger })).status, 404);
  assert.deepEqual((await call('GET', `/api/link?code=${login.code}`, { cookie: viewer })).data, { project: { id: projectId, name: 'Jam game' }, isOwner: false, state: 'pending' });
  assert.equal((await call('POST', '/api/link-approve', { cookie: stranger, body: { code: login.code } })).status, 404);
  assert.equal((await call('POST', '/api/link-approve', { cookie: owner, body: { code: login.code }, headers: { origin: 'https://evil.example' } })).status, 403, 'another site cannot approve for the owner');
  assert.equal(existsSync(join(login.repo, '.beeduck-token')), false, 'no token before the owner answers');

  // The code as a person might type it back: with the dash, in lower case.
  const typed = `${login.code.slice(0, 4)}-${login.code.slice(4)}`.toLowerCase();
  assert.equal((await call('GET', `/api/link?code=${typed}`, { cookie: owner })).data.isOwner, true);
  assert.equal((await call('POST', '/api/link-approve', { cookie: owner, body: { code: typed } })).status, 200);
  const done = await login.finished;
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /Approved\. A read token is saved/);

  const saved = readFileSync(join(login.repo, '.beeduck-token'), 'utf8');
  assert.match(saved, new RegExp(`^bd_${projectId}_[a-f0-9]{48}\\nserver ${server.base}\\n$`));
  if (process.platform !== 'win32') assert.equal(statSync(join(login.repo, '.beeduck-token')).mode & 0o777, 0o600);
  assert.ok(readFileSync(join(login.repo, '.gitignore'), 'utf8').split('\n').includes('.beeduck-token'));
  assert.ok(!done.out.includes(saved.split('\n')[0]), 'the token is never printed');
  assert.equal(await run(['pull'], login.repo, () => {}), 0);
  assert.equal(readFileSync(join(login.repo, 'content/data/enemies.json'), 'utf8'), '{"slime":{"health":40}}');

  // The owner sees it among the project's tokens and can take it away; the request itself is gone.
  const tokens = (await call('GET', `/api/projects/${projectId}/tokens`, { cookie: owner })).data.tokens;
  assert.match(tokens.at(-1).label, /^Command line, \d{4}-\d\d-\d\d$/);
  assert.deepEqual([tokens.at(-1).holder, tokens.at(-1).mine], ['owner', 1], 'the token belongs to whoever approved it');
  assert.equal((await call('GET', `/api/link?code=${login.code}`, { cookie: owner })).status, 404);
});

test('login: a refusal makes no token, and the tool says so', async () => {
  const before = (await call('GET', `/api/projects/${projectId}/tokens`, { cookie: owner })).data.tokens.length;
  const login = await startLogin();
  assert.equal((await call('POST', '/api/link-deny', { cookie: owner, body: { code: login.code } })).status, 200);
  // The answer cannot be changed: refused already, or gone because the tool has heard the refusal.
  assert.ok([409, 404].includes((await call('POST', '/api/link-approve', { cookie: owner, body: { code: login.code } })).status));
  const done = await login.finished;
  assert.equal(done.code, 1);
  assert.match(done.out, /refused in the browser/);
  assert.equal(existsSync(join(login.repo, '.beeduck-token')), false);
  assert.equal((await call('GET', `/api/projects/${projectId}/tokens`, { cookie: owner })).data.tokens.length, before);
});

test('login: an approved request gives its token only to the tool that started it, and only once', async () => {
  const start = await call('POST', '/api/link-start', { body: { project: projectId } });
  assert.equal(start.status, 201);
  const { code, secret } = start.data;
  assert.equal((await call('POST', '/api/link-claim', { body: { code, secret } })).status, 202);
  assert.equal((await call('POST', '/api/link-approve', { cookie: owner, body: { code } })).status, 200);
  // Knowing the code, which the owner's page shows and a link carries, is not enough.
  for (const wrong of ['', 'x'.repeat(48), secret.slice(0, -1) + (secret.endsWith('0') ? '1' : '0')]) {
    assert.equal((await call('POST', '/api/link-claim', { body: { code, secret: wrong } })).status, 410);
  }
  const claimed = await call('POST', '/api/link-claim', { body: { code, secret } });
  assert.equal(claimed.status, 200);
  assert.equal((await call('GET', `/raw/${projectId}/manifest`, { headers: { authorization: `Bearer ${claimed.data.token}` } })).status, 200);
  assert.equal((await call('POST', '/api/link-claim', { body: { code, secret } })).status, 410, 'a second claim gets nothing');

  // Without a tool racing to collect it: an answered request cannot be answered again.
  const second = (await call('POST', '/api/link-start', { body: { project: projectId } })).data;
  assert.equal((await call('POST', '/api/link-deny', { cookie: owner, body: { code: second.code } })).status, 200);
  assert.equal((await call('POST', '/api/link-approve', { cookie: owner, body: { code: second.code } })).status, 409);
  assert.equal((await call('POST', '/api/link-claim', { body: second })).status, 403);
});

test('login: unknown projects, too many waiting requests, and a tool pointed at no project', async () => {
  assert.equal((await call('POST', '/api/link-start', { body: { project: '000000000000' } })).status, 404);
  assert.equal((await call('POST', '/api/link-start', { body: {} })).status, 404);
  const other = (await call('POST', '/api/projects', { cookie: owner, body: { name: 'Other' } })).data.project.id;
  for (let n = 0; n < 5; n++) assert.equal((await call('POST', '/api/link-start', { body: { project: other } })).status, 201);
  assert.equal((await call('POST', '/api/link-start', { body: { project: other } })).status, 429);
  assert.equal((await call('POST', '/api/link-start', { body: { project: projectId } })).status, 201, 'another project is not held up');

  const repo = mkdtempSync(join(tmpdir(), 'beeduck-login-'));
  repos.push(repo);
  await run(['init', '--project', 'ffffffffffff', '--server', server.base], repo, () => {});
  await assert.rejects(run(['login', '--no-browser'], repo, () => {}), /has no project ffffffffffff/);
  await assert.rejects(run(['login'], mkdtempSync(join(tmpdir(), 'beeduck-login-')), () => {}), /No beeduck\.json here/);
});

test('login: a request that has run out cannot be seen, answered or claimed', { skip: helpers.TARGET === 'worker' }, async () => {
  const { code, secret } = (await call('POST', '/api/link-start', { body: { project: projectId } })).data;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(server.dir, 'test.db'));
  db.prepare('UPDATE cli_links SET created_at = ? WHERE code = ?').run(Date.now() - 11 * 60 * 1000, code);
  db.close();
  assert.equal((await call('GET', `/api/link?code=${code}`, { cookie: owner })).status, 404);
  assert.equal((await call('POST', '/api/link-approve', { cookie: owner, body: { code } })).status, 404);
  assert.equal((await call('POST', '/api/link-claim', { body: { code, secret } })).status, 410);
});
