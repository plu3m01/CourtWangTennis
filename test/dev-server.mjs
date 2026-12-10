// Local preview: serves the app on :8080 and the real worker code on :8787 with KV in memory.
//   node test/dev-server.mjs           → upstream venues are called for real
//   node test/dev-server.mjs --mock    → canned availability (no network needed)
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../worker/src/index.js';
import { bkkDate, addDays } from '../shared/time.js';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const MOCK = process.argv.includes('--mock');

const memory = new Map();
const env = {
  STATE: { get: async (k) => memory.get(k) ?? null, put: async (k, v) => { memory.set(k, v); } },
  APP_TOKEN: 'dev-token',
  ALLOWED_ORIGINS: 'http://localhost:8080',
  VAPID_SUBJECT: 'mailto:dev@example.com',
};
{
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  env.VAPID_PRIVATE_KEY = (await crypto.subtle.exportKey('jwk', kp.privateKey)).d;
  env.VAPID_PUBLIC_KEY = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey)).toString('base64url');
}

if (MOCK) {
  const realFetch = globalThis.fetch;
  const iso = (date, h) => new Date(Date.UTC(...date.split('-').map((n, i) => (i === 1 ? n - 1 : +n)), h - 7)).toISOString();
  globalThis.fetch = async (url, init) => {
    const u = new URL(typeof url === 'string' ? url : url.url);
    const date = u.searchParams.get('date') || bkkDate();
    if (u.host === 'hatchtennisclub.com' && u.pathname === '/api/courts') {
      return Response.json([1, 2, 3].map((id) => ({ id, name: `Court ${id}`, opening_time: '06:00:00', closing_time: '23:00:00', slot_minutes: 60, is_active: true })));
    }
    if (u.host === 'hatchtennisclub.com') {
      const id = Number(u.pathname.split('/')[3]);
      const busy = { 1: [[6, 12], [17, 21]], 2: [[7, 9], [18, 20]], 3: [[6, 22]] }[id];
      return Response.json({ opening_time: '06:00:00', closing_time: '23:00:00', slot_minutes: 60, booked: busy.map(([a, b]) => ({ start: iso(date, a), end: iso(date, b) })), blocks: [] });
    }
    if (u.host === 'goat57tennisclub.com') {
      return new Response('upstream down', { status: 503 });
    }
    return realFetch(url, init);
  };
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

http.createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  const file = join(root, path.endsWith('/') ? `${path}index.html` : path);
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
}).listen(8080);

http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const request = new Request(`http://localhost:8787${req.url}`, {
    method: req.method,
    headers: req.headers,
    body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : Buffer.concat(chunks),
  });
  const response = await worker.fetch(request, env, { waitUntil() {} });
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(8787);

console.log(`app    http://localhost:8080`);
console.log(`worker http://localhost:8787  (token: dev-token${MOCK ? ', mocked venues' : ''})`);
console.log(`tomorrow = ${addDays(bkkDate(), 1)}`);
