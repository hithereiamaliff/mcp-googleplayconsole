# AGENTS.md

Guidance for AI coding assistants (Claude Code, Cursor, etc.) working on this repository.

## What this is

A TypeScript MCP server for the Google Play Console, built on the TechMavie v2 pattern (same as `mcp-googlesearchconsole`, `mcp-forgejo` and `mcp-zerobounce`): stateless Streamable HTTP with per-request isolation, mcp-key-service integration, plus a stdio CLI. It talks to two Google APIs (the Android Publisher API and the Play Developer Reporting API), plus Cloud Storage (read-only) for Play's monthly bulk reports, with plain `fetch` and `node:crypto`; there is no `googleapis` dependency. The tools are adapted from OrellBuehler/play-console-mcp v0.6.1 and the release safety code from ilativity/play-console-mcp (both MIT, see NOTICE).

## Commands

```bash
npm install
npm run typecheck       # tsc --noEmit
npm test                # node --import tsx --test tests/*.test.ts
npm run build           # → dist/
npm run dev             # HTTP server via tsx
npm run docs:tools      # regenerate TOOLS.md (run after changing any tool)
npm run smoke           # live check; needs Google credentials in .env (SMOKE_WRITE=1 adds a validate-only edit)
```

## Architecture

```
src/http-server.ts ─┐                     ┌─ src/tools/<group>.ts   (defineTool objects)
src/cli.ts ─────────┴─ src/index.ts ──────┤  src/tools/shared.ts    (presets, schema factories, package/edit helpers, results)
   (auth, key service,  createPlayServer  └─ src/google/client.ts   (both APIs + Cloud Storage: host allowlist, safe retries, limits)
    read-only per        + ALL_TOOLS            src/google/edits.ts  (one edit per call, cleanup, unknown-outcome commits)
    request)             + write gating         src/google/safety.ts (production guard, rollout %, mergeRelease)
                                                src/google/auth.ts   (service account JWT, OAuth refresh, TokenProvider)
                                                src/google/reports.ts (bulk reports: bucket rules, CSV reader, date ranges)
```

- `src/google/`: `client.ts`, `auth.ts`, `edits.ts`, `safety.ts`, `errors.ts` (Google errors → fix-it messages), `dates.ts` (Pacific days, UTC hours, exclusive ends), `reports.ts` (Play's bulk reports in Cloud Storage), `types.ts`.
- `src/utils/`: `key-service.ts`, `analytics.ts`, `security.ts`, `format.ts`.
- Tool groups: `meta`, `apps`, `releases`, `artifacts`, `listings`, `reviews`, `vitals`, `stats`, `subscriptions`, `products`, `purchases`, `users`, `recovery`, `policy`.

## Adding or changing a tool

1. Add a `defineTool({...})` to the right `src/tools/<group>.ts` and include it in that file's exported array. The order of the array is the listing order.
2. **Naming:** `play_<verb>_<noun>`. Read verbs: hello, list, get, query, search, compare, convert. Write verbs: create, update, promote, halt, resume, reply, set, delete, refund, acknowledge, consume, cancel, revoke, defer, migrate, deploy, add (the tests check this). Give it a short `title` and a description of 60 to 800 characters (what it does, when to use it, related tools, what can't be undone).
3. **Annotations:** pick a preset from `shared.ts`: `READ_ONLY`; `WRITE` (adds something new); `UPDATE` (overwrites existing state, repeatable); `DESTRUCTIVE` (deletes, moves money, affects customers, can't be undone). Anything not read-only is hidden unless the connection allows writes. If you add a write or destructive tool, update the exact lists in `tests/tools.test.ts`.
4. **Schemas:** build them only from factory helpers (`packageNameSchema()`, `trackSchema()`, `editShape()`, `productionShape()`, `versionCodesSchema()`...), called once per use. Reusing a zod instance produces `$ref`, which strict clients reject. `.describe()` every parameter; the tests enforce both rules.
5. **Edits:** release, track, tester and listing changes go through `withEdit` (reads through `withReadEdit`), one edit per call, with `...editShape()` in the schema. Anything that writes a track also takes `...productionShape()` and calls `decideDryRun([...tracks], confirm_production, validate_only)`. Write releases with `applyRelease`/`mergeRelease`, never by replacing a track's whole release list. Edits of one app run one at a time in the process (Google keeps one open edit per account and app, and opening one deletes the previous); never open an edit inside another, which throws.
6. **Requests to Google:** call `ctx.getClient().request(api, method, path, { query, body, readOnly })` with paths built from `appPath(pkg)` and `seg(value)` for every ID. Never build URLs from user input. Mark a POST that only reads with `readOnly: true` so it may be retried.
7. **Output:** list tools return `formatResult(format, markdown, json)` (JSON is a compact projection). Getters of resources the model edits and sends back (subscriptions, products, purchases) return Google's JSON. Write tools return a short markdown summary (edits: `outcomeLines` + before/after).
8. **Untrusted text:** review texts, author names, crash causes, locations, stack traces, search terms and UTM values go through `untrusted()` in markdown and carry an `untrusted_text_note` in JSON.
9. **Errors:** throw `InputError` for bad input (before calling Google where possible); let `PlayError` propagate. Never put credentials or tokens in messages.
10. Add behaviour tests (`fakeGoogle` + `connect` from `tests/helpers.ts`; the fake simulates edits, so writes can be checked against `google.state()`), then run `npm run docs:tools`.

## Rules

- Never store credentials or access tokens in `process.env` (HTTP mode), module state or logs. They exist only in the per-request closure in `createPlayServer`.
- Only call `TOKEN_URL` and the three API bases (publisher, reporting, storage); `ALLOWED_HOSTS` is checked on every request. Never fetch a URL that came from a user or from Google's responses.
- Cloud Storage stays read-only (`devstorage.read_only`) and limited to Play's report buckets (`REPORTS_BUCKET_PATTERN`); report files are found by listing a prefix built in `reports.ts` from fixed parts and a validated package name, and a listed name is only read when it matches the exact file-name pattern. Never take bucket paths or object names from tool arguments.
- Never read or write local files on behalf of callers (no uploads from paths, no downloads to disk), in either transport. Bulk reports are read into memory within the response-size limit.
- Retries only for requests that are safe to repeat (GET, PUT, DELETE, read-only POSTs; 429 for any method). Never retry a commit: report "outcome unknown".
- Production changes stay a dry run unless `confirm_production: true`; commits default to `ERROR_IF_IN_REVIEW`. Don't weaken either default.
- The HTTP server is stateless. Don't add sessions.
- Keep dependencies minimal. The runtime deps are the MCP SDK, express, cors and zod.
- Commit style: conventional commits (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `build:`).

## Deployment

The `deploy-vps.yml` workflow runs the tests on push to `main`, then deploys over SSH to `/opt/mcp-servers/googleplayconsole` (Docker, `127.0.0.1:${MCP_HOST_PORT}` (default 8105; check it is free with `ss -tlnp`), nginx `location /googleplayconsole/`). See [deploy/DEPLOYMENT.md](deploy/DEPLOYMENT.md). The key-service side is the `google-play-console` connector in `hithereiamaliff/mcp-key-service` (`src/connectors.ts`; its fields are listed in DEPLOYMENT.md). If you add or rename a credential field in `src/utils/key-service.ts`, change the connector to match. When giving VPS steps, write commands that need no manual editing: detect values on the server, back up first, and roll back automatically.
