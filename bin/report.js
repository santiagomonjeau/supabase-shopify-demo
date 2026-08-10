#!/usr/bin/env node
// Must come first: switches to a supported runtime before supabase-js loads.
import '../src/require-node-22.js';

/**
 * The daily store report.
 *
 *   node bin/report.js                      today
 *   node bin/report.js --range=yesterday    the usual morning run
 *   node bin/report.js --from=2026-08-01 --to=2026-08-07
 *   node bin/report.js --json               same figures, machine-readable
 *
 * Thin wrapper: argument parsing and output. The report itself is built in
 * src/report.js, where it can be tested without a database.
 */

import { ConfigError, reportConfig } from '../src/config.js';
import { gather, render, toJson } from '../src/report.js';

function parseArgs(argv) {
  const options = {};
  for (const arg of argv) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`Unexpected argument "${arg}". Try --range=yesterday or --json.`);
    options[match[1].replace(/-/g, '_')] = match[2] ?? true;
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { timezone, currency } = reportConfig();

  const rangeArgs =
    options.from || options.to
      ? { from: options.from, to: options.to }
      : { range: options.range ?? 'today' };

  const data = await gather(rangeArgs);

  console.log(
    options.json
      ? JSON.stringify(toJson(data, { timezone, currency }), null, 2)
      : render(data, { timezone, currency })
  );
}

main().catch((error) => {
  const isConfig = error instanceof ConfigError;
  console.error(
    isConfig
      ? `${error.message}\n\nThe report was not generated. Do not report figures from memory.`
      : `The report could not be generated: ${error.message}\n\n` +
          `No figures were produced. Report the failure rather than estimating.`
  );
  process.exitCode = 1;
});
