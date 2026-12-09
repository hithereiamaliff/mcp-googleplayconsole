/**
 * The Play "edits" workflow: release, track, tester and store-listing changes
 * happen inside an edit (a draft copy of the app's setup) that is then
 * committed, or validated and thrown away.
 *
 * Adapted from ilativity/play-console-mcp (MIT; see NOTICE), with the
 * changesInReviewBehavior option from OrellBuehler/play-console-mcp v0.6.1:
 *   - one edit per tool call: every tool opens its own edit and never reuses one;
 *   - an edit that is not committed is deleted in `finally`, so a failure never
 *     leaves an open edit behind to block the next change;
 *   - a commit is never retried. If the connection drops or Google answers with
 *     a server error, the outcome is reported as UNKNOWN: the release may or may
 *     not have gone out, and the person must check before trying again;
 *   - by default a commit fails instead of cancelling changes that are already in
 *     review (Google's own default, CANCEL_IN_REVIEW_AND_SUBMIT, silently cancels
 *     that review and resubmits everything).
 */

import { appPath, seg, type PlayClient } from './client.js';
import { PlayError } from './errors.js';

export type ChangesInReviewBehavior = 'ERROR_IF_IN_REVIEW' | 'CANCEL_IN_REVIEW_AND_SUBMIT';

export interface CommitOptions {
  /** Validate the edit with Google, then discard it. Nothing changes in Play Console. */
  dryRun: boolean;
  /** Commit without sending the changes for review (they wait in Play Console's Publishing overview). */
  changesNotSentForReview?: boolean;
  /** What to do when the app already has changes in review (default ERROR_IF_IN_REVIEW). */
  changesInReviewBehavior?: ChangesInReviewBehavior;
}

export interface EditOutcome<T> {
  result: T;
  editId: string;
  dryRun: boolean;
  committed: boolean;
  /** True when the committed changes were NOT sent for review. */
  changesNotSentForReview: boolean;
  notes: string[];
}

interface AppEdit {
  id?: string;
}

async function openEdit(client: PlayClient, packageName: string): Promise<{ editId: string; base: string }> {
  const edit = await client.request<AppEdit>('publisher', 'POST', `${appPath(packageName)}/edits`, { body: {} });
  if (!edit?.id) throw new PlayError('upstream', 'Google did not return an edit ID. Try again in a moment.');
  return { editId: edit.id, base: `${appPath(packageName)}/edits/${seg(edit.id)}` };
}

async function deleteEdit(client: PlayClient, base: string): Promise<void> {
  await client.request('publisher', 'DELETE', base).catch(() => undefined);
}

/**
 * Open an edit only to read from it (tracks, listings, bundles... can only be
 * read through an edit). The edit is always deleted afterwards.
 */
export async function withReadEdit<T>(client: PlayClient, packageName: string, fn: (base: string) => Promise<T>): Promise<T> {
  const { base } = await openEdit(client, packageName);
  try {
    return await fn(base);
  } finally {
    await deleteEdit(client, base);
  }
}

/**
 * Open an edit, run `fn` in it (it receives the edit's path, e.g.
 * "/applications/com.example.app/edits/123"), then validate-and-discard (dry
 * run) or commit. Any edit that is not committed is deleted in `finally`.
 */
export async function withEdit<T>(
  client: PlayClient,
  packageName: string,
  fn: (base: string) => Promise<T>,
  opts: CommitOptions,
): Promise<EditOutcome<T>> {
  const { editId, base } = await openEdit(client, packageName);
  let committed = false;
  try {
    const result = await fn(base);
    if (opts.dryRun) {
      await client.request('publisher', 'POST', `${base}:validate`);
      return {
        result,
        editId,
        dryRun: true,
        committed: false,
        changesNotSentForReview: false,
        notes: ['Dry run: Google validated the change and the edit was discarded. Nothing changed in Play Console.'],
      };
    }
    const commit = await commitEdit(client, base, opts);
    committed = true;
    return { result, editId, dryRun: false, committed: true, ...commit };
  } finally {
    if (!committed) await deleteEdit(client, base);
  }
}

/** A failure after which nobody can tell whether Google applied the commit. */
function isUnclear(error: unknown): error is PlayError {
  if (!(error instanceof PlayError)) return false;
  if (error.kind === 'network' || error.kind === 'timeout') return true;
  return error.kind === 'upstream' && (error.status === undefined || error.status >= 500 || error.status < 300);
}

function outcomeUnknown(error: PlayError): PlayError {
  return new PlayError(
    'outcome_unknown',
    `The commit's outcome is UNKNOWN (${error.message.replace(/\s*Try again in a moment\.?$/, '')}). The change may or may ` +
      'not have been applied. Check the current state first (play_list_tracks, play_list_releases or Play Console) before ' +
      'trying again; this server never retries a commit on its own.',
    error.status,
  );
}

/** Google refuses to send some changes for review automatically (e.g. after a rejection). */
function needsNotSentForReview(error: unknown): boolean {
  return error instanceof PlayError && error.status === 400 && /changesNotSentForReview/i.test(error.googleMessage ?? error.message);
}

async function commitEdit(
  client: PlayClient,
  base: string,
  opts: CommitOptions,
): Promise<{ changesNotSentForReview: boolean; notes: string[] }> {
  const notSent = opts.changesNotSentForReview === true;
  const behavior = opts.changesInReviewBehavior ?? 'ERROR_IF_IN_REVIEW';
  try {
    await client.request('publisher', 'POST', `${base}:commit`, {
      // Changes that are not sent for review can't cancel a running review, so the behaviour only matters otherwise.
      query: notSent ? { changesNotSentForReview: true } : { changesInReviewBehavior: behavior },
    });
  } catch (error) {
    if (isUnclear(error)) throw outcomeUnknown(error);
    if (notSent || !needsNotSentForReview(error)) throw error;

    // Google answered "can't send these for review automatically": the commit did not happen. Commit again,
    // held back from review, and say so; the person still decides in Play Console when it goes to review.
    try {
      await client.request('publisher', 'POST', `${base}:commit`, { query: { changesNotSentForReview: true } });
    } catch (retryError) {
      if (isUnclear(retryError)) throw outcomeUnknown(retryError);
      throw retryError;
    }
    return {
      changesNotSentForReview: true,
      notes: [
        'Google would not send these changes for review automatically (this happens after a rejection, or with managed ' +
          'publishing), so they were committed WITHOUT being sent for review. Send them for review in Play Console → ' +
          'Publishing overview.',
      ],
    };
  }
  return {
    changesNotSentForReview: notSent,
    notes: notSent
      ? ['Committed but NOT sent for review: send the changes for review in Play Console → Publishing overview.']
      : behavior === 'CANCEL_IN_REVIEW_AND_SUBMIT'
        ? ['Committed and sent for review. Any changes that were already in review were cancelled and resubmitted together with these.']
        : ['Committed and sent for review (Google applies most changes after its review).'],
  };
}
