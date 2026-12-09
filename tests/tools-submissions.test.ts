/**
 * Tests for the App Review submission tools and the App Review information
 * tools, against a small simulation of Apple's review submissions: drafts,
 * items, submitting, resolving, cancelling, asset packs and review details.
 * Every request still goes through fakeApple, which checks the token.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_ID, appleError, connect, empty, fakeApple, json, type RecordedRequest, type Responder } from './helpers.js';

// =============================================================================
// A simulated App Store Connect for review submissions
// =============================================================================

const PLATFORM = 'IOS';
const V_NEW = 'ver-120';

/** Relationship name → resource type of each item kind used here. */
const TYPE_OF: Record<string, string> = {
  appStoreVersion: 'appStoreVersions',
  inAppPurchaseVersion: 'inAppPurchaseVersions',
  backgroundAssetVersion: 'backgroundAssetVersions',
  appAssetLibraryImage: 'appAssetLibraryImages',
  appAssetLibraryVideo: 'appAssetLibraryVideos',
  appStoreVersionExperimentV2: 'appStoreVersionExperiments',
  appEvent: 'appEvents',
  appCustomProductPageVersion: 'appCustomProductPageVersions',
};
/** Apple's internal kind numbers inside item IDs (made up, consistent within these tests). */
const KIND_CODES: Record<string, number> = {
  appStoreVersion: 1,
  inAppPurchaseVersion: 2,
  backgroundAssetVersion: 9,
  appAssetLibraryImage: 13,
  appAssetLibraryVideo: 14,
  appStoreVersionExperimentV2: 6,
  appEvent: 5,
  appCustomProductPageVersion: 4,
};

interface Version {
  id: string;
  versionString: string;
  platform: string;
  state: string;
  buildId?: string;
  /** Apple refuses to add this version to a submission and lists these missing attributes. */
  missing?: string[];
}
interface Submission {
  id: string;
  platform: string;
  state: string;
  versionForReview?: string;
  submittedDate?: string;
}
interface Item {
  id: string;
  submissionId: string;
  state: string;
  kind: string;
  targetId: string;
}
interface Pack {
  id: string;
  identifier: string;
  versions: Array<{ id: string; version: string; state: string; release: string }>;
}
interface Seed {
  versions?: Version[];
  submissions?: Submission[];
  items?: Item[];
  packs?: Pack[];
  reviewDetails?: Record<string, { id: string; attributes: Record<string, unknown> }>;
  /** Answer a missing review detail with 404 instead of { data: null }. */
  reviewDetail404?: boolean;
  assets?: Record<string, { kind: 'image' | 'video'; attributes: Record<string, unknown>; placements?: string[] }>;
  experiments?: Record<string, Record<string, unknown>>;
  /** Item targets Apple refuses to add. */
  refuseItems?: string[];
  /** The submit (PATCH submitted: true) times out. */
  submitTimeout?: boolean;
  /** Apple refuses the big include of every item kind (400), like it did for both experiment kinds. */
  refuseBigInclude?: boolean;
}

/** A submission item, with an ID shaped like Apple's: base64 of "<submission>|<kind number>|<target>". */
function item(submissionId: string, kind: string, targetId: string, state: string): Item {
  return { id: Buffer.from(`${submissionId}|${KIND_CODES[kind]}|${targetId}`).toString('base64'), submissionId, state, kind, targetId };
}

const version = (state: string, extra: Partial<Version> = {}): Version => ({ id: V_NEW, versionString: '1.2.0', platform: PLATFORM, state, buildId: 'b-120', ...extra });

type Handler = (req: RecordedRequest, match: RegExpExecArray) => Response | Promise<Response>;

/** Routes matched by method and regular expression (fakeApple looks routes up by "METHOD /path"). */
function router(entries: Array<[string, RegExp, Handler]>): Record<string, Responder> {
  return new Proxy({} as Record<string, Responder>, {
    get(_target, key) {
      if (typeof key !== 'string') return undefined;
      const space = key.indexOf(' ');
      const [method, path] = [key.slice(0, space), key.slice(space + 1)];
      for (const [m, pattern, handler] of entries) {
        const match = m === method ? pattern.exec(path) : null;
        if (match) return (req: RecordedRequest) => handler(req, match);
      }
      return undefined;
    },
  });
}

const timeoutError = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

