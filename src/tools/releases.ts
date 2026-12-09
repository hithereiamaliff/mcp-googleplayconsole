/**
 * Tracks, releases, staged rollouts, release notes, review state and testers.
 *
 * Tool set from OrellBuehler/play-console-mcp v0.6.1; the release logic
 * (production guard, required rollout percentage, keeping the completed release
 * during a staged rollout, resume and tester add/remove) from
 * ilativity/play-console-mcp. Both MIT; see NOTICE.
 *
 * Releases are created from version codes that were already uploaded (by CI or
 * in Play Console). This server never uploads bundles or APKs.
 */

import { z } from 'zod';
import { appPath, seg, type PlayClient } from '../google/client.js';
import { withEdit, withReadEdit, type CommitOptions, type EditOutcome } from '../google/edits.js';
import { InputError } from '../google/errors.js';
import { decideDryRun, fractionToPercent, keepPreparedDetails, mergeRelease, rolloutFraction, sameCodes, type DryRunDecision } from '../google/safety.js';
import type { CountryAvailability, Release, ReleaseStatus, ReleaseSummary, Testers, Track } from '../google/types.js';
import { bullets, formatNumber, humanEnum, table } from '../utils/format.js';
import {
  defineTool,
  editShape,
  formatResult,
  outcomeLines,
  packageNameSchema,
  productionShape,
  READ_ONLY,
  releaseNotesSchema,
  resolvePackage,
  responseFormatSchema,
  textResult,
  trackSchema,
  UPDATE,
  versionCodesSchema,
  WRITE,
  type ToolContext,
} from './shared.js';

// =============================================================================
// Track helpers (also used by play_get_app_overview)
// =============================================================================

export async function readTracks(client: PlayClient, base: string): Promise<Track[]> {
  return (await client.get<{ tracks?: Track[] }>('publisher', `${base}/tracks`))?.tracks ?? [];
}

async function readTrack(client: PlayClient, base: string, track: string): Promise<Track> {
  return (await client.get<Track>('publisher', `${base}/tracks/${seg(track)}`)) ?? { track, releases: [] };
}

async function writeTrack(client: PlayClient, base: string, track: string, releases: Release[]): Promise<Track | undefined> {
  return client.request<Track>('publisher', 'PUT', `${base}/tracks/${seg(track)}`, { body: { track, releases } });
}

export interface ReleaseView {
  name: string | null;
  status: string;
  version_codes: string[];
  /** Share of users for staged or halted rollouts, 100 for completed ones. */
  rollout_percentage: number | null;
  in_app_update_priority: number | null;
  countries: string[] | null;
  release_notes_languages: string[];
}

export function summarizeRelease(release: Release): ReleaseView {
  return {
    name: release.name ?? null,
    status: String(release.status ?? 'unknown'),
    version_codes: (release.versionCodes ?? []).map(String),
    rollout_percentage: release.userFraction !== undefined ? (fractionToPercent(release.userFraction) ?? null) : release.status === 'completed' ? 100 : null,
    in_app_update_priority: release.inAppUpdatePriority ?? null,
    countries: release.countryTargeting?.countries ?? null,
    release_notes_languages: (release.releaseNotes ?? []).map(note => note.language),
  };
}

export function summarizeTracks(tracks: Track[]) {
  return tracks.map(track => {
    const releases = (track.releases ?? []).map(summarizeRelease);
    const codes = releases.flatMap(r => r.version_codes.map(Number)).filter(Number.isFinite);
    return { track: track.track ?? '', highest_version_code: codes.length ? Math.max(...codes) : null, releases };
  });
}

/** "staged 10%", "halted at 10%", "100%", "draft". */
function rolloutText(view: ReleaseView): string {
  if (view.status === 'inProgress') return `staged ${view.rollout_percentage ?? '?'}%`;
  if (view.status === 'halted') return view.rollout_percentage !== null ? `halted at ${view.rollout_percentage}%` : 'halted';
  if (view.status === 'completed') return '100%';
  return view.status;
}

export function releasesTable(releases: Release[]): string {
  if (!releases.length) return '_No releases._';
  return table(
    ['Release', 'Status', 'Version codes', 'Rollout', 'Release notes'],
    releases.map(summarizeRelease).map(r => [r.name ?? '', r.status, r.version_codes.join(', '), rolloutText(r), r.release_notes_languages.join(', ')]),
  );
}

