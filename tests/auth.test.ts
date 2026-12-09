/**
 * Sign-in tests: the ES256 token Apple expects, and reading a .p8 private key
 * however it was mangled on the way (one-line portal fields, env files, headers).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  ASC_AUDIENCE,
  credentialsFromFields,
  CredentialError,
  describeCredentials,
  MAX_TOKEN_LIFETIME_S,
  normalizePrivateKey,
  signToken,
  TokenProvider,
} from '../src/apple/auth.js';
import { CREDENTIALS, TEST_ISSUER_ID, TEST_KEY_ID, TEST_P8, TEST_P8_ONE_LINE, verifyToken } from './helpers.js';

const creds = credentialsFromFields(CREDENTIALS)!;

test('the token is an ES256 JWT with Apple\'s header and claims, valid for at most 20 minutes', () => {
  const now = Date.UTC(2026, 11, 10, 8, 0, 0);
  const token = signToken(creds, now);
  const { valid, signatureBytes, header, claims } = verifyToken(token);
  assert.equal(valid, true, 'the signature verifies with the public key');
  assert.equal(signatureBytes, 64, 'raw r||s (IEEE P1363), not DER: Apple rejects DER signatures');
  assert.deepEqual(header, { alg: 'ES256', kid: TEST_KEY_ID, typ: 'JWT' });
  assert.equal(claims.iss, TEST_ISSUER_ID);
  assert.equal(claims.aud, ASC_AUDIENCE);
  assert.equal(claims.aud, 'appstoreconnect-v1');
  const nowS = Math.floor(now / 1000);
  assert.ok(claims.iat <= nowS, 'issued at or before now');
  assert.ok(claims.exp - claims.iat <= MAX_TOKEN_LIFETIME_S, 'lifetime is 20 minutes at most');
  assert.ok(claims.exp - nowS <= 15 * 60, 'expires within 15 minutes of now');
  assert.ok(!('scope' in claims) && !('sub' in claims));

  // Even when asked for longer, the lifetime never passes Apple's 20 minutes.
  const long = verifyToken(signToken(creds, now, 3600)).claims;
  assert.ok(long.exp - long.iat <= MAX_TOKEN_LIFETIME_S);
});

test('the token provider reuses a token and signs a new one before it expires', () => {
  let clock = Date.UTC(2026, 11, 10, 8, 0, 0);
  const provider = new TokenProvider(creds, () => clock);
  const first = provider.getToken();
  clock += 5 * 60_000;
  assert.equal(provider.getToken(), first, 'reused within its lifetime');
  clock += 9 * 60_000 + 30_000; // 14.5 minutes in: less than a minute left
  assert.notEqual(provider.getToken(), first, 'renewed before it expires');
});

test('a .p8 key is read however its line breaks were mangled', () => {
  const variants: Record<string, string> = {
    'as downloaded': TEST_P8,
    'one line (portal input)': TEST_P8_ONE_LINE,
    'line breaks as spaces': TEST_P8.replace(/\n/g, ' '),
    'escaped \\n (env file)': TEST_P8.replace(/\n/g, '\\n'),
    'Windows line endings': TEST_P8.replace(/\n/g, '\r\n'),
    'base64 of the whole file (header)': Buffer.from(TEST_P8).toString('base64'),
    'body only, no BEGIN/END lines': TEST_P8.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, ''),
  };
  for (const [label, value] of Object.entries(variants)) {
    assert.equal(normalizePrivateKey(value), TEST_P8, `${label}: rebuilt to the original PEM`);
    const c = credentialsFromFields({ ...CREDENTIALS, privateKey: value })!;
    assert.equal(verifyToken(signToken(c)).valid, true, `${label}: signs a valid token`);
  }
});

test('missing or malformed parts are explained, and nothing configured is not an error', () => {
  assert.equal(credentialsFromFields({}), undefined);
  assert.equal(credentialsFromFields({ issuerId: ' ', keyId: '', privateKey: undefined }), undefined);
  assert.throws(() => credentialsFromFields({ issuerId: TEST_ISSUER_ID }), /three parts.*missing: Key ID, private key/);
  assert.throws(() => credentialsFromFields({ ...CREDENTIALS, issuerId: 'not-a-uuid' }), /Issuer ID should be a UUID/);
  assert.throws(() => credentialsFromFields({ ...CREDENTIALS, keyId: 'ABC' }), /Key ID should be 10 letters and digits/);
  assert.throws(() => credentialsFromFields({ ...CREDENTIALS, privateKey: 'hello world' }), CredentialError);

  // The key file's name is accepted as the Key ID.
  assert.equal(credentialsFromFields({ ...CREDENTIALS, keyId: `AuthKey_${TEST_KEY_ID}.p8` })!.keyId, TEST_KEY_ID);

  // An RSA key (e.g. a Google service account key) is not an App Store Connect key.
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.throws(() => credentialsFromFields({ ...CREDENTIALS, privateKey: rsa }), /not an App Store Connect API key/);
});

test('descriptions never contain the private key', () => {
  const text = describeCredentials(creds);
  assert.match(text, /API key 2X9R4HXF34 \(issuer 69a6de7a…\)/);
  assert.ok(!text.includes('PRIVATE'));
});
