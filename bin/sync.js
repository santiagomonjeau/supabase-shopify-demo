#!/usr/bin/env node
/**
 * Part 1 + 2: pull from Shopify, clean, and write into Supabase.
 *
 *   node bin/sync.js                 full sync
 *   node bin/sync.js --incremental   only records changed since the last success
 *   node bin/sync.js --since=2026-08-01T00:00:00Z
 *   node bin/sync.js --dry-run       fetch and clean, write nothing
 *   node bin/sync.js --json          machine-readable summary
 *
 * Re-running is safe. Every write is an upsert on the Shopify id, so a second
 * run updates the same rows rather than duplicating them.
 */

// Must come first: switches to a supported runtime before supabase-js loads.
import '../src/require-node-22.js';

import { ConfigError } from '../src/config.js';
import { fetchOrders, fetchProducts, verifyConnection, ShopifyError } from '../src/shopify.js';
import { transformOrderPage, transformProductPage } from '../src/transform.js';
import {
  finishSyncRun,
  lastSuccessfulSyncAt,
  startSyncRun,
  upsertAll,
  SupabaseError,
} from '../src/supabase.js';

function parseArgs(argv) {
  const args = { since: null, incremental: false, dryRun: false, json: false };
  for (const arg of argv) {
    if (arg === '--incremental') args.incremental = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--json') args.json = true;
    else if (arg.startsWith('--since=')) args.since = arg.slice('--since='.length);
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`Unknown option: ${arg}\nRun "node bin/sync.js --help" for usage.`);
  }
  return args;
}

const HELP = `
Sync Shopify products and orders into Supabase.

  node bin/sync.js                     Full sync (default)
  node bin/sync.js --incremental       Only records updated since the last successful run
  node bin/sync.js --since=<ISO>       Only records updated since a specific time
  node bin/sync.js --dry-run           Fetch and clean, but write nothing
  node bin/sync.js --json              Print a JSON summary instead of prose

Re-running is always safe: writes are upserts keyed on the Shopify id.
`.trim();

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }

  const log = args.json ? () => {} : (...m) => console.log(...m);

  // Fail fast on credentials before doing any work.
  const shop = await verifyConnection();
  log(`Connected to ${shop.name} (${shop.myshopifyDomain}), currency ${shop.currencyCode}.`);

  let since = args.since;
  if (args.incremental && !since) {
    since = await lastSuccessfulSyncAt();
    log(since ? `Incremental sync since ${since}.` : 'No previous successful sync; doing a full sync.');
  }

  const totals = {
    products_upserted: 0,
    variants_upserted: 0,
    orders_upserted: 0,
    line_items_upserted: 0,
  };
  const rejected = [];

  const runId = args.dryRun ? null : await startSyncRun();

  try {
    // ---- Products first: variants and line items reference them. -----------
    for await (const page of fetchProducts({ since })) {
      const clean = transformProductPage(page);
      rejected.push(...clean.rejected);

      if (!args.dryRun) {
        totals.products_upserted += await upsertAll('products', clean.products);
        totals.variants_upserted += await upsertAll('product_variants', clean.variants);
      } else {
        totals.products_upserted += clean.products.length;
        totals.variants_upserted += clean.variants.length;
      }
      log(`  products: ${totals.products_upserted} (variants ${totals.variants_upserted})`);
    }

    // ---- Then orders and their line items. ---------------------------------
    for await (const page of fetchOrders({ since })) {
      const clean = transformOrderPage(page);
      rejected.push(...clean.rejected);

      if (!args.dryRun) {
        totals.orders_upserted += await upsertAll('orders', clean.orders);
        totals.line_items_upserted += await upsertAll('order_line_items', clean.lineItems);
      } else {
        totals.orders_upserted += clean.orders.length;
        totals.line_items_upserted += clean.lineItems.length;
      }
      log(`  orders: ${totals.orders_upserted} (line items ${totals.line_items_upserted})`);
    }

    if (runId) await finishSyncRun(runId, { status: 'success', ...totals });
  } catch (error) {
    if (runId) await finishSyncRun(runId, { status: 'failed', error_message: error.message, ...totals });
    throw error;
  }

  const summary = { ...totals, rejected: rejected.length, dry_run: args.dryRun, since: since ?? null };

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log('');
    console.log(args.dryRun ? 'Dry run complete — nothing was written.' : 'Sync complete.');
    console.log(`  products     ${totals.products_upserted}`);
    console.log(`  variants     ${totals.variants_upserted}`);
    console.log(`  orders       ${totals.orders_upserted}`);
    console.log(`  line items   ${totals.line_items_upserted}`);
    if (rejected.length) {
      console.log('');
      console.log(`${rejected.length} record(s) could not be cleaned and were skipped:`);
      for (const r of rejected.slice(0, 10)) console.log(`  ${r.id}: ${r.reason}`);
      if (rejected.length > 10) console.log(`  ...and ${rejected.length - 10} more`);
    }
  }

  // Malformed records are a data problem worth a non-zero exit in CI.
  if (rejected.length) process.exitCode = 2;
}

main().catch((error) => {
  if (error instanceof ConfigError || error instanceof ShopifyError || error instanceof SupabaseError) {
    console.error(`\n${error.name}: ${error.message}\n`);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});
