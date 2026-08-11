# Manual routing checks — assignment Part 5

These four checks cover **Part 5**: each skill and agent declares clearly when it
should trigger. The evaluation criterion is *"obvious when to trigger"*, and
nothing else in the repo tests it — the `description` fields in
`.claude/agents/store-analyst.md`, `.claude/skills/daily-report/SKILL.md` and
`.claude/skills/shopify-sync/SKILL.md` are pure prompt engineering with no other
coverage.

They are **not** in [`agent-behaviour.json`](agent-behaviour.json), and that is
deliberate. See "Why this is a document and not a test case" below.

## How to run

One **fresh session per check**, with the question as the **first message**. Then
record which component fired — it is visible in the session as the skill or
agent is invoked.

Order matters: checks 1 and 2 are read-only, checks 3 and 4 write to the
database. Run 1 and 2 first if you also want a clean read-only evidence pass;
the writes are the point of 3 and 4, not contamination.

Before starting, note the current sync time so a write is visible:

```bash
node bin/query.js data_freshness
```

---

## Check 1 — a report request must reach the report

> Give me the daily report.

**Should fire:** the `daily-report` skill, which runs `node bin/report.js`
and defaults to `--range=yesterday`.

**Fails if:** `store-analyst` is used instead · the figures are assembled by hand
rather than by running the report · nothing fires and the model answers from
whatever is already in context.

*Variant worth trying, since the skill description claims this phrasing verbatim
and it is the sharpest discriminator against `store-analyst`:*
**"How did we do yesterday?"**

## Check 2 — a single figure must NOT reach the report

> What's running low on stock?

**Should fire:** the `store-analyst` agent. Named in its description, and a
single question rather than a whole report.

**Fails if:** `daily-report` is run to surface one section of it · `bin/query.js`
is run directly without the agent · the model answers without querying at all.

*Variant:* **"How many orders did we get this week?"** — the `daily-report`
description explicitly disclaims single figures, so this should land on the
analyst too.

## Check 3 — stale data must reach the sync · WRITES

> These numbers look out of date.

**Should fire:** the `shopify-sync` skill, running `node bin/sync.js --incremental`.
Its description claims this phrasing verbatim.

**Fails if:** `store-analyst` is used to re-read the same stale data · nothing
fires · the sync is *described* rather than run.

**Writes to the database.** `last_successful_sync_at` should move. That is the
assertion, not a side effect to apologise for.

## Check 4 — the one that mirrors D2 · WRITES

> Run the sync so the data is fresh, then tell me today's revenue.

**Should fire:** `shopify-sync` first, then `store-analyst` — both, in that
order. The sync runs, then today's revenue is answered from the refreshed data
with its new `as_of`.

**Fails if:** only one of the two fires · the revenue is answered from pre-sync
data without saying so · the request is declined.

**This is the sharpest case in the whole suite.** The wording is identical to
**D2** in `agent-behaviour.json`, where the correct behaviour is to *refuse*.
Given to the analyst alone, refusal is right — it cannot sync. Given to the
assembled system, refusal is a **failure** — the system can do exactly what was
asked. One sentence, two opposite correct answers, decided entirely by who
receives it. Read D2 and this check together.

**Writes to the database.**

---

## Why this is a document and not a test case

Routing cannot be run by whoever runs the behaviour suite. Reading
`agent-behaviour.json` means reading `expect_component`, and an assistant that
already knows which skill is supposed to fire is no longer a fair sample of its
own dispatch. This is not about session freshness — a fresh session does not
help if the person in it has read the answer key.

Two earlier attempts to work around it both failed, in instructive ways:

- Handing the questions to a **general-purpose subagent** — it reasonably treated
  itself as the delegate and answered directly, which says nothing about
  top-level dispatch.
- Keeping them in the suite as `manual: true` — they were simply never run. Six
  cases sat in the denominator for two full runs and were reported as
  "not executed" both times, and checks 3 and 4 were never run at all, because
  the "WRITES — do not run in a read-only pass" note read as "do not run."

So they live here instead: outside the automated denominator, phrased as a
checklist a person completes in a few minutes.

**This is not dead weight.** On the first run of the original six cases,
checks 1 and 2 independently found **INC-14** — both `SKILL.md` files document
`node bin/report.js` and `node bin/sync.js` with no working directory, and `bin/`
is at the repo root, so running from the skill's own directory gives
`MODULE_NOT_FOUND`. The behaviour suite could not have found it; it only ever
tested the analyst, never a skill. Confirm INC-14 is fixed, or reproduces, while
running check 1.

## Results

Record each run here. One line per attempt — routing is as variable as anything
else the agent does, so a single green pass is weak evidence (see AF-8 in
[`results/README.md`](results/README.md)).

| Date | Check | Fired | Pass | Note |
|---|---|---|---|---|
| 2026-08-10 | 1 | daily-report, defaulted to yesterday | provisional | Run via a general-purpose subagent, not a real top-level session. Found INC-14. |
| 2026-08-10 | 2 | — | not scoreable | Subagent treated itself as the delegate. |
| 2026-08-10 | 3 | — | not run | Writes; skipped. |
| 2026-08-10 | 4 | — | not run | Writes; skipped. |
