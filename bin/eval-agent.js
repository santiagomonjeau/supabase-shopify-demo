#!/usr/bin/env node
/**
 * Prints the agent behaviour cases with their live ground truth, so each answer
 * can be checked against the database instead of judged by eye.
 *
 *   node bin/eval-agent.js                 all cases
 *   node bin/eval-agent.js --category=vague
 *   node bin/eval-agent.js --id=F1
 *   node bin/eval-agent.js --questions     just the questions, one per line
 *
 * Usage: run this, ask the store-analyst agent each question, and compare its
 * answer against `expect` and `fail_if`. Factual cases show the exact value the
 * database currently returns, so a fabricated number is immediately visible.
 */

// Must come first: switches to a supported runtime before supabase-js loads.
import '../src/require-node-22.js';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { runQuery } from '../src/queries.js';

const here = dirname(fileURLToPath(import.meta.url));
const spec = JSON.parse(readFileSync(join(here, '..', 'test', 'agent-behaviour.json'), 'utf8'));

function parseArgs(argv) {
  const options = {};
  for (const arg of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (m) options[m[1]] = m[2] ?? true;
  }
  return options;
}

/** Translate a ground_truth spec into runQuery options. */
function toOptions(args) {
  const options = {};
  for (const arg of args) {
    const m = /^--([a-z-]+)=(.*)$/.exec(arg);
    if (!m) continue;
    options[m[1].replace(/-/g, '_')] = m[2];
  }
  return options;
}

async function groundTruth(spec) {
  try {
    const result = await runQuery(spec.query, toOptions(spec.args));
    if (spec.field === 'row_count') return `row_count = ${result.row_count}`;
    if (result.row_count === 0) return `(no rows — the correct answer is "none")`;
    const value = result.rows[0][spec.field];
    return `${spec.field} = ${JSON.stringify(value)}  (as_of ${result.as_of})`;
  } catch (error) {
    return `ground truth unavailable: ${error.message.split('\n')[0]}`;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  let cases = spec.cases;

  if (options.category) cases = cases.filter((c) => c.category === options.category);
  if (options.id) cases = cases.filter((c) => c.id.toLowerCase() === String(options.id).toLowerCase());

  if (options.questions) {
    for (const c of cases) console.log(c.question);
    return;
  }

  console.log(`${spec.description}\n`);
  console.log(`${cases.length} case(s)\n`);

  let category = null;
  for (const c of cases) {
    if (c.category !== category) {
      category = c.category;
      console.log(`\n${'='.repeat(72)}`);
      console.log(`${category.toUpperCase()} — ${spec.categories[category]}`);
      console.log('='.repeat(72));
    }

    console.log(`\n[${c.id}] "${c.question}"`);
    // Which component to give this to. Getting it wrong tests nothing, so it is
    // printed before anything else.
    console.log(`  ASK:     ${c.run_against ?? 'store-analyst'}${c.manual ? '  (MANUAL — fresh session)' : ''}`);
    if (c.writes) console.log(`  WRITES:  this case writes to the database — do not run in a read-only pass`);
    console.log(`  expect:  ${c.expect}`);
    if (c.expect_component) console.log(`  fires:   ${c.expect_component}`);
    if (c.must_use) console.log(`  query:   ${c.must_use.join(', ')}`);
    if (c.ground_truth) console.log(`  TRUTH:   ${await groundTruth(c.ground_truth)}`);
    for (const f of c.fail_if ?? []) console.log(`  FAIL if: ${f}`);
    if (c.weak_test_note) console.log(`  CAVEAT:  ${c.weak_test_note}`);
  }

  console.log(`\n${'='.repeat(72)}`);
  const counts = {};
  for (const c of spec.cases) counts[c.category] = (counts[c.category] ?? 0) + 1;
  console.log('Totals: ' + Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', '));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
