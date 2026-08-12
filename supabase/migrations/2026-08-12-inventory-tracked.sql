-- ============================================================================
--  Tell a real stockout apart from a variant that never counted stock
--
--  Run this once in the Supabase SQL Editor, then a FULL sync to populate it:
--
--      node bin/sync.js
--
--  Safe to re-run. Additive only: it creates a nullable column and touches no
--  existing data. Reverting is `alter table public.product_variants drop column
--  inventory_tracked;` and the query layer goes back to reporting the split as
--  unknown.
--
--  WHY
--
--  Shopify returns inventory_quantity 0 for two completely different things: a
--  product that has sold out, and a product whose stock it does not count at
--  all -- gift cards, made-to-order items, anything with tracking switched off.
--  Until now the sync stored no flag to separate them, so "what's running low?"
--  returned a list where most rows needed no action, and the only way to sort
--  them was to guess from the product title. In a system whose whole claim is
--  that it never invents a figure, that had it inventing a *classification*.
--
--  This is finding AF-2 in test/results/README.md.
--
--  Until this runs, nothing breaks: src/queries.js detects the missing column,
--  reports tracking as unknown, and tells the agent not to guess the split.
-- ============================================================================

alter table public.product_variants
  add column if not exists inventory_tracked boolean;

comment on column public.product_variants.inventory_tracked is
  'Shopify inventoryItem.tracked. NULL means not yet synced -- unknown, not untracked. Only a variant with inventory_tracked = true and inventory_quantity = 0 is genuinely out of stock.';

-- Rows at zero are the ones the flag exists to disambiguate, and they are what
-- low_inventory reads. A partial index keeps that lookup cheap without carrying
-- the whole catalogue.
create index if not exists product_variants_zero_stock_idx
  on public.product_variants (inventory_tracked)
  where deleted_at is null and inventory_quantity <= 0;

-- After running this, verify with:
--   node bin/sync.js
--   node bin/query.js low_inventory
-- meta.tracking_known should be true, and meta.genuine_stockout_count should be
-- a number rather than null.
