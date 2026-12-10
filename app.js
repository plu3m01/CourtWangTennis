// คอร์ทว่าง — find a free tennis court near BTS Wongwian Yai, jump to its real booking screen,
// and get reminded 1 day and 3 hours before you play.
import { CONFIG } from './config.js';
import { CATALOG, HOME } from './shared/courts.js';
import {
  bkkDate, bkkHourFloat, addDays, hh, fmtRange, fmtDateShort, fmtDateLong, relDay,
  weekdayShort, dayOfMonth, monthShort, countdown, isValidDate,
} from './shared/time.js';
import { freeCourts, nextFree, toRuns, openingFor, openState, distanceKm } from './shared/slots.js';
import { bookingActions, bookingText, askAction, peekAction, directionsUrl, mapsUrl, fmtPhone, normalizeLineId } from './shared/links.js';
import { parseReply } from './shared/chatparse.js';
import { buildIcs } from './shared/ics.js';
import { planReminders, startMs, endMs } from './shared/reminders.js';

/* ───────────── constants & storage ───────────── */

const AXIS = [6, 24];
const SPAN = AXIS[1] - AXIS[0];
const DAYS_AHEAD = 14;
const LIVE_FRESH_MS = 45_000;
const REFRESH_MS = 60_000;
const K = {
  settings: 'cw.settings.v1',
  bookings: 'cw.bookings.v1',
  intent: 'cw.intent.v1',
  sel: 'cw.sel.v1',
  hideInstall: 'cw.hideInstall.v1',
  tomb: 'cw.tomb.v1',
  reports: 'cw.reports.v1',
  asks: 'cw.asks.v1',
};

const view = document.getElementById('view');
const sheetRoot = document.getElementById('sheet-root');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function load(key, fallback, store = localStorage) {
  try {
    const raw = store.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}
function save(key, value, store = localStorage) {
  try {
    store.setItem(key, JSON.stringify(value));
  } catch { /* storage full or blocked: app keeps working in memory */ }
}
function forget(key) {
  try { localStorage.removeItem(key); } catch { /* ignore */ }
}

const settings = {
  workerUrl: '', token: '', polite: 'ครับ', origin: null, sort: 'near',
  indoorOnly: false, hideAuto: false, overrides: {}, custom: [],
  ...load(K.settings, {}),
};
const saveSettings = () => save(K.settings, settings);
let bookings = load(K.bookings, []);

/* What venues told us in LINE: reports[venueId][date] = { free, busy, at, text }. Asks waiting for a reply. */
let reports = load(K.reports, {});
let asks = load(K.asks, []);
const REPORT_STALE_MIN = 180;
const ASK_OPEN_MS = 6 * 3600000;
const reportFor = (id, date) => reports[id]?.[date] || null;
function saveReports() {
  const keep = addDays(bkkDate(), -1);
  for (const id of Object.keys(reports)) {
    for (const d of Object.keys(reports[id])) if (d < keep) delete reports[id][d];
    if (!Object.keys(reports[id]).length) delete reports[id];
  }
  save(K.reports, reports);
}
function setReport(id, date, rep) {
  (reports[id] ||= {})[date] = rep;
  saveReports();
}
function clearReport(id, date) {
  if (reports[id]) delete reports[id][date];
  saveReports();
}
const openAsks = () => asks.filter((a) => Date.now() - a.at < ASK_OPEN_MS && !((reportFor(a.venueId, a.date)?.at || 0) > a.at));
function addAsk(a) {
  asks = [...asks.filter((x) => !(x.venueId === a.venueId && x.date === a.date)), a].slice(-6);
  save(K.asks, asks);
}
function dropAsk(venueId, date) {
  asks = asks.filter((x) => !(x.venueId === venueId && (!date || x.date === date)));
  save(K.asks, asks);
}
const saveBookings = () => save(K.bookings, bookings);
const workerUrl = () => String(settings.workerUrl || CONFIG.WORKER_URL || '').trim().replace(/\/+$/, '');

const S = {
  tab: 'search',
  date: null,
  hour: 18,
  hours: 2,
  avail: {}, // date → { venues, fetchedAt, loading, error }
  reg: null, // service worker registration
  vapidKey: null,
  health: null,
  push: 'unknown',
};

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.navigator.standalone === true || Boolean(window.matchMedia?.('(display-mode: standalone)').matches);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`).replace(/[^\w-]/g, '');

function b64url(str) {
  let s = '';
  for (const b of new TextEncoder().encode(str)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(str) {
  const t = String(str).trim().replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
const b64ToBytes = (str) => Uint8Array.from(atob(str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4)), (c) => c.charCodeAt(0));

/* ───────────── icons (inline, stroke = currentColor) ───────────── */

const ICON = {
  pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-6.5-6.1-6.5-11A6.5 6.5 0 0 1 18.5 10c0 4.9-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/></svg>',
  left: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>',
  right: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>',
  nav: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 4L4 11l7 2 2 7z"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  cal: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>',
};

/* ───────────── venues ───────────── */

function withOverride(v) {
  const o = settings.overrides[v.id];
  if (!o) return v;
  const booking = { ...v.booking };
  if (o.web) booking.web = o.web;
  if (o.phone) booking.phone = o.phone.replace(/[^\d+]/g, '');
  if (o.line) {
    booking.line = normalizeLineId(o.line);
    delete booking.lineUrl;
  }
  return { ...v, booking };
}
function allVenues() {
  return [...CATALOG, ...settings.custom.map((c) => ({ ...c, custom: true }))].map(withOverride);
}
const venueById = (id) => allVenues().find((v) => v.id === id);
const origin = () => settings.origin || HOME;
const originLabel = () => (settings.origin ? 'ใกล้ตำแหน่งของคุณ' : `ใกล้ ${HOME.label}`);

/* ───────────── selection ───────────── */

const maxStart = () => AXIS[1] - S.hours;
const clampStart = (h) => Math.max(AXIS[0], Math.min(maxStart(), Math.round(h)));

function initSelection() {
  const today = bkkDate();
  const saved = load(K.sel, null, sessionStorage);
  if (saved && isValidDate(saved.date) && saved.date >= today && saved.date <= addDays(today, DAYS_AHEAD - 1)) {
    S.date = saved.date;
    S.hours = [1, 2, 3].includes(saved.hours) ? saved.hours : 2;
    S.hour = clampStart(Number(saved.hour) || 18);
    return;
  }
  const now = bkkHourFloat();
  S.date = today;
  S.hour = now < 17 ? 18 : Math.ceil(now);
  if (S.hour > maxStart()) {
    S.date = addDays(today, 1);
    S.hour = 18;
  }
  S.hour = clampStart(S.hour);
}
const persistSel = () => save(K.sel, { date: S.date, hour: S.hour, hours: S.hours }, sessionStorage);

/* ───────────── live availability ───────────── */

async function loadAvail(date, { force = false } = {}) {
  const entry = (S.avail[date] ||= {});
  if (!workerUrl()) {
    entry.error = 'no-worker';
    return;
  }
  if (entry.loading) return;
  if (!force && entry.fetchedAt && Date.now() - entry.fetchedAt < LIVE_FRESH_MS) return;
  entry.loading = true;
  if (S.tab === 'search' && date === S.date) renderList();
  try {
    const res = await fetch(`${workerUrl()}/api/avail?date=${date}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    entry.venues = data.venues || {};
    entry.fetchedAt = Date.now();
    entry.error = null;
  } catch {
    entry.error = 'offline';
  } finally {
    entry.loading = false;
  }
  if (S.tab === 'search' && date === S.date) renderList();
}

/** What we know about a venue for the selected window. */
function evaluate(v) {
  const { date, hour, hours } = S;
  const now = bkkHourFloat();
  const today = bkkDate();
  const past = date < today || (date === today && hour + hours <= now);
  const started = date === today && hour < now && !past;
  const opening = openingFor(v, date);
  const base = { past, started, opening, open: openState(v, date, hour, hours) };
  if (!v.live) {
    const rep = reportFor(v.id, date);
    if (!rep) return { ...base, kind: 'unknown' };
    const need = Array.from({ length: hours }, (_, i) => hour + i);
    const one = { courts: [{ name: 'chat', free: rep.free }] };
    return {
      ...base,
      kind: 'reported',
      rep,
      allFree: need.every((h) => rep.free.includes(h)),
      anyBusy: need.some((h) => rep.busy.includes(h)),
      next: nextFree(one, hour + 1, hours),
      ageMin: Math.round((Date.now() - rep.at) / 60000),
    };
  }
  const entry = S.avail[date];
  const day = entry?.venues?.[v.id];
  if (day?.ok) {
    const free = freeCourts(day, hour, hours);
    const next = free.length ? null : nextFree(day, Math.max(hour + 1, Math.ceil(date === today ? now : 0)), hours);
    return { ...base, kind: 'live', day, free, next };
  }
  if (entry?.loading || (!entry && workerUrl())) return { ...base, kind: 'loading' };
  if (!workerUrl()) return { ...base, kind: 'no-worker' };
  return { ...base, kind: 'live-error' };
}

/* ───────────── rendering: shell ───────────── */

