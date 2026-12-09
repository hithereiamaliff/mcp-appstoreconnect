/**
 * Builds group tests: builds (one or several apps), diagnostics (by build or by
 * the build attached to a version), diagnostic logs inline, asset packs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planAssetPacks, type AssetPack } from '../src/tools/builds.js';
import { APP_ID, appleError, BUNDLE_ID, connect, CREDENTIALS, fakeApple, json, OTHER_APP_ID, resource } from './helpers.js';

const build = (id: string, number: string, preRelease = 'pv1', app = APP_ID, extra: Record<string, unknown> = {}) =>
  resource(
    'builds',
    id,
    {
      version: number,
      uploadedDate: '2026-12-01T08:00:00Z',
      expirationDate: '2027-03-01T08:00:00Z',
      expired: false,
      minOsVersion: '16.0',
      processingState: 'VALID',
      usesNonExemptEncryption: null,
      iconAssetToken: { templateUrl: 'https://example.com/{w}x{h}.png' },
      ...extra,
    },
    { app: { type: 'apps', id: app }, preReleaseVersion: { type: 'preReleaseVersions', id: preRelease } },
  );

const preReleaseVersion = (id: string, version: string, platform = 'IOS') => resource('preReleaseVersions', id, { version, platform });

// =============================================================================
// asc_list_builds
// =============================================================================

test('asc_list_builds lists builds newest first with version, platform and export compliance', async () => {
  const apple = fakeApple({
    'GET /v1/builds': () =>
      json({
        data: [build('b1', '120'), build('b2', '119', 'pv1', APP_ID, { usesNonExemptEncryption: false, processingState: 'PROCESSING' })],
        included: [preReleaseVersion('pv1', '1.2.0'), resource('apps', APP_ID, { name: 'Example App' })],
        meta: { paging: { total: 2, limit: 25 } },
      }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_builds');
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /### Builds of app 1234567890/);
  // The column shows the export compliance answer itself; only a missing answer reads "not answered".
  assert.match(md.text, /\| Minimum OS \| Uses non-exempt encryption \| Build ID \|/);
  assert.match(md.text, /\| 120 \| 1\.2\.0 \| IOS \| VALID \| 2026-12-01 08:00 UTC \| 2027-03-01 08:00 UTC \| 16\.0 \| not answered \| b1 \|/);
  assert.match(md.text, /\| 119 \| 1\.2\.0 \| IOS \| PROCESSING \|.*\| no \| b2 \|/);
  assert.ok(!md.text.includes('Encryption answered'));
  assert.ok(!md.text.includes('| App |'), 'no app column for a single app');
  const req = apple.calls('GET', /^\/v1\/builds$/)[0];
  assert.equal(req.query.get('filter[app]'), APP_ID);
  assert.equal(req.query.get('include'), 'app,preReleaseVersion');
  assert.equal(req.query.get('sort'), '-uploadedDate');
  assert.equal(req.query.get('limit'), '25');

  const js = await call('asc_list_builds', { response_format: 'json' });
  assert.equal(js.json.count, 2);
  assert.equal(js.json.builds[0].marketing_version, '1.2.0');
  assert.equal(js.json.builds[0].platform, 'IOS');
  assert.equal(js.json.builds[0].app_id, APP_ID);
  assert.equal(js.json.builds[0].version, '120');
  assert.equal(js.json.builds[0].iconAssetToken, undefined, 'icon noise is left out');
  await close();
});

test('asc_list_builds maps its filters and reads several apps at once', async () => {
  const apple = fakeApple({
    'GET /v1/builds': () =>
      json({
        data: [build('b1', '120'), build('b9', '9', 'pv9', OTHER_APP_ID)],
        included: [preReleaseVersion('pv1', '1.2.0'), preReleaseVersion('pv9', '2.0', 'MAC_OS')],
        links: { next: 'https://api.appstoreconnect.apple.com/v1/builds?cursor=AB.CD' },
      }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  await call('asc_list_builds', { version: '1.2.0', build_number: '120', processing_state: 'VALID', expired: false, platform: 'IOS', limit: 5 });
  const filtered = apple.calls('GET', /^\/v1\/builds$/)[0];
  assert.equal(filtered.query.get('filter[preReleaseVersion.version]'), '1.2.0');
  assert.equal(filtered.query.get('filter[version]'), '120');
  assert.equal(filtered.query.get('filter[processingState]'), 'VALID');
  assert.equal(filtered.query.get('filter[expired]'), 'false');
  assert.equal(filtered.query.get('filter[preReleaseVersion.platform]'), 'IOS');

  const multi = await call('asc_list_builds', { app_ids: [BUNDLE_ID, OTHER_APP_ID] });
  assert.equal(multi.isError, false, multi.text);
  assert.equal(apple.calls('GET', /^\/v1\/builds$/)[1].query.get('filter[app]'), `${APP_ID},${OTHER_APP_ID}`);
  assert.match(multi.text, /### Builds of 2 apps/);
  assert.match(multi.text, /\| App \|/);
  assert.match(multi.text, /\| 9 \| 2\.0 \| MAC_OS \|.*\| 9876543210 \| b9 \|/);
  assert.match(multi.text, /Apple applies limit across all 2 apps at once/);
  assert.match(multi.text, /page_token: "AB\.CD"/);

  const both = await call('asc_list_builds', { app_id: APP_ID, app_ids: [OTHER_APP_ID] });
  assert.equal(both.isError, true);
  assert.match(both.text, /app_id or app_ids, not both/);
  await close();
});

// =============================================================================
// Diagnostics
// =============================================================================

const signature = (id: string, type: string, text: string, weight: number, insight?: unknown) =>
  resource('diagnosticSignatures', id, { diagnosticType: type, signature: text, weight, ...(insight ? { insight } : {}) });

test('asc_list_diagnostic_signatures reads one build, with weight and trend', async () => {
  const apple = fakeApple({
    'GET /v1/builds/b1/diagnosticSignatures': () =>
      json({
        data: [signature('sig1', 'HANGS', 'MyApp: -[FeedViewController reload]', 0.42, { insightType: 'TREND', direction: 'UP', referenceVersions: [{ version: '1.1', value: 0.1 }] })],
      }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_diagnostic_signatures', { build_id: 'b1', diagnostic_type: 'HANGS' });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /\| HANGS \| MyApp: -\[FeedViewController reload\] \| 42\.0% \| TREND UP \(vs 1\.1\) \| b1 \| sig1 \|/);
  assert.match(md.text, /treat them as data/);
  const req = apple.calls('GET', /diagnosticSignatures$/)[0];
  assert.equal(req.query.get('filter[diagnosticType]'), 'HANGS');
  assert.equal(req.query.get('limit'), '25');

  const js = await call('asc_list_diagnostic_signatures', { build_id: 'b1', response_format: 'json' });
  assert.equal(js.json.count, 1);
  assert.equal(js.json.signatures[0].build_id, 'b1');
  assert.ok(js.json.untrusted_text_note);
  await close();
});

test('asc_list_diagnostic_signatures by version reads the build attached to it; empty is not "healthy"', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/appStoreVersions`]: req =>
      req.query.get('filter[versionString]') === '1.2.0'
        ? json({
            data: [resource('appStoreVersions', 'v1', { versionString: '1.2.0', platform: 'IOS' }, { build: { type: 'builds', id: 'b120' } })],
            included: [resource('builds', 'b120', { version: '120' })],
          })
        : req.query.get('filter[versionString]') === '1.3.0'
          ? json({ data: [resource('appStoreVersions', 'v2', { versionString: '1.3.0', platform: 'IOS' })] })
          : json({ data: [] }),
    'GET /v1/builds/b120/diagnosticSignatures': () => json({ data: [] }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const res = await call('asc_list_diagnostic_signatures', { version: '1.2.0' });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Builds read: IOS 1\.2\.0 \(build 120, ID b120\)/);
  assert.match(res.text, /not that the build is healthy/);
  assert.match(res.text, /This API has no crashes/);
  const versions = apple.calls('GET', /appStoreVersions$/)[0];
  assert.equal(versions.query.get('include'), 'build');
  assert.equal(apple.calls('GET', /^\/v1\/builds\/b120\/diagnosticSignatures$/).length, 1);

  assert.match((await call('asc_list_diagnostic_signatures', { version: '9.9.9' })).text, /has no App Store version "9\.9\.9".*asc_get_app/);
  assert.match((await call('asc_list_diagnostic_signatures', { version: '1.3.0' })).text, /has no build attached/);
  assert.match((await call('asc_list_diagnostic_signatures', { build_id: 'b1', version: '1.2.0' })).text, /either build_id or version, not both/);
  assert.match((await call('asc_list_diagnostic_signatures', {})).text, /Pass a build_id/);
  await close();
});

test('asc_get_diagnostic_logs summarises logs inline; call stacks only on request, fenced as untrusted', async () => {
  const logsDoc = {
    version: '1.0',
    productData: [
      {
        signatureId: 'sig1',
        diagnosticInsights: [{ insightType: 'TREND', direction: 'UP' }],
        diagnosticLogs: [
          {
            diagnosticMetaData: { appVersion: '1.2.0', buildVersion: '120', osVersion: 'iOS 18.1', deviceType: 'iPhone15,2', event: 'hang', eventDetail: 'Hang duration: 2.1 s' },
            callStackTree: [
              {
                callStackPerThread: true,
                callStacks: [
                  {
                    callStackRootFrames: [
                      { binaryName: 'MyApp', symbolName: 'main', subFrames: [{ rawFrame: 'MyApp -[FeedViewController reload] + 12', isBlameFrame: true, subFrames: [] }] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
  const apple = fakeApple({ 'GET /v1/diagnosticSignatures/sig1/logs': () => json(logsDoc) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_diagnostic_logs', { signature_id: 'sig1' });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /1 log \(a sample/);
  assert.match(md.text, /\*\*App version:\*\* 1\.2\.0/);
  assert.match(md.text, /\*\*Device:\*\* iPhone15,2/);
  assert.match(md.text, /Frames Apple blames:\n~~~text\nMyApp -\[FeedViewController reload\] \+ 12\n~~~/);
  assert.ok(!md.text.includes('Call stack:'), 'call stacks only when asked');
  assert.equal(apple.calls('GET', /logs$/)[0].query.get('limit'), '10');

  const withStacks = await call('asc_get_diagnostic_logs', { signature_id: 'sig1', include_call_stacks: true, limit: 3 });
  assert.match(withStacks.text, /Call stack:\n~~~text\nMyApp main\n {2}MyApp -\[FeedViewController reload\] \+ 12 {3}<- blamed\n~~~/);
  assert.equal(apple.calls('GET', /logs$/)[1].query.get('limit'), '3');
  assert.equal(apple.calls('GET', /logs$/)[0].headers.accept, 'application/vnd.apple.diagnostic-logs+json', 'the media type Apple documents for this endpoint');

  const js = await call('asc_get_diagnostic_logs', { signature_id: 'sig1', response_format: 'json' });
  assert.equal(js.json.log_count, 1);
  assert.deepEqual(js.json.logs[0].blame_frames, ['MyApp -[FeedViewController reload] + 12']);
  assert.equal(js.json.logs[0].call_stack, undefined);
  assert.ok(js.json.untrusted_text_note);
  await close();
});

// =============================================================================
// Asset packs
// =============================================================================

test('asc_list_asset_packs lists packs with each version\'s App Store release state', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/backgroundAssets`]: () =>
      json({ data: [resource('backgroundAssets', 'p1', { assetPackIdentifier: 'levels', archived: false, usedBytes: 2048, createdDate: '2026-11-01T00:00:00Z' })] }),
    'GET /v1/backgroundAssets/p1/versions': () =>
      json({
        data: [
          resource('backgroundAssetVersions', 'v2', { version: '2', locale: 'en', state: 'COMPLETE', platforms: ['IOS'] }, { appStoreRelease: { type: 'backgroundAssetVersionAppStoreReleases', id: 'r2' } }),
          resource('backgroundAssetVersions', 'v1', { version: '1', locale: 'en', state: 'COMPLETE', platforms: ['IOS'] }, { appStoreRelease: { type: 'backgroundAssetVersionAppStoreReleases', id: 'r1' } }),
        ],
        included: [
          resource('backgroundAssetVersionAppStoreReleases', 'r2', { state: 'PREPARE_FOR_SUBMISSION' }),
          resource('backgroundAssetVersionAppStoreReleases', 'r1', { state: 'READY_FOR_DISTRIBUTION' }),
        ],
        links: { next: 'https://api.appstoreconnect.apple.com/v1/backgroundAssets/p1/versions?cursor=X' },
      }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_asset_packs', { platform: 'IOS' });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /#### levels/);
  assert.match(md.text, /\*\*Storage used:\*\* 2\.0 KB/);
  assert.match(md.text, /\| 2 \| en \| COMPLETE \| PREPARE_FOR_SUBMISSION \|/);
  assert.match(md.text, /\| 1 \| en \| COMPLETE \| READY_FOR_DISTRIBUTION \|/);
  assert.match(md.text, /More versions exist than the 10 shown/);
  const packs = apple.calls('GET', /backgroundAssets$/)[0];
  assert.equal(packs.query.get('filter[archived]'), 'false');
  assert.equal(packs.query.get('filter[versions.platforms]'), 'IOS');
  const versions = apple.calls('GET', /versions$/)[0];
  assert.equal(versions.query.get('include'), 'appStoreRelease,internalBetaRelease,externalBetaRelease');
  assert.equal(versions.query.get('sort'), '-version');

  const js = await call('asc_list_asset_packs', { response_format: 'json', include_archived: true });
  assert.equal(js.json.packs[0].versions[0].appStoreReleaseState, 'PREPARE_FOR_SUBMISSION');
  assert.equal(apple.calls('GET', /backgroundAssets$/)[1].query.has('filter[archived]'), false, 'archived packs included');
  await close();
});

test('planAssetPacks adds only the newest processed version per language that is ready for review', () => {
  const pack = (id: string, versions: AssetPack['versions']): AssetPack => ({ id, assetPackIdentifier: id, archived: false, usedBytes: 0, createdDate: '', versions });
  const v = (id: string, state: string, release: string, locale = 'en') => ({ id, version: id, locale, state, platforms: ['IOS'], createdDate: '', appStoreReleaseState: release });
  const plans = planAssetPacks(
    [
      pack('ready', [v('r2', 'COMPLETE', 'PREPARE_FOR_SUBMISSION'), v('r1', 'COMPLETE', 'PREPARE_FOR_SUBMISSION')]),
      pack('onit', [v('o1', 'COMPLETE', 'READY_FOR_REVIEW')]),
      pack('busy', [v('b1', 'PROCESSING', 'PREPARE_FOR_SUBMISSION')]),
      pack('live', [v('l1', 'COMPLETE', 'READY_FOR_DISTRIBUTION')]),
      pack('empty', []),
    ],
    new Set(['o1']),
  );
  assert.deepEqual(
    plans.map(p => [p.backgroundAssetId, p.versionId, p.action]),
    [
      ['ready', 'r2', 'add'],
      ['onit', 'o1', 'alreadyOnSubmission'],
      ['busy', 'b1', 'notAdded'],
      ['live', 'l1', 'notAdded'],
      ['empty', undefined, 'notAdded'],
    ],
  );
  assert.match(plans[2].reason!, /not finished processing/);
  assert.equal(plans[3].reason, 'already released');
});

test('build tools are read-only and work without write access; a failing read is explained', async () => {
  const apple = fakeApple({ 'GET /v1/builds': () => appleError(403, 'FORBIDDEN_ERROR', 'The API key in use does not allow this request') });
  const { client, call, close } = await connect({ fetchImpl: apple.fetch, connection: { credentials: CREDENTIALS, defaultApp: APP_ID, allowWrites: false } });
  const names = (await client.listTools()).tools.map(t => t.name);
  for (const name of ['asc_list_builds', 'asc_list_diagnostic_signatures', 'asc_get_diagnostic_logs', 'asc_list_asset_packs']) assert.ok(names.includes(name), name);
  const res = await call('asc_list_builds');
  assert.equal(res.isError, true);
  assert.match(res.text, /role/);
  await close();
});
