# Runbook: activating the Gmail user-model kind projection

Terminology: see [`glossary.md`](./glossary.md).

**Epic:** #218 (evolving user-model spine). **Design:** [user-model-p1-gmail-shadow.md](../plans/user-model-p1-gmail-shadow.md) / ADR-0067.

This runbook gives the manual activation rules for the ADR-0067 Gmail kind projection. ADR-0127 moves triage and other direct readers to mail history. The automatic draft gate still uses the projection until the owner settles draft eligibility.

**The scripts are not in the tracked tree.** `backfill-gmail-observations-committed` and `project-user-model-gmail-shadow-committed` left it on 2026-11-17 (superseded-code ledger). They live in the gitignored `archive/scripts/backfills/`. To activate, restore a script to `apps/server/src/scripts/` and build it first. The lifecycle writers that the script calls are in `packages/assistant/src/knowledge/projection.ts` and `knowledge/gmail-projection-run.ts`.

## Rules

- **Never rotate `ENTITY_ID_NAMESPACE`.** Entity ids are content-addressed off it, so a change re-mints every entity id on the next replay. Back it up like an auth secret.
- **Activation needs the owner's explicit go-ahead.** It can change automatic draft eligibility for real mail.
- **Spot-check before activation.** In the committed run's `entity_profiles`: list addresses (with `List-Id` evidence) are `group`, never `person`; `noreply` and notification senders are `service`, never `person`; the top `person` profiles are humans; the account's own addresses have no profile.
- **Never re-run a completed version.** Completed runs are immutable, because cutover trusts their checksum. A classifier-logic change requires a bump of `--projection-version` and a manual re-validation + re-activation.
- **Rollback** is a pointer change on `active_projection_versions`: re-point `active_run_id` to a prior completed run, or delete the `(userId, 'user-model')` row. The preference `feature.internal.triage_sender_kind_projection = false` disables the consumer read and keeps the projection.

## Re-fold

The daily sweep in `packages/assistant/src/knowledge/refold.ts` re-folds only users that already have an active projection. It never does the first activation. When the recompute does not match the active checksum, the sweep blocks and logs `logic-drift`.

A Google connect or disconnect changes the fold's self-exclusion set, so it can trip the drift gate with frozen logic. That fails closed until a manual re-activation.

## Status

Gates 2 and 3 (observation count, header coverage) were validated at backfill time. Gates 7 and 8 (legacy coverage, reply plausibility) are deferred with the significance fold.