function render() {
  for (const a of document.querySelectorAll('.tabbar a')) {
    if (a.dataset.tab === S.tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  if (S.tab === 'bookings') renderBookings();
  else if (S.tab === 'settings') renderSettings();
  else renderSearch();
}

function setTabFromHash() {
  const tab = (location.hash || '#search').slice(1);
  S.tab = ['search', 'bookings', 'settings'].includes(tab) ? tab : 'search';
  closeSheet();
  render();
  window.scrollTo(0, 0);
  if (S.tab === 'search') loadAvail(S.date);
}

/* ───────────── rendering: search ───────────── */

function renderSearch() {
  view.innerHTML = `
    <div class="shim"></div>
    <header class="court">
      <div class="court-top">
        <h1>คอร์ทว่าง</h1>
        <button class="origin" data-act="origin">${ICON.pin}<span>${esc(originLabel())}</span></button>
      </div>
      <div class="days" id="days" role="group" aria-label="เลือกวัน">${daysHTML()}</div>
    </header>
    <div class="ruler-bar" id="rulerbar">${rulerHTML()}</div>
    <div id="banners"></div>
    <div class="listbar" id="listbar"></div>
    <ul class="venues" id="venues"></ul>`;
  renderList();
  view.querySelector('.day[aria-pressed="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest' });
}

function daysHTML() {
  const today = bkkDate();
  return Array.from({ length: DAYS_AHEAD }, (_, i) => addDays(today, i)).map((d, i) => {
    const top = i === 0 ? 'วันนี้' : i === 1 ? 'พรุ่งนี้' : weekdayShort(d);
    return `<button class="day" data-act="date" data-date="${d}" aria-pressed="${d === S.date}" aria-label="${esc(fmtDateLong(d))}"><small>${top}</small><b>${dayOfMonth(d)}</b></button>`;
  }).join('');
}

const xf = (h) => (Math.max(AXIS[0], Math.min(AXIS[1], h)) - AXIS[0]) / SPAN;

function gutterDate(date) {
  const rel = relDay(date);
  const top = rel === fmtDateShort(date) ? weekdayShort(date) : rel;
  return `<b>${esc(top)}</b><span>${dayOfMonth(date)} ${esc(monthShort(date))}</span>`;
}

function rulerHTML() {
  const ticks = [];
  for (let h = AXIS[0]; h <= AXIS[1]; h++) {
    const major = h % 3 === 0;
    ticks.push(`<i class="tick${major ? ' major' : ''}" style="left:${xf(h) * 100}%"></i>`);
    if (major) {
      const cls = h === AXIS[0] ? ' first' : h === AXIS[1] ? ' last' : '';
      ticks.push(`<span class="lbl${cls}" style="left:${xf(h) * 100}%">${String(h % 24 === 0 && h > 0 ? 24 : h).padStart(2, '0')}</span>`);
    }
  }
  const now = bkkHourFloat();
  const nowMark = S.date === bkkDate() && now > AXIS[0] && now < AXIS[1]
    ? `<i class="now" style="left:${xf(now) * 100}%" title="ตอนนี้"></i>` : '';
  return `
    <div class="when">
      <div class="when-main">
        <button class="step" data-act="hour-" aria-label="เร็วขึ้น 1 ชั่วโมง"${S.hour <= AXIS[0] ? ' disabled' : ''}>${ICON.left}</button>
        <strong class="when-time" id="when-time" aria-live="polite">${fmtRange(S.hour, S.hours)}</strong>
        <button class="step" data-act="hour+" aria-label="ช้าลง 1 ชั่วโมง"${S.hour >= maxStart() ? ' disabled' : ''}>${ICON.right}</button>
      </div>
      <div class="dur-wrap">
        <div class="dur" role="group" aria-label="เล่นกี่ชั่วโมง">${[1, 2, 3].map((n) => `<button data-act="hours" data-n="${n}" aria-pressed="${n === S.hours}" aria-label="${n} ชั่วโมง">${n}</button>`).join('')}</div>
        <span class="dur-unit">ชม.</span>
      </div>
    </div>
    <div class="axis-row">
      <div class="gutter" title="${esc(fmtDateLong(S.date))}">${gutterDate(S.date)}</div>
      <div class="ruler" id="ruler" role="slider" tabindex="0" aria-label="เวลาเริ่มเล่น"
        aria-valuemin="${AXIS[0]}" aria-valuemax="${maxStart()}" aria-valuenow="${S.hour}" aria-valuetext="${fmtRange(S.hour, S.hours)}">
        <div class="baseline"></div>${ticks.join('')}${nowMark}
        <div class="win" id="win" style="left:${xf(S.hour) * 100}%;width:${(S.hours / SPAN) * 100}%"></div>
      </div>
    </div>`;
}

/** Cheap update while dragging: move the ball-yellow window, keep the DOM. */
function paintRuler() {
  const win = document.getElementById('win');
  const ruler = document.getElementById('ruler');
  if (!win || !ruler) return;
  win.style.left = `${xf(S.hour) * 100}%`;
  win.style.width = `${(S.hours / SPAN) * 100}%`;
  document.getElementById('when-time').textContent = fmtRange(S.hour, S.hours);
  ruler.setAttribute('aria-valuenow', String(S.hour));
  ruler.setAttribute('aria-valuemax', String(maxStart()));
  ruler.setAttribute('aria-valuetext', fmtRange(S.hour, S.hours));
  const [minus, plus] = document.querySelectorAll('.step');
  if (minus) minus.disabled = S.hour <= AXIS[0];
  if (plus) plus.disabled = S.hour >= maxStart();
  for (const band of document.querySelectorAll('.band')) {
    band.style.setProperty('--x0', xf(S.hour));
    band.style.setProperty('--w', S.hours / SPAN);
  }
}

function setHour(h, { light = false } = {}) {
  const next = clampStart(h);
  if (next === S.hour) return;
  S.hour = next;
  paintRuler();
  if (!light) {
    persistSel();
    renderList();
  }
}

function setDate(date) {
  if (date === S.date) return;
  S.date = date;
  persistSel();
  document.getElementById('days').innerHTML = daysHTML();
  document.getElementById('rulerbar').innerHTML = rulerHTML();
  renderList();
  loadAvail(date);
}

function setHours(n) {
  S.hours = n;
  S.hour = clampStart(S.hour);
  persistSel();
  document.getElementById('rulerbar').innerHTML = rulerHTML();
  renderList();
}

/* ───────────── rendering: list ───────────── */

function renderList() {
  const listbar = document.getElementById('listbar');
  const list = document.getElementById('venues');
  if (!listbar || !list) return;
  renderBanners();
  listbar.innerHTML = listbarHTML();

  const here = origin();
  let rows = allVenues()
    .filter((v) => (!settings.indoorOnly || v.indoor === true) && (!settings.hideAuto || v.kind !== 'auto'))
    .map((v) => ({ v, km: distanceKm(here, v), ev: evaluate(v) }));
  const rank = ({ ev }) => {
    if (ev.kind === 'live') return ev.free.length ? 0 : 3;
    if (ev.kind === 'reported') return ev.allFree ? 0.5 : ev.anyBusy ? 3 : 1;
    if (ev.kind === 'unknown') return ev.open === 'open' ? 1 : 4;
    return 2;
  };
  rows.sort((a, b) => (settings.sort === 'free' ? rank(a) - rank(b) : 0) || a.km - b.km);
  list.innerHTML = rows.length
    ? rows.map(venueHTML).join('')
    : '<li class="empty">ไม่มีสนามตรงตัวกรองนี้</li>';
}

function listbarHTML() {
  const chip = (act, label, on) => `<button class="chip" data-act="${act}" aria-pressed="${on}">${label}</button>`;
  const entry = S.avail[S.date];
  let live;
  if (!workerUrl()) {
    live = '<span><span class="dot off"></span>ยังไม่ได้เชื่อมเซิร์ฟเวอร์ คอร์ทว่างสดจึงยังไม่ขึ้น</span><button class="linkbtn" data-act="goto-settings">เชื่อมต่อ</button>';
  } else if (entry?.loading) {
    live = '<span><span class="dot off"></span>กำลังเช็คคอร์ทว่างจากระบบจอง…</span>';
  } else if (entry?.error) {
    live = '<span><span class="dot off"></span>เช็คข้อมูลสดไม่ได้ตอนนี้</span><button class="linkbtn" data-act="refresh">ลองใหม่</button>';
  } else if (entry?.fetchedAt) {
    const t = hh(Math.floor(bkkHourFloat(entry.fetchedAt) * 60) / 60);
    live = `<span><span class="dot"></span>ข้อมูลสดจากระบบจองของสนาม อัปเดต ${t}</span><button class="linkbtn" data-act="refresh">รีเฟรช</button>`;
  } else {
    live = '<span><span class="dot off"></span>ยังไม่ได้เช็คข้อมูลสด</span><button class="linkbtn" data-act="refresh">เช็คเลย</button>';
  }
  return `
    <div class="chips" role="group" aria-label="เรียงและกรอง">
      ${chip('sort-near', 'ใกล้สุด', settings.sort === 'near')}
      ${chip('sort-free', 'ว่างก่อน', settings.sort === 'free')}
      <span class="chip-sep" aria-hidden="true"></span>
      ${chip('indoor', 'ในร่ม', settings.indoorOnly)}
      ${chip('noauto', 'ไม่เอาเครื่องยิงลูก', settings.hideAuto)}
    </div>
    <div class="livebar">${live}</div>
    <div class="legend" aria-hidden="true"><span><i class="l-free"></i>ว่าง (ข้อมูลสด)</span><span><i class="l-chat"></i>ว่างตามที่เช็คเอง</span><span><i class="l-busy"></i>มีคนจองแล้ว</span><span><i class="l-open"></i>เวลาเปิด ต้องถามคิว</span></div>`;
}

function renderBanners() {
  const box = document.getElementById('banners');
  if (!box) return;
  const out = [];
  const it = load(K.intent, null);
  if (it && Date.now() - it.at < 3 * 3600000) {
    const v = venueById(it.venueId);
    if (v) {
      out.push(`<div class="banner ask"><p>จอง <b>${esc(v.name)}</b>${it.court ? ` ${esc(it.court)}` : ''} ${esc(fmtDateShort(it.date))} ${fmtRange(it.hour, it.hours)} ได้แล้วใช่ไหม บันทึกไว้ให้แอปเตือนก่อนเวลา</p>
        <div class="row"><button class="btn small primary" data-act="intent-save">บันทึกการจอง</button><button class="btn small" data-act="intent-dismiss">ยังไม่ได้จอง</button></div></div>`);
    }
  }
  for (const a of openAsks().slice(-3)) {
    const v = venueById(a.venueId);
    if (!v) continue;
    if (a.kind === 'peek') {
      out.push(`<div class="banner ask"><p>เห็นคิว <b>${esc(v.name)}</b> ${esc(fmtDateShort(a.date))} แล้ว แตะชั่วโมงที่ว่างเพื่อบันทึกไว้ในแอป</p>
        <div class="row"><button class="btn small primary" data-act="report" data-v="${v.id}" data-date="${a.date}">ใส่คิวที่เห็น</button>
        <button class="btn small" data-act="ask-dismiss" data-v="${v.id}" data-date="${a.date}">ไม่ต้อง</button></div></div>`);
      continue;
    }
    out.push(`<div class="banner ask"><p><b>${esc(v.name)}</b> ตอบเรื่องคิว ${esc(fmtDateShort(a.date))} แล้วไหม คัดลอกข้อความตอบกลับใน LINE แล้วกดวางที่นี่</p>
      <div class="row"><button class="btn small primary" data-act="paste-reply" data-v="${v.id}" data-date="${a.date}">วางคำตอบ</button>
      <button class="btn small" data-act="report" data-v="${v.id}" data-date="${a.date}">ใส่เอง</button>
      <button class="btn small" data-act="ask-dismiss" data-v="${v.id}" data-date="${a.date}">ยังไม่ตอบ</button></div></div>`);
  }
  if (isIOS && !isStandalone() && !load(K.hideInstall, false)) {
    out.push(`<div class="banner tip"><p>เพิ่มลงหน้าจอโฮมก่อน แจ้งเตือนถึงจะทำงาน: แตะปุ่มแชร์ของ Safari แล้วเลือก “เพิ่มไปยังหน้าจอโฮม”</p>
      <button class="linkbtn" data-act="hide-install">ปิด</button></div>`);
  }
  box.innerHTML = out.join('');
}

const segHTML = (a, b, cls) => {
  const l = xf(a);
  const w = xf(b) - l;
  return w > 0 ? `<i class="seg ${cls}" style="left:${l * 100}%;width:${w * 100}%"></i>` : '';
};

const hhClose = (h) => (h === 24 ? '24:00' : hh(h));
function openingText(opening) {
  return opening ? `เปิด ${hh(opening[0])}–${hhClose(opening[1])}` : 'ปิดวันนี้';
}

function venueHTML({ v, km, ev }) {
  const tags = [];
  if (v.live) tags.push('<span class="tag live">ข้อมูลสด</span>');
  if (v.indoor === true) tags.push('<span class="tag">ในร่ม</span>');
  if (v.indoor === false) tags.push('<span class="tag">กลางแจ้ง</span>');
  if (v.kind === 'auto') tags.push('<span class="tag auto">เครื่องยิงลูก</span>');
  if (v.price) tags.push(`<span class="tag">${v.price.join('–')} ฿/ชม.</span>`);
  if (v.courtCount) tags.push(`<span class="tag">${v.courtCount} คอร์ท</span>`);
  if (v.custom) tags.push('<span class="tag auto">เพิ่มเอง</span>');

  // lanes: one per court when live, else the opening hours
  let lanes = '';
  if (ev.kind === 'live') {
    const freeNames = new Set(ev.free.map((c) => c.name));
    lanes = ev.day.courts.map((c) => {
      const isFree = freeNames.has(c.name);
      const busy = ev.day.open != null ? segHTML(ev.day.open, ev.day.close, 'busy') : '';
      const free = toRuns(c.free).map(([a, b]) => segHTML(a, b, 'free')).join('');
      const label = `${c.name} ${isFree ? 'ว่างช่วงที่เลือก แตะเพื่อจอง' : 'ไม่ว่างช่วงที่เลือก แตะเพื่อหาเวลาว่าง'}`;
      return `<button class="lane${isFree ? ' is-free' : ''}" data-act="lane" data-v="${v.id}" data-court="${esc(c.name)}" aria-label="${esc(label)}">
        <span class="lane-name">${esc(c.name)}</span><span class="track">${busy}${free}</span></button>`;
    }).join('') || '<div class="lane"><span class="lane-name">ปิด</span><span class="track"></span></div>';
  } else if (ev.kind === 'reported') {
    const segs = [
      ev.opening ? segHTML(ev.opening[0], ev.opening[1], 'open') : '',
      ...toRuns(ev.rep.busy).map(([a, b]) => segHTML(a, b, 'busy')),
      ...toRuns(ev.rep.free).map(([a, b]) => segHTML(a, b, 'chat')),
    ].join('');
    const from = ev.rep.source === 'seen' ? 'ที่เช็ค' : 'จากแชท';
    lanes = `<button class="lane" data-act="report" data-v="${v.id}" aria-label="คิว${from} แตะเพื่อแก้"><span class="lane-name">${from}</span><span class="track">${segs}</span></button>`;
  } else if (ev.kind === 'loading') {
    lanes = `<div class="lane"><span class="lane-name">กำลังเช็ค</span><span class="track">${segHTML(ev.opening?.[0] ?? 6, ev.opening?.[1] ?? 23, 'skeleton')}</span></div>`;
  } else {
    lanes = `<div class="lane"><span class="lane-name">เวลาเปิด</span><span class="track">${ev.opening ? segHTML(ev.opening[0], ev.opening[1], 'open') : ''}</span></div>`;
  }
  const band = `<div class="band" style="--x0:${xf(S.hour)};--w:${S.hours / SPAN}"></div>`;

  // one status sentence
  let status;
  const range = fmtRange(S.hour, S.hours);
  if (ev.past) status = '<p class="status st-unknown">ช่วงเวลานี้ผ่านไปแล้ว เลือกเวลาใหม่</p>';
  else if (ev.kind === 'live') {
    if (ev.free.length) {
      status = `<p class="status st-free"><b>ว่าง ${ev.free.length} คอร์ท</b> ${esc(ev.free.map((c) => c.name).join(', '))}</p>`;
    } else if (ev.next) {
      status = `<p class="status st-full"><b>เต็มช่วง ${range}</b> ว่างถัดไป ${fmtRange(ev.next.start, S.hours)}<button class="btn small jump" data-act="jump" data-h="${ev.next.start}">ดูเวลานั้น</button></p>`;
    } else {
      status = `<p class="status st-full"><b>${ev.day.courts.length ? 'เต็มทั้งวันหลังจากนี้' : 'ปิดวันนี้ตามระบบจอง'}</b></p>`;
    }
  } else if (ev.kind === 'loading') status = '<p class="status st-unknown">กำลังเช็คคอร์ทว่าง…</p>';
  else if (ev.kind === 'no-worker') status = `<p class="status st-unknown">มีข้อมูลสด แต่ต้องเชื่อมเซิร์ฟเวอร์ก่อน ${esc(openingText(ev.opening))}</p>`;
  else if (ev.kind === 'live-error') status = `<p class="status st-unknown">เช็คสดไม่ได้ตอนนี้ ${esc(openingText(ev.opening))}</p>`;
  else if (ev.kind === 'reported') {
    const seen = ev.rep.source === 'seen';
    const verb = seen ? 'เช็ค' : 'ถาม';
    const per = seen ? 'ตามที่เช็ค' : 'ตามแชท';
    const age = `<span class="age">${ev.ageMin < 1 ? `เพิ่ง${verb}` : `${verb}เมื่อ ${esc(bkkClockShort(ev.rep.at))}`}${ev.ageMin > REPORT_STALE_MIN ? ' อาจเปลี่ยนแล้ว' : ''}</span>`;
    if (ev.allFree) status = `<p class="status st-free"><b>ว่าง${per}</b> ${age}</p>`;
    else if (ev.anyBusy) {
      status = `<p class="status st-full"><b>เต็ม${per}</b>${ev.next ? ` ว่าง ${fmtRange(ev.next.start, S.hours)}<button class="btn small jump" data-act="jump" data-h="${ev.next.start}">ดูเวลานั้น</button>` : ''} ${age}</p>`;
    } else status = `<p class="status st-unknown">${seen ? 'ยังไม่ได้ใส่' : 'แชทไม่ได้บอก'}ช่วง ${range} ${age}</p>`;
  }
  else if (ev.open === 'open') status = `<p class="status st-unknown"><b>เปิดช่วงนี้</b> ยังไม่รู้คิว</p>`;
  else if (ev.open === 'partial') status = `<p class="status st-full">เปิดไม่ครบช่วงที่เลือก ${esc(openingText(ev.opening))}</p>`;
  else status = `<p class="status st-full">ปิดช่วงที่เลือก ${esc(openingText(ev.opening))}</p>`;
  if (ev.started && !ev.past) status = status.replace(/<\/p>$/, ' <span class="muted">(เริ่มไปแล้ว)</span></p>');

  // venues without a live feed: ask in LINE (or call), then paste the reply
  let check = '';
  if (!v.live && !ev.past && ev.open !== 'closed') {
    const ctx = { ...askWindow(v, S.date), date: S.date, hour: S.hour, hours: S.hours, polite: settings.polite };
    const peek = peekAction(v, ctx);
    const ask = askAction(v, ctx);
    const again = ev.kind === 'reported';
    check = `<div class="check">
      ${peek ? `<button class="btn small" data-act="peek" data-v="${v.id}">${esc(peek.label)}</button>` : ''}
      ${ask && ask.kind !== 'phone' || (ask && !peek) ? `<button class="btn small" data-act="ask" data-v="${v.id}">${again && !peek ? 'ถามใหม่' : esc(ask.label)}</button>` : ''}
      <button class="btn small" data-act="report" data-v="${v.id}">${again ? 'แก้คิว' : peek ? 'ใส่คิวที่เห็น' : 'ใส่คำตอบ'}</button>
    </div>`;
  }

  const acts = bookingActions(v, { date: S.date, hour: S.hour, hours: S.hours, polite: settings.polite });
  const primary = acts.length
    ? `<button class="btn primary" data-act="book" data-v="${v.id}" data-i="0">${esc(acts[0].label)}</button>`
    : `<button class="btn primary" data-act="more" data-v="${v.id}">เพิ่มช่องทางจอง</button>`;

  return `<li class="venue">
    <div class="v-head"><h2>${esc(v.name)}</h2><span class="dist">${km.toFixed(1)}<small>กม.</small></span></div>
    <p class="v-sub">${esc(v.area || '')}</p>
    <div class="tags">${tags.join('')}</div>
    <div class="lanes">${lanes}${band}</div>
    ${status}
    ${check}
    ${v.note ? `<p class="note">${esc(v.note)}</p>` : ''}
    <div class="actions">
      ${primary}
      <button class="btn" data-act="save" data-v="${v.id}">บันทึกการจอง</button>
      <a class="btn" href="${esc(directionsUrl(v))}" target="_blank" rel="noopener" aria-label="นำทางไป ${esc(v.name)}">${ICON.nav}</a>
      ${acts.length ? `<button class="btn" data-act="more" data-v="${v.id}" aria-label="ช่องทางอื่นของ ${esc(v.name)}">⋯</button>` : ''}
    </div>
  </li>`;
}

/* ───────────── asking LINE venues ───────────── */

const bkkClockShort = (ms) => hh(Math.floor(bkkHourFloat(ms) * 60) / 60);

/** Ask about a wider window than the one picked, so one reply also shows the alternatives. */
function askWindow(v, date) {
  const o = openingFor(v, date) || [6, 24];
  const from = Math.max(o[0], Math.min(S.hour - 1, o[1] - 1));
  const to = Math.min(o[1], Math.max(S.hour + S.hours + 2, from + 1));
  return { from: Math.floor(from), to: Math.ceil(to) };
}

function askVenue(v) {
  const win = askWindow(v, S.date);
  const a = askAction(v, { ...win, date: S.date, polite: settings.polite });
  if (!a) {
    openVenueSheet(v);
    return;
  }
  addAsk({ venueId: v.id, date: S.date, from: win.from, to: win.to, at: Date.now() });
  if (a.copy) copyText(a.copy).then((ok) => ok && toast('คัดลอกคำถามแล้ว วางในแชทได้เลย'));
  if (a.kind === 'phone') location.href = a.url;
  else window.open(a.url, '_blank', 'noopener');
  setTimeout(() => {
    renderBanners();
    if (!a.copy) toast('พอสนามตอบ คัดลอกข้อความแล้วกลับมากด วางคำตอบ', 4200);
  }, 400);
}

function peekVenue(v) {
  const a = peekAction(v, { date: S.date, hour: S.hour, hours: S.hours });
  if (!a) return;
  addAsk({ venueId: v.id, date: S.date, ...askWindow(v, S.date), at: Date.now(), kind: 'peek' });
  window.open(a.url, '_blank', 'noopener');
  setTimeout(renderBanners, 400);
}

/** Must start inside the tap: iOS asks the person to confirm the paste. */
function pasteReply(v, date) {
  const open = (text) => openReportSheet(v, date, text);
  if (!navigator.clipboard?.readText) {
    open('');
    return;
  }
  navigator.clipboard.readText().then((text) => open(text || '')).catch(() => open(''));
}

let RS = null; // report sheet state
function openReportSheet(v, date = S.date, text = null) {
  const prev = reportFor(v.id, date);
  const ask = asks.find((a) => a.venueId === v.id && a.date === date);
  const opening = openingFor(v, date) || [6, 24];
  RS = {
    v, date, opening,
    askFrom: ask?.from ?? Math.max(opening[0], S.hour - 1),
    askTo: ask?.to ?? Math.min(opening[1], S.hour + S.hours + 2),
    free: new Set(prev?.free || []),
    busy: new Set(prev?.busy || []),
    text: text ?? prev?.text ?? '',
  };
  openSheet(`
    <h2>คิวของ ${esc(v.name)}</h2>
    <p class="lead">วางข้อความที่สนามตอบ แอปจะอ่านเวลาให้ หรือแตะช่องชั่วโมงตามที่เห็นในระบบจอง</p>
    <form id="report-form">
      <label class="field">วันที่<input type="date" name="date" value="${date}" required></label>
      <label class="field">ข้อความจากสนาม<textarea name="text" placeholder="เช่น ว่าง 18.00-20.00 ค่ะ">${esc(RS.text)}</textarea></label>
      <button type="button" class="btn small" data-act="paste-into">วางจากคลิปบอร์ด</button>
      <p class="plan" id="parse-summary" style="margin-top:12px"></p>
      <div class="hourgrid" id="hourgrid" role="group" aria-label="แตะเพื่อสลับ ว่าง เต็ม ไม่รู้"></div>
      <div class="legend" style="margin:10px 0 14px"><span><i class="l-chat"></i>ว่าง</span><span><i class="l-busy"></i>เต็ม</span><span><i class="l-open"></i>ไม่รู้</span></div>
      <div class="sheet-actions">
        ${prev ? '<button type="button" class="btn danger" data-act="clear-report">ลบคิวนี้</button>' : '<button type="button" class="btn" data-act="close-sheet">ยกเลิก</button>'}
        <button type="submit" class="btn primary">บันทึกคิว</button>
      </div>
    </form>`, (el) => {
    const form = el.querySelector('#report-form');
    form.querySelector('textarea').addEventListener('input', (e) => {
      RS.text = e.target.value;
      applyParse();
    });
    if (text) applyParse();
    else paintGrid();
  });
}

function applyParse() {
  const r = parseReply(RS.text, { open: RS.opening[0], close: RS.opening[1], askFrom: RS.askFrom, askTo: RS.askTo });
  RS.free = new Set(r.free);
  RS.busy = new Set(r.busy);
  paintGrid(RS.text.trim() ? r.summary : '');
}

function paintGrid(summary) {
  const grid = document.getElementById('hourgrid');
  if (!grid || !RS) return;
  const cells = [];
  for (let h = Math.floor(RS.opening[0]); h < RS.opening[1]; h++) {
    const st = RS.free.has(h) ? 'free' : RS.busy.has(h) ? 'busy' : '';
    const word = st === 'free' ? 'ว่าง' : st === 'busy' ? 'เต็ม' : 'ไม่รู้';
    cells.push(`<button type="button" class="hcell ${st}" data-act="hcell" data-h="${h}" aria-label="${hh(h)} ${word}">${String(h % 24).padStart(2, '0')}</button>`);
  }
  grid.innerHTML = cells.join('');
  const out = document.getElementById('parse-summary');
  const free = [...RS.free].sort((a, b) => a - b);
  const busy = [...RS.busy].sort((a, b) => a - b);
  const runsText = (hs) => toRuns(hs).map(([a, b]) => `${hh(a)}–${hhClose(b)}`).join(', ');
  out.textContent = summary !== undefined && summary !== ''
    ? `อ่านได้: ${summary}`
    : (free.length || busy.length)
      ? [free.length ? `ว่าง ${runsText(free)}` : '', busy.length ? `เต็ม ${runsText(busy)}` : ''].filter(Boolean).join(' และ ')
      : 'ยังไม่มีข้อมูล วางข้อความ หรือแตะช่องชั่วโมง';
}

function saveReportForm(form) {
  const date = new FormData(form).get('date');
  if (!isValidDate(String(date))) {
    toast('เลือกวันที่');
    return;
  }
  const free = [...RS.free].sort((a, b) => a - b);
  const busy = [...RS.busy].filter((h) => !RS.free.has(h)).sort((a, b) => a - b);
  if (!free.length && !busy.length) {
    toast('ยังไม่มีชั่วโมงที่ว่างหรือเต็ม');
    return;
  }
  setReport(RS.v.id, date, { free, busy, at: Date.now(), text: RS.text.slice(0, 400), source: RS.text.trim() ? 'chat' : 'seen' });
  dropAsk(RS.v.id, date);
  const name = RS.v.name;
  closeSheet();
  RS = null;
  render();
  toast(`อัปเดตคิว ${name} แล้ว`);
}

/* ───────────── booking hand-off ───────────── */

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function handOff(v, actionIndex, court = '') {
  const ctx = { date: S.date, hour: S.hour, hours: S.hours, polite: settings.polite, court };
  const a = bookingActions(v, ctx)[actionIndex];
  if (!a) return;
  save(K.intent, { venueId: v.id, date: S.date, hour: S.hour, hours: S.hours, court, at: Date.now(), prompted: false });
  if (a.copy) copyText(a.copy).then((ok) => ok && toast('คัดลอกข้อความจองแล้ว วางในแชทได้เลย'));
  if (a.kind === 'phone') location.href = a.url;
  else window.open(a.url, '_blank', 'noopener');
  setTimeout(renderBanners, 300);
}

/** Back from the booking page: offer to save once. */
function maybePromptIntent() {
  const it = load(K.intent, null);
  if (!it || it.prompted || Date.now() - it.at < 4000 || Date.now() - it.at > 3 * 3600000) return;
  if (sheetRoot.firstChild) return;
  save(K.intent, { ...it, prompted: true });
  openSaveSheet(it);
}

/* ───────────── bookings tab ───────────── */

const byStart = (a, b) => startMs(a) - startMs(b);
const bkkClock = (ms) => `${fmtDateShort(bkkDate(ms))} ${hh(Math.round(bkkHourFloat(ms) * 60) / 60)}`;

function renderBookings() {
  const now = Date.now();
  const upcoming = bookings.filter((b) => endMs(b) > now).sort(byStart);
  const past = bookings.filter((b) => endMs(b) <= now).sort(byStart).reverse().slice(0, 8);
  view.innerHTML = `
    <div class="shim"></div>
    <header class="page-head"><h1>การจอง</h1>
      <p>${upcoming.length ? `ที่จะถึง ${upcoming.length} รายการ` : 'จองแล้วบันทึกไว้ แอปจะเตือนก่อน 1 วัน และ 3 ชม.'}</p></header>
    <div class="section" style="padding-bottom:14px"><button class="btn ball" data-act="new-booking">${ICON.plus}เพิ่มการจอง</button></div>
    ${upcoming.length ? upcoming.map((b) => bookingHTML(b, now)).join('')
      : '<div class="empty">ยังไม่มีการจองที่จะถึง<br><button class="linkbtn" data-act="goto-search">ไปหาคอร์ทว่าง</button></div>'}
    ${past.length ? `<div class="section"><h2>ที่ผ่านมา</h2></div>${past.map((b) => bookingHTML(b, now, true)).join('')}` : ''}`;
}

function bookingHTML(b, now, past = false) {
  const v = venueById(b.venueId);
  const pushReady = Boolean(workerUrl() && settings.token && b.synced && S.push === 'on');
  const plan = b.reminders?.length ? b.reminders : planReminders(b, b.createdAt || now);
  const rems = plan.map((r) => {
    const cls = r.sentAt ? 'sent' : (r.skipped || (r.at <= now && !r.sentAt)) ? 'skip' : 'wait';
    const tail = r.sentAt ? 'ส่งแล้ว' : r.skipped ? 'เลยเวลาตอนบันทึก' : r.at <= now ? 'ไม่ได้ส่ง' : '';
    return `<li class="${cls}"><span class="mark">${cls === 'sent' ? '✓' : ''}</span>${esc(r.label)} ${esc(bkkClock(r.at))}${tail ? ` <span class="muted">${tail}</span>` : ''}</li>`;
  }).join('');
  let warn = '';
  if (!past && !pushReady) {
    const why = !workerUrl() || !settings.token ? 'ยังไม่ได้เชื่อมเซิร์ฟเวอร์'
      : !b.synced ? (b.syncError || 'ยังไม่ได้ส่งให้เซิร์ฟเวอร์')
        : 'ยังไม่ได้เปิดแจ้งเตือนบนเครื่องนี้ ไปที่ ตั้งค่า';
    warn = `<p class="warnline">แจ้งเตือนแบบ push ยังไม่ทำงาน (${esc(why)}) กด “เพิ่มลงปฏิทิน” ให้ iPhone เตือนแทนได้</p>`;
  }
  return `<article class="bk${past ? ' past' : ''}">
    <div class="bk-when"><span class="bk-day">${esc(fmtDateShort(b.date))}</span><span class="bk-time">${fmtRange(b.hour, b.hours)}</span>
      ${past ? '' : `<span class="bk-count">${esc(countdown(startMs(b), now))}</span>`}</div>
    <p class="bk-what"><b>${esc(b.venueName)}</b>${b.court ? ` ${esc(b.court)}` : ''}</p>
    ${b.note ? `<p class="note">${esc(b.note)}</p>` : ''}
    ${past ? '' : `<ul class="rem">${rems}</ul>${warn}`}
    <div class="actions">
      ${v && !past ? `<a class="btn small" href="${esc(directionsUrl(v))}" target="_blank" rel="noopener">${ICON.nav}นำทาง</a>` : ''}
      ${past ? '' : `<button class="btn small" data-act="ics" data-b="${esc(b.id)}">${ICON.cal}เพิ่มลงปฏิทิน</button>`}
      ${past ? '' : `<button class="btn small" data-act="edit-booking" data-b="${esc(b.id)}">แก้ไข</button>`}
      <button class="btn small danger" data-act="delete-booking" data-b="${esc(b.id)}">ลบ</button>
    </div>
  </article>`;
}

/* ───────────── server sync ───────────── */

async function api(path, { method = 'GET', body } = {}) {
  const base = workerUrl();
  if (!base) throw Object.assign(new Error('ยังไม่ได้ตั้งค่าเซิร์ฟเวอร์'), { status: 0 });
  const res = await fetch(base + path, {
    method,
    cache: 'no-store',
    headers: { Authorization: `Bearer ${settings.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

const wire = (b) => ({ id: b.id, venueId: b.venueId, venueName: b.venueName, court: b.court, date: b.date, hour: b.hour, hours: b.hours, address: b.address, note: b.note });

async function syncBooking(b) {
  if (!workerUrl() || !settings.token) return false;
  try {
    const { booking } = await api('/api/bookings', { method: 'PUT', body: { booking: wire(b) } });
    Object.assign(b, { synced: true, syncError: null, reminders: booking.reminders });
    return true;
  } catch (e) {
    Object.assign(b, { synced: false, syncError: e.status === 401 ? 'รหัสแอปไม่ถูกต้อง' : 'เชื่อมเซิร์ฟเวอร์ไม่ได้' });
    return false;
  } finally {
    saveBookings();
  }
}

/** Pull reminder status from the worker, push anything it doesn't have. */
async function syncAll() {
  if (!workerUrl() || !settings.token) return;
  try {
    const { bookings: remote } = await api('/api/bookings');
    const tomb = load(K.tomb, []);
    for (const id of tomb) {
      await api(`/api/bookings/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
    }
    save(K.tomb, []);
    for (const r of remote) {
      if (tomb.includes(r.id)) continue;
      const local = bookings.find((b) => b.id === r.id);
      if (local) Object.assign(local, { reminders: r.reminders, synced: true, syncError: null });
      else bookings.push({ ...r, synced: true, createdAt: r.updatedAt });
    }
    const now = Date.now();
    for (const b of bookings) {
      if (!remote.some((r) => r.id === b.id) && endMs(b) > now) await syncBooking(b);
    }
    saveBookings();
    if (S.tab === 'bookings' && !sheetRoot.firstChild) renderBookings();
  } catch { /* offline: try again next open */ }
}

/* ───────────── calendar ───────────── */

function addToCalendar(b) {
  const payload = { id: b.id, venueName: b.venueName, court: b.court, date: b.date, hour: b.hour, hours: b.hours, address: b.address, note: b.note };
  if (workerUrl()) {
    window.open(`${workerUrl()}/ics?b=${b64url(JSON.stringify(payload))}`, '_blank', 'noopener');
    return;
  }
  const url = URL.createObjectURL(new Blob([buildIcs(payload)], { type: 'text/calendar' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'tennis.ics';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

/* ───────────── settings tab ───────────── */

async function pushState() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return isIOS && !isStandalone() ? 'need-install' : 'unsupported';
  }
  if (Notification.permission === 'denied') return 'denied';
  try {
    const reg = S.reg || (await navigator.serviceWorker.getRegistration());
    const sub = await reg?.pushManager.getSubscription();
    return sub ? 'on' : 'off';
  } catch {
    return 'off';
  }
}

const PUSH_TEXT = {
  unknown: ['', 'กำลังตรวจ…'],
  on: ['ok', 'เปิดแจ้งเตือนแล้วบนเครื่องนี้'],
  off: ['', 'ยังไม่ได้เปิดแจ้งเตือน'],
  denied: ['bad', 'ถูกปิดไว้ เปิดได้ที่ การตั้งค่า iPhone › การแจ้งเตือน › คอร์ทว่าง'],
  'need-install': ['bad', 'ต้องเพิ่มแอปลงหน้าจอโฮมก่อน แล้วเปิดจากไอคอน'],
  unsupported: ['bad', 'เบราว์เซอร์นี้ไม่รองรับแจ้งเตือน'],
};

function serverText() {
  if (!workerUrl()) return ['', 'ยังไม่ได้เชื่อม ข้อมูลสดและแจ้งเตือนต้องใช้ worker ฟรีบน Cloudflare (ดู README)'];
  const h = S.health;
  if (!h) return ['', 'กำลังตรวจ…'];
  if (!h.ok) return ['bad', 'ติดต่อเซิร์ฟเวอร์ไม่ได้ ตรวจ URL และ ALLOWED_ORIGINS ใน wrangler.toml'];
  if (!settings.token) return ['bad', 'เชื่อมได้ แต่ยังไม่ได้ใส่ app token'];
  if (h.tokenOk === false) return ['bad', 'เชื่อมได้ แต่ app token ไม่ถูกต้อง'];
  if (!h.push) return ['bad', 'เชื่อมแล้ว แต่ worker ยังไม่มี VAPID keys'];
  return ['ok', `เชื่อมแล้ว ข้อมูลสด ${h.live?.length || 0} สนาม พร้อมส่งแจ้งเตือน`];
}

function channelsSummary(v) {
  const b = v.booking || {};
  const parts = [];
  if (b.web) parts.push('เว็บ');
  if (b.line) parts.push(`LINE ${b.line}`);
  else if (b.lineUrl) parts.push('LINE');
  if (b.phone) parts.push(fmtPhone(b.phone));
  return parts.length ? parts.join(', ') : 'ยังไม่มีช่องทางจอง';
}

function renderSettings() {
  const [pc, pt] = PUSH_TEXT[S.push] || PUSH_TEXT.unknown;
  const [sc, st] = serverText();
  view.innerHTML = `
    <div class="shim"></div>
    <header class="page-head"><h1>ตั้งค่า</h1><p>เชื่อมเซิร์ฟเวอร์เพื่อเห็นคอร์ทว่างสดและรับแจ้งเตือน</p></header>

    <section class="section" aria-labelledby="h-push">
      <h2 id="h-push">แจ้งเตือน</h2>
      <p class="statusline ${pc}" id="push-status"><span class="dot"></span>${esc(pt)}</p>
      <div class="actions">
        <button class="btn primary" data-act="push-on">เปิดแจ้งเตือน</button>
        <button class="btn" data-act="push-test">ส่งแจ้งเตือนทดสอบ</button>
      </div>
      <p class="muted" style="margin-top:10px">เตือนก่อนเวลาจอง 1 วัน และ 3 ชม. ใช้ได้บน iPhone iOS 16.4 ขึ้นไป เมื่อเปิดแอปจากหน้าจอโฮม</p>
    </section>

    <section class="section" aria-labelledby="h-server">
      <h2 id="h-server">เซิร์ฟเวอร์</h2>
      <p class="statusline ${sc}" id="server-status"><span class="dot"></span>${esc(st)}</p>
      <label class="field">รหัสตั้งค่า
        <input id="setup-code" placeholder="วางรหัสที่ได้จาก setup.sh" autocomplete="off" autocapitalize="off" spellcheck="false">
      </label>
      <button class="btn" data-act="apply-code">ใช้รหัสนี้</button>
      <details style="margin-top:14px"><summary class="muted">กรอก URL และ token เอง</summary>
        <div style="margin-top:10px">
          <label class="field">Worker URL<input id="worker-url" value="${esc(workerUrl())}" placeholder="https://court-wang.xxx.workers.dev" inputmode="url" autocapitalize="off" spellcheck="false"></label>
          <label class="field">App token<input id="app-token" value="${esc(settings.token)}" type="password" autocomplete="off"></label>
          <button class="btn" data-act="save-server">บันทึกและทดสอบ</button>
        </div>
      </details>
    </section>

    <section class="section" aria-labelledby="h-msg">
      <h2 id="h-msg">ข้อความจอง</h2>
      <p class="muted">ข้อความที่แอปพิมพ์ให้ตอนทัก LINE สนาม</p>
      <div class="seg-control" role="group" aria-label="คำลงท้าย">${['ครับ', 'ค่ะ', ''].map((p) => `<button data-act="polite" data-p="${p}" aria-pressed="${settings.polite === p}">${p || 'ไม่ใส่'}</button>`).join('')}</div>
      <p class="plan" style="margin-top:12px;padding:10px 12px;border-radius:12px;background:var(--surface);border:1.5px solid var(--rule)">${esc(bookingText({ date: S.date, hour: S.hour, hours: S.hours, polite: settings.polite }))}</p>
    </section>

    <section class="section" aria-labelledby="h-origin">
      <h2 id="h-origin">วัดระยะจาก</h2>
      <p class="muted">${settings.origin ? 'ตำแหน่งปัจจุบันของคุณ (บันทึกไว้ในเครื่องนี้)' : HOME.label}</p>
      <div class="actions"><button class="btn" data-act="use-gps">${ICON.pin}ใช้ตำแหน่งปัจจุบัน</button><button class="btn" data-act="use-home">${esc(HOME.label)}</button></div>
    </section>

    <section class="section" aria-labelledby="h-venues">
      <h2 id="h-venues">สนาม</h2>
      <p class="muted">แก้ช่องทางจอง หรือเพิ่มสนามที่ยังไม่มีในรายการ</p>
      <button class="btn" data-act="add-venue">${ICON.plus}เพิ่มสนามเอง</button>
      <ul class="venue-edit-list" style="margin-top:12px">
        ${allVenues().map((v) => `<li><span>${esc(v.name)}<small>${esc(channelsSummary(v))}</small></span><button class="btn small" data-act="more" data-v="${v.id}">แก้ไข</button></li>`).join('')}
      </ul>
    </section>

    <section class="section"><p class="muted">ข้อมูลสนามรวบรวมเมื่อ ธ.ค. 2569 ราคาและเวลาเปิดอาจเปลี่ยน ข้อมูลสดอ่านจากระบบจองสาธารณะของ Hatch Tennis Club และ G.O.A.T. 57 สนามอื่นยังไม่มีระบบที่เปิดให้อ่าน</p></section>`;
  refreshSettingsStatus();
}

async function refreshSettingsStatus() {
  S.push = await pushState();
  if (workerUrl()) {
    try {
      const r = await fetch(`${workerUrl()}/api/health`, { cache: 'no-store' });
      S.health = r.ok ? await r.json() : { ok: false };
    } catch {
      S.health = { ok: false };
    }
    if (S.health.ok && settings.token) {
      try {
        await api('/api/bookings');
        S.health.tokenOk = true;
      } catch (e) {
        S.health.tokenOk = e.status === 401 ? false : null;
      }
    }
    if (S.health.ok && S.health.push && !S.vapidKey) {
      try {
        S.vapidKey = (await (await fetch(`${workerUrl()}/api/vapid`, { cache: 'no-store' })).json()).publicKey;
      } catch { /* retried on next visit */ }
    }
  }
  if (S.tab !== 'settings') return;
  const ps = document.getElementById('push-status');
  const ss = document.getElementById('server-status');
  const [pc, pt] = PUSH_TEXT[S.push] || PUSH_TEXT.unknown;
  const [sc, st] = serverText();
  if (ps) {
    ps.className = `statusline ${pc}`;
    ps.innerHTML = `<span class="dot"></span>${esc(pt)}`;
  }
  if (ss) {
    ss.className = `statusline ${sc}`;
    ss.innerHTML = `<span class="dot"></span>${esc(st)}`;
  }
}

function applyServer(url, token) {
  settings.workerUrl = String(url || '').trim().replace(/\/+$/, '');
  settings.token = String(token || '').trim();
  saveSettings();
  S.avail = {};
  S.health = null;
  S.vapidKey = null;
  renderSettings();
  syncAll();
}

/** Must run inside the tap: Safari only shows the permission prompt for a user gesture. */
function enablePush(btn) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    toast(isIOS ? 'เพิ่มแอปลงหน้าจอโฮมก่อน แล้วเปิดจากไอคอน' : 'เบราว์เซอร์นี้ไม่รองรับแจ้งเตือน');
    return;
  }
  if (!workerUrl() || !settings.token) {
    toast('ใส่รหัสตั้งค่าเซิร์ฟเวอร์ก่อน');
    return;
  }
  if (!S.reg || !S.vapidKey) {
    toast('กำลังเตรียม ลองกดอีกครั้งในอีกสักครู่');
    refreshSettingsStatus();
    return;
  }
  btn.disabled = true;
  S.reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(S.vapidKey) })
    .then((sub) => api('/api/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } }))
    .then(() => {
      S.push = 'on';
      toast('เปิดแจ้งเตือนแล้ว');
      return syncAll();
    })
    .catch(async (e) => {
      if (e?.name === 'InvalidStateError') {
        const old = await S.reg.pushManager.getSubscription();
        await old?.unsubscribe();
        toast('รีเซ็ตแจ้งเตือนเดิมแล้ว กดเปิดอีกครั้ง');
      } else if (Notification.permission === 'denied') {
        toast('แจ้งเตือนถูกปิด เปิดได้ที่ การตั้งค่า iPhone › การแจ้งเตือน');
      } else {
        toast(`เปิดแจ้งเตือนไม่สำเร็จ: ${e?.message || e}`);
      }
    })
    .finally(() => {
      btn.disabled = false;
      refreshSettingsStatus();
    });
}

async function testPush(btn) {
  btn.disabled = true;
  try {
    const r = await api('/api/test-push', { method: 'POST' });
    toast(r.delivered ? 'ส่งแล้ว รอดูแจ้งเตือนบนเครื่อง' : 'ส่งไม่ถึงเครื่อง ลองเปิดแจ้งเตือนใหม่');
  } catch (e) {
    toast(e.status === 409 ? 'ยังไม่มีเครื่องที่เปิดแจ้งเตือน' : `ส่งไม่สำเร็จ: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
}

function useGps() {
  if (!navigator.geolocation) {
    toast('เครื่องนี้หาตำแหน่งไม่ได้');
    return;
  }
  toast('กำลังหาตำแหน่ง…', 8000);
  navigator.geolocation.getCurrentPosition((pos) => {
    settings.origin = { lat: pos.coords.latitude, lng: pos.coords.longitude };
    saveSettings();
    closeSheet();
    render();
    toast('เรียงตามระยะจากตำแหน่งปัจจุบัน');
  }, (err) => {
    toast(err.code === 1 ? 'ไม่ได้อนุญาตให้ใช้ตำแหน่ง' : 'หาตำแหน่งไม่ได้ ลองอีกครั้ง');
  }, { enableHighAccuracy: false, timeout: 12000, maximumAge: 300000 });
}

/* ───────────── sheets ───────────── */

let lastFocus = null;
function openSheet(html, onMount) {
  lastFocus = document.activeElement;
  sheetRoot.innerHTML = `<div class="backdrop" data-act="close-sheet"></div>
    <div class="sheet" role="dialog" aria-modal="true" tabindex="-1"><div class="grab" aria-hidden="true"></div>${html}</div>`;
  const el = sheetRoot.querySelector('.sheet');
  el.focus();
  onMount?.(el);
}
function closeSheet() {
  if (!sheetRoot.firstChild) return;
  sheetRoot.innerHTML = '';
  lastFocus?.focus?.();
}

function openSaveSheet(pre = {}) {
  const editing = pre.id ? bookings.find((b) => b.id === pre.id) : null;
  const b = {
    venueId: pre.venueId || allVenues()[0].id,
    date: pre.date || S.date,
    hour: pre.hour ?? S.hour,
    hours: pre.hours ?? S.hours,
    court: pre.court || '',
    note: pre.note || '',
    ...(editing || {}),
  };
  const liveCourts = S.avail[b.date]?.venues?.[b.venueId]?.courts?.map((c) => c.name) || [];
  openSheet(`
    <h2>${editing ? 'แก้ไขการจอง' : 'บันทึกการจอง'}</h2>
    <p class="lead">แอปจะเตือนก่อนเวลา 1 วัน และ 3 ชม.</p>
    <form id="bk-form" novalidate>
      <label class="field">สนาม<select name="venueId">${allVenues().map((x) => `<option value="${x.id}"${x.id === b.venueId ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
      <label class="field">คอร์ท<input name="court" value="${esc(b.court)}" placeholder="เช่น Court 2" list="court-names" maxlength="40" autocomplete="off"></label>
      <datalist id="court-names">${liveCourts.map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist>
      <div class="row3">
        <label class="field">วันที่<input type="date" name="date" value="${b.date}" required></label>
        <label class="field">เริ่ม<select name="hour">${Array.from({ length: 24 }, (_, h) => `<option value="${h}"${h === b.hour ? ' selected' : ''}>${hh(h)}</option>`).join('')}</select></label>
        <label class="field">นาน<select name="hours">${[1, 2, 3, 4, 5, 6].map((n) => `<option value="${n}"${n === b.hours ? ' selected' : ''}>${n} ชม.</option>`).join('')}</select></label>
      </div>
      <label class="field">โน้ต<input name="note" value="${esc(b.note)}" placeholder="เช่น จ่ายแล้ว ชวนเพื่อนอีก 3 คน" maxlength="200"></label>
      <p class="plan" id="plan"></p>
      ${editing ? `<input type="hidden" name="id" value="${esc(editing.id)}">` : ''}
      <div class="sheet-actions">
        <button type="button" class="btn" data-act="close-sheet">ยกเลิก</button>
        <button type="submit" class="btn primary">${editing ? 'บันทึกการแก้ไข' : 'บันทึกและตั้งเตือน'}</button>
      </div>
    </form>`, (el) => {
    const form = el.querySelector('#bk-form');
    const paint = () => {
      const f = new FormData(form);
      const date = String(f.get('date'));
      if (!isValidDate(date)) {
        el.querySelector('#plan').textContent = 'เลือกวันที่';
        return;
      }
      const plan = planReminders({ date, hour: Number(f.get('hour')), hours: Number(f.get('hours')) });
      const live = plan.filter((r) => !r.skipped);
      el.querySelector('#plan').textContent = live.length
        ? `จะเตือน ${live.map((r) => bkkClock(r.at)).join(' และ ')}`
        : 'เวลาเตือนผ่านไปแล้วทั้งสองครั้ง จะบันทึกไว้ดูเฉยๆ';
    };
    form.addEventListener('input', paint);
    form.addEventListener('change', paint);
    paint();
  });
}

async function submitBooking(form) {
  const f = Object.fromEntries(new FormData(form));
  const v = venueById(f.venueId);
  if (!v || !isValidDate(f.date)) {
    toast('เลือกสนามและวันที่ให้ครบ');
    return;
  }
  const existing = f.id ? bookings.find((x) => x.id === f.id) : null;
  const b = {
    id: existing?.id || uid(),
    venueId: v.id,
    venueName: v.name,
    court: String(f.court || '').trim(),
    date: f.date,
    hour: Number(f.hour),
    hours: Number(f.hours),
    note: String(f.note || '').trim(),
    address: v.area || '',
    createdAt: existing?.createdAt || Date.now(),
    synced: false,
  };
  if (existing && (existing.date !== b.date || existing.hour !== b.hour)) b.reminders = undefined;
  else if (existing) b.reminders = existing.reminders;
  bookings = [...bookings.filter((x) => x.id !== b.id), b];
  saveBookings();
  forget(K.intent);
  closeSheet();
  const ok = await syncBooking(b);
  if (!ok) toast('บันทึกในเครื่องแล้ว กด “เพิ่มลงปฏิทิน” เพื่อให้ iPhone เตือน');
  else if (S.push !== 'on') toast('บันทึกแล้ว เปิดแจ้งเตือนในตั้งค่าเพื่อให้เตือนถึงเครื่องนี้', 3600);
  else toast('บันทึกแล้ว จะเตือนก่อน 1 วัน และ 3 ชม.');
  if (location.hash !== '#bookings') location.hash = '#bookings';
  else renderBookings();
}

function openVenueSheet(v) {
  const base = CATALOG.find((x) => x.id === v.id) || v;
  const o = settings.overrides[v.id] || {};
  const ctx = { date: S.date, hour: S.hour, hours: S.hours, polite: settings.polite };
  const acts = bookingActions(v, ctx);
  openSheet(`
    <h2>${esc(v.name)}</h2>
    <p class="lead">${esc(v.area || '')}${v.note ? `<br>${esc(v.note)}` : ''}</p>
    <div class="channel-list">
      ${acts.map((a, i) => `<button class="btn${i === 0 ? ' primary' : ''}" data-act="book" data-v="${v.id}" data-i="${i}">${esc(a.label)}${a.detail ? ` ${esc(a.detail)}` : ''}</button>`).join('')}
      ${!v.live && askAction(v, { ...askWindow(v, S.date), date: S.date }) ? `<button class="btn" data-act="ask" data-v="${v.id}">${esc(askAction(v, { ...askWindow(v, S.date), date: S.date }).label)}</button>` : ''}
      ${!v.live ? `<button class="btn" data-act="report" data-v="${v.id}">ใส่คิวจากแชท</button>` : ''}
      <button class="btn" data-act="copy-msg">คัดลอกข้อความจอง</button>
      <a class="btn" href="${esc(mapsUrl(v))}" target="_blank" rel="noopener">ดูใน Google Maps</a>
      ${v.info ? `<a class="btn" href="${esc(v.info)}" target="_blank" rel="noopener">เว็บไซต์สนาม</a>` : ''}
    </div>
    <h3 style="margin:18px 0 8px">แก้ไขช่องทางจอง</h3>
    <form id="venue-form" data-v="${v.id}">
      <label class="field">เว็บจอง<input name="web" value="${esc(v.custom ? v.booking.web || '' : o.web || '')}" placeholder="${esc(base.booking?.web || 'https://…')}" inputmode="url" autocapitalize="off" spellcheck="false">
        <span class="hint">ถ้าลิงก์รับวันที่ได้ ใส่ {date} แอปจะเติมวันที่ที่เลือกให้</span></label>
      <label class="field">LINE ID<input name="line" value="${esc(v.custom ? v.booking.line || '' : o.line || '')}" placeholder="${esc(base.booking?.line || '@ไลน์ของสนาม')}" autocapitalize="off" spellcheck="false"></label>
      <label class="field">เบอร์โทร<input name="phone" value="${esc(v.custom ? v.booking.phone || '' : o.phone || '')}" placeholder="${esc(base.booking?.phone ? fmtPhone(base.booking.phone) : '0xx-xxx-xxxx')}" inputmode="tel"></label>
      <div class="sheet-actions">
        ${v.custom ? '<button type="button" class="btn danger" data-act="delete-venue">ลบสนามนี้</button>'
          : (settings.overrides[v.id] ? '<button type="button" class="btn" data-act="reset-venue">คืนค่าเดิม</button>' : '')}
        <button type="submit" class="btn primary">บันทึก</button>
      </div>
    </form>`, (el) => { el.dataset.v = v.id; });
}

function saveVenueForm(form) {
  const id = form.dataset.v;
  const f = Object.fromEntries(new FormData(form));
  const web = String(f.web || '').trim();
  if (web && !/^https:\/\//.test(web)) {
    toast('ลิงก์เว็บต้องขึ้นต้นด้วย https://');
    return;
  }
  const clean = { web, line: String(f.line || '').trim(), phone: String(f.phone || '').trim() };
  const custom = settings.custom.find((c) => c.id === id);
  if (custom) custom.booking = { web: clean.web || undefined, line: clean.line ? normalizeLineId(clean.line) : undefined, phone: clean.phone.replace(/[^\d+]/g, '') || undefined };
  else if (clean.web || clean.line || clean.phone) settings.overrides[id] = clean;
  else delete settings.overrides[id];
  saveSettings();
  closeSheet();
  render();
  toast('บันทึกช่องทางจองแล้ว');
}

function openAddVenueSheet() {
  openSheet(`
    <h2>เพิ่มสนามเอง</h2>
    <p class="lead">เก็บไว้ในเครื่องนี้ แสดงในรายการพร้อมระยะทาง</p>
    <form id="custom-form">
      <label class="field">ชื่อสนาม<input name="name" required maxlength="60"></label>
      <label class="field">ย่าน<input name="area" maxlength="60" placeholder="เช่น ตลาดพลู"></label>
      <label class="field">พิกัด<input name="loc" placeholder="13.7210, 100.4954 หรือวางลิงก์ Google Maps แบบยาว" autocapitalize="off" spellcheck="false">
        <span class="hint">ยืนอยู่ที่สนาม? กดปุ่มด้านล่างแทนได้</span></label>
      <button type="button" class="btn small" data-act="loc-here">${ICON.pin}ใช้ตำแหน่งปัจจุบัน</button>
      <div style="height:12px"></div>
      <label class="field">LINE ID<input name="line" placeholder="@ไลน์ของสนาม" autocapitalize="off"></label>
      <label class="field">เบอร์โทร<input name="phone" inputmode="tel"></label>
      <label class="field">เว็บจอง<input name="web" inputmode="url" placeholder="https://…" autocapitalize="off"></label>
      <div class="sheet-actions">
        <button type="button" class="btn" data-act="close-sheet">ยกเลิก</button>
        <button type="submit" class="btn primary">เพิ่มสนาม</button>
      </div>
    </form>`);
}

function parseLatLng(text) {
  const m = /(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{2,3}\.\d{3,})/.exec(String(text || ''));
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

function saveCustomVenue(form) {
  const f = Object.fromEntries(new FormData(form));
  const name = String(f.name || '').trim();
  const pos = parseLatLng(f.loc);
  if (!name) {
    toast('ใส่ชื่อสนาม');
    return;
  }
  if (!pos) {
    toast(/goo\.gl|maps\.app/.test(f.loc || '') ? 'ลิงก์ย่อใช้ไม่ได้ เปิดลิงก์แล้วคัดลอกพิกัดแทน' : 'ใส่พิกัด เช่น 13.7210, 100.4954');
    return;
  }
  const web = String(f.web || '').trim();
  settings.custom.push({
    id: `c-${uid().slice(0, 10)}`,
    name,
    area: String(f.area || '').trim(),
    lat: pos.lat,
    lng: pos.lng,
    indoor: null,
    kind: 'court',
    hours: Array.from({ length: 7 }, () => [6, 24]),
    booking: {
      web: /^https:\/\//.test(web) ? web : undefined,
      line: f.line ? normalizeLineId(f.line) : undefined,
      phone: String(f.phone || '').replace(/[^\d+]/g, '') || undefined,
    },
  });
  saveSettings();
  closeSheet();
  render();
  toast('เพิ่มสนามแล้ว');
}

/* ───────────── toast ───────────── */

let toastTimer;
function toast(msg, ms = 2800) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

/* ───────────── events ───────────── */

const confirmTimers = new Map();

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act]');
  if (!t) return;
  const act = t.dataset.act;
  const v = t.dataset.v ? venueById(t.dataset.v) : null;
  switch (act) {
    case 'date': setDate(t.dataset.date); break;
    case 'hour-': setHour(S.hour - 1); break;
    case 'hour+': setHour(S.hour + 1); break;
    case 'hours': setHours(Number(t.dataset.n)); break;
    case 'jump': setHour(Number(t.dataset.h)); break;
    case 'sort-near': settings.sort = 'near'; saveSettings(); renderList(); break;
    case 'sort-free': settings.sort = 'free'; saveSettings(); renderList(); break;
    case 'indoor': settings.indoorOnly = !settings.indoorOnly; saveSettings(); renderList(); break;
    case 'noauto': settings.hideAuto = !settings.hideAuto; saveSettings(); renderList(); break;
    case 'refresh': loadAvail(S.date, { force: true }); break;
    case 'goto-settings': location.hash = '#settings'; break;
    case 'goto-search': location.hash = '#search'; break;
    case 'origin':
      openSheet(`<h2>วัดระยะจาก</h2><p class="lead">ตอนนี้: ${esc(originLabel())}</p><div class="channel-list">
        <button class="btn" data-act="use-gps">${ICON.pin}ตำแหน่งปัจจุบันของฉัน</button>
        <button class="btn" data-act="use-home">${esc(HOME.label)}</button></div>`);
      break;
    case 'use-gps': useGps(); break;
    case 'use-home': settings.origin = null; saveSettings(); closeSheet(); render(); toast(`วัดระยะจาก ${HOME.label}`); break;
    case 'book': if (v) { closeSheet(); handOff(v, Number(t.dataset.i || 0)); } break;
    case 'lane': {
      if (!v) break;
      const ev = evaluate(v);
      const court = t.dataset.court;
      if (ev.kind === 'live' && ev.free.some((c) => c.name === court)) {
        handOff(v, 0, court);
      } else if (ev.kind === 'live') {
        const c = ev.day.courts.find((x) => x.name === court);
        if (!c) break;
        const one = { courts: [c] };
        const from = S.date === bkkDate() ? Math.max(AXIS[0], Math.ceil(bkkHourFloat())) : AXIS[0];
        const next = nextFree(one, Math.max(S.hour + 1, from), S.hours) || nextFree(one, from, S.hours);
        if (next) {
          setHour(next.start);
          toast(`${court} ว่าง ${fmtRange(next.start, S.hours)}`);
        } else toast(`${court} ไม่มีช่วงว่าง ${S.hours} ชม. ในวันนี้`);
      }
      break;
    }
    case 'save': if (v) openSaveSheet({ venueId: v.id }); break;
    case 'more': if (v) openVenueSheet(v); break;
    case 'ask': if (v) { closeSheet(); askVenue(v); } break;
    case 'peek': if (v) { closeSheet(); peekVenue(v); } break;
    case 'report': if (v) openReportSheet(v, t.dataset.date || S.date); break;
    case 'paste-reply': if (v) pasteReply(v, t.dataset.date || S.date); break;
    case 'ask-dismiss': dropAsk(t.dataset.v, t.dataset.date); renderBanners(); break;
    case 'paste-into':
      if (navigator.clipboard?.readText) {
        navigator.clipboard.readText().then((text) => {
          const ta = sheetRoot.querySelector('textarea[name="text"]');
          if (!ta || !RS) return;
          ta.value = text || '';
          RS.text = ta.value;
          applyParse();
        }).catch(() => toast('วางไม่ได้ แตะค้างในช่องข้อความแล้วเลือก วาง'));
      } else toast('แตะค้างในช่องข้อความแล้วเลือก วาง');
      break;
    case 'hcell': {
      if (!RS) break;
      const h = Number(t.dataset.h);
      if (RS.free.has(h)) { RS.free.delete(h); RS.busy.add(h); }
      else if (RS.busy.has(h)) RS.busy.delete(h);
      else RS.free.add(h);
      paintGrid();
      break;
    }
    case 'clear-report':
      if (RS) {
        clearReport(RS.v.id, sheetRoot.querySelector('input[name="date"]')?.value || RS.date);
        closeSheet();
        RS = null;
        render();
        toast('ลบคิวแล้ว');
      }
      break;
    case 'copy-msg':
      copyText(bookingText({ date: S.date, hour: S.hour, hours: S.hours, polite: settings.polite }))
        .then((ok) => toast(ok ? 'คัดลอกข้อความจองแล้ว' : 'คัดลอกไม่ได้'));
      break;
    case 'reset-venue': {
      const id = sheetRoot.querySelector('.sheet')?.dataset.v;
      delete settings.overrides[id];
      saveSettings();
      closeSheet();
      render();
      toast('คืนค่าเดิมแล้ว');
      break;
    }
    case 'delete-venue': {
      const id = sheetRoot.querySelector('.sheet')?.dataset.v;
      settings.custom = settings.custom.filter((c) => c.id !== id);
      saveSettings();
      closeSheet();
      render();
      toast('ลบสนามแล้ว');
      break;
    }
    case 'add-venue': openAddVenueSheet(); break;
    case 'loc-here':
      navigator.geolocation?.getCurrentPosition((pos) => {
        const input = sheetRoot.querySelector('input[name="loc"]');
        if (input) input.value = `${pos.coords.latitude.toFixed(5)}, ${pos.coords.longitude.toFixed(5)}`;
      }, () => toast('หาตำแหน่งไม่ได้'), { timeout: 12000 });
      break;
    case 'intent-save': {
      const it = load(K.intent, null);
      if (it) openSaveSheet(it);
      break;
    }
    case 'intent-dismiss': forget(K.intent); renderBanners(); break;
    case 'hide-install': save(K.hideInstall, true); renderBanners(); break;
    case 'new-booking': openSaveSheet({}); break;
    case 'edit-booking': openSaveSheet({ id: t.dataset.b }); break;
    case 'ics': {
      const b = bookings.find((x) => x.id === t.dataset.b);
      if (b) addToCalendar(b);
      break;
    }
    case 'delete-booking': {
      const id = t.dataset.b;
      if (!confirmTimers.has(id)) {
        t.textContent = 'แตะอีกครั้งเพื่อลบ';
        confirmTimers.set(id, setTimeout(() => { confirmTimers.delete(id); t.textContent = 'ลบ'; }, 3000));
        break;
      }
      clearTimeout(confirmTimers.get(id));
      confirmTimers.delete(id);
      bookings = bookings.filter((b) => b.id !== id);
      saveBookings();
      renderBookings();
      if (workerUrl() && settings.token) {
        api(`/api/bookings/${encodeURIComponent(id)}`, { method: 'DELETE' })
          .catch(() => save(K.tomb, [...new Set([...load(K.tomb, []), id])]));
      }
      toast('ลบการจองแล้ว');
      break;
    }
    case 'push-on': enablePush(t); break;
    case 'push-test': testPush(t); break;
    case 'apply-code': {
      const code = document.getElementById('setup-code')?.value || '';
      try {
        const { w, t: token } = JSON.parse(fromB64url(code));
        if (!/^(https:\/\/|http:\/\/localhost(:\d+)?)/.test(w) || !token) throw new Error('bad');
        applyServer(w, token);
        toast('เชื่อมเซิร์ฟเวอร์แล้ว');
      } catch {
        toast('รหัสตั้งค่าไม่ถูกต้อง');
      }
      break;
    }
    case 'save-server': {
      const url = document.getElementById('worker-url')?.value.trim() || '';
      if (url && !/^(https:\/\/|http:\/\/localhost(:\d+)?)/.test(url)) {
        toast('URL ต้องขึ้นต้นด้วย https://');
        break;
      }
      applyServer(url, document.getElementById('app-token')?.value);
      toast('บันทึกแล้ว กำลังทดสอบ');
      break;
    }
    case 'polite': settings.polite = t.dataset.p; saveSettings(); renderSettings(); break;
    case 'close-sheet': closeSheet(); break;
    default: break;
  }
});

document.addEventListener('submit', (e) => {
  const form = e.target;
  e.preventDefault();
  if (form.id === 'bk-form') submitBooking(form);
  else if (form.id === 'venue-form') saveVenueForm(form);
  else if (form.id === 'custom-form') saveCustomVenue(form);
  else if (form.id === 'report-form') saveReportForm(form);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSheet();
  if (e.target?.id === 'ruler') {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { setHour(S.hour - 1); e.preventDefault(); }
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { setHour(S.hour + 1); e.preventDefault(); }
  }
});

// Drag along the ruler: the window follows the finger, the list updates on release.
let drag = null;
function hourAt(el, clientX) {
  const r = el.getBoundingClientRect();
  const f = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  return AXIS[0] + f * SPAN - S.hours / 2;
}
document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest?.('#ruler');
  if (!el) return;
  drag = { el, id: e.pointerId };
  el.setPointerCapture?.(e.pointerId);
  setHour(hourAt(el, e.clientX), { light: true });
});
document.addEventListener('pointermove', (e) => {
  if (drag && e.pointerId === drag.id) setHour(hourAt(drag.el, e.clientX), { light: true });
});
const endDrag = (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  drag = null;
  persistSel();
  renderList();
};
document.addEventListener('pointerup', endDrag);
document.addEventListener('pointercancel', endDrag);

window.addEventListener('hashchange', setTabFromHash);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  maybePromptIntent();
  if (S.tab === 'search') {
    renderBanners();
    loadAvail(S.date);
  }
  if (S.tab === 'bookings') syncAll();
});
window.addEventListener('focus', maybePromptIntent);
setInterval(() => {
  if (S.tab === 'search' && document.visibilityState === 'visible' && !drag) loadAvail(S.date, { force: true });
}, REFRESH_MS);

/* ───────────── boot ───────────── */

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready).then((reg) => {
    S.reg = reg;
  }).catch(() => { /* offline-first is a bonus, not a requirement */ });
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.hash) location.hash = e.data.hash;
  });
}

initSelection();
setTabFromHash();
syncAll();
pushState().then((st) => {
  S.push = st;
  if (S.tab === 'bookings' && !sheetRoot.firstChild) renderBookings();
});
if (workerUrl()) {
  fetch(`${workerUrl()}/api/vapid`, { cache: 'no-store' }).then((r) => r.json()).then((d) => { S.vapidKey = d.publicKey || null; }).catch(() => {});
}
