/**
 * Two promises the query layer makes to everything downstream, guarded at the
 * source because neither is visible on a small store.
 *
 *   1. A paginated read returns each row once. Without a stable ORDER BY it
 *      does not, and `revenue` comes back wrong with the confidence of a right
 *      answer. Needs >1000 rows in range to reproduce, which this store will
 *      not have for years.
 *
 *   2. A capped list never passes for a count. `row_count` is how many rows
 *      came back, which on a capped query is the cap — so a store that took 60
 *      orders today would answer "50". The agent is told every figure must
 *      appear in query output, and 50 does appear. It would be quoted in good
 *      faith.
 *
 * Source-level guards rather than behavioural ones on purpose: both defects are
 * invisible at this data size, so a test that exercised them would pass whether
 * or not the code was correct. What can be checked now is that the mechanism is
 * still wired in, and that is what a future edit would remove.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { QUERIES, QUERY_NAMES } from '../src/queries.js';

const source = readFileSync(new URL('../src/queries.js', import.meta.url), 'utf8');

// ------------------------------------------------------------ stable paging --

test('selectAll imposes a stable sort key before taking a page', () => {
  const helper = /async function selectAll\(builderFactory\) \{[\s\S]*?\n\}/.exec(source);
  assert.ok(helper, 'selectAll() must exist');

  const orderAt = helper[0].indexOf(".order('shopify_id'");
  const rangeAt = helper[0].indexOf('.range(');
  assert.ok(orderAt !== -1, 'selectAll() must sort by a unique column, or pages can overlap or skip');
  assert.ok(rangeAt !== -1, 'selectAll() must page with .range()');
  assert.ok(orderAt < rangeAt, 'the sort key has to be applied before the range window');
});

test('the sort key is unique, not merely present', () => {
  // A non-unique key (created_at, inventory_quantity) leaves the order among
  // ties to the planner, which is the same bug wearing a fix.
  const helper = /async function selectAll\(builderFactory\) \{[\s\S]*?\n\}/.exec(source)[0];
  assert.match(helper, /\.order\('shopify_id'/, 'shopify_id is the UNIQUE natural key on every paged table');
});

test('the one query that orders on a tied column also breaks the tie', () => {
  // low_inventory sorts by inventory_quantity, where every row that matters is
  // 0; orders_list and new_products sort by created_at, which two orders can
  // share. Each needs a second key or its "first N" is arbitrary.
  for (const [name, pattern] of [
    ['low_inventory', /\.order\('inventory_quantity'[\s\S]{0,300}?\.order\('shopify_id'/],
    ['orders_list', /\.order\('created_at'[\s\S]{0,200}?\.order\('shopify_id'/],
    ['new_products', /\.order\('created_at'[\s\S]{0,200}?\.order\('shopify_id'/],
  ]) {
    const query = new RegExp(`${name}: \\{[\\s\\S]*?\\n  \\},`).exec(source);
    assert.ok(query, `${name} must exist`);
    assert.match(query[0], pattern, `${name} sorts on a non-unique column and must break the tie`);
  }
});

// -------------------------------------------------------------- truncation --

test('runQuery flags a capped list instead of letting row_count pass for a count', () => {
  const runner = /export async function runQuery\([\s\S]*$/.exec(source)[0];
  assert.match(runner, /meta\?\.total_matching/, 'runQuery must compare the cap against the true total');
  assert.match(runner, /truncated: true/, 'and say so in the response');
  assert.match(runner, /truncation_note/, 'in words, because the agent reads words');
});

test('every query that caps its rows reports the true total', () => {
  // The rule: if a query takes a `limit`, its meta must carry total_matching,
  // or a capped list is indistinguishable from a complete one.
  const exempt = new Set([
    // A deliberate "most recent N" window, not a filter — there is no total to
    // be wrong about, and sync history has no natural bound.
    'sync_history',
    // limit caps the order list nested inside each row, not the rows.
    'product_sales',
  ]);

  for (const name of QUERY_NAMES) {
    if (!QUERIES[name].params.limit || exempt.has(name)) continue;
    const query = new RegExp(`  ${name}: \\{[\\s\\S]*?\\n  \\},`).exec(source);
    assert.ok(query, `${name} must exist`);
    assert.match(
      query[0],
      /total_matching/,
      `${name} caps its rows with a limit but never says how many matched`
    );
  }
});

test('the capped queries fetch their total without transferring rows', () => {
  // head: true returns the count alone. Counting by fetching would make the
  // honesty fix cost more than the thing it fixes.
  const counts = [...source.matchAll(/count: 'exact', head: true/g)];
  assert.ok(counts.length >= 3, `expected head-only counts, found ${counts.length}`);
});

// --------------------------------------------------------- derived figures --

test('shares are returned by the query, never left to be divided out', () => {
  // The corollary of the no-arithmetic rule: a figure the agent is forbidden to
  // compute has to come from somewhere, or the rule just makes it unanswerable.
  for (const [name, field] of [
    ['top_products', 'share_of_product_revenue_percent'],
    ['payment_status', 'share_of_value_percent'],
    ['fulfillment_backlog', 'open_order_share_percent'],
    ['orders_above', 'share_of_orders_percent'],
    ['repeat_customers', 'share_of_identified_revenue_percent'],
    ['discounting', 'discount_percent_of_gross'],
  ]) {
    const query = new RegExp(`  ${name}: \\{[\\s\\S]*?\\n  \\},`).exec(source);
    assert.ok(query, `${name} must exist`);
    assert.match(query[0], new RegExp(field), `${name} must return ${field} rather than imply it`);
  }
});

test('a share against no total is null, never zero and never a division by zero', () => {
  const helper = /function sharePercent\([\s\S]*?\n\}/.exec(source);
  assert.ok(helper, 'sharePercent() must exist');
  assert.match(helper[0], /if \(!whole\) return null/, 'no denominator means no percentage, not 0%');
});

test('top_products names both leaders instead of leaving them to row order', () => {
  // The failure this exists for, observed 2026-08-12: the agent read row 0 of a
  // units-sorted list and called it the top product BY REVENUE, attaching that
  // product's 3.9% share to a claim about the 34.4% one. Nothing was invented
  // and the number was quoted correctly — it was simply the wrong row, which is
  // the one kind of error a "never invent a figure" design does not catch.
  const query = /  top_products: \{[\s\S]*?\n  \},/.exec(source)[0];
  assert.match(query, /top_by_units/);
  assert.match(query, /top_by_revenue/);
  assert.match(query, /top_product_differs_by_measure/);
  assert.match(query, /sorted_by/, 'the row order must be stated, not implied');
});

test('top_products states which total its shares are a share of', () => {
  // Product revenue (line items) and order revenue (totals) are different
  // numbers: one excludes tax and shipping. A share quoted against the wrong
  // one is wrong in a way that looks entirely plausible.
  const query = /  top_products: \{[\s\S]*?\n  \},/.exec(source)[0];
  assert.match(query, /share_denominator/);
  assert.match(query, /product_revenue_in_range/);
  assert.match(query, /order_revenue_in_range/, 'both totals must be given so the gap is visible');
  assert.match(query, /never\s+'? *\+?\s*'?divide a product revenue by order revenue/);
});