function commitOptions(
  args: { changes_not_sent_for_review?: boolean; changes_in_review_behavior?: CommitOptions['changesInReviewBehavior'] },
  decision: DryRunDecision,
): CommitOptions {
  return {
    dryRun: decision.dryRun,
    changesNotSentForReview: args.changes_not_sent_for_review,
    changesInReviewBehavior: args.changes_in_review_behavior,
  };
}

interface TrackChange {
  track: string;
  before: Release[];
  after: Release[];
  /** What was kept from the release with the same version codes that this one replaced (name, notes...). */
  kept?: string[];
}

/**
 * Write `release` into a track, keeping the releases that must stay, and the
 * name, notes and priority of a same-code release it replaces (e.g. a draft).
 */
async function applyRelease(client: PlayClient, base: string, track: string, release: Release): Promise<TrackChange> {
  const before = (await readTrack(client, base, track)).releases ?? [];
  const { release: next, kept } = keepPreparedDetails(before, release);
  const releases = mergeRelease(before, next);
  const after = await writeTrack(client, base, track, releases);
  return { track, before, after: after?.releases ?? releases, kept };
}

/** Answer of every release-changing tool: outcome, then the track before and after. */
function trackChangeResult(summary: string, outcome: EditOutcome<TrackChange & { from_track?: string }>, decision: DryRunDecision, pkg: string) {
  const { track, before, after, kept } = outcome.result;
  const lines = [
    ...outcomeLines(outcome, decision),
    '',
    `**Change:** ${summary} (\`${pkg}\`, track \`${track}\`)`,
    ...(kept?.length ? ['', `_Kept from the release with the same version codes that this one replaces: ${kept.join(', ')}._`] : []),
    '',
    '#### Before',
    '',
    releasesTable(before),
    '',
    outcome.committed ? '#### After' : '#### Would become (not applied)',
    '',
    releasesTable(after),
  ];
  if (outcome.committed) lines.push('', '_Check the review state with play_list_releases._');
  return textResult(lines.join('\n'));
}

function describeReleases(releases: Release[]): string {
  return releases.map(r => `${r.status} ${(r.versionCodes ?? []).join('+') || '(no version codes)'}`).join(', ') || 'none';
}

/** The release a tool acts on: the one with these version codes, or the first in the preferred statuses. */
function pickRelease(track: Track, statuses: ReleaseStatus[], versionCodes: string[] | undefined, action: string): Release {
  const releases = track.releases ?? [];
  if (versionCodes) {
    const found = releases.find(r => sameCodes(r, { versionCodes }));
    if (!found) throw new InputError(`Track ${track.track} has no release with version codes ${versionCodes.join(', ')} (releases: ${describeReleases(releases)}).`);
    if (!statuses.includes(found.status as ReleaseStatus)) {
      throw new InputError(`Can't ${action} the release ${versionCodes.join(', ')}: it is "${found.status}", and this works on ${statuses.join(' or ')} releases.`);
    }
    return found;
  }
  for (const status of statuses) {
    const found = releases.find(r => r.status === status);
    if (found) return found;
  }
  throw new InputError(`Track ${track.track} has no ${statuses.join(' or ')} release to ${action} (releases: ${describeReleases(releases)}).`);
}

function countryTargeting(codes: string[] | undefined, restOfWorld: boolean | undefined) {
  if (!codes?.length) {
    if (restOfWorld !== undefined) throw new InputError('include_rest_of_world needs country_codes.');
    return undefined;
  }
  return { countries: codes, ...(restOfWorld !== undefined ? { includeRestOfWorld: restOfWorld } : {}) };
}

// Shared parameter pieces ---------------------------------------------------------

const statusSchema = () =>
  z
    .enum(['draft', 'inProgress', 'completed'])
    .describe(
      '"completed" releases to everyone on the track; "inProgress" is a staged rollout to rollout_percentage of users (the ' +
        'track\'s completed release keeps serving everyone else); "draft" prepares the release without publishing it.',
    );

const rolloutPercentageSchema = (description = 'Share of users for a staged ("inProgress") rollout, e.g. 10 for 10%. Required for inProgress: there is no default.') =>
  z.number().gt(0).lt(100).describe(description);

const releaseNameSchema = () => z.string().trim().min(1).max(50).describe('Release name shown in Play Console, e.g. "1.4.0 (415)"');

const inAppUpdatePrioritySchema = () =>
  z.number().int().min(0).max(5).describe('In-app update priority, 0 (default) to 5 (most urgent), read by the Play In-App Updates API');

