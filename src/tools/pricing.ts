/**
 * Pricing: the price points an app can be sold at, what it costs today, and
 * setting a new price.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/pricing.ts, MIT; see
 * NOTICE). The territory code table is in territories.ts. The price schedule helpers in
 * this file are shared with the in-app purchase tools (src/tools/iap.ts).
 *
 * How Apple models prices:
 *   - A "price point" is one fixed amount in one territory: the customer price
 *     and your proceeds, e.g. 4.99 / 3.49 in the USA. Each territory has a few
 *     hundred of them, and each has its own ID.
 *   - A "price schedule" says which price point applies (from which date) in the
 *     "base territory". Apple derives every other territory's price from it.
 *   - Even a free app needs a schedule: "free" is the price point whose customer
 *     price is 0. An app without a schedule can't be submitted for review
 *     (Apple says STATE_ERROR.APP_PRICING_REQUIRED).
 */

import { z } from 'zod';
import type { AscClient, Query } from '../apple/client.js';
import { seg } from '../apple/client.js';
import { AscError, InputError } from '../apple/errors.js';
import { attributesOf, includedIndex, relatedId, resourceOf, resourcesOf, type JsonApiDocument, type Rec } from '../apple/jsonapi.js';
import { formatNumber, table } from '../utils/format.js';
import {
  appIdSchema,
  confirmShape,
  dateSchema,
  defineTool,
  DESTRUCTIVE,
  formatResult,
  idSchema,
  limitSchema,
  listResult,
  pageTokenSchema,
  previewResult,
  READ_ONLY,
  resolveApp,
  responseFormatSchema,
  territorySchema,
  writeResult,
} from './shared.js';

// =============================================================================
// Shared price helpers (also used by src/tools/iap.ts)
// =============================================================================

/**
 * GET a sub-resource that may never have been created (a price schedule, a
 * review screenshot, an availability...). Apple answers those with 404 rather
 * than an empty answer, so 404 becomes null here: "not set up yet".
 */
export async function getOrNull(client: AscClient, path: string, query?: Query): Promise<JsonApiDocument | null> {
  try {
    return await client.get(path, query);
  } catch (error) {
    if (error instanceof AscError && error.kind === 'not_found') return null;
    throw error;
  }
}

/** Where the prices of an app, or of an in-app purchase, live in Apple's API. */
export interface PriceKind {
  /** For messages: "app" or "in-app purchase". */
  what: string;
  /** The tool that lists this kind's price points. */
  listTool: string;
  pricePointsPath(ownerId: string): string;
  schedulePath(ownerId: string): string;
  manualPricesPath(scheduleId: string): string;
  /** include= for the manual prices: the price point (amounts) and the territory. */
  manualPricesInclude: string;
  pricePointRelationship: string;
  pricePointType: string;
  /** Where a new schedule is created (POST). */
  createPath: string;
  scheduleType: string;
  ownerRelationship: string;
  ownerType: string;
  priceType: string;
}

export const APP_PRICES: PriceKind = {
  what: 'app',
  listTool: 'asc_list_app_price_points',
  pricePointsPath: appId => `/v1/apps/${seg(appId)}/appPricePoints`,
  schedulePath: appId => `/v1/apps/${seg(appId)}/appPriceSchedule`,
  manualPricesPath: scheduleId => `/v1/appPriceSchedules/${seg(scheduleId)}/manualPrices`,
  manualPricesInclude: 'appPricePoint,territory',
  pricePointRelationship: 'appPricePoint',
  pricePointType: 'appPricePoints',
  createPath: '/v1/appPriceSchedules',
  scheduleType: 'appPriceSchedules',
  ownerRelationship: 'app',
  ownerType: 'apps',
  priceType: 'appPrices',
};

