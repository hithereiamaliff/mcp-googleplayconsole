# Changelog

## 1.1.1 (2026-12-11)

Found in the first live run of the statistics tools.

- A Google token without the Cloud Storage scope (for example an OAuth refresh token made before 1.1.0) is now reported as such. Cloud Storage answers it with a bare "Insufficient Permission", which was read as a missing Play Console permission. The statistics tools stop at the first bucket instead of trying the other guessed name, and `play_hello` says it once, without listing the bucket.
- `play_get_store_performance` by country read every row as "(not set)": Play's file calls the column "Country / region". Column names now ignore the spacing around "/".
- `play_get_install_stats` leaves out old columns Google no longer fills (Daily Device Uninstalls, Daily Device Upgrades, Total User Installs...) when the data proves it, for example 0 uninstalls on every day while Uninstall events counts 31, and says so in a note (`not_filled_by_google` in JSON).
- `play_get_rating_stats` explains that an app without ratings has no ratings reports yet.
- JSON output of the statistics tools lists the report's columns, so a format change by Google can be seen.

## 1.1.0 (2026-12-10)

Statistics from Play's bulk reports. Neither Play API returns installs or store listing traffic, but Play writes them, with the rating history, as monthly CSV files to a Cloud Storage bucket of the developer account. Three read-only tools read those files (96 tools: 45 read, 51 write):

- `play_get_install_stats`: installs, uninstalls, upgrades and active devices for a date range, for the whole app or by country, language, device, app version, Android version or carrier, with an optional row per day.
- `play_get_store_performance`: store listing visitors, acquisitions and conversion by traffic source (Google Play search, explore, third-party referrals), country, search term or UTM source and campaign, e.g. to see whether tagged ad links brought installs.
- `play_get_rating_stats`: the overall average rating and the days that brought new ratings, beyond the last week of reviews the API returns.

They need the bucket (Play Console → Manage account → Play apps reports → Statistics → Copy Cloud Storage URI), saved as the connection's reports bucket (`play_reports_bucket` in the key service, `PLAY_REPORTS_BUCKET`, `X-Play-Reports-Bucket`) or passed as `reports_bucket`; without one they try the bucket named after the developer account ID. The account needs the account-level permission "View app information and download bulk reports". `play_hello` shows the bucket and checks it.

- Service accounts now also ask for the read-only Cloud Storage scope (`devstorage.read_only`). OAuth refresh tokens need it for the statistics tools; everything else works without it, and `play_hello` says when it is missing.
- `storage.googleapis.com` joins the host allowlist. Only buckets named like Play's (`pubsite_prod_...`) are read, report file names are built by the server, and files are read into memory within the response-size limit, never to disk.
- Search terms and UTM values are fenced as untrusted text.
- Play Console's "Your performance on Play" figures (store listing impressions, first opens, monthly active devices, retention) are not in the bulk reports or any public API, so they are not included.

## 1.0.2 (2026-12-10)

- `play_create_release` keeps the name, release notes and in-app update priority of the release it replaces (one with the same version codes, usually a draft prepared in Play Console), unless the call gives new ones, and says what it kept. Before, turning a draft into a rollout published it without its "What's new" text (found in the first live dry run).

## 1.0.1 (2026-12-10)

Fixes from the first live run against Google Play.

- Tools called together on the same app no longer delete each other's edits ("This Edit has been deleted"). Google keeps one open edit per account and app, so edits of one app now run one at a time. A read whose edit is discarded anyway (a Play Console change, or CI using the same account) starts again in a fresh edit, up to three times. A change whose edit is discarded says nothing was changed and is not repeated.
- A 401 "insufficient permissions" from the orders and purchases APIs now names the missing Play Console permission instead of blaming the sign-in.
- `play_list_generated_apks` summarizes Google's answer per signing key (variants, split APKs per module, config splits, universal APK) instead of returning it whole (220,000 characters for one app).
- `play_convert_region_prices` shows a compact table by default; `response_format: "json"` still returns Google's full answer.

## 1.0.0 (2026-12-09)

First release.

- 93 tools for the Google Play Console: app list and health overview, tracks, releases, staged rollouts, release notes, review state and testers, uploaded bundles and APKs, store listings and images, reviews and replies, Android vitals (summary against Google's thresholds, metric queries, per-version comparison, anomalies, crash and ANR issues and reports), subscriptions, one-time products, orders and purchases, users and permissions, app recovery and Data safety.
- Release safety: production changes are a dry run unless `confirm_production: true`; staged rollouts must state a percentage; the completed release stays on the track during a staged rollout; one edit per call, deleted if not committed; commits fail instead of cancelling a submission in review; a commit that loses its connection is reported as "outcome unknown" and never retried.
- Retries only for requests that are safe to repeat; every request is checked against a Google host allowlist.
- Sign-in with a service account key or an OAuth refresh token, using `fetch` and `node:crypto` (no `googleapis` dependency); both Play APIs' scopes.
- Write tools only when the connection allows writes. No file uploads or downloads: releases use version codes uploaded by CI or in Play Console.
- Hosted via mcp-key-service (`google-play-console` connector), self-hosted with headers, or local over stdio.
- Tools adapted from OrellBuehler/play-console-mcp v0.6.1 and release safety code from ilativity/play-console-mcp (both MIT).
