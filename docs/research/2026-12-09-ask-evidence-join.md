# Research: how does Alfred join a window's evidence to the right open asks?

**Date:** 2026-12-09
**Question:** By what mechanism does Alfred attribute the evidence of one window to the right open asks, legitimately, with no dump of everything and no blind search? What could have joined the OpenCode notice of 2026-12-08 to its receipt with no model?
**Method:** read-only SQL on production through a Railway tunnel (closed after use, nothing written). I decoded the stored Gmail message (`documents.raw`) of 14 payment mails: headers, body parts, links, and markup. Code read with `path:line`. Primary-source web pages for prior art. Vendor documentation is labeled as guidance. Absent evidence is written as "no primary evidence found".
**Scope note:** this is theory research and proposes no code. It builds on `docs/research/2026-12-09-loop-surfacing-mechanism.md` and on the owner's rules of that date: the ask is the unit, the join is the primitive, each ask has a close date that a model assigns, and the deadline and the default outcome are on the pointer. Those rules are not discussed again here. Section 9 lists the questions for the owner. Section 10 lists what I did not verify.

## 1. Summary

**The short answer.** A join has four possible outcomes, and they are an ordered ladder. Most evidence stops at the first step with no model call. The ladder is in section 1.2. For the incident of 2026-12-09, no identifier joins the two mails. A composite rule on stored data alone returns exactly one candidate, and one field of the ask's history conflicts with it. So that case needs the judge step with cited evidence. Three other pairs in the same mailbox have an exact shared key that no code reads.

### 1.1 Findings that change the plan

1. **The ids exist already for Stripe-to-Stripe pairs.** Each Railway "Confirm your payment" mail and its receipt carry the same hosted-invoice token in a link. It is equal in 3 of 3 pairs (September, October, November). The token is in `documents.content` of each mail. No code extracts it. On 2026-09-24 the briefing said "there's no deterministic work-object key" about a pair that has one. Section 2.2.
2. **The OpenCode pair of 2026-12-08 has no shared identifier.** I list every identifier of both mails in section 2.3. None is in both. This is a proof by enumeration of the stored bytes.
3. **A deterministic composite rule finds the OpenCode receipt, and it finds only that receipt.** The rule: the receipt links to the website `opencode.ai`; the notice is from `console.opencode.ai` with `dmarc=pass`; the receipt states a payment; it is later than the notice; its line item "OpenCode Go monthly subscription" contains the product word of the notice ("Go"); one open ask exists for that merchant, and one receipt is in the window. The rule proves the merchant, the product, and the order in time. It does not prove the invoice.
4. **An amount cannot be a required field.** Two reasons, both in this one case. The receipt shows two amounts: "US$8.00" and "Charged ₹770.49 using 1 USD = 96.3115 INR (includes 4% conversion fee)". The earlier notice of 2026-12-02 for the same ask says "pay $10.00 once". The receipt says US$8.00. So the amount conflicts for a reason that is not the currency. An amount is a field that can agree, conflict, or be absent. It is never a gate.
5. **The existing receipt matcher is blind on both sides of this case.** `payment-reconciler.ts` needs an `acct_` id and an amount on both mails (`packages/assistant/src/tasks/payment-reconciler.ts:18-20`, `:330-336`). The notice has neither. The receipt has the `acct_` id only in links, and the stored `content` of this receipt does not hold it. The matcher would return `not_payment`.
6. **The routing problem is small.** Production has 20 to 45 mails each day in the week before 2026-12-09, and about 2 loud threads each day (60 `action` and `urgent` threads in 30 days). A block on the merchant identity gives zero candidate asks for most mails. The model cost follows from the block. It needs no separate cap.
7. **Legitimacy is not the same as `dmarc=pass`.** All 14 mails pass DMARC. The receipt for OpenCode passes for `anoma.ly`, a domain that the notice never names. The words "OpenCode" and the link to `opencode.ai` are body content, and any sender that passes DMARC for its own domain can write them. The tie from a billing domain to a merchant must be older than the ask. Here it is: the same sender, with the same Stripe account id, sent a receipt on 2026-11-07. Section 4.
8. **No sender markup exists for payments.** 210 stored mails since October carry JSON-LD. All are `EmailMessage` view actions from GitHub and LinkedIn. No mail carries an `Invoice` or `Order` type. No mail of the 14 has a `List-*` header. Each of the 14 is alone in its Gmail thread.
9. **The user-word closure has a built contract and no user of it.** ADR-0115 defines the record that the owner asks for: actor, authority, the message that gave the authority, the run, the cause, and a note. It is built for todos only (`packages/db/src/schema/todos.ts:91-121`). Production has no todo event with a cause, and no todo since September. Section 6.

