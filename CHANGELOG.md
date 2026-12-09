# Changelog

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