export const IAP_PRICES: PriceKind = {
  what: 'in-app purchase',
  listTool: 'asc_list_iap_price_points',
  pricePointsPath: iapId => `/v2/inAppPurchases/${seg(iapId)}/pricePoints`,
  schedulePath: iapId => `/v2/inAppPurchases/${seg(iapId)}/iapPriceSchedule`,
  manualPricesPath: scheduleId => `/v1/inAppPurchasePriceSchedules/${seg(scheduleId)}/manualPrices`,
  manualPricesInclude: 'inAppPurchasePricePoint,territory',
  pricePointRelationship: 'inAppPurchasePricePoint',
  pricePointType: 'inAppPurchasePricePoints',
  createPath: '/v1/inAppPurchasePriceSchedules',
  scheduleType: 'inAppPurchasePriceSchedules',
  // "inAppPurchase" here, not "inAppPurchaseV2": the price schedule kept the old name.
  ownerRelationship: 'inAppPurchase',
  ownerType: 'inAppPurchases',
  priceType: 'inAppPurchasePrices',
};

/** Apple's page maximum for manual prices (a fully manual schedule has about 175). */
export const MANUAL_PRICE_LIMIT = 200;

/** One manual price, with the money and the territory filled in from the side-loaded resources. */
export interface PriceRow extends Rec {
  id: string;
  territory?: string;
  currency?: string;
  customerPrice?: string;
  proceeds?: string;
  startDate?: string | null;
  endDate?: string | null;
  pricePointId?: string;
}

/**
 * Turn a manualPrices answer into rows that carry the actual amounts. A price
 * resource has almost nothing of its own: the amount is on the related price
 * point and the country on the related territory, both side-loaded with
 * include=<price point>,territory.
 */
export function manualPriceRows(doc: JsonApiDocument, kind: PriceKind): PriceRow[] {
  const points = includedIndex(doc, kind.pricePointType);
  const territories = includedIndex(doc, 'territories');
  return resourcesOf(doc).map(price => {
    const pricePointId = relatedId(price, kind.pricePointRelationship);
    const territory = relatedId(price, 'territory');
    const point = attributesOf(pricePointId ? points.get(pricePointId) : undefined);
    const a = attributesOf(price);
    const row: PriceRow = { id: price.id };
    if (territory) row.territory = territory;
    const currency = attributesOf(territory ? territories.get(territory) : undefined).currency;
    if (typeof currency === 'string') row.currency = currency;
    if (point.customerPrice !== undefined) row.customerPrice = String(point.customerPrice);
    if (point.proceeds !== undefined) row.proceeds = String(point.proceeds);
    row.startDate = (a.startDate as string | null | undefined) ?? null;
    row.endDate = (a.endDate as string | null | undefined) ?? null;
    if (pricePointId) row.pricePointId = pricePointId;
    return row;
  });
}

export interface PriceSchedule {
  scheduleId: string;
  baseTerritory?: string;
  prices: PriceRow[];
  /** True when Apple returned a full page, so the list may be cut short. */
  incomplete: boolean;
}

/**
 * The current price schedule of an app or in-app purchase, or null when it was
 * never priced. Two calls: the schedule itself (for the base territory), then
 * its manual prices (the only endpoint that can side-load the amounts).
 */
export async function readPriceSchedule(client: AscClient, kind: PriceKind, ownerId: string): Promise<PriceSchedule | null> {
  const doc = await getOrNull(client, kind.schedulePath(ownerId), { include: 'baseTerritory' });
  const schedule = resourceOf(doc);
  if (!schedule) return null;
  const pricesDoc = await client.get(kind.manualPricesPath(schedule.id), { include: kind.manualPricesInclude, limit: MANUAL_PRICE_LIMIT });
  const prices = manualPriceRows(pricesDoc ?? {}, kind);
  const more = typeof pricesDoc?.links?.next === 'string';
  return { scheduleId: schedule.id, baseTerritory: relatedId(schedule, 'baseTerritory'), prices, incomplete: more || prices.length >= MANUAL_PRICE_LIMIT };
}

/** "USA 4.99 USD (proceeds 3.49), from 2026-01-01" */
export function priceText(row: Pick<PriceRow, 'territory' | 'customerPrice' | 'proceeds' | 'currency' | 'startDate' | 'endDate'>): string {
  const amount = `${row.customerPrice ?? '?'}${row.currency ? ` ${row.currency}` : ''}`;
  const dates = [row.startDate ? `from ${row.startDate}` : '', row.endDate ? `until ${row.endDate}` : ''].filter(Boolean).join(' ');
  return `${row.territory ?? '?'} ${amount} (proceeds ${row.proceeds ?? '?'})${dates ? `, ${dates}` : ''}`;
}

