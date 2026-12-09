/**
 * Apps: the list of apps, one app with what it ships today, the same for the
 * whole portfolio, and the app-level settings.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/apps.ts, portfolio.ts and
 * versionshape.ts, MIT; see NOTICE).
 */

import { z } from 'zod';
import type { AscClient } from '../apple/client.js';
import { seg } from '../apple/client.js';
import { AscError } from '../apple/errors.js';
import { attributesOf, compact, flatten, includedIndex, relatedId, resourceOf, resourcesOf, type JsonApiResource, type Rec } from '../apple/jsonapi.js';
import { fmtDate, plural, table } from '../utils/format.js';
import {
  appIdSchema,
  compareVersions,
  defineTool,
  formatResult,
  jsonApiBody,
  limitSchema,
  listResult,
  pageTokenSchema,
  platformSchema,
  READ_ONLY,
  requireSomething,
  resolveApp,
  responseFormatSchema,
  UPDATE,
  writeResult,
} from './shared.js';

// =============================================================================
// Versions with their build (shared with the versions tools)
// =============================================================================

/** The one state that means customers can download the version right now. */
export const LIVE_STATE = 'READY_FOR_SALE';

/** Everything between "started" and "live", roughly in pipeline order. */
export const IN_FLIGHT_STATES = [
  'PREPARE_FOR_SUBMISSION',
  'DEVELOPER_REJECTED',
  'METADATA_REJECTED',
  'REJECTED',
  'INVALID_BINARY',
  'READY_FOR_REVIEW',
  'WAITING_FOR_EXPORT_COMPLIANCE',
  'WAITING_FOR_REVIEW',
  'IN_REVIEW',
  'PROCESSING_FOR_APP_STORE',
  'ACCEPTED',
  'PENDING_APPLE_RELEASE',
  'PENDING_DEVELOPER_RELEASE',
];

/** The parts of a build worth showing next to a version. */
export function buildSummary(build: JsonApiResource | undefined, id: string): Rec {
  const a = attributesOf(build);
  return compact({
    id,
    version: a.version, // the build number (CFBundleVersion)
    uploadedDate: a.uploadedDate,
    processingState: a.processingState,
    minOsVersion: a.minOsVersion,
    computedMinMacOsVersion: a.computedMinMacOsVersion,
    usesNonExemptEncryption: a.usesNonExemptEncryption,
    expired: a.expired,
  });
}

/**
 * A version flattened, with the build attached to it (from a response that
 * side-loaded builds with include=build). `build: null` means no build is
 * attached; `{ id }` alone means one is attached but wasn't side-loaded.
 */
export function versionWithBuild(version: JsonApiResource, builds: Map<string, JsonApiResource>): Rec {
  const buildId = relatedId(version, 'build');
  return { ...flatten(version), build: buildId ? buildSummary(builds.get(buildId), buildId) : null };
}

/** The versions of one app in the given states, each with its build. */
export async function versionsOfApp(client: AscClient, appId: string, states: string[], platform?: string): Promise<Rec[]> {
  const doc = await client.get(
    `/v1/apps/${seg(appId)}/appStoreVersions`,
    compact({ 'filter[appStoreState]': states, 'filter[platform]': platform, include: 'build', limit: 200 }),
  );
  const builds = includedIndex(doc, 'builds');
  return resourcesOf(doc).map(version => versionWithBuild(version, builds));
}

/** Newest first by version number ("1.10" before "1.9"). */
function newestFirst(versions: Rec[]): Rec[] {
  return [...versions].sort((a, b) => compareVersions(String(b.versionString ?? '0'), String(a.versionString ?? '0')));
}

/**
 * The one version per platform that customers get. Apple can leave older
 * versions in READY_FOR_SALE, so filtering on that state alone returns release
 * history; the newest per platform is the live one. (A universal app ships an
 * iOS and a macOS version at the same time.)
 */
export function currentPerPlatform(versions: Rec[]): Rec[] {
  const byPlatform = new Map<string, Rec>();
  for (const version of newestFirst(versions)) {
    const platform = String(version.platform ?? 'UNKNOWN');
    if (!byPlatform.has(platform)) byPlatform.set(platform, version);
  }
  return [...byPlatform.values()].sort((a, b) => String(a.platform ?? '').localeCompare(String(b.platform ?? '')));
}

const stateOf = (v: Rec) => String(v.appVersionState ?? v.appStoreState ?? '');
const buildOf = (v: Rec) => (v.build && typeof v.build === 'object' ? (v.build as Rec) : undefined);

