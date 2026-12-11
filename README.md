# Google Play Console MCP Server

An MCP (Model Context Protocol) server for the [Google Play Console](https://play.google.com/console). It lets Claude and other AI assistants check how an Android app is doing (releases, Android vitals, crash reports, reviews, installs and store listing conversion), steer releases and staged rollouts safely, reply to reviews, edit store listings, manage subscriptions and in-app products, look up orders and purchases, and manage who has access.

**96 tools**: 45 read-only tools that are always available, and 51 that change Play Console, which appear only when a connection allows writes. Every tool is annotated read-only or destructive, so clients know when to ask first. Run it hosted (multi-user, via [mcp-key-service](https://mcpkeys.techmavie.digital)) or locally over stdio.

**Hosted endpoint:** `https://mcp.techmavie.digital/googleplayconsole/mcp/usr_YOUR_KEY`

## What it can do

| Group | Tools |
|---|---|
| **Overview** | `play_get_app_overview` (releases, vitals and unanswered reviews in one call), `play_list_apps`, `play_hello` |
| **Releases** | `play_list_tracks`, `play_get_track`, `play_list_releases` (review state), `play_create_release`*, `play_promote_release`*, `play_update_rollout`*, `play_halt_rollout`*, `play_resume_rollout`*, `play_update_release_notes`*, `play_create_track`*, `play_get_testers`, `play_update_testers`*, `play_get_country_availability` |
| **Builds** | `play_list_bundles`, `play_list_apks`, `play_list_generated_apks`, `play_get_expansion_file`, device tier configs (list, get, create*) |
| **Store listing** | `play_list_listings`, `play_get_listing`, `play_update_listing`*, `play_get_app_details`, `play_update_app_details`*, `play_list_listing_images`, deletes* |
| **Reviews** | `play_list_reviews` (filter by stars, language, unanswered), `play_get_review`, `play_reply_to_review`* (with a dry run) |
| **Vitals** | `play_get_vitals_summary` (against Google's bad-behaviour thresholds), `play_query_vitals` (crash, ANR, slow starts, rendering, wakeups, wakelocks, low-memory kills, memory), `play_compare_vitals_by_version`, `play_list_anomalies`, `play_search_error_issues`, `play_search_error_reports`, `play_get_vitals_freshness`, `play_get_release_filter_options` |
| **Statistics** | `play_get_install_stats` (installs, uninstalls and active devices, by country, language, device, app version, Android version or carrier), `play_get_store_performance` (store listing visitors, acquisitions and conversion by traffic source, country, search term or UTM campaign), `play_get_rating_stats` (rating history). From Play's monthly bulk reports: see [Statistics](#statistics) |
| **Subscriptions** | list, get, create*, update*, base plan and offer states*, offers*, price migration*, deletes* |
| **One-time products** | list, get, offers, `play_convert_region_prices`, create or update*, states*, deletes* |
| **Orders and purchases** | `play_get_orders`, purchase status by token, `play_list_voided_purchases`, refund*, acknowledge*, consume*, cancel*, revoke*, defer* |
| **Users** | `play_list_users`, invite*, update*, remove*, per-app grants* |
| **App recovery** | list, create*, deploy*, widen targeting*, cancel* |
| **Data safety** | `play_update_data_safety`* |

\* write tools, only with "Allow Write Tools". Full parameter reference: [TOOLS.md](TOOLS.md).

Examples of what to ask:

- "How is com.example.app doing? Anything over Google's crash or ANR thresholds?"
- "What are people complaining about in this week's 1- and 2-star reviews? Draft replies, don't post yet."
- "Did version 415 make crashes worse than 414? Show the top crash issues."
- "How many installs did we get in November, and from which countries?"
- "Did the installs from our Meta ad links (UTM campaign launch_nov) convert better than Google Play search?"
- "Promote the beta release to production as a 10% staged rollout." (You get a dry-run preview first.)
- "The crash rate spiked: halt the production rollout."
- "Fix the typo in the German release notes without touching the rollout."
- "Was order GPA.1234-5678-9012-34567 refunded?"

## Safety

Releasing to millions of users is not something an assistant should do by accident, and reviews and crash reports are written by strangers. So:

- **Production guard.** Any change to a production track (`production`, `wear:production`...) runs as a **dry run** (Google validates it, nothing is released) unless the call says `confirm_production: true`. The assistant shows you the preview and asks first.
- **No default rollout.** A staged rollout must name its percentage; Google's `userFraction` is always strictly between 0 and 1. During a staged rollout the completed release keeps serving everyone else.
- **One edit per call.** Every change opens its own edit; an edit that isn't committed is deleted. `validate_only` gives a dry run for any edit.
- **Reviews in progress are never cancelled by accident.** Google's default commit cancels a submission that is in review and resubmits everything; this server fails instead unless asked (`changes_in_review_behavior`), and `changes_not_sent_for_review` saves without submitting.
- **No blind retries.** Only requests that are safe to repeat are retried. A commit that loses its connection is reported as **outcome unknown**, never retried.
- **Catalog writes are checked.** Subscriptions and products change immediately, so an `update_mask` that names a field you didn't send (which Google would clear) is refused.
- **Untrusted text is fenced.** Review texts, author names, crash reports, search terms and UTM values are shown as data and labelled so the model doesn't follow instructions inside them.
- **No files.** The server never uploads files or saves downloads: releases use version codes that CI (or Play Console) already uploaded, and Play's statistics reports are read into memory. It only reads Play's own report buckets (`gs://pubsite_prod_...`), and builds every report file name itself.

## Quick start

### Option 1: Hosted (recommended)

1. Create a **service account key** and invite the service account in Play Console → Users and permissions, or make an **OAuth refresh token** for your own Google account. Step-by-step, including which permissions each tool needs: [deploy/DEPLOYMENT.md → Getting Google credentials](deploy/DEPLOYMENT.md#getting-google-credentials).
2. Sign in at **https://mcpkeys.techmavie.digital** and create a **Google Play Console** connection with that key (option A) or the OAuth client ID, secret and refresh token (option B). Optionally set a default app, your developer account ID (for the user tools), the reports bucket (for the statistics tools) and allow write tools.
3. Add the server to your MCP client:

   ```json
   {
     "mcpServers": {
       "google-play-console": {
         "type": "http",
         "url": "https://mcp.techmavie.digital/googleplayconsole/mcp/usr_YOUR_KEY"
       }
     }
   }
   ```

   Clients that support custom headers can keep the key out of the URL: `POST https://mcp.techmavie.digital/googleplayconsole/mcp` with `Authorization: Bearer usr_YOUR_KEY`. Add `?read_only=true` to hide the write tools for one client.

### Option 2: Local (stdio)

```json
{
  "mcpServers": {
    "google-play-console": {
      "command": "npx",
      "args": ["-y", "github:hithereiamaliff/mcp-googleplayconsole"],
      "env": {
        "PLAY_SERVICE_ACCOUNT_FILE": "C:/keys/play-publisher.json",
        "PLAY_DEFAULT_PACKAGE": "com.example.app"
      }
    }
  }
}
```

Or `PLAY_OAUTH_CLIENT_ID` + `PLAY_OAUTH_CLIENT_SECRET` + `PLAY_OAUTH_REFRESH_TOKEN`. Add `"PLAY_ALLOW_WRITES": "true"` for the write tools, `"PLAY_DEVELOPER_ID"` for the user tools and `"PLAY_REPORTS_BUCKET"` for the statistics tools.

### Option 3: Self-hosted HTTP

Run your own instance (see [deploy/DEPLOYMENT.md](deploy/DEPLOYMENT.md)) and authenticate with headers:

```bash
curl -X POST https://your-host/googleplayconsole/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "X-API-Key: $MCP_API_KEY" \
  -H "X-Play-Service-Account: $(base64 -w0 key.json)" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Good to know

- **Two Google APIs, plus Cloud Storage.** Publishing (releases, listings, reviews, monetization) uses the Google Play Android Developer API; vitals, crash reports and the list of apps use the Play Developer Reporting API. Enable both in the key's Cloud project; `play_hello` checks each. The statistics tools read Play's bulk reports from Cloud Storage (read-only).
- **Apps** are named by package name. The publishing API can't list apps, so `play_list_apps` uses the Reporting API.
- **Reviews:** Google only returns reviews from about the last 7 days, with text, for production. Replies are public, at most 350 characters, and replace any earlier reply.
- **Vitals** are per day in Pacific time and lag a day or two; without an end date, queries end on the newest day with data. Crash-report searches use UTC (Google's own default window is only 24 hours; this server uses 7 days).
- **Catalog changes** (subscriptions, one-time products) are live immediately and need a `regions_version` (`play_convert_region_prices` returns it).
- **One edit at a time.** Google keeps one open edit per account and app, and opening a new one deletes the old one. Tools that work through an edit (tracks, releases, testers, listings, bundles) therefore run one at a time per app on this server, and a read starts again if Play Console or another program discards its edit. Give CI uploads (EAS Submit, fastlane, Gradle Play Publisher) their own service account, so they and this server never discard each other's edits.
- **Orders can't be listed:** look them up by order ID or purchase token.

### Statistics

Installs, store listing visitors and conversion, and the rating history are not in either Play API. Play writes them as monthly CSV files to a Cloud Storage bucket that belongs to your developer account, and the statistics tools read those files:

- **The bucket:** Play Console → **Manage account → Play apps reports → Statistics** → **Copy Cloud Storage URI** (older menus: Download reports → Statistics) (`gs://pubsite_prod_rev_...` or `gs://pubsite_prod_...`). Save it in the connection (or pass `reports_bucket`). Without one, the tools try the bucket named after the developer account ID, which only works for some accounts.
- **The permission:** the service account (or Google account) needs the **account-level** permission "View app information and download bulk reports (read-only)" in Play Console → Users and permissions. Giving it on single apps is not enough, and a new permission can take a while (occasionally a day) to reach Cloud Storage. OAuth refresh tokens also need the `https://www.googleapis.com/auth/devstorage.read_only` scope.
- **Timing:** Play adds days a few days late, and rewrites the current month's file as it does. Without dates, a call covers the 28 days up to the newest day in the reports.
- **Counting:** "Daily …" and "… events" columns are summed over the range; levels such as installs on active devices are read on the newest day. Store listing visitors are counted per day, so someone who visits on two days counts twice (Play Console's 28-day view counts them once).
- **Not included:** the newer figures on Play Console's "Your performance on Play" page (store listing impressions, first opens, monthly active devices, retention) aren't in the bulk reports, and Google offers them through no public API.

## Authentication modes

| Mode | How | Credentials come from |
|---|---|---|
| Hosted | `/mcp/usr_KEY`, `Authorization: Bearer usr_KEY`, `X-API-Key: usr_KEY` or `?api_key=usr_KEY` | mcp-key-service, per request |
| Self-hosted | `X-API-Key: <MCP_API_KEY>` + `X-Play-Service-Account` (JSON or base64), or `X-Play-Client-Id` + `X-Play-Client-Secret` + `X-Play-Refresh-Token` | the request headers (or the server's `PLAY_*` variables) |
| Local | stdio | `PLAY_SERVICE_ACCOUNT_FILE` / `PLAY_SERVICE_ACCOUNT_JSON` / `PLAY_OAUTH_*` |

Optional headers in self-hosted mode: `X-Play-Default-Package`, `X-Play-Developer-Id`, `X-Play-Reports-Bucket`, `X-Play-Allow-Writes: yes`, `X-Play-Read-Only: true`.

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
| `PLAY_SERVICE_ACCOUNT_FILE` / `PLAY_SERVICE_ACCOUNT_JSON` | Service account key (file path is local CLI only) |
| `PLAY_OAUTH_CLIENT_ID`, `PLAY_OAUTH_CLIENT_SECRET`, `PLAY_OAUTH_REFRESH_TOKEN` | OAuth sign-in |
| `PLAY_DEFAULT_PACKAGE` | App used when a tool call has no `package_name` |
| `PLAY_DEVELOPER_ID` | Developer account for the user tools |
| `PLAY_REPORTS_BUCKET` | Bulk-reports bucket (`gs://pubsite_prod_...`) for the statistics tools |
| `PLAY_ALLOW_WRITES` | `true` enables the write tools |
| `MCP_HOST_PORT` | Host port for Docker (default `8105`) |

## Local development

```bash
npm install
npm run typecheck
npm test              # unit, tool and HTTP tests against a fake Google (no network)
npm run build
npm run dev           # HTTP server via tsx
npm run docs:tools    # regenerate TOOLS.md after changing a tool
npm run smoke         # live read-only check against your real apps (credentials in .env)
```

## Project structure

```
src/
  http-server.ts      Streamable HTTP entry point (auth modes, analytics, discovery)
  cli.ts              stdio entry point
  index.ts            per-request server factory, tool registration, write gating
  google/
    auth.ts           service account JWT (RS256) and OAuth refresh sign-in
    client.ts         fetch-based client for both Play APIs and Cloud Storage (host allowlist, safe retries, limits)
    edits.ts          the edits workflow: one edit per call, cleanup, unknown-outcome commits
    safety.ts         production guard, rollout percentages, keeping releases that must stay
    reports.ts        Play's bulk reports in Cloud Storage: bucket rules, CSV reading, date ranges, totals
    errors.ts         Google errors → fix-it messages
    dates.ts          Pacific and UTC dates for the Reporting API
    types.ts          the parts of Google's responses the tools read
  tools/              one file per group; shared.ts has schemas and helpers
  utils/              key service client, analytics, formatting, security helpers
tests/                node:test suites with a fake Google (including the edits workflow) and a fake key service
```

## Credits

The tool set (releases, listings, artifacts, reviews, vitals, subscriptions, one-time products, purchases, users, app recovery, Data safety) is adapted from [OrellBuehler/play-console-mcp](https://github.com/OrellBuehler/play-console-mcp) v0.6.1 by Orell Bühler, and the release safety code (production dry-run guard, required rollout percentages, keeping the completed release during staged rollouts, one edit per call with cleanup, unknown-outcome commits, idempotent-only retries, the host allowlist) from [ilativity/play-console-mcp](https://github.com/ilativity/play-console-mcp). Both MIT. See [NOTICE](NOTICE).

## License

MIT. See [LICENSE](LICENSE).
