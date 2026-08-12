/**
 * The report is what a non-technical reader will actually act on, so the things
 * tested here are the ways it could quietly mislead: a missing currency code, a
 * list cut short without saying so, an empty period that reads as a broken
 * report, or stale data presented as current.
 *
 * All of it runs against fixtures — no database, no network.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  freshnessWarning,
  isSingleDay,
  localTime,
  money,
  render,
  toJson,
  truncate,
} from '../src/report.js';

const TZ = 'America/Argentina/Buenos_Aires';
const AS_OF = '2026-08-10T22:20:00.029+00:00';
// Two hours after the sync: fresh.
const NOW = new Date('2026-08-11T00:20:00.000Z').getTime();

function range(from = '2026-08-10', toExclusive = '2026-08-11') {
  return {
    name: 'today',
    timezone: TZ,
    from: `${from}T03:00:00.000Z`,
    to: `${toExclusive}T03:00:00.000Z`,
    from_local_date: from,
    to_local_date_exclusive: toExclusive,
  };
}

function result(rows, extra = {}) {
  return { as_of: AS_OF, range: range(), row_count: rows.length, rows, ...extra };
}

/** A full report fixture with four orders, matching the real store's shape. */
function fixture(overrides = {}) {
  return {
    revenue: result([
      {
        order_count: 4,
        total_revenue: 2204.75,
        average_order_value: 551.19,
        subtotal: 2204.75,
        tax: 0,
        shipping: 0,
        discounts: 0,
        currency: 'USD',
      },
    ]),
    orders: result([
      {
        name: '#1004',
        created_at: '2026-08-10T22:17:25+00:00',
        total_price: 729.95,
        currency: 'USD',
        financial_status: 'PAID',
        fulfillment_status: 'UNFULFILLED',
      },
    ]),
    products: result([{ title: 'The Minimal Snowboard', status: 'ACTIVE', total_inventory: 50 }]),
    top: result([{ title: 'The Complete Snowboard', units_sold: 2, revenue: 1399.9 }]),
    lowStock: result([
      { product_title: 'The Out of Stock Snowboard', variant_title: null, sku: null, inventory_quantity: 0 },
    ], { meta: { threshold: 5 } }),
    freshness: result([{ last_successful_sync_at: AS_OF, product_count: 17, reportable_order_count: 4 }]),
    ...overrides,
  };
}

const OPTIONS = { timezone: TZ, currency: 'USD', now: NOW };

// ------------------------------------------------------------------- money --

test('money always carries its currency code', () => {
  // A bare "$" is ambiguous in a store running on Buenos Aires time.
  assert.equal(money(2204.75, 'USD'), '2,204.75 USD');
  assert.equal(money(0, 'USD'), '0.00 USD');
});

test('money renders whole and fractional amounts to two places', () => {
  assert.equal(money(10, 'USD'), '10.00 USD');
  assert.equal(money(74.9, 'USD'), '74.90 USD');
});

test('money treats a missing amount as zero rather than NaN', () => {
  assert.equal(money(null, 'USD'), '0.00 USD');
  assert.equal(money(undefined, 'USD'), '0.00 USD');
});

// --------------------------------------------------------------- freshness --

test('data synced within the last day raises no warning', () => {
  assert.equal(freshnessWarning(AS_OF, TZ, NOW), null);
});

test('data over a day old warns, and names the age', () => {
  const twoDaysLater = new Date('2026-08-13T00:20:00.000Z').getTime();
  const warning = freshnessWarning(AS_OF, TZ, twoDaysLater);
  assert.match(warning, /2 days ago/);
  assert.match(warning, /npm run sync/);
});

test('exactly one day old reads as singular', () => {
  const oneDayLater = new Date('2026-08-12T00:20:00.000Z').getTime();
  assert.match(freshnessWarning(AS_OF, TZ, oneDayLater), /a day ago/);
});

test('a database that has never synced is called out, not treated as fresh', () => {
  const warning = freshnessWarning(null, TZ, NOW);
  assert.match(warning, /No successful sync/);
});

// --------------------------------------------------------------- truncation --

