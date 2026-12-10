import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as devalue from 'devalue';
import { fetchHatch, fetchReservationSystem, unflatten } from '../worker/src/adapters.js';

const jsonResponse = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });

/* ── Hatch: shapes copied from the live API (Dec 2026) ── */
const HATCH_COURTS = [1, 2, 3].map((id) => ({
  name: id === 2 ? 'Court 2 ' : `Court ${id}`, surface_type: 'hard', hourly_rate_thb: '550.00',
  opening_time: '06:00:00', closing_time: '23:00:00', slot_minutes: 60, is_active: true,
  peak_start_time: '16:00:00', peak_end_time: '23:00:00', peak_hourly_rate_thb: '650.00', id,
}));

function hatchFetch(availability) {
  return async (url) => {
    const u = new URL(url);
    if (u.pathname === '/api/courts') return jsonResponse(HATCH_COURTS);
    const m = /^\/api\/courts\/(\d+)\/availability$/.exec(u.pathname);
    if (m) {
      return jsonResponse({
        court_id: Number(m[1]), date: u.searchParams.get('date'), opening_time: '06:00:00', closing_time: '23:00:00',
        slot_minutes: 60, ...availability[m[1]],
      });
    }
    return new Response('nope', { status: 404 });
  };
}

test('hatch: UTC bookings become Bangkok free hours', async () => {
  const day = await fetchHatch({ base: 'https://hatch.test' }, '2026-12-12', hatchFetch({
    // 06:00–21:00 local booked as one long run (the live API returned this shape)
    1: { booked: [{ start: '2026-12-11T23:00:00Z', end: '2026-12-12T00:00:00Z' }, { start: '2026-12-12T00:00:00Z', end: '2026-12-12T14:00:00Z' }], blocks: [] },
    // 11:30–12:30 local → both 11:00 and 12:00 are taken
    2: { booked: [{ start: '2026-12-12T04:30:00Z', end: '2026-12-12T05:30:00Z' }], blocks: [] },
    // a block we can't read → never claim free
    3: { booked: [], blocks: [{ reason: 'maintenance' }] },
  }));
  assert.equal(day.courts.length, 3);
  const [c1, c2, c3] = day.courts;
  assert.equal(c1.name, 'Court 1');
  assert.deepEqual(c1.free, [21, 22]);
  assert.equal(c2.name, 'Court 2');
  assert.ok(!c2.free.includes(11) && !c2.free.includes(12));
  assert.ok(c2.free.includes(10) && c2.free.includes(13));
  assert.equal(c2.free.length, 17 - 2);
  assert.equal(c3.uncertain, true);
  assert.deepEqual(c3.free, []);
  assert.equal(day.open, 6);
  assert.equal(day.close, 23);
});

test('hatch: upstream failure throws (worker reports it, never guesses)', async () => {
  await assert.rejects(fetchHatch({ base: 'https://hatch.test' }, '2026-12-12', async () => new Response('', { status: 502 })));
});

/* ── Reservation System (GOAT57): SvelteKit + devalue ── */
function goatPayload({ holidays = [] } = {}) {
  const sched = (dayOfWeek, endTime) => ({ timeSlots: [{ startTime: '06:00', endTime }], dayOfWeek, isOpen: true });
  const data = {
    type: 'court',
    date: '2026-12-12',
    items: [
      { id: 'BT-MGJFQJ9W', name: 'Court 1', type: 'court', description: 'ITF Standard Surface', ratePerHour: 600, rateSchedule: [], size: undefined },
      { id: 'BT-MQMQC9PL', name: 'Court 2', type: 'court', description: 'ITF Standard Surface', ratePerHour: 600, rateSchedule: [], size: undefined },
    ],
    itemsError: null,
    bookings: [
      { items: [{ itemId: 'BT-MQMQC9PL', bookingDate: '2026-12-12', startTime: '17:00', endTime: '18:00' }] },
      { items: [{ itemId: 'BT-MQMQC9PL', bookingDate: '2026-12-12', startTime: '19:00', endTime: '20:00' }, { itemId: 'BT-MQMQC9PL', bookingDate: '2026-12-12', startTime: '20:00', endTime: '21:00' }] },
      { items: [{ itemId: 'BT-MGJFQJ9W', bookingDate: '2026-12-12', startTime: '22:00', endTime: '00:00' }] },
    ],
    bookingsError: null,
    serviceError: null,
    businessHoursConfig: {
      bufferBetweenBookingsMinutes: 0, defaultSlotDurationMinutes: 60, id: 'default', name: 'Business Hours', timezone: 'Asia/Bangkok',
      weeklySchedule: [sched(0, '23:00'), sched(1, '23:00'), sched(2, '23:00'), sched(3, '23:00'), sched(4, '23:00'), sched(5, '00:00'), sched(6, '00:00')],
    },
    holidays,
    windowConfig: null,
    initialItemId: null,
  };
  return {
    type: 'data',
    nodes: [null, { type: 'data', data: JSON.parse(devalue.stringify({ user: null })), uses: {} }, { type: 'data', data: JSON.parse(devalue.stringify(data)), uses: {} }],
  };
}

test('devalue pools are rebuilt exactly', () => {
  const value = { a: 1, list: ['x', { y: null, z: [true, 2.5] }], shared: 'Court 1', again: 'Court 1', when: new Date('2026-12-12T00:00:00Z') };
  const back = unflatten(JSON.parse(devalue.stringify(value)));
  assert.deepEqual(back, { ...value, when: '2026-12-12T00:00:00.000Z' });
});

test('reservation system: Saturday open till midnight, bookings removed per court', async () => {
  const day = await fetchReservationSystem({ base: 'https://goat.test', itemType: 'court' }, '2026-12-12', async (url) => {
    assert.equal(new URL(url).pathname, '/availability/court/__data.json');
    return jsonResponse(goatPayload());
  });
  const [c1, c2] = day.courts;
  assert.equal(day.open, 6);
  assert.equal(day.close, 24);
  assert.ok(c1.free.includes(21) && !c1.free.includes(22) && !c1.free.includes(23));
  assert.ok(!c2.free.includes(17) && c2.free.includes(18) && !c2.free.includes(19) && !c2.free.includes(20) && c2.free.includes(23));
  assert.equal(c1.free.length, 18 - 2);
});

test('reservation system: closed holiday → nothing free; modified hours respected', async () => {
  const closed = await fetchReservationSystem({ base: 'https://goat.test' }, '2026-12-12', async () => jsonResponse(goatPayload({
    holidays: [{ date: '2026-12-12', type: 'closed', name: 'x', isRecurringYearly: false }],
  })));
  assert.ok(closed.courts.every((c) => c.free.length === 0));

  const short = await fetchReservationSystem({ base: 'https://goat.test' }, '2026-12-12', async () => jsonResponse(goatPayload({
    holidays: [{ date: '2025-12-12', type: 'modified', isRecurringYearly: true, modifiedHours: [{ startTime: '10:00', endTime: '18:00' }] }],
  })));
  assert.deepEqual(short.courts[0].free, [10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual(short.courts[1].free, [10, 11, 12, 13, 14, 15, 16]);
});
