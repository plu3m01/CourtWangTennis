// Read live availability from venues whose booking systems publish it.
// Every adapter returns the same shape:
//   { courts: [{ id, name, free: [startHour…], uncertain }], open, close }
// Hours are Bangkok local, whole hours; a court-hour is free only if nothing overlaps it.
import { bkkToUtcMs, dow, parseClock } from '../../shared/time.js';

const UA = 'court-wang/1.0 (personal court finder; cached, low rate)';

async function getJson(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { Accept: 'application/json', 'User-Agent': UA } });
  if (!res.ok) throw new Error(`upstream ${res.status}`);
  return res.json();
}

const overlaps = (intervals, h) => intervals.some(([s, e]) => s < h + 1 && e > h);

function hoursBetween(open, close) {
  const out = [];
  for (let h = Math.ceil(open); h + 1 <= close; h++) out.push(h);
  return out;
}

/* ───────────── Hatch Tennis Club (bespoke public JSON API) ─────────────
   GET /api/courts                          → [{ id, name, is_active, opening_time, closing_time, … }]
   GET /api/courts/:id/availability?date=   → { opening_time, closing_time, slot_minutes,
                                                booked: [{ start, end }], blocks: [...] }   (UTC ISO) */
export async function fetchHatch(source, date, fetchImpl = fetch) {
  const list = await getJson(`${source.base}/api/courts`, fetchImpl);
  const courts = (Array.isArray(list) ? list : []).filter((c) => c && c.is_active !== false);
  const midnight = bkkToUtcMs(date, 0);

  const rows = await Promise.all(courts.map(async (c) => {
    const av = await getJson(`${source.base}/api/courts/${encodeURIComponent(c.id)}/availability?date=${date}`, fetchImpl);
    const open = parseClock(av.opening_time ?? c.opening_time) ?? 6;
    let close = parseClock(av.closing_time ?? c.closing_time) ?? 23;
    if (close <= open) close += 24;

    const busy = [];
    let uncertain = false;
    for (const b of [...(av.booked || []), ...(av.blocks || [])]) {
      const s = Date.parse(b?.start ?? b?.start_time);
      const e = Date.parse(b?.end ?? b?.end_time);
      if (Number.isNaN(s) || Number.isNaN(e)) {
        uncertain = true; // a block we cannot read: never claim the court is free
        continue;
      }
      busy.push([(s - midnight) / 3600000, (e - midnight) / 3600000]);
    }
    const free = uncertain ? [] : hoursBetween(open, close).filter((h) => !overlaps(busy, h));
    return { id: String(c.id), name: String(c.name ?? `Court ${c.id}`).trim(), free, uncertain, open, close };
  }));

  return finish(rows);
}

/* ───────────── "Reservation System" (SvelteKit; GOAT57 runs on it) ─────────────
   GET /availability/<type>/__data.json?date=  → SvelteKit payload; each node's data is a
   devalue pool (values reference each other by index). Times are already Bangkok local. */

/** Rebuild plain JS from a devalue pool. */
export function unflatten(pool) {
  const seen = new Map();
  const special = { '-1': undefined, '-2': undefined, '-3': NaN, '-4': Infinity, '-5': -Infinity, '-6': -0 };
  const resolve = (i) => {
    if (typeof i !== 'number') return i;
    if (i < 0) return special[String(i)];
    if (seen.has(i)) return seen.get(i);
    const v = pool[i];
    if (v === null || typeof v !== 'object') {
      seen.set(i, v);
      return v;
    }
    if (Array.isArray(v)) {
      if (typeof v[0] === 'string') {
        // typed value: ['Date', iso] / ['Set', …] / ['Map', k, v, …] / ['null', key, idx, …]
        const [tag, ...rest] = v;
        let out = null;
        if (tag === 'Date') out = rest[0];
        else if (tag === 'Set') out = rest.map(resolve);
        else if (tag === 'Map' || tag === 'null') {
          out = {};
          for (let k = 0; k + 1 < rest.length; k += 2) {
            out[tag === 'Map' ? String(resolve(rest[k])) : rest[k]] = resolve(rest[k + 1]);
          }
        } else if (tag === 'BigInt') out = Number(rest[0]);
        seen.set(i, out);
        return out;
      }
      const arr = [];
      seen.set(i, arr);
      for (const x of v) arr.push(resolve(x));
      return arr;
    }
    const obj = {};
    seen.set(i, obj);
    for (const [k, x] of Object.entries(v)) obj[k] = resolve(x);
    return obj;
  };
  return resolve(0);
}

