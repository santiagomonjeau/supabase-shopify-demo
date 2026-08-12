-- ============================================================================
--  Shopify -> Supabase warehouse schema
--
--  Run once in the Supabase SQL Editor (or via `supabase db push`).
--  Safe to re-run: every statement is idempotent.
--
--  Three design decisions worth knowing about:
--
--  1. IDEMPOTENCY. Every table carries `shopify_id` as a UNIQUE natural key.
--     The sync job upserts on that column, so running the sync twice updates
--     rows instead of duplicating them. Surrogate `id` keys exist only so
--     foreign keys stay stable if a Shopify id is ever reissued.
--
--  2. ONE DEFINITION OF REVENUE. "Revenue" is defined exactly once, in the
--     `reportable_orders` view (excludes test and cancelled orders). Every
--     query and report reads that view, so no two answers can disagree about
--     what counts.
--
--  3. LEAST PRIVILEGE + MINIMAL PII. RLS is on for every table. The `anon`
--     role -- the one the analyst agent reads through -- gets SELECT and
--     nothing else. Customer email/name are deliberately NOT stored; only the
--     opaque Shopify customer id is kept, which is enough to count repeat
--     buyers without warehousing personal data.
-- ============================================================================

-- ---------------------------------------------------------------- products --
create table if not exists public.products (
  id            bigint generated always as identity primary key,
  shopify_id    text        not null unique,          -- gid://shopify/Product/123
  title         text        not null,
  handle        text,
  status        text,                                  -- ACTIVE | ARCHIVED | DRAFT
  vendor        text,
  product_type  text,
  tags          text[]      not null default '{}',
  total_inventory integer,
  created_at    timestamptz not null,                  -- from Shopify
  updated_at    timestamptz,                           -- from Shopify
  published_at  timestamptz,
  synced_at     timestamptz not null default now()     -- when we last wrote it
);

comment on column public.products.shopify_id is
  'Natural key. Sync upserts on this column, which is what makes re-runs update rather than duplicate.';
comment on column public.products.created_at is
  'Shopify''s creation timestamp, not ours. "New products today" must use this.';

create index if not exists products_created_at_idx on public.products (created_at desc);
create index if not exists products_status_idx     on public.products (status);

-- -------------------------------------------------------- product_variants --
create table if not exists public.product_variants (
  id                  bigint generated always as identity primary key,
  shopify_id          text        not null unique,
  product_shopify_id  text        not null references public.products (shopify_id)
                                    on delete cascade,
  title               text,
  sku                 text,
  price               numeric(12,2),
  compare_at_price    numeric(12,2),
  inventory_quantity  integer,
  position            integer,
  created_at          timestamptz,
  updated_at          timestamptz,
  synced_at           timestamptz not null default now()
);

-- Added after the first release; see migrations/2026-08-12-inventory-tracked.sql
-- for the standalone statement to run against an existing database.
--
-- Nullable on purpose, and it must stay that way. Shopify reports
-- inventory_quantity 0 both for a genuine stockout and for a variant that does
-- not count stock at all (gift cards, made-to-order items). Without this flag
-- the two are indistinguishable, and anything downstream that sorts them apart
-- is guessing. Three states, all of them meaningful:
--   true  -- stock is counted, so 0 really does mean out of stock
--   false -- stock is not counted, so 0 means nothing and needs no reorder
--   NULL  -- not synced since this column existed. UNKNOWN, not false.
alter table public.product_variants
  add column if not exists inventory_tracked boolean;

comment on column public.product_variants.inventory_tracked is
  'Shopify inventoryItem.tracked. NULL means not yet synced -- unknown, not untracked. Only a variant with inventory_tracked = true and inventory_quantity = 0 is genuinely out of stock.';

create index if not exists product_variants_product_idx
  on public.product_variants (product_shopify_id);

