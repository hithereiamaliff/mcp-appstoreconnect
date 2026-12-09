/**
 * Sales and finance reports.
 *
 *   asc_get_sales_report    Sales and Trends: units and proceeds per day, week, month or year
 *   asc_get_finance_report  Financial report: what Apple pays, per fiscal month and region
 *
 * Both download a gzip-compressed TSV file from Apple's API host
 * (client.downloadReport, size-capped) and return it INLINE: a summary plus a
 * capped number of rows. Nothing is written to disk.
 *
 * Apple answers "no rows for this period" with HTTP 404, the same answer as for
 * a period it hasn't built yet. Instead of an error, the tools explain which it
 * is (from the calendar, and for sales by checking shorter periods inside it).
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/reports.ts and
 * src/reports/empty.ts and vendor.ts, MIT; see NOTICE). Changes: no savePath
 * (reports are summarised and returned inline), the vendor number comes from the
 * call or the connection (mgcrea's get_vendor_number tool is covered by
 * asc_hello), and a report date can be left out for the latest finished period.
 */

import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AscClient, Query } from '../apple/client.js';
import { AscError, InputError } from '../apple/errors.js';
import type { Rec } from '../apple/jsonapi.js';
import { bullets, formatNumber, plural, table as markdownTable } from '../utils/format.js';
import {
  checkReportDate,
  classifyByCalendar,
  classifyProbe,
  displayColumns,
  duplicateRowCount,
  EMPTY_REMEDY,
  FINANCE_COLUMNS,
  FREQUENCIES,
  filterSalesRows,
  latestReportDate,
  parseFinance,
  parseTsv,
  periodSpan,
  SALES_COLUMNS,
  salesFilterNote,
  stepDown,
  summarizeFinance,
  summarizeSales,
  type Confidence,
  type EmptyReason,
  type Frequency,
  type ProbedPeriod,
  type ReportTable,
} from './report-helpers.js';
import { defineTool, formatResult, READ_ONLY, resolveApp, responseFormatSchema, type ResponseFormat, type ToolContext } from './shared.js';

const SALES_REPORT_TYPES = ['SALES', 'PRE_ORDER', 'SUBSCRIPTION', 'SUBSCRIPTION_EVENT', 'SUBSCRIBER', 'NEWSSTAND', 'INSTALLS', 'FIRST_ANNUAL'] as const;
const SALES_SUB_TYPES = ['SUMMARY', 'DETAILED', 'SUMMARY_INSTALL_TYPE', 'SUMMARY_TERRITORY'] as const;

// =============================================================================
// Shared pieces
// =============================================================================

const vendorNumberSchema = () =>
  z
    .string()
    .trim()
    .regex(/^\d{5,12}$/, 'A vendor number is digits only, e.g. 85012345')
    .optional()
    .describe(
      "The account's vendor number (App Store Connect → Payments and Financial Reports, top left). Defaults to the " +
        "connection's vendor number.",
    );

const maxRowsSchema = () =>
  z
    .number()
    .int()
    .min(0)
    .max(1000)
    .default(50)
    .describe('How many report rows to include after the summary (default 50, max 1000; 0 for the summary only). The totals always cover every row.');

/** The vendor number for a call: the given one or the connection's. */
function resolveVendor(ctx: ToolContext, value: string | undefined): string {
  const vendor = value?.trim() || ctx.vendorNumber;
  if (!vendor) {
    throw new InputError(
      "Sales and finance reports need the account's vendor number. Find it in App Store Connect → Payments and " +
        'Financial Reports (the number at the top left), or in the name of a report downloaded before ' +
        '(S_M_85012345_202611.txt: the middle number). Pass vendor_number, or save it with the connection ' +
        '("Vendor Number" in the key portal, ASC_VENDOR_NUMBER locally, or the X-ASC-Vendor-Number header).',
    );
  }
  return vendor;
}

/**
 * Apple answers a vendor number this key can't read with a bare server error
 * (HTTP 500), not "unknown vendor". Shown raw it looks like an Apple outage, so
 * name the likely cause.
 */