// =============================================================================
// Tools
// =============================================================================

export const listApps = defineTool({
  name: 'asc_list_apps',
  title: 'List apps',
  group: 'apps',
  description:
    'List the apps this API key can see: name, bundle ID, Apple ID (the app_id other tools take), SKU and primary ' +
    'language. Filter by exact bundle ID, name or SKU. It does not say which version is live: use asc_get_app for one ' +
    'app or asc_list_live_versions for all of them.',
  inputSchema: {
    bundle_id: z.string().trim().max(155).optional().describe("Only the app with this exact bundle ID, e.g. 'com.example.app'"),
    name: z.string().trim().max(200).optional().describe('Only apps with this exact name'),
    sku: z.string().trim().max(200).optional().describe('Only the app with this SKU'),
    limit: limitSchema(50, 200, 'apps'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx.getClient().page(
      '/v1/apps',
      compact({ 'filter[bundleId]': args.bundle_id, 'filter[name]': args.name, 'filter[sku]': args.sku, sort: 'name' }),
      { limit: args.limit, cursor: args.page_token },
    );
    const isDefault = (row: Rec) => ctx.defaultApp !== undefined && (row.id === ctx.defaultApp || String(row.bundleId ?? '').toLowerCase() === ctx.defaultApp.toLowerCase());
    return listResult(args.response_format, {
      title: 'Apps',
      page,
      what: 'apps',
      columns: [
        ['Name', row => row.name],
        ['Bundle ID', row => row.bundleId],
        ['Apple ID (app_id)', row => row.id],
        ['SKU', row => row.sku],
        ['Primary language', row => row.primaryLocale],
        ['', row => (isDefault(row) ? 'default' : '')],
      ],
      rows: page.items.map(app => {
        const a = attributesOf(app);
        return compact({ id: app.id, name: a.name, bundleId: a.bundleId, sku: a.sku, primaryLocale: a.primaryLocale, contentRightsDeclaration: a.contentRightsDeclaration });
      }),
      empty: 'No apps found. asc_hello shows whether the API key works and what it can see.',
    });
  },
});

export const getApp = defineTool({
  name: 'asc_get_app',
  title: 'Get an app and what it ships',
  group: 'apps',
  description:
    'Get one app: its details, the version customers can download right now on each platform (with the build it ' +
    'ships: build number, minimum OS, upload date) and the version in progress (being prepared, in review or waiting ' +
    'for release). The best first call for "what is the state of my app". The live build is the one attached to the ' +
    'live version, often older than the newest build in asc_list_builds.',
  inputSchema: {
    app_id: appIdSchema(),
    include_versions: z.boolean().default(true).describe('Also show the live and in-progress versions with their builds (one more API call)'),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const appId = await resolveApp(ctx, args.app_id);
    const app = flatten(resourceOf(await client.get(`/v1/apps/${seg(appId)}`)));
    let live: Rec[] = [];
    let inProgress: Rec[] = [];
    let superseded = 0;
    if (args.include_versions) {
      const versions = await versionsOfApp(client, appId, [LIVE_STATE, ...IN_FLIGHT_STATES]);
      const shipped = versions.filter(v => v.appStoreState === LIVE_STATE);
      live = currentPerPlatform(shipped);
      superseded = shipped.length - live.length;
      inProgress = newestFirst(versions.filter(v => v.appStoreState !== LIVE_STATE));
    }
    return formatResult(
      args.response_format,
      () => {
        const lines = [`### ${String(app.name ?? appId)} \`${String(app.bundleId ?? '')}\``, ''];
        lines.push(`- **Apple ID (app_id):** ${appId}`);
        for (const [label, key] of [
          ['SKU', 'sku'],
          ['Primary language', 'primaryLocale'],
          ['Content rights declaration', 'contentRightsDeclaration'],
          ['Subscription status URL', 'subscriptionStatusUrl'],
        ] as const) {
          if (app[key]) lines.push(`- **${label}:** ${String(app[key])}`);
        }
        if (!args.include_versions) return lines.join('\n');
        lines.push('', '#### Live on the App Store', '');
        if (!live.length) lines.push('Nothing is live: the app was never released, or it was removed from sale.');
        else {
          lines.push(
            table(
              ['Platform', 'Version', 'Build', 'Minimum OS', 'Build uploaded', 'Version ID'],
              live.map(v => [v.platform, v.versionString, buildOf(v)?.version ?? 'no build attached', buildOf(v)?.minOsVersion, fmtDate(buildOf(v)?.uploadedDate), v.id]),
            ),
          );
        }
        if (superseded > 0) lines.push('', `_${plural(superseded, 'older version')} still marked READY_FOR_SALE were left out: only the newest per platform is live._`);
        lines.push('', '#### In progress', '');
        if (!inProgress.length) lines.push('No version is being prepared or reviewed. asc_create_version starts one.');
        else {
          lines.push(
            table(
              ['Platform', 'Version', 'State', 'Release', 'Build', 'Version ID'],
              inProgress.map(v => [v.platform, v.versionString, stateOf(v), v.releaseType, buildOf(v)?.version ?? 'none yet', v.id]),
            ),
          );
        }
        return lines.join('\n');
      },
      () => ({ ...app, ...(args.include_versions ? { live, in_progress: inProgress, ...(superseded ? { superseded_live_versions: superseded } : {}) } : {}) }),
    );
  },
});

/** How many per-app reads run at once (politeness; Apple allows a few thousand requests an hour). */
const CONCURRENCY = 8;

export const listLiveVersions = defineTool({
  name: 'asc_list_live_versions',
  title: 'List what every app ships today',
  group: 'apps',
  description:
    'For every app on the account (or the ones named), the version customers can download right now on each ' +
    'platform and the build it ships (build number, minimum OS, upload date). One call instead of asc_get_app per ' +
    'app; optionally also the version in progress. An app whose versions could not be read is listed with the error ' +
    'instead of being dropped. Costs one API call per app.',
  inputSchema: {
    app_ids: z
      .array(z.string().trim().regex(/^(\d{1,15}|[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)$/, 'An Apple ID or a bundle ID'))
      .min(1)
      .max(50)
      .optional()
      .describe('Only these apps (Apple IDs or bundle IDs). Leave out for every app the key can see.'),
    platform: platformSchema().optional().describe("Only this platform: 'IOS', 'MAC_OS', 'TV_OS' or 'VISION_OS'"),
    include_in_progress: z.boolean().default(false).describe('Also show the version being prepared, reviewed or waiting for release (no extra calls)'),
    limit: limitSchema(100, 200, 'apps'),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const client = ctx.getClient();
    let apps: JsonApiResource[];
    let more = false;
    if (args.app_ids?.length) {
      const ids = [];
      for (const value of args.app_ids) ids.push(await resolveApp(ctx, value));
      apps = resourcesOf(await client.get('/v1/apps', { 'filter[id]': ids, 'fields[apps]': 'name,bundleId', limit: 200 }));
    } else {
      const page = await client.page('/v1/apps', { 'fields[apps]': 'name,bundleId', sort: 'name' }, { limit: args.limit });
      apps = page.items;
      more = Boolean(page.nextCursor) || (page.total ?? 0) > apps.length;
    }

    const states = args.include_in_progress ? [LIVE_STATE, ...IN_FLIGHT_STATES] : [LIVE_STATE];
    const settled: PromiseSettledResult<Rec[]>[] = [];
    for (let i = 0; i < apps.length; i += CONCURRENCY) {
      settled.push(...(await Promise.allSettled(apps.slice(i, i + CONCURRENCY).map(app => versionsOfApp(client, app.id, states, args.platform)))));
    }

    interface PortfolioRow {
      app_id: string;
      name: unknown;
      bundle_id: unknown;
      live: Rec[];
      in_progress?: Rec[];
      error?: string;
    }
    const rows: PortfolioRow[] = apps.map((app, index) => {
      const a = attributesOf(app);
      const result = settled[index];
      if (result.status === 'rejected') {
        return { app_id: app.id, name: a.name, bundle_id: a.bundleId, live: [], error: result.reason instanceof Error ? result.reason.message : String(result.reason) };
      }
      const live = currentPerPlatform(result.value.filter(v => v.appStoreState === LIVE_STATE));
      const inProgress = args.include_in_progress ? newestFirst(result.value.filter(v => v.appStoreState !== LIVE_STATE)) : undefined;
      return { app_id: app.id, name: a.name, bundle_id: a.bundleId, live, in_progress: inProgress };
    });

    // One app failing is data about that app; all of them failing is a connection problem, not an empty portfolio.
    const failed = rows.filter(row => row.error !== undefined);
    if (apps.length > 0 && failed.length === apps.length) {
      throw new AscError('upstream', `Could not read the versions of any of the ${apps.length} apps. First error: ${failed[0].error}`);
    }

    const notes: string[] = [];
    if (more) notes.push(`Only the first ${apps.length} apps are shown. Pass app_ids (or a higher limit) for the others.`);
    if (failed.length) notes.push(`${plural(failed.length, 'app')} could not be read; see the error column.`);

    return formatResult(
      args.response_format,
      () => {
        const lines = ['### What each app ships today', ''];
        if (!rows.length) lines.push('No apps found.');
        else {
          const tableRows: unknown[][] = [];
          for (const row of rows) {
            if (row.error !== undefined) {
              tableRows.push([row.name, row.bundle_id, '', `error: ${row.error}`, '', '', '']);
              continue;
            }
            if (!row.live.length) tableRows.push([row.name, row.bundle_id, '', 'nothing live', '', '', '']);
            for (const v of row.live) tableRows.push([row.name, row.bundle_id, v.platform, v.versionString, buildOf(v)?.version ?? 'no build', buildOf(v)?.minOsVersion, fmtDate(buildOf(v)?.uploadedDate)]);
            for (const v of row.in_progress ?? []) tableRows.push([row.name, row.bundle_id, v.platform, `${String(v.versionString)} (${stateOf(v).toLowerCase().replace(/_/g, ' ')})`, buildOf(v)?.version ?? 'no build yet', buildOf(v)?.minOsVersion, fmtDate(buildOf(v)?.uploadedDate)]);
          }
          lines.push(table(['App', 'Bundle ID', 'Platform', 'Version', 'Build', 'Minimum OS', 'Build uploaded'], tableRows));
        }
        for (const note of notes) lines.push('', note);
        return lines.join('\n');
      },
      () => ({ count: rows.length, ...(notes.length ? { notes } : {}), apps: rows }),
    );
  },
});

export const updateApp = defineTool({
  name: 'asc_update_app',
  title: 'Update app settings',
  group: 'apps',
  description:
    'Change app-level settings that belong to no single version: the content rights declaration (required before the ' +
    'first submission: does the app show or access third-party content?), the primary language, and the App Store ' +
    'Server Notifications URLs for subscriptions. Only the fields you pass change. Answer the content rights question ' +
    'truthfully from what the app does.',
  inputSchema: {
    app_id: appIdSchema(),
    content_rights_declaration: z
      .enum(['DOES_NOT_USE_THIRD_PARTY_CONTENT', 'USES_THIRD_PARTY_CONTENT'])
      .optional()
      .describe('Whether the app contains, shows or accesses third-party content (you must hold the rights if it does)'),
    primary_locale: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/, "Use a locale code such as 'en-US'")
      .optional()
      .describe("The app's primary language, e.g. 'en-US' (rarely changed after the first release)"),
    subscription_status_url: z
      .string()
      .trim()
      .url()
      .max(2048)
      .refine(u => u.startsWith('https://'), 'Apple only accepts https URLs')
      .optional()
      .describe('Production URL where Apple sends App Store Server Notifications (stored by Apple; this server never calls it)'),
    subscription_status_url_version: z.enum(['V1', 'V2']).optional().describe('Notification version for the production URL'),
    subscription_status_url_for_sandbox: z
      .string()
      .trim()
      .url()
      .max(2048)
      .refine(u => u.startsWith('https://'), 'Apple only accepts https URLs')
      .optional()
      .describe('Sandbox URL for App Store Server Notifications (stored by Apple; this server never calls it)'),
    subscription_status_url_version_for_sandbox: z.enum(['V1', 'V2']).optional().describe('Notification version for the sandbox URL'),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const attributes = {
      contentRightsDeclaration: args.content_rights_declaration,
      primaryLocale: args.primary_locale,
      subscriptionStatusUrl: args.subscription_status_url,
      subscriptionStatusUrlVersion: args.subscription_status_url_version,
      subscriptionStatusUrlForSandbox: args.subscription_status_url_for_sandbox,
      subscriptionStatusUrlVersionForSandbox: args.subscription_status_url_version_for_sandbox,
    };
    requireSomething(attributes, 'content_rights_declaration, primary_locale or the subscription_status_url fields');
    const appId = await resolveApp(ctx, args.app_id);
    const doc = await ctx.getClient().request('PATCH', `/v1/apps/${seg(appId)}`, { body: jsonApiBody('apps', { id: appId, attributes }) });
    const app = flatten(resourceOf(doc));
    return writeResult(`✅ Updated the settings of ${String(app.name ?? appId)}.`, compact({ id: app.id, ...attributes }));
  },
});

export const appTools = [listApps, getApp, listLiveVersions, updateApp];
