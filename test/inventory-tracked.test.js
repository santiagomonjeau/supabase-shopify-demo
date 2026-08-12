/**
 * AF-2: telling a real stockout apart from a variant that never counted stock.
 *
 * Shopify reports inventory_quantity 0 for both. Before `inventory_tracked`
 * existed, the only way to separate them was to read the product title and
 * guess — and on one behaviour run the agent did exactly that, putting "The
 * Inventory Not Tracked Snowboard" in the stockout column. In a system whose
 * whole claim is that it never invents a figure, it invented a classification.
 *
 * The property these tests protect is narrow and important: **unknown must
 * survive as unknown.** A null that decays into `false` turns "we have not
 * synced this yet" into "Shopify does not count this stock", which is a
 * confident claim made from no data at all.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { boolean, toVariantRows } from '../src/transform.js';
import { isMissingColumn } from '../src/queries.js';

// ----------------------------------------------------------------- boolean --

test('boolean keeps all three states apart', () => {
  assert.equal(boolean(true), true);
  assert.equal(boolean(false), false);
  assert.equal(boolean(null), null, 'null means unknown and must not become false');
  assert.equal(boolean(undefined), null, 'a field Shopify omitted is unknown, not false');
});

test('boolean does not coerce truthy or falsy values into a claim', () => {
  // "false", 0 and "" are the values that would silently become `false` under a
  // Boolean() cast, each one asserting something the data never said.
  for (const value of ['false', 'true', 0, 1, '', 'yes', {}, []]) {
    assert.equal(boolean(value), null, `${JSON.stringify(value)} is not a boolean and must read as unknown`);
  }
});

// --------------------------------------------------------------- transform --

const productWith = (variant) => ({
  id: 'gid://shopify/Product/1',
  title: 'Gift Card',
  createdAt: '2026-08-01T10:00:00Z',
  variants: { nodes: [{ id: 'gid://shopify/ProductVariant/11', price: '10.00', ...variant }] },
});

test('a variant that does not track inventory is recorded as such', () => {
  const [row] = toVariantRows(productWith({ inventoryQuantity: 0, inventoryItem: { tracked: false } }));
  assert.equal(row.inventory_tracked, false);
  assert.equal(row.inventory_quantity, 0, 'the quantity is still 0 — that is the whole problem');
});

test('a variant that does track inventory is recorded as such', () => {
  const [row] = toVariantRows(productWith({ inventoryQuantity: 0, inventoryItem: { tracked: true } }));
  assert.equal(row.inventory_tracked, true, 'tracked + 0 on hand is the only genuine stockout');
});

test('a variant Shopify said nothing about is unknown, not untracked', () => {
  // The shape returned by an older sync, or by a query that forgot the field.
  const [row] = toVariantRows(productWith({ inventoryQuantity: 0 }));
  assert.equal(row.inventory_tracked, null);
});

test('inventory_tracked is written as an explicit key, not left undefined', () => {
  // `undefined` is dropped from the JSON body, so the column would never be
  // written and every row would stay null however many times the sync ran.
  const [row] = toVariantRows(productWith({ inventoryItem: { tracked: false } }));
  assert.ok('inventory_tracked' in row);
  assert.ok(JSON.stringify(row).includes('"inventory_tracked":false'));
});

// ------------------------------------------------------------ graceful gap --

test('a missing column is recognised however Postgres or PostgREST reports it', () => {
  assert.equal(isMissingColumn({ code: '42703' }, 'inventory_tracked'), true);
  assert.equal(isMissingColumn({ code: 'PGRST204' }, 'inventory_tracked'), true);
  assert.equal(
    isMissingColumn({ message: 'column product_variants.inventory_tracked does not exist' }, 'inventory_tracked'),
    true
  );
});

test('an unrelated failure is not mistaken for a missing column', () => {
  // Otherwise a permissions error or a dropped connection would silently
  // degrade into "tracking unknown" and hide a real fault.
  assert.equal(isMissingColumn({ code: '42501', message: 'permission denied' }, 'inventory_tracked'), false);
  assert.equal(isMissingColumn(null, 'inventory_tracked'), false);
  assert.equal(isMissingColumn(undefined, 'inventory_tracked'), false);
});

// ------------------------------------------------------------------ wiring --

const shopifySource = readFileSync(new URL('../src/shopify.js', import.meta.url), 'utf8');
const schemaSource = readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8');
const migrationSource = readFileSync(
  new URL('../supabase/migrations/2026-08-12-inventory-tracked.sql', import.meta.url),
  'utf8'
);
const querySource = readFileSync(new URL('../src/queries.js', import.meta.url), 'utf8');

test('both variant queries ask Shopify for the tracking flag', () => {
  // Two places fetch variants: the main product page, and the continuation
  // query for products with more than 100 variants. Missing it from the second
  // would leave large catalogues partially unknown, which is the hardest
  // version of this bug to notice.
  const asks = [...shopifySource.matchAll(/inventoryItem\s*\{\s*tracked\s*\}/g)];
  assert.equal(asks.length, 2, `expected both variant queries to request tracking, found ${asks.length}`);
});

test('the column is in the schema and in a standalone migration', () => {
  // The schema file is for a fresh database; the migration is for one that
  // already exists. An existing database is the case that actually applies here.
  assert.match(schemaSource, /add column if not exists inventory_tracked boolean/);
  assert.match(migrationSource, /add column if not exists inventory_tracked boolean/);
});

test('the column is nullable, because unknown is a state it has to hold', () => {
  assert.doesNotMatch(
    migrationSource,
    /inventory_tracked boolean[^;]*not null/i,
    'NOT NULL would force unsynced rows to claim tracking is off'
  );
});

test('low_inventory survives the migration not having been run', () => {
  // The reviewer runs SQL in their own Supabase project, so the code has to work
  // before they do. Degrading to "unknown" is correct; failing, or quietly
  // implying every 0 is a stockout, is not.
  const query = /low_inventory: \{[\s\S]*?\n  \},/.exec(querySource);
  assert.ok(query, 'low_inventory must exist');
  assert.match(query[0], /isMissingColumn\(error, 'inventory_tracked'\)/, 'it must detect the missing column');
  assert.match(query[0], /tracking_known/, 'and report whether the split is known');
  assert.match(query[0], /UNKNOWN/, 'and say so in words the agent will pass on');
});
