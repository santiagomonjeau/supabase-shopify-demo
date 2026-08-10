import test from 'node:test';
import assert from 'node:assert/strict';

import { normaliseSupabaseUrl } from '../src/config.js';

const PROJECT = 'https://hkozwqfrtxrfxvjrwavy.supabase.co';

test('the plain project URL passes through unchanged', () => {
  assert.equal(normaliseSupabaseUrl(PROJECT), PROJECT);
});

test('a pasted REST endpoint is reduced to the project URL', () => {
  // supabase-js appends /rest/v1/ itself. Leaving it on produces PGRST125
  // "Invalid path specified in request URL" on every call, which reads like a
  // permissions problem and sends you debugging in entirely the wrong place.
  assert.equal(normaliseSupabaseUrl(`${PROJECT}/rest/v1/`), PROJECT);
  assert.equal(normaliseSupabaseUrl(`${PROJECT}/rest/v1`), PROJECT);
});

test('other service endpoints are reduced too', () => {
  for (const suffix of ['/auth/v1', '/storage/v1', '/realtime/v1']) {
    assert.equal(normaliseSupabaseUrl(PROJECT + suffix), PROJECT);
  }
});

test('trailing slashes and surrounding whitespace are trimmed', () => {
  assert.equal(normaliseSupabaseUrl(`${PROJECT}/`), PROJECT);
  assert.equal(normaliseSupabaseUrl(`${PROJECT}///`), PROJECT);
  assert.equal(normaliseSupabaseUrl(`  ${PROJECT}  `), PROJECT);
});

test('a URL without a scheme is rejected rather than silently used', () => {
  assert.throws(() => normaliseSupabaseUrl('hkozwqfrtxrfxvjrwavy.supabase.co'), /must start with https/);
  assert.throws(() => normaliseSupabaseUrl(''), /must start with https/);
});
