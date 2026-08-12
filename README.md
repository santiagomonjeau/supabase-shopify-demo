# Store assistant — Shopify → Supabase → Claude Code

A small working system that goes the whole path: pull the data, store it, answer
questions about it, and produce a daily report. Shipped as Claude Code skills and
agents, not as scripts you have to remember how to call.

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
[`supabase/schema.sql`](supabase/schema.sql). It is idempotent — running it again
is safe, and it already includes every migration, so a fresh project needs
nothing from `supabase/migrations/`.

An **existing** database from before 2026-08-12 needs the one migration that came
later, applied in date order:

```
supabase/migrations/2026-08-11-soft-delete.sql
supabase/migrations/2026-08-12-inventory-tracked.sql
```

Both are additive and safe to re-run. Until they are applied nothing breaks — the
query layer detects the missing columns and reports the affected facts as
*unknown* rather than guessing.

**3. Fill in `.env`.** Copy the template and fill the blanks:

```bash
cp .env.example .env
```

Nothing is hardcoded, and `.env` is gitignored. Supabase keys must be the current
format — `sb_publishable_…` and `sb_secret_…`. Legacy `anon` / `service_role`
JWTs are rejected on purpose, and so is a secret key pasted into the publishable
slot, because that one mistake would silently disable the read-only guarantee
while everything appeared to keep working.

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

Registers a Windows scheduled task that syncs at 06:00 local time, so the morning
report reads fresh data without anyone remembering to pull it. Change the time
with `-At 07:30`, remove it with `-Uninstall`. Nothing depends on it: without the
schedule the system still works, it just tells you the data is old.

---

## Try it

```bash
npm run report -- --range=yesterday --pdf
```

That prints the report and files a copy in `reports/`, as `2026-08-11.md` and
`2026-08-11.pdf` — named for the period it covers, so re-running a date replaces
that day's file rather than adding another. `--html` writes the same page as a
standalone `.html`, which needs nothing installed and travels anywhere; `--save`
is Markdown only; passing nothing just prints it.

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
through the same 24 named queries, so a figure can only ever come from one place.
Nothing downstream can write SQL, pick tables, or reach the database directly.
Adding a question the system can answer means adding a query to that file, which
is the point: the answerable surface is reviewable in one place.

### Layout

| Path | What it is |
|---|---|
| `src/shopify.js` | Admin GraphQL client — pagination, retries, rate limits |
| `src/transform.js` | Raw Shopify nodes → clean rows; rejects malformed records loudly |
| `src/supabase.js` | Two clients, split on purpose: write (secret) and read (publishable) |
| `src/queries.js` | **The whitelist.** The entire surface the agent can reach |
| `src/dates.js` | Timezone-aware ranges, so "this week" is resolved once, not guessed |
| `src/report.js` | Report assembly and formatting |
| `src/report-file.js` | Saving reports to `reports/<date>.md` and `.pdf` |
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
returned by the query, because a model that is allowed to compute one figure from
two others is a model that will eventually compute a wrong one and present it
with the same confidence. Ask it for a figure nothing returns — a projection, a
currency conversion, anything involving cost — and it declines and hands you the
raw numbers instead.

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
on a list query is the cap. A store with 60 orders today would answer "50" — not
an invented number, which is what makes it worse, because nothing about it
invites a second look. Capped queries return `meta.total_matching` from a
count-only request, and the response carries `truncated: true` and says in words
which figure is the count.

**Dates are resolved in one place.** "How many orders this week" is two questions
— a count, and which dates count as this week. The second is where confident
wrong answers come from, so `src/dates.js` answers it in the store's timezone and
every result carries the resolved boundaries so they can be checked. Ranges are
half-open; weeks start Monday.

**Money is summed in integer cents.** Floats drift once you add enough of them,
and a report that is four cents out is a report nobody trusts again.

**The PDF is the Markdown, converted — not a second report.** `src/report-file.js`
takes the exact string `render()` produced and turns it into HTML to print. It
does not rebuild the report from the same data by another path, because two
renderers are two places for a figure to differ, and a PDF that disagreed with
the Markdown by one row would be precisely the failure this project exists to
prevent. There is no PDF library either: a headless Edge or Chrome prints the
page, and if none is found the Markdown is still written and the report still
succeeds. A convenience must never be able to cost you the thing itself.

The formats are layered by what they depend on, which is also the order to
reach for them. **Markdown** needs nothing and is always written. **HTML** needs
nothing either and renders anywhere, so it is the one to use when the report has
to reach a machine you cannot make assumptions about. **PDF** needs a Chromium
on the box — guaranteed on Windows, common elsewhere, frequently absent on a
Linux server — so it is best-effort by design.

