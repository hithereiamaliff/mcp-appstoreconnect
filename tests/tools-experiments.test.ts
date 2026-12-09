/**
 * Product page optimization tests (A/B tests of the store page) against a fake
 * App Store Connect: listing and reading, creating with rollback, and the
 * confirm guard on updating, deleting and applying a treatment.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_ID, appleError, connect, empty, fakeApple, json, type Responder } from './helpers.js';

const EXP = '/v2/appStoreVersionExperiments';

const experiment = (attributes: Record<string, unknown> = {}, id = 'exp-1') => ({
  id,
  type: 'appStoreVersionExperiments',
  attributes: { name: 'Ebony', platform: 'IOS', trafficProportion: 30, ...attributes },
  relationships: {
    latestControlVersion: { data: { type: 'appStoreVersions', id: 'ver-live' } },
    appStoreVersionExperimentTreatments: { data: [{ type: 'appStoreVersionExperimentTreatments', id: 'tr-a' }] },
  },
});

const treatment = (attributes: Record<string, unknown> = {}, id = 'tr-a') => ({
  id,
  type: 'appStoreVersionExperimentTreatments',
  attributes: { name: 'Treatment A', ...attributes },
  relationships: {
    appStoreVersionExperimentV2: { data: { type: 'appStoreVersionExperiments', id: 'exp-1' } },
    appStoreVersionExperimentTreatmentLocalizations: {
      data: [
        { type: 'appStoreVersionExperimentTreatmentLocalizations', id: 'trl-en' },
        { type: 'appStoreVersionExperimentTreatmentLocalizations', id: 'trl-ms' },
      ],
    },
  },
});

const treatmentLocalization = (id: string, locale: string) => ({ id, type: 'appStoreVersionExperimentTreatmentLocalizations', attributes: { locale } });
const liveVersion = (attributes: Record<string, unknown> = {}) => ({
  id: 'ver-live',
  type: 'appStoreVersions',
  attributes: { versionString: '1.10.1', appVersionState: 'READY_FOR_DISTRIBUTION', platform: 'IOS', ...attributes },
});

// =============================================================================
// Reading
// =============================================================================

test('tests are listed with treatments and the live version, filtering the platform after the read', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/appStoreVersionExperimentsV2`]: () =>
      json({
        data: [experiment({ state: 'PREPARE_FOR_SUBMISSION' }), experiment({ platform: 'MAC_OS', state: 'COMPLETED' }, 'exp-mac')],
        included: [treatment(), liveVersion()],
        meta: { paging: { total: 2, limit: 50 } },
      }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_experiments', { platform: 'IOS' });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /\| Ebony \| IOS \| PREPARE_FOR_SUBMISSION \| 30% \|  \|  \| 1\.10\.1 \| Treatment A \| exp-1 \|/);
  assert.ok(!md.text.includes('exp-mac'));
  assert.match(md.text, /filtered after reading/);
  const listCall = apple.apiCalls()[0];
  assert.equal(listCall.query.get('filter[platform]'), null, 'Apple has no platform filter here');
  assert.equal(listCall.query.get('include'), 'appStoreVersionExperimentTreatments,latestControlVersion');

  const js = await call('asc_list_experiments', { response_format: 'json' });
  assert.equal(js.json.experiments.length, 2);
  assert.deepEqual(js.json.experiments[0], {
    id: 'exp-1',
    name: 'Ebony',
    platform: 'IOS',
    state: 'PREPARE_FOR_SUBMISSION',
    trafficProportion: 30,
    controlVersionId: 'ver-live',
    controlVersionString: '1.10.1',
    treatments: [{ id: 'tr-a', name: 'Treatment A' }],
  });
  await close();
});

test('a test is read with each treatment\'s localization IDs by language', async () => {
  const apple = fakeApple({
    [`GET ${EXP}/exp-1`]: () => json({ data: experiment({ state: 'APPROVED' }), included: [liveVersion()] }),
    [`GET ${EXP}/exp-1/appStoreVersionExperimentTreatments`]: () =>
      json({ data: [treatment()], included: [treatmentLocalization('trl-en', 'en-US'), treatmentLocalization('trl-ms', 'ms')] }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const js = await call('asc_get_experiment', { experiment_id: 'exp-1', response_format: 'json' });
  assert.deepEqual(js.json.treatments, [{ id: 'tr-a', name: 'Treatment A', localizations: { 'en-US': 'trl-en', ms: 'trl-ms' } }]);
  assert.equal(js.json.controlVersionString, '1.10.1');
  const md = await call('asc_get_experiment', { experiment_id: 'exp-1' });
  assert.match(md.text, /\| Treatment A \| tr-a \| same as the original \|  \| en-US: trl-en, ms: trl-ms \|/);
  assert.match(md.text, /Results are not available through Apple's API/);
  await close();
});

// =============================================================================
// Creating
// =============================================================================

/** Routes for creating exp-1: two treatments, the first already seeded with an en-US localization. */
function createRoutes(extra: Record<string, Responder> = {}): Record<string, Responder> {
  let treatments = 0;
  let localizations = 0;
  return {
    [`POST ${EXP}`]: () => json({ data: experiment({ state: 'PREPARE_FOR_SUBMISSION' }) }, 201),
    [`GET ${EXP}/exp-1`]: () => json({ data: experiment() }),
    'GET /v1/appStoreVersions/ver-live/appStoreVersionLocalizations': () => json({ data: [treatmentLocalization('vl-en', 'en-US'), treatmentLocalization('vl-ms', 'ms')] }),
    'POST /v1/appStoreVersionExperimentTreatments': req => {
      treatments++;
      return json({ data: { id: `tr-${treatments}`, type: 'appStoreVersionExperimentTreatments', attributes: req.json.data.attributes } }, 201);
    },
    'GET /v1/appStoreVersionExperimentTreatments/tr-1/appStoreVersionExperimentTreatmentLocalizations': () => json({ data: [treatmentLocalization('seeded-en', 'en-US')] }),
    'GET /v1/appStoreVersionExperimentTreatments/tr-2/appStoreVersionExperimentTreatmentLocalizations': () => json({ data: [] }),
    'POST /v1/appStoreVersionExperimentTreatmentLocalizations': req => {
      localizations++;
      return json({ data: treatmentLocalization(`new-${localizations}`, req.json.data.attributes.locale) }, 201);
    },
    [`DELETE ${EXP}/exp-1`]: () => empty(),
    ...extra,
  };
}

