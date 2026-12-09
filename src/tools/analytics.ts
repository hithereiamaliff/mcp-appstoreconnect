/**
 * App analytics reports (impressions, product page views, downloads, sessions,
 * crashes...).
 *
 * Apple's analytics work in four steps: a report REQUEST (made once per app)
 * makes Apple produce REPORTS (one per dataset); each report has dated
 * INSTANCES; each instance is stored as one or more SEGMENTS (gzip CSV files).
 *
 * The files themselves are served from pre-signed Amazon S3 addresses, not from
 * Apple's API host. This server only calls Apple's API hosts and never fetches
 * a URL taken from a response, so it lists the files (size, checksum and the
 * short-lived download link, for the person to open) but does not download them.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/analytics.ts and
 * src/reports/walk.ts, MIT; see NOTICE). Left out: download_analytics_report_segment
 * and get_analytics_report, which download the S3 files.
 */

import { z } from 'zod';
import type { AscClient } from '../apple/client.js';
import { seg } from '../apple/client.js';
import { attributesOf, compact, flatten, resourceOf, type JsonApiResource, type Rec } from '../apple/jsonapi.js';
import { bullets, formatBytes, formatNumber, plural, table } from '../utils/format.js';
import {
  appIdSchema,
  dateSchema,
  defineTool,
  formatResult,
  idSchema,
  jsonApiBody,
  limitSchema,
  listResult,
  pageJson,
  pageNotes,
  pageTokenSchema,
  READ_ONLY,
  rel,
  resolveApp,
  responseFormatSchema,
  textResult,
  WRITE,
  writeResult,
} from './shared.js';

/** Apple's analytics report categories (filter[category]). */
const REPORT_CATEGORIES = ['APP_USAGE', 'APP_STORE_ENGAGEMENT', 'COMMERCE', 'FRAMEWORK_USAGE', 'PERFORMANCE'] as const;
const GRANULARITIES = ['DAILY', 'WEEKLY', 'MONTHLY'] as const;
const ACCESS_TYPES = ['ONGOING', 'ONE_TIME_SNAPSHOT'] as const;

const categorySchema = () =>
  z
    .enum(REPORT_CATEGORIES)
    .describe(
      "Report category: 'APP_STORE_ENGAGEMENT' (impressions, product page views, conversion), 'COMMERCE' (downloads, " +
        "sales, proceeds), 'APP_USAGE' (installs, deletions, sessions, retention, crashes), 'PERFORMANCE' or 'FRAMEWORK_USAGE'",
    );

/** Shown wherever segment links appear. */
const SEGMENT_LINK_NOTE =
  'The links are pre-signed Amazon S3 addresses from Apple that expire within minutes. Open one in a browser to ' +
  'download that part of the report (a gzip-compressed CSV file). This server does not download them: it only calls ' +
  "Apple's API. If a link has expired, call asc_list_analytics_report_segments again for fresh ones.";

// =============================================================================
// Listing tools (the four steps)
// =============================================================================

