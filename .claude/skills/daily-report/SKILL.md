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

One command builds the whole report and files a copy:

```
node bin/report.js --range=yesterday --pdf
```

**Run it from the project root**, not from this skill's directory. Every path in
this file — `bin/report.js`, `bin/query.js`, `npm run sync` — is relative to the
root of the repository, which is where `package.json` and `bin/` live. This
skill's own folder holds nothing but `SKILL.md`, so running the command there
fails with `Cannot find module ... bin\report.js`. If you see that error, you are
in the wrong directory; `cd` to the project root and run it again unchanged.

Print what it returns. It is finished Markdown, written to be read by someone
non-technical, and every figure in it came from a whitelisted database query.

## Where it saves

`--pdf` writes two files into `reports/`, named for the period the report
covers, not for today:

```
reports/2026-08-11.md
reports/2026-08-11.pdf
```

A span gets both ends — `reports/2026-08-01_2026-08-07.pdf`. Tell the person
where it landed; the paths are printed on stderr as `Saved reports\…`.

Naming by period is what makes re-running safe: yesterday's report is
`2026-08-11` whether you build it this morning or next week, so a second run
replaces that day's file instead of leaving two copies to choose between. Use
`--save` for Markdown only, and `--out-dir=` to file it somewhere else.

Add `--html` for `reports/<date>.html`. It is the same page the PDF is printed
from, needs nothing installed, and opens on any machine — reach for it when the
report has to travel somewhere you cannot assume a browser binary exists, such
as a Linux server or CI.

**If it says "PDF not written", the report still succeeded.** That message means
no Chromium was found to print with. The Markdown is on disk and the report
above it is complete, so do not re-run the report hoping for a different result.

**Then make the PDF the other way.** Convert the saved `reports/<date>.md` with
the **pdf** skill, writing it to `reports/<date>.pdf`. This is a normal second
route, not an emergency: `bin/report.js` needs a browser on the machine, you do
not, so on a Mac or a Linux box with no Chromium installed this is simply how
the PDF gets made.

Two things to say when you do:

- **Say which route produced it.** The layout is then yours rather than the
  report's own stylesheet, so two PDFs made this way need not match each other
  or the ones `--pdf` produces. Someone comparing last week's file to this one
  should know why they look different.
- **Change no figure, no wording, and no section.** You are converting a
  finished document, not rebuilding it. Every number, caveat and footer line
  goes across exactly as written — including the staleness warning if there is
  one. If the conversion would drop something, keep the `.md` and say so rather
  than shipping a PDF that is missing a caveat.

Prefer `--pdf` when it works: it is the report's own styling, it takes a couple
of seconds, and it comes out identical every time. `REPORT_PDF_BROWSER` pointed
at Edge or Chrome makes it work permanently. `--html` is the third option and
needs nothing at all.

## First, check today's sync

**Always do this before building the report.** The report reads a snapshot, so
a report built on yesterday's snapshot is yesterday's report wearing today's
date. Settle the period first — see "Which period" below — because whether the
snapshot is good enough depends on what you are reporting on.

```
node bin/query.js data_freshness
node bin/query.js ranges
```

The first returns `rows[0].last_successful_sync_at` as a UTC timestamp — or
`null`, with a `note`, if the freshness view could not be read. The second
returns the store's timezone and every named range resolved to UTC bounds:
`ranges.today.from` is midnight this morning, and `ranges.<range>.to` is the end
of whatever period you are about to report on. Two comparisons follow from
those:

| Sync time | What to do |
|---|---|
| missing, or before `ranges.today.from` | full sync first, then report |
| after the period's `to` | report, naming the sync |
| today but before the period's `to` | ask before reporting |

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

**If there is a sync from today, one more comparison decides whether to ask.**
A sync only matters if it is late enough to have seen the whole period being
reported. Compare it to the *end* of that period — `to` on the range you are
about to use, from the same `ranges` output:

**Sync is later than the period's `to` → just run the report.** Nothing that
happens now can change a period that had already closed when the sync ran, so
there is nothing to ask about. This is the ordinary morning case: the 06:00
scheduled sync closes over yesterday, and `--range=yesterday` ends at midnight.
Say which sync the figures come from and carry on:

> Reading the sync from today at 06:00 (America/Argentina/Buenos_Aires), which
> covers all of yesterday.

**The period runs past the sync → stop and ask.** Here the sync genuinely
cannot have seen everything: `--range=today`, `--range=this_week`, or any
report whose window is still open. Put the gap to the user in those terms:

> The last sync was today at 06:00 (America/Argentina/Buenos_Aires), so
> anything ordered in the last 3 hours is not in it yet. Run the report on
> what we have, or sync again first?

Wait for the answer. Run the report as-is if they say go ahead, or run the full
sync above first if they would rather have it complete. Only the person asking
knows whether the last few hours matter.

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
is never net. The low-stock section separates variants that are genuinely out of
stock from variants whose stock Shopify does not count — a split read from the
`inventory_tracked` flag, not worked out from the product names. Do not re-sort
those two groups or explain a zero yourself; whichever category a variant is in,
the flag put it there. If the flag has not been synced the report says so and
presents one list to check rather than a list to reorder — leave that wording
alone too. Both notes are in the output already; do not trim them for brevity,
because they are what stops the report misleading someone.

**Pass on the staleness warning.** If the data is more than a day old the report
opens with a "Heads up" block. Leave it at the top where it will be read. Anyone
acting on stale figures needs to know before the numbers, not after.

## What this cannot do

- **It cannot refresh the data itself.** `bin/report.js` only ever reads the
  synced snapshot. It writes files into `reports/` and nothing else — never the
  database, never Shopify. Freshness is handled before the report is built, by
  the sync check above, and the sync itself belongs to the **shopify-sync**
  skill.
- **It cannot compare periods.** There is no "up 12% on last week" in the
  output, and you should not work one out. Run the report twice for two periods
  and let the reader compare.
- **It cannot answer about customers, profit, refunds or marketing channels.**
  None of that is in the database.

For a single number rather than a whole report, use the **store-analyst** agent
instead.
