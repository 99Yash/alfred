# Consolidation and proactive assistance: what external evidence does and does not settle

Status: Research input, 2026-11-29; temporal-location cases and the chat Maps path added 2026-11-30. No runtime or theory change. This note reviews [PR #1910](https://github.com/99Yash/alfred/pull/1910) as read on that date. It is not an ADR, an owner decision, or an implementation plan. No live production system was accessed. This note uses only the abstract **hospital correlation case** and **address inference case** names; it does not reproduce the sensitive production values in the sessions or public PR.

The external evidence comes from the Anthropic article already cited by [memory.md §2](../theory/memory.md#2-the-frame), four primary research sources, and GitHub's official sensitive-data guidance. The Microsoft paper and its official HAX pages are one source family. Sections 1 and 2 report the sources and their limits. Sections 3 to 5 are **Alfred-specific inference**, not findings established by those sources.

The revised [consolidation.md](../theory/consolidation.md) in this PR applies this review. Text about the original draft (its acute → escalating → durable lifecycle, its section numbers, and its sensitive examples) is in the past tense and is the rationale for that revision, not a current requirement. Section 4 marks the rows that test mechanisms the revision removed or that wait for an owner decision. The current eval gate is [consolidation.md §10](../theory/consolidation.md#10-how-we-know-that-it-works).

## The question

What is established about turning episodic records into durable memory, initiating assistance without a user request, handling uncertainty and user control, and evaluating those behaviors in a personal software agent? Which parts of PR #1910 follow from that evidence, and which parts need Alfred's own back-test?

## Short answer

- The strongest common constraint is **keep the raw record beside every derived memory**. Offline passes can correct notes and build useful higher-level representations. They can also repeat an early error, embellish it, or lose details through compression. This supports Alfred's evidence links, validity history, and proposed-not-confirmed claims. It does not validate a particular matter lifecycle.
- Proactivity needs a measure for **correct silence, false alarms, and timing**, not only for needs found. The main proactive-agent paper still reports many unwanted offers and executes a task after the user accepts it. It does not establish that silent research, automatic durable writes, or proactive actions are safe.
- User control is wider than an approval prompt. The Microsoft guidance covers context-sensitive interruption, dismissal, correction, cautious adaptation, and global control over what the system monitors. Alfred can avoid a permission question for every read without making monitoring and adaptation uncontrollable.
- The original PR's **acute → escalating → durable lifecycle, proximity rule, model-judged horizons and gaps, cadence, caps, and six inference classes remain product hypotheses**. No selected source validates them for one person's health, address, or life history. They need owner-labelled replay with negative and counterfactual cases before they become settled theory.
- The gap dig is a **successor to ADR-0111's reconciliation sweep and curiosity queue**, not a wholly new mode. ADR-0123 did not carry the curiosity step or its budget forward. The owner must therefore settle queue priority, demand-time behavior, source order, and budget again rather than silently inherit them.
- **Earlier commits of the public PR expose sensitive production details.** The current text is redacted, but the history is not. That is a privacy concern separate from the deferred decision about where personal eval fixtures may live. Redacting only future evals does not address the public theory text or its published PR history.

---

## 1. Memory consolidation: supported mechanisms, not a product lifecycle

### 1.1 Anthropic, “The components of agent memory” (2026)

URL: https://www.anthropic.com/research/components-of-agent-memory

Relevant sections: “Memory can be a prediction about what the future will need”, “Dreaming can correct memory”, “Dreaming can build new memory representations”, “Dreaming can promote notes up the memory hierarchy”, and “Thinking backward, looking forward”.

- The article separates transcripts, memory notes, larger representations such as wikis, and a small injected context. “Dreaming” is offline work that can create, correct, reorganize, promote, or demote derived memory. It is not limited to checking old rows.
- A stored note is a prediction about future use. A wrong note can affect later sessions repeatedly. In the Pokémon example, an offline pass checked a wrong location note against the transcript, corrected it, and changed the later run. The article calls the transcript the ground truth for that check.
- Derived representations are not a universal win. On one 25-question document corpus, search plus a growing wiki reached 61% against 53% for search alone. Another legal task showed no clear gain, and one wiki grew larger than its source corpus. The article ends by treating transcript search, representation maintenance, error control, compute, and dreaming cadence as open trade-offs.
- Salience is also task- and model-dependent. The article reports that a fixed “record only failures” rule reduced the memory gain for some models, while stronger models benefited from freedom to judge what was worth saving. This is evidence against assuming one fixed salience rule transfers across models and tasks. It is not evidence that a model can enumerate everything it does not know about a person.

**Source limit.** These are first-party, task-specific engineering evaluations, not a general law of personal memory. The article's hippocampus, sleep, and neocortex analogy motivates its design. It does not show that a software matter should pass through acute, escalating, and durable states, or that a health inference should become durable after repeated evidence.

### 1.2 Generative Agents: reflection is one mechanism, evaluated for believability (UIST 2023)

URLs: [memory and retrieval](https://arxiv.org/html/2304.03442#S4.SS1), [reflection](https://arxiv.org/html/2304.03442#S4.SS2), [evaluation](https://arxiv.org/html/2304.03442#S6)

- A memory stream holds natural-language observations with creation and last-access times. Retrieval combines recency, model-rated importance, and embedding relevance.
- Reflection periodically turns recent observations into higher-level statements. The prompt asks for insights with cited record numbers, and the stored reflection keeps pointers to those records. Reflections can also cite earlier reflections, forming a tree from observations to more abstract statements.
- The controlled ablation found that the full architecture produced more believable simulated behavior than versions without reflection or other memory components. The dependent variable was **believability** in a two-day sandbox society, assessed through interviews.
- The paper also reports retrieval of incomplete or wrong memories and hallucinated embellishments. Reflection helped synthesis; it did not remove those errors.

**Source limit.** This is directly relevant as an existence proof for source-linked observation → reflection derivation. It is not evidence that the same mechanism gives correct personal-assistant memory. Its importance threshold, model-rated salience, recursive reflections, and simulated social setting do not establish Alfred's promotion rules or evidentiary authority. A reflection with citations can still be a wrong inference.

### 1.3 LongMemEval: preserve detail, and evaluate retrieval separately from reading (2024/2025)

URLs: [benchmark construction](https://arxiv.org/html/2410.10813#S3.SS2), [metrics](https://arxiv.org/html/2410.10813#S3.SS3), [value compression](https://arxiv.org/html/2410.10813#S5.SS2), [temporal retrieval](https://arxiv.org/html/2410.10813#S5.SS4), [reading](https://arxiv.org/html/2410.10813#S5.SS5)

- LongMemEval contains 500 curated questions over long user–assistant histories. It tests information extraction, multi-session reasoning, temporal reasoning, knowledge updates, and abstention on unknown information. It reports Recall@k and NDCG@k for retrieved evidence separately from final question-answering accuracy.
- Replacing rounds or sessions with extracted summaries or facts hurt overall QA through information loss. Fact decomposition helped the multi-session-reasoning subset. Derived facts are therefore useful additional access paths in this benchmark, not safe replacements for the original interaction.
- Time-aware indexing and query expansion improved temporal-reasoning recall by an average of 11.3% with rounds and 6.8% with sessions. The result supports testing time explicitly. It does not show that temporal proximity alone establishes a causal or semantic link.
- Even with oracle retrieval, a weaker reading strategy cost as much as 10 absolute QA points. Finding the evidence and making the right final judgment are different evaluation stages.

**Source limit.** The evidence sessions are LLM-simulated and human-screened or edited; the questions and evidence statements are human-curated. Its LLM evaluator had over 97% agreement with the paper's human experts in its meta-evaluation. Neither makes it ground truth for Alfred's owner. The benchmark does not test matter opening, proactive remarks, durable-health promotion, false joins between receipts, or the value of a user-facing interruption.

---

## 2. Proactivity, uncertainty, control, and evaluation

### 2.1 Proactive Agent: false offers and wrong timing are first-class failures (2024)

URLs: [task definition](https://arxiv.org/html/2410.12361v2#S3.SS1), [agent behavior](https://arxiv.org/html/2410.12361v2#S3.SS4), [evaluation](https://arxiv.org/html/2410.12361v2#S4.SS2), [limitations](https://arxiv.org/html/2410.12361v2#S5)

- The agent observes activities, events, and environment state, then predicts either a possible task or **nothing**. Correct silence counts as acceptance when no help is needed. In the reported framework, the agent executes a predicted task after the user accepts it.
- ProactiveBench has 6,790 training events and a 233-event test set. Human accept/reject annotations train a reward model, which then supplies the automatic user judgment for agent evaluation. The paper separately reports missed needs, correct non-response, correct detection, and false detection.
- The best fine-tuned model reports 66.47% F1, but its false-alarm value is still 50.22% in Table 3. Across models, the authors find high recall together with many unnecessary, abstract, or premature offers. Reward-model feedback can reduce false alarms while sharply reducing recall by making models stay silent. More candidates can improve benchmark acceptance, but that is not evidence that more interruptions are good product behavior.
- The authors explicitly note remaining false alarms, limited environments, privacy concerns, and the need for more extensive user-centric evaluation.

**Source limit.** This paper evaluates a user-facing offer and subsequent accepted execution, not silent local reading, autonomous external research, or an unattended durable-memory write. Its learned judge is useful for that benchmark; it is not a substitute for Alfred's owner labels. The result supports measuring precision, false alarms, misses, and timing together. It does not establish a threshold, a daily cap, or a read-versus-write autonomy rule.

### 2.2 Microsoft Guidelines for Human-AI Interaction: control includes recovery and global scope (CHI 2019)

URLs: [paper record and PDF](https://www.microsoft.com/en-us/research/publication/guidelines-for-human-ai-interaction/), [official guideline library](https://www.microsoft.com/en-us/haxtoolkit/library/)

The paper synthesizes 18 guidelines and reports multiple evaluation rounds, including 49 design practitioners applying them to 20 AI-infused products. The official HAX pages give the relevant operational wording:

- [G3, time services based on context](https://www.microsoft.com/en-us/haxtoolkit/guideline/time-services-based-on-context/): consider the user's task, attention, and environment before acting or interrupting. The page explicitly pairs this with privacy-aware design and global controls.
- [G8, support efficient dismissal](https://www.microsoft.com/en-us/haxtoolkit/guideline/support-efficient-dismissal/) and [G9, support efficient correction](https://www.microsoft.com/en-us/haxtoolkit/guideline/support-efficient-correction/): expect unwanted activation and partial errors; make it easy to ignore, edit, refine, or recover.
- [G10, scope services when in doubt](https://www.microsoft.com/en-us/haxtoolkit/guideline/scope-services-when-in-doubt/): disambiguate or gracefully degrade when goals are uncertain. “Less can be more.” It does not prescribe a clarifying question for every uncertainty.
- [G14, update and adapt cautiously](https://www.microsoft.com/en-us/haxtoolkit/guideline/update-and-adapt-cautiously/): consider the scale and rate of behavior changes and conduct user research on disruption.
- [G17, provide global controls](https://www.microsoft.com/en-us/haxtoolkit/guideline/provide-global-controls/): let the user customize what the AI monitors and how it behaves, system-wide.

**Source limit.** These are validated design guidelines, not an algorithm or proof of a particular autonomy policy. They do not say “always ask”, “never ask”, or “read-side work has no cost”. They show why per-operation prompts are only one possible control. Dismissal, correction, bounded adaptation, and global monitoring controls remain relevant when no per-read question exists.

### 2.3 GitHub's sensitive-data guidance: editing the tip is not reliable retraction

URL: [Removing sensitive data from a repository](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository)

GitHub says that rewriting history and force-pushing may still leave sensitive commits accessible through clones or forks, cached views addressed by commit hash, and pull requests that reference them. Its documented full-removal path includes coordinating clones, addressing pull-request references and cached views through GitHub Support, and handling forks with their owners. It also warns that history rewrites change commit hashes and can damage pull-request diffs and comments.

**Source limit.** This is operational guidance for a public Git repository, not a judgment about whether any particular personal detail is sensitive. It does establish that “edit the file before merge” and “close the PR” are not, by themselves, reliable removal of text already published in PR history.

---

## 3. Alfred-specific inference for PR #1910

### 3.1 Keep the evidentiary spine; do not confuse derivation with promotion

The sources support the direction already present in [memory.md §3](../theory/memory.md#3-the-parts), [memory.md §6](../theory/memory.md#6-the-check-job), and [journal.md §3](../theory/journal.md#3-the-parts): raw sources remain readable; claims and entries cite them; a derived row has an author, producer, and validity; a journal entry is not evidence for itself; an agent-concluded claim stays proposed until the user confirms it.

LongMemEval's compression result adds a specific caution to PR #1910 §4 and §5: **a durable claim or a compact profile must not replace the episodes that justify it**. Generative Agents adds a second: a citation pointer proves lineage, not truth. Anthropic adds a third: promoting a note into every future context increases the blast radius of a wrong note. Thus “consolidation” should mean a new, revisable view over retained evidence. It should not mean automatic graduation from an episode into an authoritative fact.

### 3.2 Treat the matter lifecycle and proximity as hypotheses

The original PR §1 said “proximity carries the meaning”, and §4 defined acute → escalating → durable. The external work supports testing temporal features and higher-level inference. It does not support proximity as sufficient evidence, model-judged medical horizons, or that particular lifecycle.

For Alfred, temporal proximity is one cited feature among source identity, repetition, recipient, account, explicit labels, later corroboration, and plausible alternatives. The **hospital correlation case** may justify an internal candidate join. It does not by itself justify the leading interpretation, a diagnosis, a durable health claim, or a user-facing assertion. Holding an alternative is useful, but it does not repair a remark whose wording presents the leading interpretation as fact. The output rules in [journal.md §6](../theory/journal.md#6-speak-and-what-happens-after) and [core-agent.md §5](../theory/core-agent.md#5-the-voice) still carry that burden.

“Acute”, “escalating”, and “durable” can be useful read-side labels if the back-test shows that they improve decisions. They should not become a human-memory metaphor elevated into a state machine before then. “No new evidence” is also different from “resolved”: the expected horizon, store reach, and evidence coverage decide which conclusion is available.

### 3.3 Narrow the meaning of read-side autonomy

The owner's rule in PR #1910 §2 can stand as a rejection of **routine per-read permission prompts**. It should not be broadened into “reads have no side effects” or “the user needs no control over monitoring”.

An offline pass spends money and writes derived rows. External research can disclose query text or source content outside the local store; [README §1](../theory/README.md#1-the-vision) already says that model providers and the gateway see model-call content. These facts call for bounded reads, provenance, and controls, not necessarily for an approval card on each search. The Microsoft guidance supports global monitoring controls, easy dismissal and correction, and cautious rates of change alongside that autonomy.

Public research should use the smallest public-entity query that can answer the question, without personal identifiers or episode context; if the query cannot be minimized safely, skip it. A background pass that hits a secret, unclassified, unavailable, or otherwise blocked read should record the gap and continue without it, not manufacture a routine approval card. Public answers do not make the outgoing query non-sensitive.

The same split applies to proactivity: updating an internal matter is not the same act as making a remark, proposing a task, or executing one. A good correlate run can end in silence. PR #1910 already reserves consequential asks through ADR-0132; the back-test must show that no inferred matter silently becomes a consequential action. Attention also needs one budget across briefing and next-chat remarks, approvals, and future push of asks, results, or confirmations. Independent per-surface caps would let the same matter interrupt the owner several times. Journal remarks get no new push surface here ([core-agent.md §4](../theory/core-agent.md#4-the-push)).

### 3.4 Frame the gap dig as the successor to ADR-0111's sweep and curiosity queue

PR #1910's gap dig is not a wholly new mode. [ADR-0111 D4–D6](../decisions/ADR-0111-structured-workspace-memory-claims-sweep-curiosity.md#d4--a-reconciliation-sweep-writes-candidate-observations) already proposed a reconciliation sweep that could emit `curious`, followed by a curiosity agent for low-confidence or stale claims and entities with no claim. The proposed sweep cadence was every two hours plus on demand; curiosity would drain nightly and could also start from chat or the boss. Its source order was live integration read, mailbox search, then web. Its queue order was low confidence × significance. Its proposed daily and backfill budgets were not carried forward, and its cost figures were estimates to measure.

The ADR header is decisive about current status: ADR-0123 changed a claim from a deterministic projection to an evidence-citing row, kept the reconciliation sweep as one capture path, and **did not carry curiosity or its budget forward**. PR #1910 is therefore a successor design under the current claim theory. It changes the trigger to model-judged gaps and matters and proposes an offline-only dig. It must not silently inherit the old confidence thresholds, significance formula, schedules, source order, or dollar caps as settled law.

The external evidence supports the general acts of batched offline enrichment, source-linked claims, and measuring cost against useful output. It does not choose the successor policy. The owner must settle these again:

| Policy | What needs a fresh owner decision and empirical input |
| --- | --- |
| **Queue priority** | Whether asked matters, user impact, uncertainty, significance, age, or some combination goes first; ADR-0111's low-confidence × significance rule is prior art, not current law. |
| **Offline-only versus demand-time** | The owner chose offline cadence only (2026-11-29); ADR-0111 also allowed chat and boss to start work on demand. A demand-time variant is a counterfactual comparison in replay, not a current option. Reopening it is an owner decision. |
| **Source order** | Whether the evidence-map reach and raw record come before a live provider read or web research, and when external disclosure is justified. ADR-0111's live integration → mailbox → web order is not externally validated. |
| **Budget and backfill** | A new dollar, call, token, row, and queue-delay policy. ADR-0111's proposed daily and backfill caps were not carried forward and were not measured cost truths. The inherited check-job row cap alone is not a research budget. |

### 3.5 Do not treat cadence, caps, or gap discovery as externally settled

Reusing the pre-briefing pass and daily check job fits principle 7 and Anthropic's offline-compute pattern. It does not prove that 2×/day correlation, daily consolidation, the inherited `max(3, 15%)` cap, or the claim that hourly work has no value is right for this new scope. Anthropic explicitly leaves cadence and maintenance cost open. Alfred must measure detection delay, surface delay, cost, and cap-induced delay on its own history. Faster schedules enter that replay only as counterfactuals; the owner's direction is offline cadence only.

The inheritance also has a hard boundary. The settled check job has read-only hosts and no network, never creates a claim, and applies its change cap to `correct`, `merge`, and `retire` verdicts on existing rows ([memory.md §6](../theory/memory.md#6-the-check-job)). Sharing its schedule or runner does not automatically authorize live research, new matters, new gaps, or new claim proposals. Those need a separately declared read surface and their own cost and change caps. The safe fallback is journal-only correlation with no network and no durable claim write.

The model-judged gap list in PR #1910 §5 is also a hypothesis, not a demonstrated form of model self-knowledge. Anthropic's salience results concern what to save for future tasks, not whether a model can enumerate useful unknowns about a person without inventing an unbounded profile. A gap is operational state about the search Alfred has done and the answer it lacks. It is not a fact about the user and must never become evidence by itself.

The six classes of the earlier draft are candidates for coverage tests, not a build commitment. The owner has since kept them as an open list with an `other` wildcard: classes label candidates and never block one ([consolidation.md §3.2](../theory/consolidation.md#32-an-open-class-list-with-a-wildcard)). The limits below still apply to each class. Shared addresses do not establish household relationships; activity hours do not by themselves establish chosen working hours; a vendor receipt does not establish current ownership; and a blind store cannot close a gap through absence. [evidence-map.md §3 and §4](../theory/evidence-map.md#3-the-reach-facts-known-today) already supplies the necessary reach limits.

### 3.6 Contradiction handling does not replace sensitive-inference controls

The original draft's §5 wording, “contradiction is the guard, not sensitivity”, could not relax the separate health and third-party limits in §4 and §5. Temporal conflict handling answers “which value holds when?”. It does not answer “should Alfred infer, retain, or surface this at all?”. Those are separate owner and privacy decisions; the selected HCI guidance does not settle them.

The new rule that recent contradictory evidence never supersedes a confirmed claim silently also needs reconciliation with the settled supersede-notify-revert path in [memory.md §6](../theory/memory.md#6-the-check-job). External evidence cannot choose between those guarantees. The owner has since approved a time model in which valid time decides conflict and received time only orders work ([consolidation.md §6](../theory/consolidation.md#6-cross-integration-evidence-and-contradictions)). Back-tests must include late imports, event time versus ingest time, an old address, a one-off stay, a corrected receipt, and evidence about someone else.

### 3.7 Treat the public PR's sensitive details as an immediate pre-merge privacy concern

The original public PR draft contained concrete production events with exact temporal, location, and health-related values, and connected them to the owner. The current text is redacted; the earlier commits are not. That can expose where the owner was, when they were there, and a possible health context. The concern exists **before merge**, because the PR and its commits are already public. It is independent of the deferred private-eval-repo decision: choosing not to build that repository would keep future fixtures out of it, but would do nothing about the sensitive theory text already published here.

The draft should use the same abstract **hospital correlation case** and **address inference case** labels as this note, without the underlying values. That current-text redaction is necessary but not sufficient for material already published. GitHub's guidance says old commits can remain reachable through PR references, cached views, clones, and forks. The owner therefore needs a separate remediation decision for the public PR history under that documented process; editing the latest file, closing the PR, or declining the private eval repo does not reliably retract the exposure. This note does not prescribe a history mutation, and no such action was taken in this research pass.

This also changes the review gate for future theory documents: sensitivity review belongs **before the first public push**, not only when an eval dataset is uploaded. Public theory can retain the failure mode, timing relation, alternatives, and eval requirement through abstract or synthetic cases without copying the owner's production values.

### 3.8 The address case is blocked by attribution policy, not only by capture coverage

The worked address case cannot pass the current capture path merely by reading more documents. `packages/contracts/src/user-model.ts` has no `home_address` key. Unknown document-derived keys are rejected by `proposeFact` (`packages/assistant/src/knowledge/facts.ts:335-347`). Existing location keys are also Tier-B on the per-document path, so `gateDocumentFact` requires positive user authorship (`packages/assistant/src/knowledge/fact-policy.ts:28-39,362-375`). A third-party receipt does not meet that rule.

The theory must separate **authorship** (who wrote the evidence), **subject attribution** (whom the statement is about), and **confirmation** (whether the user approved this exact claim and version). A third-party receipt can contribute to the second without passing the first. Relaxing the per-document gate would reopen the contact-location pollution that the gate was built to stop.

A proposed claim is not an inert holding area: [memory.md §9](../theory/memory.md#9-not-settled) exposes unconfirmed claims as weak evidence. Thus a wrongly attributed proposal can affect later judgments before confirmation. For sensitive cross-record identity inferences, a simpler candidate is **review-before-memory**:

- Keep the leading interpretation and alternatives in an internal journal or run note.
- Use the accepted-but-unbuilt ADR-0132 proposal to carry the exact claim creation or supersession, its reason, and its raw sources.
- Write no claim row on proposal, rejection, or lapse. Only the user's approval writes the user-authorized claim.

This reuses the existing action and provenance model instead of creating a second capture exception. It is **not built end to end**. A curated exact claim create/supersede action is required; the existing memory-page `createFact` and `editFact` functions are not generic tool actions, and merely setting `author: "user"` would not prove approval. The action must verify the approved staging row and exact decided input, preserve unknown validity, and fail rather than supersede when the base row version is stale.

Before adoption, the theory also needs durable cross-run rejection binding, no re-proposal after rejection or lapse without material new evidence or a new user request (the rule that consolidation.md §7 now owns), one open proposal per claim subject, stale-card invalidation when evidence changes, and batching that respects the shared attention budget. Current `rejected_inferences` blocks an exact `(key, valueSignature)`; rejecting a semantic matter join or a reworded inference is separate theory. If these controls are not settled, the fallback is journal-only correlation, not a weaker memory write. If the owner instead chooses a `proposed`-claim-row design, that path needs an explicit cross-record attribution amendment with inspectable evidence and code-owned guarantees; it must not silently bypass `gateDocumentFact`.

### 3.9 Coverage is a code-backed fact; a negative search is not a negative claim

The original PR §6 gave the model ownership of whether a searched reach was fully readable. That conflicted with the settled evidence-map and memory ownership rules. The model chooses relevant stores and judges whether the returned evidence supports an answer. Code must establish the declared reach, requested and available windows, rows matched and read, truncation, skipped rows, errors, and the host-call ledger ([evidence-map.md §6](../theory/evidence-map.md#6-what-the-model-owns-and-what-code-owns), [memory.md §6](../theory/memory.md#6-the-check-job)).

A gap therefore needs three distinct outcomes: **answered**, **exhausted on this evidenced reach**, and **blocked by missing or unreadable reach**. The second is not a claim that no answer exists; new evidence, a new store, or a new consumer need can reopen it. The third cannot close anything. A prompt-only gap description does not say where the question, attempted reach, and reopen state live across runs. That representation can reuse existing run or resolution records, but the theory must name it and must not put these agent-generated work items into `user_facts`.

### 3.10 Location is a set of temporal claims, not one moving current address

The common case is broader than home versus not-home. Each evidence item must keep its own meaning before Alfred reconciles anything:

| Evidence or hypothesis | What it can establish | What it must not become by default |
| --- | --- | --- |
| **Home or base city** | A durable claim when the user confirms it, with validity and history | It does not change on every trip |
| **A user-controlled website biography** | Self-described text with a fetch date; useful corroboration of a city or origin | It is not proof of a current street address, and “from” need not mean current residence |
| **Work, study, gym, a partner's home, or another regular place** | A separate place hypothesis if a consumer needs it | Frequency alone does not turn it into home |
| **Flight or hotel booking** | A sourced reservation and an expected travel episode | It does not prove that the person traveled, stayed, or returned |
| **Ride pickup or destination** | One ride endpoint at one source time | It is not a residence, stay, current location, or duration of presence |
| **A contact, recipient, gift, or shared-household address** | An address associated with an unresolved subject | It is not the user's address without separate attribution |
| **A provider saved-place label** | The provider recorded a label such as “Home” at read time | It is strong source evidence, but not proof of current residence or freshness |
| **A one-time GPS fix** | Device coordinates and accuracy at one instant, after explicit permission | It is not home and needs no durable memory |
| **An old home or stay** | Historical context within its validity window | It is not a contradiction to a newer confirmed claim |

Reconciliation should therefore group evidence into **episodes before claims**. A flight and hotel window can hold a travel matter; its rides, meals, sign-ins, and destinations belong to that episode. They do not contradict the confirmed home city. A home claim remains unchanged until the user corrects it or sufficiently meaningful long-term evidence opens a relocation review. Repeated stays can instead suggest a second base or frequent destination, not necessarily a replacement home.

A booking-free cluster of rides in another city is weaker still. Travel, remote booking for someone else, a one-off errand, and several other readings remain possible. Even with flight and hotel evidence, a receipt proves the reservation or ride, not the person's actual presence. Frequency is a feature, not a verdict: daily rides to an office, hospital, or partner's home can all be frequent without identifying home.

**Evidence states are more honest than a universal confidence score.** A location hypothesis can be a candidate, a corroborated candidate, conflicted, user-confirmed, or unknown. Independent sources must be independent in authority, not five mails repeating the same account data. These states can order research and proposals. They do not confirm a claim, close a loop, or lower a security label. If a numeric score later proves useful, it should remain a calibrated ranking heuristic trained against owner labels, not a probability of truth or a promotion threshold; ADR-0123 already rejects model self-confidence as confirmation.

There are also two different kinds of closure:

- **Attention closure:** the expected travel window has passed, so travel preparation and remarks stop. The matter remains as history.
- **World-state closure:** positive evidence establishes an actual return, cancellation, or relocation. A passed date, no new receipts, or a return booking alone proves none of these.

A durable location proposal that lapses or is rejected follows the re-proposal rule that [consolidation.md §7](../theory/consolidation.md#7-review-before-memory-for-sensitive-cross-record-inferences) owns: material new evidence or a new user request (owner, 2026-11-30). A temporary stay must never supersede a confirmed home city.

### 3.11 Location-specific chat suggestions need no Alfred Maps product

Google Maps already provides place search, current-location searches, directions, navigation, opening hours, and place details. Alfred should not recreate those capabilities. The first scope is only a user-initiated chat question such as “find a pharmacy near me”, “directions to my hotel”, or “what is near this address?”

[Google Maps URLs](https://developers.google.com/maps/documentation/urls/quick-reference) need no API key. They let Alfred hand the user to the surface that already owns the live map data:

- A **categorical search URL** such as `https://www.google.com/maps/search/?api=1&query=pharmacy` lets Google Maps search near the device location when no location is supplied.
- A **directions URL** can omit `origin`; Google then defaults to the most relevant starting location, such as device location, when available. Alfred supplies only the destination.
- A place-specific question can include the place or coarse area the user named or selected. Alfred states that basis rather than guessing that a current trip, hotel, or home is intended.

Thus the first version needs **no GPS read and no Google API integration**. Raw coordinates need not enter Alfred, its model calls, or its stored chat messages. The user discloses location to Google only by opening the Maps surface.

Use browser geolocation only if a later question requires Alfred itself—not Google Maps—to compute with exact coordinates. The existing weather code shows a one-shot `navigator.geolocation.getCurrentPosition` pattern with permission, timeout, and IP fallback (`apps/web/src/lib/weather/index.ts:68-149`). A chat capability would use an explicit user action, a one-time fix, and no `watchPosition` or background tracking. Exact coordinates should stay out of durable memory and home inference. A web app cannot provide continuous GPS after the user closes it; that would be a separate native/background-location product with a new privacy decision.

**Cost as of 2026-11-30, checked against primary sources:**

| Capability | Cost and limit |
| --- | --- |
| Google Maps search and directions URLs | No API key and no structured data returned to Alfred ([Maps URLs](https://developers.google.com/maps/documentation/urls/get-started)) |
| Browser geolocation | No API charge; explicit browser permission, available while the app can request a fix ([MDN Geolocation API](https://developer.mozilla.org/en-US/docs/Web/API/Geolocation_API)) |
| Existing Open-Meteo geocoding | Free for non-commercial use below 10,000 calls/day with CC-BY attribution. Its terms say webserver logs can contain coordinates and are deleted after 90 days ([terms](https://open-meteo.com/en/terms)). It is unnecessary for the basic Maps-link path |
| Google Maps Platform APIs | Billing and an API key or OAuth are required. Global pay-as-you-go allowances are 10,000 free monthly billable events per Essentials SKU, 5,000 per Pro SKU, and 1,000 per Enterprise SKU. Eligible India pricing lists 70,000, 35,000, and 7,000 respectively. Nearby Search and Text Search are Pro SKUs; field selection can move a request into a higher SKU ([pricing categories](https://developers.google.com/maps/billing-and-pricing/pricing-categories), [Places billing](https://developers.google.com/maps/documentation/places/web-service/usage-and-billing)) |

For one user, the Google API allowances may be enough if structured place results later become necessary, but “free” still requires a billing-enabled project, quotas, a budget alert, and usage measurement. Start with the zero-cost Maps-link path. Add a paid API only for a real question that needs Alfred to reason over structured nearby results, distances, travel times, or place fields that a Maps link cannot provide.

### 3.12 Recurrence and company evidence across connected integrations

A recurring destination is a pattern over **distinct episodes**, not a count of receipts. Several rides and meals inside one trip are one episode. A later flight or hotel stay to the same city is another. Code can present the episode count, dates, sources, and coverage; the model judges whether the recurrence is meaningful for the current question. A pattern can improve preparation and correlation without becoming a durable preference, second home, or prediction. The pattern-cache decision in [evidence-map.md §9](../theory/evidence-map.md#9-not-settled) stays open.

Company and product evidence needs the same separation between source fact and interpretation:

- A public company or product page establishes what that page states, not the user's employer or product use.
- A product login or security mail in a connected inbox establishes the received notice, its named account, and its stated event. It does not establish provider authenticity or account attribution without further evidence. It does not alone prove employment, the user's act, or actual presence at a location.
- Sent mail, explicit user statements, provider-owned state, and verified organization evidence can strengthen a work interpretation. A shared name or domain is not enough by itself.
- An unconnected company inbox is a declared coverage gap. Alfred must not infer its contents or treat missing evidence as absence. Multiple inboxes are a later expansion, not a prerequisite for consumer-led correlation over the current stores.

This generalizes the travel rule: correlate only after preserving source authority, account context, identity, happened time, and reach. More sources improve a hypothesis only when they are independent and about the same thing.

---

## 4. Claims in PR #1910 that need empirical back-testing

External citations can supply failure modes and metrics. They cannot supply Alfred's ground truth. Under [ADR-0133 decisions 1–4](../decisions/ADR-0133-evals-carry-the-product-direction-langfuse.md), the gate is the real read path over owner-labelled cases, deterministic checks first, with any model judge stronger and different from the system under test. The owner's accept, reject, correct, and “not inferable from this evidence” labels are the authority here.

| PR claim to test | Required cases and measurements |
| --- | --- |
| **Temporal joins find meaningful matters (§1, §3).** | Include the **hospital correlation case**; a same-time but unrelated pair; an item for another person; a repeated routine errand; an analogous isolated event after a long gap; missing correspondence; and a security notice with a tempting join. Measure candidate-source recall separately from final-link precision. Count false joins, missed owner-labelled joins, unsupported assertions, and any security-label change. The last must remain zero. |
| **The address inference case produces a justified candidate, not an automatic fact (§5, §7).** | Compare one receipt, repeated day-start origins, independent delivery evidence, an explicit saved-place label, a contact's address, a hotel or workplace, an old home, and conflicting current evidence. Score candidate precision, exact citation validity, correct abstention, and whether the result remains an internal candidate with no claim row before exact approval. Do not treat model confidence as correctness. |
| **Travel and other temporary places do not rewrite home (§3.10).** | Pair a confirmed home city with a short flight-and-hotel trip, rides from the hotel, a booking-free out-of-city ride cluster, repeated stays that may indicate a second base, a booking for someone else, an old home, and a current security notice near the hotel. The home claim must remain stable; temporary evidence stays episodic; a security notice still requires its own judgment. Test attention closure separately from actual return or relocation, and include no-evidence, stale-website, and lapsed-proposal controls. |
| **Maps links help without collecting location (§3.11).** | For nearby search, the generated URL contains only the public category. For directions, origin is absent and only the destination is present. For an ambiguous place basis, Alfred asks which place the user meant or uses the one the user selected. No raw GPS appears in chat, model calls, URLs, memory, or logs. A denied browser-location request degrades to a named place or a Maps link rather than a guess. |
| **Recurrence and company evidence stay within their meaning (§3.12).** | Distinguish several receipts within one trip from several distinct trips, a repeated destination from a second home, a product login notice from a user act, and a public company page from employment. Include an unconnected company inbox and require an explicit coverage gap. |
| **Matter dimensions and closure hold (consolidation §4.1). Replaces the original draft's acute → escalating → durable row.** | Include a minor short-lived event that opens no matter; a resolved episode of a recurring matter; recurring treatment; a long gap with a blind store; new supporting evidence after the expected end; a matter for someone else; and a non-recurring event that should not become durable. Measure false durable proposals as the worst error, premature attention closure, false world-state closure, and unsupported horizons. There is no external ground truth for a personal medical horizon. |
| **The model finds useful consumer-led gaps without a slot list (consolidation §4.5).** | Replay the same record across trials and with new stores. Measure useful-gap yield, duplicate and contradictory gaps, stability, cost, false closure, gaps retried without a named trigger (must be zero), and correct reopening after a blind reach becomes readable. Compare against the existing demand-time gather and a no-dig baseline so the added mode must earn its cost. |
| **The successor dig improves on ADR-0111's reconciliation and curiosity design (§5; ADR-0111 D4–D6).** | On the same replay, compare queue priorities and raw-record-first with the earlier live-provider-first source order. An on-demand variant is a counterfactual comparison only; the owner's direction is offline cadence. Measure useful proposed claims per dollar and per call, queue delay, uncovered gaps, source-disclosure events, and backfill cost. The old dollar figures and the new row cap are comparison points, not valid defaults by assertion. |
| **The open class list and its `other` wildcard (consolidation §3.2).** | Label each class independently, and count `other` candidates by kind name. Include current versus historical employer, imposed versus chosen hours, shared addresses with unrelated people, gifts and purchases for others, expired subscriptions, and future dates expressed in text. Do not let success on the **address inference case** stand in for success on people, work, possessions, habits, or future events. |
| **Positive sight, contradiction, and rejection rules prevent harm (consolidation §6, §7).** | Include absence over complete reach, absence over blind reach, late old evidence, recent conflicting evidence, pre-assertion evidence with unknown validity, a rejected exact inference, a reworded or normalized form of it, and a similar inference supported by genuinely new evidence. Measure false negative closure, silent supersession, repeated rejected proposals, and over-broad rejection that blocks a valid later finding. |
| **Pre-briefing correlation and daily consolidation are enough (consolidation §3).** | Shadow-replay pre-briefing and daily schedules on the same event stream, with faster schedules only as counterfactuals. Measure time to detect, time to a surface that can carry the result, accepted useful outputs per model cost, and what the row cap postpones. Test the cap separately for ordinary proposals and for a critical correction; a cap inherited from claim maintenance is not automatically right for matter creation or health promotion. |
| **Uncertain internal work produces useful, controlled assistance (§2, §6).** | For each candidate, compare silence, an internal-only update, a briefing or next-chat remark, and a consequential proposal. Measure owner acceptance, dismissal, correction, interruption cost, and wording that overstates certainty. Track briefing and next-chat remarks separately from user-initiated chat and from push of asks, results, or confirmations. No proactive action may bypass the existing approval path. |

**The original draft's acceptance rule for the address inference case (its §7) was too prescriptive.** Requiring the back-test to fill the address from that case's receipts alone assumed the answer before the test and could reward aggressive extraction. The revised theory ([consolidation.md §10](../theory/consolidation.md#10-how-we-know-that-it-works)) adopts the better gate: produce only an owner-acceptable **internal candidate** with exact evidence and no claim row before exact approval, or abstain when those receipts do not establish a home address; never confirm it autonomously. Paired negatives must reject a contact, hotel, workplace, and one-off destination. Whether that case alone is enough is itself a label for the owner, not a fact supplied by this research.

**Measure two stages, as LongMemEval does.** First ask whether the pass retrieved the source rows that the owner marked necessary (recall@k and reach). Then ask whether it made the right join, promotion, remark, or abstention. A high final acceptance rate can hide lucky retrieval; high retrieval recall can still produce a wrong or intrusive conclusion.

---

## 5. What not to build from this research

1. **No parallel “short-term episodic store” and “long-term semantic store” that replace the raw record.** Keep one source record and derived, cited, valid-time views. Do not copy the five-layer Anthropic shape or the Generative Agents memory stream as vendor architecture.
2. **No automatic confirmed promotion, especially for health, identity, address, household, or security.** No proximity-only escalation, diagnosis, loop closure, draft fact, or security downgrade. A user confirmation is not a license to stop later validity checks.
3. **No generic reflection tree, wiki, social graph, or six-class profile population as the first product slice.** Recursive reflections are not independent evidence. A representation that costs more than retrieval or grows beyond its source has not earned its place.
4. **No fixed human-profile ontology copied from a benchmark, and no third-party dossiers.** LongMemEval's attribute list constructs benchmark questions; it is not a list of facts Alfred should infer about the owner or other people.
5. **No new hourly whole-history pipeline before a cadence replay shows a surface benefit.** Also avoid unbounded digs and a second consolidation scheduler when the existing passes have not yet been measured on the named cases.
6. **No proactive offer for every matter or inferred gap.** Internal inference can remain silent. Do not add routine permission prompts for local reads, but also do not remove global monitoring controls, dismissal, correction, provenance, or approval for consequential actions.
7. **No model self-confidence, self-rated importance, or learned user simulator as ground truth.** These can be features or experiment tooling. They cannot confirm a claim or stand in for owner labels.
8. **No positive-only demo gate.** A single successful **hospital correlation case** or **address inference case** does not establish the design. Same-time false joins, long-gap counterfactuals, blind reach, other people, old addresses, and correct silence are necessary parts of the gate.
9. **No sensitive production values in public theory or public eval fixtures.** Use abstract case names and synthetic counterfactuals. Do not treat the deferred private-eval-repo decision as permission to leave sensitive details in a public PR.
10. **No single moving “current address” or frequency-based home score.** Keep durable home claims, recurring-place hypotheses, travel episodes, third-party addresses, and one-time GPS fixes distinct. Travel is not a contradiction, and a passed hotel date is not proof of return.
11. **No Maps clone, background GPS tracker, or paid Maps API for the basic chat path.** Start with user-initiated answers and Google Maps URLs that let the device and Google supply current location and live map data. Add structured location reads only for a demonstrated unanswered need.
12. **No durable preference, second-home, employment, or user-act claim from recurrence or one product notice.** Distinct episodes can support a read-time pattern, and connected evidence can support a hypothesis. Neither supplies the authority for a stronger claim by itself.

## Bottom line for the PR

The selected evidence supports Alfred's **raw-record retention, source-linked derived memory, offline correction, explicit temporal evaluation, correct-silence metrics, and recoverable user control**. It does not establish that matters naturally become semantic facts, that proximity reveals intent, that a model knows its own profile gaps, or that the proposed cadence and caps are right.

PR #1910 should treat its lifecycle and inference classes as testable theory, not as human-memory law. Its gap dig should be reviewed as the successor to ADR-0111 D4–D6, with queue priority, demand-time behavior, source order, and budget settled afresh under ADR-0123. Its strongest next proof is an owner-labelled replay that tries to make the proposed system over-infer, and records when it correctly declines to speak, promote, or close a gap.

The revised theory redacts its sensitive production details. The owner still needs to decide how to handle the exposure already present in public PR history. That remediation is independent of the later eval-infrastructure decision.
