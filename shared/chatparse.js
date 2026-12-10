// Read a venue's LINE reply ("ว่าง 18.00-20.00 ค่ะ", "เต็มถึง 2 ทุ่ม หลังจากนั้นว่าง") into free/busy hours.
// Pure and offline. Hours are whole Bangkok hours; values past 24 mean after midnight (25 = 01:00).
// The result is a suggestion: the app shows it on an hour grid the person can correct before saving.
//
// parseReply(text, { open, close, askFrom, askTo })
//   → { free: [h…], busy: [h…], courts: [label…], understood, summary }

const THAI_DIGITS = '๐๑๒๓๔๕๖๗๘๙';
const NUM_WORDS = [
  ['สิบสอง', 12], ['สิบเอ็ด', 11], ['สิบ', 10], ['เก้า', 9], ['แปด', 8], ['เจ็ด', 7],
  ['หก', 6], ['ห้า', 5], ['สี่', 4], ['สาม', 3], ['สอง', 2], ['หนึ่ง', 1],
];
const MONTH_AFTER = /^\s*(ม\.?ค|ก\.?พ|มี\.?ค|เม\.?ย|พ\.?ค|มิ\.?ย|ก\.?ค|ส\.?ค|ก\.?ย|ต\.?ค|พ\.?ย|ธ\.?ค|มกรา|กุมภา|มีนา|เมษา|พฤษภา|มิถุนา|กรกฎา|สิงหา|กันยา|ตุลา|พฤศจิกา|ธันวา|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/;
const NOT_TIME_AFTER = /^\s*(คน|ท่าน|บาท|฿|ชม|ชั่วโมง|hrs?\b|hours?|นาที|mins?\b|คอร์ท|คอร์ต|คอท|สนาม|courts?|ลูก|ใบ|%|ครั้ง)/;
const NOT_TIME_BEFORE = /(วันที่|(?:คอร์ท|คอร์ต|คอท|สนาม|court)\s*(?:ที่)?|เบอร์|โทร|no\.?|#)\s*$/;
const RANGE_JOIN = /^\s*(-|ถึง|จนถึง|to|ไป|till|until)\s*$/;
const START_BEFORE = /(หลัง|ตั้งแต่|เริ่ม|from|after|since)\s*$/;
const END_BEFORE = /(ก่อน|จนถึง|ถึง|before|until|till)\s*$/;
const START_AFTER = /^\s*(เป็นต้นไป|ขึ้นไป|เป็นไป|ไปจนปิด|จนปิด|onwards?)/;
// busy words first so "ไม่ว่าง" never reads as "ว่าง"
const KEYWORD = /(ไม่ว่าง|เต็ม|ไม่มี|จองแล้ว|ติดจอง|มีคนจอง|ไม่ได้|ไม่สะดวก|ยกเว้น|นอกจาก|except|full|booked|unavailable|not available|no court|ว่าง|เหลือ|available|free|จองได้|ได้ค่ะ|ได้ครับ|ได้คะ|ได้นะ)/g;
const BUSY_WORD = /^(ไม่ว่าง|เต็ม|ไม่มี|จองแล้ว|ติดจอง|มีคนจอง|ไม่ได้|ไม่สะดวก|ยกเว้น|นอกจาก|except|full|booked|unavailable|not available|no court)$/;
const CLOSED = /ปิด/;
const ALL_DAY = /(ทั้งวัน|ทุกช่วง|ทุกเวลา|ตลอดวัน|ทุกชั่วโมง|all day|any ?time)/;
const AFTER_THAT = /(หลังจากนั้น|หลังจากนี้|หลังนั้น|ต่อจากนั้น|after that)/;
const COURT = /(?:คอร์ท|คอร์ต|คอท|court|สนาม)\s*(?:ที่\s*)?([0-9]+|[a-z]+|[ก-๙]+)/g;
const OUR_QUESTION = /สวัสดี[^\n]*?(ขอเช็คคอร์ทว่าง|ขอจองคอร์ทเทนนิส)[^\n]*/g;
const ENDER = /(ค่ะ|คะ|ครับ|จ้า|จ้ะ|นะ)(\s+|$)/;

const pad = (n) => String(n).padStart(2, '0');
const stamp = (h, half) => ` ${pad(h)}:${half ? '30' : '00'} `;

/** Lower-case, Arabic digits, one kind of dash, colloquial Thai hours → HH:MM. */
export function normalize(text) {
  let s = String(text || '').replace(OUR_QUESTION, ' ').toLowerCase();
  s = s.replace(/[๐-๙]/g, (d) => String(THAI_DIGITS.indexOf(d)));
  s = s.replace(/[–—‐−~]/g, '-');
  s = s.replace(/(\d)\s*น\./g, '$1 ');
  for (const [w, n] of NUM_WORDS) s = s.replace(new RegExp(`${w}(?=\\s*(?:โมง|ทุ่ม))`, 'g'), String(n));
  s = s.replace(/ทุ่ม(?:นึง|หนึ่ง)/g, '1 ทุ่ม');
  s = s.replace(/เที่ยงคืน/g, stamp(24));
  s = s.replace(/ตี\s*(\d)(?!\d)\s*(ครึ่ง)?/g, (_, n, half) => stamp(24 + Number(n), half));
  s = s.replace(/(\d{1,2})\s*ทุ่ม\s*(ครึ่ง)?/g, (_, n, half) => stamp(18 + Number(n), half));
  s = s.replace(/ทุ่มครึ่ง/g, stamp(19, true)).replace(/ทุ่ม/g, stamp(19));
  s = s.replace(/บ่ายโมง\s*(ครึ่ง)?/g, (_, half) => stamp(13, half));
  s = s.replace(/บ่าย\s*(\d{1,2})\s*(?:โมง)?\s*(ครึ่ง)?/g, (_, n, half) => stamp(Number(n) < 12 ? 12 + Number(n) : Number(n), half));
  s = s.replace(/(\d{1,2})\s*โมงเย็น\s*(ครึ่ง)?/g, (_, n, half) => stamp(Number(n) <= 6 ? 12 + Number(n) : Number(n), half));
  s = s.replace(/(\d{1,2})\s*โมงเช้า\s*(ครึ่ง)?/g, (_, n, half) => stamp(Number(n), half));
  s = s.replace(/(\d{1,2})\s*โมง\s*(ครึ่ง)?/g, (_, n, half) => {
    const v = Number(n);
    return stamp(v >= 7 && v <= 12 ? v : v + 12, half);
  });
  s = s.replace(/เที่ยง(?:วัน)?/g, stamp(12));
  s = s.replace(/(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/g, (_, h, m, ap) => {
    let v = Number(h) % 12;
    if (ap.startsWith('p')) v += 12;
    return ` ${pad(v)}:${m || '00'} `;
  });
  return s.replace(/[ \t]+/g, ' ');
}

/** Split on line breaks, commas, joining words and Thai sentence enders (kept with their sentence). */
function clausesOf(s) {
  const out = [];
  const guarded = s.replace(/ตั้งแต่/g, '\u0001'); // "since" must not split on its แต่
  for (const raw of guarded.split(/\n|,|;|\||(?=ยกเว้น|นอกจาก|except)|และ|กับ|แต่|ส่วน/)) {
    const piece = raw.replace(/\u0001/g, 'ตั้งแต่');
    let rest = piece;
    let m;
    while ((m = ENDER.exec(rest))) {
      out.push(rest.slice(0, m.index + m[1].length));
      rest = rest.slice(m.index + m[0].length);
    }
    out.push(rest);
  }
  return out.map((c) => c.trim()).filter(Boolean);
}

/** Time-looking numbers with position and whether the hour is unambiguous. */
function timeTokens(clause) {
  const out = [];
  const re = /(\d{1,2})(?:[:.](\d{2}))?/g;
  let m;
  while ((m = re.exec(clause))) {
    const prev = clause[m.index - 1] || '';
    const next = clause[m.index + m[0].length] || '';
    if (/[\d/]/.test(prev) || /[\d/]/.test(next)) continue;
    const before = clause.slice(Math.max(0, m.index - 12), m.index);
    const after = clause.slice(m.index + m[0].length, m.index + m[0].length + 12);
    const joined = /^\s*(-|ถึง|to)/.test(after) || /(-|ถึง|to)\s*$/.test(before);
    if (MONTH_AFTER.test(after)) continue;
    // "2 คอร์ท", "2 ชม.", "คอร์ท 2", "วันที่ 12" are counts or labels; "18-20 คอร์ทดำ" and "คอร์ท 19.00" are times
    if (m[2] == null && !joined && (NOT_TIME_AFTER.test(after) || NOT_TIME_BEFORE.test(before))) continue;
    const h = Number(m[1]);
    const min = m[2] == null ? 0 : Number(m[2]);
    if (h > 26 || min > 59) continue;
    const explicit = h === 0 || h >= 13 || (m[1].length === 2 && m[1][0] === '0');
    // a lone 1–5 with no minutes is more likely a count than a time
    if (m[2] == null && h < 6 && !explicit && !joined && !START_BEFORE.test(before) && !END_BEFORE.test(before)) continue;
    out.push({ v: h + min / 60, explicit, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

const readings = (t) => (t.explicit || t.v >= 12 ? [t.v] : [t.v, t.v + 12]);

function pickSingle(t, ctx) {
  const ok = readings(t).filter((v) => v >= ctx.open && v < ctx.close);
  return ok.length ? ok.sort((a, b) => Math.abs(a - ctx.hint) - Math.abs(b - ctx.hint))[0] : null;
}

function pickRange(a, b, ctx) {
  let best = null;
  for (const x of readings(a)) {
    for (const y of readings(b)) {
      if (!(y > x) || x < ctx.open || y > ctx.close) continue;
      const score = Math.abs((x + y) / 2 - ctx.hint) + (y - x > 8 ? 10 : 0);
      if (!best || score < best.score) best = { x, y, score };
    }
  }
  return best && [best.x, best.y];
}

/** Free: whole hours fully inside [a, b). Busy: any hour it touches. */
function hoursOf([a, b], kind) {
  const out = [];
  if (kind === 'free') for (let h = Math.ceil(a - 1e-9); h + 1 <= b + 1e-9; h++) out.push(h);
  else for (let h = Math.floor(a); h < b - 1e-9; h++) out.push(h);
  return out;
}

/** One clause can hold "18.00 เต็ม 20.00 ว่าง" or "เต็ม 18.00 ว่าง 20.00": split it at its keywords. */
function segmentsOf(clause, inherited) {
  const kws = [...clause.matchAll(KEYWORD)].map((m) => ({ i: m.index, end: m.index + m[0].length, kind: BUSY_WORD.test(m[0]) ? 'busy' : 'free' }));
  if (!kws.length) return [{ text: clause, kind: inherited, said: false }];
  if (new Set(kws.map((k) => k.kind)).size === 1) return [{ text: clause, kind: kws[0].kind, said: true }];
  const first = timeTokens(clause)[0];
  const keywordFirst = !first || kws[0].i < first.start;
  const segs = [];
  if (keywordFirst) {
    // cut right after the last time of each keyword, so "… 18-20 คอร์ทดำเต็ม" keeps คอร์ทดำ with เต็ม
    const toks = timeTokens(clause);
    const cuts = [0];
    for (let n = 1; n < kws.length; n++) {
      const inside = toks.filter((t) => t.start >= kws[n - 1].end && t.end <= kws[n].i);
      cuts.push(inside.length ? inside[inside.length - 1].end : kws[n].i);
    }
    cuts.push(clause.length);
    kws.forEach((k, n) => segs.push({ text: clause.slice(cuts[n], cuts[n + 1]), kind: k.kind, said: true }));
  } else {
    let from = 0;
    for (const k of kws) {
      segs.push({ text: clause.slice(from, k.end), kind: k.kind, said: true });
      from = k.end;
    }
    if (from < clause.length) segs.push({ text: clause.slice(from), kind: kws[kws.length - 1].kind, said: true });
  }
  return segs;
}

const fmt = (h) => `${pad(((h % 24) + 24) % 24)}:00`;
function runText(hours) {
  const out = [];
  for (const h of [...hours].sort((x, y) => x - y)) {
    const last = out[out.length - 1];
    if (last && last[1] === h) last[1] = h + 1;
    else out.push([h, h + 1]);
  }
  return out.map(([a, b]) => `${fmt(a)}–${fmt(b)}`).join(', ');
}

export function parseReply(text, { open = 6, close = 24, askFrom = 17, askTo = 22 } = {}) {
  const ctx = { open, close, hint: (askFrom + askTo) / 2 };
  const clauses = clausesOf(normalize(text));
  const anyTimes = clauses.some((c) => timeTokens(c).length || ALL_DAY.test(c));

  const state = new Map(); // hour → 'free' | 'busy', later statements win
  const courts = new Set();
  let polarity = 'free';
  let lastTime = null;
  let understood = false;

  const apply = ([a, b], kind, courtSpecific) => {
    for (const h of hoursOf([a, b], kind)) {
      if (h < open || h >= close) continue;
      if (kind === 'busy' && courtSpecific && state.get(h) === 'free') continue; // another court may be free
      state.set(h, kind);
    }
    understood = true;
  };

  for (const clause of clauses) {
    for (const seg of segmentsOf(clause, polarity)) {
      polarity = seg.kind;
      const kind = seg.kind;
      const labels = [...seg.text.matchAll(COURT)].map((x) => x[1]);
      if (kind === 'free') labels.forEach((c) => courts.add(c));
      const courtSpecific = labels.length > 0;
      const toks = timeTokens(seg.text);

      if (!toks.length) {
        if (ALL_DAY.test(seg.text)) apply([open, close], kind, courtSpecific);
        else if (AFTER_THAT.test(seg.text) && lastTime != null) apply([lastTime, close], kind, courtSpecific);
        else if (!anyTimes && seg.said && !courtSpecific) apply([askFrom, askTo], kind, false);
        continue;
      }
      for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        const n = toks[i + 1];
        if (n && RANGE_JOIN.test(seg.text.slice(t.end, n.start))) {
          const r = pickRange(t, n, ctx);
          if (r) {
            apply(r, kind, courtSpecific);
            lastTime = r[1];
          }
          i++;
          continue;
        }
        const v = pickSingle(t, ctx);
        if (v == null) continue;
        const before = seg.text.slice(Math.max(0, t.start - 12), t.start);
        const after = seg.text.slice(t.end, t.end + 14);
        if (START_BEFORE.test(before) || START_AFTER.test(after)) apply([v, close], kind, courtSpecific);
        else if (END_BEFORE.test(before)) apply([open, v], kind, courtSpecific);
        else if (CLOSED.test(seg.text) && kind !== 'free') apply([v, close], 'busy', false);
        else apply([v, v + 1], kind, courtSpecific);
        lastTime = v;
      }
    }
  }

  const free = [...state].filter(([, k]) => k === 'free').map(([h]) => h).sort((a, b) => a - b);
  const busy = [...state].filter(([, k]) => k === 'busy').map(([h]) => h).sort((a, b) => a - b);
  const parts = [];
  if (free.length) parts.push(`ว่าง ${runText(free)}`);
  if (busy.length) parts.push(`เต็ม ${runText(busy)}`);
  return {
    free,
    busy,
    courts: [...courts],
    understood,
    summary: parts.join(' และ ') || 'อ่านเวลาไม่ออก แตะช่องชั่วโมงเพื่อใส่เอง',
  };
}
