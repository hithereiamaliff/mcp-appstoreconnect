/**
 * Version tool tests: listing and reading versions and their store text,
 * creating and editing versions, attaching builds, releasing, and phased
 * releases, against a fake App Store Connect.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_ID, BUNDLE_ID, connect, CREDENTIALS, fakeApple, json, resource, type Responder } from './helpers.js';

const V = 'v1';
const B = 'b1';

/**
 * A version as Apple answers GET /v1/appStoreVersions/{id}.
 * build: undefined = no build relationship, null = no build attached,
 * an object = attached and side-loaded; sideloadBuild: false = attached but not side-loaded.
 */
function versionDoc(
  attributes: Record<string, unknown> = {},
  extras: { build?: Record<string, unknown> | null; sideloadBuild?: boolean; phased?: Record<string, unknown>; app?: string } = {},
) {
  const relationships: Record<string, unknown> = {
    appStoreVersionPhasedRelease: { data: extras.phased ? { type: 'appStoreVersionPhasedReleases', id: 'pr1' } : null },
  };
  if (extras.build !== undefined) relationships.build = { data: extras.build === null ? null : { type: 'builds', id: B } };
  if (extras.app) relationships.app = { data: { type: 'apps', id: extras.app } };
  const included: unknown[] = [];
  if (extras.build && extras.sideloadBuild !== false) included.push(resource('builds', B, extras.build));
  if (extras.phased) included.push(resource('appStoreVersionPhasedReleases', 'pr1', extras.phased));
  return {
    data: {
      type: 'appStoreVersions',
      id: V,
      attributes: { versionString: '1.8.0', platform: 'IOS', appStoreState: 'PREPARE_FOR_SUBMISSION', releaseType: 'MANUAL', createdDate: '2026-11-20T10:00:00Z', ...attributes },
      relationships,
    },
    ...(included.length ? { included } : {}),
  };
}

const BUILD_ATTRS = { version: '192', processingState: 'VALID', expired: false, uploadedDate: '2026-11-19T08:00:00Z', minOsVersion: '16.0', iconAssetToken: { templateUrl: 'https://x' } };

/** A build as Apple answers GET /v1/builds/{id}?include=preReleaseVersion,app. */
function buildDoc(attributes: Record<string, unknown> = {}, preRelease: Record<string, unknown> = {}, appId = APP_ID) {
  return {
    data: {
      type: 'builds',
      id: B,
      attributes: { ...BUILD_ATTRS, ...attributes },
      relationships: { app: { data: { type: 'apps', id: appId } }, preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'pre1' } } },
    },
    included: [resource('preReleaseVersions', 'pre1', { version: '1.8.0', platform: 'IOS', ...preRelease })],
  };
}

/** Apple's answer to a PATCH of a version or phased release: the resource with the new attributes. */
const echo =
  (type: string, id: string, base: Record<string, unknown> = {}): Responder =>
  req =>
    json({ data: { type, id, attributes: { ...base, ...(req.json?.data?.attributes ?? {}) } } });

/** A fake where GET /v1/appStoreVersions/v1 answers `doc`, plus any extra routes. */
function withVersion(doc: unknown, routes: Record<string, Responder> = {}) {
  return fakeApple({ [`GET /v1/appStoreVersions/${V}`]: () => json(doc), ...routes });
}

// =============================================================================
// Versions
// =============================================================================

