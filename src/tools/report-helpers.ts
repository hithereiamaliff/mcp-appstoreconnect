/**
 * Pure helpers for Apple's sales and finance reports: reading the
 * tab-separated (TSV) files, report periods, telling "no sales" apart from
 * "Apple hasn't finished this report yet", keeping one app's rows, and the
 * totals shown in the summaries.
 *
 * Nothing here calls Apple or touches the disk, so all of it is tested
 * directly in tests/tools-reports.test.ts.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/reports/period.ts, tsv.ts and
 * salesfilter.ts, MIT; see NOTICE). Changes: reports are parsed into columns
 * and rows once and summarised (units by product type, proceeds per currency,
 * top titles and countries); finance reports are read section by section.
 */

import { InputError } from '../apple/errors.js';

// =============================================================================
// Reading TSV reports
// =============================================================================

/** A report as columns and rows of text cells. */
export interface ReportTable {
  columns: string[];
  rows: string[][];
}

/**
 * Lines up to the last non-blank one. Apple ends every report with a newline
 * (sometimes more than one); counting that empty "line" would add a phantom row.
 */
export function contentLineCount(lines: readonly string[]): number {
  let count = lines.length;
  while (count > 0 && lines[count - 1].trim() === '') count -= 1;
  return count;
}

/** A tab-separated report (first line = column names) as a table. Blank lines are skipped. */
export function parseTsv(text: string): ReportTable {
  const lines = text.split('\n').map(line => line.replace(/\r$/, ''));
  const count = contentLineCount(lines);
  if (count === 0) return { columns: [], rows: [] };
  const columns = lines[0].split('\t').map(cell => cell.trim());
  const rows = lines
    .slice(1, count)
    .filter(line => line.trim() !== '')
    .map(line => line.split('\t').map(cell => cell.trim()));
  return { columns, rows };
}

/** Index of a column by its exact name (-1 when the report has no such column). */
export function columnIndex(table: ReportTable, name: string): number {
  return table.columns.indexOf(name);
}

/** A cell as text ('' when missing). */
export function cellOf(row: readonly string[], index: number): string {
  return index >= 0 ? (row[index] ?? '') : '';
}

/**
 * Data rows that are identical to an earlier row. Apple's reports are totals
 * per combination of the other columns, so a repeated row usually means the
 * same data was counted twice, and every total taken from it is inflated.
 * (mgcrea saw Apple's ONGOING monthly analytics files repeat a whole month.)
 */
export function duplicateRowCount(table: ReportTable): number {
  const seen = new Set<string>();
  let duplicates = 0;
  for (const row of table.rows) {
    const key = row.join('\t');
    if (seen.has(key)) duplicates++;
    else seen.add(key);
  }
  return duplicates;
}

/** "03/29/2026" → "2026-03-29"; anything else comes back unchanged. */
export function isoDate(value: string): string {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value.trim());
  return match ? `${match[3]}-${match[1]}-${match[2]}` : value.trim();
}

/** The first and last date found in two date columns (e.g. Begin Date / End Date), as YYYY-MM-DD. */
export function dateCoverage(table: ReportTable, startColumn: string, endColumn: string): { start: string; end: string } | undefined {
  const start = columnIndex(table, startColumn);
  const end = columnIndex(table, endColumn);
  if (start < 0 || end < 0) return undefined;
  const starts = table.rows.map(row => isoDate(cellOf(row, start))).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const ends = table.rows.map(row => isoDate(cellOf(row, end))).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  if (!starts.length || !ends.length) return undefined;
  return { start: starts[0], end: ends[ends.length - 1] };
}