async function withVendorHint<T>(vendor: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AscError && (error.status ?? 0) >= 500) {
      throw new AscError(
        'upstream',
        `Apple returned a server error (HTTP ${error.status}) for this report. The usual cause is a vendor number this API ` +
          `key can't read (${vendor}): Apple answers a wrong vendor number with a server error instead of a clear message. ` +
          'Check the number in App Store Connect → Payments and Financial Reports. If it is right, Apple may really be ' +
          'having trouble: try again in a moment.',
        error.status,
        error.appleErrors,
      );
    }
    throw error;
  }
}

/** Download a report, or undefined when Apple answers 404 (no rows, or not built yet), with Apple's own words. */
async function downloadOrEmpty(fn: () => Promise<string>): Promise<{ text: string } | { empty: true; appleDetail?: string }> {
  try {
    return { text: await fn() };
  } catch (error) {
    if (error instanceof AscError && error.status === 404) {
      return { empty: true, appleDetail: error.appleErrors[0]?.detail ?? error.appleErrors[0]?.title };
    }
    throw error;
  }
}

/** The query of one sales report download. */
function salesQuery(frequency: Frequency, reportDate: string, p: { vendor: string; reportType: string; reportSubType: string; version?: string }): Query {
  return {
    'filter[frequency]': frequency,
    'filter[reportType]': p.reportType,
    'filter[reportSubType]': p.reportSubType,
    'filter[vendorNumber]': p.vendor,
    'filter[reportDate]': reportDate,
    'filter[version]': p.version,
  };
}

function financeQuery(reportDate: string, regionCode: string, vendor: string): Query {
  return {
    'filter[regionCode]': regionCode,
    'filter[reportType]': 'FINANCIAL',
    'filter[vendorNumber]': vendor,
    'filter[reportDate]': reportDate,
  };
}

// =============================================================================
// Empty periods
// =============================================================================

/** The answer for a period Apple has no report for. */
interface EmptyPeriod {
  empty: true;
  reason: EmptyReason;
  confidence: Confidence;
  period: Rec;
  evidence: Rec;
  note: string;
  remedy: string;
}

const emptyNote = (period: string): string =>
  `Apple returned no rows for ${period}. Apple answers the same way for a period with no activity and for one it has ` +
  'not finished building, so read the reason before recording a zero.';

/** Raised when Apple refuses the shorter-period check itself (HTTP 400), so nothing can be concluded from it. */
class ProbeRefused extends Error {
  constructor(
    message: string,
    readonly requests: number,
  ) {
    super(message);
  }
}

/**
 * Check shorter periods inside an empty one: the oldest first (its answer
 * means the most), then seven at a time, stopping as soon as one has rows.
 * Calls Apple directly, never through another check, so it can't snowball.
 */
async function probeSubPeriods(
  client: AscClient,
  params: { vendor: string; reportType: string; reportSubType: string; version?: string },
  step: { frequency: Frequency; dates: string[] },
  maxProbes: number,
  now: Date,
): Promise<ProbedPeriod[]> {
  const dates = step.dates.slice(0, maxProbes);
  const probed: ProbedPeriod[] = [];
  let sent = 0;

  const one = async (date: string): Promise<ProbedPeriod> => {
    sent += 1;
    try {
      const text = await client.downloadReport('/v1/salesReports', salesQuery(step.frequency, date, params));
      return { date, rows: parseTsv(text).rows.length };
    } catch (error) {
      if (!(error instanceof AscError)) throw error;
      // Apple refuses this report type at the shorter period: nothing can be concluded.
      if (error.status === 400) throw new ProbeRefused(error.message, sent);
      // A 404 on a shorter period only means "empty" once that period is itself past Apple's lag.
      if (error.status === 404) return { date, rows: classifyByCalendar(step.frequency, date, now) === undefined ? 0 : 'unknown' };
      // A passing fault (server error, timeout, rate limit) must never count as an empty day.
      return { date, rows: 'unknown' };
    }
  };

  probed.push(await one(dates[0]));
  if (typeof probed[0].rows === 'number' && probed[0].rows > 0) return probed;
  for (let i = 1; i < dates.length; i += 7) {
    probed.push(...(await Promise.all(dates.slice(i, i + 7).map(one))));
    if (probed.some(p => typeof p.rows === 'number' && p.rows > 0)) break;
  }
  return probed;
}

