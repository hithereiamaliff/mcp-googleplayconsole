/**
 * Play's bulk reports: the monthly CSV files Google Play writes to a private
 * Cloud Storage bucket of each developer account (gs://pubsite_prod_rev_...
 * or gs://pubsite_prod_...). Play Console's statistics come from the same data.
 *
 * Neither Play API returns these numbers: installs, uninstalls and active
 * devices (stats/installs), store listing visitors, acquisitions and conversion
 * by country, traffic source, search term and UTM campaign
 * (stats/store_performance), and the rating history (stats/ratings).
 *
 * Google's rules (Play Console Help, "Download and export monthly reports"):
 *   - One file per app, month and breakdown, e.g.
 *     stats/installs/installs_com.example.app_202612_country.csv, with one row
 *     per day (and per country...). The current month's file is rewritten as
 *     days are added, within 3 to 7 days (often sooner).
 *   - Files are usually UTF-16 with a byte order mark, some UTF-8. Cells that
 *     hold commas, quotes or line breaks are quoted, with quotes doubled.
 *   - Columns change over time ("don't rely on the number of columns"), so
 *     they are matched by name.
 *   - Reading the bucket needs the account-level permission "View app
 *     information and download bulk reports", and the devstorage.read_only scope.
 *   - No API names an account's bucket: Play Console shows it (Manage account →
 *     Play apps reports → Copy Cloud Storage URI; formerly "Download reports").
 *
 * Safety: only buckets named pubsite_prod_... (Play's naming) are read, and only
 * objects whose names this module builds from a report type, a validated
 * package name, a month and a breakdown from a fixed list. A tool argument
 * can't point the token's Cloud Storage access at another bucket or file.
 * Files are read into memory within the client's size limit, never to disk.
 */

import { seg, type PlayClient } from './client.js';
import { addDays, DATE_PATTERN, daysBetween, parseDate } from './dates.js';
import { FIND_REPORTS_BUCKET, InputError, PlayError } from './errors.js';

// =============================================================================
// Report types
// =============================================================================

export type ReportKind = 'installs' | 'ratings' | 'store_performance';

/** Breakdowns of the installs and ratings reports ("overview" is the whole app). */
export const DEVICE_DIMENSIONS = ['overview', 'country', 'language', 'device', 'app_version', 'os_version', 'carrier'] as const;
/** Breakdowns of the store performance report. */
export const STORE_DIMENSIONS = ['traffic_source', 'country'] as const;

interface ReportSpec {
  label: string;
  folder: string;
  filePrefix: string;
  dimensions: readonly string[];
}

export const REPORT_SPECS: Record<ReportKind, ReportSpec> = {
  installs: { label: 'installs', folder: 'stats/installs/', filePrefix: 'installs_', dimensions: DEVICE_DIMENSIONS },
  ratings: { label: 'ratings', folder: 'stats/ratings/', filePrefix: 'ratings_', dimensions: DEVICE_DIMENSIONS },
  store_performance: { label: 'store performance', folder: 'stats/store_performance/', filePrefix: 'store_performance_', dimensions: STORE_DIMENSIONS },
};

/** The most days one call reads (13 or 14 monthly files). */
export const MAX_REPORT_DAYS = 366;

// =============================================================================
// The reports bucket
// =============================================================================

/** Play's report buckets: pubsite_prod_rev_<number> or pubsite_prod_<number> (bucket names have at most 63 characters). */
export const REPORTS_BUCKET_PATTERN = /^pubsite_prod_[a-z0-9_]{1,49}$/;

/**
 * "gs://pubsite_prod_rev_0123/stats/installs/", "pubsite_prod_rev_0123" → "pubsite_prod_rev_0123".
 * Undefined for anything that isn't a Play reports bucket.
 */
