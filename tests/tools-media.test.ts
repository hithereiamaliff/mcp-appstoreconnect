/**
 * Media tool tests: screenshot and preview sets (read, reorder, poster frame,
 * delete) and the App Asset Library (specs, assets, placements), against a fake
 * App Store Connect. No upload tools exist: the server never reads local files.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_TOOLS } from '../src/index.js';
import { APP_ID, appleError, connect, empty, fakeApple, json, resource, type Responder } from './helpers.js';

const IMAGE_FILE = { templateUrl: 'https://is1-ssl.mzstatic.com/image/thumb/x/{w}x{h}bb.{f}', width: 1290, height: 2796 };

const set67 = resource('appScreenshotSets', 'set-67', { screenshotDisplayType: 'APP_IPHONE_67' });
const setIpad = resource('appScreenshotSets', 'set-ipad', { screenshotDisplayType: 'APP_IPAD_PRO_3GEN_129' });
const shot = (id: string, fileName: string, state = 'COMPLETE') =>
  resource('appScreenshots', id, {
    fileName,
    fileSize: 1048576,
    imageAsset: IMAGE_FILE,
    assetDeliveryState: { state, errors: [], warnings: [] },
    // Spent pre-signed upload URLs: must never reach the model.
    uploadOperations: [{ method: 'PUT', url: 'https://upload.example/part-1' }],
  });

function screenshotRoutes(): Record<string, Responder> {
  return {
    'GET /v1/appStoreVersionLocalizations/loc-1/appScreenshotSets': () => json({ data: [set67, setIpad], meta: { paging: { total: 2, limit: 50 } } }),
    'GET /v1/appScreenshotSets/set-67': () => json({ data: set67 }),
    'GET /v1/appScreenshotSets/set-67/appScreenshots': () =>
      json({ data: [shot('shot-1', '01-home.png'), shot('shot-2', '02-search.png')], meta: { paging: { total: 2, limit: 50 } } }),
    'GET /v1/appScreenshots/shot-1': () => json({ data: shot('shot-1', '01-home.png') }),
    'DELETE /v1/appScreenshots/shot-1': () => empty(),
    'DELETE /v1/appScreenshotSets/set-67': () => empty(),
    'PATCH /v1/appScreenshotSets/set-67/relationships/appScreenshots': () => empty(),
  };
}

// =============================================================================
// Catalogue
// =============================================================================

test('the media and experiments groups have no upload tools, and the right annotations', () => {
  const media = ALL_TOOLS.filter(t => t.group === 'media');
  assert.equal(media.length, 21);
  assert.ok(media.every(t => !/upload/.test(t.name)), 'uploads read local files, so there are none');
  const destructive = (group: string) =>
    ALL_TOOLS.filter(t => t.group === group && t.annotations.destructiveHint && !t.annotations.idempotentHint).map(t => t.name).sort();
  assert.deepEqual(destructive('media'), [
    'asc_delete_library_asset',
    'asc_delete_placement',
    'asc_delete_preview',
    'asc_delete_preview_set',
    'asc_delete_screenshot',
    'asc_delete_screenshot_set',
  ]);
  assert.deepEqual(destructive('experiments'), ['asc_apply_treatment', 'asc_delete_experiment', 'asc_update_experiment']);
  for (const name of ['asc_reorder_screenshots', 'asc_reorder_previews', 'asc_reorder_placements', 'asc_set_preview_poster_frame']) {
    const tool = ALL_TOOLS.find(t => t.name === name)!;
    assert.equal(tool.annotations.idempotentHint, true, `${name} is a repeatable update`);
    assert.ok(!('confirm' in tool.inputSchema), `${name} needs no confirm`);
  }
});

// =============================================================================
// Screenshots
// =============================================================================

test('screenshot sets and screenshots are listed in display order, without the spent upload URLs', async () => {
  const apple = fakeApple(screenshotRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });

  const sets = await call('asc_list_screenshot_sets', { localization_id: 'loc-1' });
  assert.equal(sets.isError, false, sets.text);
  assert.match(sets.text, /\| APP_IPHONE_67 \| set-67 \|/);
  assert.match(sets.text, /\| APP_IPAD_PRO_3GEN_129 \| set-ipad \|/);
  const setsJson = await call('asc_list_screenshot_sets', { localization_id: 'loc-1', response_format: 'json' });
  assert.equal(setsJson.json.total, 2);
  assert.deepEqual(setsJson.json.screenshot_sets[0], { id: 'set-67', screenshotDisplayType: 'APP_IPHONE_67' });

  const shots = await call('asc_list_screenshots', { screenshot_set_id: 'set-67' });
  assert.match(shots.text, /\| 1 \| 01-home\.png \| 1290×2796 \| COMPLETE \| 1\.0 MB \| shot-1 \|/);
  assert.match(shots.text, /\| 2 \| 02-search\.png \|/);
  assert.ok(!shots.text.includes('upload.example'));
  const js = await call('asc_list_screenshots', { screenshot_set_id: 'set-67', response_format: 'json' });
  assert.equal(js.json.screenshots[0].uploadOperations, undefined, 'upload URLs are dropped');
  assert.equal(js.json.screenshots[1].position, 2);
  assert.equal(js.json.screenshots[0].imageAsset.templateUrl, IMAGE_FILE.templateUrl, 'image URLs are shown as data');
  assert.equal(apple.apiCalls().at(-1)!.query.get('limit'), '50');
  assert.ok(apple.requests.every(r => r.host === 'api.appstoreconnect.apple.com'), 'image URLs are never fetched');

  // IDs are encoded as one path segment.
  await call('asc_list_screenshots', { screenshot_set_id: 'set/../users' });
  assert.match(apple.apiCalls().at(-1)!.rawPath, /^\/v1\/appScreenshotSets\/set%2F\.\.%2Fusers\/appScreenshots$/);
  await close();
});

test('a screenshot Apple rejected explains why and what to do', async () => {
  const apple = fakeApple({
    'GET /v1/appScreenshots/shot-bad': () =>
      json({
        data: resource('appScreenshots', 'shot-bad', {
          fileName: 'bad.png',
          assetDeliveryState: { state: 'FAILED', errors: [{ code: 'IMAGE_INCORRECT_DIMENSIONS', description: 'The dimensions of one or more screenshots are wrong.' }] },
          uploadOperations: [{ url: 'https://upload.example/x' }],
        }),
      }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const res = await call('asc_get_screenshot', { screenshot_id: 'shot-bad' });
  assert.match(res.text, /Processing:\*\* FAILED/);
  assert.match(res.text, /IMAGE_INCORRECT_DIMENSIONS: The dimensions of one or more screenshots are wrong/);
  assert.match(res.text, /Delete it and upload a corrected file/);
  const js = await call('asc_get_screenshot', { screenshot_id: 'shot-bad', response_format: 'json' });
  assert.equal(js.json.assetDeliveryState.state, 'FAILED');
  assert.equal(js.json.uploadOperations, undefined);
  await close();
});

test('deleting a screenshot or a whole set previews first and only deletes with confirm', async () => {
  const apple = fakeApple(screenshotRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });

  const preview = await call('asc_delete_screenshot', { screenshot_id: 'shot-1' });
  assert.match(preview.text, /Preview only: nothing changed/);
  assert.match(preview.text, /01-home\.png/);
  assert.equal(apple.writes().length, 0);
  const done = await call('asc_delete_screenshot', { screenshot_id: 'shot-1', confirm: true });
  assert.match(done.text, /Deleted screenshot shot-1/);
  assert.equal(apple.calls('DELETE', /^\/v1\/appScreenshots\/shot-1$/).length, 1);

  const setPreview = await call('asc_delete_screenshot_set', { screenshot_set_id: 'set-67' });
  assert.match(setPreview.text, /Device size:\*\* APP_IPHONE_67/);
  assert.match(setPreview.text, /Screenshots that would be deleted:\*\* 2/);
  assert.match(setPreview.text, /01-home\.png, 02-search\.png/);
  assert.equal(apple.calls('DELETE', /appScreenshotSets/).length, 0);
  await call('asc_delete_screenshot_set', { screenshot_set_id: 'set-67', confirm: true });
  assert.equal(apple.calls('DELETE', /^\/v1\/appScreenshotSets\/set-67$/).length, 1);
  await close();
});

test('reordering screenshots must name every screenshot of the set exactly once', async () => {
  const apple = fakeApple(screenshotRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });

  const missing = await call('asc_reorder_screenshots', { screenshot_set_id: 'set-67', screenshot_ids: ['shot-2'] });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Missing: shot-1 \(leaving one out would remove it/);
  const foreign = await call('asc_reorder_screenshots', { screenshot_set_id: 'set-67', screenshot_ids: ['shot-1', 'shot-2', 'shot-9'] });
  assert.match(foreign.text, /Not in this set: shot-9/);
  const twice = await call('asc_reorder_screenshots', { screenshot_set_id: 'set-67', screenshot_ids: ['shot-1', 'shot-1', 'shot-2'] });
  assert.match(twice.text, /Listed twice: shot-1/);
  assert.equal(apple.writes().length, 0, 'nothing is sent for a bad list');

  const same = await call('asc_reorder_screenshots', { screenshot_set_id: 'set-67', screenshot_ids: ['shot-1', 'shot-2'] });
  assert.match(same.text, /already in this order; nothing was changed/);
  assert.equal(apple.writes().length, 0);

  const done = await call('asc_reorder_screenshots', { screenshot_set_id: 'set-67', screenshot_ids: ['shot-2', 'shot-1'] });
  assert.equal(done.isError, false, done.text);
  assert.match(done.text, /1\. 02-search\.png \(shot-2\)\n2\. 01-home\.png \(shot-1\)/);
  const patch = apple.calls('PATCH', /relationships\/appScreenshots$/);
  assert.equal(patch.length, 1);
  assert.deepEqual(patch[0].json, { data: [{ type: 'appScreenshots', id: 'shot-2' }, { type: 'appScreenshots', id: 'shot-1' }] });
  await close();
});

// =============================================================================
// App previews
// =============================================================================

const video = (id: string, fileName: string, videoState = 'COMPLETE') =>
  resource('appPreviews', id, {
    fileName,
    fileSize: 52428800,
    mimeType: 'video/quicktime',
    previewFrameTimeCode: '00:00:05:00',
    assetDeliveryState: { state: 'COMPLETE' },
    videoDeliveryState: { state: videoState },
    videoUrl: 'https://apptrailers.itunes.apple.com/x.m3u8',
    previewImage: { templateUrl: 'https://is1-ssl.mzstatic.com/p/{w}x{h}.{f}', width: 886, height: 1920 },
  });

function previewRoutes(): Record<string, Responder> {
  return {
    'GET /v1/appStoreVersionLocalizations/loc-1/appPreviewSets': () => json({ data: [resource('appPreviewSets', 'pset-67', { previewType: 'IPHONE_67' })] }),
    'GET /v1/appPreviewSets/pset-67': () => json({ data: resource('appPreviewSets', 'pset-67', { previewType: 'IPHONE_67' }) }),
    'GET /v1/appPreviewSets/pset-67/appPreviews': () => json({ data: [video('vid-1', 'intro.mov', 'PROCESSING'), video('vid-2', 'tour.mov')] }),
    'GET /v1/appPreviews/vid-1': () => json({ data: video('vid-1', 'intro.mov', 'PROCESSING') }),
    'PATCH /v1/appPreviews/vid-1': req =>
      json({ data: { ...video('vid-1', 'intro.mov'), attributes: { ...video('vid-1', 'intro.mov').attributes, ...req.json.data.attributes } } }),
    'DELETE /v1/appPreviews/vid-1': () => empty(),
    'DELETE /v1/appPreviewSets/pset-67': () => empty(),
    'PATCH /v1/appPreviewSets/pset-67/relationships/appPreviews': () => empty(),
  };
}

test('preview sets and previews show the video\'s own processing state and the poster frame', async () => {
  const apple = fakeApple(previewRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const sets = await call('asc_list_preview_sets', { localization_id: 'loc-1' });
  assert.match(sets.text, /\| IPHONE_67 \| pset-67 \|/);
  const list = await call('asc_list_previews', { preview_set_id: 'pset-67' });
  assert.match(list.text, /\| 1 \| intro\.mov \| PROCESSING \| 00:00:05:00 \| 50\.0 MB \| vid-1 \|/, 'the video state wins over the asset state');
  const one = await call('asc_get_preview', { preview_id: 'vid-1' });
  assert.match(one.text, /Processing:\*\* PROCESSING/);
  assert.match(one.text, /Poster frame \(HH:MM:SS:FF\):\*\* 00:00:05:00/);
  assert.match(one.text, /Poster image pixels:\*\* 886×1920/);
  assert.match(one.text, /Video URL \(from Apple, not fetched\)/);
  assert.ok(apple.requests.every(r => r.host === 'api.appstoreconnect.apple.com'));
  await close();
});

test('the poster frame is set with a time code; a malformed one is refused before calling Apple', async () => {
  const apple = fakeApple(previewRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const bad = await call('asc_set_preview_poster_frame', { preview_id: 'vid-1', frame_time_code: '5s' });
  assert.equal(bad.isError, true);
  assert.equal(apple.writes().length, 0);
  const res = await call('asc_set_preview_poster_frame', { preview_id: 'vid-1', frame_time_code: '00:00:12:10' });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Poster frame of app preview vid-1 set to 00:00:12:10/);
  assert.deepEqual(apple.calls('PATCH', /^\/v1\/appPreviews\/vid-1$/)[0].json, {
    data: { type: 'appPreviews', id: 'vid-1', attributes: { previewFrameTimeCode: '00:00:12:10' } },
  });
  await close();
});

test('previews are deleted only with confirm, and reordered only with the full set', async () => {
  const apple = fakeApple(previewRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const preview = await call('asc_delete_preview', { preview_id: 'vid-1' });
  assert.match(preview.text, /Preview only/);
  assert.match(preview.text, /intro\.mov/);
  const setPreview = await call('asc_delete_preview_set', { preview_set_id: 'pset-67' });
  assert.match(setPreview.text, /Videos that would be deleted:\*\* 2/);
  assert.equal(apple.writes().length, 0);
  await call('asc_delete_preview', { preview_id: 'vid-1', confirm: true });
  await call('asc_delete_preview_set', { preview_set_id: 'pset-67', confirm: true });
  assert.equal(apple.calls('DELETE', /./).length, 2);

  const missing = await call('asc_reorder_previews', { preview_set_id: 'pset-67', preview_ids: ['vid-2'] });
  assert.match(missing.text, /Missing: vid-1/);
  const done = await call('asc_reorder_previews', { preview_set_id: 'pset-67', preview_ids: ['vid-2', 'vid-1'] });
  assert.match(done.text, /the first one plays automatically/);
  assert.deepEqual(apple.calls('PATCH', /relationships\/appPreviews$/)[0].json, {
    data: [{ type: 'appPreviews', id: 'vid-2' }, { type: 'appPreviews', id: 'vid-1' }],
  });
  await close();
});

// =============================================================================
// Asset library
// =============================================================================

const REF_DATA = {
  data: [
    {
      id: 'ref-1',
      type: 'appAssetLibraryRefData',
      attributes: {
        placementTypes: [
          {
            placementTypeId: 'APP_SCREENSHOT',
            acceptsAssetCategories: ['APP_SCREENSHOTS_AND_PREVIEWS'],
            specMappings: [
              { placementGroupId: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE', specs: ['SPEC_69'] },
              { placementGroupId: 'IPHONE_DUO_PROFILE', specs: ['SPEC_DUO_INNER'] },
            ],
          },
          {
            placementTypeId: 'APP_PREVIEW',
            acceptsAssetCategories: ['APP_SCREENSHOTS_AND_PREVIEWS'],
            specMappings: [{ placementGroupId: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE', specs: ['SPEC_PREVIEW'] }],
          },
        ],
      },
    },
    // Apple returns the catalogue as a collection: a second row must be merged, not ignored.
    { id: 'ref-2', type: 'appAssetLibraryRefData', attributes: { imageSpecs: [{ specId: 'SPEC_69', width: 1320, height: 2868 }] } },
  ],
};

const PROCESSED_IMAGE = { state: 'PREPARE_FOR_SUBMISSION', specId: 'SPEC_69', category: 'APP_SCREENSHOTS_AND_PREVIEWS', fileName: '01-fan.png', referenceName: 'Fan', imageAsset: { ...IMAGE_FILE, width: 1320, height: 2868 } };
const PROCESSED_VIDEO = { state: 'PREPARE_FOR_SUBMISSION', specId: 'SPEC_PREVIEW', category: 'APP_SCREENSHOTS_AND_PREVIEWS', fileName: 'tour.mov', videoAsset: 'https://apptrailers.itunes.apple.com/x/P1_default.m3u8' };

function libraryRoutes(image: Record<string, unknown> = PROCESSED_IMAGE): Record<string, Responder> {
  return {
    'GET /v1/appAssetLibraryRefData': () => json(REF_DATA),
    [`GET /v1/apps/${APP_ID}/assetLibrary`]: () => json({ data: { type: 'appAssetLibraries', id: 'lib-1' } }),
    'GET /v1/appAssetLibraries/lib-1/images': () =>
      json({
        data: [
          resource('appAssetLibraryImages', 'img-1', { ...image, uploadOperations: [{ url: 'https://upload.example/a' }] }, { placements: [{ type: 'appAssetLibraryPlacements', id: 'pl-a' }, { type: 'appAssetLibraryPlacements', id: 'pl-b' }] }),
          resource('appAssetLibraryImages', 'img-2', { state: 'COMPLETE', imageAsset: null, fileName: '02-new.png' }, { placements: [] }),
        ],
        meta: { paging: { total: 2, limit: 50 } },
      }),
    'GET /v1/appAssetLibraries/lib-1/videos': () => json({ data: [resource('appAssetLibraryVideos', 'vid-9', PROCESSED_VIDEO)] }),
    'GET /v1/appAssetLibraryImages/img-1': () => json({ data: resource('appAssetLibraryImages', 'img-1', image) }),
    'GET /v1/appAssetLibraryImages/img-1/placements': () =>
      json({ data: [resource('appAssetLibraryPlacements', 'pl-a', { placementType: 'APP_SCREENSHOT', placementGroup: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE' })] }),
    // vid-9 is a video: its ID is "not found" among the images.
    'GET /v1/appAssetLibraryVideos/vid-9': () => json({ data: resource('appAssetLibraryVideos', 'vid-9', PROCESSED_VIDEO) }),
    'GET /v1/appAssetLibraryVideos/vid-9/placements': () => json({ data: [] }),
    'POST /v1/appAssetLibraryPlacements': () => json({ data: resource('appAssetLibraryPlacements', 'pl-new', { placementType: 'APP_SCREENSHOT', placementGroup: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE' }) }, 201),
  };
}

test('asset specs merge every reference-data row and show each placement type\'s device families', async () => {
  const apple = fakeApple(libraryRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_asset_specs', { placement_type: 'APP_SCREENSHOT', sections: ['placementTypes', 'imageSpecs'] });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /\| APP_SCREENSHOT \| APP_SCREENSHOTS_AND_PREVIEWS \| IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE: SPEC_69; IPHONE_DUO_PROFILE: SPEC_DUO_INNER \|/);
  assert.match(md.text, /#### imageSpecs/);
  const call0 = apple.calls('GET', /appAssetLibraryRefData/)[0];
  assert.equal(call0.query.get('filter[placementTypes]'), 'APP_SCREENSHOT');
  assert.equal(call0.query.get('fields[appAssetLibraryRefData]'), 'placementTypes,imageSpecs');
  const js = await call('asc_get_asset_specs', { response_format: 'json' });
  assert.equal(js.json.placementTypes.length, 2);
  assert.equal(js.json.imageSpecs[0].specId, 'SPEC_69');
  await close();
});

test('library assets are listed newest first with their placements, flagging files still processing', async () => {
  const apple = fakeApple(libraryRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_library_assets', { state: 'PREPARE_FOR_SUBMISSION' });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /\| 01-fan\.png \| Fan \| APP_SCREENSHOTS_AND_PREVIEWS \| PREPARE_FOR_SUBMISSION \| SPEC_69 \| 1320×2868 \| 2 \| img-1 \|/);
  assert.match(md.text, /\| 02-new\.png \|  \|  \| COMPLETE \(still processing\) \|/);
  const listCall = apple.calls('GET', /\/images$/)[0];
  assert.equal(listCall.query.get('include'), 'placements');
  assert.equal(listCall.query.get('sort'), '-createdDate');
  assert.equal(listCall.query.get('filter[state]'), 'PREPARE_FOR_SUBMISSION');

  const js = await call('asc_list_library_assets', { response_format: 'json' });
  assert.equal(js.json.library_id, 'lib-1');
  assert.equal(js.json.assets[0].placements, 2);
  assert.equal(js.json.assets[0].uploadOperations, undefined);
  assert.equal(js.json.assets[0].still_processing, undefined);
  assert.equal(js.json.assets[1].still_processing, true, 'COMPLETE with no file is still processing');

  const videos = await call('asc_list_library_assets', { media_type: 'video', response_format: 'json' });
  assert.equal(videos.json.assets[0].id, 'vid-9');
  assert.equal(videos.json.assets[0].still_processing, undefined, 'a video\'s file is a URL string');
  await close();
});

test('a library asset is found among images or videos, with every placement that uses it', async () => {
  const apple = fakeApple(libraryRoutes({ state: 'COMPLETE', imageAsset: null, fileName: '01-fan.png' }));
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const image = await call('asc_get_library_asset', { asset_id: 'img-1' });
  assert.match(image.text, /Still processing/);
  assert.match(image.text, /\| APP_SCREENSHOT \| IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE \|  \| pl-a \|/);
  const videoJs = await call('asc_get_library_asset', { asset_id: 'vid-9', response_format: 'json' });
  assert.equal(videoJs.isError, false, videoJs.text);
  assert.equal(videoJs.json.kind, 'video');
  assert.deepEqual(videoJs.json.placements, []);
  assert.equal(apple.calls('GET', /^\/v1\/appAssetLibraryImages\/vid-9$/).length, 1, 'looked among the images first');
  const unknown = await call('asc_get_library_asset', { asset_id: 'nope' });
  assert.match(unknown.text, /No asset library image or video has the ID nope/);
  await close();
});

test('placements are listed in display order with the file behind each one', async () => {
  const apple = fakeApple({
    'GET /v1/appStoreVersionLocalizations/loc-1/placements': () =>
      json({
        data: [resource('appAssetLibraryPlacements', 'pl-a', { placementType: 'APP_SCREENSHOT', placementGroup: 'G' }, { image: { type: 'appAssetLibraryImages', id: 'img-1' } })],
        included: [resource('appAssetLibraryImages', 'img-1', { fileName: '01-fan~light.png', specId: 'SPEC_69', state: 'APPROVED' })],
      }),
    'GET /v1/appStoreVersionExperimentTreatmentLocalizations/trl-en/placements': () => json({ data: [] }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_placements', { localization_id: 'loc-1' });
  assert.match(md.text, /\| APP_SCREENSHOT \| G \| 01-fan~light\.png \| APPROVED \| pl-a \| img-1 \|/);
  const listCall = apple.apiCalls()[0];
  assert.equal(listCall.query.get('sort'), 'placementGroupPosition');
  assert.equal(listCall.query.get('include'), 'image,video');
  const js = await call('asc_list_placements', { localization_id: 'loc-1', response_format: 'json' });
  assert.deepEqual(js.json.placements[0].asset, { id: 'img-1', kind: 'image', fileName: '01-fan~light.png', specId: 'SPEC_69', state: 'APPROVED' });
  const treatment = await call('asc_list_placements', { localization_id: 'trl-en', surface: 'appStoreVersionExperimentTreatmentLocalization' });
  assert.equal(treatment.isError, false, treatment.text);
  assert.match(treatment.text, /Nothing is placed/);
  await close();
});

test('creating a placement checks processing, group and spec before anything is sent', async () => {
  const placeArgs = { asset_id: 'img-1', localization_id: 'loc-1', placement_type: 'APP_SCREENSHOT', placement_group: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE' };

  const processing = fakeApple(libraryRoutes({ state: 'COMPLETE', imageAsset: null }));
  const first = await connect({ fetchImpl: processing.fetch });
  const busy = await first.call('asc_create_placement', placeArgs);
  assert.equal(busy.isError, true);
  assert.match(busy.text, /still processing \(state COMPLETE, no matched spec yet, no file yet\)/);
  assert.equal(processing.writes().length, 0);
  await first.close();

  const apple = fakeApple(libraryRoutes());
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const wrongGroup = await call('asc_create_placement', { ...placeArgs, placement_group: 'IPAD_PRO_PROFILE' });
  assert.match(wrongGroup.text, /IPAD_PRO_PROFILE is not a placement group.*Valid groups: IPHONE_DUO_PROFILE, IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE/);
  const wrongSpec = await call('asc_create_placement', { ...placeArgs, placement_group: 'IPHONE_DUO_PROFILE' });
  assert.match(wrongSpec.text, /matched specification SPEC_69, which IPHONE_DUO_PROFILE doesn't take/);
  assert.equal(apple.writes().length, 0);

  const ok = await call('asc_create_placement', placeArgs);
  assert.equal(ok.isError, false, ok.text);
  assert.match(ok.text, /Placed image img-1 as APP_SCREENSHOT/);
  assert.deepEqual(apple.calls('POST', /appAssetLibraryPlacements$/)[0].json, {
    data: {
      type: 'appAssetLibraryPlacements',
      attributes: { placementType: 'APP_SCREENSHOT', placementGroup: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE' },
      relationships: {
        image: { data: { type: 'appAssetLibraryImages', id: 'img-1' } },
        appStoreVersionLocalization: { data: { type: 'appStoreVersionLocalizations', id: 'loc-1' } },
      },
    },
  });

  // A processed video on a test treatment: the relationship names follow the kind and the surface.
  await call('asc_create_placement', {
    asset_id: 'vid-9',
    localization_id: 'trl-en',
    surface: 'appStoreVersionExperimentTreatmentLocalization',
    placement_type: 'APP_PREVIEW',
    placement_group: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE',
  });
  const videoBody = apple.calls('POST', /appAssetLibraryPlacements$/)[1].json;
  assert.deepEqual(videoBody.data.relationships, {
    video: { data: { type: 'appAssetLibraryVideos', id: 'vid-9' } },
    appStoreVersionExperimentTreatmentLocalization: { data: { type: 'appStoreVersionExperimentTreatmentLocalizations', id: 'trl-en' } },
  });
  await close();
});

test('a live page refusing an unapproved asset is explained with the route out', async () => {
  const apple = fakeApple({
    ...libraryRoutes(),
    'POST /v1/appAssetLibraryPlacements': () =>
      appleError(409, 'ENTITY_ERROR.RELATIONSHIP.INVALID', 'The asset must be in the APPROVED state because the parent is already approved.'),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const res = await call('asc_create_placement', { asset_id: 'img-1', localization_id: 'loc-live', placement_type: 'APP_SCREENSHOT', placement_group: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE' });
  assert.equal(res.isError, true);
  assert.match(res.text, /page is already approved and the asset is not/);
  assert.match(res.text, /asc_submit_items_for_review/);
  assert.equal(apple.calls('POST', /appAssetLibraryPlacements$/).length, 1, 'the write is not retried');
  await close();
});

test('reordering placements orders one placement type at a time and needs all of them', async () => {
  const apple = fakeApple({
    'GET /v1/appStoreVersionLocalizations/loc-1/placements': () =>
      json({
        data: [
          resource('appAssetLibraryPlacements', 'pl-vid', { placementType: 'APP_PREVIEW' }),
          resource('appAssetLibraryPlacements', 'pl-a', { placementType: 'APP_SCREENSHOT' }),
          resource('appAssetLibraryPlacements', 'pl-b', { placementType: 'APP_SCREENSHOT' }),
        ],
      }),
    'POST /v1/appAssetLibraryPlacementOrderingRequests': () => new Response(null, { status: 201 }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const base = { localization_id: 'loc-1', placement_group: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE' };

  const missing = await call('asc_reorder_placements', { ...base, placement_type: 'APP_SCREENSHOT', placement_ids: ['pl-b'] });
  assert.match(missing.text, /Missing: pl-a\./);
  assert.ok(!missing.text.includes('Missing: pl-vid'));
  const mixed = await call('asc_reorder_placements', { ...base, placement_ids: ['pl-vid', 'pl-b', 'pl-a'] });
  assert.match(mixed.text, /mixes placement types \(APP_PREVIEW, APP_SCREENSHOT\)/);
  assert.equal(apple.writes().length, 0);

  const ok = await call('asc_reorder_placements', { ...base, placement_ids: ['pl-b', 'pl-a'] });
  assert.equal(ok.isError, false, ok.text);
  assert.match(ok.text, /New order of APP_SCREENSHOT in IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE/);
  assert.equal(apple.calls('GET', /placements$/)[0].query.get('filter[placementGroup]'), 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE');
  assert.deepEqual(apple.calls('POST', /OrderingRequests$/)[0].json, {
    data: {
      type: 'appAssetLibraryPlacementOrderingRequests',
      attributes: { placementGroup: 'IPHONE_DYNAMIC_ISLAND_LARGE_PROFILE' },
      relationships: {
        orderedPlacements: { data: [{ type: 'appAssetLibraryPlacements', id: 'pl-b' }, { type: 'appAssetLibraryPlacements', id: 'pl-a' }] },
        appStoreVersionLocalization: { data: { type: 'appStoreVersionLocalizations', id: 'loc-1' } },
      },
    },
  });
  await close();
});

test('placements and library assets are deleted only with confirm; a placed asset is explained', async () => {
  const apple = fakeApple({
    ...libraryRoutes(),
    'DELETE /v1/appAssetLibraryPlacements/pl-a': () => empty(),
    'DELETE /v1/appAssetLibraryImages/img-1': () => appleError(409, 'STATE_ERROR.ASSET_HAS_PLACEMENTS', 'The asset has placements.'),
    'DELETE /v1/appAssetLibraryVideos/vid-9': () => empty(),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });

  const placementPreview = await call('asc_delete_placement', { placement_id: 'pl-a' });
  assert.match(placementPreview.text, /Preview only/);
  const assetPreview = await call('asc_delete_library_asset', { asset_id: 'img-1' });
  assert.match(assetPreview.text, /Placements:\*\* pl-a/);
  assert.match(assetPreview.text, /still placed 1 time: Apple will refuse the delete/);
  assert.equal(apple.writes().length, 0);

  assert.match((await call('asc_delete_placement', { placement_id: 'pl-a', confirm: true })).text, /Removed placement pl-a/);
  const placed = await call('asc_delete_library_asset', { asset_id: 'img-1', confirm: true });
  assert.equal(placed.isError, true);
  assert.match(placed.text, /still has 1 placement: pl-a\. Remove them with asc_delete_placement first/);
  const deleted = await call('asc_delete_library_asset', { asset_id: 'vid-9', confirm: true });
  assert.match(deleted.text, /Deleted asset library video vid-9/);
  assert.equal(apple.calls('DELETE', /^\/v1\/appAssetLibraryVideos\/vid-9$/).length, 1, 'the video collection is used for a video');
  await close();
});

test('without write access only the media and experiment reads are listed', async () => {
  const ours = new Set(ALL_TOOLS.filter(t => t.group === 'media' || t.group === 'experiments').map(t => t.name));
  const { client, close } = await connect({ connection: { credentials: {}, allowWrites: false } });
  const names = (await client.listTools()).tools.map(t => t.name).filter(n => ours.has(n));
  assert.deepEqual(names.sort(), [
    'asc_get_asset_specs',
    'asc_get_experiment',
    'asc_get_library_asset',
    'asc_get_preview',
    'asc_get_screenshot',
    'asc_list_experiments',
    'asc_list_library_assets',
    'asc_list_placements',
    'asc_list_preview_sets',
    'asc_list_previews',
    'asc_list_screenshot_sets',
    'asc_list_screenshots',
  ]);
  await close();
});
