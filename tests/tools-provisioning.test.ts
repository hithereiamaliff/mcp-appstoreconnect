/**
 * Provisioning and users tests: team members, bundle IDs and capabilities,
 * devices, certificates (no files; PEM inline; private keys refused), and the
 * confirm guard on disabling a capability and revoking a certificate.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { certificatePem } from '../src/tools/provisioning.js';
import { appleError, connect, empty, fakeApple, json, resource } from './helpers.js';

// A made-up base64 certificate body (long enough to wrap at 64 characters).
const CERT_B64 = Buffer.from('fake DER certificate bytes '.repeat(10)).toString('base64');
const CSR = ['-----BEGIN CERTIFICATE REQUEST-----', 'MIICijCCAXICAQAwRTELMAkGA1UEBhMCTVkxEzARBgNVBAgMClNvbWUtU3RhdGUx', 'ITAfBgNVBAoMGEludGVybmV0IFdpZGdpdHMgUHR5IEx0ZDCCASIwDQYJKoZIhvcN', '-----END CERTIFICATE REQUEST-----'].join('\n');
const bundle = (id: string, identifier: string, name = 'Example App') => resource('bundleIds', id, { name, identifier, platform: 'UNIVERSAL', seedId: 'ABCDE12345' });

// =============================================================================
// Users
// =============================================================================

test('asc_list_users lists team members with roles and filters by role or username', async () => {
  const apple = fakeApple({
    'GET /v1/users': () =>
      json({ data: [resource('users', 'u1', { firstName: 'Aliff', lastName: 'Example', username: 'aliff@example.com', roles: ['ADMIN', 'DEVELOPER'], allAppsVisible: true, provisioningAllowed: true })] }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_users', { roles: ['ADMIN', 'DEVELOPER'], username: 'aliff@example.com' });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /\| Aliff Example \| aliff@example\.com \| ADMIN, DEVELOPER \| yes \| yes \| u1 \|/);
  const req = apple.calls('GET', /^\/v1\/users$/)[0];
  assert.equal(req.query.get('filter[roles]'), 'ADMIN,DEVELOPER');
  assert.equal(req.query.get('filter[username]'), 'aliff@example.com');
  const js = await call('asc_list_users', { response_format: 'json' });
  assert.equal(js.json.users[0].username, 'aliff@example.com');
  assert.equal((await call('asc_list_users', { roles: ['admin'] })).isError, true, 'roles are upper-case codes');
  await close();
});

// =============================================================================
// Bundle IDs and capabilities
// =============================================================================

test('bundle IDs can be listed, and found by identifier or resource ID', async () => {
  const apple = fakeApple({
    'GET /v1/bundleIds': req => {
      const wanted = req.query.get('filter[identifier]');
      // Apple's identifier filter also matches longer identifiers: the tool must pick the exact one.
      const all = [bundle('bid1', 'com.example.app'), bundle('bid2', 'com.example.app.widget', 'Widget')];
      return json({ data: wanted ? all.filter(b => String(b.attributes.identifier).startsWith(wanted)) : all });
    },
    'GET /v1/bundleIds/bid2': () => json({ data: bundle('bid2', 'com.example.app.widget', 'Widget') }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const list = await call('asc_list_bundle_ids', { platform: 'UNIVERSAL' });
  assert.match(list.text, /\| Example App \| com\.example\.app \| UNIVERSAL \| ABCDE12345 \| bid1 \|/);
  assert.equal(apple.calls('GET', /^\/v1\/bundleIds$/)[0].query.get('filter[platform]'), 'UNIVERSAL');

  const byIdentifier = await call('asc_get_bundle_id', { bundle_id: 'com.example.app', response_format: 'json' });
  assert.equal(byIdentifier.json.id, 'bid1', 'the exact identifier, not the longer one');
  const byId = await call('asc_get_bundle_id', { bundle_id: 'bid2' });
  assert.match(byId.text, /### Bundle ID com\.example\.app\.widget/);
  assert.equal(apple.calls('GET', /^\/v1\/bundleIds\/bid2$/).length, 1);
  assert.match((await call('asc_get_bundle_id', { bundle_id: 'com.nope.app' })).text, /No bundle ID "com\.nope\.app" is registered/);
  await close();
});

test('asc_list_capabilities shows settings and sends no limit (Apple refuses one on this list)', async () => {
  const apple = fakeApple({
    'GET /v1/bundleIds/bid1/bundleIdCapabilities': req =>
      req.query.has('limit')
        ? appleError(400, 'PARAMETER_ERROR.ILLEGAL', 'The parameter limit can not be used with this request')
        : json({
            data: [
              resource('bundleIdCapabilities', 'cap1', { capabilityType: 'ICLOUD', settings: [{ key: 'ICLOUD_VERSION', options: [{ key: 'XCODE_6', enabled: true }, { key: 'XCODE_5', enabled: false }] }] }),
              resource('bundleIdCapabilities', 'cap2', { capabilityType: 'PUSH_NOTIFICATIONS' }),
            ],
          }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_capabilities', { bundle_id: 'bid1' });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /\| ICLOUD \| ICLOUD_VERSION: XCODE_6 \| cap1 \|/);
  assert.match(md.text, /\| PUSH_NOTIFICATIONS \|  \| cap2 \|/);
  await close();
});

test('creating a bundle ID and enabling a capability send the right bodies; website-only capabilities are explained', async () => {
  const apple = fakeApple({
    'POST /v1/bundleIds': req => json({ data: { type: 'bundleIds', id: 'bid9', attributes: req.json.data.attributes } }, 201),
    'GET /v1/bundleIds': () => json({ data: [bundle('bid1', 'com.example.app')] }),
    'POST /v1/bundleIdCapabilities': req =>
      req.json.data.attributes.capabilityType === 'WEATHERKIT'
        ? json(
            {
              errors: [
                {
                  status: '409',
                  code: 'ENTITY_ERROR.ATTRIBUTE.TYPE',
                  title: 'An attribute value has invalid type.',
                  detail: "The value 'WEATHERKIT' is not a valid value for this attribute.",
                  source: { pointer: '/data/attributes/capabilityType' },
                },
              ],
            },
            409,
          )
        : json({ data: { type: 'bundleIdCapabilities', id: 'cap9', attributes: req.json.data.attributes } }, 201),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const created = await call('asc_create_bundle_id', { identifier: 'com.example.new', name: 'New App' });
  assert.equal(created.isError, false, created.text);
  assert.match(created.text, /Registered the bundle ID com\.example\.new \(resource ID bid9\)/);
  assert.deepEqual(apple.calls('POST', /^\/v1\/bundleIds$/)[0].json, { data: { type: 'bundleIds', attributes: { identifier: 'com.example.new', name: 'New App', platform: 'UNIVERSAL' } } });
  assert.equal((await call('asc_create_bundle_id', { identifier: 'not a bundle id', name: 'X' })).isError, true);

  const push = await call('asc_enable_capability', { bundle_id: 'com.example.app', capability_type: 'PUSH_NOTIFICATIONS' });
  assert.equal(push.isError, false, push.text);
  assert.deepEqual(apple.calls('POST', /bundleIdCapabilities$/)[0].json, {
    data: { type: 'bundleIdCapabilities', attributes: { capabilityType: 'PUSH_NOTIFICATIONS' }, relationships: { bundleId: { data: { type: 'bundleIds', id: 'bid1' } } } },
  });

  const weather = await call('asc_enable_capability', { bundle_id: 'com.example.app', capability_type: 'WEATHERKIT' });
  assert.equal(weather.isError, true);
  assert.match(weather.text, /can't turn on WEATHERKIT for Example App \(com\.example\.app\).*developer\.apple\.com.*asc_list_capabilities/);
  await close();
});

test('asc_disable_capability previews without a write and deletes on confirm', async () => {
  const apple = fakeApple({ 'DELETE /v1/bundleIdCapabilities/cap1': () => empty() });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const preview = await call('asc_disable_capability', { capability_id: 'cap1' });
  assert.match(preview.text, /Preview only: nothing changed[\s\S]*Provisioning profiles that use this App ID become invalid/);
  assert.equal(apple.writes().length, 0);
  const done = await call('asc_disable_capability', { capability_id: 'cap1', confirm: true });
  assert.match(done.text, /Turned off capability cap1/);
  assert.equal(apple.calls('DELETE', /bundleIdCapabilities\/cap1$/).length, 1);
  await close();
});

// =============================================================================
// Devices
// =============================================================================

test('devices can be listed and registered; a malformed UDID is refused before calling Apple', async () => {
  const udid = '00008030-001A2C3E0E12802E';
  const apple = fakeApple({
    'GET /v1/devices': () => json({ data: [resource('devices', 'd1', { name: 'Test iPhone', platform: 'IOS', udid, deviceClass: 'IPHONE', status: 'ENABLED', model: 'iPhone 16', addedDate: '2026-11-11T11:00:00Z' })] }),
    'POST /v1/devices': req => json({ data: { type: 'devices', id: 'd9', attributes: req.json.data.attributes } }, 201),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_devices', { status: 'ENABLED', udid });
  assert.match(md.text, /\| Test iPhone \| iPhone 16 \| IOS \| ENABLED \| 00008030-001A2C3E0E12802E \| 2026-11-11 11:00 UTC \| d1 \|/);
  const req = apple.calls('GET', /^\/v1\/devices$/)[0];
  assert.equal(req.query.get('filter[status]'), 'ENABLED');
  assert.equal(req.query.get('filter[udid]'), udid);

  const registered = await call('asc_register_device', { name: 'New iPad', udid: 'a'.repeat(40) });
  assert.equal(registered.isError, false, registered.text);
  assert.deepEqual(apple.calls('POST', /^\/v1\/devices$/)[0].json, { data: { type: 'devices', attributes: { name: 'New iPad', udid: 'a'.repeat(40), platform: 'IOS' } } });
  const writes = apple.writes().length;
  assert.equal((await call('asc_register_device', { name: 'Bad', udid: 'not-a-udid' })).isError, true);
  assert.equal(apple.writes().length, writes);
  await close();
});

// =============================================================================
// Certificates
// =============================================================================

const certificate = (id: string, extra: Record<string, unknown> = {}) =>
  resource('certificates', id, {
    name: 'Apple Distribution: Example Sdn Bhd',
    displayName: 'Example Sdn Bhd',
    certificateType: 'DISTRIBUTION',
    platform: 'IOS',
    serialNumber: '1A2B3C',
    expirationDate: '2027-12-01T00:00:00Z',
    certificateContent: CERT_B64,
    ...extra,
  });

test('certificates are listed without their bodies; get returns the public certificate as PEM on request', async () => {
  const apple = fakeApple({
    'GET /v1/certificates': () => json({ data: [certificate('c1', { csrContent: 'CSR' })] }),
    'GET /v1/certificates/c1': () => json({ data: certificate('c1') }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const list = await call('asc_list_certificates', { certificate_type: 'DISTRIBUTION' });
  assert.match(list.text, /\| Example Sdn Bhd \| DISTRIBUTION \| IOS \| 1A2B3C \| 2027-12-01 00:00 UTC \| c1 \|/);
  assert.ok(!list.text.includes(CERT_B64.slice(0, 20)), 'no certificate body in lists');
  assert.equal(apple.calls('GET', /^\/v1\/certificates$/)[0].query.get('filter[certificateType]'), 'DISTRIBUTION');
  const listJson = await call('asc_list_certificates', { response_format: 'json' });
  assert.match(listJson.json.certificates[0].certificate_content, /left out/);
  assert.equal(listJson.json.certificates[0].certificateContent, undefined);

  const plain = await call('asc_get_certificate', { certificate_id: 'c1' });
  assert.ok(!plain.text.includes('BEGIN CERTIFICATE'));
  const withContent = await call('asc_get_certificate', { certificate_id: 'c1', include_content: true });
  assert.match(withContent.text, /-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=]{64}\n/);
  const js = await call('asc_get_certificate', { certificate_id: 'c1', include_content: true, response_format: 'json' });
  assert.equal(js.json.certificate_pem, certificatePem(CERT_B64));
  await close();
});

test('creating a certificate takes a CSR, never a private key', async () => {
  const apple = fakeApple({
    'POST /v1/certificates': req => json({ data: { type: 'certificates', id: 'c9', attributes: { ...req.json.data.attributes, certificateContent: CERT_B64, expirationDate: '2027-12-10T00:00:00Z' } } }, 201),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const key = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(200)}\n-----END PRIVATE KEY-----`;
  const refused = await call('asc_create_certificate', { certificate_type: 'DISTRIBUTION', csr_content: key });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /looks like a private key/);
  assert.match((await call('asc_create_certificate', { certificate_type: 'DISTRIBUTION', csr_content: 'x'.repeat(200) })).text, /must be the CSR text/);
  assert.equal(apple.writes().length, 0);

  const created = await call('asc_create_certificate', { certificate_type: 'DISTRIBUTION', csr_content: CSR });
  assert.equal(created.isError, false, created.text);
  assert.match(created.text, /Created a DISTRIBUTION certificate \(ID c9, expires 2027-12-10 00:00 UTC\)/);
  assert.match(created.text, /-----BEGIN CERTIFICATE-----/);
  assert.deepEqual(apple.calls('POST', /^\/v1\/certificates$/)[0].json, { data: { type: 'certificates', attributes: { certificateType: 'DISTRIBUTION', csrContent: CSR } } });
  await close();
});

test('asc_revoke_certificate previews the certificate (no write) and revokes on confirm', async () => {
  const apple = fakeApple({
    'GET /v1/certificates/c1': () => json({ data: certificate('c1') }),
    'DELETE /v1/certificates/c1': () => empty(),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const preview = await call('asc_revoke_certificate', { certificate_id: 'c1' });
  assert.match(preview.text, /Preview only[\s\S]*\*\*Type:\*\* DISTRIBUTION[\s\S]*can't be undone/);
  assert.equal(apple.writes().length, 0);
  const done = await call('asc_revoke_certificate', { certificate_id: 'c1', confirm: true });
  assert.match(done.text, /Revoked certificate c1/);
  assert.equal(apple.calls('DELETE', /^\/v1\/certificates\/c1$/).length, 1);
  await close();
});