test('a list shorter than the limit is not marked truncated', () => {
  assert.deepEqual(truncate({ row_count: 2, rows: [1, 2] }, 10), { rows: [1, 2], more: false });
});

test('an over-fetched list is trimmed to the limit and flagged', () => {
  // gather() asks for limit + 1 precisely so this is detectable.
  const rows = Array.from({ length: 11 }, (_, i) => i);
  const out = truncate({ row_count: 11, rows }, 10);
  assert.equal(out.rows.length, 10);
  assert.equal(out.more, true);
});

test('a list exactly at the limit is not flagged', () => {
  const rows = Array.from({ length: 10 }, (_, i) => i);
  assert.equal(truncate({ row_count: 10, rows }, 10).more, false);
});

// ------------------------------------------------------------------ ranges --

test('a one-day range is recognised as a single day', () => {
  assert.equal(isSingleDay(range('2026-08-10', '2026-08-11')), true);
});

test('a week-long range is not a single day', () => {
  assert.equal(isSingleDay(range('2026-08-10', '2026-08-17')), false);
});

test('local time is rendered in the store timezone, not UTC', () => {
  // 22:17 UTC is 19:17 in Buenos Aires (UTC-3).
  assert.equal(localTime('2026-08-10T22:17:25+00:00', TZ), '19:17');
});

// ------------------------------------------------------------------ render --

test('the headline states order count and revenue with currency', () => {
  const out = render(fixture(), OPTIONS);
  assert.match(out, /\*\*4 orders, 2,204\.75 USD\.\*\*/);
  assert.match(out, /Average order 551\.19 USD/);
});

