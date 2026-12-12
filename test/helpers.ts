// Shared test helpers: a server on a temp database, an HTTP caller, and a
// minimal y-websocket client.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { startApp } from '../server/app.ts';

export type App = Awaited<ReturnType<typeof startApp>>;

/** `rawRateLimit` is token requests a minute: low by default so the limit itself can be tested quickly. */
export function testServer(rawRateLimit = 50) {
  const dir = mkdtempSync(join(tmpdir(), 'beeduck-test-'));
  const state = { dir, app: null as unknown as App, base: '' };
  return Object.assign(state, {
    /** Pass the previous port to come back at the same address after a stop. */
    start: async (port = 0): Promise<void> => {
      state.app = await startApp({ dbPath: join(dir, 'test.db'), port, devLogin: true, flushMs: 30, rawRateLimit, staticDir: dir });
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
  const ws = new WebSocket(`${base.replace('http', 'ws')}/sync/${projectId}`, { headers: { ...(cookie ? { cookie } : {}), ...headers } });
  ws.binaryType = 'arraybuffer';
  let synced!: () => void;
  const ready = new Promise<void>((resolve) => { synced = resolve; });
  ws.on('message', (data: ArrayBuffer) => {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    if (decoding.readVarUint(decoder) !== 0) return;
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
  const close = (): Promise<void> => new Promise((resolve) => { ws.on('close', () => resolve()); ws.close(); });
  return { doc, ws, files, write, setTypes, setFileType, close };
}

