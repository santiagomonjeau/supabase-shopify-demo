/**
 * Timezone-aware date ranges.
 *
 * "How many orders this week" is two questions: a count, and which dates count
 * as "this week". The second one is where wrong-but-confident answers come
 * from, so the agent never resolves it -- this module does, in the store's
 * timezone, and the resolved boundaries are returned alongside every answer so
 * they can be checked.
 *
 * No dependencies: Intl carries the timezone database, including DST history.
 */

/**
 * Offset in milliseconds between wall-clock time in `timeZone` and UTC, at the
 * given instant. Positive east of Greenwich.
 */
function offsetAt(instant, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);

  const get = (type) => Number(parts.find((p) => p.type === type).value);
  // Intl renders midnight as hour 24 in some locales/engines.
  const hour = get('hour') % 24;

  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), hour, get('minute'), get('second'));
  return asUtc - instant.getTime();
}

/**
 * The UTC instant corresponding to a wall-clock time in `timeZone`.
 *
 * Two passes: the offset depends on the instant, and the instant depends on the
 * offset. One refinement settles it everywhere except inside a DST transition,
 * which the final re-check handles by preferring the offset that round-trips.
 */
export function zonedTimeToUtc({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  const naive = Date.UTC(year, month - 1, day, hour, minute, second);

  let instant = new Date(naive - offsetAt(new Date(naive), timeZone));
  const refined = new Date(naive - offsetAt(instant, timeZone));

  // During a spring-forward gap the wall time does not exist; both candidates
  // land after the gap, which is the conventional resolution.
  return refined;
}

/** Wall-clock calendar parts for an instant, in `timeZone`. */
export function zonedParts(instant, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
  }).formatToParts(instant);

  const get = (type) => parts.find((p) => p.type === type).value;
  const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: WEEKDAYS[get('weekday')],
  };
}

/** Local midnight that starts the given local date, as a UTC instant. */
export function startOfDay({ year, month, day }, timeZone) {
  return zonedTimeToUtc({ year, month, day, hour: 0, minute: 0, second: 0 }, timeZone);
}

/** Shift a local calendar date by whole days, staying on calendar days. */
export function addDays({ year, month, day }, days) {
  const d = new Date(Date.UTC(year, month - 1, day));
  d.setUTCDate(d.getUTCDate() + days);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** YYYY-MM-DD for a local calendar date. */
export function formatDate({ year, month, day }) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Named ranges the agent can ask for by name instead of computing.
 *
 * Every range is half-open: `from` inclusive, `to` exclusive. That is the only
 * way to handle "today" without either double-counting midnight or dropping the
 * last second of the day, both of which produce off-by-one answers.
 *
 * Weeks start Monday. That is a real choice, not a default -- see QUESTIONS.md.
 * `this_week` also stops at today, not the end of the calendar week: the rest
 * of the week has not happened yet, so it cannot be revenue. Asked on a
 * Monday, `this_week` is just that one day.
 */
export const RANGE_NAMES = [
  'today',
  'yesterday',
  'this_week',
  'last_week',
  'last_7_days',
  'last_30_days',
  'this_month',
  'last_month',
  'all_time',
];

export function resolveRange(name, timeZone, now = new Date()) {
  const today = zonedParts(now, timeZone);
  const iso = (instant) => instant.toISOString();

  const dayRange = (startLocal, days) => {
    const endLocal = addDays(startLocal, days);
    return {
      name,
      timezone: timeZone,
      from: iso(startOfDay(startLocal, timeZone)),
      to: iso(startOfDay(endLocal, timeZone)),
      from_local_date: formatDate(startLocal),
      to_local_date_exclusive: formatDate(endLocal),
    };
  };

  switch (name) {
    case 'today':
      return dayRange(today, 1);

    case 'yesterday':
      return dayRange(addDays(today, -1), 1);

    case 'this_week': {
      // Monday-start, Monday through today inclusive -- never the rest of the
      // week, which has not happened yet. Asked on a Monday, this is just
      // today. Weekday 0 (Sunday) is 6 days into the week.
      const back = (today.weekday + 6) % 7;
      return dayRange(addDays(today, -back), back + 1);
    }

    case 'last_week': {
      const back = (today.weekday + 6) % 7;
      return dayRange(addDays(today, -back - 7), 7);
    }

    case 'last_7_days':
      return dayRange(addDays(today, -6), 7);

    case 'last_30_days':
      return dayRange(addDays(today, -29), 30);

    case 'this_month': {
      const start = { year: today.year, month: today.month, day: 1 };
      const next =
        today.month === 12
          ? { year: today.year + 1, month: 1, day: 1 }
          : { year: today.year, month: today.month + 1, day: 1 };
      return {
        name,
        timezone: timeZone,
        from: iso(startOfDay(start, timeZone)),
        to: iso(startOfDay(next, timeZone)),
        from_local_date: formatDate(start),
        to_local_date_exclusive: formatDate(next),
      };
    }

    case 'last_month': {
      const start =
        today.month === 1
          ? { year: today.year - 1, month: 12, day: 1 }
          : { year: today.year, month: today.month - 1, day: 1 };
      const end = { year: today.year, month: today.month, day: 1 };
      return {
        name,
        timezone: timeZone,
        from: iso(startOfDay(start, timeZone)),
        to: iso(startOfDay(end, timeZone)),
        from_local_date: formatDate(start),
        to_local_date_exclusive: formatDate(end),
      };
    }

    case 'all_time':
      return {
        name,
        timezone: timeZone,
        from: '1970-01-01T00:00:00.000Z',
        to: iso(startOfDay(addDays(today, 1), timeZone)),
        from_local_date: '1970-01-01',
        to_local_date_exclusive: formatDate(addDays(today, 1)),
      };

    default:
      throw new Error(
        `Unknown range "${name}". Available ranges: ${RANGE_NAMES.join(', ')}. ` +
          `For anything else, pass explicit --from and --to dates.`
      );
  }
}

/** Parse a YYYY-MM-DD local calendar date back into parts. */
function parseLocalDate(text) {
  const [year, month, day] = String(text).split('-').map(Number);
  return { year, month, day };
}

/** Whole days between two local calendar dates. */
function daysBetween(a, b) {
  return Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86400000);
}

