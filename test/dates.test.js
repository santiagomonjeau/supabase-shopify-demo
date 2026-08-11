import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveRange, explicitRange, previousRange, zonedParts, zonedTimeToUtc } from '../src/dates.js';

const BA = 'America/Argentina/Buenos_Aires'; // UTC-3, no DST
const NY = 'America/New_York'; // UTC-5/-4, observes DST
const KOL = 'Asia/Kolkata'; // UTC+5:30, half-hour offset

test('local midnight maps to the right UTC instant', () => {
  // Buenos Aires is UTC-3, so local midnight is 03:00 UTC the same day.
  assert.equal(
    zonedTimeToUtc({ year: 2026, month: 8, day: 10 }, BA).toISOString(),
    '2026-08-10T03:00:00.000Z'
  );
  // Kolkata is UTC+5:30, so local midnight is 18:30 UTC the previous day.
  assert.equal(
    zonedTimeToUtc({ year: 2026, month: 8, day: 10 }, KOL).toISOString(),
    '2026-08-09T18:30:00.000Z'
  );
});

test('an order late at night belongs to the local day, not the UTC day', () => {
  // This is the bug the whole module exists to prevent. 01:30 UTC on Aug 11 is
  // 22:30 on Aug 10 in Buenos Aires. Counting by UTC date puts this order on
  // the wrong day, and "orders today" comes back wrong by one.
  const instant = new Date('2026-08-11T01:30:00Z');
  assert.equal(zonedParts(instant, BA).day, 10, 'local day is the 10th');

  const today = resolveRange('today', BA, instant);
  assert.equal(today.from_local_date, '2026-08-10');
  assert.ok(instant.toISOString() >= today.from && instant.toISOString() < today.to,
    'the order must fall inside "today"');
});

test('ranges are half-open so midnight is never double counted', () => {
  const now = new Date('2026-08-10T15:00:00Z');
  const today = resolveRange('today', BA, now);
  const yesterday = resolveRange('yesterday', BA, now);

  assert.equal(yesterday.to, today.from, 'yesterday ends exactly where today begins');
  // An order at exactly local midnight belongs to today, not yesterday.
  assert.ok(today.from >= yesterday.to);
});

test('this_week starts on Monday and stops at today', () => {
  // 2026-08-10 is a Monday: this_week is just that one day so far.
  const monday = resolveRange('this_week', BA, new Date('2026-08-10T15:00:00Z'));
  assert.equal(monday.from_local_date, '2026-08-10');
  assert.equal(monday.to_local_date_exclusive, '2026-08-11', 'asked on Monday, this_week is only today');

  // 2026-08-16 is the following Sunday — still the same week, and by Sunday
  // the week-so-far has caught up with the full calendar week.
  const sunday = resolveRange('this_week', BA, new Date('2026-08-16T15:00:00Z'));
  assert.equal(sunday.from_local_date, '2026-08-10', 'Sunday belongs to the week that began Monday');
  assert.equal(sunday.to_local_date_exclusive, '2026-08-17');
});

test('this_week and last_7_days are genuinely different', () => {
  // They coincide only on Sundays, which is exactly why the agent must not
  // treat "this week" and "the last 7 days" as interchangeable.
  const wednesday = new Date('2026-08-12T15:00:00Z');
  const week = resolveRange('this_week', BA, wednesday);
  const seven = resolveRange('last_7_days', BA, wednesday);

  assert.equal(week.from_local_date, '2026-08-10');
  assert.equal(seven.from_local_date, '2026-08-06');
  assert.notEqual(week.from, seven.from);
});

test('last_week is the full preceding Monday-to-Sunday', () => {
  const r = resolveRange('last_week', BA, new Date('2026-08-12T15:00:00Z'));
  assert.equal(r.from_local_date, '2026-08-03');
  assert.equal(r.to_local_date_exclusive, '2026-08-10');
});

test('month ranges roll over the year correctly', () => {
  const jan = resolveRange('this_month', BA, new Date('2026-01-15T15:00:00Z'));
  assert.equal(jan.from_local_date, '2026-01-01');
  assert.equal(jan.to_local_date_exclusive, '2026-02-01');

  const dec = resolveRange('this_month', BA, new Date('2026-12-15T15:00:00Z'));
  assert.equal(dec.to_local_date_exclusive, '2027-01-01');

  const lastFromJan = resolveRange('last_month', BA, new Date('2026-01-15T15:00:00Z'));
  assert.equal(lastFromJan.from_local_date, '2025-12-01');
  assert.equal(lastFromJan.to_local_date_exclusive, '2026-01-01');
});

test('DST transitions do not shift day boundaries', () => {
  // US DST began 2026-03-08. The day before, local midnight is UTC-5; after,
  // UTC-4. A naive fixed-offset implementation gets one of these wrong.
  const before = resolveRange('today', NY, new Date('2026-03-07T18:00:00Z'));
  assert.equal(before.from, '2026-03-07T05:00:00.000Z', 'EST: midnight is 05:00 UTC');

  const after = resolveRange('today', NY, new Date('2026-03-09T18:00:00Z'));
  assert.equal(after.from, '2026-03-09T04:00:00.000Z', 'EDT: midnight is 04:00 UTC');

  // The spring-forward day itself is 23 hours long, not 24.
  const dstDay = resolveRange('today', NY, new Date('2026-03-08T18:00:00Z'));
  const hours = (new Date(dstDay.to) - new Date(dstDay.from)) / 3_600_000;
  assert.equal(hours, 23, 'the day the clocks go forward is 23 hours');
});

