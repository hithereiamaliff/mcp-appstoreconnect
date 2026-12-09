/**
 * In-app purchase tools: reads, text per language, prices, availability, the
 * review screenshot, Family Sharing and submitting for review (previewed until
 * confirmed), against a fake App Store Connect.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_ID, appleError, connect, empty, fakeApple, json, resource, type Responder } from './helpers.js';

const IAP = 'iap-1';
const iap = (attributes: Record<string, unknown> = {}) =>
  resource('inAppPurchases', IAP, {
    name: 'Pro upgrade',
    productId: 'com.example.app.pro',
    inAppPurchaseType: 'NON_CONSUMABLE',
    state: 'READY_TO_SUBMIT',
    familySharable: false,
    reviewNote: 'Tap Settings, then Pro',
    ...attributes,
  });
const iapRoute = (attributes: Record<string, unknown> = {}): Responder => () => json({ data: iap(attributes) });

/** Price points per territory, paged like Apple's lists. */
const POINTS: Record<string, ReturnType<typeof resource>[]> = {
  USA: [
    resource('inAppPurchasePricePoints', 'ipp-099', { customerPrice: '0.99', proceeds: '0.69' }),
    resource('inAppPurchasePricePoints', 'ipp-499', { customerPrice: '4.99', proceeds: '3.49' }),
  ],
  FRA: [resource('inAppPurchasePricePoints', 'ipp-fra-499', { customerPrice: '4.99', proceeds: '3.33' })],
};
const pricePointsRoute: Responder = req => {
  const list = POINTS[req.query.get('filter[territory]') ?? ''] ?? [];
  const limit = Number(req.query.get('limit') ?? 50);
  const start = Number(req.query.get('cursor') ?? 0);
  const next = start + limit < list.length ? `https://api.appstoreconnect.apple.com${req.path}?cursor=${start + limit}` : undefined;
  return json({ data: list.slice(start, start + limit), links: next ? { next } : {}, meta: { paging: { total: list.length, limit } } });
};

