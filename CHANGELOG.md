# Changelog

## 1.1.3 (2026-12-10)

- `AD_ATTRIBUTION_KIT_ANALYTICS` now works against Apple. Apple labels reports with this category but refuses it as a filter value, so in 1.1.2 Apple answered with an error. The server now reads the reports without that filter and keeps the category itself. `asc_list_analytics_reports` returns all of that category's reports in one answer, up to `limit`, without a `page_token`.

## 1.1.2 (2026-12-10)

Analytics, checked against the reports Apple lists for a real app.

- The analytics tools accept Apple's `AD_ATTRIBUTION_KIT_ANALYTICS` category. It covers conversions from ads measured by AdAttributionKit, and the paying users, free trials and revenue ranges within 7, 30 or 60 days. `asc_get_analytics_report` reads "Ad Conversions" for it unless another report is named.
- `asc_get_analytics_report` with `COMMERCE` now picks the "App Downloads" report, as its description says. It looked for "App Store Downloads", a name Apple doesn't use, so it took whichever Commerce report had data first (purchases, for example).
- Report names are compared without spaces at either end. One of Apple's names, "Developer Reported D60 Free Trial Subscriptions ", ends with a space.
- Descriptions use Apple's real report names and say there are about two hundred reports per request.

## 1.1.1 (2026-12-10)

Fixes found while testing against a real account.

- `asc_list_builds`: the column "Encryption answered" showed the export compliance answer itself, so "no" (no non-exempt encryption) read as "never answered". It is now "Uses non-exempt encryption" with yes, no or "not answered".
- `asc_list_live_versions`: a version still being prepared or reviewed now shows its build's upload date too.

## 1.1.0 (2026-12-10)

Analytics numbers, not just links.

- New `asc_get_analytics_report`: the numbers of an app's analytics in one call (impressions, product page views and conversion, downloads, installs and deletions, sessions). It picks the category's usual report and its newest instance, reads the files and returns the dates the data really covers, totals, the main count per event type and per country, and the first rows. MONTHLY reads the ONE_TIME_SNAPSHOT by default and never falls back to an ONGOING month silently (Apple's ONGOING monthly files have repeated a whole month). Ported from mgcrea's `get_analytics_report`.
- New `asc_get_analytics_report_data`: the same summary and rows for one report instance you picked.
- Decision (Aliff, 2026-12-10): analytics report files are the one exception to "only Apple's API hosts". They are downloaded only from the short-lived links in Apple's own answer, in the same call, only from Apple's hosts or its `asp-<region>` Amazon S3 buckets over https, without the token, with redirects refused and a size cap before and after unzipping. No tool takes a link as input.
- `asc_list_analytics_report_segments` no longer shows the signed download links unless `include_download_links` is true (anyone holding one can read the file until it expires).
- 121 tools (64 read-only).

## 1.0.0 (2026-12-10)

First release.

- 119 tools for App Store Connect: apps and what each ships today, versions and their text per language, builds attached to versions, releases and phased releases, App Review submissions (versions and stand-alone items) and the App Review contact, app names, categories and age ratings, app prices, in-app purchases (text, prices, availability, Family Sharing, review), screenshots, previews and the asset library, product page tests, builds and their diagnostics, asset packs, TestFlight, customer reviews, replies and the star rating, sales, finance and analytics reports, users, bundle IDs and capabilities, devices and certificates.
- Safety: the 27 tools that send something to Apple or to customers, or can't be undone, only preview until `confirm: true`; write tools only appear when the connection allows writes; only reads and deletes are retried, and a change whose answer was lost is reported as "outcome unknown"; multi-step changes (submissions) say exactly what was already done when a step fails.
- Sign-in with an App Store Connect Team API key (Issuer ID, Key ID, .p8 private key): ES256 tokens signed with `node:crypto`, valid for 15 minutes (Apple's limit is 20). A .p8 whose line breaks were lost (one-line portal fields, env files, headers) or that was base64-encoded is rebuilt before use.
- The token only goes to `api.appstoreconnect.apple.com`; the star rating comes from Apple's public lookup API without a token. Every ID is encoded into the URL, paging uses Apple's cursor rather than the URL Apple returns, and no file is ever read or written for callers (no uploads, no `savePath`; reports are returned as text).
- Hosted via mcp-key-service (`app-store-connect` connector), self-hosted with `X-ASC-*` headers, or local over stdio.
- Tools adapted from mgcrea/mcp-appstore-connect v0.33.0 (MIT), moved from MCP SDK v2 to v1.
- Not included: uploads (builds, screenshots, previews, library assets, in-app purchase review screenshots), mgcrea's listing export/apply to local files, and downloading analytics report files (they are served from Amazon S3, not Apple's API host; their short-lived links are listed instead).
