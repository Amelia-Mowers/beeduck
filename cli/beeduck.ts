#!/usr/bin/env node
// The BeeDuck command-line tool: the only path from the cloud editor into a
// game repo. It pulls a chosen version into a folder, records what it pulled
// in a lock file, and refuses to overwrite local edits unless told to.
//
// It talks to two endpoints, which together are the whole read protocol:
//   GET /raw/<project>/manifest          -> { version, files: [{ path, size, sha256, type, format, live }] }
//   GET /raw/<project>/files/<path>      -> the file as plain text
// Both take "Authorization: Bearer <token>" and ?version=N or ?snapshot=name.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { appendFile, chmod, lstat, mkdir, open, readFile, readdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

export const CONFIG_FILE = 'beeduck.json';
export const LOCK_FILE = 'beeduck.lock';
export const TOKEN_FILE = '.beeduck-token';

type Config = { server: string; project: string; dir: string };
/** Where projects live unless someone runs their own server. */
const DEFAULT_SERVER = 'https://beeduck.app';
type ManifestFile = { path: string; size: number; sha256: string; type?: string; format?: string; live?: boolean; schema?: string };
/** What a pulled file is, so the game can read it without guessing from its name. */
type FileKind = { type: string; format: string; live: boolean; schema?: string };
type Manifest = { project: string; version: number; files: ManifestFile[] };
type Lock = { server: string; project: string; version: number; snapshot: string | null; pulledAt: string; files: Record<string, string>; types?: Record<string, FileKind> };
type Flags = Record<string, string | true>;

/** A problem to report without a stack trace. `code` 2 means local edits blocked the pull. */
export class CliError extends Error {
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** The server is not trusted to name files: refuse anything that could leave the content folder. */
export function safeTarget(root: string, path: string): string {
  const ok = typeof path === 'string' && path.length > 0 && path.length <= 200 && !/[\u0000-\u001f\\:]/.test(path)
    && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.trim() === part);
  const target = resolve(root, ...(ok ? path.split('/') : []));
  if (!ok || !target.startsWith(resolve(root) + sep)) throw new CliError(`The server sent an unsafe file path: ${JSON.stringify(path)}. Nothing was written.`);
  return target;
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new CliError(`${file} is not valid JSON: ${(error as Error).message}`);
  }
}

async function localHash(file: string): Promise<string | null> {
  try {
    return sha256(await readFile(file));
  } catch {
    return null;
  }
}

async function loadConfig(cwd: string): Promise<Config> {
  const config = await readJson<Config>(join(cwd, CONFIG_FILE));
  if (!config) throw new CliError(`No ${CONFIG_FILE} here. Run "beeduck init --project <id>" in your game repo first.`);
  if (!config.server || !config.project || !config.dir) throw new CliError(`${CONFIG_FILE} needs "server", "project" and "dir".`);
  return config;
}

/**
 * A token and the one server it may be sent to. ${CONFIG_FILE} is committed and
 * can be changed by anyone who can change the repo; the token is this
 * computer's secret. So the server is approved here, beside the token, and the
 * token goes nowhere else whatever the config says.
 */
type Credential = { token: string; approved: string; from: string };

/** The token file: the token on a line of its own, and "server <address>" for the server it was approved for. */
export function parseTokenFile(text: string): { token: string; server: string | null } {
  let token = '';
  let server: string | null = null;
  for (const line of text.split(/\r?\n/).map((entry) => entry.trim())) {
    if (line.startsWith('server ')) server = line.slice(7).trim();
    else if (line && !token) token = line;
  }
  return { token, server };
}

