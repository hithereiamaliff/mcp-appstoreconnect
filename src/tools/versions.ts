/**
 * App Store versions: list and read versions and their store text per language,
 * create and edit versions, attach the build a version ships, release an
 * approved version, and phased releases (a 7-day rollout to automatic updates).
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/versions.ts and
 * src/tools/phasedrelease.ts, MIT; see NOTICE). Changes from the original:
 *   - every ID is encoded in the path, and nothing is saved to disk;
 *   - releasing a version, and releasing a phased rollout to everyone, only
 *     preview until the call says confirm: true;
 *   - pausing and resuming a phased release is its own tool (repeatable, no
 *     confirm), separate from "release to all users", which can't be undone;
 *   - asc_create_version_localization adds a new language to a version (mgcrea
 *     did that through its listing files, which this server leaves out).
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
  includedOf,
  isRecord,
  relatedId,
  resourceOf,
  type JsonApiDocument,
  type JsonApiResource,
  type Rec,
} from '../apple/jsonapi.js';
import { bullets, codeBlock, fmtDate } from '../utils/format.js';
import { buildSummary, versionWithBuild } from './apps.js';
import {
  appIdSchema,
  confirmShape,
  defineTool,
  DESTRUCTIVE,
  formatResult,
  idSchema,
  jsonApiBody,
  limitSchema,
  listResult,
  localeSchema,
  pageTokenSchema,
  platformSchema,
  previewResult,
  READ_ONLY,
  rel,
  requireSomething,
  resolveApp,
  responseFormatSchema,
  textResult,
  UPDATE,
  WRITE,
  writeResult,
} from './shared.js';

// =============================================================================
// Rules Apple applies to versions
// =============================================================================

/**
 * The states in which Apple still accepts changes to a version (its settings
 * and its build): not submitted yet, or back with the developer after a
 * rejection. WAITING_FOR_REVIEW is not one of them: the submission has to be
 * withdrawn first.
 */
export const EDITABLE_STATES = ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY'];

/** The one state a manual release applies to: approved by Apple, waiting for the developer. */
const RELEASABLE_STATE = 'PENDING_DEVELOPER_RELEASE';

/** States a version only reaches once it is out; a phased release must be set up before that. */
const RELEASED_STATES = ['READY_FOR_SALE', 'PROCESSING_FOR_APP_STORE', 'REPLACED_WITH_NEW_VERSION', 'REMOVED_FROM_SALE', 'DEVELOPER_REMOVED_FROM_SALE'];

const RELEASE_TYPES = ['MANUAL', 'AFTER_APPROVAL', 'SCHEDULED'] as const;

/** Apple's 7-day phased release: the share of automatic-update users offered the update on each day. */
const ROLLOUT_PERCENT = [1, 2, 5, 10, 20, 50, 100];

/** The star-rating reset has no API field (short form of mgcrea's note). */
const RATING_RESET_NOTE =
  'Resetting the star-rating summary is web-only: App Store Connect → the version\'s page → App Store Version Release.';

const PAUSE_NOTE =
  'Pausing only stops automatic updates: people who already have the version keep it, and anyone can still update by ' +
  'hand from the App Store, so a pause does not contain a bad build. Apple allows at most 30 days of pauses in total.';

/**
 * The version's review state. Apple is replacing appStoreState with
 * appVersionState (READY_FOR_DISTRIBUTION instead of READY_FOR_SALE...), so
 * read either and speak in the older names the filters still use.
 */
export function versionState(attributes: Rec): string | undefined {
  if (typeof attributes.appStoreState === 'string') return attributes.appStoreState;
  if (typeof attributes.appVersionState === 'string') {
    const renamed: Record<string, string> = { READY_FOR_DISTRIBUTION: 'READY_FOR_SALE', PROCESSING_FOR_DISTRIBUTION: 'PROCESSING_FOR_APP_STORE' };
    return renamed[attributes.appVersionState] ?? attributes.appVersionState;
  }
  return undefined;
}

/** "a, b or c" */
function orList(items: string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;
}

/** Why a version in this state can't take a change, or undefined when it can. */
function editableProblem(state: string | undefined, what: string): string | undefined {
  if (!state || EDITABLE_STATES.includes(state)) return undefined;
  const hint = ['WAITING_FOR_REVIEW', 'IN_REVIEW', 'READY_FOR_REVIEW'].includes(state)
    ? ' (withdraw it from review first, e.g. with asc_cancel_review_submission)'
    : '';
  return `the version is ${state}${hint}; ${what} can only change while it is ${orList(EDITABLE_STATES)}`;
}

/** A SCHEDULED release needs a date, and a date only goes with SCHEDULED (Apple refuses other pairings). */
function checkReleaseFields(releaseType: string | undefined, earliestReleaseDate: string | undefined): void {
  if (releaseType === 'SCHEDULED' && !earliestReleaseDate) {
    throw new InputError('release_type SCHEDULED needs earliest_release_date (when the version should go live).');
  }
  if (earliestReleaseDate && releaseType !== 'SCHEDULED') {
    throw new InputError(
      `earliest_release_date only applies to release_type SCHEDULED${releaseType ? `, not ${releaseType}` : ''}. ` +
        'Pass release_type: "SCHEDULED" together with the date.',
    );
  }
}

