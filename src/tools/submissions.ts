/**
 * App Review submissions: what is with Apple, sending a version (or items
 * without a version) to App Review, taking things back off a draft,
 * withdrawing a submission, and the App Review contact details.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/submissions.ts and
 * src/tools/reviewdetails.ts, MIT; see NOTICE). Which asset pack versions go
 * with a version submit is decided in builds.ts (readAssetPacks /
 * planAssetPacks, shared with asc_list_asset_packs); library assets are read
 * with media.ts (fetchLibraryAsset / isProcessed).
 *
 * How App Review submissions work (Apple's "reviewSubmissions"):
 *   - A submission is a basket per app and platform. It starts as a DRAFT
 *     (state READY_FOR_REVIEW), items are added to it (the app version, in-app
 *     purchases, asset packs...), then it is handed to Apple (submitted: true)
 *     and becomes WAITING_FOR_REVIEW, then IN_REVIEW.
 *   - Apple checks everything a version needs only when the version is ADDED
 *     to a submission; a refusal at that step lists every missing piece.
 *   - If Apple rejects something, the submission comes back as
 *     UNRESOLVED_ISSUES. That is NOT a reason to cancel it: the rejected item
 *     is resolved and the SAME submission is sent back, which keeps its place
 *     in the queue (asc_submit_version_for_review does this).
 *
 * Changes from mgcrea:
 *   - mgcrea's dryRun staged the version (it created a draft and added the
 *     version). Here the preview (no confirm) only READS: it runs the same
 *     checks and says what would happen, and nothing is written.
 *   - Writes are never retried. In the multi-step submits, a step whose answer
 *     was lost (outcome unknown) or that Apple refused says what earlier steps
 *     already did and what to check.
 *   - No config file: the App Review contact comes from the tool's arguments
 *     only, and the demo account password is never repeated back.
 *   - Every ID in a URL path is encoded with seg().
 */

import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { seg, type AscClient } from '../apple/client.js';
import { AscError, InputError } from '../apple/errors.js';
import {
  attributesOf,
  compact,
  flatten,
  includedIndex,
  includedOf,
  relatedId,
  relatedIds,
  resourceOf,
  resourcesOf,
  type JsonApiDocument,
  type JsonApiResource,
  type Rec,
} from '../apple/jsonapi.js';
import { bullets, fmtDate, plural } from '../utils/format.js';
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
  listText,
  pageTokenSchema,
  platformSchema,
  previewResult,
  READ_ONLY,
  rel,
  requireSomething,
  resolveApp,
  resourceResult,
  responseFormatSchema,
  textResult,
  UPDATE,
  writeResult,
} from './shared.js';
import { planAssetPacks, readAssetPacks, type AssetPack, type AssetPackPlan } from './builds.js';
import { fetchLibraryAsset, isProcessed } from './media.js';

// =============================================================================
// States and item kinds
// =============================================================================

/** Every state a review submission can be in (for the list filter). */
const SUBMISSION_STATES = ['READY_FOR_REVIEW', 'WAITING_FOR_REVIEW', 'IN_REVIEW', 'UNRESOLVED_ISSUES', 'CANCELING', 'COMPLETING', 'COMPLETE'] as const;

/** A draft: not handed to Apple yet. There is at most one per app and platform. */
const DRAFT_STATE = 'READY_FOR_REVIEW';
/** States that mean the submission is with Apple. */
const IN_FLIGHT_STATES = ['WAITING_FOR_REVIEW', 'IN_REVIEW', 'CANCELING', 'COMPLETING'];
/** Apple reviewed it and handed it back. It is the developer's again: fix it and send it back, don't cancel it. */
const RETURNED_STATE = 'UNRESOLVED_ISSUES';
/** The state of the item Apple turned down, inside a returned submission. */
const REJECTED_ITEM_STATE = 'REJECTED';
/**
 * A VERSION that has been added to a submission. Apple uses the same word for a
 * draft submission and for a staged version; this one is read off the version.
 */
const STAGED_VERSION_STATE = 'READY_FOR_REVIEW';
/** Version states Apple still accepts into a review submission. */
const SUBMITTABLE_STATES = ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED'];
/** Submission states a cancel works in (a draft was never with Apple; a returned one must not be cancelled). */
const CANCELLABLE_STATES = ['WAITING_FOR_REVIEW', 'IN_REVIEW'];

/**
 * Everything a review submission item can be, one relationship per kind. An
 * item fills exactly one of them, so asking Apple to include all of them is
 * what says WHAT each item is. The old v1 experiment kind is left out: Apple
 * answers 400 to an include naming both experiment kinds.
 */
const ITEM_KINDS = [
  'appStoreVersion',
  'inAppPurchaseVersion',
  'subscriptionVersion',
  'subscriptionGroupVersion',
  'appEvent',
  'appCustomProductPageVersion',
  'appStoreVersionExperimentV2',
  'appAssetLibraryImage',
  'appAssetLibraryVideo',
  'retentionMessageVersion',
  'backgroundAssetVersion',
  'gameCenterAchievementVersion',
  'gameCenterActivityVersion',
  'gameCenterChallengeVersion',
  'gameCenterLeaderboardSetVersion',
  'gameCenterLeaderboardVersion',
] as const;

/** Plain-English names of the item kinds. */
const KIND_LABELS: Record<string, string> = {
  appStoreVersion: 'app version',
  inAppPurchaseVersion: 'in-app purchase',
  subscriptionVersion: 'subscription',
  subscriptionGroupVersion: 'subscription group',
  appEvent: 'in-app event',
  appCustomProductPageVersion: 'custom product page',
  appStoreVersionExperimentV2: 'product page test',
  appAssetLibraryImage: 'library image',
  appAssetLibraryVideo: 'library video',
  retentionMessageVersion: 'retention message',
  backgroundAssetVersion: 'asset pack',
  gameCenterAchievementVersion: 'Game Center achievement',
  gameCenterActivityVersion: 'Game Center activity',
  gameCenterChallengeVersion: 'Game Center challenge',
  gameCenterLeaderboardSetVersion: 'Game Center leaderboard set',
  gameCenterLeaderboardVersion: 'Game Center leaderboard',
};

/** How many submissions' items are read at once (politeness towards Apple's rate limit). */
const ITEM_READ_CONCURRENCY = 5;

const WEB_UI = 'App Store Connect\'s "Add for Review" panel on the version page';

// =============================================================================
// Submission items
// =============================================================================

export interface ItemSummary {
  id: string;
  state?: string;
  /** What the item is (one of ITEM_KINDS), when Apple named it. */
  kind?: string;
  /** The ID of the thing under review (the version, the in-app purchase...). */
  target_id?: string;
  /** Apple's internal kind number, decoded from the item ID, when Apple named no relationship. */
  kind_code?: number;
}

/**
 * An item ID is base64 of "<submission ID>|<kind number>|<target ID>". That is
 * not a documented format, so it is only a fallback for an item whose
 * relationship Apple did not return, and the number is never mapped to a name.
 */
function decodeItemId(id: string): { kind_code: number; target_id: string } | undefined {
  const match = /^[^|]+\|(\d+)\|(.+)$/.exec(Buffer.from(id, 'base64').toString('utf8'));
  return match ? { kind_code: Number(match[1]), target_id: match[2] } : undefined;
}

function summarizeItem(item: JsonApiResource): ItemSummary {
  const kind = ITEM_KINDS.find(name => relatedId(item, name) !== undefined);
  const state = attributesOf(item).state;
  return {
    id: item.id,
    ...(typeof state === 'string' ? { state } : {}),
    ...(kind ? { kind, target_id: relatedId(item, kind) } : (decodeItemId(item.id) ?? {})),
  };
}

/** "in-app purchase REJECTED" */
function itemText(item: ItemSummary): string {
  const what = item.kind ? (KIND_LABELS[item.kind] ?? item.kind) : item.kind_code !== undefined ? `item of kind #${item.kind_code}` : 'item';
  return item.state ? `${what} ${item.state}` : what;
}

/**
 * One submission's items, each saying what it is. Asks Apple to include every
 * kind; if Apple refuses that include, falls back to IDs and states.
 */
async function readItems(client: AscClient, submissionId: string): Promise<ItemSummary[]> {
  const path = `/v1/reviewSubmissions/${seg(submissionId)}/items`;
  try {
    return resourcesOf(await client.get(path, { include: ITEM_KINDS.join(','), limit: 50 })).map(summarizeItem);
  } catch (error) {
    if (!(error instanceof AscError)) throw error;
    return resourcesOf(await client.get(path, { limit: 50 })).map(summarizeItem);
  }
}

/**
 * The items of every listed submission that has any. One extra request per
 * such submission; a submission whose items can't be read keeps the id and
 * state Apple side-loaded and is named in `failed`.
 */
