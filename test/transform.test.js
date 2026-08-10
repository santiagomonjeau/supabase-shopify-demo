import test from 'node:test';
import assert from 'node:assert/strict';

import {
  money,
  shopAmount,
  text,
  timestamp,
  integer,
  orderNumberFromName,
  tags,
  toProductRow,
  toVariantRows,
  toOrderRow,
  toLineItemRows,
  transformOrderPage,
} from '../src/transform.js';

test('money parses Shopify string amounts into numbers', () => {
  assert.equal(money('12.50'), 12.5);
  assert.equal(money('0.00'), 0);
  assert.equal(money(' 99.99 '), 99.99);
  assert.equal(money(1234.567), 1234.57, 'rounds to cents');
});

test('money returns null rather than NaN for junk', () => {
  for (const bad of [null, undefined, '', '  ', 'abc', {}, [], [1], true, NaN, Infinity]) {
    const result = money(bad);
    assert.equal(result, null, `expected null for ${JSON.stringify(bad)}`);
    assert.ok(!Number.isNaN(result), 'must never produce NaN');
  }
});

test('money output is addable, not concatenable', () => {
  // The bug this guards: "12.50" + "10.00" === "12.5010.00"
  const total = money('12.50') + money('10.00');
  assert.equal(total, 22.5);
  assert.equal(typeof total, 'number');
});

test('shopAmount reads shopMoney and ignores presentmentMoney', () => {
  const bag = {
    shopMoney: { amount: '100.00', currencyCode: 'USD' },
    presentmentMoney: { amount: '85000.00', currencyCode: 'ARS' },
  };
  assert.equal(shopAmount(bag), 100);
  assert.equal(shopAmount(null), null);
  assert.equal(shopAmount({}), null);
});

test('text trims and collapses empty strings to null', () => {
  assert.equal(text('  hello '), 'hello');
  assert.equal(text(''), null);
  assert.equal(text('   '), null);
  assert.equal(text(null), null);
  assert.equal(text(undefined), null);
});

test('timestamp normalises to ISO and rejects garbage', () => {
  assert.equal(timestamp('2026-08-10T12:00:00Z'), '2026-08-10T12:00:00.000Z');
  assert.equal(timestamp(null), null);
  assert.throws(() => timestamp('not-a-date', { field: 'order.createdAt' }), /Invalid order.createdAt/);
  assert.throws(() => timestamp(null, { field: 'order.createdAt', required: true }), /Required/);
});

