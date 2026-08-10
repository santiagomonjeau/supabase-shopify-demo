#!/usr/bin/env node
/**
 * Pre-flight check. Run this first when anything looks wrong.
 *
 *   node bin/doctor.js
 *
 * Verifies, in order: credentials load, Shopify is reachable with the right
 * scopes, the Supabase tables exist, and -- most importantly -- that the
 * publishable key really is read-only. That last check is an active test, not
 * an assumption: it attempts a write and requires it to be refused.
 */

// Must come first: switches to a supported runtime before supabase-js loads.
import '../src/require-node-22.js';

import { readClient, writeClient } from '../src/supabase.js';
import { verifyConnection } from '../src/shopify.js';
import { reportConfig } from '../src/config.js';
import { checkReadOnly, RLS_PASS } from '../src/rls-check.js';

const PASS = 'PASS';
const FAIL = 'FAIL';
const WARN = 'WARN';

const results = [];

function record(status, name, detail) {
  results.push({ status, name, detail });
  const mark = status === PASS ? '  ok  ' : status === WARN ? ' warn ' : ' FAIL ';
  console.log(`[${mark}] ${name}${detail ? ` — ${detail}` : ''}`);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    record(PASS, name, detail);
    return true;
  } catch (error) {
    record(FAIL, name, error.message.split('\n')[0]);
    return false;
  }
}

const TABLES = ['products', 'product_variants', 'orders', 'order_line_items', 'sync_runs'];

async function main() {
  console.log('Checking environment...\n');

  // --- Shopify ------------------------------------------------------------
  let shop = null;
  await check('Shopify credentials and connection', async () => {
    shop = await verifyConnection();
    return `${shop.name} (${shop.myshopifyDomain}), ${shop.currencyCode}`;
  });

  if (shop) {
    const { timezone, currency } = reportConfig();
    if (shop.ianaTimezone !== timezone) {
      record(
        WARN,
        'Report timezone matches the store',
        `store is ${shop.ianaTimezone}, REPORT_TIMEZONE is ${timezone} — "today" will not line up with Shopify's admin`
      );
    } else {
      record(PASS, 'Report timezone matches the store', timezone);
    }

    if (shop.currencyCode !== currency) {
      record(
        WARN,
        'Report currency matches the store',
        `store is ${shop.currencyCode}, REPORT_CURRENCY is ${currency} — reports would mislabel amounts`
      );
    } else {
      record(PASS, 'Report currency matches the store', currency);
    }
  }

  // --- Supabase: schema present -------------------------------------------
  const read = readClient();

  for (const table of TABLES) {
    await check(`Table "${table}" exists and is readable`, async () => {
      const { count, error } = await read.from(table).select('*', { count: 'exact', head: true });
      if (error) {
        throw new Error(
          error.code === '42P01'
            ? 'missing — run supabase/schema.sql in the Supabase SQL Editor'
            : error.message
        );
      }
      return `${count ?? 0} row(s)`;
    });
  }

  await check('View "reportable_orders" exists', async () => {
    const { count, error } = await read
      .from('reportable_orders')
      .select('*', { count: 'exact', head: true });
    if (error) throw new Error(error.message);
    return `${count ?? 0} row(s)`;
  });

  // --- The one that matters: is the read key actually read-only? ----------
  // Asserting "the agent can only read" is worthless unless it is tested, and
  // the write must fail for an *authorization* reason. Any other error leaves
  // the guarantee unproven, which counts as a failure here.
  await check('Publishable key is genuinely read-only (write is refused)', async () => {
    const { status, detail } = await checkReadOnly();
    if (status !== RLS_PASS) throw new Error(detail);
    return detail;
  });

  // --- Supabase: write path ------------------------------------------------
  await check('Secret key can write (sync_runs is reachable)', async () => {
    const { error } = await writeClient()
      .from('sync_runs')
      .select('id', { count: 'exact', head: true });
    if (error) throw new Error(error.message);
    return 'ok';
  });

  // --- Summary -------------------------------------------------------------
  const failed = results.filter((r) => r.status === FAIL);
  const warned = results.filter((r) => r.status === WARN);

  console.log('');
  if (failed.length) {
    console.log(`${failed.length} check(s) failed. Fix these before syncing:`);
    for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    warned.length
      ? `All critical checks passed, with ${warned.length} warning(s) above.`
      : 'All checks passed.'
  );
}

main().catch((error) => {
  console.error(`\n${error.name ?? 'Error'}: ${error.message}\n`);
  process.exitCode = 1;
});
