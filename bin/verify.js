#!/usr/bin/env node
/**
 * Live end-to-end verification. This is the proof behind the two claims that
 * are easy to make and hard to trust:
 *
 *   1. "Running it again updates, it does not duplicate."
 *   2. "The analyst cannot write to the database."
 *
 *   node bin/verify.js
 *
 * Method for (1): snapshot row counts, run the sync, snapshot, run it a second
 * time, snapshot again. Row counts must be identical between run 1 and run 2,
 * AND max(synced_at) must move forward. Equal counts alone would also be true
 * if the second run silently did nothing; the advancing timestamp shows the
 * rows really were rewritten in place.
 */

// Must come first: switches to a supported runtime before supabase-js loads.
import '../src/require-node-22.js';

import { spawn } from 'node:child_process';

import { readClient } from '../src/supabase.js';
import { checkReadOnly, RLS_PASS } from '../src/rls-check.js';

const TABLES = ['products', 'product_variants', 'orders', 'order_line_items'];

function runSync(label) {
  return new Promise((resolve, reject) => {
    console.log(`\n--- ${label} ---`);
    const child = spawn(process.execPath, ['bin/sync.js'], { stdio: 'inherit' });
    child.on('error', reject);
    // Exit code 2 means "some records were rejected", which is still a run.
    child.on('exit', (code) =>
      code === 0 || code === 2 ? resolve(code) : reject(new Error(`sync exited with code ${code}`))
    );
  });
}

async function snapshot() {
  const client = readClient();
  const counts = {};
  let latestSync = null;

  for (const table of TABLES) {
    const { count, error } = await client.from(table).select('*', { count: 'exact', head: true });
    if (error) throw new Error(`Could not count ${table}: ${error.message}`);
    counts[table] = count ?? 0;

    const { data } = await client
      .from(table)
      .select('synced_at')
      .order('synced_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (data?.synced_at && (!latestSync || data.synced_at > latestSync)) latestSync = data.synced_at;
  }

  return { counts, latestSync };
}

function table(rows) {
  const width = Math.max(...rows.map((r) => r[0].length));
  for (const [name, ...cells] of rows) {
    console.log(`  ${name.padEnd(width)}  ${cells.map((c) => String(c).padStart(10)).join('')}`);
  }
}

async function main() {
  const failures = [];

  const before = await snapshot();

  await runSync('Sync run 1');
  const first = await snapshot();

  await runSync('Sync run 2 (same data, immediately after)');
  const second = await snapshot();

  console.log('\n=== Idempotency ===\n');
  table([
    ['table', 'before', 'run 1', 'run 2'],
    ...TABLES.map((t) => [t, before.counts[t], first.counts[t], second.counts[t]]),
  ]);

  for (const t of TABLES) {
    if (first.counts[t] !== second.counts[t]) {
      failures.push(
        `${t}: row count changed between identical runs (${first.counts[t]} -> ${second.counts[t]}). ` +
          `The sync is duplicating instead of updating.`
      );
    }
  }

  console.log('');
  if (!first.latestSync) {
    console.log('  No rows synced, so there is nothing to prove about updates.');
  } else if (second.latestSync > first.latestSync) {
    console.log(`  synced_at advanced: ${first.latestSync} -> ${second.latestSync}`);
    console.log('  Same row count with a newer timestamp = rows were updated in place.');
  } else {
    failures.push(
      `synced_at did not advance (${first.latestSync} -> ${second.latestSync}). ` +
        `The second run may not have written at all, so the counts prove nothing.`
    );
  }

  // --- The read-only guarantee, re-checked here so `verify` is self-contained.
  console.log('\n=== Read-only guarantee ===\n');
  const rls = await checkReadOnly();
  console.log(`  ${rls.detail}`);
  if (rls.status !== RLS_PASS) failures.push(`Read-only guarantee: ${rls.detail}`);

  console.log('');
  if (failures.length) {
    console.log('VERIFICATION FAILED:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  } else {
    console.log('Verification passed.');
  }
}

main().catch((error) => {
  console.error(`\n${error.name ?? 'Error'}: ${error.message}\n`);
  process.exitCode = 1;
});
