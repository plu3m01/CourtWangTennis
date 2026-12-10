import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bkkDate, bkkToUtcMs, addDays, dow, hh, fmtRange, fmtDateShort, fmtDateLong, relDay, countdown, isValidDate, parseClock } from '../shared/time.js';
import { freeCourts, nextFree, toRuns, openState, distanceKm } from '../shared/slots.js';
import { fillUrl, lineOaUrl, telUrl, bookingText, bookingActions, directionsUrl, askText, askAction } from '../shared/links.js';
import { parseReply } from '../shared/chatparse.js';
import { buildIcs, foldLine } from '../shared/ics.js';
import { planReminders, mergePlan, dueReminders, reminderMessage, GRACE_MS } from '../shared/reminders.js';
import { CATALOG, HOME } from '../shared/courts.js';

test('Bangkok dates and times', () => {
  // 2026-12-11 17:30 UTC = 2026-12-12 00:30 Bangkok
  assert.equal(bkkDate(Date.UTC(2026, 11, 11, 17, 30)), '2026-12-12');
  assert.equal(bkkToUtcMs('2026-12-12', 18), Date.UTC(2026, 11, 12, 11));
  assert.equal(bkkToUtcMs('2026-12-12', 25), Date.UTC(2026, 11, 12, 18));
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(dow('2026-12-12'), 6);
  assert.equal(hh(18), '18:00');
  assert.equal(hh(25), '01:00');
  assert.equal(fmtRange(23, 2), '23:00–01:00');
  assert.equal(fmtDateShort('2026-12-12'), 'ส. 12 ธ.ค.');
  assert.equal(fmtDateLong('2026-12-12'), 'วันเสาร์ที่ 12 ธ.ค.');
  assert.equal(relDay('2026-12-11', '2026-12-10'), 'พรุ่งนี้');
  assert.equal(countdown(Date.UTC(2026, 0, 2, 5), Date.UTC(2026, 0, 1, 0)), 'อีก 1 วัน 5 ชม.');
  assert.equal(countdown(1000, 2000), 'เริ่มแล้ว');
  assert.ok(isValidDate('2026-02-28') && !isValidDate('2026-02-30') && !isValidDate('12/12/2026'));
  assert.equal(parseClock('06:30:00'), 6.5);
});

test('window availability on the same court', () => {
  const day = { courts: [{ name: 'A', free: [6, 7, 18, 21, 22] }, { name: 'B', free: [18, 19, 20] }, { name: 'C', free: [18, 19], uncertain: true }] };
  assert.deepEqual(freeCourts(day, 18, 2).map((c) => c.name), ['B']);
  assert.deepEqual(freeCourts(day, 18, 1).map((c) => c.name), ['A', 'B']);
  assert.deepEqual(nextFree(day, 19, 2), { start: 19, courts: [day.courts[1]] });
  assert.deepEqual(nextFree(day, 20, 2)?.start, 21);
  assert.equal(nextFree(day, 22, 2), null);
  assert.deepEqual(toRuns([22, 6, 7, 21, 8]), [[6, 9], [21, 23]]);
});

test('opening hours per weekday', () => {
  const goat = CATALOG.find((v) => v.id === 'goat57');
  assert.equal(openState(goat, '2026-12-12', 23, 1), 'open'); // Saturday till midnight
  assert.equal(openState(goat, '2026-12-13', 23, 1), 'closed'); // Sunday closes 23:00
  assert.equal(openState(goat, '2026-12-13', 22, 2), 'partial');
  const momo = CATALOG.find((v) => v.id === 'momo');
  assert.equal(openState(momo, '2026-12-13', 23, 3), 'open'); // open till 02:00
});

test('catalog is sane and Wongwian Yai distances look right', () => {
  const ids = new Set();
  for (const v of CATALOG) {
    assert.ok(!ids.has(v.id), `duplicate ${v.id}`);
    ids.add(v.id);
    assert.equal(v.hours.length, 7, v.id);
    assert.ok(Math.abs(v.lat - 13.72) < 0.2 && Math.abs(v.lng - 100.49) < 0.2, v.id);
  }
  const hatch = CATALOG.find((v) => v.id === 'hatch');
  const km = distanceKm(HOME, hatch);
  assert.ok(km > 3 && km < 4.2, `hatch ${km}`);
});