test('a test is created with its treatments and a localization per language of the live version', async () => {
  const apple = fakeApple(createRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const res = await call('asc_create_experiment', {
    name: 'Ebony',
    traffic_proportion: 30,
    treatments: [{ name: 'Dark' }, { name: 'Alt icon', app_icon_name: 'AppIconAlt' }],
  });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Created product page test "Ebony" \(ID exp-1\) with 2 treatments/);
  assert.match(res.text, /\| Dark \| tr-1 \| same as the original \|  \| en-US: seeded-en, ms: new-1 \|/);
  assert.match(res.text, /\| Alt icon \| tr-2 \| AppIconAlt \|  \| en-US: new-2, ms: new-3 \|/);

  assert.deepEqual(apple.calls('POST', /^\/v2\/appStoreVersionExperiments$/)[0].json, {
    data: {
      type: 'appStoreVersionExperiments',
      attributes: { name: 'Ebony', platform: 'IOS', trafficProportion: 30 },
      relationships: { app: { data: { type: 'apps', id: APP_ID } } },
    },
  });
  const treatmentPosts = apple.calls('POST', /appStoreVersionExperimentTreatments$/);
  assert.deepEqual(treatmentPosts[0].json.data.relationships, { appStoreVersionExperimentV2: { data: { type: 'appStoreVersionExperiments', id: 'exp-1' } } });
  assert.deepEqual(treatmentPosts[1].json.data.attributes, { name: 'Alt icon', appIconName: 'AppIconAlt' });
  const localizationPosts = apple.calls('POST', /TreatmentLocalizations$/);
  assert.equal(localizationPosts.length, 3, 'the seeded en-US localization is not created twice');
  assert.deepEqual(localizationPosts[0].json.data.relationships, { appStoreVersionExperimentTreatment: { data: { type: 'appStoreVersionExperimentTreatments', id: 'tr-1' } } });
  assert.equal(apple.calls('DELETE', /./).length, 0);

  // Languages given explicitly: the live version is not read.
  const explicit = fakeApple(createRoutes());
  const second = await connect({ fetchImpl: explicit.fetch });
  await second.call('asc_create_experiment', { name: 'X', traffic_proportion: 10, treatments: [{ name: 'B' }], locales: ['ms'] });
  assert.equal(explicit.calls('GET', /appStoreVersionLocalizations$/).length, 0);
  assert.deepEqual(explicit.calls('POST', /TreatmentLocalizations$/).map(r => r.json.data.attributes.locale), ['ms']);
  await second.close();
  await close();
});

