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

- **It cannot refresh the data.** The report reads the synced snapshot. If
  someone needs this minute's truth, `npm run sync` has to be run first, and
  that is a separate tool.
- **It cannot compare periods.** There is no "up 12% on last week" in the
  output, and you should not work one out. Run the report twice for two periods
  and let the reader compare.
- **It cannot answer about customers, profit, refunds or marketing channels.**
  None of that is in the database.

For a single number rather than a whole report, use the **store-analyst** agent
instead.
