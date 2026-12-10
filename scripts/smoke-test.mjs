#!/usr/bin/env node
/**
 * Live smoke test against your real Google Play Console, over stdio like a
 * real MCP client.
 *
 * Read-only by default. With SMOKE_WRITE=1 it also runs ONE write tool as a dry
 * run: play_update_listing with validate_only (it re-sends the current title of
 * the default language; Google validates the edit and it is discarded, so
 * nothing changes). It never commits anything.
 *
 * Usage:
 *   npm run build
 *   npm run smoke      (credentials from the environment or .env; see .env.sample)
 *   SMOKE_PACKAGE=com.example.app npm run smoke     test a specific app
 *   SMOKE_WRITE=1 npm run smoke
 *
 * With PLAY_REPORTS_BUCKET set, it also reads the bulk-report statistics.
 */

import { readFileSync, existsSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Minimal .env loader (no dependency); never prints values.
const KEYS = [
  'PLAY_SERVICE_ACCOUNT_JSON',
  'PLAY_SERVICE_ACCOUNT_FILE',
  'PLAY_OAUTH_CLIENT_ID',
  'PLAY_OAUTH_CLIENT_SECRET',
  'PLAY_OAUTH_REFRESH_TOKEN',
  'PLAY_DEFAULT_PACKAGE',
  'PLAY_DEVELOPER_ID',
  'PLAY_REPORTS_BUCKET',
  'SMOKE_PACKAGE',
  'SMOKE_WRITE',
];
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf-8').split(/\r?\n/)) {
    const match = /^\s*([A-Z_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (match && KEYS.includes(match[1]) && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^["']|["']$/g, '');
  }
}

const hasCredentials =
  process.env.PLAY_SERVICE_ACCOUNT_JSON ||
  process.env.PLAY_SERVICE_ACCOUNT_FILE ||
  (process.env.PLAY_OAUTH_CLIENT_ID && process.env.PLAY_OAUTH_CLIENT_SECRET && process.env.PLAY_OAUTH_REFRESH_TOKEN);
if (!hasCredentials) {
  console.error('Set PLAY_SERVICE_ACCOUNT_FILE (or PLAY_SERVICE_ACCOUNT_JSON, or the three PLAY_OAUTH_* values) in the environment or .env.');
  process.exit(1);
}
if (!existsSync('dist/cli.js')) {
  console.error('Run "npm run build" first.');
  process.exit(1);
}
const WRITE = ['1', 'true', 'yes'].includes(String(process.env.SMOKE_WRITE).toLowerCase());

const env = { PATH: process.env.PATH ?? '', PLAY_ALLOW_WRITES: WRITE ? 'true' : 'false' };
for (const key of KEYS.filter(k => k.startsWith('PLAY_'))) if (process.env[key]) env[key] = process.env[key];

const transport = new StdioClientTransport({ command: process.execPath, args: ['dist/cli.js'], env, stderr: 'inherit' });
const client = new Client({ name: 'smoke-test', version: '1.0.0' });
await client.connect(transport);

let failures = 0;
async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  return { text: result.content.map(c => c.text).join('\n'), isError: Boolean(result.isError) };
}
async function check(label, name, args, expect) {
  const res = await call(name, args);
  const ok = !res.isError && (!expect || expect.test(res.text));
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) console.log(res.text.split('\n').slice(0, 15).map(l => `      ${l}`).join('\n'));
  return res;
}
async function json(name, args) {
  const res = await call(name, { ...args, response_format: 'json' });
  if (res.isError) throw new Error(`${name}: ${res.text}`);
  return JSON.parse(res.text);
}

const tools = await client.listTools();
console.log(`Connected: ${tools.tools.length} tools\n`);

await check('hello (signs in, tests both APIs)', 'play_hello', {}, /Reporting API/);
const apps = await json('play_list_apps', {});
console.log(`PASS  list_apps (${apps.count} apps)`);

const pkg = process.env.SMOKE_PACKAGE || process.env.PLAY_DEFAULT_PACKAGE || apps.apps[0]?.package_name;
if (!pkg) {
  console.log('\nNo app to test with. Give the account access to an app in Play Console, then run again.');
  await client.close();
  process.exit(1);
}
console.log(`Testing with ${pkg}\n`);

await check('list tracks (read edit)', 'play_list_tracks', { package_name: pkg }, /Tracks of/);
await check('release review state', 'play_list_releases', { package_name: pkg }, /Releases on/);
await check('list bundles', 'play_list_bundles', { package_name: pkg }, /App bundles of/);
await check('store listings', 'play_list_listings', { package_name: pkg }, /Store listings of/);
await check('recent reviews', 'play_list_reviews', { package_name: pkg, limit: 5 }, /Recent reviews of/);
await check('vitals summary', 'play_get_vitals_summary', { package_name: pkg }, /Vitals summary of/);
await check('vitals freshness', 'play_get_vitals_freshness', { package_name: pkg }, /Vitals freshness of/);
await check('crash issues (7 days)', 'play_search_error_issues', { package_name: pkg, page_size: 5 }, /Crash and ANR issues of/);
await check('subscriptions', 'play_list_subscriptions', { package_name: pkg }, /Subscriptions of/);
await check('one-time products', 'play_list_one_time_products', { package_name: pkg }, /One-time products of/);
await check('app overview', 'play_get_app_overview', { package_name: pkg }, /Overview of/);

if (process.env.PLAY_REPORTS_BUCKET) {
  await check('install statistics (bulk reports)', 'play_get_install_stats', { package_name: pkg }, /## Installs: /);
  await check('store listing performance (bulk reports)', 'play_get_store_performance', { package_name: pkg }, /## Store listing performance: /);
  await check('rating history (bulk reports)', 'play_get_rating_stats', { package_name: pkg }, /## Ratings: /);
} else console.log('SKIP  statistics (set PLAY_REPORTS_BUCKET to read the bulk reports)');

if (WRITE) {
  const listings = await json('play_list_listings', { package_name: pkg });
  const first = listings.listings[0];
  if (first?.title) {
    await check(
      `dry-run listing edit (${first.language}, validate_only)`,
      'play_update_listing',
      { package_name: pkg, language: first.language, title: first.title, validate_only: true },
      /Dry run: nothing changed/,
    );
  } else console.log('SKIP  dry-run listing edit (no listing with a title)');
}

await client.close();
console.log(failures ? `\n${failures} check(s) failed.` : `\nAll checks passed${WRITE ? ' (including a validate-only listing edit)' : ' (read-only; set SMOKE_WRITE=1 to also run a validate-only edit)'}.`);
process.exit(failures ? 1 : 0);
