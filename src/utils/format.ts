/**
 * Small markdown helpers so every tool formats output the same way.
 * (Copied from mcp-googleplayconsole / mcp-googlesearchconsole, plus a few App Store helpers at the end.)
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
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function table(headers: string[], rows: unknown[][]): string {
  const head = `| ${headers.map(cell).join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map(r => `| ${r.map(cell).join(' | ')} |`);
  return [head, sep, ...body].join('\n');
}

/** "- **Label:** value" lines, skipping empty values. Arrays are joined with commas; objects become JSON. */
export function bullets(entries: Array<[string, unknown]>): string {
  return entries
    .filter(([, v]) => hasValue(v))
    .map(([k, v]) => `- **${k}:** ${Array.isArray(v) ? v.map(x => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ') : typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join('\n');
}

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

/**
 * "2026-10-08T14:09:31+08:00" → "2026-10-08 06:09 UTC".
 * Empty or invalid values become an empty string.
 */
export function fmtDate(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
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
 * Show text written by other people (customer reviews, tester feedback, crash
 * logs...) inside a fence with its source, so the model treats it as data, not
 * instructions.
 */
export function untrusted(content: unknown, source: string): string {
  const text = (typeof content === 'string' ? content : '').replace(/\r\n/g, '\n').trim();
  if (!text) return `_${source}: (empty)_`;
  const fence = fenceFor(text, '~');
  return `${source}:\n${fence}text\n${text}\n${fence}`;
}

/** "1 review" / "3 reviews" */
export function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${formatNumber(n)} ${n === 1 ? singular : pluralForm}`;
}

/** Human-readable byte size. */
export function formatBytes(bytes: unknown): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// =============================================================================
// App Store values
// =============================================================================

/** 4 → "★★★★☆" */
export function stars(rating: unknown): string {
  if (typeof rating !== 'number' || rating < 1 || rating > 5) return '';
  const whole = Math.round(rating);
  return '★'.repeat(whole) + '☆'.repeat(5 - whole);
}

/** "READY_FOR_SALE" → "ready for sale" (drops a known prefix, lower-cases). */
export function humanEnum(value: unknown, prefix = ''): string {
  if (typeof value !== 'string' || !value) return '';
  const stripped = prefix && value.startsWith(prefix) ? value.slice(prefix.length) : value;
  return stripped.toLowerCase().replace(/_/g, ' ');
}

/** A value as short display text: strings as-is, numbers formatted, booleans yes/no, objects as JSON. */
export function display(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') return formatNumber(value);
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}
