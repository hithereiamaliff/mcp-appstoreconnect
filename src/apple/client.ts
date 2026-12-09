/**
 * A small fetch-based client for the App Store Connect API
 * (https://api.appstoreconnect.apple.com).
 *
 * Why not an SDK: there is no official Node SDK, and plain fetch keeps the
 * Docker image small and makes every request easy to see and test.
 *
 * Rules this client follows (fixes of three problems in the code this server
 * was adapted from, mgcrea/mcp-appstore-connect; see NOTICE):
 *
 *   1. Retries only for requests that are safe to repeat: GET and DELETE (and a
 *      POST marked readOnly). A 429 is retried for any method, because Apple
 *      refused it before doing anything. POST and PATCH writes are never retried
 *      after a timeout, a dropped connection or a server error: a write that
 *      timed out may have worked, and repeating it could create something twice
 *      or submit twice. Those are reported as "outcome unknown" instead.
 *   2. Every path segment built from user input goes through seg(), which
 *      encodes it, so an ID like "../../users" or "a/b?c" can't change the shape
 *      of the path.
 *   3. The signed token only ever goes to api.appstoreconnect.apple.com (checked
 *      on every request). Callers pass a path, never a URL. Paging rebuilds the
 *      next request from the opaque cursor instead of fetching the "next" URL
 *      Apple sends back. Redirects are refused.
 *
 * Two other kinds of host, neither of which ever gets the token:
 *   - Apple's public iTunes lookup API (itunes.apple.com), the only place the
 *     App Store star rating is published. Its URL is fixed; only a numeric app
 *     ID and a country code are filled in.
 *   - Analytics report files. Apple stores them on Amazon S3 and hands out a
 *     short-lived, pre-signed link for each one inside an API answer. The ONE
 *     exception to "never fetch a URL from a response": downloadSignedFile()
 *     takes such a link only from Apple's own answer in the same tool call
 *     (never from a tool argument), only for https on Apple's hosts or Apple's
 *     "asp-<region>" S3 buckets, sends no credentials (the link carries its own
 *     signature), refuses redirects and caps the size before and after unzipping.
 *
 * The server never reads or writes local files: reports are returned as text,
 * nothing is uploaded from disk.
 */

import { gunzipSync } from 'node:zlib';
import { SERVER_VERSION } from '../version.js';
import type { TokenProvider } from './auth.js';
import { apiError, AscError, type AppleErrorBody } from './errors.js';
import { nextCursor, pageTotal, resourcesOf, type JsonApiDocument, type JsonApiResource } from './jsonapi.js';

export const API_BASE = 'https://api.appstoreconnect.apple.com';
export const API_HOST = 'api.appstoreconnect.apple.com';
/** The only host the signed token may be sent to. */
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set([API_HOST]);
/** Apple's public, unauthenticated lookup API (App Store star ratings). */
export const LOOKUP_URL = 'https://itunes.apple.com/lookup';
export const LOOKUP_HOST = 'itunes.apple.com';

/**
 * Hosts Apple serves pre-signed report files from (analytics report segments):
 * Apple's own domain, and Apple's "asp-<region>" buckets on Amazon S3 (as in
 * asp-us-west-2.s3.amazonaws.com or asp-us-west-2.s3.us-west-2.amazonaws.com).
 * mgcrea/mcp-appstore-connect found segments are served from those buckets.
 * Anything else is refused: if Apple ever moves the files, downloads fail with
 * a clear error instead of following an unknown host.
 */
export const SIGNED_FILE_HOSTS: readonly RegExp[] = [/^([a-z0-9-]+\.)*apple\.com$/, /^asp-[a-z0-9-]+\.s3([.-][a-z0-9-]+)*\.amazonaws\.com$/];

/**
 * Check a pre-signed download link taken from Apple's answer: https, one of
 * SIGNED_FILE_HOSTS, default port, no user name or password. Error messages
 * name only the host, never the link (its signature grants access).
 */
