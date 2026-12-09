/**
 * Sales and finance report tests: the pure helpers (TSV parsing, periods,
 * empty-period reasoning, per-app filtering, totals) and the two tools against
 * a fake App Store Connect that serves gzip TSV reports.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import {
  checkReportDate,
  classifyByCalendar,
  classifyProbe,
  filterSalesRows,
  latestReportDate,
  parseFinance,
  parseTsv,
  periodSpan,
  salesFilterNote,
  stepDown,
  summarizeFinance,
  summarizeSales,
} from '../src/tools/report-helpers.js';
import { APP_ID, appleError, BUNDLE_ID, connect, CREDENTIALS, fakeApple, type RecordedRequest } from './helpers.js';

const VENDOR = '85012345';

// A sales report (SUMMARY) for the whole account: the example app, its two in-app purchases, and another app.
const SALES_HEADER = [
  'Provider', 'Provider Country', 'SKU', 'Developer', 'Title', 'Version', 'Product Type Identifier', 'Units', 'Developer Proceeds',
  'Begin Date', 'End Date', 'Customer Currency', 'Country Code', 'Currency of Proceeds', 'Apple Identifier', 'Customer Price',
  'Promo Code', 'Parent Identifier', 'Subscription', 'Period', 'Category', 'CMB', 'Device', 'Supported Platforms',
].join('\t');
const salesRow = (sku: string, title: string, type: string, units: number, proceeds: string, currency: string, country: string, appleId: string, parent = '') =>
  ['APPLE', 'US', sku, 'Dev', title, '1.0', type, String(units), proceeds, '11/01/2026', '11/30/2026', currency, country, currency, appleId, proceeds, '', parent, '', '', 'Utilities', '', 'iPhone', 'iOS'].join('\t');
const SALES_TSV =
  [
    SALES_HEADER,
    salesRow('EXAMPLE', 'Example App', '1', 120, '0', 'USD', 'US', APP_ID),
    salesRow('EXAMPLE', 'Example App', '7', 40, '0', 'USD', 'US', APP_ID),
    salesRow('EXAMPLE', 'Example App', '1F', 30, '0', 'MYR', 'MY', APP_ID),
    salesRow('PRO', 'Pro Upgrade', 'IA1', 5, '2.99', 'USD', 'US', '5550001', 'EXAMPLE'),
    salesRow('PRO', 'Pro Upgrade', 'IA1', 2, '9.90', 'MYR', 'MY', '5550001', 'EXAMPLE'),
    salesRow('OTHER', 'Other App', '1', 300, '0.70', 'USD', 'GB', '9876543210'),
    salesRow('OTHERIAP', 'Other Coins', 'IA1', 10, '0.99', 'USD', 'GB', '5550002', 'OTHER'),
  ].join('\n') + '\n';

const FINANCE_TSV = [
  'Start Date\tEnd Date\tUPC\tISRC/ISBN\tVendor Identifier\tQuantity\tPartner Share\tExtended Partner Share\tPartner Share Currency\tSales or Return\tApple Identifier\tArtist/Show/Developer/Author\tTitle\tLabel/Studio/Network/Developer/Publisher\tGrid\tProduct Type Identifier\tISAN/Other Identifier\tCountry Of Sale\tPre-order Flag\tPromo Code\tCustomer Price\tCustomer Currency',
  '03/29/2026\t05/02/2026\t\t\tPRO\t5\t2.09\t10.45\tUSD\tS\t5550001\tDev\tPro Upgrade\t\t\tIA1\t\tUS\t\t\t2.99\tUSD',
  '03/29/2026\t05/02/2026\t\t\tPRO\t3\t6.93\t20.79\tMYR\tS\t5550001\tDev\tPro Upgrade\t\t\tIA1\t\tMY\t\t\t9.90\tMYR',
  '03/29/2026\t05/02/2026\t\t\tPRO\t-1\t2.09\t-2.09\tUSD\tR\t5550001\tDev\tPro Upgrade\t\t\tIA1\t\tUS\t\t\t2.99\tUSD',
  'Total_Rows\t3',
  'Total_Amount\t29.15',
  'Total_Units\t7',
  '',
].join('\n');

const gz = (text: string) => new Response(gzipSync(text), { status: 200, headers: { 'content-type': 'application/a-gzip' } });
const noSales = () => appleError(404, 'NOT_FOUND', 'There were no sales for the date specified.');
const iso = (d: Date) => d.toISOString().slice(0, 10);
const daysAgo = (n: number) => iso(new Date(Date.now() - n * 86_400_000));
/** First day of the month `n` months before this one, as YYYY-MM. */
function monthsAgo(n: number): string {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - n);
  return d.toISOString().slice(0, 7);
}