export function reportsBucketName(text: string | undefined): string | undefined {
  if (!text?.trim()) return undefined;
  const name = text
    .trim()
    .replace(/^gs:\/\//i, '')
    .split('/')[0]
    .toLowerCase();
  return REPORTS_BUCKET_PATTERN.test(name) ? name : undefined;
}

export interface BucketCandidate {
  name: string;
  /** Where the name came from: the tool call, the connection's settings, or a guess from the developer account ID. */
  source: 'argument' | 'connection' | 'guess';
}

const SAVE_BUCKET =
  'Pass it as reports_bucket, or save it in the connection (the reports bucket setting; PLAY_REPORTS_BUCKET locally, ' +
  'X-Play-Reports-Bucket when self-hosting).';

/**
 * The buckets to try, in order: the tool argument, else the connection's
 * bucket, else two guesses from the developer account ID (some accounts' buckets
 * are named after it; most are not, so a missing guess is reported clearly).
 */
export function bucketCandidates(argument: string | undefined, connection: { reportsBucket?: string; defaultDeveloperId?: string }): BucketCandidate[] {
  if (argument?.trim()) {
    const name = reportsBucketName(argument);
    if (!name) throw new InputError(`"${argument.trim()}" is not a Play reports bucket (gs://pubsite_prod_...). ${FIND_REPORTS_BUCKET}`);
    return [{ name, source: 'argument' }];
  }
  if (connection.reportsBucket) return [{ name: connection.reportsBucket, source: 'connection' }];
  const id = connection.defaultDeveloperId;
  if (id && /^\d{5,40}$/.test(id)) {
    return [
      { name: `pubsite_prod_rev_${id}`, source: 'guess' },
      { name: `pubsite_prod_${id}`, source: 'guess' },
    ];
  }
  throw new InputError(
    'No reports bucket is set for this connection. Play keeps these statistics as monthly files in a Cloud Storage ' +
      `bucket of the developer account. ${FIND_REPORTS_BUCKET} ${SAVE_BUCKET}`,
  );
}

/** A PlayError with the bucket it concerns in front of its message. */
function aboutBucket(error: PlayError, candidate: BucketCandidate): PlayError {
  const guessed = candidate.source === 'guess' ? ' (a guess from the developer account ID: no reports bucket is set)' : '';
  return new PlayError(error.kind, `gs://${candidate.name}${guessed}: ${error.message}`, error.status, error.googleMessage, error.reason);
}

interface StorageObject {
  name?: string;
  size?: string;
  updated?: string;
}

interface ObjectList {
  items?: StorageObject[];
  nextPageToken?: string;
}

/** Pages of a listing read at most (1,000 names each). */
const MAX_LIST_PAGES = 20;

async function listObjects(client: PlayClient, bucket: string, prefix: string, maxResults = 1000): Promise<StorageObject[]> {
  const items: StorageObject[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res = await client.get<ObjectList>('storage', `/b/${seg(bucket)}/o`, {
      prefix,
      maxResults,
      pageToken,
      fields: 'items(name,size,updated),nextPageToken',
    });
    items.push(...(res?.items ?? []));
    pageToken = res?.nextPageToken;
    if (!pageToken || maxResults < 1000) break;
  }
  return items;
}

/**
 * List `prefix` in the first candidate bucket that exists. A guessed name that
 * doesn't exist (or can't be opened) moves on to the next guess; when every
 * guess fails, the error says so and how to find the real bucket.
 */
export async function listReportObjects(
  client: PlayClient,
  candidates: BucketCandidate[],
  prefix: string,
  maxResults = 1000,
): Promise<{ bucket: BucketCandidate; objects: StorageObject[] }> {
  const failures: Array<{ candidate: BucketCandidate; error: PlayError }> = [];
  for (const candidate of candidates) {
    try {
      return { bucket: candidate, objects: await listObjects(client, candidate.name, prefix, maxResults) };
    } catch (error) {
      if (!(error instanceof PlayError)) throw error;
      // A sign-in or token problem (e.g. no Cloud Storage scope) is the same for every bucket.
      if (error.kind === 'auth') throw error;
      if (candidate.source !== 'guess' || (error.kind !== 'not_found' && error.kind !== 'permission')) throw aboutBucket(error, candidate);
      failures.push({ candidate, error });
    }
  }
  // Every candidate was a guess, and none could be listed. A refusal says more than "no such bucket".
  const refused = failures.find(f => f.error.kind === 'permission');
  if (refused) throw aboutBucket(refused.error, refused.candidate);
  throw new PlayError(
    'not_found',
    `No reports bucket is set for this connection, and neither ${failures.map(f => `gs://${f.candidate.name}`).join(' nor ')} ` +
      `(guessed from the developer account ID) exists. ${FIND_REPORTS_BUCKET} ${SAVE_BUCKET}`,
    404,
  );
}

// =============================================================================
// Reading report files
// =============================================================================

/**
 * Report bytes → text. Play writes most statistics files as UTF-16 with a byte
 * order mark, some as UTF-8 (with or without one).
 */
export function decodeReportText(bytes: Buffer): string {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    throw new PlayError('upstream', 'This report file is a ZIP archive, which this server does not read.');
  }
  let text: string;
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    text = bytes.subarray(2).toString('utf16le');
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2)));
    text = body.swap16().toString('utf16le');
  } else if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    text = bytes.subarray(3).toString('utf8');
  } else if (looksLikeUtf16le(bytes)) {
    text = bytes.toString('utf16le');
  } else {
    text = bytes.toString('utf8');
  }
  return text.replace(/^﻿/, '');
}

