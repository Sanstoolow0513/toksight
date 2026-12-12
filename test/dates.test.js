import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  dateParts,
  dayKeyToTs,
  eachDay,
  endOfDay,
  groupingTimezone,
  localTimezone,
  parseDateArg,
  startOfDay,
  startOfMonth,
  stepDay,
  validateTimezone,
} from '../src/dates.js';
import { localDate } from '../src/aggregate.js';

// 2026 DST transition dates in US zones (Mar 8, Nov 1) and an EU-adjacent
// day, plus ordinary days. Every assertion is about LOCAL calendar
// semantics, so it holds in any timezone — fixed-offset zones simply treat
// the transition dates as ordinary days, which these invariants allow.
const DAYS = ['2026-03-07', '2026-03-08', '2026-10-31', '2026-11-01', '2026-09-02'];

// A timestamp inside the local calendar day `key` (noon-ish, safely inside
// even a 23h DST day).
const inDay = (key) => dayKeyToTs(key) + 12 * 3600e3;

// The calendar day `key + n`, computed via the Date constructor's overflow
// handling — a different API path than stepDay's setDate, so the two can
// legitimately be cross-checked.
function advanceDayKey(key, n) {
  const [y, m, d] = key.split('-').map(Number);
  return localDate(new Date(y, m - 1, d + n).getTime());
}

test('endOfDay is the last ms of the same local day', () => {
  for (const day of DAYS) {
    const x = inDay(day);
    assert.equal(endOfDay(x), startOfDay(stepDay(x, 1)) - 1, day);
    assert.equal(localDate(endOfDay(x)), day, day);
  }
});

test('startOfDay truncates to the local midnight', () => {
  for (const day of DAYS) {
    const x = inDay(day);
    assert.equal(localDate(startOfDay(x)), day, day);
    assert.equal(startOfDay(x) <= x, true, day);
  }
});

test('stepDay(x, n) lands on the local calendar day x + n', () => {
  for (const day of DAYS) {
    const x = inDay(day);
    for (const n of [1, -1, 6, -6, 30]) {
      assert.equal(localDate(stepDay(x, n)), advanceDayKey(day, n), `${day} +${n}`);
    }
    // Stepping always produces a local midnight.
    const stepped = stepDay(x, 7);
    assert.equal(stepped, startOfDay(stepped), day);
  }
});

test('eachDay yields one consecutive local midnight per day, inclusive of both ends', () => {
  for (const day of DAYS) {
    const start = stepDay(inDay(day), -2);
    const end = stepDay(inDay(day), 2);
    const mids = [...eachDay(start, end)];
    assert.equal(mids.length, 5, day);
    for (const ts of mids) {
      assert.equal(ts, startOfDay(ts), day); // every yield is a local midnight
    }
    assert.equal(new Set(mids.map(localDate)).size, 5, day); // distinct calendar days
    assert.equal(mids[0], start, day);
    assert.equal(mids[4], end, day);
  }
});

test('eachDay snaps an off-midnight start to its local midnight', () => {
  const noon = inDay('2026-09-02');
  const mids = [...eachDay(noon, inDay('2026-09-03'))];
  assert.deepEqual(mids.map(localDate), ['2026-09-02', '2026-09-03']);
});

test('startOfMonth is the first local midnight of the month', () => {
  for (const day of ['2026-03-08', '2026-11-01', '2026-09-02', '2026-12-31']) {
    const ts = inDay(day);
    const som = startOfMonth(ts);
    const d = new Date(som);
    assert.equal(d.getDate(), 1, day);
    assert.equal(d.getMonth(), new Date(ts).getMonth(), day);
    assert.equal(d.getFullYear(), new Date(ts).getFullYear(), day);
    assert.equal(som, startOfDay(som), day);
  }
});

