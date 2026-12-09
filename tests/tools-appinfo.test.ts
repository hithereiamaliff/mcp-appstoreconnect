/**
 * App information tools: app info records, names and subtitles per language,
 * categories and the age rating questionnaire, against a fake App Store Connect.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_ID, appleError, connect, fakeApple, json, resource, type Responder } from './helpers.js';

const LIVE_INFO = resource(
  'appInfos',
  'info-live',
  { state: 'READY_FOR_DISTRIBUTION', appStoreState: 'READY_FOR_SALE', appStoreAgeRating: 'FOUR_PLUS' },
  { primaryCategory: { type: 'appCategories', id: 'UTILITIES' }, secondaryCategory: null },
);
const EDIT_INFO = resource(
  'appInfos',
  'info-edit',
  { state: 'PREPARE_FOR_SUBMISSION', appStoreState: 'PREPARE_FOR_SUBMISSION', appStoreAgeRating: 'FOUR_PLUS' },
  { primaryCategory: { type: 'appCategories', id: 'PRODUCTIVITY' }, secondaryCategory: { type: 'appCategories', id: 'UTILITIES' } },
);

const infosRoute = (infos = [LIVE_INFO, EDIT_INFO]): Responder => () => json({ data: infos });
const LOCALIZATION = resource('appInfoLocalizations', 'loc-1', {
  locale: 'en-US',
  name: 'Example App',
  subtitle: 'Do things',
  privacyPolicyUrl: 'https://example.com/privacy',
  privacyChoicesUrl: null,
});

test('asc_list_app_infos shows the live and the editable record with their categories', async () => {
  const apple = fakeApple({ [`GET /v1/apps/${APP_ID}/appInfos`]: infosRoute() });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_app_infos');
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /\| READY_FOR_DISTRIBUTION \| no \| FOUR_PLUS \| UTILITIES \|  \| info-live \|/);
  assert.match(md.text, /\| PREPARE_FOR_SUBMISSION \| yes \| FOUR_PLUS \| PRODUCTIVITY \| UTILITIES \| info-edit \|/);
  assert.equal(apple.calls('GET', /appInfos$/)[0].query.get('include'), 'primaryCategory,secondaryCategory');
  const js = await call('asc_list_app_infos', { response_format: 'json' });
  assert.equal(js.json.count, 2);
  assert.deepEqual(
    js.json.app_infos.map((i: { id: string; editable: boolean; primaryCategory: string | null; secondaryCategory: string | null }) => [i.id, i.editable, i.primaryCategory, i.secondaryCategory]),
    [
      ['info-live', false, 'UTILITIES', null],
      ['info-edit', true, 'PRODUCTIVITY', 'UTILITIES'],
    ],
  );
  await close();
});

test('asc_list_app_info_localizations uses the editable record unless told otherwise', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/appInfos`]: infosRoute(),
    'GET /v1/appInfos/info-edit/appInfoLocalizations': () => json({ data: [LOCALIZATION] }),
    'GET /v1/appInfos/info-live/appInfoLocalizations': () => json({ data: [] }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_app_info_localizations');
  assert.match(md.text, /app info info-edit, PREPARE_FOR_SUBMISSION/);
  assert.match(md.text, /\| en-US \| Example App \| Do things \| https:\/\/example\.com\/privacy \| loc-1 \|/);

  const before = apple.calls('GET', /\/appInfos$/).length;
  const js = await call('asc_list_app_info_localizations', { app_info_id: 'info-live', response_format: 'json' });
  assert.equal(js.json.app_info_id, 'info-live');
  assert.equal(js.json.count, 0);
  assert.equal(apple.calls('GET', /\/appInfos$/).length, before, 'an explicit app_info_id needs no look-up');
  await close();

  // With nothing being edited, the live record is read.
  const liveOnly = fakeApple({
    [`GET /v1/apps/${APP_ID}/appInfos`]: infosRoute([LIVE_INFO]),
    'GET /v1/appInfos/info-live/appInfoLocalizations': () => json({ data: [LOCALIZATION] }),
  });
  const second = await connect({ fetchImpl: liveOnly.fetch });
  assert.match((await second.call('asc_list_app_info_localizations')).text, /app info info-live, READY_FOR_DISTRIBUTION/);
  await second.close();
});

test('asc_get_app_info_localization shows one language, name first', async () => {
  const apple = fakeApple({ 'GET /v1/appInfoLocalizations/loc-1': () => json({ data: LOCALIZATION }) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_app_info_localization', { localization_id: 'loc-1' });
  assert.match(md.text, /### App info localization en-US\n\n- \*\*locale:\*\* en-US\n- \*\*name:\*\* Example App\n- \*\*subtitle:\*\* Do things/);
  const js = await call('asc_get_app_info_localization', { localization_id: 'loc-1', response_format: 'json' });
  assert.equal(js.json.subtitle, 'Do things');
  await close();
});

test('asc_update_app_info_localization sends only the given fields, within Apple\'s limits', async () => {
  const apple = fakeApple({
    'PATCH /v1/appInfoLocalizations/loc-1': req => json({ data: { ...LOCALIZATION, attributes: { ...LOCALIZATION.attributes, ...req.json.data.attributes } } }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  assert.match((await call('asc_update_app_info_localization', { localization_id: 'loc-1' })).text, /Nothing to change/);
  const tooLong = await call('asc_update_app_info_localization', { localization_id: 'loc-1', subtitle: 'x'.repeat(31) });
  assert.equal(tooLong.isError, true);
  assert.equal(apple.writes().length, 0);

  const res = await call('asc_update_app_info_localization', { localization_id: 'loc-1', subtitle: 'Faster things', privacy_choices_url: 'https://example.com/choices' });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Updated app info localization loc-1 \(en-US\)/);
  assert.deepEqual(apple.calls('PATCH', /appInfoLocalizations/)[0].json, {
    data: { type: 'appInfoLocalizations', id: 'loc-1', attributes: { subtitle: 'Faster things', privacyChoicesUrl: 'https://example.com/choices' } },
  });
  await close();
});

test('asc_list_app_categories lists top-level categories with their subcategories', async () => {
  const apple = fakeApple({
    'GET /v1/appCategories': () =>
      json({
        data: [
          resource('appCategories', 'GAMES', { platforms: ['IOS', 'MAC_OS'] }, { subcategories: [{ type: 'appCategories', id: 'GAMES_PUZZLE' }, { type: 'appCategories', id: 'GAMES_ACTION' }] }),
          resource('appCategories', 'PRODUCTIVITY', { platforms: ['IOS'] }, { subcategories: [] }),
        ],
        included: [resource('appCategories', 'GAMES_PUZZLE', { platforms: ['IOS'] }), resource('appCategories', 'GAMES_ACTION', { platforms: ['IOS'] })],
      }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_app_categories', { platform: 'IOS' });
  assert.match(md.text, /\| GAMES \| IOS, MAC_OS \| GAMES_PUZZLE, GAMES_ACTION \|/);
  assert.match(md.text, /\| PRODUCTIVITY \| IOS \|  \|/);
  const q = apple.calls('GET', /appCategories/)[0].query;
  assert.equal(q.get('filter[platforms]'), 'IOS');
  assert.equal(q.get('exists[parent]'), 'false');
  assert.equal(q.get('include'), 'subcategories');
  const js = await call('asc_list_app_categories', { response_format: 'json' });
  assert.deepEqual(js.json.categories[0].subcategories, ['GAMES_PUZZLE', 'GAMES_ACTION']);
  assert.equal(apple.calls('GET', /appCategories/)[1].query.has('filter[platforms]'), false);
  await close();
});

test('asc_set_app_categories changes only the categories passed, on the editable record; null clears', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/appInfos`]: infosRoute(),
    'PATCH /v1/appInfos/info-edit': () => json({ data: EDIT_INFO }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  assert.match((await call('asc_set_app_categories', {})).text, /Nothing to change/);
  assert.equal(apple.writes().length, 0);

  const res = await call('asc_set_app_categories', { primary_category: 'PRODUCTIVITY', secondary_category: null });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /primaryCategory → PRODUCTIVITY and secondaryCategory → none/);
  assert.deepEqual(apple.calls('PATCH', /appInfos/)[0].json, {
    data: {
      type: 'appInfos',
      id: 'info-edit',
      relationships: { primaryCategory: { data: { type: 'appCategories', id: 'PRODUCTIVITY' } }, secondaryCategory: { data: null } },
    },
  });
  await close();

  // Only a live record: Apple's refusal comes with the reason and the way out.
  const liveOnly = fakeApple({
    [`GET /v1/apps/${APP_ID}/appInfos`]: infosRoute([LIVE_INFO]),
    'PATCH /v1/appInfos/info-live': () => appleError(409, 'STATE_ERROR', 'The app info is not editable in its current state.'),
  });
  const second = await connect({ fetchImpl: liveOnly.fetch });
  const refused = await second.call('asc_set_app_categories', { primary_category: 'UTILITIES' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /not editable.*no version in preparation.*asc_create_version/);
  await second.close();
});

const DECLARATION = resource('ageRatingDeclarations', 'decl-1', {
  violenceCartoonOrFantasy: 'NONE',
  gambling: false,
  socialMedia: null,
  sharedLocation: null,
  datingAndRelationships: false,
  kidsAgeBand: null,
});

test('asc_get_age_rating_declaration lists the answers and the questions still open', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/appInfos`]: infosRoute(),
    'GET /v1/appInfos/info-edit/ageRatingDeclaration': () => json({ data: DECLARATION }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_age_rating_declaration');
  assert.match(md.text, /declaration decl-1/);
  assert.match(md.text, /- \*\*gambling:\*\* no/);
  assert.match(md.text, /- \*\*socialMedia:\*\* not answered/);
  assert.match(md.text, /Not answered yet: socialMedia, sharedLocation\./);
  const js = await call('asc_get_age_rating_declaration', { response_format: 'json' });
  assert.deepEqual(js.json.unanswered, ['socialMedia', 'sharedLocation'], 'kidsAgeBand null is an answer, not an open question');
  assert.equal(js.json.declaration_id, 'decl-1');
  await close();
});

test('asc_update_age_rating_declaration maps answers to Apple\'s names and can find the declaration itself', async () => {
  const patched: Responder = req =>
    json({ data: { ...DECLARATION, attributes: { ...DECLARATION.attributes, ...req.json.data.attributes, datingAndRelationships: null } } });
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/appInfos`]: infosRoute(),
    'GET /v1/appInfos/info-edit/ageRatingDeclaration': () => json({ data: DECLARATION }),
    'PATCH /v1/ageRatingDeclarations/decl-1': patched,
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  assert.match((await call('asc_update_age_rating_declaration', { declaration_id: 'decl-1' })).text, /Nothing to change/);
  assert.equal(apple.writes().length, 0);

  const res = await call('asc_update_age_rating_declaration', {
    declaration_id: 'decl-1',
    social_media: false,
    shared_location: false,
    kids_age_band: null,
    age_rating_override_v2: 'NONE',
    violence_realistic_prolonged_graphic_or_sadistic: 'NONE',
  });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Saved 5 age rating answer\(s\) on declaration decl-1/);
  assert.match(res.text, /Still not answered: datingAndRelationships/);
  assert.deepEqual(apple.calls('PATCH', /ageRatingDeclarations/)[0].json, {
    data: {
      type: 'ageRatingDeclarations',
      id: 'decl-1',
      attributes: { socialMedia: false, sharedLocation: false, kidsAgeBand: null, ageRatingOverrideV2: 'NONE', violenceRealisticProlongedGraphicOrSadistic: 'NONE' },
    },
  });
  assert.equal(apple.calls('GET', /appInfos/).length, 0, 'a given declaration_id needs no look-up');

  await call('asc_update_age_rating_declaration', { social_media: true });
  assert.equal(apple.calls('GET', /ageRatingDeclaration$/).length, 1, 'without declaration_id it is looked up from the app');
  assert.equal(apple.calls('PATCH', /ageRatingDeclarations\/decl-1/).length, 2);

  // The developer's age rating page is a URL Apple stores: only web addresses are accepted.
  await call('asc_update_age_rating_declaration', { declaration_id: 'decl-1', developer_age_rating_info_url: 'https://example.com/age-rating' });
  assert.deepEqual(apple.calls('PATCH', /ageRatingDeclarations/)[2].json.data.attributes, { developerAgeRatingInfoUrl: 'https://example.com/age-rating' });
  const script = await call('asc_update_age_rating_declaration', { declaration_id: 'decl-1', developer_age_rating_info_url: 'javascript:alert(1)' });
  assert.equal(script.isError, true);
  assert.equal(apple.calls('PATCH', /ageRatingDeclarations/).length, 3, 'nothing is sent for a bad address');
  await close();
});
