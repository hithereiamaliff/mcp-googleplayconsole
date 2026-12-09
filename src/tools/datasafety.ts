/**
 * The app's Data safety declaration (Play Console → App content → Data safety).
 * (From OrellBuehler/play-console-mcp v0.6.1, MIT; see NOTICE.)
 *
 * The CSV is passed inline only: this server never reads files for callers.
 * The API can't read the declaration back, and the update replaces it at once
 * (no edits, no dry run), so keep the exported CSV as a backup.
 */

import { z } from 'zod';
import { appPath } from '../google/client.js';
import { InputError } from '../google/errors.js';
import { defineTool, DESTRUCTIVE, packageNameSchema, resolvePackage, textResult } from './shared.js';

/** Data safety CSVs are a few hundred rows; this leaves plenty of room within the 1 MB request limit. */
const MAX_CSV_CHARS = 500_000;

export const updateDataSafety = defineTool({
  name: 'play_update_data_safety',
  title: 'Replace the Data safety declaration',
  group: 'policy',
  description:
    'Replace the app\'s whole Data safety declaration with a CSV in Google\'s format: export the current one from Play ' +
    'Console → App content → Data safety → Export to CSV, edit the answers, and pass the full CSV text. Takes effect ' +
    'immediately (no dry run), and the API can\'t read the old declaration back, so keep the exported file. Google rejects ' +
    'a malformed CSV with an error naming the problem.',
  inputSchema: {
    csv: z.string().min(20).max(MAX_CSV_CHARS).describe('The complete Data safety CSV text, as exported from Play Console and edited'),
    package_name: packageNameSchema(),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const csv = args.csv.replace(/^﻿/, '');
    const rows = csv.split(/\r?\n/).filter(line => line.trim()).length;
    if (rows < 2 || !csv.includes(',')) throw new InputError('This doesn\'t look like a Data safety CSV export (a header row plus answer rows, comma-separated).');
    await ctx.getClient().request('publisher', 'POST', `${appPath(pkg)}/dataSafety`, { body: { safetyLabels: csv } });
    return textResult(`✅ Replaced the Data safety declaration of \`${pkg}\` (${rows} CSV rows). Check Play Console → App content → Data safety.`);
  },
});

export const dataSafetyTools = [updateDataSafety];