/** One line describing a schedule, for previews: "base territory USA: USA 4.99 USD (proceeds 3.49)". */
export function scheduleText(schedule: PriceSchedule | null, what: string): string {
  if (!schedule) return `never priced (an ${what} without a price can't be submitted for review)`;
  const base = schedule.prices.filter(p => p.territory === schedule.baseTerritory);
  const shown = (base.length ? base : schedule.prices).slice(0, 5).map(priceText);
  return `base territory ${schedule.baseTerritory ?? 'unknown'}: ${shown.join('; ') || 'no manual prices'}`;
}

/** The markdown table of a schedule's manual prices. */
export function priceTable(prices: PriceRow[]): string {
  return table(
    ['Territory', 'Customer price', 'Proceeds', 'Currency', 'From', 'Until', 'Price point ID'],
    prices.map(p => [p.territory, p.customerPrice, p.proceeds, p.currency, p.startDate ?? 'now', p.endDate ?? 'open-ended', p.pricePointId]),
  );
}

/**
 * Check that a price point belongs to this app (or in-app purchase) in this
 * territory, and return its amounts. A price point ID from another territory
 * would silently charge the wrong amount, and Apple accepts it, so this is the
 * only place to catch it.
 */
export async function findPricePoint(client: AscClient, kind: PriceKind, ownerId: string, territory: string, pricePointId: string): Promise<Rec> {
  const { items, truncated } = await client.all(kind.pricePointsPath(ownerId), { 'filter[territory]': territory }, 10);
  const match = items.find(point => point.id === pricePointId);
  if (match) return attributesOf(match);
  throw new InputError(
    `Price point ${pricePointId} is not one of this ${kind.what}'s ${territory} price points${truncated ? ' (among the first 2,000)' : ''}. ` +
      `List them with ${kind.listTool} (territory ${territory}) and pass an ID from that list.`,
  );
}

/** Same amount? Apple writes prices as strings ("4.99", "0.0"), so compare them as numbers. */
function samePrice(a: unknown, b: string): boolean {
  const x = Number(a);
  return Number.isFinite(x) && x === Number(b);
}

/** Every price point of a territory with this customer price (scans up to 2,000 price points). */
export async function searchPricePoints(client: AscClient, kind: PriceKind, ownerId: string, territory: string, customerPrice: string) {
  const { items, truncated } = await client.all(kind.pricePointsPath(ownerId), { 'filter[territory]': territory }, 10);
  return { matches: items.filter(point => samePrice(attributesOf(point).customerPrice, customerPrice)), scanned: items.length, truncated };
}

/** Refuse an end date on or before the start date (Apple would refuse it less clearly). */
export function checkDates(startDate: string | undefined, endDate: string | undefined): void {
  if (startDate && endDate && endDate <= startDate) throw new InputError(`end_date (${endDate}) must be after start_date (${startDate}).`);
}

/**
 * The body that replaces a price schedule. JSON:API "inline create": the new
 * manual price is in `included`, and `manualPrices` points at it through a
 * placeholder ID that only means something inside this request.
 */
export function priceScheduleBody(kind: PriceKind, ownerId: string, territory: string, pricePointId: string, startDate?: string, endDate?: string) {
  const placeholder = '${new-price}';
  return {
    data: {
      type: kind.scheduleType,
      relationships: {
        [kind.ownerRelationship]: { data: { type: kind.ownerType, id: ownerId } },
        baseTerritory: { data: { type: 'territories', id: territory } },
        manualPrices: { data: [{ type: kind.priceType, id: placeholder }] },
      },
    },
    included: [
      {
        type: kind.priceType,
        id: placeholder,
        // startDate null = as soon as Apple processes the change.
        attributes: { startDate: startDate ?? null, ...(endDate ? { endDate } : {}) },
        relationships: { [kind.pricePointRelationship]: { data: { type: kind.pricePointType, id: pricePointId } } },
      },
    ],
  };
}

