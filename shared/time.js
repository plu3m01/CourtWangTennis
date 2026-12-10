// Bangkok time helpers (UTC+7, no DST). Pure functions: used by the app and the worker.
export const TZ_OFFSET_MS = 7 * 3600 * 1000;

const WD_SHORT = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'];
const WD_LONG = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
const MON_SHORT = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

/** 'YYYY-MM-DD' of the Bangkok calendar day containing `ms`. */
export function bkkDate(ms = Date.now()) {
  return new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

/** Bangkok wall-clock hour as a float, e.g. 18.5 for 18:30. */
export function bkkHourFloat(ms = Date.now()) {
  const d = new Date(ms + TZ_OFFSET_MS);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

export function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

function parts(date) {
  const [y, m, d] = date.split('-').map(Number);
  return { y, m, d };
}

export function addDays(date, n) {
  const { y, m, d } = parts(date);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday */
export function dow(date) {
  const { y, m, d } = parts(date);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Epoch ms of `date` at Bangkok `hour:minute`. Hours ≥ 24 roll into the next day. */
export function bkkToUtcMs(date, hour = 0, minute = 0) {
  const { y, m, d } = parts(date);
  return Date.UTC(y, m - 1, d) + (hour * 60 + minute) * 60000 - TZ_OFFSET_MS;
}

/** 'HH:MM' or 'HH:MM:SS' → hours as float (null if unreadable). */
export function parseClock(s) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(s ?? ''));
  if (!m) return null;
  return Number(m[1]) + Number(m[2]) / 60;
}

/** 18 → '18:00', 25 → '01:00' */
export function hh(h) {
  const whole = Math.floor(h);
  const mins = Math.round((h - whole) * 60);
  return `${String(((whole % 24) + 24) % 24).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

export function fmtRange(start, hours) {
  return `${hh(start)}–${hh(start + hours)}`;
}

/** 'ส. 12 ธ.ค.' */
export function fmtDateShort(date) {
  const { m, d } = parts(date);
  return `${WD_SHORT[dow(date)]} ${d} ${MON_SHORT[m - 1]}`;
}

/** 'วันเสาร์ที่ 12 ธ.ค.' */
export function fmtDateLong(date) {
  const { m, d } = parts(date);
  return `วัน${WD_LONG[dow(date)]}ที่ ${d} ${MON_SHORT[m - 1]}`;
}

export function weekdayShort(date) {
  return WD_SHORT[dow(date)];
}

export function dayOfMonth(date) {
  return parts(date).d;
}

export function monthShort(date) {
  return MON_SHORT[parts(date).m - 1];
}

/** 'วันนี้' / 'พรุ่งนี้' / 'ส. 12 ธ.ค.' */
export function relDay(date, today = bkkDate()) {
  if (date === today) return 'วันนี้';
  if (date === addDays(today, 1)) return 'พรุ่งนี้';
  return fmtDateShort(date);
}

/** Human countdown in Thai: 'อีก 2 วัน 5 ชม.', 'อีก 40 นาที', 'เริ่มแล้ว' */
export function countdown(targetMs, now = Date.now()) {
  const diff = targetMs - now;
  if (diff <= 0) return 'เริ่มแล้ว';
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `อีก ${mins} นาที`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) {
    const rem = mins % 60;
    return rem ? `อีก ${hrs} ชม. ${rem} นาที` : `อีก ${hrs} ชม.`;
  }
  const days = Math.floor(hrs / 24);
  const remH = hrs % 24;
  return remH ? `อีก ${days} วัน ${remH} ชม.` : `อีก ${days} วัน`;
}