/** A number from a report cell (Apple writes plain decimals such as "0.70" or "-1"); 0 when empty or odd. */
export function numberOf(value: string): number {
  const n = Number(value.replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

/** Round money to cents, so sums of many rows don't show float noise. */
export const roundMoney = (n: number): number => Math.round(n * 100) / 100;

// =============================================================================
// Report periods
// =============================================================================

export const FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'] as const;
export type Frequency = (typeof FREQUENCIES)[number];

/**
 * Why Apple returned no report for a period. Apple answers a period with no
 * rows with a 404, and the same 404 for a period it hasn't assembled yet: two
 * opposite conclusions about the same answer.
 */
export type EmptyReason =
  | 'FUTURE_PERIOD' //           the period hasn't started: a wrong date, not data
  | 'WITHIN_GENERATION_LAG' //   ended too recently for Apple to have assembled it: NOT a zero
  | 'BEYOND_RETENTION' //        older than Apple keeps sales reports: says nothing about sales
  | 'NOT_YET_GENERATED' //       a shorter period inside it has rows: reporting lag, NOT a zero
  | 'NO_ROWS' //                 every shorter period inside it was checked and empty: a real zero
  | 'NO_ROWS_OBSERVED' //        empty as far as could be checked, which wasn't all of it
  | 'UNDETERMINED' //            nothing was established: never read it as a zero
  | 'REGION_EMPTY'; //           finance only: this region was empty, the account wasn't

/** How sure the reason is: proven, bounded (probably), or none. */
export type Confidence = 'proven' | 'bounded' | 'none';

export interface PeriodSpan {
  start: string;
  end: string;
  days: string[];
}

const DAY_MS = 86_400_000;
const iso = (date: Date): string => date.toISOString().slice(0, 10);
const utc = (text: string): Date => new Date(`${text}T00:00:00Z`);

/** Daily sales reports appear about a day after the day ends; before two days a 404 means nothing. */
export const SALES_LAG_DAYS = 2;
/** Weekly, monthly and yearly reports are built after the daily ones, so they trail further behind. */
export const COARSE_LAG_DAYS = 5;
/** Roughly how far back Apple serves sales reports; older periods 404 because they expired. */
export const SALES_RETENTION_DAYS = 365;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function spanBetween(start: string, end: string): PeriodSpan {
  const days: string[] = [];
  for (let t = utc(start).getTime(); t <= utc(end).getTime(); t += DAY_MS) days.push(iso(new Date(t)));
  return { start, end, days };
}

/** True for a real calendar date written YYYY-MM-DD (no 2026-02-30). */
function isRealDate(text: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && iso(utc(text)) === text;
}

/**
 * The calendar days a report date covers. A WEEKLY report date is the
 * week-ENDING Sunday, so the week runs back from it (Monday to Sunday);
 * MONTHLY and YEARLY run forward from their first day. Undefined when the date
 * doesn't fit the frequency.
 */
export function periodSpan(frequency: Frequency, reportDate: string): PeriodSpan | undefined {
  if (frequency === 'DAILY') return isRealDate(reportDate) ? spanBetween(reportDate, reportDate) : undefined;
  if (frequency === 'WEEKLY') {
    if (!isRealDate(reportDate)) return undefined;
    return spanBetween(iso(new Date(utc(reportDate).getTime() - 6 * DAY_MS)), reportDate);
  }
  if (frequency === 'MONTHLY') {
    const match = /^(\d{4})-(\d{2})$/.exec(reportDate);
    if (!match) return undefined;
    const month = Number(match[2]);
    if (month < 1 || month > 12) return undefined;
    const last = String(daysInMonth(Number(match[1]), month)).padStart(2, '0');
    return spanBetween(`${reportDate}-01`, `${reportDate}-${last}`);
  }
  return /^\d{4}$/.test(reportDate) ? spanBetween(`${reportDate}-01-01`, `${reportDate}-12-31`) : undefined;
}

/** The report_date format each frequency needs, for error messages. */
export const DATE_FORMATS: Record<Frequency, string> = {
  DAILY: 'YYYY-MM-DD (e.g. 2026-11-30)',
  WEEKLY: 'the week-ending Sunday as YYYY-MM-DD (e.g. 2026-11-29)',
  MONTHLY: 'YYYY-MM (e.g. 2026-11)',
  YEARLY: 'YYYY (e.g. 2025)',
};

/** Check report_date against the frequency before asking Apple. */
export function checkReportDate(frequency: Frequency, reportDate: string): PeriodSpan {
  const span = periodSpan(frequency, reportDate);
  if (!span) throw new InputError(`For ${frequency} reports, report_date is ${DATE_FORMATS[frequency]}; got "${reportDate}".`);
  return span;
}

/**
 * The most recent period Apple has probably finished: two days ago for DAILY,
 * and for the longer periods the latest one that ended at least five days ago.
 */
export function latestReportDate(frequency: Frequency, now: Date): string {
  const today = utc(iso(now)).getTime();
  if (frequency === 'DAILY') return iso(new Date(today - SALES_LAG_DAYS * DAY_MS));
  const ready = new Date(today - COARSE_LAG_DAYS * DAY_MS); // a period must have ended on or before this day
  if (frequency === 'WEEKLY') {
    const back = ready.getUTCDay(); // 0 = Sunday
    return iso(new Date(ready.getTime() - back * DAY_MS));
  }
  if (frequency === 'MONTHLY') {
    let year = ready.getUTCFullYear();
    let month = ready.getUTCMonth() + 1; // 1-12
    if (ready.getUTCDate() !== daysInMonth(year, month)) {
      month -= 1; // the month containing `ready` hasn't ended by then: take the one before
      if (month === 0) {
        month = 12;
        year -= 1;
      }
    }
    return `${year}-${String(month).padStart(2, '0')}`;
  }
  const year = ready.getUTCFullYear();
  const yearEnded = ready.getUTCMonth() === 11 && ready.getUTCDate() === 31;
  return String(yearEnded ? year : year - 1);
}

/**
 * Step down one level (a year into months, a week or month into days), so an
 * empty period can be checked with a handful of shorter reports.
 */
export function stepDown(frequency: Frequency, reportDate: string): { frequency: Frequency; dates: string[] } | undefined {
  const span = periodSpan(frequency, reportDate);
  if (!span || frequency === 'DAILY') return undefined;
  if (frequency === 'YEARLY') {
    return { frequency: 'MONTHLY', dates: Array.from({ length: 12 }, (_, i) => `${reportDate}-${String(i + 1).padStart(2, '0')}`) };
  }
  return { frequency: 'DAILY', dates: span.days };
}

export interface CalendarVerdict {
  reason: EmptyReason;
  confidence: Confidence;
  periodStart: string;
  periodEnd: string;
  /** Whole days between the period's end and now (negative while it is still running). */
  endedDaysAgo: number;
}

/**
 * What the calendar alone says about an empty period, before spending any
 * request. Undefined when the period is old enough that its emptiness is a
 * real question (the only case worth checking shorter periods for).
 */
export function classifyByCalendar(frequency: Frequency, reportDate: string, now: Date): CalendarVerdict | undefined {
  const span = periodSpan(frequency, reportDate);
  if (!span) return undefined;
  const today = utc(iso(now)).getTime();
  const endedDaysAgo = Math.floor((today - utc(span.end).getTime()) / DAY_MS);
  const base = { periodStart: span.start, periodEnd: span.end, endedDaysAgo };
  if (utc(span.start).getTime() > today) return { reason: 'FUTURE_PERIOD', confidence: 'proven', ...base };
  const lag = frequency === 'DAILY' ? SALES_LAG_DAYS : COARSE_LAG_DAYS;
  if (endedDaysAgo < lag) return { reason: 'WITHIN_GENERATION_LAG', confidence: 'proven', ...base };
  // "Probably": the retention window is an observation, not a published rule.
  if (endedDaysAgo > SALES_RETENTION_DAYS) return { reason: 'BEYOND_RETENTION', confidence: 'bounded', ...base };
  return undefined;
}

/** One checked shorter period: how many rows it had, or "unknown" when that couldn't be established. */
export interface ProbedPeriod {
  date: string;
  rows: number | 'unknown';
}

/**
 * Read a set of checked shorter periods. ONE with rows proves the longer report
 * should exist (Apple just hasn't built it): NOT_YET_GENERATED. Proving a real
 * zero needs every shorter period, all empty and none unknown.
 */
export function classifyProbe(probed: ProbedPeriod[], expected: number, probeFrequency: Frequency): { reason: EmptyReason; confidence: Confidence; evidence: Record<string, unknown> } {
  const withRows = probed.filter(p => typeof p.rows === 'number' && p.rows > 0);
  const unknown = probed.filter(p => p.rows === 'unknown');
  const evidence = {
    checked_with: probeFrequency,
    periods_in_span: expected,
    periods_checked: probed.length,
    periods_with_rows: withRows.length,
    periods_empty: probed.length - withRows.length - unknown.length,
    periods_unknown: unknown.length,
    ...(withRows[0] ? { first_period_with_rows: withRows[0].date } : {}),
  };
  if (withRows.length > 0) return { reason: 'NOT_YET_GENERATED', confidence: 'proven', evidence };
  if (probed.length >= expected && unknown.length === 0) return { reason: 'NO_ROWS', confidence: 'proven', evidence };
  return { reason: 'NO_ROWS_OBSERVED', confidence: 'bounded', evidence };
}

/** What to do about each reason, in plain words. */
export const EMPTY_REMEDY: Record<EmptyReason, string> = {
  FUTURE_PERIOD: 'This period has not started yet, so there is nothing to report and this is not a zero. Check the date.',
  WITHIN_GENERATION_LAG:
    'This period ended too recently for Apple to have built the report (weekly, monthly and yearly reports are made ' +
    'after the daily ones). It is reporting lag, NOT zero sales. Ask again in a few days, or read the DAILY reports for the same days now.',
  BEYOND_RETENTION:
    'This period is older than Apple keeps sales reports (about a year), so the missing report says nothing about sales.',
  NOT_YET_GENERATED:
    'A shorter period inside this one HAS rows, which proves Apple simply has not built this report yet. It is ' +
    'reporting lag, NOT zero sales. Ask again in a few days, or add up the shorter periods.',
  NO_ROWS: 'Every shorter period inside this one was checked and all were empty, so this is a real zero.',
  NO_ROWS_OBSERVED:
    'Every shorter period that could be checked was empty, but not all could be checked (see the evidence). Treat ' +
    'this as not measured rather than as zero; raise max_probe_days or try again.',
  UNDETERMINED:
    'Nothing was established about this period. Before recording a zero, ask again at DAILY for the same days: ' +
    'sales in the daily reports mean this report is simply not ready yet.',
  REGION_EMPTY: 'This region had nothing in this fiscal month, but the account did: read region ZZ for the account total.',
};

// =============================================================================
// Keeping one app's rows of a sales report
// =============================================================================

const APPLE_ID_COLUMN = 'Apple Identifier';
const SKU_COLUMN = 'SKU';
/** In-app purchase rows name their app here, by the app's SKU (not its Apple ID). */
const PARENT_COLUMN = 'Parent Identifier';

export interface SalesFilter {
  appleIdentifier?: string;
  sku?: string;
  /** Also keep the app's in-app purchases (rows whose Parent Identifier is the app's SKU). */
  includeInAppPurchases: boolean;
}

export interface SalesFilterResult {
  table: ReportTable;
  matchedRows: number;
  droppedRows: number;
  /** In-app purchase rows kept through Parent Identifier. */
  inAppPurchaseRows: number;
  /** The SKUs used to find in-app purchases. */
  parentSkus: string[];
  hasParentColumn: boolean;
  /** In-app purchase rows left out because include_in_app_purchases was false. */
  droppedChildRows: number;
  /** For an empty result: values the report does hold, to spot a typo or another account's ID. */
  availableColumn: string;
  available: string[];
  availableParents: string[];
}

/**
 * Keep only one app's rows. Apple's sales report covers the whole account and
 * has no per-app filter, so this is done after downloading. The catch: an
 * in-app purchase row carries the PURCHASE's own Apple Identifier and names its
 * app only in "Parent Identifier", by the app's SKU. Filtering on the app's
 * Apple ID alone would drop every in-app purchase and report an app with paid
 * purchases as earning nothing. The app's SKU is read off its own rows (or
 * taken from `sku`), and rows whose Parent Identifier matches it are kept too.
 */
export function filterSalesRows(table: ReportTable, filter: SalesFilter): SalesFilterResult {
  const wanted = [
    { column: APPLE_ID_COLUMN, value: filter.appleIdentifier },
    { column: SKU_COLUMN, value: filter.sku },
  ].filter((entry): entry is { column: string; value: string } => Boolean(entry.value));

  // A filter the report can't apply must fail loudly: ignoring it would return the whole account under one app's name.
  const missing = wanted.filter(entry => columnIndex(table, entry.column) < 0);
  if (missing.length) {
    throw new InputError(
      `This report has no ${missing.map(m => `"${m.column}"`).join(' or ')} column, so it can't be filtered by app ` +
        `(SUMMARY sales reports have it; some other report types don't). Columns: ${table.columns.join(', ')}.`,
    );
  }

  const direct = new Set<number>();
  table.rows.forEach((row, i) => {
    if (wanted.every(entry => cellOf(row, columnIndex(table, entry.column)) === entry.value)) direct.add(i);
  });

  const skuIndex = columnIndex(table, SKU_COLUMN);
  const parentIndex = columnIndex(table, PARENT_COLUMN);
  const parentSkus = new Set<string>();
  if (filter.sku) parentSkus.add(filter.sku);
  if (skuIndex >= 0) for (const i of direct) if (cellOf(table.rows[i], skuIndex)) parentSkus.add(cellOf(table.rows[i], skuIndex));

  const children = new Set<number>();
  if (parentIndex >= 0 && parentSkus.size) {
    table.rows.forEach((row, i) => {
      if (!direct.has(i) && parentSkus.has(cellOf(row, parentIndex))) children.add(i);
    });
  }

  const keep = filter.includeInAppPurchases ? new Set([...direct, ...children]) : direct;
  const rows = table.rows.filter((_, i) => keep.has(i)); // keeps the file's order
  const distinct = (index: number) => [...new Set(table.rows.map(row => cellOf(row, index)).filter(Boolean))].slice(0, 25);
  const first = wanted[0];
  const nothing = rows.length === 0;

  return {
    table: { columns: table.columns, rows },
    matchedRows: rows.length,
    droppedRows: table.rows.length - rows.length,
    inAppPurchaseRows: filter.includeInAppPurchases ? children.size : 0,
    parentSkus: [...parentSkus],
    hasParentColumn: parentIndex >= 0,
    droppedChildRows: filter.includeInAppPurchases ? 0 : children.size,
    availableColumn: first?.column ?? '',
    available: nothing && first ? distinct(columnIndex(table, first.column)) : [],
    availableParents: nothing && parentIndex >= 0 ? distinct(parentIndex) : [],
  };
}

/** A note on what the app filter did, in the cases where the rows alone would mislead. */
export function salesFilterNote(result: SalesFilterResult, sku: string | undefined): string | undefined {
  if (result.matchedRows === 0) {
    if (result.droppedRows === 0) return undefined; // the report itself had no rows
    const parents = result.availableParents.length
      ? ` "${PARENT_COLUMN}" values in the report: ${result.availableParents.join(', ')} (in-app purchases name their app there, by its SKU).`
      : '';
    return (
      `No rows matched, but the report has ${result.droppedRows} rows for other apps, so the period itself is not empty: ` +
      `the filter didn't match (often an ID from another account). "${result.availableColumn}" values in the report: ` +
      `${result.available.join(', ') || 'none'}.${parents}`
    );
  }
  if (result.droppedChildRows > 0) {
    return `${result.droppedChildRows} rows of this app's in-app purchases were left out (include_in_app_purchases is false), so their revenue is missing from the totals.`;
  }
  if (result.hasParentColumn && result.parentSkus.length === 0 && !sku) {
    return (
      `This app has no rows of its own in this period, so its SKU couldn't be read from the report and its in-app ` +
      `purchases couldn't be matched (they name the app by SKU). Pass sku to include them.`
    );
  }
  if (result.inAppPurchaseRows > 0) {
    return `${result.inAppPurchaseRows} of the ${result.matchedRows} rows are in-app purchases (matched through ${PARENT_COLUMN} = ${result.parentSkus.join(', ')}).`;
  }
  return undefined;
}

// =============================================================================
// Sales summary
// =============================================================================

/**
 * What the common Product Type Identifiers mean (Apple's codes). Units in a
 * sales report mix first downloads, re-downloads and free updates, so totals
 * must be read per product type.
 */
const PRODUCT_TYPES: Record<string, string> = {
  '1': 'App download (iPhone, or iOS and tvOS)',
  '1F': 'App download (universal)',
  '1T': 'App download (iPad)',
  F1: 'App download (Mac)',
  '1E': 'Custom app download',
  '1EP': 'Custom app download',
  '1EU': 'Custom app download',
  '1-B': 'App bundle',
  'F1-B': 'App bundle (Mac)',
  '3': 'Re-download (iPhone, or iOS and tvOS)',
  '3F': 'Re-download (universal)',
  '3T': 'Re-download (iPad)',
  F3: 'Re-download (Mac)',
  '7': 'Update (iPhone, or iOS and tvOS)',
  '7F': 'Update (universal)',
  '7T': 'Update (iPad)',
  F7: 'Update (Mac)',
  IA1: 'In-app purchase',
  'IA1-M': 'In-app purchase (Mac)',
  FI1: 'In-app purchase (Mac)',
  IA9: 'Subscription (non-renewing)',
  'IA9-M': 'Subscription (non-renewing, Mac)',
  IAY: 'Auto-renewable subscription',
  'IAY-M': 'Auto-renewable subscription (Mac)',
  IAC: 'Free subscription',
  'IAC-M': 'Free subscription (Mac)',
};

export function productTypeMeaning(code: string): string | undefined {
  return PRODUCT_TYPES[code];
}

export interface SalesSummary {
  coverage?: { start: string; end: string };
  units_total?: number;
  units_by_product_type: Array<{ product_type: string; meaning?: string; units: number }>;
  /** Developer proceeds (what you earn) = units × per-unit proceeds, per currency. */
  proceeds_by_currency: Array<{ currency: string; proceeds: number }>;
  top_titles: Array<{ title: string; sku?: string; apple_id?: string; units: number }>;
  top_countries: Array<{ country: string; units: number }>;
}

/** Add a number to a key of a map. */
function add(map: Map<string, number>, key: string, value: number): void {
  map.set(key, (map.get(key) ?? 0) + value);
}

/** Largest values first, ties by name. */
function ranked(map: Map<string, number>): Array<[string, number]> {
  return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * Totals of a sales report. "Developer Proceeds" and "Customer Price" are per
 * UNIT, not per row, so proceeds are units × per-unit proceeds, summed per
 * "Currency of Proceeds" (never across currencies). Works on whatever columns
 * the report has: a report type without Units gives an empty summary.
 */
export function summarizeSales(table: ReportTable, top = 10): SalesSummary {
  const units = columnIndex(table, 'Units');
  const productType = columnIndex(table, 'Product Type Identifier');
  const proceeds = columnIndex(table, 'Developer Proceeds');
  const currency = columnIndex(table, 'Currency of Proceeds');
  const title = columnIndex(table, 'Title');
  const sku = columnIndex(table, SKU_COLUMN);
  const appleId = columnIndex(table, APPLE_ID_COLUMN);
  const country = columnIndex(table, 'Country Code');

  const summary: SalesSummary = {
    coverage: dateCoverage(table, 'Begin Date', 'End Date'),
    units_by_product_type: [],
    proceeds_by_currency: [],
    top_titles: [],
    top_countries: [],
  };
  if (units < 0) return summary;

  const byType = new Map<string, number>();
  const byCurrency = new Map<string, number>();
  const byTitle = new Map<string, number>();
  const titleInfo = new Map<string, { title: string; sku?: string; apple_id?: string }>();
  const byCountry = new Map<string, number>();
  let total = 0;

  for (const row of table.rows) {
    const n = numberOf(cellOf(row, units));
    total += n;
    if (productType >= 0) add(byType, cellOf(row, productType) || '(none)', n);
    if (proceeds >= 0 && currency >= 0 && cellOf(row, currency)) add(byCurrency, cellOf(row, currency), n * numberOf(cellOf(row, proceeds)));
    if (title >= 0) {
      const key = `${cellOf(row, title)}\t${cellOf(row, sku)}\t${cellOf(row, appleId)}`;
      add(byTitle, key, n);
      if (!titleInfo.has(key)) {
        titleInfo.set(key, {
          title: cellOf(row, title),
          ...(sku >= 0 && cellOf(row, sku) ? { sku: cellOf(row, sku) } : {}),
          ...(appleId >= 0 && cellOf(row, appleId) ? { apple_id: cellOf(row, appleId) } : {}),
        });
      }
    }
    if (country >= 0 && cellOf(row, country)) add(byCountry, cellOf(row, country), n);
  }

  summary.units_total = total;
  summary.units_by_product_type = ranked(byType).map(([code, n]) => ({ product_type: code, ...(productTypeMeaning(code) ? { meaning: productTypeMeaning(code) } : {}), units: n }));
  summary.proceeds_by_currency = ranked(byCurrency).map(([code, amount]) => ({ currency: code, proceeds: roundMoney(amount) }));
  summary.top_titles = ranked(byTitle)
    .slice(0, top)
    .map(([key, n]) => ({ ...titleInfo.get(key)!, units: n }));
  summary.top_countries = ranked(byCountry)
    .slice(0, top)
    .map(([code, n]) => ({ country: code, units: n }));
  return summary;
}

// =============================================================================
// Finance reports
// =============================================================================

/**
 * A finance report as one table. Finance files can hold several sections (a
 * header line, rows, then footer lines such as "Total_Rows"), so the header is
 * the line that names "Start Date" and "End Date", repeated headers are
 * skipped, and only lines with the header's number of cells count as rows.
 */
export function parseFinance(text: string): ReportTable {
  const lines = text.split('\n').map(line => line.replace(/\r$/, ''));
  const headerIndex = lines.findIndex(line => line.includes('Start Date') && line.includes('End Date'));
  if (headerIndex < 0) return parseTsv(text);
  const header = lines[headerIndex];
  const columns = header.split('\t').map(cell => cell.trim());
  const rows: string[][] = [];
  for (const line of lines.slice(headerIndex + 1)) {
    if (!line.trim() || line === header) continue;
    const cells = line.split('\t').map(cell => cell.trim());
    if (cells.length !== columns.length || /^Total_/i.test(cells[0])) continue;
    rows.push(cells);
  }
  return { columns, rows };
}

export interface FinanceSummary {
  coverage?: { start: string; end: string };
  /** Currencies the amounts are in ("Partner Share Currency"). */
  currencies: string[];
  /** Extended Partner Share (what Apple owes you) per currency. */
  proceeds_by_currency: Array<{ currency: string; proceeds: number }>;
  quantity_total?: number;
  top_countries: Array<{ country: string; quantity: number }>;
}

/** Totals of a finance report: amounts per currency (never added across currencies), quantity, top countries. */
export function summarizeFinance(table: ReportTable, top = 10): FinanceSummary {
  const amount = columnIndex(table, 'Extended Partner Share');
  const currencyColumn = columnIndex(table, 'Partner Share Currency') >= 0 ? columnIndex(table, 'Partner Share Currency') : columnIndex(table, 'Currency');
  const quantity = columnIndex(table, 'Quantity');
  const country = columnIndex(table, 'Country Of Sale') >= 0 ? columnIndex(table, 'Country Of Sale') : columnIndex(table, 'Country of Sale');

  const byCurrency = new Map<string, number>();
  const byCountry = new Map<string, number>();
  const currencies = new Set<string>();
  let total = 0;
  for (const row of table.rows) {
    const code = cellOf(row, currencyColumn);
    if (/^[A-Z]{3}$/.test(code)) currencies.add(code);
    if (amount >= 0 && /^[A-Z]{3}$/.test(code)) add(byCurrency, code, numberOf(cellOf(row, amount)));
    const n = quantity >= 0 ? numberOf(cellOf(row, quantity)) : 0;
    total += n;
    if (country >= 0 && cellOf(row, country)) add(byCountry, cellOf(row, country), n);
  }
  return {
    coverage: dateCoverage(table, 'Start Date', 'End Date'),
    currencies: [...currencies].sort(),
    proceeds_by_currency: ranked(byCurrency).map(([code, value]) => ({ currency: code, proceeds: roundMoney(value) })),
    ...(quantity >= 0 ? { quantity_total: total } : {}),
    top_countries: ranked(byCountry)
      .slice(0, top)
      .map(([code, n]) => ({ country: code, quantity: n })),
  };
}

// =============================================================================
// Analytics report files
// =============================================================================
//
// An analytics report instance is stored as one or more files ("segments"),
// each a gzip-compressed table with a header line. Some are separated by tabs,
// some by commas, so the separator is read from the header (as mgcrea's
// report reader does). Apple only publishes a row when at least five users
// contributed to it, so a missing row is "too few users", not zero.

/**
 * Split one comma-separated line into cells. Handles quoted cells ("a, b") and
 * doubled quotes inside them (""): names with commas are quoted.
 */
export function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell.trim() === '') {
      quoted = true;
      cell = '';
    } else if (ch === ',') {
      cells.push(cell.trim());
      cell = '';
    } else cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

/** A report separated by tabs or commas (read from the header line), as a table. */
export function parseDelimited(text: string): ReportTable {
  const lines = text.split('\n').map(line => line.replace(/\r$/, ''));
  const count = contentLineCount(lines);
  if (count === 0) return { columns: [], rows: [] };
  const header = lines[0];
  if (header.split('\t').length >= header.split(',').length) return parseTsv(text);
  return {
    columns: splitCsvLine(header),
    rows: lines
      .slice(1, count)
      .filter(line => line.trim() !== '')
      .map(splitCsvLine),
  };
}

/**
 * Join the files of one report, dropping the header line Apple repeats at the
 * top of each file: a leftover header would count as a data row.
 */
export function concatSegments(parts: string[]): string {
  const [first, ...rest] = parts;
  if (first === undefined) return '';
  const header = first.split('\n')[0].trimEnd();
  const bodies = rest.map(part => {
    const lines = part.split('\n');
    return (lines[0].trimEnd() === header ? lines.slice(1) : lines).join('\n');
  });
  return `${[first, ...bodies]
    .map(part => part.replace(/\s+$/, ''))
    .filter(part => part !== '')
    .join('\n')}\n`;
}

/** Columns that say what was counted, in the order they are tried for the breakdown. */
const ANALYTICS_TYPE_COLUMNS = ['Event', 'Download Type', 'Engagement Type', 'Source Type', 'Page Type'];

/**
 * Columns whose values are all numbers to add up: not dates, IDs or versions,
 * and not "Unique …" counts, which overstate when added across days or rows.
 */
function analyticsMetricColumns(table: ReportTable): number[] {
  return table.columns
    .map((name, index) => ({ name, index }))
    .filter(({ name, index }) => {
      if (/date|identifier|\bid\b|version|build|year|month|week|^unique/i.test(name)) return false;
      const values = table.rows.map(row => (row[index] ?? '').replace(/,/g, '').trim()).filter(v => v !== '');
      return values.length > 0 && values.every(v => /^-?\d+(\.\d+)?$/.test(v));
    })
    .map(({ index }) => index);
}

export interface AnalyticsSummary {
  row_count: number;
  /** The dates the rows really cover (from the Date column), YYYY-MM-DD. */
  first_date?: string;
  last_date?: string;
  duplicate_rows: number;
  /** Sum of every number column (not "Unique …" ones). */
  totals: Record<string, number>;
  /** The main number (Apple's "Counts" when there is one) per kind of event, e.g. Impression / Page view. */
  by_type?: { column: string; metric: string; values: Array<{ value: string; total: number }> };
  /** The same per country (top ones). */
  by_territory?: { metric: string; values: Array<{ value: string; total: number }> };
}

/** Totals of `metric` per value of `column`, biggest first. */
function breakdown(table: ReportTable, column: number, metric: number, top: number): Array<{ value: string; total: number }> {
  const totals = new Map<string, number>();
  for (const row of table.rows) {
    const key = cellOf(row, column) || '(empty)';
    totals.set(key, (totals.get(key) ?? 0) + numberOf(cellOf(row, metric)));
  }
  return [...totals.entries()]
    .map(([value, total]) => ({ value, total: roundMoney(total) }))
    .sort((a, b) => b.total - a.total)
    .slice(0, top);
}

/** Row count, the dates covered, totals, and the main number per kind of event and per country. */
export function summarizeAnalytics(table: ReportTable, top = 10): AnalyticsSummary {
  const dateIndex = table.columns.findIndex(name => name.trim().toLowerCase() === 'date');
  const dates =
    dateIndex >= 0
      ? table.rows
          .map(row => isoDate(cellOf(row, dateIndex)))
          .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
          .sort()
      : [];
  const metrics = analyticsMetricColumns(table);
  const totals: Record<string, number> = {};
  for (const index of metrics) totals[table.columns[index]] = roundMoney(table.rows.reduce((sum, row) => sum + numberOf(cellOf(row, index)), 0));

  const counts = columnIndex(table, 'Counts');
  const metric = counts >= 0 && metrics.includes(counts) ? counts : metrics[0];
  const summary: AnalyticsSummary = { row_count: table.rows.length, duplicate_rows: duplicateRowCount(table), totals };
  if (dates.length) {
    summary.first_date = dates[0];
    summary.last_date = dates[dates.length - 1];
  }
  if (metric !== undefined) {
    const typeColumn = ANALYTICS_TYPE_COLUMNS.map(name => columnIndex(table, name)).find(i => i >= 0);
    if (typeColumn !== undefined) summary.by_type = { column: table.columns[typeColumn], metric: table.columns[metric], values: breakdown(table, typeColumn, metric, top) };
    const territory = columnIndex(table, 'Territory');
    if (territory >= 0) summary.by_territory = { metric: table.columns[metric], values: breakdown(table, territory, metric, top) };
  }
  return summary;
}

// =============================================================================
// Showing rows
// =============================================================================

/**
 * Which columns to show in a markdown table: the useful ones that exist, in a
 * sensible order (all columns stay in the JSON answer). Falls back to the
 * first columns for report types with other column names.
 */
export function displayColumns(table: ReportTable, preferred: string[], max = 12): number[] {
  const chosen = preferred.map(name => columnIndex(table, name)).filter(i => i >= 0);
  if (chosen.length) return chosen.slice(0, max);
  return table.columns.map((_, i) => i).slice(0, max);
}

export const SALES_COLUMNS = [
  'Begin Date',
  'End Date',
  'Title',
  'SKU',
  'Apple Identifier',
  'Parent Identifier',
  'Product Type Identifier',
  'Units',
  'Developer Proceeds',
  'Currency of Proceeds',
  'Customer Price',
  'Customer Currency',
  'Country Code',
  'Device',
];

export const FINANCE_COLUMNS = [
  'Start Date',
  'End Date',
  'Title',
  'Vendor Identifier',
  'Apple Identifier',
  'Product Type Identifier',
  'Quantity',
  'Partner Share',
  'Extended Partner Share',
  'Partner Share Currency',
  'Country Of Sale',
  'Sales or Return',
];