/** Why this version can't be released by hand right now, or undefined when it can. */
function releaseProblem(state: string | undefined): string | undefined {
  if (!state || state === RELEASABLE_STATE) return undefined;
  if (state === 'READY_FOR_SALE') return 'the version is already READY_FOR_SALE: it has been released';
  if (state === 'PENDING_APPLE_RELEASE') {
    return 'the version is PENDING_APPLE_RELEASE: it is scheduled and Apple releases it at its earliest release date, so there is nothing to release by hand';
  }
  return `the version is ${state}; only a version Apple has approved and left in ${RELEASABLE_STATE} can be released by hand`;
}

/** The build row attached to a flattened version, if any. */
const buildOf = (row: Rec): Rec | undefined => (isRecord(row.build) ? row.build : undefined);

/** Text cut to one line of at most `max` characters, for table cells. */
function snippet(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** "Version 1.8.0 (IOS)" */
const versionLabel = (attributes: Rec, fallback: string) =>
  `version ${String(attributes.versionString ?? fallback)}${attributes.platform ? ` (${String(attributes.platform)})` : ''}`;

// =============================================================================
// Schemas (factories: a fresh zod instance for every use)
// =============================================================================

const versionIdSchema = () => idSchema('The App Store version ID (asc_get_app or asc_list_versions shows it)');

const localizationIdSchema = () => idSchema("The ID of one language of a version's store text (asc_list_version_localizations shows it)");

const releaseTypeSchema = () =>
  z
    .enum(RELEASE_TYPES)
    .describe(
      'How the version reaches customers once Apple approves it: MANUAL (waits until you release it with ' +
        'asc_release_version), AFTER_APPROVAL (goes live as soon as it is approved) or SCHEDULED (goes live at ' +
        'earliest_release_date, if approved by then)',
    );

const releaseDateSchema = () =>
  z
    .string()
    .trim()
    .datetime({ offset: true })
    .describe('When a SCHEDULED release goes live: ISO 8601 date and time with a time zone, e.g. "2026-08-01T09:00:00+08:00"');

const versionStringSchema = (description: string) =>
  z.string().trim().max(20).regex(/^\d+(\.\d+){0,3}$/, 'Use a version number such as 1.3 or 1.3.0').describe(description);

const copyrightSchema = () => z.string().trim().min(1).max(200).describe('Copyright line shown on the App Store, e.g. "2026 Example Sdn Bhd"');

const httpUrlSchema = (description: string) =>
  z.string().trim().url().max(2048).regex(/^https?:\/\//i, 'Use an http(s) URL').describe(description);

/** The store text fields of one language (Apple's limits), shared by create and update. */
const storeTextShape = () => ({
  description: z.string().max(4000).optional().describe('The App Store description (at most 4,000 characters)'),
  keywords: z
    .string()
    .max(100)
    .optional()
    .describe('Search keywords as one comma-separated string, e.g. "bus,transit,penang" (at most 100 characters)'),
  whats_new: z.string().max(4000).optional().describe('"What\'s New in This Version" release notes (at most 4,000 characters)'),
  promotional_text: z
    .string()
    .max(170)
    .optional()
    .describe('Promotional text shown above the description; it can change at any time, even on a live version (at most 170 characters)'),
  marketing_url: httpUrlSchema('Marketing website URL (stored by Apple; this server never opens it)').optional(),
  support_url: httpUrlSchema('Support website URL (stored by Apple; this server never opens it)').optional(),
});

/** Tool arguments → Apple's attribute names for store text. */
function storeTextAttributes(args: { description?: string; keywords?: string; whats_new?: string; promotional_text?: string; marketing_url?: string; support_url?: string }): Rec {
  return {
    description: args.description,
    keywords: args.keywords,
    whatsNew: args.whats_new,
    promotionalText: args.promotional_text,
    marketingUrl: args.marketing_url,
    supportUrl: args.support_url,
  };
}

// =============================================================================
// Phased releases
// =============================================================================

interface VersionWithPhase {
  doc: JsonApiDocument;
  version: JsonApiResource | undefined;
  /** The version's phased release (side-loaded, or just its ID), if it has one. */
  phased: JsonApiResource | undefined;
}

/** One read for a version's state and its phased release (plus any other includes asked for). */
async function readVersionWithPhase(client: AscClient, versionId: string, include: string[] = []): Promise<VersionWithPhase> {
  const doc = await client.get(`/v1/appStoreVersions/${seg(versionId)}`, { include: ['appStoreVersionPhasedRelease', ...include].join(',') });
  const version = resourceOf(doc);
  // Read the ID off the relationship so an unrelated side-loaded resource can never be mistaken for it.
  const phasedId = relatedId(version, 'appStoreVersionPhasedRelease');
  const sideloaded = includedOf(doc, 'appStoreVersionPhasedReleases').find(r => phasedId === undefined || r.id === phasedId);
  const phased = sideloaded ?? (phasedId ? { type: 'appStoreVersionPhasedReleases', id: phasedId } : undefined);
  return { doc, version, phased };
}

/** A phased release flattened, plus today's rollout share on Apple's 7-day schedule. */
function describePhase(phased: JsonApiResource): Rec {
  const row = flatten(phased);
  const state = row.phasedReleaseState;
  const day = typeof row.currentDayNumber === 'number' ? row.currentDayNumber : undefined;
  const percent =
    state === 'COMPLETE' ? 100 : (state === 'ACTIVE' || state === 'PAUSED') && day !== undefined && day >= 1 ? ROLLOUT_PERCENT[Math.min(day, 7) - 1] : undefined;
  return { ...row, ...(percent !== undefined ? { rolloutPercent: percent } : {}) };
}

/** What a phased release state means, in the words a release decision needs. */
function phaseNote(state: unknown, versionStateText: string | undefined): string {
  switch (state) {
    case 'INACTIVE':
      return `Set up but not started: the 7-day rollout begins when the version is released (it is ${versionStateText ?? 'not released yet'}).`;
    case 'ACTIVE':
      return 'Rolling out. The percentage is the share of users with automatic updates OFFERED the update today, not how many have it; anyone can update by hand at any time, and new downloads always get this version.';
    case 'PAUSED':
      return `Paused. ${PAUSE_NOTE}`;
    case 'COMPLETE':
      return 'Complete: every user with automatic updates has been offered the version.';
    default:
      return '';
  }
}

/** Markdown bullets for one described phased release. */
function phaseBullets(phase: Rec): string {
  const day = typeof phase.currentDayNumber === 'number' ? phase.currentDayNumber : undefined;
  const today =
    phase.rolloutPercent !== undefined && phase.phasedReleaseState !== 'COMPLETE'
      ? ` (day ${day} of 7: offered to ${String(phase.rolloutPercent)}% of users with automatic updates)`
      : '';
  return bullets([
    ['Phased release', `${String(phase.phasedReleaseState ?? 'unknown')}${today}`],
    ['Started', fmtDate(phase.startDate)],
    ['Total pause so far', phase.totalPauseDuration !== undefined ? `${String(phase.totalPauseDuration)} day(s)` : undefined],
    ['Phased release ID', phase.id],
  ]);
}

/** The phased release of a version, or an InputError saying there is none. */
function requirePhase(read: VersionWithPhase, versionId: string): JsonApiResource {
  if (!read.phased) {
    throw new InputError(
      `Version ${String(attributesOf(read.version).versionString ?? versionId)} has no phased release: it is (or will be) offered ` +
        'to everyone at once. A phased release must be set up with asc_create_phased_release before the version is released.',
    );
  }
  return read.phased;
}

// =============================================================================
// Version tools
// =============================================================================

export const listVersions = defineTool({
  name: 'asc_list_versions',
  title: 'List App Store versions',
  group: 'versions',
  description:
    "List an app's App Store versions with their review state (PREPARE_FOR_SUBMISSION, WAITING_FOR_REVIEW, " +
    'READY_FOR_SALE...), release type and the build attached to each. Filter by platform, state or version number. ' +
    'Apple can leave older versions in READY_FOR_SALE: the newest per platform is the live one (asc_get_app shows ' +
    'exactly that). Use asc_get_version for one version in detail.',
  inputSchema: {
    app_id: appIdSchema(),
    platform: platformSchema().optional().describe("Only this platform: 'IOS', 'MAC_OS', 'TV_OS' or 'VISION_OS'"),
    states: z
      .array(z.string().trim().toUpperCase().regex(/^[A-Z_]+$/, 'A state such as READY_FOR_SALE'))
      .min(1)
      .max(20)
      .optional()
      .describe('Only versions in these review states, e.g. ["READY_FOR_SALE"] or ["PREPARE_FOR_SUBMISSION", "REJECTED"]'),
    version_string: z.string().trim().max(20).optional().describe('Only this version number, e.g. "1.3.0"'),
    limit: limitSchema(50, 200, 'versions'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const appId = await resolveApp(ctx, args.app_id);
    const page = await ctx.getClient().page(
      `/v1/apps/${seg(appId)}/appStoreVersions`,
      compact({ 'filter[platform]': args.platform, 'filter[appStoreState]': args.states, 'filter[versionString]': args.version_string, include: 'build' }),
      { limit: args.limit, cursor: args.page_token },
    );
    const builds = includedIndex(page.doc, 'builds');
    return listResult(args.response_format, {
      title: `App Store versions of app ${appId}`,
      page,
      what: 'versions',
      rows: page.items.map(version => versionWithBuild(version, builds)),
      columns: [
        ['Version', row => row.versionString],
        ['Platform', row => row.platform],
        ['State', row => versionState(row)],
        ['Release', row => row.releaseType],
        ['Build', row => buildOf(row)?.version ?? (row.build === null ? 'none' : '')],
        ['Created', row => fmtDate(row.createdDate)],
        ['Version ID', row => row.id],
      ],
      empty: 'No versions found. asc_create_version starts one.',
    });
  },
});

export const getVersion = defineTool({
  name: 'asc_get_version',
  title: 'Get a version and its build',
  group: 'versions',
  description:
    'Get one App Store version: its state, release type and date, copyright, and the build attached to it (build ' +
    'number, upload date, processing state, minimum OS). The build is the exact binary the version would ship, so ' +
    'check it before submitting: a build uploaded before your latest work ships that older code. Shows "no build" ' +
    'when nothing is attached yet (asc_set_version_build attaches one).',
  inputSchema: {
    version_id: versionIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const doc = await ctx.getClient().get(`/v1/appStoreVersions/${seg(args.version_id)}`, { include: 'build,app' });
    const version = resourceOf(doc);
    const row: Rec = { ...versionWithBuild(version ?? { type: 'appStoreVersions', id: args.version_id }, includedIndex(doc, 'builds')), app_id: relatedId(version, 'app') };
    const build = buildOf(row);
    return formatResult(
      args.response_format,
      () => {
        const lines = [
          `### Version ${String(row.versionString ?? args.version_id)}${row.platform ? ` (${String(row.platform)})` : ''}`,
          '',
          bullets([
            ['State', versionState(row)],
            ['Release type', row.releaseType],
            ['Scheduled for', fmtDate(row.earliestReleaseDate)],
            ['Copyright', row.copyright],
            ['Created', fmtDate(row.createdDate)],
            ['App ID', row.app_id],
            ['Version ID', row.id],
          ]),
          '',
          '#### Build that ships',
          '',
        ];
        if (!build) lines.push('No build attached yet. asc_list_builds lists the uploaded builds; asc_set_version_build attaches one.');
        else {
          lines.push(
            bullets([
              ['Build number', build.version ?? '(attached, details not returned by Apple)'],
              ['Uploaded', fmtDate(build.uploadedDate)],
              ['Processing state', build.processingState],
              ['Minimum OS', build.minOsVersion],
              ['Minimum macOS (computed)', build.computedMinMacOsVersion],
              ['Uses non-exempt encryption', build.usesNonExemptEncryption],
              ['Expired', build.expired],
              ['Build ID', build.id],
            ]),
          );
        }
        return lines.join('\n');
      },
      () => row,
    );
  },
});

export const createVersion = defineTool({
  name: 'asc_create_version',
  title: 'Create an App Store version',
  group: 'versions',
  description:
    'Start a new App Store version of an app (e.g. 1.3.0), in PREPARE_FOR_SUBMISSION. Next: fill in "What\'s New" ' +
    'per language (asc_list_version_localizations, asc_update_version_localization), attach a build ' +
    '(asc_set_version_build), then submit it for review. For a 7-day rollout, add asc_create_phased_release before ' +
    `release. Apple allows only one version in progress per platform. ${RATING_RESET_NOTE}`,
  inputSchema: {
    app_id: appIdSchema(),
    version_string: versionStringSchema('The new version number, e.g. "1.3.0" (must be higher than the live version)'),
    platform: platformSchema().default('IOS').describe("Platform: 'IOS' (default, iPhone and iPad), 'MAC_OS', 'TV_OS' or 'VISION_OS'"),
    release_type: releaseTypeSchema().optional(),
    earliest_release_date: releaseDateSchema().optional(),
    copyright: copyrightSchema().optional(),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    // Left out, Apple uses AFTER_APPROVAL, which refuses a date just the same.
    checkReleaseFields(args.release_type ?? 'AFTER_APPROVAL', args.earliest_release_date);
    const appId = await resolveApp(ctx, args.app_id);
    const attributes = {
      platform: args.platform,
      versionString: args.version_string,
      releaseType: args.release_type,
      earliestReleaseDate: args.earliest_release_date,
      copyright: args.copyright,
    };
    const doc = await ctx.getClient().request('POST', '/v1/appStoreVersions', {
      body: jsonApiBody('appStoreVersions', { attributes, relationships: { app: rel('apps', appId) } }),
    });
    const created = flatten(resourceOf(doc));
    return writeResult(
      [
        `✅ Created version ${args.version_string} for ${args.platform} (version ID ${String(created.id ?? '?')}).`,
        '',
        'Next: write "What\'s New" for each language (asc_list_version_localizations shows them), attach a build with ' +
          'asc_set_version_build, then submit it for review.',
      ].join('\n'),
      compact({ id: created.id, versionString: created.versionString, platform: created.platform, appStoreState: created.appStoreState, releaseType: created.releaseType, earliestReleaseDate: created.earliestReleaseDate }),
    );
  },
});

export const updateVersion = defineTool({
  name: 'asc_update_version',
  title: 'Update a version\'s settings',
  group: 'versions',
  description:
    "Change a version's own settings: release type (MANUAL waits for you, AFTER_APPROVAL goes live on approval, " +
    'SCHEDULED goes live at a date), the scheduled date, the version number or the copyright line. Only the fields ' +
    'you pass change. The version must not be submitted yet, or be back after a rejection. To change its build use ' +
    `asc_set_version_build; for its text per language, asc_update_version_localization. ${RATING_RESET_NOTE}`,
  inputSchema: {
    version_id: versionIdSchema(),
    release_type: releaseTypeSchema().optional(),
    earliest_release_date: releaseDateSchema().optional(),
    version_string: versionStringSchema('Rename the version, e.g. "1.3.1"').optional(),
    copyright: copyrightSchema().optional(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const attributes = {
      releaseType: args.release_type,
      earliestReleaseDate: args.earliest_release_date,
      versionString: args.version_string,
      copyright: args.copyright,
    };
    requireSomething(attributes, 'release_type, earliest_release_date, version_string or copyright');
    if (args.release_type) checkReleaseFields(args.release_type, args.earliest_release_date);

    // Apple answers a change to a locked version with a bare 409, so read its state first and say which one blocks it.
    const client = ctx.getClient();
    const current = attributesOf(resourceOf(await client.get(`/v1/appStoreVersions/${seg(args.version_id)}`)));
    const problem = editableProblem(versionState(current), 'its settings');
    if (problem) throw new InputError(`Can't update ${versionLabel(current, args.version_id)}: ${problem}.`);
    // A date alone keeps the current release type, which must then be SCHEDULED.
    if (!args.release_type && args.earliest_release_date) checkReleaseFields(typeof current.releaseType === 'string' ? current.releaseType : undefined, args.earliest_release_date);

    const doc = await client.request('PATCH', `/v1/appStoreVersions/${seg(args.version_id)}`, {
      body: jsonApiBody('appStoreVersions', { id: args.version_id, attributes }),
    });
    const updated = { ...current, ...attributesOf(resourceOf(doc)) };
    return writeResult(`✅ Updated ${versionLabel(updated, args.version_id)}.`, compact({ id: args.version_id, ...attributes }));
  },
});

export const listVersionLocalizations = defineTool({
  name: 'asc_list_version_localizations',
  title: 'List a version\'s store text per language',
  group: 'versions',
  description:
    "List the store text of one version in every language: What's New, description, keywords, promotional text and " +
    'URLs, with the localization ID that asc_update_version_localization takes. The table shows the start of each ' +
    'text; JSON (or asc_get_version_localization) has it in full. The app name and subtitle are not here: they are ' +
    'app-level text (the app info tools).',
  inputSchema: {
    version_id: versionIdSchema(),
    limit: limitSchema(50, 200, 'languages'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx.getClient().page(`/v1/appStoreVersions/${seg(args.version_id)}/appStoreVersionLocalizations`, {}, { limit: args.limit, cursor: args.page_token });
    return listResult(args.response_format, {
      title: `Store text of version ${args.version_id}, per language`,
      page,
      what: 'languages',
      key: 'localizations',
      columns: [
        ['Language', row => row.locale],
        ["What's New", row => snippet(row.whatsNew, 80)],
        ['Keywords', row => snippet(row.keywords, 60)],
        ['Promotional text', row => snippet(row.promotionalText, 60)],
        ['Description', row => (typeof row.description === 'string' ? `${row.description.length} characters` : '')],
        ['Localization ID', row => row.id],
      ],
      empty: 'This version has no languages yet. asc_create_version_localization adds one.',
    });
  },
});

export const getVersionLocalization = defineTool({
  name: 'asc_get_version_localization',
  title: 'Get a version\'s store text in one language',
  group: 'versions',
  description:
    "Get one language's full store text for a version: What's New, description, keywords, promotional text, " +
    'marketing and support URLs. Use asc_list_version_localizations to find the localization ID, and ' +
    'asc_update_version_localization to change the text.',
  inputSchema: {
    localization_id: localizationIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const row = flatten(resourceOf(await ctx.getClient().get(`/v1/appStoreVersionLocalizations/${seg(args.localization_id)}`)));
    return formatResult(
      args.response_format,
      () => {
        const lines = [
          `### Store text (${String(row.locale ?? 'unknown language')})`,
          '',
          bullets([
            ['Keywords', row.keywords],
            ['Promotional text', row.promotionalText],
            ['Marketing URL', row.marketingUrl],
            ['Support URL', row.supportUrl],
            ['Localization ID', row.id ?? args.localization_id],
          ]),
        ];
        for (const [heading, value] of [["What's New", row.whatsNew], ['Description', row.description]] as const) {
          lines.push('', `#### ${heading}`, '', typeof value === 'string' && value.trim() ? codeBlock(value, 'text') : '_(empty)_');
        }
        return lines.join('\n');
      },
      () => row,
    );
  },
});

export const createVersionLocalization = defineTool({
  name: 'asc_create_version_localization',
  title: 'Add a language to a version',
  group: 'versions',
  description:
    'Add a new language to a version\'s store text (e.g. add Malay "ms" to version 1.3.0), optionally with its ' +
    "What's New, description, keywords, promotional text and URLs. Use it only for a language the version doesn't " +
    'have yet (asc_list_version_localizations shows them); change existing text with asc_update_version_localization. ' +
    'The version must still be editable (not submitted, or back after a rejection).',
  inputSchema: {
    version_id: versionIdSchema(),
    locale: localeSchema("The new language, as App Store Connect writes it: 'en-US', 'en-GB', 'ms', 'zh-Hans'..."),
    ...storeTextShape(),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const doc = await ctx.getClient().request('POST', '/v1/appStoreVersionLocalizations', {
      body: jsonApiBody('appStoreVersionLocalizations', {
        attributes: { locale: args.locale, ...storeTextAttributes(args) },
        relationships: { appStoreVersion: rel('appStoreVersions', args.version_id) },
      }),
    });
    const created = flatten(resourceOf(doc));
    return writeResult(`✅ Added ${args.locale} to version ${args.version_id} (localization ID ${String(created.id ?? '?')}).`, compact({ id: created.id, locale: args.locale, ...storeTextAttributes(args) }));
  },
});

export const updateVersionLocalization = defineTool({
  name: 'asc_update_version_localization',
  title: 'Update a version\'s store text in one language',
  group: 'versions',
  description:
    "Change one language's store text for a version: What's New (release notes), description, keywords, promotional " +
    'text, marketing or support URL. Only the fields you pass change; each replaces the old text. Promotional text ' +
    'can change at any time, even on a live version; the rest only while the version is editable (not submitted, or ' +
    'back after a rejection). Keywords are one comma-separated string of at most 100 characters.',
  inputSchema: {
    localization_id: localizationIdSchema(),
    ...storeTextShape(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const attributes = storeTextAttributes(args);
    requireSomething(attributes, 'description, keywords, whats_new, promotional_text, marketing_url or support_url');
    const doc = await ctx.getClient().request('PATCH', `/v1/appStoreVersionLocalizations/${seg(args.localization_id)}`, {
      body: jsonApiBody('appStoreVersionLocalizations', { id: args.localization_id, attributes }),
    });
    const updated = flatten(resourceOf(doc));
    const changed = Object.keys(compact(attributes)).join(', ');
    return writeResult(`✅ Updated ${changed} of the ${String(updated.locale ?? args.localization_id)} store text.`, compact({ id: args.localization_id, locale: updated.locale, ...attributes }));
  },
});

/**
 * Everything that stops a build from being attached to a version, all at once
 * (Apple answers a bad attach with a bare 409 that names no cause).
 */
function attachProblems(versionDoc: JsonApiDocument, buildDoc?: JsonApiDocument): string[] {
  const version = resourceOf(versionDoc);
  const va = attributesOf(version);
  const problems: string[] = [];
  const stateIssue = editableProblem(versionState(va), 'its build');
  if (stateIssue) problems.push(stateIssue);
  if (!buildDoc) return problems;

  const build = resourceOf(buildDoc);
  const ba = attributesOf(build);
  // The marketing version (1.8.0) and platform of a build live on its side-loaded preReleaseVersion;
  // the build's own "version" is the build number (192).
  const preReleaseId = relatedId(build, 'preReleaseVersion');
  const pre = attributesOf(includedOf(buildDoc, 'preReleaseVersions').find(r => preReleaseId === undefined || r.id === preReleaseId));

  const versionApp = relatedId(version, 'app');
  const buildApp = relatedId(build, 'app');
  if (versionApp && buildApp && versionApp !== buildApp) problems.push(`the build belongs to app ${buildApp}, but the version belongs to app ${versionApp}`);
  if (typeof va.platform === 'string' && typeof pre.platform === 'string' && va.platform !== pre.platform) {
    problems.push(`the build is for ${pre.platform}, but the version is for ${va.platform}`);
  }
  if (typeof ba.processingState === 'string' && ba.processingState !== 'VALID') {
    problems.push(
      ba.processingState === 'PROCESSING'
        ? 'the build is still PROCESSING: wait until it is VALID (asc_list_builds shows it), then try again'
        : `the build is ${ba.processingState}, not VALID: upload a new build`,
    );
  }
  if (ba.expired === true) problems.push('the build has expired and can no longer be attached');
  if (typeof pre.version === 'string' && typeof va.versionString === 'string' && pre.version !== va.versionString) {
    problems.push(`the build is for version ${pre.version}, but this App Store version is ${va.versionString}`);
  }
  return problems;
}

export const setVersionBuild = defineTool({
  name: 'asc_set_version_build',
  title: 'Attach a build to a version',
  group: 'versions',
  description:
    'Choose the build a version ships (the last step before submitting), or remove it with detach: true. The ' +
    'version must not be submitted yet, or be back after a rejection (swapping the build after a rejection and ' +
    'resubmitting works). The build must be VALID, not expired, from the same app, platform and version number. ' +
    'Every problem is reported at once, before anything changes. asc_list_builds lists the builds.',
  inputSchema: {
    version_id: versionIdSchema(),
    build_id: idSchema('The build to attach (asc_list_builds shows build IDs). Leave out with detach: true.').optional(),
    detach: z.boolean().default(false).describe('Remove the attached build instead of setting one (leave out build_id)'),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    if (args.detach && args.build_id) throw new InputError('Pass either build_id (to attach a build) or detach: true (to remove it), not both.');
    if (!args.detach && !args.build_id) throw new InputError('Pass build_id to attach a build, or detach: true to remove the attached one.');

    const client = ctx.getClient();
    // include=app on both reads: Apple leaves the app relationship out otherwise, and the same-app check would never run.
    const versionDoc = await client.get(`/v1/appStoreVersions/${seg(args.version_id)}`, { include: 'app' });
    const buildDoc = args.build_id ? await client.get(`/v1/builds/${seg(args.build_id)}`, { include: 'preReleaseVersion,app' }) : undefined;
    const va = attributesOf(resourceOf(versionDoc));
    const problems = attachProblems(versionDoc, buildDoc);
    if (problems.length) {
      throw new InputError(`Can't ${args.build_id ? 'attach this build to' : 'remove the build from'} ${versionLabel(va, args.version_id)}: ${problems.join('; ')}. Nothing was changed.`);
    }

    await client.request('PATCH', `/v1/appStoreVersions/${seg(args.version_id)}`, {
      body: jsonApiBody('appStoreVersions', { id: args.version_id, relationships: { build: args.build_id ? rel('builds', args.build_id) : null } }),
    });
    if (!args.build_id) return writeResult(`✅ Removed the build from ${versionLabel(va, args.version_id)}. Attach another one before submitting.`);
    const build = buildSummary(resourceOf(buildDoc), args.build_id);
    return writeResult(
      `✅ Build ${String(build.version ?? args.build_id)}${build.uploadedDate ? ` (uploaded ${fmtDate(build.uploadedDate)})` : ''} is now the build ${versionLabel(va, args.version_id)} ships.`,
      build,
    );
  },
});

export const releaseVersion = defineTool({
  name: 'asc_release_version',
  title: 'Release an approved version',
  group: 'versions',
  description:
    'Release a version Apple has approved and that waits for you (PENDING_DEVELOPER_RELEASE): the "Release This ' +
    'Version" button for a MANUAL release. It goes on the App Store for customers, with its phased release if one is ' +
    "set up. This can't be undone: a released version can only be pulled by removing the app from sale. Without " +
    'confirm: true it only previews (state, build, phased release). Resetting the star-rating summary is web-only.',
  inputSchema: {
    version_id: versionIdSchema(),
    ...confirmShape('release the version to customers'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const read = await readVersionWithPhase(client, args.version_id, ['build']);
    const va = attributesOf(read.version);
    const label = versionLabel(va, args.version_id);
    const problem = releaseProblem(versionState(va));
    if (problem) throw new InputError(`Can't release ${label}: ${problem}.`);

    const buildId = relatedId(read.version, 'build');
    const build = buildId ? buildSummary(includedIndex(read.doc, 'builds').get(buildId), buildId) : undefined;
    const phase = read.phased ? describePhase(read.phased) : undefined;
    const phasedLine = phase
      ? `set up (${String(phase.phasedReleaseState)}): automatic updates go out over 7 days (1, 2, 5, 10, 20, 50, 100%); new downloads and manual updates get it at once`
      : 'none: every user with automatic updates gets it at once (asc_create_phased_release first for a 7-day rollout)';

    if (!args.confirm) {
      return previewResult(`Release ${label} to the App Store`, [
        bullets([
          ['Now', `${String(versionState(va))} (approved by Apple, waiting for you)`],
          ['Build that ships', build ? `${String(build.version ?? build.id)}${build.uploadedDate ? `, uploaded ${fmtDate(build.uploadedDate)}` : ''}` : 'unknown'],
          ['Phased release', phasedLine],
        ]),
        '',
        "Releasing can't be undone: a released version can only be pulled by removing the app from sale. " + RATING_RESET_NOTE,
      ]);
    }

    const doc = await client.request('POST', '/v1/appStoreVersionReleaseRequests', {
      body: jsonApiBody('appStoreVersionReleaseRequests', { relationships: { appStoreVersion: rel('appStoreVersions', args.version_id) } }),
    });
    return writeResult(
      [
        `✅ Release requested for ${label}.`,
        '',
        `Apple moves it to READY_FOR_SALE shortly; it can take up to 24 hours to appear in every App Store country. Phased release: ${phasedLine}. ` +
          'Check with asc_get_version.',
      ].join('\n'),
      compact({ release_request_id: resourceOf(doc)?.id, version_id: args.version_id, versionString: va.versionString }),
    );
  },
});

// =============================================================================
// Phased release tools
// =============================================================================

export const getPhasedRelease = defineTool({
  name: 'asc_get_phased_release',
  title: 'Get a version\'s phased release',
  group: 'versions',
  description:
    "Get a version's phased release (a 7-day rollout to users with automatic updates: 1, 2, 5, 10, 20, 50, then " +
    "100%): its state (INACTIVE: starts when the version is released; ACTIVE; PAUSED; COMPLETE), the day, today's " +
    'percentage, the start date and the time paused. The percentage is who is OFFERED the update, not who has it. ' +
    '"No phased release" means the version reaches everyone at once when released.',
  inputSchema: {
    version_id: versionIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const read = await readVersionWithPhase(ctx.getClient(), args.version_id);
    const va = attributesOf(read.version);
    const state = versionState(va);
    const phase = read.phased ? describePhase(read.phased) : null;
    const note = phase
      ? phaseNote(phase.phasedReleaseState, state)
      : 'No phased release: when released, this version is offered to every user at once. Set one up with asc_create_phased_release before releasing.';
    return formatResult(
      args.response_format,
      () =>
        [
          `### Phased release of ${versionLabel(va, args.version_id)}`,
          '',
          bullets([['Version state', state]]),
          ...(phase ? [phaseBullets(phase)] : []),
          '',
          note,
        ].join('\n'),
      () => ({ version_id: args.version_id, versionString: va.versionString, appStoreState: state, phased_release: phase, note }),
    );
  },
});

export const createPhasedRelease = defineTool({
  name: 'asc_create_phased_release',
  title: 'Set up a phased release',
  group: 'versions',
  description:
    'Make a version roll out as a phased release: over 7 days to 1, 2, 5, 10, 20, 50 then 100% of users with ' +
    'automatic updates. It is created INACTIVE and starts by itself when the version is released, so set it up ' +
    'BEFORE release (Apple refuses it on a released version). It only paces automatic updates: anyone can update by ' +
    'hand on day one, and new downloads always get the new version. Control it with asc_update_phased_release.',
  inputSchema: {
    version_id: versionIdSchema(),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const read = await readVersionWithPhase(client, args.version_id);
    const va = attributesOf(read.version);
    const label = versionLabel(va, args.version_id);
    const state = versionState(va);
    if (read.phased) {
      const phase = describePhase(read.phased);
      throw new InputError(`${label} already has a phased release (${String(phase.phasedReleaseState ?? 'unknown')}). asc_get_phased_release shows it; asc_update_phased_release changes it.`);
    }
    if (state && RELEASED_STATES.includes(state)) {
      throw new InputError(`Can't phase ${label}: it is ${state}, already released. A phased release has to be set up before the version goes out.`);
    }
    const doc = await client.request('POST', '/v1/appStoreVersionPhasedReleases', {
      body: jsonApiBody('appStoreVersionPhasedReleases', {
        attributes: { phasedReleaseState: 'INACTIVE' },
        relationships: { appStoreVersion: rel('appStoreVersions', args.version_id) },
      }),
    });
    const created = flatten(resourceOf(doc));
    return writeResult(`✅ ${label} will roll out as a phased release. ${phaseNote('INACTIVE', state)}`, compact({ id: created.id, phasedReleaseState: created.phasedReleaseState ?? 'INACTIVE', version_id: args.version_id }));
  },
});

/** Which phased release states pausing and resuming start from and lead to. */
const PHASE_ACTIONS = {
  PAUSE: { to: 'PAUSED', from: ['ACTIVE'] },
  RESUME: { to: 'ACTIVE', from: ['PAUSED'] },
} as const;

export const updatePhasedRelease = defineTool({
  name: 'asc_update_phased_release',
  title: 'Pause or resume a phased release',
  group: 'versions',
  description:
    "Pause or resume a version's running phased release (finds it from the version ID). PAUSE (from ACTIVE): " +
    `${PAUSE_NOTE} RESUME (from PAUSED) continues the 7-day schedule where it stopped. Asking for the state it is ` +
    'already in changes nothing. To give the update to everyone now, use asc_release_to_all_users.',
  inputSchema: {
    version_id: versionIdSchema(),
    action: z.enum(['PAUSE', 'RESUME']).describe('PAUSE an active rollout, or RESUME a paused one'),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const read = await readVersionWithPhase(client, args.version_id);
    const va = attributesOf(read.version);
    const label = versionLabel(va, args.version_id);
    const phased = requirePhase(read, args.version_id);
    const rule = PHASE_ACTIONS[args.action];
    const from = attributesOf(phased).phasedReleaseState;
    if (from === rule.to) return textResult(`The phased release of ${label} is already ${rule.to}: nothing was changed.`);
    if (typeof from === 'string' && !(rule.from as readonly string[]).includes(from)) {
      throw new InputError(`Can't ${args.action} the phased release of ${label}: it is ${from}, and ${args.action} only applies to ${orList([...rule.from])}. ${phaseNote(from, versionState(va))}`);
    }
    const doc = await client.request('PATCH', `/v1/appStoreVersionPhasedReleases/${seg(phased.id)}`, {
      body: jsonApiBody('appStoreVersionPhasedReleases', { id: phased.id, attributes: { phasedReleaseState: rule.to } }),
    });
    const after = resourceOf(doc);
    const phase = describePhase(after ?? { ...phased, attributes: { ...attributesOf(phased), phasedReleaseState: rule.to } });
    return writeResult(`✅ The phased release of ${label} is now ${rule.to} (was ${String(from ?? 'unknown')}). ${phaseNote(rule.to, versionState(va))}`, phase);
  },
});

export const releaseToAllUsers = defineTool({
  name: 'asc_release_to_all_users',
  title: 'Release a phased rollout to all users',
  group: 'versions',
  description:
    'End a running (or paused) phased release early: every user with automatic updates is offered the version now, ' +
    'like the "Release to All Users" button. Use it when the rollout looks healthy and you don\'t want to wait the ' +
    "7 days. It can't be undone. Without confirm: true it only previews (day, percentage, state). To slow down " +
    'instead, pause with asc_update_phased_release.',
  inputSchema: {
    version_id: versionIdSchema(),
    ...confirmShape('offer the update to every user now'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const read = await readVersionWithPhase(client, args.version_id);
    const va = attributesOf(read.version);
    const label = versionLabel(va, args.version_id);
    const phased = requirePhase(read, args.version_id);
    const phase = describePhase(phased);
    const from = phase.phasedReleaseState;
    if (from === 'COMPLETE') return textResult(`The phased release of ${label} is already COMPLETE: everyone has been offered it. Nothing was changed.`);
    if (from !== 'ACTIVE' && from !== 'PAUSED') {
      throw new InputError(`Can't release ${label} to all users: its phased release is ${String(from ?? 'in an unknown state')}, not ACTIVE or PAUSED. ${phaseNote(from, versionState(va))}`);
    }

    if (!args.confirm) {
      return previewResult(`Release ${label} to all users now`, [
        phaseBullets(phase),
        '',
        "Every user with automatic updates will be offered this version now, instead of over the rest of the 7 days. This can't be undone.",
      ]);
    }

    const doc = await client.request('PATCH', `/v1/appStoreVersionPhasedReleases/${seg(phased.id)}`, {
      body: jsonApiBody('appStoreVersionPhasedReleases', { id: phased.id, attributes: { phasedReleaseState: 'COMPLETE' } }),
    });
    const after = resourceOf(doc);
    return writeResult(
      `✅ ${label} is now offered to every user with automatic updates (the phased release was ${String(from)}, now COMPLETE).`,
      describePhase(after ?? { ...phased, attributes: { ...attributesOf(phased), phasedReleaseState: 'COMPLETE' } }),
    );
  },
});

export const versionTools = [
  listVersions,
  getVersion,
  createVersion,
  updateVersion,
  listVersionLocalizations,
  getVersionLocalization,
  createVersionLocalization,
  updateVersionLocalization,
  setVersionBuild,
  releaseVersion,
  getPhasedRelease,
  createPhasedRelease,
  updatePhasedRelease,
  releaseToAllUsers,
];
