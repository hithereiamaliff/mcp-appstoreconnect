/**
 * Tool tests: catalogue rules for every tool, write gating, the confirm guard,
 * and behaviour of the connection and app tools against a fake App Store Connect.
 * (Each other tool group has its own tests/tools-<group>.test.ts.)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_TOOLS, selectTools } from '../src/index.js';
import { APP_ID, appleError, BUNDLE_ID, connect, CREDENTIALS, fakeApple, json, OTHER_APP_ID, resource, TEST_KEY_ID } from './helpers.js';

const READ_VERBS = ['hello', 'list', 'get'];
const WRITE_VERBS = [
  'create',
  'update',
  'delete',
  'set',
  'submit',
  'release',
  'cancel',
  'reply',
  'invite',
  'add',
  'remove',
  'enable',
  'disable',
  'register',
  'revoke',
  'reorder',
  'apply',
  'expire',
];

/** Parameters that hold a URL Apple stores (never fetched by this server). */
const STORED_URL_PARAMS = new Set([
  'subscription_status_url',
  'subscription_status_url_for_sandbox',
  'privacy_policy_url',
  'privacy_choices_url',
  'support_url',
  'marketing_url',
  'feedback_url',
  'developer_age_rating_info_url',
]);

// =============================================================================
// Catalogue rules
// =============================================================================

test('every tool is prefixed, unique, documented and annotated', () => {
  const names = new Set<string>();
  for (const tool of ALL_TOOLS) {
    assert.match(tool.name, /^asc_[a-z_]+$/, tool.name);
    assert.ok(!names.has(tool.name), `duplicate ${tool.name}`);
    names.add(tool.name);
    assert.ok(tool.title && tool.title.length <= 60, `${tool.name} needs a short title`);
    assert.ok(tool.description.length >= 60, `${tool.name} needs a fuller description`);
    assert.ok(tool.description.length <= 800, `${tool.name} description is too long (${tool.description.length})`);
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
      assert.equal(typeof tool.annotations[hint], 'boolean', `${tool.name} missing ${hint}`);
    }
    if (tool.annotations.readOnlyHint) assert.equal(tool.annotations.destructiveHint, false, `${tool.name} is read-only AND destructive`);
  }
});

