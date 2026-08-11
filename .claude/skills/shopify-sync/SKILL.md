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
Shopify marks as changed, so it cannot repair a gap it never hears about.

## Reading the result

It prints counts of products, variants, orders and line items written, then
"Sync complete." Report those numbers as given.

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
- **It cannot delete.** The sync is upsert-only, so a product deleted in Shopify
  stays in the database. That is a deliberate trade — see `QUESTIONS.md`.
- **It only reaches back 60 days for orders**, which is the Shopify Admin API
  limit without the `read_all_orders` scope.

Needs `SHOPIFY_ADMIN_ACCESS_TOKEN` and `SUPABASE_SECRET_KEY` in `.env`. If
either is missing it stops before doing any work and says which one. Run
`npm run doctor` to check the whole environment at once.