/** What a 404 on a sales report means: from the calendar alone where possible, else by checking shorter periods. */
async function emptySalesPeriod(
  frequency: Frequency,
  reportDate: string,
  now: Date,
  appleDetail: string | undefined,
  probe?: { client: AscClient; params: { vendor: string; reportType: string; reportSubType: string; version?: string }; maxProbeDays: number },
): Promise<EmptyPeriod> {
  const span = periodSpan(frequency, reportDate);
  const period = { frequency, report_date: reportDate, start: span?.start, end: span?.end, days: span?.days.length };
  const note = emptyNote(`${frequency} ${reportDate}`);
  const apple = appleDetail ? { apple_says: appleDetail } : {};

  const calendar = classifyByCalendar(frequency, reportDate, now);
  if (calendar) {
    return { empty: true, reason: calendar.reason, confidence: calendar.confidence, period, evidence: { ended_days_ago: calendar.endedDaysAgo, requests: 1, ...apple }, note, remedy: EMPTY_REMEDY[calendar.reason] };
  }

  // Old enough that the calendar can't settle it: the only case worth extra requests.
  const step = probe ? stepDown(frequency, reportDate) : undefined;
  if (probe && step) {
    try {
      const probed = await probeSubPeriods(probe.client, probe.params, step, probe.maxProbeDays, now);
      const verdict = classifyProbe(probed, step.dates.length, step.frequency);
      return { empty: true, reason: verdict.reason, confidence: verdict.confidence, period, evidence: { ...verdict.evidence, requests: 1 + probed.length, ...apple }, note, remedy: EMPTY_REMEDY[verdict.reason] };
    } catch (error) {
      if (!(error instanceof ProbeRefused)) throw error;
      return {
        empty: true,
        reason: 'UNDETERMINED',
        confidence: 'none',
        period,
        evidence: { requests: 1 + error.requests, check_refused: error.message, ...apple },
        note,
        remedy: `Apple refused a ${step.frequency} check for ${probe.params.reportType} / ${probe.params.reportSubType}, so nothing was established about this period. Do NOT record a zero.`,
      };
    }
  }

  return {
    empty: true,
    reason: 'UNDETERMINED',
    confidence: 'none',
    period,
    evidence: { requests: 1, ...(probe ? {} : { shorter_periods_checked: false }), ...apple },
    note,
    remedy:
      frequency === 'DAILY'
        ? 'For a single day that ended more than two days ago this usually means no sales or downloads that day, but ' +
          "Apple's answer doesn't prove it."
        : EMPTY_REMEDY.UNDETERMINED,
  };
}

const FINANCE_EMPTY_REMEDY =
  "Finance reports can't be checked at a shorter period, so check three things before recording a zero: Apple " +
  'publishes them several weeks after the fiscal month closes, so a recent month may not exist yet; one region can be ' +
  'empty while the account is not (try region ZZ); and report_date is Apple\'s FISCAL month (years start in late ' +
  'September, months are 4 or 5 weeks), which does not line up with calendar months.';

/**
 * What a 404 on a finance report means. Finance can say less than sales: the
 * one thing it can establish is whether the account had rows in other regions.
 */
async function emptyFinancePeriod(reportDate: string, regionCode: string, appleDetail: string | undefined, probe?: { client: AscClient; vendor: string }): Promise<EmptyPeriod> {
  const base = {
    empty: true as const,
    period: { fiscal_month: reportDate, region_code: regionCode },
    note: emptyNote(`fiscal month ${reportDate} in region ${regionCode}`),
  };
  const apple = appleDetail ? { apple_says: appleDetail } : {};
  const probing = probe !== undefined && regionCode !== 'ZZ';
  let checkError: string | undefined;
  if (probing) {
    try {
      const rows = parseFinance(await probe.client.downloadReport('/v1/financeReports', financeQuery(reportDate, 'ZZ', probe.vendor))).rows.length;
      if (rows > 0) {
        return {
          ...base,
          reason: 'REGION_EMPTY',
          confidence: 'proven',
          evidence: { checked_region: 'ZZ', rows_in_all_regions: rows, requests: 2, ...apple },
          remedy: `Region ${regionCode} had nothing in fiscal month ${reportDate}, but the account did: the all-regions report (ZZ) has rows. Record 0 for this region only, and read ZZ for the account total.`,
        };
      }
    } catch (error) {
      // ZZ's own 404 is a real "no rows"; any other failure measured nothing.
      if (!(error instanceof AscError && error.status === 404)) checkError = error instanceof Error ? error.message : String(error);
    }
  }
  return {
    ...base,
    reason: 'NO_ROWS_OBSERVED',
    confidence: 'bounded',
    evidence: {
      ...(probing ? (checkError ? { checked_region: 'ZZ', check_failed: checkError } : { checked_region: 'ZZ', rows_in_all_regions: 0 }) : {}),
      requests: probing ? 2 : 1,
      ...apple,
    },
    remedy: FINANCE_EMPTY_REMEDY,
  };
}

