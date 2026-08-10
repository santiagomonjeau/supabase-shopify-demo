#!/usr/bin/env node
/**
 * PostToolUse hook: run the offline unit tests after any source edit.
 *
 * Deliberately scoped to the fast, offline suite. A hook that hit Shopify and
 * Supabase on every file save would be slow, would burn API calls, and would
 * fail whenever the network was down — so it would get disabled, and then it
 * would protect nothing. The expensive live checks (`npm run verify`) stay
 * model-invoked instead.
 *
 * Reads the tool payload on stdin; exits non-zero with the failure on stderr so
 * the harness surfaces it.
 */

import { spawnOnNode22, unsupportedRuntimeMessage } from '../../src/node22.js';

const WATCHED = /[\\/](src|bin|test)[\\/].+\.(js|mjs)$/;

async function main() {
  let payload = '';
  for await (const chunk of process.stdin) payload += chunk;

  let filePath = '';
  try {
    filePath = JSON.parse(payload || '{}')?.tool_input?.file_path ?? '';
  } catch {
    // A malformed payload is not a reason to block the edit.
    return;
  }

  // Only source changes matter. Editing a README should not run tests.
  if (!WATCHED.test(filePath)) return;

  // Only the offline suite. Live tests live in test/live/ and are not run here.
  // `node --test` only expands globs on Node 21+, and the tests themselves need
  // Node 22, so this has to run on a supported runtime rather than on whatever
  // Node the harness used to launch this hook.
  const result = spawnOnNode22(['--test', 'test/*.test.js'], {
    cwd: process.cwd(),
    timeout: 55_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });

  if (!result) {
    console.error(`Could not run the unit tests: ${unsupportedRuntimeMessage()}`);
    process.exit(1);
  }

  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    const failures = output
      .split('\n')
      .filter((line) => /^not ok |^\s+error:|^# fail/.test(line))
      .slice(0, 20)
      .join('\n');

    console.error(`Unit tests failed after editing ${filePath}:\n${failures || output.slice(-2000)}`);
    process.exit(2);
  }
}

main().catch((error) => {
  console.error(`Test hook could not run: ${error.message}`);
  process.exit(1);
});