async function itemDetails(client: AscClient, submissions: JsonApiResource[]): Promise<{ details: Map<string, ItemSummary[]>; failed: string[] }> {
  const withItems = submissions.filter(s => relatedIds(s, 'items').length > 0);
  const details = new Map<string, ItemSummary[]>();
  const failed: string[] = [];
  for (let i = 0; i < withItems.length; i += ITEM_READ_CONCURRENCY) {
    await Promise.all(
      withItems.slice(i, i + ITEM_READ_CONCURRENCY).map(async submission => {
        try {
          details.set(submission.id, await readItems(client, submission.id));
        } catch (error) {
          if (!(error instanceof AscError)) throw error;
          failed.push(submission.id);
        }
      }),
    );
  }
  return { details, failed };
}

/**
 * Whether a submission holds a version. The items decide when every one of
 * them is known: Apple links even a version-free submission to the app's live
 * version through appStoreVersionForReview, so that link alone proves nothing.
 */
function holdsVersion(submission: JsonApiResource, items: ItemSummary[]): boolean {
  if (items.some(item => item.kind === 'appStoreVersion')) return true;
  if (items.length > 0 && items.every(item => item.kind !== undefined)) return false;
  return relatedId(submission, 'appStoreVersionForReview') !== undefined;
}

/** A submission of items only (no version): library assets, a test, a custom product page, an event. */
function isItemOnly(submission: JsonApiResource, items: ItemSummary[]): boolean {
  return items.length > 0 && items.every(item => item.kind !== undefined) && !holdsVersion(submission, items);
}

/** Whether this version is already an item of the submission (from an items response with include=appStoreVersion). */
function containsVersion(itemsDoc: unknown, versionId: string): boolean {
  if (resourcesOf(itemsDoc).some(item => relatedId(item, 'appStoreVersion') === versionId)) return true;
  return includedOf(itemsDoc, 'appStoreVersions').some(version => version.id === versionId);
}

/**
 * The ID of the item carrying this version, read off the item's own
 * relationship only: deleting a guessed item could pull somebody else's
 * in-app purchase out of review.
 */
function findVersionItemId(itemsDoc: unknown, versionId: string): string | undefined {
  return resourcesOf(itemsDoc).find(item => relatedId(item, 'appStoreVersion') === versionId)?.id;
}

/** How an item a cancel removes can be put back. */
function restoreOf(kind: string | undefined): { restored_by: 'tool' | 'by hand'; how: string } {
  switch (kind) {
    case 'appStoreVersion':
      return { restored_by: 'tool', how: 'asc_submit_version_for_review' };
    case 'backgroundAssetVersion':
      return { restored_by: 'tool', how: 'asc_submit_version_for_review (it re-adds pending asset packs)' };
    case 'appAssetLibraryImage':
    case 'appAssetLibraryVideo':
    case 'appStoreVersionExperimentV2':
    case 'appCustomProductPageVersion':
    case 'appEvent':
      return { restored_by: 'tool', how: 'asc_submit_items_for_review (once the app has an approved version)' };
    case 'inAppPurchaseVersion':
      return {
        restored_by: 'by hand',
        how: `${WEB_UI} (an app's first in-app purchase can only go back that way; a later one can also be submitted on its own with asc_submit_in_app_purchase_for_review)`,
      };
    case undefined:
      return { restored_by: 'by hand', how: `${WEB_UI}: Apple did not say what this item is` };
    default:
      return { restored_by: 'by hand', how: `${WEB_UI}: this server has no tool that adds a ${KIND_LABELS[kind] ?? kind} to a submission` };
  }
}

// =============================================================================
// Multi-step writes
// =============================================================================

/**
 * Run one write of a multi-step change. Nothing is retried. If it fails, the
 * error says what earlier steps already did (`done`), or, when Apple's answer
 * was lost, what to check before trying again (`ifUnknown`).
 */
async function writeStep<T>(run: () => Promise<T>, notes: { done?: string; ifUnknown: string }): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof AscError)) throw error;
    const extra = error.kind === 'outcome_unknown' ? notes.ifUnknown : notes.done;
    if (!extra) throw error;
    throw new AscError(error.kind, `${error.message} ${extra}`, error.status, error.appleErrors);
  }
}

/** Create an empty draft submission for an app and platform. */
async function createDraft(client: AscClient, appId: string, platform: string): Promise<string> {
  const doc = await writeStep(
    () =>
      client.request('POST', '/v1/reviewSubmissions', {
        body: jsonApiBody('reviewSubmissions', { attributes: { platform }, relationships: { app: rel('apps', appId) } }),
      }),
    {
      ifUnknown:
        'Nothing was sent to App Review. It is unclear whether a draft submission was created: asc_list_review_submissions ' +
        `shows it (state READY_FOR_REVIEW, ${platform}). Calling this tool again reuses that draft.`,
    },
  );
  const id = resourceOf(doc)?.id;
  if (!id) throw new AscError('upstream', 'Apple created a review submission but did not say its ID. Check asc_list_review_submissions.');
  return id;
}

/** Hand a draft (or a returned submission) to Apple: submitted = true. */
function sendSubmission(client: AscClient, submissionId: string, notes: { done?: string; ifUnknown: string }): Promise<JsonApiDocument | undefined> {
  return writeStep(
    () =>
      client.request('PATCH', `/v1/reviewSubmissions/${seg(submissionId)}`, {
        body: jsonApiBody('reviewSubmissions', { id: submissionId, attributes: { submitted: true } }),
      }),
    notes,
  );
}

// =============================================================================
// Versions
// =============================================================================

interface VersionInfo {
  id: string;
  appId?: string;
  appName?: string;
  platform?: string;
  versionString?: string;
  state: string;
  buildId?: string;
  buildNumber?: string;
  /** "version 1.2 (IOS) of Example App" */
  label: string;
}

/** Read a version with its app and build (Apple only sends the app relationship when asked). */
async function readVersion(client: AscClient, versionId: string): Promise<VersionInfo> {
  const doc = await client.get(`/v1/appStoreVersions/${seg(versionId)}`, { include: 'app,build' });
  const version = resourceOf(doc);
  if (!version) throw new AscError('upstream', `App Store Connect returned no version for the ID ${versionId}.`);
  const a = attributesOf(version);
  const appId = relatedId(version, 'app');
  const buildId = relatedId(version, 'build');
  const appName = attributesOf(appId ? includedIndex(doc, 'apps').get(appId) : undefined).name;
  const buildNumber = attributesOf(buildId ? includedIndex(doc, 'builds').get(buildId) : undefined).version;
  const versionString = typeof a.versionString === 'string' ? a.versionString : undefined;
  const platform = typeof a.platform === 'string' ? a.platform : undefined;
  return {
    id: version.id,
    appId,
    appName: typeof appName === 'string' ? appName : undefined,
    platform,
    versionString,
    state: String(a.appStoreState ?? a.appVersionState ?? ''),
    buildId,
    buildNumber: typeof buildNumber === 'string' ? buildNumber : undefined,
    label: `version ${versionString ?? versionId}${platform ? ` (${platform})` : ''}${typeof appName === 'string' ? ` of ${appName}` : ''}`,
  };
}

/**
 * Every reason a version can't be submitted, all at once (Apple's own answer
 * names no cause). Returns the app and platform when it can be.
 */
/** Version states that mean Apple already approved it: changes need a new version. */
const APPROVED_VERSION_STATES = [
  'ACCEPTED',
  'PENDING_APPLE_RELEASE',
  'PENDING_DEVELOPER_RELEASE',
  'PROCESSING_FOR_APP_STORE',
  'PROCESSING_FOR_DISTRIBUTION',
  'READY_FOR_SALE',
  'READY_FOR_DISTRIBUTION',
  'REPLACED_WITH_NEW_VERSION',
];

/** Why a version in this state can't be submitted, in plain words. */
function stateHint(state: string): string {
  // Versions use the same state names as submissions while they are with Apple.
  if (state === STAGED_VERSION_STATE || IN_FLIGHT_STATES.includes(state) || state === 'WAITING_FOR_EXPORT_COMPLIANCE') {
    return ' (it is already on a submission: asc_list_review_submissions shows which)';
  }
  if (state === 'INVALID_BINARY') return ' (Apple found a problem with its build: attach a new build first)';
  if (APPROVED_VERSION_STATES.includes(state)) return ' (Apple already approved it: changes need a new version)';
  return '';
}

function assertSubmittable(info: VersionInfo): { appId: string; platform: string } {
  const problems: string[] = [];
  if (info.state && !SUBMITTABLE_STATES.includes(info.state)) {
    problems.push(`it is ${info.state}; only versions in ${listText(SUBMITTABLE_STATES)} can be submitted${stateHint(info.state)}`);
  }
  if (!info.buildId) problems.push('no build is attached (attach one with asc_set_version_build)');
  if (!info.appId) problems.push('Apple did not say which app it belongs to (a problem in this server, not in App Store Connect)');
  if (!info.platform) problems.push('Apple did not say its platform');
  if (problems.length) throw new InputError(`Can't submit ${info.label}: ${problems.join('; ')}. Nothing was changed.`);
  return { appId: info.appId!, platform: info.platform! };
}

