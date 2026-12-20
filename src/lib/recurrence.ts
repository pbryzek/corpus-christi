/**
 * Recurrence rules for the public calendar.
 *
 * This file exists because the same list used to be written out three times —
 * the admin's dropdown, the calendar grid's matcher, and the .ics builder —
 * and they had drifted. The dropdown offered 24 options while the grid
 * understood 3, so an event saved as "Every Wednesday" was accepted, stored,
 * and then never drawn on the calendar. There is already live data in that
 * state. Everything that touches recurrence now reads from here.
 *
 * The functions are pure and take calendar parts rather than Date objects.
 * That is deliberate: an event's anchor is a `timestamptz` whose Pacific
 * weekday can differ from the browser's, so the caller is forced to say which
 * parts it means instead of a Date silently using the local zone.
 */

export interface DateParts {
  year: number;
  /** 0-indexed, like Date#getMonth. */
  month: number;
  day: number;
  /** 0 = Sunday, like Date#getDay. */
  dow: number;
}

export interface RecurrenceOption {
  value: string;
  label: string;
  group: string;
}

const DAYS = [
  ['sun', 'Sunday', 'Sun', 'SU'],
  ['mon', 'Monday', 'Mon', 'MO'],
  ['tue', 'Tuesday', 'Tue', 'TU'],
  ['wed', 'Wednesday', 'Wed', 'WE'],
  ['thu', 'Thursday', 'Thu', 'TH'],
  ['fri', 'Friday', 'Fri', 'FR'],
  ['sat', 'Saturday', 'Sat', 'SA'],
] as const;

/** Which weekday a `…-sun`/`…-mon`/… suffix means, 0–6, or -1 if unknown. */
function dowOfSuffix(suffix: string): number {
  return DAYS.findIndex(d => d[0] === suffix);
}

const ORDINALS: [string, number][] = [['first', 1], ['second', 2], ['third', 3], ['fourth', 4]];

/* The option list the parish actually uses. Kept to what the old admin
   dropdown offered, so no existing stored value becomes unrecognised. */
export const RECURRENCE_OPTIONS: RecurrenceOption[] = [
  { value: 'daily', label: 'Every day', group: 'Daily' },
  { value: 'weekday', label: 'Every weekday (Mon–Fri)', group: 'Daily' },
  ...DAYS.map(([k, full]) => ({ value: `weekly-${k}`, label: `Every ${full}`, group: 'Weekly' })),
  ...DAYS.map(([k, full]) => ({
    value: `biweekly-${k}`, label: `Every other ${full}`, group: 'Every two weeks',
  })),
  ...ORDINALS.flatMap(([ord, n]) =>
    DAYS.map(([k, full]) => ({
      value: `monthly-${ord}-${k}`,
      label: `${n === 1 ? 'First' : n === 2 ? 'Second' : n === 3 ? 'Third' : 'Fourth'} ${full} of the month`,
      group: 'Monthly',
    })),
  ),
  ...DAYS.map(([k, full]) => ({
    value: `monthly-last-${k}`, label: `Last ${full} of the month`, group: 'Monthly',
  })),
  { value: 'monthly-date', label: 'Same date each month', group: 'Monthly' },
];

export const RECURRENCE_LABELS: Record<string, string> =
  Object.fromEntries(RECURRENCE_OPTIONS.map(o => [o.value, o.label]));

/** A short label for a badge; falls back to the raw value if unrecognised. */
export function recurrenceLabel(recurrence: string | null): string | null {
  if (!recurrence) return null;
  return RECURRENCE_LABELS[recurrence] ?? recurrence;
}

/** Days in a given month, where `month` is 0-indexed. */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/** Whole days between two calendar dates. Both are plain Y/M/D, never instants. */
function dayNumber(p: DateParts): number {
  return Math.floor(Date.UTC(p.year, p.month, p.day) / 86400000);
}

/**
 * Does an event with this recurrence fall on `target`?
 *
 * `anchor` is the event's own start date **in Pacific parts** — needed to know
 * which week an "every other week" rule lands on. Occurrences are not bounded
 * by the anchor: a weekly event is drawn on matching days before its start
 * date too, which is how the calendar has always behaved and is what keeps a
 * recurring Mass visible when browsing back through past months.
 */
export function occursOn(
  recurrence: string | null,
  target: DateParts,
  anchor: DateParts,
): boolean {
  if (!recurrence) return false;

  if (recurrence === 'daily') return true;
  if (recurrence === 'weekday') return target.dow >= 1 && target.dow <= 5;

  const weekly = recurrence.match(/^weekly-([a-z]{3})$/);
  if (weekly) return target.dow === dowOfSuffix(weekly[1]);

  const biweekly = recurrence.match(/^biweekly-([a-z]{3})$/);
  if (biweekly) {
    if (target.dow !== dowOfSuffix(biweekly[1])) return false;
    // Same weekday is not enough — it has to be the right week. Measure whole
    // weeks from the anchor so the parity is stable in both directions.
    const weeks = Math.floor((dayNumber(target) - dayNumber(anchor)) / 7);
    return ((weeks % 2) + 2) % 2 === 0;
  }

  // "Same date each month" takes its day-of-month from the event itself.
  if (recurrence === 'monthly-date') return target.day === anchor.day;

  const monthly = recurrence.match(/^monthly-([a-z]+)-([a-z]{3})$/);
  if (monthly) {
    if (target.dow !== dowOfSuffix(monthly[2])) return false;
    if (monthly[1] === 'last') {
      // Last such weekday: there is no later one if another week would
      // overflow the month.
      return target.day + 7 > daysInMonth(target.year, target.month);
    }
    const n = ORDINALS.find(([ord]) => ord === monthly[1])?.[1];
    if (!n) return false;
    // The nth such weekday of the month: days 1–7 are the 1st, 8–14 the 2nd…
    return Math.floor((target.day - 1) / 7) + 1 === n;
  }

  return false;
}

/** The iCalendar RRULE for a recurrence, or null if it has none. */
export function toRRule(recurrence: string | null): string | null {
  if (!recurrence) return null;

  if (recurrence === 'daily') return 'RRULE:FREQ=DAILY';
  if (recurrence === 'weekday') return 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';

  const weekly = recurrence.match(/^weekly-([a-z]{3})$/);
  if (weekly) {
    const d = DAYS.find(x => x[0] === weekly[1]);
    return d ? `RRULE:FREQ=WEEKLY;BYDAY=${d[3]}` : null;
  }

  const biweekly = recurrence.match(/^biweekly-([a-z]{3})$/);
  if (biweekly) {
    const d = DAYS.find(x => x[0] === biweekly[1]);
    return d ? `RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=${d[3]}` : null;
  }

  // No BYMONTHDAY needed: RFC 5545 says a MONTHLY rule without one repeats on
  // DTSTART's own day of the month, which is exactly "same date each month".
  if (recurrence === 'monthly-date') return 'RRULE:FREQ=MONTHLY';

  const monthly = recurrence.match(/^monthly-([a-z]+)-([a-z]{3})$/);
  if (monthly) {
    const d = DAYS.find(x => x[0] === monthly[2]);
    if (!d) return null;
    if (monthly[1] === 'last') return `RRULE:FREQ=MONTHLY;BYDAY=-1${d[3]}`;
    const n = ORDINALS.find(([ord]) => ord === monthly[1])?.[1];
    return n ? `RRULE:FREQ=MONTHLY;BYDAY=${n}${d[3]}` : null;
  }

  return null;
}