export function assertSignedFileUrl(link: string): URL {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new AscError('upstream', 'Apple returned a report file link that is not a valid web address.');
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password || !SIGNED_FILE_HOSTS.some(host => host.test(url.hostname))) {
    throw new AscError(
      'upstream',
      `Refusing to download a report file from ${url.protocol}//${url.host}: this server only downloads Apple's report ` +
        "files from Apple's own hosts and Apple's Amazon S3 buckets (https). If Apple has moved its files, the allowlist " +
        'in src/apple/client.ts needs the new host.',
    );
  }
  return url;
}

const USER_AGENT = `mcp-appstoreconnect/${SERVER_VERSION}`;

export type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

/** Query values. Arrays become comma-separated, the JSON:API convention Apple uses (filter[platform]=IOS,MAC_OS). */
export type QueryValue = string | number | boolean | string[] | undefined;
export type Query = Record<string, QueryValue>;

export interface RequestOptions {
  query?: Query;
  /** JSON body (JSON:API document). */
  body?: unknown;
  /** True for a POST that only reads data (safe to retry like a GET). */
  readOnly?: boolean;
  /**
   * The JSON media type to ask for, when Apple's spec gives an endpoint its own
   * (diagnostic logs answer application/vnd.apple.diagnostic-logs+json; asking
   * for plain JSON there risks a 406). Default: application/json.
   */
  accept?: string;
}

/** Only JSON media types may be asked for: the answer is always parsed as JSON. */
const JSON_MEDIA_TYPE = /^application\/([a-z0-9.+-]+\+)?json$/;

/** One page of a collection. */
export interface Page {
  doc: JsonApiDocument;
  items: JsonApiResource[];
  /** Apple's total for the whole collection, when it sent one. */
  total?: number;
  /** Cursor for the next page (pass back as page_token), if there is one. */
  nextCursor?: string;
}

const RETRYABLE_SERVER_STATUSES = new Set([500, 502, 503, 504]);
/** Never wait longer than this for a Retry-After header; a longer wait is reported instead. */
const MAX_RETRY_WAIT_MS = 10_000;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Encode ONE path segment (an app ID, a version ID...). Refuses values that
 * would change the path's shape once decoded ("", "." and "..").
 */
export function seg(value: string | number): string {
  const text = String(value);
  if (text === '' || text === '.' || text === '..') throw new AscError('invalid_request', `Invalid value for a URL path: ${JSON.stringify(text)}.`);
  return encodeURIComponent(text);
}

/** Refuse anything but an API path such as /v1/apps/123 (no scheme, host, query, fragment or dot segments). */
function assertApiPath(path: string): void {
  if (!/^\/v\d+\//.test(path) || path.startsWith('//') || path.includes('://') || /[?#\\\s]/.test(path)) {
    throw new AscError('invalid_request', `Refusing request path ${JSON.stringify(path)}: only App Store Connect API paths (/v1/...) are allowed.`);
  }
  if (path.split('/').some(part => part === '.' || part === '..')) {
    throw new AscError('invalid_request', `Refusing request path ${JSON.stringify(path)}: dot segments are not allowed.`);
  }
}

/** Throws unless the URL is https on the App Store Connect API host (no port, no user info). */
export function assertAllowedUrl(url: URL): URL {
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname) || url.port !== '' || url.username || url.password) {
    throw new AscError('invalid_request', `Refusing to send credentials to ${url.protocol}//${url.host}: that host is not on the allowlist.`);
  }
  return url;
}

export interface AscClientOptions {
  tokens: TokenProvider;
  /** Who we sign in as, for error messages, e.g. "API key 2X9R4HXF34 (issuer 69a6de7a…)". */
  account: string;
  /** Where to fix the credentials, for error messages. */
  credentialHint: string;
  fetchImpl?: typeof fetch;
  /** Per request (default 60 s). */
  timeoutMs?: number;
  /** Largest JSON response body we read (default 20 MB). */
  maxResponseBytes?: number;
  /** Largest report we hold in memory, compressed or not (default 50 MB). */
  maxReportBytes?: number;
  /** Base delay before a retry (default 500 ms; tests use 0). */
  retryDelayMs?: number;
  /** Retries for requests that are safe to repeat (default 2). */
  maxRetries?: number;
}

