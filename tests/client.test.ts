/**
 * Client tests: the host allowlist, path encoding, retries (only for requests
 * that are safe to repeat), paging without fetching Apple's URLs, limits,
 * reports and error messages, against a fake App Store Connect.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { credentialsFromFields, TokenProvider } from '../src/apple/auth.js';
import { AscClient, assertAllowedUrl, seg } from '../src/apple/client.js';
import { AscError, hasAppleError } from '../src/apple/errors.js';
import { APP_ID, appleError, CREDENTIALS, empty, fakeApple, gzipFile, json, text } from './helpers.js';

function client(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof AscClient>[0]> = {}) {
  return new AscClient({
    tokens: new TokenProvider(credentialsFromFields(CREDENTIALS)!),
    account: 'test key',
    credentialHint: 'Fix the connection.',
    fetchImpl,
    retryDelayMs: 0,
    ...extra,
  });
}

const timeout = () => {
  throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
};

test('every API call carries a fresh ES256 token, and only to api.appstoreconnect.apple.com', async () => {
  const apple = fakeApple();
  const c = client(apple.fetch);
  const doc = await c.get('/v1/apps');
  assert.equal((doc.data as unknown[]).length, 2);
  const call = apple.apiCalls()[0];
  assert.match(call.headers.authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(call.headers.accept, 'application/json');
  assert.match(call.headers['user-agent'], /^mcp-appstoreconnect\//);

  assert.throws(() => assertAllowedUrl(new URL('https://evil.example.com/v1/apps')), /not on the allowlist/);
  assert.throws(() => assertAllowedUrl(new URL('http://api.appstoreconnect.apple.com/v1/apps')), /not on the allowlist/);
  assert.throws(() => assertAllowedUrl(new URL('https://api.appstoreconnect.apple.com:8443/v1/apps')), /not on the allowlist/);
  assert.throws(() => assertAllowedUrl(new URL('https://user:pw@api.appstoreconnect.apple.com/v1/apps')), /not on the allowlist/);
});

test('IDs are encoded as one path segment, and only API paths are accepted', () => {
  assert.equal(seg('a/b?c#d'), 'a%2Fb%3Fc%23d');
  assert.equal(seg('../../users'), '..%2F..%2Fusers');
  assert.throws(() => seg('..'), /Invalid value/);
  assert.throws(() => seg(''), /Invalid value/);
  const c = client(fakeApple().fetch);
  for (const bad of ['https://evil.example.com/v1/apps', '//evil.example.com/v1/apps', '/v1/apps/../users', '/v1/apps?x=1', 'v1/apps', '/apps', '/v1/apps#x']) {
    assert.throws(() => c.buildUrl(bad), /Refusing request path/, bad);
  }
  // JSON:API lists are comma-separated; empty values are left out.
  const url = c.buildUrl(`/v1/apps/${seg(APP_ID)}/appStoreVersions`, { 'filter[platform]': ['IOS', 'MAC_OS'], 'filter[x]': undefined, limit: 5 });
  assert.equal(url.searchParams.get('filter[platform]'), 'IOS,MAC_OS');
  assert.equal(url.searchParams.has('filter[x]'), false);
});

test('reads and deletes are retried on 5xx and network errors; POST and PATCH writes never are', async () => {
  let reads = 0;
  const flaky = fakeApple({ 'GET /v1/builds': () => (++reads < 3 ? appleError(503, 'UNAVAILABLE', 'Service unavailable') : json({ data: [] })) });
  assert.deepEqual(await client(flaky.fetch).get('/v1/builds'), { data: [] });
  assert.equal(reads, 3);

  let dropped = 0;
  const droppedRead = fakeApple({ 'GET /v1/builds': () => (++dropped < 2 ? timeout() : json({ data: [] })) });
  await client(droppedRead.fetch).get('/v1/builds');
  assert.equal(dropped, 2, 'a GET that timed out is tried again');

  let posts = 0;
  const failingPost = fakeApple({ 'POST /v1/appStoreVersions': () => (posts++, appleError(503, 'UNAVAILABLE', 'Service unavailable')) });
  await assert.rejects(
    client(failingPost.fetch).request('POST', '/v1/appStoreVersions', { body: { data: {} } }),
    (e: Error) => e instanceof AscError && e.kind === 'outcome_unknown' && /may or may not have been made/.test(e.message),
  );
  assert.equal(posts, 1, 'a POST is not retried after a server error');

  let patches = 0;
  const hangingPatch = fakeApple({ 'PATCH /v1/appStoreVersions/v1': () => (patches++, timeout()) });
  await assert.rejects(
    client(hangingPatch.fetch).request('PATCH', '/v1/appStoreVersions/v1', { body: { data: {} } }),
    (e: Error) => e instanceof AscError && e.kind === 'outcome_unknown',
  );
  assert.equal(patches, 1, 'a PATCH is not retried after a timeout');

  let limited = 0;
  const rateLimited = fakeApple({ 'POST /v1/customerReviewResponses': () => (++limited < 2 ? appleError(429, 'RATE_LIMIT_EXCEEDED', 'Too many requests') : json({ data: { type: 'customerReviewResponses', id: 'r1' } })) });
  await client(rateLimited.fetch).request('POST', '/v1/customerReviewResponses', { body: { data: {} } });
  assert.equal(limited, 2, 'Apple refused the first try before doing anything, so even a POST is retried');
});

test('a long Retry-After is reported instead of waited for', async () => {
  let attempts = 0;
  const apple = fakeApple({ 'GET /v1/apps/1/builds': () => (attempts++, json({ errors: [{ status: '429', code: 'RATE_LIMIT_EXCEEDED', detail: 'Rate limit' }] }, 429, { 'retry-after': '3600' })) });
  await assert.rejects(client(apple.fetch).get('/v1/apps/1/builds'), (e: Error) => e instanceof AscError && e.kind === 'quota');
  assert.equal(attempts, 1);
});

test('a DELETE retried after an unclear failure treats "not found" as already deleted', async () => {
  let attempts = 0;
  const apple = fakeApple({
    'DELETE /v1/appScreenshots/s1': () => {
      attempts++;
      if (attempts === 1) throw Object.assign(new TypeError('fetch failed'), { cause: 'socket hang up' });
      return appleError(404, 'NOT_FOUND', 'There is no resource of type appScreenshots with id s1');
    },
  });
  assert.equal(await client(apple.fetch).request('DELETE', '/v1/appScreenshots/s1'), undefined);
  assert.equal(attempts, 2);
  const plain = fakeApple({ 'DELETE /v1/appScreenshots/s1': () => appleError(404, 'NOT_FOUND', 'No such screenshot') });
  await assert.rejects(client(plain.fetch).request('DELETE', '/v1/appScreenshots/s1'), (e: Error) => e instanceof AscError && e.kind === 'not_found');
  const deleted = fakeApple({ 'DELETE /v1/appScreenshots/s1': () => empty() });
  assert.equal(await client(deleted.fetch).request('DELETE', '/v1/appScreenshots/s1'), undefined);
});

test('paging rebuilds the next request from the cursor and never fetches Apple\'s next URL', async () => {
  const apple = fakeApple({
    'GET /v1/apps/1/builds': req =>
      req.query.get('cursor')
        ? json({ data: [{ type: 'builds', id: 'b3' }], meta: { paging: { total: 3, limit: 2 } } })
        : json({
            data: [{ type: 'builds', id: 'b1' }, { type: 'builds', id: 'b2' }],
            // A tampered next link: only its cursor may be used.
            links: { next: 'https://evil.example.com/v1/apps/1/builds?cursor=Mg.AB&limit=2' },
            meta: { paging: { total: 3, limit: 2 } },
          }),
  });
  const c = client(apple.fetch);
  const first = await c.page('/v1/apps/1/builds', {}, { limit: 2 });
  assert.equal(first.items.length, 2);
  assert.equal(first.total, 3);
  assert.equal(first.nextCursor, 'Mg.AB');
  const second = await c.page('/v1/apps/1/builds', {}, { limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.items.map(i => i.id), ['b3']);
  assert.ok(apple.requests.every(r => r.host === 'api.appstoreconnect.apple.com'));
  assert.equal(apple.requests[1].query.get('cursor'), 'Mg.AB');

  const all = await c.all('/v1/apps/1/builds');
  assert.deepEqual(all.items.map(i => i.id), ['b1', 'b2', 'b3']);
  assert.equal(all.truncated, false);
  const capped = await c.all('/v1/apps/1/builds', {}, 1);
  assert.equal(capped.truncated, true);
});

test('errors explain the fix: bad key, missing role, missing agreement, refused submission', async () => {
  const badKey = fakeApple({ 'GET /v1/apps': () => appleError(401, 'NOT_AUTHORIZED', 'Authentication credentials are missing or invalid.') });
  await assert.rejects(client(badKey.fetch).get('/v1/apps'), (e: Error) => e instanceof AscError && e.kind === 'auth' && /Issuer ID, Key ID and private key/.test(e.message) && /Fix the connection/.test(e.message));

  const role = fakeApple({ 'GET /v1/users': () => appleError(403, 'FORBIDDEN_ERROR', 'The API key in use does not allow this request') });
  await assert.rejects(client(role.fetch).get('/v1/users'), (e: Error) => e instanceof AscError && e.kind === 'permission' && /role/.test(e.message));

  const agreement = fakeApple({ 'GET /v1/salesReports': () => appleError(403, 'FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED', 'A required agreement is missing or has expired.') });
  await assert.rejects(client(agreement.fetch).get('/v1/salesReports'), /agreement is missing or expired.*Business/);

  const refused = fakeApple({
    'POST /v1/reviewSubmissionItems': () =>
      json(
        {
          errors: [
            {
              status: '409',
              code: 'STATE_ERROR.ENTITY_STATE_INVALID',
              title: 'appStoreVersions is not in valid state.',
              detail: 'This resource cannot be reviewed, please check associated errors to see why.',
              meta: {
                associatedErrors: {
                  '/v1/appInfos/info-1': [{ code: 'ENTITY_ERROR.ATTRIBUTE.REQUIRED', detail: 'You must provide a value for the attribute primaryCategory.' }],
                  '/v1/builds/b1': [{ code: 'ENTITY_ERROR.ATTRIBUTE.REQUIRED', detail: 'usesNonExemptEncryption is required.' }],
                },
              },
            },
          ],
        },
        409,
      ),
  });
  await assert.rejects(client(refused.fetch).request('POST', '/v1/reviewSubmissionItems', { body: { data: {} } }), (e: Error) => {
    assert.ok(e instanceof AscError && e.kind === 'conflict');
    assert.match(e.message, /primaryCategory/);
    assert.match(e.message, /usesNonExemptEncryption/);
    assert.ok(hasAppleError(e, 'STATE_ERROR.'));
    assert.ok(hasAppleError(e, 'STATE_ERROR.ENTITY_STATE_INVALID', /associated errors/));
    assert.ok(!hasAppleError(e, 'ENTITY_ERROR.'));
    return true;
  });
});

test('responses over the size limit are refused; invalid JSON is reported', async () => {
  const big = fakeApple({ 'GET /v1/builds': () => json({ data: Array.from({ length: 500 }, (_, i) => ({ type: 'builds', id: `b${i}` })) }) });
  await assert.rejects(client(big.fetch, { maxResponseBytes: 1000 }).get('/v1/builds'), /larger than/);
  const broken = fakeApple({ 'GET /v1/builds': () => text('<html>oops</html>', 200, 'text/html') });
  await assert.rejects(client(broken.fetch).get('/v1/builds'), /not valid JSON/);
});

test('reports are downloaded as gzip TSV and returned as text, within a size cap', async () => {
  const tsv = 'Provider\tSKU\tUnits\nAPPLE\tEXAMPLE\t3\n';
  const apple = fakeApple({ 'GET /v1/salesReports': () => new Response(gzipSync(tsv), { status: 200, headers: { 'content-type': 'application/a-gzip' } }) });
  const c = client(apple.fetch);
  assert.equal(await c.downloadReport('/v1/salesReports', { 'filter[vendorNumber]': '85012345' }), tsv);
  assert.equal(apple.apiCalls()[0].headers.accept, 'application/a-gzip');

  const huge = fakeApple({ 'GET /v1/salesReports': () => new Response(gzipSync('x'.repeat(5000)), { status: 200 }) });
  await assert.rejects(client(huge.fetch, { maxReportBytes: 1000 }).downloadReport('/v1/salesReports', {}), /larger than this server's/);
});

test('an endpoint with its own JSON media type can ask for it; non-JSON types are refused', async () => {
  const apple = fakeApple({ 'GET /v1/diagnosticSignatures/s1/logs': () => json({ productData: [] }) });
  const c = client(apple.fetch);
  assert.deepEqual(await c.request('GET', '/v1/diagnosticSignatures/s1/logs', { accept: 'application/vnd.apple.diagnostic-logs+json' }), { productData: [] });
  assert.equal(apple.apiCalls()[0].headers.accept, 'application/vnd.apple.diagnostic-logs+json');
  await assert.rejects(c.request('GET', '/v1/apps', { accept: 'text/html' }), /only JSON answers are read/);
  assert.equal(apple.apiCalls().length, 1, 'nothing is sent for a refused media type');
});

test('report files come only from Apple-issued links on Apple\'s hosts or S3 buckets, without the token', async () => {
  const csv = 'Date,Event,Counts\n2026-12-01,Impression,10\n';
  let flaky = 0;
  const apple = fakeApple({
    'GET https://asp-us-west-2.s3.amazonaws.com/seg/1.csv.gz': () => gzipFile(csv),
    'GET https://asp-eu-west-1.s3.eu-west-1.amazonaws.com/seg/2.csv': () => text(csv),
    'GET https://analytics-files.apple.com/seg/3.gz': () => gzipFile(csv),
    'GET https://asp-us-west-2.s3.amazonaws.com/seg/flaky': () => (++flaky < 2 ? text('<Error>SlowDown</Error>', 503, 'application/xml') : gzipFile(csv)),
  });
  const c = client(apple.fetch);
  assert.equal(await c.downloadSignedFile('https://asp-us-west-2.s3.amazonaws.com/seg/1.csv.gz?X-Amz-Signature=abc&X-Amz-Expires=300'), csv, 'gzip is unpacked');
  assert.equal(await c.downloadSignedFile('https://asp-eu-west-1.s3.eu-west-1.amazonaws.com/seg/2.csv?X-Amz-Signature=abc'), csv, 'a plain file is returned as is');
  assert.equal(await c.downloadSignedFile('https://analytics-files.apple.com/seg/3.gz'), csv);
  assert.equal(await c.downloadSignedFile('https://asp-us-west-2.s3.amazonaws.com/seg/flaky'), csv);
  assert.equal(flaky, 2, 'a download changes nothing, so a server error is retried');
  assert.equal(apple.downloads().length, 5);
  assert.ok(apple.downloads().every(r => r.headers.authorization === undefined), 'the token never goes to a file host');
  assert.equal(apple.apiCalls().length, 0);

  // Anything but https on Apple's hosts or Apple's asp-<region> buckets is refused before any request.
  for (const bad of [
    'http://asp-us-west-2.s3.amazonaws.com/seg/1.csv.gz',
    'https://evil.example.com/seg/1.csv.gz',
    'https://asp-us-west-2.s3.amazonaws.com.evil.com/seg/1.csv.gz',
    'https://someone-elses-bucket.s3.amazonaws.com/seg/1.csv.gz',
    'https://s3.amazonaws.com/asp-us-west-2/seg/1.csv.gz',
    'https://evilapple.com/seg/1.csv.gz',
    'https://apple.com.evil.com/seg/1.csv.gz',
    'https://asp-us-west-2.s3.amazonaws.com:8443/seg/1.csv.gz',
    'https://user:pw@asp-us-west-2.s3.amazonaws.com/seg/1.csv.gz',
    'not a link',
  ]) {
    await assert.rejects(c.downloadSignedFile(bad), (e: Error) => e instanceof AscError && /Refusing to download|not a valid web address/.test(e.message) && !e.message.includes('/seg/'), bad);
  }
  assert.equal(apple.downloads().length, 5, 'nothing was requested for a refused link');
});

test('an expired report link is explained, not retried, and its signature never appears in messages', async () => {
  const apple = fakeApple();
  await assert.rejects(client(apple.fetch).downloadSignedFile('https://asp-us-west-2.s3.amazonaws.com/seg/old.gz?X-Amz-Signature=secret-sig'), (e: Error) => {
    assert.ok(e instanceof AscError);
    assert.match(e.message, /expire within minutes/);
    assert.ok(!e.message.includes('secret-sig'));
    return true;
  });
  assert.equal(apple.downloads().length, 1, 'a refused link is not tried again');

  const huge = fakeApple({ 'GET https://asp-us-west-2.s3.amazonaws.com/seg/big.gz': () => gzipFile('x'.repeat(5000)) });
  await assert.rejects(client(huge.fetch, { maxReportBytes: 1000 }).downloadSignedFile('https://asp-us-west-2.s3.amazonaws.com/seg/big.gz'), /larger than this server's/);
});

test('the public rating lookup sends no token and only takes a numeric ID and a country', async () => {
  const apple = fakeApple({ 'GET /lookup': () => json({ resultCount: 1, results: [{ averageUserRating: 4.5, userRatingCount: 120 }] }) });
  const c = client(apple.fetch);
  const result = (await c.lookupApp(APP_ID, 'MY')) as { results: Array<{ averageUserRating: number }> };
  assert.equal(result.results[0].averageUserRating, 4.5);
  const call = apple.requests[0];
  assert.equal(call.host, 'itunes.apple.com');
  assert.equal(call.headers.authorization, undefined, 'the token never goes to the public host');
  assert.equal(call.query.get('id'), APP_ID);
  assert.equal(call.query.get('country'), 'my');
  await assert.rejects(c.lookupApp('com.example.app', 'us'), /numeric Apple ID/);
  await assert.rejects(c.lookupApp(APP_ID, 'usa'), /two-letter country code/);
});
