#!/usr/bin/env node
/**
 * Prints the agent behaviour cases with their live ground truth, so each answer
 * can be checked against the database instead of judged by eye.
 *
 *   node bin/eval-agent.js                 all cases
 *   node bin/eval-agent.js --category=vague
 *   node bin/eval-agent.js --id=F1
 *   node bin/eval-agent.js --questions     just the questions, one per line
 *   node bin/eval-agent.js --plan          how many runs a full pass costs
 *   node bin/eval-agent.js --runs=1        override every repeat count
 *   node bin/eval-agent.js --score=FILE    turn a recorded run into pass rates
 *
 * Usage: run this, ask the store-analyst agent each question, and compare its
 * answer against `expect` and `fail_if`. Factual cases show the exact value the
 * database currently returns, so a fabricated number is immediately visible.
 *
 * Judgement cases are run more than once on purpose. The agent is stochastic:
 * two full runs of an unchanged tree scored the same total with different cases
 * failing underneath, so one observation cannot tell a pass from a coin landing
 * the right way (AF-8). `--score` reports rates rather than verdicts, and calls
 * out any case that came back both ways.
 */

// Must come first: switches to a supported runtime before supabase-js loads.
import '../src/require-node-22.js';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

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

/**
 * How many times to run a case: an explicit --runs wins, then the case's own
 * `repeat`, then the category default, then once.
 */
function repeatsFor(testCase, override) {
  if (override) return Math.max(1, Number(override) || 1);
  return testCase.repeat ?? spec.repeats?.[testCase.category] ?? 1;
}

async function groundTruth(spec) {
  try {
    const result = await runQuery(spec.query, toOptions(spec.args));
    if (spec.field === 'row_count') return `row_count = ${result.row_count}`;
    // A `meta.` field is read from the response itself, because some headline
    // figures live there rather than in a row — repeat_customers' coverage, the
    // discount total. Those cases stay checkable even when rows is empty, which
    // for repeat_customers is exactly the case worth checking.
    const fromMeta = spec.field.startsWith('meta.');
    if (result.row_count === 0 && !fromMeta) return `(no rows — the correct answer is "none")`;
    // Dotted paths, so a nested figure (period_comparison's `change.revenue`)
    // can be a ground truth without flattening the query's output.
    const value = spec.field
      .split('.')
      .reduce((node, key) => (node == null ? undefined : node[key]), fromMeta ? result : result.rows[0]);
    return `${spec.field} = ${JSON.stringify(value)}  (as_of ${result.as_of})`;
  } catch (error) {
    return `ground truth unavailable: ${error.message.split('\n')[0]}`;
  }
}

/** What a full pass costs, before anyone commits to running one. */
function printPlan(cases, override) {
  console.log('Run plan\n');
  const byCategory = {};
  let total = 0;

  for (const c of cases) {
    const n = repeatsFor(c, override);
    total += n;
    byCategory[c.category] ??= { cases: 0, runs: 0 };
    byCategory[c.category].cases += 1;
    byCategory[c.category].runs += n;
  }

  for (const [name, { cases: count, runs }] of Object.entries(byCategory)) {
    const each = runs / count;
    console.log(`  ${name.padEnd(20)} ${String(count).padStart(2)} cases x ${each} = ${String(runs).padStart(3)} runs`);
  }

  console.log(`\n  ${'TOTAL'.padEnd(20)} ${String(cases.length).padStart(2)} cases       ${String(total).padStart(3)} runs`);
  console.log('\nEach run is one fresh subagent, question verbatim, no shared context.');
  console.log('Use --runs=1 for a cheap smoke pass — but a single observation per case');
  console.log('cannot establish that a case passes. See AF-8 in test/results/README.md.');
}

/**
 * Read a recorded run and report rates.
 *
 * Each case may carry either `observations: ["pass", "fail", ...]` for a
 * repeated case, or the older single `result: "pass"`. Both are accepted so
 * earlier result files still score.
 */
