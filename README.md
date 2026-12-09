# App Store Connect MCP Server

An MCP (Model Context Protocol) server for Apple [App Store Connect](https://appstoreconnect.apple.com). It lets Claude and other AI assistants check how an iOS or Mac app is doing (versions, builds, reviews, ratings, sales), prepare and submit releases safely, edit the store text in every language, manage prices and in-app purchases, run TestFlight, answer customer reviews, and look after bundle IDs, devices and certificates.

**121 tools**: 64 read-only tools that are always available, and 57 that change App Store Connect, which appear only when a connection allows writes. 27 of those send something to Apple or to customers, or can't be undone, so they only preview until called with `confirm: true`. Every tool is annotated read-only or destructive, so clients know when to ask first. Run it hosted (multi-user, via [mcp-key-service](https://mcpkeys.techmavie.digital)) or locally over stdio.

**Hosted endpoint:** `https://mcp.techmavie.digital/appstoreconnect/mcp/usr_YOUR_KEY`

## What it can do

| Group | Tools |
|---|---|
| **Overview** | `asc_get_app` (the live version and build per platform, and the version in progress), `asc_list_live_versions` (the same for every app), `asc_list_apps`, `asc_update_app`*, `asc_hello` |
| **Versions** | `asc_list_versions`, `asc_get_version`, `asc_create_version`*, `asc_update_version`*, "What's New" and descriptions per language (list, get, create*, update*), `asc_set_version_build`*, `asc_release_version`**, phased release (get, create*, pause or resume*, `asc_release_to_all_users`**) |
| **App Review** | `asc_list_review_submissions`, `asc_submit_version_for_review`**, `asc_submit_items_for_review`**, `asc_remove_version_from_submission`**, `asc_remove_submission_items`**, `asc_cancel_review_submission`**, App Review contact and demo account (get, set*) |
| **App info** | name, subtitle and privacy policy per language (list, get, update*), categories (list, set*), age rating answers (get, update*) |
| **Pricing** | `asc_list_app_price_points`, `asc_get_app_price_schedule`, `asc_set_app_price`** |
| **In-app purchases** | list, get, update*, text per language (list, create*, update*, delete**), price points, price schedule, `asc_set_in_app_purchase_price`**, availability (get, set**), Family Sharing**, review screenshot (get, delete**), `asc_submit_in_app_purchase_for_review`** |
| **Screenshots and previews** | screenshot and preview sets, screenshots, previews, reorder*, poster frame*, deletes**; the asset library (specs, assets, placements, create* and reorder* placements, deletes**) |
| **Product page tests** | `asc_list_experiments`, `asc_get_experiment`, `asc_create_experiment`*, `asc_update_experiment`**, `asc_delete_experiment`**, `asc_apply_treatment`** |
| **Builds** | `asc_list_builds`, `asc_list_diagnostic_signatures` (hangs, disk writes, launches), `asc_get_diagnostic_logs`, `asc_list_asset_packs` |
| **TestFlight** | beta groups, testers, feedback, crash reports and logs; `asc_create_beta_group`*, `asc_invite_beta_tester`*, add* or remove* testers in a group |
| **Customer reviews** | `asc_list_customer_reviews` (filter by stars, country, answered), `asc_get_rating_summary` (the star rating per country), `asc_reply_to_review`**, `asc_delete_review_response`** |
| **Reports** | `asc_get_sales_report`, `asc_get_finance_report` (returned as text with a summary) |
| **Analytics** | `asc_get_analytics_report` (impressions, page views, downloads, installs, sessions in one call), `asc_get_analytics_status`, the step-by-step requests, reports, instances and files, `asc_get_analytics_report_data`, `asc_create_analytics_report_request`* |
| **Team and provisioning** | `asc_list_users`, bundle IDs (list, get, create*), capabilities (list, enable*, disable**), devices (list, register*), certificates (list, get, create*, revoke**) |

\* write tools, only with "Allow Write Tools". \*\* write tools that also preview until `confirm: true`. Full parameter reference: [TOOLS.md](TOOLS.md).

Examples of what to ask:

- "What is live on the App Store for my app, and what is in review?"
- "Read this week's one- and two-star reviews and draft replies. Don't post them yet."
- "What's our average rating in Malaysia, Singapore and the US?"
- "Create version 2.4, attach build 312 and write the What's New text in English and Malay."
- "Submit version 2.4 for review." (You get a preview first, then Apple's list of anything missing.)
- "Pause the phased release: crashes are up."
- "How many downloads did we get yesterday, by country?"

## Safety

Releasing to customers, replying in public and changing prices are not things an assistant should do by accident, and reviews and crash logs are written by strangers. So:

- **Preview before acting.** Tools that send something to Apple or to customers, or can't be undone (submitting for review, releasing, public review replies, price and availability changes, deletions, revoking certificates), only return a preview unless the call says `confirm: true`. The assistant shows you the preview and asks first.
- **Write tools are opt-in.** Without "Allow Write Tools" they aren't even listed; `?read_only=true` hides them for one client.
- **No blind retries.** Only reads (and deletes) are retried. A change whose answer was lost (timeout, dropped connection, server error) is reported as **outcome unknown**, never repeated, and multi-step changes (like a submission) say exactly what was already done.
- **Only Apple, only by ID.** The signed token only goes to `api.appstoreconnect.apple.com`, every ID is encoded into the URL, and no URL from a tool argument is ever fetched. The single link taken from Apple's answers is the short-lived download link of an analytics report file: read in the same call, only from Apple's hosts or Apple's Amazon S3 buckets, without the token, and never shown unless asked for.
- **No files.** The server never reads or writes files: builds come from Xcode or Transporter, screenshots and previews from App Store Connect or CI, and reports are returned as text.
- **Untrusted text is fenced.** Customer reviews, tester feedback and crash logs are shown as data and labelled so the model doesn't follow instructions inside them.

## Quick start

### Option 1: Hosted (recommended)

1. Create an **App Store Connect API key** (a Team key): Users and Access → Integrations → App Store Connect API. You need its **Issuer ID**, **Key ID** and the **.p8 file**. Step by step, including which role to choose: [deploy/DEPLOYMENT.md → Creating an App Store Connect API key](deploy/DEPLOYMENT.md#creating-an-app-store-connect-api-key).
2. Sign in at **https://mcpkeys.techmavie.digital** and create an **App Store Connect** connection with those three values (paste the whole .p8 file; its line breaks disappear in the one-line field, which is fine). Optionally set a default app, your vendor number for sales reports, and allow write tools.
3. Add the server to your MCP client:

   ```json
   {
     "mcpServers": {
       "app-store-connect": {
         "type": "http",
         "url": "https://mcp.techmavie.digital/appstoreconnect/mcp/usr_YOUR_KEY"
       }
     }
   }
   ```

   Clients that support custom headers can keep the key out of the URL: `POST https://mcp.techmavie.digital/appstoreconnect/mcp` with `Authorization: Bearer usr_YOUR_KEY`. Add `?read_only=true` to hide the write tools for one client.

### Option 2: Local (stdio)

```json
{
  "mcpServers": {
    "app-store-connect": {
      "command": "npx",
      "args": ["-y", "github:hithereiamaliff/mcp-appstoreconnect"],
      "env": {
        "ASC_ISSUER_ID": "69a6de7a-1234-47e3-e053-5b8c7c11a4d1",
        "ASC_KEY_ID": "2X9R4HXF34",
        "ASC_PRIVATE_KEY_FILE": "C:/keys/AuthKey_2X9R4HXF34.p8",
        "ASC_DEFAULT_APP": "com.example.app"
      }
    }
  }
}
```

Add `"ASC_ALLOW_WRITES": "true"` for the write tools and `"ASC_VENDOR_NUMBER"` for sales and finance reports.

### Option 3: Self-hosted HTTP

Run your own instance (see [deploy/DEPLOYMENT.md](deploy/DEPLOYMENT.md)) and authenticate with headers:

```bash
curl -X POST https://your-host/appstoreconnect/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "X-API-Key: $MCP_API_KEY" \
  -H "X-ASC-Issuer-Id: $ISSUER_ID" \
  -H "X-ASC-Key-Id: $KEY_ID" \
  -H "X-ASC-Private-Key: $(base64 -w0 AuthKey_$KEY_ID.p8)" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Good to know

- **Apps** are named by `app_id`: the app's Apple ID (the number in its App Store URL; `asc_list_apps` shows it) or its bundle ID.
- **The live build** is the one attached to the version that is on sale, usually older than the newest build in `asc_list_builds` (that one is typically on TestFlight or in review). `asc_get_app` shows both.
- **The API key's role** decides what works. App Manager covers most things; users, certificates and devices need Admin; reports need Sales or Finance. `asc_hello` shows whether the key works.
- **The star rating** isn't in the App Store Connect API: it comes from Apple's public lookup API, per country.
- **Sales reports** need your vendor number and lag a day; Apple has no report for days without sales.
- **Analytics** (impressions, page views, downloads, sessions, crashes) come from report files Apple produces once an analytics report request exists (`asc_create_analytics_report_request`, a day or two ahead). `asc_get_analytics_report` picks the report, reads its files from Apple's short-lived links and returns a summary with the dates the data really covers. Apple leaves out rows with fewer than five users.
- **Uploading** builds, screenshots and previews isn't possible here: use Xcode, Transporter, CI or the website. Everything else about those files (order, deletion, poster frames, the asset library) is.
- **Resetting the rating summary** is only possible on the App Store Connect website.

## Authentication modes

| Mode | How | Credentials come from |
|---|---|---|
| Hosted | `/mcp/usr_KEY`, `Authorization: Bearer usr_KEY`, `X-API-Key: usr_KEY` or `?api_key=usr_KEY` | mcp-key-service, per request |
| Self-hosted | `X-API-Key: <MCP_API_KEY>` + `X-ASC-Issuer-Id` + `X-ASC-Key-Id` + `X-ASC-Private-Key` (the .p8 on one line, or base64 of it) | the request headers (or the server's `ASC_*` variables) |
| Local | stdio | `ASC_ISSUER_ID`, `ASC_KEY_ID`, `ASC_PRIVATE_KEY_FILE` / `ASC_PRIVATE_KEY` |

Optional headers in self-hosted mode: `X-ASC-Default-App`, `X-ASC-Vendor-Number`, `X-ASC-Allow-Writes: yes`, `X-ASC-Read-Only: true`.

## HTTP endpoints

| Endpoint | Description |
|---|---|
| `POST /mcp/{usr_key}` | MCP (hosted) |
| `POST /mcp` | MCP (header or query auth) |
| `GET /health` | Health check |
| `GET /.well-known/mcp/server-card.json` | Static tool list for registries |
| `GET /analytics`, `/analytics/tools` | Usage stats (needs `X-API-Key: <MCP_API_KEY>`) |
| `GET /analytics/dashboard` | Usage dashboard |
| `POST /mcp-debug/open` | No-auth ping tool, only with `ENABLE_MCP_DIAGNOSTICS=true` |

The server is stateless: `GET` and `DELETE` on `/mcp` return `405`.

## Environment variables

See [.env.sample](.env.sample) for the full list. The main ones:

| Variable | Purpose |
|---|---|
| `KEY_SERVICE_URL`, `KEY_SERVICE_TOKEN` | Hosted mode (both or neither) |
| `MCP_API_KEY` | Enables self-hosted `/mcp` and `/analytics` |
| `ASC_ISSUER_ID`, `ASC_KEY_ID` | The API key's Issuer ID and Key ID |
| `ASC_PRIVATE_KEY_FILE` / `ASC_PRIVATE_KEY` | The .p8 private key (file path is local CLI only) |
| `ASC_DEFAULT_APP` | App used when a tool call has no `app_id` |
| `ASC_VENDOR_NUMBER` | Vendor number for sales and finance reports |
| `ASC_ALLOW_WRITES` | `true` enables the write tools |
| `MCP_HOST_PORT` | Host port for Docker (default `8104`) |

## Local development

```bash
npm install
npm run typecheck
npm test              # unit, tool and HTTP tests against a fake App Store Connect (no network)
npm run build
npm run dev           # HTTP server via tsx
npm run docs:tools    # regenerate TOOLS.md after changing a tool
npm run smoke         # live read-only check against your real account (API key in .env)
```

## Project structure

```
src/
  http-server.ts      Streamable HTTP entry point (auth modes, analytics, discovery)
  cli.ts              stdio entry point
  index.ts            per-request server factory, tool registration, write gating
  apple/
    auth.ts           API key parts, rebuilding a .p8 whose line breaks were lost, ES256 tokens
    client.ts         fetch client (host allowlist, encoded IDs, safe-only retries, cursor paging, reports)
    errors.ts         Apple errors → fix-it messages (including why a submission was refused)
    jsonapi.ts        helpers for Apple's JSON:API answers
  tools/              one file per group; shared.ts has schemas, the confirm guard and result helpers
  utils/              key service client, analytics, formatting, security helpers
tests/                node:test suites with a fake App Store Connect and a fake key service
```

## Credits

Most tools are adapted from [mgcrea/mcp-appstore-connect](https://github.com/mgcrea/mcp-appstore-connect) v0.33.0 by Olivier Louvignes (MIT): its tool set, the ES256 signing, the review-submission flow with Apple's list of missing items, the live-version logic, reports and analytics. This server moves it to MCP SDK v1 and the TechMavie hosted pattern, retries only what is safe to repeat, never touches local files, encodes every ID, and previews risky changes. See [NOTICE](NOTICE).

## License

MIT. See [LICENSE](LICENSE).