export const listAnalyticsReportRequests = defineTool({
  name: 'asc_list_analytics_report_requests',
  title: 'List analytics report requests',
  group: 'analytics',
  description:
    "List an app's analytics report requests: the switch that makes Apple produce analytics (impressions, product " +
    'page views, downloads, sessions, crashes). Step 1 of 4: then asc_list_analytics_reports, ' +
    'asc_list_analytics_report_instances and asc_list_analytics_report_segments. A request is made once per app and ' +
    'keeps producing reports, so reuse it. asc_get_analytics_status answers "is there any data yet" in one call.',
  inputSchema: {
    app_id: appIdSchema(),
    access_type: z
      .enum(ACCESS_TYPES)
      .optional()
      .describe("Only requests of this kind: 'ONGOING' (from creation on) or 'ONE_TIME_SNAPSHOT' (the past year, once). Leave out for both."),
    limit: limitSchema(50, 200, 'requests'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const appId = await resolveApp(ctx, args.app_id);
    const page = await ctx
      .getClient()
      .page(`/v1/apps/${seg(appId)}/analyticsReportRequests`, compact({ 'filter[accessType]': args.access_type }), { limit: args.limit, cursor: args.page_token });
    return listResult(args.response_format, {
      title: `Analytics report requests of app ${appId}`,
      page,
      what: 'report requests',
      columns: [
        ['Request ID (report_request_id)', row => row.id],
        ['Access type', row => row.accessType],
        ['Stopped (unused for too long)', row => row.stoppedDueToInactivity],
      ],
      empty:
        'No analytics report requests: Apple is collecting no analytics for this app. asc_create_analytics_report_request ' +
        'starts it (usually both access types: ONE_TIME_SNAPSHOT is the only way to get past data).',
    });
  },
});

export const listAnalyticsReports = defineTool({
  name: 'asc_list_analytics_reports',
  title: 'List analytics reports',
  group: 'analytics',
  description:
    'List the reports an analytics report request produces (step 2 of 4). Each report is one dataset, such as "App ' +
    'Store Discovery and Engagement", "App Store Downloads" or "App Crashes", and holds no numbers itself: pass its ID ' +
    'to asc_list_analytics_report_instances. Filter by category or exact name; there are about a hundred reports, ' +
    'most of them FRAMEWORK_USAGE. An empty list right after creating a request is normal: allow a day or two.',
  inputSchema: {
    report_request_id: idSchema('The analytics report request ID, from asc_list_analytics_report_requests'),
    category: categorySchema().optional(),
    name: z.string().trim().min(1).max(200).optional().describe('Only the report with this exact name, e.g. "App Store Downloads"'),
    limit: limitSchema(50, 200, 'reports'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx
      .getClient()
      .page(`/v1/analyticsReportRequests/${seg(args.report_request_id)}/reports`, compact({ 'filter[category]': args.category, 'filter[name]': args.name }), {
        limit: args.limit,
        cursor: args.page_token,
      });
    return listResult(args.response_format, {
      title: `Analytics reports of request ${args.report_request_id}`,
      page,
      what: 'reports',
      columns: [
        ['Name', row => row.name],
        ['Category', row => row.category],
        ['Report ID (report_id)', row => row.id],
      ],
      empty: 'No reports yet. Apple builds them a day or two after the request is created.',
    });
  },
});

export const listAnalyticsReportInstances = defineTool({
  name: 'asc_list_analytics_report_instances',
  title: 'List analytics report instances',
  group: 'analytics',
  description:
    'List the dated instances of one analytics report (step 3 of 4), one per granularity and processing date. Filter ' +
    'by granularity first: a report usually has one instance per day. The processing date is when Apple generated ' +
    'the instance, not the dates inside it (a new snapshot carries about a year of history). Pass an instance ID to ' +
    'asc_list_analytics_report_segments for its files.',
  inputSchema: {
    report_id: idSchema('The analytics report ID, from asc_list_analytics_reports'),
    granularity: z.enum(GRANULARITIES).optional().describe("Only 'DAILY', 'WEEKLY' or 'MONTHLY' instances (not every report has all three)"),
    processing_date: dateSchema('Only the instance Apple generated on this date (YYYY-MM-DD)').optional(),
    limit: limitSchema(50, 200, 'instances'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx
      .getClient()
      .page(
        `/v1/analyticsReports/${seg(args.report_id)}/instances`,
        compact({ 'filter[granularity]': args.granularity, 'filter[processingDate]': args.processing_date }),
        { limit: args.limit, cursor: args.page_token },
      );
    return listResult(args.response_format, {
      title: `Instances of analytics report ${args.report_id}`,
      page,
      what: 'instances',
      columns: [
        ['Processing date', row => row.processingDate],
        ['Granularity', row => row.granularity],
        ['Instance ID (instance_id)', row => row.id],
      ],
      empty: 'No instances (for this filter). Not every report offers every granularity, and new requests take a day or two.',
    });
  },
});

export const listAnalyticsReportSegments = defineTool({
  name: 'asc_list_analytics_report_segments',
  title: 'List the files of an analytics report',
  group: 'analytics',
  description:
    'List the files (segments) holding the data of one analytics report instance (step 4 of 4): size, checksum and a ' +
    "download link. Apple stores the files on Amazon S3, outside Apple's API, so this server does not download or " +
    'read them; the person can open a link in a browser to get the gzip-compressed CSV. Links expire within minutes: ' +
    'call again for fresh ones. A report can be split over several files.',
  inputSchema: {
    instance_id: idSchema('The analytics report instance ID, from asc_list_analytics_report_instances'),
    limit: limitSchema(50, 200, 'files'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx.getClient().page(`/v1/analyticsReportInstances/${seg(args.instance_id)}/segments`, {}, { limit: args.limit, cursor: args.page_token });
    const segments = page.items.map(item => {
      const a = attributesOf(item);
      return compact({ id: item.id, sizeInBytes: a.sizeInBytes, checksum: a.checksum, url: a.url });
    });
    const paging = pageNotes(segments.length, page.total, page.nextCursor, 'files');
    return formatResult(
      args.response_format,
      () => {
        const lines = [`### Files of analytics report instance ${args.instance_id}`, ''];
        if (!segments.length) lines.push('No files yet: Apple has registered this instance but not written its data, or it holds nothing. Try an earlier instance.');
        segments.forEach((s, i) => {
          const size = formatBytes(s.sizeInBytes);
          lines.push(`${i + 1}. **${String(s.id)}**${size ? `, ${size} compressed` : ''}${s.checksum ? `, checksum \`${String(s.checksum)}\`` : ''}${s.url ? `: [download link](${String(s.url)})` : ': no download link'}`);
        });
        if (segments.length) lines.push('', `_${SEGMENT_LINK_NOTE}_`);
        for (const note of paging) lines.push('', note);
        return lines.join('\n');
      },
      () => ({ ...pageJson(page, segments.length), note: SEGMENT_LINK_NOTE, segments }),
    );
  },
});

// =============================================================================
// Status walk
// =============================================================================

/** FRAMEWORK_USAGE reports (AirPlay sessions and the like) are most of the catalogue and rarely the question. */
const isFrameworkUsage = (report: JsonApiResource) => attributesOf(report).category === 'FRAMEWORK_USAGE';

/**
 * Walk requests → reports → instances for one app. Instances are checked in
 * batches of `maxReportsProbed` reports, and the walk only stops early once an
 * instance has been found: while the count is still zero it keeps going, so a
 * zero is never just "the first batch had nothing".
 */
async function walkAnalytics(client: AscClient, appId: string, opts: { category?: string; includeFrameworkUsage: boolean; maxReportsProbed: number }) {
  const requests = (await client.all(`/v1/apps/${seg(appId)}/analyticsReportRequests`)).items;
  const accessTypes = requests.map(r => String(attributesOf(r).accessType ?? ''));
  if (!requests.length) return { requests, accessTypes, reports: [] as JsonApiResource[], probed: [] as JsonApiResource[], instances: [] as JsonApiResource[][], excluded: 0, partial: false };

  const reportLists = await Promise.all(requests.map(r => client.all(`/v1/analyticsReportRequests/${seg(r.id)}/reports`, compact({ 'filter[category]': opts.category }))));
  let partial = reportLists.some(list => list.truncated);
  const allReports = reportLists.flatMap(list => list.items);
  const filtering = opts.category === undefined && !opts.includeFrameworkUsage;
  const excluded = filtering ? allReports.filter(isFrameworkUsage).length : 0;
  const reports = filtering ? allReports.filter(r => !isFrameworkUsage(r)) : allReports;

  const probed: JsonApiResource[] = [];
  const instances: JsonApiResource[][] = [];
  while (probed.length < reports.length) {
    const batch = reports.slice(probed.length, probed.length + opts.maxReportsProbed);
    const lists = await Promise.all(batch.map(report => client.all(`/v1/analyticsReports/${seg(report.id)}/instances`)));
    partial ||= lists.some(list => list.truncated);
    probed.push(...batch);
    instances.push(...lists.map(list => list.items));
    if (instances.some(list => list.length > 0)) break;
  }
  return { requests, accessTypes, reports, probed, instances, excluded, partial };
}

export const getAnalyticsStatus = defineTool({
  name: 'asc_get_analytics_status',
  title: 'Get the analytics status of an app',
  group: 'analytics',
  description:
    'Answer "is there any analytics data for this app yet" in one call: walks requests, reports and instances and ' +
    'returns the counts, the earliest and latest instance processing dates, and a count per category. Use it first, ' +
    'especially after creating a request (instances appear a day or two later). The dates are when Apple generated ' +
    'the instances, not how far back the data goes. FRAMEWORK_USAGE reports are left out unless asked for.',
  inputSchema: {
    app_id: appIdSchema(),
    category: categorySchema().optional(),
    include_framework_usage: z.boolean().default(false).describe('Also count FRAMEWORK_USAGE reports (left out by default as noise)'),
    max_reports_probed: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(20)
      .describe('How many reports to check for instances at a time (default 20). Checking continues while nothing has been found, so a zero is never a guess.'),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const appId = await resolveApp(ctx, args.app_id);
    const walk = await walkAnalytics(ctx.getClient(), appId, { category: args.category, includeFrameworkUsage: args.include_framework_usage, maxReportsProbed: args.max_reports_probed });

    if (!walk.requests.length) {
      const note =
        'This app has no analytics report requests, so Apple is collecting nothing for it and no analytics can be read. ' +
        'Create them with asc_create_analytics_report_request: usually both access types, because ONGOING collects ' +
        'only from now on and only ONE_TIME_SNAPSHOT reaches the past.';
      return formatResult(
        args.response_format,
        () => [`### Analytics status of app ${appId}`, '', `⚠️ ${note}`].join('\n'),
        () => ({ app_id: appId, requests: 0, reports: 0, instances: 0, earliest_instance_date: null, latest_instance_date: null, note }),
      );
    }

    const byCategory = new Map<string, { reports: number; instances: number }>();
    for (const report of walk.reports) {
      const key = String(attributesOf(report).category ?? 'UNKNOWN');
      const entry = byCategory.get(key) ?? { reports: 0, instances: 0 };
      entry.reports += 1;
      byCategory.set(key, entry);
    }
    walk.probed.forEach((report, i) => {
      const entry = byCategory.get(String(attributesOf(report).category ?? 'UNKNOWN'));
      if (entry) entry.instances += walk.instances[i]?.length ?? 0;
    });
    const dates = walk.instances
      .flat()
      .map(instance => attributesOf(instance).processingDate)
      .filter((d): d is string => typeof d === 'string' && d !== '')
      .sort();
    const instanceCount = walk.instances.reduce((sum, list) => sum + list.length, 0);
    const unprobed = walk.reports.length - walk.probed.length;

    const notes: string[] = [];
    if (dates.length) {
      notes.push(
        'The dates are PROCESSING dates (when Apple generated each instance), not how far back the data goes: a new ' +
          'ONE_TIME_SNAPSHOT holds about a year of history and still shows today\'s date. Open a file ' +
          '(asc_list_analytics_report_segments) and read its Date column for the real range.',
      );
    }
    if (unprobed > 0 && instanceCount > 0) {
      notes.push(`${unprobed} of ${walk.reports.length} reports were not checked for instances, so the instance count is a minimum. Data definitely exists. Raise max_reports_probed or pass a category for a fuller count.`);
    }
    if (instanceCount === 0) {
      notes.push(
        `None of the ${walk.reports.length} reports has an instance yet, so there is no data to read. Every report was ` +
          'checked, so this is a real zero. Apple creates instances a day or two after a request is made: this is normal ' +
          'right after setting analytics up.',
      );
    }
    if (!walk.accessTypes.includes('ONE_TIME_SNAPSHOT')) {
      notes.push(
        'There is no ONE_TIME_SNAPSHOT request, only ONGOING, which collects nothing from before it was made. The ' +
          'snapshot window rolls forward, so older history is being lost: create a snapshot request if past data matters.',
      );
    }
    if (walk.partial) notes.push('Some lists had more pages than this server reads in one call, so some counts are minimums.');

    const categories = [...byCategory.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    return formatResult(
      args.response_format,
      () => {
        const lines = [
          `### Analytics status of app ${appId}`,
          '',
          bullets([
            ['Report requests', `${walk.requests.length} (${walk.accessTypes.join(', ')})`],
            ['Reports', `${formatNumber(walk.reports.length)}${walk.excluded ? ` (${plural(walk.excluded, 'FRAMEWORK_USAGE report')} left out)` : ''}`],
            ['Instances found', `${formatNumber(instanceCount)} (in ${plural(walk.probed.length, 'report')} checked)`],
            ['Earliest instance (processing date)', dates[0]],
            ['Latest instance (processing date)', dates[dates.length - 1]],
          ]),
        ];
        if (categories.length) lines.push('', table(['Category', 'Reports', 'Instances found'], categories.map(([name, c]) => [name, c.reports, c.instances])));
        for (const note of notes) lines.push('', note);
        return lines.join('\n');
      },
      () => ({
        app_id: appId,
        requests: walk.requests.length,
        access_types: walk.accessTypes,
        reports: walk.reports.length,
        instances: instanceCount,
        earliest_instance_date: dates[0] ?? null,
        latest_instance_date: dates[dates.length - 1] ?? null,
        by_category: Object.fromEntries(categories),
        reports_probed: walk.probed.length,
        ...(walk.excluded ? { framework_usage_reports_left_out: walk.excluded } : {}),
        ...(notes.length ? { notes } : {}),
      }),
    );
  },
});

// =============================================================================
// Write
// =============================================================================

export const createAnalyticsReportRequest = defineTool({
  name: 'asc_create_analytics_report_request',
  title: 'Create an analytics report request',
  group: 'analytics',
  description:
    'Ask Apple to produce analytics reports for an app: the one-time setup before any analytics can be read. Apple ' +
    'builds the reports over the next day or two. Usually create BOTH kinds: ONE_TIME_SNAPSHOT is the only way to get ' +
    'history (about the last 52 weeks, as of now: history never captured is lost for good), and ONGOING collects from ' +
    'now on. If the app already has an active ONGOING request, nothing is created (Apple refuses a second one); ' +
    'asc_list_analytics_report_requests shows the existing ones.',
  inputSchema: {
    app_id: appIdSchema(),
    access_type: z
      .enum(ACCESS_TYPES)
      .describe("'ONE_TIME_SNAPSHOT' (the past ~52 weeks, as of now) or 'ONGOING' (from now on, kept up to date). Usually create both."),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const appId = await resolveApp(ctx, args.app_id);
    const client = ctx.getClient();
    if (args.access_type === 'ONGOING') {
      // Apple refuses a second ONGOING request, and an active one can be reused forever.
      const existing = (await client.all(`/v1/apps/${seg(appId)}/analyticsReportRequests`, { 'filter[accessType]': 'ONGOING' })).items.find(r => {
        const a = attributesOf(r);
        return a.accessType === 'ONGOING' && a.stoppedDueToInactivity !== true;
      });
      if (existing) {
        return textResult(
          `ℹ️ App ${appId} already has an active ONGOING analytics report request (ID ${existing.id}), so nothing was created. ` +
            `Reuse it: asc_list_analytics_reports with report_request_id "${existing.id}", or asc_get_analytics_status.`,
        );
      }
    }
    const doc = await client.request('POST', '/v1/analyticsReportRequests', {
      body: jsonApiBody('analyticsReportRequests', { attributes: { accessType: args.access_type }, relationships: { app: rel('apps', appId) } }),
    });
    const created: Rec = flatten(resourceOf(doc));
    return writeResult(
      `✅ Created an analytics report request (${args.access_type}) for app ${appId}. Apple builds the reports over the next day or two; check with asc_get_analytics_status.`,
      created,
    );
  },
});

export const analyticsTools = [
  listAnalyticsReportRequests,
  listAnalyticsReports,
  listAnalyticsReportInstances,
  listAnalyticsReportSegments,
  getAnalyticsStatus,
  createAnalyticsReportRequest,
];
