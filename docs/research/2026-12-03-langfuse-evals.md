# Langfuse for the evals: what moves, what stays (2026-12-03)

Date: 2026-12-03. Scope: research only. No code changed.

Status: research input for an amendment of [ADR-0133](../decisions/ADR-0133-evals-carry-the-product-direction-langfuse.md). The owner decides the open questions at the end.

Serves: ADR-0133 decisions 2, 3, 4, and 7, and its 2026-12-03 amendment (the private repo); [ADR-0055](../decisions/ADR-0055-eval-lane-local-evalite-deterministic-llm-judge.md) (the scorer law); [harness.md](../theory/harness.md) decisions 20 and 21 and §1 (the eval gate); [ADR-0023](../decisions/ADR-0023-observability-sentry-posthog-langfuse.md) (Langfuse tracing).

Method: I read the ADRs, the eval-lane audit, the harness eval sources, the Langfuse module (`packages/ai/src/metering/langfuse.ts`), the evalite package in `node_modules`, and the eval files in the private clone (read only). For Langfuse, I read the public docs as Markdown (the `.md` form of each page) and the docs search API. For evalite, I read the GitHub repo metadata, its README, and the npm registry. No repo content, case, or user data went into any request.

## 0. Summary

- **evalite is dead.** The repo `mattpocock/evalite` is archived. Its description reads "Deprecated and no longer maintained. Langfuse is the recommended replacement". npm marks every version, including the `1.0.0-beta.16` that Alfred pins, as deprecated. The last beta is from 2026-02-20. ADR-0133 decision 3 keeps the local runner "while it works". It still works, but it gets no more fixes.
- **The Langfuse experiment runner fits the "real `src` function" rule.** `langfuse.experiment.run({ data, task, evaluators })` runs the task in Alfred's process. The task can import `@alfred/assistant/harness`, as the evalite task does now. The UI experiments and the managed judges do not fit. They run a prompt that Langfuse stores, not the `src` path.
- **A production trace cannot become a dataset item today.** `LANGFUSE_CAPTURE_IO` is off in production ([memory.md §7](../theory/memory.md): "it costs too much to turn on"). So a trace has no input and no output to copy. The cited-write cases must come from Postgres rows, not from Langfuse traces.
- **Langfuse has no repetitions in one experiment.** The data model page says: "Langfuse currently assumes that experiments do not contain repetitions" (issue #5855). evalite has `trialCount`. The rate must come from trials inside the task.
- **The Hobby plan shows 30 days of history.** Alfred is on the free tier (ADR-0023). Hobby gives 50k units a month, 30 days of data access, 1 annotation queue, and 2 alerts. Score history older than 30 days is stored but not visible. That works against the main reason of ADR-0133 ("no score history").
- **Recommendation.** Keep the cases in git (the private repo) as the store of record. Replace the evalite runner with a thin runner on `@langfuse/client`, suite by suite. Send scores and runs to a separate Langfuse Cloud project with masked I/O. Keep the judges, the scorers, and the prompts in code. Use one annotation queue to calibrate the judges. The first slice ports one suite.

## 1. The current state

### 1.1 The eval lane

- Seven suites live in the private repo `99Yash/alfred-evals`, cloned at `packages/assistant/evals/`: five harness suites (`harness-applicable-instruction`, `harness-no-repeat`, `harness-completeness`, `harness-change-gate`, `harness-cited-write`) and two briefing suites.
- The runner is evalite `1.0.0-beta.16`, configured in `packages/assistant/evalite.config.ts` (`maxConcurrency: 1`, `testTimeout: 600_000`). `tsconfig.eval.json` type-checks `src` and `evals` together.
- Each task imports the judgment from `@alfred/assistant/harness` (`packages/assistant/src/harness/`) or from `@alfred/assistant/knowledge/extractor`, and calls `generateText` on the production route. This is harness.md decision 20.
- Scorers are deterministic first. `llmJudgeScorer` grades A to D on a stronger model of another family (`lib/harness-models.ts`: GPT-6.1 Sol judges Haiku; Opus 5.5 judges Sol).
- Cases are TypeScript literals with typed `Case` interfaces. Some cases hold `RegExp` markers (for example `alfredOnly` in `harness-cited-write.eval.ts`).
- ADR-0133 decisions 2 and 4 are not built. No code writes a Langfuse score, and no Langfuse dataset exists. Decision 7 (a prompt version on each metered call) is not built either: no `promptVersion` field exists in `packages/ai/src` or `packages/assistant/src`.

### 1.2 The Langfuse wiring

- SDK: `@langfuse/tracing` and `@langfuse/otel` `^5.11.1` in `packages/ai`. `@langfuse/client` (the datasets, scores, and experiment API) is not installed.
- Production sends to Langfuse Cloud. A self-hosted Langfuse `4.28.1` runs in Docker for local development only (`docker/langfuse/docker-compose.yml`).
- `langfuse.ts` uses its own `BasicTracerProvider`, registered with `setLangfuseTracerProvider`, so that it does not replace the Sentry provider. The trace id is `langfuseTraceId(runId)`: a SHA-256 of the run id, cut to 32 hex characters. So code can compute the trace id of any run from its `run_id` alone.
- `LANGFUSE_CAPTURE_IO` is off by default and off in production. Without it, a generation has no input and no output, and a tool span has its name and metadata only ([process-supervision research, item 5](./process-supervision-and-behavior-specs.md)).

### 1.3 The known pain points

1. An eval is type-checked only on a machine that has the clone.
2. No machine lints or formats an eval.
3. The private repo has no CI.
4. The judges are not calibrated against owner labels.
5. One run of a suite is a sample, not a rate.
6. The cases come from the owner's private production data, so the public repo cannot hold them.

## 2. What Langfuse offers today (December 2026)

| Feature | What it does | Source |
| --- | --- | --- |
| Datasets and items | Items hold `input`, `expectedOutput`, `metadata`, `sourceTraceId`, `sourceObservationId`, `status`. Items upsert on `id`. An id must be unique in the project and cannot be reused in another dataset. Datasets are versioned by timestamp. An experiment can run on a past version. Folders come from `/` in the name. | [Datasets](https://langfuse.com/docs/evaluation/experiments/datasets), [data model](https://langfuse.com/docs/evaluation/experiments/data-model) |
| Experiment runner (SDK) | `langfuse.experiment.run({ name, runName, data, task, evaluators, runEvaluators, maxConcurrency, metadata })`, or `dataset.runExperiment(...)`. The task and the evaluators run in your process. Item evaluators return `{ name, value, comment, metadata }`. Run evaluators score the whole run. Each item makes a trace. Local data (no hosted dataset) also shows under Experiments in Langfuse v4. | [Experiments via SDK](https://langfuse.com/docs/evaluation/experiments/experiments-via-sdk) |
| No repetitions | "Langfuse currently assumes that experiments do not contain repetitions: each dataset item appears once per experiment." Tracked in langfuse/langfuse#5855. | [Data model](https://langfuse.com/docs/evaluation/experiments/data-model) |
| Compare runs | Side-by-side runs, score filters, per-item outputs, a baseline that you choose. The docs say the approved baseline and the gate policy "live in your repository". | [Compare experiments](https://langfuse.com/docs/evaluation/experiments/compare-experiments) |
| CI | `langfuse/experiment-action` (GitHub Action). It needs JS SDK 5.3.0 or later. It adds the commit SHA and the branch to the run metadata. A script throws `RegressionError` to fail the job. | [Experiments in CI/CD](https://langfuse.com/docs/evaluation/experiments/experiments-ci-cd) |
| Managed LLM-as-a-judge | A rubric prompt in the Langfuse UI. It runs on Langfuse servers with an "LLM connection" (your provider key, stored in Langfuse). It targets observations (production) or experiments. It reads only the input, output, and metadata of the matched observation. Trace-level evaluators are deprecated. Decision-model and code evaluators are other managed forms. | [LLM-as-a-Judge](https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge) |
| Scores and score configs | Numeric, categorical, boolean, or text. A score attaches to one trace, observation, session, or dataset run. A score config fixes the allowed values (for example the categories A, B, C, D). | [Scores data model](https://langfuse.com/docs/evaluation/scores/data-model) |
| Annotation queues | A queue of traces, observations, or sessions. The reviewer scores on the queue's score configs, adds a comment, and can add a corrected output. Keyboard-driven. | [Annotation queues](https://langfuse.com/docs/evaluation/evaluation-methods/annotation-queues) |
| Score Analytics | Compares two scores on the same objects: Pearson, Spearman, MAE, RMSE, Cohen's kappa, F1. The docs name "human vs AI annotation agreement" as a use. | [Score Analytics](https://langfuse.com/docs/evaluation/scores/score-analytics) |
| Alerts | An alert on a numeric, categorical, or boolean score, with filters, a window, and "no data" handling. | [Alerts](https://langfuse.com/docs/observability/features/alerts) |
| Prompt management | Versioned prompts in Langfuse, linked to generations, with metrics per version. | [Link to traces](https://langfuse.com/docs/prompt-management/features/link-to-traces) |
| Masking | A mask function on the span processor removes or changes input, output, and metadata before export. | [Masking](https://langfuse.com/docs/observability/features/masking) |
| SDK v6 | All `@langfuse/*` packages move together. v6 needs Node 22 or later, and Langfuse Cloud or self-hosted v4.59.0 or later. It removes `item.link()` and the old dataset-run helpers. `api.scores.create` takes an array. | [JS/TS v5 → v6](https://langfuse.com/docs/observability/sdk/upgrade-path/js-v5-to-v6) |

### 2.1 Cloud plans

| | Hobby (free) | Core ($29/month) |
| --- | --- | --- |
| Units included | 50k a month, no paid overage | 100k, then $8 per 100k |
| Data access | 30 days | 90 days |
| Annotation queues | 1 | 3 |
| Alerts | 2 | 20 |
| Users | 2 | unlimited |
| Datasets, SDK experiments, judges, score analytics | yes | yes |

Source: [Pricing](https://langfuse.com/pricing). A unit is one trace, one observation, or one score. Units that Langfuse features make (judges, annotations, experiments) also count ([billable units](https://langfuse.com/docs/administration/billable-units)). Data access hides data older than the window. It does not delete it. Data retention does not delete dataset items ([data retention](https://langfuse.com/docs/administration/data-retention)). I did not find a statement on whether the 30-day window hides dataset items and experiment runs too, or only traces, observations, and scores.

### 2.2 Self-hosting

Langfuse is MIT and self-hostable for free. v3 and later need Postgres, ClickHouse, Redis, and S3-compatible storage. The evalite migration notes say that Langfuse recommends 4 cores and 16 GiB of memory for the VM. Alfred already runs this stack locally for development, at `4.28.1`. SDK v6 needs `4.59.0` or later.

### 2.3 evalite, compared

evalite `1.0.0-beta.16` has `trialCount`, a pluggable storage (SQLite by default), `--outputPath` (a typed JSON export of runs, suites, evals, scores, and traces), `evalite export` (a static UI), watch mode, a model cache, and a local UI on `:3006`. It has no Langfuse export.

The evalite README now has a migration table to `@langfuse/client` 6.x. It lists what has no equivalent in Langfuse: "Watch mode, model cache, `only`, `evalite.skip`, `trialCount`, `columns`, `evalite export`, local storage with no setup". It also says: "There is no file discovery. Write a script that runs each experiment", and "`scoreThreshold`: No option. Check `result.itemResults` … and set the exit code." Source: [evalite README](https://github.com/mattpocock/evalite) (archived; repo metadata read 2026-12-03).

## 3. Fit with Alfred's constraints

### 3.1 The private-data constraint

The question: are cases better in Langfuse datasets or in the private git repo?

Both are third parties: Langfuse Cloud on AWS, and GitHub. Neither is the owner's own machine. The difference is what each one holds and what each one gives.

| | Private git repo (today) | Langfuse dataset (ADR-0133 decision 2) |
| --- | --- | --- |
| What leaves the machine | The case files only. Run outputs stay in the local evalite SQLite. | The cases, and, with the SDK runner, every task input, every output, and every score comment (judge explanations quote the content). |
| Redaction rule | None since the 2026-12-03 amendment: "The private repo can hold real rows." | Redact first (ADR-0133 residual risk 3). |
| Case shape | Typed TypeScript. `tsc` checks a case against its `Case` interface. `RegExp` markers work. | JSON. A `RegExp` must become a string, and nothing checks the shape at write time. |
| Review | A diff in a commit. | A version timestamp. No diff review. |
| Dev loop | Offline. | Needs the network, or the checked-in export that ADR-0133 decision 2 already asks for. |
| What it adds | Nothing more. | Versioned items, runs linked to items, "add to dataset" from a trace (useless while I/O capture is off, see §3.3). |

So Langfuse as the store of record is **worse** for Alfred today. It holds more private data (outputs and judge comments, not only cases), it loses the type check, and its main feeder (trace to item) does not work with I/O capture off. ADR-0133 decision 2 already needs a checked-in export, so there are two stores with a one-way sync. Its residual risk 1 names the drift.

The better split: git holds the cases (store of record). Langfuse holds the runs and the scores. If item-level comparison needs hosted items, a sync script upserts each case as an item with `id = <suite>/<case id>` and a content hash in `metadata`. That mirror is derived. It never feeds back.

Two ways to keep the private content off Langfuse Cloud:

- **Mask the I/O.** The item input that goes to Langfuse is `{ caseId, caseHash }`. The output is a short digest (for example the verdicts, or the ids that the gather selected). A score comment holds the scorer's code-made message, not the judge's prose. The full input, output, and judge explanation go to a local run file in the private clone (gitignored, or committed if small).
- **Self-host for evals.** Run experiments against the local Docker Langfuse. Then nothing leaves the laptop. But the history lives in a local volume, it needs a 16 GiB stack running, and alerts cannot reach the owner when the laptop is off.

Synthetic cases (most of them today) can send full I/O to Cloud with no risk.

### 3.2 "The eval imports the real `src` function" (harness.md decision 20)

| Langfuse path | Runs the `src` judgment? | Verdict |
| --- | --- | --- |
| SDK experiment runner, task in Alfred's process | Yes. The task is any async function. It imports `@alfred/assistant/harness` and calls the production route. | Fits |
| UI experiments (prompt experiments) | No. A prompt stored in Langfuse runs against a model. | Does not fit. It also needs prompt management, which ADR-0133 alternative (d) rejects. |
| Managed LLM-as-a-judge, decision-model, and code evaluators | The judgment under test is still the SDK task, but the **scorer** moves to the Langfuse UI. The judge model is limited to the LLM connections. The rubric leaves git. | Does not fit ADR-0133 decision 3 ("the scorers stay in the repo") |
| Online evaluators on production observations | No I/O on production observations (§1.2), so nothing to judge. | Not possible now |

So only the SDK runner fits. The judges stay as code evaluators inside the runner. That is what `llmJudgeScorer` is now.

### 3.3 Production traces as dataset items

The harness page names the missing source for the cited-write case: "the owner's redacted traces for case 5, checked against all sources of each briefing" (harness.md §11 step 1). Langfuse's way to do this is "Add to dataset" on a trace or observation, which copies its input and output. With `LANGFUSE_CAPTURE_IO` off, there is nothing to copy. The tool span names and the costs survive, but not the briefing text, the cited mail, or the claim.

The source is Postgres: the briefing row, the rows it cites, all its sources, and the claims written after it. The path that works:

1. A miner script in the private repo reads those rows (read only), builds a `Case`, and redacts it where the case goes to Cloud.
2. The case lands in git.
3. When the case is synced to a hosted item, `sourceTraceId = langfuseTraceId(runId)`. The run id is in Postgres, and the hash is deterministic, so the item links to the run's trace without any I/O capture. The trace still shows the run tree, cost, and tool names. (On Hobby the trace is visible for 30 days only. The item stays.)

To use the Langfuse UI path instead, production must capture I/O for the roles that feed cases, for example only `role:briefing` behind a new flag, with a mask function. That is a cost and privacy decision for the owner (§7, question 3). It is not needed for the first cases.

### 3.4 Repeated runs for rates

Langfuse does not support repetitions in one experiment. Two ways around it:

- **Trials inside the task (recommended).** The task runs the judgment k times and returns all k outputs. Each evaluator scores every trial and returns the pass rate as the item score, with the trial results in `metadata`. A run evaluator returns the mean rate and the worst case. One experiment item is one case, so item-level comparison across runs still works. This is the same as the old triage deck's 3 trials.
- **k experiment runs.** Name them `<suite>@<sha>#1..k` and combine them later. This multiplies the runs in the UI, and the rate exists only after a script combines the runs.

With k trials, a case score is a rate with a known n. A run of 8 cases at k = 5 is 40 model calls under test, plus judge calls. The model spend is the real cost (§3.6), not Langfuse.

### 3.5 Judge calibration

ADR-0055 and harness.md say the judge must be checked before it carries a proof. The eval-sources research names public calibration sets (RoSE for completeness, AttributionBench for cited support). Langfuse gives the owner-label side:

1. Create a score config `owner_grade`, categorical A, B, C, D. It is the same scale as `llmJudgeScorer`.
2. Make the judge score use the same categories (`judge_grade`).
3. After an experiment run, add the item traces to the one Hobby annotation queue. The owner grades 20 to 50 items.
4. Score Analytics compares `owner_grade` with `judge_grade` on the same traces: Cohen's kappa and agreement.
5. The judge rubric changes in git. The re-run gets a new run name. Repeat until the agreement is high enough.

The owner needs to see the judged output to grade it. So the calibration items must carry I/O: use public-set items, synthetic cases, or redacted cases. Do not use masked runs.

### 3.6 Cost

Langfuse units, an estimate (not measured):

- One experiment item is about 1 trace, 1 to 4 observations (the item root, plus the generations if the AI SDK calls are traced), and 2 to 5 scores. So about 5 to 10 units for each case.
- All seven suites at about 8 cases each is about 56 items, so 300 to 600 units for each full run. Twenty full runs a month is 6k to 12k units.
- Units are counted per organization, not per project. The eval project shares the 50k Hobby units with production tracing. I did not measure the production volume.

Model calls cost more than Langfuse: k trials multiply the model-under-test calls and the judge calls. A managed judge in Langfuse would also bill to the owner's key and add units. In-process judges avoid the units but not the model cost.

### 3.7 Lock-in

- Low for the data. Langfuse is MIT, self-hostable, and has a public API for datasets, runs, and scores. A git store of record means the cases never depend on Langfuse.
- Low for the runner. `experiment.run` is a thin loop. A port to another runner changes one driver file and the evaluator return shape (`{ name, value, comment }`).
- The SDK churns. v5 to v6 changed the dataset and score APIs in December 2026. Alfred's tracing is on v5. The eval client must use the same major as `@langfuse/tracing` and `@langfuse/otel`, because they release together.
- Two tracer providers in one process. `langfuse.ts` registers its provider only when a metered call first needs it, with the production keys from `serverEnv()`. If an eval task calls a metered path, its spans go to the production project. The harness tasks today call `generateText` directly, so this does not happen yet. The eval driver must set the Langfuse keys of the eval project for the whole process.

## 4. What moves and what stays

| Part | Today | Recommendation |
| --- | --- | --- |
| Case store of record | Private git repo (TypeScript) | **Stays in git.** Amend ADR-0133 decision 2: git is the store, and the Langfuse dataset is a derived mirror. |
| Runner | evalite `1.0.0-beta.16` (archived) | **Moves** to a thin driver on `@langfuse/client` `experiment.run`, one suite at a time. evalite stays for the suites that are not ported yet. |
| Graded judgment | `@alfred/assistant/harness` in `src` | **Stays.** The task imports it (decision 20). |
| Deterministic scorers and judges | Code in the private repo | **Stay in code.** They become runner evaluators. No managed evaluators. |
| Trials | Per suite, by hand | **In the task**, k configurable, the item score is a rate. |
| Run results and history | Local SQLite, terminal | **Langfuse** (Cloud, eval project, masked I/O), plus a small run summary file in the private repo as the durable receipt (Hobby shows 30 days). |
| Comparison of runs | Terminal | **Langfuse** compare view, baseline chosen by the owner. |
| Judge calibration | None | **Langfuse** annotation queue + Score Analytics, on unmasked public or synthetic items. |
| Prompts | In the repo | **Stay.** Put a content hash of each prompt in the run metadata, not Langfuse prompt management. |
| Production trace → case | None | **Postgres miner** in the private repo, with `sourceTraceId` computed from `run_id`. |
| Alerts | None | **Later.** Two Hobby alerts on the tracked run-level scores, after runs exist. |
| CI | None (ADR-0133 decision 5) | **Unchanged** for the eval runs. Type-check and lint of the private repo is a separate job that Langfuse does not do (§7, question 5). |

## 5. Recommendation

**Yes, move part of the lane to Langfuse, and not the cases.** evalite is archived, and its recommended replacement is the Langfuse runner, which is also the only Langfuse path that keeps decision 20. So the runner moves, suite by suite, and the run results and history go to Langfuse. That is what ADR-0133 decision 4 asked for and nobody built. The cases stay in git, because Langfuse cannot feed them while I/O capture is off, because a JSON store loses the type check, and because Langfuse as the store would send more private content (outputs and judge prose) to a third party. The judges, the scorers, and the prompts stay in code. Managed evaluators and UI experiments are out.

Do not build a bridge from evalite's JSON export to Langfuse. It would wire new work to an archived runner and would be thrown away at the port.

## 6. The first slice

Port one suite: `harness-change-gate`. It is deterministic (a boolean label, no judge), its cases are synthetic (full I/O to Cloud is safe), and it is small. It proves the driver, the trials, the run metadata, and the Langfuse view without touching privacy.

1. **Public repo.** Add `@langfuse/client` as a dev dependency of `packages/assistant`, at the same major as `@langfuse/tracing` (5.x now). Do not upgrade to v6 in this slice. v6 also needs the local Docker Langfuse at 4.59.0 or later.
2. **Langfuse.** The owner makes a project `alfred-evals` in the existing Cloud org, and puts its keys in the eval environment (not the production keys).
3. **Private repo.** Add `lib/langfuse-run.ts`. It registers a Langfuse tracer provider with the eval keys and `environment: "eval"`, runs `langfuse.experiment.run` on local data, flushes, and sets the exit code. It writes the run metadata: the `alfred` commit, the evals commit, the served model, a hash of `buildChangeGatePrompt`'s output for a fixed input, a hash of the cases, and k.
4. **Private repo.** Port `harness-change-gate.eval.ts` to `harness-change-gate.run.ts`: the same cases and the same task, k = 5 trials in the task, an item evaluator `verdict_rate` (correct verdicts / k), and run evaluators `mean_rate` and `min_rate`. Run it with `pnpm --filter @alfred/assistant exec tsx evals/harness-change-gate.run.ts`. Include the new file in `tsconfig.eval.json` (it already includes `evals`).
5. **Check.** Two runs show under Experiments, the compare view aligns the items by case, and the unit count of one run is noted in the PR body. If local-data runs do not align by item in the compare view, mirror the cases to a hosted dataset with `id = harness-change-gate/<case id>` and run on it.

The second slice: port `harness-cited-write` (it has a judge), add the `owner_grade` score config and the annotation queue, and calibrate its judge on synthetic items. The third slice: the Postgres miner for the cited-write cases (§3.3), with masked I/O for the redacted real cases.

## 7. Open questions for the owner

1. **The store of record.** Amend ADR-0133 decision 2 so that git (the private repo) holds the cases and Langfuse holds a derived mirror? Recommended: yes.
2. **The plan.** Hobby hides history older than 30 days and gives 1 queue and 2 alerts. Stay on Hobby and keep a run summary file in git as the durable history, or move to Core ($29/month, 90 days)? Check first how many units production tracing uses now; the eval project shares the 50k.
3. **Capture for cases.** Keep `LANGFUSE_CAPTURE_IO` off and mine cases from Postgres (recommended), or capture I/O for one role (for example the briefing) so that the "add to dataset" UI works?
4. **Where real cases run.** Real (redacted) cases on Cloud with masked I/O, or on the local self-hosted Langfuse with full I/O?
5. **CI of the private repo.** Langfuse does not fix pain points 1 to 3. A private-repo workflow can check out `alfred` at a pinned commit, put the clone at `packages/assistant/evals`, and run `tsc -p tsconfig.eval.json` and oxlint, with no model calls. Is that wanted now? It does not break ADR-0133 decision 5, because it runs no eval.
6. **The SDK upgrade.** Move all `@langfuse/*` packages to v6 (with the local Docker Langfuse to 4.59.0 or later) before or after the runner port? The evalite migration notes target `@langfuse/client` 6.x.
7. **ADR-0133 decision 7.** The prompt-version field on metered calls is not built. The eval runs can carry a prompt hash in their metadata without it. Should production get the same hash, so that a prompt change's cost and quality group in one query?

## Residual risks

- I did not check whether the Hobby 30-day window hides dataset items and experiment runs, or only traces, observations, and scores.
- I did not check that local-data experiments align item by item in the compare view. Slice 1 step 5 checks it.
- The unit numbers in §3.6 are estimates. The production unit volume is not measured.
- `@langfuse/client` 5.x has the experiment runner (the CI action needs 5.3.0 or later), but the docs show v6 examples. Small API differences between 5.x and 6.x are possible.
- The evalite migration notes are written by the evalite author, not by Langfuse. I checked the main claims (no repetitions, the runner API) against the Langfuse docs.
