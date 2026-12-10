// คอร์ทว่าง worker — live court availability + booking reminders by Web Push.
//
// Public:  GET  /api/health · GET /api/vapid · GET /api/avail?date=YYYY-MM-DD[&venue=id] · GET /ics?b=…
// Token:   POST /api/subscribe · DELETE /api/subscribe · GET|PUT /api/bookings · DELETE /api/bookings/:id
//          POST /api/test-push
// Cron:    every 5 min → send due reminders (1 day and 3 hours before each booking)
import { LIVE_VENUES } from '../../shared/courts.js';
import { buildIcs } from '../../shared/ics.js';
import { bkkDate, addDays, isValidDate } from '../../shared/time.js';
import { planReminders, mergePlan, dueReminders, reminderMessage, endMs, GRACE_MS } from '../../shared/reminders.js';
import { ADAPTERS } from './adapters.js';
import { importVapid, sendPush, unb64u } from './webpush.js';

const STATE_KEY = 'state:v1';
const AVAIL_TTL_S = 45;

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      return await route(request, env, ctx, cors);
    } catch (err) {
      const status = err.status || 500;
      return json({ error: err.expose ? err.message : 'server error' }, status, cors);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runReminders(env));
  },
};

/* ───────────── routing ───────────── */

async function route(request, env, ctx, cors) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const m = request.method;

  if (m === 'GET' && path === '/api/health') {
    return json({
      ok: true,
      live: Object.keys(LIVE_VENUES),
      push: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY),
      storage: Boolean(env.STATE),
      token: Boolean(env.APP_TOKEN),
      now: Date.now(),
    }, 200, cors);
  }
  if (m === 'GET' && path === '/api/vapid') {
    if (!env.VAPID_PUBLIC_KEY) throw httpError(503, 'VAPID keys not set');
    return json({ publicKey: env.VAPID_PUBLIC_KEY }, 200, cors);
  }
  if (m === 'GET' && path === '/api/avail') return availability(url, env, ctx, cors);
  if (m === 'GET' && path === '/ics') return icsFile(url);

  if (path.startsWith('/api/')) {
    requireToken(request, env);
    if (path === '/api/subscribe' && m === 'POST') return subscribe(request, env, cors);
    if (path === '/api/subscribe' && m === 'DELETE') return unsubscribe(request, env, cors);
    if (path === '/api/bookings' && m === 'GET') return json({ bookings: (await loadState(env)).bookings }, 200, cors);
    if (path === '/api/bookings' && m === 'PUT') return putBooking(request, env, cors);
    if (path.startsWith('/api/bookings/') && m === 'DELETE') {
      return deleteBooking(decodeURIComponent(path.slice('/api/bookings/'.length)), env, cors);
    }
    if (path === '/api/test-push' && m === 'POST') return testPush(env, cors);
  }
  return json({ error: 'not found' }, 404, cors);
}

/* ───────────── helpers ───────────── */

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  e.expose = true;
  return e;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

export function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  const ok = origin && (allowed.includes('*') || allowed.includes(origin)
    || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  if (!ok) return { Vary: 'Origin' };
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function requireToken(request, env) {
  if (!env.APP_TOKEN) throw httpError(503, 'APP_TOKEN not set on the worker');
  const got = request.headers.get('Authorization') || '';
  const want = `Bearer ${env.APP_TOKEN}`;
  let diff = got.length ^ want.length;
  for (let i = 0; i < want.length; i++) diff |= (got.charCodeAt(i) || 0) ^ want.charCodeAt(i);
  if (diff !== 0) throw httpError(401, 'wrong app token');
}

async function readJson(request, max = 8000) {
  const text = await request.text();
  if (text.length > max) throw httpError(413, 'body too large');
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(400, 'invalid JSON');
  }
}

/* ───────────── state (one KV value; this is a single-person app) ───────────── */

export async function loadState(env) {
  if (!env.STATE) throw httpError(503, 'KV binding STATE missing');
  const raw = await env.STATE.get(STATE_KEY);
  const s = raw ? JSON.parse(raw) : {};
  return { subs: Array.isArray(s.subs) ? s.subs : [], bookings: Array.isArray(s.bookings) ? s.bookings : [] };
}

