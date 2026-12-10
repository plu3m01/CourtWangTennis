// Availability maths on an hourly grid. A live "day" looks like:
//   { courts: [{ id, name, free: [6, 7, 21, 22], uncertain? }], open, close }
// where free[] are start hours (Bangkok local) of free 1-hour slots.
import { dow } from './time.js';

const span = (start, hours) => Array.from({ length: hours }, (_, i) => start + i);

/** Courts free for every hour of [start, start+hours). */
export function freeCourts(day, start, hours) {
  if (!day?.courts) return [];
  const need = span(start, hours);
  return day.courts.filter((c) => !c.uncertain && need.every((h) => c.free.includes(h)));
}

/** Earliest start ≥ from with some court free for `hours` in a row, or null. */
export function nextFree(day, from, hours) {
  if (!day?.courts?.length) return null;
  const last = Math.max(...day.courts.flatMap((c) => c.free), -1);
  for (let s = from; s + hours - 1 <= last; s++) {
    const courts = freeCourts(day, s, hours);
    if (courts.length) return { start: s, courts };
  }
  return null;
}

/** [6,7,8,21,22] → [[6,9],[21,23]] (half-open ranges) */
export function toRuns(hours) {
  const sorted = [...new Set(hours)].sort((a, b) => a - b);
  const runs = [];
  for (const h of sorted) {
    const last = runs[runs.length - 1];
    if (last && last[1] === h) last[1] = h + 1;
    else runs.push([h, h + 1]);
  }
  return runs;
}

/** Opening hours [open, close] for a venue on a date, or null when closed. */
export function openingFor(venue, date) {
  const h = venue?.hours?.[dow(date)];
  return Array.isArray(h) ? h : null;
}

/**
 * Is the venue open for the whole window?
 * → 'open' | 'partial' | 'closed'
 */
export function openState(venue, date, start, hours) {
  const o = openingFor(venue, date);
  if (!o) return 'closed';
  const [open, close] = o;
  const end = start + hours;
  if (start >= open && end <= close) return 'open';
  if (end <= open || start >= close) return 'closed';
  return 'partial';
}

const R = 6371;
const rad = (d) => (d * Math.PI) / 180;

/** Great-circle distance in km. */
export function distanceKm(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