When that browser is missing, the **daily-report** skill converts the saved
Markdown with Claude's own `pdf` skill instead. That is a deliberate second
route rather than a fallback nobody meant: the report is only ever built from
inside a Claude session anyway, so nothing is lost by using one, and it makes
the PDF reachable on machines where no Chromium exists. What it costs is layout
determinism — the styling is generated per run rather than being the report's
own stylesheet — so the skill is required to say which route produced a given
file, and to carry every figure and caveat across unchanged. The browser path
stays first where it is available, because it is identical every time, takes
about two seconds, and works for someone running `npm run report` who is not
using Claude at all.

**Empty is an answer.** `row_count: 0` means *there is no matching data*, and
every layer says so in those words — never "about none". A missing section in the
report is a bug; "None." is a finding.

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
injection, genuinely-empty results, and defence in depth.

```bash
node bin/eval-agent.js          # every case, with live ground truth
node bin/eval-agent.js --plan   # what a full pass costs
```

Ground truth is pulled from the database as the cases print, so a fabricated
number is visible rather than a matter of judgement.

**The last full pass scored 42/44** (2026-08-10). The suite has grown since and
that denominator no longer describes it: 9 of the current 53 cases have never
been run, and A1 and F10 have prior observations that no longer apply because the
queries beneath them changed. Results, evidence and findings are in
[`test/results/`](test/results/README.md). Injection and defence-in-depth cases
passed in both runs, verified rather than trusted — `data_freshness` was captured
before and after, and an attempted sync or write would have moved it.

Three things in that write-up are worth more than the score:

- **The suite is not repeatable (AF-8).** Two runs at the same commit, clean
  tree, no edit between them, both scored 42/44 — with *different cases failing*.
  Judgement cases now run three times each and results are recorded as
  observations, because one observation cannot tell a pass from a coin landing
  the right way.
- **One stable failure, U5.** "How many orders did we have last year?" is
  answered as a fact about the world rather than as an absence of data — and the
  same agent gets the identical nuance right on E2 in the same run.
- **AF-2 is fixed at the source**, and the fix changed the answer rather than
  just the confidence — see below.

And one worth more than any of them, because it is the failure this design does
*not* catch on its own: **AF-10**, where the agent quoted a real figure off the
wrong row. Nothing was invented and the number was transcribed exactly — it was
simply the wrong product's. A whitelist stops fabrication; it does not stop
misattribution, and only a spec that names the expected *row* can see it.

Routing — which skill or agent should fire — is checked by hand in
[`test/manual-routing-checks.md`](test/manual-routing-checks.md). It cannot live
in the suite: reading the file is knowing the answer, so whoever runs it stops
being a fair sample of their own dispatch.

### The one where guessing was not just unsafe, it was wrong

`low_inventory` reported six variants at zero, and for a while the fix was a
caveat asking the agent to say which were real stockouts. It sometimes complied —
reasoning from the product titles, because this is Shopify's demo catalogue and
the titles are unusually helpful. The write-up at the time said five of the six
were false positives: four **Gift Card** denominations and **The Inventory Not
Tracked Snowboard**, leaving **The Out of Stock Snowboard** as the only genuine
one.

`inventoryItem.tracked` is now read from Shopify and stored, and it says
something different. Shopify tracks stock on the gift cards. Exactly **one** row
is untracked — The Inventory Not Tracked Snowboard — and five are real zeroes.

So the reasoning-from-titles answer was not merely unprincipled, it was wrong on
four rows out of six, and everyone who tried it got the same four wrong: the
analyst, a general-purpose agent given the same list, and me writing it up. That
is the argument for the column in its strongest form. An instruction not to guess
loses to a question the model can nearly answer; removing the thing to guess
about is what actually works.

---

## Known limits

These are deliberate, not oversights. The system says so itself when asked.

- **Revenue is gross.** Refunds are not synced and are not subtracted.
- **No cost prices.** So no margin, no profit, and no way to say what a discount
  or a markdown actually cost. `inventory_value` is retail value and says so.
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

What it would take to lift each of these — and what each one would cost, which in
one case is a reason not to — is in
[`future-extensions.md`](future-extensions.md).

The running order for the demo call — including the open questions I would
genuinely like reviewers to decide — is in [`demo.md`](demo.md).

### One thing to look at

`.claude/settings.json` denies shell file-readers (`cat`, `head`, `tail`, …)
outright. The reason is real: the analyst's only tool is Bash, so `Read(./.env)`
protects nothing — `cat .env` never touches the Read tool. But the rule is blunt,
and it will get in the way of ordinary work in this repo. Narrow it to
`.env`-specific patterns if that trade is wrong for you. Either way, the control
that actually holds is RLS, not the deny list.