const countryCodesSchema = () =>
  z
    .array(z.string().regex(/^[A-Z]{2}$/, 'Two-letter upper-case country code, e.g. "MY"'))
    .min(1)
    .max(250)
    .describe('Restrict the release to these countries (two-letter codes, e.g. ["MY","SG"]). Google allows this only for staged production releases.');

// =============================================================================
// Read tools
// =============================================================================

export const listTracks = defineTool({
  name: 'play_list_tracks',
  title: 'List tracks and their releases',
  group: 'releases',
  description:
    'List every track of an app (production, beta/open testing, alpha/closed testing, internal, custom and form-factor ' +
    'tracks) with its releases: name, status (draft, inProgress = staged rollout, halted, completed), version codes, ' +
    'rollout percentage and release-note languages, plus the highest version code per track. Start here before changing ' +
    'a release. For the review state of releases use play_list_releases.',
  inputSchema: { package_name: packageNameSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const tracks = await withReadEdit(client, pkg, base => readTracks(client, base));
    const summary = summarizeTracks(tracks);
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## Tracks of \`${pkg}\``, ''];
        if (!summary.length) return [...lines, 'No tracks found.'].join('\n');
        const rows = summary.flatMap(t =>
          t.releases.length
            ? t.releases.map(r => [t.track, r.name ?? '', r.status, r.version_codes.join(', '), rolloutText(r), r.release_notes_languages.join(', ')])
            : [[t.track, '', 'no releases', '', '', '']],
        );
        lines.push(table(['Track', 'Release', 'Status', 'Version codes', 'Rollout', 'Release notes'], rows));
        const highest = summary.filter(t => t.highest_version_code !== null).map(t => `${t.track} ${t.highest_version_code}`);
        if (highest.length) lines.push('', `_Highest version code: ${highest.join(' · ')}_`);
        return lines.join('\n');
      },
      () => ({ package_name: pkg, tracks: summary }),
    );
  },
});

export const getTrack = defineTool({
  name: 'play_get_track',
  title: 'Get one track',
  group: 'releases',
  description:
    'Get one track with its full releases: version codes, status, rollout percentage, release notes text per language, ' +
    'in-app update priority and country targeting. Use play_list_tracks first if you don\'t know the track names; JSON ' +
    'output is the track exactly as Google returns it.',
  inputSchema: { track: trackSchema(), package_name: packageNameSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const track = await withReadEdit(client, pkg, base => readTrack(client, base, args.track));
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## Track \`${track.track ?? args.track}\` of \`${pkg}\``];
        const releases = track.releases ?? [];
        if (!releases.length) lines.push('', 'No releases on this track.');
        for (const release of releases) {
          const view = summarizeRelease(release);
          lines.push(
            '',
            `### ${view.name ?? '(unnamed release)'}: ${rolloutText(view)}`,
            '',
            bullets([
              ['Status', view.status],
              ['Version codes', view.version_codes.join(', ')],
              ['In-app update priority', view.in_app_update_priority === null ? undefined : String(view.in_app_update_priority)],
              ['Countries', release.countryTargeting?.countries?.join(', ')],
              ['Also rest of world', release.countryTargeting?.includeRestOfWorld === undefined ? undefined : String(release.countryTargeting.includeRestOfWorld)],
            ]),
          );
          for (const note of release.releaseNotes ?? []) lines.push('', `**Release notes (${note.language}):**`, '', note.text.split('\n').map(l => `> ${l}`).join('\n'));
        }
        return lines.join('\n');
      },
      () => ({ package_name: pkg, ...track }),
    );
  },
});

const LIFECYCLE_PREFIX = 'RELEASE_LIFECYCLE_STATE_';
const LIFECYCLE_HINTS: Record<string, string> = {
  DRAFT: 'not ready yet, can still be edited',
  NOT_SENT_FOR_REVIEW: 'ready: send it for review in Play Console',
  IN_REVIEW: 'submitted, Google is reviewing it',
  APPROVED_NOT_PUBLISHED: 'approved: publish it in Play Console (managed publishing)',
  NOT_APPROVED: 'rejected in review',
  PUBLISHED: 'available to users (fully or partly rolled out, or halted and resumable)',
};