/**
 * The app's own DRAFT that already holds this version, if any: a submit that
 * stopped half-way, or a version added in App Store Connect's web page. Checked
 * before assertSubmittable, which refuses a staged (READY_FOR_REVIEW) version
 * and would otherwise make the half-finished submit impossible to finish here.
 */
async function findStaged(client: AscClient, info: VersionInfo): Promise<{ submissionId: string; itemId?: string } | undefined> {
  if (info.state !== STAGED_VERSION_STATE || !info.appId || !info.platform) return undefined;
  const drafts = resourcesOf(
    await client.get(`/v1/apps/${seg(info.appId)}/reviewSubmissions`, { 'filter[platform]': info.platform, 'filter[state]': DRAFT_STATE, limit: 10 }),
  );
  for (const draft of drafts) {
    const items = await client.get(`/v1/reviewSubmissions/${seg(draft.id)}/items`, { include: 'appStoreVersion', limit: 50 });
    if (containsVersion(items, info.id)) return { submissionId: draft.id, itemId: findVersionItemId(items, info.id) };
  }
  return undefined;
}

/**
 * The app's RETURNED submission (UNRESOLVED_ISSUES) whose version item was
 * already resolved elsewhere (a Resolution Center reply, the web page, or a
 * submit that stopped half-way), leaving the version READY_FOR_REVIEW inside it.
 * Positive evidence only: the submission must name this version.
 */
async function findResolvedInReturned(client: AscClient, info: VersionInfo): Promise<string | undefined> {
  if (info.state !== STAGED_VERSION_STATE || !info.appId || !info.platform) return undefined;
  const returned = resourcesOf(
    await client.get(`/v1/apps/${seg(info.appId)}/reviewSubmissions`, {
      'filter[platform]': info.platform,
      'filter[state]': RETURNED_STATE,
      include: 'appStoreVersionForReview',
      limit: 10,
    }),
  );
  for (const submission of returned) {
    if (relatedId(submission, 'appStoreVersionForReview') === info.id) return submission.id;
    const items = await client.get(`/v1/reviewSubmissions/${seg(submission.id)}/items`, { include: 'appStoreVersion', limit: 50 });
    if (containsVersion(items, info.id)) return submission.id;
  }
  return undefined;
}

interface ResubmitPlan {
  submissionId: string;
  /** Items Apple rejected, to be marked resolved before sending the submission back. */
  rejectedItemIds: string[];
  itemCount: number;
}

/**
 * Read a returned submission and plan sending it back. With verifyHoldsVersion,
 * refuse unless the version is provably one of its items (a returned
 * submission can hold only an in-app purchase).
 */
async function planResubmit(client: AscClient, submissionId: string, info: VersionInfo, verifyHoldsVersion: boolean): Promise<ResubmitPlan> {
  const itemsDoc = await client.get(`/v1/reviewSubmissions/${seg(submissionId)}/items`, { include: 'appStoreVersion', limit: 50 });
  const items = resourcesOf(itemsDoc);
  if (verifyHoldsVersion && !containsVersion(itemsDoc, info.id)) {
    throw new InputError(
      `The rejected review submission ${submissionId} does not hold ${info.label} (none of its ${plural(items.length, 'item')} ` +
        'is this version), so sending it back would not send this version. Add the version to that submission in App Store ' +
        'Connect, then try again. Nothing was changed.',
    );
  }
  // Only the rejected items are touched; the others go back as they are, so an
  // in-app purchase Apple had already started reviewing keeps its review.
  const rejectedItemIds = items.filter(item => attributesOf(item).state === REJECTED_ITEM_STATE).map(item => item.id);
  return { submissionId, rejectedItemIds, itemCount: items.length };
}

/** Mark the rejected items resolved, then send the same submission back to Apple. */
async function runResubmit(client: AscClient, plan: ResubmitPlan, info: VersionInfo): Promise<JsonApiDocument | undefined> {
  const resolved: string[] = [];
  for (const itemId of plan.rejectedItemIds) {
    await writeStep(
      () =>
        client.request('PATCH', `/v1/reviewSubmissionItems/${seg(itemId)}`, {
          body: jsonApiBody('reviewSubmissionItems', { id: itemId, attributes: { resolved: true } }),
        }),
      {
        done: `Nothing was sent back to App Review.${resolved.length ? ` Items already marked resolved: ${resolved.join(', ')}.` : ''}`,
        ifUnknown:
          `It is unclear whether item ${itemId} was marked resolved; nothing was sent back to App Review yet. Calling this ` +
          'tool again with confirm: true continues from where it stopped.',
      },
    );
    resolved.push(itemId);
  }
  return sendSubmission(client, plan.submissionId, {
    done: `The rejected items are marked resolved, but submission ${plan.submissionId} was NOT sent back to App Review.`,
    ifUnknown:
      `It is unclear whether submission ${plan.submissionId} was sent back. Check asc_list_review_submissions: WAITING_FOR_REVIEW ` +
      `means it went through; UNRESOLVED_ISSUES means it did not, and calling this tool again with confirm: true for ${info.label} sends it.`,
  });
}

// =============================================================================
// Asset packs (Apple-hosted Background Assets)
// =============================================================================
//
// An asset pack version reaches the App Store only as an item of the app's
// review submission, and nothing else adds it: a version submitted alone goes
// to review without the packs it downloads (exactly what a cancel-then-resubmit
// leaves behind). So a version submit also adds the newest processed version of
// each pack that still needs review.

/**
 * One asset pack version's plan, as this tool reports it (snake_case). The rules
 * themselves (newest version per language, processed, release state that can
 * still go to review) live in builds.ts, next to asc_list_asset_packs, so the
 * two tools can't disagree.
 */
export interface PackPlan {
  background_asset_id: string;
  asset_pack_identifier?: unknown;
  version_id?: string;
  version?: unknown;
  locale?: unknown;
  state?: unknown;
  app_store_release_state?: unknown;
  action: 'add' | 'already_on_submission' | 'not_added';
  reason?: string;
}

const PACK_ACTIONS: Record<AssetPackPlan['action'], PackPlan['action']> = {
  add: 'add',
  alreadyOnSubmission: 'already_on_submission',
  notAdded: 'not_added',
};

function toPackPlan(plan: AssetPackPlan): PackPlan {
  return {
    background_asset_id: plan.backgroundAssetId,
    ...compact({
      asset_pack_identifier: plan.assetPackIdentifier,
      version_id: plan.versionId,
      version: plan.version,
      locale: plan.locale,
      state: plan.state,
      app_store_release_state: plan.appStoreReleaseState,
      reason: plan.reason,
    }),
    action: PACK_ACTIONS[plan.action],
  };
}
interface PackStep {
  plans: PackPlan[];
  /** include_asset_packs was false. */
  skipped?: boolean;
  /** The packs couldn't be read: none are added, and the person is told. */
  readError?: string;
}

/** Plan the asset packs of a version submit (reads only). */
async function planPackStep(client: AscClient, opts: { appId: string; platform: string; submissionId?: string; include: boolean }): Promise<PackStep> {
  if (!opts.include) return { plans: [], skipped: true };
  let packs: AssetPack[];
  try {
    packs = (await readAssetPacks(client, opts.appId, { platform: opts.platform })).packs;
  } catch (error) {
    if (!(error instanceof AscError)) throw error;
    return { plans: [], readError: error.message };
  }
  if (!packs.length) return { plans: [] };
  const onSubmission = new Set<string>();
  if (opts.submissionId) {
    const items = await client.get(`/v1/reviewSubmissions/${seg(opts.submissionId)}/items`, { include: 'backgroundAssetVersion', limit: 50 });
    for (const item of resourcesOf(items)) {
      const id = relatedId(item, 'backgroundAssetVersion');
      if (id) onSubmission.add(id);
    }
  }
  return { plans: planAssetPacks(packs, onSubmission).map(toPackPlan) };
}

/** Add the planned pack versions to a submission. Stops (without submitting) at the first refusal. */
async function addPacks(client: AscClient, submissionId: string, step: PackStep, staged: string): Promise<string[]> {
  const added: string[] = [];
  for (const plan of step.plans) {
    if (plan.action !== 'add' || !plan.version_id) continue;
    const versionId = plan.version_id;
    const name = `asset pack ${String(plan.asset_pack_identifier ?? plan.background_asset_id)} (version ${String(plan.version ?? versionId)})`;
    const already = added.length ? ` Asset pack versions already added: ${added.join(', ')}.` : '';
    await writeStep(
      () =>
        client.request('POST', '/v1/reviewSubmissionItems', {
          body: jsonApiBody('reviewSubmissionItems', {
            relationships: { reviewSubmission: rel('reviewSubmissions', submissionId), backgroundAssetVersion: rel('backgroundAssetVersions', versionId) },
          }),
        }),
      {
        done:
          `Apple refused ${name}, so submission ${submissionId} was NOT sent to App Review. ${staged}${already} Call again with ` +
          `confirm: true to retry, pass include_asset_packs: false to submit without the remaining packs, or add them in ${WEB_UI}.`,
        ifUnknown:
          `It is unclear whether ${name} was added; submission ${submissionId} was NOT sent to App Review. ${staged}${already} ` +
          'Check asc_list_review_submissions before calling again.',
      },
    );
    added.push(versionId);
  }
  return added;
}

