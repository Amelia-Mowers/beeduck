// BeeDuck on Cloudflare. The Worker passes every request for the API, raw
// files, sign-in and live sync to one Durable Object, which holds the
// database (its own SQLite storage) and the live documents, and runs the same
// core as the Node server. The web app's files are served by Cloudflare's
// static assets and never reach this code.
//
// One object holds every project. That keeps the code the same as the Node
// server's and is plenty for a first service; splitting it by project is the
// step to take when one object is no longer enough.
import { DurableObject } from 'cloudflare:workers';
import { createCore, HttpError, type Core } from '../server/core.ts';
import { type Db, setUp } from '../server/db.ts';
import { oauthFrom, stripeFrom } from '../server/env.ts';
import { CLIENT_HEADER } from '../server/guard.ts';
import { ranged } from '../server/range.ts';

type Env = Record<string, unknown> & { ASSETS: { fetch(request: Request): Promise<Response> }; APP: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } } };
type SqlStorage = { exec(sql: string, ...bindings: unknown[]): { toArray(): unknown[] } };

/** The database interface of the core, over a Durable Object's SQLite storage. */
function storageDb(sql: SqlStorage, transactionSync: <T>(fn: () => T) => T): Db {
  // Bytes are stored from, and come back as, ArrayBuffers here.
  const bind = (params: unknown[]): unknown[] => params.map((value) => (value instanceof Uint8Array ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) : value));
  return {
    prepare: (query) => ({
      get: (...params) => sql.exec(query, ...bind(params)).toArray()[0],
      all: (...params) => sql.exec(query, ...bind(params)).toArray(),
      run: (...params) => { sql.exec(query, ...bind(params)); },
    }),
    exec: (query) => { sql.exec(query); },
    transaction: (fn) => transactionSync(fn),
    close: () => {},
  };
}

export class BeeDuckApp extends DurableObject {
  private readonly core: Core;

