// Shared test helpers: a server on a temp database, an HTTP caller, and a
// minimal y-websocket client.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { startApp } from '../server/app.ts';
import { oauthFrom, stripeFrom } from '../server/env.ts';

const root = join(import.meta.dirname, '..');

export type App = { port: number; close: () => Promise<void> };

/** Which server the tests run against: the Node one, or the Cloudflare one on a local copy of its runtime. */
export const TARGET: 'node' | 'worker' = process.env.BEEDUCK_TARGET === 'worker' ? 'worker' : 'node';

const freePort = (): Promise<number> => new Promise((resolve) => {
  const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => resolve(port)); });
});

/** The Cloudflare worker, run as it is configured (wrangler.jsonc) on a local copy of Cloudflare's runtime. */
async function startWorker(dir: string, port: number, settings: Record<string, string>): Promise<App> {
  port ||= await freePort();
  const child = spawn(join(root, 'node_modules/.bin/wrangler'), ['dev', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(await freePort()), '--persist-to', join(dir, 'state'), '--show-interactive-dev-session=false',
    ...Object.entries({ BEEDUCK_INSECURE_COOKIES: '1', BEEDUCK_URL: '', BEEDUCK_PLANS: '', BEEDUCK_BUILD: 'test-build', ...settings }).flatMap(([name, value]) => ['--var', `${name}:${value}`])], {
    cwd: root, stdio: ['ignore', 'ignore', process.env.WORKER_STDERR ? 'inherit' : 'ignore'], detached: true,
    // Real sign-in secrets in .env stay out of test runs.
    env: { ...process.env, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false', WRANGLER_SEND_METRICS: 'false', CI: '1' },
  });
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  for (let waited = 0; ; waited += 100) {
    if (await fetch(`http://127.0.0.1:${port}/api/me`).then((res) => res.ok, () => false)) break;
    if (child.exitCode !== null || waited > 60_000) throw new Error('the Cloudflare worker did not start; run with WORKER_STDERR=1 to see why');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { port, close: async () => { try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* already gone */ } await exited; } };
}

/**
 * `rawRateLimit` is token requests a minute: low by default so the limit itself can be tested quickly.
 * `settings` are extra environment-style values, such as the sign-in provider a test stands in for.
 */
export function testServer(rawRateLimit = 150, settings: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'beeduck-test-'));
  const state = { dir, app: null as unknown as App, base: '', settings };
  return Object.assign(state, {
    /** Pass the previous port to come back at the same address after a stop. */
    start: async (port = 0): Promise<void> => {
      state.app = TARGET === 'worker'
        // Every test comes from one address, so the per-address limit is off unless a test sets it.
        ? await startWorker(dir, port, { BEEDUCK_DEV_LOGIN: '1', BEEDUCK_FLUSH_MS: '30', BEEDUCK_RAW_RATE_LIMIT: String(rawRateLimit), BEEDUCK_RATE_LIMIT: '0', ...state.settings })
        : await startApp({ dbPath: join(dir, 'test.db'), port, devLogin: true, flushMs: 30, rawRateLimit, staticDir: state.settings.BEEDUCK_STATIC ?? dir, oauth: oauthFrom(state.settings), stripe: stripeFrom(state.settings), publicUrl: state.settings.BEEDUCK_URL,
          rateLimit: Number(state.settings.BEEDUCK_RATE_LIMIT ?? 0), alertWebhook: state.settings.BEEDUCK_ALERT_WEBHOOK, plans: state.settings.BEEDUCK_PLANS === '1', waitMs: state.settings.BEEDUCK_WAIT_MS ? Number(state.settings.BEEDUCK_WAIT_MS) : undefined });
      state.base = `http://127.0.0.1:${state.app.port}`;
    },
    stop: async (): Promise<void> => { await state.app.close().catch(() => {}); rmSync(dir, { recursive: true, force: true }); },
  });
}

export async function call(base: string, method: string, path: string, opts: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(opts.body ? { 'content-type': 'application/json' } : {}), ...opts.headers },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* plain text */ }
  return { status: res.status, data, headers: res.headers };
}

export async function signIn(base: string, login: string): Promise<string> {
  const res = await call(base, 'POST', '/api/dev-login', { body: { login } });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie')!.split(';')[0];
}

/** A minimal y-websocket client: one Y.Doc kept in sync over a socket. */
export async function connect(base: string, projectId: string, cookie: string | null, headers: Record<string, string> = {}) {
  const doc = new Y.Doc();
  /** What the server and other people say of themselves: carets, and where running games are. */
  const awareness = new awarenessProtocol.Awareness(doc);
  awareness.setLocalState(null);
  // Its housekeeping timer would keep a test process alive after a test that never closes its connection.
  clearInterval((awareness as unknown as { _checkInterval: NodeJS.Timeout })._checkInterval);
  /** Where the server says people's running games are: login -> { path, key }. */
  const games = (): Record<string, { path: string; key: string; vars?: Record<string, boolean | number | string>; seen?: string[]; back?: boolean; stack?: string[]; show?: number; walk?: { left: number; said: string } }> => Object.assign({}, ...[...awareness.getStates().values()].map((state) => state.games ?? {}));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/sync/${projectId}`, { headers: { ...(cookie ? { cookie } : {}), ...headers } });
  ws.binaryType = 'arraybuffer';
  let synced!: () => void;
  const ready = new Promise<void>((resolve) => { synced = resolve; });
  ws.on('message', (data: ArrayBuffer) => {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    const kind = decoding.readVarUint(decoder);
    if (kind === 1) awarenessProtocol.applyAwarenessUpdate(awareness, decoding.readVarUint8Array(decoder), ws);
    if (kind !== 0) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    const type = syncProtocol.readSyncMessage(decoder, encoder, doc, ws);
    if (encoding.length(encoder) > 1) ws.send(encoding.toUint8Array(encoder));
    if (type === syncProtocol.messageYjsSyncStep2) synced();
  });
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === ws) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 0);
    syncProtocol.writeUpdate(encoder, update);
    ws.send(encoding.toUint8Array(encoder));
  });
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      syncProtocol.writeSyncStep1(encoder, doc);
      ws.send(encoding.toUint8Array(encoder));
      resolve();
    });
    ws.on('unexpected-response', (_req, res) => reject(new Error(`refused ${res.statusCode}`)));
    ws.on('error', reject);
  });
  await ready;
  const files = doc.getMap<Y.Text>('files');
  const write = (path: string, content: string): void => {
    doc.transact(() => {
      let text = files.get(path);
      if (!text) files.set(path, text = new Y.Text());
      text.delete(0, text.length);
      text.insert(0, content);
    });
  };
  /** Replace the project's file type table, as the editor's File types panel does. */
  const setTypes = (types: unknown): void => { doc.getMap('settings').set('types', JSON.stringify(types)); };
  /** Choose a type for one file, or clear the choice with null. */
  const setFileType = (path: string, id: string | null): void => {
    if (id === null) doc.getMap('fileTypes').delete(path); else doc.getMap('fileTypes').set(path, id);
  };
  const close = (): Promise<void> => new Promise((resolve) => { awareness.destroy(); ws.on('close', () => resolve()); ws.close(); });
  return { doc, ws, files, write, setTypes, setFileType, close, games };
}


/**
 * Wait for something that happens shortly after a write: run `check` until it
 * stops throwing, or give up and let its last failure stand. Tests use this
 * where they would otherwise guess how long the server takes.
 */
export async function eventually<T>(check: () => T | Promise<T>, timeout = 5000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    try { return await check(); }
    catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
}