/** Lines describing the asset-pack step, for a preview or a result. */
function packLines(step: PackStep, done: boolean): string[] {
  if (step.skipped) return ['- **Asset packs:** not included (include_asset_packs is false).'];
  if (step.readError) return [`- **Asset packs:** ⚠️ couldn't read this app's asset packs, so none ${done ? 'were' : 'will be'} added (${step.readError}). If the app ships Apple-hosted asset packs, check them and add them in ${WEB_UI}.`];
  if (!step.plans.length) return [];
  const lines = ['- **Asset packs:**'];
  for (const plan of step.plans) {
    const name = `${String(plan.asset_pack_identifier ?? plan.background_asset_id)}${plan.version !== undefined ? ` version ${String(plan.version)}` : ''}${plan.locale ? ` (${String(plan.locale)})` : ''}`;
    const what =
      plan.action === 'add' ? (done ? 'added' : 'will be added') : plan.action === 'already_on_submission' ? 'already on the submission' : `not added: ${plan.reason ?? 'not addable'}`;
    lines.push(`  - ${name}: ${what}`);
  }
  if (step.plans.some(p => p.action === 'not_added')) lines.push(`  - A pack that must ship with this release but wasn't added can be added in ${WEB_UI}.`);
  return lines;
}

// =============================================================================
// Item-only submissions (no version)
// =============================================================================
//
// Once an app has an approved version, Apple reviews library assets, product
// page optimization tests, custom product page versions and in-app events
// without a version, in a submission of their own. Apple allows one such
// submission per platform under review at a time, beside one with a version.

/** The kinds this server submits without a version: relationship name → resource type. */
const ITEM_ONLY_KINDS = {
  appAssetLibraryImage: 'appAssetLibraryImages',
  appAssetLibraryVideo: 'appAssetLibraryVideos',
  appStoreVersionExperimentV2: 'appStoreVersionExperiments',
  appCustomProductPageVersion: 'appCustomProductPageVersions',
  appEvent: 'appEvents',
} as const;
type ItemOnlyKind = keyof typeof ITEM_ONLY_KINDS;

/** Library asset and test states that can still go to review (or are already staged for it). */
const SUBMITTABLE_ITEM_STATES = new Set(['PREPARE_FOR_SUBMISSION', 'REJECTED', 'READY_FOR_REVIEW']);

interface PlannedItem {
  kind: ItemOnlyKind;
  id: string;
  note?: string;
}

interface ItemOutcome extends PlannedItem {
  action: 'added' | 'already_on_submission' | 'skipped' | 'refused' | 'unclear' | 'not_attempted';
  reason?: string;
}

/**
 * Read each named item and decide, before anything is created, whether it can
 * go to review on its own. Every problem is collected, so three bad IDs are
 * reported in one answer.
 */
async function planItems(
  client: AscClient,
  args: { platform: string; asset_ids?: string[]; experiment_ids?: string[]; custom_product_page_version_ids?: string[]; app_event_ids?: string[] },
): Promise<{ planned: PlannedItem[]; skipped: ItemOutcome[] }> {
  const planned: PlannedItem[] = [];
  const skipped: ItemOutcome[] = [];
  const problems: string[] = [];

  for (const id of args.asset_ids ?? []) {
    const { kind, resource: asset } = await fetchLibraryAsset(client, id);
    const a = attributesOf(asset);
    const itemKind: ItemOnlyKind = kind === 'image' ? 'appAssetLibraryImage' : 'appAssetLibraryVideo';
    const state = String(a.state ?? '');
    if (state === 'APPROVED') {
      skipped.push({ kind: itemKind, id, action: 'skipped', reason: 'already APPROVED' });
      continue;
    }
    if (!isProcessed(kind, a)) {
      problems.push(`asset ${id} is still being processed (state ${state || 'unknown'}): wait for it first`);
      continue;
    }
    if (!SUBMITTABLE_ITEM_STATES.has(state)) {
      problems.push(`asset ${id} is ${state}, which Apple doesn't take for review`);
      continue;
    }
    const type = kind === 'image' ? 'appAssetLibraryImages' : 'appAssetLibraryVideos';
    const placements = resourcesOf(await client.get(`/v1/${type}/${seg(id)}/placements`, { limit: 5 }));
    if (placements.length) {
      // Apple reviews a placed asset together with what it is placed on, never alone.
      problems.push(
        `asset ${id} is placed (${placements.map(p => p.id).join(', ')}): Apple reviews a placed asset with what it sits on ` +
          '(a version, test, custom product page or event), never on its own, so submit that instead',
      );
      continue;
    }
    planned.push({ kind: itemKind, id });
  }

  for (const id of args.experiment_ids ?? []) {
    const a = attributesOf(resourceOf(await client.get(`/v2/appStoreVersionExperiments/${seg(id)}`)));
    const state = String(a.state ?? '');
    if (a.platform !== undefined && a.platform !== args.platform) problems.push(`test ${id} is on ${String(a.platform)}, not ${args.platform}`);
    else if (!SUBMITTABLE_ITEM_STATES.has(state)) problems.push(`test ${id} is ${state || 'in an unknown state'}, which Apple doesn't take for review`);
    else {
      planned.push({
        kind: 'appStoreVersionExperimentV2',
        id,
        ...(a.reviewRequired === false ? { note: 'Apple marks this test as not needing review: if Apple refuses it here, start it from the experiments tools instead.' } : {}),
      });
    }
  }

  // Custom product page versions and in-app events are passed through as given.
  for (const id of args.custom_product_page_version_ids ?? []) planned.push({ kind: 'appCustomProductPageVersion', id });
  for (const id of args.app_event_ids ?? []) planned.push({ kind: 'appEvent', id });

  if (problems.length) throw new InputError(`Nothing was created or submitted: ${problems.join('; ')}.`);
  return { planned, skipped };
}

/**
 * The app's open submissions on this platform, and the one a new item-only
 * submission can use: its own draft that holds no version. Refuses when Apple's
 * one-item-only-submission-per-platform rule is in the way, naming the blocker.
 */
async function findItemOnlyDraft(
  client: AscClient,
  appId: string,
  platform: string,
): Promise<{ draftId?: string; draftItems: ItemSummary[]; versionInFlight?: string }> {
  const open = resourcesOf(
    await client.get(`/v1/apps/${seg(appId)}/reviewSubmissions`, {
      'filter[platform]': platform,
      'filter[state]': [RETURNED_STATE, ...IN_FLIGHT_STATES, DRAFT_STATE],
      include: 'appStoreVersionForReview',
      limit: 50,
    }),
  );
  let draftId: string | undefined;
  let draftItems: ItemSummary[] = [];
  let versionInFlight: string | undefined;
  for (const submission of open) {
    const state = String(attributesOf(submission).state ?? '');
    const items = await readItems(client, submission.id);
    if (holdsVersion(submission, items)) {
      if (state === DRAFT_STATE) {
        throw new InputError(
          `This app's ${platform} draft submission ${submission.id} holds a version, so items added to it would go to review with ` +
            'that version, not on their own. Submit the version with asc_submit_version_for_review first, or take it off the draft ' +
            'with asc_remove_version_from_submission. Nothing was changed.',
        );
      }
      if (state !== RETURNED_STATE) versionInFlight = submission.id;
      continue;
    }
    if (state === DRAFT_STATE) {
      draftId = submission.id;
      draftItems = items;
      continue;
    }
    throw new InputError(
      state === RETURNED_STATE
        ? `This app's version-free ${platform} submission ${submission.id} came back from Apple (UNRESOLVED_ISSUES). Apple allows ` +
            'one such submission per platform at a time: resolve that one in App Store Connect → App Review, or withdraw it ' +
            'there, before sending another. Nothing was changed.'
        : `This app already has a version-free ${platform} submission with Apple (${submission.id}, ${state}), and Apple allows one ` +
            'per platform under review at a time. Wait for it to finish, or withdraw it with asc_cancel_review_submission. Nothing was changed.',
    );
  }
  return { draftId, draftItems, versionInFlight };
}

const itemOnlyText = (item: { kind: string; id: string }) => `${KIND_LABELS[item.kind] ?? item.kind} ${item.id}`;

// =============================================================================
// App Review information (appStoreReviewDetails)
// =============================================================================

/** Shown instead of the demo account password, which is never repeated back. */
const PASSWORD_HIDDEN = '(set, hidden)';

/** A review detail with the demo password replaced. */
function maskReviewDetail(row: Rec): Rec {
  const out: Rec = { ...row };
  if (typeof out.demoAccountPassword === 'string' && out.demoAccountPassword) out.demoAccountPassword = PASSWORD_HIDDEN;
  else delete out.demoAccountPassword;
  return out;
}

/**
 * A version's review detail, or undefined when it has none. Absence arrives two
 * ways and neither is an error: a 404, or a 200 with data: null.
 */