test('if a treatment can\'t be created, the draft test is deleted again (and a failed clean-up is reported)', async () => {
  const failing = fakeApple(createRoutes({ 'POST /v1/appStoreVersionExperimentTreatments': () => appleError(409, 'ENTITY_ERROR.ATTRIBUTE.INVALID', 'The treatment name is too long.') }));
  const { call, close } = await connect({ fetchImpl: failing.fetch });
  const res = await call('asc_create_experiment', { name: 'Ebony', traffic_proportion: 30, treatments: [{ name: 'Dark' }] });
  assert.equal(res.isError, true);
  assert.match(res.text, /treatment name is too long/);
  assert.match(res.text, /draft test exp-1 was deleted again, so nothing is left behind/);
  assert.equal(failing.calls('DELETE', /^\/v2\/appStoreVersionExperiments\/exp-1$/).length, 1);
  assert.equal(failing.calls('POST', /appStoreVersionExperimentTreatments$/).length, 1, 'the failed write is not retried');
  await close();

  const stuck = fakeApple(
    createRoutes({
      'POST /v1/appStoreVersionExperimentTreatments': () => appleError(409, 'ENTITY_ERROR', 'Nope.'),
      [`DELETE ${EXP}/exp-1`]: () => appleError(409, 'STATE_ERROR', 'Cannot delete.'),
    }),
  );
  const second = await connect({ fetchImpl: stuck.fetch });
  const text = (await second.call('asc_create_experiment', { name: 'Ebony', traffic_proportion: 30, treatments: [{ name: 'Dark' }] })).text;
  assert.match(text, /Deleting the draft test exp-1 failed too: delete it with asc_delete_experiment/);
  await second.close();
});

// =============================================================================
// Updating, deleting, applying (guarded)
// =============================================================================