async function saveState(env, state) {
  await env.STATE.put(STATE_KEY, JSON.stringify(state));
}

/* ───────────── live availability ───────────── */

async function availability(url, env, ctx, cors) {
  const today = bkkDate();
  const date = url.searchParams.get('date') || today;
  if (!isValidDate(date) || date < addDays(today, -1) || date > addDays(today, 90)) {
    throw httpError(400, 'date must be YYYY-MM-DD within the next 90 days');
  }
  const only = url.searchParams.get('venue');
  const ids = only ? [only] : Object.keys(LIVE_VENUES);
  const venues = {};
  await Promise.all(ids.map(async (id) => {
    const v = LIVE_VENUES[id];
    if (!v) {
      venues[id] = { ok: false, error: 'unknown venue' };
      return;
    }
    venues[id] = await cachedVenueDay(v, date, ctx);
  }));
  return json({ date, venues, now: Date.now() }, 200, cors);
}

async function cachedVenueDay(venue, date, ctx) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request(`https://court-wang.cache/avail/${venue.id}/${date}`);
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit.json();
  }
  let result;
  try {
    const day = await ADAPTERS[venue.live.type](venue.live, date);
    result = { ok: true, fetchedAt: Date.now(), ...day };
  } catch (err) {
    return { ok: false, error: String(err.message || err).slice(0, 120), fetchedAt: Date.now() };
  }
  if (cache) {
    const res = new Response(JSON.stringify(result), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${AVAIL_TTL_S}` },
    });
    ctx?.waitUntil?.(cache.put(key, res));
  }
  return result;
}

/* ───────────── calendar file (public, stateless) ───────────── */

function icsFile(url) {
  let b;
  try {
    b = JSON.parse(new TextDecoder().decode(unb64u(url.searchParams.get('b') || '')));
  } catch {
    throw httpError(400, 'bad booking data');
  }
  const booking = cleanBooking({ ...b, id: b.id || `${b.date}-${b.hour}` });
  const body = buildIcs(booking);
  return new Response(body, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="tennis.ics"',
      'Cache-Control': 'no-store',
    },
  });
}

/* ───────────── subscriptions ───────────── */

async function subscribe(request, env, cors) {
  const { subscription: s } = await readJson(request);
  if (!s || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 1024) {
    throw httpError(400, 'invalid subscription');
  }
  const p256dh = s.keys?.p256dh;
  const auth = s.keys?.auth;
  try {
    if (unb64u(p256dh).length !== 65 || unb64u(auth).length !== 16) throw new Error();
  } catch {
    throw httpError(400, 'invalid subscription keys');
  }
  const state = await loadState(env);
  state.subs = state.subs.filter((x) => x.endpoint !== s.endpoint);
  state.subs.push({ endpoint: s.endpoint, keys: { p256dh, auth }, addedAt: Date.now() });
  state.subs = state.subs.slice(-5); // a handful of devices at most
  await saveState(env, state);
  return json({ ok: true, devices: state.subs.length }, 200, cors);
}

async function unsubscribe(request, env, cors) {
  const { endpoint } = await readJson(request);
  const state = await loadState(env);
  state.subs = state.subs.filter((x) => x.endpoint !== endpoint);
  await saveState(env, state);
  return json({ ok: true, devices: state.subs.length }, 200, cors);
}

/* ───────────── bookings ───────────── */

const str = (v, max) => String(v ?? '').trim().slice(0, max);

export function cleanBooking(b) {
  const hour = Number(b?.hour);
  const hours = Number(b?.hours);
  const booking = {
    id: str(b?.id, 64).replace(/[^\w.-]/g, ''),
    venueId: str(b?.venueId, 64),
    venueName: str(b?.venueName, 80),
    court: str(b?.court, 40),
    date: str(b?.date, 10),
    hour,
    hours,
    address: str(b?.address, 160),
    note: str(b?.note, 200),
  };
  if (!booking.id || !booking.venueName) throw httpError(400, 'booking needs id and venueName');
  if (!isValidDate(booking.date)) throw httpError(400, 'booking.date must be YYYY-MM-DD');
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw httpError(400, 'booking.hour must be 0–23');
  if (!Number.isInteger(hours) || hours < 1 || hours > 6) throw httpError(400, 'booking.hours must be 1–6');
  return booking;
}

async function putBooking(request, env, cors) {
  const body = await readJson(request);
  const booking = cleanBooking(body.booking);
  const state = await loadState(env);
  const prev = state.bookings.find((x) => x.id === booking.id);
  booking.reminders = mergePlan(planReminders(booking), prev?.reminders);
  booking.updatedAt = Date.now();
  state.bookings = state.bookings.filter((x) => x.id !== booking.id);
  state.bookings.push(booking);
  state.bookings.sort((a, b) => `${a.date}${String(a.hour).padStart(2, '0')}`.localeCompare(`${b.date}${String(b.hour).padStart(2, '0')}`));
  state.bookings = state.bookings.slice(-60);
  await saveState(env, state);
  return json({ ok: true, booking, devices: state.subs.length }, 200, cors);
}

async function deleteBooking(id, env, cors) {
  const state = await loadState(env);
  const before = state.bookings.length;
  state.bookings = state.bookings.filter((x) => x.id !== id);
  if (state.bookings.length !== before) await saveState(env, state);
  return json({ ok: true, removed: before - state.bookings.length }, 200, cors);
}

/* ───────────── push ───────────── */

async function pushToAll(env, state, message, fetchImpl) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) throw httpError(503, 'VAPID keys not set');
  const vapid = await importVapid(env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY);
  const subject = env.VAPID_SUBJECT || 'mailto:court-wang@example.com';
  let delivered = 0;
  const results = [];
  for (const s of state.subs) {
    let r;
    try {
      r = await sendPush(s, message, { vapid, subject, fetchImpl });
    } catch (err) {
      r = { ok: false, status: 0, gone: false, detail: String(err.message || err) };
    }
    results.push({ status: r.status, ok: r.ok });
    if (r.ok) delivered++;
    if (r.gone) s.gone = true;
  }
  const dead = state.subs.some((s) => s.gone);
  state.subs = state.subs.filter((s) => !s.gone);
  return { delivered, results, pruned: dead };
}

async function testPush(env, cors) {
  const state = await loadState(env);
  if (!state.subs.length) throw httpError(409, 'no device subscribed yet');
  const r = await pushToAll(env, state, {
    title: 'แจ้งเตือนใช้ได้แล้ว',
    body: 'คอร์ทว่างจะเตือนก่อนเวลาจอง 1 วัน และ 3 ชม.',
    tag: 'test',
    url: './#settings',
  });
  if (r.pruned) await saveState(env, state);
  return json({ ok: r.delivered > 0, delivered: r.delivered, results: r.results }, 200, cors);
}

/** Cron job: send due reminders, drop old bookings. Exported for tests. */
export async function runReminders(env, now = Date.now(), fetchImpl = fetch) {
  const state = await loadState(env);
  let changed = false;

  for (const b of state.bookings) {
    for (const r of b.reminders || []) {
      if (!r.sentAt && !r.skipped && now - r.at > GRACE_MS) {
        r.skipped = true;
        r.reason = 'late';
        changed = true;
      }
    }
  }

  const due = dueReminders(state.bookings, now);
  let sent = 0;
  if (due.length && state.subs.length) {
    for (const { booking, reminder } of due) {
      const r = await pushToAll(env, state, reminderMessage(booking, reminder.key), fetchImpl);
      if (r.pruned) changed = true;
      if (r.delivered > 0) {
        reminder.sentAt = now;
        sent++;
      } else {
        reminder.tries = (reminder.tries || 0) + 1;
        if (reminder.tries >= 6) {
          reminder.skipped = true;
          reminder.reason = 'undeliverable';
        }
      }
      changed = true;
    }
  }

  const kept = state.bookings.filter((b) => endMs(b) > now - 3 * 86400000);
  if (kept.length !== state.bookings.length) {
    state.bookings = kept;
    changed = true;
  }
  if (changed) await saveState(env, state);
  return { due: due.length, sent, devices: state.subs.length };
}
