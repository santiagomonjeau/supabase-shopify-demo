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

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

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

  try {
    // Only the offline suite. Live tests live in test/live/ and are not run here.
    await run(process.execPath, ['--test', 'test/*.test.js'], {
      cwd: process.cwd(),
      timeout: 55_000,
    });
  } catch (error) {
    const output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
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
