// One process, no timers: static files, SSE push, a per-app key/value store, and app handlers.
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { Handler, LogEntry, ServerStore, User } from '#sdk';
import { pinCheck } from './admin.ts';
import { loadConfig } from './config.ts';
import { isAllowedHost, isLan, isSameOrigin } from './net.ts';
import { maxBytes as maxPhoto, photoLibrary } from './photos.ts';

const port = Number(process.env.PORT ?? 8090);
const host = process.env.HOST ?? '0.0.0.0';
const dbPath = process.env.WALL_DATA ?? join(import.meta.dirname, '../data/wall.db');
const publicDir = join(import.meta.dirname, '../dist/public');
const maxBody = 256 * 1024;
const logDays = 90;
const hostNames = (process.env.WALL_HOSTS ?? '')
  .split(',')
  .map((name) => name.trim().toLowerCase())
  .filter(Boolean);
const baseCsp: Record<string, string[]> = {
  'default-src': ["'self'"],
  'style-src': ["'self'", "'unsafe-inline'"],
  'img-src': ["'self'", 'data:'],
  'media-src': ["'self'"],
  'base-uri': ["'none'"],
  'form-action': ["'self'"],
  'frame-ancestors': ["'none'"],
};
const securityHeaders = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const dashboard = await loadConfig();
const checkPin = pinCheck();

