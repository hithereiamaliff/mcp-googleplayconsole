/**
 * Errors raised while talking to Google, with messages written for the person
 * using the AI client: what went wrong and how to fix it.
 *
 * Tokens, private keys and refresh tokens never appear in these messages.
 * Google's own error text is included (shortened): it comes from Google, not
 * from third parties, and usually names the exact problem.
 */

export type PlayErrorKind =
  | 'config' //           no usable credentials on this connection
  | 'auth' //             Google rejected the credentials (token exchange or HTTP 401)
  | 'permission' //       HTTP 403: no access to the app, API disabled, missing scope
  | 'not_found' //        HTTP 404
  | 'conflict' //         changes already in review, edit conflicts (HTTP 400 FAILED_PRECONDITION / 409)
  | 'quota' //            HTTP 429
  | 'invalid_request' //  HTTP 400
  | 'upstream' //         HTTP 5xx or a response we can't read
  | 'network' //          Google could not be reached
  | 'timeout' //          Google did not answer in time
  | 'outcome_unknown'; // a commit or other write whose result we could not see

export class PlayError extends Error {
  constructor(
    public readonly kind: PlayErrorKind,
    message: string,
    /** HTTP status from Google, when there was one. */
    public readonly status?: number,
    /** Google's own message (unprefixed), for code that needs to look at it. */
    public readonly googleMessage?: string,
    /** Google's machine-readable reason (e.g. CHANGES_ALREADY_IN_REVIEW), when it sent one. */
    public readonly reason?: string,
  ) {
    super(message);
    this.name = 'PlayError';
  }
}

/**
 * Raised for tool input that can't be used (e.g. a staged rollout without a
 * percentage, an update_mask naming a field that isn't in the body). Shown to
 * the model as-is so it can correct the call. Nothing was sent to Google.
 */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

/** Shape of Google's JSON error bodies (both Play APIs use the same format). */
export interface GoogleErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    errors?: Array<{ message?: string; reason?: string; domain?: string }>;
    details?: Array<{ reason?: string; '@type'?: string; metadata?: Record<string, string> }>;
  };
}

/** Google's message, shortened and on one line. */
export function googleMessage(body: GoogleErrorBody | undefined, fallback: string): string {
  const raw = body?.error?.message || body?.error?.errors?.[0]?.message || fallback;
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  return oneLine.length > 500 ? `${oneLine.slice(0, 500)}…` : oneLine;
}

export type ApiName = 'publisher' | 'reporting' | 'storage';

export const API_LABELS: Record<ApiName, { name: string; library: string }> = {
  publisher: {
    name: 'Google Play Android Developer API',
    library: 'https://console.cloud.google.com/apis/library/androidpublisher.googleapis.com',
  },
  reporting: {
    name: 'Google Play Developer Reporting API',
    library: 'https://console.cloud.google.com/apis/library/playdeveloperreporting.googleapis.com',
  },
  storage: {
    name: 'Cloud Storage API',
    library: 'https://console.cloud.google.com/apis/library/storage.googleapis.com',
  },
};

export interface ApiErrorContext {
  /** Which Google API answered. */
  api: ApiName;
  /** Who the server signs in as, e.g. "service account bot@proj.iam.gserviceaccount.com". */
  account: string;
  /** Where to fix the credentials (portal, headers or env vars). */
  credentialHint: string;
}

/** The Play Console permissions each kind of call needs, for permission errors. */
const PERMISSION_HINT =
  'In Play Console → Users and permissions, give it the permission this action needs for this app: "View app information" ' +
  '(every read), "View app quality information" (vitals and crash reports), "Reply to reviews", "Release to testing tracks" ' +
  'or "Release apps to production", "Manage store presence" (listings, subscriptions, products), "View financial data" and ' +
  '"Manage orders and subscriptions" (orders and purchases), or "Admin" (users and permissions). New permissions can take a ' +
  'few minutes to apply (occasionally up to a day for a new service account).';

/** Where Play Console shows the bulk-reports bucket. */
export const FIND_REPORTS_BUCKET =
  'Copy the bucket from Play Console → Manage account → Play apps reports → Statistics → "Copy Cloud Storage URI" ' +
  '(gs://pubsite_prod_...; older menus call the page Download reports).';

