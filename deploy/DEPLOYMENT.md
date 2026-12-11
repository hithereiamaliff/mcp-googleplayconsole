# Google Play Console MCP: deployment and usage guide

This guide covers:

- getting Google credentials (a service account invited in Play Console)
- using the hosted server
- running it locally over stdio
- self-hosting it with Docker behind nginx
- the `google-play-console` connector in mcp-key-service
- verifying a deployment, and troubleshooting

---

## Getting Google credentials

The server uses two Google APIs, and both must be switched on in the Google Cloud project your credentials belong to. The statistics tools also read Play's bulk reports from Cloud Storage:

| API | Used for |
|---|---|
| **Google Play Android Developer API** (`androidpublisher.googleapis.com`) | releases, tracks, testers, listings, reviews, subscriptions, products, orders, purchases, users, app recovery, Data safety |
| **Google Play Developer Reporting API** (`playdeveloperreporting.googleapis.com`) | the list of apps, Android vitals, anomalies, crash and ANR reports |
| **Cloud Storage** (`storage.googleapis.com`, read-only) | the statistics tools: installs, store listing performance and rating history, from the monthly reports Play writes to your developer account's bucket. On by default in new Cloud projects. |

**First, in [Google Cloud console](https://console.cloud.google.com/):** create (or pick) a project, then go to **APIs & Services → Library** and **Enable** both Play APIs above. Without them, calls fail with "API not enabled" (`play_hello` checks each one separately).

### Option A: service account (recommended)

A service account is a robot Google account. Nothing expires, and you choose exactly which apps and permissions it gets.

1. **IAM & Admin → Service accounts → Create service account.** Any name (e.g. `play-publisher`). It needs **no** Cloud roles: Play permissions are granted in Play Console, not in Cloud IAM. Skip the optional steps. Don't reuse the account your CI uploads builds with (EAS Submit, fastlane, Gradle Play Publisher): Google keeps one open edit per account and app, so a shared account lets CI and this server discard each other's edits.
2. Open the new account → **Keys → Add key → Create new key → JSON**. A `.json` file downloads. Keep it safe: it is a password with whatever Play permissions you give it.
3. Copy the account's email from the file (`client_email`, ending in `.iam.gserviceaccount.com`).
4. In **[Play Console](https://play.google.com/console)** → **Users and permissions → Invite new users**, paste that email and give it the permissions you need, on the apps you choose (or account-wide):

   | Permission (Play Console) | Needed for |
   |---|---|
   | View app information and download bulk reports (read-only) | every read tool. The statistics tools need it **account-wide** (Account permissions): on single apps it doesn't open the reports bucket |
   | View app quality information | vitals, anomalies, crash reports (`play_list_apps` too) |
   | Reply to reviews | `play_reply_to_review` |
   | Release to testing tracks | releases, rollouts and testers on internal / closed / open testing tracks, app recovery |
   | Release apps to production, exclude devices, and use Play App Signing | production releases and rollouts |
   | Manage store presence | listings and images, subscriptions and one-time products |
   | Manage policy declarations | `play_update_data_safety` |
   | View financial data, orders, and cancellation survey responses | orders, purchases, voided purchases |
   | Manage orders and subscriptions | refunds, acknowledgements, consumption, subscription cancellations and revocations |
   | Admin (all permissions), account level | `play_list_users` and the user and grant tools |

   Grant only what you use: a key with read permissions can't change anything, whatever the "Allow Write Tools" setting says.
5. Use the JSON file's contents as the credential (the key portal's **Service Account JSON Key** field, `PLAY_SERVICE_ACCOUNT_FILE` locally, or `X-Play-Service-Account` when self-hosting).

New permissions usually apply within minutes, occasionally up to a day for a brand-new service account (Cloud Storage access to the reports bucket can take the longest). Until then calls fail with "The caller does not have permission". You no longer need to link the Cloud project in Play Console's "API access" page.

**For the statistics tools, copy the reports bucket:** Play Console → **Manage account → Play apps reports → Statistics** → **Copy Cloud Storage URI** (older menus: Download reports → Statistics) (`gs://pubsite_prod_rev_<number>` or `gs://pubsite_prod_<number>`; the number is often not your developer account ID). Save it in the connection's **Reports Bucket**, `PLAY_REPORTS_BUCKET` locally or `X-Play-Reports-Bucket` when self-hosting. No API reveals it; without it, the tools guess from the developer account ID, which works only for some accounts.

Note: an app can only be managed through the API after its first release was created in Play Console.

### Option B: OAuth refresh token (your own Google account)

The server then sees what your Google account sees in Play Console. Same steps as for the Search Console server (Google Auth Platform → branding, audience, **publish the app** so refresh tokens don't expire after 7 days, a Web client with `https://developers.google.com/oauthplayground` as redirect URI), with both Play scopes, and the read-only Cloud Storage scope for the statistics tools:

```
https://www.googleapis.com/auth/androidpublisher
https://www.googleapis.com/auth/playdeveloperreporting
https://www.googleapis.com/auth/devstorage.read_only
```

(A refresh token made before the statistics tools existed has no Cloud Storage scope: everything else keeps working, and `play_hello` tells you to make a new one if you want statistics. Paste the new token with **Edit** on the connection in the key portal: the key and its URL stay the same.)

To make the refresh token in [OAuth Playground](https://developers.google.com/oauthplayground): open the settings (gear icon), tick **Use your own OAuth credentials** and enter the client ID and secret; paste the scopes into **Input your own scopes** (space-separated), **Authorize APIs** and sign in with a Google account that has the Play Console permissions you need; then **Exchange authorization code for tokens** and copy the refresh token.

Use the client ID, client secret and refresh token in the key portal's three OAuth fields (option B, [below](#the-key-service-connector)), locally (`PLAY_OAUTH_*`) or when self-hosting (`X-Play-Client-Id`, `X-Play-Client-Secret`, `X-Play-Refresh-Token`). The server then acts as that account: with the owner's account it can see and, with write tools on, change everything the owner can (production releases still need confirming).

---

## Using the hosted server

1. Get a service account key or an OAuth refresh token as above.
2. Sign in at **https://mcpkeys.techmavie.digital** and create a **Google Play Console** connection:
   - paste the service account JSON (option A), or fill in the OAuth Client ID, Client Secret and Refresh Token (option B);
   - optionally set a **Default App** (package name, e.g. `com.example.app`) so tools work without naming the app;
   - optionally set your **Developer Account ID** (the number in your Play Console URL, `play.google.com/console/developers/<number>`) so the user and permission tools work without naming it;
   - optionally set the **Reports Bucket** (Play Console → Manage account → Play apps reports → Statistics → Copy Cloud Storage URI) for the statistics tools;
   - type `yes` in **Allow Write Tools** only if the assistant should be able to release, change rollouts, reply to reviews, edit listings or the catalog, or act on purchases. Production releases still run as a dry run until a call confirms them.
3. Add the server to your MCP client with your personal key:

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

   Clients that support custom headers can keep the key out of the URL: `POST https://mcp.techmavie.digital/googleplayconsole/mcp` with `Authorization: Bearer usr_YOUR_KEY`. Add `?read_only=true` to the URL to hide the write tools for one client even when the connection allows them.

4. Ask the assistant to run `play_hello`. It should list your apps, confirm both APIs work and, with a reports bucket, that it can read the bulk reports.

To change a setting later (a new refresh token, the reports bucket, write tools on or off), use **Edit** on the connection in the key portal. The `usr_` key and its URL stay the same, saved secrets are never shown (leave one empty to keep it), and the server uses the new settings within about a minute.

The hosted server never uploads files or saves downloads: release version codes that CI (Gradle Play Publisher, fastlane `supply`, a GitHub Action) or Play Console already uploaded. The statistics tools read Play's report CSVs into memory.

---

## Running it locally (stdio)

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

Alternatives to `PLAY_SERVICE_ACCOUNT_FILE`: `PLAY_SERVICE_ACCOUNT_JSON` (the file's contents, or base64 of them), or `PLAY_OAUTH_CLIENT_ID` + `PLAY_OAUTH_CLIENT_SECRET` + `PLAY_OAUTH_REFRESH_TOKEN`. Add `"PLAY_ALLOW_WRITES": "true"` for the write tools, `"PLAY_DEVELOPER_ID": "<number>"` for the user tools and `"PLAY_REPORTS_BUCKET": "gs://pubsite_prod_..."` for the statistics tools.

From a checkout, `npm install && npm run build`, then use `"command": "node", "args": ["<path>/dist/cli.js"]`. `npm run smoke` runs a read-only live check against your real apps (`SMOKE_WRITE=1` adds one validate-only edit that is never committed).

---

## Self-hosting with Docker and a reverse proxy

### Requirements

- A Linux host with Docker (Compose v2) and nginx (or another reverse proxy) serving HTTPS.
- A free localhost port for the container (default `8105`; set `MCP_HOST_PORT` to change it).
- For multi-user hosting: [mcp-key-service](https://github.com/hithereiamaliff/mcp-key-service) with the `google-play-console` connector (see below).

### 1. Get the code and configure it

```bash
git clone https://github.com/hithereiamaliff/mcp-googleplayconsole.git /opt/mcp-servers/googleplayconsole
cd /opt/mcp-servers/googleplayconsole
cp .env.sample .env
```

Edit `.env`. For a **multi-user** server backed by the key service:

```env
KEY_SERVICE_URL=http://mcp-key-service:8090/internal/resolve   # full resolve URL
KEY_SERVICE_TOKEN=<this server's token in the key service>
MCP_API_KEY=<openssl rand -hex 32>                             # protects self-hosted /mcp and /analytics
MCP_HOST_PORT=8105
```

The key service must have the `google-play-console` connector, and this server's token registered under the server ID `google-play-console` in its `INTERNAL_SERVER_TOKENS` (`google-play-console:<token>`). Both containers must share the external Docker network `mcp-network`.

For a **single-user** server, skip the key service and give the server your own credentials instead:

```env
MCP_API_KEY=<openssl rand -hex 32>
PLAY_SERVICE_ACCOUNT_JSON=<the key file's contents on one line, or base64 of them>
PLAY_DEFAULT_PACKAGE=com.example.app
MCP_HOST_PORT=8105
```

### 2. Start the container

Check that the port is free (this should print nothing; 8103 is the Search Console server, so pick another free port if 8105 is taken and update `MCP_HOST_PORT` and `proxy_pass`), then start the container and follow its logs:

```bash
ss -tlnp | grep ':8105'
docker network inspect mcp-network >/dev/null 2>&1 || docker network create mcp-network
docker compose up -d --build
docker compose logs -f
```

The port is published on `127.0.0.1` only, so the server is reachable only through the reverse proxy.

### 3. Add the reverse-proxy route

Add the `location /googleplayconsole/ { ... }` block from [nginx-mcp.conf](./nginx-mcp.conf) inside your HTTPS `server { }` block. Make sure the port in `proxy_pass` matches `MCP_HOST_PORT`. Back up first, and restore the backup automatically if the new config doesn't pass `nginx -t`:

```bash
CONF=/etc/nginx/sites-available/mcp.techmavie.digital
cp "$CONF" "$CONF.bak-googleplayconsole"
nano "$CONF"    # paste the location block inside the HTTPS server { } block
nginx -t && systemctl reload nginx || { cp "$CONF.bak-googleplayconsole" "$CONF"; nginx -t && systemctl reload nginx; echo "nginx rejected the change: backup restored"; }
```

Before the container is running, `https://your-domain/googleplayconsole/health` should return `502`. A `200` with another server's name means the port is already used by something else.

### 4. Optional: deploy automatically from GitHub Actions

`.github/workflows/deploy-vps.yml` runs the tests on every push to `main`, then deploys over SSH:

1. `git reset --hard origin/main`
2. `docker compose build` and `docker compose up -d`
3. a health check on `127.0.0.1:$MCP_HOST_PORT/health`

Markdown and `docs/` changes are skipped. Add these repository secrets:

| Secret | Value |
|---|---|
| `VPS_HOST` | Host name or IP of the server |
| `VPS_USERNAME` | SSH user |
| `VPS_SSH_KEY` | Private key of a deploy key dedicated to this repository |
| `VPS_PORT` | SSH port (optional, default 22) |

The workflow expects the checkout at `/opt/mcp-servers/googleplayconsole`, with its `.env` created by hand as in step 1.

---

## The key-service connector

Hosted mode uses the `google-play-console` connector in [mcp-key-service](https://github.com/hithereiamaliff/mcp-key-service) (`src/connectors.ts`). It takes a service account key (option A) or all three OAuth values (option B):

| Portal field | Credential key | Rules |
|---|---|---|
| Service Account JSON Key | `play_service_account_json` | Option A. The whole `.json` key file, or base64 of it: a `service_account` key with `client_email` and `private_key` (a gcloud `authorized_user` file works too). |
| OAuth Client ID (option B) | `play_oauth_client_id` | Option B, with the next two. |
| OAuth Client Secret (option B) | `play_oauth_client_secret` | Option B. |
| OAuth Refresh Token (option B) | `play_oauth_refresh_token` | Option B. Made with both Play scopes (plus `devstorage.read_only` for the statistics tools); the OAuth app must be published, or the token expires after 7 days. |
| Default App (package name) | `play_default_package` | Optional. An Android package name, e.g. `com.example.app`. |
| Developer Account ID | `play_developer_id` | Optional. The number in the Play Console URL (`play.google.com/console/developers/<number>`), 5 to 25 digits. The default for the user and permission tools. |
| Reports Bucket | `play_reports_bucket` | Optional. Play's bulk-reports bucket for the statistics tools: `pubsite_prod_...` or its `gs://` URI from Play Console → Manage account → Play apps reports → Statistics → Copy Cloud Storage URI. Must match `^(gs://)?pubsite_prod_[a-z0-9_]{1,49}(/.*)?$` (case-insensitive); anything else is ignored. |
| Allow Write Tools | `play_allow_writes` | Optional. `yes` shows the write tools. |

The portal checks these when a connection is saved, with the same rules this server applies: a key or all three OAuth values must be there. Only the server ID `google-play-console` can resolve these keys, and the portal gives users the URL `https://mcp.techmavie.digital/googleplayconsole/mcp/usr_...`.

To run your own deployment behind the key service, register this server there: add `google-play-console:<token>` to its `INTERNAL_SERVER_TOKENS` (the same token as `KEY_SERVICE_TOKEN` in this server's `.env`), then restart the key service so it reads the new token.

---

## Verifying a deployment

```bash
BASE=https://your-domain/googleplayconsole
```

1. Health. Expect `"status":"healthy"`, and `"keyService":"configured"` in key-service mode:

   ```bash
   curl -s $BASE/health
   ```

2. Server card. It lists all 96 tools, with `requiresWriteAccess` on the 51 write tools:

   ```bash
   curl -s $BASE/.well-known/mcp/server-card.json | head -c 600
   ```

3. No credentials. Expect a `401` with instructions:

   ```bash
   curl -s -X POST $BASE/mcp -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

4. Key-service mode only: a made-up key should return "This key is invalid, revoked or suspended". Any other answer means this server can't talk to the key service correctly.

   ```bash
   curl -s -X POST $BASE/mcp/usr_00000000000000000000000000000000 -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

5. A real connection: `play_hello` signs in to Google, lists the apps (Reporting API), reads one app's releases (publishing API) and, when a reports bucket is set, lists it (Cloud Storage). With a hosted key:

   ```bash
   curl -s -X POST $BASE/mcp/usr_YOUR_KEY -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"play_hello","arguments":{}}}'
   ```

   Self-hosted, send the key file as base64 instead (`base64 -w0 key.json`):

   ```bash
   curl -s -X POST $BASE/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "X-API-Key: $MCP_API_KEY" -H "X-Play-Service-Account: $(base64 -w0 key.json)" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"play_hello","arguments":{}}}'
   ```

6. Analytics. Expect `401` without the key; the dashboard page loads at `$BASE/analytics/dashboard` and asks for `MCP_API_KEY`:

   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" $BASE/analytics
   ```

---

## Troubleshooting

`play_hello` is the first stop: it shows how the connection is set up and checks each Google API separately.

| Message | Cause and fix |
|---|---|
| "The Google Play Android Developer API is not enabled…" / "…Reporting API is not enabled…" | Enable that API in the Cloud project the key belongs to, wait a few minutes. |
| "Google refused the request … (The caller does not have permission)" or "(…insufficient permissions…)" | The service account isn't invited in Play Console, lacks the permission for this action or app, or the invitation hasn't applied yet. See the permission table above. Orders, purchases and voided purchases need "View financial data"; the user tools need account-level Admin. |
| "Google discarded the edit this call was working in" | Someone changed the app in Play Console, or another program using the same account (CI, another server) opened an edit for this app at the same time. Nothing was changed: run the tool again (reads already try three times). If it keeps happening, give CI its own service account. |
| "Google Play has no app with this package name…" | Wrong package name, no access to the app, or a brand-new app with no release created in Play Console yet. `play_list_apps` lists what the account can see. |
| "Production guard: dry run only" | Not an error: production changes need `confirm_production: true` after the person confirms the preview. |
| "Nothing was changed: this app already has changes in review" | A submission is in review. Wait (`play_list_releases`), commit with `changes_not_sent_for_review: true`, or pass `changes_in_review_behavior: "CANCEL_IN_REVIEW_AND_SUBMIT"` to cancel and resubmit. |
| "The commit's outcome is UNKNOWN" | The connection dropped or Google failed while committing. Check `play_list_tracks` / `play_list_releases` before trying again. |
| "rollout_percentage is required…" | A staged rollout must state its percentage; use status `completed` for 100%. |
| "update_mask names …, but the … you sent has no such field" | Read the resource first and send the full value of every field named in `update_mask`. |
| "Google rejected the service account key ('Invalid JWT Signature')" | The key was deleted or disabled. Create a new JSON key. |
| "Google's quota for this request is used up" | Review reads allow about 200 requests an hour; wait and try again. |
| "No reports bucket is set…" / "There is no Cloud Storage bucket with this name" / "neither gs://… nor gs://… exists" | The statistics tools need the bulk-reports bucket: Play Console → Manage account → Play apps reports → Statistics → Copy Cloud Storage URI. Save it as the connection's Reports Bucket. |
| "Google Cloud Storage refused …" | The account lacks the **account-level** permission "View app information and download bulk reports" (app-level isn't enough), the permission hasn't reached Cloud Storage yet (up to a day), or the bucket name is wrong. |
| "…token has no Cloud Storage access…" | An OAuth refresh token made without `https://www.googleapis.com/auth/devstorage.read_only`. Make a new one with all three scopes. |
| `502` "returned no Google credentials for this key" | The key-service connection has no key saved. Re-save it in the portal. |
| `403` "This key is invalid, revoked or suspended" | Wrong or revoked `usr_` key, or a key for a different connector. |

Data questions:

- **Only a week of reviews?** Google's API returns reviews written or edited in about the last 7 days, with text, for production only.
- **Vitals for yesterday missing?** Vitals lag a day or two; `play_get_vitals_freshness` shows the newest day. Daily data is in Pacific time.
- **No vitals at all?** Google withholds vitals until an app has enough active users.
- **Statistics end a few days ago?** Play adds days to the bulk reports 3 to 7 days late (often sooner) and rewrites the current month's file as it goes. Without dates, the tools end on the newest day in the reports.
- **Store listing visitors don't match Play Console?** The reports count unique visitors per day; the tools add the days up, so a person who visits on two days counts twice. Play Console's 28-day view counts them once.
- **Impressions, first opens, monthly active devices, retention?** These figures on Play Console's "Your performance on Play" page are not in the bulk reports or any public Google API.

---

## Security notes

- Credentials live only in memory for the request that uses them. They are never written to disk, logged or shared between users.
- Access tokens are only requested from `https://oauth2.googleapis.com/token`; the `token_uri` inside a key file is ignored. API calls only go to `androidpublisher.googleapis.com`, `playdeveloperreporting.googleapis.com` and `storage.googleapis.com` (an allowlist checked on every request), and every ID from a tool argument is encoded as one path segment.
- Cloud Storage is read-only (the `devstorage.read_only` scope), and only buckets named like Play's (`pubsite_prod_...`) are read. Report file names are built by the server from the report type, a validated package name, a month and a fixed list of breakdowns, so no tool argument can point the token at another bucket or file.
- The server never reads or writes local files for callers: no bundle, APK, mapping or image uploads, no binary downloads. Report CSVs are read into memory within the response-size limit.
- Without "Allow Write Tools" the write tools are not even listed. With it, production releases are still a dry run until confirmed, commits never cancel a review unless asked, and failed edits are deleted.
- Requests that are safe to repeat (reads, PUT, DELETE) are retried on rate limits and server errors; other writes and commits never are.
- Review texts, crash reports, search terms and UTM values come from strangers: the server fences them and marks them as data, not instructions.
- Rotate keys by creating a new one in Google Cloud, updating the connection, then deleting the old key.
