/**
 * Builds: the binaries uploaded from Xcode or Transporter, the diagnostics Apple
 * gathers for each build (hangs, disk writes, slow launches) and the
 * Apple-hosted asset packs (Background Assets) that ship next to an app.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/builds.ts, diagnostics.ts
 * and assetpacks.ts, MIT; see NOTICE). Changes: diagnostic logs are returned
 * inline (summarised, call stacks optional and size-capped) instead of being
 * written to a file; every ID in a path is encoded; nothing is retried here.
 */

import { z } from 'zod';
import type { AscClient } from '../apple/client.js';
import { seg } from '../apple/client.js';
import { InputError } from '../apple/errors.js';
import {
  attributesOf,
  compact,
  flatten,
  includedIndex,
  isRecord,
  nextCursor,
  relatedId,
  resourcesOf,
  type JsonApiDocument,
  type JsonApiResource,
  type Rec,
} from '../apple/jsonapi.js';
import { bullets, display, fmtDate, formatBytes, formatNumber, plural, table, untrusted } from '../utils/format.js';
import {
  appIdSchema,
  defineTool,
  formatResult,
  idSchema,
  limitSchema,
  listResult,
  pageTokenSchema,
  platformSchema,
  READ_ONLY,
  resolveApp,
  responseFormatSchema,
  UNTRUSTED_NOTE,
  type ToolContext,
} from './shared.js';

// =============================================================================
// Several apps at once (shared with the TestFlight tools)
// =============================================================================

