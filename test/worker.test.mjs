import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { createRequire } from 'node:module';
import worker, { runReminders, loadState } from '../worker/src/index.js';
import { b64u } from '../worker/src/webpush.js';
import { bkkDate, addDays } from '../shared/time.js';

const require = createRequire(import.meta.url);
const ece = require('http_ece');

function kv() {
  const m = new Map();
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, _m: m };
}

async function makeEnv() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return {
    STATE: kv(),
    APP_TOKEN: 'secret-token',
    VAPID_PUBLIC_KEY: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))),
    VAPID_PRIVATE_KEY: jwk.d,
    VAPID_SUBJECT: 'mailto:me@example.com',
    ALLOWED_ORIGINS: 'https://pluem.github.io',
  };
}

const ctx = { waitUntil() {} };
const call = (env, path, { method = 'GET', body, token, origin = 'https://pluem.github.io' } = {}) => worker.fetch(new Request(`https://w.test${path}`, {
  method,
  headers: { Origin: origin, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
}), env, ctx);

function device() {
  const ecdh = nodeCrypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = nodeCrypto.randomBytes(16);
  return { ecdh, auth, sub: { endpoint: `https://web.push.apple.com/${nodeCrypto.randomUUID()}`, keys: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth) } } };
}

test('CORS: allowed origin echoed, others refused', async () => {
  const env = await makeEnv();
  const ok = await call(env, '/api/health', { method: 'OPTIONS' });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), 'https://pluem.github.io');
  const bad = await call(env, '/api/health', { origin: 'https://evil.example' });
  assert.equal(bad.headers.get('Access-Control-Allow-Origin'), null);
  const health = await (await call(env, '/api/health')).json();
  assert.deepEqual([health.ok, health.push, health.storage, health.token], [true, true, true, true]);
  assert.deepEqual(health.live.sort(), ['goat57', 'hatch']);
});

test('token required for private routes', async () => {
  const env = await makeEnv();
  assert.equal((await call(env, '/api/bookings')).status, 401);
  assert.equal((await call(env, '/api/bookings', { token: 'nope' })).status, 401);
  assert.equal((await call(env, '/api/bookings', { token: 'secret-token' })).status, 200);
});

test('booking → reminders sent once at −1 day and −3 hours; dead devices pruned', async () => {
  const env = await makeEnv();
  const phone = device();
  const old = device();
  assert.equal((await call(env, '/api/subscribe', { method: 'POST', token: 'secret-token', body: { subscription: phone.sub } })).status, 200);
  await call(env, '/api/subscribe', { method: 'POST', token: 'secret-token', body: { subscription: old.sub } });
  const bad = await call(env, '/api/subscribe', { method: 'POST', token: 'secret-token', body: { subscription: { endpoint: 'http://x', keys: {} } } });
  assert.equal(bad.status, 400);

  const date = addDays(bkkDate(), 3);
  const put = await call(env, '/api/bookings', {
    method: 'PUT', token: 'secret-token',
    body: { booking: { id: 'bk1', venueId: 'hatch', venueName: 'Hatch Tennis Club', court: 'Court 2', date, hour: 18, hours: 2 } },
  });
  const { booking } = await put.json();
  assert.equal(booking.reminders.length, 2);
  const [r1d, r3h] = booking.reminders;

  const sent = [];
  const pushFetch = async (url, init) => {
    if (url === old.sub.endpoint) return new Response('', { status: 410 });
    const plain = ece.decrypt(Buffer.from(init.body), { version: 'aes128gcm', privateKey: phone.ecdh, authSecret: phone.auth });
    sent.push(JSON.parse(plain.toString()));
    return new Response('', { status: 201 });
  };

  assert.deepEqual(await runReminders(env, r1d.at - 60000, pushFetch), { due: 0, sent: 0, devices: 2 });
  const first = await runReminders(env, r1d.at + 60000, pushFetch);
  assert.equal(first.sent, 1);
  assert.equal(first.devices, 1, 'gone subscription removed');
  assert.equal(sent[0].title, 'พรุ่งนี้ตีเทนนิส 18:00');
  assert.match(sent[0].body, /Hatch Tennis Club Court 2/);

  assert.equal((await runReminders(env, r1d.at + 120000, pushFetch)).sent, 0, 'not twice');
  assert.equal((await runReminders(env, r3h.at + 30000, pushFetch)).sent, 1);
  assert.equal(sent[1].title, 'อีก 3 ชม. ตีเทนนิส 18:00');

  // editing the booking keeps "sent" marks for unchanged times
  await call(env, '/api/bookings', { method: 'PUT', token: 'secret-token', body: { booking: { ...booking, note: 'แก้ไข' } } });
  const state = await loadState(env);
  assert.ok(state.bookings[0].reminders.every((r) => r.sentAt));

  // old bookings are pruned three days after they end
  await runReminders(env, r3h.at + 4 * 86400000, pushFetch);
  assert.equal((await loadState(env)).bookings.length, 0);
});

