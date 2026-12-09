/**
 * Date helpers for the Reporting API.
 *
 * Google's rules (Play Developer Reporting API v1beta1):
 *   - DAILY vitals are aggregated per calendar day in America/Los_Angeles (the
 *     only time zone daily data supports); HOURLY vitals use UTC.
 *   - A timeline's endTime is EXCLUSIVE. Tools take an inclusive end_date, so we
 *     add one day when building requests.
 *   - Error issue/report searches need hour-aligned UTC times, and Google's own
 *     default window is only the last 24 hours.
 *   - A metric set's freshness ("latestEndTime") is the exclusive end of the
 *     newest data; vitals usually lag a day or two.
 *
 * Dates are handled as "YYYY-MM-DD" strings and calendar arithmetic is done in
 * UTC, which is exact for whole days in any time zone.
 */

import { InputError } from './errors.js';
import type { DateTimeParts } from './types.js';

export const PACIFIC = 'America/Los_Angeles';
export const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface DateParts {
  year: number;
  month: number;
  day: number;
}

/** "2026-12-01" → { year: 2026, month: 12, day: 1 }, refusing impossible dates. */
export function parseDate(value: string): DateParts {
  if (!DATE_PATTERN.test(value)) throw new InputError(`Invalid date "${value}": use YYYY-MM-DD.`);
  const [year, month, day] = value.split('-').map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new InputError(`Invalid date "${value}": that day does not exist.`);
  }
  return { year, month, day };
}

export function formatDate(parts: DateParts): string {
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

/** "2026-12-01" + 3 → "2026-12-04" (negative days go back). */
export function addDays(date: string, days: number): string {
  const { year, month, day } = parseDate(date);
  const t = new Date(Date.UTC(year, month - 1, day) + days * 86_400_000);
  return formatDate({ year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() });
}

/** Whole days from a to b (b - a). */
export function daysBetween(a: string, b: string): number {
  const pa = parseDate(a);
  const pb = parseDate(b);
  return Math.round((Date.UTC(pb.year, pb.month - 1, pb.day) - Date.UTC(pa.year, pa.month - 1, pa.day)) / 86_400_000);
}

/** Today's date in a time zone, e.g. todayIn('America/Los_Angeles'). */
export function todayIn(timeZone: string, now = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** A Reporting API DateTime ("YYYY-MM-DD" in a time zone, optionally at an hour). */
export function toDateTime(date: string, timeZone: string, hours?: number): DateTimeParts {
  return { ...parseDate(date), ...(hours !== undefined ? { hours } : {}), timeZone: { id: timeZone } };
}

/** A Reporting API DateTime back to "YYYY-MM-DD" (undefined when incomplete). */
export function dateOf(value: DateTimeParts | undefined): string | undefined {
  if (!value?.year || !value.month || !value.day) return undefined;
  return formatDate({ year: value.year, month: value.month, day: value.day });
}

/** "2026-12-01 14:00" for hourly rows, "2026-12-01" for daily ones. */
export function labelOf(value: DateTimeParts | undefined): string {
  const date = dateOf(value);
  if (!date) return '';
  return value?.hours !== undefined && value.hours !== null ? `${date} ${String(value.hours).padStart(2, '0')}:00` : date;
}

export interface DayRange {
  /** First day (inclusive). */
  startDate: string;
  /** Last day (inclusive). */
  endDate: string;
}

/**
 * Resolve start/end/days into an inclusive day range. `latestEnd` is the last
 * day with data (inclusive); it is the default end and caps an explicit end.
 */
export function resolveDayRange(
  args: { start_date?: string; end_date?: string; days?: number },
  latestEnd: string,
  defaultDays: number,
): DayRange & { capped: boolean } {
  let endDate = args.end_date ?? latestEnd;
  let capped = false;
  if (endDate > latestEnd) {
    endDate = latestEnd;
    capped = true;
  }
  const startDate = args.start_date ?? addDays(endDate, -((args.days ?? defaultDays) - 1));
  parseDate(startDate);
  parseDate(endDate);
  if (startDate > endDate) {
    throw new InputError(
      `start_date ${startDate} is after the end of the range (${endDate}${capped ? ', the newest day with data' : ''}). Pick an earlier start_date.`,
    );
  }
  return { startDate, endDate, capped };
}

/** The current hour in UTC, as a Reporting API DateTime (hour-aligned). */
export function currentUtcHour(now = new Date()): DateTimeParts {
  return {
    year: now.getUTCFullYear(),
    month: now.getUTCMonth() + 1,
    day: now.getUTCDate(),
    hours: now.getUTCHours(),
    timeZone: { id: 'UTC' },
  };
}

/** Compare two hour-aligned DateTimes (UTC); negative when a < b. */
export function compareHour(a: DateTimeParts, b: DateTimeParts): number {
  const t = (x: DateTimeParts) => Date.UTC(x.year ?? 0, (x.month ?? 1) - 1, x.day ?? 1, x.hours ?? 0);
  return t(a) - t(b);
}

/** Flatten a DateTime into query parameters: interval.startTime.year=2026&... */
export function dateTimeQuery(prefix: string, value: DateTimeParts): Record<string, string | number> {
  const out: Record<string, string | number> = {
    [`${prefix}.year`]: value.year ?? 0,
    [`${prefix}.month`]: value.month ?? 0,
    [`${prefix}.day`]: value.day ?? 0,
  };
  if (value.hours !== undefined) out[`${prefix}.hours`] = value.hours;
  if (value.timeZone?.id) out[`${prefix}.timeZone.id`] = value.timeZone.id;
  return out;
}