test('asc_list_in_app_purchases filters and shows the iap_id the other tools take', async () => {
  const apple = fakeApple({ [`GET /v1/apps/${APP_ID}/inAppPurchasesV2`]: () => json({ data: [iap()], meta: { paging: { total: 1, limit: 50 } } }) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_in_app_purchases', { type: 'NON_CONSUMABLE', state: 'READY_TO_SUBMIT', product_id: 'com.example.app.pro' });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /\| Pro upgrade \| com\.example\.app\.pro \| NON_CONSUMABLE \| READY_TO_SUBMIT \| no \| iap-1 \|/);
  const q = apple.calls('GET', /inAppPurchasesV2/)[0].query;
  assert.equal(q.get('filter[inAppPurchaseType]'), 'NON_CONSUMABLE');
  assert.equal(q.get('filter[state]'), 'READY_TO_SUBMIT');
  assert.equal(q.get('filter[productId]'), 'com.example.app.pro');
  const js = await call('asc_list_in_app_purchases', { response_format: 'json' });
  assert.equal(js.json.in_app_purchases[0].id, IAP);
  assert.equal(apple.calls('GET', /inAppPurchasesV2/)[1].query.has('filter[state]'), false);
  await close();
});

test('asc_get_in_app_purchase explains what the state means; IDs are encoded as one path segment', async () => {
  const apple = fakeApple({
    [`GET /v2/inAppPurchases/${IAP}`]: iapRoute({ state: 'MISSING_METADATA' }),
    'GET /v2/inAppPurchases/x?y': iapRoute(),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_in_app_purchase', { iap_id: IAP });
  assert.match(md.text, /### In-app purchase Pro upgrade\n\n- \*\*name:\*\* Pro upgrade\n- \*\*productId:\*\* com\.example\.app\.pro/);
  assert.match(md.text, /Missing metadata: .*asc_create_iap_localization.*asc_set_in_app_purchase_price.*asc_set_iap_availability.*asc_get_iap_review_screenshot/);
  const odd = await call('asc_get_in_app_purchase', { iap_id: 'x?y', response_format: 'json' });
  assert.equal(odd.json.state, 'READY_TO_SUBMIT');
  assert.match(odd.json.notes[0], /asc_submit_in_app_purchase_for_review/);
  assert.equal(apple.apiCalls().at(-1)!.rawPath, '/v2/inAppPurchases/x%3Fy');
  await close();
});

test('asc_list_iap_localizations lists the display name and description per language', async () => {
  const apple = fakeApple({
    [`GET /v2/inAppPurchases/${IAP}/inAppPurchaseLocalizations`]: () =>
      json({ data: [resource('inAppPurchaseLocalizations', 'iloc-1', { locale: 'en-US', name: 'Pro', description: 'Unlock everything', state: 'APPROVED' })] }),
    'GET /v2/inAppPurchases/iap-2/inAppPurchaseLocalizations': () => json({ data: [] }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  assert.match((await call('asc_list_iap_localizations', { iap_id: IAP })).text, /\| en-US \| Pro \| Unlock everything \| APPROVED \| iloc-1 \|/);
  assert.match((await call('asc_list_iap_localizations', { iap_id: 'iap-2' })).text, /No languages yet.*asc_create_iap_localization/);
  await close();
});

test('asc_list_iap_price_points pages through one territory, or finds one amount', async () => {
  const apple = fakeApple({ [`GET /v2/inAppPurchases/${IAP}/pricePoints`]: pricePointsRoute });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_iap_price_points', { iap_id: IAP, territory: 'USA', limit: 1 });
  assert.match(md.text, /\| 0\.99 \| 0\.69 \| ipp-099 \|/);
  assert.match(md.text, /page_token: "1"/);
  const found = await call('asc_list_iap_price_points', { iap_id: IAP, territory: 'USA', customer_price: '4.99', response_format: 'json' });
  assert.deepEqual(found.json.price_points, [{ id: 'ipp-499', customerPrice: '4.99', proceeds: '3.49' }]);
  await close();
});

const iapScheduleRoutes = (): Record<string, Responder> => ({
  [`GET /v2/inAppPurchases/${IAP}/iapPriceSchedule`]: () =>
    json({ data: resource('inAppPurchasePriceSchedules', 'sched-9', {}, { baseTerritory: { type: 'territories', id: 'USA' } }) }),
  'GET /v1/inAppPurchasePriceSchedules/sched-9/manualPrices': () =>
    json({
      data: [
        resource('inAppPurchasePrices', 'iprice-1', { startDate: '2026-06-01', endDate: null }, {
          inAppPurchasePricePoint: { type: 'inAppPurchasePricePoints', id: 'ipp-499' },
          territory: { type: 'territories', id: 'USA' },
        }),
      ],
      included: [resource('inAppPurchasePricePoints', 'ipp-499', { customerPrice: '4.99', proceeds: '3.49' }), resource('territories', 'USA', { currency: 'USD' })],
    }),
});

test('asc_get_iap_price_schedule reads the schedule and its manual prices with their amounts', async () => {
  const apple = fakeApple(iapScheduleRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_iap_price_schedule', { iap_id: IAP });
  assert.match(md.text, /\| USA \| 4\.99 \| 3\.49 \| USD \| 2026-06-01 \| open-ended \| ipp-499 \|/);
  assert.equal(apple.calls('GET', /manualPrices$/)[0].query.get('include'), 'inAppPurchasePricePoint,territory');
  assert.match((await call('asc_get_iap_price_schedule', { iap_id: 'iap-never' })).text, /never been priced/);
  await close();
});

test('asc_get_iap_availability lists the territories, or says availability was never set', async () => {
  const apple = fakeApple({
    [`GET /v2/inAppPurchases/${IAP}/inAppPurchaseAvailability`]: () =>
      json({ data: resource('inAppPurchaseAvailabilities', 'avail-1', { availableInNewTerritories: true }) }),
    'GET /v1/inAppPurchaseAvailabilities/avail-1/availableTerritories': () =>
      json({ data: [resource('territories', 'MYS', { currency: 'MYR' }), resource('territories', 'SGP', { currency: 'SGD' })] }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_iap_availability', { iap_id: IAP });
  assert.match(md.text, /- \*\*Territories:\*\* 2 territories/);
  assert.match(md.text, /- \*\*Added to new territories automatically:\*\* yes/);
  assert.match(md.text, /MYS, SGP/);
  const js = await call('asc_get_iap_availability', { iap_id: IAP, response_format: 'json' });
  assert.deepEqual(js.json.territories, ['MYS', 'SGP']);
  const never = await call('asc_get_iap_availability', { iap_id: 'iap-never', response_format: 'json' });
  assert.equal(never.json.availability_id, null);
  assert.match(never.json.note, /sold nowhere.*asc_set_iap_availability/);
  await close();
});

test('asc_get_iap_review_screenshot shows the processing state and leaves out the one-time upload URLs', async () => {
  const shot = resource('inAppPurchaseAppStoreReviewScreenshots', 'shot-1', {
    fileName: 'pro.png',
    fileSize: 204800,
    imageAsset: { width: 1290, height: 2796, templateUrl: 'https://is1-ssl.mzstatic.com/image/{w}x{h}.png' },
    assetDeliveryState: { state: 'COMPLETE', errors: [] },
    uploadOperations: [{ method: 'PUT', url: 'https://upload.example/secret' }],
  });
  const apple = fakeApple({ [`GET /v2/inAppPurchases/${IAP}/appStoreReviewScreenshot`]: () => json({ data: shot }) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_iap_review_screenshot', { iap_id: IAP });
  assert.match(md.text, /- \*\*fileName:\*\* pro\.png/);
  assert.match(md.text, /Size 200\.0 KB, 1290×2796 pixels, processing state COMPLETE\./);
  assert.ok(!md.text.includes('upload.example'));
  const js = await call('asc_get_iap_review_screenshot', { iap_id: IAP, response_format: 'json' });
  assert.equal(js.json.uploadOperations, undefined);
  assert.equal(js.json.iap_id, IAP);
  const none = await call('asc_get_iap_review_screenshot', { iap_id: 'iap-2' });
  assert.match(none.text, /No review screenshot is attached/);
  assert.equal(apple.requests.filter(r => r.host !== 'api.appstoreconnect.apple.com').length, 0, 'the image is never fetched');
  await close();
});

test('asc_update_in_app_purchase changes the reference name or review note only', async () => {
  const apple = fakeApple({ [`PATCH /v2/inAppPurchases/${IAP}`]: req => json({ data: iap(req.json.data.attributes) }) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  assert.match((await call('asc_update_in_app_purchase', { iap_id: IAP })).text, /Nothing to change/);
  assert.equal((await call('asc_update_in_app_purchase', { iap_id: IAP, name: 'x'.repeat(65) })).isError, true);
  assert.equal(apple.writes().length, 0);
  const res = await call('asc_update_in_app_purchase', { iap_id: IAP, review_note: 'Settings → Pro' });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(apple.calls('PATCH', /inAppPurchases/)[0].json, { data: { type: 'inAppPurchases', id: IAP, attributes: { reviewNote: 'Settings → Pro' } } });
  await close();
});

test('asc_enable_iap_family_sharing previews, refuses consumables, and does nothing when already on', async () => {
  const apple = fakeApple({
    [`GET /v2/inAppPurchases/${IAP}`]: iapRoute(),
    [`PATCH /v2/inAppPurchases/${IAP}`]: req => json({ data: iap(req.json.data.attributes) }),
    'GET /v2/inAppPurchases/iap-on': () => json({ data: resource('inAppPurchases', 'iap-on', { name: 'Old', familySharable: true, inAppPurchaseType: 'NON_CONSUMABLE' }) }),
    'GET /v2/inAppPurchases/iap-coins': () => json({ data: resource('inAppPurchases', 'iap-coins', { name: 'Coins', familySharable: false, inAppPurchaseType: 'CONSUMABLE' }) }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const preview = await call('asc_enable_iap_family_sharing', { iap_id: IAP });
  assert.match(preview.text, /Preview only.*\n\n\*\*Turn on Family Sharing for Pro upgrade \(com\.example\.app\.pro\)\*\*/);
  assert.match(preview.text, /doesn't allow turning Family Sharing off again/);
  assert.match((await call('asc_enable_iap_family_sharing', { iap_id: 'iap-on', confirm: true })).text, /already on for Old: nothing to change/);
  const coins = await call('asc_enable_iap_family_sharing', { iap_id: 'iap-coins', confirm: true });
  assert.equal(coins.isError, true);
  assert.match(coins.text, /non-consumable purchases only/);
  assert.equal(apple.writes().length, 0);

  const done = await call('asc_enable_iap_family_sharing', { iap_id: IAP, confirm: true });
  assert.match(done.text, /✅ Family Sharing is on for Pro upgrade/);
  assert.deepEqual(apple.calls('PATCH', /inAppPurchases/)[0].json, { data: { type: 'inAppPurchases', id: IAP, attributes: { familySharable: true } } });
  await close();
});

test('IAP localizations: create (with Apple\'s 30/45 limits), update and delete (previewed)', async () => {
  const apple = fakeApple({
    'POST /v1/inAppPurchaseLocalizations': req => json({ data: resource('inAppPurchaseLocalizations', 'iloc-2', req.json.data.attributes) }, 201),
    'PATCH /v1/inAppPurchaseLocalizations/iloc-2': req => json({ data: resource('inAppPurchaseLocalizations', 'iloc-2', { locale: 'ms', ...req.json.data.attributes }) }),
    'GET /v1/inAppPurchaseLocalizations/iloc-2': () => json({ data: resource('inAppPurchaseLocalizations', 'iloc-2', { locale: 'ms', name: 'Pro', description: 'Buka semua' }) }),
    'DELETE /v1/inAppPurchaseLocalizations/iloc-2': () => empty(),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  assert.equal((await call('asc_create_iap_localization', { iap_id: IAP, locale: 'ms', name: 'x'.repeat(31) })).isError, true);
  assert.equal((await call('asc_create_iap_localization', { iap_id: IAP, locale: 'ms', name: 'Pro', description: 'y'.repeat(46) })).isError, true);
  assert.equal(apple.writes().length, 0);

  const created = await call('asc_create_iap_localization', { iap_id: IAP, locale: 'ms', name: 'Pro', description: 'Buka semua' });
  assert.equal(created.isError, false, created.text);
  assert.deepEqual(apple.calls('POST', /inAppPurchaseLocalizations$/)[0].json, {
    data: {
      type: 'inAppPurchaseLocalizations',
      attributes: { locale: 'ms', name: 'Pro', description: 'Buka semua' },
      relationships: { inAppPurchaseV2: { data: { type: 'inAppPurchases', id: IAP } } },
    },
  });

  const updated = await call('asc_update_iap_localization', { localization_id: 'iloc-2', description: 'Buka semuanya' });
  assert.match(updated.text, /Updated in-app purchase localization iloc-2 \(ms\)/);
  assert.deepEqual(apple.calls('PATCH', /iloc-2$/)[0].json.data.attributes, { description: 'Buka semuanya' });

  const preview = await call('asc_delete_iap_localization', { localization_id: 'iloc-2' });
  assert.match(preview.text, /Preview only/);
  assert.match(preview.text, /\*\*Deletes:\*\* ms: "Pro" \/ "Buka semua"/);
  assert.equal(apple.calls('DELETE', /./).length, 0);
  const deleted = await call('asc_delete_iap_localization', { localization_id: 'iloc-2', confirm: true });
  assert.match(deleted.text, /✅ Deleted in-app purchase localization iloc-2/);
  assert.equal(apple.calls('DELETE', /inAppPurchaseLocalizations\/iloc-2$/).length, 1);
  await close();
});

test('asc_set_in_app_purchase_price checks the price point, previews, then replaces the schedule when confirmed', async () => {
  const apple = fakeApple({
    [`GET /v2/inAppPurchases/${IAP}/pricePoints`]: pricePointsRoute,
    ...iapScheduleRoutes(),
    'POST /v1/inAppPurchasePriceSchedules': () => json({ data: { type: 'inAppPurchasePriceSchedules', id: 'sched-10' } }, 201),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const wrong = await call('asc_set_in_app_purchase_price', { iap_id: IAP, price_point_id: 'ipp-fra-499', base_territory: 'USA', confirm: true });
  assert.match(wrong.text, /not one of this in-app purchase's USA price points.*asc_list_iap_price_points/);
  const preview = await call('asc_set_in_app_purchase_price', { iap_id: IAP, price_point_id: 'ipp-099', base_territory: 'USA' });
  assert.match(preview.text, /\*\*Now:\*\* base territory USA: USA 4\.99 USD \(proceeds 3\.49\), from 2026-06-01/);
  assert.match(preview.text, /\*\*After:\*\* USA 0\.99 \(proceeds 0\.69\)/);
  assert.equal(apple.writes().length, 0);

  const done = await call('asc_set_in_app_purchase_price', { iap_id: IAP, price_point_id: 'ipp-099', base_territory: 'USA', start_date: '2027-01-01', confirm: true });
  assert.equal(done.isError, false, done.text);
  assert.deepEqual(apple.calls('POST', /inAppPurchasePriceSchedules$/)[0].json, {
    data: {
      type: 'inAppPurchasePriceSchedules',
      relationships: {
        inAppPurchase: { data: { type: 'inAppPurchases', id: IAP } },
        baseTerritory: { data: { type: 'territories', id: 'USA' } },
        manualPrices: { data: [{ type: 'inAppPurchasePrices', id: '${new-price}' }] },
      },
    },
    included: [
      {
        type: 'inAppPurchasePrices',
        id: '${new-price}',
        attributes: { startDate: '2027-01-01' },
        relationships: { inAppPurchasePricePoint: { data: { type: 'inAppPurchasePricePoints', id: 'ipp-099' } } },
      },
    ],
  });
  await close();
});

test('asc_set_iap_availability previews, sells everywhere when no territories are named, and posts when confirmed', async () => {
  const territoriesRoute: Responder = req =>
    req.query.get('cursor')
      ? json({ data: [resource('territories', 'USA', { currency: 'USD' })] })
      : json({ data: [resource('territories', 'MYS', { currency: 'MYR' }), resource('territories', 'SGP', { currency: 'SGD' })], links: { next: 'https://api.appstoreconnect.apple.com/v1/territories?cursor=AB' } });
  const apple = fakeApple({
    'GET /v1/territories': territoriesRoute,
    'POST /v1/inAppPurchaseAvailabilities': () => json({ data: { type: 'inAppPurchaseAvailabilities', id: 'avail-9' } }, 201),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const preview = await call('asc_set_iap_availability', { iap_id: IAP, territories: ['mys', 'SGP', 'MYS'] });
  assert.match(preview.text, /\*\*Now:\*\* never set, so it is sold nowhere/);
  assert.match(preview.text, /\*\*After:\*\* 2 territories: MYS, SGP; new territories added automatically/);
  assert.equal(apple.writes().length, 0);

  const everywhere = await call('asc_set_iap_availability', { iap_id: IAP, available_in_new_territories: false, confirm: true });
  assert.equal(everywhere.isError, false, everywhere.text);
  assert.match(everywhere.text, /now sold in 3 territories/);
  assert.deepEqual(apple.calls('POST', /inAppPurchaseAvailabilities$/)[0].json, {
    data: {
      type: 'inAppPurchaseAvailabilities',
      attributes: { availableInNewTerritories: false },
      relationships: {
        inAppPurchase: { data: { type: 'inAppPurchases', id: IAP } },
        availableTerritories: {
          data: [
            { type: 'territories', id: 'MYS' },
            { type: 'territories', id: 'SGP' },
            { type: 'territories', id: 'USA' },
          ],
        },
      },
    },
  });
  await close();

  // When availability already exists, the preview says Apple may refuse to replace it.
  const existing = fakeApple({
    [`GET /v2/inAppPurchases/${IAP}/inAppPurchaseAvailability`]: () => json({ data: resource('inAppPurchaseAvailabilities', 'avail-1', { availableInNewTerritories: true }) }),
    'GET /v1/inAppPurchaseAvailabilities/avail-1/availableTerritories': () => json({ data: [resource('territories', 'MYS')] }),
  });
  const second = await connect({ fetchImpl: existing.fetch });
  const again = await second.call('asc_set_iap_availability', { iap_id: IAP, territories: ['SGP'] });
  assert.match(again.text, /\*\*Now:\*\* 1 territory \(MYS\); new territories added automatically/);
  assert.match(again.text, /Apple may refuse to replace it/);
  await second.close();
});

test('asc_delete_iap_review_screenshot finds the screenshot, previews, and deletes only when confirmed', async () => {
  const apple = fakeApple({
    [`GET /v2/inAppPurchases/${IAP}/appStoreReviewScreenshot`]: () => json({ data: resource('inAppPurchaseAppStoreReviewScreenshots', 'shot-1', { fileName: 'pro.png' }) }),
    'DELETE /v1/inAppPurchaseAppStoreReviewScreenshots/shot-1': () => empty(),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  assert.match((await call('asc_delete_iap_review_screenshot', { iap_id: 'iap-2', confirm: true })).text, /has no review screenshot: nothing to delete/);
  const preview = await call('asc_delete_iap_review_screenshot', { iap_id: IAP });
  assert.match(preview.text, /\*\*Deletes:\*\* pro\.png \(ID shot-1\)/);
  assert.equal(apple.writes().length, 0);
  const done = await call('asc_delete_iap_review_screenshot', { iap_id: IAP, confirm: true });
  assert.match(done.text, /✅ Deleted the review screenshot pro\.png/);
  assert.equal(apple.calls('DELETE', /shot-1$/).length, 1);
  await close();
});

test('asc_submit_in_app_purchase_for_review needs READY_TO_SUBMIT, previews, and explains the first-purchase rule', async () => {
  const apple = fakeApple({
    [`GET /v2/inAppPurchases/${IAP}`]: iapRoute(),
    'GET /v2/inAppPurchases/iap-missing': () => json({ data: resource('inAppPurchases', 'iap-missing', { name: 'Coins', state: 'MISSING_METADATA' }) }),
    'GET /v2/inAppPurchases/iap-first': () => json({ data: resource('inAppPurchases', 'iap-first', { name: 'First', state: 'READY_TO_SUBMIT' }) }),
    'POST /v1/inAppPurchaseSubmissions': req =>
      req.json.data.relationships.inAppPurchaseV2.data.id === 'iap-first'
        ? appleError(409, 'STATE_ERROR.FIRST_NON_CONSUMABLE_MUST_BE_SUBMITTED_ON_VERSION', 'The first non-consumable must be submitted with a version.')
        : json({ data: { type: 'inAppPurchaseSubmissions', id: 'sub-1' } }, 201),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const missing = await call('asc_submit_in_app_purchase_for_review', { iap_id: 'iap-missing', confirm: true });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Coins is MISSING_METADATA, not READY_TO_SUBMIT.*asc_create_iap_localization/);
  const preview = await call('asc_submit_in_app_purchase_for_review', { iap_id: IAP });
  assert.match(preview.text, /Preview only.*\n\n\*\*Submit Pro upgrade \(com\.example\.app\.pro\) to App Review\*\*/);
  assert.equal(apple.writes().length, 0);

  const done = await call('asc_submit_in_app_purchase_for_review', { iap_id: IAP, confirm: true });
  assert.match(done.text, /✅ Submitted Pro upgrade \(com\.example\.app\.pro\) to App Review/);
  assert.deepEqual(apple.calls('POST', /inAppPurchaseSubmissions/)[0].json, {
    data: { type: 'inAppPurchaseSubmissions', relationships: { inAppPurchaseV2: { data: { type: 'inAppPurchases', id: IAP } } } },
  });

  const first = await call('asc_submit_in_app_purchase_for_review', { iap_id: 'iap-first', confirm: true });
  assert.equal(first.isError, true);
  assert.match(first.text, /only accepts First together with an app version.*version page.*Nothing was changed/);
  await close();
});
