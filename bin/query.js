#!/usr/bin/env node
/**
 * The analyst agent's only way to reach data.
 *
 *   node bin/query.js list
 *   node bin/query.js ranges
 *   node bin/query.js orders_count --range=this_week
 *   node bin/query.js revenue --from=2026-08-01 --to=2026-08-10
 *   node bin/query.js order_lookup --order-name="#1001"
 *
 * Reads through the publishable key, which RLS restricts to SELECT. There is no
 * code path here that can write, and no way to pass raw SQL.
 *
 * Output is always JSON, always includes `as_of` and the resolved date range,
 * and says explicitly when a result is empty.
 */

// Must come first: switches to a supported runtime before supabase-js loads.
import '../src/require-node-22.js';

import { ConfigError } from '../src/config.js';
import { QUERIES, QUERY_NAMES, runQuery } from '../src/queries.js';
import { RANGE_NAMES, resolveRange } from '../src/dates.js';
import { reportConfig } from '../src/config.js';

function parseArgs(argv) {
  const options = {};
  for (const arg of argv) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`Unexpected argument "${arg}". Options look like --range=this_week.`);
    const key = match[1].replace(/-/g, '_');
    options[key] = match[2] ?? true;
  }
  if (options.limit !== undefined) options.limit = Number(options.limit);
  if (options.threshold !== undefined) options.threshold = Number(options.threshold);
  // Money arrives as text: "--amount=$1,000" is what a person types.
  if (options.amount !== undefined) options.amount = Number(String(options.amount).replace(/[$,\s]/g, ''));
  return options;
}

function printCatalogue() {
  console.log('Available queries:\n');
  for (const [name, q] of Object.entries(QUERIES)) {
    const params = Object.entries(q.params)
      .map(([p, req]) => (req === 'required' ? `--${p.replace(/_/g, '-')}` : `[--${p.replace(/_/g, '-')}]`))
      .join(' ');
    console.log(`  ${name} ${params}`);
    console.log(`      ${q.description}`);
    console.log(`      e.g. ${q.answers.map((a) => `"${a}"`).join(', ')}`);
    console.log('');
  }
  console.log(`Time periods: --range=<${RANGE_NAMES.join('|')}>`);
  console.log('           or --from=YYYY-MM-DD --to=YYYY-MM-DD (both inclusive)\n');
  console.log('If a question cannot be answered by one of these queries, it cannot be');
  console.log('answered from this database. Say so rather than estimating.');
}

function printRanges() {
  const { timezone } = reportConfig();
  const now = new Date();
  console.log(
    JSON.stringify(
      {
        timezone,
        now_utc: now.toISOString(),
        note: 'Ranges are half-open: `from` inclusive, `to` exclusive. Weeks start Monday.',
        ranges: Object.fromEntries(RANGE_NAMES.map((name) => [name, resolveRange(name, timezone, now)])),
      },
      null,
      2
    )
  );
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);

  if (!command || command === 'list' || command === '--help' || command === '-h') {
    printCatalogue();
    return;
  }

  if (command === 'ranges') {
    printRanges();
    return;
  }

  if (!QUERY_NAMES.includes(command)) {
    console.error(
      JSON.stringify(
        {
          error: `Unknown query "${command}".`,
          available: QUERY_NAMES,
          guidance:
            'This question cannot be answered from the database with the available queries. ' +
            'Tell the user what you can answer instead of estimating.',
        },
        null,
        2
      )
    );
    process.exitCode = 1;
    return;
  }

  const result = await runQuery(command, parseArgs(rest));
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  const isConfig = error instanceof ConfigError;
  console.error(
    JSON.stringify(
      {
        error: error.message,
        guidance: isConfig
          ? 'The environment is not configured. Do not answer the question; report this instead.'
          : 'The query did not run, so there is no data. Do not guess a number — report that the query failed.',
      },
      null,
      2
    )
  );
  process.exitCode = 1;
});