/** The answer for an empty period, in markdown or JSON. */
function emptyResult(format: ResponseFormat | undefined, title: string, empty: EmptyPeriod): CallToolResult {
  return formatResult(
    format,
    () =>
      [
        `### ${title}`,
        '',
        empty.note,
        '',
        bullets([
          ['Reason', `${empty.reason} (${empty.confidence})`],
          ['Period', Object.entries(empty.period).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} ${String(v)}`).join(', ')],
          ['Evidence', Object.entries(empty.evidence).map(([k, v]) => `${k}: ${String(v)}`).join('; ')],
          ['What to do', empty.remedy],
        ]),
      ].join('\n'),
    () => empty,
  );
}

// =============================================================================
// Showing a report
// =============================================================================

/** The first rows as a markdown table (useful columns only; JSON has them all). */
function rowsMarkdown(table: ReportTable, maxRows: number, preferred: string[]): string[] {
  if (maxRows === 0 || !table.rows.length) return [];
  const columns = displayColumns(table, preferred);
  const shown = table.rows.slice(0, maxRows);
  const lines = ['', '#### Rows', '', markdownTable(columns.map(i => table.columns[i]), shown.map(row => columns.map(i => row[i] ?? '')))];
  const extra = table.columns.length - columns.length;
  if (extra > 0) lines.push('', `_${extra === 1 ? '1 more column is' : `${extra} more columns are`} in response_format "json"._`);
  return lines;
}

/** Notes every report answer carries: rows cut short, rows repeated. */
function rowNotes(table: ReportTable, maxRows: number): string[] {
  const notes: string[] = [];
  if (table.rows.length > maxRows && maxRows > 0) {
    notes.push(`Showing the first ${formatNumber(maxRows)} of ${formatNumber(table.rows.length)} rows (raise max_rows, up to 1000, for more). The totals cover all rows.`);
  }
  const duplicates = duplicateRowCount(table);
  if (duplicates > 0) {
    notes.push(`${plural(duplicates, 'row')} of ${formatNumber(table.rows.length)} repeat another row exactly, so the totals may count them twice: check before quoting a figure.`);
  }
  return notes;
}

/** The rows part of a JSON answer. */
function rowsJson(table: ReportTable, maxRows: number) {
  return {
    columns: table.columns,
    rows: table.rows.slice(0, maxRows),
    row_count: table.rows.length,
    rows_shown: Math.min(maxRows, table.rows.length),
    truncated: table.rows.length > maxRows,
  };
}

const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// =============================================================================
// Tools
// =============================================================================

export const getSalesReport = defineTool({
  name: 'asc_get_sales_report',
  title: 'Get a sales report',
  group: 'reports',
  description:
    'Download a Sales and Trends report (units and proceeds) for a day, week, month or year and get a summary: units ' +
    'by product type, proceeds per currency, top titles and countries, then the first rows. It covers the whole ' +
    'account; pass app_id (or sku) to keep one app, its in-app purchases included. Units mix first downloads, ' +
    're-downloads and free updates, so read them by product type. Reports appear about a day after a day ends and a ' +
    'few days after a week or month. A period without rows is explained (no sales, or not built yet) instead of an ' +
    'error. Needs a vendor number and an API key with the Sales or Finance role.',
  inputSchema: {
    frequency: z.enum(FREQUENCIES).default('MONTHLY').describe("Report period: 'DAILY', 'WEEKLY' (Monday to Sunday), 'MONTHLY' (default) or 'YEARLY'"),
    report_date: z
      .string()
      .trim()
      .regex(/^\d{4}(-\d{2}(-\d{2})?)?$/, 'Use YYYY-MM-DD, YYYY-MM or YYYY')
      .optional()
      .describe(
        'Which period: YYYY-MM-DD for DAILY, the week-ending Sunday (YYYY-MM-DD) for WEEKLY, YYYY-MM for MONTHLY, YYYY ' +
          'for YEARLY. Leave out for the latest period Apple has probably finished.',
      ),
    report_type: z
      .enum(SALES_REPORT_TYPES)
      .default('SALES')
      .describe(
        "'SALES' (default: downloads, updates, in-app purchases), 'PRE_ORDER', 'SUBSCRIPTION', 'SUBSCRIPTION_EVENT', " +
          "'SUBSCRIBER', 'NEWSSTAND', 'INSTALLS' or 'FIRST_ANNUAL'. Subscription reports are DAILY only.",
      ),
    report_sub_type: z
      .enum(SALES_SUB_TYPES)
      .default('SUMMARY')
      .describe("'SUMMARY' (default), 'DETAILED' (SUBSCRIBER and NEWSSTAND), or 'SUMMARY_INSTALL_TYPE' / 'SUMMARY_TERRITORY' (INSTALLS)"),
    report_version: z
      .string()
      .trim()
      .regex(/^\d_\d$/, "Use Apple's version format, e.g. '1_0'")
      .optional()
      .describe("Report format version such as '1_0' or '1_3'. Leave out for Apple's default."),
    vendor_number: vendorNumberSchema(),
    app_id: z
      .string()
      .trim()
      .max(155)
      .regex(/^(\d{1,15}|[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)$/, "Use the app's Apple ID (digits) or its bundle ID")
      .optional()
      .describe(
        "Keep only this app's rows (Apple ID or bundle ID), plus its in-app purchases. Leave out for the whole account: " +
          "this filter never falls back to the connection's default app.",
      ),
    sku: z.string().trim().min(1).max(100).optional().describe("Keep only rows with this SKU (combines with app_id); also finds an app's in-app purchases in a period where the app itself had no rows"),
    include_in_app_purchases: z
      .boolean()
      .default(true)
      .describe("With app_id or sku: also keep the app's in-app purchase rows, which name the app only by its SKU in Parent Identifier (default true)"),
    max_rows: maxRowsSchema(),
    check_empty_period: z
      .boolean()
      .default(true)
      .describe('When Apple has no report for an older period, check shorter periods inside it to tell "no sales" from "not built yet" (extra calls only in that case)'),
    max_probe_days: z.number().int().min(1).max(366).default(31).describe('Most shorter periods to check for an empty period (default 31)'),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const now = new Date();
    const frequency = args.frequency;
    const reportDate = args.report_date ?? latestReportDate(frequency, now);
    const span = checkReportDate(frequency, reportDate);
    const vendor = resolveVendor(ctx, args.vendor_number);
    const appleIdentifier = args.app_id ? await resolveApp(ctx, args.app_id) : undefined;
    const client = ctx.getClient();
    const params = { vendor, reportType: args.report_type, reportSubType: args.report_sub_type, version: args.report_version };
    const title = `${frequency} ${reportDate}`;

    const outcome = await withVendorHint(vendor, () => downloadOrEmpty(() => client.downloadReport('/v1/salesReports', salesQuery(frequency, reportDate, params))));
    if ('empty' in outcome) {
      const empty = await withVendorHint(vendor, () =>
        emptySalesPeriod(frequency, reportDate, now, outcome.appleDetail, args.check_empty_period ? { client, params, maxProbeDays: args.max_probe_days } : undefined),
      );
      return emptyResult(args.response_format, `No sales report for ${title}`, empty);
    }

    let table = parseTsv(outcome.text);
    let filter: Rec | undefined;
    let filterNote: string | undefined;
    if (appleIdentifier || args.sku) {
      const result = filterSalesRows(table, { appleIdentifier, sku: args.sku, includeInAppPurchases: args.include_in_app_purchases });
      table = result.table;
      filterNote = salesFilterNote(result, args.sku);
      filter = {
        ...(appleIdentifier ? { apple_id: appleIdentifier } : {}),
        ...(args.sku ? { sku: args.sku } : {}),
        include_in_app_purchases: args.include_in_app_purchases,
        rows_kept: result.matchedRows,
        rows_left_out: result.droppedRows,
        ...(result.hasParentColumn ? { in_app_purchase_rows: result.inAppPurchaseRows, parent_skus: result.parentSkus } : {}),
      };
    }

    const summary = summarizeSales(table);
    const { coverage, ...totals } = summary;
    const notes = [...(filterNote ? [filterNote] : []), ...rowNotes(table, args.max_rows)];
    if (!table.rows.length && !filter) notes.push('Apple returned the report with no rows.');
    const report = {
      type: args.report_type,
      sub_type: args.report_sub_type,
      frequency,
      report_date: reportDate,
      ...(args.report_date ? {} : { report_date_note: 'latest period Apple has probably finished (pass report_date for another)' }),
      ...(args.report_version ? { version: args.report_version } : {}),
      vendor_number: vendor,
      period: { start: span.start, end: span.end },
    };

    return formatResult(
      args.response_format,
      () => {
        const lines = [
          `### Sales report: ${title}${args.report_date ? '' : ' (latest finished period)'}`,
          '',
          bullets([
            ['Report', `${args.report_type} / ${args.report_sub_type}`],
            ['Vendor number', vendor],
            ['Period', `${span.start} to ${span.end}`],
            ['Data covers', coverage ? `${coverage.start} to ${coverage.end}` : undefined],
            ['Rows', formatNumber(table.rows.length)],
            [
              'App filter',
              filter
                ? `${appleIdentifier ? `Apple ID ${appleIdentifier}` : ''}${appleIdentifier && args.sku ? ', ' : ''}${args.sku ? `SKU ${args.sku}` : ''}: ` +
                  `${formatNumber(Number(filter.rows_kept))} rows kept, ${formatNumber(Number(filter.rows_left_out))} other rows left out`
                : undefined,
            ],
            ['Units (all product types)', totals.units_total !== undefined ? formatNumber(totals.units_total) : undefined],
          ]),
        ];
        if (totals.units_by_product_type.length) {
          lines.push('', '#### Units by product type', '', markdownTable(['Product type', 'Meaning', 'Units'], totals.units_by_product_type.map(t => [t.product_type, t.meaning ?? '', formatNumber(t.units)])));
        }
        if (totals.proceeds_by_currency.length) {
          lines.push(
            '',
            '#### Proceeds per currency (units × developer proceeds)',
            '',
            markdownTable(['Currency', 'Proceeds'], totals.proceeds_by_currency.map(p => [p.currency, money(p.proceeds)])),
            '',
            '_Each currency is separate: never add them together without converting._',
          );
        }
        if (totals.top_titles.length) {
          lines.push('', '#### Top titles by units', '', markdownTable(['Title', 'SKU', 'Apple ID', 'Units'], totals.top_titles.map(t => [t.title, t.sku ?? '', t.apple_id ?? '', formatNumber(t.units)])));
        }
        if (totals.top_countries.length) {
          lines.push('', '#### Top countries by units', '', markdownTable(['Country', 'Units'], totals.top_countries.map(c => [c.country, formatNumber(c.units)])));
        }
        lines.push(...rowsMarkdown(table, args.max_rows, SALES_COLUMNS));
        for (const note of notes) lines.push('', note);
        return lines.join('\n');
      },
      () => ({
        report,
        ...(coverage ? { coverage } : {}),
        ...(filter ? { filter } : {}),
        summary: totals,
        ...rowsJson(table, args.max_rows),
        ...(notes.length ? { notes } : {}),
      }),
    );
  },
});

