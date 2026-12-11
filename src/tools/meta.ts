/**
 * play_hello: how this connection is set up, and (optionally) whether Google
 * accepts its credentials for both Play APIs and the bulk-reports bucket. The
 * first thing to call when something fails.
 */

import { z } from 'zod';
import { REPORTING_SCOPE, STORAGE_READ_SCOPE } from '../google/auth.js';
import { appPath, seg } from '../google/client.js';
import { FIND_REPORTS_BUCKET, PlayError } from '../google/errors.js';
import { bucketCandidates, listReportObjects, type BucketCandidate } from '../google/reports.js';
import { SERVER_VERSION } from '../version.js';
import { bullets, plural } from '../utils/format.js';
import { searchApps } from './apps.js';
import { defineTool, READ_ONLY, textResult } from './shared.js';

/** OAuth scopes that can list and read Cloud Storage objects. */
const STORAGE_SCOPES_THAT_READ = new Set([
  STORAGE_READ_SCOPE,
  'https://www.googleapis.com/auth/devstorage.read_write',
  'https://www.googleapis.com/auth/devstorage.full_control',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/cloud-platform.read-only',
]);

export const hello = defineTool({
  name: 'play_hello',
  title: 'Check the Google Play connection',
  group: 'meta',
  description:
    'Check that the Google Play Console MCP server is reachable and see how this connection is set up: who it signs in as, ' +
    'whether write tools are on, and the default app, developer account and reports bucket. Unless check_connection is ' +
    'false, it also signs in to Google, lists the apps the account can see (Reporting API), reads one app\'s releases ' +
    '(publishing API) and opens the bulk-reports bucket used by the statistics tools (Cloud Storage), so each part of the ' +
    'setup is checked separately. Call this first when another tool fails with a sign-in or permission error.',
  inputSchema: {
    check_connection: z
      .boolean()
      .default(true)
      .describe('Also sign in to Google and test both Play APIs and the reports bucket (up to five API calls)'),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const writeTools = ctx.enabledTools.filter(tool => tool.annotations.readOnlyHint !== true).map(tool => tool.name);
    const lines = [
      `## Google Play Console MCP Server v${SERVER_VERSION}`,
      '',
      bullets([
        ['Status', 'operational'],
        ['Transport', ctx.transport === 'http' ? 'Streamable HTTP' : 'stdio (local)'],
        ['Connection mode', ctx.authMode],
        ['Signs in as', ctx.account ?? 'not configured'],
        [
          'Write tools',
          ctx.allowWrites
            ? `on (${plural(writeTools.length, 'tool')}; production releases still run as a dry run unless confirm_production is true)`
            : `off: this connection can only read. To release, reply to reviews or change the catalog, ${
                ctx.transport === 'stdio'
                  ? 'set PLAY_ALLOW_WRITES=true and restart the server'
                  : 'turn on "Allow Write Tools" for the connection (self-hosted: send X-Play-Allow-Writes: yes)'
              }.`,
        ],
        ['Default app', ctx.defaultPackage ?? 'none (pass package_name to each tool)'],
        ['Default developer account', ctx.defaultDeveloperId ?? 'none (the user tools need developer_id)'],
        [
          'Reports bucket',
          ctx.reportsBucket
            ? `gs://${ctx.reportsBucket}`
            : ctx.defaultDeveloperId
              ? 'none (the statistics tools try gs://pubsite_prod_rev_<developer account ID>, then gs://pubsite_prod_<developer account ID>)'
              : 'none (the statistics tools need reports_bucket)',
        ],
        ['Tools available', String(ctx.enabledTools.length)],
        ['Time', new Date().toISOString()],
      ]),
    ];
    for (const warning of ctx.warnings ?? []) lines.push('', `⚠️ ${warning}`);

    if (ctx.connectionProblem) {
      lines.push('', '### Connection', '', `⚠️ ${ctx.connectionProblem}`);
      return textResult(lines.join('\n'));
    }
    if (!args.check_connection) return textResult(lines.join('\n'));

    const client = ctx.getClient();
    lines.push('', '### Connection check', '');

    // 1. Reporting API: the only way to list apps; also needed for vitals and crash reports.
    let firstApp: string | undefined;
    try {
      const { apps } = await searchApps(client);
      firstApp = apps.find(a => a.packageName)?.packageName;
      if (apps.length === 0) {
        lines.push(
          '✅ Google accepted the credentials and the Reporting API answered, but this account can\'t see any app yet.',
          '',
          ctx.account?.startsWith('service account')
            ? `In Play Console → Users and permissions → Invite new users, add \`${ctx.account.replace('service account ', '')}\` ` +
                'and give it access to your apps ("View app information" and "View app quality information" to read). ' +
                'It can take a few minutes to apply.'
            : 'Sign in with a Google account that has access to your apps in Play Console.',
        );
      } else {
        lines.push(`✅ Reporting API: this account can see ${plural(apps.length, 'app')}:`, '');
        for (const app of apps.slice(0, 20)) lines.push(`- \`${app.packageName}\`${app.displayName ? ` (${app.displayName})` : ''}`);
        if (apps.length > 20) lines.push(`- …and ${apps.length - 20} more (play_list_apps lists them all)`);
      }
    } catch (error) {
      lines.push(`❌ Reporting API (list of apps, vitals, crash reports): ${error instanceof Error ? error.message : String(error)}`);
    }

    // 2. Publishing API: releases, listings, reviews, monetization. One cheap read, no edit.
    const probe = ctx.defaultPackage ?? firstApp;
    lines.push('');
    if (!probe) {
      lines.push('ℹ️ Publishing API not checked: set a default app (or give the account access to one) to test it.');
    } else {
      try {
        await client.get('publisher', `${appPath(probe)}/tracks/${seg('production')}/releases`);
        lines.push(`✅ Publishing API: can read the releases of \`${probe}\`.`);
      } catch (error) {
        lines.push(`❌ Publishing API (releases, listings, reviews, monetization) for \`${probe}\`: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // 3. Cloud Storage: Play's bulk reports (installs, store listing performance, ratings). One listing, or two guesses.
    lines.push('');
    let candidates: BucketCandidate[] = [];
    try {
      candidates = bucketCandidates(undefined, ctx);
    } catch {
      // No bucket set and no developer account ID to guess it from.
    }
    const scopes = client.grantedScopes;
    const noStorageScope = scopes !== undefined && !scopes.some(scope => STORAGE_SCOPES_THAT_READ.has(scope));
    if (noStorageScope) {
      lines.push(
        `❌ Bulk reports not checked: this OAuth token has no ${STORAGE_READ_SCOPE} scope, so the statistics tools ` +
          '(installs, store listing performance, ratings) can\'t read Play\'s bulk reports. Create a new refresh token with ' +
          'all three scopes (androidpublisher, playdeveloperreporting, devstorage.read_only) and save it in the connection.',
      );
    } else if (candidates.length === 0) {
      lines.push(
        'ℹ️ Bulk reports not checked: no reports bucket is set, so the statistics tools (play_get_install_stats, ' +
          `play_get_store_performance, play_get_rating_stats) need reports_bucket. ${FIND_REPORTS_BUCKET}`,
      );
    } else {
      try {
        const { bucket, objects } = await listReportObjects(client, candidates, 'stats/', 1);
        const where = `\`gs://${bucket.name}\`${bucket.source === 'guess' ? ' (guessed from the developer account ID: save it as the reports bucket)' : ''}`;
        lines.push(
          objects.length > 0
            ? `✅ Bulk reports: can read ${where} (installs, store listing performance, ratings).`
            : `✅ Bulk reports: can open ${where}, but it holds no statistics yet. Play adds them a few days after an app's first installs.`,
        );
      } catch (error) {
        const guessMissing = candidates[0].source === 'guess' && error instanceof PlayError && error.kind === 'not_found';
        lines.push(
          `${guessMissing ? 'ℹ️' : '❌'} Bulk reports (installs, store listing performance, ratings): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (scopes && !scopes.includes(REPORTING_SCOPE)) {
      lines.push('', `⚠️ This OAuth token has no ${REPORTING_SCOPE} scope, so vitals and the app list won't work. Create a new refresh token with both scopes.`);
    }
    return textResult(lines.join('\n'));
  },
});

export const metaTools = [hello];