test('updating a test previews the change (and warns about starting) until confirmed', async () => {
  const apple = fakeApple({
    [`GET ${EXP}/exp-1`]: () => json({ data: experiment({ state: 'ACCEPTED' }) }),
    [`PATCH ${EXP}/exp-1`]: req => json({ data: experiment({ state: 'ACCEPTED', ...req.json.data.attributes, startDate: '2026-12-10T08:00:00Z' }) }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const nothing = await call('asc_update_experiment', { experiment_id: 'exp-1' });
  assert.match(nothing.text, /Nothing to change/);

  const preview = await call('asc_update_experiment', { experiment_id: 'exp-1', traffic_proportion: 50, start: true });
  assert.match(preview.text, /Preview only: nothing changed/);
  assert.match(preview.text, /\| Traffic \| 30% \| 50% \|/);
  assert.match(preview.text, /\| Running \| not started \| started now \|/);
  assert.match(preview.text, /can't be undone/);
  assert.equal(apple.writes().length, 0);

  const done = await call('asc_update_experiment', { experiment_id: 'exp-1', traffic_proportion: 50, start: true, confirm: true });
  assert.equal(done.isError, false, done.text);
  assert.match(done.text, /Updated product page test Ebony: it has started/);
  assert.deepEqual(apple.calls('PATCH', /exp-1$/)[0].json, {
    data: { type: 'appStoreVersionExperiments', id: 'exp-1', attributes: { trafficProportion: 50, started: true } },
  });
  await close();
});

test('only a test that has not started and is not in review can be deleted, and only with confirm', async () => {
  const states: Record<string, Record<string, unknown>> = {
    'exp-started': { state: 'APPROVED', startDate: '2026-11-01T00:00:00Z' },
    'exp-review': { state: 'WAITING_FOR_REVIEW' },
    'exp-draft': { state: 'PREPARE_FOR_SUBMISSION' },
  };
  const routes: Record<string, Responder> = {};
  for (const [id, attributes] of Object.entries(states)) {
    routes[`GET ${EXP}/${id}`] = () => json({ data: experiment(attributes, id) });
    routes[`DELETE ${EXP}/${id}`] = () => empty();
  }
  const apple = fakeApple(routes);
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const started = await call('asc_delete_experiment', { experiment_id: 'exp-started', confirm: true });
  assert.equal(started.isError, true);
  assert.match(started.text, /started on 2026-11-01 00:00 UTC, and Apple only deletes a test before it starts.*Stop Test/);
  const review = await call('asc_delete_experiment', { experiment_id: 'exp-review', confirm: true });
  assert.match(review.text, /WAITING_FOR_REVIEW.*asc_cancel_review_submission/);
  const preview = await call('asc_delete_experiment', { experiment_id: 'exp-draft' });
  assert.match(preview.text, /Preview only/);
  assert.equal(apple.writes().length, 0);
  const done = await call('asc_delete_experiment', { experiment_id: 'exp-draft', confirm: true });
  assert.match(done.text, /Deleted product page test Ebony/);
  assert.equal(apple.calls('DELETE', /exp-draft$/).length, 1);
  await close();
});

/** Routes for applying tr-a of a running test to the live version. */
function applyRoutes(overrides: { sibling?: Record<string, unknown>; version?: Record<string, unknown>; experiment?: Record<string, unknown> } = {}): Record<string, Responder> {
  return {
    'GET /v1/appStoreVersionExperimentTreatments/tr-a': () => json({ data: treatment() }),
    [`GET ${EXP}/exp-1`]: () => json({ data: experiment({ state: 'APPROVED', startDate: '2026-11-01T00:00:00Z', ...overrides.experiment }) }),
    [`GET ${EXP}/exp-1/appStoreVersionExperimentTreatments`]: () => json({ data: [treatment(), treatment({ name: 'Treatment B', ...overrides.sibling }, 'tr-b')] }),
    'GET /v1/appStoreVersions/ver-live': () => json({ data: liveVersion(overrides.version) }),
    'POST /v1/appStoreVersionPromotions': () => json({ data: { type: 'appStoreVersionPromotions', id: 'promo-1' } }, 201),
  };
}

test('applying a treatment checks Apple\'s rules first, previews, and posts a promotion only with confirm', async () => {
  const args = { treatment_id: 'tr-a', version_id: 'ver-live' };

  const alreadyApplied = fakeApple(applyRoutes({ sibling: { promotedDate: '2026-11-20T00:00:00Z' } }));
  let session = await connect({ fetchImpl: alreadyApplied.fetch });
  assert.match((await session.call('asc_apply_treatment', { ...args, confirm: true })).text, /treatment tr-b of this test was already applied/);
  assert.equal(alreadyApplied.writes().length, 0);
  await session.close();

  const wrongState = fakeApple(applyRoutes({ version: { appVersionState: 'WAITING_FOR_REVIEW' } }));
  session = await connect({ fetchImpl: wrongState.fetch });
  assert.match((await session.call('asc_apply_treatment', { ...args, confirm: true })).text, /version 1\.10\.1 is WAITING_FOR_REVIEW/);
  await session.close();

  const wrongPlatform = fakeApple(applyRoutes({ version: { platform: 'MAC_OS' } }));
  session = await connect({ fetchImpl: wrongPlatform.fetch });
  assert.match((await session.call('asc_apply_treatment', { ...args, confirm: true })).text, /the version is MAC_OS and the test is IOS/);
  assert.equal(wrongPlatform.writes().length, 0);
  await session.close();

  const apple = fakeApple(applyRoutes());
  session = await connect({ fetchImpl: apple.fetch });
  const preview = await session.call('asc_apply_treatment', args);
  assert.match(preview.text, /Preview only/);
  assert.match(preview.text, /Stops the running test:\*\* yes, for good/);
  assert.equal(apple.writes().length, 0);
  const done = await session.call('asc_apply_treatment', { ...args, confirm: true });
  assert.equal(done.isError, false, done.text);
  assert.match(done.text, /Applied treatment Treatment A to version 1\.10\.1.*The test was running and is now stopped/);
  assert.deepEqual(apple.calls('POST', /appStoreVersionPromotions$/)[0].json, {
    data: {
      type: 'appStoreVersionPromotions',
      relationships: {
        appStoreVersion: { data: { type: 'appStoreVersions', id: 'ver-live' } },
        appStoreVersionExperimentTreatment: { data: { type: 'appStoreVersionExperimentTreatments', id: 'tr-a' } },
      },
    },
  });
  await session.close();
});