test('read tools look like reads and write tools are never marked read-only', () => {
  for (const tool of ALL_TOOLS) {
    const verb = tool.name.replace(/^asc_/, '').split('_')[0];
    if (WRITE_VERBS.includes(verb)) assert.equal(tool.annotations.readOnlyHint, false, `${tool.name} writes but is marked read-only`);
    else if (READ_VERBS.includes(verb)) assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} reads but is not marked read-only`);
    else assert.fail(`${tool.name}: unknown verb "${verb}"`);
  }
  for (const tool of ALL_TOOLS.filter(t => /^asc_(delete|revoke|submit|release|cancel)_/.test(t.name))) {
    assert.equal(tool.annotations.destructiveHint, true, `${tool.name} must be marked destructive`);
  }
});

test('every destructive tool (sends to Apple or customers, or can\'t be undone) previews unless confirm is true', () => {
  for (const tool of ALL_TOOLS) {
    const destructive = tool.annotations.destructiveHint === true && tool.annotations.idempotentHint === false;
    assert.equal('confirm' in tool.inputSchema, destructive, `${tool.name}: confirm must be offered exactly by the destructive tools`);
  }
});

test('the catalogue: 121 tools, 64 read-only, and exactly these 27 confirm-guarded ones', () => {
  assert.equal(ALL_TOOLS.length, 121);
  assert.equal(selectTools(false).length, 64);
  const destructive = ALL_TOOLS.filter(t => t.annotations.destructiveHint && !t.annotations.idempotentHint).map(t => t.name).sort();
  assert.deepEqual(destructive, [
    'asc_apply_treatment',
    'asc_cancel_review_submission',
    'asc_delete_experiment',
    'asc_delete_iap_localization',
    'asc_delete_iap_review_screenshot',
    'asc_delete_library_asset',
    'asc_delete_placement',
    'asc_delete_preview',
    'asc_delete_preview_set',
    'asc_delete_review_response',
    'asc_delete_screenshot',
    'asc_delete_screenshot_set',
    'asc_disable_capability',
    'asc_enable_iap_family_sharing',
    'asc_release_to_all_users',
    'asc_release_version',
    'asc_remove_submission_items',
    'asc_remove_version_from_submission',
    'asc_reply_to_review',
    'asc_revoke_certificate',
    'asc_set_app_price',
    'asc_set_iap_availability',
    'asc_set_in_app_purchase_price',
    'asc_submit_in_app_purchase_for_review',
    'asc_submit_items_for_review',
    'asc_submit_version_for_review',
    'asc_update_experiment',
  ]);
});

test('every asc_ tool named in the code and the docs exists (no stale references)', () => {
  const names = new Set(ALL_TOOLS.map(t => t.name));
  // The key-service credential fields share the prefix but are not tools.
  const fields = new Set(['asc_issuer_id', 'asc_key_id', 'asc_private_key', 'asc_default_app', 'asc_vendor_number', 'asc_allow_writes']);
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const files = [
    ...readdirSync(path.join(root, 'src'), { recursive: true }).map(f => path.join('src', String(f))).filter(f => f.endsWith('.ts')),
    ...['README.md', 'AGENTS.md', 'CHANGELOG.md', path.join('deploy', 'DEPLOYMENT.md'), path.join('scripts', 'smoke-test.mjs')].filter(f => existsSync(path.join(root, f))),
  ];
  const stale: string[] = [];
  for (const file of files) {
    for (const match of readFileSync(path.join(root, file), 'utf8').matchAll(/\basc_[a-z_]+\b/g)) {
      if (!names.has(match[0]) && !fields.has(match[0])) stale.push(`${file}: ${match[0]}`);
    }
  }
  assert.deepEqual(stale, []);
});

test('no tool takes a file path, or a URL to fetch (the server never touches local files or user URLs)', () => {
  for (const tool of ALL_TOOLS) {
    for (const param of Object.keys(tool.inputSchema)) {
      assert.ok(!/(^|_)(file|files|path|paths|dir|directory|save_path)$/.test(param), `${tool.name}.${param}`);
      if (/(^|_)url$/.test(param)) assert.ok(STORED_URL_PARAMS.has(param), `${tool.name}.${param}: only URLs Apple stores are allowed`);
    }
  }
});

test('write tools are only registered when the connection allows writes', async () => {
  const reads = selectTools(false);
  assert.ok(reads.length > 0 && reads.length < ALL_TOOLS.length);
  assert.ok(reads.every(t => t.annotations.readOnlyHint === true));
  const readOnly = await connect({ connection: { credentials: CREDENTIALS, allowWrites: false } });
  const names = (await readOnly.client.listTools()).tools.map(t => t.name);
  assert.equal(names.length, reads.length);
  assert.ok(names.includes('asc_list_apps'));
  assert.ok(!names.includes('asc_update_app'));
  await readOnly.close();
});

test('tool input schemas contain no $ref and every parameter is described', async () => {
  const { client, close } = await connect();
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, ALL_TOOLS.length);
  const undescribed: string[] = [];
  for (const tool of tools) {
    assert.ok(!JSON.stringify(tool.inputSchema).includes('"$ref"'), `${tool.name} schema contains $ref`);
    for (const [param, def] of Object.entries((tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>)) {
      if (!def.description) undescribed.push(`${tool.name}.${param}`);
    }
  }
  assert.deepEqual(undescribed, [], 'every parameter needs a description');
  await close();
});

// =============================================================================
// Connection and asc_hello
// =============================================================================

test('without credentials, hello explains the setup and other tools fail clearly', async () => {
  const { call, close } = await connect({ connection: { credentials: {} }, setupHint: 'Add a key in the portal.' });
  const hello = await call('asc_hello');
  assert.equal(hello.isError, false);
  assert.match(hello.text, /Signs in with:\*\* not configured/);
  assert.match(hello.text, /No App Store Connect API key is configured.*Add a key in the portal/);
  const list = await call('asc_list_apps');
  assert.equal(list.isError, true);
  assert.match(list.text, /No App Store Connect API key/);
  await close();
});

test('a broken key, a bad default app or a bad vendor number is reported, not a crash', async () => {
  const broken = await connect({ connection: { credentials: { ...CREDENTIALS, privateKey: 'nope' } } });
  const res = await broken.call('asc_list_apps');
  assert.equal(res.isError, true);
  assert.match(res.text, /private key could not be read/);
  await broken.close();

  const badDefault = await connect({ connection: { credentials: CREDENTIALS, defaultApp: 'not an app', vendorNumber: 'abc' } });
  const hello = await badDefault.call('asc_hello', { check_connection: false });
  assert.match(hello.text, /"not an app" is neither an Apple ID/);
  assert.match(hello.text, /vendor number "abc" is not a number/);
  assert.match((await badDefault.call('asc_get_app')).text, /app_id is required/);
  await badDefault.close();
});

test('hello signs in and lists the apps; a rejected key is explained', async () => {
  const apple = fakeApple();
  const { call, close } = await connect({ fetchImpl: apple.fetch, connection: { credentials: CREDENTIALS, defaultApp: BUNDLE_ID, vendorNumber: '85012345', allowWrites: true } });
  const res = await call('asc_hello');
  assert.match(res.text, new RegExp(`Signs in with:\\*\\* API key ${TEST_KEY_ID}`));
  assert.match(res.text, /Write tools:\*\* on/);
  assert.match(res.text, /Apple accepted the API key\. It can see 2 apps/);
  assert.match(res.text, /Example App `com\.example\.app` \(Apple ID 1234567890\)/);
  assert.match(res.text, /✅ Default app: Example App \(Apple ID 1234567890\)/);
  const quiet = await call('asc_hello', { check_connection: false });
  assert.ok(!quiet.text.includes('Connection check'));
  await close();

  const rejected = fakeApple({ 'GET /v1/apps': () => appleError(401, 'NOT_AUTHORIZED', 'Authentication credentials are missing or invalid.') });
  const second = await connect({ fetchImpl: rejected.fetch });
  assert.match((await second.call('asc_hello')).text, /❌ Apple did not accept the sign-in/);
  await second.close();
});

// =============================================================================
// Apps
// =============================================================================

const version = (id: string, versionString: string, state: string, platform = 'IOS', buildId?: string) =>
  resource('appStoreVersions', id, { versionString, platform, appStoreState: state, appVersionState: state, releaseType: 'MANUAL', createdDate: '2026-11-01T10:00:00Z' }, buildId ? { build: { type: 'builds', id: buildId } } : {});
const build = (id: string, number: string, minOsVersion = '16.0') => resource('builds', id, { version: number, minOsVersion, uploadedDate: '2026-10-30T08:00:00Z', processingState: 'VALID', iconAssetToken: { templateUrl: 'https://x' } });

/** Versions of the example app: 1.1 live (old 1.0 still READY_FOR_SALE), 1.2 in review. */
function versionsRoute() {
  return () =>
    json({
      data: [
        version('v10', '1.0', 'READY_FOR_SALE', 'IOS', 'b100'),
        version('v11', '1.1', 'READY_FOR_SALE', 'IOS', 'b110'),
        version('v12', '1.2', 'WAITING_FOR_REVIEW', 'IOS', 'b120'),
      ],
      included: [build('b100', '100', '15.0'), build('b110', '110'), build('b120', '120', '17.0')],
    });
}

test('asc_list_apps lists apps with their Apple IDs, in markdown or JSON, with paging', async () => {
  const apple = fakeApple();
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_apps');
  assert.match(md.text, /\| Example App \| com\.example\.app \| 1234567890 \| EXAMPLE \| en-US \| default \|/);
  const js = await call('asc_list_apps', { response_format: 'json', limit: 1 });
  assert.equal(js.json.count, 1);
  assert.equal(js.json.total, 2);
  assert.equal(js.json.next_page_token, '1');
  assert.deepEqual(js.json.apps[0], { id: APP_ID, name: 'Example App', bundleId: BUNDLE_ID, sku: 'EXAMPLE', primaryLocale: 'en-US' });
  const next = await call('asc_list_apps', { response_format: 'json', limit: 1, page_token: '1' });
  assert.equal(next.json.apps[0].id, OTHER_APP_ID);
  const filtered = await call('asc_list_apps', { response_format: 'json', bundle_id: 'com.example.other' });
  assert.equal(apple.calls('GET', /^\/v1\/apps$/).at(-1)!.query.get('filter[bundleId]'), 'com.example.other');
  assert.equal(filtered.json.apps.length, 1);
  await close();
});

test('asc_get_app shows the live build per platform and the version in progress; bundle IDs are resolved', async () => {
  const apple = fakeApple({ [`GET /v1/apps/${APP_ID}/appStoreVersions`]: versionsRoute() });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_app', { app_id: BUNDLE_ID });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /### Example App `com\.example\.app`/);
  assert.match(md.text, /\| IOS \| 1\.1 \| 110 \| 16\.0 \|/, 'the newest READY_FOR_SALE version is the live one');
  assert.ok(!/\| IOS \| 1\.0 \|/.test(md.text), 'older READY_FOR_SALE versions are not shown as live');
  assert.match(md.text, /1 older version still marked READY_FOR_SALE/);
  assert.match(md.text, /\| IOS \| 1\.2 \| WAITING_FOR_REVIEW \| MANUAL \| 120 \|/);
  const versionsCall = apple.calls('GET', /appStoreVersions$/)[0];
  assert.equal(versionsCall.query.get('include'), 'build');
  assert.match(versionsCall.query.get('filter[appStoreState]')!, /^READY_FOR_SALE,PREPARE_FOR_SUBMISSION,/);

  const js = await call('asc_get_app', { response_format: 'json' });
  assert.equal(js.json.id, APP_ID, 'defaults to the connection\'s app');
  assert.equal(js.json.live[0].build.version, '110');
  assert.equal(js.json.live[0].build.iconAssetToken, undefined, 'build noise is left out');
  assert.equal(js.json.in_progress[0].versionString, '1.2');

  assert.match((await call('asc_get_app', { app_id: 'com.nope.app' })).text, /No app with the bundle ID "com\.nope\.app"/);
  await close();
});

test('asc_list_live_versions covers every app and reports a failing app instead of dropping it', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/appStoreVersions`]: versionsRoute(),
    [`GET /v1/apps/${OTHER_APP_ID}/appStoreVersions`]: () => appleError(403, 'FORBIDDEN_ERROR', 'The API key in use does not allow this request'),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_live_versions', { include_in_progress: true });
  assert.match(md.text, /\| Example App \| com\.example\.app \| IOS \| 1\.1 \| 110 \| 16\.0 \|/);
  assert.match(md.text, /\| Example App \| com\.example\.app \| IOS \| 1\.2 \(waiting for review\) \| 120 \| 17\.0 \| 2026-10-30 08:00 UTC \|/, 'an in-progress build shows its upload date too');
  assert.match(md.text, /\| Other App \| com\.example\.other \|  \| error: Apple refused the request/);
  assert.match(md.text, /1 app could not be read/);
  const js = await call('asc_list_live_versions', { response_format: 'json', app_ids: [BUNDLE_ID] });
  assert.equal(js.json.count, 1);
  assert.equal(js.json.apps[0].live[0].versionString, '1.1');
  await close();
});

test('asc_update_app sends only the given fields and needs at least one', async () => {
  const apple = fakeApple({
    [`PATCH /v1/apps/${APP_ID}`]: req => json({ data: { type: 'apps', id: APP_ID, attributes: { name: 'Example App', ...req.json.data.attributes } } }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const nothing = await call('asc_update_app', {});
  assert.equal(nothing.isError, true);
  assert.match(nothing.text, /Nothing to change/);
  assert.equal(apple.writes().length, 0);

  const res = await call('asc_update_app', { content_rights_declaration: 'DOES_NOT_USE_THIRD_PARTY_CONTENT' });
  assert.equal(res.isError, false, res.text);
  assert.match(res.text, /Updated the settings of Example App/);
  const patch = apple.calls('PATCH', /^\/v1\/apps\//)[0];
  assert.deepEqual(patch.json, { data: { type: 'apps', id: APP_ID, attributes: { contentRightsDeclaration: 'DOES_NOT_USE_THIRD_PARTY_CONTENT' } } });

  const http = await call('asc_update_app', { subscription_status_url: 'http://example.com/hook' });
  assert.equal(http.isError, true, 'Apple only accepts https URLs');
  await close();
});
