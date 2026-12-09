/**
 * In-app purchases (consumables, non-consumables and non-renewing
 * subscriptions): their details, the name and description customers see per
 * language, prices, the countries they are sold in, the review screenshot, and
 * sending them to App Review. Auto-renewable subscriptions live in
 * subscription groups and are not covered here.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/iap.ts, MIT; see NOTICE).
 * Left out: uploading the review screenshot (it reads a local file; upload it
 * in App Store Connect instead). Turning on Family Sharing is its own guarded
 * tool here, because Apple doesn't allow turning it off again.
 *
 * An in-app purchase stays in MISSING_METADATA until it has: a display name and
 * description in at least one language, a price, availability (the countries
 * it is sold in) and a review screenshot. Then it becomes READY_TO_SUBMIT.
 */

import { z } from 'zod';
import type { AscClient } from '../apple/client.js';
import { seg } from '../apple/client.js';
import { AscError, hasAppleError, InputError } from '../apple/errors.js';
import { attributesOf, compact, flatten, resourceOf, type Rec } from '../apple/jsonapi.js';
import { formatBytes, plural } from '../utils/format.js';
import {
  appIdSchema,
  confirmShape,
  dateSchema,
  defineTool,
  DESTRUCTIVE,
  formatResult,
  idSchema,
  jsonApiBody,
  limitSchema,
  listResult,
  localeSchema,
  pageTokenSchema,
  previewResult,
  READ_ONLY,
  rel,
  requireSomething,
  resolveApp,
  resourceResult,
  responseFormatSchema,
  territorySchema,
  textResult,
  UPDATE,
  WRITE,
  writeResult,
} from './shared.js';
import {
  checkDates,
  customerPriceSchema,
  findPricePoint,
  getOrNull,
  IAP_PRICES,
  MANUAL_PRICE_LIMIT,
  priceScheduleBody,
  priceTable,
  priceText,
  pricePointList,
  readPriceSchedule,
  scheduleText,
} from './pricing.js';

const IAP_TYPES = ['CONSUMABLE', 'NON_CONSUMABLE', 'NON_RENEWING_SUBSCRIPTION'] as const;

const iapIdSchema = () => idSchema('In-app purchase ID (iap_id from asc_list_in_app_purchases), not its product ID');

const iapLocalizationIdSchema = () =>
  idSchema('In-app purchase localization ID (asc_list_iap_localizations); not the in-app purchase ID and not a version localization ID');

/** What an in-app purchase's state means, and what to do next. */
function stateHint(state: unknown): string | undefined {
  if (state === 'MISSING_METADATA') {
    return (
      'Missing metadata: Apple needs a display name and description in at least one language (asc_create_iap_localization), ' +
      'a price (asc_set_in_app_purchase_price), availability (asc_set_iap_availability) and a review screenshot (uploaded ' +
      'in App Store Connect; asc_get_iap_review_screenshot checks it).'
    );
  }
  if (state === 'READY_TO_SUBMIT') {
    return 'Ready to submit: asc_submit_in_app_purchase_for_review sends it to App Review (an app\'s first in-app purchase must go with an app version instead).';
  }
  if (state === 'DEVELOPER_ACTION_NEEDED' || state === 'REJECTED') return 'Apple asked for changes: read the review notes in App Store Connect.';
  return undefined;
}

/** Read an in-app purchase, with a label for messages such as "Pro upgrade (com.example.app.pro)". */
async function readIap(client: AscClient, iapId: string): Promise<{ label: string; attrs: Rec }> {
  const attrs = attributesOf(resourceOf(await client.get(`/v2/inAppPurchases/${seg(iapId)}`)));
  const name = typeof attrs.name === 'string' ? attrs.name : `in-app purchase ${iapId}`;
  return { label: `${name}${typeof attrs.productId === 'string' ? ` (${attrs.productId})` : ''}`, attrs };
}

// =============================================================================
// Reads
// =============================================================================

