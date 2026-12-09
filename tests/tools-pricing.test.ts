/**
 * Pricing tools: price points, the current price schedule, and setting a price
 * (previewed until confirmed), against a fake App Store Connect.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALPHA2_BY_ALPHA3, toAlpha2 } from '../src/tools/territories.js';
import { APP_ID, connect, fakeApple, json, resource, type Responder } from './helpers.js';

/** Price points per territory, as Apple lists them (cheapest first). */
const POINTS: Record<string, ReturnType<typeof resource>[]> = {
  USA: [
    resource('appPricePoints', 'pp-free', { customerPrice: '0.0', proceeds: '0.0' }),
    resource('appPricePoints', 'pp-099', { customerPrice: '0.99', proceeds: '0.69' }),
    resource('appPricePoints', 'pp-499', { customerPrice: '4.99', proceeds: '3.49' }),
  ],
  FRA: [resource('appPricePoints', 'pp-fra-099', { customerPrice: '0.99', proceeds: '0.66' })],
};

/** A paged price point list: limit and cursor work like Apple's. */
function pricePointsRoute(points: Record<string, ReturnType<typeof resource>[]>): Responder {
  return req => {
    const list = points[req.query.get('filter[territory]') ?? ''] ?? [];
    const limit = Number(req.query.get('limit') ?? 50);
    const start = Number(req.query.get('cursor') ?? 0);
    const next = start + limit < list.length ? `https://api.appstoreconnect.apple.com${req.path}?cursor=${start + limit}` : undefined;
    return json({ data: list.slice(start, start + limit), links: next ? { next } : {}, meta: { paging: { total: list.length, limit } } });
  };
}

const PP_ROUTE = `GET /v1/apps/${APP_ID}/appPricePoints`;

/** A priced app: base territory USA, 4.99. */
const scheduleRoutes = (): Record<string, Responder> => ({
  [`GET /v1/apps/${APP_ID}/appPriceSchedule`]: () =>
    json({ data: resource('appPriceSchedules', 'sched-1', {}, { baseTerritory: { type: 'territories', id: 'USA' } }) }),
  'GET /v1/appPriceSchedules/sched-1/manualPrices': () =>
    json({
      data: [
        resource('appPrices', 'price-1', { startDate: null, endDate: null, manual: true }, {
          appPricePoint: { type: 'appPricePoints', id: 'pp-499' },
          territory: { type: 'territories', id: 'USA' },
        }),
      ],
      included: [resource('appPricePoints', 'pp-499', { customerPrice: '4.99', proceeds: '3.49' }), resource('territories', 'USA', { currency: 'USD' })],
    }),
});

