# Briefing

> **Status (2026-11-14).** `daily-briefing` is the canonical live workflow for both morning and evening slots. The legacy compatibility adapter was deleted, and the empty legacy `briefing_runs` archive table was dropped in migration 0171.

## The unit: open loops

The thing Alfred tracks is the **open loop** — anything across the connected integrations (email, calendar, GitHub, Slack, …) that needs the user or shapes their day. Briefings are not a feature that _summarizes inputs_; they are **renders of the open-loops model** at a moment in time:

- the **inbox** is the "now" render,
- the **morning slot** is the render at the start of the day,
- the **evening slot** is the render at its close.

Two consequences fall out of this framing:

- **Triage labels are immutable.** A thread's triage label stays as written — it was correct when written. Briefings do **read-only reconciliation at compose time**: if a PR merged on GitHub (silently, no email), the loop closed, so the briefing doesn't surface it — but it never rewrites the triage record.
- **No cross-source state machine yet.** Reconciliation happens at compose time, not continuously (see [Parked](#parked)).

**Source-availability contract (closure requires positive evidence).** Reconciliation is fail-safe toward surfacing. A loop is treated as closed **only** on a _positive authoritative signal_ (GitHub reports the PR merged; a Gmail thread shows a reply was sent). When the provider is unavailable — scope missing, integration not connected, API error, or a `null` contribution — the loop **stays live and is surfaced**. The composer is **forbidden from inferring closure**: gather computes loop status, the composer only renders it. Email signals may _open or sustain_ a loop, but their **absence never closes** one. (ADR-0048 decision D.) When an input is not `live`, the composer names the gap in one short clause and never calls the day clear on that basis.

The gather inputs and their provenance are in `packages/assistant/src/briefings/gather.ts` and `briefings/provenance.ts`. The loop verdicts come from `verifyLoops` (`packages/assistant/src/knowledge/loops.ts`, ADR-0120). The priority mail categories are `PRIORITY_CATEGORIES` in `gather.ts`.

## Form

A **small paragraph, under 6 sentences.** Not a list, not a digest. Still-live / urgent items collapse to **one summary sentence**, and that sentence is **omitted entirely when nothing is live** — no padding, no "you have no urgent items today." The email stays short and ends with a **`View full briefing`** link into the in-app detail surface.

## Two surfaces, two firing models

Morning and evening run on **deliberately different** firing models. This asymmetry is the point, not an inconsistency.

### Morning — orientation (discretionary)

- **Job:** what does my day look like before I start it. Forward-facing.
- **Window:** today + tomorrow.
- **Inputs:** calendar-anchored, folding in **recall** (a commitment or context from email/any integration, surfaced _because_ it connects to something concrete on today/tomorrow's calendar — never free-floating) and **still-live** action items (reconciled, one sentence).
- **Firing:** **discretionary.** A routine day with nothing to orient → **silent, no email.** But the judgment **errs toward sending** on ambiguity: an unnecessary 6-sentence email costs ten seconds, a wrongly-suppressed briefing costs the thing you missed. Silence is the expensive error, so it's reserved for genuinely-nothing days.
- **Mechanics:** compose-then-gate. A suppressed morning is a stored terminal row, so the in-app surface renders the quiet record from a real row, never a faked empty-state. Suppression is morning-only; evening always sends. (ADR-0048 decision C.)
- **Timing:** one shot, early, before the day starts. Nothing hourly, no re-pings.

### Evening — close (always fires)

- **Job:** close the day.
- **Content:** synthesis of what came in (loops that **closed** / still **open** — closure, _not_ a transcript of what the user watched happen all day) + any **meeting still left this evening** + optional **tomorrow-prep** (surfaced at night so the user can act while there's still time) + a **human leaving note**.
- **Firing:** **always fires** — closure is its job, and there's always something true to say. Content **degrades gracefully**: real substance when there is some, down to **weather + a personal sign-off** when there isn't (_"34°C in Delhi, clear sky. See you tomorrow, Yash."_). The weather changes daily, so the sign-off never decays into wallpaper.
- **Week note:** a week-level note ("brutal week — actually log off") rides along _occasionally_, keyed to real week intensity, not nightly.

## Day-aware framing, localized

Both surfaces read the **kind of day** before choosing their words: weekday vs weekend vs _the user's_ holidays. Holidays are **localized via the onboarding profile** (region/locale) — Thanksgiving means nothing in India. A Sunday still surfaces a genuinely-live urgent item, but **rephrased for downtime** ("nothing needs you today, but X landed if you want it") rather than narrated like a workday. Same facts, different voice.

## Channel

Email is the **push**; the in-app briefing is the **durable home** — a history to scroll back through, plus the silent-day escape hatch above. (ADR-0020: in-app surface is Replicache-synced, read-only.)

## Context signals

The contract is `@alfred/contracts/briefing-signals` (ADR-0083). All context signals are query-time views and must **never** be persisted as memory. Durable truth belongs in its owning domain or projection and may be cited as evidence; a presentation-layer signal kind does not decide durability. Generated prose invents no durable facts.

## Parked

Explicit non-goals for this iteration — each merits its own discussion:

- **Advance reminders** — commitments with a future date-of-impact, surfaced N days out, off-cadence (not tied to the morning/evening slots). A separate workflow.
- **Anomaly detection** — "you agreed to a meeting that isn't on the calendar yet." Highest magic, highest annoyance risk (a wrong nag burns trust fast) — deliberately deferred.
- **Continuous open-loops state machine** — webhook-driven reconciliation so the _inbox_ is also correct between briefings, not just at compose time. The right end-state; today is compose-time reconciliation only.