export const listReleases = defineTool({
  name: 'play_list_releases',
  title: 'List releases with their review state',
  group: 'releases',
  description:
    'List the releases of one track with their review state: draft, not sent for review, in review, approved but not ' +
    'published, not approved (rejected) or published. This is the only tool that shows review state; use it to check ' +
    'whether a submission is still being reviewed before committing other changes. Reads directly, without an edit; ' +
    'Google returns at most 20 releases.',
  inputSchema: {
    track: trackSchema('Track to read, e.g. "production" (default), "beta", "alpha" or "internal"').default('production'),
    package_name: packageNameSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const data = await ctx.getClient().get<{ releases?: ReleaseSummary[] }>('publisher', `${appPath(pkg)}/tracks/${seg(args.track)}/releases`);
    const releases = (data?.releases ?? []).map(r => {
      const state = (r.releaseLifecycleState ?? '').replace(LIFECYCLE_PREFIX, '');
      return {
        name: r.releaseName ?? null,
        version_codes: (r.activeArtifacts ?? []).map(a => String(a.versionCode ?? '')).filter(Boolean),
        state: state || null,
      };
    });
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## Releases on \`${args.track}\` of \`${pkg}\``, ''];
        if (!releases.length) return [...lines, 'No releases on this track.'].join('\n');
        lines.push(
          table(
            ['Release', 'Version codes', 'State', 'Meaning'],
            releases.map(r => [r.name ?? '', r.version_codes.join(', '), humanEnum(r.state ?? ''), LIFECYCLE_HINTS[r.state ?? ''] ?? '']),
          ),
        );
        if (releases.some(r => r.state === 'IN_REVIEW')) {
          lines.push('', '_A release is in review: commits fail by default rather than cancel it (see changes_in_review_behavior)._');
        }
        return lines.join('\n');
      },
      () => ({ package_name: pkg, track: args.track, releases }),
    );
  },
});

export const getCountryAvailability = defineTool({
  name: 'play_get_country_availability',
  title: 'Get a track\'s country availability',
  group: 'releases',
  description:
    'Get the countries and regions a track is available in: the country list, whether new countries ("rest of the world") ' +
    'are included, and whether a testing track follows production\'s availability. Read-only; countries for a staged ' +
    'production release are set with country_codes on play_create_release.',
  inputSchema: { track: trackSchema(), package_name: packageNameSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const data = (await withReadEdit(client, pkg, base => client.get<CountryAvailability>('publisher', `${base}/countryAvailability/${seg(args.track)}`))) ?? {};
    const countries = (data.countries ?? []).map(c => c.countryCode ?? '').filter(Boolean);
    return formatResult(
      args.response_format,
      () =>
        [
          `## Country availability of \`${args.track}\` (\`${pkg}\`)`,
          '',
          bullets([
            ['Countries', countries.length ? `${formatNumber(countries.length)}: ${countries.join(', ')}` : 'none listed'],
            ['Rest of the world', data.restOfWorld === undefined ? undefined : data.restOfWorld ? 'yes (new countries are included)' : 'no'],
            ['Same as production', data.syncWithProduction === undefined ? undefined : data.syncWithProduction ? 'yes' : 'no'],
          ]),
        ].join('\n'),
      () => ({ package_name: pkg, track: args.track, countries, rest_of_world: data.restOfWorld ?? null, sync_with_production: data.syncWithProduction ?? null }),
    );
  },
});

export const getTesters = defineTool({
  name: 'play_get_testers',
  title: 'Get a testing track\'s tester groups',
  group: 'releases',
  description:
    'Get the Google Groups that can install a closed testing track (alpha or a custom closed track). Internal testing and ' +
    'email-list testers are managed in Play Console, not through this API. Change the groups with play_update_testers.',
  inputSchema: { track: trackSchema('Closed testing track, e.g. "alpha" or a custom track name'), package_name: packageNameSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const testers = (await withReadEdit(client, pkg, base => client.get<Testers>('publisher', `${base}/testers/${seg(args.track)}`))) ?? {};
    const groups = testers.googleGroups ?? [];
    return formatResult(
      args.response_format,
      () =>
        [`## Tester groups of \`${args.track}\` (\`${pkg}\`)`, '', groups.length ? groups.map(g => `- ${g}`).join('\n') : 'No Google Groups on this track.'].join('\n'),
      () => ({ package_name: pkg, track: args.track, google_groups: groups }),
    );
  },
});

// =============================================================================
// Write tools
// =============================================================================

