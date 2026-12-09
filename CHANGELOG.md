# Changelog

## 1.0.0 (2026-12-09)

First release.

- 93 tools for the Google Play Console: app list and health overview, tracks, releases, staged rollouts, release notes, review state and testers, uploaded bundles and APKs, store listings and images, reviews and replies, Android vitals (summary against Google's thresholds, metric queries, per-version comparison, anomalies, crash and ANR issues and reports), subscriptions, one-time products, orders and purchases, users and permissions, app recovery and Data safety.
- Release safety: production changes are a dry run unless `confirm_production: true`; staged rollouts must state a percentage; the completed release stays on the track during a staged rollout; one edit per call, deleted if not committed; commits fail instead of cancelling a submission in review; a commit that loses its connection is reported as "outcome unknown" and never retried.
- Retries only for requests that are safe to repeat; every request is checked against a Google host allowlist.
- Sign-in with a service account key or an OAuth refresh token, using `fetch` and `node:crypto` (no `googleapis` dependency); both Play APIs' scopes.
- Write tools only when the connection allows writes. No file uploads or downloads: releases use version codes uploaded by CI or in Play Console.
- Hosted via mcp-key-service (`google-play-console` connector, proposed in deploy/DEPLOYMENT.md), self-hosted with headers, or local over stdio.
- Tools adapted from OrellBuehler/play-console-mcp v0.6.1 and release safety code from ilativity/play-console-mcp (both MIT).
