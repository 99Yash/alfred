# Operations scripts

`apps/server/src/scripts` is the local/prod operator command module. It
intentionally contains entrypoints, not application modules. Scripts are for smoke
checks, prod repair, and manual activation. They are not regression proof.

## Script classes

| Folder      | Prefix / shape        | Use                                                                | Safety default                                                        |
| ----------- | --------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `smokes/`   | `smoke-*`             | End-to-end or integration smoke. Often needs real env/credentials. | May mutate local DB; read header before running against real mailbox. |
| `dry-runs/` | `dry-run-*`           | Read-only analysis or fixture replay.                              | No writes expected.                                                   |
| `probes/`   | `probe-*`             | Diagnostic latency/provider probe.                                 | Usually read-only or external-call only.                              |
| `qa/`       | `qa-*`                | Manual QA seed/helper.                                             | Local/dev preferred.                                                  |
| `ops/`      | `trigger-*-committed` | Enqueue a real run.                                                | Dry by default unless `--commit` is passed.                           |
| `ops/`      | `seed-*`              | Seed idempotent app data.                                          | Idempotent by design; still read header.                              |

No gate checks the prefixes. Three files do not follow them:
`apps/server/src/scripts/dry-runs/triage-classification-watch.ts`,
`apps/server/src/scripts/dry-runs/triage-prompt-replay.ts`, and
`apps/server/src/scripts/smokes/echo-with-approval.ts`. The `backfills/` and `repairs/`
folders left the tree on 2026-11-17.

A `*-committed` script is dry by default and writes only with `--commit`.

## Prod scripts and the Railway bill

Railway bills the memory of the server container by the minute. It does not bill builds
or your machine. A script that runs through `railway ssh` runs inside the server
container, so its whole burst is billed memory.

Run a DB-only prod script from your machine against `DATABASE_PUBLIC_URL`:

```bash
export DATABASE_URL="$(railway variable list --service Postgres --json | jq -r '.DATABASE_PUBLIC_URL')"
node apps/server/dist/scripts/<folder>/<script>.js --commit  # not billed
```

Use `railway ssh` only when the job must touch prod Redis or enqueue through BullMQ, and
keep such runs short.

## Rules

- Before a prod script: read its header, dry-run first, and confirm that
  `GMAIL_MAILBOX_WRITES_ENABLED` is what you intend.
- Never use `db:push` for prod ops; migrations only.

## Provider webhook subscriptions

The raw receipt tier (ADR-0097 item 9) keeps every verified delivery that an
active credential owns. It can keep only what the provider sends, so check
this list first when a kind stops arriving. GitHub is the exception to
send-everything: the App is subscribed only to the events Alfred consumes
(#1210), so a gap there is a subscription choice, not a code change. A future
gap on any other provider is a configuration change, not a code change.

Rules for the GitHub App page: do not change the callback URLs, and keep
"Redirect on update" on. A callback URL swap saves silently as a no-op.

### GitHub App `alfred-99yash` (pruned 2026-09-23; `check_suite` added 2026-11-26)

Subscribed only to the six events the `github` entry names
(`packages/contracts/src/event-triggers.ts`):

`issues`, `pull_request`, `pull_request_review`, `push`, `repository_dispatch`,
`check_suite`.

`check_suite` joined on 2026-11-26 (owner-run runbook of #1093/#1167): the App
holds Repository `Checks` read-only, the Check suite event is subscribed, and
the installation accepted the update. `meta` and `installation_target` are
deliberately unsubscribed; app-level deliveries name no installation and drop
silently (#1209). A delivery that names an installation no active credential
holds reports an `ingress.no_owner` warning.

Before 2026-11-26, no check-suite delivery could fold a `ci_target` row. So a
`[owner/repo] Run failed: <workflow> - <branch> (<sha>)` mail could not close when a
later run on the branch passed: the failed `deploy-production` run of commit 2c73512
stayed in three briefings. The live proof of the fix is the check suite of the
workflow_dispatch run 45829122662, which folded a `ci_target` row.

An event that needs a permission the App does not hold is not offered on the
page. Adding a permission asks the installation to approve it again.

### Sentry internal integrations `Alfred` and `Alfred Dev` in `yashs-projects` (webhooks off 2026-10-31)

Sentry connects only through its MCP server (ADR-0093, 2026-10-31 amendment),
so Alfred has no Sentry webhook route. Both internal integrations stay in the
organization with no webhook URL, no subscribed resources, and Alert Action
off. Do not turn a webhook back on: the route answers 404.

### Gmail push: Pub/Sub subscription `gmail-push-prod` (recreated 2026-09-06)

Project `vermithor-485206`, topic `projects/vermithor-485206/topics/gmail-push`.
The topic grants Pub/Sub Publisher to the Gmail push service account.

| setting        | value                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------- |
| Delivery type  | Push                                                                                        |
| Endpoint URL   | `https://api.alfred.beauty/webhooks/gmail`                                                  |
| Authentication | On, service account `gmail-push-pusher@vermithor-485206.iam.gserviceaccount.com`            |
| Audience       | `https://api.alfred.beauty/webhooks/gmail` (must equal `GOOGLE_PUBSUB_AUDIENCE` on Railway) |
| Retry policy   | Exponential backoff, 10 s to 600 s                                                          |
| Expiry period  | **Never expire**                                                                            |

Why "Never expire" matters. The first subscription of this name was created on
2026-05-20 with the console default, which deletes a subscription after 31 days
with no subscriber activity. The production database was emptied in July 2026.
With no credential there was no Gmail watch, no published message, and no push
delivery, so the subscription expired on its own about a month later. The GCP
audit log holds no DeleteSubscription entry, because the expiry is a system
action. From then until 2026-09-06 every Gmail sync ran as `reason=poll-fallback`
and a new email waited up to 10 minutes for a tag. If push stops again, check
this subscription first. A `gmail.poll_recent` line in the server log proves that
push is live: only the webhook enqueues that job.

A dead push subscription can leave workflow trigger readiness healthy while the
account row shows "Push stale", because the fallback sweep still delivers. This is a
known limit of the binary readiness model: to mark push failure unhealthy would defer
Gmail-triggered runs that the sweep can deliver.
