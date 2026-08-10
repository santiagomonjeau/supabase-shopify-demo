import test from 'node:test';
import assert from 'node:assert/strict';

import { assertPublishableKey, assertSecretKey } from '../src/config.js';

test('a secret key in the publishable slot is rejected', () => {
  // The dangerous case: it would work, but with RLS bypassed and no symptom.
  assert.throws(
    () => assertPublishableKey('sb_secret_abc123', 'SUPABASE_PUBLISHABLE_KEY'),
    /contains a SECRET key/
  );
});

test('a publishable key in the secret slot is rejected', () => {
  assert.throws(
    () => assertSecretKey('sb_publishable_abc123', 'SUPABASE_SECRET_KEY'),
    /contains a PUBLISHABLE key/
  );
});

test('legacy JWT keys are rejected with a pointer to the current format', () => {
  const legacyJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.sig';
  assert.throws(() => assertPublishableKey(legacyJwt), /Legacy anon JWTs are not supported/);
  assert.throws(() => assertSecretKey(legacyJwt), /Legacy service_role JWTs are not supported/);
});

test('correctly placed current-format keys pass', () => {
  assert.doesNotThrow(() => assertPublishableKey('sb_publishable_abc123'));
  assert.doesNotThrow(() => assertSecretKey('sb_secret_abc123'));
});

test('junk values fail with a clear message rather than crashing', () => {
  for (const junk of ['', 'not-a-key', 'a.b', 'sb_', 'SB_SECRET_UPPER']) {
    assert.throws(() => assertPublishableKey(junk), /publishable key/);
    assert.throws(() => assertSecretKey(junk), /secret key/);
  }
});
