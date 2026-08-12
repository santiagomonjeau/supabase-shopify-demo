# Future extensions

The [known limits](README.md#known-limits) say what this system cannot answer.
This says what closing each one would actually take, and what it would cost.

Every item here came from a real question the system declined rather than from a
wishlist. That is the order to work through them in: a limit nobody hits is not
worth the schema change.

---

## 1. Cost prices — margin and profit

**The question it unblocks:** *"What's our profit this month?"* Today the answer
is that no cost field exists anywhere in the schema, so there is nothing to
subtract from revenue. The system says so rather than presenting revenue as
profit, which is right, and also not what anyone wanted to hear.

**What it takes.** Shopify holds cost per item on the inventory item, not the
variant: `InventoryItem.unitCost { amount currencyCode }`. It needs the
`read_inventory` scope, which the app already requests for stock levels.

- `src/shopify.js` — add `unitCost` to the variant/inventory selection set
- `src/transform.js` — store it in integer cents, like every other money field
- `supabase/migrations/` — a nullable `unit_cost_cents` column on variants
- `src/queries.js` — a `product_margin` query, and a `cost` denominator on the
  revenue queries

**The part that needs care.** Cost is nullable and will be null for most of a
real catalogue. A margin figure computed over partial cost coverage is worse than
no margin figure, because it looks complete. Follow `repeat_customers`: return
the figure *and* the share of revenue whose cost is known, and let the answer
state its own coverage. Cost is also as-of-now, not as-of-sale — Shopify does not
version it — so historical margin drifts as prices change. Say that in the query
output, not in a comment.

**Do not** let this arrive as agent arithmetic. Revenue minus cost is exactly the
kind of division the design forbids downstream; it belongs in `src/queries.js`
where a test can see it.

---

## 2. Customer identity on orders

**The question it unblocks:** *"How many orders did Kariny Ruby place?"* Orders
carry an opaque `customer_shopify_id` and nothing else, so a name cannot be
resolved to a customer, and the honest answer is that it cannot be answered at
all. Guessing — picking whoever ordered most — would produce a real number
attached to the wrong person, which is [AF-10](test/results/README.md) in a new
costume.

**What it takes.** The order payload already exposes `customer { firstName
lastName email }`. Mechanically this is a smaller change than the cost one: a few
columns and a `customer_lookup` query keyed on name or email.

**The part that needs care — and why this is not obviously worth doing.** It
moves personal data into the local database. Right now this repo holds no PII at
all, which is a genuinely nice property to have by accident, and it stops being
true the moment this ships. That is a decision for whoever owns the store, not a
technical call:

- the synced database becomes subject to whatever data rules the store operates under
- `reports/` and any exported PDF could carry customer names out of the system
- guest checkouts still have no id, so lookups stay incomplete regardless

A middle option: sync email only, hashed, so *"is this the same buyer as order
#1004"* is answerable without storing anyone's name. It covers the repeat-customer
question, which is the one that actually recurs, and not the name lookup.

---

## 3. Refunds — net revenue

**The question it unblocks:** every revenue figure, quietly. Revenue is gross
today and says so, but "we made $4,064.55" and "we kept $4,064.55" are different
claims, and a refunded order currently reads as a sale forever.

**What it takes.** Refunds are their own nodes under an order
(`order.refunds { totalRefundedSet, createdAt }`), so it is a table rather than a
column. Then a `net_revenue` alongside the gross one — both, never a silent
replacement, because a revenue number that changes meaning between releases is
how a report stops being trusted.

**The part that needs care.** A refund is dated separately from its order. Whether
a refund lands in the period of the sale or the period of the refund is a real
choice with two defensible answers, and `src/dates.js` is where it should be made
once, visibly, rather than per-query.

---

## 4. Order history beyond 60 days

**The question it unblocks:** *"What percentage of revenue came from the top
product?"* — answerable today, but over whatever window happens to exist. On the
current data that window is about a day and a half, which makes "all time" a
label rather than a fact, and a single order at 44% of all revenue is a
statistic about nothing.

**What it takes.** Not code. `read_all_orders` is a scope Shopify grants on
request, with a stated reason, per app. Until it is granted the Admin API simply
will not return older orders, and no amount of syncing changes that.

**The part that needs care.** Once history is deep, `all_time` becomes an
expensive default that queries currently reach for freely. Worth revisiting the
capped-list handling at the same time — `meta.total_matching` already exists, so
the machinery is there.

---

## 5. Variant-level catalogue counts

**The question it unblocks:** *"How many products do we have?"* answers 17 —
products, including one draft and one archived. It cannot say how many variants
that is, because `product_catalog` returns no variant count, even though variant
rows are synced and inventory is summed across them.

The smallest item here by far: a count in an existing query. Worth doing because
"how many products" and "how many things can be bought" are different questions
that people ask with the same words, and the answer should be able to distinguish
them rather than pick one.

---

## Not data — the suite

Two findings in [`test/results/`](test/results/README.md) are load-bearing for
anything above:

- **AF-10** — a real figure quoted off the wrong row. A whitelist prevents
  fabrication and does nothing about misattribution. Any new query added for the
  items above needs behaviour cases that name the expected *row*, not just the
  expected number, or it ships with this class of failure undetected.
- **U5** — *"how many orders last year?"* answered as a fact about the world
  instead of an absence of data. Item 4 makes this question legitimately
  answerable, which changes the case rather than fixing it. Update the spec in
  the same commit as the scope change, or the suite will start scoring a correct
  answer as a failure.

The suite also has 9 cases that have never been run, and a denominator (42/44)
that no longer describes it. That is worth clearing before adding cases for new
queries, not after.