### 1.2 The decision ladder

Each piece of evidence in the window takes these steps in order. A step that settles the evidence ends the work for that evidence.

| Step | What runs | Input | Result |
| --- | --- | --- | --- |
| 0. Legitimacy | Code | `Authentication-Results`, the From domain, the sender's history | A tier for the evidence: owner of the merchant domain, a payment processor with the merchant's account id, a billing domain bound before the ask, or unknown. Unknown evidence can be shown. It can never close an ask |
| 1. Exact key | Code | Keys of the evidence and keys on each open ask | A shared key attaches the evidence to the ask. With a closing meaning and a legitimate tier, the ask closes and cites the key. No key in common: go to step 2 |
| 2. Block and compare | Code | The merchant identity as the block. Then one comparison vector for each ask in the block | No ask in the block: the evidence is not about an open ask, and the work ends with no model call. One ask and no conflict in the vector: a strong candidate. More than one ask, more than one evidence item, or a conflict: an ambiguous candidate set |
| 3. Judge with cites | Model, then code | Only the ask, its ledger, and the candidate evidence, with full bodies | `same obligation`, `other obligation`, or `cannot tell`, with a quote from each side. Code checks each quote, the order in time, and the tier |
| 4. Acknowledge | Output rule | A candidate set that did not close | The briefing or the chat states both facts and the reason that they did not join. The evidence stays on the ledger of the ask. The ask stays open |

The gates in one sentence each: step 0 decides who may count, step 1 decides identity, step 2 decides which asks a model may see, step 3 decides meaning, and step 4 decides the words.

**Applied to the four cases:**

| Case | Step that settles it | Why |
| --- | --- | --- |
| Railway $6.17, $5.81, $7.22 (confirm, then receipt) | Step 1 | Equal hosted-invoice token. Both mails are from `stripe.com` with the same account id |
| Voyage AI $0.74 and $1.13 (failed, then receipt) | Step 2, strong candidate | No key. The receipt's reply address and link name `voyageai.com`. The amount is equal in one currency. One ask, one receipt |
| OpenCode 2026-12-08 (notice, then receipt) | Step 3 | No key. One candidate. The amount conflicts with the notice of 2026-12-02 |
| A receipt from a merchant with no open ask | Step 2, zero asks | No work |

## 2. The real evidence

### 2.1 What each mail carries

I read 14 mails: three Railway pairs, two Voyage AI pairs, the OpenCode notices of 2026-12-02 and 2026-12-08, and the OpenCode receipts of 2026-11-07 and 2026-12-08.

| Field | Stripe mail from `stripe.com` (Railway, Voyage receipts) | Stripe mail from a custom domain (OpenCode receipts) | Merchant's own mail (OpenCode and Voyage notices) |
| --- | --- | --- | --- |
| From | `billing+acct_…@stripe.com` or `invoice+statements+acct_…@stripe.com` | `invoice+statements@anoma.ly` | `no-reply@console.opencode.ai`, `support@voyageai.com` |
| DMARC | pass, `header.from=stripe.com` | pass, `header.from=anoma.ly` | pass, `opencode.ai`, `voyageai.com` |
| Stripe account id | In the From address and in links | In links only | None |
| `X-Stripe-EID` header | Yes, different for each mail | Yes, different for each mail | None |
| Reply-To | The merchant (`billing@railway.com`, `invoice@voyageai.com`) | `help@anoma.ly` | `help@opencode.ai`, or none |
| Hosted-invoice link | Yes | Yes | None |
| Receipt number | In the subject and the body | In the subject and the body | None |
| Invoice number | In one of the five `stripe.com` receipts | None | None |
| Merchant website link | `railway.com`, `www.voyageai.com` | `opencode.ai` | `opencode.ai/console/wrk_…/go`, `dashboard.voyageai.com` |
| Amount | Yes, with line items | Yes, in two currencies | Voyage: yes. OpenCode 12-02: yes. OpenCode 12-08: no |
| Card last 4 | Yes | Yes | No |
| JSON-LD or microdata | None | None | None |
| `List-*` headers | None | None | None |
| Gmail thread | One mail in each thread | One mail in each thread | One mail in each thread |

`email_triage` adds nothing to these mails. Its `document_ask` and `todo_suggestion` columns are null for all four that I checked, and `document_ask` is set on 2 of 2296 rows. Production has no table and no column for Stripe, an invoice, or an amount.

### 2.2 The Railway pairs: an exact key that nobody reads

The "Confirm your payment" mail links to `invoice.stripe.com/i/<account>/<token>`. The receipt links to `pay.stripe.com/invoice/<account>/<token>`. The token decodes to the account id and a 32-character secret. I compared a hash of the secret for each mail:

