import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  isMassDelete,
  MASS_DELETE_RATIO,
  MASS_DELETE_FLOOR,
  SOFT_DELETE_TABLES,
} from '../src/supabase.js';
import { toProductRow, toVariantRows, toOrderRow, toLineItemRows } from '../src/transform.js';

// ------------------------------------------------------------ mass-delete --

test('a normal handful of deletions proceeds', () => {
  assert.equal(isMassDelete(3, 100), false);
  assert.equal(isMassDelete(1, 17), false);
  assert.equal(isMassDelete(49, 100), false, 'just under half is still plausible');
});

test('losing most of a table is blocked', () => {
  // The scenario: a full sync succeeds but returns almost nothing — a revoked
  // scope, a Shopify incident, a filter typo. Marking everything deleted would
  // send every figure silently to zero, which is far more likely to be a broken
  // sync than a real event.
  assert.equal(isMassDelete(51, 100), true);
  assert.equal(isMassDelete(100, 100), true, 'the whole catalogue vanishing is the worst case');
});

test('nothing stale is never a mass delete', () => {
  assert.equal(isMassDelete(0, 0), false);
  assert.equal(isMassDelete(0, 1000), false);
});

test('tiny tables are exempt, because the ratio means nothing there', () => {
  // 1 of 2 rows is 50% but is not evidence of anything.
  assert.equal(isMassDelete(1, 2), false);
  assert.equal(isMassDelete(2, 3), false);
  assert.equal(isMassDelete(4, MASS_DELETE_FLOOR - 1), false);
});

test('the threshold is configurable but defaults are sane', () => {
  assert.ok(MASS_DELETE_RATIO > 0 && MASS_DELETE_RATIO < 1);
  assert.ok(MASS_DELETE_FLOOR >= 2);
  assert.equal(isMassDelete(30, 100, { ratio: 0.2 }), true, 'a stricter ratio blocks sooner');
  assert.equal(isMassDelete(90, 100, { ratio: 0.95 }), false, 'a looser ratio permits more');
});

test('children are soft-deleted before their parents', () => {
  // Otherwise a partial failure leaves a live line item hanging off a deleted
  // order, which is a worse state than either extreme.
  assert.deepEqual(SOFT_DELETE_TABLES, [
    'order_line_items',
    'orders',
    'product_variants',
    'products',
  ]);
  assert.ok(
    SOFT_DELETE_TABLES.indexOf('order_line_items') < SOFT_DELETE_TABLES.indexOf('orders'),
    'line items must come before orders'
  );
  assert.ok(
    SOFT_DELETE_TABLES.indexOf('product_variants') < SOFT_DELETE_TABLES.indexOf('products'),
    'variants must come before products'
  );
});

// ---------------------------------------------------------------- restore --

const PRODUCT_NODE = {
  id: 'gid://shopify/Product/1',
  title: 'Blue Mug',
  createdAt: '2026-08-01T10:00:00Z',
  variants: { nodes: [{ id: 'gid://shopify/ProductVariant/11', price: '14.00' }] },
};

const ORDER_NODE = {
  id: 'gid://shopify/Order/500',
  name: '#1001',
  createdAt: '2026-08-09T09:00:00Z',
  totalPriceSet: { shopMoney: { amount: '35.80', currencyCode: 'USD' } },
  lineItems: { nodes: [{ id: 'gid://shopify/LineItem/900', quantity: 1 }] },
};

test('every synced row clears deleted_at, so a returning record is restored', () => {
  // Without this, a product deleted in Shopify and then restored would stay
  // invisible forever — the row is upserted, but nothing un-marks it.
  assert.equal(toProductRow(PRODUCT_NODE).deleted_at, null);
  assert.equal(toVariantRows(PRODUCT_NODE)[0].deleted_at, null);
  assert.equal(toOrderRow(ORDER_NODE).deleted_at, null);
  assert.equal(toLineItemRows(ORDER_NODE)[0].deleted_at, null);
});

test('deleted_at is present as a key, not merely undefined', () => {
  // `undefined` is dropped from the JSON body, so the column would never be
  // written and the restore would silently not happen.
  for (const row of [toProductRow(PRODUCT_NODE), toOrderRow(ORDER_NODE)]) {
    assert.ok('deleted_at' in row);
    assert.notEqual(row.deleted_at, undefined);
    assert.ok(JSON.stringify(row).includes('"deleted_at":null'));
  }
});

// ------------------------------------------------------- structural guard --

const querySource = readFileSync(new URL('../src/queries.js', import.meta.url), 'utf8');

test('no query reads a soft-deletable base table without the live() filter', () => {
  // The failure this prevents is a future query added months from now that
  // forgets `.is('deleted_at', null)` and quietly counts deleted records. The
  // whole point of routing reads through live() is that omissions are visible.
  for (const table of ['products', 'product_variants', 'order_line_items']) {
    const direct = [...querySource.matchAll(new RegExp(`\\.from\\('${table}'\\)`, 'g'))];
    assert.equal(
      direct.length,
      0,
      `src/queries.js reads "${table}" directly ${direct.length} time(s). ` +
        `Use live('${table}', columns) so soft-deleted rows stay excluded.`
    );
  }
});

test('orders is read directly exactly once, and only by order_lookup', () => {
  const direct = [...querySource.matchAll(/\.from\('orders'\)/g)];
  assert.equal(direct.length, 1, 'only order_lookup may read the orders table directly');

  // And that one site must surface deleted_at, or it would present a removed
  // order as though it were current.
  const context = querySource.slice(direct[0].index, direct[0].index + 400);
  assert.match(context, /deleted_at/, 'order_lookup must select deleted_at');
});

test('live() is actually used by the registry', () => {
  const uses = [...querySource.matchAll(/\blive\(/g)];
  assert.ok(uses.length >= 8, `expected live() throughout the registry, found ${uses.length}`);
});

test('the live() helper filters on deleted_at', () => {
  // Deliberately loose about the argument list — live() grew an `options`
  // parameter for head-count requests — and strict about the one thing that
  // matters: the filter is applied by the helper, not left to each caller.
  assert.match(
    querySource,
    /function live\(table, columns[^)]*\) \{\s*return readClient\(\)\.from\(table\)\.select\(columns[^)]*\)\.is\('deleted_at', null\)/,
    'live() must apply the deleted_at filter itself'
  );
});

// ------------------------------------------------------------ sync wiring --

const syncSource = readFileSync(new URL('../bin/sync.js', import.meta.url), 'utf8');

test('soft deletes are gated on a full sync', () => {
  assert.match(syncSource, /const isFullSync = !since/);
  assert.match(
    syncSource,
    /if \(isFullSync && !args\.dryRun\)/,
    'an incremental or dry run must never soft-delete'
  );
});

test('the watermark is captured before any fetching begins', () => {
  // If it were taken after, records written early in the run would look stale
  // and be deleted by the very sync that wrote them.
  const watermarkAt = syncSource.indexOf('const watermark = new Date()');
  const firstFetch = syncSource.indexOf('for await (const page of fetchProducts');
  assert.ok(watermarkAt > 0 && firstFetch > 0);
  assert.ok(watermarkAt < firstFetch, 'the watermark must precede the first fetch');
});

test('soft delete runs only after both fetch loops have succeeded', () => {
  // A run that failed halfway has an incomplete picture of what Shopify holds.
  const ordersLoop = syncSource.indexOf('for await (const page of fetchOrders');
  const softDelete = syncSource.indexOf('await softDeleteStale(');
  assert.ok(ordersLoop > 0 && softDelete > 0);
  assert.ok(softDelete > ordersLoop, 'deletion must come after the orders loop');
});