function makeWorld(seed: Seed = {}) {
  const versions = new Map((seed.versions ?? []).map(v => [v.id, { ...v }]));
  const submissions = new Map((seed.submissions ?? []).map(s => [s.id, { ...s }]));
  const items = new Map((seed.items ?? []).map(i => [i.id, { ...i }]));
  const details = new Map(Object.entries(seed.reviewDetails ?? {}).map(([k, v]) => [k, { id: v.id, attributes: { ...v.attributes } }]));
  let next = 1;
  let submitAttempts = 0;

  const itemsOf = (submissionId: string) => [...items.values()].filter(i => i.submissionId === submissionId);

  const versionResource = (v: Version) => ({
    type: 'appStoreVersions',
    id: v.id,
    attributes: { versionString: v.versionString, platform: v.platform, appStoreState: v.state, appVersionState: v.state },
    relationships: { app: { data: { type: 'apps', id: APP_ID } }, build: { data: v.buildId ? { type: 'builds', id: v.buildId } : null } },
  });
  const itemResource = (i: Item, include: string[]) => ({
    type: 'reviewSubmissionItems',
    id: i.id,
    attributes: { state: i.state },
    relationships: include.includes(i.kind) ? { [i.kind]: { data: { type: TYPE_OF[i.kind], id: i.targetId } } } : {},
  });
  const submissionResource = (s: Submission, withItems = false) => ({
    type: 'reviewSubmissions',
    id: s.id,
    attributes: { platform: s.platform, state: s.state, ...(s.submittedDate ? { submittedDate: s.submittedDate } : {}) },
    relationships: {
      appStoreVersionForReview: { data: s.versionForReview ? { type: 'appStoreVersions', id: s.versionForReview } : null },
      ...(withItems ? { items: { data: itemsOf(s.id).map(i => ({ type: 'reviewSubmissionItems', id: i.id })) } } : {}),
    },
  });
  const listOf = (q: URLSearchParams) =>
    [...submissions.values()].filter(
      s => (!q.get('filter[platform]') || s.platform === q.get('filter[platform]')) && (!q.get('filter[state]') || q.get('filter[state]')!.split(',').includes(s.state)),
    );

  const routes = router([
    // ---- Versions ----
    ['GET', /^\/v1\/appStoreVersions\/([^/]+)$/, (req, m) => {
      const v = versions.get(m[1]);
      if (!v) return appleError(404, 'NOT_FOUND', `There is no resource of type 'appStoreVersions' with id '${m[1]}'`);
      const include = (req.query.get('include') ?? '').split(',');
      const included = [
        ...(include.includes('app') ? [{ type: 'apps', id: APP_ID, attributes: { name: 'Example App', bundleId: 'com.example.app' } }] : []),
        ...(include.includes('build') && v.buildId ? [{ type: 'builds', id: v.buildId, attributes: { version: v.buildId.replace(/^b-/, '') } }] : []),
      ];
      return json({ data: versionResource(v), ...(included.length ? { included } : {}) });
    }],
    // ---- Submissions ----
    ['GET', /^\/v1\/apps\/(\d+)\/reviewSubmissions$/, req => json({ data: listOf(req.query).map(s => submissionResource(s)) })],
    ['GET', /^\/v1\/reviewSubmissions$/, req => {
      assert.equal(req.query.get('filter[app]'), APP_ID);
      const all = listOf(req.query);
      const limit = Number(req.query.get('limit') ?? 20);
      const page = all.slice(0, limit);
      const included = [
        ...page.flatMap(s => itemsOf(s.id).map(i => ({ type: 'reviewSubmissionItems', id: i.id, attributes: { state: i.state } }))),
        ...page.filter(s => s.versionForReview && versions.has(s.versionForReview)).map(s => versionResource(versions.get(s.versionForReview!)!)),
      ];
      return json({ data: page.map(s => submissionResource(s, true)), included, meta: { paging: { total: all.length, limit } } });
    }],
    ['GET', /^\/v1\/reviewSubmissions\/([^/]+)$/, (_req, m) => {
      const s = submissions.get(m[1]);
      return s ? json({ data: submissionResource(s) }) : appleError(404, 'NOT_FOUND', `There is no resource of type 'reviewSubmissions' with id '${m[1]}'`);
    }],
    ['GET', /^\/v1\/reviewSubmissions\/([^/]+)\/items$/, (req, m) => {
      const include = (req.query.get('include') ?? '').split(',').filter(Boolean);
      if (seed.refuseBigInclude && include.length > 3) return appleError(400, 'PARAMETER_ERROR.INVALID', 'The include parameter references different versions of the same type.');
      const list = itemsOf(m[1]);
      const included = include.includes('appStoreVersion')
        ? list.filter(i => i.kind === 'appStoreVersion' && versions.has(i.targetId)).map(i => versionResource(versions.get(i.targetId)!))
        : [];
      return json({ data: list.map(i => itemResource(i, include)), ...(included.length ? { included } : {}) });
    }],
    ['POST', /^\/v1\/reviewSubmissions$/, req => {
      const { attributes, relationships } = req.json.data;
      if ([...submissions.values()].some(s => s.state === 'READY_FOR_REVIEW' && s.platform === attributes.platform)) {
        return appleError(409, 'ENTITY_ERROR', 'A draft review submission already exists for this app and platform.');
      }
      assert.equal(relationships.app.data.id, APP_ID);
      const s: Submission = { id: `sub-new-${next++}`, platform: attributes.platform, state: 'READY_FOR_REVIEW' };
      submissions.set(s.id, s);
      return json({ data: submissionResource(s) }, 201);
    }],
    ['POST', /^\/v1\/reviewSubmissionItems$/, req => {
      const rels = req.json.data.relationships as Record<string, { data: { type: string; id: string } }>;
      const submission = submissions.get(rels.reviewSubmission.data.id);
      const kind = Object.keys(rels).find(k => k !== 'reviewSubmission')!;
      const target = rels[kind].data.id;
      assert.equal(rels[kind].data.type, TYPE_OF[kind], `${kind} has the right resource type`);
      if (!submission || submission.state !== 'READY_FOR_REVIEW') return appleError(409, 'STATE_ERROR', 'The review submission is not a draft.');
      if (seed.refuseItems?.includes(target)) return appleError(409, 'ENTITY_ERROR.RELATIONSHIP.INVALID', `The item ${target} can't be reviewed.`);
      if (kind === 'appStoreVersion') {
        const v = versions.get(target)!;
        if (v.missing?.length) {
          return json(
            {
              errors: [
                {
                  status: '409',
                  code: 'STATE_ERROR.ENTITY_STATE_INVALID',
                  title: 'appStoreVersions is not in valid state.',
                  detail: 'This resource cannot be reviewed, please check associated errors to see why.',
                  meta: { associatedErrors: { '/v1/appInfos/info-1': v.missing.map(a => ({ code: 'ENTITY_ERROR.ATTRIBUTE.REQUIRED', detail: `You must provide a value for the attribute ${a}.` })) } },
                },
              ],
            },
            409,
          );
        }
        v.state = 'READY_FOR_REVIEW';
        submission.versionForReview = v.id;
      }
      const created = item(submission.id, kind, target, 'READY_FOR_REVIEW');
      items.set(created.id, created);
      return json({ data: itemResource(created, [kind]) }, 201);
    }],
    ['PATCH', /^\/v1\/reviewSubmissions\/([^/]+)$/, (req, m) => {
      const s = submissions.get(m[1])!;
      const a = req.json.data.attributes;
      if (a.submitted) {
        submitAttempts++;
        if (seed.submitTimeout) throw timeoutError();
        s.state = 'WAITING_FOR_REVIEW';
        s.submittedDate = '2026-12-10T08:00:00Z';
        for (const i of itemsOf(s.id)) {
          if (i.state === 'READY_FOR_REVIEW') i.state = 'WAITING_FOR_REVIEW';
          if (i.kind === 'appStoreVersion' && versions.has(i.targetId)) versions.get(i.targetId)!.state = 'WAITING_FOR_REVIEW';
        }
      }
      if (a.canceled) {
        s.state = 'CANCELING';
        for (const i of itemsOf(s.id)) {
          i.state = 'REMOVED';
          if (i.kind === 'appStoreVersion' && versions.has(i.targetId)) versions.get(i.targetId)!.state = 'PREPARE_FOR_SUBMISSION';
        }
      }
      return json({ data: submissionResource(s) });
    }],
    ['PATCH', /^\/v1\/reviewSubmissionItems\/([^/]+)$/, (req, m) => {
      const i = items.get(m[1])!;
      if (req.json.data.attributes.resolved) {
        i.state = 'READY_FOR_REVIEW';
        if (i.kind === 'appStoreVersion' && versions.has(i.targetId)) versions.get(i.targetId)!.state = 'READY_FOR_REVIEW';
      }
      return json({ data: itemResource(i, [i.kind]) });
    }],
    ['DELETE', /^\/v1\/reviewSubmissionItems\/([^/]+)$/, (_req, m) => {
      const i = items.get(m[1]);
      if (!i) return appleError(404, 'NOT_FOUND', `There is no resource of type 'reviewSubmissionItems' with id '${m[1]}'`);
      items.delete(i.id);
      if (i.kind === 'appStoreVersion' && versions.has(i.targetId)) {
        versions.get(i.targetId)!.state = 'PREPARE_FOR_SUBMISSION';
        submissions.get(i.submissionId)!.versionForReview = undefined;
      }
      return empty();
    }],
    // ---- Asset packs ----
    ['GET', /^\/v1\/apps\/(\d+)\/backgroundAssets$/, () =>
      json({ data: (seed.packs ?? []).map(p => ({ type: 'backgroundAssets', id: p.id, attributes: { assetPackIdentifier: p.identifier } })) })],
    ['GET', /^\/v1\/backgroundAssets\/([^/]+)\/versions$/, (_req, m) => {
      const pack = (seed.packs ?? []).find(p => p.id === m[1])!;
      return json({
        data: pack.versions.map(v => ({
          type: 'backgroundAssetVersions',
          id: v.id,
          attributes: { version: v.version, state: v.state },
          relationships: { appStoreRelease: { data: { type: 'backgroundAssetVersionAppStoreReleases', id: `rel-${v.id}` } } },
        })),
        included: pack.versions.map(v => ({ type: 'backgroundAssetVersionAppStoreReleases', id: `rel-${v.id}`, attributes: { state: v.release } })),
      });
    }],
    // ---- App Review information ----
    ['GET', /^\/v1\/appStoreVersions\/([^/]+)\/appStoreReviewDetail$/, (_req, m) => {
      const d = details.get(m[1]);
      if (d) return json({ data: { type: 'appStoreReviewDetails', id: d.id, attributes: d.attributes } });
      return seed.reviewDetail404 ? appleError(404, 'NOT_FOUND', `There is no resource of type 'appStoreReviewDetails' with id '${m[1]}'`) : json({ data: null });
    }],
    ['POST', /^\/v1\/appStoreReviewDetails$/, req => {
      const versionId = req.json.data.relationships.appStoreVersion.data.id;
      const d = { id: 'rd-new', attributes: { ...req.json.data.attributes } };
      details.set(versionId, d);
      return json({ data: { type: 'appStoreReviewDetails', id: d.id, attributes: d.attributes } }, 201);
    }],
    ['PATCH', /^\/v1\/appStoreReviewDetails\/([^/]+)$/, (req, m) => {
      const d = [...details.values()].find(x => x.id === m[1])!;
      Object.assign(d.attributes, req.json.data.attributes);
      return json({ data: { type: 'appStoreReviewDetails', id: d.id, attributes: d.attributes } });
    }],
    // ---- Asset library and product page tests (item-only submissions) ----
    ['GET', /^\/v1\/(appAssetLibraryImages|appAssetLibraryVideos)\/([^/]+)$/, (_req, m) => {
      const asset = seed.assets?.[m[2]];
      const kind = m[1] === 'appAssetLibraryImages' ? 'image' : 'video';
      return asset && asset.kind === kind ? json({ data: { type: m[1], id: m[2], attributes: asset.attributes } }) : appleError(404, 'NOT_FOUND', `There is no resource of type '${m[1]}' with id '${m[2]}'`);
    }],
    ['GET', /^\/v1\/(appAssetLibraryImages|appAssetLibraryVideos)\/([^/]+)\/placements$/, (_req, m) =>
      json({ data: (seed.assets?.[m[2]]?.placements ?? []).map(id => ({ type: 'appAssetLibraryPlacements', id })) })],
    ['GET', /^\/v2\/appStoreVersionExperiments\/([^/]+)$/, (_req, m) => {
      const e = seed.experiments?.[m[1]];
      return e ? json({ data: { type: 'appStoreVersionExperiments', id: m[1], attributes: e } }) : appleError(404, 'NOT_FOUND', 'No such test');
    }],
  ]);

  const apple = fakeApple(routes);
  /** "METHOD /path" of every write, in order. */
  const writeLog = () => apple.writes().map(r => `${r.method} ${r.path}`);
  return { apple, versions, submissions, items, details, writeLog, submitAttempts: () => submitAttempts };
}

