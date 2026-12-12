// HTTP API, raw file serving, static files, and the WebSocket upgrade.
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { WebSocketServer } from 'ws';
import { type Db, fileAt, filesAt, openDb, settingsAt, transaction, validPath } from './db.ts';
import { typeFor } from '../shared/filetypes.ts';
import { contentVersion, fileStatus, goodFileVersion, goodProjectVersion, recordReport, ReportError } from './reports.ts';
import { Rooms } from './sync.ts';
import { zip } from './zip.ts';

export type Options = {
  dbPath: string;
  port?: number;
  host?: string;
  /** Sign in with just a login name. For local development and tests only. */
  devLogin?: boolean;
  /** Mark the session cookie Secure (set when served over HTTPS). */
  secureCookies?: boolean;
  /** Quiet time after the last edit before a new version is recorded. */
  flushMs?: number;
  staticDir?: string;
  /** Raw requests allowed per token per minute. */
  rawRateLimit?: number;
};

type User = { id: number; login: string };
type Project = { id: string; name: string; owner_id: number; version: number };

const SESSION_DAYS = 30;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json',
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const randomId = (bytes: number): string => randomBytes(bytes).toString('hex');

export async function startApp(options: Options): Promise<{ server: Server; port: number; db: Db; close: () => Promise<void> }> {
  const db = openDb(options.dbPath);
  const rooms = new Rooms(db, options.flushMs ?? 2000);
  const staticDir = options.staticDir ?? join(import.meta.dirname, '..', 'web', 'dist');
  const rateLimit = options.rawRateLimit ?? 600;
  const rawHits = new Map<number, { windowStart: number; count: number }>();

  // ---- helpers -----------------------------------------------------------

  function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  }

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) throw new HttpError(413, 'Request body too large');
      chunks.push(chunk);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body && typeof body === 'object' && !Array.isArray(body)) return body;
    } catch { /* fall through */ }
    throw new HttpError(400, 'Expected a JSON object');
  }

  function sessionUser(req: IncomingMessage): User | null {
    const match = /(?:^|;\s*)bd_session=([a-f0-9]+)/.exec(req.headers.cookie ?? '');
    if (!match) return null;
    const row = db.prepare(`
      SELECT u.id, u.login FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`).get(sha256(match[1]), Date.now()) as User | undefined;
    return row ?? null;
  }

  function requireUser(req: IncomingMessage): User {
    const user = sessionUser(req);
    if (!user) throw new HttpError(401, 'Sign in first');
    return user;
  }

  /** Browsers send Origin on cross-site requests; refuse any that is not ours. */
  function sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  /** The project, if it exists and the user is a member. Otherwise 404, so IDs do not leak. */
  function memberProject(user: User, projectId: string): Project {
    const project = db.prepare(`
      SELECT p.id, p.name, p.owner_id, p.version FROM projects p
      JOIN members m ON m.project_id = p.id AND m.user_id = ?
      WHERE p.id = ?`).get(user.id, projectId) as Project | undefined;
    if (!project) throw new HttpError(404, 'No such project');
    return project;
  }

  function tokenProject(req: IncomingMessage, projectId: string): Project & { tokenId: number } {
    const match = /^Bearer (bd_[A-Za-z0-9_]+)$/.exec(req.headers.authorization ?? '');
    if (!match) throw new HttpError(401, 'Send a project token as "Authorization: Bearer ..."');
    const token = db.prepare('SELECT id FROM tokens WHERE token_hash = ? AND project_id = ?')
      .get(sha256(match[1]), projectId) as { id: number } | undefined;
    if (!token) throw new HttpError(401, 'Unknown token');
    const now = Date.now();
    const hits = rawHits.get(token.id);
    if (!hits || now - hits.windowStart > 60_000) rawHits.set(token.id, { windowStart: now, count: 1 });
    else if (++hits.count > rateLimit) throw new HttpError(429, 'Rate limit reached, retry in a minute');
    db.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').run(now, token.id);
    return { ...db.prepare('SELECT id, name, owner_id, version FROM projects WHERE id = ?').get(projectId) as Project, tokenId: token.id };
  }

  /** Current version, after recording any edits still waiting on the debounce. */
  function currentVersion(project: Project): number {
    return rooms.get(project.id)?.flush() ?? project.version;
  }

  /** Resolve ?version=N or ?snapshot=name to a version number; default is current. */
  function requestedVersion(project: Project, query: URLSearchParams): number {
    const current = currentVersion(project);
    const snapshot = query.get('snapshot');
    if (snapshot !== null) {
      const row = db.prepare('SELECT version FROM snapshots WHERE project_id = ? AND name = ?')
        .get(project.id, snapshot) as { version: number } | undefined;
      if (!row) throw new HttpError(404, 'No such snapshot');
      return row.version;
    }
    const version = query.get('version');
    if (version === null) return current;
    const n = Number(version);
    if (!Number.isInteger(n) || n < 0 || n > current) throw new HttpError(404, 'No such version');
    return n;
  }

  function startSession(res: ServerResponse, user: User): void {
    const token = randomId(32);
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(sha256(token), user.id, Date.now() + SESSION_DAYS * 86_400_000);
    const cookie = `bd_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86_400}${options.secureCookies ? '; Secure' : ''}`;
    json(res, 200, { user }, { 'set-cookie': cookie });
  }

  // ---- routes ------------------------------------------------------------

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET';
    const parts = url.pathname.split('/').slice(2).map(decodeURIComponent); // after /api
    if (method !== 'GET' && !sameOrigin(req)) throw new HttpError(403, 'Cross-site request refused');
    const route = `${method} ${parts[0] ?? ''}${parts.length > 1 ? '/:id' : ''}${parts[2] ? `/${parts[2]}` : ''}${parts[3] ? '/:sub' : ''}`;

    switch (route) {
      case 'GET me':
        return json(res, 200, { user: sessionUser(req), devLogin: Boolean(options.devLogin) });

      case 'POST dev-login': {
        if (!options.devLogin) throw new HttpError(404, 'Not found');
        const { login } = await readBody(req);
        if (typeof login !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}$/.test(login)) {
          throw new HttpError(400, 'Login must be 1-39 lowercase letters, digits or dashes');
        }
        db.prepare('INSERT OR IGNORE INTO users (provider, provider_id, login, created_at) VALUES (?, ?, ?, ?)')
          .run('dev', login, login, Date.now());
        const user = db.prepare('SELECT id, login FROM users WHERE login = ?').get(login) as User;
        return startSession(res, user);
      }

      case 'POST logout': {
        const match = /(?:^|;\s*)bd_session=([a-f0-9]+)/.exec(req.headers.cookie ?? '');
        if (match) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(match[1]));
        return json(res, 200, {}, { 'set-cookie': 'bd_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
      }

      case 'GET projects': {
        const user = requireUser(req);
        const projects = db.prepare(`
          SELECT p.id, p.name, p.version FROM projects p
          JOIN members m ON m.project_id = p.id AND m.user_id = ? ORDER BY p.created_at DESC`).all(user.id);
        return json(res, 200, { projects });
      }

      case 'POST projects': {
        const user = requireUser(req);
        const { name } = await readBody(req);
        if (typeof name !== 'string' || name.trim().length === 0 || name.length > 80) throw new HttpError(400, 'Name must be 1-80 characters');
        const id = randomId(6);
        transaction(db, () => {
          db.prepare('INSERT INTO projects (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)').run(id, name.trim(), user.id, Date.now());
          db.prepare('INSERT INTO members (project_id, user_id) VALUES (?, ?)').run(id, user.id);
        });
        return json(res, 201, { project: { id, name: name.trim(), version: 0 } });
      }
    }

    // Everything below is /api/projects/:id/...
    if (parts[0] !== 'projects' || !parts[1]) throw new HttpError(404, 'Not found');
    const user = requireUser(req);
    const project = memberProject(user, parts[1]);
    const isOwner = project.owner_id === user.id;

    switch (route) {
      case 'GET projects/:id': {
        const members = db.prepare(`
          SELECT u.login, u.id = p.owner_id AS owner FROM members m
          JOIN users u ON u.id = m.user_id JOIN projects p ON p.id = m.project_id
          WHERE m.project_id = ? ORDER BY u.login`).all(project.id);
        const snapshots = db.prepare('SELECT name, version, created_at FROM snapshots WHERE project_id = ? ORDER BY created_at DESC').all(project.id);
        return json(res, 200, { project: { id: project.id, name: project.name, version: currentVersion(project) }, isOwner, members, snapshots });
      }

      case 'POST projects/:id/members': {
        if (!isOwner) throw new HttpError(403, 'Only the owner can add members');
        const { login } = await readBody(req);
        const other = db.prepare('SELECT id FROM users WHERE login = ?').get(String(login)) as { id: number } | undefined;
        if (!other) throw new HttpError(404, 'No account with that login. They need to sign in once first.');
        db.prepare('INSERT OR IGNORE INTO members (project_id, user_id) VALUES (?, ?)').run(project.id, other.id);
        return json(res, 200, {});
      }

      case 'GET projects/:id/tokens': {
        if (!isOwner) throw new HttpError(403, 'Only the owner can manage tokens');
        const tokens = db.prepare('SELECT id, label, created_at, last_used_at FROM tokens WHERE project_id = ? ORDER BY id').all(project.id);
        return json(res, 200, { tokens });
      }

      case 'POST projects/:id/tokens': {
        if (!isOwner) throw new HttpError(403, 'Only the owner can manage tokens');
        const { label } = await readBody(req);
        if (typeof label !== 'string' || label.trim().length === 0 || label.length > 80) throw new HttpError(400, 'Label must be 1-80 characters');
        const token = `bd_${project.id}_${randomId(24)}`;
        db.prepare('INSERT INTO tokens (project_id, token_hash, label, created_at) VALUES (?, ?, ?, ?)')
          .run(project.id, sha256(token), label.trim(), Date.now());
        return json(res, 201, { token });
      }

      case 'DELETE projects/:id/tokens/:sub': {
        if (!isOwner) throw new HttpError(403, 'Only the owner can manage tokens');
        db.prepare('DELETE FROM tokens WHERE project_id = ? AND id = ?').run(project.id, Number(parts[3]));
        return json(res, 200, {});
      }

      case 'POST projects/:id/snapshots': {
        const { name } = await readBody(req);
        if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
          throw new HttpError(400, 'Snapshot names use letters, digits, dot, dash and underscore');
        }
        const version = currentVersion(project);
        try {
          db.prepare('INSERT INTO snapshots (project_id, name, version, created_at) VALUES (?, ?, ?, ?)').run(project.id, name, version, Date.now());
        } catch {
          throw new HttpError(409, 'A snapshot with that name already exists');
        }
        return json(res, 201, { name, version });
      }

      case 'GET projects/:id/history': {
        const path = url.searchParams.get('path');
        currentVersion(project);
        const history = path === null
          ? db.prepare('SELECT version, authors, created_at FROM versions WHERE project_id = ? ORDER BY version DESC LIMIT 200').all(project.id)
          : db.prepare(`
              SELECT fv.version, v.authors, v.created_at, fv.content IS NULL AS deleted FROM file_versions fv
              JOIN versions v ON v.project_id = fv.project_id AND v.version = fv.version
              WHERE fv.project_id = ? AND fv.path = ? ORDER BY fv.version DESC LIMIT 200`).all(project.id, path);
        return json(res, 200, { history: (history as { authors: string }[]).map((row) => ({ ...row, authors: JSON.parse(row.authors) })) });
      }

      case 'GET projects/:id/reports': {
        // What the engine said about the file as it stands, and the last version that passed.
        const path = url.searchParams.get('path');
        if (!validPath(path)) throw new HttpError(400, 'Bad path');
        return json(res, 200, fileStatus(db, project.id, path, currentVersion(project)));
      }

      case 'GET projects/:id/file': {
        const path = url.searchParams.get('path');
        if (!validPath(path)) throw new HttpError(400, 'Bad path');
        const content = fileAt(db, project.id, path, requestedVersion(project, url.searchParams));
        if (content === null) throw new HttpError(404, 'No such file at that version');
        return json(res, 200, { content });
      }

      case 'GET projects/:id/export.zip': {
        const version = requestedVersion(project, url.searchParams);
        const body = zip(filesAt(db, project.id, version));
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="beeduck-${project.id}-v${version}.zip"`,
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }
    }
    throw new HttpError(404, 'Not found');
  }

  /**
   * Token-protected access for machines: GET /raw/:project/manifest and
   * /raw/:project/files/<path> to read, POST /raw/:project/reports to say how
   * a version compiled. A token cannot change content.
   */
  async function raw(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const [, , projectId, kind, ...rest] = url.pathname.split('/');
    if (req.method === 'POST' && kind === 'reports' && rest.length === 0) {
      const project = tokenProject(req, decodeURIComponent(projectId ?? ''));
      try {
        return json(res, 200, { recorded: recordReport(db, project.id, currentVersion(project), project.tokenId, await readBody(req)) });
      } catch (error) {
        if (error instanceof ReportError) throw new HttpError(400, error.message);
        throw error;
      }
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Read only');
    const project = tokenProject(req, decodeURIComponent(projectId ?? ''));
    let version = requestedVersion(project, url.searchParams);

    if (kind === 'manifest' && rest.length === 0) {
      // Each file says what it is, so a game or tool never has to guess from the name.
      // ?good=project serves the newest version whose report passed as a whole;
      // ?good=file serves each file at the newest text of it that passed.
      const good = url.searchParams.get('good');
      if (good !== null && good !== 'file' && good !== 'project') throw new HttpError(400, '"good" is "file" or "project"');
      if (good === 'project') version = goodProjectVersion(db, project.id, version) ?? version;
      const settings = settingsAt(db, project.id, version);
      const files = [];
      for (const [path, newest] of filesAt(db, project.id, version)) {
        // `version` on a file is the version its text was written in: what to ask /files for.
        const fileVersion = (good === 'file' ? goodFileVersion(db, project.id, path, version) : contentVersion(db, project.id, path, version)) ?? version;
        const content = good === 'file' ? fileAt(db, project.id, path, fileVersion) ?? newest : newest;
        const type = typeFor(path, settings);
        files.push({ path, size: Buffer.byteLength(content), sha256: sha256(content), version: fileVersion, type: type.id, format: type.format, live: type.live });
      }
      return json(res, 200, { project: project.id, version, files });
    }
    if (kind === 'files') {
      const path = rest.map(decodeURIComponent).join('/');
      const content = validPath(path) ? fileAt(db, project.id, path, version) : null;
      if (content === null) throw new HttpError(404, 'No such file at that version');
      // Always plain text, never a web page, whatever the file is called.
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'no-store',
        'x-beeduck-version': String(version),
      });
      res.end(content);
      return;
    }
    throw new HttpError(404, 'Not found');
  }

  async function serveStatic(res: ServerResponse, pathname: string): Promise<void> {
    const relative = normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, '');
    const file = relative === '' || !extname(relative) ? 'index.html' : relative;
    const full = join(staticDir, file);
    if (!full.startsWith(staticDir + sep)) throw new HttpError(404, 'Not found');
    try {
      const body = await readFile(full);
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff' });
      res.end(body);
    } catch {
      throw new HttpError(404, file === 'index.html' ? 'The web app is not built yet. Run: npm run build' : 'Not found');
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/api/')) await api(req, res, url);
      else if (url.pathname.startsWith('/raw/')) await raw(req, res, url);
      else if (req.method === 'GET') await serveStatic(res, url.pathname);
      else throw new HttpError(405, 'Method not allowed');
    } catch (error) {
      const status = error instanceof HttpError ? error.status : error instanceof URIError ? 400 : 500;
      if (status === 500) console.error(error);
      if (!res.headersSent) json(res, status, { error: status === 500 ? 'Internal error' : (error as Error).message });
      else res.end();
    }
  });

  // ---- live sync ---------------------------------------------------------

  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const refuse = (status: string): void => { socket.write(`HTTP/1.1 ${status}\r\n\r\n`); socket.destroy(); };
    try {
      const match = /^\/sync\/([a-f0-9]+)$/.exec(new URL(req.url ?? '/', 'http://localhost').pathname);
      if (!match) return refuse('404 Not Found');
      if (!sameOrigin(req)) return refuse('403 Forbidden');
      const user = sessionUser(req);
      if (!user) return refuse('401 Unauthorized');
      const project = memberProject(user, match[1]);
      wss.handleUpgrade(req, socket, head, (ws) => {
        const room = rooms.open(project.id);
        room.connect(ws, user.login);
        ws.on('close', () => rooms.leave(project.id, ws));
        ws.on('error', () => ws.close());
      });
    } catch {
      refuse('404 Not Found');
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 4477, options.host ?? '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    server, port, db,
    close: async () => {
      rooms.closeAll();
      wss.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}
