/**
 * Media: screenshots, app previews (videos) and the App Asset Library.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/screenshots.ts,
 * previews.ts, assetlibrary.ts and assets.ts, MIT; see NOTICE).
 *
 * What is NOT here, on purpose: uploads. Uploading a screenshot or a video
 * means reading the file from disk, and this server never reads or writes
 * local files for its callers. New images and videos are added in App Store
 * Connect (in the browser), from Xcode / Transporter, or by a CI tool such as
 * fastlane. These tools read what is there, put it in order, set a video's
 * poster frame, place library assets on pages, and delete.
 *
 * Two generations of Apple's API live side by side:
 *   - screenshot sets and preview sets: one set per device size per language
 *     of a version. Apple deprecated them in API 4.5.1 but still serves them.
 *   - the App Asset Library (API 4.5.1): an image or video is stored once per
 *     app, then "placed" on a page (a version's language, a custom product
 *     page, an in-app event, a product page test treatment) for a device
 *     family (a "placement group"). Apple adds device families to its
 *     reference data without changing the API, so they are read at runtime
 *     (asc_get_asset_specs) instead of being hard-coded here.
 *
 * Image and video URLs that Apple returns (imageAsset.templateUrl, videoUrl...)
 * are shown as data only; this server never fetches them.
 */

import { z } from 'zod';
import { seg, type AscClient } from '../apple/client.js';
import { AscError, hasAppleError, InputError } from '../apple/errors.js';
import { attributesOf, compact, flatten, includedIndex, isRecord, relatedId, resourceOf, resourcesOf, type JsonApiResource, type Rec } from '../apple/jsonapi.js';
import { bullets, formatBytes, fmtDate, plural, table } from '../utils/format.js';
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
  pageTokenSchema,
  previewResult,
  READ_ONLY,
  rel,
  resolveApp,
  resourceBlock,
  responseFormatSchema,
  UPDATE,
  WRITE,
  writeResult,
} from './shared.js';

// =============================================================================
// Shared pieces
// =============================================================================

/** A non-empty string, or undefined. */
const optString = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/**
 * Drop the pre-signed upload URLs Apple keeps on an asset ("uploadOperations").
 * They are long, already spent once the file is uploaded, and only noise here.
 */
export function withoutUploadOperations(row: Rec): Rec {
  const { uploadOperations: _spent, ...rest } = row;
  return rest;
}

/** "1290×2796" from Apple's imageAsset { width, height } (empty when unknown). */
export function pixelSize(asset: unknown): string {
  return isRecord(asset) && typeof asset.width === 'number' && typeof asset.height === 'number' ? `${asset.width}×${asset.height}` : '';
}

/** The first delivery-state object present (assetDeliveryState, or videoDeliveryState for videos). */
function deliveryOf(row: Rec, keys: string[]): Rec | undefined {
  for (const key of keys) if (isRecord(row[key])) return row[key] as Rec;
  return undefined;
}

/** "COMPLETE", "FAILED", "UPLOAD_COMPLETE"... from a delivery state (empty when unknown). */
function stateText(row: Rec, keys: string[] = ['assetDeliveryState']): string {
  return optString(deliveryOf(row, keys)?.state) ?? '';
}

/** "CODE: description; ..." from the errors or warnings of a delivery state (or an asset's stateDetails). */
function problemsText(list: unknown): string {
  return (Array.isArray(list) ? list : [])
    .map(entry => (isRecord(entry) ? [entry.code, entry.description].filter(Boolean).join(': ') : String(entry)))
    .filter(Boolean)
    .join('; ');
}

/**
 * A reorder must name every current item exactly once. Apple's reorder
 * REPLACES the set's contents, so a missing ID would silently remove that item
 * (mgcrea's tool warned about this); here it is refused instead, and removing
 * is left to the delete tools.
 */
function checkSameItems(current: string[], given: string[], what: string): void {
  const missing = current.filter(id => !given.includes(id));
  const foreign = given.filter(id => !current.includes(id));
  const repeated = [...new Set(given.filter((id, i) => given.indexOf(id) !== i))];
  if (!missing.length && !foreign.length && !repeated.length) return;
  throw new InputError(
    [
      `The new order must list every ${what} of the set exactly once (the set holds ${plural(current.length, what)}: ${current.join(', ') || 'none'}).`,
      missing.length ? `Missing: ${missing.join(', ')} (leaving one out would remove it; use the delete tool for that).` : '',
      foreign.length ? `Not in this set: ${foreign.join(', ')}.` : '',
      repeated.length ? `Listed twice: ${repeated.join(', ')}.` : '',
    ]
      .filter(Boolean)
      .join(' '),
  );
}

/** The markdown answer of a get tool for a screenshot or preview. */
function assetMarkdown(title: string, row: Rec, stateKeys: string[], extra: Array<[string, unknown]> = []): string {
  const delivery = deliveryOf(row, stateKeys);
  const lines = [
    `### ${title}`,
    '',
    bullets([
      ['ID', row.id],
      ['File', row.fileName],
      ['Pixels', pixelSize(row.imageAsset)],
      ['Processing', stateText(row, stateKeys)],
      ['Errors', problemsText(delivery?.errors)],
      ['Warnings', problemsText(delivery?.warnings)],
      ['File size', formatBytes(row.fileSize)],
      ...extra,
      ['Image URL template (from Apple, not fetched)', isRecord(row.imageAsset) ? row.imageAsset.templateUrl : undefined],
    ]),
  ];
  if (stateText(row, stateKeys) === 'FAILED') {
    lines.push('', 'Apple rejected this file while processing it (usually the wrong pixel size, an alpha channel or, for videos, the length or frame rate). Delete it and upload a corrected file in App Store Connect.');
  }
  return lines.join('\n');
}

// ---- Parameter factories (a new zod instance per use) -------------------------------

const localizationIdSchema = () =>
  idSchema("ID of one language of an App Store version (an appStoreVersionLocalization), from asc_list_version_localizations");
const screenshotSetIdSchema = () => idSchema('Screenshot set ID, from asc_list_screenshot_sets');
const screenshotIdSchema = () => idSchema('Screenshot ID, from asc_list_screenshots');
const previewSetIdSchema = () => idSchema('App preview set ID, from asc_list_preview_sets');
const previewIdSchema = () => idSchema('App preview (video) ID, from asc_list_previews');
const assetIdSchema = () => idSchema('Asset library image or video ID, from asc_list_library_assets');
const placementIdSchema = () => idSchema('Placement ID, from asc_list_placements or asc_get_library_asset');

// =============================================================================
// Screenshot sets (deprecated by Apple in API 4.5.1, still served)
// =============================================================================

