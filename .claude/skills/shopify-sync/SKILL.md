---
name: shopify-sync
description: >-
  Pulls the latest products and orders from Shopify into the Supabase database.
  Use this whenever someone asks to sync, refresh, update or re-pull the store
  data, says the numbers look out of date or are missing a recent order, or
  wants fresh figures before a report. Also use it when the store-analyst agent
  or the daily report says the data is stale. This is the ONLY thing that writes
  to the database — do not use it to answer questions about the store, and do
  not use it to change anything in Shopify itself, which it never does.
---

# Shopify sync

```
node bin/sync.js --incremental
```

That is the normal run: it pulls everything Shopify has changed since the last
successful sync. Use it unless there is a reason not to.

**Run it from the project root**, not from this skill's directory. Every path in
this file — `bin/sync.js`, `npm run doctor` — is relative to the root of the
repository, which is where `package.json` and `bin/` live. This skill's own
folder holds nothing but `SKILL.md`, so running the command there fails with
`Cannot find module ... bin\sync.js`. That error means you are in the wrong
directory, not that the sync is broken; `cd` to the project root and run it again
unchanged.

Re-running is always safe. Every write is an upsert keyed on the Shopify id, so
a second run updates the same rows instead of duplicating them. Nobody ever
needs to worry about running this "too many times".

## Which run to use

| Situation | Command |
|---|---|
| Normal refresh, "the data looks stale" | `node bin/sync.js --incremental` |
| First run, or the database looks wrong | `node bin/sync.js` (full) |
| Backfill from a known point | `node bin/sync.js --since=2026-08-01T00:00:00Z` |
| Check what *would* happen, write nothing | `node bin/sync.js --dry-run` |

Reach for the full sync when something is actually suspect — a record that
should exist doesn't, or counts look wrong. An incremental run only sees what
Shopify marks as changed, so it cannot repair a gap it never hears about. The
daily report also asks for a full run at the start of the day.

## Deletes

**Only a full sync deletes, and it never deletes for real.** After a full run
finishes cleanly, any record Shopify stopped returning is stamped with
`deleted_at`. It vanishes from normal queries but stays in the table, so past
orders and past revenue still add up the same way they did yesterday. A record
that reappears in a later sync is restored automatically.

An incremental or `--since=` run never deletes anything: it only sees what
Shopify says has changed, so "not returned" tells it nothing. Neither does
`--dry-run`, which writes nothing at all. A full run that fails partway also
skips deleting, because a half-finished run does not know what Shopify still
holds.

**If it refuses to delete, do not override it.** When more than half of a
table's live rows would be marked deleted at once, the sync stops with a message
naming the table and the counts. A full sync that succeeds but comes back nearly
empty is almost always a broken sync — a revoked scope, a Shopify incident —
rather than a real mass deletion. Report the refusal, say the database is
unchanged, and suggest checking the store and the app's scopes. `--allow-mass-delete`
exists for the case where the wipe is genuinely real, and it is the user's call
to make, not yours: never add that flag on your own initiative.

## Reading the result

It prints counts of products, variants, orders and line items written, then
"Sync complete." Report those numbers as given.

**Repeat the deletion lines.** A full run adds a per-table breakdown of what was
marked deleted, and a count of anything restored. Pass both on — a product
leaving the catalogue changes what later reports say, and someone should know it
happened rather than discover it as a number that quietly moved. When a full run
prints "nothing deleted", that is worth a word too: it means Shopify still has
every record the database holds.

**Rejected records matter.** If the output ends with "N record(s) could not be
cleaned and were skipped", say so plainly and repeat the reasons. Those records
are *not* in the database, so every later answer is missing them. It exits with
code 2 in that case, which is deliberate — a partial sync should not look like
a clean one.

**If it fails, say it failed.** The database still holds the previous sync's
data, which is now known to be stale. Do not present those older figures as
current, and do not guess at what the sync would have found.

## Afterwards

Once it finishes, the store-analyst agent and the daily report will pick up the
new data automatically — they read the same database and always state the sync
time they are working from. There is nothing else to run.

## What this cannot do

- **It never writes to Shopify.** The Shopify token is read-only in practice and
  this is a one-way pull. Nothing here can change a product, an order, or
  anything else in the store.
- **It never hard-deletes.** Records Shopify has dropped are marked deleted, not
  removed — see "Deletes" above. Nothing here can erase a row.
- **It only reaches back 60 days for orders**, which is the Shopify Admin API
  limit without the `read_all_orders` scope.

Needs `SHOPIFY_ADMIN_ACCESS_TOKEN` and `SUPABASE_SECRET_KEY` in `.env`. If
either is missing it stops before doing any work and says which one. Run
`npm run doctor` to check the whole environment at once.
