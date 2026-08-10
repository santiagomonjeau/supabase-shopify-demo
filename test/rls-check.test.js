import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyWriteFailure, RLS_PASS, RLS_INCONCLUSIVE } from '../src/rls-check.js';

test('an RLS refusal counts as proof', () => {
  // 42501 = insufficient_privilege (PostgreSQL error-codes appendix).
  // This is the code this project is observed to return.
  const result = classifyWriteFailure({ code: '42501', message: 'new row violates row-level security policy' });
  assert.equal(result.status, RLS_PASS);
});

test('PostgREST auth failures count as proof', () => {
  assert.equal(classifyWriteFailure({ code: 'PGRST301', message: 'JWT expired' }).status, RLS_PASS);
  assert.equal(classifyWriteFailure({ code: 'PGRST302', message: 'anonymous access disabled' }).status, RLS_PASS);
});

test('the routing error that once produced a false pass is INCONCLUSIVE', () => {
  // The original bug: a misconfigured SUPABASE_URL returned PGRST125, an early
  // version treated any error as "refused", and the check went green having
  // proved nothing at all.
  const result = classifyWriteFailure({ code: 'PGRST125', message: 'Invalid path specified in request URL' });
  assert.equal(result.status, RLS_INCONCLUSIVE);
  assert.match(result.detail, /UNPROVEN/);
});

test('the check is fail-closed for unknown errors', () => {
  // The authorization code list is not exhaustive and does not need to be:
  // anything unrecognised must land on INCONCLUSIVE, never on PASS. This is
  // what makes an incomplete list safe -- it can raise a false alarm, but it
  // can never grant a false pass.
  for (const error of [
    { code: '08006', message: 'connection failure' },
    { code: '23505', message: 'duplicate key value violates unique constraint' },
    { code: undefined, message: undefined },
    { code: 'SOMETHING_NEW', message: 'a code that did not exist when this was written' },
  ]) {
    assert.equal(
      classifyWriteFailure(error).status,
      RLS_INCONCLUSIVE,
      `unrecognised error ${error.code} must not be treated as proof`
    );
  }
});

test('HTTP statuses are not accepted as authorization codes', () => {
  // PostgREST reports the Postgres code in error.code, never the HTTP status,
  // so matching on '403' would be coverage that looks real but never fires.
  assert.equal(classifyWriteFailure({ code: '403', message: 'Forbidden' }).status, RLS_INCONCLUSIVE);
});

test('an authorization message is honoured even with an unfamiliar code', () => {
  const result = classifyWriteFailure({ code: 'XX999', message: 'permission denied for table products' });
  assert.equal(result.status, RLS_PASS);
});