| Pair | Confirm mail | Receipt | Secret equal |
| --- | --- | --- | --- |
| 2026-09-23, $6.17 | `doc_romlqjoul238` | `doc_thrvv8bg1h0e` | Yes |
| 2026-10-23, $5.81 | `doc_3alz5d7uw8hh` | `doc_x2ceo3ncm257` | Yes |
| 2026-11-23, $7.22 | `doc_74iqo5tnwddw` | `doc_rp7694hwpqrr` | Yes |

Stripe's documentation says that it "generates a unique URL for the hosted invoice page" and that the URL "includes a secure, long and random identifier" ([Stripe, hosted invoice page](https://docs.stripe.com/invoicing/hosted-invoice-page), vendor reference). So the token names one invoice. An equal token in a demand and in a later receipt is the strongest join that mail can give. It needs no amount, no date window, and no model.

The amount and the line items also agree in each pair, so the existing matcher would pair them too. It never ran with an effect: no todo event in production has the cause `payment_matched`.

The receipt link `dashboard.stripe.com/receipts/invoices/<blob>` holds the account id and bytes that I could not read. I did not use it.

### 2.3 The OpenCode pair: proof that no key joins it

Every identifier of the notice (`doc_xyka67zvmd95`, 13:36:08Z):

- From `no-reply@console.opencode.ai`; Reply-To `help@opencode.ai`; an Amazon SES message id.
- One action link: `opencode.ai/console/wrk_01KXSFZVH04018ERPYK46SPZ8W/go`. Other links: `opencode.ai/docs`, `/changelog`, `/discord`, `github.com/anomalyco/opencode`, `x.com/opencode`.
- Words: "Go", "Default" (the workspace), "Dec 9, 1:31 PM UTC".
- No amount, no invoice number, no Stripe id, no card digits.

Every identifier of the receipt (`doc_nhn7vivivt9c`, 13:38:22Z):

- From `invoice+statements@anoma.ly`; Reply-To `help@anoma.ly`; `X-Stripe-EID`; an Amazon SES message id.
- Stripe account `acct_1RszBH2StuRr0lbX`; a hosted-invoice token; receipt number `2608-8752`.
- One merchant link: `opencode.ai` with no path.
- Words: "OpenCode Go monthly subscription", "US$8.00", "₹770.49", "Paid on 8 December 2026", card "2216".

The intersection of the two lists is the host `opencode.ai` and the words "OpenCode" and "Go". The workspace id `wrk_…` is only in the notice. The account id, the token, and the receipt number are only in the receipt. The organization name `anomalyco` in the GitHub link is similar to `anoma.ly`, and that is a guess, not a key.

The workspace link does join the two notices to each other. The notice of 2026-12-02 (`doc_tgy2w7js9dx0`) has the same `wrk_…` link. So "Your paid Go period in Default ends Dec 7" and "Go in Default ends on Dec 9" are one ask by an exact key.

### 2.4 The rule that would have found the receipt

Applied to stored data alone:

1. The evidence passes DMARC, and its sender is bound to the merchant before the ask opened. `anoma.ly` sent a Stripe receipt with the same account id and the same link to `opencode.ai` on 2026-11-07 (`doc_l55hkdo25by1`).
2. The website link of the evidence has the same organizational domain as the DMARC-aligned From domain of the ask's opening mail: `opencode.ai`.
3. The evidence states a completed payment ("Paid on", "Amount paid US$8.00").
4. The evidence is later than the ask (134 seconds).
5. The product words of the ask ("Go") are in a line item of the evidence.
6. One open ask has this merchant, and one such evidence item is in the window.

All six hold. So the answer to the owner's question has two parts:

- **Deterministic candidate: yes.** Code alone finds this receipt for this ask, and finds no other.
- **Deterministic closure: no.** The ask's own ledger holds the notice of 2026-12-02, which names $10.00. The receipt names US$8.00. Nothing in either mail explains the difference. A rule that closes on conditions 1 to 6 would close across a conflict that it did not read. Condition 5 also depends on the product words of the ask, and a model writes those when the ask opens.

So this case goes to the judge with one candidate. The judge can cite "pay for next month on the Go page" and "OpenCode Go monthly subscription … Paid on 8 December 2026", and it must state the amount difference. Whether that verdict closes the ask, or only tells the user both facts, is question 1 of section 9.

### 2.5 The Voyage AI pairs: the middle case

The failure notice is from `support@voyageai.com`. It has an amount ("$0.74 for November 2026"), a retry date ("Dec 9, 2026"), a default outcome ("your organization will be temporarily disabled"), and no id. The receipt is from `stripe.com` with the account id of Voyage AI, Reply-To `invoice@voyageai.com`, a link to `www.voyageai.com`, and "$0.74 Paid on December 2, 2026". The amounts are equal in one currency, and one ask and one receipt exist. The comparison vector has no conflict. The same holds for the pair of 2026-11-02 ($1.13).

