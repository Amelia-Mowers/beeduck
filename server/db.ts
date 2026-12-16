// The database: accounts, projects, the Yjs update log, and the version
// history that raw URLs and exports are served from. The schema and queries
// here run on any SQLite that offers the small interface below: the file
// database of the Node server (node-db.ts) and the storage of a Cloudflare
// Durable Object (worker/index.ts).
import { DEFAULT_TYPES, type Settings } from '../shared/filetypes.ts';

export type Statement = { get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[]; run(...params: unknown[]): unknown };
export type Db = {
  prepare(sql: string): Statement;
  exec(sql: string): void;
  /** Run `fn` so that its writes land together or not at all. */
  transaction<T>(fn: () => T): T;
  close(): void;
};

export const SCHEMA = `
-- A user name someone had before they changed it. It stays theirs: nobody else
-- can take it, it still finds them, and history written under it shows who they are now.
CREATE TABLE IF NOT EXISTS old_logins (
  login TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  login TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  -- 'free' or 'paid': which limits apply to the projects this account owns.
  plan TEXT NOT NULL DEFAULT 'free',
  -- 1 for someone who runs this server: sees every account, sets plans, and is never held to the free limits.
  admin INTEGER NOT NULL DEFAULT 0,
  UNIQUE (provider, provider_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- 'editor' can change the project; 'viewer' can only read it.
  role TEXT NOT NULL DEFAULT 'editor',
  PRIMARY KEY (project_id, user_id)
);

-- Read tokens for machines (engine plugin, command-line tool). Only the hash is stored.
CREATE TABLE IF NOT EXISTS tokens (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  -- Whose token it is. NULL is a token of the project itself, for a build machine, made by the owner.
  user_id INTEGER
);

-- Yjs updates for the project's shared document, compacted now and then.
CREATE TABLE IF NOT EXISTS doc_updates (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS doc_updates_project ON doc_updates (project_id, seq);

-- One row per project version, with the logins that edited since the previous one.
CREATE TABLE IF NOT EXISTS versions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  authors TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, version)
);

-- A row for each file that changed in a version. NULL content means deleted.
CREATE TABLE IF NOT EXISTS file_versions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  content TEXT,
  PRIMARY KEY (project_id, path, version)
);

-- The file type table and per-file choices, whenever they changed. JSON.
CREATE TABLE IF NOT EXISTS settings_versions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (project_id, version)
);

-- What an engine said about one version of a file's text. See reports.ts.
CREATE TABLE IF NOT EXISTS reports (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  file_version INTEGER NOT NULL,
  reporter INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  diagnostics TEXT NOT NULL,
  labels TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, path, file_version, reporter)
);

-- Whether a whole report about a project version passed.
CREATE TABLE IF NOT EXISTS report_runs (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  reporter INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, version, reporter)
);

CREATE TABLE IF NOT EXISTS snapshots (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, name)
);

-- A command-line tool asking for a read token, waiting for the project's owner
-- to say yes in the browser. Short-lived; the token is made only when claimed.
CREATE TABLE IF NOT EXISTS cli_links (
  code TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);

-- A command-line tool asking to make a new project from a folder, waiting for
-- someone to say yes in the browser. The project is theirs, and is made only
-- when the tool sends the files after that. Short-lived.
CREATE TABLE IF NOT EXISTS cli_creates (
  code TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  files INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  user_id INTEGER,
  created_at INTEGER NOT NULL
);

-- A game engine's editor asking to be connected, waiting for someone to choose
-- one of their projects in the browser and say yes. The read token is theirs,
-- and is made only when the editor collects it. Short-lived.
CREATE TABLE IF NOT EXISTS cli_connects (
  code TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  project_id TEXT,
  user_id INTEGER,
  created_at INTEGER NOT NULL
);

-- When each person last looked at a project's comments: at the feed of all of
-- them, and at each file's (JSON, path -> time). Theirs alone, and the same on
-- every machine they sign in from.
CREATE TABLE IF NOT EXISTS comments_seen (
  project_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  feed INTEGER NOT NULL,
  files TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (project_id, user_id)
);
`;

/** Create the tables, and bring a database made by an older version up to date. */
export function setUp(db: { exec(sql: string): void }): void {
  db.exec(SCHEMA);
  // Added after the first release: databases from before then have no role column.
  try { db.exec("ALTER TABLE members ADD COLUMN role TEXT NOT NULL DEFAULT 'editor'"); } catch { /* already there */ }
  try { db.exec("ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'free'"); } catch { /* already there */ }
  try { db.exec('ALTER TABLE users ADD COLUMN admin INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
  // The day the account was last used while signed in, for the people who run the server. A day, not a time.
  try { db.exec('ALTER TABLE users ADD COLUMN seen_at INTEGER'); } catch { /* already there */ }
  try { db.exec('ALTER TABLE tokens ADD COLUMN user_id INTEGER'); } catch { /* already there */ }
  // Who said yes to a command-line sign-in: the token made from it is theirs.
  try { db.exec('ALTER TABLE cli_links ADD COLUMN user_id INTEGER'); } catch { /* already there */ }
  // When an admin suspended the account, if one did. See the suspension notes in core.ts.
  try { db.exec('ALTER TABLE users ADD COLUMN suspended_at INTEGER'); } catch { /* already there */ }
  // What the payment service last said about the account's subscription. See billing.ts.
  for (const column of ['stripe_customer TEXT', 'stripe_subscription TEXT', 'stripe_session TEXT', 'billing_status TEXT', 'paid_until INTEGER', 'cancels INTEGER NOT NULL DEFAULT 0']) {
    try { db.exec(`ALTER TABLE users ADD COLUMN ${column}`); } catch { /* already there */ }
  }
}

export function transaction<T>(db: Db, fn: () => T): T {
  return db.transaction(fn);
}

/** Every file as it stood at `version`: path -> content. */
export function filesAt(db: Db, projectId: string, version: number): Map<string, string> {
  const rows = db.prepare(`
    SELECT path, content FROM file_versions fv
    WHERE project_id = ? AND content IS NOT NULL AND version = (
      SELECT MAX(version) FROM file_versions
      WHERE project_id = fv.project_id AND path = fv.path AND version <= ?)
    ORDER BY path`).all(projectId, version) as { path: string; content: string }[];
  return new Map(rows.map((row) => [row.path, row.content]));
}

/** One file as it stood at `version`, or null if it did not exist then. */
export function fileAt(db: Db, projectId: string, path: string, version: number): string | null {
  const row = db.prepare(`
    SELECT content FROM file_versions
    WHERE project_id = ? AND path = ? AND version <= ?
    ORDER BY version DESC LIMIT 1`).get(projectId, path, version) as { content: string | null } | undefined;
  return row?.content ?? null;
}

/** The file types and per-file choices as they stood at `version`. */
export function settingsAt(db: Db, projectId: string, version: number): Settings {
  const row = db.prepare(`
    SELECT content FROM settings_versions
    WHERE project_id = ? AND version <= ?
    ORDER BY version DESC LIMIT 1`).get(projectId, version) as { content: string } | undefined;
  return row ? JSON.parse(row.content) as Settings : { types: DEFAULT_TYPES, overrides: {} };
}

/** Paths are stored and served as given, so keep them boring. */
export function validPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 200) return false;
  if (/[\u0000-\u001f\\]/.test(path)) return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.trim() === part);
}
