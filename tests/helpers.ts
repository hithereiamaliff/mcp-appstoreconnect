/**
 * Test helpers: a test API key (a real EC P-256 key, like a .p8 file), a fake
 * App Store Connect API that checks every token the way Apple does, and an
 * in-memory MCP client.
 *
 * How to use the fake in a tool test:
 *
 *   const apple = fakeApple({
 *     'GET /v1/apps/1234567890/appStoreVersions': () => json({ data: [version('v1', '1.0.0')] }),
 *     'PATCH /v1/appStoreVersions/v1': req => json({ data: { type: 'appStoreVersions', id: 'v1', attributes: req.json.data.attributes } }),
 *   });
 *   const { call, close } = await connect({ fetchImpl: apple.fetch });
 *   const res = await call('asc_list_versions', { response_format: 'json' });
 *   assert.equal(apple.calls('PATCH', /appStoreVersions/).length, 0);
 *
 * Routes are keyed "METHOD /decoded/path" (no query string). Unknown routes get
 * Apple's 404 answer. Report file links are keyed "GET https://host/path" (see
 * fakeApple). Any host other than Apple's API, the public lookup API and the
 * report file hosts throws, so a test fails if the server ever sends a request
 * somewhere else.
 */

import { createVerify, generateKeyPairSync } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAscServer, type CreateServerOptions } from '../src/index.js';

// One key pair for the whole run, like a real App Store Connect API key.
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });

export const TEST_ISSUER_ID = '69a6de7a-1234-47e3-e053-5b8c7c11a4d1';
export const TEST_KEY_ID = '2X9R4HXF34';
/** The .p8 file as Apple hands it out. */
export const TEST_P8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
/** The same key after a one-line input field removed its line breaks (what the key portal stores). */
export const TEST_P8_ONE_LINE = TEST_P8.replace(/\r?\n/g, '');
export const CREDENTIALS = { issuerId: TEST_ISSUER_ID, keyId: TEST_KEY_ID, privateKey: TEST_P8_ONE_LINE };

export const APP_ID = '1234567890';
export const BUNDLE_ID = 'com.example.app';
export const OTHER_APP_ID = '9876543210';

export const APPS = [
  { type: 'apps', id: APP_ID, attributes: { name: 'Example App', bundleId: BUNDLE_ID, sku: 'EXAMPLE', primaryLocale: 'en-US' } },
  { type: 'apps', id: OTHER_APP_ID, attributes: { name: 'Other App', bundleId: 'com.example.other', sku: 'OTHER', primaryLocale: 'en-GB' } },
];

export interface RecordedRequest {
  url: string;
  method: string;
  host: string;
  /** Decoded path, e.g. /v1/apps/1234567890 */
  path: string;
  /** Path exactly as sent (still percent-encoded). */
  rawPath: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json?: any;
}

export type Responder = (req: RecordedRequest) => Response | Promise<Response>;

function record(input: string | URL | Request, init: RequestInit = {}): RecordedRequest {
  const url = String(input);
  const parsed = new URL(url);
  const headers = Object.fromEntries(new Headers(init.headers as HeadersInit).entries());
  const body = typeof init.body === 'string' ? init.body : '';
  let parsedJson: unknown;
  try {
    parsedJson = body ? JSON.parse(body) : undefined;
  } catch {
    parsedJson = undefined;
  }
  return {
    url,
    method: init.method || 'GET',
    host: parsed.host,
    path: parsed.pathname.split('/').map(part => decodeURIComponent(part)).join('/'),
    rawPath: parsed.pathname,
    query: parsed.searchParams,
    headers,
    body,
    json: parsedJson,
  };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function text(body: string, status = 200, contentType = 'text/plain'): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

export const empty = () => new Response(null, { status: 204 });

/** An App Store Connect error answer: { errors: [{ status, code, title, detail, ...extra }] }. */
export function appleError(status: number, code: string, detail: string, extra: Record<string, unknown> = {}): Response {
  return json({ errors: [{ id: 'err-1', status: String(status), code, title: detail, detail, ...extra }] }, status);
}

/** A JSON:API resource for fixtures. */
export function resource(type: string, id: string, attributes: Record<string, unknown> = {}, relationships: Record<string, unknown> = {}) {
  const rels = Object.fromEntries(Object.entries(relationships).map(([name, data]) => [name, { data }]));
  return { type, id, attributes, ...(Object.keys(rels).length ? { relationships: rels } : {}) };
}

/** A fetch replacement that records requests and answers from a list of responders (the last one repeats). */
export function fakeFetch(...responders: Responder[]) {
  const requests: RecordedRequest[] = [];
  let call = 0;
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const req = record(input, init);
    requests.push(req);
    const responder = responders[Math.min(call, responders.length - 1)];
    call++;
    return responder(req);
  }) as typeof fetch;
  return { fetch: fn, requests };
}

/** Check a token the way Apple does: ES256 signature (raw r||s) first, then the claims. */
export function verifyToken(token: string) {
  const [header, claims, signature] = token.split('.');
  const sig = Buffer.from(signature ?? '', 'base64url');
  const valid = sig.length === 64 && createVerify('SHA256').update(`${header}.${claims}`).verify({ key: publicKey, dsaEncoding: 'ieee-p1363' }, sig);
  return {
    valid,
    signatureBytes: sig.length,
    header: JSON.parse(Buffer.from(header, 'base64url').toString()),
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString()),
  };
}