/** Shared schema pieces of the two "list price points" tools (factories: fresh instances per use). */
export const customerPriceSchema = () =>
  z
    .string()
    .trim()
    .regex(/^\d+(\.\d+)?$/, "Use a plain number such as '4.99', or '0' for free")
    .optional()
    .describe(
      "Only the price points with this customer price, e.g. '4.99', or '0' for free. Searches every price point of the " +
        'territory (several pages), so limit and page_token are ignored.',
    );

/** The standard answer of the two "list price points" tools. */
export async function pricePointList(
  client: AscClient,
  kind: PriceKind,
  ownerId: string,
  args: { territory: string; customer_price?: string; limit: number; page_token?: string; response_format?: 'markdown' | 'json' },
  title: string,
) {
  const columns: Array<[string, (row: Rec) => unknown]> = [
    ['Customer price', row => row.customerPrice],
    ['Proceeds', row => row.proceeds],
    ['Price point ID (price_point_id)', row => row.id],
  ];
  if (args.customer_price !== undefined) {
    const found = await searchPricePoints(client, kind, ownerId, args.territory, args.customer_price);
    const notes = [`Searched ${formatNumber(found.scanned)} price points in ${args.territory}.`];
    if (found.truncated) notes.push('Only the first 2,000 price points were searched.');
    return listResult(args.response_format, {
      title: `${title}: ${args.territory}, customer price ${args.customer_price}`,
      page: { doc: {}, items: found.matches },
      what: 'price points',
      key: 'price_points',
      columns,
      notes,
      empty: `No ${args.territory} price point has the customer price ${args.customer_price}.`,
    });
  }
  const page = await client.page(kind.pricePointsPath(ownerId), { 'filter[territory]': args.territory }, { limit: args.limit, cursor: args.page_token });
  return listResult(args.response_format, {
    title: `${title}: ${args.territory}`,
    page,
    what: 'price points',
    key: 'price_points',
    columns,
    notes: ['A free price is the price point whose customer price is 0. Pass customer_price to find one amount quickly.'],
  });
}

// =============================================================================
// Tools
// =============================================================================

