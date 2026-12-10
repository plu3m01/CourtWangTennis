// iCalendar (RFC 5545) for one booking, with alarms that iPhone Calendar honours.
import { bkkToUtcMs, fmtRange, fmtDateShort } from './time.js';

const enc = new TextEncoder();

const escText = (s) => String(s ?? '')
  .replace(/\\/g, '\\\\')
  .replace(/\r?\n/g, '\\n')
  .replace(/,/g, '\\,')
  .replace(/;/g, '\\;');

/** Fold at 75 octets without splitting a UTF-8 character (continuation lines start with a space). */
export function foldLine(line) {
  const out = [];
  let cur = '';
  let bytes = 0;
  let limit = 75;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (bytes + b > limit) {
      out.push(cur);
      cur = '';
      bytes = 0;
      limit = 74;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}

const utcStamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

function trigger(minBefore) {
  if (minBefore % 1440 === 0) return `-P${minBefore / 1440}D`;
  if (minBefore % 60 === 0) return `-PT${minBefore / 60}H`;
  return `-PT${minBefore}M`;
}

/**
 * booking: { id, venueName, court, date, hour, hours, address?, note?, url? }
 */
export function buildIcs(booking, { now = Date.now(), alarms = [1440, 180] } = {}) {
  const start = bkkToUtcMs(booking.date, booking.hour);
  const end = start + booking.hours * 3600000;
  const title = `เทนนิส ${booking.venueName}${booking.court ? ` ${booking.court}` : ''}`;
  const when = `${fmtDateShort(booking.date)} ${fmtRange(booking.hour, booking.hours)}`;
  const desc = [when, booking.note].filter(Boolean).join('\n');
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//court-wang//TH',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${String(booking.id).replace(/[^\w.-]/g, '')}@court-wang`,
    `DTSTAMP:${utcStamp(now)}`,
    `DTSTART:${utcStamp(start)}`,
    `DTEND:${utcStamp(end)}`,
    `SUMMARY:${escText(title)}`,
    `DESCRIPTION:${escText(desc)}`,
  ];
  if (booking.address) lines.push(`LOCATION:${escText(booking.address)}`);
  if (booking.url && /^https:\/\//.test(booking.url)) lines.push(`URL:${booking.url}`);
  for (const m of alarms) {
    lines.push(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${escText(`${title} ${when}`)}`,
      `TRIGGER:${trigger(m)}`,
      'END:VALARM',
    );
  }
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return `${lines.map(foldLine).join('\r\n')}\r\n`;
}