/** UTF-16LE text without a byte order mark: most odd bytes are zero (the high byte of ASCII characters). */
function looksLikeUtf16le(bytes: Buffer): boolean {
  const sample = Math.min(bytes.length - (bytes.length % 2), 400);
  if (sample < 4) return false;
  let zeros = 0;
  for (let i = 1; i < sample; i += 2) if (bytes[i] === 0) zeros++;
  return zeros / (sample / 2) > 0.5;
}

/**
 * Parse CSV (RFC 4180): comma-separated, quoted cells may hold commas, line
 * breaks and doubled quotes; CRLF or LF line ends. Blank lines are skipped.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  const endRow = () => {
    row.push(cell);
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
    row = [];
    cell = '';
  };
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && cell === '') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else {
      cell += ch;
    }
    i++;
  }
  if (cell !== '' || row.length) endRow();
  return rows;
}

export interface ReportColumn {
  /** Lower-case column name, e.g. "daily device installs". */
  key: string;
  /** Google's column name, e.g. "Daily Device Installs". */
  name: string;
}

export interface ReportRow {
  /** YYYY-MM-DD */
  date: string;
  /** Cells by column key (trimmed). */
  values: Record<string, string>;
}

interface ParsedReport {
  columns: ReportColumn[];
  rows: ReportRow[];
}

/** Columns that hold no figures of their own. */
const SKIPPED_COLUMNS = new Set(['date', 'package name']);

/** A report file's text → named columns and dated rows (rows without a valid date are skipped). */
export function parseReport(text: string): ParsedReport {
  const table = parseCsv(text);
  if (!table.length) return { columns: [], rows: [] };
  // Spacing varies between files ("Country / region", "Country/region"): one name for both.
  const names = table[0].map(name => name.replace(/^﻿/, '').replace(/\s+/g, ' ').replace(/\s*\/\s*/g, '/').trim());
  const keys = names.map(name => name.toLowerCase());
  const dateIndex = keys.indexOf('date');
  if (dateIndex < 0) throw new PlayError('upstream', 'A report file has no Date column, so this server can\'t read it.');
  const columns = keys.map((key, i) => ({ key, name: names[i] })).filter(c => c.key && !SKIPPED_COLUMNS.has(c.key));
  const rows: ReportRow[] = [];
  for (const cells of table.slice(1)) {
    const date = cells[dateIndex]?.trim() ?? '';
    if (!DATE_PATTERN.test(date)) continue;
    const values: Record<string, string> = {};
    keys.forEach((key, i) => {
      if (key && !SKIPPED_COLUMNS.has(key)) values[key] = (cells[i] ?? '').trim();
    });
    rows.push({ date, values });
  }
  return { columns, rows };
}

// =============================================================================
// Loading a date range
// =============================================================================

export interface ReportFile {
  /** YYYYMM */
  month: string;
  name: string;
  /** When Play last wrote the file (RFC 3339). */
  updated?: string;
}

