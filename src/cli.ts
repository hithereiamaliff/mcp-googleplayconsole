#!/usr/bin/env node

/**
 * Google Play Console MCP Server - local stdio entry point.
 *
 * Usage (e.g. in Claude Desktop / Claude Code / Cursor config):
 *   command: npx, args: ["-y", "github:hithereiamaliff/mcp-googleplayconsole"]
 *   env: { "PLAY_SERVICE_ACCOUNT_FILE": "C:/keys/play-publisher.json", "PLAY_DEFAULT_PACKAGE": "com.example.app" }
 *
 * Credentials (the first one found is used):
 *   PLAY_SERVICE_ACCOUNT_JSON        the service account key file's contents (or base64 of them)
 *   PLAY_SERVICE_ACCOUNT_FILE        path to the service account key file
 *   PLAY_OAUTH_CLIENT_ID + PLAY_OAUTH_CLIENT_SECRET + PLAY_OAUTH_REFRESH_TOKEN
 *   GOOGLE_APPLICATION_CREDENTIALS   path to a service account or gcloud authorized_user file (fallback)
 * Optional:
 *   PLAY_DEFAULT_PACKAGE             app used when a tool call leaves out package_name
 *   PLAY_DEVELOPER_ID                developer account ID for the user and permission tools
 *   PLAY_REPORTS_BUCKET              bulk-reports bucket (gs://pubsite_prod_...) for the statistics tools
 *   PLAY_ALLOW_WRITES=true           enable the tools that change Play Console
 *
 * This mode runs on your own machine, so reading the key file from a path is
 * fine here. The tools themselves never read or write local files, in either mode.
 */

import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createPlayServer } from './index.js';
import type { CredentialFields } from './google/auth.js';
import { nonEmpty, parseBoolean } from './config.js';
import { SERVER_VERSION } from './version.js';

function readKeyFile(path: string, variable: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    console.error(`Could not read ${variable} (${path}): ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

/** Credentials from environment variables, in the order documented above. */
function credentialFieldsFromEnv(env: NodeJS.ProcessEnv): { fields: CredentialFields; source: string } {
  const json = nonEmpty(env.PLAY_SERVICE_ACCOUNT_JSON);
  if (json) return { fields: { serviceAccountJson: json }, source: 'PLAY_SERVICE_ACCOUNT_JSON' };

  const file = nonEmpty(env.PLAY_SERVICE_ACCOUNT_FILE);
  if (file) return { fields: { serviceAccountJson: readKeyFile(file, 'PLAY_SERVICE_ACCOUNT_FILE') }, source: 'PLAY_SERVICE_ACCOUNT_FILE' };

  if (env.PLAY_OAUTH_CLIENT_ID || env.PLAY_OAUTH_CLIENT_SECRET || env.PLAY_OAUTH_REFRESH_TOKEN) {
    return {
      fields: { clientId: env.PLAY_OAUTH_CLIENT_ID, clientSecret: env.PLAY_OAUTH_CLIENT_SECRET, refreshToken: env.PLAY_OAUTH_REFRESH_TOKEN },
      source: 'PLAY_OAUTH_* variables',
    };
  }

  const adc = nonEmpty(env.GOOGLE_APPLICATION_CREDENTIALS);
  if (adc) return { fields: { serviceAccountJson: readKeyFile(adc, 'GOOGLE_APPLICATION_CREDENTIALS') }, source: 'GOOGLE_APPLICATION_CREDENTIALS' };

  return { fields: {}, source: 'none' };
}

async function main(): Promise<void> {
  // stdout is reserved for the MCP protocol, so all logging goes to stderr.
  const { fields, source } = credentialFieldsFromEnv(process.env);
  const allowWrites = parseBoolean(process.env.PLAY_ALLOW_WRITES, false);
  if (source === 'none') {
    console.error(
      'Warning: no Google credentials configured. Set PLAY_SERVICE_ACCOUNT_FILE (or PLAY_SERVICE_ACCOUNT_JSON, or the three ' +
        'PLAY_OAUTH_* variables). Tools will return an error until then.',
    );
  }

  const server = createPlayServer({
    connection: {
      credentials: fields,
      defaultPackage: nonEmpty(process.env.PLAY_DEFAULT_PACKAGE),
      defaultDeveloperId: nonEmpty(process.env.PLAY_DEVELOPER_ID),
      reportsBucket: nonEmpty(process.env.PLAY_REPORTS_BUCKET),
      allowWrites,
    },
    transport: 'stdio',
    authMode: `local CLI (${source})`,
    credentialHint: 'Fix the credentials in the server\'s environment variables and restart it.',
    setupHint: 'Set PLAY_SERVICE_ACCOUNT_FILE, PLAY_SERVICE_ACCOUNT_JSON or the PLAY_OAUTH_* variables and restart the server.',
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`Google Play Console MCP Server v${SERVER_VERSION} running on stdio (credentials: ${source}, writes ${allowWrites ? 'on' : 'off'})`);

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});
