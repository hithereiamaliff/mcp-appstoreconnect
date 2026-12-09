# AGENTS.md

Guidance for AI coding assistants (Claude Code, Cursor, etc.) working on this repository.

## What this is

A TypeScript MCP server for Apple App Store Connect, built on the TechMavie v2 pattern (same as `mcp-googleplayconsole`, `mcp-googlesearchconsole`, `mcp-forgejo` and `mcp-zerobounce`): stateless Streamable HTTP with per-request isolation, mcp-key-service integration, plus a stdio CLI. It talks to the App Store Connect API with plain `fetch` and signs its ES256 tokens with `node:crypto`; there is no SDK or JWT dependency. Most tools are adapted from mgcrea/mcp-appstore-connect v0.33.0 (MIT, see NOTICE), moved from MCP SDK v2 to v1.

## Commands

```bash
npm install
npm run typecheck       # tsc --noEmit
npm test                # node --import tsx --test tests/*.test.ts
npm run build           # → dist/
npm run dev             # HTTP server via tsx
npm run docs:tools      # regenerate TOOLS.md (run after changing any tool)
npm run smoke           # read-only live check; needs an API key in .env
```

## Architecture

```
src/http-server.ts ─┐                     ┌─ src/tools/<group>.ts   (defineTool objects)
src/cli.ts ─────────┴─ src/index.ts ──────┤  src/tools/shared.ts    (presets, schema factories, resolveApp, list/get/write results)
   (auth, key service,  createAscServer   └─ src/apple/client.ts    (host allowlist, seg(), safe retries, cursor paging, limits, reports)
    read-only per        + ALL_TOOLS            src/apple/auth.ts   (API key parts, .p8 rebuild, ES256 token, TokenProvider)
    request)             + write gating         src/apple/errors.ts (Apple errors → fix-it messages, associatedErrors)
                                                src/apple/jsonapi.ts (JSON:API flattening, related IDs, cursors)
```

- `src/utils/`: `key-service.ts`, `analytics.ts`, `security.ts`, `format.ts`.
- Tool groups (one file each in `src/tools/`): `meta`, `apps`, `versions`, `submissions`, `appinfo`, `pricing`, `iap`, `media`, `experiments`, `builds`, `testflight`, `reviews`, `reports`, `analytics`, `users`, `provisioning`.

## Adding or changing a tool

1. Add a `defineTool({...})` to the right `src/tools/<group>.ts` and include it in that file's exported array. The order of the array is the listing order.
2. **Naming:** `asc_<verb>_<noun>`. Read verbs: hello, list, get. Write verbs: create, update, delete, set, submit, release, cancel, reply, invite, add, remove, enable, disable, register, revoke, reorder, apply, expire (the tests check this). Give it a short `title` and a description of 60 to 800 characters (what it does, when to use it, related tools, what can't be undone).
3. **Annotations:** pick a preset from `shared.ts`: `READ_ONLY`; `WRITE` (adds something new); `UPDATE` (overwrites existing state, repeatable); `DESTRUCTIVE` (deletes, sends something to App Review or to customers, is public, or can't be undone). Anything not read-only is hidden unless the connection allows writes.
4. **Confirm guard:** every `DESTRUCTIVE` tool, and only those, takes `...confirmShape('<what>')`. Without `confirm: true` it returns `previewResult(...)` and sends no write (reads that make the preview useful are fine). The tests enforce this both ways.
5. **Schemas:** build them only from factory helpers (`appIdSchema()`, `idSchema()`, `limitSchema()`, `pageTokenSchema()`, `responseFormatSchema()`, `platformSchema()`, `localeSchema()`, `territorySchema()`, `dateSchema()`...), called once per use. Reusing a zod instance produces `$ref`, which strict clients reject. `.describe()` every parameter; the tests enforce both rules.
6. **Apps:** app-scoped tools take `app_id: appIdSchema()` and call `await resolveApp(ctx, args.app_id)` (Apple ID or bundle ID, falling back to the connection's default app).
7. **Requests to Apple:** use `ctx.getClient()`: `get`, `page` (one page with `limit` and `cursor: args.page_token`), `all`, `request(method, path, { query, body })`, `downloadReport`, `lookupApp`, and `downloadSignedFile` for analytics report files (only with a link read from Apple's answer in the same call). Build paths with `seg(value)` for every ID. Never build URLs from user input (paging uses the cursor, not `links.next`).
8. **Output:** list tools return `listResult(...)` (markdown table or JSON `{ count, total, next_page_token, <items> }`); get tools `resourceResult(...)` or a custom `formatResult(format, markdown, json)`; write tools `writeResult(...)` with the flattened resource. JSON is a compact projection (`flatten()` gives `{ id, ...attributes }`).
9. **Untrusted text:** customer reviews, tester feedback, crash logs and diagnostics go through `untrusted()` in markdown and carry an `untrusted_text_note` in JSON.
10. **Errors:** throw `InputError` for bad input (before calling Apple where possible); let `AscError` propagate. Never put the private key or tokens in messages.
11. Add behaviour tests (`fakeApple` + `connect` from `tests/helpers.ts`; the fake checks every token like Apple does), then run `npm run docs:tools`.

## Rules

- Never store the API key or tokens in `process.env` (HTTP mode), module state or logs. They exist only in the per-request closure in `createAscServer`.
- The token only goes to `api.appstoreconnect.apple.com` (`ALLOWED_HOSTS`, checked on every request). The public lookup API (`itunes.apple.com`) gets no token. Never fetch a URL that came from a user or a tool argument.
- The one exception for URLs from Apple's responses: analytics report files. Apple serves them from short-lived, pre-signed links (its Amazon S3 buckets) in the segments answer. `downloadSignedFile` takes such a link only from Apple's answer in the same tool call, only for https on `SIGNED_FILE_HOSTS` (Apple's hosts and its `asp-<region>` S3 buckets), sends no token, refuses redirects and caps the size before and after unzipping. Don't widen this to other responses, and don't show the links unless asked (anyone holding one can read the file until it expires).
- Never read or write local files on behalf of callers (no uploads from paths, no `savePath`, no downloads to disk), in either transport.
- Retries only for requests that are safe to repeat (GET, DELETE; 429 for any method). Never retry a POST or PATCH after a timeout or server error: report "outcome unknown".
- Tokens are valid for 15 minutes; never more than Apple's 20.
- The HTTP server is stateless. Don't add sessions.
- Keep dependencies minimal. The runtime deps are the MCP SDK, express, cors and zod.
- Commit style: conventional commits (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `build:`).

## Deployment

The `deploy-vps.yml` workflow runs the tests on push to `main`, then deploys over SSH to `/opt/mcp-servers/appstoreconnect` (Docker, `127.0.0.1:${MCP_HOST_PORT}` (default 8104; check it is free with `ss -tlnp`), nginx `location /appstoreconnect/`). The MCP fleet runs on netcup2. See [deploy/DEPLOYMENT.md](deploy/DEPLOYMENT.md). The key-service side is the `app-store-connect` connector in `hithereiamaliff/mcp-key-service` (`src/connectors.ts`; its fields are listed in DEPLOYMENT.md). If you add or rename a credential field in `src/utils/key-service.ts`, or change how `normalizePrivateKey` reads keys, change the connector to match. When giving VPS steps, write commands that need no manual editing: detect values on the server, back up first, and roll back automatically.
