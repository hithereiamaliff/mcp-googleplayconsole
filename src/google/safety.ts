/**
 * Release safety rules (adapted from ilativity/play-console-mcp, MIT; see NOTICE):
 *
 *   - Production guard: a change that touches a production track runs as a dry
 *     run (validated by Google, then discarded) unless the call says
 *     confirm_production: true. A careless call produces a preview, never a release.
 *   - No default rollout: a staged ("inProgress") release must state its
 *     percentage. Google's userFraction must be strictly between 0 and 1.
 *   - Keep what must stay: writing a release to a track keeps the track's other
 *     releases that are still needed (the completed release that serves everyone
 *     outside a staged rollout, and drafts), instead of replacing the whole list.
 */

import { InputError } from './errors.js';
import type { Release, ReleaseStatus } from './types.js';

/** `production`, plus form-factor production tracks such as `wear:production`. */
export function isProductionTrack(track: string): boolean {
  const t = track.trim().toLowerCase();
  return t === 'production' || t.endsWith(':production');
}

export interface DryRunDecision {
  dryRun: boolean;
  /** Set when the production guard, not the caller, turned this into a dry run. */
  forcedReason?: string;
}

/**
 * A write that touches a production track without `confirm_production: true`
 * is downgraded to a dry run.
 */
export function decideDryRun(tracks: string[], confirmProduction: boolean | undefined, validateOnly: boolean | undefined): DryRunDecision {
  const production = tracks.filter(isProductionTrack);
  if (production.length > 0 && confirmProduction !== true && validateOnly !== true) {
    return {
      dryRun: true,
      forcedReason:
        `This changes the production track (${production.join(', ')}) and confirm_production was not true, so it ran as a ` +
        'dry run: Google validated the edit and it was discarded. Nothing was released. Show the person this preview and, ' +
        'once they confirm, call again with confirm_production: true.',
    };
  }
  return { dryRun: validateOnly === true };
}

/**
 * A rollout percentage (0 < p < 100) as Google's userFraction, which must be
 * strictly between 0 and 1. Rounded to five decimal places (0.001%).
 */
export function toUserFraction(percentage: number): number {
  if (!Number.isFinite(percentage) || percentage <= 0 || percentage >= 100) {
    throw new InputError(
      `rollout_percentage must be greater than 0 and less than 100 (got ${percentage}). Use status "completed" (or complete: true) for 100%.`,
    );
  }
  const fraction = Math.round(percentage * 1000) / 100_000;
  if (fraction <= 0 || fraction >= 1) {
    throw new InputError(`rollout_percentage ${percentage} rounds to ${fraction * 100}%, which Google can't use. Pick a value between 0.001 and 99.999.`);
  }
  return fraction;
}

/** Google's userFraction as a percentage (0.1 → 10). */
export function fractionToPercent(fraction: number | undefined): number | undefined {
  return fraction === undefined ? undefined : Math.round(fraction * 100_000) / 1000;
}

/**
 * The userFraction for a release with this status. There is no default
 * rollout: an inProgress release must name its percentage; a missing value is
 * an error, never a silent 100%.
 */
export function rolloutFraction(status: ReleaseStatus, rolloutPercentage: number | undefined): number | undefined {
  if (status === 'inProgress') {
    if (rolloutPercentage === undefined) {
      throw new InputError(
        'rollout_percentage is required for a staged rollout (status "inProgress"); there is no default. ' +
          'Use status "completed" to release to everyone on the track.',
      );
    }
    return toUserFraction(rolloutPercentage);
  }
  if (rolloutPercentage === undefined) return undefined;
  if (status === 'halted') return toUserFraction(rolloutPercentage);
  throw new InputError(`rollout_percentage only applies to staged ("inProgress") releases, not to "${status}" ones.`);
}

/** Two releases contain the same version codes (in any order). */
export function sameCodes(a: Pick<Release, 'versionCodes'>, b: Pick<Release, 'versionCodes'>): boolean {
  const key = (r: Pick<Release, 'versionCodes'>) => [...(r.versionCodes ?? [])].map(String).sort().join(',');
  return key(a) === key(b);
}

/**
 * When `next` replaces a release with the same version codes (usually a draft
 * prepared in Play Console), keep what the call didn't set: the release name,
 * its release notes and the in-app update priority. Without this, turning a
 * draft into a rollout would publish it without its "What's new" text (found in
 * the first live dry run). Returns the release to write and what was kept.
 */
export function keepPreparedDetails(existing: Release[], next: Release): { release: Release; kept: string[] } {
  const prepared = existing.find(r => sameCodes(r, next));
  if (!prepared) return { release: next, kept: [] };
  const release: Release = { ...next };
  const kept: string[] = [];
  if (release.name === undefined && prepared.name) {
    release.name = prepared.name;
    kept.push('name');
  }
  if (release.releaseNotes === undefined && prepared.releaseNotes?.length) {
    release.releaseNotes = prepared.releaseNotes;
    kept.push(`release notes (${prepared.releaseNotes.map(n => n.language).join(', ')})`);
  }
  if (release.inAppUpdatePriority === undefined && prepared.inAppUpdatePriority !== undefined) {
    release.inAppUpdatePriority = prepared.inAppUpdatePriority;
    kept.push('in-app update priority');
  }
  return { release, kept };
}

/**
 * Add `next` to a track's releases without throwing away the ones that must stay:
 *   - completed  supersedes the live releases; drafts stay;
 *   - inProgress / halted  keeps the completed release (it still serves everyone
 *     outside the rollout) and drafts;
 *   - draft  replaces an earlier draft; live releases stay.
 * A release with the same version codes as `next` is always replaced by it.
 */
export function mergeRelease(existing: Release[], next: Release): Release[] {
  const others = existing.filter(r => !sameCodes(r, next));
  let kept: Release[];
  switch (next.status) {
    case 'completed':
      kept = others.filter(r => r.status === 'draft');
      break;
    case 'inProgress':
    case 'halted':
      kept = others.filter(r => r.status === 'completed' || r.status === 'draft');
      break;
    default:
      kept = others.filter(r => r.status !== 'draft');
  }
  return [...kept, next];
}