test('half-hour offset zones are handled', () => {
  const r = resolveRange('today', KOL, new Date('2026-08-10T12:00:00Z'));
  assert.equal(r.from, '2026-08-09T18:30:00.000Z');
});

test('explicit ranges treat --to as inclusive, as a person would mean it', () => {
  const r = explicitRange('2026-08-01', '2026-08-10', BA);
  assert.equal(r.from_local_date, '2026-08-01');
  assert.equal(r.to_local_date_exclusive, '2026-08-11', 'the 10th is included');
  assert.equal(r.from, '2026-08-01T03:00:00.000Z');
});

test('a single-day explicit range covers exactly that day', () => {
  const r = explicitRange('2026-08-10', '2026-08-10', BA);
  const hours = (new Date(r.to) - new Date(r.from)) / 3_600_000;
  assert.equal(hours, 24);
});

test('malformed and reversed ranges are rejected, not guessed', () => {
  assert.throws(() => explicitRange('10/08/2026', '2026-08-10', BA), /YYYY-MM-DD/);
  assert.throws(() => explicitRange('2026-08-10', 'tomorrow', BA), /YYYY-MM-DD/);
  assert.throws(() => explicitRange('2026-08-20', '2026-08-10', BA), /before/);
});

test('an unknown range name lists the valid ones instead of guessing', () => {
  assert.throws(() => resolveRange('this_quarter', BA), /Unknown range "this_quarter"/);
  assert.throws(() => resolveRange('this_quarter', BA), /today, yesterday, this_week/);
});

// -------------------------------------------------- previousRange (comparisons)

test('the previous period ends exactly where the current one begins', () => {
  // No gap and no overlap: an order must fall in one period or the other, never
  // both, or a comparison double-counts it.
  const now = new Date('2026-08-11T15:00:00Z');
  for (const name of ['today', 'yesterday', 'this_week', 'last_week', 'last_7_days', 'this_month']) {
    const range = resolveRange(name, BA, now);
    const before = previousRange(range, BA);
    assert.equal(before.to, range.from, `${name}: previous period must abut the current one`);
  }
});

test('a day compares against the day before, a week against the week before', () => {
  const now = new Date('2026-08-11T15:00:00Z'); // Tuesday
  const before = previousRange(resolveRange('today', BA, now), BA);
  assert.equal(before.from_local_date, '2026-08-10');
  assert.equal(before.to_local_date_exclusive, '2026-08-11');

  // this_week on a Tuesday is Monday+Tuesday (2 days), so the comparable
  // "before" window is the same two weekdays last week, not the full week.
  const week = previousRange(resolveRange('this_week', BA, now), BA);
  assert.equal(week.from_local_date, '2026-08-08', 'the same two weekdays, one week back');
  assert.equal(week.to_local_date_exclusive, '2026-08-10');
});

test('a calendar month compares against the previous calendar month, not 31 days back', () => {
  // The trap: August has 31 days, so shifting by a day count would compare
  // August against 1–31 July offset by a day, overlapping and mis-stating July.
  const now = new Date('2026-08-11T15:00:00Z');
  const before = previousRange(resolveRange('this_month', BA, now), BA);
  assert.equal(before.from_local_date, '2026-07-01');
  assert.equal(before.to_local_date_exclusive, '2026-08-01');
});

test('a short February compares against January in full', () => {
  const now = new Date('2026-02-15T15:00:00Z');
  const before = previousRange(resolveRange('this_month', BA, now), BA);
  assert.equal(before.from_local_date, '2026-01-01');
  assert.equal(before.to_local_date_exclusive, '2026-02-01');
});

test('month comparisons roll back over the year boundary', () => {
  const now = new Date('2026-01-15T15:00:00Z');
  const before = previousRange(resolveRange('this_month', BA, now), BA);
  assert.equal(before.from_local_date, '2025-12-01');
  assert.equal(before.to_local_date_exclusive, '2026-01-01');
});

test('an explicit range compares against an equally long window before it', () => {
  const range = explicitRange('2026-08-05', '2026-08-11', BA); // 7 days inclusive
  const before = previousRange(range, BA);
  assert.equal(before.from_local_date, '2026-07-29');
  assert.equal(before.to_local_date_exclusive, '2026-08-05');

  const days = (new Date(before.to) - new Date(before.from)) / 86_400_000;
  assert.equal(days, 7, 'the comparison window must be the same length');
});

test('all_time has no period before it, and says so rather than inventing one', () => {
  assert.equal(previousRange(resolveRange('all_time', BA), BA), null);
  assert.equal(previousRange(null, BA), null);
});

test('previous periods survive a DST transition without changing length', () => {
  // US clocks go forward on 8 March 2026. A naive UTC shift would make the
  // comparison window 23 hours long and understate the period it compares to.
  const now = new Date('2026-03-15T16:00:00Z');
  const before = previousRange(resolveRange('last_7_days', NY, now), NY);
  assert.equal(before.from_local_date, '2026-03-02');
  assert.equal(before.to_local_date_exclusive, '2026-03-09');
  const hours = (new Date(before.to) - new Date(before.from)) / 3_600_000;
  assert.equal(hours, 167, 'seven local days across a spring-forward is 167 hours');
});
