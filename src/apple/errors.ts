/**
 * Errors raised while talking to Apple, with messages written for the person
 * using the AI client: what went wrong and how to fix it.
 *
 * The private key and the signed token never appear in these messages. Apple's
 * own error text is included (shortened): it comes from Apple, not from third
 * parties, and usually names the exact problem.
 *
 * App Store Connect answers errors in JSON:API form:
 *   { "errors": [ { "status": "409", "code": "STATE_ERROR", "title": "...", "detail": "...",
 *                   "meta": { "associatedErrors": { "/v1/appInfos/…": [ { "code": "...", "detail": "..." } ] } } } ] }
 * The "associatedErrors" are where a refused App Review submission says WHAT is
 * missing (a category, an age rating, export compliance...), so they are always
 * spelled out (idea from mgcrea/mcp-appstore-connect, MIT; see NOTICE).
 */

export type AscErrorKind =
  | 'config' //           no usable credentials on this connection
  | 'auth' //             Apple rejected the API key (HTTP 401)
  | 'permission' //       HTTP 403: the key's role can't do this, or an agreement is missing
  | 'not_found' //        HTTP 404
  | 'conflict' //         HTTP 409: the resource is in the wrong state, or a duplicate
  | 'quota' //            HTTP 429: Apple's hourly request limit
  | 'invalid_request' //  HTTP 400 / 422
  | 'upstream' //         HTTP 5xx on a read, or a response we can't read
  | 'network' //          Apple could not be reached
  | 'timeout' //          Apple did not answer in time
  | 'outcome_unknown'; // a write whose result we could not see

/** One entry of Apple's JSON:API "errors" array. */
export interface AppleErrorEntry {
  id?: string;
  status?: string;
  code?: string;
  title?: string;
  detail?: string;
  source?: { pointer?: string; parameter?: string };
  meta?: { associatedErrors?: Record<string, AppleErrorEntry[]> };
}

export interface AppleErrorBody {
  errors?: AppleErrorEntry[];
}

export class AscError extends Error {
  constructor(
    public readonly kind: AscErrorKind,
    message: string,
    /** HTTP status from Apple, when there was one. */
    public readonly status?: number,
    /** Apple's error entries, for code that needs to look at them (never shown raw). */
    public readonly appleErrors: AppleErrorEntry[] = [],
  ) {
    super(message);
    this.name = 'AscError';
  }
}

/**
 * Raised for tool input that can't be used (a bundle ID that matches no app, an
 * option that needs another one...). Shown to the model as-is so it can correct
 * the call. Nothing was sent to Apple, or nothing was changed.
 */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

/** Shorten text to one line of at most `max` characters. */
function oneLine(text: string, max = 600): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** "CODE: detail" for each error entry (at most five), on one line. */
export function appleMessage(body: AppleErrorBody | undefined, fallback: string): string {
  const entries = (body?.errors ?? []).slice(0, 5).map(entry => {
    const head = [entry.code, entry.detail || entry.title].filter(Boolean).join(': ');
    const pointer = entry.source?.pointer || entry.source?.parameter;
    return pointer ? `${head} (at ${pointer})` : head;
  });
  const message = entries.filter(Boolean).join('; ');
  return oneLine(message || fallback);
}

/**
 * Apple's nested "associatedErrors", flattened to "resource: CODE — detail".
 * A refused review submission lists every missing piece here.
 */
export function associatedErrors(body: AppleErrorBody | undefined): string[] {
  const lines: string[] = [];
  for (const outer of body?.errors ?? []) {
    for (const [resource, nested] of Object.entries(outer.meta?.associatedErrors ?? {})) {
      for (const error of nested ?? []) {
        const what = [error.code, error.detail || error.title].filter(Boolean).join(' — ');
        lines.push(oneLine(`${resource}: ${what}`, 300));
      }
    }
  }
  return lines.slice(0, 20);
}

/**
 * True when `error` is an Apple answer carrying this error code (exact, or a
 * prefix ending in "."), and, if given, a detail matching `detail`.
 */