export const listInAppPurchases = defineTool({
  name: 'asc_list_in_app_purchases',
  title: 'List in-app purchases',
  group: 'iap',
  description:
    "List an app's in-app purchases: reference name, product ID, type, state and the iap_id the other in-app purchase " +
    'tools take. Filter by product ID, name, type or state (e.g. MISSING_METADATA, READY_TO_SUBMIT, APPROVED). ' +
    'Covers consumables, non-consumables and non-renewing subscriptions; auto-renewable subscriptions are not listed.',
  inputSchema: {
    app_id: appIdSchema(),
    product_id: z.string().trim().min(1).max(100).optional().describe("Only the purchase with this product ID, e.g. 'com.example.app.pro'"),
    name: z.string().trim().min(1).max(64).optional().describe('Only purchases with this reference name'),
    type: z.enum(IAP_TYPES).optional().describe("Only this type: 'CONSUMABLE', 'NON_CONSUMABLE' or 'NON_RENEWING_SUBSCRIPTION'"),
    state: z
      .string()
      .trim()
      .regex(/^[A-Z_]+$/, "Use a state such as 'READY_TO_SUBMIT'")
      .optional()
      .describe("Only purchases in this state, e.g. 'MISSING_METADATA', 'READY_TO_SUBMIT', 'WAITING_FOR_REVIEW', 'APPROVED'"),
    limit: limitSchema(50, 200, 'in-app purchases'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const appId = await resolveApp(ctx, args.app_id);
    const page = await ctx.getClient().page(
      `/v1/apps/${seg(appId)}/inAppPurchasesV2`,
      compact({ 'filter[productId]': args.product_id, 'filter[name]': args.name, 'filter[inAppPurchaseType]': args.type, 'filter[state]': args.state }),
      { limit: args.limit, cursor: args.page_token },
    );
    return listResult(args.response_format, {
      title: `In-app purchases of app ${appId}`,
      page,
      what: 'in-app purchases',
      key: 'in_app_purchases',
      columns: [
        ['Reference name', row => row.name],
        ['Product ID', row => row.productId],
        ['Type', row => row.inAppPurchaseType],
        ['State', row => row.state],
        ['Family Sharing', row => row.familySharable],
        ['IAP ID (iap_id)', row => row.id],
      ],
    });
  },
});

export const getInAppPurchase = defineTool({
  name: 'asc_get_in_app_purchase',
  title: 'Get an in-app purchase',
  group: 'iap',
  description:
    'Get one in-app purchase: reference name, product ID, type, state, Family Sharing and review note, with what its ' +
    'state means. A purchase in MISSING_METADATA still needs a display name and description, a price, availability and ' +
    'a review screenshot before it can be submitted.',
  inputSchema: {
    iap_id: iapIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const row = flatten(resourceOf(await ctx.getClient().get(`/v2/inAppPurchases/${seg(args.iap_id)}`)));
    const hint = stateHint(row.state);
    return resourceResult(args.response_format, `In-app purchase ${String(row.name ?? args.iap_id)}`, row, {
      first: ['name', 'productId', 'inAppPurchaseType', 'state', 'familySharable', 'reviewNote', 'contentHosting'],
      notes: hint ? [hint] : [],
    });
  },
});

export const listIapLocalizations = defineTool({
  name: 'asc_list_iap_localizations',
  title: 'List in-app purchase names per language',
  group: 'iap',
  description:
    "List an in-app purchase's display name and description in each language: what customers see on the purchase " +
    'sheet (separate from the app listing). Returns the localization IDs the update and delete tools take. A purchase ' +
    'stuck in MISSING_METADATA often has none yet: add one with asc_create_iap_localization.',
  inputSchema: {
    iap_id: iapIdSchema(),
    limit: limitSchema(50, 200, 'languages'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx
      .getClient()
      .page(`/v2/inAppPurchases/${seg(args.iap_id)}/inAppPurchaseLocalizations`, {}, { limit: args.limit, cursor: args.page_token });
    return listResult(args.response_format, {
      title: `Names and descriptions of in-app purchase ${args.iap_id}`,
      page,
      what: 'localizations',
      columns: [
        ['Language', row => row.locale],
        ['Display name', row => row.name],
        ['Description', row => row.description],
        ['State', row => row.state],
        ['Localization ID', row => row.id],
      ],
      empty: 'No languages yet. Add a display name and description with asc_create_iap_localization.',
    });
  },
});

export const listIapPricePoints = defineTool({
  name: 'asc_list_iap_price_points',
  title: 'List in-app purchase price points',
  group: 'iap',
  description:
    'List the prices an in-app purchase can have in one territory: customer price, your proceeds and the ' +
    "price_point_id that asc_set_in_app_purchase_price takes. There are a few hundred per territory; pass customer_price " +
    "(e.g. '4.99') to find one amount without paging.",
  inputSchema: {
    iap_id: iapIdSchema(),
    territory: territorySchema("Territory to list prices for (3 letters), e.g. 'USA'. Use the same territory as base_territory when setting the price."),
    customer_price: customerPriceSchema(),
    limit: limitSchema(50, 200, 'price points'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    return pricePointList(ctx.getClient(), IAP_PRICES, args.iap_id, args, `Price points of in-app purchase ${args.iap_id}`);
  },
});

export const getIapPriceSchedule = defineTool({
  name: 'asc_get_iap_price_schedule',
  title: 'Get the in-app purchase price schedule',
  group: 'iap',
  description:
    'Show what an in-app purchase costs now: its base territory and every manual price, each with territory, customer ' +
    'price, proceeds and start and end dates (Apple derives the other territories from the base territory). If it was ' +
    'never priced, set a price with asc_set_in_app_purchase_price.',
  inputSchema: {
    iap_id: iapIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const schedule = await readPriceSchedule(ctx.getClient(), IAP_PRICES, args.iap_id);
    const neverPriced = 'This in-app purchase has never been priced. Set a price with asc_set_in_app_purchase_price.';
    const cutShort = `Apple returned ${MANUAL_PRICE_LIMIT} prices, its page maximum, so this list may be incomplete.`;
    return formatResult(
      args.response_format,
      () => {
        const lines = [`### Price schedule of in-app purchase ${args.iap_id}`, ''];
        if (!schedule) return [...lines, neverPriced].join('\n');
        lines.push(`- **Base territory:** ${schedule.baseTerritory ?? 'unknown'}`, `- **Schedule ID:** ${schedule.scheduleId}`, '');
        lines.push(schedule.prices.length ? priceTable(schedule.prices) : 'No manual prices.');
        if (schedule.incomplete) lines.push('', cutShort);
        return lines.join('\n');
      },
      () =>
        schedule
          ? {
              iap_id: args.iap_id,
              schedule_id: schedule.scheduleId,
              base_territory: schedule.baseTerritory ?? null,
              manual_prices: schedule.prices,
              ...(schedule.incomplete ? { note: cutShort } : {}),
            }
          : { iap_id: args.iap_id, schedule_id: null, note: neverPriced },
    );
  },
});

/** The current availability of an in-app purchase: null when never set. */
async function readAvailability(client: AscClient, iapId: string) {
  const doc = await getOrNull(client, `/v2/inAppPurchases/${seg(iapId)}/inAppPurchaseAvailability`);
  const availability = resourceOf(doc);
  if (!availability) return null;
  const { items, truncated } = await client.all(`/v1/inAppPurchaseAvailabilities/${seg(availability.id)}/availableTerritories`, {}, 3);
  return {
    id: availability.id,
    availableInNewTerritories: attributesOf(availability).availableInNewTerritories,
    territories: items.map(t => t.id),
    truncated,
  };
}

export const getIapAvailability = defineTool({
  name: 'asc_get_iap_availability',
  title: 'Get where an in-app purchase is sold',
  group: 'iap',
  description:
    'Show the territories (countries) an in-app purchase is sold in, and whether it is added automatically to new ' +
    'territories Apple opens. Availability is the requirement most often missed: without it a purchase with a name, ' +
    'description, price and screenshot still stays in MISSING_METADATA. If it was never set, use asc_set_iap_availability.',
  inputSchema: {
    iap_id: iapIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const availability = await readAvailability(ctx.getClient(), args.iap_id);
    const neverSet = 'Availability has never been set for this in-app purchase, so it is sold nowhere. Set it with asc_set_iap_availability.';
    return formatResult(
      args.response_format,
      () => {
        const lines = [`### Availability of in-app purchase ${args.iap_id}`, ''];
        if (!availability) return [...lines, neverSet].join('\n');
        lines.push(
          `- **Territories:** ${plural(availability.territories.length, 'territory', 'territories')}`,
          `- **Added to new territories automatically:** ${availability.availableInNewTerritories ? 'yes' : 'no'}`,
          '',
          availability.territories.join(', ') || 'none',
        );
        if (availability.truncated) lines.push('', 'Only the first 600 territories were read.');
        return lines.join('\n');
      },
      () =>
        availability
          ? {
              iap_id: args.iap_id,
              availability_id: availability.id,
              available_in_new_territories: availability.availableInNewTerritories ?? null,
              count: availability.territories.length,
              territories: availability.territories,
            }
          : { iap_id: args.iap_id, availability_id: null, note: neverSet },
    );
  },
});

export const getIapReviewScreenshot = defineTool({
  name: 'asc_get_iap_review_screenshot',
  title: 'Get the in-app purchase review screenshot',
  group: 'iap',
  description:
    "Check the screenshot App Review sees for an in-app purchase: file name, size, dimensions and its processing state " +
    "(assetDeliveryState: COMPLETE when Apple finished, FAILED with reasons otherwise). It is one of the four things a " +
    'purchase needs before it can be submitted. This server does not upload images: upload one in App Store Connect.',
  inputSchema: {
    iap_id: iapIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const doc = await getOrNull(ctx.getClient(), `/v2/inAppPurchases/${seg(args.iap_id)}/appStoreReviewScreenshot`);
    const screenshot = resourceOf(doc);
    if (!screenshot) {
      const none = 'No review screenshot is attached. Upload one in App Store Connect (the in-app purchase page, Review Information).';
      return formatResult(args.response_format, () => `### Review screenshot of in-app purchase ${args.iap_id}\n\n${none}`, () => ({ iap_id: args.iap_id, screenshot: null, note: none }));
    }
    // uploadOperations are one-time upload URLs: noise here, and not something to pass around.
    const { uploadOperations: _upload, ...row } = flatten(screenshot);
    const asset = (row.imageAsset ?? {}) as Rec;
    const state = (row.assetDeliveryState ?? {}) as Rec;
    const summary = [
      typeof row.fileSize === 'number' ? `Size ${formatBytes(row.fileSize)}` : '',
      asset.width && asset.height ? `${String(asset.width)}×${String(asset.height)} pixels` : '',
      state.state ? `processing state ${String(state.state)}` : '',
    ].filter(Boolean);
    return resourceResult(args.response_format, `Review screenshot of in-app purchase ${args.iap_id}`, row, {
      first: ['fileName', 'fileSize', 'assetDeliveryState'],
      notes: summary.length ? [`${summary.join(', ')}.`] : [],
      extraJson: { iap_id: args.iap_id },
    });
  },
});

// =============================================================================
// Writes
// =============================================================================

export const updateInAppPurchase = defineTool({
  name: 'asc_update_in_app_purchase',
  title: 'Update an in-app purchase',
  group: 'iap',
  description:
    "Change an in-app purchase's reference name (internal, at most 64 characters; customers see the display name per " +
    'language instead, see asc_update_iap_localization) or its note to App Review (how to find and test the purchase). ' +
    'Only the fields you pass change. To turn on Family Sharing, use asc_enable_iap_family_sharing.',
  inputSchema: {
    iap_id: iapIdSchema(),
    name: z.string().trim().min(1).max(64).optional().describe('Reference name shown only in App Store Connect (at most 64 characters)'),
    review_note: z.string().trim().max(4000).optional().describe('Note to App Review on how to reach and test the purchase (only Apple sees it)'),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const attributes = { name: args.name, reviewNote: args.review_note };
    requireSomething(attributes, 'name or review_note');
    const doc = await ctx.getClient().request('PATCH', `/v2/inAppPurchases/${seg(args.iap_id)}`, {
      body: jsonApiBody('inAppPurchases', { id: args.iap_id, attributes }),
    });
    const row = flatten(resourceOf(doc));
    return writeResult(`✅ Updated in-app purchase ${String(row.name ?? args.iap_id)}.`, { id: args.iap_id, ...compact(attributes) });
  },
});

export const enableIapFamilySharing = defineTool({
  name: 'asc_enable_iap_family_sharing',
  title: 'Turn on Family Sharing for an in-app purchase',
  group: 'iap',
  description:
    "Turn on Family Sharing for an in-app purchase, so one purchase also covers the buyer's family group. Apple doesn't " +
    'allow turning it off again afterwards, so the call previews unless confirm is true. Only non-consumable purchases ' +
    'can be shared. If it is already on, nothing changes.',
  inputSchema: {
    iap_id: iapIdSchema(),
    ...confirmShape('turn on Family Sharing (it cannot be turned off again)'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const { label, attrs } = await readIap(client, args.iap_id);
    if (attrs.familySharable === true) return textResult(`Family Sharing is already on for ${label}: nothing to change.`);
    if (attrs.inAppPurchaseType && attrs.inAppPurchaseType !== 'NON_CONSUMABLE') {
      throw new InputError(`${label} is a ${String(attrs.inAppPurchaseType)} purchase: Apple allows Family Sharing for non-consumable purchases only.`);
    }
    if (!args.confirm) {
      return previewResult(`Turn on Family Sharing for ${label}`, [
        "- One purchase will also cover the buyer's Family Sharing group.",
        "- Apple doesn't allow turning Family Sharing off again.",
      ]);
    }
    await client.request('PATCH', `/v2/inAppPurchases/${seg(args.iap_id)}`, {
      body: jsonApiBody('inAppPurchases', { id: args.iap_id, attributes: { familySharable: true } }),
    });
    return writeResult(`✅ Family Sharing is on for ${label}.`, { id: args.iap_id, familySharable: true });
  },
});

export const createIapLocalization = defineTool({
  name: 'asc_create_iap_localization',
  title: 'Add an in-app purchase language',
  group: 'iap',
  description:
    'Add the display name (at most 30 characters) and description (at most 45) customers see for an in-app purchase in ' +
    'one language: two of the four things Apple requires before it can be submitted. Much shorter than app listing ' +
    'fields. One per language; change an existing one with asc_update_iap_localization.',
  inputSchema: {
    iap_id: iapIdSchema(),
    locale: localeSchema("Language of this text, e.g. 'en-US' or 'ms'"),
    name: z.string().trim().min(1).max(30).describe('Display name customers see on the purchase sheet (at most 30 characters)'),
    description: z.string().trim().max(45).optional().describe('What the purchase gives, shown to customers (at most 45 characters)'),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const doc = await ctx.getClient().request('POST', '/v1/inAppPurchaseLocalizations', {
      body: jsonApiBody('inAppPurchaseLocalizations', {
        attributes: { locale: args.locale, name: args.name, description: args.description },
        // "inAppPurchaseV2" here: this resource kept the v2 relationship name, and the obvious spelling is refused.
        relationships: { inAppPurchaseV2: rel('inAppPurchases', args.iap_id) },
      }),
    });
    return writeResult(`✅ Added the ${args.locale} name and description of in-app purchase ${args.iap_id}.`, flatten(resourceOf(doc)));
  },
});

export const updateIapLocalization = defineTool({
  name: 'asc_update_iap_localization',
  title: 'Update an in-app purchase language',
  group: 'iap',
  description:
    'Change the display name (at most 30 characters) or description (at most 45) customers see for one existing ' +
    'language of an in-app purchase. Only the fields you pass change. Localization IDs come from asc_list_iap_localizations.',
  inputSchema: {
    localization_id: iapLocalizationIdSchema(),
    name: z.string().trim().min(1).max(30).optional().describe('Display name customers see on the purchase sheet (at most 30 characters)'),
    description: z.string().trim().max(45).optional().describe('What the purchase gives, shown to customers (at most 45 characters)'),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const attributes = { name: args.name, description: args.description };
    requireSomething(attributes, 'name or description');
    const doc = await ctx.getClient().request('PATCH', `/v1/inAppPurchaseLocalizations/${seg(args.localization_id)}`, {
      body: jsonApiBody('inAppPurchaseLocalizations', { id: args.localization_id, attributes }),
    });
    const locale = attributesOf(resourceOf(doc)).locale;
    return writeResult(`✅ Updated in-app purchase localization ${args.localization_id}${typeof locale === 'string' ? ` (${locale})` : ''}.`, {
      id: args.localization_id,
      ...compact(attributes),
    });
  },
});

export const deleteIapLocalization = defineTool({
  name: 'asc_delete_iap_localization',
  title: 'Delete an in-app purchase language',
  group: 'iap',
  description:
    "Remove one language's display name and description from an in-app purchase. This can't be undone (add it again " +
    'with asc_create_iap_localization). Deleting the last language sends the purchase back to MISSING_METADATA, which ' +
    'blocks submitting it. Previews unless confirm is true.',
  inputSchema: {
    localization_id: iapLocalizationIdSchema(),
    ...confirmShape('delete this language of the in-app purchase'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const path = `/v1/inAppPurchaseLocalizations/${seg(args.localization_id)}`;
    const current = attributesOf(resourceOf(await client.get(path)));
    const what = `${String(current.locale ?? 'unknown language')}: "${String(current.name ?? '')}"`;
    if (!args.confirm) {
      return previewResult(`Delete in-app purchase localization ${args.localization_id}`, [
        `- **Deletes:** ${what}${current.description ? ` / "${String(current.description)}"` : ''}`,
        '- If this is the last language, the purchase goes back to MISSING_METADATA.',
      ]);
    }
    await client.request('DELETE', path);
    return writeResult(`✅ Deleted in-app purchase localization ${args.localization_id} (${what}).`);
  },
});

export const setInAppPurchasePrice = defineTool({
  name: 'asc_set_in_app_purchase_price',
  title: 'Set an in-app purchase price',
  group: 'iap',
  description:
    'Set what an in-app purchase costs, using a price_point_id from asc_list_iap_price_points in the base territory; ' +
    'Apple derives the other territories from it. This REPLACES the whole price schedule (manual prices set before are ' +
    'dropped) and, from the start date, changes what customers are charged. Leave out start_date to apply it as soon ' +
    'as Apple processes it. Previews unless confirm is true.',
  inputSchema: {
    iap_id: iapIdSchema(),
    price_point_id: idSchema('The price point to charge (price_point_id from asc_list_iap_price_points); it must belong to base_territory'),
    base_territory: territorySchema("The territory the price point belongs to, which every other territory's price is derived from, e.g. 'USA'"),
    start_date: dateSchema('Date the price takes effect (YYYY-MM-DD). Leave out to apply it as soon as Apple processes the change.').optional(),
    end_date: dateSchema('Date the price stops applying (YYYY-MM-DD). Leave out for no end.').optional(),
    ...confirmShape('change the price customers pay'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    checkDates(args.start_date, args.end_date);
    // Checked before the preview too, so a wrong price point never gets as far as "confirm".
    const point = await findPricePoint(client, IAP_PRICES, args.iap_id, args.base_territory, args.price_point_id);
    const newPrice = priceText({
      territory: args.base_territory,
      customerPrice: String(point.customerPrice ?? '?'),
      proceeds: String(point.proceeds ?? '?'),
      startDate: args.start_date ?? null,
      endDate: args.end_date ?? null,
    });
    const when = args.start_date ? '' : ', as soon as Apple processes the change';

    if (!args.confirm) {
      const current = await readPriceSchedule(client, IAP_PRICES, args.iap_id);
      return previewResult(`Set the price of in-app purchase ${args.iap_id}`, [
        `- **Now:** ${scheduleText(current, IAP_PRICES.what)}`,
        `- **After:** ${newPrice}${when}. Apple derives every other territory's price from ${args.base_territory}.`,
        '- The whole price schedule is replaced: manual prices set before are dropped.',
      ]);
    }

    const doc = await client.request('POST', IAP_PRICES.createPath, {
      body: priceScheduleBody(IAP_PRICES, args.iap_id, args.base_territory, args.price_point_id, args.start_date, args.end_date),
    });
    return writeResult(`✅ Set the price of in-app purchase ${args.iap_id}: ${newPrice}${when}.`, {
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

/** Most territory codes shown in a preview before switching to a count. */
const MAX_LISTED_TERRITORIES = 30;

const territoryList = (codes: string[]) =>
  codes.length <= MAX_LISTED_TERRITORIES ? codes.join(', ') : `${codes.slice(0, MAX_LISTED_TERRITORIES).join(', ')} and ${codes.length - MAX_LISTED_TERRITORIES} more`;

export const setIapAvailability = defineTool({
  name: 'asc_set_iap_availability',
  title: 'Set where an in-app purchase is sold',
  group: 'iap',
  description:
    'Choose the territories (countries) an in-app purchase is sold in: the requirement that keeps an otherwise complete ' +
    'purchase in MISSING_METADATA. Leave out territories to sell it everywhere Apple offers (what App Store Connect does ' +
    'by default). Apple may accept this only once per purchase; if it refuses, change availability in App Store ' +
    'Connect. Previews unless confirm is true.',
  inputSchema: {
    iap_id: iapIdSchema(),
    territories: z
      .array(territorySchema("Territory code (3 letters), e.g. 'USA' or 'MYS'"))
      .min(1)
      .max(250)
      .optional()
      .describe("Territories to sell in (3-letter codes), e.g. ['USA', 'MYS']. Leave out for every territory Apple offers."),
    available_in_new_territories: z
      .boolean()
      .default(true)
      .describe('Also sell it automatically in territories Apple opens later (default true; false means new countries cannot buy it)'),
    ...confirmShape('change the countries the in-app purchase is sold in'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    // "Everywhere" has to be spelled out: Apple takes explicit territory IDs, there is no wildcard.
    let territories = args.territories ? [...new Set(args.territories)] : undefined;
    let everywhere = false;
    if (!territories) {
      const all = await client.all('/v1/territories', {}, 5);
      territories = all.items.map(t => t.id);
      everywhere = true;
    }
    if (!territories.length) throw new InputError('No territories found, so the purchase would be sold nowhere. Pass territories explicitly.');

    if (!args.confirm) {
      const current = await readAvailability(client, args.iap_id);
      return previewResult(`Set where in-app purchase ${args.iap_id} is sold`, [
        current
          ? `- **Now:** ${plural(current.territories.length, 'territory', 'territories')} (${territoryList(current.territories)}); new territories ${current.availableInNewTerritories ? 'added automatically' : 'not added'}`
          : '- **Now:** never set, so it is sold nowhere.',
        `- **After:** ${plural(territories.length, 'territory', 'territories')}${everywhere ? ' (every territory Apple offers)' : ''}: ${territoryList(territories)}; new territories ${args.available_in_new_territories ? 'added automatically' : 'not added'}.`,
        ...(current ? ['- Availability already exists: Apple may refuse to replace it, in which case change it in App Store Connect.'] : []),
      ]);
    }

    const doc = await client.request('POST', '/v1/inAppPurchaseAvailabilities', {
      body: jsonApiBody('inAppPurchaseAvailabilities', {
        attributes: { availableInNewTerritories: args.available_in_new_territories },
        relationships: {
          // "inAppPurchase" here, not "inAppPurchaseV2": this endpoint kept the old name.
          inAppPurchase: rel('inAppPurchases', args.iap_id),
          availableTerritories: territories.map(id => rel('territories', id)),
        },
      }),
    });
    return writeResult(`✅ In-app purchase ${args.iap_id} is now sold in ${plural(territories.length, 'territory', 'territories')}.`, {
      availability_id: resourceOf(doc)?.id,
      available_in_new_territories: args.available_in_new_territories,
      territory_count: territories.length,
      territories,
    });
  },
});

export const deleteIapReviewScreenshot = defineTool({
  name: 'asc_delete_iap_review_screenshot',
  title: 'Delete the in-app purchase review screenshot',
  group: 'iap',
  description:
    'Remove the review screenshot of an in-app purchase, e.g. one that failed processing or shows the wrong thing, before ' +
    "uploading another in App Store Connect. Takes the in-app purchase ID and finds the screenshot itself. Can't be " +
    'undone, and the purchase goes back to MISSING_METADATA until a new one is uploaded. Previews unless confirm is true.',
  inputSchema: {
    iap_id: iapIdSchema(),
    ...confirmShape('delete the review screenshot'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const screenshot = resourceOf(await getOrNull(client, `/v2/inAppPurchases/${seg(args.iap_id)}/appStoreReviewScreenshot`));
    if (!screenshot) return textResult(`In-app purchase ${args.iap_id} has no review screenshot: nothing to delete.`);
    const a = attributesOf(screenshot);
    const what = `${String(a.fileName ?? 'screenshot')} (ID ${screenshot.id})`;
    if (!args.confirm) {
      return previewResult(`Delete the review screenshot of in-app purchase ${args.iap_id}`, [
        `- **Deletes:** ${what}`,
        '- The purchase goes back to MISSING_METADATA until a new screenshot is uploaded in App Store Connect.',
      ]);
    }
    await client.request('DELETE', `/v1/inAppPurchaseAppStoreReviewScreenshots/${seg(screenshot.id)}`);
    return writeResult(`✅ Deleted the review screenshot ${what} of in-app purchase ${args.iap_id}.`);
  },
});

export const submitInAppPurchaseForReview = defineTool({
  name: 'asc_submit_in_app_purchase_for_review',
  title: 'Submit an in-app purchase for review',
  group: 'iap',
  description:
    'Send an in-app purchase to App Review. It must be READY_TO_SUBMIT (display name and description, price, ' +
    'availability and review screenshot all in place; asc_get_in_app_purchase shows the state). Not for an app\'s FIRST ' +
    'in-app purchase: Apple only accepts that one together with an app version, so add it on the version page in App ' +
    'Store Connect and submit the version. Previews unless confirm is true.',
  inputSchema: {
    iap_id: iapIdSchema(),
    ...confirmShape('send the in-app purchase to App Review'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const { label, attrs } = await readIap(client, args.iap_id);
    if (attrs.state !== 'READY_TO_SUBMIT') {
      throw new InputError(`${label} is ${String(attrs.state ?? 'in an unknown state')}, not READY_TO_SUBMIT, so Apple would refuse it. ${stateHint(attrs.state) ?? ''}`.trim());
    }
    if (!args.confirm) {
      return previewResult(`Submit ${label} to App Review`, [
        '- Apple reviews the purchase; it can then go on sale.',
        "- If this is the app's first in-app purchase, Apple refuses it here: submit it with an app version in App Store Connect.",
      ]);
    }
    try {
      const doc = await client.request('POST', '/v1/inAppPurchaseSubmissions', {
        body: jsonApiBody('inAppPurchaseSubmissions', { relationships: { inAppPurchaseV2: rel('inAppPurchases', args.iap_id) } }),
      });
      return writeResult(`✅ Submitted ${label} to App Review.`, { submission_id: resourceOf(doc)?.id, iap_id: args.iap_id });
    } catch (error) {
      if (
        hasAppleError(error, 'STATE_ERROR.FIRST_NON_CONSUMABLE_MUST_BE_SUBMITTED_ON_VERSION') ||
        hasAppleError(error, 'STATE_ERROR.', /first .*must be submitted|submitted (on|with) (a|the) version/i)
      ) {
        const e = error as AscError;
        throw new AscError(
          e.kind,
          `Apple only accepts ${label} together with an app version (it is the app's first in-app purchase). In App Store ` +
            'Connect, open the version page, select the purchase under In-App Purchases and Subscriptions, then submit the ' +
            'version. Nothing was changed.',
          e.status,
          e.appleErrors,
        );
      }
      throw error;
    }
  },
});

export const iapTools = [
  listInAppPurchases,
  getInAppPurchase,
  listIapLocalizations,
  listIapPricePoints,
  getIapPriceSchedule,
  getIapAvailability,
  getIapReviewScreenshot,
  updateInAppPurchase,
  enableIapFamilySharing,
  createIapLocalization,
  updateIapLocalization,
  deleteIapLocalization,
  setInAppPurchasePrice,
  setIapAvailability,
  deleteIapReviewScreenshot,
  submitInAppPurchaseForReview,
];