export interface ReportData {
  bucket: BucketCandidate;
  kind: ReportKind;
  dimension: string;
  /** First and last day asked for (inclusive). */
  startDate: string;
  endDate: string;
  /** Newest day with rows in the range (undefined when the range has none). */
  dataThrough?: string;
  /** Days up to dataThrough that have no rows at all (no activity, or a day Play skipped). */
  daysWithoutRows: string[];
  columns: ReportColumn[];
  /** Rows in the range, oldest first. */
  rows: ReportRow[];
  /** The files read. */
  files: ReportFile[];
  /** Months in the range with no file in the bucket. */
  missingMonths: string[];
}

export interface RangeArgs {
  start_date?: string;
  end_date?: string;
  days?: number;
}

/** "2026-11-20".."2027-01-03" → ["202611", "202612", "202701"] */
export function monthsBetween(startDate: string, endDate: string): string[] {
  const start = parseDate(startDate);
  const end = parseDate(endDate);
  const months: string[] = [];
  for (let year = start.year, month = start.month; year < end.year || (year === end.year && month <= end.month); ) {
    months.push(`${year}${String(month).padStart(2, '0')}`);
    month++;
    if (month === 13) {
      month = 1;
      year++;
    }
  }
  return months;
}

/** "202612" → "2026-12" */
export function monthLabel(month: string): string {
  return `${month.slice(0, 4)}-${month.slice(4)}`;
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Run fn over items, a few at a time. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export interface LoadReportOptions {
  candidates: BucketCandidate[];
  kind: ReportKind;
  packageName: string;
  dimension: string;
  range: RangeArgs;
  defaultDays: number;
  /** Today (YYYY-MM-DD): explicit end dates are capped to it. */
  today: string;
}

/**
 * Read one report (an app, a breakdown) for a day range. Without end_date the
 * range ends on the newest day in the reports. One listing call finds the
 * app's files, then only the months in the range are downloaded.
 */
export async function loadReport(client: PlayClient, opts: LoadReportOptions): Promise<ReportData> {
  const spec = REPORT_SPECS[opts.kind];
  if (!spec.dimensions.includes(opts.dimension)) {
    throw new InputError(`The ${spec.label} report has no "${opts.dimension}" breakdown. Use one of: ${spec.dimensions.join(', ')}.`);
  }
  if (opts.range.start_date) parseDate(opts.range.start_date);
  if (opts.range.end_date) parseDate(opts.range.end_date);

  const prefix = `${spec.folder}${spec.filePrefix}${opts.packageName}_`;
  const { bucket, objects } = await listReportObjects(client, opts.candidates, prefix);
  const where = `gs://${bucket.name}`;

  // installs_com.example.app_202612_country.csv (an app called com.example.app_pro has its own files: the month must follow).
  const pattern = new RegExp(`^${escapeRegex(prefix)}(\\d{6})_([a-z_]+)\\.csv$`);
  const files = new Map<string, ReportFile>();
  const breakdowns = new Set<string>();
  for (const object of objects) {
    const match = object.name ? pattern.exec(object.name) : null;
    if (!match) continue;
    breakdowns.add(match[2]);
    if (match[2] === opts.dimension) files.set(match[1], { month: match[1], name: object.name!, updated: object.updated });
  }
  if (!files.size) {
    throw new PlayError(
      'not_found',
      breakdowns.size
        ? `${where} has no ${spec.label} reports for ${opts.packageName} by ${opts.dimension}. Breakdowns it has: ${[...breakdowns].sort().join(', ')}.`
        : opts.kind === 'ratings'
          ? `${where} has no ratings reports for ${opts.packageName}: Play writes them once the app has ratings (a few days ` +
            'late). If it has some, check the package name.'
          : `${where} has no ${spec.label} reports for ${opts.packageName}. Check the package name: Play writes an app's first ` +
            'reports a few days after its first installs, and the bucket only holds this developer account\'s apps.',
    );
  }

  const parsed = new Map<string, ParsedReport>();
  const read = (months: string[]) =>
    mapLimit(
      months.filter(month => files.has(month) && !parsed.has(month)),
      4,
      async month => {
        const bytes = await client.download('storage', `/b/${seg(bucket.name)}/o/${seg(files.get(month)!.name)}`, { alt: 'media' });
        parsed.set(month, parseReport(decodeReportText(bytes)));
      },
    );

  // The range: an explicit end (capped at today), else the newest day in the newest file (or the month before, early in a month).
  let endDate: string | undefined;
  if (opts.range.end_date) {
    endDate = opts.range.end_date > opts.today ? opts.today : opts.range.end_date;
  } else {
    for (const month of [...files.keys()].sort().reverse().slice(0, 2)) {
      await read([month]);
      const newest = parsed
        .get(month)!
        .rows.map(r => r.date)
        .filter(d => d <= opts.today)
        .sort()
        .pop();
      if (newest) {
        endDate = newest;
        break;
      }
    }
    if (!endDate) throw new PlayError('not_found', `The newest ${spec.label} reports for ${opts.packageName} in ${where} have no rows yet.`);
  }
  const startDate = opts.range.start_date ?? addDays(endDate, -((opts.range.days ?? opts.defaultDays) - 1));
  if (startDate > endDate) {
    throw new InputError(
      `start_date ${startDate} is after the end of the range (${endDate}${opts.range.end_date ? '' : ', the newest day in the reports'}). Pick an earlier start_date.`,
    );
  }
  if (daysBetween(startDate, endDate) + 1 > MAX_REPORT_DAYS) {
    throw new InputError(`Ask for at most ${MAX_REPORT_DAYS} days at a time (${startDate} → ${endDate} is ${daysBetween(startDate, endDate) + 1} days).`);
  }

  const months = monthsBetween(startDate, endDate);
  await read(months);

  const columns: ReportColumn[] = [];
  const seen = new Set<string>();
  const rows: ReportRow[] = [];
  for (const month of months) {
    const report = parsed.get(month);
    if (!report) continue;
    for (const column of report.columns) {
      if (!seen.has(column.key)) {
        seen.add(column.key);
        columns.push(column);
      }
    }
    for (const row of report.rows) if (row.date >= startDate && row.date <= endDate) rows.push(row);
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const present = new Set(rows.map(r => r.date));
  const dataThrough = rows.length ? rows[rows.length - 1].date : undefined;
  const daysWithoutRows: string[] = [];
  if (dataThrough) for (let day = startDate; day < dataThrough; day = addDays(day, 1)) if (!present.has(day)) daysWithoutRows.push(day);

  return {
    bucket,
    kind: opts.kind,
    dimension: opts.dimension,
    startDate,
    endDate,
    dataThrough,
    daysWithoutRows,
    columns,
    rows,
    files: months.filter(m => files.has(m)).map(m => files.get(m)!),
    missingMonths: months.filter(m => !files.has(m)),
  };
}

// =============================================================================
// Figures
// =============================================================================

/**
 * How a column adds up over days:
 *   flow           a count per day, summed (Daily Device Installs, Install events, Store listing visitors...)
 *   stock          a level on each day, read on the last day (Active Device Installs, Total User Installs...)
 *   average        an average up to each day, read on the last day (Total Average Rating)
 *   daily_average  an average of one day's new values; can't be combined without counts (Daily Average Rating)
 *   rate           a ratio, recomputed from flows (Store listing conversion rate)
 *   text           a name: country, device, traffic source, search term...
 */
export type ColumnKind = 'flow' | 'stock' | 'average' | 'daily_average' | 'rate' | 'text';

const TEXT_COLUMNS = new Set([
  'country',
  'country/region',
  'language',
  'device',
  'app version code',
  'android os version',
  'carrier',
  'traffic source',
  'search term',
  'utm source',
  'utm campaign',
]);

export function columnKind(key: string): ColumnKind {
  if (TEXT_COLUMNS.has(key)) return 'text';
  if (key.includes('conversion rate')) return 'rate';
  if (key.includes('average')) return key.startsWith('daily') ? 'daily_average' : 'average';
  if (key.startsWith('daily ') || key.endsWith(' events') || key.includes('acquisitions') || key.includes('visitors')) return 'flow';
  return 'stock';
}

/** Cells that mean "no value" (e.g. the Daily Average Rating of a day without new ratings is NA). */
const NO_VALUE = new Set(['', 'na', 'n/a', '-', '–', '—', 'null', 'none']);

/** True for an empty cell or a "no value" marker such as NA. */
export function isBlankCell(value: string | undefined): boolean {
  return value === undefined || NO_VALUE.has(value.trim().toLowerCase());
}

/** A cell as a number (undefined when empty, NA or not a number). */
export function cellNumber(value: string | undefined): number | undefined {
  if (value === undefined || isBlankCell(value)) return undefined;
  const text = value.replace(/,/g, '').trim();
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

export interface MetricColumn extends ReportColumn {
  kind: Exclude<ColumnKind, 'text'>;
}

/** The columns that hold figures: not names, and numeric wherever they are filled in. */
export function metricColumns(data: ReportData): MetricColumn[] {
  const metrics: MetricColumn[] = [];
  for (const column of data.columns) {
    const kind = columnKind(column.key);
    if (kind === 'text') continue;
    let numbers = 0;
    let other = 0;
    for (const row of data.rows) {
      const value = row.values[column.key];
      if (isBlankCell(value)) continue;
      if (cellNumber(value) === undefined) other++;
      else numbers++;
    }
    // A daily average with no values in the range (no new ratings) still counts: as zero days with a value.
    if (other === 0 && (numbers > 0 || kind === 'daily_average')) metrics.push({ ...column, kind });
  }
  return metrics;
}

const DIMENSION_COLUMNS: Record<string, string[]> = {
  country: ['country', 'country/region'],
  language: ['language'],
  device: ['device'],
  app_version: ['app version code', 'app version'],
  os_version: ['android os version', 'os version'],
  carrier: ['carrier'],
  traffic_source: ['traffic source'],
};

/** The column holding the breakdown's values (undefined for the overview). */
export function dimensionColumn(data: ReportData): ReportColumn | undefined {
  if (data.dimension === 'overview') return undefined;
  const wanted = DIMENSION_COLUMNS[data.dimension] ?? [];
  return data.columns.find(c => wanted.includes(c.key)) ?? data.columns.find(c => columnKind(c.key) === 'text');
}

export interface GroupFigures {
  /** The breakdown value ("" for the overview). */
  label: string;
  /** Flows summed over the range; stocks and averages on the newest day in the report (dataThrough). */
  values: Record<string, number | undefined>;
  /** Days with a value, per daily_average column (e.g. days with new ratings). */
  daysWithValue: Record<string, number>;
}

/**
 * Figures per breakdown value. Levels (stocks, averages) are the values on the
 * newest day in the report, so every group is read on the same day; a group
 * with no row that day has none.
 */
export function summarize(data: ReportData, group: ReportColumn | undefined, metrics: MetricColumn[]): { groups: GroupFigures[]; total: Record<string, number | undefined> } {
  const byLabel = new Map<string, GroupFigures>();
  for (const row of data.rows) {
    const label = group ? row.values[group.key] || '(not set)' : '';
    let figures = byLabel.get(label);
    if (!figures) {
      figures = { label, values: {}, daysWithValue: {} };
      byLabel.set(label, figures);
    }
    for (const metric of metrics) {
      const n = cellNumber(row.values[metric.key]);
      if (n === undefined) continue;
      if (metric.kind === 'flow') figures.values[metric.key] = (figures.values[metric.key] ?? 0) + n;
      else if ((metric.kind === 'stock' || metric.kind === 'average') && row.date === data.dataThrough) {
        // Several rows of one group on the same day (shouldn't happen) add up for levels too.
        figures.values[metric.key] = metric.kind === 'stock' ? (figures.values[metric.key] ?? 0) + n : n;
      } else if (metric.kind === 'daily_average') figures.daysWithValue[metric.key] = (figures.daysWithValue[metric.key] ?? 0) + 1;
    }
  }
  const groups = [...byLabel.values()];
  const total: Record<string, number | undefined> = {};
  for (const metric of metrics) {
    if (metric.kind === 'flow' || metric.kind === 'stock') {
      const values = groups.map(g => g.values[metric.key]).filter((v): v is number => v !== undefined);
      total[metric.key] = values.length ? values.reduce((a, b) => a + b, 0) : undefined;
    } else if (metric.kind === 'average' && !group) {
      total[metric.key] = groups[0]?.values[metric.key];
    }
  }
  return { groups, total };
}

/** "Daily Device Installs" → "daily_device_installs" (JSON keys). */
export function jsonKey(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'value'
  );
}