export const createRelease = defineTool({
  name: 'play_create_release',
  title: 'Create a release from uploaded version codes',
  group: 'releases',
  description:
    'Release version codes that are already uploaded (by CI or in Play Console; play_list_bundles lists them) on a track. ' +
    'status is required: "completed" (everyone on the track), "inProgress" (staged rollout; rollout_percentage required) or ' +
    '"draft". The track\'s releases that must stay are kept: during a staged rollout the completed release keeps serving ' +
    'everyone else. A release with the same version codes (e.g. a draft prepared in Play Console) is replaced, keeping ' +
    'its name, release notes and update priority unless given. Production changes run as a dry run unless ' +
    'confirm_production is true; validate_only always does. Commits fail rather than cancel changes already in review.',
  inputSchema: {
    track: trackSchema(),
    version_codes: versionCodesSchema('Version codes to release, e.g. ["415"] (several for multi-APK releases)'),
    status: statusSchema(),
    rollout_percentage: rolloutPercentageSchema().optional(),
    release_name: releaseNameSchema().optional(),
    release_notes: releaseNotesSchema('Release notes per language, e.g. [{"language":"en-US","text":"Bug fixes"}]').optional(),
    in_app_update_priority: inAppUpdatePrioritySchema().optional(),
    country_codes: countryCodesSchema().optional(),
    include_rest_of_world: z.boolean().optional().describe('With country_codes: also release to every country not listed'),
    package_name: packageNameSchema(),
    ...editShape(),
    ...productionShape(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const fraction = rolloutFraction(args.status, args.rollout_percentage);
    const targeting = countryTargeting(args.country_codes, args.include_rest_of_world);
    const release: Release = {
      ...(args.release_name ? { name: args.release_name } : {}),
      versionCodes: args.version_codes,
      status: args.status,
      ...(fraction !== undefined ? { userFraction: fraction } : {}),
      ...(args.release_notes ? { releaseNotes: args.release_notes } : {}),
      ...(args.in_app_update_priority !== undefined ? { inAppUpdatePriority: args.in_app_update_priority } : {}),
      ...(targeting ? { countryTargeting: targeting } : {}),
    };
    const decision = decideDryRun([args.track], args.confirm_production, args.validate_only);
    const client = ctx.getClient();
    const outcome = await withEdit(client, pkg, base => applyRelease(client, base, args.track, release), commitOptions(args, decision));
    const what = args.status === 'inProgress' ? `staged rollout to ${args.rollout_percentage}%` : args.status === 'draft' ? 'draft' : 'full rollout';
    return trackChangeResult(`Release ${args.version_codes.join(', ')} as a ${what}`, outcome, decision, pkg);
  },
});

export const promoteRelease = defineTool({
  name: 'play_promote_release',
  title: 'Promote a release to another track',
  group: 'releases',
  description:
    'Copy a release from one track to another (e.g. beta → production) with the same version codes. By default it takes ' +
    'the source track\'s staged release, else its completed one; name another with version_codes. status is required ' +
    '(rollout_percentage for "inProgress"). Release notes, name, in-app update priority and countries are copied unless ' +
    'given. The destination\'s releases that must stay are kept, and the source track is not changed. Promoting to ' +
    'production is a dry run unless confirm_production is true.',
  inputSchema: {
    from_track: trackSchema('Track to copy the release from, e.g. "beta"'),
    to_track: trackSchema('Track to release on, e.g. "production"'),
    version_codes: versionCodesSchema('Which release of from_track to promote, by its version codes. Default: its staged release, else its completed one.').optional(),
    status: statusSchema(),
    rollout_percentage: rolloutPercentageSchema().optional(),
    release_name: releaseNameSchema().optional(),
    release_notes: releaseNotesSchema('Release notes per language for the destination. Default: copied from the source release.').optional(),
    in_app_update_priority: inAppUpdatePrioritySchema().optional(),
    country_codes: countryCodesSchema().optional(),
    include_rest_of_world: z.boolean().optional().describe('With country_codes: also release to every country not listed'),
    package_name: packageNameSchema(),
    ...editShape(),
    ...productionShape(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    if (args.from_track === args.to_track) throw new InputError('from_track and to_track are the same track.');
    const fraction = rolloutFraction(args.status, args.rollout_percentage);
    const targeting = countryTargeting(args.country_codes, args.include_rest_of_world);
    const decision = decideDryRun([args.to_track], args.confirm_production, args.validate_only);
    const client = ctx.getClient();
    const outcome = await withEdit(
      client,
      pkg,
      async base => {
        const source = await readTrack(client, base, args.from_track);
        const picked = args.version_codes
          ? pickRelease(source, ['inProgress', 'completed', 'halted', 'draft'], args.version_codes, 'promote')
          : pickRelease(source, ['inProgress', 'completed'], undefined, 'promote');
        const countries = targeting ?? picked.countryTargeting;
        const priority = args.in_app_update_priority ?? picked.inAppUpdatePriority;
        const release: Release = {
          ...((args.release_name ?? picked.name) ? { name: args.release_name ?? picked.name } : {}),
          versionCodes: (picked.versionCodes ?? []).map(String),
          status: args.status,
          ...(fraction !== undefined ? { userFraction: fraction } : {}),
          ...((args.release_notes ?? picked.releaseNotes)?.length ? { releaseNotes: args.release_notes ?? picked.releaseNotes } : {}),
          ...(priority !== undefined ? { inAppUpdatePriority: priority } : {}),
          ...(countries ? { countryTargeting: countries } : {}),
        };
        return { from_track: args.from_track, ...(await applyRelease(client, base, args.to_track, release)) };
      },
      commitOptions(args, decision),
    );
    const codes = outcome.result.after.find(r => r.status === args.status)?.versionCodes?.join(', ') ?? '';
    return trackChangeResult(`Promote ${codes} from ${args.from_track} to ${args.to_track}`, outcome, decision, pkg);
  },
});

/** Edit the single matching release on a track in place (the other releases are kept). */
async function changeRelease(
  ctx: ToolContext,
  args: {
    package_name?: string;
    track: string;
    validate_only?: boolean;
    confirm_production?: boolean;
    changes_not_sent_for_review?: boolean;
    changes_in_review_behavior?: CommitOptions['changesInReviewBehavior'];
  },
  pick: (track: Track) => Release,
  change: (release: Release) => Release,
) {
  const pkg = resolvePackage(ctx, args.package_name);
  const decision = decideDryRun([args.track], args.confirm_production, args.validate_only);
  const client = ctx.getClient();
  const outcome = await withEdit(
    client,
    pkg,
    async base => {
      const track = await readTrack(client, base, args.track);
      return applyRelease(client, base, args.track, change(pick({ ...track, track: track.track ?? args.track })));
    },
    commitOptions(args, decision),
  );
  return { pkg, outcome, decision };
}

const completeSchema = () => z.boolean().optional().describe('true: roll out to 100% (the release becomes "completed"). Give this or rollout_percentage.');

function percentageOrComplete(percentage: number | undefined, complete: boolean | undefined): void {
  if ((percentage === undefined) === (complete !== true)) {
    throw new InputError('Give exactly one of rollout_percentage (a staged percentage) or complete: true (100%).');
  }
}

function completed(release: Release): Release {
  const { userFraction: _dropped, ...rest } = release;
  return { ...rest, status: 'completed' };
}

export const updateRollout = defineTool({
  name: 'play_update_rollout',
  title: 'Change a staged rollout percentage',
  group: 'releases',
  description:
    'Change the percentage of the staged ("inProgress") rollout on a track, or complete it to 100% with complete: true. ' +
    'The completed release that serves everyone else is kept until the rollout completes. On production this is a dry run ' +
    'unless confirm_production is true. Check the current percentage with play_list_tracks first; resume a halted rollout ' +
    'with play_resume_rollout.',
  inputSchema: {
    track: trackSchema(),
    rollout_percentage: rolloutPercentageSchema('New share of users, e.g. 25 for 25% (more than 0, less than 100). Give this or complete.').optional(),
    complete: completeSchema(),
    package_name: packageNameSchema(),
    ...editShape(),
    ...productionShape(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    percentageOrComplete(args.rollout_percentage, args.complete);
    const fraction = args.complete ? undefined : rolloutFraction('inProgress', args.rollout_percentage);
    const { pkg, outcome, decision } = await changeRelease(
      ctx,
      args,
      track => pickRelease(track, ['inProgress'], undefined, 'change the rollout of'),
      release => (args.complete ? completed(release) : { ...release, status: 'inProgress', userFraction: fraction }),
    );
    return trackChangeResult(args.complete ? 'Complete the staged rollout (100%)' : `Set the staged rollout to ${args.rollout_percentage}%`, outcome, decision, pkg);
  },
});

export const haltRollout = defineTool({
  name: 'play_halt_rollout',
  title: 'Halt a rollout',
  group: 'releases',
  description:
    'Halt a rollout so no new users get the release (users who already installed it keep it). By default it halts the ' +
    'staged ("inProgress") release; to halt a fully rolled-out release, name it with version_codes (Play then serves the ' +
    'previous completed release, which must exist). Resume later with play_resume_rollout. On production this is a dry ' +
    'run unless confirm_production is true.',
  inputSchema: {
    track: trackSchema(),
    version_codes: versionCodesSchema('Release to halt, by its version codes. Default: the staged rollout.').optional(),
    package_name: packageNameSchema(),
    ...editShape(),
    ...productionShape(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const { pkg, outcome, decision } = await changeRelease(
      ctx,
      args,
      track => pickRelease(track, args.version_codes ? ['inProgress', 'completed'] : ['inProgress'], args.version_codes, 'halt'),
      release => ({ ...release, status: 'halted' }),
    );
    return trackChangeResult('Halt the rollout', outcome, decision, pkg);
  },
});

export const resumeRollout = defineTool({
  name: 'play_resume_rollout',
  title: 'Resume a halted rollout',
  group: 'releases',
  description:
    'Resume a halted release as a staged rollout at the percentage you give (required: the earlier percentage is not ' +
    'assumed), or roll it out to everyone with complete: true. On production this is a dry run unless confirm_production ' +
    'is true.',
  inputSchema: {
    track: trackSchema(),
    rollout_percentage: rolloutPercentageSchema('Share of users to resume at, e.g. 20 (more than 0, less than 100). Give this or complete.').optional(),
    complete: completeSchema(),
    version_codes: versionCodesSchema('Halted release to resume, by its version codes. Default: the halted release.').optional(),
    package_name: packageNameSchema(),
    ...editShape(),
    ...productionShape(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    percentageOrComplete(args.rollout_percentage, args.complete);
    const fraction = args.complete ? undefined : rolloutFraction('inProgress', args.rollout_percentage);
    const { pkg, outcome, decision } = await changeRelease(
      ctx,
      args,
      track => pickRelease(track, ['halted'], args.version_codes, 'resume'),
      release => (args.complete ? completed(release) : { ...release, status: 'inProgress', userFraction: fraction }),
    );
    return trackChangeResult(args.complete ? 'Resume the rollout at 100%' : `Resume the rollout at ${args.rollout_percentage}%`, outcome, decision, pkg);
  },
});

export const updateReleaseNotes = defineTool({
  name: 'play_update_release_notes',
  title: 'Replace a release\'s notes',
  group: 'releases',
  description:
    'Replace the release notes ("what\'s new") of one release, leaving its version codes, status and rollout untouched. ' +
    'This replaces the full set of notes, so include every language to keep (play_get_track shows the current ones). When ' +
    'the track has several releases, name the release with version_codes. Max 500 characters per language. On production ' +
    'this is a dry run unless confirm_production is true.',
  inputSchema: {
    track: trackSchema(),
    release_notes: releaseNotesSchema('The complete new set of release notes, e.g. [{"language":"en-US","text":"Bug fixes"}]'),
    version_codes: versionCodesSchema('Release to change, by its version codes. Needed when the track has more than one release.').optional(),
    package_name: packageNameSchema(),
    ...editShape(),
    ...productionShape(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const languages = args.release_notes.map(n => n.language.toLowerCase());
    if (new Set(languages).size !== languages.length) throw new InputError('release_notes lists the same language twice.');
    const { pkg, outcome, decision } = await changeRelease(
      ctx,
      args,
      track => {
        const releases = track.releases ?? [];
        if (!args.version_codes && releases.length > 1) {
          throw new InputError(
            `Track ${track.track} has ${releases.length} releases (${describeReleases(releases)}). Say which one with version_codes.`,
          );
        }
        return pickRelease(track, ['inProgress', 'completed', 'halted', 'draft'], args.version_codes, 'change the notes of');
      },
      release => ({ ...release, releaseNotes: args.release_notes }),
    );
    return trackChangeResult(`Replace the release notes (${args.release_notes.map(n => n.language).join(', ')})`, outcome, decision, pkg);
  },
});

export const createTrack = defineTool({
  name: 'play_create_track',
  title: 'Create a closed testing track',
  group: 'releases',
  description:
    'Create a custom closed testing track (the standard tracks production, beta, alpha and internal already exist). Then ' +
    'give testers access with play_update_testers and release to it with play_create_release.',
  inputSchema: {
    track: trackSchema('Name of the new track, e.g. "qa-team" (unique within the app)'),
    form_factor: z
      .enum(['DEFAULT', 'WEAR', 'AUTOMOTIVE'])
      .default('DEFAULT')
      .describe('Devices the track is for: "DEFAULT" (phones and tablets), "WEAR" or "AUTOMOTIVE"'),
    package_name: packageNameSchema(),
    ...editShape(),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const outcome = await withEdit(
      client,
      pkg,
      base => client.request<Track>('publisher', 'POST', `${base}/tracks`, { body: { track: args.track, type: 'CLOSED_TESTING', formFactor: args.form_factor } }),
      { dryRun: args.validate_only, changesNotSentForReview: args.changes_not_sent_for_review, changesInReviewBehavior: args.changes_in_review_behavior },
    );
    return textResult(
      [...outcomeLines(outcome), '', `Closed testing track **${outcome.result?.track ?? args.track}** (${args.form_factor}) for \`${pkg}\`.`].join('\n'),
    );
  },
});

/** Which groups were added, removed or kept (case-insensitive). */
export function diffGroups(before: string[], after: string[]) {
  const b = new Set(before.map(g => g.toLowerCase()));
  const a = new Set(after.map(g => g.toLowerCase()));
  return {
    added: after.filter(g => !b.has(g.toLowerCase())),
    removed: before.filter(g => !a.has(g.toLowerCase())),
    unchanged: after.filter(g => b.has(g.toLowerCase())),
  };
}

const groupList = (description: string) =>
  z.array(z.string().trim().email('A Google Group email address, e.g. "beta-testers@googlegroups.com"')).max(200).describe(description);

export const updateTesters = defineTool({
  name: 'play_update_testers',
  title: 'Add or remove tester groups',
  group: 'releases',
  description:
    'Add and/or remove Google Groups on a closed testing track, keeping the other groups, and show what changed. ' +
    'replace sets the complete list instead (it removes every group not listed). Read the current groups with ' +
    'play_get_testers.',
  inputSchema: {
    track: trackSchema('Closed testing track, e.g. "alpha" or a custom track'),
    add: groupList('Google Groups to add').optional(),
    remove: groupList('Google Groups to remove').optional(),
    replace: groupList('The complete new list of Google Groups (removes every group not listed). Not with add or remove.').optional(),
    package_name: packageNameSchema(),
    ...editShape(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const delta = (args.add?.length ?? 0) + (args.remove?.length ?? 0) > 0;
    if (args.replace && delta) throw new InputError('Use either replace, or add/remove, not both.');
    if (!args.replace && !delta) throw new InputError('Nothing to change: pass add, remove or replace.');
    const client = ctx.getClient();
    const outcome = await withEdit(
      client,
      pkg,
      async base => {
        const path = `${base}/testers/${seg(args.track)}`;
        const before = (await client.get<Testers>('publisher', path))?.googleGroups ?? [];
        let next: string[];
        if (args.replace) {
          next = [...args.replace];
        } else {
          const removing = new Set((args.remove ?? []).map(g => g.toLowerCase()));
          next = before.filter(g => !removing.has(g.toLowerCase()));
          for (const group of args.add ?? []) if (!next.some(g => g.toLowerCase() === group.toLowerCase())) next.push(group);
        }
        // PATCH sends only googleGroups, so other tester settings Google may add are left alone.
        const saved = await client.request<Testers>('publisher', 'PATCH', path, { body: { googleGroups: next } });
        const after = saved?.googleGroups ?? next;
        return { before, after, diff: diffGroups(before, after) };
      },
      { dryRun: args.validate_only, changesNotSentForReview: args.changes_not_sent_for_review, changesInReviewBehavior: args.changes_in_review_behavior },
    );
    const { diff, after } = outcome.result;
    return textResult(
      [
        ...outcomeLines(outcome),
        '',
        `**Tester groups of \`${args.track}\`** (\`${pkg}\`)`,
        '',
        bullets([
          ['Added', diff.added.length ? diff.added : 'none'],
          ['Removed', diff.removed.length ? diff.removed : 'none'],
          [outcome.committed ? 'Groups now' : 'Groups would be', after.length ? after : 'none'],
        ]),
      ].join('\n'),
    );
  },
});

export const releaseTools = [
  listTracks,
  getTrack,
  listReleases,
  getCountryAvailability,
  getTesters,
  createRelease,
  promoteRelease,
  updateRollout,
  haltRollout,
  resumeRollout,
  updateReleaseNotes,
  createTrack,
  updateTesters,
];
