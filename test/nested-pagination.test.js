import test from 'node:test';
import assert from 'node:assert/strict';

import { completeNested } from '../src/shopify.js';
import { toLineItemRows } from '../src/transform.js';

/**
 * Nested GraphQL connections (variants inside a product, line items inside an
 * order) cannot be paginated from the parent query. Shopify returns the first
 * 100 and sets hasNextPage, with no error. Ignoring that flag is silent data
 * loss -- and on line items it produces a wrong revenue figure that nothing
 * would flag.
 */

function lineItem(n) {
  return {
    id: `gid://shopify/LineItem/${n}`,
    title: `Item ${n}`,
    sku: `SKU-${n}`,
    quantity: 1,
    product: { id: 'gid://shopify/Product/1' },
    variant: { id: 'gid://shopify/ProductVariant/1' },
    originalUnitPriceSet: { shopMoney: { amount: '10.00' } },
    totalDiscountSet: { shopMoney: { amount: '0.00' } },
  };
}

test('a truncated connection is completed across pages', async () => {
  // First 100 arrived with the parent; 150 exist in total.
  const order = {
    id: 'gid://shopify/Order/1',
    lineItems: {
      pageInfo: { hasNextPage: true, endCursor: 'cursor-100' },
      nodes: Array.from({ length: 100 }, (_, i) => lineItem(i + 1)),
    },
  };

  const calls = [];
  const exec = async (_query, variables) => {
    calls.push(variables.after);
    const start = calls.length === 1 ? 101 : 141;
    const size = calls.length === 1 ? 40 : 10;
    return {
      order: {
        lineItems: {
          pageInfo: { hasNextPage: calls.length === 1, endCursor: 'cursor-140' },
          nodes: Array.from({ length: size }, (_, i) => lineItem(start + i)),
        },
      },
    };
  };

  const added = await completeNested(order, 'lineItems', 'QUERY', (d) => d.order?.lineItems, {}, exec);

  assert.equal(added, 50);
  assert.equal(order.lineItems.nodes.length, 150, 'all line items must be present');
  assert.equal(order.lineItems.pageInfo.hasNextPage, false);
  assert.deepEqual(calls, ['cursor-100', 'cursor-140'], 'must follow the cursor, not refetch');

  // The whole point: the resulting rows are complete, so totals are right.
  const rows = toLineItemRows(order);
  assert.equal(rows.length, 150);
  assert.equal(rows.reduce((s, r) => s + r.unit_price * r.quantity, 0), 1500);
});

test('a complete connection triggers no extra requests', async () => {
  const order = {
    id: 'gid://shopify/Order/2',
    lineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [lineItem(1)] },
  };

  let called = 0;
  const added = await completeNested(order, 'lineItems', 'Q', (d) => d.order?.lineItems, {}, async () => {
    called += 1;
    return {};
  });

  assert.equal(added, 0);
  assert.equal(called, 0, 'the common case must stay a single request');
  assert.equal(order.lineItems.nodes.length, 1);
});

test('a missing connection is handled without throwing', async () => {
  const node = { id: 'gid://shopify/Order/3' };
  assert.equal(await completeNested(node, 'lineItems', 'Q', (d) => d.order?.lineItems, {}, async () => ({})), 0);
});
