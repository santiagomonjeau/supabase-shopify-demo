-- ============================================================================
--  Migration: soft deletes
--  Run once in the Supabase SQL Editor against an existing database.
--  Safe to re-run. A fresh database does not need this -- schema.sql covers it.
--
--  Why the views are dropped rather than replaced: CREATE OR REPLACE VIEW can
--  only APPEND columns. `data_freshness` gains a column in the middle, which
--  Postgres reads as renaming the existing column in that position and rejects
--  with 42P16. Dropping first is the only way to change a view's column shape.
-- ============================================================================

begin;

-- ---------------------------------------------------------- new columns ----

alter table public.products         add column if not exists deleted_at timestamptz;
alter table public.product_variants add column if not exists deleted_at timestamptz;
alter table public.orders           add column if not exists deleted_at timestamptz;
alter table public.order_line_items add column if not exists deleted_at timestamptz;

comment on column public.products.deleted_at is
  'Set by a full sync when Shopify stopped returning this record. NULL means live. Rows are never hard-deleted, so history stays reproducible.';
comment on column public.orders.deleted_at is
  'Set by a full sync when Shopify stopped returning this order. Distinct from cancelled_at, which is a Shopify business state.';

-- Soft-delete bookkeeping on the run log.
alter table public.sync_runs add column if not exists full_sync            boolean not null default false;
alter table public.sync_runs add column if not exists records_soft_deleted integer not null default 0;
alter table public.sync_runs add column if not exists records_restored     integer not null default 0;

comment on column public.sync_runs.full_sync is
  'True when the run fetched everything. Only a full run may soft-delete, because an incremental run legitimately does not see most records.';

-- -------------------------------------------------------------- indexes ----
-- Partial: every general query filters on `deleted_at is null`, so the index
-- only needs to cover live rows.

create index if not exists products_live_idx
  on public.products (created_at desc) where deleted_at is null;
create index if not exists product_variants_live_idx
  on public.product_variants (product_shopify_id) where deleted_at is null;
create index if not exists orders_live_idx
  on public.orders (created_at desc) where deleted_at is null;
create index if not exists order_line_items_live_idx
  on public.order_line_items (order_shopify_id) where deleted_at is null;

-- ---------------------------------------------------------------- views ----
-- data_freshness depends on reportable_orders, so it is dropped first and
-- recreated last.

drop view if exists public.data_freshness;
drop view if exists public.reportable_orders;

create view public.reportable_orders
  with (security_invoker = on) as
  select *
  from public.orders
  where test = false
    and cancelled_at is null
    and deleted_at is null;

comment on view public.reportable_orders is
  'Canonical order set: excludes test-gateway, cancelled and soft-deleted orders. Every count and revenue figure must read this view so answers cannot disagree.';

create view public.data_freshness
  with (security_invoker = on) as
  select
    (select max(finished_at) from public.sync_runs where status = 'success')
      as last_successful_sync_at,
    (select count(*) from public.products where deleted_at is null)
      as product_count,
    (select count(*) from public.reportable_orders)
      as reportable_order_count,
    (select max(created_at) from public.reportable_orders)
      as newest_order_created_at,
    -- Appended last on purpose: new columns go on the end so a future
    -- CREATE OR REPLACE does not hit 42P16 again.
    (select count(*) from public.products where deleted_at is not null)
      as deleted_product_count;

-- Dropping a view drops its grants, so they have to be reissued.
grant select on public.reportable_orders to anon, authenticated;
grant select on public.data_freshness    to anon, authenticated;

commit;

-- ---------------------------------------------------------------- check ----
-- Expect: four rows, all with a deleted_at column, and both views present.
select table_name, column_name
from information_schema.columns
where table_schema = 'public'
  and column_name = 'deleted_at'
order by table_name;
