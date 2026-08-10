# Open questions for the assignment reviewers

The brief invites questions, so these are the decisions where I picked a
defensible default but the answer could reasonably go the other way. Each one
lists what I chose, why, and what it would cost to switch.

---

### 1. Shopify auth: custom app static token vs. Dev Dashboard OAuth

**Chosen:** a custom app installed on the dev store, authenticating with a static
Admin API token (`shpat_…`) in the `X-Shopify-Access-Token` header.

**Why:** no App URL, no redirect URL, no token-exchange step. For a single-store
internal sync it is the smallest correct thing.

**The tension:** since January 2026 Shopify creates new apps in the Dev Dashboard
with OAuth client credentials, so the static token is no longer the default path.
If you want to see the modern flow — or you are imagining this as a real
distributable app — I should switch.

**Cost to switch:** ~25 lines of token exchange in `src/shopify.js`. Nothing else
in the codebase changes.

---

### 2. What exactly counts as "revenue"?

**Chosen:** sum of `orders.total_price` (shop currency) over orders that are
neither test-gateway nor cancelled. Defined once, in the `reportable_orders`
view, so no two answers can disagree.

**Not currently handled:** refunds. A refunded order still contributes its full
total. Shopify exposes net figures via `netPaymentSet` / refund records.

**Question:** should revenue be gross (what was ordered) or net of refunds (what
was actually kept)? Also — should shipping and tax be inside or outside the
revenue figure? Finance teams usually want them out; store owners usually assume
they are in.

---

### 3. What does "this week" mean?

**Chosen:** calendar week, Monday-to-now, evaluated in `REPORT_TIMEZONE`.

**Question:** Monday-start or Sunday-start? And is "this week" the calendar week
or a rolling 7 days? These give different numbers on most days of the week, and
it is the kind of discrepancy that makes someone distrust the whole system.

---

### 4. How often should the sync run?

**Chosen:** on demand, via the `shopify-sync` skill, plus `--incremental` so
frequent runs stay cheap.

**Question:** do you want it scheduled (a cron / scheduled agent running the sync
before the daily report)? That is straightforward to add, but it changes the
freshness story — right now every answer states when the data was last synced,
which is honest but puts the burden on the user to sync first.

---

### 5. Orders older than 60 days

The Admin API only returns the last 60 days of orders unless the app holds the
`read_all_orders` scope, which has to be requested from Shopify.

**Question:** is a 60-day window acceptable for the demo, or do you want full
order history? On a fresh dev store this is moot, but it would matter in
production and I would rather name it than have it look like an oversight.

---

### 6. Deleted records never disappear

**Chosen:** the sync is upsert-only. Nothing is ever removed from Supabase.

**The consequence:** delete a product in Shopify and it lives on in the
warehouse forever, so "how many products do we have" drifts away from reality
over time. Same for cancelled-then-deleted orders.

**Why I left it:** every fix has a real cost. Hard-deleting rows destroys the
history that makes the warehouse useful. Soft-deleting (a `deleted_at` column
set when a full sync no longer sees a record) is the usual answer, but it is
only sound after a *full* sync — an incremental run legitimately does not see
most records, and would mark the entire catalogue deleted.

**Question:** do you want soft deletes on full syncs, or is upsert-only the
right trade for this system?

---

### 7. Orders without a customer

All three test orders came through with `customer_shopify_id = NULL`, because
orders created directly in the Shopify admin have no customer attached unless
one is chosen explicitly.

**The consequence:** anything about customers — repeat purchase rate, new vs
returning, orders per customer — cannot be answered from this data. The analyst
agent will say so rather than estimate, which is correct behaviour but worth
knowing before a demo.

**Question:** should the demo store have customers attached to orders? If
customer-level questions matter to you, I would want a few orders with real
customer records so the agent can be shown answering them truthfully.

---

### 8. Multi-currency

**Chosen:** all money is stored in **shop** currency (`shopMoney`), never
presentment currency, so totals are always addable.

**Question:** if the real store sells in multiple presentment currencies, do you
want presentment amounts retained alongside for per-market reporting? The schema
has room; I left it out to avoid implying a conversion policy I have not agreed
with you.