/** Apple's checks on a bearer token; undefined when it would be accepted. */
function tokenProblem(authorization: string | undefined): string | undefined {
  const token = /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
  if (!token) return 'missing token';
  try {
    const { valid, header, claims } = verifyToken(token);
    if (!valid) return 'bad signature';
    if (header.alg !== 'ES256' || header.kid !== TEST_KEY_ID) return 'bad header';
    if (claims.iss !== TEST_ISSUER_ID || claims.aud !== 'appstoreconnect-v1') return 'bad claims';
    if (claims.exp - Math.floor(Date.now() / 1000) > 20 * 60) return 'token valid for more than 20 minutes';
    return undefined;
  } catch {
    return 'unreadable token';
  }
}

/**
 * A fake App Store Connect API (see the top of this file). Built-in routes:
 * GET /v1/apps (filter[bundleId], filter[id], limit and cursor paging) and
 * GET /v1/apps/{id}. Extra routes win over the built-in ones.
 */
export function fakeApple(routes: Record<string, Responder> = {}, options: { apps?: typeof APPS } = {}) {
  const requests: RecordedRequest[] = [];
  const apps = options.apps ?? APPS;

  const builtIn: Record<string, Responder> = {
    'GET /v1/apps': req => {
      let list = apps;
      const bundleId = req.query.get('filter[bundleId]');
      if (bundleId) list = list.filter(a => bundleId.split(',').includes(a.attributes.bundleId));
      const ids = req.query.get('filter[id]');
      if (ids) list = list.filter(a => ids.split(',').includes(a.id));
      const limit = Number(req.query.get('limit') ?? 50);
      const start = Number(req.query.get('cursor') ?? 0);
      const pageItems = list.slice(start, start + limit);
      const next = start + limit < list.length ? `https://api.appstoreconnect.apple.com/v1/apps?cursor=${start + limit}&limit=${limit}` : undefined;
      return json({ data: pageItems, links: { self: req.url, ...(next ? { next } : {}) }, meta: { paging: { total: list.length, limit } } });
    },
  };

  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const req = record(input, init);
    requests.push(req);
    if (req.host === 'itunes.apple.com') {
      const route = routes[`GET ${req.path}`];
      if (route) return route(req);
      return json({ resultCount: 0, results: [] });
    }
    // Apple's report files (pre-signed links on S3 or Apple's hosts): routes keyed "GET https://host/path".
    // Like S3, a request that also carries an Authorization header is refused, so a test fails if the token
    // is ever sent there; an unknown link answers like an expired one.
    if (req.host !== 'api.appstoreconnect.apple.com' && DOWNLOAD_HOST.test(req.host)) {
      if (req.headers.authorization) return text('<Error><Code>InvalidArgument</Code><Message>Only one auth mechanism allowed</Message></Error>', 400, 'application/xml');
      const route = routes[`GET https://${req.host}${req.path}`];
      if (route) return route(req);
      return text('<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>', 403, 'application/xml');
    }
    if (req.host !== 'api.appstoreconnect.apple.com') throw new Error(`Unexpected request to ${req.url}`);
    const problem = tokenProblem(req.headers.authorization);
    if (problem) return appleError(401, 'NOT_AUTHORIZED', `Authentication credentials are missing or invalid (${problem}).`);

    const key = `${req.method} ${req.path}`;
    const route = routes[key] ?? builtIn[key];
    if (route) return route(req);
    const app = /^\/v1\/apps\/([^/]+)$/.exec(req.path);
    if (app && req.method === 'GET') {
      const found = apps.find(a => a.id === app[1]);
      return found ? json({ data: found, links: { self: req.url } }) : appleError(404, 'NOT_FOUND', `There is no resource of type 'apps' with id '${app[1]}'`);
    }
    return appleError(404, 'NOT_FOUND', `The path provided does not match a defined resource type (${req.method} ${req.path}).`);
  }) as typeof fetch;

  /** Calls to Apple's API (not the public lookup host or report file hosts). */
  const apiCalls = () => requests.filter(r => r.host === 'api.appstoreconnect.apple.com');
  /** Report file downloads (pre-signed links). */
  const downloads = () => requests.filter(r => r.host !== 'api.appstoreconnect.apple.com' && r.host !== 'itunes.apple.com');
  /** Calls whose method and path match, e.g. calls('PATCH', /appStoreVersions/). */
  const calls = (method: string, path: RegExp) => apiCalls().filter(r => r.method === method && path.test(r.path));
  /** Calls that change something (anything but GET). */
  const writes = () => apiCalls().filter(r => r.method !== 'GET');
  return { fetch: fn, requests, apiCalls, calls, writes, downloads };
}

/** Hosts the fake serves report files from: Apple's S3 buckets and Apple's own domain. */
const DOWNLOAD_HOST = /^asp-[a-z0-9-]+\.s3([.-][a-z0-9-]+)*\.amazonaws\.com$|(^|\.)apple\.com$/;

/** A report file as Apple's S3 bucket serves it (gzip). */
export function gzipFile(content: string): Response {
  return new Response(gzipSync(content), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
}

/** Connect an MCP client to a fresh server over an in-memory transport (test key, default app, writes on). */
export async function connect(options: Partial<CreateServerOptions> = {}) {
  const server = createAscServer({
    connection: { credentials: CREDENTIALS, defaultApp: APP_ID, allowWrites: true },
    transport: 'http',
    authMode: 'test',
    retryDelayMs: 0,
    ...options,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    const textOut = result.content.map(c => c.text).join('\n');
    let parsed: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      parsed = JSON.parse(textOut);
    } catch {
      parsed = undefined;
    }
    return { text: textOut, json: parsed, isError: Boolean(result.isError) };
  }

  return { client, server, call, close: () => client.close() };
}
