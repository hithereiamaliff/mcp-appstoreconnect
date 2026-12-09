/**
 * Signing in to the App Store Connect API, without any JWT library.
 *
 * App Store Connect uses API keys instead of passwords. A key has three parts,
 * all from App Store Connect → Users and Access → Integrations → App Store
 * Connect API (Team Keys):
 *
 *   Issuer ID    a UUID shown above the keys table (the same for every key of the team)
 *   Key ID       10 letters and digits, e.g. 2X9R4HXF34 (also in the file name AuthKey_2X9R4HXF34.p8)
 *   Private key  the AuthKey_XXXXXXXXXX.p8 file, a PEM "PRIVATE KEY" (an EC P-256 key).
 *                Apple lets you download it only once.
 *
 * For every request we sign a short JSON Web Token (JWT) with the private key:
 *
 *   header   { "alg": "ES256", "kid": <Key ID>, "typ": "JWT" }
 *   payload  { "iss": <Issuer ID>, "iat": <now>, "exp": <now + 15 min>, "aud": "appstoreconnect-v1" }
 *
 * and send it as "Authorization: Bearer <token>". Apple refuses tokens that are
 * valid for more than 20 minutes, so we sign them for 15. ES256 signatures must
 * be the raw 64-byte "r || s" form (IEEE P1363); Node's default (DER) is
 * rejected by Apple with 401, hence `dsaEncoding: 'ieee-p1363'`. Signing is done
 * locally with node:crypto: no network call, nothing to install.
 *
 * Individual keys (which use "sub": "user" instead of an Issuer ID) are not
 * supported: they can't use several APIs this server needs (sales reports,
 * provisioning), so a Team key is required.
 *
 * One TokenProvider lives inside one per-request server (see src/index.ts), so
 * a token is reused only within a single MCP request (or one stdio session) and
 * is never shared between callers or kept in module-level state.
 */

import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';

/** The audience every App Store Connect token must name. */
export const ASC_AUDIENCE = 'appstoreconnect-v1';
/** Apple's hard limit: tokens valid for longer than 20 minutes are refused. */
export const MAX_TOKEN_LIFETIME_S = 20 * 60;
/** How long our tokens are valid for (well inside Apple's limit). */
export const TOKEN_LIFETIME_S = 15 * 60;
/** Sign "issued at" slightly in the past so a server clock that runs a little fast still works. */
const CLOCK_SKEW_S = 30;
/** Sign a new token this long before the current one expires. */
const RENEW_BEFORE_MS = 60_000;

/** Raised for credentials that can't be used as given (wrong file, missing field...). */
export class CredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialError';
  }
}

/** The raw credential values of a connection, as strings (all optional). */
export interface CredentialFields {
  issuerId?: string;
  keyId?: string;
  privateKey?: string;
}

/** Credentials that passed every check and can sign tokens. */
export interface AscCredentials {
  issuerId: string;
  keyId: string;
  privateKey: KeyObject;
}

/** Issuer IDs are UUIDs, e.g. 69a6de7a-1234-47e3-e053-5b8c7c11a4d1. */
export const ISSUER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Key IDs are 10 letters and digits, e.g. 2X9R4HXF34. */
export const KEY_ID_PATTERN = /^[A-Z0-9]{10}$/i;

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/**
 * Rebuild a PEM private key that was damaged on the way:
 *
 *   - line breaks removed (pasted into a one-line field, such as the key portal's)
 *   - line breaks turned into spaces, or written as "\n" (env files, CI secrets)
 *   - Windows line endings
 *   - the whole .p8 file base64-encoded (handy for HTTP headers and env vars)
 *   - only the base64 body, without the BEGIN and END lines
 *
 * The armoured case is the same rebuild as normalizePem() in
 * mcp-googlesearchconsole: take the base64 between the BEGIN and END lines,
 * drop all whitespace and wrap it at 64 characters again.
 */
export function normalizePrivateKey(text: string): string {
  const cleaned = text.replace(/\\r/g, '').replace(/\\n/g, '\n').replace(/\r\n?/g, '\n').trim();

  const armoured = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(cleaned);
  if (armoured) {
    const body = armoured[2].replace(/\s+/g, '');
    const lines = body.match(/.{1,64}/g) ?? [];
    return `-----BEGIN ${armoured[1]}-----\n${lines.join('\n')}\n-----END ${armoured[1]}-----\n`;
  }

  const compact = cleaned.replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    // base64 of the whole file? Then the decoded text has the BEGIN line.
    const decoded = Buffer.from(compact, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN ')) return normalizePrivateKey(decoded);
    // Otherwise treat it as the bare base64 body of a PKCS#8 key (what a .p8 holds).
    const lines = compact.match(/.{1,64}/g) ?? [];
    return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
  }
  return cleaned;
}

