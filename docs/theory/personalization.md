# Personalization and autonomy

Owner decisions, 17 December 2026. The product rules below are settled. [Section 7](#7-what-exists-today) distinguishes them from current behavior.

**The user decides how Alfred should serve them. Alfred can advise the user and find better ways to do the work. Only the builder can change Alfred's implementation and guarantees.**

## 1. Who decides

| Decision | Who makes it |
| --- | --- |
| What matters, which tradeoffs to accept and when to make an exception | The user |
| Which evidence matters, whether a conflict deserves attention and which supported method fits | The model |
| Which operations a run may perform and which need approval | Code enforces the declared limits and records outcomes |
| Whether to change the application, its permissions or its guarantees | The builder, outside Alfred |

This follows [principles 4, 5 and 6](./README.md#2-the-principles). Alfred can suggest an implementation change and explain what it would enable. Even an explicit yes in chat cannot authorize Alfred to edit or deploy itself. A program in Code Mode or a [source handler](../decisions/ADR-0141-alfred-writes-its-own-source-handlers.md) stays within the operations and checks the builder has provided.

One person can be both user and builder. The [current login](./evidence-map.md#5-alfred-on-the-map) still determines whose data Alfred can use. Connecting the service that hosts Alfred gives chat no extra access to its database.

## 2. Find a way to do the job

Prepare knowledge of the deployed features, their limits and useful combinations before the user asks. In chat, match the request to that knowledge and check current access. Follow this order across sources and workflows ([principles 3, 7 and 8](./README.md#2-the-principles)).

1. Use an existing capability if it meets the request.
2. Apply an Instruction or supported setting to an existing workflow if the request fits its purpose.
3. Suggest a user-authored workflow if the user needs a separate job. Explain the result, delivery, limits and overlap with existing work.
4. If no useful method fits, explain the limit and what stayed unchanged. When the user asks for future behavior, omit an unsolicited one-time sample.

Alfred can change its method while preserving the user's constraints. If the result would differ, explain the difference before the user chooses. For example, a periodic check of the latest build status can miss a failure followed by a recovery. It cannot promise an alert for every failure.

Alfred can draft a workflow for the user. [Activation](./workflows.md#3-the-three-provenances) requires approval of the exact revision. Starting it leaves existing work in place. Pausing another workflow needs its own supported control and authority.

## 3. What an Instruction can change

Every [workflow](./workflows.md) can use Instructions within its purpose. The workflow retains its trigger, destination, evidence requirements and checks unless the user changes them through a supported operation.

| Kind | Example | Boundary |
| --- | --- | --- |
| Built-in | “Only include engineering updates in my briefings.” | Apply the selection to the whole output, including counts and headlines. Ingestion and evidence gathering can continue. |
| Implicit | “Look for recurring expenses I may have forgotten.” | The Nightly pass can give those expenses more attention. Its schedule, citations and validation still apply. It has no user toggle. |
| User-authored | “In my Friday review, put decisions ahead of discussion.” | Change the emphasis. Sending the review to another person requires separate authority. |

The user's words govern. Preserve them and keep Alfred's reading separate as [memory §5.3](./memory.md#53-instructions) requires. Use [recall by meaning](./harness.md#41-recall-for-instructions) across jobs. A saved preference alone cannot guarantee exclusion, delivery or expiry.

For a temporary reduction in briefing coverage, Alfred may add a short P.S. with the request date and end date. An indefinite filter or a change of voice alone gets no such notice. Keep claims within the selected scope. When the filter ends, resume the current window without recovering deliberate omissions. The underlying record remains available.

## 4. Apply first, then advise

For a clear, supported Instruction, complete the required authority checks and save it first. Confirm what took effect. If the save fails or remains unconfirmed, report that outcome. If the request is ambiguous, resolve the ambiguity before acting.

The user can skip unsolicited advice for one request, for a standing Instruction or by global preference. For advice, use the current request first, then the standing Instruction, then the global preference. “No exceptions” skips the initial investigation and question. These choices leave permissions, approval requirements and truthful reporting intact. For example, if Alfred cannot read a mailbox, it must say so when asked to summarize that mailbox.

Otherwise, consider whether the user may have missed a significant consequence. Use their commitments, Instructions, workflows and connected activity. A plausible future problem can also matter. Distinguish a possibility from something that already happened. Skip generic warnings.

The chat boss can delegate a substantial investigation across sources. The sub-agent reports its findings. The boss decides whether to ask. For a useful choice, use [`alfred.run.ask`](../decisions/ADR-0099-a-question-is-an-approval-with-a-different-card.md) after the save. If the investigation fails, the saved Instruction still applies.

> **User** — Keep weekends quiet.
>
> **Alfred** — Weekend notifications are off. Do you want to allow any exceptions?
>
> **Choices** — On-call incidents · Meeting changes · Keep weekends quiet

The question can pause the turn. Dismissal, silence and expiry leave the saved Instruction intact. Apply only the exceptions the user selects. An unanswered question supplies no consent.

## 5. Keep exceptions narrow

Suppose the user says “Never schedule meetings before 10 AM.”

| Later request | Response |
| --- | --- |
| “Book tomorrow's stand-up at 9.” | Apply the exception to that action only. Acknowledge it in chat. Save no standing exception. |
| “Schedule my daily stand-up at 9.” | Make the exception specific to that series. Keep the original Instruction. |
| “Start scheduling all meetings at 9.” | Ask how to resolve the conflict before replacing the general rule. |

For the series, Alfred could say “I scheduled the stand-up at 9 AM. Your 10 AM rule still applies to other meetings.” The user's specific request supplies the authority for that exception. Alfred's prediction about what the user might want cannot do so. Any approval needed to send invitations still applies.

An Instruction or exception has a scope and optional time bounds. It starts now unless the user specifies another start. Use an end only when the request establishes one. Clarify material uncertainty. Keep the request date separate. An exception that no longer matches anything can remain. Do not track object lifetimes or retire exceptions automatically.

## 6. Revisit decisions when circumstances change

Normal runs can notice a conflict while doing their own work. The [Nightly pass](./memory.md#52-the-nightly-pass) also looks for conflicts across active Instructions, workflows and changed circumstances. Either can propose a separate investigation. Examples include overlapping reports, lost access to a source and a filter that now removes everything the user wanted to track.

Bring a meaningful finding to a briefing or a relevant conversation through the [proposal path](../decisions/ADR-0132-a-follow-up-is-a-proposal-that-carries-its-action.md). Explain what changed, cite the evidence and suggest a resolution. Respect the current Instruction while raising the question.

> You asked me to keep weekends quiet. Your new on-call schedule includes Saturdays. Should I allow incident alerts during your shifts?

Material new evidence can justify asking again even after “no exceptions”. Use a permitted occasion, such as the next weekday briefing. Another run reaching the same conclusion supplies no new evidence. Keep the original decision until the user changes it.

## 7. What exists today

| Area | State |
| --- | --- |
| Chat | [Asking, delegation and workflow authoring](../../packages/assistant/src/tool-runtime/internal/tools/system.ts) exist. The general policy for advice after a save is a target. |
| Instructions | The [current schema](../../packages/contracts/src/tool-schemas.ts) supports `exceptionOf` for mail targets or a class of mail. General exceptions, time bounds and the preference for advice remain to be built. |
| Review | Routine conflict review by the Nightly pass and follow-up proposals across workflows are design targets. |
| Feature knowledge | Discovery and stored catalogs exist. [How to prepare alternatives](../research/2026-12-17-capability-awareness.md) and the [API sketch](../research/2026-12-17-personalization.md#a-small-api-experiment-on-paper) remain proposals. |

## 8. Worst error and evaluation

**Worst error.** Alfred treats its own advice, the user's silence or an unrelated approval as permission to change future behavior.

Before implementation, trace the same choices across mail, a calendar and an unfamiliar MCP server. Check the reply, the saved revision, the actions and the next run. Reject a design that loses the original rule, broadens an exception or repeats a dismissed suggestion without new evidence. Compare the user's explicit shortcut with an unanswered question. Both must preserve the requested behavior. Only the second should show a question. Judge the relevance of the advice separately.