/** What Cloud Storage access to Play's bulk reports needs, for permission errors. */
const BULK_REPORTS_HINT =
  'Play only opens the bulk-reports bucket to accounts with the account-level permission "View app information and ' +
  'download bulk reports (read-only)": Play Console → Users and permissions → (the account) → Account permissions. ' +
  'Giving it on single apps is not enough, and a new permission can take a while (occasionally up to a day) to reach ' +
  `Cloud Storage. Also check the bucket name. ${FIND_REPORTS_BUCKET}`;

/**
 * Google's answer when an edit no longer exists, e.g. "This Edit has been deleted." (HTTP 400). Google keeps ONE open
 * edit per account and app: opening another edit deletes the account's older one, and a commit or a Play Console
 * change discards every other open edit of the app. Only lifecycle words count, so a validation error that merely
 * mentions "this edit" is not mistaken for one.
 */
const EDIT_GONE = /\bedit\b[^.]*\b(?:deleted|expired|no longer (?:valid|active|exists)|superseded|not found)\b/i;

/** True for a PlayError saying the edit a call was working in was discarded (nothing in it was saved). */
export function isEditGone(error: unknown): boolean {
  return (
    error instanceof PlayError &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    EDIT_GONE.test(error.googleMessage ?? error.message)
  );
}

