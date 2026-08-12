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

test('top_products shares are shares of the total it says they are', async () => {
  const top = await runQuery('top_products', { range: 'all_time', limit: 1000 });
  if (top.row_count === 0) return;

  const { product_revenue_in_range, units_sold_in_range } = top.meta;

  // Independent path: sum the line items straight from the table.
  const { data: items } = await readClient()
    .from('order_line_items')
    .select('order_shopify_id,quantity,unit_price,total_discount,deleted_at');
  const reportableIds = new Set((await rawReportableOrders()).map((o) => o.shopify_id));

  const expectedCents = items
    .filter((i) => i.deleted_at === null && reportableIds.has(i.order_shopify_id))
    .reduce(
      (s, i) => s + Math.round(Number(i.unit_price ?? 0) * 100) * i.quantity - Math.round(Number(i.total_discount ?? 0) * 100),
      0
    );

  assert.equal(
    Math.round(product_revenue_in_range * 100),
    expectedCents,
    'the share denominator must be the real product revenue, not a subtotal of the top N'
  );

  for (const row of top.rows) {
    assert.equal(
      row.share_of_product_revenue_percent,
      Math.round((Math.round(row.revenue * 100) / expectedCents) * 1000) / 10,
      `${row.title}: its share must come from the stated denominator`
    );
  }

  // Every product that sold is in this list, so the shares account for all of it.
  const totalShare = top.rows.reduce((s, r) => s + r.share_of_product_revenue_percent, 0);
  assert.ok(Math.abs(totalShare - 100) < 0.5, `shares of all products should total ~100%, got ${totalShare}`);
  assert.equal(top.rows.reduce((s, r) => s + r.units_sold, 0), units_sold_in_range);
});

test('top_products names the revenue leader rather than leaving it to row order', async () => {
  const byUnits = await runQuery('top_products', { range: 'all_time', limit: 1000 });
  if (byUnits.row_count === 0) return;

  const { top_by_units, top_by_revenue, top_product_differs_by_measure, sorted_by } = byUnits.meta;

  assert.equal(sorted_by, 'units', 'the default sort must be stated, not assumed');
  assert.equal(top_by_units.title, byUnits.rows[0].title, 'the units leader is row 0 of a units sort');

  // The one that matters: the revenue leader is whatever actually made the most
  // money, wherever it happens to sit in a units-sorted list.
  const richest = [...byUnits.rows].sort((a, b) => b.revenue - a.revenue)[0];
  assert.equal(top_by_revenue.title, richest.title);
  assert.equal(top_by_revenue.share_of_product_revenue_percent, richest.share_of_product_revenue_percent);
  assert.equal(top_product_differs_by_measure, top_by_units.title !== top_by_revenue.title);

  if (top_product_differs_by_measure) {
    assert.match(byUnits.meta.ambiguity, /Do not take the first row/);
  }

  // Both leaders carry both measures, so contrasting them never requires
  // pairing four figures across two rows — the step where they get swapped.
  for (const [label, leader] of [['top_by_units', top_by_units], ['top_by_revenue', top_by_revenue]]) {
    const row = byUnits.rows.find((r) => r.title === leader.title);
    assert.equal(leader.units_sold, row.units_sold, `${label} must carry its own unit count`);
    assert.equal(leader.revenue, row.revenue, `${label} must carry its own revenue`);
    assert.equal(leader.share_of_units_percent, row.share_of_units_percent);
    assert.equal(leader.share_of_product_revenue_percent, row.share_of_product_revenue_percent);
  }

  // Sorting by revenue puts the same product first, so the two agree.
  const byRevenue = await runQuery('top_products', { range: 'all_time', by: 'revenue', limit: 1000 });
  assert.equal(byRevenue.meta.sorted_by, 'revenue');
  assert.equal(byRevenue.rows[0].title, top_by_revenue.title);
  assert.deepEqual(byRevenue.meta.top_by_revenue, top_by_revenue, 'the leader cannot depend on the sort');
});