const withVendor = { connection: { credentials: CREDENTIALS, defaultApp: APP_ID, vendorNumber: VENDOR, allowWrites: false } };
const reportCalls = (apple: ReturnType<typeof fakeApple>) => apple.apiCalls().filter((r: RecordedRequest) => /Reports$/.test(r.path));

// =============================================================================
// Helpers
// =============================================================================

test('TSV parsing ignores Apple\'s trailing newlines, \\r and blank lines', () => {
  const table = parseTsv('A\tB\r\n1\t2\r\n\n3\t4\n\n\n');
  assert.deepEqual(table, { columns: ['A', 'B'], rows: [['1', '2'], ['3', '4']] });
  assert.deepEqual(parseTsv(''), { columns: [], rows: [] });
  assert.deepEqual(parseTsv('A\tB\n'), { columns: ['A', 'B'], rows: [] });
});

test('report periods: weeks end on Sunday, months know leap years, bad dates are refused', () => {
  assert.deepEqual(periodSpan('WEEKLY', '2026-11-29')?.days, ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29']);
  assert.equal(periodSpan('MONTHLY', '2024-02')?.end, '2024-02-29');
  assert.equal(periodSpan('MONTHLY', '2026-02')?.days.length, 28);
  assert.equal(periodSpan('YEARLY', '2025')?.days.length, 365);
  assert.equal(periodSpan('DAILY', '2026-02-30'), undefined);
  assert.equal(periodSpan('MONTHLY', '2026-13'), undefined);
  assert.throws(() => checkReportDate('MONTHLY', '2026-11-05'), /MONTHLY reports, report_date is YYYY-MM/);
  assert.deepEqual(stepDown('YEARLY', '2025')?.dates.slice(0, 2), ['2025-01', '2025-02']);
  assert.equal(stepDown('MONTHLY', '2026-11')?.frequency, 'DAILY');
  assert.equal(stepDown('DAILY', '2026-11-01'), undefined);
});

test('the latest finished period leaves Apple time to build the report', () => {
  const thu = new Date('2026-12-10T08:00:00Z'); // a Thursday
  assert.equal(latestReportDate('DAILY', thu), '2026-12-08');
  assert.equal(latestReportDate('WEEKLY', thu), '2026-11-29', 'the week ending 6 December ended only 4 days ago');
  assert.equal(latestReportDate('MONTHLY', thu), '2026-11');
  assert.equal(latestReportDate('MONTHLY', new Date('2026-12-03T00:00:00Z')), '2026-10', 'November ended only 3 days ago');
  assert.equal(latestReportDate('MONTHLY', new Date('2026-12-05T00:00:00Z')), '2026-11');
  assert.equal(latestReportDate('MONTHLY', new Date('2027-01-02T00:00:00Z')), '2026-11');
  assert.equal(latestReportDate('YEARLY', thu), '2025');
  assert.equal(latestReportDate('YEARLY', new Date('2027-01-05T00:00:00Z')), '2026');
});

test('the calendar settles most empty periods without asking Apple', () => {
  const now = new Date('2026-12-10T08:00:00Z');
  assert.equal(classifyByCalendar('MONTHLY', '2027-01', now)?.reason, 'FUTURE_PERIOD');
  assert.equal(classifyByCalendar('WEEKLY', '2026-12-06', now)?.reason, 'WITHIN_GENERATION_LAG');
  assert.equal(classifyByCalendar('DAILY', '2026-12-09', now)?.reason, 'WITHIN_GENERATION_LAG');
  assert.equal(classifyByCalendar('DAILY', '2026-12-08', now), undefined, 'two days is enough for a daily report');
  assert.equal(classifyByCalendar('MONTHLY', '2025-06', now)?.reason, 'BEYOND_RETENTION');
  assert.equal(classifyByCalendar('MONTHLY', '2026-09', now), undefined, 'old enough to be a real question');
});

test('one shorter period with rows proves lag; a real zero needs every one checked', () => {
  assert.equal(classifyProbe([{ date: 'a', rows: 0 }, { date: 'b', rows: 3 }], 30, 'DAILY').reason, 'NOT_YET_GENERATED');
  assert.equal(classifyProbe([{ date: 'a', rows: 0 }, { date: 'b', rows: 0 }], 2, 'DAILY').reason, 'NO_ROWS');
  const partial = classifyProbe([{ date: 'a', rows: 0 }, { date: 'b', rows: 'unknown' }], 2, 'DAILY');
  assert.equal(partial.reason, 'NO_ROWS_OBSERVED');
  assert.equal(partial.evidence.periods_unknown, 1);
  assert.equal(classifyProbe([{ date: 'a', rows: 0 }], 30, 'DAILY').reason, 'NO_ROWS_OBSERVED', 'not every day was checked');
});

test('filtering one app keeps its in-app purchases (matched by the app\'s SKU in Parent Identifier)', () => {
  const table = parseTsv(SALES_TSV);
  const withIap = filterSalesRows(table, { appleIdentifier: APP_ID, includeInAppPurchases: true });
  assert.equal(withIap.matchedRows, 5);
  assert.equal(withIap.droppedRows, 2);
  assert.equal(withIap.inAppPurchaseRows, 2);
  assert.deepEqual(withIap.parentSkus, ['EXAMPLE']);
  assert.match(salesFilterNote(withIap, undefined)!, /2 of the 5 rows are in-app purchases/);

  const without = filterSalesRows(table, { appleIdentifier: APP_ID, includeInAppPurchases: false });
  assert.equal(without.matchedRows, 3);
  assert.match(salesFilterNote(without, undefined)!, /2 rows of this app's in-app purchases were left out/);

  const nothing = filterSalesRows(table, { appleIdentifier: '111', includeInAppPurchases: true });
  assert.equal(nothing.matchedRows, 0);
  assert.match(salesFilterNote(nothing, undefined)!, /No rows matched.*1234567890, 5550001, 9876543210/);

  assert.throws(() => filterSalesRows({ columns: ['Units'], rows: [['1']] }, { appleIdentifier: APP_ID, includeInAppPurchases: true }), /no "Apple Identifier" column/);
});

test('sales totals: units by product type, proceeds = units × per-unit proceeds per currency, top titles and countries', () => {
  const s = summarizeSales(parseTsv(SALES_TSV));
  assert.deepEqual(s.coverage, { start: '2026-11-01', end: '2026-11-30' });
  assert.equal(s.units_total, 507);
  assert.deepEqual(s.units_by_product_type[0], { product_type: '1', meaning: 'App download (iPhone, or iOS and tvOS)', units: 420 });
  assert.ok(s.units_by_product_type.some(t => t.product_type === '7' && t.units === 40 && /Update/.test(t.meaning ?? '')));
  // USD: 5 × 2.99 + 300 × 0.70 + 10 × 0.99 = 14.95 + 210 + 9.90; MYR: 2 × 9.90.
  assert.deepEqual(s.proceeds_by_currency, [{ currency: 'USD', proceeds: 234.85 }, { currency: 'MYR', proceeds: 19.8 }]);
  assert.deepEqual(s.top_titles[0], { title: 'Other App', sku: 'OTHER', apple_id: '9876543210', units: 300 });
  assert.deepEqual(s.top_countries.map(c => c.country), ['GB', 'US', 'MY']);
  assert.deepEqual(summarizeSales({ columns: ['Subscription Name'], rows: [['x']] }).units_by_product_type, []);
});

test('finance reports: footer lines are skipped, dates and currencies come from the rows', () => {
  const table = parseFinance(FINANCE_TSV);
  assert.equal(table.rows.length, 3);
  const s = summarizeFinance(table);
  assert.deepEqual(s.coverage, { start: '2026-03-29', end: '2026-05-02' });
  assert.deepEqual(s.currencies, ['MYR', 'USD']);
  assert.deepEqual(s.proceeds_by_currency, [{ currency: 'MYR', proceeds: 20.79 }, { currency: 'USD', proceeds: 8.36 }]);
  assert.equal(s.quantity_total, 7);
  // A second section repeating the header is read as one table.
  const twice = parseFinance(FINANCE_TSV + FINANCE_TSV);
  assert.equal(twice.rows.length, 6);
});

// =============================================================================
// asc_get_sales_report
// =============================================================================

test('asc_get_sales_report downloads the gzip TSV and returns a summary plus the first rows', async () => {
  const apple = fakeApple({ 'GET /v1/salesReports': () => gz(SALES_TSV) });
  const { call, close } = await connect({ ...withVendor, fetchImpl: apple.fetch });
  const md = await call('asc_get_sales_report', { report_date: '2026-11' });
  assert.equal(md.isError, false, md.text);
  const req = apple.apiCalls()[0];
  assert.equal(req.path, '/v1/salesReports');
  assert.equal(req.headers.accept, 'application/a-gzip');
  assert.equal(req.query.get('filter[frequency]'), 'MONTHLY');
  assert.equal(req.query.get('filter[reportType]'), 'SALES');
  assert.equal(req.query.get('filter[reportSubType]'), 'SUMMARY');
  assert.equal(req.query.get('filter[vendorNumber]'), VENDOR, "the connection's vendor number");
  assert.equal(req.query.get('filter[reportDate]'), '2026-11');
  assert.equal(req.query.has('filter[version]'), false);
  assert.match(md.text, /### Sales report: MONTHLY 2026-11/);
  assert.match(md.text, /\*\*Period:\*\* 2026-11-01 to 2026-11-30/);
  assert.match(md.text, /\| 1 \| App download \(iPhone, or iOS and tvOS\) \| 420 \|/);
  assert.match(md.text, /\| USD \| 234\.85 \|/);
  assert.match(md.text, /never add them together/);
  assert.match(md.text, /#### Top titles by units/);
  assert.match(md.text, /#### Rows/);

  const js = await call('asc_get_sales_report', { report_date: '2026-11', max_rows: 2, response_format: 'json', vendor_number: '99999999' });
  assert.equal(apple.apiCalls()[1].query.get('filter[vendorNumber]'), '99999999', 'vendor_number overrides the connection');
  assert.equal(js.json.row_count, 7);
  assert.equal(js.json.rows.length, 2);
  assert.equal(js.json.truncated, true);
  assert.equal(js.json.columns.length, 24);
  assert.equal(js.json.summary.units_total, 507);
  assert.deepEqual(js.json.coverage, { start: '2026-11-01', end: '2026-11-30' });
  assert.match(js.json.notes.join(' '), /first 2 of 7 rows/);
  await close();
});

test('asc_get_sales_report defaults to the latest finished period and can filter one app by bundle ID', async () => {
  const apple = fakeApple({ 'GET /v1/salesReports': () => gz(SALES_TSV) });
  const { call, close } = await connect({ ...withVendor, fetchImpl: apple.fetch });
  const res = await call('asc_get_sales_report', { app_id: BUNDLE_ID, response_format: 'json' });
  assert.equal(res.isError, false, res.text);
  assert.equal(apple.calls('GET', /^\/v1\/apps$/)[0].query.get('filter[bundleId]'), BUNDLE_ID, 'the bundle ID was looked up');
  assert.equal(reportCalls(apple)[0].query.get('filter[reportDate]'), latestReportDate('MONTHLY', new Date()));
  assert.match(res.json.report.report_date_note, /latest period/);
  assert.equal(res.json.filter.apple_id, APP_ID);
  assert.equal(res.json.filter.rows_kept, 5);
  assert.equal(res.json.filter.in_app_purchase_rows, 2);
  assert.equal(res.json.row_count, 5);
  assert.deepEqual(res.json.summary.proceeds_by_currency, [{ currency: 'MYR', proceeds: 19.8 }, { currency: 'USD', proceeds: 14.95 }]);

  const noDefault = await call('asc_get_sales_report', { report_date: '2026-11', response_format: 'json' });
  assert.equal(noDefault.json.filter, undefined, "the connection's default app never filters a report silently");
  await close();
});

test('asc_get_sales_report needs a vendor number and a date that fits the frequency', async () => {
  const apple = fakeApple();
  const none = await connect({ fetchImpl: apple.fetch });
  const res = await none.call('asc_get_sales_report', { report_date: '2026-11' });
  assert.equal(res.isError, true);
  assert.match(res.text, /vendor number.*Payments and\s+Financial Reports/);
  await none.close();

  const { call, close } = await connect({ ...withVendor, fetchImpl: apple.fetch });
  const bad = await call('asc_get_sales_report', { frequency: 'MONTHLY', report_date: '2026-11-05' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /report_date is YYYY-MM/);
  assert.equal((await call('asc_get_sales_report', { frequency: 'DAILY', report_date: '2026-02-30' })).isError, true);
  assert.equal(apple.apiCalls().length, 0, 'nothing was sent to Apple');
  await close();
});

test('an empty recent period is reporting lag, settled without extra requests', async () => {
  const apple = fakeApple({ 'GET /v1/salesReports': noSales });
  const { call, close } = await connect({ ...withVendor, fetchImpl: apple.fetch });
  const res = await call('asc_get_sales_report', { frequency: 'DAILY', report_date: daysAgo(1) });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /### No sales report for DAILY/);
  assert.match(res.text, /WITHIN_GENERATION_LAG \(proven\)/);
  assert.match(res.text, /NOT zero sales/);
  assert.equal(reportCalls(apple).length, 1);
  const js = await call('asc_get_sales_report', { frequency: 'DAILY', report_date: daysAgo(1), response_format: 'json' });
  assert.equal(js.json.empty, true);
  assert.equal(js.json.evidence.apple_says, 'There were no sales for the date specified.');
  await close();
});

test('an empty older month is checked day by day: one day with rows proves the month is just not built yet', async () => {
  const month = monthsAgo(3);
  const salesDay = `${month}-02`;
  const apple = fakeApple({
    'GET /v1/salesReports': req => (req.query.get('filter[frequency]') === 'DAILY' && req.query.get('filter[reportDate]') === salesDay ? gz(SALES_TSV) : noSales()),
  });
  const { call, close } = await connect({ ...withVendor, fetchImpl: apple.fetch });
  const res = await call('asc_get_sales_report', { report_date: month, response_format: 'json' });
  assert.equal(res.json.reason, 'NOT_YET_GENERATED');
  assert.equal(res.json.confidence, 'proven');
  assert.equal(res.json.evidence.first_period_with_rows, salesDay);
  const daily = reportCalls(apple).filter(r => r.query.get('filter[frequency]') === 'DAILY');
  assert.equal(daily[0].query.get('filter[reportDate]'), `${month}-01`, 'the oldest day is checked first');
  assert.equal(daily.length, 8, 'stops after the batch that found rows (1 + 7)');
  assert.ok(daily.every(r => r.query.get('filter[reportType]') === 'SALES' && r.query.get('filter[vendorNumber]') === VENDOR));
  await close();
});

test('an empty older month with every day empty is a proven zero; without checking it is undetermined', async () => {
  const month = monthsAgo(3);
  const apple = fakeApple({ 'GET /v1/salesReports': noSales });
  const { call, close } = await connect({ ...withVendor, fetchImpl: apple.fetch });
  const zero = await call('asc_get_sales_report', { report_date: month, response_format: 'json' });
  assert.equal(zero.json.reason, 'NO_ROWS');
  assert.equal(zero.json.evidence.periods_checked, zero.json.period.days);
  assert.equal(zero.json.evidence.requests, 1 + zero.json.period.days);

  const before = reportCalls(apple).length;
  const unchecked = await call('asc_get_sales_report', { report_date: month, check_empty_period: false, response_format: 'json' });
  assert.equal(unchecked.json.reason, 'UNDETERMINED');
  assert.equal(unchecked.json.evidence.shorter_periods_checked, false);
  assert.equal(reportCalls(apple).length, before + 1);

  const capped = await call('asc_get_sales_report', { report_date: month, max_probe_days: 3, response_format: 'json' });
  assert.equal(capped.json.reason, 'NO_ROWS_OBSERVED', 'not every day was checked, so it is not a proven zero');
  await close();
});

test('a server error on a report points at the vendor number', async () => {
  let attempts = 0;
  const apple = fakeApple({ 'GET /v1/salesReports': () => (attempts++, appleError(500, 'UNEXPECTED_ERROR', 'An unexpected error occurred on the server side.')) });
  const { call, close } = await connect({ ...withVendor, fetchImpl: apple.fetch });
  const res = await call('asc_get_sales_report', { report_date: '2026-11' });
  assert.equal(res.isError, true);
  assert.match(res.text, /usual cause is a vendor number this API key can't read \(85012345\)/);
  assert.equal(attempts, 3, 'a read is retried before giving up');
  await close();
});

// =============================================================================
// asc_get_finance_report
// =============================================================================

test('asc_get_finance_report shows the real dates covered and totals per currency', async () => {
  const apple = fakeApple({ 'GET /v1/financeReports': () => gz(FINANCE_TSV) });
  const { call, close } = await connect({ ...withVendor, fetchImpl: apple.fetch });
  const md = await call('asc_get_finance_report', { report_date: '2026-07' });
  assert.equal(md.isError, false, md.text);
  const req = apple.apiCalls()[0];
  assert.equal(req.query.get('filter[regionCode]'), 'ZZ', 'all regions by default');
  assert.equal(req.query.get('filter[reportType]'), 'FINANCIAL');
  assert.equal(req.query.get('filter[reportDate]'), '2026-07');
  assert.equal(req.query.get('filter[vendorNumber]'), VENDOR);
  assert.match(md.text, /\*\*Covers \(dates from the report itself\):\*\* 2026-03-29 to 2026-05-02/);
  assert.match(md.text, /\| MYR \| 20\.79 \|/);
  assert.match(md.text, /Proceeds are in 2 currencies \(MYR, USD\)/);

  const js = await call('asc_get_finance_report', { report_date: '2026-07', region_code: 'us', response_format: 'json' });
  assert.equal(apple.apiCalls()[1].query.get('filter[regionCode]'), 'US');
  assert.deepEqual(js.json.coverage, { start: '2026-03-29', end: '2026-05-02' });
  assert.deepEqual(js.json.currencies, ['MYR', 'USD']);
  assert.equal(js.json.row_count, 3);
  assert.equal(js.json.summary.quantity_total, 7);
  await close();
});

test('an empty finance region is told apart from an empty account', async () => {
  const apple = fakeApple({ 'GET /v1/financeReports': req => (req.query.get('filter[regionCode]') === 'ZZ' ? gz(FINANCE_TSV) : noSales()) });
  const { call, close } = await connect({ ...withVendor, fetchImpl: apple.fetch });
  const region = await call('asc_get_finance_report', { report_date: '2026-07', region_code: 'JP', response_format: 'json' });
  assert.equal(region.json.reason, 'REGION_EMPTY');
  assert.equal(region.json.evidence.rows_in_all_regions, 3);
  assert.equal(reportCalls(apple).length, 2);
  await close();

  const empty = fakeApple({ 'GET /v1/financeReports': noSales });
  const second = await connect({ ...withVendor, fetchImpl: empty.fetch });
  const all = await second.call('asc_get_finance_report', { report_date: '2026-07' });
  assert.match(all.text, /NO_ROWS_OBSERVED \(bounded\)/);
  assert.match(all.text, /FISCAL month/);
  assert.equal(reportCalls(empty).length, 1, 'ZZ is all regions already: nothing more to check');
  const bad = await second.call('asc_get_finance_report', { report_date: '2026-13' });
  assert.equal(bad.isError, true);
  assert.equal(reportCalls(empty).length, 1);
  await second.close();
});