This notice also shows the pointer fields that the owner accepted. The deadline and the default outcome are in the mail's own words.

## 3. The routing problem in Alfred's terms

### 3.1 Where events enter today

| Event | Entry | Store | Identity that it carries |
| --- | --- | --- | --- |
| Mail | Gmail ingest, then triage | `documents` (with the full message in `raw`), `observations` kind `email_message` (3137 rows), `email_triage` | Thread id, sender, and the keys that triage extracts |
| Mail link to a thing | `packages/assistant/src/triage/object-links.ts:143-191` | `observations` kind `email_interpretation` (608 rows) | Vendor keys and provider links |
| Provider event | Reducers behind `objectStateStore.applyEvents` | `integration_objects`, `observations` kind `activity` (3678 rows, GitHub only) | `(provider, kind, external_id)` and the key table |
| Live read | `LOOP_VERIFIERS` (`packages/assistant/src/connections/verified-pull/loop-verifiers.ts:290-304`) | `integration_objects` | The same |
| User word | Chat | `chat_messages`; a todo change writes `todo_events` | None for an ask |

### 3.2 Identity structures that exist today

| Structure | Where | What it joins | Limit |
| --- | --- | --- | --- |
| Vendor key grammars | `proposeReconcileCandidates`, `packages/assistant/src/connections/object-state/reconcile.ts:107` | A mail to an `integration_objects` row | GitHub, Railway, Vercel, and approved MCP only |
| Canonical target ids | `canonicalizeGithubPullRequestUrl`, `canonicalizeGithubTargetId`, `canonicalizeRailwayTargetId`, `canonicalizeVercelTargetId` in `packages/contracts/src/integration-objects.ts:144`, `:198`, `:221`, `:263` | Two spellings of one provider target | One function for each provider |
| Provider sender gate | `isNotificationSender`, `packages/contracts/src/integration-objects.ts:662` | A mail to its provider by the From domain | No authentication check. A list of domains for each provider |
| Subject loop key | `deriveLoopKey`, `packages/contracts/src/loop-key.ts:121` | A re-notification on a new thread, for `previouslySurfaced` | A third grammar: GitHub, issue trackers, monitoring alarms |
| Payment fingerprint | `packages/assistant/src/tasks/payment-reconciler.ts:95-165` | A receipt to an earlier payment mail | `acct_` id, currency, and amount must all be equal (`:330-336`). 48 hours (`:14`). More than one candidate is `ambiguous` (`:157-162`) |
| Mail facts | `readMailFacts`, `packages/assistant/src/knowledge/mail-facts.ts:273` | Nothing yet. It keeps the `Authentication-Results` header "for the DMARC check" (`:121-122`, `:268`) | No reader uses that field |
| Thread id | `documents.source_thread_id` | Replies in one conversation | Transactional mail does not thread. Gmail puts a message in a thread only when the `References` and `In-Reply-To` headers are set and the subject matches ([Gmail API, threads](https://developers.google.com/workspace/gmail/api/guides/threads), vendor reference) |

Five structures answer the same question in five grammars. The payment fingerprint is the only one that compares two mails, and it has the right safety rule: ambiguity keeps the ask open.

### 3.3 The shape of a router

The router is one module, and it is the owner of the ask ledger from the first research document. It runs on each bounded window. It does four things:

1. **It reads keys from each evidence item with one extractor.** The extractor has no vendor list. It collects every link with its host and path, every id-like value with its label, the From domain, the Reply-To domain, and the authentication result. This is `collectProviderLinks` made general, with no provider gate. The Stripe token, the `wrk_…` id, and a pull request URL are all results of the same read.
2. **It keeps keys on each open ask.** The opening pointer gives the first keys. Each attached evidence item adds its keys. So the Railway ask holds the invoice token from the confirm mail, and the OpenCode ask holds the workspace id and the merchant domain.
3. **It applies the ladder of section 1.2.**
4. **It appends the result to the ledger of the ask**, with the step that decided and the fields that agreed or conflicted.

**The comparison vector of step 2.** Each field has three values: agrees, conflicts, or absent.

| Field | Agrees when | Note |
| --- | --- | --- |
| Merchant | The organizational domains are equal, or a processor account id is equal, or a bound billing domain | This is the block. Without it no vector exists |
| Meaning | The evidence states an outcome that the ask waits for (paid, merged, delivered), or a new attempt (failed again, reminder) | A failed attempt attaches to the ask. It never closes it |
| Order | The evidence is later than the opening pointer | An earlier receipt is another purchase |
| Horizon | The evidence is before the close date of the ask, or soon after it | Section 5 |
| Amount | Equal in the invoice currency | Compare the billed amount. The charged amount in the card currency is a second value |
| Period or product | The line item names the product or the period of the ask | From the pointer's words |
| Payment method | The card digits are equal | Weak. One card pays many merchants |
| Uniqueness | One open ask in the block, and one such evidence item in the window | The `payment-reconciler.ts` rule |

**Ordered rules, not a summed score.** A summed weight needs match probabilities for each field, and Alfred has tens of pairs, not thousands. Ordered rules on the vector give the same three regions with reasons that a person can read: no conflict and unique is a strong candidate; any conflict or a second candidate is ambiguous; no merchant is not a candidate. Section 7 gives the source of this shape.

**Why this is not a dump and not a blind search.** The judge never sees the window. It sees one ask and the evidence that the block admitted for it. The search never asks "is there any receipt". It asks which evidence shares the merchant of an open ask, and then compares.

### 3.4 Volume

| Measure | Production value |
| --- | --- |
| Mails each day, 2026-12-02 to 2026-12-08 | 44, 36, 30, 20, 8, 22, 25 |
| Threads labelled `action` or `urgent`, 2026-11-09 to 2026-12-09 | 60 |
| Threads labelled `receipt` in the same time | 41 |
| Mails with an `X-Stripe-EID` header, all time | 12 |
| Receipt senders with more than one receipt on one day | Uber (9 receipts on 5 days), Myntra, Zomato, District |

With about 2 new asks each day and close dates of days to weeks, the open set is tens of asks. A block on the merchant leaves most of the 20 to 45 daily mails with no candidate. I estimate fewer than five judge calls on a normal day. This is an estimate from the counts above and not a measurement.

The last row is the reason for the uniqueness field. An open ask about one Uber ride must not close on the receipt of another ride.

## 4. Legitimacy

Legitimacy answers one question for each evidence item: may this sender speak for this merchant about this obligation?

| Tier | Test | Examples from the 14 mails | May close an ask |
| --- | --- | --- | --- |
| A. The merchant's own domain | `dmarc=pass`, and the From organizational domain is the domain of the ask's opening mail | `console.opencode.ai` and `opencode.ai`; `voyageai.com` | Yes |
| B. A payment processor that names the merchant by id | `dmarc=pass` for the processor's domain, and the processor account id is bound to the merchant | `billing+acct_1HNrvlCJoPsRzQsd@stripe.com` for Railway | Yes, when the binding is older than the ask or the mail shares an exact key with the ask |
| C. A billing domain bound to the merchant | `dmarc=pass` for a third domain, and that domain sent mail for this merchant before the ask opened | `anoma.ly` for OpenCode, bound on 2026-11-07 | Yes, through the judge |
| D. Unknown | Passes DMARC for a domain with no earlier tie to the merchant, or fails DMARC | A first receipt from a new billing domain | No. It is shown with its sender |

The reasons for each rule:

- **DMARC authenticates a domain, not a name.** In relaxed mode the signing domain and the From domain must have the same Organizational Domain ([RFC 7489, section 3.1](https://www.rfc-editor.org/rfc/rfc7489#section-3.1)). The display name is outside the check: "display name attacks are out of scope for DMARC" ([RFC 7489, section 12.4](https://www.rfc-editor.org/rfc/rfc7489#section-12.4)). So "OpenCode" in a From header proves nothing.
- **A custom billing domain is normal.** Stripe sends from `stripe.com` by default, and a merchant can change this to its own domain with its own DKIM and DMARC records ([Stripe, custom email domain](https://docs.stripe.com/get-started/account/email-domain), vendor reference). So a receipt domain that differs from the product domain is expected, and the receipt domain alone does not name the merchant.
- **A body link is not a tie.** Any sender can link to `opencode.ai`. A lookalike domain that passes DMARC for itself, names the merchant, and says "paid" would close a real payment ask if a link were enough. A false close of a payment ask is the worst error in this area (`CONTEXT.md:21`).
- **So the tie must have a history.** A binding is one stored fact: this sender domain, or this processor account id, spoke for this merchant at this time, in this mail. It is the same idea as the learned domain of ADR-0122 decision 1a (`docs/decisions/ADR-0122-sources-state-facts-and-pointers-and-a-loop-carries-its-proof.md:101-108`). That decision learns a domain from reads that confirm it. Mail-only merchants have no read, so the rule here is weaker: age before the ask, and a stable processor id. Question 3 of section 9.
- **A receipt for another purchase is a legitimate mail about the wrong obligation.** Legitimacy does not catch it. The order, the horizon, the product, and the uniqueness fields of step 2 catch it.

Organizational-domain comparison needs a public suffix list ([RFC 7489, section 3.2](https://www.rfc-editor.org/rfc/rfc7489#section-3.2)). `packages/contracts/src/domain.ts:73` has `isDomainOrSubdomain`. I did not find a function there that gives the organizational domain of a host.

## 5. The close date and the decay

The owner's rule: each ask gets a close date at open, nothing drops before it, and after it the ask goes quiet unless proof or the user's word completes it.

### 5.1 Where the date comes from

| Source, in order | Example from production | Stored with the date |
| --- | --- | --- |
| 1. The deadline on the pointer, in the source's words | "Go ends on Dec 9, 1:31 PM UTC"; "retry your payment on Dec 9, 2026"; an application that "closes December 12"; "stops working … on December 8" | The quote and the document |
| 2. A later evidence item moves it | The OpenCode notice of 2026-12-02 says Dec 7, and the notice of 2026-12-08 says Dec 9 | Both quotes. The newest stated date wins |
| 3. The model's estimate, when no source states a date | The Railway "Confirm your payment" mail states no date | The reason in one line, and the mark `estimated` |
| 4. The user's word | "remind me again next week" | The message |

The date has a source mark: `stated`, `estimated`, or `user`. An `estimated` date must never be shown to the user as a deadline. This keeps the owner's rule of "no inferred drift": the pointer holds only what the evidence says, and the estimate is a field of the ask, not of the pointer.

A class heuristic for case 3 has no data behind it yet. I recommend that the model gives the estimate with its reason, and that the eval cases of the first research document measure it, before any table of classes exists.

### 5.2 What happens over the life of an ask

| Time | Behavior |
| --- | --- |
| Open | The ask is in the set that the briefing and the chat can read. Evidence attaches through the ladder |
| Before the close date | The ask stays. It does not drop. How often the briefing names it is a separate rule: see question 5 |
| Evidence closes it | Complete, with the cite. One recap line |
| The close date passes with no proof | One last statement: the date passed, and Alfred saw no evidence of the outcome. Then the ask is quiet |
| Quiet | The ask is not in the briefing. It stays on the ledger, it still takes evidence, and the chat can answer about it. Late evidence can still complete it, and that is news |
| The user's word | Complete, with the record of section 6 |

"Quiet" is a demotion and not a closure. This agrees with "absence never closes" (`CONTEXT.md:19`) and with "demote, never bury" (`CONTEXT.md:21`).

The Prisma case shows why the cadence matters. It was named in 24 of 28 briefings in two weeks. Under this model it has two stated dates (December 1, then December 8), one statement at each horizon, and no proof. It goes quiet after 2026-12-08 unless the user speaks.

## 6. The record of a user-word closure

The owner's example: the user says "stop reminding me about this", and Alfred can say later "we marked this complete because you said so on Dec 12".

### 6.1 What the record must hold

| Field | Why |
| --- | --- |
| The ask | Which ask closed |
| The actor and the authority | The user, by the user's own request |
| The message: thread id, message id, and the exact words | The later answer quotes the words and the date. A paraphrase would drift |
| The time | "on Dec 12" |
| What the user's word means: `done`, `not needed`, or `stop` | "Stop reminding me" is not "I paid". The record keeps the user's words and does not claim an outcome |
| What Alfred knew at that time | The state of the ledger: no proof, or evidence that did not join. So the later answer can say "you said so, and I had seen no receipt" |
| The run and the tool call | Which run wrote the change |

### 6.2 What Alfred already has for it

- **The attribution contract is built.** ADR-0115 gives each state change an actor, an authority, an authority reference, a run, a tool call, a closed cause code, and a note (`docs/decisions/ADR-0115-every-state-change-names-its-actor-and-authority.md:8`). The authorities are `user_direct`, `user_request`, `instruction`, and `policy` (`packages/contracts/src/attribution.ts:24-29`). A database trigger copies the record into an append-only table. It exists for todos only: `todo_events` (`packages/db/src/schema/todos.ts:91-121`), with the causes of `packages/contracts/src/todos.ts:42-60`. Only slice 1 of ADR-0115 is built.
- **The ledger shape is decided.** The check log of ADR-0122 is an observation family for each loop, with head dedup (`ADR-0122…md:449`). `observations` already holds 36 `user_standing_instruction` rows, so a user statement as an observation has a precedent.
- **A todo has a due date** (`packages/db/src/schema/todos.ts:68`) and a dismiss tool (`alfred.todos.dismiss`, `packages/contracts/src/tools.ts:460`). No todo has been created since September, so the todo is not the carrier today.
- **Notes and matters are not built** (`docs/theory/memory.md:498-513`). The memory theory keeps the user's own words in the header of a matter (`docs/theory/memory.md:119`), which is the same need.
- **The reader is missing.** The memory theory says "Chat cannot read briefings today" (`docs/theory/memory.md:511`). For the later answer, chat must read the ask ledger. That is one more reader of the one owner module.

### 6.3 One boundary to guard

"Stop reminding me about this" closes one ask. It is not a standing instruction. The built suppression path stores a sender or a domain and binds every consumer (`CONTEXT.md`, Suppression standing instruction). If the same words reached that path, one closed ask would mute a whole sender. The chat step must decide between "this ask" and "this class" before it writes, and must ask when it cannot tell. Question 6 of section 9.

## 7. Prior art that changes the design

| Source | What it says | Consequence |
| --- | --- | --- |
| Fellegi and Sunter, "A Theory for Record Linkage", JASA 64(328), 1969, [doi:10.1080/01621459.1969.10501049](https://doi.org/10.1080/01621459.1969.10501049) | A pair of records gets a comparison vector, and a rule assigns the pair to link, possible link, or non-link. I confirmed the citation through Crossref. The publisher page refused the request, so I did not read the text in this session, and this row states the paper's model from memory | The three regions are the three outcomes that the owner wants: close, acknowledge, nothing. The vector is the right shape. The weights are not: they need match and non-match frequencies from a large file, and Alfred has tens of pairs |
| [Microsoft Dynamics 365, invoice matching](https://learn.microsoft.com/en-us/dynamics365/finance/accounts-payable/accounts-payable-invoice-matching) (vendor guidance) | Two-way matching compares the invoice price with the purchase order. Three-way matching also compares quantity with the product receipt. A discrepancy over a set tolerance is flagged for a person | Accounts payable never matches on the amount alone. It matches documents that name each other, then compares amounts inside a tolerance, then sends the rest to review. That is steps 1, 2, and 4 |
| [Stripe, automatic reconciliation](https://docs.stripe.com/invoicing/reconciliation) (vendor reference, marked deprecated) | Stripe matches a bank transfer to an invoice "by checking for an invoice number in the memo field". With no match it fulfils "the oldest outstanding invoice of the same amount" | The first rule is a key join. The second rule is a guess that Stripe can make because it owns both sides. Alfred owns neither side and must not copy it |
| [Stripe, hosted invoice page](https://docs.stripe.com/invoicing/hosted-invoice-page) (vendor reference) | A unique URL for each invoice with a long random identifier. The URL expires 30 days after the due date | The token is a key for one invoice. The expiry matters only for a fetch, and the join needs no fetch |
| [Stripe, the Invoice object](https://docs.stripe.com/api/invoices/object) (vendor reference) | An invoice has `number`, `hosted_invoice_url`, and `receipt_number`, "the transaction number that appears on email receipts sent for this invoice" | The receipt number is on the receipt only. It joins a receipt to an invoice in the API, not to an earlier mail |
| [Stripe, custom email domain](https://docs.stripe.com/get-started/account/email-domain) (vendor reference) | Default sender `stripe.com`; a merchant can use its own domain | Explains `anoma.ly`. Section 4 |
| [RFC 7489](https://www.rfc-editor.org/rfc/rfc7489) | Alignment by Organizational Domain; display names are out of scope | Section 4 |
| [Gmail API, threads](https://developers.google.com/workspace/gmail/api/guides/threads) (vendor reference) | Thread membership needs reply headers and a matching subject | A thread id joins replies only |
| [PagerDuty, alert events](https://docs.pagerduty.com/developer/send-alert-event) (vendor reference) | `dedup_key` correlates a trigger with its resolve | Step 1 is this model. It works only when the sender carries the key in both events |

For currency conversion on receipts, I did not retrieve a Stripe page that describes the "Charged … using 1 USD = …" line. The fact in finding 4 is from the stored receipt itself. For the Linear and GitHub identity sync, the first research document has the source, and nothing new applies here: the owner of the link states the link.

## 8. What changes in the plan of the first document

- **The key extractor comes before the judge.** The first document put the judged verdict at slice 3. Step 1 of the ladder is cheaper, it is deterministic, and it settles the Railway class with no model. It also gives the judge fewer cases.
- **A pointer needs three more things than the first document listed:** the merchant identity (domain, and processor account id when present), the product or period words, and every link key of the opening mail. The deadline and the default outcome are already accepted.
- **A binding store is new:** which billing domain or processor account spoke for which merchant, since when, with the mail that showed it.
- **`payment-reconciler.ts` is the precedent and not the base.** Its uniqueness rule and its negation checks (`packages/assistant/src/tasks/payment-reconciler.ts:22-29`) carry over as fields of the vector. Its required triple of account, currency, and amount does not.
- **The eval cases have ground truth now.** The three Railway pairs must settle at step 1, the two Voyage pairs at step 2, and the OpenCode pair at step 3 with the amount difference stated. A receipt from Uber with no open ask must cause no model call.

## 9. Questions that only the owner can settle

1. **Does a strong candidate from step 2 close the ask without the judge?** The Voyage pairs have no conflict and no key. I recommend that step 1 closes by code and that step 2 always passes its candidate to the judge, because one of the compared fields (the product words) comes from a model. The cost is one small call.
2. **When the judge says "same obligation" and one field conflicts, does the ask close?** This is the OpenCode case: paid, and US$8.00 where the earlier notice said $10.00. The choices are: close and state the difference in the recap, or stay open and acknowledge. I recommend close with the difference stated, because the user can check one number, and a repeated reminder of a paid bill is the failure that started this work.
3. **How old must a binding be, and what makes the first one?** A new billing domain has no history on its first receipt. The choices are: acknowledge only on the first, or accept a Stripe structure (the `X-Stripe-EID` header with DKIM alignment for the From domain) as enough. The header is not authenticated content, so I recommend acknowledge on the first.
4. **Does a mail in tier D reach the user at all?** A lookalike "paid" mail next to a real ask is a signal of phishing. It can be an item of its own.
5. **How often does the briefing name an ask between its open and its close date?** "Nothing drops before the close date" settles the set. It does not settle the cadence. The choices are: at open, at each new evidence item, and near the date; or in each briefing.
6. **Who decides between "this ask" and "this class" for the user's word?** See section 6.3.
7. **Does the estimate for a missing deadline come from the model alone, or from a table of classes that the owner writes?**
8. **How long after the close date does late evidence still complete an ask as news,** and when does it attach in silence?

## 11. Owner decisions (2026-12-09, chat, rounds 2 and 3)

1. **Step-2 strong candidates go to the judge.** The owner explained the
   OpenCode conflict himself: he chose not to renew at $10.00 and paid $8.00
   for one more month instead, intending to renew later. The intent lived
   outside the data. The acknowledgement exists for exactly this case.
2. **The split principle, in the owner's words:** the deterministic parts are
   the core of the application, so it performs well; the non-deterministic
   parts go to the agent, "where the magic happens". The ladder of section 3 is
   that principle: code closes what a key or a read proves; the judge settles
   everything else with cites.
3. **Discrepancies are acknowledged in the next briefing,** in the chatty voice
   already agreed for the harness ("a PS or a non-PS paragraph"). "Part of
   confronting and getting things out."
4. **One owner for the ask ledger.** Own tick; the briefing triggers a refresh
   when the last tick is stale; chat and workflows read the same ledger.
5. **The user's word closes via chat reply,** with the reason stored and
   citable in a later chat answer.
6. **Todos exist only when the user's action-items feature is toggled on.** No
   todo is created without that toggle. The ledger can still query and suggest
   closures.
7. **A review surface for agent-suggested ask actions** (close, merge, drop),
   ranked by certainty, with the reasoning and the cites visible; bulk-clear
   for the confident ones, per-item review for the rest. The owner named this
   requirement directly. **ADR-0132** is the home: it already designs the
   proposal with action, reason, and sources on the same approval path
   (accepted 2026-11-22, not built). Ranking and bulk-clear are amendments to
   it. In the composition: a step-1 deterministic join closes directly; step-2
   and step-3 outcomes become proposals; a chat user-word closes directly.

Open from section 9 that the owner has not answered: questions 3 (binding age;
the agent recommends acknowledge-on-first for a new billing domain) and 4
(whether a tier-D lookalike mail reaches the user as its own item). Both go to
the ADR draft as agent recommendations marked for owner review.

## 10. What I did not verify

- I compared a hash of the invoice secret for the three Railway pairs. I did not test a pair from a second Stripe merchant, because no other merchant in the mailbox sends both the demand and the receipt through Stripe.
- The stored `content` of the OpenCode receipt of 2026-12-08 does not hold the account id or the token, and the `content` of the receipt of 2026-11-07 does. I did not find the cause.
- I did not read the text of Fellegi and Sunter in this session.
- I did not find where `footprint.ts` and `gmail-edge-fold.ts` compute a registrable domain. A search matched those two files and I did not read them.
- The estimate of fewer than five judge calls each day is not measured.
- I read 14 mails of three merchants, all paid with one card. Other processors (Razorpay, Paddle, the app stores) and bank or card alerts are not in the sample. Section 3.4 shows that such senders exist in the mailbox.
- I did not test the rule of section 2.4 against the whole mailbox for false candidates.
- I did not read ADR-0115 past its decision paragraph, or ADR-0113.