-- ------------------------------------------------------------------ orders --
create table if not exists public.orders (
  id                   bigint      generated always as identity primary key,
  shopify_id           text        not null unique,    -- gid://shopify/Order/123
  name                 text,                           -- human label, e.g. "#1001"
  order_number         integer,

  -- Money. All amounts are in SHOP currency (Shopify's shopMoney), never
  -- presentment currency -- mixing the two silently corrupts revenue totals.
  currency             text        not null,
  subtotal_price       numeric(12,2),
  total_tax            numeric(12,2),
  total_shipping       numeric(12,2),
  total_discounts      numeric(12,2),
  total_price          numeric(12,2) not null,

  financial_status     text,                           -- PAID | PENDING | REFUNDED ...
  fulfillment_status   text,
  customer_shopify_id  text,                           -- opaque id only; no PII

  -- `test` marks orders created by Shopify's test payment gateway. A dev store
  -- is full of them, and counting them as revenue is the classic wrong number.
  test                 boolean     not null default false,

  created_at           timestamptz not null,
  processed_at         timestamptz,
  updated_at           timestamptz,
  cancelled_at         timestamptz,
  synced_at            timestamptz not null default now()
);

comment on column public.orders.test is
  'True for test-gateway orders. Excluded from reportable_orders so they never reach a revenue figure.';
comment on column public.orders.total_price is
  'Shop-currency order total. The single source for "revenue".';

create index if not exists orders_created_at_idx  on public.orders (created_at desc);
create index if not exists orders_customer_idx    on public.orders (customer_shopify_id);
create index if not exists orders_reportable_idx  on public.orders (created_at desc)
  where cancelled_at is null and test = false;

-- -------------------------------------------------------- order_line_items --
create table if not exists public.order_line_items (
  id                  bigint generated always as identity primary key,
  shopify_id          text        not null unique,
  order_shopify_id    text        not null references public.orders (shopify_id)
                                    on delete cascade,
  -- Not a foreign key on purpose: a line item can reference a product that was
  -- deleted from the catalogue after the sale. A FK would reject the order.
  product_shopify_id  text,
  variant_shopify_id  text,
  title               text,
  sku                 text,
  quantity            integer     not null default 0,
  unit_price          numeric(12,2),
  total_discount      numeric(12,2),
  synced_at           timestamptz not null default now()
);

create index if not exists order_line_items_order_idx
  on public.order_line_items (order_shopify_id);
create index if not exists order_line_items_product_idx
  on public.order_line_items (product_shopify_id);

-- --------------------------------------------------------------- sync_runs --
-- Observability. Lets the analyst answer "how fresh is this data?" truthfully
-- instead of implying the numbers are live.
create table if not exists public.sync_runs (
  id                bigint generated always as identity primary key,
  started_at        timestamptz not null default now(),
  finished_at       timestamptz,
  status            text        not null default 'running',  -- running|success|failed
  products_upserted integer     not null default 0,
  variants_upserted integer     not null default 0,
  orders_upserted   integer     not null default 0,
  line_items_upserted integer   not null default 0,
  error_message     text
);

-- Soft-delete bookkeeping. Only a full sync ever sets these, so a run with
-- `full_sync = false` and a non-zero delete count would be a bug.
alter table public.sync_runs add column if not exists full_sync boolean not null default false;
alter table public.sync_runs add column if not exists records_soft_deleted integer not null default 0;
alter table public.sync_runs add column if not exists records_restored integer not null default 0;

comment on column public.sync_runs.full_sync is
  'True when the run fetched everything. Only a full run may soft-delete, because an incremental run legitimately does not see most records.';

create index if not exists sync_runs_started_at_idx on public.sync_runs (started_at desc);

-- ============================================================================
--  Soft deletes
--
--  The sync is upsert-only, so without this a record deleted in Shopify would
--  live in the warehouse forever and "how many products do we have" would drift
--  away from reality.
--
--  Hard-deleting is not the answer: an order row is history, and its line items
--  are what past revenue was made of. So records are marked, not removed.
--  `deleted_at` means "Shopify no longer returns this", not "this never
--  happened" -- past revenue figures stay intact and reproducible.
--
--  Only a FULL sync may set this. An incremental sync legitimately does not see
--  most records, so applying the same rule there would mark the entire
--  catalogue deleted. See src/supabase.js softDeleteStale() and bin/sync.js.
-- ============================================================================

alter table public.products         add column if not exists deleted_at timestamptz;
alter table public.product_variants add column if not exists deleted_at timestamptz;
alter table public.orders           add column if not exists deleted_at timestamptz;
alter table public.order_line_items add column if not exists deleted_at timestamptz;

comment on column public.products.deleted_at is
  'Set by a full sync when Shopify stopped returning this record. NULL means live. Rows are never hard-deleted, so history stays reproducible.';
comment on column public.orders.deleted_at is
  'Set by a full sync when Shopify stopped returning this order. Distinct from cancelled_at, which is a Shopify business state.';

-- Partial indexes: every general query filters on `deleted_at is null`, so the
-- index only needs to cover live rows.
create index if not exists products_live_idx
  on public.products (created_at desc) where deleted_at is null;
create index if not exists product_variants_live_idx
  on public.product_variants (product_shopify_id) where deleted_at is null;
create index if not exists orders_live_idx
  on public.orders (created_at desc) where deleted_at is null;
create index if not exists order_line_items_live_idx
  on public.order_line_items (order_shopify_id) where deleted_at is null;

-- ============================================================================
--  Views -- the only place business definitions live
-- ============================================================================

-- CREATE OR REPLACE VIEW can only APPEND columns -- changing the shape of an
-- existing view fails with 42P16 ("cannot change name of view column"), because
-- Postgres reads a column inserted in the middle as a rename. Dropping first
-- makes this file re-runnable against a database built from an earlier version
-- of it. data_freshness depends on reportable_orders, so it goes first.
drop view if exists public.data_freshness;
drop view if exists public.reportable_orders;

-- The canonical order set. Anything that says "orders" or "revenue" reads this.
-- security_invoker: without it the view runs as its owner (postgres) and would
-- quietly bypass RLS on the tables underneath.
create or replace view public.reportable_orders
  with (security_invoker = on) as
  select *
  from public.orders
  where test = false
    and cancelled_at is null
    and deleted_at is null;

comment on view public.reportable_orders is
  'Canonical order set: excludes test-gateway and cancelled orders. Every count and revenue figure must read this view so answers cannot disagree.';

-- Data freshness, as one row. Backs the analyst''s "as of" line.
create or replace view public.data_freshness
  with (security_invoker = on) as
  select
    (select max(finished_at) from public.sync_runs where status = 'success')
      as last_successful_sync_at,
    (select count(*) from public.products where deleted_at is null)
      as product_count,
    (select count(*) from public.reportable_orders)   as reportable_order_count,
    (select max(created_at) from public.reportable_orders)
      as newest_order_created_at,
    -- New columns go on the END. Appending is the one shape change that
    -- CREATE OR REPLACE VIEW permits.
    (select count(*) from public.products where deleted_at is not null)
      as deleted_product_count;

-- ============================================================================
--  Row Level Security
--
--  service_role bypasses RLS entirely -- that is the sync job's write path.
--  anon gets SELECT only. The analyst agent reads through anon, so even a
--  compromised prompt cannot make it write, and the "read-only" guarantee is
--  enforced by the database rather than by instructions in a prompt.
-- ============================================================================

alter table public.products          enable row level security;
alter table public.product_variants  enable row level security;
alter table public.orders            enable row level security;
alter table public.order_line_items  enable row level security;
alter table public.sync_runs         enable row level security;

do $$
declare
  t text;
begin
  foreach t in array array[
    'products', 'product_variants', 'orders', 'order_line_items', 'sync_runs'
  ] loop
    execute format('drop policy if exists %I on public.%I', t || '_anon_read', t);
    execute format(
      'create policy %I on public.%I for select to anon, authenticated using (true)',
      t || '_anon_read', t
    );
  end loop;
end $$;

-- Views inherit the RLS of their underlying tables, but still need the grant.
grant select on public.reportable_orders to anon, authenticated;
grant select on public.data_freshness    to anon, authenticated;
