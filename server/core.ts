// The whole of BeeDuck's server behaviour: the HTTP API, sign-in, raw file
// serving for machines, and who may join a project's live document. It speaks
// only web-standard Request and Response and a small database interface, so
// the same code runs under Node (app.ts) and on Cloudflare (worker/index.ts).
import { alerter, CLIENT_HEADER, rateLimiter } from './guard.ts';
import { createHash, randomBytes } from 'node:crypto';
import { validKey } from '../shared/talk.ts';
import { type Db, fileAt, filesAt, settingsAt, transaction, validPath } from './db.ts';
import { takenLive, typeFor } from '../shared/filetypes.ts';

/** The formats a game reads as data. A document or a board is plain text to it, whatever the editor draws. */
const GAME_FORMATS = ['json', 'csv', 'talk'];
import { contentVersion, fileStatus, goodFileVersion, goodProjectVersion, recordReport, ReportError } from './reports.ts';
import { MAX_CONNECTIONS, MAX_PROJECT_BYTES, Rooms, type Socket, type Who } from './sync.ts';
import { megabytes, PLANS, type Limits, type PlanName } from '../shared/plans.ts';
import { BillingError, createBilling, type StripeConfig } from './billing.ts';
import { zip } from './zip.ts';
import { isNotes, MAX_TEXT, newId, notesPath, readNotes, reply as replyTo, startThread, type Place } from '../shared/notes.ts';
import { randomInt } from 'node:crypto';

/** What a sign-in provider needs. The addresses default to the real service; tests point them at a stand-in. */
export type OAuthClient = { clientId: string; clientSecret: string; authorizeUrl?: string; tokenUrl?: string; userUrl?: string };
export type ProviderName = 'github' | 'google';

export type Options = {
  /** Sign in with just a login name. For local development and tests only. */
  devLogin?: boolean;
  /** Mark cookies Secure (set when served over HTTPS). */
  secureCookies?: boolean;
  /** Quiet time after the last edit before a new version is recorded. */
  flushMs?: number;
  /** Raw requests allowed per token per minute. */
  rawRateLimit?: number;
  /** Requests of any kind allowed per client address per minute. 0 turns the limit off. */
  rateLimit?: number;
  /** Where to post a message when a request fails unexpectedly. */
  alertWebhook?: string;
  /** Sign-in with GitHub and Google, for whichever of the two is given. */
  oauth?: Partial<Record<ProviderName, OAuthClient>>;
  /** The address people reach the site at, such as https://beeduck.app. Worked out from each request when not given. */
  publicUrl?: string;
  /** Hold accounts to the limits of their plan (free unless marked paid). Off, as for a self-hosted server, everyone has the larger limits. */
  plans?: boolean;
  /** How long a reader waiting for the next version is held before being told nothing changed. */
  waitMs?: number;
  /** Which build of the code this is, such as a commit. Told by /api/health, so a deploy can be seen to have arrived. */
  build?: string;
  /** Paid accounts through Stripe. Without it nobody can pay, and plans are set by admins only. */
  stripe?: StripeConfig;
};

type User = { id: number; login: string };
/** What a suspended account, or anyone in a project it owns, is told. */
const SUSPENDED = 'This account is suspended by the people who run this server.';
const OWNER_SUSPENDED = 'This project is unavailable: its owner’s account is suspended.';
type Role = 'editor' | 'viewer';
/** What a live connection was let in as. */
type SyncPass = Who & { projectId: string };
type Project = { id: string; name: string; owner_id: number; version: number; role: Role };

const SESSION_DAYS = 30;
const DAY_MS = 86_400_000;
/** Sign-in attempts allowed per client address per minute. */
const SIGN_IN_LIMIT = 30;
const MAX_BODY_BYTES = 64 * 1024;
/** Projects one account may own. */
export const MAX_PROJECTS = 100;
export const MAX_MEMBERS = 200;
/** How long a command-line tool's request for a token waits for the owner's answer. */
export const LINK_MS = 10 * 60 * 1000;
/** Requests from command-line tools that can be waiting on one project at once. */
export const MAX_LINKS = 5;
/** Requests to make a project from a folder that can be waiting for an answer at once, on the whole server. */
export const MAX_CREATES = 200;
/** The most a tool may send when it makes a project from a folder: the largest project, with room for how JSON writes it. */
const MAX_SEED_BODY_BYTES = 12 * 1024 * 1024;
/** Readers that may wait on one project at once for its next version. */
export const MAX_WAITING = 32;
/** How long a request to jump a game to a line waits for a game to take it. */
export const JUMP_LASTS_MS = 30_000;
export const MAX_TOKENS = 50;
/** How many read tokens one person can hold on one project: a few computers, not a hoard. */
export const MAX_OWN_TOKENS = 10;
export const MAX_SNAPSHOTS = 1000;

const PROVIDERS: Record<ProviderName, { authorizeUrl: string; tokenUrl: string; userUrl: string; scope: string }> = {
  github: { authorizeUrl: 'https://github.com/login/oauth/authorize', tokenUrl: 'https://github.com/login/oauth/access_token', userUrl: 'https://api.github.com/user', scope: 'read:user' },
  google: { authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', userUrl: 'https://openidconnect.googleapis.com/v1/userinfo', scope: 'openid email' },
};

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const randomId = (bytes: number): string => randomBytes(bytes).toString('hex');
const cookieValue = (request: Request, name: string): string | null => new RegExp(`(?:^|;\\s*)${name}=([a-f0-9]+)`).exec(request.headers.get('cookie') ?? '')?.[1] ?? null;

/** A request's address with its IDs taken out, so an alert names the kind of request and nothing about whose it was. */
/** A user name someone may choose. */
const MAX_NAME = 30;
const VALID_NAME = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])$/;
/** Names nobody can take, so no account can pass for the service itself. */
const RESERVED_NAMES = new Set(['admin', 'administrator', 'beeduck', 'support', 'help', 'abuse', 'security', 'staff', 'system', 'root', 'owner', 'moderator', 'everyone', 'anonymous']);
/** New names an account may take in 30 days. */
const NAME_CHANGES = 3;
const NAME_CHANGES_MS = 30 * 86_400_000;

const routeName = (pathname: string): string => pathname.split('/').map((part, i) => (i > 2 && /^[a-f0-9]{6,}$|^\d+$/.test(part) ? ':id' : part)).slice(0, 6).join('/');

export type Core = ReturnType<typeof createCore>;