test('asc_list_versions shows each version with its build, filters and pages', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/appStoreVersions`]: () =>
      json({
        data: [
          resource('appStoreVersions', 'v18', { versionString: '1.8.0', platform: 'IOS', appStoreState: 'PREPARE_FOR_SUBMISSION', releaseType: 'MANUAL', createdDate: '2026-11-20T10:00:00Z' }, { build: { type: 'builds', id: 'b192' } }),
          resource('appStoreVersions', 'v17', { versionString: '1.7.0', platform: 'IOS', appStoreState: 'READY_FOR_SALE', releaseType: 'AFTER_APPROVAL' }, { build: { type: 'builds', id: 'b180' } }),
          resource('appStoreVersions', 'v16', { versionString: '1.6.0', platform: 'IOS', appStoreState: 'READY_FOR_SALE', releaseType: 'AFTER_APPROVAL' }, { build: null }),
        ],
        included: [resource('builds', 'b192', { version: '192' }), resource('builds', 'b180', { version: '180' })],
        links: { next: 'https://api.appstoreconnect.apple.com/v1/apps/1234567890/appStoreVersions?cursor=Mg.AB&limit=3' },
        meta: { paging: { total: 5, limit: 3 } },
      }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });

  const md = await call('asc_list_versions', { limit: 3 });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /\| 1\.8\.0 \| IOS \| PREPARE_FOR_SUBMISSION \| MANUAL \| 192 \| 2026-11-20 10:00 UTC \| v18 \|/);
  assert.match(md.text, /\| 1\.7\.0 \| IOS \| READY_FOR_SALE \| AFTER_APPROVAL \| 180 \|/);
  assert.match(md.text, /\| 1\.6\.0 \| IOS \| READY_FOR_SALE \| AFTER_APPROVAL \| none \|/);
  assert.match(md.text, /Showing 3 of 5 versions/);
  assert.match(md.text, /page_token: "Mg\.AB"/);
  const first = apple.calls('GET', /appStoreVersions$/)[0];
  assert.equal(first.query.get('include'), 'build');
  assert.equal(first.query.get('limit'), '3');

  const js = await call('asc_list_versions', {
    app_id: BUNDLE_ID,
    platform: 'IOS',
    states: ['ready_for_sale', 'PREPARE_FOR_SUBMISSION'],
    version_string: '1.8.0',
    page_token: 'Mg.AB',
    response_format: 'json',
  });
  assert.equal(js.json.count, 3);
  assert.equal(js.json.total, 5);
  assert.equal(js.json.next_page_token, 'Mg.AB');
  assert.equal(js.json.versions[0].build.version, '192');
  assert.equal(js.json.versions[2].build, null);
  const filtered = apple.calls('GET', /appStoreVersions$/).at(-1)!;
  assert.equal(filtered.path, `/v1/apps/${APP_ID}/appStoreVersions`, 'the bundle ID was resolved to the Apple ID');
  assert.equal(filtered.query.get('filter[platform]'), 'IOS');
  assert.equal(filtered.query.get('filter[appStoreState]'), 'READY_FOR_SALE,PREPARE_FOR_SUBMISSION');
  assert.equal(filtered.query.get('filter[versionString]'), '1.8.0');
  assert.equal(filtered.query.get('cursor'), 'Mg.AB');
  await close();
});

test('asc_get_version shows the build the version ships, or says none is attached', async () => {
  const attached = withVersion(versionDoc({}, { build: BUILD_ATTRS, app: APP_ID }));
  const one = await connect({ fetchImpl: attached.fetch });
  const md = await one.call('asc_get_version', { version_id: V });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /### Version 1\.8\.0 \(IOS\)/);
  assert.match(md.text, /State:\*\* PREPARE_FOR_SUBMISSION/);
  assert.match(md.text, /App ID:\*\* 1234567890/);
  assert.match(md.text, /Build number:\*\* 192/);
  assert.match(md.text, /Uploaded:\*\* 2026-11-19 08:00 UTC/);
  assert.equal(attached.calls('GET', /appStoreVersions\/v1$/)[0].query.get('include'), 'build,app');
  const js = await one.call('asc_get_version', { version_id: V, response_format: 'json' });
  assert.equal(js.json.app_id, APP_ID);
  assert.equal(js.json.build.version, '192');
  assert.equal(js.json.build.iconAssetToken, undefined, 'build noise is left out');
  await one.close();

  const none = withVersion(versionDoc({}, { build: null }));
  const two = await connect({ fetchImpl: none.fetch });
  assert.match((await two.call('asc_get_version', { version_id: V })).text, /No build attached yet/);
  assert.equal((await two.call('asc_get_version', { version_id: V, response_format: 'json' })).json.build, null);
  await two.close();

  // Attached, but Apple didn't side-load the build: still not "no build".
  const bare = withVersion(versionDoc({ appStoreState: undefined, appVersionState: 'READY_FOR_DISTRIBUTION' }, { build: BUILD_ATTRS, sideloadBuild: false }));
  const three = await connect({ fetchImpl: bare.fetch });
  const text = (await three.call('asc_get_version', { version_id: V })).text;
  assert.match(text, /Build number:\*\* \(attached, details not returned by Apple\)/);
  assert.match(text, /State:\*\* READY_FOR_SALE/, 'the newer appVersionState is read too');
  assert.deepEqual((await three.call('asc_get_version', { version_id: V, response_format: 'json' })).json.build, { id: B });
  await three.close();
});

test('IDs are encoded as one path segment', async () => {
  const apple = fakeApple();
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const res = await call('asc_get_version', { version_id: '../../users' });
  assert.equal(res.isError, true);
  assert.equal(apple.apiCalls()[0].rawPath, '/v1/appStoreVersions/..%2F..%2Fusers');
  await close();
});

test('asc_create_version sends the version with its app, and checks the release type and date first', async () => {
  const apple = fakeApple({
    'POST /v1/appStoreVersions': req => json({ data: { type: 'appStoreVersions', id: 'v19', attributes: { ...req.json.data.attributes, appStoreState: 'PREPARE_FOR_SUBMISSION' } } }, 201),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });

  const dateOnly = await call('asc_create_version', { version_string: '1.9.0', earliest_release_date: '2026-08-01T09:00:00+08:00' });
  assert.equal(dateOnly.isError, true);
  assert.match(dateOnly.text, /only applies to release_type SCHEDULED, not AFTER_APPROVAL/);
  const noDate = await call('asc_create_version', { version_string: '1.9.0', release_type: 'SCHEDULED' });
  assert.match(noDate.text, /SCHEDULED needs earliest_release_date/);
  assert.equal((await call('asc_create_version', { version_string: 'v1.9' })).isError, true, 'version numbers are digits and periods');
  assert.equal(apple.apiCalls().length, 0, 'nothing reached Apple');

  const res = await call('asc_create_version', { version_string: '1.9.0', platform: 'MAC_OS', release_type: 'MANUAL' });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Created version 1\.9\.0 for MAC_OS \(version ID v19\)/);
  assert.deepEqual(apple.calls('POST', /^\/v1\/appStoreVersions$/)[0].json, {
    data: {
      type: 'appStoreVersions',
      attributes: { platform: 'MAC_OS', versionString: '1.9.0', releaseType: 'MANUAL' },
      relationships: { app: { data: { type: 'apps', id: APP_ID } } },
    },
  });

  const scheduled = await call('asc_create_version', { version_string: '2.0', release_type: 'SCHEDULED', earliest_release_date: '2026-08-01T09:00:00+08:00' });
  assert.equal(scheduled.isError, false, scheduled.text);
  assert.deepEqual(apple.calls('POST', /^\/v1\/appStoreVersions$/)[1].json.data.attributes, {
    platform: 'IOS',
    versionString: '2.0',
    releaseType: 'SCHEDULED',
    earliestReleaseDate: '2026-08-01T09:00:00+08:00',
  });
  await close();
});

test('asc_update_version patches only the given settings, and only while the version is editable', async () => {
  const patch = { [`PATCH /v1/appStoreVersions/${V}`]: echo('appStoreVersions', V, { versionString: '1.8.0', platform: 'IOS' }) };

  const editable = withVersion(versionDoc(), patch);
  const one = await connect({ fetchImpl: editable.fetch });
  const nothing = await one.call('asc_update_version', { version_id: V });
  assert.match(nothing.text, /Nothing to change/);
  assert.equal(editable.apiCalls().length, 0);
  const res = await one.call('asc_update_version', { version_id: V, release_type: 'MANUAL' });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Updated version 1\.8\.0 \(IOS\)/);
  assert.deepEqual(editable.calls('PATCH', /appStoreVersions/)[0].json, { data: { type: 'appStoreVersions', id: V, attributes: { releaseType: 'MANUAL' } } });
  await one.call('asc_update_version', { version_id: V, release_type: 'SCHEDULED', earliest_release_date: '2026-08-01T09:00:00+08:00' });
  assert.deepEqual(editable.calls('PATCH', /appStoreVersions/)[1].json.data.attributes, { releaseType: 'SCHEDULED', earliestReleaseDate: '2026-08-01T09:00:00+08:00' });
  // A date alone keeps the current type, MANUAL here, which can't have a date.
  const dateOnly = await one.call('asc_update_version', { version_id: V, earliest_release_date: '2026-08-01T09:00:00+08:00' });
  assert.match(dateOnly.text, /only applies to release_type SCHEDULED, not MANUAL/);
  assert.equal(editable.calls('PATCH', /appStoreVersions/).length, 2);
  await one.close();

  const scheduled = withVersion(versionDoc({ releaseType: 'SCHEDULED' }), patch);
  const two = await connect({ fetchImpl: scheduled.fetch });
  assert.equal((await two.call('asc_update_version', { version_id: V, earliest_release_date: '2026-09-01T09:00:00+08:00' })).isError, false, 'moving the date of a SCHEDULED release');
  assert.deepEqual(scheduled.calls('PATCH', /appStoreVersions/)[0].json.data.attributes, { earliestReleaseDate: '2026-09-01T09:00:00+08:00' });
  await two.close();

  const live = withVersion(versionDoc({ appStoreState: 'READY_FOR_SALE' }), patch);
  const three = await connect({ fetchImpl: live.fetch });
  const refused = await three.call('asc_update_version', { version_id: V, copyright: '2026 Example' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /the version is READY_FOR_SALE; its settings can only change while it is PREPARE_FOR_SUBMISSION, DEVELOPER_REJECTED, REJECTED, METADATA_REJECTED or INVALID_BINARY/);
  assert.equal(live.writes().length, 0);
  await three.close();

  const inReview = withVersion(versionDoc({ appStoreState: 'WAITING_FOR_REVIEW' }), patch);
  const four = await connect({ fetchImpl: inReview.fetch });
  assert.match((await four.call('asc_update_version', { version_id: V, copyright: '2026 Example' })).text, /withdraw it from review first/);
  await four.close();

  const rejected = withVersion(versionDoc({ appStoreState: 'REJECTED' }), patch);
  const five = await connect({ fetchImpl: rejected.fetch });
  assert.equal((await five.call('asc_update_version', { version_id: V, release_type: 'AFTER_APPROVAL' })).isError, false, 'a version App Review rejected can be changed');
  assert.equal(rejected.writes().length, 1);
  await five.close();
});

// =============================================================================
// Store text per language
// =============================================================================

const LOCALIZATIONS = [
  resource('appStoreVersionLocalizations', 'loc-en', {
    locale: 'en-US',
    whatsNew: 'Bug fixes and a faster journey planner.\nAlso: night buses.',
    keywords: 'bus,transit,penang',
    promotionalText: 'Live bus times for Penang',
    description: 'x'.repeat(1200),
    supportUrl: 'https://example.com/support',
  }),
  resource('appStoreVersionLocalizations', 'loc-ms', { locale: 'ms', whatsNew: 'Pembetulan pepijat.', description: 'Masa bas langsung.' }),
];

test('asc_list_version_localizations shows the start of each text; JSON has it in full', async () => {
  const apple = fakeApple({ [`GET /v1/appStoreVersions/${V}/appStoreVersionLocalizations`]: () => json({ data: LOCALIZATIONS }) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_version_localizations', { version_id: V });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /\| en-US \| Bug fixes and a faster journey planner\. Also: night buses\. \| bus,transit,penang \| Live bus times for Penang \| 1200 characters \| loc-en \|/);
  assert.match(md.text, /\| ms \| Pembetulan pepijat\. \|/);
  const js = await call('asc_list_version_localizations', { version_id: V, response_format: 'json' });
  assert.equal(js.json.count, 2);
  assert.equal(js.json.localizations[0].description.length, 1200);
  assert.equal(js.json.localizations[0].supportUrl, 'https://example.com/support');

  const empty = fakeApple({ [`GET /v1/appStoreVersions/${V}/appStoreVersionLocalizations`]: () => json({ data: [] }) });
  const second = await connect({ fetchImpl: empty.fetch });
  assert.match((await second.call('asc_list_version_localizations', { version_id: V })).text, /asc_create_version_localization adds one/);
  await second.close();
  await close();
});

test('asc_get_version_localization shows every field, long texts in full', async () => {
  const apple = fakeApple({ 'GET /v1/appStoreVersionLocalizations/loc-en': () => json({ data: LOCALIZATIONS[0] }) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_version_localization', { localization_id: 'loc-en' });
  assert.match(md.text, /### Store text \(en-US\)/);
  assert.match(md.text, /Keywords:\*\* bus,transit,penang/);
  assert.match(md.text, /#### What's New\n\n```text\nBug fixes and a faster journey planner\.\nAlso: night buses\.\n```/);
  assert.ok(md.text.includes('x'.repeat(1200)), 'the description is not cut');
  const js = await call('asc_get_version_localization', { localization_id: 'loc-en', response_format: 'json' });
  assert.equal(js.json.locale, 'en-US');
  assert.equal(js.json.id, 'loc-en');
  await close();
});

test('asc_create_version_localization adds a language to the version', async () => {
  const apple = fakeApple({
    'POST /v1/appStoreVersionLocalizations': req => json({ data: { type: 'appStoreVersionLocalizations', id: 'loc-new', attributes: req.json.data.attributes } }, 201),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const res = await call('asc_create_version_localization', { version_id: V, locale: 'ms', whats_new: 'Pembetulan pepijat.' });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Added ms to version v1 \(localization ID loc-new\)/);
  assert.deepEqual(apple.calls('POST', /appStoreVersionLocalizations$/)[0].json, {
    data: {
      type: 'appStoreVersionLocalizations',
      attributes: { locale: 'ms', whatsNew: 'Pembetulan pepijat.' },
      relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: V } } },
    },
  });
  await close();
});

test('asc_update_version_localization sends only the given text, within Apple\'s limits', async () => {
  const apple = fakeApple({ 'PATCH /v1/appStoreVersionLocalizations/loc-en': echo('appStoreVersionLocalizations', 'loc-en', { locale: 'en-US' }) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const nothing = await call('asc_update_version_localization', { localization_id: 'loc-en' });
  assert.match(nothing.text, /Nothing to change/);
  assert.equal((await call('asc_update_version_localization', { localization_id: 'loc-en', keywords: 'k'.repeat(101) })).isError, true, 'keywords: 100 characters at most');
  assert.equal((await call('asc_update_version_localization', { localization_id: 'loc-en', support_url: 'javascript:alert(1)' })).isError, true, 'only http(s) URLs');
  assert.equal(apple.apiCalls().length, 0);

  const res = await call('asc_update_version_localization', { localization_id: 'loc-en', whats_new: 'Night buses.', promotional_text: 'Now with night buses' });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Updated whatsNew, promotionalText of the en-US store text/);
  assert.deepEqual(apple.calls('PATCH', /loc-en$/)[0].json, {
    data: { type: 'appStoreVersionLocalizations', id: 'loc-en', attributes: { whatsNew: 'Night buses.', promotionalText: 'Now with night buses' } },
  });
  await close();
});

// =============================================================================
// Build
// =============================================================================

function buildRoutes(version: unknown, build: unknown) {
  return fakeApple({
    [`GET /v1/appStoreVersions/${V}`]: () => json(version),
    [`GET /v1/builds/${B}`]: () => json(build),
    [`PATCH /v1/appStoreVersions/${V}`]: () => json(version),
  });
}

test('asc_set_version_build checks the version and build, then attaches it', async () => {
  const apple = buildRoutes(versionDoc({}, { app: APP_ID }), buildDoc());
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const res = await call('asc_set_version_build', { version_id: V, build_id: B });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Build 192 \(uploaded 2026-11-19 08:00 UTC\) is now the build version 1\.8\.0 \(IOS\) ships/);
  assert.equal(apple.calls('GET', /appStoreVersions\/v1$/)[0].query.get('include'), 'app');
  assert.deepEqual(apple.calls('GET', /builds\/b1$/)[0].query.get('include')!.split(','), ['preReleaseVersion', 'app']);
  assert.deepEqual(apple.calls('PATCH', /appStoreVersions/)[0].json, {
    data: { type: 'appStoreVersions', id: V, relationships: { build: { data: { type: 'builds', id: B } } } },
  });
  await close();
});

test('asc_set_version_build can detach, and refuses bad input before any request', async () => {
  const apple = buildRoutes(versionDoc({}, { app: APP_ID }), buildDoc());
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  assert.match((await call('asc_set_version_build', { version_id: V, build_id: B, detach: true })).text, /not both/);
  assert.match((await call('asc_set_version_build', { version_id: V })).text, /Pass build_id to attach a build, or detach: true/);
  assert.equal(apple.apiCalls().length, 0);

  const res = await call('asc_set_version_build', { version_id: V, detach: true });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Removed the build from version 1\.8\.0 \(IOS\)/);
  assert.deepEqual(apple.calls('PATCH', /appStoreVersions/)[0].json.data.relationships, { build: { data: null } });
  assert.equal(apple.calls('GET', /builds/).length, 0, 'a build being removed is never read');
  await close();
});

test('asc_set_version_build reports every problem at once and changes nothing', async () => {
  const cases: Array<[string, unknown, unknown, RegExp]> = [
    ['all at once', versionDoc({ appStoreState: 'READY_FOR_SALE' }, { app: APP_ID }), buildDoc({ processingState: 'PROCESSING', expired: true }), /READY_FOR_SALE.*still PROCESSING.*expired/],
    ['another app', versionDoc({}, { app: APP_ID }), buildDoc({}, {}, '9999999999'), /the build belongs to app 9999999999, but the version belongs to app 1234567890/],
    ['another platform', versionDoc({}, { app: APP_ID }), buildDoc({}, { platform: 'MAC_OS' }), /the build is for MAC_OS, but the version is for IOS/],
    ['another version number', versionDoc({}, { app: APP_ID }), buildDoc({}, { version: '1.7.1' }), /the build is for version 1\.7\.1, but this App Store version is 1\.8\.0/],
    ['an invalid build', versionDoc({}, { app: APP_ID }), buildDoc({ processingState: 'INVALID' }), /the build is INVALID, not VALID/],
  ];
  for (const [label, version, build, expected] of cases) {
    const apple = buildRoutes(version, build);
    const { call, close } = await connect({ fetchImpl: apple.fetch });
    const res = await call('asc_set_version_build', { version_id: V, build_id: B });
    assert.equal(res.isError, true, label);
    assert.match(res.text, expected, label);
    assert.match(res.text, /Nothing was changed/, label);
    assert.equal(apple.writes().length, 0, label);
    await close();
  }

  // A version App Review rejected can take a new build (the web UI allows it too).
  for (const state of ['DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY']) {
    const apple = buildRoutes(versionDoc({ appStoreState: state }, { app: APP_ID }), buildDoc());
    const { call, close } = await connect({ fetchImpl: apple.fetch });
    assert.equal((await call('asc_set_version_build', { version_id: V, build_id: B })).isError, false, state);
    assert.equal(apple.writes().length, 1, state);
    await close();
  }
});

// =============================================================================
// Releasing
// =============================================================================

const releaseRoute = { 'POST /v1/appStoreVersionReleaseRequests': () => json({ data: { type: 'appStoreVersionReleaseRequests', id: 'rel-1' } }, 201) };

test('asc_release_version previews (build, phased release) until confirmed, then requests the release', async () => {
  const apple = withVersion(versionDoc({ appStoreState: 'PENDING_DEVELOPER_RELEASE' }, { build: BUILD_ATTRS, phased: { phasedReleaseState: 'INACTIVE' } }), releaseRoute);
  const { call, close } = await connect({ fetchImpl: apple.fetch });

  const preview = await call('asc_release_version', { version_id: V });
  assert.equal(preview.isError, false, preview.text);
  assert.match(preview.text, /Preview only: nothing changed/);
  assert.match(preview.text, /Release version 1\.8\.0 \(IOS\) to the App Store/);
  assert.match(preview.text, /Build that ships:\*\* 192, uploaded 2026-11-19 08:00 UTC/);
  assert.match(preview.text, /Phased release:\*\* set up \(INACTIVE\): automatic updates go out over 7 days/);
  assert.match(preview.text, /can't be undone/);
  assert.equal(apple.writes().length, 0, 'a preview sends nothing');
  assert.deepEqual(apple.calls('GET', /appStoreVersions\/v1$/)[0].query.get('include')!.split(','), ['appStoreVersionPhasedRelease', 'build']);

  const res = await call('asc_release_version', { version_id: V, confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Release requested for version 1\.8\.0 \(IOS\)/);
  assert.deepEqual(apple.calls('POST', /appStoreVersionReleaseRequests$/)[0].json, {
    data: { type: 'appStoreVersionReleaseRequests', relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: V } } } },
  });
  await close();

  const unphased = withVersion(versionDoc({ appStoreState: 'PENDING_DEVELOPER_RELEASE' }), releaseRoute);
  const second = await connect({ fetchImpl: unphased.fetch });
  assert.match((await second.call('asc_release_version', { version_id: V })).text, /Phased release:\*\* none: every user with automatic updates gets it at once/);
  await second.close();
});

test('asc_release_version refuses versions that are not waiting for a manual release, even with confirm', async () => {
  const cases: Array<[string, RegExp]> = [
    ['READY_FOR_SALE', /already READY_FOR_SALE/],
    ['PENDING_APPLE_RELEASE', /nothing to release by hand/],
    ['WAITING_FOR_REVIEW', /only a version Apple has approved and left in PENDING_DEVELOPER_RELEASE/],
  ];
  for (const [state, expected] of cases) {
    const apple = withVersion(versionDoc({ appStoreState: state }), releaseRoute);
    const { call, close } = await connect({ fetchImpl: apple.fetch });
    const res = await call('asc_release_version', { version_id: V, confirm: true });
    assert.equal(res.isError, true, state);
    assert.match(res.text, expected, state);
    assert.equal(apple.writes().length, 0, state);
    await close();
  }
});

// =============================================================================
// Phased releases
// =============================================================================

const phasedPatch = { 'PATCH /v1/appStoreVersionPhasedReleases/pr1': echo('appStoreVersionPhasedReleases', 'pr1', { currentDayNumber: 3 }) };

test('asc_get_phased_release shows today\'s share of the 7-day schedule, or that there is none', async () => {
  const apple = withVersion(versionDoc({ versionString: '1.3.1', appStoreState: 'READY_FOR_SALE' }, { phased: { phasedReleaseState: 'ACTIVE', currentDayNumber: 4, startDate: '2026-11-01T00:00:00Z', totalPauseDuration: 0 } }));
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_phased_release', { version_id: V });
  assert.match(md.text, /### Phased release of version 1\.3\.1 \(IOS\)/);
  assert.match(md.text, /Phased release:\*\* ACTIVE \(day 4 of 7: offered to 10% of users with automatic updates\)/);
  assert.match(md.text, /OFFERED/);
  assert.equal(apple.calls('GET', /appStoreVersions\/v1$/)[0].query.get('include'), 'appStoreVersionPhasedRelease');
  const js = await call('asc_get_phased_release', { version_id: V, response_format: 'json' });
  assert.equal(js.json.phased_release.rolloutPercent, 10);
  assert.equal(js.json.phased_release.id, 'pr1');
  await close();

  const none = withVersion(versionDoc({ appStoreState: 'PENDING_DEVELOPER_RELEASE' }));
  const second = await connect({ fetchImpl: none.fetch });
  const nothing = await second.call('asc_get_phased_release', { version_id: V, response_format: 'json' });
  assert.equal(nothing.isError, false);
  assert.equal(nothing.json.phased_release, null);
  assert.match(nothing.json.note, /offered to every user at once/);
  await second.close();
});

test('asc_create_phased_release sets one up INACTIVE, but not on a released version or twice', async () => {
  const created = { 'POST /v1/appStoreVersionPhasedReleases': () => json({ data: { type: 'appStoreVersionPhasedReleases', id: 'pr1', attributes: { phasedReleaseState: 'INACTIVE' } } }, 201) };
  const apple = withVersion(versionDoc({ appStoreState: 'PENDING_DEVELOPER_RELEASE' }), created);
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const res = await call('asc_create_phased_release', { version_id: V });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /will roll out as a phased release\. Set up but not started/);
  assert.deepEqual(apple.calls('POST', /appStoreVersionPhasedReleases$/)[0].json, {
    data: {
      type: 'appStoreVersionPhasedReleases',
      attributes: { phasedReleaseState: 'INACTIVE' },
      relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: V } } },
    },
  });
  await close();

  const released = withVersion(versionDoc({ appStoreState: 'READY_FOR_SALE' }), created);
  const second = await connect({ fetchImpl: released.fetch });
  assert.match((await second.call('asc_create_phased_release', { version_id: V })).text, /it is READY_FOR_SALE, already released/);
  assert.equal(released.writes().length, 0);
  await second.close();

  const twice = withVersion(versionDoc({ appStoreState: 'PENDING_DEVELOPER_RELEASE' }, { phased: { phasedReleaseState: 'INACTIVE' } }), created);
  const third = await connect({ fetchImpl: twice.fetch });
  assert.match((await third.call('asc_create_phased_release', { version_id: V })).text, /already has a phased release \(INACTIVE\)/);
  assert.equal(twice.writes().length, 0);
  await third.close();
});

test('asc_update_phased_release pauses and resumes, and refuses moves that make no sense', async () => {
  const moves: Array<[string, string, string]> = [
    ['PAUSE', 'ACTIVE', 'PAUSED'],
    ['RESUME', 'PAUSED', 'ACTIVE'],
  ];
  for (const [action, from, to] of moves) {
    const apple = withVersion(versionDoc({ appStoreState: 'READY_FOR_SALE' }, { phased: { phasedReleaseState: from, currentDayNumber: 3 } }), phasedPatch);
    const { call, close } = await connect({ fetchImpl: apple.fetch });
    const res = await call('asc_update_phased_release', { version_id: V, action });
    assert.equal(res.isError, false, res.text);
    assert.match(res.text, new RegExp(`is now ${to} \\(was ${from}\\)`));
    const patch = apple.calls('PATCH', /appStoreVersionPhasedReleases/)[0];
    assert.equal(patch.path, '/v1/appStoreVersionPhasedReleases/pr1');
    assert.deepEqual(patch.json, { data: { type: 'appStoreVersionPhasedReleases', id: 'pr1', attributes: { phasedReleaseState: to } } });
    if (action === 'PAUSE') assert.match(res.text, /people who already have the version keep it.*update by hand/);
    await close();
  }

  const refusals: Array<[string, Record<string, unknown> | undefined, string, RegExp]> = [
    ['not started yet', { phasedReleaseState: 'INACTIVE' }, 'PAUSE', /it is INACTIVE, and PAUSE only applies to ACTIVE/],
    ['finished', { phasedReleaseState: 'COMPLETE' }, 'RESUME', /it is COMPLETE, and RESUME only applies to PAUSED/],
    ['no phased release', undefined, 'PAUSE', /has no phased release.*asc_create_phased_release/],
  ];
  for (const [label, phased, action, expected] of refusals) {
    const apple = withVersion(versionDoc({ appStoreState: 'READY_FOR_SALE' }, { phased }), phasedPatch);
    const { call, close } = await connect({ fetchImpl: apple.fetch });
    const res = await call('asc_update_phased_release', { version_id: V, action });
    assert.equal(res.isError, true, label);
    assert.match(res.text, expected, label);
    assert.equal(apple.writes().length, 0, label);
    await close();
  }

  const already = withVersion(versionDoc({ appStoreState: 'READY_FOR_SALE' }, { phased: { phasedReleaseState: 'PAUSED' } }), phasedPatch);
  const { call, close } = await connect({ fetchImpl: already.fetch });
  const same = await call('asc_update_phased_release', { version_id: V, action: 'PAUSE' });
  assert.equal(same.isError, false);
  assert.match(same.text, /already PAUSED: nothing was changed/);
  assert.equal(already.writes().length, 0);
  await close();
});

test('asc_release_to_all_users previews until confirmed, then completes the phased release', async () => {
  const apple = withVersion(versionDoc({ appStoreState: 'READY_FOR_SALE' }, { phased: { phasedReleaseState: 'ACTIVE', currentDayNumber: 3 } }), phasedPatch);
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const preview = await call('asc_release_to_all_users', { version_id: V });
  assert.equal(preview.isError, false, preview.text);
  assert.match(preview.text, /Preview only: nothing changed/);
  assert.match(preview.text, /day 3 of 7: offered to 5% of users with automatic updates/);
  assert.equal(apple.writes().length, 0, 'a preview sends nothing');

  const res = await call('asc_release_to_all_users', { version_id: V, confirm: true });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /now offered to every user with automatic updates \(the phased release was ACTIVE, now COMPLETE\)/);
  assert.deepEqual(apple.calls('PATCH', /appStoreVersionPhasedReleases\/pr1$/)[0].json, {
    data: { type: 'appStoreVersionPhasedReleases', id: 'pr1', attributes: { phasedReleaseState: 'COMPLETE' } },
  });
  await close();

  const paused = withVersion(versionDoc({ appStoreState: 'READY_FOR_SALE' }, { phased: { phasedReleaseState: 'PAUSED', currentDayNumber: 5 } }), phasedPatch);
  const second = await connect({ fetchImpl: paused.fetch });
  assert.equal((await second.call('asc_release_to_all_users', { version_id: V, confirm: true })).isError, false, 'a paused rollout can be completed');
  assert.equal(paused.writes().length, 1);
  await second.close();

  const cases: Array<[Record<string, unknown> | undefined, boolean, RegExp]> = [
    [{ phasedReleaseState: 'INACTIVE' }, true, /its phased release is INACTIVE, not ACTIVE or PAUSED/],
    [{ phasedReleaseState: 'COMPLETE' }, false, /already COMPLETE: everyone has been offered it/],
    [undefined, true, /has no phased release/],
  ];
  for (const [phased, isError, expected] of cases) {
    const fake = withVersion(versionDoc({ appStoreState: 'PENDING_DEVELOPER_RELEASE' }, { phased }), phasedPatch);
    const third = await connect({ fetchImpl: fake.fetch });
    const res3 = await third.call('asc_release_to_all_users', { version_id: V, confirm: true });
    assert.equal(res3.isError, isError, String(expected));
    assert.match(res3.text, expected);
    assert.equal(fake.writes().length, 0);
    await third.close();
  }
});

test('without writes, only the version reads are listed', async () => {
  const { client, close } = await connect({ connection: { credentials: CREDENTIALS, allowWrites: false } });
  const names = (await client.listTools()).tools.map(t => t.name).filter(n => /version|phased|release_to/.test(n));
  for (const read of ['asc_list_versions', 'asc_get_version', 'asc_list_version_localizations', 'asc_get_version_localization', 'asc_get_phased_release']) {
    assert.ok(names.includes(read), read);
  }
  for (const write of ['asc_create_version', 'asc_update_version', 'asc_set_version_build', 'asc_release_version', 'asc_update_phased_release', 'asc_release_to_all_users']) {
    assert.ok(!names.includes(write), write);
  }
  await close();
});