test('asc_list_app_price_points lists one territory\'s prices, page by page', async () => {
  const apple = fakeApple({ [PP_ROUTE]: pricePointsRoute(POINTS) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_app_price_points', { territory: 'usa', limit: 2 });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /Price points of app 1234567890: USA/);
  assert.match(md.text, /\| 0\.0 \| 0\.0 \| pp-free \|/);
  assert.match(md.text, /\| 0\.99 \| 0\.69 \| pp-099 \|/);
  assert.match(md.text, /page_token: "2"/);
  assert.equal(apple.calls('GET', /appPricePoints/)[0].query.get('filter[territory]'), 'USA', 'territory codes are upper-cased');

  const next = await call('asc_list_app_price_points', { territory: 'USA', limit: 2, page_token: '2', response_format: 'json' });
  assert.deepEqual(next.json.price_points, [{ id: 'pp-499', customerPrice: '4.99', proceeds: '3.49' }]);
  assert.equal(next.json.total, 3);
  await close();
});

test('customer_price finds one amount across every page (0 is free)', async () => {
  const apple = fakeApple({ [PP_ROUTE]: pricePointsRoute(POINTS) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const free = await call('asc_list_app_price_points', { territory: 'USA', customer_price: '0', response_format: 'json' });
  assert.deepEqual(free.json.price_points.map((p: { id: string }) => p.id), ['pp-free']);
  const md = await call('asc_list_app_price_points', { territory: 'USA', customer_price: '4.99' });
  assert.match(md.text, /\| 4\.99 \| 3\.49 \| pp-499 \|/);
  assert.match(md.text, /Searched 3 price points in USA/);
  const none = await call('asc_list_app_price_points', { territory: 'USA', customer_price: '7' });
  assert.match(none.text, /No USA price point has the customer price 7/);
  await close();
});

test('asc_get_app_price_schedule shows the prices with their amounts, or says the app was never priced', async () => {
  const apple = fakeApple(scheduleRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_app_price_schedule');
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /- \*\*Base territory:\*\* USA/);
  assert.match(md.text, /\| USA \| 4\.99 \| 3\.49 \| USD \| now \| open-ended \| pp-499 \|/);
  assert.equal(apple.calls('GET', /appPriceSchedule$/)[0].query.get('include'), 'baseTerritory');
  const prices = apple.calls('GET', /manualPrices$/)[0].query;
  assert.equal(prices.get('include'), 'appPricePoint,territory');
  assert.equal(prices.get('limit'), '200');
  const js = await call('asc_get_app_price_schedule', { response_format: 'json' });
  assert.equal(js.json.base_territory, 'USA');
  assert.deepEqual(js.json.manual_prices[0], {
    id: 'price-1',
    territory: 'USA',
    currency: 'USD',
    customerPrice: '4.99',
    proceeds: '3.49',
    startDate: null,
    endDate: null,
    pricePointId: 'pp-499',
  });
  await close();

  // Apple answers 404 for a schedule that was never created.
  const never = fakeApple();
  const second = await connect({ fetchImpl: never.fetch });
  const text = (await second.call('asc_get_app_price_schedule')).text;
  assert.match(text, /never been priced, so it cannot be submitted/);
  assert.equal((await second.call('asc_get_app_price_schedule', { response_format: 'json' })).json.schedule_id, null);
  await second.close();
});

test('asc_set_app_price previews before and after, then replaces the schedule only when confirmed', async () => {
  const apple = fakeApple({ [PP_ROUTE]: pricePointsRoute(POINTS), ...scheduleRoutes(), 'POST /v1/appPriceSchedules': () => json({ data: { type: 'appPriceSchedules', id: 'sched-2' } }, 201) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const preview = await call('asc_set_app_price', { price_point_id: 'pp-099', base_territory: 'USA' });
  assert.equal(preview.isError, false, preview.text);
  assert.match(preview.text, /Preview only: nothing changed/);
  assert.match(preview.text, /\*\*Now:\*\* base territory USA: USA 4\.99 USD \(proceeds 3\.49\)/);
  assert.match(preview.text, /\*\*After:\*\* USA 0\.99 \(proceeds 0\.69\), as soon as Apple processes the change/);
  assert.equal(apple.writes().length, 0, 'a preview never writes');

  const done = await call('asc_set_app_price', { price_point_id: 'pp-099', base_territory: 'USA', confirm: true });
  assert.equal(done.isError, false, done.text);
  assert.match(done.text, /✅ Set the price of app 1234567890: USA 0\.99 \(proceeds 0\.69\)/);
  const post = apple.calls('POST', /appPriceSchedules$/);
  assert.equal(post.length, 1);
  assert.deepEqual(post[0].json, {
    data: {
      type: 'appPriceSchedules',
      relationships: {
        app: { data: { type: 'apps', id: APP_ID } },
        baseTerritory: { data: { type: 'territories', id: 'USA' } },
        manualPrices: { data: [{ type: 'appPrices', id: '${new-price}' }] },
      },
    },
    included: [
      {
        type: 'appPrices',
        id: '${new-price}',
        attributes: { startDate: null },
        relationships: { appPricePoint: { data: { type: 'appPricePoints', id: 'pp-099' } } },
      },
    ],
  });

  await call('asc_set_app_price', { price_point_id: 'pp-499', base_territory: 'USA', start_date: '2027-01-01', end_date: '2027-02-01', confirm: true });
  assert.deepEqual(apple.calls('POST', /appPriceSchedules$/)[1].json.included[0].attributes, { startDate: '2027-01-01', endDate: '2027-02-01' });
  await close();
});

test('a price point from another territory, or dates in the wrong order, are refused before anything is sent', async () => {
  const apple = fakeApple({ [PP_ROUTE]: pricePointsRoute(POINTS), ...scheduleRoutes() });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  for (const confirm of [false, true]) {
    const wrong = await call('asc_set_app_price', { price_point_id: 'pp-fra-099', base_territory: 'USA', confirm });
    assert.equal(wrong.isError, true);
    assert.match(wrong.text, /pp-fra-099 is not one of this app's USA price points.*asc_list_app_price_points/);
  }
  const dates = await call('asc_set_app_price', { price_point_id: 'pp-099', base_territory: 'USA', start_date: '2027-02-01', end_date: '2027-01-01', confirm: true });
  assert.match(dates.text, /end_date \(2027-01-01\) must be after start_date \(2027-02-01\)/);
  const badDate = await call('asc_set_app_price', { price_point_id: 'pp-099', base_territory: 'USA', start_date: '1 Jan 2027' });
  assert.equal(badDate.isError, true);
  assert.equal(apple.writes().length, 0);
  await close();
});

test('territory codes convert to storefront codes for the public lookup API', () => {
  assert.equal(toAlpha2('MYS'), 'MY');
  assert.equal(toAlpha2(' usa '), 'US');
  assert.equal(toAlpha2('XKS'), 'XK', 'Kosovo is a storefront without an ISO code');
  assert.equal(toAlpha2('ZZZ'), undefined);
  assert.equal(Object.keys(ALPHA2_BY_ALPHA3).length, 250);
});