test('late reminders are dropped instead of sent hours late', async () => {
  const env = await makeEnv();
  const phone = device();
  await call(env, '/api/subscribe', { method: 'POST', token: 'secret-token', body: { subscription: phone.sub } });
  const date = addDays(bkkDate(), 2);
  const { booking } = await (await call(env, '/api/bookings', {
    method: 'PUT', token: 'secret-token',
    body: { booking: { id: 'bk2', venueName: 'Momo Tennis Club', date, hour: 7, hours: 1 } },
  })).json();
  let posts = 0;
  const r = await runReminders(env, booking.reminders[0].at + 5 * 3600000, async () => { posts++; return new Response('', { status: 201 }); });
  assert.equal(r.sent, 0);
  assert.equal(posts, 0);
  assert.equal((await loadState(env)).bookings[0].reminders[0].skipped, true);
});

test('booking validation', async () => {
  const env = await makeEnv();
  const res = await call(env, '/api/bookings', { method: 'PUT', token: 'secret-token', body: { booking: { id: 'x', venueName: 'A', date: '2026-02-30', hour: 18, hours: 2 } } });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /date/);
});

test('live availability is proxied and normalised', async () => {
  const env = await makeEnv();
  const realFetch = globalThis.fetch;
  const date = addDays(bkkDate(), 1);
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.host === 'hatchtennisclub.com' && u.pathname === '/api/courts') {
      return Response.json([{ id: 1, name: 'Court 1', opening_time: '06:00:00', closing_time: '23:00:00', is_active: true }]);
    }
    if (u.host === 'hatchtennisclub.com') return Response.json({ opening_time: '06:00:00', closing_time: '23:00:00', booked: [], blocks: [] });
    return new Response('down', { status: 503 });
  };
  try {
    const res = await call(env, `/api/avail?date=${date}`);
    const data = await res.json();
    assert.equal(data.venues.hatch.ok, true);
    assert.equal(data.venues.hatch.courts[0].free.length, 17);
    assert.equal(data.venues.goat57.ok, false);
    assert.equal((await call(env, '/api/avail?date=2020-01-01')).status, 400);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('calendar file endpoint', async () => {
  const env = await makeEnv();
  const b = Buffer.from(JSON.stringify({ id: 'z1', venueName: 'Momo Tennis Club', court: 'Court 1', date: '2026-12-20', hour: 19, hours: 2 })).toString('base64url');
  const res = await worker.fetch(new Request(`https://w.test/ics?b=${b}`), env, ctx);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('Content-Type'), /^text\/calendar/);
  const text = await res.text();
  assert.match(text, /BEGIN:VEVENT/);
  assert.match(text, /DTSTART:20261220T120000Z/);
  assert.equal((await worker.fetch(new Request('https://w.test/ics?b=zzz'), env, ctx)).status, 400);
});