export const listAppPricePoints = defineTool({
  name: 'asc_list_app_price_points',
  title: 'List app price points',
  group: 'pricing',
  description:
    'List the prices an app can be sold at in one territory: each price point is a customer price, your proceeds ' +
    'and the price_point_id that asc_set_app_price takes. There are a few hundred per territory; pass customer_price ' +
    "(e.g. '4.99', or '0' for free) to find one amount without paging. A free app also needs a price: the 0 price point.",
  inputSchema: {
    app_id: appIdSchema(),
    territory: territorySchema(
      "Territory to list prices for (3 letters), e.g. 'USA' or 'MYS'. Use the same territory as base_territory in asc_set_app_price.",
    ),
    customer_price: customerPriceSchema(),
    limit: limitSchema(50, 200, 'price points'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const appId = await resolveApp(ctx, args.app_id);
    return pricePointList(ctx.getClient(), APP_PRICES, appId, args, `Price points of app ${appId}`);
  },
});

export const getAppPriceSchedule = defineTool({
  name: 'asc_get_app_price_schedule',
  title: 'Get the app price schedule',
  group: 'pricing',
  description:
    'Show what an app costs now: its base territory and every manual price, each with territory, customer price, ' +
    'proceeds and start and end dates (Apple derives the other territories from the base territory). A customer ' +
    "price of 0 means free. If the app was never priced, it can't be submitted for review " +
    '(STATE_ERROR.APP_PRICING_REQUIRED): set a price with asc_set_app_price.',
  inputSchema: {
    app_id: appIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const appId = await resolveApp(ctx, args.app_id);
    const schedule = await readPriceSchedule(ctx.getClient(), APP_PRICES, appId);
    const neverPriced =
      'This app has never been priced, so it cannot be submitted for review. Set a price with asc_set_app_price: a free ' +
      'app needs the price point whose customer price is 0, not "no price".';
    const cutShort = `Apple returned ${MANUAL_PRICE_LIMIT} prices, its page maximum, so this list may be incomplete.`;
    return formatResult(
      args.response_format,
      () => {
        const lines = [`### Price schedule of app ${appId}`, ''];
        if (!schedule) return [...lines, neverPriced].join('\n');
        lines.push(`- **Base territory:** ${schedule.baseTerritory ?? 'unknown'}`, `- **Schedule ID:** ${schedule.scheduleId}`, '');
        lines.push(schedule.prices.length ? priceTable(schedule.prices) : 'No manual prices.');
        if (schedule.incomplete) lines.push('', cutShort);
        return lines.join('\n');
      },
      () =>
        schedule
          ? {
              app_id: appId,
              schedule_id: schedule.scheduleId,
              base_territory: schedule.baseTerritory ?? null,
              manual_prices: schedule.prices,
              ...(schedule.incomplete ? { note: cutShort } : {}),
            }
          : { app_id: appId, schedule_id: null, note: neverPriced },
    );
  },
});

export const setAppPrice = defineTool({
  name: 'asc_set_app_price',
  title: 'Set the app price',
  group: 'pricing',
  description:
    'Set what an app costs, using a price_point_id from asc_list_app_price_points in the base territory; Apple derives ' +
    'the other territories from it. This REPLACES the whole price schedule (manual prices set before are dropped) and, ' +
    'from the start date, changes what customers are charged. Leave out start_date to apply it as soon as Apple ' +
    'processes it. To make the app free, use the price point whose customer price is 0. Previews unless confirm is true.',
  inputSchema: {
    app_id: appIdSchema(),
    price_point_id: idSchema('The price point to charge (price_point_id from asc_list_app_price_points); it must belong to base_territory'),
    base_territory: territorySchema("The territory the price point belongs to, which every other territory's price is derived from, e.g. 'USA'"),
    start_date: dateSchema('Date the price takes effect (YYYY-MM-DD). Leave out to apply it as soon as Apple processes the change.').optional(),
    end_date: dateSchema('Date the price stops applying (YYYY-MM-DD). Leave out for no end.').optional(),
    ...confirmShape('change the price customers pay'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const appId = await resolveApp(ctx, args.app_id);
    checkDates(args.start_date, args.end_date);
    // Checked before the preview too, so a wrong price point never gets as far as "confirm".
    const point = await findPricePoint(client, APP_PRICES, appId, args.base_territory, args.price_point_id);
    const newPrice = priceText({
      territory: args.base_territory,
      customerPrice: String(point.customerPrice ?? '?'),
      proceeds: String(point.proceeds ?? '?'),
      startDate: args.start_date ?? null,
      endDate: args.end_date ?? null,
    });
    const when = args.start_date ? '' : ', as soon as Apple processes the change';

    if (!args.confirm) {
      const current = await readPriceSchedule(client, APP_PRICES, appId);
      return previewResult(`Set the price of app ${appId}`, [
        `- **Now:** ${scheduleText(current, APP_PRICES.what)}`,
        `- **After:** ${newPrice}${when}. Apple derives every other territory's price from ${args.base_territory}.`,
        '- The whole price schedule is replaced: manual prices set before are dropped.',
      ]);
    }

    const doc = await client.request('POST', APP_PRICES.createPath, {
      body: priceScheduleBody(APP_PRICES, appId, args.base_territory, args.price_point_id, args.start_date, args.end_date),
    });
    return writeResult(`✅ Set the price of app ${appId}: ${newPrice}${when}.`, {
      schedule_id: resourceOf(doc)?.id,
      base_territory: args.base_territory,
      price_point_id: args.price_point_id,
      customer_price: point.customerPrice,
      proceeds: point.proceeds,
      start_date: args.start_date ?? 'immediately',
      ...(args.end_date ? { end_date: args.end_date } : {}),
    });
  },
});

export const pricingTools = [listAppPricePoints, getAppPriceSchedule, setAppPrice];