export function hasAppleError(error: unknown, code: string, detail?: RegExp): boolean {
  if (!(error instanceof AscError)) return false;
  return error.appleErrors.some(entry => {
    const entryCode = entry.code ?? '';
    const codeMatches = entryCode === code || (code.endsWith('.') && entryCode.startsWith(code));
    return codeMatches && (!detail || detail.test(`${entry.detail ?? ''} ${entry.title ?? ''}`));
  });
}

export interface ApiErrorContext {
  /** Who the server signs in as, e.g. "API key 2X9R4HXF34 (issuer 69a6de7a…)". */
  account: string;
  /** Where to fix the credentials (portal, headers or env vars). */
  credentialHint: string;
  /** True for requests that change something (POST/PATCH/DELETE that aren't reads). */
  write: boolean;
}

/** The roles each kind of call needs, for permission errors. */
const ROLE_HINT =
  'API keys get their access from the role chosen when the key was created (App Store Connect → Users and Access → ' +
  'Integrations → App Store Connect API): "Admin" or "App Manager" for app, version, pricing and TestFlight changes; ' +
  '"Developer" for builds and TestFlight; "Marketing" for metadata; "Customer Support" for customer reviews; ' +
  '"Sales" or "Finance" for sales and finance reports; "Admin" for users, certificates, devices and bundle IDs. ' +
  'A role can\'t be changed afterwards: create a new key with the right role.';

/** Turn an HTTP error from App Store Connect into an AscError with a fix-it message. */
export function apiError(status: number, body: AppleErrorBody | undefined, ctx: ApiErrorContext): AscError {
  const message = appleMessage(body, `HTTP ${status}`);
  const codes = (body?.errors ?? []).map(e => (e.code ?? '').toUpperCase());
  const nested = associatedErrors(body);
  const because = nested.length ? ` Apple lists what is missing: ${nested.join('; ')}.` : '';
  const make = (kind: AscErrorKind, text: string) => new AscError(kind, text, status, body?.errors ?? []);

  if (status === 401) {
    return make(
      'auth',
      `Apple did not accept the sign-in for ${ctx.account} (${message}). Check that the Issuer ID, Key ID and private key ` +
        'belong together, that the key has not been revoked (Users and Access → Integrations), and that it is a Team key ' +
        `(Individual keys are not supported). ${ctx.credentialHint}`,
    );
  }

  if (status === 403) {
    if (codes.some(code => code.includes('AGREEMENT'))) {
      return make(
        'permission',
        `Apple refused the request because an agreement is missing or expired (${message}). The Account Holder must ` +
          'accept the latest agreements in App Store Connect → Business (or the Apple Developer website), then try again.',
      );
    }
    return make('permission', `Apple refused the request for ${ctx.account} (${message}). ${ROLE_HINT}`);
  }

  if (status === 404) {
    return make('not_found', `Not found: ${message}. Check the ID (the matching list tool shows valid IDs).`);
  }

  if (status === 409) {
    return make('conflict', `Apple refused the change: ${message}.${because} Nothing was changed.`);
  }

  if (status === 400 || status === 422) {
    return make('invalid_request', `Apple rejected the request: ${message}.${because}`);
  }

  if (status === 429) {
    return make(
      'quota',
      `Apple's request limit for this API key is used up for now (${message}). App Store Connect allows a few ` +
        'thousand requests an hour per key; wait a few minutes and try again.',
    );
  }

  if (status >= 500) {
    if (ctx.write) {
      return make(
        'outcome_unknown',
        `Apple returned a server error (HTTP ${status}) while making the change, so it may or may not have been made. ` +
          'Check the current state (with the matching list or get tool) before trying again.',
      );
    }
    return make('upstream', `Apple returned a server error (HTTP ${status}). Try again in a moment.`);
  }

  return make('upstream', `Unexpected response from Apple (HTTP ${status}): ${message}`);
}