interface SendOptions {
  body?: unknown;
  accept: string;
  /** Safe to send again after a timeout or server error. */
  repeatable: boolean;
  /** Changes something (for "outcome unknown" messages). */
  write: boolean;
  /** Send the signed token (only to the API host). */
  auth: boolean;
  /** Turns a final error status into an AscError, for hosts that don't answer like Apple's API. */
  mapError?: (status: number) => AscError;
}

export class AscClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxReportBytes: number;
  private readonly retryDelayMs: number;
  private readonly maxRetries: number;

  constructor(private readonly options: AscClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxResponseBytes = options.maxResponseBytes ?? 20 * 1024 * 1024;
    this.maxReportBytes = options.maxReportBytes ?? 50 * 1024 * 1024;
    this.retryDelayMs = options.retryDelayMs ?? 500;
    this.maxRetries = options.maxRetries ?? 2;
  }

  /** Who this client signs in as (for messages). */
  get account(): string {
    return this.options.account;
  }

  /** Build the full URL for an API path (exported for tests). */
  buildUrl(path: string, query: Query = {}): URL {
    assertApiPath(path);
    const url = new URL(API_BASE + path);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === '') continue;
      url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }
    return assertAllowedUrl(url);
  }

  /** GET a JSON:API document. */
  async get<T = JsonApiDocument>(path: string, query?: Query): Promise<T> {
    return (await this.request<T>('GET', path, { query })) as T;
  }

  /**
   * Send one request and parse the JSON answer (undefined for an empty body,
   * e.g. 204 No Content). Throws AscError with a fix-it message for every failure.
   */
  async request<T = JsonApiDocument>(method: Method, path: string, opts: RequestOptions = {}): Promise<T | undefined> {
    const url = this.buildUrl(path, opts.query);
    const accept = opts.accept ?? 'application/json';
    if (!JSON_MEDIA_TYPE.test(accept)) throw new AscError('invalid_request', `Refusing to ask for ${JSON.stringify(accept)}: only JSON answers are read.`);
    const readOnly = method === 'GET' || opts.readOnly === true;
    const res = await this.send(method, url, {
      body: opts.body,
      accept,
      repeatable: readOnly || method === 'DELETE',
      write: !readOnly,
      auth: true,
    });
    return this.readJson<T>(res, url.host);
  }

  /** One page of a collection: `limit` items, starting at `cursor` (a page_token from an earlier page). */
  async page(path: string, query: Query = {}, paging: { limit?: number; cursor?: string } = {}): Promise<Page> {
    const doc = await this.get(path, { ...query, limit: paging.limit, cursor: paging.cursor });
    return { doc: doc ?? {}, items: resourcesOf(doc), total: pageTotal(doc), nextCursor: nextCursor(doc) };
  }

  /**
   * Every item of a collection, page by page (Apple returns at most 200 per
   * page). Stops after `maxPages` and says so with `truncated`, so a huge
   * collection can't run forever.
   */
  async all(path: string, query: Query = {}, maxPages = 10): Promise<{ items: JsonApiResource[]; included: JsonApiResource[]; total?: number; truncated: boolean }> {
    const items: JsonApiResource[] = [];
    const included: JsonApiResource[] = [];
    let cursor: string | undefined;
    let total: number | undefined;
    for (let page = 0; page < maxPages; page++) {
      const result = await this.page(path, query, { limit: 200, cursor });
      items.push(...result.items);
      included.push(...(result.doc.included ?? []));
      total ??= result.total;
      cursor = result.nextCursor;
      if (!cursor) return { items, included, total, truncated: false };
    }
    return { items, included, total, truncated: true };
  }

  /**
   * Download a sales or finance report. Apple answers with a gzip-compressed
   * TSV (tab-separated) file, which is decompressed and returned as text, never
   * written to disk. Size is capped before and after decompression.
   */
  async downloadReport(path: string, query: Query): Promise<string> {
    const url = this.buildUrl(path, query);
    const res = await this.send('GET', url, { accept: 'application/a-gzip', repeatable: true, write: false, auth: true });
    return this.decodeReport(await this.readBytes(res, this.maxReportBytes, 'report'));
  }

  /**
   * Download one analytics report file from the pre-signed link Apple put in
   * its answer (see the note at the top of this file). Call it ONLY with a link
   * read from Apple's response in the same tool call, never with a tool
   * argument. No token is sent: the link carries its own short-lived signature.
   * Retried like any read (it changes nothing), except when the link was
   * refused (expired), which a retry can't fix.
   */
  async downloadSignedFile(link: string): Promise<string> {
    const url = assertSignedFileUrl(link);
    const res = await this.send('GET', url, {
      accept: '*/*',
      repeatable: true,
      write: false,
      auth: false,
      mapError: status =>
        status === 401 || status === 403
          ? new AscError(
              'upstream',
              `The report file's download link was refused (HTTP ${status}): Apple's links expire within minutes. Call the ` +
                'tool again: it asks Apple for fresh links.',
              status,
            )
          : new AscError('upstream', `Downloading the report file from ${url.host} failed (HTTP ${status}). Try again in a moment.`, status),
    });
    return this.decodeReport(await this.readBytes(res, this.maxReportBytes, 'report'));
  }

  /**
   * Apple's public lookup API for one app in one App Store country: the average
   * star rating and rating count. Fixed URL, no credentials.
   */
  async lookupApp(appId: string, country: string): Promise<unknown> {
    if (!/^\d{1,15}$/.test(appId)) throw new AscError('invalid_request', 'The rating lookup needs the numeric Apple ID of the app.');
    if (!/^[a-z]{2}$/i.test(country)) throw new AscError('invalid_request', 'The rating lookup needs a two-letter country code, e.g. "us".');
    const url = new URL(LOOKUP_URL);
    url.searchParams.set('id', appId);
    url.searchParams.set('country', country.toLowerCase());
    if (url.protocol !== 'https:' || url.hostname !== LOOKUP_HOST) throw new AscError('invalid_request', 'Refusing to call an unexpected host.');
    const res = await this.send('GET', url, { accept: 'application/json', repeatable: true, write: false, auth: false });
    return this.readJson(res, url.host);
  }

  // ===========================================================================
  // Internals
  // ===========================================================================

  /** Send a request, retrying only what is safe to repeat. Returns an OK response or throws AscError. */
  private async send(method: Method, url: URL, opts: SendOptions): Promise<Response> {
    // Set once an earlier attempt may have reached Apple (timeout, dropped connection, 5xx).
    let unclearEarlierAttempt = false;

    for (let attempt = 0; ; attempt++) {
      const canRetry = attempt < this.maxRetries;
      const headers: Record<string, string> = { Accept: opts.accept, 'User-Agent': USER_AGENT };
      if (opts.auth) headers.Authorization = `Bearer ${this.options.tokens.getToken()}`;
      if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

      let res: Response;
      try {
        res = await this.fetchImpl(url.toString(), {
          method,
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          redirect: 'error', // Apple's API never redirects; refuse rather than follow
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        if (opts.repeatable && canRetry) {
          unclearEarlierAttempt = true;
          await sleep(this.backoff(attempt));
          continue;
        }
        throw this.networkError(error, opts.write, url.host);
      }

      if (res.ok) return res;

      // Rate limited: Apple refused the request before doing anything, so any method may try again.
      if (res.status === 429 && canRetry) {
        const wait = this.retryAfter(res);
        if (wait === undefined || wait <= MAX_RETRY_WAIT_MS) {
          await res.body?.cancel().catch(() => undefined);
          await sleep(wait ?? this.backoff(attempt));
          continue;
        }
      }
      if (opts.repeatable && canRetry && RETRYABLE_SERVER_STATUSES.has(res.status)) {
        unclearEarlierAttempt = true;
        await res.body?.cancel().catch(() => undefined);
        await sleep(Math.min(this.retryAfter(res) ?? this.backoff(attempt), MAX_RETRY_WAIT_MS));
        continue;
      }
      // A DELETE retried after an unclear failure: "not found" means the first attempt already removed it.
      if (method === 'DELETE' && res.status === 404 && unclearEarlierAttempt) {
        await res.body?.cancel().catch(() => undefined);
        return new Response(null, { status: 204 });
      }

      if (opts.mapError) {
        await res.body?.cancel().catch(() => undefined);
        throw opts.mapError(res.status);
      }
      throw apiError(res.status, await this.readErrorBody(res), {
        account: this.options.account,
        credentialHint: this.options.credentialHint,
        write: opts.write,
      });
    }
  }

  /**
   * A report's bytes as text: gzip is recognised by its first two bytes (Apple
   * doesn't always say so in the headers) and unzipped with a cap, because a
   * small compressed file can unpack to something huge.
   */
  private decodeReport(bytes: Buffer): string {
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      try {
        return gunzipSync(bytes, { maxOutputLength: this.maxReportBytes }).toString('utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw this.tooLarge('report');
        throw new AscError('upstream', 'Apple sent a report that could not be decompressed. Try again in a moment.');
      }
    }
    return bytes.toString('utf8');
  }

  /** Read a JSON body within the size limit. Empty bodies (204, some DELETEs) give undefined. */
  private async readJson<T>(res: Response, host: string): Promise<T | undefined> {
    const text = (await this.readBytes(res, this.maxResponseBytes, 'response')).toString('utf8');
    if (!text.trim()) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new AscError('upstream', `${host} sent a response that is not valid JSON. Try again in a moment.`, res.status);
    }
  }

  /** Read a body as bytes, refusing anything over `max` (announced or actual). */
  private async readBytes(res: Response, max: number, what: 'response' | 'report'): Promise<Buffer> {
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > max) {
      await res.body?.cancel().catch(() => undefined);
      throw this.tooLarge(what);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > max) throw this.tooLarge(what);
    return bytes;
  }

  /** Apple's JSON:API error body, if it sent one (it is small; anything odd is ignored). */
  private async readErrorBody(res: Response): Promise<AppleErrorBody | undefined> {
    try {
      const text = (await this.readBytes(res, 1024 * 1024, 'response')).toString('utf8');
      const parsed = JSON.parse(text) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as AppleErrorBody) : undefined;
    } catch {
      return undefined;
    }
  }

  private tooLarge(what: 'response' | 'report'): AscError {
    const limit = what === 'report' ? this.maxReportBytes : this.maxResponseBytes;
    const mb = Math.round(limit / 1024 / 1024);
    return new AscError(
      'upstream',
      what === 'report'
        ? `This report is larger than this server's ${mb} MB limit. Ask for a shorter period or a SUMMARY report.`
        : `Apple's response is larger than this server's ${mb} MB limit. Ask for fewer results (a smaller limit or a narrower filter).`,
    );
  }

  private networkError(error: unknown, write: boolean, host: string): AscError {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    if (write) {
      return new AscError(
        'outcome_unknown',
        `${timedOut ? `Apple did not answer within ${Math.round(this.timeoutMs / 1000)}s` : `The connection to ${host} failed`} while making ` +
          'the change, so it may or may not have been made. Check the current state (with the matching list or get tool) ' +
          'before trying again.',
      );
    }
    return timedOut
      ? new AscError('timeout', `Apple did not answer within ${Math.round(this.timeoutMs / 1000)}s. Try again in a moment.`)
      : new AscError('network', `Could not reach ${host}. Try again in a moment.`);
  }

  /** Exponential backoff: 500 ms, 1 s, 2 s... (0 in tests). */
  private backoff(attempt: number): number {
    return this.retryDelayMs * 2 ** attempt;
  }

  /** Retry-After in milliseconds, when Apple sends one. */
  private retryAfter(res: Response): number | undefined {
    const seconds = Number(res.headers.get('retry-after'));
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return seconds * 1000;
  }
}