export const listScreenshotSets = defineTool({
  name: 'asc_list_screenshot_sets',
  title: 'List screenshot sets of a version language',
  group: 'media',
  description:
    'List the screenshot sets of one language of an App Store version: one set per device size (e.g. APP_IPHONE_67 ' +
    'for 6.7-inch iPhones, APP_IPAD_PRO_3GEN_129 for 12.9-inch iPads, APP_DESKTOP for Mac). asc_list_screenshots ' +
    'shows the images in a set. Apple now prefers the asset library (asc_list_placements). New screenshots are ' +
    'uploaded in App Store Connect, Xcode/Transporter or CI, not through this server.',
  inputSchema: {
    localization_id: localizationIdSchema(),
    limit: limitSchema(50, 200, 'sets'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx
      .getClient()
      .page(`/v1/appStoreVersionLocalizations/${seg(args.localization_id)}/appScreenshotSets`, {}, { limit: args.limit, cursor: args.page_token });
    return listResult(args.response_format, {
      title: `Screenshot sets of localization ${args.localization_id}`,
      page,
      what: 'screenshot sets',
      columns: [
        ['Device size', row => row.screenshotDisplayType],
        ['Set ID (screenshot_set_id)', row => row.id],
      ],
      empty: 'No screenshot sets for this language. asc_list_placements shows screenshots kept in the asset library.',
    });
  },
});

export const listScreenshots = defineTool({
  name: 'asc_list_screenshots',
  title: 'List screenshots in a set',
  group: 'media',
  description:
    'List the screenshots of one set in the order customers see them, with each file name, pixel size, processing ' +
    'state and file size. Use it to check what a device size shows on the store, or to get the IDs for ' +
    'asc_reorder_screenshots or asc_delete_screenshot.',
  inputSchema: {
    screenshot_set_id: screenshotSetIdSchema(),
    limit: limitSchema(50, 200, 'screenshots'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx.getClient().page(`/v1/appScreenshotSets/${seg(args.screenshot_set_id)}/appScreenshots`, {}, { limit: args.limit, cursor: args.page_token });
    // Positions are only known on the first page (sets hold at most 10 screenshots, so there is rarely another).
    const rows = page.items.map((item, i) => ({ ...(args.page_token ? {} : { position: i + 1 }), ...withoutUploadOperations(flatten(item)) }));
    return listResult(args.response_format, {
      title: `Screenshots in set ${args.screenshot_set_id}`,
      page,
      what: 'screenshots',
      rows,
      columns: [
        ['#', row => row.position],
        ['File', row => row.fileName],
        ['Pixels', row => pixelSize(row.imageAsset)],
        ['Processing', row => stateText(row)],
        ['File size', row => formatBytes(row.fileSize)],
        ['Screenshot ID', row => row.id],
      ],
      empty: 'This set holds no screenshots.',
    });
  },
});

export const getScreenshot = defineTool({
  name: 'asc_get_screenshot',
  title: 'Get a screenshot',
  group: 'media',
  description:
    'Get one screenshot: file name, pixel size, file size and its processing state (assetDeliveryState). Use it to ' +
    'check whether Apple finished processing an upload, and why it was rejected if the state is FAILED (usually the ' +
    'wrong pixel size or an alpha channel).',
  inputSchema: {
    screenshot_id: screenshotIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const row = withoutUploadOperations(flatten(resourceOf(await ctx.getClient().get(`/v1/appScreenshots/${seg(args.screenshot_id)}`))));
    return formatResult(
      args.response_format,
      () => assetMarkdown(`Screenshot ${String(row.fileName ?? args.screenshot_id)}`, row, ['assetDeliveryState'], [['Checksum', row.sourceFileChecksum]]),
      () => row,
    );
  },
});

export const deleteScreenshot = defineTool({
  name: 'asc_delete_screenshot',
  title: 'Delete a screenshot',
  group: 'media',
  description:
    'Delete one screenshot from its set, e.g. one Apple rejected while processing, or to make room (a set holds at ' +
    'most 10). Apple only allows it while the version is editable (being prepared, or after a rejection). It can\'t ' +
    'be undone: the image has to be uploaded again in App Store Connect. Previews unless confirm is true.',
  inputSchema: {
    screenshot_id: screenshotIdSchema(),
    ...confirmShape('delete the screenshot'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const path = `/v1/appScreenshots/${seg(args.screenshot_id)}`;
    if (!args.confirm) {
      const row = withoutUploadOperations(flatten(resourceOf(await client.get(path))));
      return previewResult(`Delete screenshot ${args.screenshot_id}`, [
        bullets([
          ['File', row.fileName],
          ['Pixels', pixelSize(row.imageAsset)],
          ['Processing', stateText(row)],
        ]),
        '',
        'It would be removed from its set. This can\'t be undone: the image would have to be uploaded again.',
      ]);
    }
    await client.request('DELETE', path);
    return writeResult(`✅ Deleted screenshot ${args.screenshot_id}.`);
  },
});

export const deleteScreenshotSet = defineTool({
  name: 'asc_delete_screenshot_set',
  title: 'Delete a whole screenshot set',
  group: 'media',
  description:
    'Delete a whole screenshot set, and with it EVERY screenshot for that device size in that language. This is how ' +
    'a device size\'s screenshots are replaced wholesale (delete the set, then upload the new images in App Store ' +
    'Connect). Only while the version is editable. Can\'t be undone. Previews (with the number of screenshots that ' +
    'would go) unless confirm is true.',
  inputSchema: {
    screenshot_set_id: screenshotSetIdSchema(),
    ...confirmShape('delete the set and all its screenshots'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const path = `/v1/appScreenshotSets/${seg(args.screenshot_set_id)}`;
    if (!args.confirm) {
      const set = flatten(resourceOf(await client.get(path)));
      const shots = await client.page(`${path}/appScreenshots`, {}, { limit: 50 });
      const count = shots.total ?? shots.items.length;
      return previewResult(`Delete screenshot set ${args.screenshot_set_id}`, [
        bullets([
          ['Device size', set.screenshotDisplayType],
          ['Screenshots that would be deleted', String(count)],
          ['Files', shots.items.map(item => String(attributesOf(item).fileName ?? item.id))],
        ]),
        '',
        'The set and every screenshot in it would be deleted. This can\'t be undone.',
      ]);
    }
    await client.request('DELETE', path);
    return writeResult(`✅ Deleted screenshot set ${args.screenshot_set_id} and its screenshots.`);
  },
});

export const reorderScreenshots = defineTool({
  name: 'asc_reorder_screenshots',
  title: 'Reorder the screenshots in a set',
  group: 'media',
  description:
    'Set the order of the screenshots in one set: the order customers see on the App Store (not the upload order). ' +
    'Pass every screenshot ID of the set, in the new order (asc_list_screenshots lists them). Apple\'s reorder ' +
    'replaces the set\'s contents, so a list that leaves one out, names one from elsewhere or repeats one is refused ' +
    'here rather than removing anything. Only while the version is editable.',
  inputSchema: {
    screenshot_set_id: screenshotSetIdSchema(),
    screenshot_ids: z
      .array(idSchema('A screenshot ID'))
      .min(1)
      .max(10)
      .describe('Every screenshot ID of the set, in the new display order (a set holds at most 10)'),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const setPath = `/v1/appScreenshotSets/${seg(args.screenshot_set_id)}`;
    const current = await client.all(`${setPath}/appScreenshots`);
    const currentIds = current.items.map(item => item.id);
    checkSameItems(currentIds, args.screenshot_ids, 'screenshot');
    const names = new Map(current.items.map(item => [item.id, String(attributesOf(item).fileName ?? item.id)]));
    const order = args.screenshot_ids.map((id, i) => `${i + 1}. ${names.get(id)} (${id})`);
    if (currentIds.every((id, i) => id === args.screenshot_ids[i])) {
      return writeResult(['✅ The screenshots are already in this order; nothing was changed.', '', ...order].join('\n'));
    }
    await client.request('PATCH', `${setPath}/relationships/appScreenshots`, {
      body: { data: args.screenshot_ids.map(id => rel('appScreenshots', id)) },
    });
    return writeResult(['✅ New order of the screenshots:', '', ...order].join('\n'));
  },
});

// =============================================================================
// App preview sets (videos; deprecated by Apple in API 4.5.1, still served)
// =============================================================================

/** Previews report two states; the video's own is the meaningful one (it keeps processing after the asset state says COMPLETE). */
const PREVIEW_STATE_KEYS = ['videoDeliveryState', 'assetDeliveryState'];

export const listPreviewSets = defineTool({
  name: 'asc_list_preview_sets',
  title: 'List app preview sets of a version language',
  group: 'media',
  description:
    'List the app preview (video) sets of one language of an App Store version: one set per device size ' +
    '(previewType, e.g. IPHONE_67, IPAD_PRO_3GEN_129, DESKTOP for Mac). Previews are optional, so a language without ' +
    'videos simply has no sets. asc_list_previews shows the videos in a set; new videos are uploaded in App Store ' +
    'Connect or CI, not through this server.',
  inputSchema: {
    localization_id: localizationIdSchema(),
    limit: limitSchema(50, 200, 'sets'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx
      .getClient()
      .page(`/v1/appStoreVersionLocalizations/${seg(args.localization_id)}/appPreviewSets`, {}, { limit: args.limit, cursor: args.page_token });
    return listResult(args.response_format, {
      title: `App preview sets of localization ${args.localization_id}`,
      page,
      what: 'preview sets',
      columns: [
        ['Device size', row => row.previewType],
        ['Set ID (preview_set_id)', row => row.id],
      ],
      empty: 'No app preview sets for this language (videos are optional).',
    });
  },
});

export const listPreviews = defineTool({
  name: 'asc_list_previews',
  title: 'List app previews in a set',
  group: 'media',
  description:
    'List the app previews (videos) of one set in display order (the first one plays automatically on the App Store), ' +
    'with each file name, processing state, poster frame and file size. Use it to get the IDs for ' +
    'asc_reorder_previews, asc_set_preview_poster_frame or asc_delete_preview.',
  inputSchema: {
    preview_set_id: previewSetIdSchema(),
    limit: limitSchema(50, 200, 'previews'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx.getClient().page(`/v1/appPreviewSets/${seg(args.preview_set_id)}/appPreviews`, {}, { limit: args.limit, cursor: args.page_token });
    const rows = page.items.map((item, i) => ({ ...(args.page_token ? {} : { position: i + 1 }), ...withoutUploadOperations(flatten(item)) }));
    return listResult(args.response_format, {
      title: `App previews in set ${args.preview_set_id}`,
      page,
      what: 'previews',
      rows,
      columns: [
        ['#', row => row.position],
        ['File', row => row.fileName],
        ['Processing', row => stateText(row, PREVIEW_STATE_KEYS)],
        ['Poster frame', row => row.previewFrameTimeCode],
        ['File size', row => formatBytes(row.fileSize)],
        ['Preview ID', row => row.id],
      ],
      empty: 'This set holds no app previews.',
    });
  },
});

export const getPreview = defineTool({
  name: 'asc_get_preview',
  title: 'Get an app preview',
  group: 'media',
  description:
    'Get one app preview (video): file name, processing state (videoDeliveryState), poster frame and file size, and ' +
    'why Apple rejected it if the state is FAILED (resolution, frame rate, a length outside 15 to 30 seconds, or the ' +
    'audio). Video processing often takes several minutes.',
  inputSchema: {
    preview_id: previewIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const row = withoutUploadOperations(flatten(resourceOf(await ctx.getClient().get(`/v1/appPreviews/${seg(args.preview_id)}`))));
    return formatResult(
      args.response_format,
      () =>
        assetMarkdown(`App preview ${String(row.fileName ?? args.preview_id)}`, row, PREVIEW_STATE_KEYS, [
          ['Poster frame (HH:MM:SS:FF)', row.previewFrameTimeCode],
          ['Video type', row.mimeType],
          ['Poster image pixels', pixelSize(row.previewImage)],
          ['Video URL (from Apple, not fetched)', row.videoUrl],
        ]),
      () => row,
    );
  },
});

export const setPreviewPosterFrame = defineTool({
  name: 'asc_set_preview_poster_frame',
  title: 'Set the poster frame of an app preview',
  group: 'media',
  description:
    'Set an app preview\'s poster frame: the still image customers see before the video plays, as a time code ' +
    'hours:minutes:seconds:frames (e.g. 00:00:05:00). It only takes effect once Apple has finished processing the ' +
    'video (asc_get_preview shows the state). Only while the version is editable.',
  inputSchema: {
    preview_id: previewIdSchema(),
    frame_time_code: z
      .string()
      .trim()
      .regex(/^\d{2}:\d{2}:\d{2}:\d{2}$/, 'Use hours:minutes:seconds:frames, e.g. 00:00:05:00')
      .describe('The poster frame as hours:minutes:seconds:frames, e.g. 00:00:05:00'),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const doc = await ctx.getClient().request('PATCH', `/v1/appPreviews/${seg(args.preview_id)}`, {
      body: jsonApiBody('appPreviews', { id: args.preview_id, attributes: { previewFrameTimeCode: args.frame_time_code } }),
    });
    const row = withoutUploadOperations(flatten(resourceOf(doc)));
    return writeResult(
      `✅ Poster frame of app preview ${args.preview_id} set to ${args.frame_time_code}.`,
      compact({ id: row.id ?? args.preview_id, fileName: row.fileName, previewFrameTimeCode: row.previewFrameTimeCode ?? args.frame_time_code, processing: stateText(row, PREVIEW_STATE_KEYS) }),
    );
  },
});

export const deletePreview = defineTool({
  name: 'asc_delete_preview',
  title: 'Delete an app preview',
  group: 'media',
  description:
    'Delete one app preview (video) from its set, e.g. one Apple rejected while processing, or to make room (a set ' +
    'holds at most 3). Only while the version is editable. Can\'t be undone: the video has to be uploaded again in ' +
    'App Store Connect. Previews unless confirm is true.',
  inputSchema: {
    preview_id: previewIdSchema(),
    ...confirmShape('delete the app preview'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const path = `/v1/appPreviews/${seg(args.preview_id)}`;
    if (!args.confirm) {
      const row = withoutUploadOperations(flatten(resourceOf(await client.get(path))));
      return previewResult(`Delete app preview ${args.preview_id}`, [
        bullets([
          ['File', row.fileName],
          ['Processing', stateText(row, PREVIEW_STATE_KEYS)],
        ]),
        '',
        'It would be removed from its set. This can\'t be undone: the video would have to be uploaded again.',
      ]);
    }
    await client.request('DELETE', path);
    return writeResult(`✅ Deleted app preview ${args.preview_id}.`);
  },
});

export const deletePreviewSet = defineTool({
  name: 'asc_delete_preview_set',
  title: 'Delete a whole app preview set',
  group: 'media',
  description:
    'Delete a whole app preview set, and with it EVERY video for that device size in that language: the way to ' +
    'replace a device size\'s previews wholesale. Only while the version is editable. Can\'t be undone. Previews ' +
    '(with the videos that would go) unless confirm is true.',
  inputSchema: {
    preview_set_id: previewSetIdSchema(),
    ...confirmShape('delete the set and all its videos'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const path = `/v1/appPreviewSets/${seg(args.preview_set_id)}`;
    if (!args.confirm) {
      const set = flatten(resourceOf(await client.get(path)));
      const videos = await client.page(`${path}/appPreviews`, {}, { limit: 50 });
      return previewResult(`Delete app preview set ${args.preview_set_id}`, [
        bullets([
          ['Device size', set.previewType],
          ['Videos that would be deleted', String(videos.total ?? videos.items.length)],
          ['Files', videos.items.map(item => String(attributesOf(item).fileName ?? item.id))],
        ]),
        '',
        'The set and every video in it would be deleted. This can\'t be undone.',
      ]);
    }
    await client.request('DELETE', path);
    return writeResult(`✅ Deleted app preview set ${args.preview_set_id} and its videos.`);
  },
});

export const reorderPreviews = defineTool({
  name: 'asc_reorder_previews',
  title: 'Reorder the app previews in a set',
  group: 'media',
  description:
    'Set the order of the app previews (videos) in one set; the first one plays automatically on the App Store. Pass ' +
    'every preview ID of the set, in the new order (asc_list_previews lists them). Apple\'s reorder replaces the set\'s ' +
    'contents, so a list that leaves one out, names one from elsewhere or repeats one is refused here rather than ' +
    'removing anything. Only while the version is editable.',
  inputSchema: {
    preview_set_id: previewSetIdSchema(),
    preview_ids: z
      .array(idSchema('An app preview ID'))
      .min(1)
      .max(3)
      .describe('Every app preview ID of the set, in the new display order (a set holds at most 3)'),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const setPath = `/v1/appPreviewSets/${seg(args.preview_set_id)}`;
    const current = await client.all(`${setPath}/appPreviews`);
    const currentIds = current.items.map(item => item.id);
    checkSameItems(currentIds, args.preview_ids, 'preview');
    const names = new Map(current.items.map(item => [item.id, String(attributesOf(item).fileName ?? item.id)]));
    const order = args.preview_ids.map((id, i) => `${i + 1}. ${names.get(id)} (${id})`);
    if (currentIds.every((id, i) => id === args.preview_ids[i])) {
      return writeResult(['✅ The previews are already in this order; nothing was changed.', '', ...order].join('\n'));
    }
    await client.request('PATCH', `${setPath}/relationships/appPreviews`, {
      body: { data: args.preview_ids.map(id => rel('appPreviews', id)) },
    });
    return writeResult(['✅ New order of the app previews (the first one plays automatically):', '', ...order].join('\n'));
  },
});

// =============================================================================
// App Asset Library (API 4.5.1)
// =============================================================================

const PLACEMENT_TYPES = [
  'APP_SCREENSHOT',
  'IMESSAGE_APP_SCREENSHOT',
  'APP_PREVIEW',
  'PRODUCT_PAGE_HEADER_ASSET',
  'APP_STORE_SEARCH_RESULTS_ASSET',
  'SEARCH_RESULTS_ADS_ASSET',
  'TODAY_TAB_ADS_ASSET',
  'EVENT_CARD_ASSET',
  'EVENT_DETAILS_PAGE_ASSET',
  'RETENTION_MESSAGE_ASSET',
] as const;

const ASSET_CATEGORIES = ['CREATIVE_ASSETS', 'APP_SCREENSHOTS_AND_PREVIEWS'] as const;

const ASSET_STATES = [
  'AWAITING_UPLOAD',
  'UPLOAD_COMPLETE',
  'FAILED',
  'COMPLETE',
  'PREPARE_FOR_SUBMISSION',
  'READY_FOR_REVIEW',
  'WAITING_FOR_REVIEW',
  'IN_REVIEW',
  'ACCEPTED',
  'APPROVED',
  'REJECTED',
  'ARCHIVED',
] as const;

const REF_DATA_SECTIONS = ['features', 'placementProfileGroups', 'imageSpecs', 'videoSpecs', 'placementTypes', 'displayClasses'] as const;

/** The pages ("surfaces") a placement can sit on, and Apple's resource type for each. */
const SURFACES = {
  appStoreVersionLocalization: 'appStoreVersionLocalizations',
  appCustomProductPageLocalization: 'appCustomProductPageLocalizations',
  appEventLocalization: 'appEventLocalizations',
  appStoreVersionExperimentTreatmentLocalization: 'appStoreVersionExperimentTreatmentLocalizations',
} as const;
type Surface = keyof typeof SURFACES;
const SURFACE_NAMES = Object.keys(SURFACES) as [Surface, ...Surface[]];

/** Apple's ordering requests take no in-app event localization. */
const ORDERABLE_SURFACES = ['appStoreVersionLocalization', 'appCustomProductPageLocalization', 'appStoreVersionExperimentTreatmentLocalization'] as const;

export type MediaKind = 'image' | 'video';
/** Library images and videos live in two collections. */
export const LIBRARY_RESOURCE: Record<MediaKind, string> = { image: 'appAssetLibraryImages', video: 'appAssetLibraryVideos' };

/** States an asset passes through before Apple has processed it. */
const PROCESSING_STATES = new Set(['AWAITING_UPLOAD', 'UPLOAD_COMPLETE']);

/**
 * Whether Apple has finished with an asset library file. The state alone is not
 * enough (mgcrea saw assets read COMPLETE with no file and no matched spec yet),
 * so a processed asset must also have its file (imageAsset / videoAsset) and the
 * specification Apple matched (specId).
 */
export function isProcessed(kind: MediaKind, attrs: Rec): boolean {
  const state = optString(attrs.state);
  if (state === undefined || state === 'FAILED' || PROCESSING_STATES.has(state)) return false;
  return hasFile(kind, attrs) && optString(attrs.specId) !== undefined;
}

/** An image's file is an object (template URL and size); a video's is the stream URL as a string. */
function hasFile(kind: MediaKind, attrs: Rec): boolean {
  return kind === 'image' ? isRecord(attrs.imageAsset) : isRecord(attrs.videoAsset) || optString(attrs.videoAsset) !== undefined;
}

/** The answer Apple gives when an unapproved asset is placed on a page that is already approved (live). */
const APPROVED_PARENT_CODE = 'ENTITY_ERROR.RELATIONSHIP.INVALID';
const APPROVED_PARENT_ROUTE =
  'A page that is already approved (a live version\'s language, a running test\'s treatment) only takes assets that ' +
  'are APPROVED themselves. Send the asset to App Review on its own (asc_submit_items_for_review), wait until ' +
  'asc_get_library_asset shows APPROVED, then place it. Or place it on a version that is still being prepared, where ' +
  'it is reviewed with that version.';

/** The app's asset library ID (one library per app). */
async function libraryIdOf(client: AscClient, appId: string): Promise<string> {
  const id = resourceOf(await client.get(`/v1/apps/${seg(appId)}/assetLibrary`))?.id;
  if (!id) throw new AscError('not_found', `Apple returned no asset library for app ${appId}.`);
  return id;
}

/**
 * Read a library asset by ID without knowing whether it is an image or a video:
 * they live in two collections, and an ID from one is "not found" in the other.
 */
export async function fetchLibraryAsset(client: AscClient, assetId: string): Promise<{ kind: MediaKind; resource: JsonApiResource }> {
  for (const kind of ['image', 'video'] as const) {
    try {
      const resource = resourceOf(await client.get(`/v1/${LIBRARY_RESOURCE[kind]}/${seg(assetId)}`));
      if (resource) return { kind, resource };
    } catch (error) {
      if (!(error instanceof AscError) || error.kind !== 'not_found') throw error;
    }
  }
  throw new InputError(`No asset library image or video has the ID ${assetId}. asc_list_library_assets lists them.`);
}

/** Merge the attributes of every reference-data row (Apple returns the catalogue as a collection). */
function mergeRefData(doc: unknown): Record<string, unknown[]> {
  const merged: Record<string, unknown[]> = {};
  for (const row of resourcesOf(doc)) {
    for (const [key, value] of Object.entries(attributesOf(row))) {
      if (Array.isArray(value)) (merged[key] ??= []).push(...value);
    }
  }
  return merged;
}

interface PlacementTypeRef {
  placementTypeId: string;
  acceptsAssetCategories: string[];
  specMappings: Array<{ placementGroupId: string; specs: string[] }>;
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

/** One placement type's entry in the reference data: the device families (groups) it takes and their specs. */
function toPlacementTypeRef(row: Rec): PlacementTypeRef {
  return {
    placementTypeId: String(row.placementTypeId ?? ''),
    acceptsAssetCategories: strings(row.acceptsAssetCategories),
    specMappings: (Array.isArray(row.specMappings) ? row.specMappings : [])
      .filter(isRecord)
      .map(m => ({ placementGroupId: optString(m.placementGroupId) ?? '', specs: strings(m.specs) }))
      .filter(m => m.placementGroupId !== ''),
  };
}

async function placementTypeRef(client: AscClient, placementType: string): Promise<PlacementTypeRef> {
  const ref = mergeRefData(
    await client.get('/v1/appAssetLibraryRefData', { 'filter[placementTypes]': placementType, 'fields[appAssetLibraryRefData]': 'placementTypes' }),
  );
  const row = (ref.placementTypes ?? []).find(r => isRecord(r) && r.placementTypeId === placementType);
  if (!isRecord(row)) {
    throw new InputError(`Apple's reference data has no placement type ${placementType}. asc_get_asset_specs shows the current catalogue.`);
  }
  return toPlacementTypeRef(row);
}

/**
 * Refuse a placement Apple would refuse, with the valid choices in the message.
 * Apple's own answer to a wrong group is a bare 409, and to a spec the group
 * doesn't take, a placement that sits FAILED until someone notices.
 */
function checkPlacement(ref: PlacementTypeRef, placementGroup: string, asset?: { id: string; specId?: string; category?: string }): void {
  const mapping = ref.specMappings.find(m => m.placementGroupId === placementGroup);
  if (!mapping) {
    const groups = ref.specMappings.map(m => m.placementGroupId).sort();
    throw new InputError(`${placementGroup} is not a placement group (device family) of ${ref.placementTypeId}. Valid groups: ${groups.join(', ') || '(none listed)'}.`);
  }
  if (!asset) return;
  if (asset.category && ref.acceptsAssetCategories.length && !ref.acceptsAssetCategories.includes(asset.category)) {
    throw new InputError(`Asset ${asset.id} is in category ${asset.category}, and ${ref.placementTypeId} only takes ${ref.acceptsAssetCategories.join(' or ')}.`);
  }
  if (asset.specId && mapping.specs.length && !mapping.specs.includes(asset.specId)) {
    throw new InputError(
      `Asset ${asset.id} matched specification ${asset.specId}, which ${placementGroup} doesn't take for ${ref.placementTypeId} ` +
        `(it takes ${mapping.specs.join(', ')}). This is nearly always the wrong pixel size or aspect ratio: check with asc_get_asset_specs.`,
    );
  }
}

/** A library asset as a flat row: no upload URLs, plus still_processing when Apple isn't done with it. */
function libraryAssetRow(kind: MediaKind, resource: JsonApiResource): Rec {
  const attrs = attributesOf(resource);
  return {
    kind,
    ...withoutUploadOperations(flatten(resource)),
    ...(isProcessed(kind, attrs) || attrs.state === 'FAILED' ? {} : { still_processing: true }),
  };
}

/** A placement with the file behind it (from a response that side-loaded image,video). */
function placementRow(placement: JsonApiResource, images: Map<string, JsonApiResource>, videos: Map<string, JsonApiResource>): Rec {
  const imageId = relatedId(placement, 'image');
  const videoId = relatedId(placement, 'video');
  const asset = (imageId ? images.get(imageId) : undefined) ?? (videoId ? videos.get(videoId) : undefined);
  const a = attributesOf(asset);
  return {
    ...flatten(placement),
    asset: compact({
      id: asset?.id ?? imageId ?? videoId,
      kind: imageId ? 'image' : videoId ? 'video' : undefined,
      fileName: optString(a.fileName),
      referenceName: optString(a.referenceName),
      specId: optString(a.specId),
      state: optString(a.state),
      pixels: pixelSize(a.imageAsset) || undefined,
    }),
  };
}

const placementsPath = (surface: Surface, localizationId: string) => `/v1/${SURFACES[surface]}/${seg(localizationId)}/placements`;

const surfaceSchema = () =>
  z
    .enum(SURFACE_NAMES)
    .default('appStoreVersionLocalization')
    .describe(
      'What localization_id is: "appStoreVersionLocalization" (a version\'s language, the default), ' +
        '"appCustomProductPageLocalization", "appEventLocalization" (an in-app event) or ' +
        '"appStoreVersionExperimentTreatmentLocalization" (a product page test treatment, from asc_get_experiment)',
    );

const placementLocalizationIdSchema = () =>
  idSchema('ID of the localization the asset sits on: by default a version language from asc_list_version_localizations (see surface)');

const placementTypeSchema = () =>
  z
    .enum(PLACEMENT_TYPES)
    .describe(
      'Where the asset appears: APP_SCREENSHOT and APP_PREVIEW on the product page, PRODUCT_PAGE_HEADER_ASSET and ' +
        'APP_STORE_SEARCH_RESULTS_ASSET for the newer creative assets, EVENT_CARD_ASSET and EVENT_DETAILS_PAGE_ASSET for in-app events',
    );

const placementGroupSchema = () =>
  z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9_]+$/, 'Placement groups are names such as IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE')
    .describe(
      'The placement group (device family), e.g. IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE. asc_get_asset_specs lists the valid groups of each placement type.',
    );

export const getAssetSpecs = defineTool({
  name: 'asc_get_asset_specs',
  title: 'Get asset library specifications',
  group: 'media',
  description:
    'Read Apple\'s reference data for the App Asset Library: which placement groups (device families such as ' +
    'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE) each placement type takes, which specifications each group accepts, and each ' +
    'image and video spec (pixel sizes, aspect ratio, formats, alpha, size limit, length). Apple adds device families ' +
    'here without an API change, so check it rather than assuming. The full catalogue is large: filter by placement ' +
    'type or section.',
  inputSchema: {
    placement_type: z.enum(PLACEMENT_TYPES).optional().describe('Only this placement type, e.g. APP_SCREENSHOT'),
    sections: z
      .array(z.enum(REF_DATA_SECTIONS))
      .min(1)
      .max(6)
      .optional()
      .describe('Only these parts of the catalogue: features, placementProfileGroups, imageSpecs, videoSpecs, placementTypes, displayClasses'),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const ref = mergeRefData(
      await ctx.getClient().get('/v1/appAssetLibraryRefData', compact({ 'filter[placementTypes]': args.placement_type, 'fields[appAssetLibraryRefData]': args.sections })),
    );
    return formatResult(
      args.response_format,
      () => {
        const lines = [`### Asset library specifications${args.placement_type ? ` for ${args.placement_type}` : ''}`];
        const types = (ref.placementTypes ?? []).filter(isRecord).map(toPlacementTypeRef);
        if (types.length) {
          lines.push(
            '',
            '#### Placement types',
            '',
            table(
              ['Placement type', 'Takes assets of category', 'Device families (placement group: specs)'],
              types.map(t => [t.placementTypeId, t.acceptsAssetCategories.join(', '), t.specMappings.map(m => `${m.placementGroupId}: ${m.specs.join(', ')}`).join('; ')]),
            ),
          );
        }
        for (const [section, value] of Object.entries(ref)) {
          if (section === 'placementTypes') continue;
          lines.push('', `#### ${section}`, '', resourceBlock(value));
        }
        if (lines.length === 1) lines.push('', 'Apple returned no reference data for this filter.');
        return lines.join('\n');
      },
      () => ref,
    );
  },
});

export const listLibraryAssets = defineTool({
  name: 'asc_list_library_assets',
  title: 'List asset library images or videos',
  group: 'media',
  description:
    'List the images or the videos in an app\'s App Asset Library (newest first), each with its category, state ' +
    '(processing or review), the specification Apple matched (specId), pixel size, reference name and how many ' +
    'placements use it. still_processing means Apple hasn\'t produced the file or matched a spec yet. New files are ' +
    'uploaded in App Store Connect or CI, not through this server.',
  inputSchema: {
    app_id: appIdSchema(),
    media_type: z.enum(['image', 'video']).default('image').describe('"image" (default) or "video"'),
    category: z.enum(ASSET_CATEGORIES).optional().describe('Only this category: CREATIVE_ASSETS or APP_SCREENSHOTS_AND_PREVIEWS'),
    state: z.enum(ASSET_STATES).optional().describe('Only assets in this state, e.g. FAILED or APPROVED'),
    reference_name: z.string().trim().min(1).max(200).optional().describe('Only assets with this exact reference name'),
    limit: limitSchema(50, 200, 'assets'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const appId = await resolveApp(ctx, args.app_id);
    const libraryId = await libraryIdOf(client, appId);
    const kind: MediaKind = args.media_type === 'video' ? 'video' : 'image';
    const page = await client.page(
      `/v1/appAssetLibraries/${seg(libraryId)}/${kind === 'video' ? 'videos' : 'images'}`,
      compact({
        'filter[category]': args.category,
        'filter[state]': args.state,
        'filter[referenceName]': args.reference_name,
        include: 'placements',
        'limit[placements]': 50,
        sort: '-createdDate',
      }),
      { limit: args.limit, cursor: args.page_token },
    );
    const rows = page.items.map(item => {
      const linked = item.relationships?.placements?.data;
      return { ...libraryAssetRow(kind, item), ...(Array.isArray(linked) ? { placements: linked.length } : {}) };
    });
    return listResult(args.response_format, {
      title: `Asset library ${kind}s of app ${appId}`,
      page,
      what: `${kind}s`,
      key: 'assets',
      rows,
      columns: [
        ['File', row => row.fileName],
        ['Reference name', row => row.referenceName],
        ['Category', row => row.category],
        ['State', row => (row.still_processing ? `${String(row.state ?? '')} (still processing)` : row.state)],
        ['Spec', row => row.specId],
        ['Pixels', row => pixelSize(row.imageAsset)],
        ['Placements', row => row.placements],
        ['Asset ID', row => row.id],
      ],
      empty: `No ${kind}s in this app's asset library${args.category || args.state || args.reference_name ? ' match the filters' : ''}.`,
      extraJson: { library_id: libraryId },
    });
  },
});

export const getLibraryAsset = defineTool({
  name: 'asc_get_library_asset',
  title: 'Get an asset library image or video',
  group: 'media',
  description:
    'Get one asset library image or video by ID: its state (to follow an upload that was still processing), the reason ' +
    'if it FAILED, the specification Apple matched, and every placement that uses it. still_processing means Apple ' +
    'hasn\'t produced the file or matched a spec yet, whatever the state says: wait, and don\'t place it yet. APPROVED ' +
    'is what a live page needs before the asset can be placed on it.',
  inputSchema: {
    asset_id: assetIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const { kind, resource } = await fetchLibraryAsset(client, args.asset_id);
    const row = libraryAssetRow(kind, resource);
    const placements = await client.page(`/v1/${LIBRARY_RESOURCE[kind]}/${seg(args.asset_id)}/placements`, {}, { limit: 200 });
    const placementRows = placements.items.map(flatten);
    return formatResult(
      args.response_format,
      () => {
        const lines = [
          `### Asset library ${kind} ${String(row.fileName ?? args.asset_id)}`,
          '',
          bullets([
            ['ID', row.id],
            ['Reference name', row.referenceName],
            ['Category', row.category],
            ['State', row.state],
            ['Why it failed', problemsText(row.stateDetails)],
            ['Matched specification', row.specId],
            ['Pixels', pixelSize(row.imageAsset)],
            ['File size', formatBytes(row.fileSize)],
            ['Created', fmtDate(row.createdDate)],
          ]),
        ];
        if (row.still_processing) lines.push('', '⏳ Still processing: Apple hasn\'t produced the file or matched a specification yet. Wait, and don\'t place it yet.');
        lines.push('', `#### Placements (${placementRows.length})`, '');
        if (!placementRows.length) lines.push('Not placed anywhere yet. asc_create_placement puts it on a page.');
        else lines.push(table(['Placement type', 'Device family', 'State', 'Placement ID'], placementRows.map(p => [p.placementType, p.placementGroup, p.state, p.id])));
        return lines.join('\n');
      },
      () => ({ ...row, placements: placementRows }),
    );
  },
});

export const listPlacements = defineTool({
  name: 'asc_list_placements',
  title: 'List asset library placements on a page',
  group: 'media',
  description:
    'List the asset library placements on one localization: what appears where, in display order, with the file ' +
    'behind each one. This is the asset library\'s view of a product page\'s screenshots, videos and creative assets. ' +
    'Filter by placement type or device family (placement group).',
  inputSchema: {
    localization_id: placementLocalizationIdSchema(),
    surface: surfaceSchema(),
    placement_type: z.enum(PLACEMENT_TYPES).optional().describe('Only this placement type, e.g. APP_SCREENSHOT'),
    placement_group: z.string().trim().min(1).max(200).optional().describe('Only this placement group (device family)'),
    limit: limitSchema(50, 200, 'placements'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx.getClient().page(
      placementsPath(args.surface, args.localization_id),
      compact({
        'filter[placementType]': args.placement_type,
        'filter[placementGroup]': args.placement_group,
        sort: 'placementGroupPosition',
        include: 'image,video',
      }),
      { limit: args.limit, cursor: args.page_token },
    );
    const images = includedIndex(page.doc, 'appAssetLibraryImages');
    const videos = includedIndex(page.doc, 'appAssetLibraryVideos');
    const rows = page.items.map(item => placementRow(item, images, videos));
    const asset = (row: Rec) => (isRecord(row.asset) ? row.asset : {});
    return listResult(args.response_format, {
      title: `Placements on ${args.surface} ${args.localization_id}`,
      page,
      what: 'placements',
      rows,
      columns: [
        ['Placement type', row => row.placementType],
        ['Device family', row => row.placementGroup],
        ['File', row => asset(row).fileName ?? asset(row).referenceName],
        ['Asset state', row => asset(row).state],
        ['Placement ID', row => row.id],
        ['Asset ID', row => asset(row).id],
      ],
      empty: 'Nothing is placed on this localization (for the filters given).',
    });
  },
});

export const createPlacement = defineTool({
  name: 'asc_create_placement',
  title: 'Place an asset library file on a page',
  group: 'media',
  description:
    'Place an asset already in the library on a localization, under a placement type and device family (group). One ' +
    'asset can be placed on many pages. Checked first: the asset is processed, the group exists for the type, and the ' +
    'asset\'s matched spec fits the group. A page being prepared takes any processed asset (reviewed with it). A page ' +
    'already approved (a live version\'s language) only takes an APPROVED asset, and it then shows to customers.',
  inputSchema: {
    asset_id: assetIdSchema(),
    localization_id: placementLocalizationIdSchema(),
    surface: surfaceSchema(),
    placement_type: placementTypeSchema(),
    placement_group: placementGroupSchema(),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const { kind, resource } = await fetchLibraryAsset(client, args.asset_id);
    const attrs = attributesOf(resource);
    const state = optString(attrs.state);
    if (state === 'FAILED') {
      throw new InputError(`Asset ${args.asset_id} is FAILED, so it can't be placed: ${problemsText(attrs.stateDetails) || 'Apple gave no reason'}.`);
    }
    if (!isProcessed(kind, attrs)) {
      const missing = [optString(attrs.specId) ? '' : 'no matched spec yet', hasFile(kind, attrs) ? '' : 'no file yet'].filter(Boolean).join(', ');
      throw new InputError(
        `Asset ${args.asset_id} is still processing (state ${state ?? 'unknown'}${missing ? `, ${missing}` : ''}), so it can't be placed yet. ` +
          'Check again with asc_get_library_asset in a little while.',
      );
    }
    checkPlacement(await placementTypeRef(client, args.placement_type), args.placement_group, {
      id: args.asset_id,
      specId: optString(attrs.specId),
      category: optString(attrs.category),
    });

    let doc: unknown;
    try {
      doc = await client.request('POST', '/v1/appAssetLibraryPlacements', {
        body: jsonApiBody('appAssetLibraryPlacements', {
          attributes: { placementType: args.placement_type, placementGroup: args.placement_group },
          relationships: {
            [kind]: rel(LIBRARY_RESOURCE[kind], args.asset_id),
            [args.surface]: rel(SURFACES[args.surface], args.localization_id),
          },
        }),
      });
    } catch (error) {
      if (hasAppleError(error, APPROVED_PARENT_CODE, /APPROVED/)) {
        throw new AscError('conflict', `Apple refused to place asset ${args.asset_id}: the page is already approved and the asset is not. ${APPROVED_PARENT_ROUTE}`, 409);
      }
      throw error;
    }
    const placement = flatten(resourceOf(doc));
    return writeResult(`✅ Placed ${kind} ${args.asset_id} as ${args.placement_type} (${args.placement_group}) on ${args.surface} ${args.localization_id}.`, placement);
  },
});

export const reorderPlacements = defineTool({
  name: 'asc_reorder_placements',
  title: 'Reorder asset library placements',
  group: 'media',
  description:
    'Set the display order of one placement type in one device family on one localization (the order customers see). ' +
    'A device family can hold several types (screenshots and a video) and Apple orders each type separately, so pass ' +
    'EVERY placement of that one type in the group, in the new order. The group is read first, and a list that leaves ' +
    'one out, mixes types, repeats one or names one from elsewhere is refused.',
  inputSchema: {
    localization_id: placementLocalizationIdSchema(),
    surface: z
      .enum(ORDERABLE_SURFACES)
      .default('appStoreVersionLocalization')
      .describe('What localization_id is (in-app event localizations can\'t be reordered): appStoreVersionLocalization (default), appCustomProductPageLocalization or appStoreVersionExperimentTreatmentLocalization'),
    placement_group: placementGroupSchema(),
    placement_type: z.enum(PLACEMENT_TYPES).optional().describe('The placement type being ordered, e.g. APP_SCREENSHOT. Defaults to the type of the placements passed.'),
    placement_ids: z.array(idSchema('A placement ID')).min(1).max(50).describe('Every placement of that type in the group, in the new display order'),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const group = await client.all(placementsPath(args.surface, args.localization_id), { 'filter[placementGroup]': args.placement_group, sort: 'placementGroupPosition' });
    const rows = group.items.map(item => ({ id: item.id, placementType: optString(attributesOf(item).placementType) }));
    const describeGroup = () => {
      const byType = new Map<string, string[]>();
      for (const row of rows) byType.set(row.placementType ?? 'unknown type', [...(byType.get(row.placementType ?? 'unknown type') ?? []), row.id]);
      return [...byType].map(([type, ids]) => `${type}: ${ids.join(', ')}`).join('; ') || '(nothing)';
    };
    const typeOf = new Map(rows.map(row => [row.id, row.placementType]));
    const passedTypes = [...new Set(args.placement_ids.map(id => typeOf.get(id)).filter((t): t is string => t !== undefined))];
    if (passedTypes.length > 1) {
      throw new InputError(`The list mixes placement types (${passedTypes.join(', ')}), and Apple orders each type on its own: order one type per call. The group holds, in order: ${describeGroup()}.`);
    }
    const type = args.placement_type ?? passedTypes[0];
    // Rows without a type stay in the check, so a list is never checked against less than it should be.
    const current = rows.filter(row => type === undefined || row.placementType === undefined || row.placementType === type).map(row => row.id);
    const missing = current.filter(id => !args.placement_ids.includes(id));
    const foreign = args.placement_ids.filter(id => !current.includes(id));
    const repeated = [...new Set(args.placement_ids.filter((id, i) => args.placement_ids.indexOf(id) !== i))];
    if (missing.length || foreign.length || repeated.length) {
      const scope = type === undefined ? args.placement_group : `${type} in ${args.placement_group}`;
      throw new InputError(
        [
          `The list must hold each placement of ${scope} exactly once.`,
          missing.length ? `Missing: ${missing.join(', ')}.` : '',
          foreign.length ? `Not ${scope}: ${foreign.join(', ')}.` : '',
          repeated.length ? `Listed twice: ${repeated.join(', ')}.` : '',
          `The group holds, in order: ${describeGroup()}.`,
        ]
          .filter(Boolean)
          .join(' '),
      );
    }
    await client.request('POST', '/v1/appAssetLibraryPlacementOrderingRequests', {
      body: jsonApiBody('appAssetLibraryPlacementOrderingRequests', {
        attributes: { placementGroup: args.placement_group },
        relationships: {
          orderedPlacements: args.placement_ids.map(id => rel('appAssetLibraryPlacements', id)),
          [args.surface]: rel(SURFACES[args.surface], args.localization_id),
        },
      }),
    });
    return writeResult(
      [`✅ New order of ${type ?? 'the placements'} in ${args.placement_group}:`, '', ...args.placement_ids.map((id, i) => `${i + 1}. ${id}`)].join('\n'),
    );
  },
});

export const deletePlacement = defineTool({
  name: 'asc_delete_placement',
  title: 'Remove an asset library placement',
  group: 'media',
  description:
    'Remove one placement: the asset stops appearing on that page and stays in the library for other placements. ' +
    'The page must be editable (a version being prepared, or a draft test treatment). Previews unless confirm is ' +
    'true; placing it again needs asc_create_placement.',
  inputSchema: {
    placement_id: placementIdSchema(),
    ...confirmShape('remove the placement'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    if (!args.confirm) {
      return previewResult(`Remove placement ${args.placement_id}`, [
        'The asset would stop appearing on that page. The file itself stays in the asset library and can be placed again with asc_create_placement.',
      ]);
    }
    await ctx.getClient().request('DELETE', `/v1/appAssetLibraryPlacements/${seg(args.placement_id)}`);
    return writeResult(`✅ Removed placement ${args.placement_id}. The asset is still in the library.`);
  },
});

export const deleteLibraryAsset = defineTool({
  name: 'asc_delete_library_asset',
  title: 'Delete an asset library image or video',
  group: 'media',
  description:
    'Delete an image or video from the app\'s asset library. Nothing cascades: an asset that still has placements ' +
    'can\'t be deleted, so remove them first with asc_delete_placement (asc_get_library_asset lists them). Can\'t be ' +
    'undone: the file would have to be uploaded again. Previews (with its placements) unless confirm is true.',
  inputSchema: {
    asset_id: assetIdSchema(),
    ...confirmShape('delete the asset from the library'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const { kind, resource } = await fetchLibraryAsset(client, args.asset_id);
    const path = `/v1/${LIBRARY_RESOURCE[kind]}/${seg(args.asset_id)}`;
    const placementIds = async () => (await client.page(`${path}/placements`, {}, { limit: 200 })).items.map(p => p.id);

    if (!args.confirm) {
      const placed = await placementIds();
      const attrs = attributesOf(resource);
      return previewResult(`Delete asset library ${kind} ${args.asset_id}`, [
        bullets([
          ['File', attrs.fileName],
          ['Reference name', attrs.referenceName],
          ['State', attrs.state],
          ['Placements', placed.length ? placed.join(', ') : 'none'],
        ]),
        '',
        placed.length
          ? `⚠️ It is still placed ${plural(placed.length, 'time')}: Apple will refuse the delete until those placements are removed (asc_delete_placement).`
          : 'It would be deleted from the library. This can\'t be undone.',
      ]);
    }

    try {
      await client.request('DELETE', path);
    } catch (error) {
      if (hasAppleError(error, 'STATE_ERROR.ASSET_HAS_PLACEMENTS')) {
        const placed = await placementIds();
        throw new AscError(
          'conflict',
          `Asset ${args.asset_id} still has ${plural(placed.length, 'placement')}${placed.length ? `: ${placed.join(', ')}` : ''}. Remove them with asc_delete_placement first, then delete the asset. Nothing was deleted.`,
          409,
        );
      }
      throw error;
    }
    return writeResult(`✅ Deleted asset library ${kind} ${args.asset_id}.`);
  },
});

export const mediaTools = [
  listScreenshotSets,
  listScreenshots,
  getScreenshot,
  reorderScreenshots,
  deleteScreenshot,
  deleteScreenshotSet,
  listPreviewSets,
  listPreviews,
  getPreview,
  setPreviewPosterFrame,
  reorderPreviews,
  deletePreview,
  deletePreviewSet,
  getAssetSpecs,
  listLibraryAssets,
  getLibraryAsset,
  listPlacements,
  createPlacement,
  reorderPlacements,
  deletePlacement,
  deleteLibraryAsset,
];
