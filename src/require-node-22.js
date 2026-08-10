/**
 * Side-effect module: guarantees the rest of this process runs on Node 22+.
 *
 * Import it FIRST in every bin/ entry point, before anything that reaches
 * Supabase:
 *
 *     import '../src/require-node-22.js';
 *     import { runQuery } from '../src/queries.js';
 *
 * ESM evaluates imports in source order, so this finishes — including the
 * re-exec below — before supabase-js is ever loaded. See src/node22.js for why
 * the version matters.
 *
 * On a supported runtime this does nothing at all.
 */

import { isSupported, spawnOnNode22, unsupportedRuntimeMessage } from './node22.js';

if (!isSupported()) {
  // A re-exec that lands on an old Node again would fork forever.
  if (process.env.__NODE22_REEXEC === '1') {
    console.error(
      JSON.stringify(
        {
          error: `Re-exec landed on Node ${process.versions.node} again.`,
          guidance: 'Set NODE22 to a Node 22+ binary and try again. No query was run.',
        },
        null,
        2
      )
    );
    process.exit(1);
  }

  // process.argv[1] is the entry script; re-run it verbatim on a good runtime.
  const result = spawnOnNode22([process.argv[1], ...process.argv.slice(2)], {
    env: { ...process.env, __NODE22_REEXEC: '1' },
  });

  if (result) process.exit(result.status ?? 1);

  console.error(
    JSON.stringify(
      {
        error: unsupportedRuntimeMessage(),
        guidance: 'No query was run, so there is no data. Report this rather than estimating a number.',
      },
      null,
      2
    )
  );
  process.exit(1);
}