mkdirSync(dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec(`CREATE TABLE IF NOT EXISTS kv (
  app TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (app, key))`);
const getRow = db.prepare('SELECT value FROM kv WHERE app = ? AND key = ?');
const setRow = db.prepare(
  'INSERT INTO kv (app, key, value) VALUES (?, ?, ?) ON CONFLICT (app, key) DO UPDATE SET value = excluded.value',
);

// Activity log of all apps: who did what, for the parents (not an audit trail, see SECURITY.md).
db.exec(`CREATE TABLE IF NOT EXISTS log (
  at INTEGER NOT NULL, app TEXT NOT NULL, user TEXT, text TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS log_at ON log (at)`);
const addRow = db.prepare('INSERT INTO log (at, app, user, text) VALUES (?, ?, ?, ?)');
const pruneLog = db.prepare('DELETE FROM log WHERE at < ?');
const readLog = db.prepare('SELECT at, app, user, text FROM log WHERE at >= ? ORDER BY at DESC');
const addLog = (app: string, user: string | null, text: string) => {
  const at = Date.now();
  addRow.run(at, app, user, text.slice(0, 200));
  pruneLog.run(at - logDays * 86_400_000);
};

const clients = new Set<ServerResponse>();
const publish = (app: string, topic: string, data: unknown) => {
  const message = `data: ${JSON.stringify({ topic: `${app}:${topic}`, data })}\n\n`;
  for (const client of clients) {
    client.write(message);
  }
};

const storeFor = (app: string): ServerStore => ({
  get: (key) => {
    const row = getRow.get(app, key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : null;
  },
  set: (key, value) => {
    setRow.run(app, key, JSON.stringify(value));
    publish(app, key, value);
  },
});

// Background photos (server/photos.ts). Their list lives under 'background', which is no app:
// the generic kv route can't write it, only the PIN-checked /bg routes below.
const photos = photoLibrary(
  join(dirname(dbPath), 'photos'),
  dashboard.background?.images ?? {},
  storeFor('background'),
);
photos.prefetch();

const apps = new Map(dashboard.apps.map((app) => [app.id, app]));
// biome-ignore lint/suspicious/noExplicitAny: one map for handlers of every app's config type
const handlers = new Map<string, Handler<any>>();
for (const app of dashboard.apps) {
  if (app.server) {
    handlers.set(app.id, (await app.server()).default);
  }
}

// ponytail: rebuilt per request (one sqlite read per app with csp); cache by store write if it shows up
const contentSecurityPolicy = () => {
  const csp = structuredClone(baseCsp);
  // app sources may come from stored data: nothing that could end a directive or the header
  for (const app of dashboard.apps) {
    for (const [directive, sources] of Object.entries(
      app.csp?.({ config: app.config, store: storeFor(app.id) }) ?? {},
    )) {
      csp[directive] = [...(csp[directive] ?? []), ...sources.filter((s) => /^[^\s;,]+$/.test(s))];
    }
  }
  return Object.entries(csp)
    .map(([directive, sources]) => [directive, ...new Set(sources)].join(' '))
    .join('; ');
};

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

const send = (res: ServerResponse, status: number, body: string | Buffer, type = 'text/plain') => {
  res.writeHead(status, { 'content-type': type });
  res.end(body);
};

const readBody = async (req: IncomingMessage, limit = maxBody) => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw Object.assign(new Error('body too large'), { status: 413 });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

const events = (req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(': connected\n\n');
  clients.add(res);
  req.on('close', () => clients.delete(res));
};

/** The user the screen says is selected; an admin only with a valid PIN. */
const userOf = (req: IncomingMessage, admin: boolean): User | null => {
  const user = dashboard.users.find((u) => u.id === req.headers['x-user']);
  return user && (!user.admin || admin) ? user : null;
};

const api = async (req: IncomingMessage, res: ServerResponse, appId: string, path: string) => {
  const app = apps.get(appId);
  if (!app) {
    return send(res, 404, 'unknown app');
  }
  const handler = handlers.get(appId);
  const pin = req.headers['x-pin']?.toString() ?? null;
  const admin = pin !== null && checkPin(pin) === null;
  const user = userOf(req, admin);

  if (path === 'log') {
    if (req.method === 'POST') {
      const { text } = JSON.parse((await readBody(req)).toString('utf8'));
      if (typeof text !== 'string' || !text.trim()) {
        return send(res, 400, 'bad text');
      }
      addLog(appId, user?.id ?? null, text);
      return send(res, 204, '');
    }
    if (req.method !== 'GET') {
      return send(res, 405, 'method not allowed');
    }
    if (!admin) {
      return send(res, 403, 'nur Eltern');
    }
    const days = Math.min(
      logDays,
      Number(new URL(req.url ?? '', 'http://x').searchParams.get('days')) || 7,
    );
    const entries = readLog.all(Date.now() - days * 86_400_000) as LogEntry[];
    return send(res, 200, JSON.stringify(entries), types['.json']);
  }

  // An app with a server handler owns its storage (validation, PINs): no raw kv writes around it.
  if (path.startsWith('kv/') && !handler) {
    const key = decodeURIComponent(path.slice(3));
    if (!/^[\w:.-]{1,200}$/.test(key)) {
      return send(res, 400, 'bad key');
    }
    const store = storeFor(appId);
    if (req.method === 'GET') {
      return send(res, 200, JSON.stringify(store.get(key)), types['.json']);
    }
    if (req.method === 'PUT') {
      store.set(key, JSON.parse((await readBody(req)).toString('utf8')));
      return send(res, 204, '');
    }
    return send(res, 405, 'method not allowed');
  }

  if (!handler) {
    return send(res, 404, 'not found');
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') {
      headers.set(name, value);
    }
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  // aborts when the screen goes away, so a handler can drop what it fetches for it (a stream)
  const gone = new AbortController();
  res.on('close', () => gone.abort());
  const request = new Request(
    new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`),
    {
      method: req.method,
      headers,
      body: hasBody ? await readBody(req) : undefined,
      signal: gone.signal,
    },
  );
  const response = await handler(request, {
    admin,
    config: app.config,
    users: dashboard.users,
    user,
    store: storeFor(appId),
    publish: (topic, data) => publish(appId, topic, data),
    log: (text, as = user?.id ?? null) => addLog(appId, as, text),
    path,
  });
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) {
    return res.end();
  }
  // streamed, not buffered: a handler may pass on an endless audio stream
  await pipeline(Readable.fromWeb(response.body as WebReadableStream), res).catch(() => {});
};

/** /bg: the photo list (GET); parents add by URL (JSON) or upload (the file as the body).
 *  /bg/<code>: one photo (GET); parents remove an added photo or an unused file (DELETE). */
const photoRoutes = async (req: IncomingMessage, res: ServerResponse, code?: string) => {
  if (req.method === 'GET' && !code) {
    return send(res, 200, JSON.stringify(await photos.list()), types['.json']);
  }
  if (req.method === 'GET' && code) {
    const photo = await photos.photo(code);
    if (!photo) {
      return send(res, 404, 'not found');
    }
    // the code names the content, so a cached copy stays right: revalidate cheaply via the etag
    res.setHeader('etag', `"${code}"`);
    res.setHeader('cache-control', 'no-cache');
    if (req.headers['if-none-match'] === `"${code}"`) {
      res.writeHead(304);
      return res.end();
    }
    return send(res, 200, photo.body, photo.type);
  }
  const pin = req.headers['x-pin']?.toString() ?? null;
  const admin = pin !== null && checkPin(pin) === null;
  if (!admin) {
    return send(res, 403, 'nur Eltern');
  }
  const by = userOf(req, admin)?.id ?? null;
  if (req.method === 'DELETE' && code) {
    addLog('photos', by, `✕ Foto ${await photos.remove(code)}`);
    return send(res, 204, '');
  }
  if (req.method === 'POST' && !code) {
    const upload = !req.headers['content-type']?.includes('json');
    const body = await readBody(req, upload ? maxPhoto : maxBody);
    const fields = upload ? null : JSON.parse(body.toString('utf8'));
    const name = upload
      ? await photos.upload(new URL(req.url ?? '', 'http://x').searchParams.get('name'), body)
      : await photos.add(fields.name, fields.url);
    addLog('photos', by, `＋ Foto ${name}`);
    return send(res, 204, '');
  }
  send(res, 405, 'method not allowed');
};

const serveStatic = async (res: ServerResponse, pathname: string) => {
  const file = normalize(join(publicDir, decodeURIComponent(pathname)));
  if (!file.startsWith(publicDir + sep)) {
    return send(res, 404, 'not found');
  }
  const target = extname(file) ? file : join(publicDir, 'index.html'); // SPA fallback
  try {
    const body = await readFile(target);
    res.writeHead(200, {
      'content-type': types[extname(target)] ?? 'application/octet-stream',
      // chunk names carry a content hash; everything else must revalidate after a deploy
      'cache-control': pathname.startsWith('/chunks/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
    });
    res.end(body);
  } catch {
    send(res, 404, 'not found');
  }
};

createServer(async (req, res) => {
  if (!isLan(req.socket.remoteAddress)) {
    return send(res, 403, 'forbidden');
  }
  if (!isAllowedHost(req.headers.host, hostNames)) {
    return send(res, 403, 'unknown host');
  }
  const write = req.method !== 'GET' && req.method !== 'HEAD';
  if (write && !isSameOrigin(req.headers.origin, req.headers.host)) {
    return send(res, 403, 'cross-origin write');
  }
  for (const [name, value] of Object.entries(securityHeaders)) {
    res.setHeader(name, value);
  }
  res.setHeader('content-security-policy', contentSecurityPolicy());
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (pathname === '/api/events') {
      return events(req, res);
    }
    if (pathname === '/api/unlock' && req.method === 'POST') {
      const denied = checkPin(req.headers['x-pin']?.toString() ?? null);
      return denied ? send(res, 403, denied) : send(res, 204, '');
    }
    const bg = pathname.match(/^\/bg(?:\/([0-9a-f]{12}))?$/);
    if (bg) {
      return await photoRoutes(req, res, bg[1]);
    }
    const route = pathname.match(/^\/api\/([\w-]+)\/(.*)$/);
    if (route) {
      return await api(req, res, route[1], route[2]);
    }
    return await serveStatic(res, pathname === '/' ? '/index.html' : pathname);
  } catch (error) {
    const status =
      (error as { status?: number }).status ??
      (error instanceof SyntaxError || error instanceof URIError ? 400 : 500);
    if (status === 500) {
      console.error(error);
    }
    if (!res.headersSent) {
      send(res, status, status === 500 ? 'internal error' : (error as Error).message);
    } else {
      res.end();
    }
  }
}).listen(port, host, () => console.log(`wall-dashboard on http://${host}:${port}`));