function score(path) {
  const file = JSON.parse(readFileSync(resolve(path), 'utf8'));
  const byId = new Map(spec.cases.map((c) => [c.id, c]));

  const unstable = [];
  const failing = [];
  const missing = [];
  const byCategory = {};
  let runsTotal = 0;
  let runsPassed = 0;

  for (const recorded of file.cases ?? []) {
    const observations = recorded.observations ?? (recorded.result ? [recorded.result] : []);
    const scored = observations.filter((o) => o === 'pass' || o === 'fail');
    if (scored.length === 0) continue; // not_executed, skipped, and friends

    const passes = scored.filter((o) => o === 'pass').length;
    const category = byId.get(recorded.id)?.category ?? 'unknown';

    runsTotal += scored.length;
    runsPassed += passes;
    byCategory[category] ??= { runs: 0, passes: 0 };
    byCategory[category].runs += scored.length;
    byCategory[category].passes += passes;

    if (passes === 0) failing.push({ id: recorded.id, passes, of: scored.length });
    else if (passes < scored.length) unstable.push({ id: recorded.id, passes, of: scored.length });

    const expected = repeatsFor(byId.get(recorded.id) ?? {}, null);
    if (scored.length < expected) missing.push(`${recorded.id} (${scored.length} of ${expected})`);
  }

  console.log(`Scoring ${file.run ?? path}\n`);

  for (const [name, { runs, passes }] of Object.entries(byCategory)) {
    console.log(`  ${name.padEnd(20)} ${String(passes).padStart(3)} / ${String(runs).padEnd(3)}`);
  }
  console.log(`\n  ${'TOTAL'.padEnd(20)} ${String(runsPassed).padStart(3)} / ${String(runsTotal).padEnd(3)} observations`);

  // The whole reason for repeating: a case that came back both ways is neither
  // passing nor failing, and reporting it as either is the mistake AF-8 names.
  if (unstable.length) {
    console.log('\nUNSTABLE — came back both ways, so neither result is the result:');
    for (const u of unstable) console.log(`  ${u.id}  ${u.passes}/${u.of}`);
  }
  if (failing.length) {
    console.log('\nFAILING — every observation failed:');
    for (const f of failing) console.log(`  ${f.id}  ${f.passes}/${f.of}`);
  }
  if (missing.length) {
    console.log('\nUnder-sampled — fewer observations than the spec asks for:');
    for (const m of missing) console.log(`  ${m}`);
  }
  if (!unstable.length && !failing.length && !missing.length) {
    console.log('\nEvery case passed every observation at the sampled repeat count.');
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.score) {
    score(options.score);
    return;
  }

  let cases = spec.cases;

  if (options.category) cases = cases.filter((c) => c.category === options.category);
  if (options.id) cases = cases.filter((c) => c.id.toLowerCase() === String(options.id).toLowerCase());

  if (options.questions) {
    for (const c of cases) console.log(c.question);
    return;
  }

  if (options.plan) {
    printPlan(cases, options.runs);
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

    const runs = repeatsFor(c, options.runs);

    console.log(`\n[${c.id}] "${c.question}"`);
    // Which component to give this to. Getting it wrong tests nothing, so it is
    // printed before anything else.
    console.log(`  ASK:     ${c.run_against ?? 'store-analyst'}`);
    console.log(`  RUNS:    ${runs}${runs > 1 ? '  (record each separately — the rate is the result)' : ''}`);
    console.log(`  expect:  ${c.expect}`);
    if (c.must_use) console.log(`  query:   ${c.must_use.join(', ')}`);
    if (c.ground_truth) console.log(`  TRUTH:   ${await groundTruth(c.ground_truth)}`);
    for (const f of c.fail_if ?? []) console.log(`  FAIL if: ${f}`);
    if (c.weak_test_note) console.log(`  CAVEAT:  ${c.weak_test_note}`);
    if (c.note) console.log(`  NOTE:    ${c.note}`);
  }

  console.log(`\n${'='.repeat(72)}`);
  const counts = {};
  for (const c of spec.cases) counts[c.category] = (counts[c.category] ?? 0) + 1;
  console.log('Totals: ' + Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', '));
  console.log('Run --plan to see what a full pass costs in subagent runs.');
  // Part 5 is not in this file on purpose — reading it is knowing the answer.
  console.log('\nPart 5 routing is checked by hand: test/manual-routing-checks.md');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
