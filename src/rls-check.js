/**
 * Active test of the read-only guarantee, shared by `doctor` and `verify`.
 *
 * The subtle failure this exists to avoid: an earlier version treated ANY error
 * on the canary insert as "RLS refused the write". A misconfigured URL returned
 * PGRST125 (a routing error), the check went green, and it had proved nothing.
 *
 * So the write must fail *for the right reason*. Anything else is INCONCLUSIVE,
 * which is reported as a failure rather than a pass -- an unproven security
 * guarantee is not a guarantee.
 */

import { readClient, writeClient } from './supabase.js';

/**
 * Codes that mean "you are not allowed to do that".
 *
 * Sources, rather than recollection:
 *   42501    insufficient_privilege — PostgreSQL error-codes appendix. This is
 *            the one an RLS policy refusal actually produces, and the one this
 *            project is observed to return. PostgREST forwards it unchanged.
 *   PGRST301 JWT verification failed (HTTP 401) — PostgREST error reference.
 *   PGRST302 no authentication when the anonymous role is disabled (HTTP 401).
 *
 * Deliberately NOT listed: bare '401'/'403'. Those are HTTP statuses; PostgREST
 * reports the Postgres code in `error.code`, so they would never match and only
 * create the illusion of broader coverage.
 *
 * The list does not need to be exhaustive. See checkReadOnly(): anything
 * unrecognised is INCONCLUSIVE, which is treated as a failure. An incomplete
 * list can therefore only ever raise a false alarm, never grant a false pass.
 */
const AUTHORIZATION_CODES = new Set(['42501', 'PGRST301', 'PGRST302']);

const AUTHORIZATION_PATTERN = /row-level security|violates row-level|permission denied|not authorized|insufficient/i;

export const RLS_PASS = 'pass';
export const RLS_INCONCLUSIVE = 'inconclusive';
export const RLS_BREACH = 'breach';

/**
 * Attempt a write with the publishable key and classify the outcome.
 * Cleans up after itself if the write unexpectedly succeeds.
 */
export async function checkReadOnly() {
  const shopifyId = `rls-canary-${Date.now()}`;
  const canary = {
    shopify_id: shopifyId,
    title: 'RLS canary — must never persist',
    created_at: new Date().toISOString(),
  };

  const { error } = await readClient().from('products').insert(canary);

  if (!error) {
    // The write went through. Remove it immediately, then report a breach.
    const { error: cleanupError } = await writeClient()
      .from('products')
      .delete()
      .eq('shopify_id', shopifyId);

    return {
      status: RLS_BREACH,
      detail:
        'A write with the publishable key SUCCEEDED. The analyst agent is not read-only. ' +
        `Re-run supabase/schema.sql and confirm RLS is enabled on every table.` +
        (cleanupError ? ` (Canary row ${shopifyId} could not be removed: ${cleanupError.message})` : ' Canary row removed.'),
    };
  }

  return classifyWriteFailure(error);
}

/**
 * Classify a failed write. Pure, so the fail-closed behaviour is unit-tested
 * rather than taken on trust.
 */
export function classifyWriteFailure(error) {
  const isAuthorization =
    AUTHORIZATION_CODES.has(String(error.code)) || AUTHORIZATION_PATTERN.test(error.message ?? '');

  if (isAuthorization) {
    return { status: RLS_PASS, detail: `refused by the database (${error.code})` };
  }

  return {
    status: RLS_INCONCLUSIVE,
    detail:
      `the write failed with ${error.code} "${error.message}", which is not an authorization error. ` +
      `The read-only guarantee is UNPROVEN — fix this error and re-run.`,
  };
}
