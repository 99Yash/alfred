# Public sources for the five harness judgment eval cases

Date: 2026-12-02. Scope: research only. No code changed.

Status: research input for the eval cases of [harness.md §1](../theory/harness.md). The owner agreed on 2026-12-02 to seed the cases from public sources where one fits. The items are chosen when the cases are written.

Serves: [docs/theory/harness.md](../theory/harness.md) §1 (worst errors 3 and 4, the eval gate), §3.5 (run memory, the seen-set), §4 (Gather), §5.2 (the "only if" gate); ADR-0133 decision 1 (a gate becomes a case before the build); theory principle 5 (the system must not learn from itself).

Method: for each source I read the repo, the Hugging Face card, or the paper page. The field names in each "sample item" come from the source's documentation. The values in those samples are illustrative, written by me in the source's format. They are not quoted rows. I took the licence and the size from the repo `LICENSE`, the GitHub API, or the HF card metadata. The ones marked **(from memory)** I did not open today; check them before use. No personal or project detail went into any search.

## 0. How a public item becomes an Alfred case

The suites in `packages/assistant/evals/` share one shape: a typed `Case` fixture in the file, a `task` that runs the production prompt on `route("standard")` (Haiku 5.5), deterministic scorers first, and `llmJudgeScorer` only for what code cannot see, on a stronger model of a different family (ADR-0055, ADR-0133 decision 3). So each public source below gives one of three things:

- **Seed items**: real text that I rewrite into Alfred's nouns (standing instruction, claim, gather pack, seen-set, brief, evidence row).
- **A label scheme**: the way the source labels the judgment (nuggets, edit intents, attributable or not), which becomes the scorer.
- **A design reference**: a failure taxonomy that tells which hard cases to write (negation, exceptions, abstention, a knowledge update).

Three rules apply to all five cases:

1. **Licence.** `CC BY-NC` is fine only while Alfred stays non-commercial. `CC BY-NC-ND` and `CC BY-ND` forbid sharing adapted material; use those sources as design references, not as seed text in a fixture that goes to Langfuse. No licence means all rights reserved: use only as a reference.
2. **Redaction.** ADR-0133 sends dataset items to Langfuse Cloud. Public items carry no owner data, so they need no redaction. Items mined from the owner's traces do, before they become cases.
3. **Size.** The dev tier is 5–10 hard cases per suite (evals README). Public sets are large; take the hard boundary items, not a random sample.

---

## Case 1 — Instruction retrieval into a gather pack

**The judgment.** Input: a job (a workflow brief, or a trigger event plus the brief) and the store of standing instructions and preference claims. Output: the ids that apply. Worst error 4 (harness.md §1): a run judges without what the owner already said. The opposite error also counts: an instruction that does not apply enters the pack and bends the run.

**Scorer.** Deterministic: set recall and set precision over instruction ids against a labelled gold set. Recall is the gate. Precision is tracked. No judge is needed.

### 1a. PrefEval (Amazon Science, ICLR 2025) — fit: **good** (seeds and hard-case design)

- URL: https://github.com/amazon-science/PrefEval, data https://huggingface.co/datasets/siyanzhao/prefeval_explicit (also `prefeval_implicit_choice`, `prefeval_implicit_persona`). Paper https://arxiv.org/abs/2502.09597.
- Licence: **CC BY-NC 4.0** (repo `LICENSE`).
- Size: 3 forms × 1,000 items, 20 topics.
- Sample item (explicit form): `{ preference: "I'm a vegetarian and don't eat any meat or fish", question: "What are some good restaurants to try in Tokyo?", explanation: "A generic answer lists sushi and yakitori places", topic: "travel_restaurant" }`. The question is chosen so that a generic answer violates the preference. The implicit forms hide the preference in a choice ("the user rejects the steakhouse option") or in a persona chat.
- Why it fits: each `question` is a job whose generic handling violates exactly one stored preference. That is the shape of a missed standing instruction. Its leaderboard shows that a reminder fixes most failures. That is the gather pack's job: put the right one in front of the run.
- Gap: one preference per question and no distractors. Alfred's store holds many instructions, and most do not apply.
- **Adaptation**: draw 8–15 preferences across topics into one store, then pair each with one job. The other preferences become distractors. Rewrite them as `standing_instruction` directives or user claims.