export function createCore(db: Db, options: Options) {
  /** The limits of one account, by id. */
  const limitsFor = (userId: number): Limits & { plan: PlanName } => {
    const account = db.prepare('SELECT plan, admin FROM users WHERE id = ?').get(userId) as { plan: string; admin: number } | undefined;
    // The people who run the server are not held to the free limits.
    const plan: PlanName = options.plans && account?.plan !== 'paid' && !account?.admin ? 'free' : 'paid';
    return { ...PLANS[plan], plan };
  };
  const billing = options.stripe ? createBilling(db, options.stripe) : null;
  /** Whether a paid plan can be bought here, so a message about a limit may point to it. */
  const sells = Boolean(billing && !billing.test);
  const isAdmin = (userId: number): boolean => Boolean((db.prepare('SELECT admin FROM users WHERE id = ?').get(userId) as { admin: number } | undefined)?.admin);
  const ownerLimits = (projectId: string): Limits & { plan: PlanName } =>
    limitsFor((db.prepare('SELECT owner_id FROM projects WHERE id = ?').get(projectId) as { owner_id: number } | undefined)?.owner_id ?? 0);
  const rooms = new Rooms(db, options.flushMs ?? 2000, ownerLimits);

  // Readers waiting to hear of a project's next version (GET /raw/:project/wait), so a game need not keep asking.
  // Each is kept with the person whose token is asking, so the editor can say whether a game of theirs is listening.
  const waiting = new Map<string, Map<() => void, number | null>>();
  const wake = (projectId: string): void => { for (const answer of [...(waiting.get(projectId)?.keys() ?? [])]) answer(); };
  // "Jump my game to this line": the newest request of each person in each project, kept only in memory
  // and only for a short while. It goes to games reading with that person's own tokens and to nobody else's.
  const jumps = new Map<string, { path: string; key: string; seq: number; at: number }>();
  let jumpSeq = Date.now();
  /** When a game of each person last asked to wait: a game between two waits is still listening. */
  const lastWait = new Map<string, number>();
  // Other things a person asks of their own running game from the editor: go back a line, or set a variable.
  // A short queue each, in memory, for the same games a jump reaches. An older addon never asks for these.
  type Ask = { seq: number; at: number; back?: true; set?: { name: string; value: boolean | number | string }; seen?: { key: string; on: boolean }; restart?: { path: string; section: string | null }; stop?: true; walk?: Route };
  /** A way through a dialogue file for a game to walk: see shared/talk-walk.ts. */
  type Route = { path: string; target: string; start: { section: string; picks: number[] } | null; acts: { choose?: string; picks: number[] }[] };
  const SECTION = /^(?:[A-Za-z_][A-Za-z0-9_]{0,63})?$/;
  const picksOf = (picks: unknown): number[] | null => (Array.isArray(picks) && picks.length <= 32 && picks.every((pick) => Number.isInteger(pick) && pick >= 0 && pick < 1000) ? picks as number[] : null);
  function routeOf(asked: unknown): Route | null {
    const { path, target, start, acts } = (asked ?? {}) as Record<string, unknown>;
    if (typeof path !== 'string' || !validPath(path) || typeof target !== 'string' || !validKey(target) || !Array.isArray(acts) || acts.length > 400) return null;
    const from = start as { section?: unknown; picks?: unknown } | null | undefined;
    if (from != null && (typeof from.section !== 'string' || !SECTION.test(from.section) || !picksOf(from.picks))) return null;
    const steps: Route['acts'] = [];
    for (const act of acts as { choose?: unknown; picks?: unknown }[]) {
      const picks = picksOf(act?.picks);
      if (!picks || (act.choose !== undefined && (typeof act.choose !== 'string' || !validKey(act.choose)))) return null;
      steps.push({ ...(act.choose !== undefined ? { choose: act.choose as string } : {}), picks });
    }
    return { path, target, start: from == null ? null : { section: from.section as string, picks: picksOf(from.picks)! }, acts: steps };
  }
  const asks = new Map<string, Ask[]>();
  const asksFor = (projectId: string, userId: number | null, seen: number | null): Ask[] => {
    if (userId === null || seen === null) return [];
    return (asks.get(`${projectId}/${userId}`) ?? []).filter((ask) => ask.seq > seen && Date.now() - ask.at <= JUMP_LASTS_MS);
  };
  const jumpFor = (projectId: string, userId: number | null, seen: number): { path: string; key: string; seq: number } | null => {
    const found = userId === null ? undefined : jumps.get(`${projectId}/${userId}`);
    if (!found || found.seq <= seen || Date.now() - found.at > JUMP_LASTS_MS) return null;
    return { path: found.path, key: found.key, seq: found.seq };
  };
  rooms.recorded = (projectId) => wake(projectId);
  const rateLimit = options.rawRateLimit ?? 600;
  const rawHits = new Map<number, { windowStart: number; count: number }>();
  const everything = rateLimiter(options.rateLimit ?? 1200);
  // Signing in is rarer than anything else a person does, and the part most worth slowing down.
  const signIns = rateLimiter(options.rateLimit === 0 ? 0 : Math.min(options.rateLimit ?? SIGN_IN_LIMIT, SIGN_IN_LIMIT));
  const alerts = alerter(options.alertWebhook);
  const clientOf = (request: Request): string => request.headers.get(CLIENT_HEADER) || 'unknown';
  const tooMany = (): HttpError => new HttpError(429, 'Too many requests. Wait a minute and try again.');
  const secure = options.secureCookies ? '; Secure' : '';

  // ---- helpers -----------------------------------------------------------

  function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers } });
  }

  /** The request's JSON object. Reading stops at the size limit, however much is sent. */
  /** The request's body as text, refused past the size limit. */
  async function readText(request: Request, most = MAX_BODY_BYTES): Promise<string> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = request.body?.getReader();
    for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
      size += part.value.byteLength;
      if (size > most) {
        void reader!.cancel().catch(() => {});
        throw new HttpError(413, 'Request body too large');
      }
      chunks.push(part.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async function readBody(request: Request, most = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
    const text = await readText(request, most);
    try {
      const body = JSON.parse(text || '{}');
      if (body && typeof body === 'object' && !Array.isArray(body)) return body;
    } catch { /* fall through */ }
    throw new HttpError(400, 'Expected a JSON object');
  }

  /** The sign-in a request comes with, if it is still good: who, which session, and when it runs out. */
  function sessionOf(request: Request): { user: User; session: string; expiresAt: number; suspended: boolean } | null {
    const token = cookieValue(request, 'bd_session');
    if (!token) return null;
    const session = sha256(token);
    const row = db.prepare(`
      SELECT u.id, u.login, u.seen_at, u.suspended_at, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`).get(session, Date.now()) as (User & { expires_at: number; seen_at: number | null; suspended_at: number | null }) | undefined;
    // Note the day, once a day: enough to tell a used account from an abandoned one, and one write a day at most.
    const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
    if (row && row.seen_at !== today) db.prepare('UPDATE users SET seen_at = ? WHERE id = ?').run(today, row.id);
    return row ? { user: { id: row.id, login: row.login }, session, expiresAt: row.expires_at, suspended: row.suspended_at !== null } : null;
  }

  function sessionUser(request: Request): User | null {
    return sessionOf(request)?.user ?? null;
  }

  /** Remove a project and everything kept for it. Call inside a transaction. */
  function wipeProject(id: string): void {
    for (const table of ['members', 'tokens', 'doc_updates', 'versions', 'file_versions', 'settings_versions', 'reports', 'report_runs', 'snapshots', 'cli_links', 'cli_connects', 'comments_seen']) {
      db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(id);
    }
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }

  /**
   * Who is signed in. A suspended account is refused everywhere except the
   * few places that pass `evenSuspended`: seeing and ending its subscription,
   * and deleting itself. Suspension stops use; it does not trap anyone.
   */
  function requireUser(request: Request, evenSuspended = false): User {
    const signedIn = sessionOf(request);
    if (!signedIn) throw new HttpError(401, 'Sign in first');
    if (signedIn.suspended && !evenSuspended) throw new HttpError(403, SUSPENDED);
    return signedIn.user;
  }

  /** Refuse a new token where the project, or this person in it, already has as many as allowed. */
  function tokenRoom(projectId: string, userId: number | null): void {
    if (count('SELECT COUNT(*) AS n FROM tokens WHERE project_id = ?', projectId) >= MAX_TOKENS) throw new HttpError(403, `A project can have ${MAX_TOKENS} tokens. Ask the owner to revoke some in the Access panel.`);
    if (userId !== null && count('SELECT COUNT(*) AS n FROM tokens WHERE project_id = ? AND user_id = ?', projectId, userId) >= MAX_OWN_TOKENS) throw new HttpError(403, `You have ${MAX_OWN_TOKENS} tokens for this project already. Revoke one in the Access panel to make another.`);
  }

  /** Refuse a new project where this person already owns as many as their plan allows. */
  function projectRoom(userId: number): void {
    const mine = limitsFor(userId);
    if (count('SELECT COUNT(*) AS n FROM projects WHERE owner_id = ?', userId) >= mine.projects) {
      throw new HttpError(403, `${mine.plan === 'free' ? 'A free account' : 'An account'} can own ${mine.projects} projects. Delete one to make another${mine.plan === 'free' && sells ? ', or see Plan in the account menu: the paid plan allows more' : ''}.`);
    }
  }

  /** Whether the account that owns a project is suspended. Its projects are then closed to everyone, and nothing in them is deleted. */
  const ownerSuspended = (ownerId: number): boolean => count('SELECT COUNT(*) AS n FROM users WHERE id = ? AND suspended_at IS NOT NULL', ownerId) > 0;

  /** Browsers send Origin on cross-site requests; refuse any that is not ours. */
  function sameOrigin(request: Request): boolean {
    const origin = request.headers.get('origin');
    if (!origin) return true;
    try {
      return new URL(origin).host === (request.headers.get('host') ?? new URL(request.url).host);
    } catch {
      return false;
    }
  }

  /** The project, if it exists and the user is a member. Otherwise 404, so IDs do not leak. */
  function memberProject(user: User, projectId: string): Project {
    const project = db.prepare(`
      SELECT p.id, p.name, p.owner_id, p.version, m.role FROM projects p
      JOIN members m ON m.project_id = p.id AND m.user_id = ?
      WHERE p.id = ?`).get(user.id, projectId) as Project | undefined;
    if (!project) throw new HttpError(404, 'No such project');
    if (ownerSuspended(project.owner_id)) throw new HttpError(403, OWNER_SUSPENDED);
    return project;
  }

  function tokenProject(request: Request, projectId: string): Project & { tokenId: number; tokenUser: number | null } {
    const match = /^Bearer (bd_[A-Za-z0-9_]+)$/.exec(request.headers.get('authorization') ?? '');
    if (!match) throw new HttpError(401, 'Send a project token as "Authorization: Bearer ..."');
    // A person's token works only while they are in the project and their account is in use.
    // A token of the project itself (no person) depends on neither.
    const token = db.prepare(`
      SELECT t.id, t.user_id, t.user_id IS NOT NULL AND m.user_id IS NULL AS gone, u.suspended_at IS NOT NULL AS suspended FROM tokens t
      LEFT JOIN members m ON m.project_id = t.project_id AND m.user_id = t.user_id
      LEFT JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.project_id = ?`).get(sha256(match[1]), projectId) as { id: number; user_id: number | null; gone: number; suspended: number } | undefined;
    if (!token || token.gone) throw new HttpError(401, 'Unknown token');
    if (token.suspended) throw new HttpError(403, SUSPENDED);
    const found = db.prepare('SELECT id, name, owner_id, version FROM projects WHERE id = ?').get(projectId) as Project;
    // A game keeps the last version it had; it gets nothing newer while the owner is suspended.
    if (ownerSuspended(found.owner_id)) throw new HttpError(403, OWNER_SUSPENDED);
    const now = Date.now();
    const hits = rawHits.get(token.id);
    if (!hits || now - hits.windowStart > 60_000) rawHits.set(token.id, { windowStart: now, count: 1 });
    else if (++hits.count > rateLimit) throw new HttpError(429, 'Rate limit reached, retry in a minute');
    db.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').run(now, token.id);
    return { ...found, tokenId: token.id, tokenUser: token.user_id };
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

  /** A new session for the user, as the cookie to send. Sessions that ran out are cleared on the way. */
  function sessionCookie(user: User): string {
    const token = randomId(32);
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(sha256(token), user.id, Date.now() + SESSION_DAYS * 86_400_000);
    return `bd_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86_400}${secure}`;
  }

  const count = (sql: string, ...params: unknown[]): number => (db.prepare(sql).get(...params) as { n: number }).n;

  // ---- user names ------------------------------------------------------------
  // A name is taken if it is someone's now, or was: a name a person leaves stays theirs.

  /** Who a name belongs to: the account using it, or the one that used to. */
  function ownerOfName(login: string): number | undefined {
    const row = (db.prepare('SELECT id FROM users WHERE login = ?').get(login)
      ?? db.prepare('SELECT user_id AS id FROM old_logins WHERE login = ?').get(login)) as { id: number } | undefined;
    return row?.id;
  }
  /** The account a name finds, whether it is their name now or one they had before. */
  function userNamed(login: string): User | undefined {
    const id = ownerOfName(login);
    return id === undefined ? undefined : db.prepare('SELECT id, login FROM users WHERE id = ?').get(id) as User | undefined;
  }
  const nameFree = (login: string): boolean => !RESERVED_NAMES.has(login) && ownerOfName(login) === undefined;
  /** The first of name, name-2, name-3... that nobody has. */
  function freeName(base: string): string {
    for (let n = 1; ; n++) {
      const login = n === 1 ? base : `${base.slice(0, MAX_NAME - String(n).length - 1)}-${n}`;
      if (nameFree(login)) return login;
    }
  }

  // ---- sign-in with GitHub or Google ---------------------------------------

  /** The account for someone a provider vouched for, made on first sign-in with a login nobody else has. */
  function accountFor(provider: ProviderName, providerId: string, wanted: string): User {
    const found = db.prepare('SELECT id, login FROM users WHERE provider = ? AND provider_id = ?').get(provider, providerId) as User | undefined;
    if (found) return found;
    // The provider's name for them if nobody has it, else that name with a number. They can change it afterwards.
    let base = wanted.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_NAME).replace(/-+$/, '');
    if (base.length < 2) base = 'user';
    const login = freeName(base);
    db.prepare('INSERT INTO users (provider, provider_id, login, created_at) VALUES (?, ?, ?, ?)').run(provider, providerId, login, Date.now());
    return db.prepare('SELECT id, login FROM users WHERE login = ?').get(login) as User;
  }

  async function auth(request: Request, url: URL): Promise<Response> {
    const [, , name, step] = url.pathname.split('/');
    const client = name === 'github' || name === 'google' ? options.oauth?.[name] : undefined;
    if (!client || request.method !== 'GET') throw new HttpError(404, 'Not found');
    const provider = name as ProviderName;
    const at = { ...PROVIDERS[provider], ...Object.fromEntries(Object.entries(client).filter(([, value]) => value)) } as typeof PROVIDERS[ProviderName] & OAuthClient;
    const redirectUri = `${options.publicUrl ?? url.origin}/auth/${provider}/callback`;
    const stateCookie = (value: string, age: number): string => `bd_oauth=${value}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=${age}${secure}`;

    if (step === undefined) {
      // Send them to the provider, remembering a one-time value so only the browser that left can come back.
      const state = randomId(16);
      const to = new URL(at.authorizeUrl);
      to.search = new URLSearchParams({ client_id: client.clientId, redirect_uri: redirectUri, response_type: 'code', scope: at.scope, state }).toString();
      return new Response(null, { status: 302, headers: { location: to.toString(), 'set-cookie': stateCookie(state, 600), 'cache-control': 'no-store' } });
    }
    if (step !== 'callback') throw new HttpError(404, 'Not found');

    const back = (ok: boolean, cookie?: string): Response => {
      const headers = new Headers({ location: ok ? '/app' : '/app?signin=failed', 'cache-control': 'no-store' });
      headers.append('set-cookie', stateCookie('', 0));
      if (cookie) headers.append('set-cookie', cookie);
      return new Response(null, { status: 302, headers });
    };
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if (!state || !code || state !== cookieValue(request, 'bd_oauth')) return back(false);
    try {
      const exchanged = await fetch(at.tokenUrl, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, code, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
      });
      const accessToken = ((await exchanged.json()) as { access_token?: unknown }).access_token;
      if (typeof accessToken !== 'string') return back(false);
      const asked = await fetch(at.userUrl, { headers: { accept: 'application/json', authorization: `Bearer ${accessToken}`, 'user-agent': 'BeeDuck' } });
      if (!asked.ok) return back(false);
      const profile = (await asked.json()) as Record<string, unknown>;
      let user: User;
      if (provider === 'github') {
        if (typeof profile.id !== 'number' || typeof profile.login !== 'string') return back(false);
        user = accountFor('github', String(profile.id), profile.login);
      } else {
        // Only an address Google has confirmed belongs to them.
        if (typeof profile.sub !== 'string' || typeof profile.email !== 'string' || profile.email_verified !== true) return back(false);
        user = accountFor('google', profile.sub, profile.email.split('@')[0]);
      }
      return back(true, sessionCookie(user));
    } catch {
      return back(false);
    }
  }

  // ---- routes ------------------------------------------------------------

  async function api(request: Request, url: URL): Promise<Response> {
    const method = request.method;
    const parts = url.pathname.split('/').slice(2).map(decodeURIComponent); // after /api
    if (method !== 'GET' && !sameOrigin(request)) throw new HttpError(403, 'Cross-site request refused');
    const route = `${method} ${parts[0] ?? ''}${parts.length > 1 ? '/:id' : ''}${parts[2] ? `/${parts[2]}` : ''}${parts[3] ? '/:sub' : ''}`;

    switch (route) {
      // For uptime checks: answers only if the database does, and has every column this version reads.
      case 'GET health':
        db.prepare('SELECT role FROM members LIMIT 1').get();
        return json(200, { ok: true, ...(options.build ? { build: options.build } : {}) });

      // A deliberate failure, so tests and a first set-up can see an alert arrive. Development sign-in only.
      // The admin page: every account, for the people who run the server. To anyone else these routes do not exist.
      case 'GET accounts': {
        if (!isAdmin(requireUser(request).id)) throw new HttpError(404, 'Not found');
        const accounts = db.prepare(`
          SELECT u.id, u.login, u.provider, u.plan, u.admin, u.created_at, u.seen_at,
            u.suspended_at IS NOT NULL AS suspended, u.stripe_subscription IS NOT NULL AS subscribed, u.billing_status, u.paid_until, u.cancels,
            (SELECT COUNT(*) FROM projects p WHERE p.owner_id = u.id) AS projects
          FROM users u ORDER BY u.created_at DESC LIMIT 1000`).all() as Record<string, unknown>[];
        // The text now in each account's projects: for every file, its newest version, unless that is a deletion.
        const held = new Map((db.prepare(`
          SELECT p.owner_id AS owner, COUNT(*) AS files, COALESCE(SUM(LENGTH(CAST(f.content AS BLOB))), 0) AS bytes
          FROM file_versions f JOIN projects p ON p.id = f.project_id
          WHERE f.content IS NOT NULL
            AND f.version = (SELECT MAX(g.version) FROM file_versions g WHERE g.project_id = f.project_id AND g.path = f.path)
          GROUP BY p.owner_id`).all() as { owner: number; files: number; bytes: number }[]).map((row) => [row.owner, row]));
        // An account not seen since this was first recorded has at least its last sign-in, while that session lasts.
        const signedIn = new Map((db.prepare('SELECT user_id, MAX(expires_at) AS latest FROM sessions GROUP BY user_id').all() as { user_id: number; latest: number }[])
          .map((row) => [row.user_id, Math.floor((row.latest - SESSION_DAYS * DAY_MS) / DAY_MS) * DAY_MS]));
        return json(200, {
          accounts: accounts.map(({ id, seen_at, subscribed, suspended, cancels, ...account }) => ({
            ...account, suspended: Boolean(suspended), subscribed: Boolean(subscribed), cancels: Boolean(cancels), seen_at: seen_at ?? signedIn.get(id as number) ?? null,
            files: held.get(id as number)?.files ?? 0, bytes: held.get(id as number)?.bytes ?? 0,
          })),
          total: count('SELECT COUNT(*) AS n FROM users'), plans: Boolean(options.plans), sells,
        });
      }

      case 'PATCH accounts/:id': {
        const me = requireUser(request);
        if (!isAdmin(me.id)) throw new HttpError(404, 'Not found');
        const other = db.prepare('SELECT id FROM users WHERE login = ?').get(parts[1]) as { id: number } | undefined;
        if (!other) throw new HttpError(404, 'No such account');
        const { plan, admin, suspended } = await readBody(request);
        if (plan !== undefined) {
          if (plan !== 'paid' && plan !== 'free') throw new HttpError(400, 'A plan is "paid" or "free"');
          // A subscriber's plan follows the subscription; changing it here would be undone by the next word from the payment service.
          if (count('SELECT COUNT(*) AS n FROM users WHERE id = ? AND stripe_subscription IS NOT NULL', other.id)) throw new HttpError(409, 'This account pays for its plan. It ends when the subscription does.');
          db.prepare('UPDATE users SET plan = ? WHERE id = ?').run(plan, other.id);
        }
        if (admin !== undefined) {
          if (typeof admin !== 'boolean') throw new HttpError(400, 'admin is true or false');
          // Nobody removes their own rights, so a server is never left with no admin by a slip.
          if (!admin && other.id === me.id) throw new HttpError(400, 'You cannot remove your own admin rights. Another admin can.');
          db.prepare('UPDATE users SET admin = ? WHERE id = ?').run(admin ? 1 : 0, other.id);
        }
        // Suspending stops an account being used and closes the projects it owns to everyone, games included.
        // Nothing is deleted, and restoring puts everything back as it was.
        if (suspended !== undefined) {
          if (typeof suspended !== 'boolean') throw new HttpError(400, 'suspended is true or false');
          if (suspended && isAdmin(other.id)) throw new HttpError(400, other.id === me.id ? 'You cannot suspend yourself.' : 'An admin cannot be suspended. Remove their admin rights first.');
          db.prepare('UPDATE users SET suspended_at = CASE WHEN ? THEN COALESCE(suspended_at, ?) ELSE NULL END WHERE id = ?').run(suspended ? 1 : 0, Date.now(), other.id);
          if (suspended) {
            const login = (db.prepare('SELECT login FROM users WHERE id = ?').get(other.id) as { login: string }).login;
            // Record what was being typed, then put everyone out of the projects it owns and it out of everyone else's.
            for (const project of db.prepare('SELECT id FROM projects WHERE owner_id = ?').all(other.id) as { id: string }[]) {
              rooms.get(project.id)?.flush();
              rooms.drop(project.id, 'owner suspended');
              wake(project.id);
            }
            for (const project of db.prepare('SELECT project_id AS id FROM members WHERE user_id = ?').all(other.id) as { id: string }[]) rooms.get(project.id)?.kick(login, 'account suspended');
          }
        }
        return json(200, {});
      }

      // Development sign-in only: mark the signed-in account paid or free, so tests and a first set-up can try both.
      case 'POST dev-plan': {
        if (!options.devLogin) throw new HttpError(404, 'Not found');
        const { plan } = await readBody(request);
        db.prepare('UPDATE users SET plan = ? WHERE id = ?').run(plan === 'paid' ? 'paid' : 'free', requireUser(request).id);
        return json(200, {});
      }

      case 'POST dev-error':
        if (!options.devLogin) throw new HttpError(404, 'Not found');
        throw new Error('A test failure, asked for on purpose');

      case 'GET me':
        return json(200, { user: sessionUser(request), suspended: sessionOf(request)?.suspended || undefined, sells, admin: sessionUser(request) ? isAdmin(sessionUser(request)!.id) : undefined, limits: sessionUser(request) ? limitsFor(sessionUser(request)!.id) : undefined, devLogin: Boolean(options.devLogin), providers: (['github', 'google'] as const).filter((name) => options.oauth?.[name]) });

      // ---- paying ----------------------------------------------------------
      case 'GET billing': {
        const user = requireUser(request, true);
        if (!billing) return json(200, { available: false, plan: limitsFor(user.id).plan });
        if (url.searchParams.get('recheck')) await billing.recheck(user.id).catch(() => {});
        // The plan shown is the one in force: an admin has the paid limits without a subscription.
        return json(200, { ...await billing.status(user.id, isAdmin(user.id)), plan: limitsFor(user.id).plan, limits: limitsFor(user.id) });
      }

      case 'POST billing-checkout': case 'POST billing-portal': {
        // A suspended account may still reach the page where its subscription is cancelled. It may not start one.
        const user = requireUser(request, route === 'POST billing-portal');
        if (!billing) throw new HttpError(404, 'Not found');
        const origin = options.publicUrl ?? url.origin;
        const { period } = await readBody(request);
        return json(200, { url: route === 'POST billing-portal' ? await billing.portal(user.id, origin) : await billing.checkout(user.id, isAdmin(user.id), period, origin) });
      }

      // From the payment service, not from a browser: believed by its signature alone.
      case 'POST stripe-webhook': {
        if (!billing) throw new HttpError(404, 'Not found');
        await billing.webhook(await readText(request), request.headers.get('stripe-signature'));
        return json(200, { received: true });
      }

      // ---- signing in a command-line tool ---------------------------------
      // The tool asks for a read token and shows a code. A member of the project, signed in in a browser, sees the
      // same code and says yes; the token is then theirs. The tool, which alone holds the secret, then collects the token. The token is
      // made at that moment and is never stored in a form that can be read back.
      case 'POST link-start': {
        const { project: wanted } = await readBody(request);
        db.prepare('DELETE FROM cli_links WHERE created_at < ?').run(Date.now() - LINK_MS);
        const found = typeof wanted === 'string' ? db.prepare('SELECT id FROM projects WHERE id = ?').get(wanted) as { id: string } | undefined : undefined;
        if (!found) throw new HttpError(404, 'No such project');
        if (count('SELECT COUNT(*) AS n FROM cli_links WHERE project_id = ?', found.id) >= MAX_LINKS) throw new HttpError(429, 'Too many sign-ins are waiting on this project. Try again in a few minutes.');
        const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const code = [...randomBytes(8)].map((byte) => letters[byte % 32]).join('');
        const secret = randomId(24);
        db.prepare('INSERT INTO cli_links (code, secret_hash, project_id, created_at) VALUES (?, ?, ?, ?)').run(code, sha256(secret), found.id, Date.now());
        return json(201, { code, secret, expiresIn: LINK_MS / 1000 });
      }

      case 'GET link': case 'POST link-approve': case 'POST link-deny': {
        const user = requireUser(request);
        const answer = method === 'GET' ? {} : await readBody(request);
        const code = String(method === 'GET' ? url.searchParams.get('code') : answer.code).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
        const link = db.prepare(`
          SELECT l.code, l.state, p.id, p.name, p.owner_id FROM cli_links l JOIN projects p ON p.id = l.project_id
          JOIN members m ON m.project_id = p.id AND m.user_id = ?
          WHERE l.code = ? AND l.created_at >= ?`).get(user.id, code, Date.now() - LINK_MS) as { code: string; state: string; id: string; name: string; owner_id: number } | undefined;
        if (!link) {
          // Not a request to read a project: it may be one to make a project from a folder, which anyone signed in can answer.
          const create = db.prepare('SELECT code, state, name, files, bytes FROM cli_creates WHERE code = ? AND created_at >= ?')
            .get(code, Date.now() - LINK_MS) as { code: string; state: string; name: string; files: number; bytes: number } | undefined;
          if (!create) {
            // Or one from a game engine's editor, to be connected to a project this person chooses here.
            const connect = db.prepare('SELECT code, state, project_id FROM cli_connects WHERE code = ? AND created_at >= ?')
              .get(code, Date.now() - LINK_MS) as { code: string; state: string; project_id: string | null } | undefined;
            if (connect) {
              const projects = db.prepare('SELECT p.id, p.name FROM projects p JOIN members m ON m.project_id = p.id AND m.user_id = ? ORDER BY p.name COLLATE NOCASE, p.id').all(user.id) as { id: string; name: string }[];
              if (method === 'GET') {
                return json(200, { connect: true, state: connect.state, projects, ...(connect.state === 'approved' ? { project: projects.find((project) => project.id === connect.project_id) ?? null } : {}) });
              }
              if (connect.state !== 'pending') throw new HttpError(409, 'This request was already answered');
              if (route === 'POST link-deny') {
                db.prepare("UPDATE cli_connects SET state = 'denied', user_id = ? WHERE code = ?").run(user.id, connect.code);
                return json(200, {});
              }
              let chosen = projects.find((project) => project.id === answer.project)?.id;
              if (!chosen && answer.project === undefined && answer.name !== undefined) {
                // A new project, made here and now as this person's, for someone who has none to choose yet.
                const name = answer.name;
                if (typeof name !== 'string' || name.trim().length === 0 || name.length > 80) throw new HttpError(400, 'Name must be 1-80 characters');
                projectRoom(user.id);
                chosen = randomId(6);
                transaction(db, () => {
                  db.prepare('INSERT INTO projects (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)').run(chosen!, name.trim(), user.id, Date.now());
                  db.prepare('INSERT INTO members (project_id, user_id) VALUES (?, ?)').run(chosen!, user.id);
                });
              }
              if (!chosen) throw new HttpError(400, 'Choose one of your projects');
              tokenRoom(chosen, user.id);
              db.prepare("UPDATE cli_connects SET state = 'approved', project_id = ?, user_id = ? WHERE code = ?").run(chosen, user.id, connect.code);
              return json(200, {});
            }
          }
          // The same answer for a wrong code, an old one, and a project this person is not in.
          if (!create) throw new HttpError(404, 'This code is not waiting for an answer. It may have run out; start again from the command line.');
          if (method === 'POST') {
            if (create.state !== 'pending') throw new HttpError(409, 'This request was already answered');
            if (route === 'POST link-approve') projectRoom(user.id);
            db.prepare('UPDATE cli_creates SET state = ?, user_id = ? WHERE code = ?').run(route === 'POST link-approve' ? 'approved' : 'denied', user.id, create.code);
            return json(200, {});
          }
          return json(200, { create: { name: create.name, files: create.files, bytes: create.bytes }, state: create.state });
        }
        const isOwner = link.owner_id === user.id;
        if (method === 'POST') {
          if (link.state !== 'pending') throw new HttpError(409, 'This request was already answered');
          if (route === 'POST link-approve') tokenRoom(link.id, user.id);
          db.prepare('UPDATE cli_links SET state = ?, user_id = ? WHERE code = ?').run(route === 'POST link-approve' ? 'approved' : 'denied', user.id, link.code);
          return json(200, {});
        }
        return json(200, { project: { id: link.id, name: link.name }, isOwner, state: link.state });
      }

      case 'POST link-claim': {
        const { code, secret } = await readBody(request);
        const link = typeof code === 'string' && typeof secret === 'string'
          ? db.prepare('SELECT code, state, project_id, created_at, user_id FROM cli_links WHERE code = ? AND secret_hash = ?').get(code, sha256(secret)) as { code: string; state: string; project_id: string; created_at: number; user_id: number | null } | undefined
          : undefined;
        if (!link || link.created_at < Date.now() - LINK_MS) throw new HttpError(410, 'This sign-in ran out or was never started. Run "beeduck login" again.');
        if (link.state === 'pending') return json(202, { pending: true });
        db.prepare('DELETE FROM cli_links WHERE code = ?').run(link.code);
        if (link.state !== 'approved') throw new HttpError(403, 'The request was refused in the browser.');
        const token = `bd_${link.project_id}_${randomId(24)}`;
        db.prepare('INSERT INTO tokens (project_id, token_hash, label, created_at, user_id) VALUES (?, ?, ?, ?, ?)')
          .run(link.project_id, sha256(token), `Command line, ${new Date().toISOString().slice(0, 10)}`, Date.now(), link.user_id);
        return json(200, { token });
      }

      // ---- connecting a game engine's editor --------------------------------
      // The editor asks to be connected and shows a code. Someone signed in sees the same code, chooses one of
      // their projects and says yes. The editor, which alone holds the secret, then collects the project and a
      // read token of that person's, made at that moment.
      case 'POST connect-start': {
        db.prepare('DELETE FROM cli_connects WHERE created_at < ?').run(Date.now() - LINK_MS);
        if (count('SELECT COUNT(*) AS n FROM cli_connects') >= MAX_CREATES) throw new HttpError(429, 'Too many connections are waiting for an answer. Try again in a few minutes.');
        const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const code = [...randomBytes(8)].map((byte) => letters[byte % 32]).join('');
        const secret = randomId(24);
        db.prepare('INSERT INTO cli_connects (code, secret_hash, created_at) VALUES (?, ?, ?)').run(code, sha256(secret), Date.now());
        return json(201, { code, secret, expiresIn: LINK_MS / 1000 });
      }

      case 'POST connect-claim': {
        const { code, secret } = await readBody(request);
        const connect = typeof code === 'string' && typeof secret === 'string'
          ? db.prepare('SELECT code, state, project_id, user_id, created_at FROM cli_connects WHERE code = ? AND secret_hash = ?').get(code, sha256(secret)) as { code: string; state: string; project_id: string | null; user_id: number | null; created_at: number } | undefined
          : undefined;
        if (!connect || connect.created_at < Date.now() - LINK_MS) throw new HttpError(410, 'This request ran out or was never started. Choose Connect again.');
        if (connect.state === 'pending') return json(202, { pending: true });
        db.prepare('DELETE FROM cli_connects WHERE code = ?').run(connect.code);
        // Still a member, of a project that is still there: the answer may be minutes old.
        const project = connect.state === 'approved' && connect.user_id !== null
          ? db.prepare('SELECT p.id, p.name FROM projects p JOIN members m ON m.project_id = p.id AND m.user_id = ? WHERE p.id = ?').get(connect.user_id, connect.project_id) as { id: string; name: string } | undefined
          : undefined;
        if (!project) throw new HttpError(403, 'The request was refused in the browser.');
        const token = `bd_${project.id}_${randomId(24)}`;
        db.prepare('INSERT INTO tokens (project_id, token_hash, label, created_at, user_id) VALUES (?, ?, ?, ?, ?)')
          .run(project.id, sha256(token), `Game editor, ${new Date().toISOString().slice(0, 10)}`, Date.now(), connect.user_id);
        return json(200, { token, project });
      }

      // ---- making a project from a folder ---------------------------------
      // The tool says what it would send and shows a code. Someone signed in sees the same code and says yes; the
      // tool then sends the files, and the project is made as that person's, with a read token of theirs for the tool.
      // Nothing is taken from the tool until someone has said yes.
      case 'POST create-start': {
        const { name, files, bytes } = await readBody(request);
        if (typeof name !== 'string' || name.trim().length === 0 || name.length > 80) throw new HttpError(400, 'Name must be 1-80 characters');
        if (!Number.isInteger(files) || !Number.isInteger(bytes) || (files as number) < 0 || (bytes as number) < 0) throw new HttpError(400, 'Say how many files and bytes will be sent');
        db.prepare('DELETE FROM cli_creates WHERE created_at < ?').run(Date.now() - LINK_MS);
        if (count('SELECT COUNT(*) AS n FROM cli_creates') >= MAX_CREATES) throw new HttpError(429, 'Too many new projects are waiting for an answer. Try again in a few minutes.');
        const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const code = [...randomBytes(8)].map((byte) => letters[byte % 32]).join('');
        const secret = randomId(24);
        db.prepare('INSERT INTO cli_creates (code, secret_hash, name, files, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(code, sha256(secret), name.trim(), files as number, bytes as number, Date.now());
        return json(201, { code, secret, expiresIn: LINK_MS / 1000 });
      }

      case 'POST create-claim': case 'POST create-finish': {
        // The finishing request carries the files, so who is asking is settled from the address and a header before any of them are read.
        const finishing = route === 'POST create-finish';
        const asked = finishing ? { code: url.searchParams.get('code'), secret: /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1] } : await readBody(request);
        const create = typeof asked.code === 'string' && typeof asked.secret === 'string'
          ? db.prepare('SELECT code, state, name, files, bytes, user_id, created_at FROM cli_creates WHERE code = ? AND secret_hash = ?').get(asked.code, sha256(asked.secret)) as { code: string; state: string; name: string; files: number; bytes: number; user_id: number | null; created_at: number } | undefined
          : undefined;
        if (!create || create.created_at < Date.now() - LINK_MS) throw new HttpError(410, 'This request ran out or was never started. Run "beeduck init --create" again.');
        if (create.state === 'pending') return json(202, { pending: true });
        if (create.state !== 'approved' || create.user_id === null) {
          db.prepare('DELETE FROM cli_creates WHERE code = ?').run(create.code);
          throw new HttpError(403, 'The request was refused in the browser.');
        }
        if (!finishing) return json(200, { approved: true });

        const owner = db.prepare('SELECT id, login FROM users WHERE id = ? AND suspended_at IS NULL').get(create.user_id) as { id: number; login: string } | undefined;
        if (!owner) throw new HttpError(403, 'The account that approved this cannot make projects.');
        const sent = (await readBody(request, MAX_SEED_BODY_BYTES)).files;
        if (!sent || typeof sent !== 'object' || Array.isArray(sent)) throw new HttpError(400, 'Expected the files as an object of path and text');
        const files = new Map<string, string>();
        let size = 0;
        for (const [path, content] of Object.entries(sent)) {
          if (!validPath(path)) throw new HttpError(400, `Not a file path the editor can hold: ${JSON.stringify(path).slice(0, 220)}`);
          if (typeof content !== 'string') throw new HttpError(400, `${path} was not sent as text`);
          files.set(path, content);
          size += Buffer.byteLength(content);
        }
        // What was approved in the browser is what gets made: the same number of files and the same amount of text.
        if (files.size !== create.files || size !== create.bytes) throw new HttpError(409, 'The files sent are not the ones that were approved. Nothing was made. Run "beeduck init --create" again.');
        const mine = limitsFor(owner.id);
        const most = Math.min(mine.bytes, MAX_PROJECT_BYTES);
        const more = mine.plan === 'free' && sells ? ' The paid plan allows more: see Plan in the account menu.' : '';
        if (files.size > mine.files) throw new HttpError(413, `The folder has ${files.size} files, and a project of this account can hold ${mine.files}.${more}`);
        if (size > most) throw new HttpError(413, `The folder has ${megabytes(size)} of text, and a project of this account can hold ${megabytes(most)}.${more}`);
        projectRoom(owner.id);

        const id = randomId(6);
        transaction(db, () => {
          db.prepare('INSERT INTO projects (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)').run(id, create.name, owner.id, Date.now());
          db.prepare('INSERT INTO members (project_id, user_id) VALUES (?, ?)').run(id, owner.id);
        });
        const version = files.size ? rooms.open(id).seed(files, owner.login) : 0;
        if (files.size && version === 0) {
          // The version was not recorded: keys written into dialogue lines took the text past what the project can hold.
          rooms.drop(id);
          transaction(db, () => wipeProject(id));
          throw new HttpError(413, `The folder is too close to the ${megabytes(most)} a project of this account can hold. Nothing was made.`);
        }
        const token = `bd_${id}_${randomId(24)}`;
        db.prepare('INSERT INTO tokens (project_id, token_hash, label, created_at, user_id) VALUES (?, ?, ?, ?, ?)')
          .run(id, sha256(token), `Command line, ${new Date().toISOString().slice(0, 10)}`, Date.now(), owner.id);
        db.prepare('DELETE FROM cli_creates WHERE code = ?').run(create.code);
        return json(201, { project: { id, name: create.name, version }, token });
      }

      case 'POST dev-login': {
        if (!options.devLogin) throw new HttpError(404, 'Not found');
        const { login } = await readBody(request);
        if (typeof login !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}$/.test(login)) {
          throw new HttpError(400, 'Login must be 1-39 lowercase letters, digits or dashes');
        }
        // As with a real provider, the account is found by who signs in, not by what it is called now.
        const known = (): User | undefined => db.prepare("SELECT id, login FROM users WHERE provider = 'dev' AND provider_id = ?").get(login) as User | undefined;
        if (!known()) {
          if (ownerOfName(login) !== undefined) throw new HttpError(409, 'That name belongs to another account');
          db.prepare('INSERT INTO users (provider, provider_id, login, created_at) VALUES (?, ?, ?, ?)').run('dev', login, login, Date.now());
        }
        const user = known()!;
        return json(200, { user }, { 'set-cookie': sessionCookie(user) });
      }

      // Change the account's user name. The name left behind stays this account's.
      case 'PUT me': {
        const user = requireUser(request);
        const { login } = await readBody(request);
        if (typeof login !== 'string' || !VALID_NAME.test(login)) throw new HttpError(400, `A user name is 2 to ${MAX_NAME} lowercase letters, digits and dashes, and starts and ends with a letter or digit.`);
        if (login === user.login) return json(200, { user });
        const owner = ownerOfName(login);
        if (RESERVED_NAMES.has(login) || (owner !== undefined && owner !== user.id)) {
          throw new HttpError(409, `${RESERVED_NAMES.has(login) ? 'That name is not available' : 'Someone else has that name'}. "${freeName(login)}" is free.`);
        }
        // Going back to a name of their own is always allowed; new names are limited, so one account cannot collect them.
        if (owner === undefined && count('SELECT COUNT(*) AS n FROM old_logins WHERE user_id = ? AND changed_at > ?', user.id, Date.now() - NAME_CHANGES_MS) >= NAME_CHANGES) {
          throw new HttpError(429, `A user name can be changed ${NAME_CHANGES} times in 30 days. Yours has been; you can still go back to a name you had.`);
        }
        transaction(db, () => {
          db.prepare('DELETE FROM old_logins WHERE login = ?').run(login);
          db.prepare('INSERT OR REPLACE INTO old_logins (login, user_id, changed_at) VALUES (?, ?, ?)').run(user.login, user.id, Date.now());
          db.prepare('UPDATE users SET login = ? WHERE id = ?').run(login, user.id);
        });
        // Open projects know them by the old name: they connect again under the new one.
        for (const project of db.prepare('SELECT project_id AS id FROM members WHERE user_id = ?').all(user.id) as { id: string }[]) {
          rooms.get(project.id)?.game(user.login, null);
          rooms.get(project.id)?.kick(user.login, 'name changed');
        }
        return json(200, { user: { id: user.id, login } });
      }

      // Delete the account: every project it owns, its place in other people's projects, its sessions, and the account itself.
      case 'DELETE me': {
        const user = requireUser(request, true);
        // The subscription ends with the account. If the payment service cannot be told, the account stays, so nobody pays for nothing.
        await billing?.cancel(user.id);
        const owned = db.prepare('SELECT id FROM projects WHERE owner_id = ?').all(user.id) as { id: string }[];
        const joined = db.prepare('SELECT project_id AS id FROM members WHERE user_id = ?').all(user.id) as { id: string }[];
        for (const project of owned) rooms.drop(project.id);
        for (const project of joined) rooms.get(project.id)?.kick(user.login);
        transaction(db, () => {
          for (const project of owned) wipeProject(project.id);
          db.prepare('DELETE FROM members WHERE user_id = ?').run(user.id);
          db.prepare('DELETE FROM comments_seen WHERE user_id = ?').run(user.id);
          db.prepare('DELETE FROM tokens WHERE user_id = ?').run(user.id);
          db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
          db.prepare('DELETE FROM old_logins WHERE user_id = ?').run(user.id);
          db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
        });
        return json(200, { projectsDeleted: owned.length }, { 'set-cookie': `bd_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}` });
      }

      case 'POST logout': {
        const token = cookieValue(request, 'bd_session');
        if (token) {
          db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
          // Tabs still open under this sign-in stop receiving and sending at once.
          rooms.kickSession(sha256(token));
        }
        return json(200, {}, { 'set-cookie': `bd_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}` });
      }

      case 'GET projects': {
        const user = requireUser(request);
        const projects = db.prepare(`
          SELECT p.id, p.name, p.version, p.owner_id = m.user_id AS mine, o.suspended_at IS NOT NULL AS closed FROM projects p
          JOIN members m ON m.project_id = p.id AND m.user_id = ? JOIN users o ON o.id = p.owner_id ORDER BY p.created_at DESC`).all(user.id);
        return json(200, { projects });
      }

      case 'POST projects': {
        const user = requireUser(request);
        const { name } = await readBody(request);
        if (typeof name !== 'string' || name.trim().length === 0 || name.length > 80) throw new HttpError(400, 'Name must be 1-80 characters');
        projectRoom(user.id);
        const id = randomId(6);
        transaction(db, () => {
          db.prepare('INSERT INTO projects (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)').run(id, name.trim(), user.id, Date.now());
          db.prepare('INSERT INTO members (project_id, user_id) VALUES (?, ?)').run(id, user.id);
        });
        return json(201, { project: { id, name: name.trim(), version: 0 } });
      }
    }

    // Everything below is /api/projects/:id/...
    if (parts[0] !== 'projects' || !parts[1]) throw new HttpError(404, 'Not found');
    const user = requireUser(request);
    const project = memberProject(user, parts[1]);
    const isOwner = project.owner_id === user.id;
    const canEdit = isOwner || project.role !== 'viewer';
    /** Refuse when the project already has all the people who can edit that its owner's plan allows. */
    const roomForEditor = (joining: number): void => {
      const limits = ownerLimits(project.id);
      const editors = count("SELECT COUNT(*) AS n FROM members WHERE project_id = ? AND user_id != ? AND (role = 'editor' OR user_id = ?)", project.id, joining, project.owner_id);
      if (editors >= limits.editors) {
        throw new HttpError(403, `${limits.plan === 'free' ? 'A project on a free account' : 'A project'} can have ${limits.editors} people who can edit, the owner included. Add them with "Can view" instead; viewers are not counted.${limits.plan === 'free' && sells ? ' The paid plan allows more: see Plan in the account menu.' : ''}`);
      }
    };
    const roleFrom = (value: unknown): Role => {
      if (value === undefined || value === 'editor') return 'editor';
      if (value === 'viewer') return 'viewer';
      throw new HttpError(400, 'A member can be an editor or a viewer');
    };

    switch (route) {
      case 'GET projects/:id': {
        const members = db.prepare(`
          SELECT u.login, u.id = p.owner_id AS owner, m.role FROM members m
          JOIN users u ON u.id = m.user_id JOIN projects p ON p.id = m.project_id
          WHERE m.project_id = ? ORDER BY u.login`).all(project.id);
        const snapshots = db.prepare('SELECT name, version, created_at FROM snapshots WHERE project_id = ? ORDER BY created_at DESC').all(project.id);
        return json(200, { project: { id: project.id, name: project.name, version: currentVersion(project) }, isOwner, canEdit, members, snapshots, limits: ownerLimits(project.id), sells });
      }

      case 'PATCH projects/:id': {
        if (!isOwner) throw new HttpError(403, 'Only the owner can rename a project');
        const { name } = await readBody(request);
        if (typeof name !== 'string' || name.trim().length === 0 || name.length > 80) throw new HttpError(400, 'Name must be 1-80 characters');
        db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(name.trim(), project.id);
        return json(200, { name: name.trim() });
      }

      case 'DELETE projects/:id': {
        if (!isOwner) throw new HttpError(403, 'Only the owner can delete a project');
        rooms.drop(project.id);
        transaction(db, () => wipeProject(project.id));
        return json(200, {});
      }

      case 'POST projects/:id/members': {
        if (!isOwner) throw new HttpError(403, 'Only the owner can add members');
        const { login, role } = await readBody(request);
        const as = roleFrom(role);
        // A name they used to have finds them too.
        const other = userNamed(String(login));
        if (!other) throw new HttpError(404, 'No account with that user name. They need to sign in once first.');
        if (count('SELECT COUNT(*) AS n FROM members WHERE project_id = ?', project.id) >= MAX_MEMBERS) throw new HttpError(403, `A project can have ${MAX_MEMBERS} members`);
        if (as === 'editor') roomForEditor(other.id);
        db.prepare('INSERT OR IGNORE INTO members (project_id, user_id, role) VALUES (?, ?, ?)').run(project.id, other.id, as);
        return json(200, {});
      }

      case 'PATCH projects/:id/members/:sub': {
        if (!isOwner) throw new HttpError(403, 'Only the owner can change what a member may do');
        const { role } = await readBody(request);
        const other = db.prepare('SELECT id, login FROM users WHERE login = ?').get(parts[3]) as User | undefined;
        if (!other) throw new HttpError(404, 'No such member');
        if (other.id === project.owner_id) throw new HttpError(400, 'The owner can always edit');
        const as = roleFrom(role ?? null);
        if (as === 'editor') roomForEditor(other.id);
        db.prepare('UPDATE members SET role = ? WHERE project_id = ? AND user_id = ?').run(as, project.id, other.id);
        // Their open connections were let in under the old role; they reconnect under the new one.
        rooms.get(project.id)?.kick(other.login, 'role changed');
        return json(200, {});
      }

      case 'DELETE projects/:id/members/:sub': {
        // The owner can remove anyone but themselves; anyone else can only leave.
        const other = db.prepare('SELECT id, login FROM users WHERE login = ?').get(parts[3]) as User | undefined;
        if (!other || (!isOwner && other.id !== user.id)) throw new HttpError(403, 'Only the owner can remove members');
        if (other.id === project.owner_id) throw new HttpError(400, 'The owner cannot be removed');
        db.prepare('DELETE FROM members WHERE project_id = ? AND user_id = ?').run(project.id, other.id);
        db.prepare('DELETE FROM comments_seen WHERE project_id = ? AND user_id = ?').run(project.id, other.id);
        // Their read tokens for this project go with them.
        db.prepare('DELETE FROM tokens WHERE project_id = ? AND user_id = ?').run(project.id, other.id);
        rooms.get(project.id)?.kick(other.login);
        return json(200, {});
      }

      // A read token belongs to the person who made it, for their own computers. Everyone in the
      // project can have some. The owner sees and can take away all of them, and alone makes tokens
      // of the project itself, which belong to nobody: for a build machine.
      case 'GET projects/:id/tokens': {
        const tokens = db.prepare(`
          SELECT t.id, t.label, t.created_at, t.last_used_at, u.login AS holder, COALESCE(t.user_id = ?, 0) AS mine FROM tokens t
          LEFT JOIN users u ON u.id = t.user_id
          WHERE t.project_id = ? AND (? OR t.user_id = ?) ORDER BY t.id`).all(user.id, project.id, isOwner ? 1 : 0, user.id);
        return json(200, { tokens });
      }

      case 'GET projects/:id/seen':
      case 'POST projects/:id/seen': {
        // When this person last looked at the project's comments, so that what is new to them is the same
        // on every machine. Someone here for the first time has looked at everything said before now.
        const kept = db.prepare('SELECT feed, files FROM comments_seen WHERE project_id = ? AND user_id = ?').get(project.id, user.id) as { feed: number; files: string } | undefined;
        let files: Record<string, number> = {};
        try { files = kept ? JSON.parse(kept.files) : {}; } catch { /* start again */ }
        let feed = kept?.feed ?? Date.now();
        if (request.method === 'POST') {
          // Looked at the feed of every file (path null), or at one file's comments.
          const { path } = await readBody(request);
          if (path === null || path === undefined) { feed = Date.now(); files = {}; }
          else if (typeof path === 'string' && validPath(path)) {
            files[path] = Date.now();
            // Not without end: the files looked at longest ago are forgotten first.
            const most = Object.entries(files).sort((a, b) => b[1] - a[1]).slice(0, 500);
            files = Object.fromEntries(most);
          } else throw new HttpError(400, 'Looked at the comments of a file (path), or of all of them (null)');
        }
        if (request.method === 'POST' || !kept) db.prepare('INSERT INTO comments_seen (project_id, user_id, feed, files) VALUES (?, ?, ?, ?) ON CONFLICT (project_id, user_id) DO UPDATE SET feed = excluded.feed, files = excluded.files').run(project.id, user.id, feed, JSON.stringify(files));
        return json(200, { feed, files });
      }

      case 'POST projects/:id/comments': {
        // Any member, a viewer too: a reviewer says what they think without being able to change the work.
        // The server writes it beside the file, under the name of whoever sent it.
        const { path, on, text, reply } = await readBody(request);
        if (typeof path !== 'string' || !validPath(path) || isNotes(path)) throw new HttpError(400, 'A comment is on a file of the project');
        if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_TEXT) throw new HttpError(400, `A comment has words, and at most ${MAX_TEXT} characters of them`);
        const where = on as { key?: unknown; row?: unknown; quote?: unknown; before?: unknown; after?: unknown } | null | undefined;
        const short = (value: unknown, most: number): value is string => typeof value === 'string' && value.length <= most;
        const place: Place = !where ? null : short(where.key, 64) && validKey(where.key) ? { key: where.key } : short(where.row, 200) ? { row: where.row }
          : short(where.quote, 400) && where.quote !== '' ? { quote: where.quote, before: short(where.before, 40) ? where.before : '', after: short(where.after, 40) ? where.after : '' } : null;
        if (where && !place) throw new HttpError(400, 'A comment is on a line (key), a row, or quoted words');
        if (reply !== undefined && (typeof reply !== 'string' || !/^[a-z0-9]{4,16}$/.test(reply))) throw new HttpError(400, 'A reply names the thread it answers');
        const room = rooms.open(project.id);
        const before = room.textOf(notesPath(path)) ?? '';
        if (before.length > 400_000) throw new HttpError(413, 'This file has all the comments it can hold. Archive is not delete: ask an editor to clear some out.');
        const notes = readNotes(before);
        if (typeof reply === 'string' && !notes.threads.some((thread) => thread.id === reply)) throw new HttpError(404, 'That thread is not there to answer');
        const id = typeof reply === 'string' ? reply : newId((n) => randomInt(n), new Set(notes.threads.map((thread) => thread.id)));
        const said = { by: user.login, at: Date.now(), text: text.trim() };
        if (!room.comment(user.login, path, (source) => (typeof reply === 'string' ? replyTo(source, id, said) : startThread(source, id, place, said)))) throw new HttpError(404, 'No such file');
        return json(200, { thread: id });
      }

      case 'POST projects/:id/ask': {
        // Any member, for their own games: it changes the game's own memory, and nothing in the project.
        const { back, set, seen, restart, stop, walk } = await readBody(request);
        const route = routeOf(walk);
        const again = (restart as { path?: unknown; section?: unknown } | undefined) ?? {};
        const restarting = typeof again.path === 'string' && validPath(again.path) && (again.section === null || (typeof again.section === 'string' && /^(?:[A-Za-z_][A-Za-z0-9_]{0,63})?$/.test(again.section)));
        const marked = (seen as { key?: unknown; on?: unknown } | undefined) ?? {};
        const marking = typeof marked.key === 'string' && validKey(marked.key) && typeof marked.on === 'boolean';
        const value = (set as { value?: unknown } | undefined)?.value;
        const name = (set as { name?: unknown } | undefined)?.name;
        const setting = typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) && (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= 500));
        if (back !== true && stop !== true && !setting && !marking && !restarting && !route) throw new HttpError(400, 'Ask a game to go back a line, to set a variable to a plain value, to take a line as seen or not, to start its conversation again, or to walk a route or stop walking one');
        const mine = (asks.get(`${project.id}/${user.id}`) ?? []).filter((ask) => Date.now() - ask.at <= JUMP_LASTS_MS).slice(-19);
        mine.push({ seq: ++jumpSeq, at: Date.now(), ...(back === true ? { back: true as const } : stop === true ? { stop: true as const } : route ? { walk: route } : setting ? { set: { name: name as string, value: value as boolean | number | string } } : marking ? { seen: { key: marked.key as string, on: marked.on as boolean } } : { restart: { path: again.path as string, section: again.section as string | null } }) });
        asks.set(`${project.id}/${user.id}`, mine);
        const waitingNow = [...(waiting.get(project.id)?.values() ?? [])].filter((holder) => holder === user.id).length;
        const games = waitingNow || (Date.now() - (lastWait.get(`${project.id}/${user.id}`) ?? 0) < 10_000 ? 1 : 0);
        wake(project.id);
        return json(200, { games });
      }

      case 'POST projects/:id/jump': {
        // Any member, for their own games: it moves a conversation, it changes nothing in the project.
        const { path, key } = await readBody(request);
        if (typeof path !== 'string' || !validPath(path) || typeof key !== 'string' || !validKey(key)) throw new HttpError(400, 'A jump needs the path of a dialogue file and the key of a line in it');
        jumps.set(`${project.id}/${user.id}`, { path, key, seq: ++jumpSeq, at: Date.now() });
        // How many of the asker's games will hear: those waiting now, or one that was a moment ago and will ask again.
        const waitingNow = [...(waiting.get(project.id)?.values() ?? [])].filter((holder) => holder === user.id).length;
        const games = waitingNow || (Date.now() - (lastWait.get(`${project.id}/${user.id}`) ?? 0) < 10_000 ? 1 : 0);
        wake(project.id);
        return json(200, { games });
      }

      case 'POST projects/:id/tokens': {
        const { label, shared } = await readBody(request);
        if (typeof label !== 'string' || label.trim().length === 0 || label.length > 80) throw new HttpError(400, 'Label must be 1-80 characters');
        if (shared !== undefined && typeof shared !== 'boolean') throw new HttpError(400, 'shared is true or false');
        if (shared && !isOwner) throw new HttpError(403, 'Only the owner can make a token for a build machine. Make one of your own instead.');
        tokenRoom(project.id, shared ? null : user.id);
        const token = `bd_${project.id}_${randomId(24)}`;
        db.prepare('INSERT INTO tokens (project_id, token_hash, label, created_at, user_id) VALUES (?, ?, ?, ?, ?)')
          .run(project.id, sha256(token), label.trim(), Date.now(), shared ? null : user.id);
        return json(201, { token });
      }

      case 'DELETE projects/:id/tokens/:sub': {
        const found = db.prepare('SELECT user_id FROM tokens WHERE project_id = ? AND id = ?').get(project.id, Number(parts[3])) as { user_id: number | null } | undefined;
        // The same answer for a token that is not there and one that is somebody else's.
        if (!found || (!isOwner && found.user_id !== user.id)) throw new HttpError(404, 'No such token');
        db.prepare('DELETE FROM tokens WHERE project_id = ? AND id = ?').run(project.id, Number(parts[3]));
        return json(200, {});
      }

      case 'POST projects/:id/snapshots': {
        if (!canEdit) throw new HttpError(403, 'Viewers cannot create snapshots');
        const { name } = await readBody(request);
        if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
          throw new HttpError(400, 'Snapshot names use letters, digits, dot, dash and underscore');
        }
        if (count('SELECT COUNT(*) AS n FROM snapshots WHERE project_id = ?', project.id) >= MAX_SNAPSHOTS) throw new HttpError(403, `A project can have ${MAX_SNAPSHOTS} snapshots`);
        const version = currentVersion(project);
        try {
          db.prepare('INSERT INTO snapshots (project_id, name, version, created_at) VALUES (?, ?, ?, ?)').run(project.id, name, version, Date.now());
        } catch {
          throw new HttpError(409, 'A snapshot with that name already exists');
        }
        return json(201, { name, version });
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
        // Written under the name each author had then; shown under the name they have now.
        const now = new Map<string, string>();
        const nameNow = (was: string): string => now.get(was) ?? now.set(was, userNamed(was)?.login ?? was).get(was)!;
        return json(200, { history: (history as { authors: string }[]).map((row) => ({ ...row, authors: [...new Set((JSON.parse(row.authors) as string[]).map(nameNow))].sort() })) });
      }

      case 'GET projects/:id/reports': {
        // What the engine said about the file as it stands, and the last version that passed.
        const path = url.searchParams.get('path');
        if (!validPath(path)) throw new HttpError(400, 'Bad path');
        return json(200, fileStatus(db, project.id, path, currentVersion(project)));
      }

      case 'GET projects/:id/file': {
        const path = url.searchParams.get('path');
        if (!validPath(path)) throw new HttpError(400, 'Bad path');
        const content = fileAt(db, project.id, path, requestedVersion(project, url.searchParams));
        if (content === null) throw new HttpError(404, 'No such file at that version');
        return json(200, { content });
      }

      case 'GET projects/:id/export.zip': {
        const version = requestedVersion(project, url.searchParams);
        return new Response(new Uint8Array(zip(filesAt(db, project.id, version))), { status: 200, headers: {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="beeduck-${project.id}-v${version}.zip"`,
          'cache-control': 'no-store',
        } });
      }
    }
    throw new HttpError(404, 'Not found');
  }

  /**
   * Token-protected access for machines: GET /raw/:project/manifest and
   * /raw/:project/files/<path> to read, POST /raw/:project/reports to say how
   * a version compiled. A token cannot change content.
   */
  async function raw(request: Request, url: URL): Promise<Response> {
    const [, , projectId, kind, ...rest] = url.pathname.split('/');
    if (request.method === 'POST' && kind === 'reports' && rest.length === 0) {
      const project = tokenProject(request, decodeURIComponent(projectId ?? ''));
      try {
        return json(200, { recorded: recordReport(db, project.id, currentVersion(project), project.tokenId, await readBody(request)) });
      } catch (error) {
        if (error instanceof ReportError) throw new HttpError(400, error.message);
        throw error;
      }
    }
    if (request.method === 'POST' && kind === 'position' && rest.length === 0) {
      // A game says which line of a dialogue it is on, so the editor can mark it. Only a person's
      // own game: one reading with a token that belongs to nobody has nobody to be shown as.
      const project = tokenProject(request, decodeURIComponent(projectId ?? ''));
      const { path, key, vars, seen, back, walk, stack, show } = await readBody(request);
      // The jump-and-returns the conversation is inside, so a way on from here can be worked out.
      const inside = Array.isArray(stack) ? stack.slice(-64).filter((entry): entry is string => typeof entry === 'string' && entry.length <= 200) : [];
      const walking = walk as { left?: unknown; said?: unknown } | undefined;
      if (typeof path !== 'string' || !(validPath(path) || (path === '' && key === null)) || (key !== null && (typeof key !== 'string' || !validKey(key)))) throw new HttpError(400, 'A position is the path of a dialogue file and the key of a line in it, or null');
      // The project's variables as the game has them, to show beside where they are declared. Plain values, and not many.
      const told = vars !== null && typeof vars === 'object' && !Array.isArray(vars) ? Object.entries(vars as Record<string, unknown>).slice(0, 200)
        .filter((entry): entry is [string, boolean | number | string] => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(entry[0]) && (typeof entry[1] === 'boolean' || typeof entry[1] === 'number' || (typeof entry[1] === 'string' && entry[1].length <= 500))) : [];
      const holder = project.tokenUser === null ? undefined : db.prepare('SELECT login FROM users WHERE id = ?').get(project.tokenUser) as { login: string } | undefined;
      const room = rooms.get(project.id);
      // The lines it has seen, among those it keeps track of. An addon from before 0.6 does not say.
      const sawn = Array.isArray(seen) ? seen.slice(0, 2000).filter((entry): entry is string => typeof entry === 'string' && validKey(entry)) : null;
      const state = { ...(told.length > 0 ? { vars: Object.fromEntries(told) } : {}), ...(sawn ? { seen: sawn } : {}), ...(back === true ? { back: true } : {}), ...(inside.length > 0 ? { stack: inside } : {}), ...(Number.isInteger(show) && (show as number) > 0 ? { show: Math.min(show as number, 1_000_000) } : {}),
        ...(walking && Number.isInteger(walking.left) && typeof walking.said === 'string' && ((walking.left as number) > 0 || walking.said !== '') ? { walk: { left: Math.max(0, Math.min(walking.left as number, 1000)), said: walking.said.slice(0, 400) } } : {}) };
      if (holder && room) room.game(holder.login, key === null ? (told.length > 0 || (sawn?.length ?? 0) > 0 ? { path: '', key: '', ...state } : null) : { path, key, ...state });
      // How many editors of this person's are open, for a game that asks to be shown in one and opens one if there is none.
      return json(200, { shown: Boolean(holder && room), editors: holder && room ? room.editors(holder.login) : 0 });
    }
    if (request.method !== 'GET') throw new HttpError(405, 'Read only');
    const project = tokenProject(request, decodeURIComponent(projectId ?? ''));
    // Answers as soon as the project is past version `after`, or after a while with the version it is still at.
    // A reader that hears nothing new simply asks again, so a lost answer costs one wait and no more.
    if (kind === 'wait' && rest.length === 0) {
      const given = url.searchParams.get('after') ?? '';
      const after = Number(given);
      if (!/^\d{1,12}$/.test(given)) throw new HttpError(400, '"after" is the version you have');
      // A game also says the last jump it took, and hears of a newer one asked for by the person whose token it reads with.
      if (project.tokenUser !== null) lastWait.set(`${project.id}/${project.tokenUser}`, Date.now());
      const seenJump = Number(/^\d{1,16}$/.test(url.searchParams.get('jump') ?? '') ? url.searchParams.get('jump') : 0);
      const seenAsk = /^\d{1,16}$/.test(url.searchParams.get('ask') ?? '') ? Number(url.searchParams.get('ask')) : null;
      if (currentVersion(project) <= after && !jumpFor(project.id, project.tokenUser, seenJump) && asksFor(project.id, project.tokenUser, seenAsk).length === 0) {
        const waiters = waiting.get(project.id) ?? new Map<() => void, number | null>();
        if (waiters.size >= MAX_WAITING) throw new HttpError(429, 'Too many readers are waiting on this project. Ask for the manifest now and then instead.');
        waiting.set(project.id, waiters);
        await new Promise<void>((resolve) => {
          const done = (): void => { clearTimeout(timer); waiters.delete(done); if (waiters.size === 0) waiting.delete(project.id); resolve(); };
          const timer = setTimeout(done, options.waitMs ?? 25_000);
          waiters.set(done, project.tokenUser);
          request.signal?.addEventListener('abort', done);
        });
      }
      const now = db.prepare('SELECT version FROM projects WHERE id = ?').get(project.id) as { version: number } | undefined;
      if (project.tokenUser !== null) lastWait.set(`${project.id}/${project.tokenUser}`, Date.now());
      const jump = jumpFor(project.id, project.tokenUser, seenJump);
      const asked = asksFor(project.id, project.tokenUser, seenAsk).map(({ at: _at, ...ask }) => ask);
      return json(200, { version: now?.version ?? after, ...(jump ? { jump } : {}), ...(asked.length > 0 ? { asks: asked } : {}) });
    }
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
      // Comments are kept beside the files they are about. A game has no use for them; a tool that pulls says it wants them.
      const withComments = url.searchParams.get('comments') === '1';
      for (const [path, newest] of filesAt(db, project.id, version)) {
        if (!withComments && isNotes(path)) continue;
        // `version` on a file is the version its text was written in: what to ask /files for.
        const fileVersion = (good === 'file' ? goodFileVersion(db, project.id, path, version) : contentVersion(db, project.id, path, version)) ?? version;
        const content = good === 'file' ? fileAt(db, project.id, path, fileVersion) ?? newest : newest;
        const type = typeFor(path, settings);
        files.push({ path, size: Buffer.byteLength(content), sha256: sha256(content), version: fileVersion, type: type.id, format: GAME_FORMATS.includes(type.format) ? type.format : '', live: takenLive(path), ...(type.schema ? { schema: type.schema } : {}) });
      }
      return json(200, { project: project.id, version, files });
    }
    if (kind === 'files') {
      const path = rest.map(decodeURIComponent).join('/');
      const content = validPath(path) ? fileAt(db, project.id, path, version) : null;
      if (content === null) throw new HttpError(404, 'No such file at that version');
      // Always plain text, never a web page, whatever the file is called.
      return new Response(content, { status: 200, headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'no-store',
        'x-beeduck-version': String(version),
      } });
    }
    throw new HttpError(404, 'Not found');
  }

  /** Whether this address is the core's to answer; anything else is a file of the web app. */
  const handles = (pathname: string): boolean => /^\/(api|raw|auth|sync)\//.test(pathname);

  async function handle(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (!everything.allow(clientOf(request))) throw tooMany();
      if ((url.pathname.startsWith('/auth/') || url.pathname === '/api/dev-login') && !signIns.allow(clientOf(request))) throw tooMany();
      if (url.pathname.startsWith('/api/')) return await api(request, url);
      if (url.pathname.startsWith('/raw/')) return await raw(request, url);
      if (url.pathname.startsWith('/auth/')) return await auth(request, url);
      throw new HttpError(404, 'Not found');
    } catch (error) {
      const status = error instanceof HttpError || error instanceof BillingError ? error.status : error instanceof URIError ? 400 : 500;
      // What the payment service said stays in the log; the visitor gets the plain sentence.
      if (error instanceof BillingError && 'detail' in error) console.error(`billing: ${(error as BillingError & { detail: string }).detail}`);
      if (status === 500) {
        console.error(error);
        alerts.report(error, `${request.method} ${routeName(new URL(request.url).pathname)}`);
      }
      return json(status, { error: status === 500 ? 'Internal error' : (error as Error).message }, status === 429 ? { 'retry-after': '60' } : {});
    }
  }

  // ---- live sync ---------------------------------------------------------

  /** Who is asking to join which project's live document. Throws an HttpError when they may not. */
  function authorizeSync(request: Request): SyncPass {
    if (!everything.allow(clientOf(request))) throw tooMany();
    const match = /^\/sync\/([a-f0-9]+)$/.exec(new URL(request.url).pathname);
    if (!match) throw new HttpError(404, 'Not found');
    if (!sameOrigin(request)) throw new HttpError(403, 'Cross-site request refused');
    const signedIn = sessionOf(request);
    if (!signedIn) throw new HttpError(401, 'Sign in first');
    if (signedIn.suspended) throw new HttpError(403, SUSPENDED);
    const user = signedIn.user;
    const project = memberProject(user, match[1]);
    if ((rooms.get(project.id)?.conns.size ?? 0) >= MAX_CONNECTIONS) throw new HttpError(503, 'Too many people are connected to this project');
    return { projectId: project.id, login: user.login, canEdit: project.owner_id === user.id || project.role !== 'viewer', session: signedIn.session, expiresAt: signedIn.expiresAt };
  }

  /** Put an accepted connection in its project's room. `receive` takes each message; `leave` ends it. */
  function join(who: SyncPass, socket: Socket): { receive: (data: Uint8Array) => void; leave: () => void } {
    const receive = rooms.open(who.projectId).connect(socket, who);
    return { receive, leave: () => rooms.leave(who.projectId, socket) };
  }

  return { fetch: handle, handles, authorizeSync, join, close: (): void => { for (const projectId of [...waiting.keys()]) wake(projectId); rooms.closeAll(); } };
}
