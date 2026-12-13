#!/usr/bin/env node
// The BeeDuck command-line tool: the only path from the cloud editor into a
// game repo. It pulls a chosen version into a folder, records what it pulled
// in a lock file, and refuses to overwrite local edits unless told to.
//
// It talks to two endpoints, which together are the whole read protocol:
//   GET /raw/<project>/manifest          -> { version, files: [{ path, size, sha256, type, format, live }] }
//   GET /raw/<project>/files/<path>      -> the file as plain text
// Both take "Authorization: Bearer <token>" and ?version=N or ?snapshot=name.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export const CONFIG_FILE = 'beeduck.json';
export const LOCK_FILE = 'beeduck.lock';
export const TOKEN_FILE = '.beeduck-token';

type Config = { server: string; project: string; dir: string };
/** Where projects live unless someone runs their own server. */
const DEFAULT_SERVER = 'https://beeduck.app';
type ManifestFile = { path: string; size: number; sha256: string; type?: string; format?: string; live?: boolean };
/** What a pulled file is, so the game can read it without guessing from its name. */
type FileKind = { type: string; format: string; live: boolean };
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

async function loadToken(cwd: string, flags: Flags): Promise<string> {
  if (typeof flags.token === 'string') return flags.token;
  if (process.env.BEEDUCK_TOKEN) return process.env.BEEDUCK_TOKEN.trim();
  try {
    return (await readFile(join(cwd, TOKEN_FILE), 'utf8')).trim();
  } catch {
    throw new CliError(`No token found. Create a read token in the editor (Access panel), then put it in ${TOKEN_FILE} or the BEEDUCK_TOKEN environment variable.`);
  }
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

async function init(cwd: string, flags: Flags, out: (line: string) => void): Promise<void> {
  if (typeof flags.project !== 'string' || flags.server === true) {
    throw new CliError(`Usage: beeduck init --project <id> [--server <url>] [--dir content]\nThe server is ${DEFAULT_SERVER} unless you name your own.`);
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
  out(`Next: save a read token in ${TOKEN_FILE} (create one in the editor's Access panel), then run "beeduck pull".`);
}

async function status(cwd: string, flags: Flags, out: (line: string) => void): Promise<number> {
  const config = await loadConfig(cwd);
  const root = resolve(cwd, config.dir);
  const lock = await readJson<Lock>(join(cwd, LOCK_FILE));
  const manifest = await client(config, await loadToken(cwd, flags)).manifest(versionQuery(flags));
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
  const api = client(config, await loadToken(cwd, flags));
  const lock = await readJson<Lock>(join(cwd, LOCK_FILE));
  if (lock && (lock.project !== config.project || lock.server !== config.server) && !flags.force) {
    throw new CliError(`${LOCK_FILE} was written for another server or project. Delete it, or pull with --force, if the change is intended.`);
  }
  const manifest = await api.manifest(versionQuery(flags));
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
  for (const [path, content] of downloads) {
    const target = safeTarget(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  for (const path of p.toDelete) {
    const target = safeTarget(root, path);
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
      .map((file): [string, FileKind] => [file.path, { type: String(file.type ?? ''), format: file.format === 'json' || file.format === 'csv' ? file.format : '', live: file.live === true }])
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
  beeduck init --server <url> --project <id> [--dir content]
  beeduck status [--snapshot <name> | --version <n>]
  beeduck pull   [--snapshot <name> | --version <n>] [--force]

The token comes from --token, the BEEDUCK_TOKEN environment variable, or a
${TOKEN_FILE} file. "pull" exits with 2 and changes nothing when it would
overwrite local edits; --force discards them.`;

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
    case 'init': await init(cwd, flags, out); return 0;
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
