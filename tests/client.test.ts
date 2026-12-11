/**
 * Play client tests: sign-in, the host allowlist, path checks, retries (only
 * for requests that are safe to repeat), limits and error mapping, against a
 * fake Google.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ANDROID_PUBLISHER_SCOPE,
  parseCredentialsJson,
  PLAY_SCOPES,
  REPORTING_SCOPE,
  STORAGE_READ_SCOPE,
  TokenProvider,
  TOKEN_URL,
  type GoogleCredentials,
} from '../src/google/auth.js';
import { assertAllowedUrl, PlayClient, seg } from '../src/google/client.js';
import { PlayError } from '../src/google/errors.js';
import { fakeGoogle, googleError, json, P, R, SERVICE_ACCOUNT_JSON, TEST_ACCESS_TOKEN, TEST_SA_EMAIL, verifyAssertion } from './helpers.js';

const SA = parseCredentialsJson(SERVICE_ACCOUNT_JSON);
const OAUTH: GoogleCredentials = { kind: 'oauth', clientId: 'cid.apps.googleusercontent.com', clientSecret: 'secret', refreshToken: 'refresh' };

function client(fetchImpl: typeof fetch, credentials: GoogleCredentials = SA, extra: Partial<ConstructorParameters<typeof PlayClient>[0]> = {}) {
  return new PlayClient({
    tokens: new TokenProvider(credentials, { scope: PLAY_SCOPES, credentialHint: 'Fix the connection.', fetchImpl }),
    account: 'test account',
    credentialHint: 'Fix the connection.',
    fetchImpl,
    retryDelayMs: 0,
    ...extra,
  });
}

const RELEASES = '/applications/com.example.app/tracks/production/releases';

test('service account sign-in: one verified token request for both Play scopes and Cloud Storage (read-only), reused for every call', async () => {
  const google = fakeGoogle({ [`GET ${P}/tracks/production/releases`]: () => json({ releases: [] }) });
  const c = client(google.fetch);
  await c.get('publisher', RELEASES);
  await c.get('reporting', '/apps:search');
  assert.equal(google.tokenCalls().length, 1, 'the token is reused within one client');
  const form = new URLSearchParams(google.tokenCalls()[0].body);
  const { valid, claims } = verifyAssertion(form.get('assertion')!);
  assert.equal(valid, true);
  assert.equal(claims.iss, TEST_SA_EMAIL);
  assert.equal(claims.scope, `${ANDROID_PUBLISHER_SCOPE} ${REPORTING_SCOPE} ${STORAGE_READ_SCOPE}`);
  assert.equal(STORAGE_READ_SCOPE, 'https://www.googleapis.com/auth/devstorage.read_only');
  assert.equal(google.tokenCalls()[0].url, TOKEN_URL, "the key file's token_uri is never used");
  assert.equal(google.apiCalls()[0].headers.authorization, `Bearer ${TEST_ACCESS_TOKEN}`);
  assert.deepEqual(google.apiCalls().map(r => r.host), ['androidpublisher.googleapis.com', 'playdeveloperreporting.googleapis.com']);
});

test('OAuth sign-in sends the refresh grant; expired tokens and missing scopes are explained', async () => {
  const google = fakeGoogle({ [`GET ${P}/tracks/production/releases`]: () => json({}) });
  const c = client(google.fetch, OAUTH);
  await c.get('publisher', RELEASES);
  const form = new URLSearchParams(google.tokenCalls()[0].body);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(form.get('refresh_token'), 'refresh');
  assert.ok(c.grantedScopes?.includes(REPORTING_SCOPE));

  const expired = fakeGoogle({}, { token: () => json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400) });
  await assert.rejects(client(expired.fetch, OAUTH).get('publisher', RELEASES), (e: Error) => e instanceof PlayError && e.kind === 'auth' && /7 days/.test(e.message));
  assert.equal(expired.apiCalls().length, 0);

  const wrongScope = fakeGoogle({}, { token: () => json({ access_token: 'x', expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive' }) });
  await assert.rejects(client(wrongScope.fetch, OAUTH).get('publisher', RELEASES), /without Google Play access/);

  const badKey = fakeGoogle({}, { token: () => json({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, 400) });
  await assert.rejects(client(badKey.fetch).get('publisher', RELEASES), /deleted or disabled/);
});

test('the token only goes to allowlisted Google hosts, and paths can\'t be bent', async () => {
  assert.throws(() => assertAllowedUrl(new URL('https://evil.example.com/x')), /not on the allowlist/);
  assert.throws(() => assertAllowedUrl(new URL('http://androidpublisher.googleapis.com/x')), /not on the allowlist/);
  assert.throws(() => assertAllowedUrl(new URL('https://androidpublisher.googleapis.com:8443/x')), /not on the allowlist/);
  assert.throws(() => seg('..'), /Invalid value/);
  assert.equal(seg('a/b?c'), 'a%2Fb%3Fc');
  const c = client(fakeGoogle().fetch);
  for (const bad of ['https://evil.example.com/x', '//evil.example.com/x', '/apps/../../x', '/x?y=1', 'relative']) {
    assert.throws(() => c.buildUrl('publisher', bad), /Refusing request path/, bad);
  }
  assert.equal(c.buildUrl('publisher', `/applications/${seg('com.x.y')}/orders:batchGet`, { orderIds: ['A', 'B'] }).search, '?orderIds=A&orderIds=B');
});

test('GET, PUT and DELETE are retried on 5xx; POST and PATCH writes never are; 429 is retried for any method', async () => {
  let reads = 0;
  const flaky = fakeGoogle({ [`GET ${P}/tracks/production/releases`]: () => (++reads < 3 ? googleError(503, 'Backend Error') : json({ releases: [] })) });
  assert.deepEqual(await client(flaky.fetch).get('publisher', RELEASES), { releases: [] });
  assert.equal(reads, 3);

  let posts = 0;
  const failingPost = fakeGoogle({ [`POST ${P}/reviews/r1:reply`]: () => (posts++, googleError(503, 'Backend Error')) });
  await assert.rejects(client(failingPost.fetch).request('publisher', 'POST', '/applications/com.example.app/reviews/r1:reply', { body: { replyText: 'hi' } }), (e: Error) => e instanceof PlayError && e.kind === 'upstream');
  assert.equal(posts, 1, 'a POST write is not retried');

  let patches = 0;
  const hanging = fakeGoogle({
    [`PATCH ${P}/subscriptions/premium`]: () => {
      patches++;
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    },
  });
  await assert.rejects(client(hanging.fetch).request('publisher', 'PATCH', '/applications/com.example.app/subscriptions/premium', { body: {} }), /may or may not have been made/);
  assert.equal(patches, 1);

  let limited = 0;
  const rateLimited = fakeGoogle({ [`POST ${P}/reviews/r1:reply`]: () => (++limited < 2 ? googleError(429, 'Quota exceeded') : json({ result: {} })) });
  await client(rateLimited.fetch).request('publisher', 'POST', '/applications/com.example.app/reviews/r1:reply', { body: {} });
  assert.equal(limited, 2, 'Google refused the first try before doing anything');

  let queries = 0;
  const readPost = fakeGoogle({ [`POST ${R}/crashRateMetricSet:query`]: () => (++queries < 2 ? googleError(500, 'oops') : json({ rows: [] })) });
  await client(readPost.fetch).request('reporting', 'POST', '/apps/com.example.app/crashRateMetricSet:query', { body: {}, readOnly: true });
  assert.equal(queries, 2, 'a POST that only reads is retried');
});

test('a DELETE retried after an unclear failure treats "not found" as already deleted', async () => {
  let attempts = 0;
  const google = fakeGoogle({
    [`DELETE ${P}/subscriptions/premium`]: () => {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error('socket hang up'), { name: 'TypeError' });
      return googleError(404, 'Not found');
    },
  });
  assert.equal(await client(google.fetch).request('publisher', 'DELETE', '/applications/com.example.app/subscriptions/premium'), undefined);
  assert.equal(attempts, 2);
  // Without an unclear first attempt, a 404 is still an error.
  const plain = fakeGoogle({ [`DELETE ${P}/subscriptions/premium`]: () => googleError(404, 'Not found') });
  await assert.rejects(client(plain.fetch).request('publisher', 'DELETE', '/applications/com.example.app/subscriptions/premium'), (e: Error) => e instanceof PlayError && e.kind === 'not_found');
});

test('responses over the size limit are refused', async () => {
  const google = fakeGoogle({ 'GET /v1beta1/apps:search': () => json({ apps: Array.from({ length: 200 }, (_, i) => ({ packageName: `com.example.app${i}` })) }) });
  await assert.rejects(client(google.fetch, SA, { maxResponseBytes: 1000 }).get('reporting', '/apps:search'), /larger than/);
});

test('errors name the API to enable and the Play Console permission to grant', async () => {
  const disabled = fakeGoogle({
    'GET /v1beta1/apps:search': () =>
      googleError(403, 'Google Play Developer Reporting API has not been used in project 123 before or it is disabled.', { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] }),
  });
  await assert.rejects(client(disabled.fetch).get('reporting', '/apps:search'), /Reporting API is not enabled.*playdeveloperreporting\.googleapis\.com/);

  const denied = fakeGoogle({ [`GET ${P}/tracks/production/releases`]: () => googleError(403, 'The caller does not have permission', { status: 'PERMISSION_DENIED' }) });
  await assert.rejects(client(denied.fetch).get('publisher', RELEASES), (e: Error) => e instanceof PlayError && e.kind === 'permission' && /Users and permissions/.test(e.message) && /test account/.test(e.message));

  const games = fakeGoogle({ [`POST ${R}/slowRenderingRateMetricSet:query`]: () => googleError(403, 'This metric set is only accessible to games.') });
  await assert.rejects(client(games.fetch).request('reporting', 'POST', '/apps/com.example.app/slowRenderingRateMetricSet:query', { body: {}, readOnly: true }), /games only/);
});