test('deep links carry the date and the message', () => {
  const ctx = { date: '2026-12-12', hour: 18, hours: 2, polite: 'ครับ' };
  assert.equal(fillUrl('https://x.test/a?date={date}&t={time}', ctx), 'https://x.test/a?date=2026-12-12&t=18%3A00');
  const text = bookingText(ctx);
  assert.equal(text, 'สวัสดีครับ ขอจองคอร์ทเทนนิส วันเสาร์ที่ 12 ธ.ค. เวลา 18:00–20:00 (2 ชม.) ว่างไหมครับ');
  const line = lineOaUrl('momotennisclub', text);
  assert.ok(line.startsWith('https://line.me/R/oaMessage/%40momotennisclub/?'));
  assert.equal(decodeURIComponent(line.split('/?')[1]), text);
  assert.equal(telUrl('02-412-4000', '205'), 'tel:024124000,205');

  const momo = CATALOG.find((v) => v.id === 'momo');
  const actions = bookingActions(momo, ctx);
  assert.deepEqual(actions.map((a) => a.kind), ['web', 'line', 'phone']);
  assert.equal(actions[0].label, 'จองใน OnCourt');
  const haus = CATALOG.find((v) => v.id === 'court-haus');
  assert.equal(bookingActions(haus, ctx)[0].url, 'https://liff.line.me/2012514429-XW7UPDMQ');
  const goat = CATALOG.find((v) => v.id === 'goat57');
  assert.equal(bookingActions(goat, ctx)[0].url, 'https://goat57tennisclub.com/availability/court?date=2026-12-12');
  assert.match(directionsUrl(momo), /destination=13\.693,100\.486&destination_place_id=/);
});

test('ics: UTC times, two alarms, CRLF and 75-octet folding', () => {
  const ics = buildIcs({
    id: 'b1', venueName: 'Momo Tennis Club', court: 'คอร์ทชมพู', date: '2026-12-12', hour: 18, hours: 2,
    note: 'จองผ่าน LINE; จ่ายหน้างาน, ใช้ชื่อ ปลื้ม', address: '778 ถ. ราษฎร์บูรณะ แขวงบางปะกอก เขตราษฎร์บูรณะ กรุงเทพมหานคร 10140',
  }, { now: Date.UTC(2026, 11, 10) });
  assert.ok(ics.includes('DTSTART:20261212T110000Z'));
  assert.ok(ics.includes('DTEND:20261212T130000Z'));
  assert.ok(ics.includes('TRIGGER:-P1D'));
  assert.ok(ics.includes('TRIGGER:-PT3H'));
  const lines = ics.split('\r\n');
  assert.equal(lines.at(-1), '');
  for (const l of lines) assert.ok(new TextEncoder().encode(l).length <= 75, `too long: ${l}`);
  const unfolded = ics.replace(/\r\n /g, '');
  assert.ok(unfolded.includes('DESCRIPTION:ส. 12 ธ.ค. 18:00–20:00\\nจองผ่าน LINE\\; จ่ายหน้างาน\\, ใช้ชื่อ ปลื้ม'));
  assert.ok(!ics.includes('\n\n'));
  assert.equal(foldLine('abc'), 'abc');
});

test('reminders: 1 day and 3 hours before, skip the past, never twice', () => {
  const b = { id: 'x', venueName: 'Hatch Tennis Club', court: 'Court 2', date: '2026-12-12', hour: 18, hours: 2 };
  const start = Date.UTC(2026, 11, 12, 11);
  const plan = planReminders(b, Date.UTC(2026, 11, 10));
  assert.deepEqual(plan.map((r) => [r.key, r.at, r.skipped]), [['1d', start - 86400000, false], ['3h', start - 3 * 3600000, false]]);

  const late = planReminders(b, start - 5 * 3600000);
  assert.deepEqual(late.map((r) => r.skipped), [true, false]);

  const merged = mergePlan(plan, [{ key: '1d', at: start - 86400000, sentAt: 123 }]);
  assert.equal(merged[0].sentAt, 123);
  assert.equal(merged[1].sentAt, undefined);

  const booking = { ...b, reminders: merged };
  assert.deepEqual(dueReminders([booking], start - 3 * 3600000 + 60000).map((d) => d.reminder.key), ['3h']);
  assert.deepEqual(dueReminders([booking], start - 3 * 3600000 - 1), []);
  assert.deepEqual(dueReminders([booking], start - 3 * 3600000 + GRACE_MS + 1), []);

  const msg = reminderMessage(b, '1d');
  assert.equal(msg.title, 'พรุ่งนี้ตีเทนนิส 18:00');
  assert.equal(msg.body, 'Hatch Tennis Club Court 2\nส. 12 ธ.ค. 18:00–20:00');
});

test('asking a LINE venue: question text, deep link, and the parser ignores our own question', () => {
  const q = askText({ date: '2026-12-12', from: 17, to: 22, polite: 'ค่ะ' });
  assert.equal(q, 'สวัสดีค่ะ ขอเช็คคอร์ทว่าง วันเสาร์ที่ 12 ธ.ค. ช่วง 17:00–22:00 มีว่างช่วงไหนบ้างค่ะ');
  const momo = CATALOG.find((v) => v.id === 'momo');
  const a = askAction(momo, { date: '2026-12-12', from: 17, to: 24, polite: 'ครับ' });
  assert.equal(a.kind, 'line');
  assert.match(decodeURIComponent(a.url), /ช่วง 17:00–24:00/);
  const dk = CATALOG.find((v) => v.id === 'dk-daokhanong');
  assert.equal(askAction(dk, { date: '2026-12-12', from: 17, to: 22 }).kind, 'phone');
  const r = parseReply(`${q}\nว่าง 19.00-21.00 ค่ะ`, { open: 6, close: 26, askFrom: 17, askTo: 22 });
  assert.deepEqual(r.free, [19, 20]);
});
