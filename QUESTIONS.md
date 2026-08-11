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

### 3. What does "this week" mean? — Resolved

**Chosen:** Monday-start, and stops at today — never the rest of the calendar
week, which has not happened yet. So `this_week` runs from the most recent
Monday (inclusive) through today (inclusive), evaluated in `REPORT_TIMEZONE`.
Asked on a Monday, "this week" is just that one day. `last_week` is unaffected
and still means the full preceding Monday-to-Sunday.

This was already the documented behaviour (`store-analyst.md`, `README.md`)
but `src/dates.js` had implemented a fixed 7-day Monday-to-Sunday window
instead, which silently counted days that had not happened yet. Fixed in
`src/dates.js`'s `this_week` case; `test/dates.test.js` updated to match.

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

### 6. Deleted records — RESOLVED: soft delete on full syncs

**Was:** the sync was upsert-only, so a product deleted in Shopify lived on in
the warehouse forever and "how many products do we have" drifted away from
reality.

**Now implemented.** A record Shopify no longer returns gets `deleted_at` set
and disappears from every general query. The row itself is never removed, so
past revenue stays reproducible — a deleted product does not retroactively
change what last month's orders were made of.

Three constraints made this less trivial than it looks:

- **Only a full sync may delete.** An incremental run does not see most records,
  so the same rule there would mark the entire catalogue gone.
- **Only after the run succeeds.** A sync that failed halfway has an incomplete
  picture of what Shopify still holds.
- **A mass deletion is refused.** If over half a table would be marked deleted,
  the sync stops. A full sync that succeeds but comes back nearly empty — a
  revoked scope, a Shopify incident — is far more likely to be a broken sync
  than a real event, and it would send every figure silently to zero.
  `--allow-mass-delete` overrides it when the loss is genuine.

Records that reappear in Shopify are restored automatically, because every
upsert clears `deleted_at`.

**Still open — retention.** Soft-deleted rows accumulate forever. Do you want a
purge after some period (say, deleted for more than a year), or is keeping them
indefinitely correct for an audit trail?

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
