/**
 * The apps this account can see, and a one-call health overview.
 *
 * The publishing API has no "list apps" call, so apps are listed through the
 * Reporting API's apps:search (from OrellBuehler/play-console-mcp v0.6.1). The
 * overview combines release status, vitals and reviews (from
 * ilativity/play-console-mcp). Both MIT; see NOTICE.
 */

import { withReadEdit } from '../google/edits.js';
import type { PlayClient } from '../google/client.js';
import type { ReportingApp } from '../google/types.js';
import { bullets, formatPercent, plural, table } from '../utils/format.js';
import { readTracks, summarizeTracks } from './releases.js';
import { fetchReviews } from './reviews.js';
import { vitalsSummary } from './vitals.js';
import { defineTool, formatResult, packageNameSchema, READ_ONLY, resolvePackage, responseFormatSchema } from './shared.js';

const MAX_APP_PAGES = 10;

/** Every app the account can open (Reporting API), following page tokens. */
export async function searchApps(client: PlayClient): Promise<{ apps: ReportingApp[]; truncated: boolean }> {
  const apps: ReportingApp[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_APP_PAGES; page++) {
    const data = await client.get<{ apps?: ReportingApp[]; nextPageToken?: string }>('reporting', '/apps:search', { pageSize: 1000, pageToken });
    apps.push(...(data?.apps ?? []));
    pageToken = data?.nextPageToken;
    if (!pageToken) return { apps, truncated: false };
  }
  return { apps, truncated: true };
}

export const listApps = defineTool({
  name: 'play_list_apps',
  title: 'List the apps this account can see',
  group: 'apps',
  description:
    'List the apps this connection can access, with package names and titles (via the Play Developer Reporting API, the ' +
    'only API that lists apps). Pass a package name as package_name to the other tools. An app missing here usually means ' +
    'the account has no permission on it, or the Reporting API isn\'t enabled (play_hello explains).',
  inputSchema: { response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const { apps, truncated } = await searchApps(ctx.getClient());
    const rows = apps.map(a => ({ package_name: a.packageName ?? '', title: a.displayName ?? null, is_default: a.packageName === ctx.defaultPackage }));
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## Apps (${rows.length})`, ''];
        if (!rows.length) {
          lines.push(
            'This account can\'t see any app. In Play Console → Users and permissions, give the account access to the apps ' +
              '(at least "View app information" and "View app quality information").',
          );
          return lines.join('\n');
        }
        lines.push(table(['Package name', 'Title', ''], rows.map(r => [r.package_name, r.title ?? '', r.is_default ? 'default' : ''])));
        if (truncated) lines.push('', '_The list was cut short (more than 10,000 apps)._');
        lines.push('', '_Titles are the latest set in Play Console and may not be live on the store yet._');
        return lines.join('\n');
      },
      () => ({ count: rows.length, default_package: ctx.defaultPackage ?? null, apps: rows }),
    );
  },
});

export const getAppOverview = defineTool({
  name: 'play_get_app_overview',
  title: 'App health overview',
  group: 'apps',
  description:
    '"How is my app doing?" in one call: releases on every track (status, version codes, rollout), the vitals summary ' +
    'against Google\'s thresholds, and recent reviews (how many are unanswered or low-rated). Each part reports its own ' +
    'error without failing the others. Drill down with play_list_tracks, play_get_vitals_summary and play_list_reviews.',
  inputSchema: { package_name: packageNameSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const settle = async <T>(promise: Promise<T>): Promise<T | { error: string }> => {
      try {
        return await promise;
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    };
    const [tracks, vitals, reviews] = await Promise.all([
      settle(withReadEdit(client, pkg, base => readTracks(client, base)).then(summarizeTracks)),
      settle(vitalsSummary(client, pkg)),
      settle(
        fetchReviews(client, pkg, { maxPages: 3 }).then(({ reviews: all, truncated }) => {
          const unanswered = all.filter(r => !r.answered);
          const rated = all.filter(r => r.star_rating !== null);
          return {
            recent: all.length,
            more_than_shown: truncated,
            average_rating: rated.length ? Number((rated.reduce((sum, r) => sum + (r.star_rating ?? 0), 0) / rated.length).toFixed(2)) : null,
            unanswered: unanswered.length,
            unanswered_low_rated: unanswered.filter(r => (r.star_rating ?? 5) <= 2).length,
          };
        }),
      ),
    ]);
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## Overview of \`${pkg}\``, '', '### Releases', ''];
        if ('error' in tracks) lines.push(`Error: ${tracks.error}`);
        else {
          const rows = tracks.flatMap(t => t.releases.filter(r => r.status !== 'draft').map(r => [t.track, r.name ?? '', r.status, r.version_codes.join(', '), r.rollout_percentage === null ? '' : `${r.rollout_percentage}%`]));
          lines.push(rows.length ? table(['Track', 'Release', 'Status', 'Version codes', 'Rollout'], rows) : 'No live releases.');
        }
        lines.push('', '### Vitals (28-day user-weighted)', '');
        if ('error' in vitals) lines.push(`Error: ${vitals.error}`);
        else {
          const crash = vitals.metrics.crash as { worst?: number | null } | undefined;
          const anr = vitals.metrics.anr as { worst?: number | null } | undefined;
          lines.push(
            bullets([
              ['User-perceived crash rate', crash && 'worst' in crash ? `${formatPercent(crash.worst, 3) || 'no data'} (threshold 1.09%)` : 'unavailable'],
              ['User-perceived ANR rate', anr && 'worst' in anr ? `${formatPercent(anr.worst, 3) || 'no data'} (threshold 0.47%)` : 'unavailable'],
              ['Over threshold', vitals.over_threshold.length ? vitals.over_threshold.join(', ') : 'none'],
              ['No data yet', vitals.no_data.length ? vitals.no_data.join(', ') : undefined],
            ]),
          );
        }
        lines.push('', '### Reviews (about the last 7 days)', '');
        if ('error' in reviews) lines.push(`Error: ${reviews.error}`);
        else {
          lines.push(
            bullets([
              ['Recent reviews with text', `${reviews.recent}${reviews.more_than_shown ? '+' : ''}`],
              ['Average rating', reviews.average_rating === null ? undefined : `${reviews.average_rating} / 5`],
              ['Unanswered', plural(reviews.unanswered, 'review')],
              ['Unanswered with 1-2 stars', String(reviews.unanswered_low_rated)],
            ]),
          );
        }
        return lines.join('\n');
      },
      () => ({ package_name: pkg, releases: tracks, vitals, reviews }),
    );
  },
});

export const appTools = [listApps, getAppOverview];