async function session(seed: Seed = {}) {
  const world = makeWorld(seed);
  const mcp = await connect({ fetchImpl: world.apple.fetch });
  return { ...world, ...mcp };
}

const PACKS: Pack[] = [
  { id: 'pack-1', identifier: 'levels', versions: [{ id: 'pv-2', version: '2', state: 'COMPLETE', release: 'PREPARE_FOR_SUBMISSION' }, { id: 'pv-1', version: '1', state: 'COMPLETE', release: 'READY_FOR_DISTRIBUTION' }] },
  { id: 'pack-2', identifier: 'music', versions: [{ id: 'pm-1', version: '1', state: 'PROCESSING', release: 'PREPARE_FOR_SUBMISSION' }] },
];

// =============================================================================
// asc_list_review_submissions
// =============================================================================

test('list: each submission with its state, version and what every item is', async () => {
  const s = await session({
    versions: [version('REJECTED')],
    submissions: [
      { id: 'sub-1', platform: PLATFORM, state: 'UNRESOLVED_ISSUES', versionForReview: V_NEW, submittedDate: '2026-12-01T10:00:00Z' },
      { id: 'sub-2', platform: PLATFORM, state: 'WAITING_FOR_REVIEW', submittedDate: '2026-12-05T10:00:00Z' },
    ],
    items: [
      item('sub-1', 'appStoreVersion', V_NEW, 'REJECTED'),
      item('sub-1', 'inAppPurchaseVersion', 'iap-9', 'ACCEPTED'),
      item('sub-2', 'appAssetLibraryImage', 'img-1', 'WAITING_FOR_REVIEW'),
    ],
  });
  const md = await s.call('asc_list_review_submissions');
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /\| sub-1 \| IOS \| UNRESOLVED_ISSUES \| 2026-12-01 10:00 UTC \| 1\.2\.0 \| app version REJECTED; in-app purchase ACCEPTED \|/);
  assert.match(md.text, /\| sub-2 \| IOS \| WAITING_FOR_REVIEW \| 2026-12-05 10:00 UTC \| none \(items only\) \| library image WAITING_FOR_REVIEW \|/);
  assert.match(md.text, /UNRESOLVED_ISSUES: Apple handed the submission back.*don't cancel it/);

  const list = s.apple.calls('GET', /^\/v1\/reviewSubmissions$/)[0];
  assert.equal(list.query.get('filter[app]'), APP_ID, 'defaults to the connection\'s app');
  assert.equal(list.query.get('include'), 'appStoreVersionForReview,items');
  assert.equal(list.query.get('limit[items]'), '50');
  const itemReads = s.apple.calls('GET', /\/items$/);
  assert.equal(itemReads.length, 2, 'one item read per submission with items');
  assert.ok(itemReads[0].query.get('include')!.split(',').includes('backgroundAssetVersion'));
  assert.ok(!itemReads[0].query.get('include')!.split(',').includes('appStoreVersionExperiment'), 'never both experiment kinds');

  const js = await s.call('asc_list_review_submissions', { response_format: 'json', state: 'UNRESOLVED_ISSUES' });
  assert.equal(js.json.count, 1);
  assert.equal(js.json.submissions[0].version_string, '1.2.0');
  assert.deepEqual(js.json.submissions[0].items.map((i: { kind: string; target_id: string; state: string }) => [i.kind, i.target_id, i.state]), [
    ['appStoreVersion', V_NEW, 'REJECTED'],
    ['inAppPurchaseVersion', 'iap-9', 'ACCEPTED'],
  ]);
  assert.equal(s.writeLog().length, 0);
  await s.close();
});