async function readReviewDetail(client: AscClient, versionId: string): Promise<JsonApiResource | undefined> {
  try {
    return resourceOf(await client.get(`/v1/appStoreVersions/${seg(versionId)}/appStoreReviewDetail`));
  } catch (error) {
    if (error instanceof AscError && error.kind === 'not_found') return undefined;
    throw error;
  }
}

const REVIEW_DETAIL_ORDER = [
  'contactFirstName',
  'contactLastName',
  'contactEmail',
  'contactPhone',
  'demoAccountRequired',
  'demoAccountName',
  'demoAccountPassword',
  'notes',
];

// =============================================================================
// Shared schema pieces (factories: a fresh zod instance per use)
// =============================================================================

const versionIdSchema = () =>
  idSchema('The App Store version ID (asc_get_app shows it as "Version ID"; the versions tools list them). Not the version number.');

const submissionIdSchema = () => idSchema('The review submission ID (from asc_list_review_submissions)');

const idListSchema = (description: string) =>
  z.array(z.string().trim().min(1).max(512).regex(/^\S+$/, 'An ID has no spaces')).min(1).max(50).optional().describe(description);

// =============================================================================
// Tools
// =============================================================================

export const listReviewSubmissions = defineTool({
  name: 'asc_list_review_submissions',
  title: 'List App Review submissions',
  group: 'submissions',
  description:
    "List an app's App Review submissions and what each holds: the version under review and every other item (in-app " +
    'purchases, asset packs, product page tests...), each with its state. READY_FOR_REVIEW is a draft not yet sent to ' +
    'Apple; WAITING_FOR_REVIEW and IN_REVIEW are with Apple; UNRESOLVED_ISSUES means Apple handed it back and the REJECTED ' +
    "item is the one turned down (Apple's message is only in App Store Connect → App Review). Don't cancel a rejected " +
    'submission: fix the item and send it back with asc_submit_version_for_review. Costs one extra call per submission with items.',
  inputSchema: {
    app_id: appIdSchema(),
    platform: platformSchema().optional().describe("Only this platform: 'IOS', 'MAC_OS', 'TV_OS' or 'VISION_OS'"),
    state: z.enum(SUBMISSION_STATES).optional().describe('Only submissions in this state'),
    include_items: z.boolean().default(true).describe('Also read what each item is (one extra call per submission with items)'),
    limit: limitSchema(20, 200, 'submissions'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const appId = await resolveApp(ctx, args.app_id);
    const page = await client.page(
      '/v1/reviewSubmissions',
      compact({
        'filter[app]': appId,
        'filter[platform]': args.platform,
        'filter[state]': args.state,
        include: 'appStoreVersionForReview,items',
        'limit[items]': 50,
      }),
      { limit: args.limit, cursor: args.page_token },
    );
    const versions = includedIndex(page.doc, 'appStoreVersions');
    const sideloaded = includedIndex(page.doc, 'reviewSubmissionItems');
    const { details, failed } = args.include_items ? await itemDetails(client, page.items) : { details: new Map<string, ItemSummary[]>(), failed: [] };

    const rows = page.items.map(submission => {
      const a = attributesOf(submission);
      const items = details.get(submission.id) ?? relatedIds(submission, 'items').map(id => summarizeItem(sideloaded.get(id) ?? { type: 'reviewSubmissionItems', id }));
      const versionId = relatedId(submission, 'appStoreVersionForReview');
      return compact({
        id: submission.id,
        platform: a.platform,
        state: a.state,
        submittedDate: a.submittedDate,
        version_for_review: versionId,
        version_string: versionId ? attributesOf(versions.get(versionId)).versionString : undefined,
        item_only: isItemOnly(submission, items) ? true : undefined,
        items,
      });
    });

    const notes: string[] = [];
    if (rows.some(row => row.state === RETURNED_STATE)) {
      notes.push(
        'UNRESOLVED_ISSUES: Apple handed the submission back. The REJECTED item is the one turned down; Apple\'s message is only ' +
          'in App Store Connect → App Review. Fix it, then send the same submission back with asc_submit_version_for_review (don\'t cancel it).',
      );
    }
    if (rows.some(row => row.state === DRAFT_STATE)) notes.push('READY_FOR_REVIEW here is a draft that was never sent to Apple.');
    if (failed.length) notes.push(`Couldn't read what the items are for ${listText(failed)}; those rows show item IDs and states only.`);

    return listResult(args.response_format, {
      title: `App Review submissions of app ${appId}`,
      page,
      what: 'submissions',
      rows,
      columns: [
        ['Submission ID', row => row.id],
        ['Platform', row => row.platform],
        ['State', row => row.state],
        ['Submitted', row => fmtDate(row.submittedDate)],
        ['Version', row => (row.item_only ? 'none (items only)' : (row.version_string ?? row.version_for_review))],
        ['Items', row => (Array.isArray(row.items) ? (row.items as ItemSummary[]).map(itemText).join('; ') : '')],
      ],
      notes,
      empty: 'No review submissions found for this app (with these filters).',
    });
  },
});

export const submitVersionForReview = defineTool({
  name: 'asc_submit_version_for_review',
  title: 'Submit a version to App Review',
  group: 'submissions',
  description:
    'Send an App Store version to App Review: the last step before release. Reuses the app\'s draft submission or creates one, ' +
    'adds the version (this is when Apple checks everything the version needs and lists what is missing: category, age ' +
    'rating, export compliance, pricing, App Privacy...), adds pending asset packs, then submits. After a rejection it ' +
    'resolves the rejected items and sends the same submission back, keeping its place in the queue; it also finishes a ' +
    'version already staged on a draft. Without confirm it only previews (no draft is created). Withdrawing afterwards ' +
    'needs asc_cancel_review_submission. An app\'s first in-app purchase must be added in App Store Connect.',
  inputSchema: {
    version_id: versionIdSchema(),
    include_asset_packs: z
      .boolean()
      .default(true)
      .describe("Also add the app's Apple-hosted asset packs that still need review (default true); false submits the version without them"),
    ...confirmShape('send the version to App Review'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const info = await readVersion(client, args.version_id);
    const versionLine = `- **Version:** ${info.versionString ?? info.id} (${info.platform ?? 'unknown platform'}), state ${info.state || 'unknown'}, build ${info.buildNumber ?? (info.buildId ? info.buildId : 'none attached')}`;
    const afterwards = 'Once sent, the version is with Apple: withdrawing it needs asc_cancel_review_submission.';

    // 1. Already on the app's own draft (a submit that stopped half-way, or staged in App Store Connect): finish it.
    const staged = await findStaged(client, info);
    if (staged) {
      const packs = await planPackStep(client, { appId: info.appId!, platform: info.platform!, submissionId: staged.submissionId, include: args.include_asset_packs });
      if (!args.confirm) {
        return previewResult(`Send ${info.label} to App Review`, [
          versionLine,
          `- **Submission:** the version is already on this app's draft submission ${staged.submissionId}, which was never sent to Apple.`,
          ...packLines(packs, false),
          '',
          `Confirming sends draft ${staged.submissionId} to App Review. ${afterwards}`,
        ]);
      }
      await addPacks(client, staged.submissionId, packs, `The version is on draft ${staged.submissionId}.`);
      const doc = await sendSubmission(client, staged.submissionId, sendNotes(staged.submissionId, info));
      return submittedResult(
        `✅ Sent ${info.label} to App Review (finished the draft submission it was already on).`,
        doc,
        staged.submissionId,
        packLines(packs, true),
      );
    }

    // 2. Inside a rejected submission whose version item was already resolved elsewhere: send that submission back.
    const resolvedIn = await findResolvedInReturned(client, info);
    if (resolvedIn) return resubmit(client, resolvedIn, info, false, args.confirm, versionLine);

    // 3. The normal path.
    const { appId, platform } = assertSubmittable(info);
    const open = resourcesOf(
      await client.get(`/v1/apps/${seg(appId)}/reviewSubmissions`, {
        'filter[platform]': platform,
        'filter[state]': [RETURNED_STATE, ...IN_FLIGHT_STATES, DRAFT_STATE],
        include: 'appStoreVersionForReview',
        limit: 50,
      }),
    );
    const inState = (states: string[]) => open.filter(s => states.includes(String(attributesOf(s).state ?? '')));

    // A rejection comes back as a submission the developer owns again, and it is the same one that goes back.
    const returned = inState([RETURNED_STATE])[0];
    if (returned) {
      const under = relatedId(returned, 'appStoreVersionForReview');
      if (under !== undefined && under !== info.id) {
        throw new InputError(
          `This app has a rejected review submission (${returned.id}) for a different version (${under}). Fix and send back, or ` +
            `withdraw, that one in App Store Connect before submitting ${info.label}. Nothing was changed.`,
        );
      }
      return resubmit(client, returned.id, info, under === undefined, args.confirm, versionLine);
    }

    // One submission per app and platform: one already with Apple has to finish (or be withdrawn) first.
    const inFlight = inState(IN_FLIGHT_STATES)[0];
    if (inFlight) {
      throw new InputError(
        `This app already has a review submission with Apple (${inFlight.id}, ${String(attributesOf(inFlight).state)}). Wait for it ` +
          'to finish, or withdraw it with asc_cancel_review_submission. Nothing was changed.',
      );
    }

    const draft = inState([DRAFT_STATE])[0];
    const alreadyAdded = draft
      ? containsVersion(await client.get(`/v1/reviewSubmissions/${seg(draft.id)}/items`, { include: 'appStoreVersion', limit: 50 }), info.id)
      : false;
    const packs = await planPackStep(client, { appId, platform, submissionId: draft?.id, include: args.include_asset_packs });

    if (!args.confirm) {
      return previewResult(`Send ${info.label} to App Review`, [
        versionLine,
        `- **Submission:** ${draft ? `reuses this app's ${platform} draft submission ${draft.id} (never sent to Apple)` : `creates a new ${platform} review submission`}.`,
        `- **Then:** ${alreadyAdded ? 'the version is already on it, ' : 'adds the version to it (Apple checks then that everything the version needs is in place; if something is missing, nothing is sent and the answer lists it), '}adds the asset packs below, and sends it to App Review.`,
        ...packLines(packs, false),
        '',
        afterwards,
      ]);
    }

    const createdDraft = !draft;
    const submissionId = draft?.id ?? (await createDraft(client, appId, platform));
    const draftNote = createdDraft
      ? ` An empty draft submission ${submissionId} was created; it stays (Apple can't delete drafts) and the next submit reuses it.`
      : '';
    if (!alreadyAdded) {
      await writeStep(
        () =>
          client.request('POST', '/v1/reviewSubmissionItems', {
            body: jsonApiBody('reviewSubmissionItems', {
              relationships: { reviewSubmission: rel('reviewSubmissions', submissionId), appStoreVersion: rel('appStoreVersions', info.id) },
            }),
          }),
        {
          done: `So ${info.label} was not added, and nothing was sent to App Review.${draftNote}`,
          ifUnknown:
            `It is unclear whether ${info.label} was added to draft submission ${submissionId}; nothing was sent to App Review yet. ` +
            'Calling this tool again with confirm: true finishes the submission either way.',
        },
      );
    }
    await addPacks(client, submissionId, packs, `The version is on draft ${submissionId} (not yet with Apple).`);
    const doc = await sendSubmission(client, submissionId, sendNotes(submissionId, info));
    return submittedResult(`✅ Sent ${info.label} to App Review.`, doc, submissionId, [
      `- **Submission:** ${createdDraft ? 'new' : 'reused the app\'s draft'}${alreadyAdded ? ' (the version was already on it)' : ''}`,
      ...packLines(packs, true),
    ]);
  },
});

/** What to say when handing a draft to Apple fails or its answer is lost. */
function sendNotes(submissionId: string, info: VersionInfo) {
  return {
    done: `${info.label} is on draft submission ${submissionId}, which was NOT sent to App Review.`,
    ifUnknown:
      `It is unclear whether draft submission ${submissionId} was sent to App Review. Check asc_list_review_submissions: ` +
      `WAITING_FOR_REVIEW means it went through; READY_FOR_REVIEW means it did not, and calling this tool again with confirm: true for ${info.label} sends it.`,
  };
}

/** The answer after a submission was handed to Apple. */
function submittedResult(title: string, doc: JsonApiDocument | undefined, submissionId: string, lines: string[]): CallToolResult {
  const submission = flatten(resourceOf(doc));
  return textResult(
    [
      title,
      '',
      bullets([
        ['Submission ID', submissionId],
        ['State', submission.state ?? 'sent (Apple did not return the new state)'],
        ['Submitted', fmtDate(submission.submittedDate)],
      ]),
      ...lines,
      '',
      'Follow it with asc_list_review_submissions. Withdrawing it needs asc_cancel_review_submission.',
    ].join('\n'),
  );
}

/** Send a returned (UNRESOLVED_ISSUES) submission back: preview, or resolve its rejected items and resubmit it. */
async function resubmit(client: AscClient, submissionId: string, info: VersionInfo, verifyHoldsVersion: boolean, confirm: boolean, versionLine: string): Promise<CallToolResult> {
  const plan = await planResubmit(client, submissionId, info, verifyHoldsVersion);
  const resolving = plan.rejectedItemIds.length
    ? `marks its ${plural(plan.rejectedItemIds.length, 'rejected item')} as resolved and `
    : '';
  if (!confirm) {
    return previewResult(`Send ${info.label} back to App Review`, [
      versionLine,
      `- **Submission:** Apple handed back submission ${submissionId} (UNRESOLVED_ISSUES) and it holds this version (${plural(plan.itemCount, 'item')} in all).`,
      `- **On confirm:** ${resolving}sends the same submission back to App Review. It keeps its place in the queue, and items Apple had already started reviewing are not restarted. No asset packs are added on this path.`,
      '',
      'Make sure what Apple rejected has been fixed first (its message is in App Store Connect → App Review).',
    ]);
  }
  const doc = await runResubmit(client, plan, info);
  return submittedResult(`✅ Sent ${info.label} back to App Review (the same submission Apple had returned).`, doc, submissionId, [
    `- **Resolved items:** ${plan.rejectedItemIds.length ? plan.rejectedItemIds.join(', ') : 'none needed'}`,
  ]);
}

export const removeVersionFromSubmission = defineTool({
  name: 'asc_remove_version_from_submission',
  title: 'Take a version off a draft submission',
  group: 'submissions',
  description:
    "Take a version back off the app's draft review submission (one never sent to Apple), so it returns to " +
    'PREPARE_FOR_SUBMISSION and its build or text can be changed again (a version on a submission can\'t change its build). ' +
    'Use it after a submit that stopped half-way, or to change something before submitting. A submission already with ' +
    'Apple can\'t be changed here: withdraw it with asc_cancel_review_submission. A version inside a rejected submission is ' +
    'refused too: send it back with asc_submit_version_for_review. Without confirm it only previews.',
  inputSchema: {
    version_id: versionIdSchema(),
    ...confirmShape('take the version off the draft submission'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const info = await readVersion(client, args.version_id);
    const staged = await findStaged(client, info);
    if (!staged) {
      const returnedId = await findResolvedInReturned(client, info);
      if (returnedId) {
        throw new InputError(
          `${info.label} is READY_FOR_REVIEW as the resolved item of rejected submission ${returnedId} (UNRESOLVED_ISSUES), not on ` +
            'a draft, so there is nothing to take off here. Send it back as it is with asc_submit_version_for_review, or remove it ' +
            'from that submission in App Store Connect to change its build.',
        );
      }
      throw new InputError(
        info.state === STAGED_VERSION_STATE
          ? `${info.label} is READY_FOR_REVIEW but on no draft of this app, so the submission holding it is already with Apple. ` +
              'Withdraw that with asc_cancel_review_submission instead.'
          : `${info.label} is ${info.state || 'in an unknown state'}, not on a draft submission, so there is nothing to take off: ` +
              'its build can already be changed.',
      );
    }
    if (!staged.itemId) {
      throw new InputError(
        `Found draft submission ${staged.submissionId} holding ${info.label}, but none of its items names the version, so the item ` +
          'to remove can\'t be identified. Remove it in App Store Connect instead: removing a guessed item could take an in-app ' +
          'purchase out of review. Nothing was changed.',
      );
    }
    if (!args.confirm) {
      return previewResult(`Take ${info.label} off draft submission ${staged.submissionId}`, [
        `- **Removes:** item ${staged.itemId} (the version) from draft submission ${staged.submissionId}, which was never sent to Apple.`,
        '- **Afterwards:** the version goes back to PREPARE_FOR_SUBMISSION, so its build and text can be changed. Other items on the draft stay.',
      ]);
    }
    await client.request('DELETE', `/v1/reviewSubmissionItems/${seg(staged.itemId)}`);
    // Report the state Apple actually left the version in (a failed re-read must not hide the removal).
    let stateNow: unknown;
    try {
      const after = attributesOf(resourceOf(await client.get(`/v1/appStoreVersions/${seg(info.id)}`)));
      stateNow = after.appStoreState ?? after.appVersionState;
    } catch (error) {
      if (!(error instanceof AscError)) throw error;
      stateNow = 'not known (the version could not be read again)';
    }
    return textResult(
      [
        `✅ Took ${info.label} off draft submission ${staged.submissionId} (never sent to Apple).`,
        '',
        bullets([
          ['Removed item', staged.itemId],
          ['Version state now', stateNow],
        ]),
        '',
        'Attach a different build or change the text, then submit again with asc_submit_version_for_review.',
      ].join('\n'),
    );
  },
});

export const submitItemsForReview = defineTool({
  name: 'asc_submit_items_for_review',
  title: 'Submit items to App Review without a version',
  group: 'submissions',
  description:
    'Send items to App Review WITHOUT a new app version: asset library images and videos, product page optimization tests, ' +
    'custom product page versions and in-app events. Only for apps that already have an approved version. Checks every item ' +
    'first (still processing, placed on something, wrong platform...) and skips approved assets; reuses the app\'s ' +
    'version-free draft or creates one, adds each item and submits. Apple allows one such submission per platform under ' +
    'review at a time. Nothing is submitted if Apple refuses any item: the answer says why, and accepted items stay on the ' +
    'draft (asc_remove_submission_items takes them off). Without confirm it only previews.',
  inputSchema: {
    app_id: appIdSchema(),
    platform: platformSchema().default('IOS').describe("The platform of this submission: 'IOS' (default), 'MAC_OS', 'TV_OS' or 'VISION_OS'"),
    asset_ids: idListSchema('Asset library image or video IDs that are not placed on anything'),
    experiment_ids: idListSchema('Product page optimization test IDs (their treatments\' media go to review with them)'),
    custom_product_page_version_ids: idListSchema('Custom product page version IDs'),
    app_event_ids: idListSchema('In-app event IDs'),
    ...confirmShape('send the items to App Review'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const named = (args.asset_ids?.length ?? 0) + (args.experiment_ids?.length ?? 0) + (args.custom_product_page_version_ids?.length ?? 0) + (args.app_event_ids?.length ?? 0);
    if (!named) throw new InputError('Name at least one item: asset_ids, experiment_ids, custom_product_page_version_ids or app_event_ids.');
    const client = ctx.getClient();
    const appId = await resolveApp(ctx, args.app_id);
    const { planned, skipped } = await planItems(client, args);
    if (!planned.length) {
      throw new InputError(`None of the items needs review (${skipped.map(s => `${itemOnlyText(s)}: ${s.reason}`).join('; ')}), so nothing was created.`);
    }
    const { draftId, draftItems, versionInFlight } = await findItemOnlyDraft(client, appId, args.platform);
    const alsoOnDraft = draftItems.filter(d => d.state !== 'REMOVED' && !planned.some(p => p.kind === d.kind && p.id === d.target_id));
    const onePerPlatform = 'Apple allows one version-free submission per platform under review at a time, beside one with a version.';

    if (!args.confirm) {
      return previewResult(`Send ${plural(planned.length, 'item')} of app ${appId} to App Review (no version)`, [
        `- **Items:** ${planned.map(p => `${itemOnlyText(p)}${draftItems.some(d => d.kind === p.kind && d.target_id === p.id) ? ' (already on the draft)' : ''}${p.note ? ` (${p.note})` : ''}`).join('; ')}`,
        ...(skipped.length ? [`- **Skipped:** ${skipped.map(s => `${itemOnlyText(s)} (${s.reason})`).join('; ')}`] : []),
        `- **Submission:** ${draftId ? `reuses this app's version-free ${args.platform} draft ${draftId}` : `creates a new ${args.platform} review submission without a version`}.`,
        ...(alsoOnDraft.length ? [`- **Also on that draft (goes too):** ${alsoOnDraft.map(itemText).join('; ')}`] : []),
        ...(versionInFlight ? [`- This app also has a submission with a version with Apple (${versionInFlight}); that is allowed.`] : []),
        '- **On confirm:** each item is added (Apple checks each one then). If Apple refuses any, nothing is sent and the answer says why.',
        '',
        onePerPlatform,
      ]);
    }

    const createdDraft = !draftId;
    const submissionId = draftId ?? (await createDraft(client, appId, args.platform));
    const outcomes: ItemOutcome[] = [...skipped];
    let unclear = false;
    for (const item of planned) {
      if (unclear) {
        outcomes.push({ ...item, action: 'not_attempted' });
        continue;
      }
      if (draftItems.some(d => d.kind === item.kind && d.target_id === item.id)) {
        outcomes.push({ ...item, action: 'already_on_submission' });
        continue;
      }
      try {
        await client.request('POST', '/v1/reviewSubmissionItems', {
          body: jsonApiBody('reviewSubmissionItems', {
            relationships: { reviewSubmission: rel('reviewSubmissions', submissionId), [item.kind]: rel(ITEM_ONLY_KINDS[item.kind], item.id) },
          }),
        });
        outcomes.push({ ...item, action: 'added' });
      } catch (error) {
        if (!(error instanceof AscError)) throw error;
        // A lost answer stops the run: adding more after it would only make the state harder to read.
        if (error.kind === 'outcome_unknown') unclear = true;
        outcomes.push({ ...item, action: error.kind === 'outcome_unknown' ? 'unclear' : 'refused', reason: error.message });
      }
    }

    const outcomeLines = outcomes.map(o => `- ${itemOnlyText(o)}: ${o.action.replace(/_/g, ' ')}${o.reason ? ` (${o.reason})` : ''}`);
    const problems = outcomes.filter(o => o.action === 'refused' || o.action === 'unclear');
    if (problems.length) {
      return textResult(
        [
          `### ⚠️ Not sent to App Review`,
          '',
          `${unclear ? 'Apple\'s answer to adding an item was lost' : `Apple refused ${plural(problems.length, 'item')}`}, so draft submission ` +
            `${submissionId}${createdDraft ? ' (created by this call)' : ''} was NOT sent. Items added stay on that draft.`,
          '',
          ...outcomeLines,
          '',
          unclear
            ? 'Check asc_list_review_submissions to see what is on the draft before calling again.'
            : 'Call again without the refused items to submit, or take items off the draft with asc_remove_submission_items.',
          onePerPlatform,
        ].join('\n'),
      );
    }

    const doc = await sendSubmission(client, submissionId, {
      done: `The items are on draft submission ${submissionId}, which was NOT sent to App Review.`,
      ifUnknown:
        `It is unclear whether draft submission ${submissionId} was sent to App Review. Check asc_list_review_submissions: ` +
        'WAITING_FOR_REVIEW means it went through; READY_FOR_REVIEW means it did not, and calling this tool again with confirm: true sends it.',
    });
    return submittedResult(`✅ Sent ${plural(planned.length, 'item')} to App Review without a version.`, doc, submissionId, [
      ...outcomeLines,
      ...(alsoOnDraft.length ? [`- Also went (already on the draft): ${alsoOnDraft.map(itemText).join('; ')}`] : []),
      '',
      `${onePerPlatform} An approved library asset can then be placed on a live product page.`,
    ]);
  },
});

export const removeSubmissionItems = defineTool({
  name: 'asc_remove_submission_items',
  title: 'Take items off a draft submission',
  group: 'submissions',
  description:
    'Take items off a draft review submission (state READY_FOR_REVIEW, never sent to Apple), e.g. items left on a draft after ' +
    'a submit that stopped half-way. Item IDs come from asc_list_review_submissions. A submission already with Apple can\'t ' +
    'be changed: withdraw it with asc_cancel_review_submission. For the version itself, asc_remove_version_from_submission also ' +
    'reports its state afterwards. Apple can\'t delete a draft: an emptied draft stays and is reused by the next submission. ' +
    'Without confirm it only previews.',
  inputSchema: {
    submission_id: submissionIdSchema(),
    item_ids: z
      .array(z.string().trim().min(1).max(512).regex(/^\S+$/, 'An ID has no spaces'))
      .min(1)
      .max(50)
      .describe('The review submission item IDs to remove (the item IDs asc_list_review_submissions shows)'),
    ...confirmShape('take the items off the draft submission'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const submission = resourceOf(await client.get(`/v1/reviewSubmissions/${seg(args.submission_id)}`));
    const state = String(attributesOf(submission).state ?? '');
    if (state !== DRAFT_STATE) {
      throw new InputError(
        `Submission ${args.submission_id} is ${state || 'in an unknown state'}, not a draft that was never sent to Apple (${DRAFT_STATE}). ` +
          `${IN_FLIGHT_STATES.includes(state) ? 'Withdraw a submission that is with Apple with asc_cancel_review_submission. ' : ''}Nothing was changed.`,
      );
    }
    const items = await readItems(client, args.submission_id);
    const foreign = args.item_ids.filter(id => !items.some(item => item.id === id));
    if (foreign.length) {
      throw new InputError(`Not items of submission ${args.submission_id}: ${foreign.join(', ')}. Nothing was removed (asc_list_review_submissions shows its items).`);
    }
    const removing = items.filter(item => args.item_ids.includes(item.id));
    const remaining = items.filter(item => !args.item_ids.includes(item.id));
    if (!args.confirm) {
      return previewResult(`Take ${plural(removing.length, 'item')} off draft submission ${args.submission_id}`, [
        `- **Removes:** ${removing.map(item => `${itemText(item)} (${item.id})`).join('; ')}`,
        `- **Stays on the draft:** ${remaining.length ? remaining.map(itemText).join('; ') : 'nothing (the empty draft stays and is reused next time)'}`,
      ]);
    }
    const removed: string[] = [];
    for (const id of args.item_ids) {
      await writeStep(() => client.request('DELETE', `/v1/reviewSubmissionItems/${seg(id)}`), {
        done: removed.length ? `Already removed: ${removed.join(', ')}.` : undefined,
        ifUnknown: `${removed.length ? `Already removed: ${removed.join(', ')}. ` : ''}Check asc_list_review_submissions before trying again.`,
      });
      removed.push(id);
    }
    return textResult(
      [
        `✅ Took ${plural(removed.length, 'item')} off draft submission ${args.submission_id} (never sent to Apple).`,
        '',
        `- **Removed:** ${removing.map(itemText).join('; ')}`,
        `- **Still on the draft:** ${remaining.length ? remaining.map(itemText).join('; ') : 'nothing'}`,
      ].join('\n'),
    );
  },
});

export const cancelReviewSubmission = defineTool({
  name: 'asc_cancel_review_submission',
  title: 'Withdraw a submission from App Review',
  group: 'submissions',
  description:
    'Withdraw a submission that is with Apple (WAITING_FOR_REVIEW or IN_REVIEW), returning its versions to an editable state. ' +
    "Can't be undone: submitting again starts at the back of the queue. A cancel removes EVERY item on the submission, and " +
    'submitting the version again does not bring them back: the preview lists each item and how it can be re-added (some, ' +
    "like an app's first in-app purchase, only by hand in App Store Connect). Never use it for a rejected submission " +
    '(UNRESOLVED_ISSUES): fix it and send it back with asc_submit_version_for_review. Without confirm it only previews.',
  inputSchema: {
    submission_id: submissionIdSchema(),
    ...confirmShape('withdraw the submission from App Review'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const current = resourceOf(await client.get(`/v1/reviewSubmissions/${seg(args.submission_id)}`));
    if (!current) throw new AscError('upstream', `App Store Connect returned no review submission for the ID ${args.submission_id}.`);
    const state = String(attributesOf(current).state ?? '');
    // Apple accepts a cancel of a returned submission, so this check is the only thing between the model and that mistake.
    if (state === RETURNED_STATE) {
      throw new InputError(
        `Submission ${args.submission_id} is ${RETURNED_STATE}: Apple handed it back and it is already yours to edit. Cancelling it ` +
          'would give up its place in the queue and restart the review of every other item on it. Fix what was rejected, then send ' +
          'it back with asc_submit_version_for_review. Nothing was changed.',
      );
    }
    if (!CANCELLABLE_STATES.includes(state)) {
      throw new InputError(
        state === DRAFT_STATE
          ? `Submission ${args.submission_id} is a draft that was never sent to Apple, so there is nothing to withdraw. Take items off it ` +
              'with asc_remove_submission_items or asc_remove_version_from_submission. Nothing was changed.'
          : `Submission ${args.submission_id} is ${state || 'in an unknown state'}; only a submission WAITING_FOR_REVIEW or IN_REVIEW can be withdrawn. Nothing was changed.`,
      );
    }

    // What the cancel will remove. Read before cancelling and never skipped: if it can't be read, nothing is cancelled.
    const items = await readItems(client, args.submission_id);
    const withVersion = holdsVersion(current, items);
    const others = items.filter(item => item.kind !== 'appStoreVersion' && item.state !== 'REMOVED').map(item => ({ ...item, ...restoreOf(item.kind) }));
    const byHand = others.filter(item => item.restored_by === 'by hand');
    const otherLines = others.map(item => `  - ${itemText(item)}${item.target_id ? ` (${item.target_id})` : ''}: re-add with ${item.how}`);
    const note = !others.length
      ? 'The submission holds only the version, which asc_submit_version_for_review puts back.'
      : !withVersion
        ? `This submission has no version; cancelling removes its ${plural(others.length, 'item')} (send them again with asc_submit_items_for_review).`
        : `Cancelling removes ${plural(others.length, 'item')} besides the version, and submitting the version again does not bring them back.` +
          (byHand.length ? ` ${byHand.length} of them can only be re-added by hand in App Store Connect.` : '');

    if (!args.confirm) {
      return previewResult(`Withdraw submission ${args.submission_id} (${state}) from App Review`, [
        `- **Holds:** ${items.length ? items.map(itemText).join('; ') : 'no items'}`,
        ...(others.length ? ['- **Removed by the cancel, and how each comes back:**', ...otherLines] : []),
        '',
        `${note} A cancelled submission can't be un-cancelled: submitting again starts at the back of the queue.`,
      ]);
    }

    const doc = await client.request('PATCH', `/v1/reviewSubmissions/${seg(args.submission_id)}`, {
      body: jsonApiBody('reviewSubmissions', { id: args.submission_id, attributes: { canceled: true } }),
    });
    const after = flatten(resourceOf(doc));
    return textResult(
      [
        `✅ Withdrew submission ${args.submission_id} from App Review.`,
        '',
        bullets([['State now', after.state ?? 'CANCELING']]),
        ...(others.length ? ['- **Removed items, and how each comes back:**', ...otherLines] : []),
        '',
        note,
      ].join('\n'),
    );
  },
});

export const getAppReviewInfo = defineTool({
  name: 'asc_get_app_review_info',
  title: 'Get App Review information',
  group: 'submissions',
  description:
    "Get a version's App Review information: the contact Apple calls or emails with questions, the demo account (the " +
    'password is never shown) and the notes for the reviewer. A version without it can\'t be submitted (Apple then reports a ' +
    "missing 'appStoreReviewDetail'): set it with asc_set_app_review_info.",
  inputSchema: {
    version_id: versionIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const detail = await readReviewDetail(ctx.getClient(), args.version_id);
    if (!detail) {
      const note = 'This version has no App Review information, so it can\'t be submitted yet. Add it with asc_set_app_review_info.';
      return formatResult(
        args.response_format,
        () => `### App Review information of version ${args.version_id}\n\n${note}`,
        () => ({ version_id: args.version_id, exists: false, note }),
      );
    }
    return resourceResult(args.response_format, `App Review information of version ${args.version_id}`, maskReviewDetail(flatten(detail)), {
      first: ['id', ...REVIEW_DETAIL_ORDER],
    });
  },
});

export const setAppReviewInfo = defineTool({
  name: 'asc_set_app_review_info',
  title: 'Set App Review information',
  group: 'submissions',
  description:
    "Set a version's App Review information, creating it the first time: the contact Apple reaches with questions (a real " +
    'person who will answer), a demo account if the app needs a sign-in, and notes for the reviewer (how to reach a feature, ' +
    'hardware needed, anything that would otherwise look broken). Required before submitting. Only the fields you pass ' +
    'change; an empty string clears one. The demo password is sent to Apple and never repeated back.',
  inputSchema: {
    version_id: versionIdSchema(),
    contact_first_name: z.string().trim().max(100).optional().describe('First name of the person Apple contacts'),
    contact_last_name: z.string().trim().max(100).optional().describe('Last name of the person Apple contacts'),
    contact_email: z
      .string()
      .trim()
      .max(254)
      .regex(/^$|^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Use an email address')
      .optional()
      .describe('Email address Apple can reach the contact on'),
    contact_phone: z.string().trim().max(40).optional().describe("Phone number Apple can reach the contact on, with the country code, e.g. '+60 12 345 6789'"),
    demo_account_required: z
      .boolean()
      .optional()
      .describe('Whether reviewing the app needs a sign-in. Set false for an app without accounts; an app with a login and no demo account invites a rejection.'),
    demo_account_name: z.string().trim().max(255).optional().describe('Username of a working demo account'),
    demo_account_password: z.string().max(255).optional().describe('Password of the demo account (sent to Apple, never shown back)'),
    notes: z.string().max(4000).optional().describe('Notes for the reviewer: how to reach the feature, hardware needed, anything that would otherwise look broken (max 4,000 characters)'),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const attributes = {
      contactFirstName: args.contact_first_name,
      contactLastName: args.contact_last_name,
      contactEmail: args.contact_email,
      contactPhone: args.contact_phone,
      demoAccountRequired: args.demo_account_required,
      demoAccountName: args.demo_account_name,
      demoAccountPassword: args.demo_account_password,
      notes: args.notes,
    };
    requireSomething(attributes, 'the contact fields, demo_account_required, demo_account_name, demo_account_password or notes');
    const client = ctx.getClient();
    // PATCH and POST aren't interchangeable here: Apple 404s a PATCH when none exists and 409s a POST when one does.
    const existing = await readReviewDetail(client, args.version_id);
    const doc = existing
      ? await client.request('PATCH', `/v1/appStoreReviewDetails/${seg(existing.id)}`, {
          body: jsonApiBody('appStoreReviewDetails', { id: existing.id, attributes }),
        })
      : await client.request('POST', '/v1/appStoreReviewDetails', {
          body: jsonApiBody('appStoreReviewDetails', { attributes, relationships: { appStoreVersion: rel('appStoreVersions', args.version_id) } }),
        });
    const saved = maskReviewDetail(flatten(resourceOf(doc)));
    return writeResult(
      `✅ ${existing ? 'Updated' : 'Created'} the App Review information of version ${args.version_id}.`,
      Object.keys(saved).length ? saved : maskReviewDetail(compact({ id: existing?.id, ...attributes })),
    );
  },
});

export const submissionTools = [
  listReviewSubmissions,
  submitVersionForReview,
  removeVersionFromSubmission,
  submitItemsForReview,
  removeSubmissionItems,
  cancelReviewSubmission,
  getAppReviewInfo,
  setAppReviewInfo,
];
