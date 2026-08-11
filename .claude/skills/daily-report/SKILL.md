---
name: daily-report
description: >-
  Produces the store's daily report — new orders, revenue, what sold, new
  products and low stock — from the synced Supabase database. Use this whenever
  someone asks for the daily report, the morning numbers, a summary of the day,
  "how did we do yesterday", a weekly or monthly write-up, or a report for a
  specific date or date range. Also use it when someone wants the report posted,
  pasted or saved somewhere. Do NOT use it for a single figure ("how many orders
  today?") — that is the store-analyst agent's job — and do NOT use it to fetch
  anything live from Shopify or to change data.
---

# Daily report

One command builds the whole report:

```
node bin/report.js --range=yesterday
```

**Run it from the project root**, not from this skill's directory. Every path in
this file — `bin/report.js`, `bin/query.js`, `npm run sync` — is relative to the
root of the repository, which is where `package.json` and `bin/` live. This
skill's own folder holds nothing but `SKILL.md`, so running the command there
fails with `Cannot find module ... bin\report.js`. If you see that error, you are
in the wrong directory; `cd` to the project root and run it again unchanged.

Print what it returns. It is finished Markdown, written to be read by someone
non-technical, and every figure in it came from a whitelisted database query.

## First, check today's sync

**Always do this before building the report.** The report reads a snapshot, so
a report built on yesterday's snapshot is yesterday's report wearing today's
date.

```
node bin/query.js data_freshness
node bin/query.js ranges
```

The first returns `rows[0].last_successful_sync_at` as a UTC timestamp — or
`null`, with a `note`, if the freshness view could not be read. The second
returns the store's timezone and what `today` resolves to — `ranges.today.from`
is midnight this morning in that timezone, expressed in UTC. Compare the two:

**If `last_successful_sync_at` is missing, or earlier than `ranges.today.from`,
there has been no sync today.** Run a **full** sync before the report, using the
**shopify-sync** skill:

```
node bin/sync.js
```

Full, not `--incremental`: the report is the one place where a silently missed
record becomes a number someone acts on, so start the day from everything
Shopify has rather than from what it says has changed. Say that you are syncing
first and why. If the sync fails or skips records, follow the shopify-sync
skill's rules — report it, and do not present the older figures as current.

**If `last_successful_sync_at` falls on today, stop and ask.** Convert it to the
store's timezone and put the question to the user, for example:

> The last sync was today at 08:14 (America/Argentina/Buenos_Aires). Shall I
> run the daily report on that data, or sync again first?

Wait for the answer. Run the report on the existing data if they say go ahead,
or run the full sync above first if they would rather have it fresh. This is the
one question worth pausing for — a same-day sync is usually good enough, but
only the person asking knows whether an order from the last hour matters.

Do not ask this twice in a conversation. Once they have answered, the answer
stands for any further reports in the same session unless the day rolls over.

## Which period

Default to `--range=yesterday` when someone asks for "the daily report" or "the
morning numbers" without saying more. A morning report covers the day that
finished, not the few hours of the current one.

If they mean something else, pass it through:

| They say | Use |
|---|---|
| "today so far", "how are we doing" | `--range=today` |
| "the daily report", "this morning" | `--range=yesterday` |
| "this week", "the week so far" | `--range=this_week` |
| "last week" | `--range=last_week` |
| "the last 7 days" | `--range=last_7_days` |
| "this month" / "last month" | `--range=this_month` / `--range=last_month` |
| a specific date | `--from=2026-08-03 --to=2026-08-03` |
| a span of dates | `--from=2026-08-01 --to=2026-08-07` |

`--from`/`--to` are inclusive of both ends. Weeks start Monday. Run
`node bin/query.js ranges` to see exactly what a named range resolves to.

**If the period is genuinely ambiguous, ask.** "Last week" in particular has
three plausible readings that give different numbers. One short question costs
less than a wrong report.

Add `--json` only when the figures are being fed to something else. For a person,
use the Markdown.

## The rules

**Print the report as it comes.** Do not re-word the headline, recalculate a
total, or add a figure that is not in the output. If you want to add a sentence
of context, put it after the report and make clear it is yours.

**Never patch a gap.** If the command fails, say the report could not be
generated and show the error. A report with an invented number in it is worse
than no report — it will be believed.

**Keep the caveats attached.** Revenue is gross: refunds are not synced, so it
is never net. The low-stock list mixes real stockouts with variants that simply
do not track inventory, such as gift cards. Both notes are in the output
already; do not trim them for brevity, because they are what stops the report
misleading someone.

**Pass on the staleness warning.** If the data is more than a day old the report
opens with a "Heads up" block. Leave it at the top where it will be read. Anyone
acting on stale figures needs to know before the numbers, not after.

## What this cannot do

- **It cannot refresh the data itself.** `bin/report.js` only reads the synced
  snapshot; nothing in it writes. Freshness is handled before the report is
  built, by the sync check above, and the sync itself belongs to the
  **shopify-sync** skill.
- **It cannot compare periods.** There is no "up 12% on last week" in the
  output, and you should not work one out. Run the report twice for two periods
  and let the reader compare.
- **It cannot answer about customers, profit, refunds or marketing channels.**
  None of that is in the database.

For a single number rather than a whole report, use the **store-analyst** agent
instead.
