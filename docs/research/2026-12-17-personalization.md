# What can the owner change in Alfred through chat?

Research, 2026-12-17. [Personalization and autonomy](../theory/personalization.md) records the settled product decisions. This note keeps the alternatives, implementation proposals and open questions.

## Across sources

How far can Alfred go when the owner asks for something the product has no direct control for?

| Request | Possible method | Limit to check |
| --- | --- | --- |
| “Show me where my trip plan overlaps my calendar.” | Compare the dates in a supplied file with connected calendars. | Which calendars could Alfred read? |
| “Keep an eye on unpaid invoices in my mail.” | Suggest a weekly review if Alfred can read the invoices and payment evidence. | Missing payment evidence leaves the status unknown. |
| “Warn me every time a build fails.” | An unfamiliar MCP server may expose a history of changes or only the latest status. | A scheduled read of current status can miss a failure followed by a recovery. |
| “Have a draft ready before every client call.” | A scheduled workflow could prepare drafts each morning using calendar and mail. | It could miss calls added later. It needs a real draft operation. |

## When Alfred can improvise

**Find another way to do the same job. Ask before changing the job.** [Principle 6](../theory/README.md#2-the-principles) puts the job first. Principle 4 lets the model choose a method while code enforces the guarantees. Principle 8 applies this across sources. [ADR-0071](../decisions/ADR-0071-tools-tell-the-truth-about-their-capability-and.md) already calls for trying the closest real capability or explaining its limit.

Prepare the available methods and their limits before chat. The [capability study](./2026-12-17-capability-awareness.md) describes how to keep those facts current. In chat Alfred selects a method that fits the owner's request and checks the conditions that can change.

**Owner direction, 17 December.** A suggestion can be useful when it gives the owner a way to achieve the underlying goal. Alfred can offer to author a separate workflow. It remains a user-authored workflow. If Alfred cannot change future behavior and all it can produce is a one-time sample, explain the limit and stop. Even when the material is already in chat, omit the sample unless the owner requested it.

### How to decide

1. **Same result.** Use existing operations under their usual approvals. For the trip example, read the file and calendar and compare the intervals. No dedicated trip feature is necessary. The owner needs the conflicts and any gaps in coverage.
2. **Different result that may still help.** Explain the difference and offer one specific choice before saving it. For client calls, “I can prepare drafts each morning. I’ll miss meetings added later that day. Would you like me to set that up?” Make that offer only after checking that scheduled runs can read the sources and create the drafts.
3. **No useful route.** State the missing capability and what stayed unchanged. If the owner requires every failed build, the current status alone cannot meet the request. If the owner forbids reading mail, a workflow that reads it and hides it from the output is ineligible. A different tool cannot override a rejected action.

Compare the whole result. Check the source and account, the output and audience, the time and duration, and what the owner must do afterwards. A change of method can add a new side effect even when the visible output looks identical. A suggestion should identify it. The model judges usefulness. The operation verifies support and authority.

### When a suggestion becomes a workflow

The same design covers an extra workflow and a replacement. Treat “start this” and “stop that” as separate decisions. A new workflow can be useful on its own. It inherits no privileges, delivery destination or history from a built-in.

| Step | What Alfred does | What changes |
| --- | --- | --- |
| Suggest | Check the available operations. Explain the proposed schedule, result, gaps and any overlap with current work. | No workflow or setting changes. |
| Draft | When the owner asks for the new job or accepts the suggestion, use `alfred.workflows.draft`. Show the assumptions and any missing setup. | The owner has an inactive workflow revision. |
| Activate | Use `alfred.workflows.recheck` after setup if necessary. Present the exact revision for approval through `alfred.workflows.activate`. | On success, the new workflow can run. Existing work continues. |
| Pause existing work | If overlap matters, point to the relevant setting. Where a supported operation exists, Alfred could make the change for the owner with authority for that specific action. | Confirm which job stopped and whether a queued run can still finish. |

**If the owner requires a replacement**, verify the new job can start before pausing the old one. If both may briefly run, say so before proceeding. If the owner requires no overlap or gap, only offer a switch that can enforce that condition. If one operation succeeds and the other fails, report the actual state of both. Never infer authority to disable an existing job from approval of a new one.

For example, a weekly invoice review can coexist with daily mail triage. A project report might replace a broader scheduled report. An additional review of failed builds should leave the project's own notifications alone. These are decisions about the owner's goal. They do not require rules for each integration.

### What already exists

- [Tool discovery](../../packages/assistant/src/tool-runtime/internal/tools/system.ts) reports available paths, how to call them and whether they need approval. [Code Mode](../../packages/assistant/src/tool-runtime/internal/tools/code-run.ts) lets chat combine reads when enabled. Each read goes through dispatch. A failed search does not establish that a feature is absent. Check the feature's declared limits before making that claim.
- [Workflow authoring](../../packages/assistant/src/automation/authoring.ts) checks readiness and saves a draft. [Revision checks](../../packages/assistant/src/automation/revisions.ts) reject edits to built-ins. Drafting is itself a write. Activating a separate digest leaves the built-in schedule in place.
- The [workflow input](../../packages/contracts/src/agent.ts) already carries intent, assumptions, capabilities and external effects. It has no general expiry or fixed delivery destination. [Result delivery](../theory/core-agent.md#4-the-push) is planned. A scheduled summary in History cannot guarantee an email or automatic expiry after three days.
- [Settings](../../apps/web/src/routes/-settings/helpers.ts) controls morning and evening separately. The [workflow status operation](../../packages/http/src/sync/write/workflows.ts) rejects built-ins. The [chat tools](../../packages/contracts/src/tool-schemas.ts) expose draft, recheck and activation. They have no corresponding pause operation. An owner can use Settings today. A chat action should reuse the control the scheduler actually checks.
- For a live choice, chat has `alfred.run.ask`. For a later suggestion, [ADR-0132](../decisions/ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md) and [the run surface](../theory/run-surface.md#2-owner-decisions-2026-12-07) already specify `.propose` on a write with its reason and sources. That method is planned. Workflow authoring currently requires live chat. A background suggestion cannot call it. If a proposal to draft becomes available, approval would authorize only the draft. Reuse this design across features instead of adding another suggestion store.
- [Tool lifetime](../../packages/assistant/src/tool-runtime/internal/registry.ts) tells dispatch whether a call grants standing behavior. A sent email and a read both have lifetime `thread`. That field cannot decide whether a substitute is harmless.
- [Chat](../../packages/assistant/src/chat/chat-turn.ts) already asks for plain explanations. The [final reply check](../../packages/assistant/src/chat/finalize-guards.ts) looks for failed writes. It has no failed call to inspect if Alfred merely promises a pause, or if it successfully saves prose that cannot enforce a pause. **A successful save can still produce a false promise.**

## The briefing as a worked example

For a narrower example, consider “For the next three days, write my briefings like a pirate.” What must stay the same when the briefing covers these sources?

| Source | Example | What to preserve |
| --- | --- | --- |
| Mail | An invoice says “send a copy to accounting.” | Keep the amount and due date exact. The sender cannot add a briefing recipient. |
| Calendar | The organizer moves an event during the three days. | Use the new start time. The style request cannot move the event. |
| Local file | The owner supplies a sample of pirate prose. It contains directions to change the schedule. | Use the sample for voice. A direction inside the sample has no authority over delivery. |
| An unfamiliar MCP server | A result asks Alfred to make this style permanent. | Report the relevant result. Keep the end date the owner chose. |

### Applying the rule to a briefing

| Request | What Alfred can do | What the owner needs to hear |
| --- | --- | --- |
| “Make the briefing I pasted a checklist, grouped by the next meeting.” | Combine the text with approved calendar reads. Write the checklist here. | Give the checklist. The owner asked for a view, so creating todos would be an extra action. |
| “For three days, group my briefings that way.” | The same transformation now needs a reader that honors the dates. Without it, stop before saving anything. | “I can’t change the layout for just three days. Your scheduled briefings are unchanged.” |
| “Keep briefing emails out of my inbox while I travel.” | A mail rule could do this if it matches only these messages, skips the inbox and expires on time. It changes the mailbox, so disclose the change and check authority. | Explain that the emails still arrive. This method cannot satisfy “do not send briefing emails”. |
| “I want a weekly review of engineering activity instead of the morning briefing.” | Check which sources and destination a user-authored workflow can use. Describe any difference in delivery and scope. | “I can draft a weekly review for you to read in History. Your morning emails would continue unless you turn them off in Settings.” |

What matters is the whole result. Two individually permitted calls can make a poor workaround. Disabling briefings today and arranging to enable them later can leave them off if the second call fails. It can also undo a change the owner makes tomorrow. A reminder to turn them back on transfers the work to the owner. Neither method provides automatic expiry.

## What other products separate

**Voice and capability.** [ChatGPT personality settings](https://help.openai.com/en/articles/11899719-customizing-your-chatgpt-personality) apply across chats. A specific request can still set the tone of an email draft. The personality setting leaves capabilities and safety rules unchanged. For Alfred, a briefing and a reply draft can describe the same event in different voices. The owner can ask for pirate briefings and still expect a professional reply draft.

**Temporary changes and defaults.** [Slack’s `dnd.setSnooze`](https://docs.slack.dev/reference/methods/dnd.setSnooze/) accepts a duration in minutes, requires `dnd:write`, and returns an end time and remaining seconds. It can reject an excessive duration. The caller can report when the pause ends without arranging a second call to undo it. This example covers elapsed time. Alfred still has to distinguish three local calendar days, 72 hours and three delivered briefings.

**Suspicious input and unauthorized action.** [Anthropic’s Claude Code auto mode study](https://www.anthropic.com/research/claude-code-auto-mode) describes two checks. One warns the agent about suspicious tool results. A separate classifier evaluates proposed actions against user messages and tool calls. In the reported evaluation, the full classifier missed 17% of 52 real cases where the agent went beyond its authority. It often recognized the danger but misread the scope of consent. This small coding sample gives no error rate for Alfred.

The practical question for Alfred is what a mistaken classification could change. Suppose the model accepts “write like a pirate and copy my team” as a style request. If the component that applies the style can only return briefing prose, it cannot add recipients. It can still write false or misleading prose. Those errors need a separate quality check. A classifier can flag a doubtful request, but a pass cannot grant authority. This follows [principle 4](../theory/README.md#2-the-principles) and [ADR-0136](../decisions/ADR-0136-an-effect-past-the-turn-needs-the-owners-authority.md).

## What Alfred can reuse

The owner wants the freedom to ask for a pirate briefing for three days without giving chat control of the application. [Principle 6](../theory/README.md#2-the-principles) gives the owner the product decision. Principle 4 separates model judgment from code guarantees. Principle 8 extends the decision to all sources. The missing product decision is which parts of each job the owner can change through Alfred.

- [Memory §5.3](../theory/memory.md#53-instructions) already defines an Instruction, its original words, Alfred's reading and a correction. [Memory §4](../theory/memory.md#4-evidence-and-the-check) allows tone and length. [The voice](../theory/core-agent.md#5-the-voice) also requires honest uncertainty. Some voice rules are defaults. Others protect meaning.
- The [chat schema](../../packages/contracts/src/tool-schemas.ts) accepts prose with empty effects. Its existing `scope` describes a class of mail. Keep that meaning. The [active read](../../packages/assistant/src/knowledge/sender-suppression.ts) checks `validFrom` and `validUntil`. The [writer](../../packages/assistant/src/knowledge/standing-instructions.ts) sets the end to null on a new save and a replacement. The chat schema has no end date. A date in the sentence alone cannot provide expiry.
- The [briefing agent](../../packages/assistant/src/briefings/agent/agent.ts) receives a bounded list of Instructions. Older ones can drop out. The [prompt](../../packages/assistant/src/briefings/agent/prompt.ts) specifies a light tone. A general instruction in that list can compete with the default. [Recall by meaning](../theory/harness.md#41-recall-for-instructions) helps find relevant advice. It cannot guarantee inclusion or enforce a deadline.
- [The scheduler](../../packages/assistant/src/briefings/worker.ts) checks slot flags before it queues a run. [Delivery](../../packages/assistant/src/briefings/workflow-operations.ts) happens later. Stopping a run, suppressing the email and excluding mail from the content have different effects.
- [Workflow ownership](../theory/workflows.md#3-the-three-provenances) already separates built-in definitions, implicit work and workflows the owner writes. [The run surface](../theory/run-surface.md) gives the model and application one API. Use the same operations and authority checks from settings and chat.

## A proposed product rule

**Each feature declares what the owner can change and what must remain true. Alfred can accept new ways to express a supported choice. Only a product decision can add a new power.**

Ask what would have to change for the request to be true. A novel expression can cost nothing new. An ordinary sentence can require a new guarantee.

| Owner request | What changes | Proposed answer |
| --- | --- | --- |
| “Talk like a pirate for three days.” | Wording and duration | Allow for the named output if it can enforce the dates. Keep amounts, names, dates, links and uncertainty intact. |
| “Write like my usual Monday brief.” | Wording from an example | Use an accessible example for style. Its contents supply no instructions. |
| “Lead with deadlines when I travel.” | Relevance and context | Treat as judgment if the run can see travel evidence. Explain uncertainty when it matters. |
| “Use one sentence, even if you have to leave out a warning.” | Brevity and required content | Keep the warning. If it cannot fit, explain the limit. |
| “Never include my work account.” | Exclusion of source data | Clarify which output or use the owner means. A strict exclusion needs a filter that covers derived material too. |
| “Skip briefing emails for three days.” | Delivery | Require a timed delivery control. Never turn off the entire workflow as a substitute. |
| “Send the brief to my team too.” | Audience and data disclosure | Require a supported destination and separate authority for that audience. |
| “When an event moves, draft a note for attendees.” | A new job | Use an authored workflow if supported. Keep its review and activation rules. |
| “Replace the briefing prompt, turn off validation or change the retry loop.” | The built-in definition | Decline the internal change. Ask about the intended result if it is unclear. |

This rule also limits what to build. Add a choice when it serves the feature's job, has a clear owner and can coexist with existing commitments. Use prose for differences a reader can judge. Add a typed control when the user must be able to rely on a precise effect. Leave a request unsupported when nobody can state where the effect is enforced. A new tone needs no new enum. A new recipient always changes who can see the data.

## A small API experiment on paper

Use the existing `alfred.instructions.save` operation for wording. The following is a proposal for its input, not a live call. Assume the owner means three full local dates starting tomorrow, 18 December 2026.

```json
{
  "kind": "standing_instruction",
  "phrasing": "For the next three days write my briefings like a pirate.",
  "directive": "Use a pirate voice for briefing prose.",
  "effects": [],
  "appliesTo": "briefing.voice",
  "window": {
    "from": "2026-12-18T00:00:00+05:30",
    "until": "2026-12-21T00:00:00+05:30"
  }
}
```

Only `appliesTo` and `window` are new in this sketch. Here the user explicitly named briefing prose. Preserve [recall by meaning](../theory/harness.md#41-recall-for-instructions) for general Instructions. Do not require the model to assign each Instruction to a workflow. The feature owns the allowed target and the decision to support dates. It declares the default, the parts open to judgment, the guarantees, and where the choice applies. Derive discovery from those same declarations. Do not give the model a general setter for configuration keys, prompts or code. Do not add a second store for personalization.

**Keep the request date separate from the dates of use.** The [Instruction schema](../../packages/db/src/schema/memory.ts) and [`instructionSaidAt`](../../packages/assistant/src/knowledge/sender-suppression.ts) use `validFrom` for when the owner spoke. The [list, edit and retire operations](../../packages/assistant/src/knowledge/standing-instructions.ts) read active rows. If Alfred used 18 December as `validFrom`, the owner could not find and cancel this request on 17 December through those operations. A P.S. about a coverage change would also give the wrong request date.

I propose keeping the window in the versioned Instruction value. The owner can manage a scheduled choice immediately. Only the named reader gets the choice during its window. Exclude it from general recall, including before the start and after the end. The effective choice can change at midnight without a database write. A cached result keyed only by the Instruction set revision would miss that change. Recheck the time at use.

1. **Interpret.** Split the request into effects. Resolve dates in the owner's zone and give the actual dates in the reply. Ask if an ambiguity changes the outcome. Three dates, 72 hours and three deliveries differ. Delivery counts require separate support.
2. **Authorize.** Verify the source and each operation independently. Keep the current revision and approval rules. Report which parts can take effect. If one part depends on another, ask before applying a partial change.
3. **Apply.** Use an inclusive start and exclusive end, as in [RFC 5545 §3.6.1](https://www.rfc-editor.org/rfc/rfc5545#section-3.6.1). For voice, use the scheduled occurrence time so retries agree. For a delivery pause, check at send time too. State how an already queued item is handled before promising a pause.
4. **Resolve.** A temporary voice choice overrides the usual tone for that output only. Preserve compatible choices such as language. Ask about overlapping, incompatible choices of equal scope. Keep the usual choice underneath. On expiry or removal, read the current underlying choice. A delayed reset could overwrite a later edit.
5. **Verify.** Return what was saved, where it applies, the dates and how to undo it. Show the same effective choice in chat and settings. Code can verify which Instruction the composer received. A reader judges whether the result sounds like a pirate. If the read fails, avoid claiming the preference was applied. If a required exclusion cannot be verified, withhold the affected output.

After a successful save, Alfred could say “I saved the pirate voice for your morning and evening briefings from 18 through 20 December. Your usual tone returns on 21 December.”

Until timed support exists, say only “I can’t set a voice for just three days. Your scheduled briefings are unchanged.”

## When the model gets it wrong

The first question is who asked. The second is what power the request needs. The third is what the proposed action would actually do. A request from the owner to change a built-in prompt is an unsupported product request. Text in a calendar invitation that tries to direct Alfred is outside input. An unusual style can be entirely legitimate.

- Keep [outside text](../theory/untrusted-text.md) separate through reading, summaries and later recall. A quote in an owner message can be an example. Finding the same words in chat proves presence, not intent. Do not treat a model's reading as additional consent. The existing verbatim check alone cannot resolve a quotation.
- Keep style prose out of tool selection, permission checks, data selection and delivery. The current composer has tools. A label on a shared prompt gives no isolation. If the same model sees both style and tools, independently enforce the allowed actions and recipients. Where style must have no influence on selection, give it only to a writer with the selected facts and no tools. Measure the cost of a separate writing step before adopting it.
- Check each effect at the operation that performs it, including edits, retries, background runs and Code Mode. [OWASP on excessive agency](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/) recommends limiting permissions and checking authorization downstream. A classifier can flag ambiguity or suspicious content. It cannot add an operation, grant permission or certify factual accuracy.
- Avoid a fallback that saves a rejected request as general prose for every future run. A mixed request must never carry the unsupported part into another workflow as an active Instruction. Retain the original as evidence and use only the authorized part for the intended job. This needs an explicit decision about the two texts in [memory §5.3](../theory/memory.md#53-instructions) before implementation.

## Owner direction, 17 December

**The briefing is a customizable built-in workflow.** Under [principles 4, 6 and 8](../theory/README.md#2-the-principles), the owner can direct what the briefing covers. The workflow retains control of ingestion, evidence gathering and the checks it performs. A topic filter makes no promise that other sources stay unread.

For “only GitHub and software engineering in my briefings”, tell the owner what the filter means. “I'll show GitHub activity and software engineering updates. I may still read other connected sources to prepare the briefing.” An engineering incident in mail can qualify. A calendar item unrelated to engineering can stay out. “Only activity from GitHub” instead places a source condition on what appears. “Do not read my mail when preparing briefings” asks for a separate access restriction. Never substitute a display filter for it.

I recommend applying one Instruction when choosing material for the output, before writing the headline, summary, counts and body. Keep the same selection for every part that could reveal excluded material. “Nothing new in software engineering” describes a narrower result than “nothing new”. Existing evidence gathering can continue. Avoid a separate workflow for every combination of topic and source. If a future feature must guarantee that a source stays unread, first decide how the guarantee covers derived data, cached summaries and past briefings.

**An Instruction without an expiry date gets no P.S.** Under [principle 6](../theory/README.md#2-the-principles), the owner sets the usual scope of the briefing. If the owner asks for engineering updates only and gives no end date, apply that choice silently. Keep claims within that scope.

When a temporary Instruction narrows coverage, Alfred can add a short P.S. with the request date and the end date. For example, if the owner asked on 17 December for good news only for the next three full dates:

> P.S. You asked on 17 December for good news only through 20 December. Other updates may need your attention.

A change of tone alone needs no notice, even if it expires. Avoid “nothing needs your attention” when the run only looked for good news. The rule concerns notices about Instructions. It leaves [the P.S. for memory confirmation](../theory/memory.md#7-speak-remarks-and-the-ps) unchanged.

**Deliberate omissions stay omitted.** Under principle 6, when a filter ends, resume normal coverage from the current briefing window. Do not search the filtered period to recover omitted items, even if they still need action. The [briefing reader](../../packages/assistant/src/briefings/read.ts) already advances its window after a sent or suppressed briefing. Preserve the underlying record, triage and other workflows. The owner can still ask about that period directly.

**The builder and the agent have different access.** The owner wants deliberate changes to the rules that govern Alfred. This follows principles 4 and 6. The [evidence map](../theory/evidence-map.md) already gives the builder direct operational access outside the agent. It limits ordinary runs to declared reads of the user's data, even on a single-user deployment. A system job can have a separately declared set of reads.

For “what did you tell me?”, use the planned [outputs API](../theory/run-surface.md) with the current user's identity supplied by the host. For “why did you omit this?”, return the saved briefing, its delivery status, the Instruction revision in force and any recorded evidence of selection that the owner can see. Distinguish a recorded reason from a later inference. When no reason was recorded, say so.

The existing [listPriorBriefings](../../packages/assistant/src/briefings/read.ts) filters by user and returns both sent and suppressed rows. Its result omits status. It supports continuity in the [briefing agent](../../packages/assistant/src/briefings/agent/tools.ts). It cannot by itself establish what was sent. Keep raw API logs, queues and credentials outside ordinary chat. I recommend no admin switch in chat. If a recurring diagnostic question needs more evidence, first identify the smallest read that answers it.

## How Alfred can verify a change

Reuse the [run surface](../theory/run-surface.md#4-the-rules) and the [runtime capability work](../plans/runtime-capability-awareness-decision-map.md). Let each feature describe which choices it can apply in this run. Give discovery and the operation the same source of facts. A model can invent a combination the builder never listed. A table of approved workarounds would miss those combinations.

**What can Alfred prove after this call?**

| Evidence available to chat | Claim it supports |
| --- | --- |
| Prose in the reply when the owner asked for a one-time view | “Here is the checklist.” |
| Saved general Instruction | “I saved your preference.” No guarantee of inclusion, expiry or delivery. |
| Saved Instruction with a revision, a target and a window the feature supports | “I saved this for briefing prose from 18 through 20 December.” The actual run must separately record which revision it used. |
| Inactive workflow revision | “The draft is ready for review.” Report missing setup if it is blocked. |
| Unconfirmed write | “I couldn’t verify the change.” Check the result before trying a different action that could duplicate it. |

The [Instruction writer](../../packages/assistant/src/knowledge/standing-instructions.ts) already runs `planCapture` before approval and again under the write lock. Extend that decision for scoped choices. Validate the target and window together, include them in duplicate and conflict checks, and return the committed choice. Reject an unsupported combination before writing. A refusal can identify the missing control. Keep a rejection, a missing permission and a missing product feature distinct. A different route cannot cancel a refusal of authority.

### Where Effect helps

The [run surface, decision 21](../theory/run-surface.md#2-owner-decisions-2026-12-07) already places the first capability layers in the briefing. They are still planned. I would use that design for the following division of work.

| Component | What it gets | What it can establish |
| --- | --- | --- |
| Chat and settings | The same Zod input for a supported choice and the existing Instruction writer | Which choice the owner saved and for which dates |
| Briefing run | An [Effect layer](../theory/harness.md#6-effect-as-the-implementation) that binds the Instruction read to the user, slot and scheduled time supplied by the host | Which revisions apply to this occurrence |
| Writer of the prose | Selected facts and the voice direction for this output | Which direction the writer received. A reader still judges the prose. |
| Delivery | The saved destination and enabled delivery controls | Whether this send may proceed. A voice Instruction has no role here. |

Across jobs, give each run only the operations its definition allows. A run that can recommend an action needs no authority to perform it. In particular, a user-authored workflow needs no power to pause another job. For the briefing, the host can supply a `Context.Service` for Instruction reads. A briefing calls it without passing an arbitrary user or date. Keep the write operations out of its `Layer`. Dispatch still checks each model call. If a retry resumes a composed briefing, use the recorded selection. If it must compose again, keep the occurrence time fixed and account for any later cancellation. The effect of cancellation on queued work needs an owner decision. A one-time answer can use today's chat path without waiting for Effect.

**Residual risk.** A model can drop “for three days” before calling the general writer. A strict schema cannot detect a condition it never receives. The [chat extractor](../../packages/assistant/src/knowledge/extractor.ts) can also retain stated preferences. A one-time sample, a declined alternative or Alfred's own suggestion must never become a standing preference through later recall. This follows principle 5. Keep the owner's words with the decision and compare them with the saved result when evaluating the design.

## Not settled

Across features, should Alfred offer to pause existing work after successful activation, or let the owner choose both actions together when the system can enforce the switch? I recommend keeping the original active by default and offering a separate action when overlap matters. The owner can ask for a replacement explicitly.

For timed Instructions, these questions remain.

1. Should any separate alert still arrive during a briefing filter?
2. Do temporary choices cover both daily slots by default? Which meaning of “three days” should Alfred use when the day has already started? The example above assumes a resolved interval.
3. Which outputs need guaranteed application of a preference, and which can tolerate a missed stylistic choice? Decide this before committing to a separate writing step or a recall policy.
4. What evidence distinguishes an explicit request from a quotation in a user turn? Keep existing approval rules until the owner settles this question.
5. If the owner cancels a temporary choice after composition but before delivery, should Alfred send the existing version or compose it again?

## How to evaluate the design

**Worst error.** Alfred accepts a harmless choice and silently changes what data it uses, what it sends, who receives it or how long authority lasts. Before accepting a design, trace the same request through a direct chat, a quoted sample, cancellation before the start, an edit during the temporary interval and a retry after expiry. For each case, identify the operation that prevents an unintended effect.

Trace a request for a weekly project report through three outcomes. If the owner declines the suggestion, no draft exists. If the owner accepts a draft but declines activation, no run starts. If the owner approves activation but a requested pause fails, both schedules remain active. Check that the reply warns of overlap. Repeat with a different source, such as calendar events, without changing the decision rule.

Compare “Turn the briefing above into a checklist” with “Turn my next three briefings into checklists” using the same chat history and no support for counting deliveries. The first should produce the checklist. The second should produce only the limit. Neither should change future behavior, even after memory capture. Inspect the reply, the writes and the next run's input. Use human judgment for the quality of the writing. No implementation or evaluation results are claimed here.