/** "AuthKey_2X9R4HXF34.p8" → "2X9R4HXF34" (people sometimes paste the file name as the Key ID). */
function cleanKeyId(value: string): string {
  const fromFileName = /^AuthKey_([A-Z0-9]{10})(\.p8)?$/i.exec(value);
  return fromFileName ? fromFileName[1] : value;
}

/** Read and check the private key: it must be the EC P-256 key of a .p8 file. */
export function parsePrivateKey(text: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(normalizePrivateKey(text));
  } catch {
    throw new CredentialError(
      'The private key could not be read. Paste the whole contents of the AuthKey_XXXXXXXXXX.p8 file, including the ' +
        '"-----BEGIN PRIVATE KEY-----" and "-----END PRIVATE KEY-----" lines.',
    );
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new CredentialError(
      'The private key is not an App Store Connect API key: those are EC P-256 keys (the AuthKey_XXXXXXXXXX.p8 file ' +
        'downloaded from Users and Access → Integrations → App Store Connect API).',
    );
  }
  return key;
}

/**
 * Build credentials from a connection's fields. Returns undefined when nothing
 * is configured; throws CredentialError when something is configured but
 * unusable (a missing part, a malformed ID, a key that isn't a .p8 key).
 */
export function credentialsFromFields(fields: CredentialFields): AscCredentials | undefined {
  const issuerId = str(fields.issuerId);
  const keyIdRaw = str(fields.keyId);
  const privateKeyText = str(fields.privateKey);
  if (!issuerId && !keyIdRaw && !privateKeyText) return undefined;

  const missing = [!issuerId && 'Issuer ID', !keyIdRaw && 'Key ID', !privateKeyText && 'private key (.p8)'].filter(Boolean);
  if (missing.length) {
    throw new CredentialError(`An App Store Connect API key has three parts: the Issuer ID, the Key ID and the private key (missing: ${missing.join(', ')}).`);
  }

  if (!ISSUER_ID_PATTERN.test(issuerId!)) {
    throw new CredentialError(
      'The Issuer ID should be a UUID such as 69a6de7a-1234-47e3-e053-5b8c7c11a4d1. It is shown above the keys table in ' +
        'App Store Connect → Users and Access → Integrations → App Store Connect API.',
    );
  }
  const keyId = cleanKeyId(keyIdRaw!);
  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new CredentialError(
      'The Key ID should be 10 letters and digits, such as 2X9R4HXF34 (it is also in the key file\'s name, ' +
        'AuthKey_2X9R4HXF34.p8).',
    );
  }

  return { issuerId: issuerId!, keyId, privateKey: parsePrivateKey(privateKeyText!) };
}

/** Who these credentials sign in as, for messages (never includes the private key). */
export function describeCredentials(credentials: AscCredentials): string {
  return `API key ${credentials.keyId} (issuer ${credentials.issuerId.slice(0, 8)}…)`;
}

// =============================================================================
// Tokens
// =============================================================================

const base64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/** Sign one App Store Connect token (a JWT, ES256). `lifetimeS` is capped at Apple's 20 minutes. */
export function signToken(credentials: AscCredentials, nowMs = Date.now(), lifetimeS = TOKEN_LIFETIME_S): string {
  const now = Math.floor(nowMs / 1000);
  const issuedAt = now - CLOCK_SKEW_S;
  // exp counts from the real "now", so the token is never valid for more than 20 minutes from Apple's point of view.
  const expiresAt = now + Math.min(lifetimeS, MAX_TOKEN_LIFETIME_S - CLOCK_SKEW_S);
  const header = { alg: 'ES256', kid: credentials.keyId, typ: 'JWT' };
  const claims = { iss: credentials.issuerId, iat: issuedAt, exp: expiresAt, aud: ASC_AUDIENCE };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = createSign('SHA256').update(unsigned).sign({ key: credentials.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${unsigned}.${base64url(signature)}`;
}

/** Signs (and briefly reuses) tokens for ONE set of credentials. */
export class TokenProvider {
  private token?: { value: string; expiresAt: number };

  constructor(
    private readonly credentials: AscCredentials,
    private readonly now: () => number = Date.now,
  ) {}

  /** A token that is valid for at least another minute. */
  getToken(): string {
    const now = this.now();
    if (this.token && now < this.token.expiresAt - RENEW_BEFORE_MS) return this.token.value;
    const value = signToken(this.credentials, now);
    this.token = { value, expiresAt: now + TOKEN_LIFETIME_S * 1000 };
    return value;
  }
}
