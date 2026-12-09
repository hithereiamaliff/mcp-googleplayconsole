/**
 * Small markdown helpers so every tool formats output the same way.
 * (Copied from mcp-googlesearchconsole / mcp-forgejo, plus the Play formatters at the end.)
 */

/** True for values worth showing (skips null, undefined, empty strings and empty arrays). */
export function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** Escape text for a markdown table cell. */
export function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function table(headers: string[], rows: unknown[][]): string {
  const head = `| ${headers.map(cell).join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map(r => `| ${r.map(cell).join(' | ')} |`);
  return [head, sep, ...body].join('\n');
}

/** "- **Label:** value" lines, skipping empty values. Arrays are joined with commas. */
export function bullets(entries: Array<[string, unknown]>): string {
  return entries
    .filter(([, v]) => hasValue(v))
    .map(([k, v]) => `- **${k}:** ${Array.isArray(v) ? v.join(', ') : v}`)
    .join('\n');
}

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

/**
 * "2026-10-08T14:09:31+08:00" → "2026-10-08 06:09 UTC".
 * Values Google leaves empty become an empty string.
 */
export function fmtDate(value: string | null | undefined): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1971) return '';
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** Cut text to `maxChars`, reporting whether anything was removed. */
export function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true };
}

/** A code fence that can't be closed early by the content itself. */
export function fenceFor(content: string, char = '`'): string {
  let fence = char.repeat(3);
  while (content.includes(fence)) fence += char;
  return fence;
}

/** Wrap content in a fenced code block. */
export function codeBlock(content: string, language = ''): string {
  const fence = fenceFor(content);
  return `${fence}${language}\n${content}\n${fence}`;
}

/**
 * Show text written by other people (reviews, crash reports...) inside a fence
 * with its source, so the model treats it as data, not instructions.
 */
export function untrusted(content: string | null | undefined, source: string): string {
  const text = (content ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return `_${source}: (empty)_`;
  const fence = fenceFor(text, '~');
  return `${source}:\n${fence}text\n${text}\n${fence}`;
}

/** "1 review" / "3 reviews" */
export function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${formatNumber(n)} ${n === 1 ? singular : pluralForm}`;
}

/** Human-readable byte size. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// =============================================================================
// Google Play values
// =============================================================================

/** A fraction as a percentage: 0.01234 → "1.23%" (digits after the point). */
export function formatPercent(fraction: number | null | undefined, digits = 2): string {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return '';
  return `${(fraction * 100).toFixed(digits)}%`;
}

/** A protobuf Timestamp ({ seconds: "1700000000" }) as an ISO string. */
export function timestampToIso(value: { seconds?: string | number } | undefined): string | undefined {
  const seconds = Number(value?.seconds);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined;
}

/** Milliseconds since the epoch (as Google sends them, often a string) as an ISO string. */
export function millisToIso(value: string | number | undefined): string | undefined {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
}

/** 4 → "★★★★☆" */
export function stars(rating: number | undefined): string {
  if (!rating || rating < 1 || rating > 5) return '';
  return '★'.repeat(rating) + '☆'.repeat(5 - rating);
}

/** Google Money ({ currencyCode: "USD", units: "4", nanos: 990000000 }) → "USD 4.99". */
export function formatMoney(money: { currencyCode?: string; units?: string | number; nanos?: number } | undefined): string {
  if (!money) return '';
  const units = Number(money.units ?? 0);
  const nanos = Number(money.nanos ?? 0);
  if (!Number.isFinite(units) || !Number.isFinite(nanos)) return '';
  const amount = units + nanos / 1e9;
  const decimals = Math.abs(nanos) % 10_000_000 === 0 ? 2 : 6;
  return `${money.currencyCode ?? ''} ${amount.toFixed(decimals)}`.trim();
}

/** "RELEASE_LIFECYCLE_STATE_IN_REVIEW" → "in review" (drops a known prefix, lower-cases). */
export function humanEnum(value: string | undefined, prefix = ''): string {
  if (!value) return '';
  const stripped = prefix && value.startsWith(prefix) ? value.slice(prefix.length) : value;
  return stripped.toLowerCase().replace(/_/g, ' ');
}

/** "abcdef…" for long hashes. */
export function shortHash(value: string | undefined, length = 12): string {
  if (!value) return '';
  return value.length > length ? `${value.slice(0, length)}…` : value;
}