async function loadToken(cwd: string, flags: Flags): Promise<Credential> {
  // A token handed over directly is for the server named with it, or else the public one.
  const named = typeof flags.server === 'string' ? flags.server : process.env.BEEDUCK_SERVER?.trim() || DEFAULT_SERVER;
  if (typeof flags.token === 'string') return { token: flags.token, approved: named, from: '--token' };
  if (process.env.BEEDUCK_TOKEN) return { token: process.env.BEEDUCK_TOKEN.trim(), approved: named, from: 'BEEDUCK_TOKEN' };
  let text = '';
  try { text = await readFile(join(cwd, TOKEN_FILE), 'utf8'); } catch { /* none saved */ }
  const { token, server } = parseTokenFile(text);
  if (!token) throw new CliError(`No token found. Run "beeduck login" to get one approved in the browser, or create a read token in the editor (Access panel) and run "beeduck trust --token <token>", or set the BEEDUCK_TOKEN environment variable.`);
  // A file with no server line was made before servers were recorded, or by hand: it is for the public server.
  return { token, approved: server ?? DEFAULT_SERVER, from: TOKEN_FILE };
}

/** The address as scheme, host and port, or an error naming what is wrong with it. */
function serverOrigin(address: string, where: string): string {
  let url: URL;
  try { url = new URL(address); } catch { throw new CliError(`${where} is not a full server address: "${address}".`); }
  if (url.username || url.password) throw new CliError(`${where} has a user name or password in it. Give the plain address of the server.`);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new CliError(`${where} is ${url.origin}, which is not HTTPS. A token is only sent encrypted, or to this computer (127.0.0.1 or localhost). Nothing was sent.`);
  }
  return url.origin;
}

/** The token, if it may go to the server the config names. Otherwise an error, and nothing is sent. */
function approvedToken(config: Config, credential: Credential): string {
  const wanted = serverOrigin(config.server, `The server in ${CONFIG_FILE}`);
  const approved = serverOrigin(credential.approved, `The server the token was approved for`);
  if (wanted !== approved) {
    const fix = credential.from === TOKEN_FILE
      ? `If you trust ${wanted} with your token, run "beeduck trust".`
      : `If you trust ${wanted} with your token, name it beside the token: --server ${wanted} or BEEDUCK_SERVER=${wanted}.`;
    throw new CliError(`${CONFIG_FILE} names the server ${wanted}, but the token from ${credential.from} was approved for ${approved}. Nothing was sent. ${fix}`);
  }
  return credential.token;
}

function client(config: Config, token: string) {
  const base = `${config.server.replace(/\/+$/, '')}/raw/${encodeURIComponent(config.project)}`;
  const get = async (path: string, query: string): Promise<Response> => {
    let res: Response;
    try {
      res = await fetch(`${base}${path}${query}`, { headers: { authorization: `Bearer ${token}` } });
    } catch {
      throw new CliError(`Could not reach ${config.server}. Is the server running and the address right?`);
    }
    if (res.status === 401) throw new CliError('The server refused the token. It may be revoked, or belong to another project.');
    if (res.status === 404) throw new CliError(`Not found on the server: ${path}${query}. Check the project ID and the snapshot or version.`);
    if (res.status === 429) throw new CliError('The server is rate limiting this token. Wait a minute and try again.');
    if (!res.ok) throw new CliError(`The server answered ${res.status} for ${path}.`);
    return res;
  };
  return {
    manifest: async (query: string): Promise<Manifest> => {
      const manifest = await (await get('/manifest', query)).json() as Manifest;
      if (!Number.isInteger(manifest?.version) || !Array.isArray(manifest.files)) throw new CliError('The server sent a manifest this tool does not understand.');
      return manifest;
    },
    file: async (path: string, version: number): Promise<string> =>
      (await get(`/files/${path.split('/').map(encodeURIComponent).join('/')}`, `?version=${version}`)).text(),
  };
}

/** What a pull asks for: a version, and the comments kept beside files unless told to leave them. */
function pullQuery(flags: Flags): string {
  const version = versionQuery(flags);
  return flags['no-comments'] ? version : `${version}${version ? '&' : '?'}comments=1`;
}
function versionQuery(flags: Flags): string {
  if (flags.snapshot !== undefined && flags.version !== undefined) throw new CliError('Use --snapshot or --version, not both.');
  if (typeof flags.snapshot === 'string') return `?snapshot=${encodeURIComponent(flags.snapshot)}`;
  if (typeof flags.version === 'string') {
    if (!/^\d+$/.test(flags.version)) throw new CliError('--version takes a number, for example --version 12.');
    return `?version=${flags.version}`;
  }
  if (flags.snapshot === true || flags.version === true) throw new CliError('--snapshot and --version need a value.');
  return '';
}

