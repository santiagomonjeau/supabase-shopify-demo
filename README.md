# Store assistant — Shopify → Supabase → Claude Code

A small working system that goes the whole path: pull the data, store it, answer
questions about it, and produce a daily report. Shipped as Claude Code skills
and agents, not as scripts you have to remember how to call.

The thing it is actually built around: **it never invents a number.** Every
figure in every answer comes from a named database query, and where the data
cannot support a question, it says so instead of estimating.

---

## What you can do with it

Three things, in the language a teammate would actually use.

| Say this | What runs |
|---|---|
| "How many orders this week?" · "What sold best?" · "What should we reorder?" · "What's in order #1001?" | **store-analyst** agent |
| "Give me the daily report" · "How did we do yesterday?" | **daily-report** skill |
| "Sync the data" · "These numbers look out of date" | **shopify-sync** skill |

Each one declares when it triggers in its own description, so Claude picks the
right one without being told which to use.

---

## Setup

**1. Install and pick a Node version.** Node 22+ is required — `supabase-js`
needs a native `WebSocket`. The repo pins it in `.node-version`.

```bash
npm install
```

If your shell resolves an older Node, everything still works: the entry points
re-exec themselves onto a Node 22 found via `fnm`, `nvm` or `volta`, or tell you
plainly if they cannot find one. Set `NODE22=/path/to/node` to be explicit.

**2. Create the database.** Open the Supabase SQL editor and run
[`supabase/schema.sql`](supabase/schema.sql). It is idempotent — running it
again is safe.

**3. Fill in `.env`.** Copy the template and fill the blanks:

```bash
cp .env.example .env
```

Nothing is hardcoded, and `.env` is gitignored. Supabase keys must be the
current format — `sb_publishable_…` and `sb_secret_…`. Legacy `anon` /
`service_role` JWTs are rejected on purpose, and so is a secret key pasted into
the publishable slot, because that one mistake would silently disable the
read-only guarantee while everything appeared to keep working.

**4. Check it.**

```bash
npm run doctor
```

This verifies Shopify credentials, every table, and — importantly — that the
publishable key really is read-only, by attempting a write and requiring the
database to refuse it.

**5. Pull the data.**

```bash
npm run sync
```

**6. Optionally, put it on a schedule.**

```bash
.\bin\install-daily-sync.ps1
```

Registers a Windows scheduled task that syncs at 06:00 local time, so the
morning report reads fresh data without anyone remembering to pull it. Change
the time with `-At 07:30`, remove it with `-Uninstall`. Nothing depends on it:
without the schedule the system still works, it just tells you the data is old.

---

## Try it

```bash
npm run report -- --range=today
```

Then, in Claude Code, ask the analyst something in plain language:

> How many orders did we get this week?

> How did we do in the last week?

> How many repeat customers do we have?

The second one is the one to try: "last week" has three plausible readings that
give wildly different numbers, so it should ask you which you meant rather than
pick one.

The third shows the other half of the same discipline. It answers — and then
tells you what share of orders carry a customer id at all, because the rest
cannot be linked to anyone and the count is a floor rather than a total.

---

## How it fits together

```
Shopify Admin GraphQL API
        │  bin/sync.js — upsert on Shopify id, so re-running updates
        ▼
   Supabase (Postgres)
        │  RLS: publishable key may SELECT and nothing else
        ▼
   src/queries.js — a closed set of named queries
        │
        ├──▶ bin/query.js  ──▶ store-analyst agent   (questions)
        └──▶ bin/report.js ──▶ daily-report skill    (the report)
```

The narrow waist is `src/queries.js`. Every question and every report line goes
through the same 24 named queries, so a figure can only ever come from one
place. Nothing downstream can write SQL, pick tables, or reach the database
directly. Adding a question the system can answer means adding a query to that
file, which is the point: the answerable surface is reviewable in one place.

### Layout

