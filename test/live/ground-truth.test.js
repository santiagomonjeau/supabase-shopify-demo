/**
 * Live cross-check: does the whitelisted query layer tell the truth?
 *
 * The agent cannot invent a number, because it only repeats what the query
 * layer returns. That guarantee is worth nothing if the query layer itself is
 * wrong -- so every figure is recomputed here by a deliberately different
 * route: pull the raw rows and aggregate them independently, then compare.
 *
 * Requires a configured .env and a completed sync. Not part of the offline
 * suite; run with `npm run test:live`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { runQuery } from '../../src/queries.js';
import { readClient } from '../../src/supabase.js';
import { resolveRange } from '../../src/dates.js';
import { reportConfig } from '../../src/config.js';

const { timezone } = reportConfig();

/** Independent path: fetch raw orders and filter in JS. */
async function rawReportableOrders() {
  const { data, error } = await readClient()
    .from('orders')
    .select('shopify_id,name,created_at,total_price,test,cancelled_at');
  assert.equal(error, null, error?.message);
  return data.filter((o) => o.test === false && o.cancelled_at === null);
}

function inRange(orders, range) {
  return orders.filter((o) => {
    const at = new Date(o.created_at).toISOString();
    return at >= range.from && at < range.to;
  });
}

test('orders_count matches an independent count', async () => {
  for (const name of ['today', 'this_week', 'this_month', 'all_time']) {
    const range = resolveRange(name, timezone);
    const expected = inRange(await rawReportableOrders(), range).length;
    const result = await runQuery('orders_count', { range: name });
    assert.equal(result.rows[0].order_count, expected, `orders_count mismatch for ${name}`);
  }
});

test('revenue matches an independently summed total', async () => {
  for (const name of ['today', 'this_week', 'all_time']) {
    const range = resolveRange(name, timezone);
    const orders = inRange(await rawReportableOrders(), range);

    // Sum in cents by a different route than the query layer uses.
    const expectedCents = orders.reduce((s, o) => s + Math.round(Number(o.total_price) * 100), 0);
    const result = await runQuery('revenue', { range: name });

    assert.equal(
      Math.round(result.rows[0].total_revenue * 100),
      expectedCents,
      `revenue mismatch for ${name}`
    );
    assert.equal(result.rows[0].order_count, orders.length);
  }
});

test('revenue excludes test and cancelled orders', async () => {
  const { data: all } = await readClient().from('orders').select('shopify_id,test,cancelled_at');
  const excluded = all.filter((o) => o.test === true || o.cancelled_at !== null);

  const { data: reportable } = await readClient().from('reportable_orders').select('shopify_id');
  const reportableIds = new Set(reportable.map((o) => o.shopify_id));

  for (const o of excluded) {
    assert.ok(!reportableIds.has(o.shopify_id), `${o.shopify_id} should not be reportable`);
  }
  assert.equal(reportable.length + excluded.length, all.length, 'every order is either reportable or excluded');
});

test('average order value is consistent with the totals it comes from', async () => {
  const result = await runQuery('revenue', { range: 'all_time' });
  const { order_count, total_revenue, average_order_value } = result.rows[0];

  if (order_count === 0) {
    assert.equal(average_order_value, null, 'no orders means no average, not zero');
  } else {
    assert.equal(average_order_value, Math.round((total_revenue / order_count) * 100) / 100);
  }
});

test('orders_by_day sums back to the range total', async () => {
  const byDay = await runQuery('orders_by_day', { range: 'all_time' });
  const total = await runQuery('revenue', { range: 'all_time' });

  const dayOrders = byDay.rows.reduce((s, d) => s + d.order_count, 0);
  const dayCents = byDay.rows.reduce((s, d) => s + Math.round(d.revenue * 100), 0);

  assert.equal(dayOrders, total.rows[0].order_count, 'per-day counts must sum to the total');
  assert.equal(dayCents, Math.round(total.rows[0].total_revenue * 100), 'per-day revenue must sum to the total');
});