test('top_products rejects a sort it does not implement', async () => {
  await assert.rejects(() => runQuery('top_products', { range: 'all_time', by: 'profit' }), /--by must be/);
});

test('the share denominator is stated, because two different totals exist', async () => {
  // product revenue (line items) vs order revenue (totals incl. tax and
  // shipping). On this store they happen to be equal — no tax, no shipping —
  // which is exactly why the distinction has to be documented rather than
  // inferred from the data.
  const top = await runQuery('top_products', { range: 'all_time' });
  if (top.row_count === 0) return;

  const revenue = await runQuery('revenue', { range: 'all_time' });
  assert.equal(top.meta.share_denominator, 'product_revenue_in_range');
  assert.equal(
    Math.round(top.meta.order_revenue_in_range * 100),
    Math.round(revenue.rows[0].total_revenue * 100),
    'order_revenue_in_range must agree with the revenue query, or the two bases cannot be compared'
  );
  assert.ok(top.meta.product_revenue_in_range <= top.meta.order_revenue_in_range + 0.001);
});

test('payment_status shares account for every order and every cent', async () => {
  const result = await runQuery('payment_status', {});
  if (result.row_count === 0) return;

  const orders = result.rows.reduce((s, r) => s + r.share_of_orders_percent, 0);
  const value = result.rows.reduce((s, r) => s + r.share_of_value_percent, 0);
  assert.ok(Math.abs(orders - 100) < 0.5, `order shares should total ~100%, got ${orders}`);
  assert.ok(Math.abs(value - 100) < 0.5, `value shares should total ~100%, got ${value}`);
});

test('a capped list says how many it did not show', async () => {
  // The defect this covers: row_count is the cap, and quoting it as a count
  // gives a wrong number that looks entirely right.
  const total = (await runQuery('orders_count', { range: 'all_time' })).rows[0].order_count;
  if (total < 2) return;

  const capped = await runQuery('orders_list', { range: 'all_time', limit: 1 });
  assert.equal(capped.row_count, 1, 'the cap is respected');
  assert.equal(capped.truncated, true, 'and the response says the list is partial');
  assert.equal(capped.meta.total_matching, total, 'total_matching must be the real count');
  assert.match(capped.truncation_note, /row_count is NOT the answer/);

  // And an uncapped list must not claim truncation.
  const full = await runQuery('orders_list', { range: 'all_time', limit: total });
  assert.equal(full.truncated, undefined, 'a complete list must not be flagged as cut short');
  assert.equal(full.meta.total_matching, full.row_count);
});

test('low_inventory never guesses which zeros are real stockouts', async () => {
  const result = await runQuery('low_inventory', {});
  const { meta } = result;

  // Every row carries the field, whether or not the database can fill it in.
  for (const row of result.rows) {
    assert.ok('inventory_tracked' in row, `${row.product_title}: the tracking state must be reported`);
    assert.ok([true, false, null].includes(row.inventory_tracked));
  }

  const unknown = result.rows.filter((r) => r.inventory_tracked === null).length;
  assert.equal(meta.tracking_known, unknown === 0);
  assert.equal(meta.unknown_tracking_count, unknown);

  if (meta.tracking_known) {
    // The split is read from Shopify, so it can be stated.
    assert.equal(
      meta.genuine_stockout_count,
      result.rows.filter((r) => r.inventory_tracked === true && r.inventory_quantity <= 0).length
    );
    assert.equal(meta.tracked_count + meta.untracked_count, result.rows.length);
    assert.match(meta.caveat, /do not reclassify/);
  } else {
    // It cannot, and the output has to say so in those words — this is the
    // sentence that stops the agent sorting the list by product name.
    assert.equal(meta.genuine_stockout_count, null, 'unknown must not be reported as a count');
    assert.match(meta.caveat, /UNKNOWN/);
    assert.match(meta.caveat, /Do not decide it from the product title/);
    assert.match(meta.schema_note, /inventory-tracked\.sql/);
  }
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