  constructor(ctx: any, env: Env) {
    super(ctx, env);
    const db = storageDb(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn));
    setUp(db);
    const number = (name: string): number | undefined => (typeof env[name] === 'string' && env[name] !== '' ? Number(env[name]) : undefined);
    this.core = createCore(db, {
      devLogin: env.BEEDUCK_DEV_LOGIN === '1',
      // Always HTTPS on Cloudflare; only a local test run says otherwise.
      secureCookies: env.BEEDUCK_INSECURE_COOKIES !== '1',
      flushMs: number('BEEDUCK_FLUSH_MS'),
      waitMs: number('BEEDUCK_WAIT_MS'),
      rawRateLimit: number('BEEDUCK_RAW_RATE_LIMIT'),
      rateLimit: number('BEEDUCK_RATE_LIMIT'),
      plans: env.BEEDUCK_PLANS === '1',
      alertWebhook: typeof env.BEEDUCK_ALERT_WEBHOOK === 'string' && env.BEEDUCK_ALERT_WEBHOOK !== '' ? env.BEEDUCK_ALERT_WEBHOOK : undefined,
      publicUrl: typeof env.BEEDUCK_URL === 'string' && env.BEEDUCK_URL !== '' ? env.BEEDUCK_URL : undefined,
      build: typeof env.BEEDUCK_BUILD === 'string' && env.BEEDUCK_BUILD !== '' ? env.BEEDUCK_BUILD : undefined,
      oauth: oauthFrom(env),
      stripe: stripeFrom(env),
    });
  }

  /**
   * Recovery, for whoever runs the service: Cloudflare keeps 30 days of this
   * database and can put it back as it was at any moment in them. Every call
   * needs the BEEDUCK_ADMIN_KEY secret; without one set, these do not exist.
   *   POST /api/admin/bookmark            -> { bookmark } for the database as it is now
   *   POST /api/admin/restore { bookmark } or { time } (milliseconds, or an ISO date)
   *                                       -> { undo }: restoring to it takes the restore back
   *   POST /api/admin/check { text? }     -> { marks }: notes kept in the database, to see a restore work
   */
  private async admin(request: Request, path: string): Promise<Response> {
    const { env, ctx } = this as unknown as { env: Env; ctx: any };
    const key = env.BEEDUCK_ADMIN_KEY;
    const given = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
    const digest = async (text: string): Promise<string> => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].join(',');
    if (typeof key !== 'string' || key.length < 32 || request.method !== 'POST' || await digest(given) !== await digest(key)) return new Response('Not found', { status: 404 });
    const body = await request.json().catch(() => ({})) as { bookmark?: unknown; time?: unknown; text?: unknown; login?: unknown; plan?: unknown; admin?: unknown };
    const storage = ctx.storage;
    const reply = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (path === 'bookmark') return reply({ bookmark: await storage.getCurrentBookmark() });
    if (path === 'check') {
      storage.sql.exec('CREATE TABLE IF NOT EXISTS restore_checks (text TEXT NOT NULL, at INTEGER NOT NULL)');
      if (typeof body.text === 'string') storage.sql.exec('INSERT INTO restore_checks (text, at) VALUES (?, ?)', body.text.slice(0, 200), Date.now());
      if (body.text === null) storage.sql.exec('DELETE FROM restore_checks');
      return reply({ marks: storage.sql.exec('SELECT text FROM restore_checks ORDER BY at').toArray().map((row: { text: string }) => row.text) });
    }
    // Who runs this server: { login, admin: true | false }. An admin sees the admin page and is never held to the free limits.
    if (path === 'grant') {
      if (typeof body.login !== 'string' || typeof body.admin !== 'boolean') return reply({ error: 'Give a login, and admin as true or false' }, 400);
      storage.sql.exec('UPDATE users SET admin = ? WHERE login = ?', body.admin ? 1 : 0, body.login);
      return reply({ accounts: storage.sql.exec('SELECT login, admin FROM users WHERE login = ?', body.login).toArray() });
    }
    // Which limits an account has: { login, plan: 'paid' | 'free' }. Until there is billing, this is how an account is marked paid.
    if (path === 'plan') {
      if (typeof body.login !== 'string' || (body.plan !== 'paid' && body.plan !== 'free')) return reply({ error: 'Give a login and a plan of "paid" or "free"' }, 400);
      storage.sql.exec('UPDATE users SET plan = ? WHERE login = ?', body.plan, body.login);
      return reply({ accounts: storage.sql.exec('SELECT login, plan FROM users WHERE login = ?', body.login).toArray() });
    }
    if (path === 'restore') {
      let bookmark = body.bookmark;
      if (bookmark === undefined && (typeof body.time === 'number' || typeof body.time === 'string')) {
        const at = new Date(body.time).getTime();
        if (!Number.isFinite(at) || at > Date.now() || at < Date.now() - 30 * 24 * 60 * 60 * 1000) return reply({ error: 'The time must be within the last 30 days' }, 400);
        bookmark = await storage.getBookmarkForTime(at);
      }
      if (typeof bookmark !== 'string' || bookmark === '') return reply({ error: 'Give a bookmark or a time' }, 400);
      // Write down what is live first, so the bookmark that undoes this restore holds all of it.
      this.core.close();
      const undo = await storage.onNextSessionRestoreBookmark(bookmark);
      // The database goes back when this object restarts: answer, then restart.
      setTimeout(() => ctx.abort('restoring the database'), 100);
      return reply({ restoredTo: bookmark, undo });
    }
    return new Response('Not found', { status: 404 });
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/admin/')) return this.admin(request, path.slice('/api/admin/'.length));
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return this.core.fetch(request);
    let who: ReturnType<Core['authorizeSync']>;
    try {
      who = this.core.authorizeSync(request);
    } catch (error) {
      return new Response(null, { status: error instanceof HttpError ? error.status : 404 });
    }
    const pair = new (globalThis as any).WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    // Messages are bytes; ask for them as such whatever the runtime's default is.
    server.binaryType = 'arraybuffer';
    let open = true;
    const room = this.core.join(who, {
      send: (data) => { if (open) server.send(data); },
      close: (code, reason) => { if (open) { open = false; server.close(code, reason); room.leave(); } },
      get open() { return open; },
    });
    server.addEventListener('message', (event: { data: ArrayBuffer | string }) => {
      if (!(event.data instanceof ArrayBuffer)) return server.close(1003, 'bad message');
      room.receive(new Uint8Array(event.data));
    });
    const gone = (): void => { if (open) { open = false; room.leave(); } };
    server.addEventListener('close', gone);
    server.addEventListener('error', gone);
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Cloudflare's file serving sends whole files only; a video must also be served in parts.
    if (url.pathname.endsWith('.mp4') || url.pathname.endsWith('.webm')) {
      const file = await env.ASSETS.fetch(new Request(url, { method: 'GET' }));
      if (!file.ok || !(file.headers.get('content-type') ?? '').startsWith('video/')) return new Response('Not found', { status: 404 });
      const headers: Record<string, string> = { 'content-type': file.headers.get('content-type')!, 'cache-control': 'public, max-age=3600' };
      return ranged(new Uint8Array(await file.arrayBuffer()), request.headers.get('range'), headers);
    }
    // The address Cloudflare saw the request come from, whatever the request claims.
    const headers = new Headers(request.headers);
    headers.set(CLIENT_HEADER, request.headers.get('cf-connecting-ip') ?? 'unknown');
    return env.APP.get(env.APP.idFromName('main')).fetch(new Request(request, { headers }));
  },
};