test('list: when Apple refuses the big include, items fall back to IDs, decoded to a kind number and target', async () => {
  const s = await session({
    versions: [version('WAITING_FOR_REVIEW')],
    submissions: [{ id: 'sub-1', platform: PLATFORM, state: 'WAITING_FOR_REVIEW', versionForReview: V_NEW }],
    items: [item('sub-1', 'appStoreVersion', V_NEW, 'WAITING_FOR_REVIEW')],
    refuseBigInclude: true,
  });
  const js = await s.call('asc_list_review_submissions', { response_format: 'json' });
  assert.equal(js.isError, false, js.text);
  assert.deepEqual(js.json.submissions[0].items[0], { id: item('sub-1', 'appStoreVersion', V_NEW, '').id, state: 'WAITING_FOR_REVIEW', kind_code: 1, target_id: V_NEW });
  assert.match((await s.call('asc_list_review_submissions')).text, /item of kind #1 WAITING_FOR_REVIEW/);
  await s.close();
});

// =============================================================================
// asc_submit_version_for_review
// =============================================================================

test('submit: the preview reads only; confirming creates the draft, adds the version and the pending asset pack, then submits', async () => {
  const s = await session({ versions: [version('PREPARE_FOR_SUBMISSION')], packs: PACKS });
  const preview = await s.call('asc_submit_version_for_review', { version_id: V_NEW });
  assert.equal(preview.isError, false, preview.text);
  assert.match(preview.text, /Preview only: nothing changed/);
  assert.match(preview.text, /Send version 1\.2\.0 \(IOS\) of Example App to App Review/);
  assert.match(preview.text, /state PREPARE_FOR_SUBMISSION, build 120/);
  assert.match(preview.text, /creates a new IOS review submission/);
  assert.match(preview.text, /levels version 2: will be added/);
  assert.match(preview.text, /music version 1: not added: the version is PROCESSING, not COMPLETE/);
  assert.deepEqual(s.writeLog(), [], 'a preview creates no draft and adds nothing');

  const res = await s.call('asc_submit_version_for_review', { version_id: V_NEW, confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /✅ Sent version 1\.2\.0 \(IOS\) of Example App to App Review\./);
  assert.match(res.text, /Submission ID:\*\* sub-new-1/);
  assert.match(res.text, /State:\*\* WAITING_FOR_REVIEW/);
  assert.match(res.text, /levels version 2: added/);
  assert.deepEqual(s.writeLog(), ['POST /v1/reviewSubmissions', 'POST /v1/reviewSubmissionItems', 'POST /v1/reviewSubmissionItems', 'PATCH /v1/reviewSubmissions/sub-new-1']);

  const [create, addVersion, addPack, submit] = s.apple.writes();
  assert.deepEqual(create.json, { data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: { data: { type: 'apps', id: APP_ID } } } } });
  assert.deepEqual(addVersion.json.data.relationships, {
    reviewSubmission: { data: { type: 'reviewSubmissions', id: 'sub-new-1' } },
    appStoreVersion: { data: { type: 'appStoreVersions', id: V_NEW } },
  });
  assert.deepEqual(addPack.json.data.relationships.backgroundAssetVersion, { data: { type: 'backgroundAssetVersions', id: 'pv-2' } });
  assert.deepEqual(submit.json, { data: { type: 'reviewSubmissions', id: 'sub-new-1', attributes: { submitted: true } } });
  assert.equal(s.submissions.get('sub-new-1')!.state, 'WAITING_FOR_REVIEW');
  assert.equal(s.apple.calls('GET', /^\/v1\/appStoreVersions\//)[0].query.get('include'), 'app,build', 'the app relationship is asked for');
  await s.close();
});

test('submit: an existing draft is reused, and include_asset_packs: false reads no packs', async () => {
  const s = await session({ versions: [version('PREPARE_FOR_SUBMISSION')], submissions: [{ id: 'sub-d', platform: PLATFORM, state: 'READY_FOR_REVIEW' }], packs: PACKS });
  const preview = await s.call('asc_submit_version_for_review', { version_id: V_NEW, include_asset_packs: false });
  assert.match(preview.text, /reuses this app's IOS draft submission sub-d/);
  assert.match(preview.text, /Asset packs:\*\* not included/);
  const res = await s.call('asc_submit_version_for_review', { version_id: V_NEW, include_asset_packs: false, confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(s.writeLog(), ['POST /v1/reviewSubmissionItems', 'PATCH /v1/reviewSubmissions/sub-d']);
  assert.equal(s.apple.calls('GET', /backgroundAssets/).length, 0);
  await s.close();
});

test('submit: when Apple says something is missing, every missing piece is listed and nothing is sent', async () => {
  const s = await session({ versions: [version('PREPARE_FOR_SUBMISSION', { missing: ['primaryCategory', 'usesNonExemptEncryption'] })] });
  const res = await s.call('asc_submit_version_for_review', { version_id: V_NEW, confirm: true });
  assert.equal(res.isError, true);
  assert.match(res.text, /primaryCategory/);
  assert.match(res.text, /usesNonExemptEncryption/);
  assert.match(res.text, /was not added, and nothing was sent to App Review/);
  assert.match(res.text, /empty draft submission sub-new-1 was created/);
  assert.deepEqual(s.writeLog(), ['POST /v1/reviewSubmissions', 'POST /v1/reviewSubmissionItems'], 'no submit after a refusal');
  await s.close();
});

test('submit: a lost answer to the final step is never retried and says what to check', async () => {
  const s = await session({ versions: [version('PREPARE_FOR_SUBMISSION')], submitTimeout: true });
  const res = await s.call('asc_submit_version_for_review', { version_id: V_NEW, confirm: true });
  assert.equal(res.isError, true);
  assert.match(res.text, /may or may not have been made/);
  assert.match(res.text, /unclear whether draft submission sub-new-1 was sent to App Review.*asc_list_review_submissions.*WAITING_FOR_REVIEW/);
  assert.equal(s.submitAttempts(), 1, 'the submit was sent once');
  await s.close();
});

test('submit: a version already on the app\'s draft (a submit that stopped half-way) is finished, not refused', async () => {
  const s = await session({
    versions: [version('READY_FOR_REVIEW')],
    submissions: [{ id: 'sub-d', platform: PLATFORM, state: 'READY_FOR_REVIEW', versionForReview: V_NEW }],
    items: [item('sub-d', 'appStoreVersion', V_NEW, 'READY_FOR_REVIEW')],
  });
  const preview = await s.call('asc_submit_version_for_review', { version_id: V_NEW });
  assert.match(preview.text, /already on this app's draft submission sub-d/);
  assert.deepEqual(s.writeLog(), []);
  const res = await s.call('asc_submit_version_for_review', { version_id: V_NEW, confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /finished the draft submission it was already on/);
  assert.deepEqual(s.writeLog(), ['PATCH /v1/reviewSubmissions/sub-d']);
  await s.close();
});

test('submit: after a rejection, the rejected item is resolved and the SAME submission goes back', async () => {
  const s = await session({
    versions: [version('REJECTED')],
    submissions: [{ id: 'sub-r', platform: PLATFORM, state: 'UNRESOLVED_ISSUES', versionForReview: V_NEW }],
    items: [item('sub-r', 'appStoreVersion', V_NEW, 'REJECTED'), item('sub-r', 'inAppPurchaseVersion', 'iap-1', 'READY_FOR_REVIEW')],
  });
  const preview = await s.call('asc_submit_version_for_review', { version_id: V_NEW });
  assert.match(preview.text, /handed back submission sub-r \(UNRESOLVED_ISSUES\)/);
  assert.match(preview.text, /marks its 1 rejected item as resolved and sends the same submission back/);
  assert.deepEqual(s.writeLog(), [], 'the preview never resubmits');

  const res = await s.call('asc_submit_version_for_review', { version_id: V_NEW, confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Sent version 1\.2\.0 \(IOS\) of Example App back to App Review/);
  const versionItem = item('sub-r', 'appStoreVersion', V_NEW, '').id;
  assert.deepEqual(s.writeLog(), [`PATCH /v1/reviewSubmissionItems/${versionItem}`, 'PATCH /v1/reviewSubmissions/sub-r'], 'no new submission is created');
  assert.deepEqual(s.apple.writes()[0].json.data.attributes, { resolved: true });
  assert.equal(s.items.get(item('sub-r', 'inAppPurchaseVersion', 'iap-1', '').id)!.state, 'WAITING_FOR_REVIEW', 'the in-app purchase rides along untouched');
  await s.close();
});

test('submit: a version already resolved inside a returned submission is sent back as it is', async () => {
  const s = await session({
    versions: [version('READY_FOR_REVIEW')],
    submissions: [{ id: 'sub-r', platform: PLATFORM, state: 'UNRESOLVED_ISSUES', versionForReview: V_NEW }],
    items: [item('sub-r', 'appStoreVersion', V_NEW, 'READY_FOR_REVIEW')],
  });
  const res = await s.call('asc_submit_version_for_review', { version_id: V_NEW, confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(s.writeLog(), ['PATCH /v1/reviewSubmissions/sub-r']);
  await s.close();
});

test('submit: refusals before anything is written (in-flight, not submittable, rejected for another version)', async () => {
  const inFlight = await session({ versions: [version('PREPARE_FOR_SUBMISSION')], submissions: [{ id: 'sub-w', platform: PLATFORM, state: 'WAITING_FOR_REVIEW' }] });
  const busy = await inFlight.call('asc_submit_version_for_review', { version_id: V_NEW, confirm: true });
  assert.equal(busy.isError, true);
  assert.match(busy.text, /already has a review submission with Apple \(sub-w, WAITING_FOR_REVIEW\).*asc_cancel_review_submission/);
  assert.deepEqual(inFlight.writeLog(), []);
  await inFlight.close();

  const released = await session({ versions: [version('READY_FOR_SALE', { buildId: undefined })] });
  const no = await released.call('asc_submit_version_for_review', { version_id: V_NEW, confirm: true });
  assert.equal(no.isError, true);
  assert.match(no.text, /it is READY_FOR_SALE.*Apple already approved it/);
  assert.match(no.text, /no build is attached/);
  assert.deepEqual(released.writeLog(), []);
  await released.close();

  const other = await session({ versions: [version('PREPARE_FOR_SUBMISSION')], submissions: [{ id: 'sub-r', platform: PLATFORM, state: 'UNRESOLVED_ISSUES', versionForReview: 'ver-other' }] });
  assert.match((await other.call('asc_submit_version_for_review', { version_id: V_NEW, confirm: true })).text, /different version \(ver-other\)/);
  assert.deepEqual(other.writeLog(), []);
  await other.close();
});

test('submit: an asset pack Apple refuses stops the submit and says what is already staged', async () => {
  const s = await session({ versions: [version('PREPARE_FOR_SUBMISSION')], packs: PACKS, refuseItems: ['pv-2'] });
  const res = await s.call('asc_submit_version_for_review', { version_id: V_NEW, confirm: true });
  assert.equal(res.isError, true);
  assert.match(res.text, /Apple refused asset pack levels \(version 2\), so submission sub-new-1 was NOT sent to App Review/);
  assert.match(res.text, /The version is on draft sub-new-1/);
  assert.match(res.text, /include_asset_packs: false/);
  assert.ok(!s.writeLog().some(w => w.startsWith('PATCH')), 'nothing is submitted');
  await s.close();
});

// =============================================================================
// asc_remove_version_from_submission
// =============================================================================

test('remove version: previews, then takes the version off the draft and reports its new state', async () => {
  const s = await session({
    versions: [version('READY_FOR_REVIEW')],
    submissions: [{ id: 'sub-d', platform: PLATFORM, state: 'READY_FOR_REVIEW', versionForReview: V_NEW }],
    items: [item('sub-d', 'appStoreVersion', V_NEW, 'READY_FOR_REVIEW')],
  });
  const versionItem = item('sub-d', 'appStoreVersion', V_NEW, '').id;
  const preview = await s.call('asc_remove_version_from_submission', { version_id: V_NEW });
  assert.match(preview.text, new RegExp(`Removes:\\*\\* item ${versionItem.replace(/[+/=]/g, '\\$&')} \\(the version\\) from draft submission sub-d`));
  assert.deepEqual(s.writeLog(), []);
  const res = await s.call('asc_remove_version_from_submission', { version_id: V_NEW, confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Version state now:\*\* PREPARE_FOR_SUBMISSION/);
  assert.deepEqual(s.writeLog(), [`DELETE /v1/reviewSubmissionItems/${versionItem}`]);
  await s.close();
});

test('remove version: a version on no draft, or inside a rejected submission, is refused with the right pointer', async () => {
  const editable = await session({ versions: [version('PREPARE_FOR_SUBMISSION')] });
  assert.match((await editable.call('asc_remove_version_from_submission', { version_id: V_NEW, confirm: true })).text, /not on a draft submission, so there is nothing to take off/);
  await editable.close();
  const returned = await session({
    versions: [version('READY_FOR_REVIEW')],
    submissions: [{ id: 'sub-r', platform: PLATFORM, state: 'UNRESOLVED_ISSUES', versionForReview: V_NEW }],
    items: [item('sub-r', 'appStoreVersion', V_NEW, 'READY_FOR_REVIEW')],
  });
  const res = await returned.call('asc_remove_version_from_submission', { version_id: V_NEW, confirm: true });
  assert.match(res.text, /resolved item of rejected submission sub-r.*asc_submit_version_for_review/);
  assert.deepEqual(returned.writeLog(), []);
  await returned.close();
});

// =============================================================================
// asc_submit_items_for_review
// =============================================================================

const image = (state: string, extra: Record<string, unknown> = {}) => ({ state, imageAsset: { templateUrl: 'https://example.com/{w}x{h}.png' }, specId: 'spec-1', ...extra });
const ITEM_SEED: Seed = {
  assets: {
    'img-1': { kind: 'image', attributes: image('PREPARE_FOR_SUBMISSION') },
    'img-ok': { kind: 'image', attributes: image('APPROVED') },
    'img-placed': { kind: 'image', attributes: image('PREPARE_FOR_SUBMISSION'), placements: ['pl-1'] },
    'img-busy': { kind: 'image', attributes: { state: 'UPLOAD_COMPLETE' } },
  },
  experiments: { 'exp-1': { state: 'PREPARE_FOR_SUBMISSION', platform: 'IOS' } },
};

test('items: preview checks every item; confirming creates a version-free draft, adds the items and submits', async () => {
  const s = await session(ITEM_SEED);
  const args = { asset_ids: ['img-1', 'img-ok'], experiment_ids: ['exp-1'] };
  const preview = await s.call('asc_submit_items_for_review', args);
  assert.equal(preview.isError, false, preview.text);
  assert.match(preview.text, /Items:\*\* library image img-1; product page test exp-1/);
  assert.match(preview.text, /Skipped:\*\* library image img-ok \(already APPROVED\)/);
  assert.match(preview.text, /creates a new IOS review submission without a version/);
  assert.deepEqual(s.writeLog(), []);

  const res = await s.call('asc_submit_items_for_review', { ...args, confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /✅ Sent 2 items to App Review without a version/);
  assert.deepEqual(s.writeLog(), ['POST /v1/reviewSubmissions', 'POST /v1/reviewSubmissionItems', 'POST /v1/reviewSubmissionItems', 'PATCH /v1/reviewSubmissions/sub-new-1']);
  const [, first, second] = s.apple.writes();
  assert.deepEqual(first.json.data.relationships.appAssetLibraryImage, { data: { type: 'appAssetLibraryImages', id: 'img-1' } });
  assert.deepEqual(second.json.data.relationships.appStoreVersionExperimentV2, { data: { type: 'appStoreVersionExperiments', id: 'exp-1' } });
  await s.close();
});

test('items: every problem is reported at once, and nothing is created', async () => {
  const s = await session(ITEM_SEED);
  const res = await s.call('asc_submit_items_for_review', { asset_ids: ['img-placed', 'img-busy'], confirm: true });
  assert.equal(res.isError, true);
  assert.match(res.text, /asset img-placed is placed \(pl-1\)/);
  assert.match(res.text, /asset img-busy is still being processed/);
  assert.deepEqual(s.writeLog(), []);
  assert.match((await s.call('asc_submit_items_for_review', {})).text, /Name at least one item/);
  assert.match((await s.call('asc_submit_items_for_review', { asset_ids: ['img-nope'] })).text, /No asset library image or video has the ID img-nope/);
  await s.close();
});

test('items: an item Apple refuses means nothing is submitted, and the answer says why', async () => {
  const s = await session({ ...ITEM_SEED, refuseItems: ['exp-1'] });
  const res = await s.call('asc_submit_items_for_review', { asset_ids: ['img-1'], experiment_ids: ['exp-1'], confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /⚠️ Not sent to App Review/);
  assert.match(res.text, /Apple refused 1 item/);
  assert.match(res.text, /library image img-1: added/);
  assert.match(res.text, /product page test exp-1: refused/);
  assert.ok(!s.writeLog().some(w => w.startsWith('PATCH')));
  await s.close();
});

test('items: Apple\'s one-version-free-submission-per-platform rule, and a draft holding a version, are refused up front', async () => {
  const busy = await session({
    ...ITEM_SEED,
    submissions: [{ id: 'sub-x', platform: PLATFORM, state: 'WAITING_FOR_REVIEW' }],
    items: [item('sub-x', 'appAssetLibraryImage', 'img-x', 'WAITING_FOR_REVIEW')],
  });
  assert.match((await busy.call('asc_submit_items_for_review', { asset_ids: ['img-1'], confirm: true })).text, /already has a version-free IOS submission with Apple \(sub-x, WAITING_FOR_REVIEW\)/);
  assert.deepEqual(busy.writeLog(), []);
  await busy.close();

  const withVersion = await session({
    ...ITEM_SEED,
    versions: [version('READY_FOR_REVIEW')],
    submissions: [{ id: 'sub-d', platform: PLATFORM, state: 'READY_FOR_REVIEW', versionForReview: V_NEW }],
    items: [item('sub-d', 'appStoreVersion', V_NEW, 'READY_FOR_REVIEW')],
  });
  assert.match((await withVersion.call('asc_submit_items_for_review', { asset_ids: ['img-1'], confirm: true })).text, /draft submission sub-d holds a version/);
  assert.deepEqual(withVersion.writeLog(), []);
  await withVersion.close();
});

// =============================================================================
// asc_remove_submission_items
// =============================================================================

test('remove items: drafts only; previews, then deletes only the named items', async () => {
  const s = await session({
    versions: [version('READY_FOR_REVIEW')],
    submissions: [
      { id: 'sub-d', platform: PLATFORM, state: 'READY_FOR_REVIEW', versionForReview: V_NEW },
      { id: 'sub-w', platform: 'MAC_OS', state: 'WAITING_FOR_REVIEW' },
    ],
    items: [item('sub-d', 'appStoreVersion', V_NEW, 'READY_FOR_REVIEW'), item('sub-d', 'backgroundAssetVersion', 'pv-2', 'READY_FOR_REVIEW')],
  });
  const packItem = item('sub-d', 'backgroundAssetVersion', 'pv-2', '').id;
  const preview = await s.call('asc_remove_submission_items', { submission_id: 'sub-d', item_ids: [packItem] });
  assert.match(preview.text, /Removes:\*\* asset pack READY_FOR_REVIEW/);
  assert.match(preview.text, /Stays on the draft:\*\* app version READY_FOR_REVIEW/);
  assert.deepEqual(s.writeLog(), []);
  const res = await s.call('asc_remove_submission_items', { submission_id: 'sub-d', item_ids: [packItem], confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(s.writeLog(), [`DELETE /v1/reviewSubmissionItems/${packItem}`]);

  assert.match((await s.call('asc_remove_submission_items', { submission_id: 'sub-w', item_ids: ['x'], confirm: true })).text, /not a draft.*asc_cancel_review_submission/);
  assert.match((await s.call('asc_remove_submission_items', { submission_id: 'sub-d', item_ids: ['not-mine'], confirm: true })).text, /Not items of submission sub-d: not-mine/);
  assert.equal(s.writeLog().length, 1);
  await s.close();
});

// =============================================================================
// asc_cancel_review_submission
// =============================================================================

test('cancel: the preview lists every other item and how it comes back; confirming withdraws', async () => {
  const s = await session({
    versions: [version('WAITING_FOR_REVIEW')],
    submissions: [{ id: 'sub-w', platform: PLATFORM, state: 'WAITING_FOR_REVIEW', versionForReview: V_NEW }],
    items: [
      item('sub-w', 'appStoreVersion', V_NEW, 'WAITING_FOR_REVIEW'),
      item('sub-w', 'inAppPurchaseVersion', 'iap-1', 'WAITING_FOR_REVIEW'),
      item('sub-w', 'backgroundAssetVersion', 'pv-2', 'WAITING_FOR_REVIEW'),
    ],
  });
  const preview = await s.call('asc_cancel_review_submission', { submission_id: 'sub-w' });
  assert.match(preview.text, /Withdraw submission sub-w \(WAITING_FOR_REVIEW\)/);
  assert.match(preview.text, /in-app purchase WAITING_FOR_REVIEW \(iap-1\): re-add with App Store Connect's "Add for Review" panel/);
  assert.match(preview.text, /asset pack WAITING_FOR_REVIEW \(pv-2\): re-add with asc_submit_version_for_review/);
  assert.match(preview.text, /1 of them can only be re-added by hand/);
  assert.deepEqual(s.writeLog(), []);

  const res = await s.call('asc_cancel_review_submission', { submission_id: 'sub-w', confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Withdrew submission sub-w/);
  assert.match(res.text, /State now:\*\* CANCELING/);
  assert.deepEqual(s.apple.writes()[0].json, { data: { type: 'reviewSubmissions', id: 'sub-w', attributes: { canceled: true } } });
  await s.close();
});

test('cancel: a rejected submission and a draft are refused, with what to do instead', async () => {
  const s = await session({
    submissions: [
      { id: 'sub-r', platform: PLATFORM, state: 'UNRESOLVED_ISSUES' },
      { id: 'sub-d', platform: 'MAC_OS', state: 'READY_FOR_REVIEW' },
    ],
  });
  assert.match((await s.call('asc_cancel_review_submission', { submission_id: 'sub-r', confirm: true })).text, /UNRESOLVED_ISSUES: Apple handed it back.*asc_submit_version_for_review/);
  assert.match((await s.call('asc_cancel_review_submission', { submission_id: 'sub-d', confirm: true })).text, /draft that was never sent to Apple/);
  assert.deepEqual(s.writeLog(), []);
  await s.close();
});

// =============================================================================
// App Review information
// =============================================================================

test('review info: a missing record is reported (not an error), then created; the password is never shown', async () => {
  const s = await session({ reviewDetail404: true });
  const none = await s.call('asc_get_app_review_info', { version_id: V_NEW });
  assert.equal(none.isError, false, none.text);
  assert.match(none.text, /has no App Review information.*asc_set_app_review_info/);
  assert.equal((await s.call('asc_get_app_review_info', { version_id: V_NEW, response_format: 'json' })).json.exists, false);

  const res = await s.call('asc_set_app_review_info', {
    version_id: V_NEW,
    contact_first_name: 'Aisyah',
    contact_email: 'review@example.com',
    demo_account_required: true,
    demo_account_name: 'demo@example.com',
    demo_account_password: 'S3cret-pass!',
  });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Created the App Review information of version ver-120/);
  assert.ok(!res.text.includes('S3cret-pass!'), 'the password is never echoed');
  assert.match(res.text, /\(set, hidden\)/);
  const post = s.apple.calls('POST', /appStoreReviewDetails$/)[0];
  assert.deepEqual(post.json.data.relationships, { appStoreVersion: { data: { type: 'appStoreVersions', id: V_NEW } } });
  assert.equal(post.json.data.attributes.demoAccountPassword, 'S3cret-pass!', 'the password is sent to Apple');
  assert.equal(post.json.data.attributes.contactLastName, undefined, 'fields not passed are not sent');
  await s.close();
});

test('review info: an existing record is patched with only the given fields, and read back masked', async () => {
  const s = await session({
    reviewDetails: { [V_NEW]: { id: 'rd-1', attributes: { contactFirstName: 'Aisyah', contactEmail: 'review@example.com', demoAccountPassword: 'old-pass', notes: 'Old notes' } } },
  });
  const res = await s.call('asc_set_app_review_info', { version_id: V_NEW, notes: 'Tap Settings → Demo to see the feature.' });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Updated the App Review information/);
  const patch = s.apple.calls('PATCH', /appStoreReviewDetails\/rd-1$/)[0];
  assert.deepEqual(patch.json, { data: { type: 'appStoreReviewDetails', id: 'rd-1', attributes: { notes: 'Tap Settings → Demo to see the feature.' } } });

  const md = await s.call('asc_get_app_review_info', { version_id: V_NEW });
  assert.match(md.text, /contactFirstName:\*\* Aisyah/);
  assert.match(md.text, /demoAccountPassword:\*\* \(set, hidden\)/);
  assert.ok(!md.text.includes('old-pass'));
  const js = await s.call('asc_get_app_review_info', { version_id: V_NEW, response_format: 'json' });
  assert.equal(js.json.demoAccountPassword, '(set, hidden)');
  assert.equal(js.json.notes, 'Tap Settings → Demo to see the feature.');

  const nothing = await s.call('asc_set_app_review_info', { version_id: V_NEW });
  assert.match(nothing.text, /Nothing to change/);
  assert.equal((await s.call('asc_set_app_review_info', { version_id: V_NEW, contact_email: 'not an email' })).isError, true);
  assert.equal(s.apple.calls('PATCH', /appStoreReviewDetails/).length, 1);
  await s.close();
});