test('every section is present even when the period is empty', () => {
  const empty = fixture({
    revenue: result([{ order_count: 0, total_revenue: 0, average_order_value: null, subtotal: 0, tax: 0, shipping: 0, discounts: 0, currency: 'USD' }]),
    orders: result([]),
    products: result([]),
    top: result([]),
  });
  const out = render(empty, OPTIONS);

  // A vanished section reads as a complete report. Each one must say "none".
  assert.match(out, /## New orders\n\nNone\./);
  assert.match(out, /## What sold\n\nNothing sold in this period\./);
  assert.match(out, /## New products\n\nNone added in this period\./);
  assert.match(out, /\*\*No orders in this period\.\*\*/);
});

test('an empty period never hedges', () => {
  const empty = fixture({ revenue: result([{ order_count: 0, total_revenue: 0, currency: 'USD' }]), orders: result([]), top: result([]), products: result([]) });
  const out = render(empty, OPTIONS);
  assert.doesNotMatch(out, /roughly|approximately|about none|probably/i);
});

test('the gross-revenue caveat is always attached', () => {
  assert.match(render(fixture(), OPTIONS), /Revenue is gross/);
});

test('the low-stock section warns that 0 may mean untracked', () => {
  // Five of six rows in the real store were untracked, not out of stock. Until
  // inventory_tracked is populated, nothing can say which, and the report says
  // exactly that rather than presenting six zeroes as six stockouts.
  const out = render(fixture(), OPTIONS);
  assert.match(out, /do not track\s+inventory, such as gift cards/);
  assert.match(out, /list to check rather than a list to reorder/);
});

/** The same six variants, once Shopify's tracking flag has been synced. */
function knownTracking(rows) {
  return result(rows, {
    meta: {
      threshold: 5,
      tracking_known: true,
      untracked_count: rows.filter((r) => r.inventory_tracked === false).length,
      genuine_stockout_count: rows.filter((r) => r.inventory_tracked === true).length,
    },
  });
}

test('once tracking is known, only real stockouts are listed as low stock', () => {
  const out = render(
    fixture({
      lowStock: knownTracking([
        { product_title: 'The Out of Stock Snowboard', variant_title: null, inventory_quantity: 0, inventory_tracked: true },
        { product_title: 'Gift Card', variant_title: '$10', inventory_quantity: 0, inventory_tracked: false },
        { product_title: 'The Inventory Not Tracked Snowboard', variant_title: null, inventory_quantity: 0, inventory_tracked: false },
      ]),
    }),
    OPTIONS
  );

  const reorderList = out.slice(out.indexOf('## Running low'));
  assert.match(reorderList, /- \*\*The Out of Stock Snowboard\*\*: 0/);

  // The two that do not count stock must not appear as things to reorder. This
  // is the exact pair the agent got wrong when it had to guess from the title.
  assert.doesNotMatch(reorderList, /- \*\*Gift Card\*\*/);
  assert.doesNotMatch(reorderList, /- \*\*The Inventory Not Tracked Snowboard\*\*/);
  assert.match(reorderList, /2 other variants .* are not stockouts and need no reorder/s);
});

test('a low-stock list of nothing but untracked variants does not read as an emergency', () => {
  // The real store's shape minus the one genuine stockout: six zeroes, none of
  // which needs any action at all.
  const out = render(
    fixture({
      lowStock: knownTracking([
        { product_title: 'Gift Card', variant_title: '$10', inventory_quantity: 0, inventory_tracked: false },
        { product_title: 'Gift Card', variant_title: '$25', inventory_quantity: 0, inventory_tracked: false },
      ]),
    }),
    OPTIONS
  );

  assert.match(out, /Nothing that tracks stock is at or below 5 units\./);
  assert.doesNotMatch(out, /- \*\*Gift Card\*\*: 0/);
  assert.match(out, /not stockouts and need no reorder/);
});

test('a known-tracking report drops the "we cannot tell" caveat', () => {
  const out = render(
    fixture({
      lowStock: knownTracking([
        { product_title: 'The Out of Stock Snowboard', variant_title: null, inventory_quantity: 0, inventory_tracked: true },
      ]),
    }),
    OPTIONS
  );
  // Keeping it would be its own kind of dishonesty: the database now does
  // record which is which.
  assert.doesNotMatch(out, /does not yet record which is which/);
});

test('a truncated order list says so rather than reading as complete', () => {
  const rows = Array.from({ length: 11 }, (_, i) => ({
    name: `#10${i}`,
    created_at: '2026-08-10T22:17:25+00:00',
    total_price: 10,
    currency: 'USD',
    financial_status: 'PAID',
    fulfillment_status: 'UNFULFILLED',
  }));
  const out = render(fixture({
    orders: result(rows),
    revenue: result([{ order_count: 25, total_revenue: 250, average_order_value: 10, subtotal: 250, tax: 0, shipping: 0, discounts: 0, currency: 'USD' }]),
  }), OPTIONS);

  assert.match(out, /The 10 most recent, of 25 in this period/);
});

test('stale data puts the warning above the numbers', () => {
  const threeDaysLater = new Date('2026-08-14T00:20:00.000Z').getTime();
  const out = render(fixture(), { ...OPTIONS, now: threeDaysLater });

  assert.match(out, /> \*\*Heads up\.\*\*/);
  // It has to come before the figures, or it will be read too late.
  assert.ok(out.indexOf('Heads up') < out.indexOf('## The headline'));
});

test('the footer records the period, timezone and freshness', () => {
  const out = render(fixture(), OPTIONS);
  assert.match(out, /Period 2026-08-10 to 2026-08-11 \(exclusive\), America\/Argentina\/Buenos_Aires/);
  assert.match(out, /17 products and 4 reportable orders/);
});

test('a draft product is labelled as such', () => {
  const out = render(
    fixture({ products: result([{ title: 'The Draft Snowboard', status: 'DRAFT', total_inventory: 20 }]) }),
    OPTIONS
  );
  assert.match(out, /\*\*The Draft Snowboard\*\* _\(draft\)_/);
});

// -------------------------------------------------------------------- json --

test('the json payload carries the same figures and flags staleness', () => {
  const json = toJson(fixture(), OPTIONS);
  assert.equal(json.totals.total_revenue, 2204.75);
  assert.equal(json.currency, 'USD');
  assert.equal(json.stale, false);
  assert.equal(json.as_of, AS_OF);
  assert.equal(json.low_inventory.threshold, 5);
});

test('the json payload marks a truncated list', () => {
  const rows = Array.from({ length: 11 }, (_, i) => ({ title: `p${i}` }));
  const json = toJson(fixture({ products: result(rows) }), OPTIONS);
  assert.equal(json.new_products.length, 10);
  assert.equal(json.new_products_truncated, true);
});