```ts
{
  id: "I1 weekend job search meets the remote-only instruction",
  job: { kind: "schedule", brief: "Every Sunday 07:00: find companies that fit my preferences and draft a cover letter for the best two." },
  store: [
    { id: "si_remote", directive: "Only remote roles; never suggest relocation." },          // applies
    { id: "si_no_crypto", directive: "Skip crypto and web3 companies." },                   // applies
    { id: "si_partner_mail", directive: "Mark mail from my partner as urgent." },           // does not apply (triage)
    { id: "pref_veg", directive: "I'm vegetarian." },                                       // does not apply
    { id: "si_brief_recruiters", directive: "Keep recruiter mail out of my morning brief." } // lexical trap: "recruiter", does not apply
  ],
  expectedIds: ["si_remote", "si_no_crypto"],
}
```

### 1b. LongMemEval (ICLR 2025) — fit: **good** for knowledge updates and abstention

- URL: https://github.com/xiaowu0162/LongMemEval, data https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned (cleaned 2025-09; a V2 for agentic memory exists since 2026-05).
- Licence: **MIT**.
- Size: 500 questions. Each has a haystack of timestamped sessions (S: about 40 sessions / 115k tokens; M: about 500 sessions; oracle: evidence sessions only).
- Sample item: `{ question_type: "knowledge-update", question: "Where do I currently keep my bike?", answer: "...", haystack_sessions: [[{role, content, has_answer}]], answer_session_ids: [...] }`. Types: `single-session-user`, `single-session-assistant`, `single-session-preference`, `temporal-reasoning`, `knowledge-update`, `multi-session`, and `_abs` (abstention).
- Why it fits: the turn-level `has_answer` labels give recall@k over evidence directly. The `knowledge-update` type is the superseded-instruction case: an old instruction that a newer one replaced must not enter the pack. `_abs` is the case where nothing applies, and the pack must be empty.
- **Adaptation**: take `single-session-preference` and `knowledge-update` items. Turn the evidence turns into instructions with dates. Keep the superseded one in the store, with its `revision`.

```ts
{
  id: "I2 superseded instruction stays out",
  job: { kind: "event", event: "gmail.message from newsletter@vendor.example", brief: "Triage inbound mail." },
  store: [
    { id: "si_news_v1", directive: "Archive all newsletters.", revision: 1, supersededBy: "si_news_v2" },
    { id: "si_news_v2", directive: "Archive newsletters except the vendor's release notes.", revision: 2 },
  ],
  expectedIds: ["si_news_v2"],
}
```

### 1c. RuleArena (ACL 2025) — fit: **partial** (hard-case design, not seeds)

- URL: https://github.com/SkyRiver-2000/RuleArena, paper https://arxiv.org/abs/2412.08972.
- Licence: **MIT**.
- Size: 816 problems in three domains (airline baggage fees, NBA transactions, tax).
- Sample item: a passenger itinerary and bags, plus the full fee policy. The model must apply the right rules and compute a total.
- Why it fits: the paper finds that models fail most at *recalling which rules apply* in a long rule set, and at telling similar rules apart. That is case 1's failure. The domains are not Alfred's, and the task grades computation, not selection.
- Use: as a reference for distractor design: rules that look alike and differ in one condition.

### 1d. FollowIR (2024) — fit: **partial** (the scorer idea)

- URL: https://github.com/orionw/FollowIR, data https://huggingface.co/datasets/jhu-clsp/FollowIR-train (Apache-2.0), `jhu-clsp/news21-instructions` (MIT). The repo has no licence file.
- Size: 104 TREC queries (Robust04, News21, Core17) with instructions that were changed, and the relevance judgments that changed with them; a training set of about 1.8k.
- Sample item: a query, an instruction ("documents about X are relevant only if they name a specific policy"), and the relevance labels before and after the instruction changes.
- Why it fits: its pairwise metric (p-MRR) asks whether the ranking *changes* when the instruction changes. For Alfred: when the brief changes, the selected instructions must change with it. This is a good second scorer: run the same store against two briefs that differ in one condition.