test('every order falls in exactly one local day bucket', async () => {
  const byDay = await runQuery('orders_by_day', { range: 'all_time' });
  const dates = byDay.rows.map((r) => r.local_date);
  assert.equal(new Set(dates).size, dates.length, 'no duplicate day buckets');
});

test('top_products revenue never exceeds total revenue', async () => {
  const top = await runQuery('top_products', { range: 'all_time' });
  const total = await runQuery('revenue', { range: 'all_time' });

  const topCents = top.rows.reduce((s, p) => s + Math.round(p.revenue * 100), 0);
  // Line-item revenue is pre-tax and pre-shipping, so it must not exceed the
  // order total. If it does, the join is wrong.
  assert.ok(
    topCents <= Math.round(total.rows[0].total_revenue * 100),
    `line-item revenue ${topCents / 100} exceeds order total ${total.rows[0].total_revenue}`
  );
});

test('line items reconcile with their order subtotal', async () => {
  const { data: orders } = await readClient()
    .from('reportable_orders')
    .select('shopify_id,name,subtotal_price');
  const { data: items } = await readClient()
    .from('order_line_items')
    .select('order_shopify_id,quantity,unit_price,total_discount');

  for (const order of orders) {
    const mine = items.filter((i) => i.order_shopify_id === order.shopify_id);
    if (mine.length === 0) continue;

    const cents = mine.reduce(
      (s, i) => s + Math.round(Number(i.unit_price) * 100) * i.quantity - Math.round(Number(i.total_discount ?? 0) * 100),
      0
    );
    assert.equal(
      cents,
      Math.round(Number(order.subtotal_price) * 100),
      `order ${order.name}: line items do not sum to its subtotal`
    );
  }
});

test('inventory_cover counts the same units the line items hold', async () => {
  const range = resolveRange('last_30_days', timezone);
  const orders = inRange(await rawReportableOrders(), range);
  const ids = new Set(orders.map((o) => o.shopify_id));

  const { data: items } = await readClient()
    .from('order_line_items')
    .select('order_shopify_id,variant_shopify_id,quantity,deleted_at');

  // Independent aggregation: units per variant, straight from the raw rows.
  const expected = new Map();
  for (const item of items) {
    if (item.deleted_at !== null || !ids.has(item.order_shopify_id) || !item.variant_shopify_id) continue;
    expected.set(item.variant_shopify_id, (expected.get(item.variant_shopify_id) ?? 0) + item.quantity);
  }

  const result = await runQuery('inventory_cover', { range: 'last_30_days', limit: 1000 });
  const total = result.rows.reduce((s, r) => s + r.units_sold, 0);
  const expectedTotal = [...expected.values()].filter((units) => units > 0).reduce((s, u) => s + u, 0);

  // Variants sold and then removed from the catalogue have no stock to measure
  // cover against, so they are counted in meta rather than in the rows. Only
  // when there are none must the two totals agree exactly.
  assert.ok(total <= expectedTotal, 'rows can never claim more units than the line items hold');
  if (result.meta.variants_sold_then_removed === 0) {
    assert.equal(total, expectedTotal, 'with nothing removed, every sold unit must appear');
  }
  assert.equal(result.meta.variants_sold_in_range, [...expected.values()].filter((u) => u > 0).length -
    result.meta.variants_sold_then_removed, 'the variant count must reconcile with the raw rows');
});

test('days_of_cover is stock divided by the unrounded rate, not the displayed one', async () => {
  const result = await runQuery('inventory_cover', { range: 'last_30_days', limit: 1000 });
  const days = result.meta.range_days;

  for (const row of result.rows) {
    const rate = row.units_sold / days;
    assert.equal(
      row.days_of_cover,
      Math.round((row.units_on_hand / rate) * 10) / 10,
      `${row.product_title}: days_of_cover must come from the unrounded rate`
    );
  }
});

test('inventory_cover refuses all_time rather than dividing by 56 years', async () => {
  await assert.rejects(() => runQuery('inventory_cover', { range: 'all_time' }), /not a rate anyone means/);
});

