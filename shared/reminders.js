// When to remind, and what the notification says. Shared by the app (preview) and the worker (sending).
import { bkkToUtcMs, fmtDateShort, fmtRange, hh } from './time.js';

export const OFFSETS = [
  { key: '1d', minutes: 1440, label: '1 วันก่อน' },
  { key: '3h', minutes: 180, label: '3 ชม. ก่อน' },
];

// A reminder that should have fired more than this long ago is dropped, not sent late.
export const GRACE_MS = 2 * 3600 * 1000;

export const startMs = (b) => bkkToUtcMs(b.date, b.hour);
export const endMs = (b) => startMs(b) + b.hours * 3600000;

/** [{ key, label, at, skipped }] — skipped when the moment had already passed at `now`. */
export function planReminders(booking, now = Date.now()) {
  const s = startMs(booking);
  return OFFSETS.map((o) => {
    const at = s - o.minutes * 60000;
    return { key: o.key, label: o.label, at, skipped: at <= now };
  });
}

/** Merge a fresh plan with an older one so already-sent reminders are not sent twice. */
export function mergePlan(fresh, previous = []) {
  return fresh.map((r) => {
    const old = previous.find((p) => p.key === r.key && p.at === r.at);
    return old?.sentAt ? { ...r, sentAt: old.sentAt } : r;
  });
}

/** Reminders due at `now`: not sent, not skipped, time reached, still within grace. */
export function dueReminders(bookings, now = Date.now()) {
  const due = [];
  for (const b of bookings) {
    for (const r of b.reminders || []) {
      if (r.sentAt || r.skipped) continue;
      if (r.at <= now && now - r.at <= GRACE_MS) due.push({ booking: b, reminder: r });
    }
  }
  return due;
}

/** Notification payload for the service worker. */
export function reminderMessage(b, key) {
  const where = `${b.venueName}${b.court ? ` ${b.court}` : ''}`;
  const when = `${fmtDateShort(b.date)} ${fmtRange(b.hour, b.hours)}`;
  const title = key === '1d' ? `พรุ่งนี้ตีเทนนิส ${hh(b.hour)}` : `อีก 3 ชม. ตีเทนนิส ${hh(b.hour)}`;
  return {
    title,
    body: `${where}\n${when}`,
    tag: `${b.id}-${key}`,
    url: './#bookings',
  };
}