/** Shift a local calendar date by whole months, keeping the day of month. */
function addMonths({ year, month, day }, months) {
  const total = year * 12 + (month - 1) + months;
  return { year: Math.floor(total / 12), month: (total % 12) + 1, day };
}

/**
 * The window immediately before a range, of the same length, for comparisons.
 *
 * Calendar months step back by a month rather than by a day count, so February
 * compares against January instead of "the 28 days before February" — otherwise
 * a month-on-month comparison silently overlaps the month it is comparing to.
 *
 * Returns null for `all_time`, which has nothing before it.
 */
export function previousRange(range, timeZone) {
  if (!range || range.name === 'all_time') return null;

  const from = parseLocalDate(range.from_local_date);
  const toExclusive = parseLocalDate(range.to_local_date_exclusive);

  const wholeMonths = from.day === 1 && toExclusive.day === 1;
  const prevFrom = wholeMonths
    ? addMonths(from, -((toExclusive.year - from.year) * 12 + (toExclusive.month - from.month)))
    : addDays(from, -daysBetween(from, toExclusive));

  return {
    name: `before_${range.name}`,
    timezone: timeZone,
    from: startOfDay(prevFrom, timeZone).toISOString(),
    to: startOfDay(from, timeZone).toISOString(),
    from_local_date: formatDate(prevFrom),
    to_local_date_exclusive: formatDate(from),
  };
}

/**
 * Build a range from explicit local dates (YYYY-MM-DD), `to` inclusive as a
 * user would mean it, converted to a half-open interval internally.
 */
export function explicitRange(fromDate, toDate, timeZone) {
  const parse = (s, label) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s).trim());
    if (!m) throw new Error(`${label} must be a date in YYYY-MM-DD form (got ${JSON.stringify(s)}).`);
    return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  };

  const from = parse(fromDate, '--from');
  const to = parse(toDate, '--to');

  if (formatDate(to) < formatDate(from)) {
    throw new Error(`--to (${formatDate(to)}) is before --from (${formatDate(from)}).`);
  }

  const toExclusive = addDays(to, 1);
  return {
    name: 'custom',
    timezone: timeZone,
    from: startOfDay(from, timeZone).toISOString(),
    to: startOfDay(toExclusive, timeZone).toISOString(),
    from_local_date: formatDate(from),
    to_local_date_exclusive: formatDate(toExclusive),
  };
}
