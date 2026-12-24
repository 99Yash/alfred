# The workflow class: one class, every workflow

Status: settled, 2026-11-17. The owner direction dated 2026-11-16 is from this page's first discussion; the direction dated 2026-11-14 is from the core-agent grill and the workflow-use research decisions; the owner word dated 2026-11-17 settles the two §4 mechanics.

Read first: [core-agent.md](./core-agent.md) (one runner, destination on the revision), [ADR-0017](../decisions/ADR-0017-skills-workflows-skills-are-markdown-workflows.md) (trigger + brief + optional step DAG), [ADR-0025](../decisions/ADR-0025-built-in-background-workflows.md) (built-ins in the same table), [ADR-0027](../decisions/ADR-0027-workflow-trigger-dispatch-generic-workflows.md) (occurrence dispatch), [workflows-v1.md](../plans/archive/workflows-v1.md) (draft → revision → activation), and [workflow-use-2026-11-14.md](../research/workflow-use-2026-11-14.md) (owner decisions on replay and the rewrite).

---

## 1. The job

**Every workflow of Alfred is one class: the built-in defaults (email triage, todos, morning briefing, evening recap, reply drafting, meeting prep), the implicit system workflows (memory extraction), and the user-authored ones. Who wrote the workflow is metadata on the row, not a different class.** Owner direction, 2026-11-16. This settles, at the level of representation, the sentence in [core-agent.md §1](./core-agent.md#1-the-job): "everything Alfred does is a workflow on one engine."

The worst error this page guards against is the drift core-agent.md names as worst error 4 — two loops doing the same job differently. Today there are two workflow realities sharing one table: built-ins run as code state machines with no definition attribution, user workflows run as briefs over immutable revisions. The class exists so that history, settings, and the runner see one thing.

## 2. The class: five parameters

A workflow is a row that names five things. Provenance is not one of them.

| Parameter | What it holds | Settled by |
| --- | --- | --- |
| Trigger | cron, an event source, or manual | ADR-0017, ADR-0027 |
| Definition artifact | brief prose, a code-referenced spine, or system prompts + gates | this page (below) |
| Engine | the one runner | core-agent.md §2 |
| Destination | fixed at save; an internal store is a legal destination | core-agent.md §3 |
| Approval floor | per external effect; follows from the destination, not the kind. A revision also lists the outward `system.*` capabilities that it uses | ADR-0069, ADR-0136 |

Rules:

- **The class does not force one artifact format.** Triage is a spine with code-owned guarantees (dedup keys, floors, priors); flattening it into prose would trade guarantees for uniformity — that is worst error 5 (the core and the edge swap places). The class holds a *reference* to the artifact; the artifact differs by kind.
- **An internal destination is a full member.** Memory extraction's destination is the claims store. Nothing about it needs a special case: it has a trigger, an artifact, the runner, a destination, and no approval floor because it has no external effects.
- **The runner is not the class.** The runner is what executes a row; chat turns are runs of the runner and not rows (no trigger, no user-visible definition). The code already draws this line: internal slugs start `__`, and the seeder gives them no row, except an implicit module (`implicit: true` in `registry.ts`: `__chat-memory-capture__`, owner 2026-12-11, and `memory-extraction`, owner 2026-12-24).

## 3. The three provenances

Under [personalization §3](./personalization.md#3-what-an-instruction-can-change), all three kinds accept Instructions within their purpose. An implicit workflow can give a subject more attention while its activation, schedule and checks remain under system control.

| Kind | Born | Activation | Settings |
| --- | --- | --- | --- |
| `builtin` (default) | authored in code, registered at boot, seeded per user at deploy | active at seed; the user may pause | shown, toggleable |
| `implicit` | authored in code like a built-in | system-owned; never paused, never user-toggled | never shown |
| `user` | chat draft | explicit high-risk approval card on an exact revision | shown, full control |

Two columns of metadata on the row carry this (`origin`, `activation`). Memory extraction is the proof the class is complete: it is a workflow whose only difference is metadata — and the owner's condition, 2026-11-16, is that it counts only **if it fits the definition completely**. It does: trigger (cron + events), artifact (extraction prompts behind deterministic gates, ADR-0079/0123), runner, internal destination, no external effects.

Memory extraction is implicit (owner, 2026-12-24), because it is how the app works. The declaration `implicit: true` of the module decides this, not the slug, so the row keeps its slug, its revisions and its runs. The sync and the run history do not give the row to the user, and the user cannot start it. Alfred keeps the row active: an upgrade makes a paused row active, and `workflows.tick` makes it active again before each dispatch.

## 4. The lifecycle

One lifecycle for every row; the kinds differ only in who acts at each step.

| Step | builtin | implicit | user |
| --- | --- | --- | --- |
| Born | seeded at deploy | seeded at deploy | chat draft (workflows-v1) |
| Definition change | next deploy seeds the new fields | next deploy | a new immutable revision; the published one keeps running |
| Activation | active at seed | always on | approval card on the exact revision |
| Run | trigger → one durable occurrence claim → runner → typed outcome | same | same |
| Pause | user toggle | never | user toggle |
| Retire | seeder archives the row (owner, 2026-12-11) | n/a | archive |

Settled, owner word 2026-11-17:

- **Every run names its definition.** A built-in revision is a code-referenced definition — its content hash is the registered module and prompt version, seeded at deploy like the row is today. This deletes the `revisionId: null` special case instead of adding a rule around it, and gives one History tab that does not care who wrote the workflow.
- **One dispatch path.** Every trigger — a webhook, a cron line, a chat draft — claims its occurrence through the ADR-0027 path. A module that owns its own tick today moves behind the trigger table; the trigger row, not module code, decides when a run happens.

How the dispatch path works for a cron module:

- **The morning briefing and the evening recap are two rows** (owner, 2026-12-22): `morning-briefing` and `evening-recap`, not one row with variants, because that gives more control over each. One definition makes both, with the slot as a parameter (`briefings/daily-briefing.ts`). They replace the one row `daily-briefing`, which is archived. Its runs can still finish, and the History of each new row shows the old runs of its slot.
- **The two briefings are default workflows, and the time is a parameter with a default** (owner, 2026-12-24). The user can set the time of each one. The module supplies the default hour, and the user's hour in settings replaces it.
- **The user's setting is the only on/off source.** The toggle in Settings > Features turns a briefing on and off. The module names that flag, and `syncModuleSchedules` copies it to the `status` of the row, together with the user's hour and the next run time. No other path can pause a built-in row. Each settings write makes the copy in its own transaction. `workflows.tick` makes it again for each due row, in the transaction that claims the run. If the settings cannot be read, that row starts no run and stays due. A repair pass each hour covers a write that did not make the copy.
- **A module supplies its own part through its definition.** The `cron` part of a registered workflow names the flag, the user's schedule, and a `start` function. `start` gives the brief and the input of the run, or starts no run. The tick holds no module slug.
- **A late module row starts one run, for its newest instant.** The module can refuse a late instant (the briefing rules are below). A user-authored workflow still replays each missed period, one for each tick.
- **A due instant counts only while its schedule is current.** When the user changes the hour or the zone, the due instant of the old schedule is dropped, and the new schedule starts from the time of the change.
- **A new built-in revision waits 10 minutes before its first scheduled run.** During a deploy, the previous server can still take a run from the queue, and it fails a run of a module that it does not know.
- **A new server takes the scheduled work over only when it is healthy.** It seeds the rows, writes the schedules and deletes a retired queue after its own `GET /health` passes. A deploy that fails before that leaves the previous server with its rows and its schedules.
- **A built-in slug belongs to the built-in.** If a user workflow holds the slug of a new built-in, the seeder gives the user workflow a free slug (`evening-recap-2`) and moves its runs with it. The two workflows keep their identities.

When a scheduled briefing can start. The owner said on 2026-12-24 that a briefing that is not on time is an issue, because it can be abused. On the same day the owner chose the limit of 3 hours:

- **A morning briefing does not start 3 hours or more after its scheduled time** (owner, 2026-12-24). A 07:00 briefing can start until 10:00. The next briefing covers the time window of a briefing that did not start.
- **A morning briefing does not start at or after the evening hour of its local day.** This is a second limit, for an evening hour that is less than 3 hours after the morning hour. The evening hour in settings counts also when the evening recap is off. If the evening hour is not later than the morning hour, this limit does not apply, because the morning briefing could then never start.
- **An evening recap can start until the end of its local day.** No briefing starts for a past day.
- **One slot delivers at most one scheduled briefing for one local day.** The user can change the hour, the zone or the toggle at any time, and each change can make a new instant on the same day. The instant starts no run if the briefing of that day is sent or suppressed, or if a run for it has not ended. Only a day whose run ended with no delivery gets another run.
- **A run that the user asks for is not under these rules.**

## 5. What the model owns, and what code owns

| Question | Owner |
| --- | --- |
| Judgment inside a run, at the edges of the spine | Model |
| That every run is attributable to one definition | Code |
| That an implicit workflow has no toggle and no pause | Code |
| That settings shows what the user controls and hides what they do not | Code |
| That a run posts only to its destination, fixed at save | Code (core-agent.md §6) |
| That a background run uses only the outward capabilities its revision lists, and proposes after third-party content | Code (ADR-0136 decision 2) |
| Which user workflows exist | Model proposes, the user approves (workflows-v1) |

## 6. What the builder owes the owner

Owner direction, 2026-11-16: the owner reads the theory of the software, not the code; the theory pages are the owner's window into it. A mechanism whose purpose is not visible from its name — above all security and credential handling: gateway tokens, webhook verification, allowlists, redaction — carries a comment at its owner file that names the threat it prevents and gives one concrete example of the failure it stops. The comment is for the owner reading a pointed file, not for the reviewer. This page records the expectation; the per-area reference docs hold it for their areas when they next change.

## 7. Not in this class

- **Chat turns** are runs of the runner, not workflows: no trigger, no user-visible definition. core-agent.md owns them.
- **Plumbing jobs** — a dedup sweep, a sender extraction, a recovery navigation — have no trigger a person could name and no destination a person could name. They are jobs, not workflows. The line: *if it has a trigger and a destination a person could name, it is a workflow; otherwise it is a job.*

## 8. Theory state and code state

| Part | Theory | Code | The gap today |
| --- | --- | --- | --- |
| One class, five parameters, provenance as metadata | Settled as direction (owner, 2026-11-16) | Not built | Two execution realities behind one table |
| Implicit workflows in the class, no toggle | Settled (owner, 2026-11-16, conditional on fitting completely; memory extraction, 2026-12-24) | Built | — |
| Built-in and implicit runs name their definition (code-hash revisions) | Settled (owner, 2026-11-17) | Partly | The seeder writes a revision for each seeded row. Its hash covers the module slug, its `definitionVersion`, its prompt constants, its step ids, and the seeded fields (owner, 2026-12-11). `pnpm check:builtin-revisions` fails when the hash changes and the version does not. A run of a seeded row names its revision. A retired built-in is archived, so its runs keep their revisions (owner, 2026-12-11). `__chat-memory-capture__` and `memory-extraction` are implicit and seeded, so their runs name a revision (owner, 2026-12-11 and 2026-12-24). Open: the `NOT VALID` CHECK on `agent_runs.workflow_revision_id` |
| One dispatch path for every trigger | Settled (owner, 2026-11-17; two briefing rows, 2026-12-22) | Partly | `workflows.tick` is the only cron dispatch, and no module owns a tick (§4). The event triggers of `memory-extraction`, `reply-drafting` and `learn-skill` still start their runs from module code, with the published revision of the row |
| The user lifecycle (draft → revision → activation → run) | Settled (workflows-v1) | Built | — |
| The runner and the destination on the revision | Settled (core-agent.md) | Not built | Code Mode is built (#535); no blocker remains |

## 9. Order of work

The owner made workflows and the harness the first focus on 2026-12-02. What every run stands on — default context, the gather, run memory, refusals, and the trigger family (schedules, typed conditions, the state-change event) — is in [harness.md](./harness.md). The order follows core-agent.md §8 and harness.md §11. The joined order of work, with the run surface and memory, is in [harness.md §11](./harness.md#11-order-of-work) (decision 27, 2026-12-07):

1. **Code Mode (#535)** — the read path; built (ADR-0124, default on).
2. **The runner** — with the destination on the revision.
3. **The workflow class mechanics** — built-in and implicit revisions close `revisionId: null`; the trigger table absorbs the module-owned ticks (built, 2026-12-22); `origin`/`activation` metadata lands with the settings surface. This is the rewrite that closes the MCP activation gap (owner, 2026-11-14), and the workflow-use decisions carry over unchanged: on deviation, fall back to the boss harness; a compiled revision gets a fresh approval card; a workflow may use every connection the user has, under the approval rules that already exist.
4. **The settings surface** — three provenances render from metadata; implicit rows never appear.

## 10. Not settled

- **Do chat-visible workflow kinds need names?** The settings page may say "Alfred's workflows" and "Yours" instead of exposing `builtin`/`user`. A wording question, parked until the surface is built.
- **Implicit slugs in the seeded set.** Settled (owner, 2026-12-11): an implicit module gets a seeded row, starting with `__chat-memory-capture__`. A public slug can also be implicit (§3). A retired built-in is archived, not deleted.
