import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReply, normalize } from '../shared/chatparse.js';

const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);
const MOMO = { open: 6, close: 26, askFrom: 17, askTo: 22 };
const EVENING = { open: 6, close: 24, askFrom: 17, askTo: 22 };

const cases = [
  ['plain range', 'ว่างค่ะ 18.00-20.00', EVENING, range(18, 20), []],
  ['two ranges joined by กับ', 'วันเสาร์ว่าง 19:00-21:00 กับ 21-23 ค่ะ', EVENING, range(19, 23), []],
  ['busy then open-ended free', '18.00 เต็มแล้วค่ะ ว่าง 20.00 เป็นต้นไป', EVENING, range(20, 24), [18]],
  ['Thai evening hours', 'ว่างหลัง 2 ทุ่มค่ะ', MOMO, range(20, 26), []],
  ['full all day', 'เต็มทั้งวันค่ะ', EVENING, [], range(6, 24)],
  ['free all day', 'ว่างทุกช่วงเลยครับ', EVENING, range(6, 24), []],
  ['no time, busy → asked window', 'ไม่ว่างค่ะ', EVENING, [], range(17, 22)],
  ['no time, free → asked window', 'ได้ค่ะ ว่างค่ะ', EVENING, range(17, 22), []],
  ['โมงเย็น to ทุ่ม', 'ว่าง 6 โมงเย็นถึง 1 ทุ่ม', EVENING, [18], []],
  ['ambiguous 8-10 in the evening', 'ว่าง 8-10 ค่ะ', EVENING, [20, 21], []],
  ['ambiguous 8-10 in the morning', 'ว่าง 8-10 ค่ะ', { open: 6, close: 24, askFrom: 7, askTo: 11 }, [8, 9], []],
  ['court count is not a time', 'ว่าง 2 คอร์ท 19.00-21.00', EVENING, [19, 20], []],
  ['date and price are not times', 'วันที่ 12 ธ.ค. ราคา 600 บาท ว่าง 20:00-22:00', EVENING, [20, 21], []],
  ['english pm', 'available 7-9pm', EVENING, [19, 20], []],
  ['before 5 pm', 'ว่างก่อน 5 โมงเย็น', EVENING, range(6, 17), []],
  ['half hours: free only for whole hours', 'ว่าง 19.30-21.30', EVENING, [20], []],
  ['Thai digits', 'ว่าง ๑๘.๐๐-๒๐.๐๐ ค่ะ', EVENING, [18, 19], []],
  ['busy until, then after that free', 'ตอนนี้คิวเต็มถึง 20.00 ค่ะ หลังจากนั้นว่าง', EVENING, range(20, 24), range(6, 20)],
  ['range ending in โมงเย็น', 'ว่างช่วง 4-6 โมงเย็นค่ะ', EVENING, [16, 17], []],
  ['postfix keywords in one clause', '18.00 เต็ม 20.00 ว่าง', EVENING, [20], [18]],
  ['prefix keywords in one clause', 'เต็ม 18.00 ว่าง 20.00', EVENING, [20], [18]],
  ['all free except', 'ว่างทุกช่วง ยกเว้น 19-21', EVENING, [...range(6, 19), ...range(21, 24)], [19, 20]],
  ['court specific busy does not hide another free court', 'คอร์ทชมพูว่าง 18-20 คอร์ทดำเต็ม 18-20', EVENING, [18, 19], []],
  ['after midnight', 'ว่างตั้งแต่ 5 ทุ่มถึงตี 1', MOMO, [23, 24], []],
  ['our own question pasted along is ignored', 'สวัสดีครับ ขอเช็คคอร์ทว่าง วันเสาร์ที่ 12 ธ.ค. ช่วง 17:00–22:00 มีว่างช่วงไหนบ้างครับ\nว่าง 21.00-22.00 ค่ะ', EVENING, [21], []],
  ['phone number ignored', 'ว่าง 19-21 ติดต่อ 083-541-0224', EVENING, [19, 20], []],
  ['court label before range', 'คอร์ท 2 ว่าง 19-21 ค่ะ', EVENING, [19, 20], []],
  ['ทุ่ม to ทุ่ม', 'ว่าง 2 ทุ่ม-4 ทุ่ม', EVENING, [20, 21], []],
  ['เหลือ means free', 'เหลือคอร์ทเดียว 20.00-22.00 ค่ะ', EVENING, [20, 21], []],
  ['line per status', '18.00-20.00 ว่างค่ะ\n20.00-22.00 เต็มค่ะ', EVENING, [18, 19], [20, 21]],
  ['english full', 'Sorry, fully booked today', EVENING, [], range(17, 22)],
];

for (const [name, text, opts, free, busy] of cases) {
  test(`reply: ${name}`, () => {
    const r = parseReply(text, opts);
    assert.deepEqual({ free: r.free, busy: r.busy }, { free, busy }, `${text}\n→ ${normalize(text)}\n→ ${r.summary}`);
    assert.equal(r.understood, true);
  });
}

test('reply: nothing readable', () => {
  const r = parseReply('ขอบคุณค่ะ 🙏', EVENING);
  assert.equal(r.understood, false);
  assert.deepEqual([r.free, r.busy], [[], []]);
  assert.match(r.summary, /แตะช่องชั่วโมง/);
});

test('reply: courts and summary', () => {
  const r = parseReply('คอร์ท 2 ว่าง 18.00-20.00 ค่ะ', EVENING);
  assert.deepEqual(r.courts, ['2']);
  assert.equal(r.summary, 'ว่าง 18:00–20:00');
});