export const getFinanceReport = defineTool({
  name: 'asc_get_finance_report',
  title: 'Get a finance report',
  group: 'reports',
  description:
    'Download a financial report (what Apple pays you) for one fiscal month and region, with proceeds per currency, ' +
    'the dates it really covers and the first rows. Use it for revenue; asc_get_sales_report is better for units. ' +
    "report_date is Apple's FISCAL month (YYYY-MM): fiscal years start in late September and months are 4 or 5 weeks, " +
    'so 2026-07 is roughly late March to early May 2026. Check the covered dates in the answer before quoting numbers. ' +
    'Amounts are in each row\'s own currency: never add currencies together. Reports appear several weeks after the ' +
    'month closes. Needs a vendor number and an API key with the Finance role.',
  inputSchema: {
    report_date: z.string().trim().regex(/^\d{4}-\d{2}$/, "Use YYYY-MM, e.g. '2026-07'").describe("Apple fiscal month as YYYY-MM, e.g. '2026-07' (fiscal, not calendar: see the tool description)"),
    region_code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{2}$/, "Use a 2-character region code such as 'ZZ' or 'US'")
      .default('ZZ')
      .describe("Financial region: 'ZZ' (default) for all regions in one report, or one region such as 'US', 'EU', 'JP', 'AU', 'GB' or 'WW' (rest of world)"),
    vendor_number: vendorNumberSchema(),
    max_rows: maxRowsSchema(),
    check_all_regions: z
      .boolean()
      .default(true)
      .describe('When this region has no report, check the all-regions report (ZZ) once, to tell an empty region from an empty account'),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const month = Number(args.report_date.slice(5, 7));
    if (month < 1 || month > 12) throw new InputError(`"${args.report_date}" is not a month: use YYYY-MM with a month from 01 to 12.`);
    const vendor = resolveVendor(ctx, args.vendor_number);
    const client = ctx.getClient();
    const region = args.region_code;
    const title = `fiscal month ${args.report_date}, region ${region}`;

    const outcome = await withVendorHint(vendor, () => downloadOrEmpty(() => client.downloadReport('/v1/financeReports', financeQuery(args.report_date, region, vendor))));
    if ('empty' in outcome) {
      const empty = await emptyFinancePeriod(args.report_date, region, outcome.appleDetail, args.check_all_regions ? { client, vendor } : undefined);
      return emptyResult(args.response_format, `No finance report for ${title}`, empty);
    }

    const table = parseFinance(outcome.text);
    const summary = summarizeFinance(table);
    const { coverage, currencies, ...totals } = summary;
    const notes: string[] = [];
    if (!coverage) {
      notes.push("This report has no Start Date / End Date columns, so the fiscal period it covers couldn't be confirmed from the data. Check the dates before quoting figures: report_date is fiscal, not calendar.");
    }
    if (currencies.length > 1) {
      notes.push(`Proceeds are in ${currencies.length} currencies (${currencies.join(', ')}): each row's amount is in its own Partner Share Currency. Total per currency, or convert first; a sum across rows is not a revenue figure.`);
    }
    notes.push(...rowNotes(table, args.max_rows));
    if (!table.rows.length) notes.push('Apple returned the report with no rows.');

    return formatResult(
      args.response_format,
      () => {
        const lines = [
          `### Finance report: ${title}`,
          '',
          bullets([
            ['Vendor number', vendor],
            ['Covers (dates from the report itself)', coverage ? `${coverage.start} to ${coverage.end}` : 'unknown'],
            ['Rows', formatNumber(table.rows.length)],
            ['Currencies', currencies],
            ['Quantity (all rows)', totals.quantity_total !== undefined ? formatNumber(totals.quantity_total) : undefined],
          ]),
        ];
        if (totals.proceeds_by_currency.length) {
          lines.push('', '#### Proceeds per currency (Extended Partner Share)', '', markdownTable(['Currency', 'Proceeds'], totals.proceeds_by_currency.map(p => [p.currency, money(p.proceeds)])));
        }
        if (totals.top_countries.length) {
          lines.push('', '#### Top countries by quantity', '', markdownTable(['Country', 'Quantity'], totals.top_countries.map(c => [c.country, formatNumber(c.quantity)])));
        }
        lines.push(...rowsMarkdown(table, args.max_rows, FINANCE_COLUMNS));
        for (const note of notes) lines.push('', note);
        return lines.join('\n');
      },
      () => ({
        report: { type: 'FINANCIAL', fiscal_month: args.report_date, region_code: region, vendor_number: vendor },
        coverage: coverage ?? null,
        currencies,
        summary: totals,
        ...rowsJson(table, args.max_rows),
        ...(notes.length ? { notes } : {}),
      }),
    );
  },
});

export const reportTools = [getSalesReport, getFinanceReport];
