#!/usr/bin/env node
/**
 * Runs a test suite on a Node 22+ runtime.
 *
 *   node bin/run-tests.js              the offline unit suite
 *   node bin/run-tests.js --live       the live suite (hits Shopify and Supabase)
 *
 * `npm test` goes through here rather than calling `node --test` directly,
 * because `--test` only expands glob patterns on Node 21+ and the code under
 * test needs Node 22 regardless. Without this, a reviewer whose shell resolves
 * an older Node gets "Could not find test/*.test.js" instead of a real answer.
 */

import { spawnOnNode22, unsupportedRuntimeMessage } from '../src/node22.js';

const live = process.argv.slice(2).includes('--live');
const pattern = live ? 'test/live/*.test.js' : 'test/*.test.js';

const result = spawnOnNode22(['--test', pattern], { cwd: process.cwd() });

if (!result) {
  console.error(unsupportedRuntimeMessage());
  process.exit(1);
}

process.exit(result.status ?? 1);