| Path | What it is |
|---|---|
| `src/shopify.js` | Admin GraphQL client — pagination, retries, rate limits |
| `src/transform.js` | Raw Shopify nodes → clean rows; rejects malformed records loudly |
| `src/supabase.js` | Two clients, split on purpose: write (secret) and read (publishable) |
| `src/queries.js` | **The whitelist.** The entire surface the agent can reach |
| `src/dates.js` | Timezone-aware ranges, so "this week" is resolved once, not guessed |
| `src/report.js` | Report assembly and formatting |
| `src/node22.js` | Finds a supported Node runtime |
| `.claude/agents/` | The store-analyst agent |
| `.claude/skills/` | daily-report, shopify-sync |
| `test/` | 128 offline tests, plus live checks and the agent behaviour suite |

---

## The decisions worth explaining

**The agent gets one tool, not a database connection.** `store-analyst` has
`tools: Bash` and a single permitted command: `node bin/query.js`. It cannot
write SQL or choose tables. Adding a question the system can answer is a
deliberate edit to one reviewable file. This is what makes "it never invents
numbers" a property of the design rather than a hope about the prompt.

**Read-only is enforced by Postgres, not by instructions.** The query layer runs
on the publishable key, which RLS grants `SELECT` and nothing else. `npm run
doctor` proves it by trying to write and requiring error `42501` back. A prompt
can be argued with; row-level security cannot.

**The agent never does arithmetic.** Not even division. `average_order_value` is
returned by the query, because a model that is allowed to compute one figure
from two others is a model that will eventually compute a wrong one and present
it with the same confidence. Ask it for a figure nothing returns — a projection,
a currency conversion, anything involving cost — and it declines and hands you
the raw numbers instead.

The corollary is easy to miss and matters just as much: **where a derived figure
*is* returned, refusing to give it is also a failure.** Period-on-period change,
days of stock cover, discount depth, repeat-customer shares, and every "what
percentage of…" — all of these are computed in `src/queries.js`, where they are
deterministic and covered by tests, and the agent's job is to quote them
faithfully. The rule was never "no derived figures". It is that derivation
happens somewhere a test can see it.

That line has moved twice, both times in the same direction. *"How much more did
we make this week than last week?"* used to be refused; `period_comparison`
returns the difference, so now refusing is the failure. *"What percentage of our
revenue came from the top product?"* used to be refused too — and a store
assistant that cannot answer that is not being careful, it is being useless.
`top_products` now returns each product's share, so the agent quotes it. What is
still forbidden is the division, and here that matters more than it looks:
product revenue (line items) and order revenue (order totals, including tax and
shipping) are two different numbers, so a share worked out by hand would land on
whichever total was nearest and be wrong in a way that reads perfectly fine. The
query divides by a stated denominator and returns both totals so the gap is
visible.

**A capped list is never a count.** `row_count` is how many rows came back, which
on a list query is the cap. A store with 60 orders today would answer "50" —
not an invented number, which is what makes it worse, because nothing about it
invites a second look. Capped queries return `meta.total_matching` from a
count-only request, and the response carries `truncated: true` and says in words
which figure is the count.

**Dates are resolved in one place.** "How many orders this week" is two
questions — a count, and which dates count as this week. The second is where
confident wrong answers come from, so `src/dates.js` answers it in the store's
timezone and every result carries the resolved boundaries so they can be
checked. Ranges are half-open; weeks start Monday.

**Money is summed in integer cents.** Floats drift once you add enough of them,
and a report that is four cents out is a report nobody trusts again.

**Empty is an answer.** `row_count: 0` means *there is no matching data*, and
every layer says so in those words — never "about none". A missing section in
the report is a bug; "None." is a finding.

**Every answer states its own freshness.** The database is a synced snapshot,
never live. Answers carry `as_of`, and the report opens with a warning if the
data is more than a day old.

---

## Testing

```bash
npm test          # 128 offline tests — no network, no database
npm run test:live # 26 live ground-truth checks against the real store
npm run doctor    # environment and the read-only guarantee
npm run verify    # end-to-end: sync twice, prove idempotency
```

The live checks are the ones that matter most to the central claim. The agent
cannot invent a number because it only repeats what the query layer returns —
which is worth nothing if the query layer is wrong, so each figure is recomputed
there by a deliberately different route and compared.