/** Turn an HTTP error from a Play API into a PlayError with a fix-it message. */
export function apiError(status: number, body: GoogleErrorBody | undefined, ctx: ApiErrorContext): PlayError {
  const message = googleMessage(body, `HTTP ${status}`);
  const lower = message.toLowerCase();
  const reasons = [
    ...(body?.error?.errors ?? []).map(e => e.reason ?? ''),
    ...(body?.error?.details ?? []).map(d => d.reason ?? ''),
    body?.error?.status ?? '',
  ].filter(Boolean);
  const lowerReasons = reasons.map(r => r.toLowerCase());
  const reason = (body?.error?.details ?? []).find(d => d.reason)?.reason ?? body?.error?.errors?.find(e => e.reason)?.reason;
  const make = (kind: PlayErrorKind, text: string) => new PlayError(kind, text, status, message, reason);

  // Committing with changesInReviewBehavior=ERROR_IF_IN_REVIEW while a submission is being reviewed.
  if (lowerReasons.includes('changes_already_in_review') || lower.includes('already have changes in review')) {
    return make(
      'conflict',
      'Nothing was changed: this app already has changes in review, and this server does not cancel a running review ' +
        'unless asked. Either wait for the review to finish (play_list_releases shows the review state), commit with ' +
        'changes_not_sent_for_review: true to save the change without submitting it, or pass changes_in_review_behavior: ' +
        '"CANCEL_IN_REVIEW_AND_SUBMIT" to cancel that review and submit everything together (the review starts over).',
    );
  }

  // The edit was discarded before it was committed. A discarded edit can't be committed, so nothing in it was saved.
  if (status >= 400 && status < 500 && EDIT_GONE.test(message)) {
    return make(
      'conflict',
      `Google discarded the edit this call was working in (${message}). Google keeps only one open edit per account and ` +
        'app, so another program using the same account (CI, another tool) opened its own edit for this app, or someone ' +
        'changed the app in Play Console. Nothing was changed: run the tool again. If this keeps happening, give CI its ' +
        'own service account.',
    );
  }

  if (status === 400) {
    return make('invalid_request', `Google rejected the request: ${message}`);
  }

  // Cloud Storage (Play's bulk reports) has its own causes and fixes.
  if (ctx.api === 'storage' && (status === 403 || status === 404)) {
    if (status === 404) {
      if (/bucket does not exist/i.test(message)) {
        return make('not_found', `There is no Cloud Storage bucket with this name (${message}). ${FIND_REPORTS_BUCKET}`);
      }
      return make('not_found', `Not found in the reports bucket: ${message}`);
    }
    if (lowerReasons.some(r => r.includes('service_disabled') || r.includes('accessnotconfigured')) || lower.includes('has not been used in project')) {
      return make(
        'permission',
        `Cloud Storage is not enabled in the Google Cloud project these credentials belong to (${message}). Enable the API ` +
          'that message names, wait a few minutes, then try again.',
      );
    }
    // A token without a Cloud Storage scope. Cloud Storage answers a plain "Insufficient Permission" (reason
    // insufficientPermissions; seen with an OAuth refresh token made before the statistics tools) or "Provided
    // scope(s) are not authorized"; Google's newer front end says "insufficient authentication scopes". Missing
    // bucket access reads differently ("... does not have storage.objects.list access ..."). It is a sign-in
    // problem, not one of the bucket, so it is reported as 'auth'.
    if (
      lower.trim() === 'insufficient permission' ||
      /scope\(s\) are not authorized|insufficient authentication scopes/.test(lower) ||
      lowerReasons.some(r => r.includes('access_token_scope_insufficient') || r === 'insufficientpermissions')
    ) {
      return make(
        'auth',
        'This connection\'s Google token has no Cloud Storage access, which Play\'s bulk reports need. For an OAuth refresh ' +
          'token, create a new one that also has https://www.googleapis.com/auth/devstorage.read_only. ' +
          ctx.credentialHint,
      );
    }
    return make('permission', `Google Cloud Storage refused ${ctx.account} (${message}). ${BULK_REPORTS_HINT}`);
  }

  if (status === 401) {
    // The orders and purchases APIs answer 401 (not 403) when the account lacks a Play Console permission
    // ("The current user has insufficient permissions..."): the sign-in itself worked.
    if (lower.includes('insufficient permission')) {
      return make('permission', `Google refused the request for ${ctx.account} (${message}). ${PERMISSION_HINT}`);
    }
    return make('auth', `Google did not accept the sign-in for ${ctx.account} (${message}). ${ctx.credentialHint}`);
  }

  if (status === 403) {
    const label = API_LABELS[ctx.api];
    // The API is switched off in the credentials' Google Cloud project.
    if (
      lowerReasons.some(r => r.includes('service_disabled') || r.includes('accessnotconfigured')) ||
      lower.includes('has not been used in project') ||
      lower.includes('it is disabled')
    ) {
      return make(
        'permission',
        `The ${label.name} is not enabled in the Google Cloud project these credentials belong to. Enable it at ` +
          `${label.library}, wait a few minutes, then try again.`,
      );
    }
    // An OAuth token without the right scope.
    if (lower.includes('insufficient authentication scopes') || lowerReasons.some(r => r.includes('access_token_scope_insufficient'))) {
      return make(
        'permission',
        `This connection's Google token has no access to the ${label.name}. For an OAuth refresh token, create a new one with ` +
          'both https://www.googleapis.com/auth/androidpublisher and https://www.googleapis.com/auth/playdeveloperreporting. ' +
          ctx.credentialHint,
      );
    }
    // Slow rendering (and some other metric sets) exist for games only.
    if (lower.includes('only accessible to games')) {
      return make('permission', `Google offers this metric for games only (${message}).`);
    }
    return make(
      'permission',
      `Google refused the request for ${ctx.account} (${message}). ${PERMISSION_HINT}` +
        (ctx.api === 'reporting' ? ' The Reporting API (vitals, crash reports, list of apps) needs "View app quality information".' : ''),
    );
  }

  if (status === 404) {
    if (lower.includes('package not found')) {
      return make(
        'not_found',
        `Google Play has no app with this package name that ${ctx.account} can open (${message}). Check the spelling ` +
          '(play_list_apps lists the apps this account can see). A brand-new app can only be managed through the API after ' +
          'its first release was created in Play Console.',
      );
    }
    return make('not_found', `Not found: ${message}`);
  }

  if (status === 409) {
    return make('conflict', `Google reported a conflict (${message}). Another change to this app may be in progress; check, then try again.`);
  }

  if (status === 429) {
    return make(
      'quota',
      `Google's quota for this request is used up (${message}). Wait a little and try again. Review reads are limited to ` +
        'about 200 requests an hour and review replies to about 2,000 a day per developer account.',
    );
  }

  if (status >= 500) {
    return make('upstream', `Google returned a server error (HTTP ${status}). Try again in a moment.`);
  }

  return make('upstream', `Unexpected response from Google (HTTP ${status}): ${message}`);
}