export async function fetchReservationSystem(source, date, fetchImpl = fetch) {
  const type = source.itemType || 'court';
  const json = await getJson(`${source.base}/availability/${type}/__data.json?date=${date}`, fetchImpl);
  const node = (json.nodes || []).find((n) => n?.type === 'data' && n.data?.[0] && typeof n.data[0] === 'object'
    && !Array.isArray(n.data[0]) && 'items' in n.data[0]);
  if (!node) throw new Error('no availability data in payload');
  const d = unflatten(node.data);

  const cfg = d.businessHoursConfig || {};
  const buffer = (cfg.bufferBetweenBookingsMinutes ?? 0) / 60;
  const md = date.slice(5);
  const holiday = (d.holidays || []).find((h) => h && !h.deletedAt
    && (h.date === date || (h.isRecurringYearly && String(h.date).slice(5) === md)));

  let windows;
  if (holiday?.type === 'closed') windows = [];
  else if (holiday?.type === 'modified') windows = holiday.modifiedHours || [];
  else {
    const day = (cfg.weeklySchedule || []).find((w) => w.dayOfWeek === dow(date));
    windows = !day ? [{ startTime: '06:00', endTime: '23:00' }] : day.isOpen === false ? [] : (day.timeSlots || []);
  }
  const openHours = new Set();
  let open = Infinity;
  let close = -Infinity;
  for (const w of windows) {
    const s = parseClock(w.startTime);
    let e = parseClock(w.endTime);
    if (s == null || e == null) continue;
    if (e <= s) e += 24; // '00:00' closing = midnight
    for (const h of hoursBetween(s, e)) openHours.add(h);
    open = Math.min(open, s);
    close = Math.max(close, e);
  }

  const busyBy = new Map();
  for (const bk of d.bookings || []) {
    for (const it of bk?.items || []) {
      if (it.bookingDate && it.bookingDate !== date) continue;
      const s = parseClock(it.startTime);
      let e = parseClock(it.endTime);
      if (s == null || e == null) continue;
      if (e <= s) e += 24;
      if (!busyBy.has(it.itemId)) busyBy.set(it.itemId, []);
      busyBy.get(it.itemId).push([s - buffer, e + buffer]);
    }
  }

  const rows = (d.items || [])
    .filter((c) => c && (!c.type || c.type === type))
    .map((c) => {
      const busy = busyBy.get(c.id) || [];
      const free = [...openHours].sort((a, b) => a - b).filter((h) => !overlaps(busy, h));
      return { id: String(c.id), name: String(c.name ?? c.id).trim(), free, uncertain: false, open, close };
    });
  return finish(rows, open, close);
}

function finish(rows, open, close) {
  const opens = rows.map((r) => r.open).filter(Number.isFinite);
  const closes = rows.map((r) => r.close).filter(Number.isFinite);
  return {
    courts: rows.map(({ id, name, free, uncertain }) => ({ id, name, free, uncertain })),
    open: Number.isFinite(open) ? open : (opens.length ? Math.min(...opens) : null),
    close: Number.isFinite(close) ? close : (closes.length ? Math.max(...closes) : null),
  };
}

export const ADAPTERS = {
  hatch: fetchHatch,
  reservationSystem: fetchReservationSystem,
};
