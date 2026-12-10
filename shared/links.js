// Deep links to each venue's real booking channel.
import { fmtDateLong, fmtRange, hh } from './time.js';

/** Fill {date} {time} {hours} {end} in a booking URL template. */
export function fillUrl(template, { date, hour, hours }) {
  return String(template)
    .replaceAll('{date}', encodeURIComponent(date))
    .replaceAll('{time}', encodeURIComponent(hh(hour)))
    .replaceAll('{hours}', String(hours))
    .replaceAll('{end}', encodeURIComponent(hh(hour + hours)));
}

/** The message a person would type to the venue. */
export function bookingText({ court, date, hour, hours, polite = 'ครับ' }) {
  const p = polite || '';
  const which = court ? ` ${court}` : '';
  return `สวัสดี${p} ขอจองคอร์ทเทนนิส${which} ${fmtDateLong(date)} เวลา ${fmtRange(hour, hours)} (${hours} ชม.) ว่างไหม${p}`;
}

export function normalizeLineId(id) {
  const s = String(id || '').trim();
  if (!s) return '';
  return s.startsWith('@') ? s : `@${s}`;
}

/** Opens the chat with a LINE Official Account, message already typed in. */
export function lineOaUrl(lineId, text) {
  const id = encodeURIComponent(normalizeLineId(lineId));
  return `https://line.me/R/oaMessage/${id}/${text ? `?${encodeURIComponent(text)}` : ''}`;
}

export function telUrl(phone, ext) {
  const digits = String(phone || '').replace(/[^\d+]/g, '');
  return `tel:${digits}${ext ? `,${String(ext).replace(/\D/g, '')}` : ''}`;
}

export function fmtPhone(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  if (d.length === 9) return `${d.slice(0, 2)}-${d.slice(2, 5)}-${d.slice(5)}`;
  return phone;
}

export function mapsUrl(v) {
  const q = encodeURIComponent(v.name);
  return v.placeId
    ? `https://www.google.com/maps/search/?api=1&query=${q}&query_place_id=${encodeURIComponent(v.placeId)}`
    : `https://www.google.com/maps/search/?api=1&query=${v.lat},${v.lng}`;
}

export function directionsUrl(v) {
  const base = `https://www.google.com/maps/dir/?api=1&destination=${v.lat},${v.lng}`;
  return v.placeId ? `${base}&destination_place_id=${encodeURIComponent(v.placeId)}` : base;
}

/**
 * Booking channels for a venue, best first.
 * Each: { kind: 'web'|'line'|'lineUrl'|'phone', label, url, copy? }
 */
export function bookingActions(venue, ctx) {
  const b = venue.booking || {};
  const text = bookingText(ctx);
  const out = [];
  if (b.web) out.push({ kind: 'web', label: b.webLabel || 'จองบนเว็บ', url: fillUrl(b.web, ctx) });
  if (b.line) out.push({ kind: 'line', label: 'ทัก LINE จอง', url: lineOaUrl(b.line, text) });
  else if (b.lineUrl) out.push({ kind: 'lineUrl', label: 'เปิด LINE สนาม', url: b.lineUrl, copy: text });
  if (b.phone) out.push({ kind: 'phone', label: 'โทรจอง', url: telUrl(b.phone, b.phoneExt), detail: fmtPhone(b.phone) });
  return out;
}

/** The question that gets a useful answer: a window around the time you want, "which hours are free?" */
export function askText({ date, from, to, polite = 'ครับ' }) {
  const p = polite || '';
  const end = to === 24 ? '24:00' : hh(to);
  return `สวัสดี${p} ขอเช็คคอร์ทว่าง ${fmtDateLong(date)} ช่วง ${hh(from)}–${end} มีว่างช่วงไหนบ้าง${p}`;
}

/** How to ask a venue for its free hours: LINE chat with the question typed in, else a call. */
export function askAction(venue, ctx) {
  const b = venue.booking || {};
  const text = askText(ctx);
  if (b.line) return { kind: 'line', label: 'ถามคิวทาง LINE', url: lineOaUrl(b.line, text) };
  if (b.lineUrl) return { kind: 'lineUrl', label: 'ถามคิวทาง LINE', url: b.lineUrl, copy: text };
  if (b.phone) return { kind: 'phone', label: 'โทรถามคิว', url: telUrl(b.phone, b.phoneExt) };
  return null;
}

/** Venues whose booking system we can open but not read: look at the real queue there, then note it. */
export function peekAction(venue, ctx) {
  const b = venue.booking || {};
  if (!b.web || venue.live) return null;
  return { kind: 'web', label: b.peekLabel || 'ดูคิวในระบบจอง', url: fillUrl(b.web, ctx) };
}
