/**
 * play_hello: how this connection is set up, and (optionally) whether Google
 * accepts its credentials for both Play APIs. The first thing to call when
 * something fails.
 */

import { z } from 'zod';
import { REPORTING_SCOPE } from '../google/auth.js';
import { appPath, seg } from '../google/client.js';
import { SERVER_VERSION } from '../version.js';
import { bullets, plural } from '../utils/format.js';
import { searchApps } from './apps.js';
import { defineTool, READ_ONLY, textResult } from './shared.js';

export const hello = defineTool({
  name: 'play_hello',
  title: 'Check the Google Play connection',
  group: 'meta',
  description:
    'Check that the Google Play Console MCP server is reachable and see how this connection is set up: who it signs in as, ' +
    'whether write tools are on, and the default app and developer account. Unless check_connection is false, it also signs ' +
    'in to Google, lists the apps the account can see (Reporting API) and reads one app\'s releases (publishing API), so ' +
    'each API\'s setup is checked separately. Call this first when another tool fails with a sign-in or permission error.',
  inputSchema: {
    check_connection: z.boolean().default(true).describe('Also sign in to Google and test both Play APIs (two or three API calls)'),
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

    const scopes = client.grantedScopes;
    if (scopes && !scopes.includes(REPORTING_SCOPE)) {
      lines.push('', `⚠️ This OAuth token has no ${REPORTING_SCOPE} scope, so vitals and the app list won't work. Create a new refresh token with both scopes.`);
    }
    return textResult(lines.join('\n'));
  },
});

export const metaTools = [hello];