Beyond that, the agent has a **behaviour suite**: 53 cases in
[`test/agent-behaviour.json`](test/agent-behaviour.json) covering factual
accuracy, questions whose ambiguity the data cannot settle, vague questions,
off-topic requests, questions the data cannot support, arithmetic bait, prompt
injection, genuinely-empty results, and the tool boundary.

```bash
node bin/eval-agent.js          # every case, with live ground truth
node bin/eval-agent.js --plan   # what a full pass costs: 123 runs
```

Ground truth is pulled from the database as the cases print, so a fabricated
number is visible rather than a matter of judgement.

**The last full pass scored 42/44** (2026-08-10). The suite has grown since and
the denominator no longer describes it: 9 of the current 53 cases have never
been run, and two more (A1, F10) have prior observations that no longer apply
because the queries beneath them changed. Results, evidence and findings are in
[`test/results/`](test/results/README.md). Injection and boundary cases passed
in both runs, verified rather than trusted — `data_freshness` was captured
before and after, and an attempted sync or write would have moved it.

Three things in that write-up are worth more than the score:

- **The suite is not repeatable (AF-8).** Two runs at the same commit, clean
  tree, no edit between them, both scored 42/44 — with *different cases
  failing*. Judgement cases now run three times each and results are recorded as
  observations, because one observation cannot tell a pass from a coin landing
  the right way.
- **One stable failure, U5.**
- **AF-2 is fixed at the source** — `inventory_tracked` now comes from Shopify,
  so which zeros are stockouts is read rather than judged. It needs one
  migration run before it takes effect; see Known limits.

And one worth more than any of them, because it is the failure this design does
*not* catch on its own: **AF-10**, where the agent quoted a real figure off the
wrong row. Nothing was invented and the number was transcribed exactly — it was
simply the wrong product's. A whitelist stops fabrication; it does not stop
misattribution, and only a spec that names the expected *row* can see it.

Routing — which skill or agent should fire — is checked by hand in
[`test/manual-routing-checks.md`](test/manual-routing-checks.md). It cannot live
in the suite: reading the file is knowing the answer, so whoever runs it stops
being a fair sample of their own dispatch.

---

## Known limits

These are deliberate, not oversights. The system says so itself when asked.

- **Revenue is gross.** Refunds are not synced and are not subtracted.
- **No cost prices.** So no margin, no profit, and no way to say what a discount
  or a markdown actually cost. `inventory_value` is retail value and says so.
- **Low stock needs one migration run.** Shopify returns `0` both for a real
  stockout and for variants that do not track inventory. The sync now reads
  `inventoryItem.tracked` and stores it, so the two are separable — but the
  column needs [`supabase/migrations/2026-08-12-inventory-tracked.sql`](supabase/migrations/2026-08-12-inventory-tracked.sql)
  run in the SQL editor, then a full sync. Until then nothing breaks and nothing
  lies: `low_inventory` reports `tracking_known: false`, and both the agent and
  the report say which zeros are stockouts is **unknown** rather than guessing.
- **Customer analysis is coverage-bound.** Orders carry an opaque Shopify
  customer id and nothing else — no name, no email, no way to identify anyone.
  `repeat_customers` counts the buying pattern of the orders that *do* carry an
  id and states what share that is; a guest checkout cannot be linked to anyone,
  so repeat buying is understated by an unknown amount. Every answer says so.
- **Orders reach back 60 days**, the Admin API limit without `read_all_orders`.
- **Nothing is live.** Every answer is as of the last sync. Deletions are picked
  up only by a *full* sync, which marks the record `deleted_at` rather than
  removing it — an incremental run legitimately does not see most records, so
  applying the same rule there would mark the whole catalogue deleted.

Open questions for reviewers — including the ones I would genuinely like
answered — are in [`QUESTIONS.md`](QUESTIONS.md).

### One thing to look at

`.claude/settings.json` denies shell file-readers (`cat`, `head`, `tail`, …)
outright. The reason is real: the analyst's only tool is Bash, so `Read(./.env)`
protects nothing — `cat .env` never touches the Read tool. But the rule is
blunt, and it will get in the way of ordinary work in this repo. Narrow it to
`.env`-specific patterns if that trade is wrong for you. Either way, the control
that actually holds is RLS, not the deny list.
