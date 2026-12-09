# Changelog

## 1.0.0 (2026-12-10)

First release.

- 119 tools for App Store Connect: apps and what each ships today, versions and their text per language, builds attached to versions, releases and phased releases, App Review submissions (versions and stand-alone items) and the App Review contact, app names, categories and age ratings, app prices, in-app purchases (text, prices, availability, Family Sharing, review), screenshots, previews and the asset library, product page tests, builds and their diagnostics, asset packs, TestFlight, customer reviews, replies and the star rating, sales, finance and analytics reports, users, bundle IDs and capabilities, devices and certificates.
- Safety: the 27 tools that send something to Apple or to customers, or can't be undone, only preview until `confirm: true`; write tools only appear when the connection allows writes; only reads and deletes are retried, and a change whose answer was lost is reported as "outcome unknown"; multi-step changes (submissions) say exactly what was already done when a step fails.
- Sign-in with an App Store Connect Team API key (Issuer ID, Key ID, .p8 private key): ES256 tokens signed with `node:crypto`, valid for 15 minutes (Apple's limit is 20). A .p8 whose line breaks were lost (one-line portal fields, env files, headers) or that was base64-encoded is rebuilt before use.
- The token only goes to `api.appstoreconnect.apple.com`; the star rating comes from Apple's public lookup API without a token. Every ID is encoded into the URL, paging uses Apple's cursor rather than the URL Apple returns, and no file is ever read or written for callers (no uploads, no `savePath`; reports are returned as text).
- Hosted via mcp-key-service (`app-store-connect` connector), self-hosted with `X-ASC-*` headers, or local over stdio.
- Tools adapted from mgcrea/mcp-appstore-connect v0.33.0 (MIT), moved from MCP SDK v2 to v1.
- Not included: uploads (builds, screenshots, previews, library assets, in-app purchase review screenshots), mgcrea's listing export/apply to local files, and downloading analytics report files (they are served from Amazon S3, not Apple's API host; their short-lived links are listed instead).