type Plan = {
  manifest: Manifest;
  lock: Lock | null;
  /** Upstream differs from what was last pulled. */
  added: string[]; changed: string[]; removed: string[];
  /** Tracked files edited or deleted locally since the last pull. */
  localEdits: string[];
  /** Paths a pull would overwrite or delete although the local copy is not what the lock recorded. */
  conflicts: string[];
  /** Files to download: path -> expected sha256. */
  toWrite: Map<string, string>;
  toDelete: string[];
};

async function plan(root: string, lock: Lock | null, manifest: Manifest): Promise<Plan> {
  const result: Plan = { manifest, lock, added: [], changed: [], removed: [], localEdits: [], conflicts: [], toWrite: new Map(), toDelete: [] };
  const tracked = lock?.files ?? {};
  const upstream = new Map(manifest.files.map((file) => [file.path, file.sha256]));

  for (const [path, hash] of upstream) {
    const target = safeTarget(root, path);
    const local = await localHash(target);
    const lockedHash = tracked[path];
    if (lockedHash === undefined) result.added.push(path);
    else if (lockedHash !== hash) result.changed.push(path);
    const edited = lockedHash !== undefined ? local !== lockedHash : local !== null;
    if (lockedHash !== undefined && edited) result.localEdits.push(path);
    if (local === hash) continue; // already what upstream has
    result.toWrite.set(path, hash);
    if (edited) result.conflicts.push(path);
  }
  for (const [path, lockedHash] of Object.entries(tracked)) {
    if (upstream.has(path)) continue;
    result.removed.push(path);
    const local = await localHash(safeTarget(root, path));
    if (local === null) continue; // already gone
    result.toDelete.push(path);
    if (local !== lockedHash) {
      result.localEdits.push(path);
      result.conflicts.push(path);
    }
  }
  for (const list of [result.added, result.changed, result.removed, result.localEdits, result.conflicts]) list.sort();
  return result;
}

const list = (title: string, paths: string[], out: (line: string) => void): void => {
  if (!paths.length) return;
  out(title);
  for (const path of paths) out(`  ${path}`);
};

// ---- commands ---------------------------------------------------------------

