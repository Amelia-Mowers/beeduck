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
import { type Db, SCHEMA } from '../server/db.ts';
import { oauthFrom } from '../server/env.ts';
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
    db.exec(SCHEMA);
    const number = (name: string): number | undefined => (typeof env[name] === 'string' && env[name] !== '' ? Number(env[name]) : undefined);
    this.core = createCore(db, {
      devLogin: env.BEEDUCK_DEV_LOGIN === '1',
      // Always HTTPS on Cloudflare; only a local test run says otherwise.
      secureCookies: env.BEEDUCK_INSECURE_COOKIES !== '1',
      flushMs: number('BEEDUCK_FLUSH_MS'),
      rawRateLimit: number('BEEDUCK_RAW_RATE_LIMIT'),
      rateLimit: number('BEEDUCK_RATE_LIMIT'),
      alertWebhook: typeof env.BEEDUCK_ALERT_WEBHOOK === 'string' && env.BEEDUCK_ALERT_WEBHOOK !== '' ? env.BEEDUCK_ALERT_WEBHOOK : undefined,
      publicUrl: typeof env.BEEDUCK_URL === 'string' && env.BEEDUCK_URL !== '' ? env.BEEDUCK_URL : undefined,
      oauth: oauthFrom(env),
    });
  }

  async fetch(request: Request): Promise<Response> {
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
    if (url.pathname.endsWith('.mp4')) {
      const file = await env.ASSETS.fetch(new Request(url, { method: 'GET' }));
      if (!file.ok || !(file.headers.get('content-type') ?? '').startsWith('video/')) return new Response('Not found', { status: 404 });
      const headers: Record<string, string> = { 'content-type': 'video/mp4', 'cache-control': 'public, max-age=3600' };
      return ranged(new Uint8Array(await file.arrayBuffer()), request.headers.get('range'), headers);
    }
    // The address Cloudflare saw the request come from, whatever the request claims.
    const headers = new Headers(request.headers);
    headers.set(CLIENT_HEADER, request.headers.get('cf-connecting-ip') ?? 'unknown');
    return env.APP.get(env.APP.idFromName('main')).fetch(new Request(request, { headers }));
  },
};