/** "One or more apps" for the collection endpoints Apple can serve in a single request (builds, beta groups). */
export const appIdsSchema = () =>
  z
    .array(z.string().trim().regex(/^(\d{1,15}|[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)$/, 'An Apple ID (digits) or a bundle ID'))
    .min(1)
    .max(20)
    .optional()
    .describe(
      'Several apps at once (Apple IDs or bundle IDs), instead of app_id. Apple applies limit across all of them ' +
        'together, so one busy app can fill the page.',
    );

/** The apps of a call: app_ids, or else app_id (which falls back to the connection's default app). */
export async function resolveAppIds(ctx: ToolContext, appId: string | undefined, appIds: string[] | undefined): Promise<string[]> {
  if (appIds?.length) {
    if (appId) throw new InputError('Pass app_id or app_ids, not both.');
    const ids: string[] = [];
    for (const value of appIds) ids.push(await resolveApp(ctx, value));
    return [...new Set(ids)];
  }
  return [await resolveApp(ctx, appId)];
}

/** The warning a partial page across several apps needs (Apple's limit is one cap over all of them). */
export function multiAppNote(appIds: string[], hasMore: boolean): string | undefined {
  if (appIds.length < 2 || !hasMore) return undefined;
  return (
    `Apple applies limit across all ${appIds.length} apps at once, so the rows that did not fit may all belong to one ` +
    'app. An app missing from this page has not been shown to have nothing: raise limit, or ask per app.'
  );
}

/**
 * The export compliance answer of a build, for the "Uses non-exempt encryption"
 * column: "yes" / "no" is the answer itself; "not answered" (Apple's null) means
 * nobody answered yet, which blocks TestFlight and App Review for that build.
 */
function encryptionAnswer(value: unknown): string {
  if (value === true) return 'yes';
  if (value === false) return 'no';
  return 'not answered';
}

// =============================================================================
// asc_list_builds
// =============================================================================

export const listBuilds = defineTool({
  name: 'asc_list_builds',
  title: 'List builds',
  group: 'builds',
  description:
    'List the builds uploaded for an app, newest first: build number, version, platform, processing state, upload and ' +
    'expiry dates, minimum OS and the export compliance answer (uses non-exempt encryption: yes, no or not answered). Filter by version, build ' +
    'number or state, e.g. the newest VALID build to send to TestFlight. VALID only means Apple finished processing ' +
    'it, not that it is on the App Store: the build customers have is the one attached to the live version ' +
    '(asc_get_app shows it), often older than the newest build here.',
  inputSchema: {
    app_id: appIdSchema(),
    app_ids: appIdsSchema(),
    version: z
      .string()
      .trim()
      .regex(/^\d+(\.\d+){0,3}$/, 'A version such as 1.2.0')
      .optional()
      .describe("Only builds of this version (the one people see, e.g. '1.2.0')"),
    build_number: z.string().trim().min(1).max(64).optional().describe("Only builds with this build number (CFBundleVersion, e.g. '120')"),
    platform: platformSchema().optional().describe("Only builds for this platform: 'IOS', 'MAC_OS', 'TV_OS' or 'VISION_OS'"),
    processing_state: z
      .enum(['PROCESSING', 'FAILED', 'INVALID', 'VALID'])
      .optional()
      .describe('Only builds in this state. VALID builds are processed and ready to use'),
    expired: z.boolean().optional().describe('true for expired builds only, false to hide them (TestFlight builds expire after 90 days)'),
    limit: limitSchema(25, 200, 'builds'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const appIds = await resolveAppIds(ctx, args.app_id, args.app_ids);
    const page = await ctx.getClient().page(
      '/v1/builds',
      compact({
        'filter[app]': appIds,
        'filter[preReleaseVersion.version]': args.version,
        'filter[version]': args.build_number,
        'filter[preReleaseVersion.platform]': args.platform,
        'filter[processingState]': args.processing_state,
        'filter[expired]': args.expired,
        // app: which app each build belongs to; preReleaseVersion: its version string and platform.
        include: 'app,preReleaseVersion',
        sort: '-uploadedDate',
      }),
      { limit: args.limit, cursor: args.page_token },
    );
    const versions = includedIndex(page.doc, 'preReleaseVersions');
    const rows = page.items.map(build => {
      const { iconAssetToken: _icon, ...rest } = flatten(build);
      const preRelease = attributesOf(versions.get(relatedId(build, 'preReleaseVersion') ?? ''));
      return compact({ ...rest, marketing_version: preRelease.version, platform: preRelease.platform, app_id: relatedId(build, 'app') });
    });
    const multi = appIds.length > 1;
    const note = multiAppNote(appIds, Boolean(page.nextCursor));
    return listResult(args.response_format, {
      title: multi ? `Builds of ${appIds.length} apps` : `Builds of app ${appIds[0]}`,
      page,
      what: 'builds',
      rows,
      columns: [
        ['Build', row => row.version],
        ['Version', row => row.marketing_version],
        ['Platform', row => row.platform],
        ['State', row => row.processingState],
        ['Uploaded', row => fmtDate(row.uploadedDate)],
        ['Expires', row => (row.expired ? 'expired' : fmtDate(row.expirationDate))],
        ['Minimum OS', row => row.minOsVersion],
        ['Uses non-exempt encryption', row => encryptionAnswer(row.usesNonExemptEncryption)],
        ...(multi ? ([['App', (row: Rec) => row.app_id]] as Array<[string, (row: Rec) => unknown]>) : []),
        ['Build ID', row => row.id],
      ],
      notes: [
        ...(note ? [note] : []),
        'In JSON, `version` is the build number and `marketing_version` the version people see.',
      ],
      empty: 'No builds match. Builds appear here a few minutes after an upload from Xcode or Transporter finishes.',
    });
  },
});

// =============================================================================
// Diagnostics (hangs, disk writes, slow launches)
// =============================================================================

/** Every type Apple's filter accepts. There is no crash type. */
const DIAGNOSTIC_TYPES = ['HANGS', 'DISK_WRITES', 'LAUNCHES'] as const;

/**
 * Said in both descriptions and on every empty answer: asked "is it crashing?",
 * an empty signature list must not be read as "no crashes".
 */
const NO_CRASHES =
  'This API has no crashes, only hangs, disk writes and slow launches. TestFlight crash reports are in ' +
  'asc_list_beta_crash_reports; crash counts of App Store versions are in the "App Crashes" analytics report; App ' +
  'Store crash logs are only in Xcode Organizer.';

interface ResolvedBuild {
  build_id: string;
  version?: unknown;
  platform?: unknown;
  build_number?: unknown;
}

/**
 * The builds attached to an App Store version (one per platform): the binaries
 * customers run. Diagnostics are per build, and the newest build with that
 * version number is usually a TestFlight build no customer has.
 */
async function buildsForVersion(client: AscClient, appId: string, version: string, platform: string | undefined): Promise<ResolvedBuild[]> {
  const doc = await client.get(
    `/v1/apps/${seg(appId)}/appStoreVersions`,
    compact({ 'filter[versionString]': version, 'filter[platform]': platform, include: 'build' }),
  );
  const found = resourcesOf(doc);
  if (!found.length) {
    throw new InputError(
      `App ${appId} has no App Store version "${version}"${platform ? ` on ${platform}` : ''}. asc_get_app lists its ` +
        'versions; or pass a build_id from asc_list_builds instead.',
    );
  }
  const builds = includedIndex(doc, 'builds');
  const resolved = found.flatMap((appVersion): ResolvedBuild[] => {
    const buildId = relatedId(appVersion, 'build');
    if (!buildId) return [];
    const a = attributesOf(appVersion);
    return [{ build_id: buildId, version: a.versionString, platform: a.platform, build_number: attributesOf(builds.get(buildId)).version }];
  });
  if (!resolved.length) {
    throw new InputError(
      `Version "${version}" has no build attached, so there is no binary to read diagnostics for. Pass a build_id from ` +
        'asc_list_builds (a TestFlight build works too).',
    );
  }
  return resolved;
}

/** "TREND UP (vs 1.1, 1.0)" from Apple's insight object. */
function insightText(insight: unknown): string {
  if (!isRecord(insight)) return '';
  const head = [insight.insightType, insight.direction].filter(v => typeof v === 'string' && v).join(' ');
  const refs = Array.isArray(insight.referenceVersions)
    ? insight.referenceVersions.filter(isRecord).map(ref => String(ref.version ?? '')).filter(Boolean)
    : [];
  return [head, refs.length ? `(vs ${refs.join(', ')})` : ''].filter(Boolean).join(' ');
}

export const listDiagnosticSignatures = defineTool({
  name: 'asc_list_diagnostic_signatures',
  title: 'List build diagnostics (hangs, disk writes)',
  group: 'builds',
  description:
    'List the diagnostic signatures Apple grouped for a build: hangs, heavy disk writes and slow launches reported by ' +
    'devices whose owners share analytics. Each has the top code frame, a weight (its share of that build\'s reports ' +
    'of that type) and a trend against earlier versions. Pass build_id, or version (with app_id) to read the build ' +
    'attached to that App Store version, which is what customers run. Then asc_get_diagnostic_logs shows the ' +
    `backtraces. ${NO_CRASHES} An empty list means nothing was grouped yet, not that the build is healthy.`,
  inputSchema: {
    build_id: idSchema('The build ID from asc_list_builds. Or pass version instead.').optional(),
    app_id: appIdSchema(),
    version: z
      .string()
      .trim()
      .regex(/^\d+(\.\d+){0,3}$/, 'A version such as 1.3.0')
      .optional()
      .describe("An App Store version, e.g. '1.3.0': reads the build attached to it (used instead of build_id)"),
    platform: platformSchema().optional().describe('With version: only that platform\'s build. Leave out for every platform'),
    diagnostic_type: z.enum(DIAGNOSTIC_TYPES).optional().describe("Only this type: 'HANGS', 'DISK_WRITES' or 'LAUNCHES' (there is no crash type)"),
    limit: limitSchema(25, 200, 'signatures per build'),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    if (args.build_id && args.version) throw new InputError('Pass either build_id or version, not both.');
    if (!args.build_id && !args.version) {
      throw new InputError('Pass a build_id (from asc_list_builds), or a version such as "1.3.0" to read the build attached to it.');
    }
    const client = ctx.getClient();
    const builds: ResolvedBuild[] = args.build_id
      ? [{ build_id: args.build_id }]
      : await buildsForVersion(client, await resolveApp(ctx, args.app_id), args.version!, args.platform);

    const rows: Rec[] = [];
    const notes: string[] = [];
    for (const build of builds) {
      const page = await client.page(
        `/v1/builds/${seg(build.build_id)}/diagnosticSignatures`,
        compact({ 'filter[diagnosticType]': args.diagnostic_type }),
        { limit: args.limit },
      );
      for (const signature of page.items) {
        const a = attributesOf(signature);
        rows.push(compact({ id: signature.id, build_id: build.build_id, diagnosticType: a.diagnosticType, signature: a.signature, weight: a.weight, insight: a.insight }));
      }
      if (page.nextCursor) notes.push(`Build ${build.build_id} has more signatures than shown: raise limit.`);
    }
    if (!rows.length) {
      notes.push(
        `No ${args.diagnostic_type ?? 'hang, disk-write or launch'} signature for ${builds.length === 1 ? 'this build' : 'these builds'}. ` +
          `That means Apple has not grouped any yet (it needs enough devices sharing analytics, and takes days), not that the build is healthy. ${NO_CRASHES}`,
      );
    }

    return formatResult(
      args.response_format,
      () => {
        const lines = ['### Diagnostic signatures', ''];
        const resolved = builds.filter(b => b.version);
        if (resolved.length) {
          lines.push(`Builds read: ${resolved.map(b => `${String(b.platform)} ${String(b.version)} (build ${String(b.build_number ?? '?')}, ID ${b.build_id})`).join('; ')}`, '');
        }
        if (rows.length) {
          lines.push(
            table(
              ['Type', 'Signature', 'Weight', 'Trend', 'Build ID', 'Signature ID'],
              rows.map(row => [row.diagnosticType, row.signature, typeof row.weight === 'number' ? `${(row.weight * 100).toFixed(1)}%` : '', insightText(row.insight), row.build_id, row.id]),
            ),
            '',
            UNTRUSTED_NOTE,
          );
        }
        for (const note of notes) lines.push('', note);
        return lines.join('\n');
      },
      () => ({ count: rows.length, builds, ...(notes.length ? { notes } : {}), untrusted_text_note: UNTRUSTED_NOTE, signatures: rows }),
    );
  },
});

/** Largest call-stack text returned in one answer, and frames per log. */
const MAX_STACK_CHARS = 40_000;
const MAX_FRAMES_PER_LOG = 80;

/** Every frame Apple marked as the one to blame, depth first, without duplicates. */
function blameFrames(node: unknown, out: Set<string>): Set<string> {
  if (Array.isArray(node)) {
    for (const child of node) blameFrames(child, out);
    return out;
  }
  if (!isRecord(node)) return out;
  if (node.isBlameFrame === true) {
    const frame = node.rawFrame ?? node.symbolName;
    if (typeof frame === 'string') out.add(frame);
  }
  for (const value of Object.values(node)) if (typeof value === 'object' && value !== null) blameFrames(value, out);
  return out;
}

/** A call-stack tree as indented text lines (at most `max` frames). */
function stackLines(tree: unknown, max: number): string[] {
  const lines: string[] = [];
  const walk = (frames: unknown, depth: number) => {
    if (!Array.isArray(frames)) return;
    for (const frame of frames) {
      if (lines.length >= max || !isRecord(frame)) return;
      const text = typeof frame.rawFrame === 'string' ? frame.rawFrame : [frame.binaryName, frame.symbolName].filter(v => typeof v === 'string').join(' ');
      lines.push(`${'  '.repeat(Math.min(depth, 30))}${text}${frame.isBlameFrame === true ? '   <- blamed' : ''}`);
      walk(frame.subFrames, depth + 1);
    }
  };
  for (const thread of Array.isArray(tree) ? tree : []) {
    if (!isRecord(thread)) continue;
    for (const stack of Array.isArray(thread.callStacks) ? thread.callStacks : []) {
      if (isRecord(stack)) walk(stack.callStackRootFrames, 0);
    }
  }
  if (lines.length >= max) lines.push(`… (cut at ${max} frames)`);
  return lines;
}

export const getDiagnosticLogs = defineTool({
  name: 'asc_get_diagnostic_logs',
  title: 'Get the logs behind a build diagnostic',
  group: 'builds',
  description:
    'Get the anonymous logs behind one diagnostic signature (a hang, disk-write or slow-launch group from ' +
    'asc_list_diagnostic_signatures): for each log the app version, build, OS, device and event details, the code ' +
    'frames Apple blames, and Apple\'s insights. include_call_stacks adds the backtraces (cut short when very long). ' +
    'Logs are a sample of the reports, from devices that share analytics. Nothing is written to disk. ' +
    NO_CRASHES,
  inputSchema: {
    signature_id: idSchema('The signature ID from asc_list_diagnostic_signatures'),
    limit: z.number().int().min(1).max(50).default(10).describe('Most logs to read (default 10, max 50)'),
    include_call_stacks: z.boolean().default(false).describe('Also show each log\'s backtrace (long; cut at 80 frames per log)'),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    // Apple's spec gives this endpoint its own media type; asking for plain JSON there risks a 406.
    const doc = await ctx.getClient().request<Rec>('GET', `/v1/diagnosticSignatures/${seg(args.signature_id)}/logs`, {
      query: { limit: args.limit },
      accept: 'application/vnd.apple.diagnostic-logs+json',
    });
    const products = isRecord(doc) && Array.isArray(doc.productData) ? doc.productData.filter(isRecord) : [];
    const insights: unknown[] = [];
    const logs: Rec[] = [];
    let budget = MAX_STACK_CHARS;
    let stacksCut = false;
    for (const product of products) {
      if (Array.isArray(product.diagnosticInsights)) insights.push(...product.diagnosticInsights);
      for (const log of Array.isArray(product.diagnosticLogs) ? product.diagnosticLogs.filter(isRecord) : []) {
        const meta = isRecord(log.diagnosticMetaData) ? log.diagnosticMetaData : {};
        const frames = [...blameFrames(log.callStackTree, new Set())].slice(0, 5);
        let stack: string | undefined;
        if (args.include_call_stacks) {
          const text = stackLines(log.callStackTree, MAX_FRAMES_PER_LOG).join('\n');
          if (text.length > budget) {
            stack = budget > 0 ? `${text.slice(0, budget)}\n… (cut: the answer's size limit was reached)` : undefined;
            stacksCut = true;
            budget = 0;
          } else {
            stack = text;
            budget -= text.length;
          }
        }
        logs.push(compact({ ...meta, blame_frames: frames.length ? frames : undefined, call_stack: stack }));
      }
    }

    const notes: string[] = [];
    if (!logs.length) notes.push('Apple returned no logs for this signature (they are a sample, and can be empty for a new signature).');
    if (stacksCut) notes.push('Some call stacks were left out or cut short to keep the answer small: ask for fewer logs (limit).');

    return formatResult(
      args.response_format,
      () => {
        const lines = [`### Logs for diagnostic signature ${args.signature_id}`, '', `${plural(logs.length, 'log')} (a sample of the reports behind this signature).`];
        if (insights.length) lines.push('', `**Apple's insights:** ${insights.map(i => display(i)).join('; ')}`);
        logs.forEach((log, index) => {
          lines.push('', `#### Log ${index + 1}`, '');
          lines.push(
            bullets([
              ['App version', log.appVersion],
              ['Build', log.buildVersion],
              ['OS', log.osVersion],
              ['Device', log.deviceType],
              ['Architecture', log.platformArchitecture],
              ['Event', log.event],
              ['Disk writes caused', log.writesCaused],
            ]),
          );
          if (log.eventDetail) lines.push('', untrusted(String(log.eventDetail), 'Event detail'));
          if (Array.isArray(log.blame_frames)) lines.push('', untrusted(log.blame_frames.join('\n'), 'Frames Apple blames'));
          if (typeof log.call_stack === 'string') lines.push('', untrusted(log.call_stack, 'Call stack'));
        });
        if (logs.length) lines.push('', UNTRUSTED_NOTE);
        for (const note of notes) lines.push('', note);
        return lines.join('\n');
      },
      () => ({ signature_id: args.signature_id, log_count: logs.length, insights, ...(notes.length ? { notes } : {}), untrusted_text_note: UNTRUSTED_NOTE, logs }),
    );
  },
});

// =============================================================================
// Asset packs (Background Assets)
// =============================================================================

/** A version that finished processing. Anything else can't be submitted yet. */
const PROCESSED_STATE = 'COMPLETE';

/**
 * App Store release states a pack version can be added to a review submission
 * from. Every other state is reported with a reason instead (see planAssetPacks).
 */
export const ADDABLE_RELEASE_STATES = ['PREPARE_FOR_SUBMISSION', 'REJECTED'];

/** Why a version in this release state is not added, in plain words. */
const NOT_ADDED_REASONS: Record<string, string> = {
  READY_FOR_REVIEW: 'already staged on another review submission that was not sent yet',
  WAITING_FOR_REVIEW: 'already with Apple on another review submission',
  IN_REVIEW: 'already with Apple on another review submission',
  ACCEPTED: 'Apple accepted it on an earlier submission (if that submission was cancelled, add it in App Store Connect)',
  PROCESSING_FOR_DISTRIBUTION: 'already released',
  READY_FOR_DISTRIBUTION: 'already released',
  SUPERSEDED: 'replaced by a newer version',
};

export interface AssetPackVersion {
  id: string;
  version: unknown;
  locale: unknown;
  /** Processing state: AWAITING_UPLOAD, PROCESSING, FAILED, COMPLETE. */
  state: unknown;
  platforms: unknown;
  createdDate: unknown;
  /** Where the version stands for the App Store: PREPARE_FOR_SUBMISSION … READY_FOR_DISTRIBUTION. */
  appStoreReleaseState?: unknown;
  internalBetaReleaseState?: unknown;
  externalBetaReleaseState?: unknown;
  errors?: unknown;
}

export interface AssetPack {
  id: string;
  assetPackIdentifier: unknown;
  archived: unknown;
  usedBytes: unknown;
  createdDate: unknown;
  versions: AssetPackVersion[];
  /** Set when the pack has more versions than were read. */
  moreVersions?: true;
}

/** The release state of one of a version's releases (from the side-loaded resources). */
function releaseState(index: Map<string, JsonApiResource>, version: JsonApiResource, relationship: string): unknown {
  const id = relatedId(version, relationship);
  return id === undefined ? undefined : attributesOf(index.get(id)).state;
}

function summarizeVersion(doc: JsonApiDocument, version: JsonApiResource): AssetPackVersion {
  const a = attributesOf(version);
  const errors = isRecord(a.stateDetails) ? a.stateDetails.errors : undefined;
  return {
    id: version.id,
    version: a.version,
    locale: a.locale,
    state: a.state,
    platforms: a.platforms,
    createdDate: a.createdDate,
    ...compact({
      appStoreReleaseState: releaseState(includedIndex(doc, 'backgroundAssetVersionAppStoreReleases'), version, 'appStoreRelease'),
      internalBetaReleaseState: releaseState(includedIndex(doc, 'backgroundAssetVersionInternalBetaReleases'), version, 'internalBetaRelease'),
      externalBetaReleaseState: releaseState(includedIndex(doc, 'backgroundAssetVersionExternalBetaReleases'), version, 'externalBetaRelease'),
      errors: Array.isArray(errors) && errors.length ? errors : undefined,
    }),
  };
}

/** How many packs are read at once (politeness). */
const CONCURRENCY = 8;

/**
 * An app's asset packs with their newest versions, each with its App Store
 * release state. One request for the packs, then one per pack. Exported for the
 * submission tools, which re-add pending pack versions to a review submission.
 */
export async function readAssetPacks(
  client: AscClient,
  appId: string,
  opts: { platform?: string; includeArchived?: boolean; versionsLimit?: number } = {},
): Promise<{ packs: AssetPack[]; morePacks: boolean }> {
  const packsDoc = await client.get(
    `/v1/apps/${seg(appId)}/backgroundAssets`,
    compact({
      'filter[archived]': opts.includeArchived ? undefined : 'false',
      'filter[versions.platforms]': opts.platform,
      sort: 'assetPackIdentifier',
      limit: 200,
    }),
  );
  const morePacks = nextCursor(packsDoc) !== undefined;
  const items = resourcesOf(packsDoc);
  const packs: AssetPack[] = [];
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    const batch = await Promise.all(
      items.slice(i, i + CONCURRENCY).map(async (pack): Promise<AssetPack> => {
        const versionsDoc = await client.get(
          `/v1/backgroundAssets/${seg(pack.id)}/versions`,
          compact({
            'filter[platforms]': opts.platform,
            include: 'appStoreRelease,internalBetaRelease,externalBetaRelease',
            sort: '-version',
            limit: opts.versionsLimit ?? 10,
          }),
        );
        const a = attributesOf(pack);
        return {
          id: pack.id,
          assetPackIdentifier: a.assetPackIdentifier,
          archived: a.archived,
          usedBytes: a.usedBytes,
          createdDate: a.createdDate,
          versions: resourcesOf(versionsDoc).map(v => summarizeVersion(versionsDoc, v)),
          ...(nextCursor(versionsDoc) !== undefined ? { moreVersions: true as const } : {}),
        };
      }),
    );
    packs.push(...batch);
  }
  return { packs, morePacks };
}

/** What a review submission should do with one pack version. */
export interface AssetPackPlan {
  backgroundAssetId: string;
  assetPackIdentifier: unknown;
  versionId?: string;
  version?: unknown;
  locale?: unknown;
  state?: unknown;
  appStoreReleaseState?: unknown;
  action: 'add' | 'alreadyOnSubmission' | 'notAdded';
  reason?: string;
}

/**
 * One plan per pack and language, from the newest version only: submitting an
 * older version next to a newer one is never what a release means, and a newer
 * version that can't be added is reported rather than worked around.
 * `onSubmission` holds the version IDs already on the review submission.
 */
export function planAssetPacks(packs: AssetPack[], onSubmission: Set<string>): AssetPackPlan[] {
  return packs.flatMap(pack => {
    const newestByLocale = new Map<string, AssetPackVersion>();
    for (const version of pack.versions) {
      const key = String(version.locale ?? '');
      if (!newestByLocale.has(key)) newestByLocale.set(key, version);
    }
    const base = { backgroundAssetId: pack.id, assetPackIdentifier: pack.assetPackIdentifier };
    if (!newestByLocale.size) return [{ ...base, action: 'notAdded' as const, reason: 'no version for this platform' }];
    return [...newestByLocale.values()].map((version): AssetPackPlan => {
      const release = version.appStoreReleaseState;
      const row = { ...base, versionId: version.id, version: version.version, ...compact({ locale: version.locale }), state: version.state, appStoreReleaseState: release };
      if (onSubmission.has(version.id)) return { ...row, action: 'alreadyOnSubmission' };
      if (version.state !== PROCESSED_STATE) {
        return { ...row, action: 'notAdded', reason: `the version is ${String(version.state)}, not ${PROCESSED_STATE}: Apple has not finished processing it` };
      }
      if (typeof release === 'string' && ADDABLE_RELEASE_STATES.includes(release)) return { ...row, action: 'add' };
      return {
        ...row,
        action: 'notAdded',
        reason: release === undefined ? 'Apple returned no App Store release for this version' : (NOT_ADDED_REASONS[String(release)] ?? `its App Store release is ${String(release)}`),
      };
    });
  });
}

export const listAssetPacks = defineTool({
  name: 'asc_list_asset_packs',
  title: 'List asset packs (Background Assets)',
  group: 'builds',
  description:
    'List an app\'s Apple-hosted asset packs (Background Assets, uploaded with altool) and their newest versions: ' +
    'processing state (AWAITING_UPLOAD, PROCESSING, FAILED, COMPLETE) and where each stands for the App Store ' +
    '(PREPARE_FOR_SUBMISSION means it still has to go to review inside the app\'s review submission). A pack version ' +
    'only reaches the App Store as an item of a review submission, and cancelling that submission removes it: check ' +
    'here after a cancel.',
  inputSchema: {
    app_id: appIdSchema(),
    platform: platformSchema().optional().describe('Only packs and versions available on this platform'),
    include_archived: z.boolean().default(false).describe('Also list archived packs'),
    versions_limit: z.number().int().min(1).max(50).default(10).describe('Versions to read per pack, newest first (default 10, max 50)'),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const appId = await resolveApp(ctx, args.app_id);
    const { packs, morePacks } = await readAssetPacks(ctx.getClient(), appId, {
      platform: args.platform,
      includeArchived: args.include_archived,
      versionsLimit: args.versions_limit,
    });
    const notes = morePacks ? ['The app has more than 200 asset packs: only the first 200 are listed.'] : [];
    return formatResult(
      args.response_format,
      () => {
        const lines = [`### Asset packs of app ${appId}`];
        if (!packs.length) lines.push('', 'This app has no asset packs (or none for this platform).');
        for (const pack of packs) {
          lines.push(
            '',
            `#### ${String(pack.assetPackIdentifier ?? pack.id)}`,
            '',
            bullets([
              ['Pack ID', pack.id],
              ['Archived', pack.archived === true ? 'yes' : undefined],
              ['Storage used', formatBytes(pack.usedBytes)],
              ['Created', fmtDate(pack.createdDate)],
            ]),
            '',
          );
          if (!pack.versions.length) lines.push('No versions.');
          else {
            lines.push(
              table(
                ['Version', 'Language', 'Processing', 'App Store', 'Internal beta', 'External beta', 'Created', 'Problems', 'Version ID'],
                pack.versions.map(v => [v.version, v.locale, v.state, v.appStoreReleaseState, v.internalBetaReleaseState, v.externalBetaReleaseState, fmtDate(v.createdDate), v.errors ? display(v.errors) : '', v.id]),
              ),
            );
          }
          if (pack.moreVersions) lines.push('', `_More versions exist than the ${formatNumber(args.versions_limit)} shown (versions_limit)._`);
        }
        for (const note of notes) lines.push('', note);
        return lines.join('\n');
      },
      () => ({ app_id: appId, count: packs.length, ...(notes.length ? { notes } : {}), packs }),
    );
  },
});

export const buildTools = [listBuilds, listDiagnosticSignatures, getDiagnosticLogs, listAssetPacks];