test('discounting splits every order into exactly one group', async () => {
  const orders = await rawReportableOrders();
  const result = await runQuery('discounting', { range: 'all_time' });

  const grouped = result.rows.reduce((s, r) => s + r.order_count, 0);
  assert.equal(grouped, orders.length, 'the two groups must account for every reportable order');
  assert.equal(result.meta.orders_in_range, orders.length);

  const { data: raw } = await readClient().from('reportable_orders').select('total_discounts');
  const expectedCents = raw.reduce((s, o) => s + Math.round(Number(o.total_discounts ?? 0) * 100), 0);
  assert.equal(
    Math.round(result.meta.total_discounts_given * 100),
    expectedCents,
    'discounts given must match an independent sum'
  );
});

test('discounting --by=catalog only reports genuine markdowns', async () => {
  const result = await runQuery('discounting', { by: 'catalog' });
  for (const row of result.rows) {
    assert.ok(row.compare_at_price > row.price, `${row.product_title}: compare-at must exceed price`);
    assert.equal(row.discount, Math.round((row.compare_at_price - row.price) * 100) / 100);
  }
});

test('repeat_customers accounts for every order, identified or not', async () => {
  const orders = await rawReportableOrders();
  const result = await runQuery('repeat_customers', {});
  const { meta } = result;

  assert.equal(meta.orders_in_range, orders.length);
  assert.equal(
    meta.orders_with_customer_id + meta.orders_without_customer_id,
    orders.length,
    'an order either carries a customer id or it does not'
  );

  if (meta.orders_with_customer_id === 0) {
    assert.equal(result.row_count, 0);
    assert.match(result.note, /missing data, not a finding/, 'zero coverage must not read as zero repeats');
    return;
  }

  // Bands must partition the identified orders and the identified customers.
  const bandOrders = result.rows.reduce((s, r) => s + r.order_count, 0);
  const bandCustomers = result.rows.reduce((s, r) => s + r.customer_count, 0);
  assert.equal(bandOrders, meta.orders_with_customer_id, 'bands must cover every identified order');
  assert.equal(bandCustomers, meta.identified_customer_count, 'every identified customer lands in one band');

  const repeats = result.rows
    .filter((r) => r.orders_per_customer !== '1 order')
    .reduce((s, r) => s + r.customer_count, 0);
  assert.equal(repeats, meta.repeat_customer_count);
});

test('repeat_customers never returns anything that identifies a person', async () => {
  // The minimal-PII decision, enforced rather than asserted: no field of the
  // output may carry a customer id, let alone a name or an email.
  const result = await runQuery('repeat_customers', {});
  const serialised = JSON.stringify(result);
  assert.ok(!serialised.includes('gid://shopify/Customer'), 'no customer id may reach the output');
  assert.ok(!/@[a-z0-9-]+\.[a-z]{2,}/i.test(serialised), 'no email-shaped string may reach the output');
});

test('an empty result is explicitly flagged, never silently zero-length', async () => {
  // 1970 predates any store data, so this is reliably empty.
  const result = await runQuery('orders_list', { from: '1970-01-01', to: '1970-01-02' });
  assert.equal(result.row_count, 0);
  assert.equal(result.empty, true);
  assert.match(result.note, /must not be filled in with an estimate/);
});

test('every response carries freshness and range context', async () => {
  const result = await runQuery('orders_count', { range: 'this_week' });
  assert.ok('as_of' in result, 'as_of is required so staleness can be stated');
  assert.ok(result.range?.from && result.range?.to, 'the resolved range must be reported');
  assert.equal(result.range.timezone, timezone);
});

test('a nonexistent order returns empty rather than a wrong order', async () => {
  const result = await runQuery('order_lookup', { order_name: '#99999999' });
  assert.equal(result.row_count, 0);
  assert.equal(result.empty, true);
});

test('unknown queries and ranges are rejected, not approximated', async () => {
  await assert.rejects(() => runQuery('total_profit', { range: 'today' }), /Unknown query/);
  await assert.rejects(() => runQuery('orders_count', { range: 'this_quarter' }), /Unknown range/);
  await assert.rejects(() => runQuery('orders_count', {}), /needs a time period/);
});