/** Open a page in the person's browser if there is a way to. The address is always printed too, so nothing depends on this. */
function openBrowser(page: string, flags: Flags): void {
  if (!process.stdout.isTTY || flags['no-browser']) return;
  const opener = process.platform === 'darwin' ? ['open', page] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', page] : ['xdg-open', page];
  try { spawn(opener[0], opener.slice(1), { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* no way to open one */ }
}

const textSize = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${Math.round(bytes / 1024 / 1024 * 10) / 10} MB`);

/**
 * The text files under a folder, by their path within it. Left out, and named in `skipped`:
 * files that are not text, hidden files, and the files Godot writes beside others
 * (.import, .uid). A link anywhere in the folder is an error: it could lead outside it.
 */
async function folderFiles(root: string): Promise<{ files: Map<string, string>; skipped: string[] }> {
  const files = new Map<string, string>();
  const skipped: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const path = prefix + name;
      const full = join(dir, name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) throw new CliError(`${path} is a link. A project is made only from real files and folders; remove the link or copy what it points to.`);
      if (name.startsWith('.') || name.endsWith('.import') || name.endsWith('.uid')) { skipped.push(path + (info.isDirectory() ? '/' : '')); continue; }
      if (info.isDirectory()) { await walk(full, `${path}/`); continue; }
      if (!info.isFile()) { skipped.push(path); continue; }
      const data = await readFile(full);
      let text: string | null = null;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); } catch { /* not text */ }
      if (text === null || text.includes('\u0000')) { skipped.push(path); continue; }
      if (path.length > 200 || /[\u0000-\u001f\\:]/.test(path) || path.split('/').some((part) => part.trim() !== part)) {
        throw new CliError(`The editor cannot hold a file named ${JSON.stringify(path)}: a path is at most 200 characters, with no backslash or colon and no space at the start or end of a name. Rename it and run this again.`);
      }
      files.set(path, text);
    }
  };
  await walk(root, '');
  return { files, skipped };
}

/**
 * Make a new project from the content folder, without a project to point at:
 * this tool says what it would send and shows a code, the person running it
 * approves that in the browser, and only then are the files sent. The project
 * is theirs. This folder is then set up for it as "init", "login" and "pull" would have.
 */
async function create(cwd: string, flags: Flags, out: (line: string) => void): Promise<number> {
  if (flags.server === true || flags.dir === true) throw new CliError('Usage: beeduck init --create [name] [--dir content] [--server <url>]');
  const server = serverOrigin(typeof flags.server === 'string' ? flags.server : DEFAULT_SERVER, '--server');
  if (existsSync(join(cwd, CONFIG_FILE)) && !flags.force) throw new CliError(`${CONFIG_FILE} already exists: this folder is set up for a project. Add --force to replace it with a new one.`);
  const dir = typeof flags.dir === 'string' ? flags.dir : 'content';
  const root = resolve(cwd, dir);
  if (root === resolve(cwd) || !root.startsWith(resolve(cwd) + sep)) throw new CliError('--dir must be a folder inside this one, for example "content".');
  if (!existsSync(root)) throw new CliError(`There is no folder ${dir}/ here. Name the folder that holds the game's content with --dir.`);
  await refuseLinks(cwd, root);
  await refuseLinks(cwd, join(cwd, TOKEN_FILE));
  await refuseLinks(cwd, join(cwd, LOCK_FILE));
  const name = (typeof flags.create === 'string' ? flags.create : resolve(cwd).split(sep).pop() || 'New project').trim().slice(0, 80);
  const { files, skipped } = await folderFiles(root);
  const bytes = [...files.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0);

  const ask = async (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> => {
    try {
      return await fetch(`${server}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    } catch {
      throw new CliError(`Could not reach ${server}. Is the server running and the address right?`);
    }
  };
  const why = async (res: Response): Promise<string> => ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `The server answered ${res.status}.`;

  const started = await ask('create-start', { name, files: files.size, bytes });
  if (started.status === 404) throw new CliError(`${server} is too old to make a project from a folder. Make the project in the editor, then run "beeduck init --project <id>".`);
  if (!started.ok) throw new CliError(await why(started));
  const { code, secret, expiresIn } = await started.json() as { code: string; secret: string; expiresIn: number };
  if (typeof code !== 'string' || !/^[A-Z0-9]{8}$/.test(code) || typeof secret !== 'string') throw new CliError('The server sent an answer this tool does not understand.');

  out(`This will make a new project named "${name}" on ${server} from ${files.size} ${files.size === 1 ? 'file' : 'files'} in ${dir}/ (${textSize(bytes)}).`);
  list('Left out (not text, hidden, or written by Godot beside another file):', skipped, out);
  const page = `${server}/app#/link/${code}`;
  out(`Nothing has been sent yet. To go on, open this page signed in as yourself:\n\n  ${page}\n\nand check that it shows this code before approving:\n\n  ${code.slice(0, 4)}-${code.slice(4)}\n`);
  openBrowser(page, flags);
  out('Waiting for the answer…');
  const every = Number(process.env.BEEDUCK_LOGIN_POLL_MS) || 2000;
  const deadline = Date.now() + (Number(expiresIn) || 600) * 1000;
  let approved = false;
  while (!approved && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, every));
    const claim = await ask('create-claim', { code, secret });
    if (claim.status === 202 || claim.status === 429) continue;
    if (claim.status === 410) break;
    if (!claim.ok) throw new CliError(await why(claim));
    approved = true;
  }
  if (!approved) throw new CliError('Nobody answered in time. Nothing was sent. Run this again when you are ready to approve it.');

  const made = await ask(`create-finish?code=${code}`, { files: Object.fromEntries(files) }, { authorization: `Bearer ${secret}` });
  if (!made.ok) throw new CliError(await why(made));
  const { project, token } = await made.json() as { project: { id: string; name: string; version: number }; token: string };
  if (typeof project?.id !== 'string' || typeof token !== 'string' || !token.startsWith('bd_')) throw new CliError('The server sent an answer this tool does not understand.');

  const config: Config = { server, project: project.id, dir };
  await writeFile(join(cwd, CONFIG_FILE), JSON.stringify(config, null, 2) + '\n');
  await saveToken(cwd, token, server);
  // The lock says these files are the ones that were sent, so the pull below sees no local edits to protect.
  const lock: Lock = { server, project: project.id, version: 0, snapshot: null, pulledAt: new Date().toISOString(),
    files: Object.fromEntries([...files].map(([path, text]): [string, string] => [path, sha256(text)]).sort(([a], [b]) => a.localeCompare(b))) };
  await writeFile(join(cwd, LOCK_FILE), JSON.stringify(lock, null, 2) + '\n');
  out(`Made the project. It is yours: ${server}/app#/p/${project.id}`);
  out(`Wrote ${CONFIG_FILE}, and saved a read token in ${TOKEN_FILE} (kept out of git), for ${server} only.`);
  // Bring back what the server holds: the same files, with a key written into each line of dialogue.
  return pull(cwd, {}, out);
}

async function init(cwd: string, flags: Flags, out: (line: string) => void): Promise<void> {
  if (typeof flags.project !== 'string' || flags.server === true) {
    throw new CliError(`Usage: beeduck init --project <id> [--server <url>] [--dir content]\n       beeduck init --create [name] [--server <url>] [--dir content]\nThe first sets this folder up for a project that exists; the second makes a new project from the files in the content folder.\nThe server is ${DEFAULT_SERVER} unless you name your own.`);
  }
  flags.server ??= DEFAULT_SERVER;
  let server: URL;
  try {
    server = new URL(flags.server as string);
  } catch {
    throw new CliError(`--server must be a full address such as http://127.0.0.1:4477, got "${flags.server}".`);
  }
  if (existsSync(join(cwd, CONFIG_FILE)) && !flags.force) throw new CliError(`${CONFIG_FILE} already exists. Add --force to replace it.`);
  const dir = typeof flags.dir === 'string' ? flags.dir : 'content';
  if (resolve(cwd, dir) === resolve(cwd) || !resolve(cwd, dir).startsWith(resolve(cwd) + sep)) throw new CliError('--dir must be a folder inside this one, for example "content".');
  const config: Config = { server: server.origin, project: flags.project, dir };
  await writeFile(join(cwd, CONFIG_FILE), JSON.stringify(config, null, 2) + '\n');
  out(`Wrote ${CONFIG_FILE}. Content will be pulled into ${dir}/.`);

  // Keep the token out of git.
  const ignore = join(cwd, '.gitignore');
  const current = existsSync(ignore) ? await readFile(ignore, 'utf8') : '';
  if (!current.split(/\r?\n/).includes(TOKEN_FILE)) {
    await appendFile(ignore, `${current && !current.endsWith('\n') ? '\n' : ''}${TOKEN_FILE}\n`);
    out(`Added ${TOKEN_FILE} to .gitignore.`);
  }
  out(`Next: run "beeduck login" and approve it in the browser, then "beeduck pull". (Or create a read token in the editor's Access panel and run "beeduck trust --token <token>".)`);
}

/** Say, on this computer, that the saved token may be sent to the server the config names. Optionally save the token too. */
async function trust(cwd: string, flags: Flags, out: (line: string) => void): Promise<void> {
  const config = await loadConfig(cwd);
  const server = serverOrigin(config.server, `The server in ${CONFIG_FILE}`);
  const file = join(cwd, TOKEN_FILE);
  await refuseLinks(cwd, file);
  const saved = parseTokenFile(await readFile(file, 'utf8').catch(() => '')).token;
  const token = typeof flags.token === 'string' ? flags.token.trim() : saved;
  if (!token) throw new CliError('No token is saved yet. Create a read token in the editor (Access panel) and run "beeduck trust --token <token>".');
  await saveToken(cwd, token, server);
  out(`The token in ${TOKEN_FILE} will be sent to ${server} and nowhere else.`);
}

/** Write the token file for this token and the one server it may go to, ignored by git and readable only by its owner. */
async function saveToken(cwd: string, token: string, server: string): Promise<void> {
  const file = join(cwd, TOKEN_FILE);
  await refuseLinks(cwd, file);
  const ignore = join(cwd, '.gitignore');
  const current = existsSync(ignore) ? await readFile(ignore, 'utf8') : '';
  if (!current.split(/\r?\n/).includes(TOKEN_FILE)) await appendFile(ignore, `${current && !current.endsWith('\n') ? '\n' : ''}${TOKEN_FILE}\n`);
  await writeFile(file, `${token}\nserver ${server}\n`, { mode: 0o600 });
  await chmod(file, 0o600).catch(() => { /* not every file system has permissions */ });
}

/**
 * Get a read token without copying one by hand: this tool shows a code, the
 * person running it approves that code in the browser, signed in as a member of the project, and the token is saved
 * here. The token is made for this computer and is never shown.
 */
async function login(cwd: string, flags: Flags, out: (line: string) => void): Promise<number> {
  const config = await loadConfig(cwd);
  const server = serverOrigin(config.server, `The server in ${CONFIG_FILE}`);
  await refuseLinks(cwd, join(cwd, TOKEN_FILE));
  const ask = async (path: string, body: unknown): Promise<Response> => {
    try {
      return await fetch(`${server}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    } catch {
      throw new CliError(`Could not reach ${server}. Is the server running and the address right?`);
    }
  };
  const started = await ask('link-start', { project: config.project });
  if (started.status === 404) throw new CliError(`${server} has no project ${config.project}. Check the project ID in ${CONFIG_FILE}.`);
  if (started.status === 429) throw new CliError('Too many sign-ins are waiting on this project, or too many requests from this address. Try again in a few minutes.');
  if (!started.ok) throw new CliError(`The server answered ${started.status}. It may be too old for "beeduck login"; use "beeduck trust --token <token>" instead.`);
  const { code, secret, expiresIn } = await started.json() as { code: string; secret: string; expiresIn: number };
  if (typeof code !== 'string' || !/^[A-Z0-9]{8}$/.test(code) || typeof secret !== 'string') throw new CliError('The server sent a sign-in this tool does not understand.');
  const page = `${server}/app#/link/${code}`;
  out(`To let this computer read the project, open this page signed in as yourself (you must be in the project):\n\n  ${page}\n\nand checks that it shows this code before approving:\n\n  ${code.slice(0, 4)}-${code.slice(4)}\n`);
  openBrowser(page, flags);
  out('Waiting for the answer…');
  const every = Number(process.env.BEEDUCK_LOGIN_POLL_MS) || 2000;
  const deadline = Date.now() + (Number(expiresIn) || 600) * 1000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, every));
    const claim = await ask('link-claim', { code, secret });
    if (claim.status === 202) continue;
    if (claim.status === 403) throw new CliError(((await claim.json().catch(() => ({}))) as { error?: string }).error ?? 'The request was refused.');
    if (claim.status === 410) break;
    if (claim.status === 429) continue;
    if (!claim.ok) throw new CliError(`The server answered ${claim.status} while waiting.`);
    const { token } = await claim.json() as { token: string };
    if (typeof token !== 'string' || !token.startsWith('bd_')) throw new CliError('The server sent a token this tool does not understand.');
    await saveToken(cwd, token, server);
    out(`Approved. A read token is saved in ${TOKEN_FILE}, for ${server} only. Run "beeduck pull" next.`);
    return 0;
  }
  throw new CliError('Nobody answered in time. Run "beeduck login" again when you are ready to approve it.');
}

/**
 * Refuse to work through a link. Every part of the way from the game folder to
 * `target` that exists must be a real folder or file: a link could lead a
 * write or a deletion to somewhere else on this computer.
 */
async function refuseLinks(cwd: string, target: string): Promise<void> {
  let at = resolve(cwd);
  for (const part of relative(at, target).split(sep)) {
    at = join(at, part);
    const info = await lstat(at).catch(() => null);
    if (!info) return;
    if (info.isSymbolicLink()) throw new CliError(`${relative(cwd, at)} is a link to somewhere else. BeeDuck only writes and deletes real files in real folders, so it stopped.`);
  }
}

/** The folder must be where its path says it is, not somewhere a link swapped in since it was checked. */
async function refuseMovedFolder(cwd: string, folder: string): Promise<void> {
  if (await realpath(folder) !== join(await realpath(cwd), relative(resolve(cwd), folder))) {
    throw new CliError(`${relative(cwd, folder)} leads somewhere else through a link. BeeDuck stopped before changing anything there.`);
  }
}

async function status(cwd: string, flags: Flags, out: (line: string) => void): Promise<number> {
  const config = await loadConfig(cwd);
  const root = resolve(cwd, config.dir);
  const lock = await readJson<Lock>(join(cwd, LOCK_FILE));
  const manifest = await client(config, approvedToken(config, await loadToken(cwd, flags))).manifest(pullQuery(flags));
  const p = await plan(root, lock, manifest);
  const target = typeof flags.snapshot === 'string' ? `snapshot ${flags.snapshot} (version ${manifest.version})` : `version ${manifest.version}`;
  out(lock ? `Pulled: version ${lock.version}${lock.snapshot ? ` (snapshot ${lock.snapshot})` : ''}. Upstream: ${target}.` : `Nothing pulled yet. Upstream: ${target}.`);
  list('Added upstream:', p.added, out);
  list('Changed upstream:', p.changed, out);
  list('Removed upstream:', p.removed, out);
  list('Edited locally since the last pull:', p.localEdits, out);
  if (!p.added.length && !p.changed.length && !p.removed.length) out(p.toWrite.size || p.toDelete.length ? 'Upstream matches the lock file, but local files differ. "beeduck pull" would reset them.' : 'Up to date.');
  else out(p.conflicts.length ? 'A pull would overwrite local edits. Commit or copy them first, or pull with --force.' : 'Run "beeduck pull" to update.');
  return 0;
}

async function pull(cwd: string, flags: Flags, out: (line: string) => void): Promise<number> {
  const config = await loadConfig(cwd);
  const root = resolve(cwd, config.dir);
  // Whether the token may go to this server is settled first, and --force has no say in it.
  const api = client(config, approvedToken(config, await loadToken(cwd, flags)));
  const lock = await readJson<Lock>(join(cwd, LOCK_FILE));
  if (lock && (lock.project !== config.project || lock.server !== config.server) && !flags.force) {
    throw new CliError(`${LOCK_FILE} was written for another server or project. Delete it, or pull with --force, if the change is intended.`);
  }
  const manifest = await api.manifest(pullQuery(flags));
  const p = await plan(root, lock, manifest);

  if (p.conflicts.length && !flags.force) {
    list('These files were edited locally and the pull would overwrite or delete them:', p.conflicts, out);
    out('Nothing was changed. Copy your edits into the editor or commit them, then pull again; or use --force to discard them.');
    return 2;
  }

  // Download everything before touching the folder, so a failed pull leaves it as it was.
  const downloads = new Map<string, string>();
  for (const [path, hash] of p.toWrite) {
    const content = await api.file(path, manifest.version);
    if (sha256(content) !== hash) throw new CliError(`${path} did not match its checksum from the server. Nothing was changed; try again.`);
    downloads.set(path, content);
  }
  // Nothing is written or deleted through a link. All of it is checked before the first change, and each file again as its turn comes.
  for (const path of [...downloads.keys(), ...p.toDelete]) await refuseLinks(cwd, safeTarget(root, path));
  await refuseLinks(cwd, join(cwd, LOCK_FILE));
  for (const [path, content] of downloads) {
    const target = safeTarget(root, path);
    await refuseLinks(cwd, target);
    await mkdir(dirname(target), { recursive: true });
    await refuseMovedFolder(cwd, dirname(target));
    const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0));
    try { await file.writeFile(content); } finally { await file.close(); }
  }
  for (const path of p.toDelete) {
    const target = safeTarget(root, path);
    await refuseLinks(cwd, target);
    if (existsSync(dirname(target))) await refuseMovedFolder(cwd, dirname(target));
    await rm(target, { force: true });
    // Tidy folders the deletion left empty, never the content folder itself.
    for (let dir = dirname(target); dir !== root && dir.startsWith(root + sep); dir = dirname(dir)) {
      if ((await readdir(dir)).length) break;
      await rmdir(dir);
    }
  }
  const next: Lock = {
    server: config.server, project: config.project, version: manifest.version,
    snapshot: typeof flags.snapshot === 'string' ? flags.snapshot : null,
    pulledAt: new Date().toISOString(),
    files: Object.fromEntries(manifest.files.map((file) => [file.path, file.sha256]).sort(([a], [b]) => a.localeCompare(b))),
    types: Object.fromEntries(manifest.files
      .map((file): [string, FileKind] => [file.path, { type: String(file.type ?? ''), format: file.format === 'json' || file.format === 'csv' || file.format === 'talk' ? file.format : '', live: file.live === true, ...(typeof file.schema === 'string' && file.schema ? { schema: file.schema } : {}) }])
      .sort(([a], [b]) => a.localeCompare(b))),
  };
  await writeFile(join(cwd, LOCK_FILE), JSON.stringify(next, null, 2) + '\n');

  const written = [...downloads.keys()].sort();
  list('Wrote:', written, out);
  list('Deleted:', [...p.toDelete].sort(), out);
  out(`${written.length || p.toDelete.length ? 'Pulled' : 'Already at'} version ${manifest.version}${next.snapshot ? ` (snapshot ${next.snapshot})` : ''} into ${config.dir}/. Review the diff and commit.`);
  return 0;
}

const HELP = `beeduck: pull content from a BeeDuck project into a game repo

Usage:
  beeduck init --project <id> [--server <url>] [--dir content]
  beeduck init --create [name] [--server <url>] [--dir content] [--no-browser]
  beeduck login [--no-browser]
  beeduck trust [--token <token>]
  beeduck status [--snapshot <name> | --version <n>] [--no-comments]
  beeduck pull   [--snapshot <name> | --version <n>] [--force] [--no-comments]

"init --project" sets this folder up for a project that exists. "init --create"
makes a new project from the text files in the content folder: it says what it
would send and shows a code, you approve that in the browser, and only then
are the files sent. The project is yours, and the folder is left set up, signed
in and pulled.

The token comes from --token, the BEEDUCK_TOKEN environment variable, or a
${TOKEN_FILE} file. It is sent only to the server it was approved for:
"login" gets a read token without copying one: it shows a code, and the
person running it approves that code in the browser, signed in as a member of the project. "trust" approves the server in ${CONFIG_FILE} for the saved token, and a token
given by --token or BEEDUCK_TOKEN is for --server or BEEDUCK_SERVER (the
public server when neither is given). Servers must be HTTPS unless they are
on this computer. "pull" exits with 2 and changes nothing when it would
overwrite local edits; --force discards them. Comments made in the editor are
kept beside the files they are about (gate.bdtalk.comments) and are pulled
with them; --no-comments leaves them out, for a repository that should not
carry the team's discussion.`;

export async function run(argv: string[], cwd: string, out: (line: string) => void = console.log): Promise<number> {
  const [command, ...rest] = argv;
  const flags: Flags = {};
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) throw new CliError(`Unexpected argument "${rest[i]}". Run "beeduck help" for usage.`);
    const [name, inline] = rest[i].slice(2).split('=', 2);
    if (inline !== undefined) flags[name] = inline;
    else if (rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) flags[name] = rest[++i];
    else flags[name] = true;
  }
  switch (command) {
    case 'init': if (flags.create !== undefined) return create(cwd, flags, out); await init(cwd, flags, out); return 0;
    case 'trust': await trust(cwd, flags, out); return 0;
    case 'login': return login(cwd, flags, out);
    case 'status': return status(cwd, flags, out);
    case 'pull': return pull(cwd, flags, out);
    case undefined: case 'help': case '--help': case '-h': out(HELP); return 0;
    default: throw new CliError(`Unknown command "${command}". Run "beeduck help" for usage.`);
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await run(process.argv.slice(2), process.cwd());
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    console.error(`beeduck: ${error.message}`);
    process.exitCode = error.code;
  }
}
