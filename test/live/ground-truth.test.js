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