test('integer truncates and never yields NaN', () => {
  assert.equal(integer('7'), 7);
  assert.equal(integer(3.9), 3);
  assert.equal(integer(''), null);
  assert.equal(integer('abc'), null);
  for (const bad of [{}, [], true, NaN]) {
    assert.equal(integer(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('orderNumberFromName extracts the numeric suffix', () => {
  assert.equal(orderNumberFromName('#1001'), 1001);
  assert.equal(orderNumberFromName('ACME-1042'), 1042);
  assert.equal(orderNumberFromName(null), null);
  assert.equal(orderNumberFromName('no-digits'), null);
});

test('tags handles arrays, comma strings and absence', () => {
  assert.deepEqual(tags(['a', ' b ']), ['a', 'b']);
  assert.deepEqual(tags('a, b ,'), ['a', 'b']);
  assert.deepEqual(tags(null), []);
});

// --------------------------------------------------------------- row shapes --

const PRODUCT_NODE = {
  id: 'gid://shopify/Product/1',
  title: '  Blue Mug  ',
  handle: 'blue-mug',
  status: 'ACTIVE',
  vendor: '',
  productType: 'Drinkware',
  tags: ['ceramic'],
  totalInventory: 12,
  createdAt: '2026-08-01T10:00:00Z',
  updatedAt: '2026-08-05T10:00:00Z',
  publishedAt: null,
  variants: {
    nodes: [
      {
        id: 'gid://shopify/ProductVariant/11',
        title: 'Default',
        sku: '',
        price: '14.00',
        compareAtPrice: null,
        inventoryQuantity: 12,
        position: 1,
        createdAt: '2026-08-01T10:00:00Z',
        updatedAt: '2026-08-05T10:00:00Z',
      },
    ],
  },
};

test('toProductRow produces a clean, schema-shaped row', () => {
  const row = toProductRow(PRODUCT_NODE);
  assert.equal(row.shopify_id, 'gid://shopify/Product/1');
  assert.equal(row.title, 'Blue Mug', 'title is trimmed');
  assert.equal(row.vendor, null, 'empty vendor becomes null, not ""');
  assert.deepEqual(row.tags, ['ceramic']);
  assert.equal(row.created_at, '2026-08-01T10:00:00.000Z');
  assert.equal(row.published_at, null);
});

test('toVariantRows carries the parent key for the foreign key', () => {
  const [variant] = toVariantRows(PRODUCT_NODE);
  assert.equal(variant.product_shopify_id, 'gid://shopify/Product/1');
  assert.equal(variant.price, 14);
  assert.equal(variant.sku, null);
});

const ORDER_NODE = {
  id: 'gid://shopify/Order/500',
  name: '#1001',
  test: false,
  currencyCode: 'USD',
  createdAt: '2026-08-09T09:00:00Z',
  processedAt: '2026-08-09T09:00:05Z',
  updatedAt: '2026-08-09T09:10:00Z',
  cancelledAt: null,
  displayFinancialStatus: 'PAID',
  displayFulfillmentStatus: 'UNFULFILLED',
  customer: { id: 'gid://shopify/Customer/77' },
  subtotalPriceSet: { shopMoney: { amount: '28.00', currencyCode: 'USD' } },
  totalTaxSet: { shopMoney: { amount: '2.80' } },
  totalShippingPriceSet: { shopMoney: { amount: '5.00' } },
  totalDiscountsSet: { shopMoney: { amount: '0.00' } },
  totalPriceSet: { shopMoney: { amount: '35.80', currencyCode: 'USD' } },
  lineItems: {
    nodes: [
      {
        id: 'gid://shopify/LineItem/900',
        title: 'Blue Mug',
        sku: 'MUG-1',
        quantity: 2,
        product: { id: 'gid://shopify/Product/1' },
        variant: { id: 'gid://shopify/ProductVariant/11' },
        originalUnitPriceSet: { shopMoney: { amount: '14.00' } },
        totalDiscountSet: { shopMoney: { amount: '0.00' } },
      },
    ],
  },
};

test('toOrderRow keeps money numeric and stores no PII', () => {
  const row = toOrderRow(ORDER_NODE);
  assert.equal(row.total_price, 35.8);
  assert.equal(typeof row.total_price, 'number');
  assert.equal(row.currency, 'USD');
  assert.equal(row.test, false);
  assert.equal(row.customer_shopify_id, 'gid://shopify/Customer/77');

  // No customer name or email may ever reach the database.
  const serialised = JSON.stringify(row).toLowerCase();
  assert.ok(!serialised.includes('email'), 'order row must not carry an email field');
  assert.ok(!('customer_email' in row));
  assert.ok(!('customer_name' in row));
});

test('toOrderRow defaults total_price to 0 rather than null', () => {
  const row = toOrderRow({ ...ORDER_NODE, totalPriceSet: null });
  assert.equal(row.total_price, 0, 'column is NOT NULL in the schema');
});

test('toOrderRow flags test-gateway orders', () => {
  assert.equal(toOrderRow({ ...ORDER_NODE, test: true }).test, true);
  assert.equal(toOrderRow({ ...ORDER_NODE, test: undefined }).test, false);
});

test('toLineItemRows tolerates a deleted product', () => {
  const [item] = toLineItemRows({ ...ORDER_NODE, lineItems: { nodes: [{ ...ORDER_NODE.lineItems.nodes[0], product: null }] } });
  assert.equal(item.product_shopify_id, null, 'must not throw when the product is gone');
  assert.equal(item.order_shopify_id, 'gid://shopify/Order/500');
});

test('line item totals reconcile with the order subtotal', () => {
  const items = toLineItemRows(ORDER_NODE);
  const lineTotal = items.reduce((sum, i) => sum + i.unit_price * i.quantity - (i.total_discount ?? 0), 0);
  assert.equal(lineTotal, toOrderRow(ORDER_NODE).subtotal_price);
});

test('a malformed record is rejected, not silently dropped or fatal', () => {
  const page = [ORDER_NODE, { ...ORDER_NODE, id: 'gid://shopify/Order/501', createdAt: 'garbage' }];
  const { orders, rejected } = transformOrderPage(page);

  assert.equal(orders.length, 1, 'the good order still syncs');
  assert.equal(rejected.length, 1, 'the bad one is reported');
  assert.equal(rejected[0].id, 'gid://shopify/Order/501');
  assert.match(rejected[0].reason, /Invalid order.createdAt/);
});
