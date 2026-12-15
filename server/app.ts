// The Node server: one process, one SQLite file. It carries requests to the
// shared core (core.ts), serves the built web app from disk, and upgrades
// /sync connections to WebSockets.
import { CLIENT_HEADER } from './guard.ts';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { Readable } from 'node:stream';
import { WebSocketServer } from 'ws';
import { createCore, HttpError, type Options as CoreOptions } from './core.ts';
import type { Db } from './db.ts';
import { openDb } from './node-db.ts';
import { ranged } from './range.ts';
import { HTTPS_ONLY, PAGE_HEADERS } from '../shared/headers.ts';

export type Options = CoreOptions & { dbPath: string; port?: number; host?: string; staticDir?: string };

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json', '.mp4': 'video/mp4', '.webm': 'video/webm', '.png': 'image/png', '.jpg': 'image/jpeg', '.zip': 'application/zip',
};

export async function startApp(options: Options): Promise<{ server: Server; port: number; db: Db; close: () => Promise<void> }> {
  const db = openDb(options.dbPath);
  const core = createCore(db, options);
  const staticDir = options.staticDir ?? join(import.meta.dirname, '..', 'web', 'dist');
  const pageHeaders = { ...PAGE_HEADERS, ...(options.secureCookies ? HTTPS_ONLY : {}) };

  /** The request as the core takes it. The address is the one the browser used, so sign-in can send people back to it. */
  function asRequest(req: IncomingMessage): Request {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    // Whoever is at the other end of the connection, whatever the request claims.
    headers.set(CLIENT_HEADER, req.socket.remoteAddress ?? 'unknown');
    const url = `${options.secureCookies ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`;
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    return new Request(url, { method: req.method, headers, ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: 'half' } : {}) } as RequestInit);
  }

  async function staticFile(pathname: string, range: string | null): Promise<Response> {
    const relative = normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, '');
    // An address without a file name is a page: /app is app.html, /docs/godot is docs/godot.html. One that names no page is the front page.
    const page = join(staticDir, `${relative.replace(/[/\\]+$/, '')}.html`);
    const file = extname(relative) ? relative : relative !== '' && page.startsWith(staticDir + sep) && existsSync(page) ? page.slice(staticDir.length + 1) : 'index.html';
    const full = join(staticDir, file);
    if (!full.startsWith(staticDir + sep)) throw new HttpError(404, 'Not found');
    try {
      return ranged(await readFile(full), range, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', ...pageHeaders });
    } catch {
      throw new HttpError(404, file === 'index.html' ? 'The web app is not built yet. Run: npm run build' : 'Not found');
    }
  }

  const server = createServer(async (req, res) => {
    let response: Response;
    try {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (core.handles(pathname)) response = await core.fetch(asRequest(req));
      else if (req.method === 'GET') response = await staticFile(pathname, req.headers.range ?? null);
      else throw new HttpError(405, 'Method not allowed');
    } catch (error) {
      const status = error instanceof HttpError ? error.status : error instanceof URIError ? 400 : 500;
      if (status === 500) console.error(error);
      response = new Response(JSON.stringify({ error: status === 500 ? 'Internal error' : (error as Error).message }), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    const headers: Record<string, string | string[]> = {};
    response.headers.forEach((value, name) => { if (name !== 'set-cookie') headers[name] = value; });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) headers['set-cookie'] = cookies;
    res.writeHead(response.status, headers);
    res.end(Buffer.from(await response.arrayBuffer()));
  });

  // ---- live sync ---------------------------------------------------------

  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const refuse = (status: number): void => { socket.write(`HTTP/1.1 ${status} Refused\r\n\r\n`); socket.destroy(); };
    try {
      const who = core.authorizeSync(asRequest(req));
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.binaryType = 'arraybuffer';
        const room = core.join(who, {
          send: (data) => ws.send(data),
          close: (code, reason) => ws.close(code, reason),
          get open() { return ws.readyState === ws.OPEN; },
        });
        ws.on('message', (data: ArrayBuffer) => room.receive(new Uint8Array(data)));
        ws.on('close', () => room.leave());
        ws.on('error', () => ws.close());
      });
    } catch (error) {
      refuse(error instanceof HttpError ? error.status : 404);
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
      core.close();
      wss.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}