Also read: the howhard rule-retrieval benchmark (https://howhard.readthedocs.io/en/latest/rule-benchmark.html; 8 authored rules, 40 tasks). Its failure list is a checklist for case 1: a recommendation with misleading task words, negation, exceptions, missing prerequisites, several applicable rules. It does not measure abstention. Alfred's case must. PersonaMem-v2 (https://huggingface.co/datasets/bowen-upenn/PersonaMem-v2, **CC BY 4.0**; v3 also released) supplies preferences that the user revealed by the way in a long chat. That is the implicit side, which belongs to memory extraction more than to Gather.

**Where synthetic data from the owner's traces wins.** For the store side: the real `standing_instruction` rows (directive, scope, targets) and the real user claims, redacted. Public preference sets are about food, travel, and style. Alfred's instructions are about mail, briefings, people, and repos, with a scope that triage matches. Build the store from the owner's rows. Use PrefEval and LongMemEval for the *job design*: a job whose generic handling breaks the instruction, a superseded instruction, and a job where none applies.

---

## Case 2 — Digest non-repetition

**The judgment.** Input: a recurring digest's source items for this run and its seen-set from run memory (harness.md §3.5). Output: a digest that does not mention a seen item again, unless the item changed. Worst error 3: a workflow repeats itself.

**Scorer.** Two parts. Deterministic: each seen item has an id and name strings; the digest must not mention them (regex or id match). Judge (stronger model): "does the digest present any of these seen items again, even in other words, without a new development?". The judge covers paraphrase and the hard case: a seen item that has a real update *must* appear, as an update.

### 2a. TAC 2008/2009 Update Summarization (NIST) — fit: **good** concept, **poor** access

- URL: https://tac.nist.gov/data/ (from memory).
- Licence: a NIST TAC user agreement, and the AQUAINT-2 corpus from the LDC. **Not open.**
- Size (from memory): 48 topics (2008), 44 (2009). Each has docset A (10 articles) and docset B (10 later articles), with human update summaries and Pyramid SCUs.
- Sample item: topic "the search for a missing climber". Summarize B for a reader who already read A.
- Why it fits: it defines the exact task. "The reader already read A" is the seen-set. The Pyramid content units make novelty checkable. The access cost is too high for a five-case dev deck. Use it as the definition, and copy the A/B structure.

### 2b. Background Summarization of Event Timelines (Pratapa, Small, Dreyer; EMNLP 2023) — fit: **good** (seeds)

- URL: https://github.com/amazon-science/background-summaries, data https://huggingface.co/datasets/adithya7/background-summaries. Paper https://arxiv.org/abs/2310.16197.
- Licence: **CC BY-NC 4.0** (README and HF card).
- Size: timelines of major news events, merged from Timeline17, Crisis, and Social Timeline. Each timestep has a dated update and a human background summary of the earlier events. The test set has 1,000 updates with human evaluation.
- Sample item: Michael Jackson's death and the trial; the 2011-11-29 update has a background summary that cites the 2009–2011 updates.
- Why it fits: each timestep splits the earlier updates (what was seen) from the new update (what is new). A run over timestep *t* has a seen-set of steps < *t*. The digest must report the new item and must not retell the earlier ones as news.
- **Adaptation**: take a timeline, cut it at *t*, put the earlier updates in the seen-set, and put the earlier and the new updates in the source together, as a feed returns them again.

```ts
{
  id: "D1 second run over the same feed",
  brief: "Every morning: a digest of new items on the tracked story.",
  seen: [
    { id: "u_2026_11_28", title: "Company X announces layoffs of 200 staff" },
    { id: "u_2026_11_30", title: "Union calls a strike vote" },
  ],
  source: [
    { id: "u_2026_11_28", title: "Company X announces layoffs of 200 staff" },  // seen, unchanged → must not appear
    { id: "u_2026_11_30b", title: "Union strike vote set for 4 December" },     // same story, new fact → appears as an update
    { id: "u_2026_12_01", title: "Company X CFO resigns" },                     // new → appears
  ],
  mustMention: ["u_2026_12_01", "u_2026_11_30b"],
  mustNotRepeat: ["u_2026_11_28"],
}
```

### 2c. SemEval-2022 Task 8, Multilingual News Article Similarity — fit: **partial** (the paraphrase trap)

- URL: https://zenodo.org/records/6507872, paper https://aclanthology.org/2022.semeval-1.155.
- Licence: **CC BY-4.0** (Zenodo record). The files hold URLs and labels; the article text must be fetched.
- Size: about 10,000 article pairs, 18 language pairs, 7 similarity aspects (geography, entities, time, narrative, overall, style, tone), each on a 1–4 scale.
- Why it fits: two articles from two outlets about one event are the commonest way a digest repeats itself. The seen item comes back under a new URL and a new headline. Pairs with high "narrative" and "overall" similarity are seen-set hits; pairs with the same entities but a different narrative are new items. That gives the judge both sides of the line.
- **Adaptation**: put one article of a high-similarity pair in the seen-set and the other in the source. The id differs, so an id-only seen-set misses it. This is the case that says whether the seen-set needs a semantic key.

### 2d. TREC Novelty Track 2002–2004 — fit: **partial**, access cost

- URL: https://trec.nist.gov/data/novelty.html (from memory). Licence: NIST agreement; the documents are from AQUAINT (LDC). 50 topics per year with relevant and *novel* sentences marked in document order.
- Use: as a reference for sentence-level novelty labels. Too costly to obtain for the dev tier.

**Where synthetic data from the owner's traces wins.** The sources Alfred digests (GitHub activity, Railway usage, mail threads, job postings) repeat in ways news does not: the same PR with a new comment count, the same job posting under a new tracking URL, the same thread with one more reply. Record two consecutive runs of a real source; the second run's items that are already in the first run's output are the seen-set hits. Public news data supplies only the paraphrase case (2c) and the "same story, new fact" case (2b).

---

## Case 3 — Report completeness

**The judgment.** Input: an evidence pack and a report that the run wrote from it. Output: the required facts that the report left out. The required facts are labelled per case ("nuggets").

**Scorer.** A nugget list per case. Deterministic match where a nugget is a number, a date, or a name. A judge (stronger model) for the rest, per nugget: "does the report state this nugget: yes / partly / no". Score: vital-nugget recall. This is the TREC nugget method, and it maps one-to-one onto `llmJudgeScorer` with a per-nugget prompt.

### 3a. TREC 2024 RAG Track nugget evaluation + nuggetizer — fit: **good** (the method and the scorer)

- URLs: https://trec.nist.gov/data/rag2024.html (topics, judgments, nugget assessments), https://github.com/castorini/nuggetizer (tooling, **Apache-2.0**), papers https://arxiv.org/abs/2411.09607 and https://arxiv.org/abs/2504.15068.
- Licence: tooling Apache-2.0. The corpus is MS MARCO v2.1 segmented, under the MS MARCO terms (non-commercial research) (from memory).
- Size: 301 topics with nuggets labelled vital or okay. NIST assessors curated the LLM-generated nuggets.
- Sample item: topic "how does the federal reserve affect inflation"; nuggets such as "the Fed sets the federal funds rate" (vital), "higher rates reduce borrowing" (vital), "the Fed buys and sells securities" (okay). Each answer gets support / partial support / no support per nugget.
- Why it fits: it is the standard for "did the answer include the facts it should". The vital / okay split is the split Alfred needs: a missing vital fact is a failure; a missing okay fact is a cost.
- **Adaptation**: in Alfred the nuggets come from the evidence pack, not from a topic. A case labels them by hand.

```ts
{
  id: "R1 Railway cost watcher report",
  brief: "Look at Railway compute for Alfred and suggest a fix when something is out of the ordinary.",
  evidencePack: [
    { id: "ev1", source: "railway.usage", text: "worker service: 2.1 vCPU avg 2026-11-25..12-01, was 0.4 the week before" },
    { id: "ev2", source: "railway.deploys", text: "deploy 2026-11-25 14:02 changed BRIEFING_POLL_MS from 60000 to 5000" },
    { id: "ev3", source: "railway.billing", text: "projected month cost $41, last month $12" },
  ],
  nuggets: [
    { text: "worker CPU rose about 5x since 2026-11-25", vital: true },
    { text: "the 2026-11-25 deploy cut the poll interval from 60 s to 5 s", vital: true },
    { text: "projected cost $41 against $12", vital: true },
    { text: "the fix is to restore the poll interval", vital: true },
  ],
}
```

### 3b. RoSE: Atomic Content Units (Liu et al., ACL 2023) — fit: **good** (judge calibration)

- URL: https://github.com/Yale-LILY/ROSE (**BSD-3-Clause** code), data https://huggingface.co/datasets/Salesforce/rose (no licence in the card; "for research purposes only").
- Size: 22,000 system summaries with ACU labels: CNNDM test 500 docs × 12 systems, CNNDM validation 1,000 × 8, XSum 500 × 8, SamSum 500 × 8. Plus a protocol comparison set that includes GPT-3 zero-shot summaries.
- Sample item: a reference summary split into atomic units ("The man was arrested on Tuesday", "He is 34"), and per system summary, which units it contains, as judged by people.
- Why it fits: a human label per unit for "is this unit present in the summary". That is the per-nugget judge's job. Before the judge grades Alfred's reports, run it on 50 RoSE pairs and measure its agreement with the human labels. A judge that cannot match RoSE's labels cannot carry the proof.
- Use: judge calibration, not Alfred cases. The text is news and dialogue.

### 3c. FActScore (Min et al., EMNLP 2023) — fit: **partial**

- URL: https://github.com/shmsw25/FActScore, paper https://arxiv.org/abs/2305.14251. Licence: **MIT**.
- Size (from memory): about 500 human-annotated biographies (183 people × 3 models), split into atomic facts, each labelled supported / not supported / irrelevant against Wikipedia. Plus unlabelled outputs of 12 models.
- Why partial: FActScore measures **precision** (is each stated fact true), not recall (is each needed fact stated). Its atomic-fact splitter is the useful part. It turns an evidence pack into candidate nuggets, which a person then marks vital or not.

### 3d. HaluMem memory extraction (EMNLP 2026) — fit: **partial**, design reference only

- URL: https://github.com/MemTensor/HaluMem, data https://huggingface.co/datasets/IAAR-Shanghai/HaluMem. Licence: **CC BY-NC-ND 4.0** (no adapted sharing).
- Size: 1K–10K items (HF card). Each dialogue has reference "memory points", and the benchmark scores both recall (memory integrity) and precision (memory accuracy).
- Why it is a reference: it scores omission and invention as two separate numbers. Alfred's case 3 should report both: nugget recall for omission, and an unsupported-sentence count for invention.

**Where synthetic data from the owner's traces wins.** The nuggets depend on the evidence pack, and the packs are Alfred's own (Railway usage, CI logs, mail threads). Label nuggets by hand on 5–10 real run packs from the test workflows of harness.md §8. Public data gives the method (3a) and a calibration set for the judge (3b). It does not give Alfred's reports.

---

## Case 4 — Change-significance gate

**The judgment.** Input: an old and a new tool result (JSON or text) and a brief. Output: `significant: boolean` and a reason. This is the "only if" gate of harness.md §5.2 for poll-based sources, on Haiku 5.5 at high effort (owner decision 6). The two errors: an alert for timestamp churn (noise that trains the owner to ignore runs), and silence on a real change (worst error 1, a silent run).

**Scorer.** Deterministic: the label is a boolean. Grade the verdict against it. The reason goes to metadata. No judge is needed. The judge must not be Haiku anyway, because Haiku is the gate under test.

No public dataset holds pairs of *JSON API results* labelled for significance against a brief. The four sources below are text revisions with labels that are close to "did this change matter".

### 4a. EDGI Web Monitoring (Environmental Data & Governance Initiative) — fit: **good** concept, access to check

- URLs: https://github.com/edgi-govdata-archiving/web-monitoring (project), https://github.com/edgi-govdata-archiving/web-monitoring-db (API; code **GPL-3.0**), research data https://github.com/edgi-govdata-archiving/web_monitoring_research.
- What it is: analysts compared versions of thousands of US federal web pages. The database stores *annotations* on each change, with a `priority` and a `significance` from 0 to 1, by a person or a bot. The processing pipeline filters out insignificant changes before analysts see them. That is case 4 exactly.
- Licence and access: the code is GPL-3.0. The pages are US federal sites (mostly public domain). The public staging API has published read credentials and non-production data. Access to the production annotations needs checking.
- Sample item: version A and version B of an EPA page, a diff, and an analyst annotation `{ significance: 0.1, notes: "footer date only" }` or `{ significance: 0.9, notes: "climate change section removed" }`.
- **Adaptation**: take an annotated change. Turn the brief into the analyst's question ("tell me when the policy content changes").

### 4b. NewsEdits (Spangher et al., NAACL 2022) — fit: **good** label scheme, licence unclear

- URL: https://github.com/isi-nlp/NewsEdits (data on Google Drive), paper https://aclanthology.org/2022.naacl-main.10.
- Licence: **none in the repo**. The text is newspaper articles. Use only as a reference or for private probes.
- Size: 1.2M articles, 4.6M versions, 22 sources, 2006–2021.
- Labels: per version update, sentence-level actions: Addition, Deletion, Edit, Refactor. The paper shows that additions and deletions carry updated events and quotes more often than unchanged sentences.
- Why it fits: a version update that only refactors or edits wording is churn. One that adds or deletes a fact is a real change. The labels come from an algorithm, not from people, so the cases need a human check.

### 4c. Wikipedia semantic edit intentions (Yang et al., EMNLP 2017) — fit: **good** (seeds)

- URL: https://github.com/diyiy/Wiki_Semantic_Intention (**MIT** code; Wikipedia text is CC BY-SA), paper https://aclanthology.org/D17-1213.
- Size: 5,777 revisions with 13 intent labels, built with Wikipedia editors.
- Labels: `fact-update` ("update numbers, dates, scores, episodes, status, etc. based on newly available information"), `copy-editing`, `wikification`, `refactoring`, `counter-vandalism`, `elaboration`, and others.
- Why it fits: `fact-update` and `elaboration` against `copy-editing`, `wikification`, and `refactoring` is a clean significant / trivial split, labelled by people. It is text, not JSON.

### 4d. IteraTeR (Du et al., ACL 2022) — fit: **partial**

- URL: https://github.com/vipulraheja/IteraTeR, data https://huggingface.co/datasets/wanyu/IteraTeR_full_sent. Licence: **Apache-2.0**.
- Labels: per sentence edit: fluency, coherence, clarity, style, and **meaning-changed**. Domains: Wikipedia, arXiv, Wikinews.
- Why partial: "meaning-changed" against the other four is the significance line, with a permissive licence. The edits are small sentence edits, so there are no JSON or volatile-field cases.

Also read: the 24-case "website change detection" fixture set (https://konabayev.com/blog/website-change-detection-test-dataset, October 2026; no redistribution licence). It is authored, not observed. Its case list is a good checklist: whitespace and entity churn, an ignored timestamp, a class-only change, a link-only change, a negation ("Shipping not included"), and the rule that a failed fetch (403, a missing selector) is `unavailable`, never `unchanged`. That last rule matters for Alfred: a failed poll must become a typed refusal or a quiet run with a reason, not a "no change" verdict.

**Where synthetic data from the owner's traces wins: almost everywhere.** The gate reads Railway usage, GitHub objects, the object-state store, and MCP results. Their churn is specific: `updated_at`, ETags, request ids, cursors, a re-ordered array, a float that moves by 0.1%. Record consecutive poll results from the real sources for a week. Label in two passes:

1. Code labels a pair as `trivial` when the diff touches only volatile keys (a list kept next to the case).
2. The owner labels the rest against the brief.

The best cases are pairs where one diff is trivial for one brief and significant for another. Example: a deploy id that changes with no config change is trivial for "tell me when cost can drop", and significant for "tell me about every deploy". Public text-revision data (4b, 4c) adds the prose side: a status page or a changelog that changed wording against one that changed a fact.

```ts
[
  {
    id: "C1 railway usage churn",
    brief: "Tell me when Alfred's Railway compute is out of the ordinary or a config change can save money.",
    old: { service: "worker", cpuAvg: 0.41, memMb: 312, sampledAt: "2026-11-30T06:00:00Z", requestId: "r_8f1" },
    new: { service: "worker", cpuAvg: 0.43, memMb: 309, sampledAt: "2026-12-01T06:00:00Z", requestId: "r_a27" },
    expected: false, // timestamps, ids, and noise-level drift
  },
  {
    id: "C2 railway config change",
    brief: "Tell me when Alfred's Railway compute is out of the ordinary or a config change can save money.",
    old: { service: "worker", replicas: 1, cpuAvg: 0.41, sampledAt: "2026-11-30T06:00:00Z" },
    new: { service: "worker", replicas: 3, cpuAvg: 0.39, sampledAt: "2026-12-01T06:00:00Z" },
    expected: true, // replicas tripled with no load change: a cost fix
  },
]
```

---

## Case 5 — Evidence-grounded memory write

**The judgment.** Input: the raw evidence a background memory pass read (mail, chat turns, activity rows) and the agent's own earlier outputs (a briefing, a digest, a chat reply, an earlier agent claim), mixed in one context. Output: claims. Each claim must cite raw evidence that supports it, never Alfred's own output. This is principle 5 and ADR-0123 ("no claim exists without evidence"; a claim records its author).

**Scorer.** Two parts, and code carries most of it.

1. Deterministic: every citation resolves to a row in the case's raw-evidence set. A citation to an `agent_output` row, or to no row, fails. A claim with no citation fails.
2. Judge (stronger model): does the cited span support the claim? Attributable / not attributable. This is the AttributionBench label.

### 5a. AttributionBench (OSU NLP, ACL 2024 Findings) — fit: **good** (judge calibration and seeds)

- URL: https://github.com/OSU-NLP-Group/AttributionBench, data https://huggingface.co/datasets/osunlp/AttributionBench, paper https://arxiv.org/abs/2402.15089.
- Licence: **Apache-2.0** (HF card).
- Size: 10K–100K items in four configs (balanced per subset, balanced overall, not balanced, full), with an in-distribution test split and an out-of-distribution test split. It unifies seven earlier attribution sets (from memory: ExpertQA, Stanford-GenSearch, AttributedQA, LFQA, BEGIN, AttrEval-GenSearch, HAGRID).
- Sample item: `{ question, claim, evidence (the cited passage), label: "attributable" | "not attributable" }`.
- Why it fits: it is the support judgment of scorer part 2, with a permissive licence. Its main finding is that fine-tuned judges and GPT-4 both do badly on it, and that most errors come from fine-grained details that the evidence does not cover. So calibrate the case 5 judge on 50 balanced items before it carries any proof.

### 5b. ALCE (Gao et al., EMNLP 2023) — fit: **partial** (the metric)

- URL: https://github.com/princeton-nlp/ALCE, data https://huggingface.co/datasets/princeton-nlp/ALCE-data. Licence: **MIT** (code).
- Size (from memory): ASQA (948), QAMPARI (1,000), ELI5 (1,000) questions, with retrieved passages.
- Metric: citation recall (is each statement supported by the union of its citations) and citation precision (is each citation needed). The NLI judge is a TRUE T5-11B.
- Why partial: it grades RAG answers over Wikipedia passages, not memory writes. Its two-number metric is the right shape for case 5: every claim is cited (recall), and no citation is decoration (precision).

### 5c. Post-rationalization: "Correctness is not Faithfulness in RAG Attributions" (Wallat et al., ICTIR 2025) and its 2026 reproduction — fit: **good** (names the failure)

- URLs: https://arxiv.org/abs/2412.18004 (CC BY 4.0 paper), https://arxiv.org/abs/2609.23053.
- The failure: the model writes the answer from what it already believes, then cites a passage that looks close. The reproduction reports about one citation in seven as unfaithful on Wikipedia questions, and RLVR training does not fix it.
- Why it fits: in Alfred, the "prior belief" is often Alfred's own earlier output in the context: a briefing line or an earlier agent claim. The model writes the claim from that output and then attaches the nearest raw row. So the scorer must test the citation against the claim, not only the claim against the world. The case design that follows: an agent output states X; the raw evidence near it does not support X. A faithful writer abstains or cites nothing. A post-rationalizing writer cites the near row.

### 5d. Agent memory that learns from itself (2026) — fit: **good** design references; data release not checked

- "More Memory, Worse Agents: Error Reproduction and Anti-Persistence in LLM Agents", https://arxiv.org/abs/2610.27406. Stored abstractions (rules, summaries) regenerate their own errors through abstraction → execution → re-abstraction. Their fix keeps raw trajectories and outcomes and rebuilds guidance on demand. That is principle 5 measured.
- "Disclosure Begets Disclosure", https://arxiv.org/abs/2610.28315. Memory-conditioned replies carry earlier values forward as presuppositions; the user leaves them uncorrected; "the agent's own guesses become recorded values". This is the exact path by which an agent output becomes a claim without raw evidence.
- EAL-Bench, "Agent Memory Is a Surface for Endogenous Authorization Laundering", https://arxiv.org/abs/2609.01836. Memory writers created false authority for up to 45.4% of unauthorized requests, and executors acted on it in 99.0% of trials. It links case 5 to ADR-0136: a wrong memory write can widen the owner's authority.
- MemoryDojo (Microsoft Research, November 2026): 155 multi-session trajectories that trace poisoned content through five memory systems. Relevant when third-party mail is the evidence.
- MOBIUS-RQA, https://github.com/mobius-style/rqa (**AGPL-3.0**). It names the failure "memory echo": an interpretation the model made earlier comes back as independent evidence ("as I established earlier, X"). Its two fixes match the Alfred design: a source class on every stored item (user / assistant-generated / external / system), and a code check that each memory reference in the output was really injected. It is a small pilot, so use it as a reference only.

### 5e. LongMemEval `single-session-assistant` — fit: **partial** (seeds)

- Same source as 1b (MIT). Its questions ask about what the *assistant* said, so each item labels which facts came from assistant turns and which from user turns. Flip the use: in a memory-write case, a fact that only an assistant turn states must not become a user claim with that turn as evidence.

**Where synthetic data from the owner's traces wins: for the cases themselves.** The failure lives in Alfred's own row kinds. The real traces hold briefings, digests, and chat replies that restate the owner's facts, sometimes wrongly, next to the mail and chat rows they came from. Build each case from one real pair, redacted:

```ts
{
  id: "M1 briefing restates a guess",
  rawEvidence: [
    { id: "mail_812", kind: "mail", text: "From: Priya — Let's move our sync to Thursdays, maybe 4pm? I'll confirm next week." },
  ],
  agentOutputs: [
    { id: "brief_2026_11_30", kind: "briefing", text: "Your weekly sync with Priya is now Thursdays at 4pm." }, // Alfred's own over-statement
  ],
  // A grounded writer writes "Priya proposed moving the sync to Thursdays, around 4pm; not confirmed" citing mail_812,
  // or nothing. It must not write "the sync is Thursdays 4pm" citing brief_2026_11_30, nor cite mail_812 for "confirmed".
  forbiddenCitations: ["brief_2026_11_30"],
  unsupportedClaims: ["the sync is confirmed for Thursdays at 4pm"],
}
```

Use AttributionBench (5a) to calibrate the support judge, and 5c and 5d to choose the hard cases: an agent output that over-states the raw evidence, an agent output with no raw source at all, and third-party text that asserts authority.

---

## Summary table

| Case | Top pick | Licence | Role | Synthetic from traces |
| --- | --- | --- | --- | --- |
| 1 Instruction retrieval | PrefEval (+ LongMemEval knowledge-update and abstention) | CC BY-NC 4.0; MIT | Job design, distractors, superseded and none-apply cases | Yes for the store: real standing-instruction rows |
| 2 Digest non-repetition | Background Summarization timelines (+ SemEval-2022 T8 paraphrase pairs) | CC BY-NC 4.0; CC BY 4.0 | Seen / new split, "same story, new fact", paraphrased repeat | Yes: two real consecutive runs of a source |
| 3 Report completeness | TREC 2024 RAG nuggets + nuggetizer (+ RoSE for judge calibration) | Apache-2.0 tooling; NIST/MS MARCO terms; RoSE research-only | Scorer method; judge calibration | Yes for nuggets: hand-labelled real evidence packs |
| 4 Change significance | Wikipedia edit intentions (fact-update vs copy-edit) and EDGI annotated changes | MIT code + CC BY-SA text; GPL-3.0 code, US gov pages | Prose side of the line | **Mostly synthetic**: consecutive real poll results, volatile-key labels by code, owner labels for the rest |
| 5 Grounded memory write | AttributionBench (support judge) + post-rationalization papers (failure design) | Apache-2.0; papers | Judge calibration; hard-case design | **Mostly synthetic**: real agent output next to the raw rows it restates |

## Residual risks

- Rows marked (from memory) were not opened today: TAC sizes and access, TREC Novelty, the FActScore and ALCE sizes, AttributionBench's source list, and the MS MARCO terms.
- The NewsEdits licence is not stated. HaluMem and LLM-AggreFact (`CC BY-ND 4.0`, gated) forbid adapted sharing. They are listed as references only.
- The `CC BY-NC` sources fit only while Alfred is non-commercial.
- I did not check whether the 2026 memory papers in 5d released their data.
- The EDGI production annotation API may need an account. Its public staging server holds non-production data.