test('dayKeyToTs is the inverse of localDate and rejects non-dates', () => {
  for (const day of DAYS) {
    const ts = dayKeyToTs(day);
    assert.equal(localDate(ts), day, day);
    assert.equal(ts, startOfDay(ts), day);
  }
  assert.equal(dayKeyToTs('2026-9-2'), null); // not zero-padded
  assert.equal(dayKeyToTs('not-a-date'), null);
  assert.equal(dayKeyToTs(null), null);
});

test('parseDateArg maps to inclusive local-day boundaries', () => {
  for (const day of DAYS) {
    assert.equal(parseDateArg(day, 'start'), dayKeyToTs(day), day);
    assert.equal(parseDateArg(day, 'end'), endOfDay(dayKeyToTs(day)), day);
    assert.equal(localDate(parseDateArg(day, 'end')), day, day);
  }
  assert.throws(() => parseDateArg('2026/08/10', 'start'), /invalid date "2026\/08\/10"/);
  assert.throws(() => parseDateArg('', 'start'), /invalid date ""/);
  // Whitespace tolerance is preserved.
  assert.equal(parseDateArg(' 2026-09-02 ', 'start'), dayKeyToTs('2026-09-02'));
});

test('explicit IANA zones use their own midnight, independent of the host zone', () => {
  assert.equal(dayKeyToTs('2026-09-30', 'Asia/Shanghai'), Date.parse('2026-09-29T16:00:00Z'));
  assert.equal(dayKeyToTs('2026-09-30', 'Asia/Kathmandu'), Date.parse('2026-09-29T18:15:00Z'));
  const instant = Date.parse('2026-09-30T01:00:00Z');
  assert.equal(localDate(instant, 'Asia/Shanghai'), '2026-09-30');
  assert.equal(localDate(instant, 'America/Los_Angeles'), '2026-09-29');
  assert.equal(startOfMonth(instant, 'America/Los_Angeles'), Date.parse('2026-09-01T07:00:00Z'));
  assert.equal(dayKeyToTs('2026-02-29', 'Asia/Shanghai'), null);
  for (const zone of ['', 'not/a-zone', '+08:00', null]) assert.throws(() => validateTimezone(zone), /invalid timezone/);
  assert.equal(validateTimezone('Asia/Shanghai'), 'Asia/Shanghai');
});

test('only the host timezone can use native Date getters for grouping', () => {
  const host = localTimezone();
  const other = host === 'Asia/Shanghai' ? 'America/Los_Angeles' : 'Asia/Shanghai';
  assert.equal(groupingTimezone(host), undefined);
  assert.equal(groupingTimezone(other), other);
  for (const iso of ['2026-03-08T09:59:59Z', '2026-03-08T10:00:00Z', '2026-11-01T08:30:00Z', '2026-11-01T09:30:00Z']) {
    const ts = Date.parse(iso);
    assert.deepEqual(dateParts(ts, groupingTimezone(host)), dateParts(ts, host));
  }
});

test('explicit zones include complete spring and fall days without splitting hours', () => {
  const zone = 'America/Los_Angeles';
  for (const [date, hours] of [['2026-03-08', 23], ['2026-11-01', 25]]) {
    const first = parseDateArg(date, 'start', zone), last = parseDateArg(date, 'end', zone);
    assert.equal(last - first + 1, hours * 3600000);
    const dates = [...eachDay(stepDay(first, -1, zone), stepDay(first, 1, zone), zone)].map((ts) => localDate(ts, zone));
    assert.equal(dates.length, 3);
    assert.equal(new Set(dates).size, 3);
    assert.equal(dates[1], date);
    assert.equal(localDate(last, zone), date);
  }
  assert.equal(dayKeyToTs('2018-11-04', 'America/Sao_Paulo'), Date.parse('2018-11-04T03:00:00Z'));
  assert.equal(dayKeyToTs('2011-12-30', 'Pacific/Apia'), null);
  const apia = dayKeyToTs('2011-12-31', 'Pacific/Apia');
  assert.equal(localDate(stepDay(apia, -1, 'Pacific/Apia'), 'Pacific/Apia'), '2011-12-29');
});
