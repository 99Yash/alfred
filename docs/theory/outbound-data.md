# Data that leaves Alfred

Status: settled by the owner, 2026-12-06. Amended by the owner, 2026-12-10: rule 4 adds the values that code can prove, and rule 6 covers `fetch_url`. Settled by the owner, 2026-12-11: the phone patterns stay in rule 4, and `fetch_url` keeps the refusal of a JWT in a link (§5). Issue: [#1963](https://github.com/99Yash/alfred/issues/1963).

Read first: [README.md §1](./README.md#1-the-vision) (the privacy boundary, as built) and [untrusted-text.md](./untrusted-text.md).

---

## 1. The job

Alfred must send data outside to do its work. A personal agent that sends nothing cannot help. Each destination gets only the data that its job needs.

**The worst error:** a private fact goes to a destination that does not need it. An example is the reason for a search in a search query.

## 2. The destinations

Facts found on 2026-12-06:

| Destination                                                                          | What it gets                   | Who keeps it, and for how long                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------ | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model provider (Anthropic, OpenAI, Google Gemini), through the Cloudflare AI Gateway | The full context of the call   | The gateway uses Unified Billing (no provider keys). Each call sends `cf-aig-collect-log-payload: false` (`gatewayHeaders` in `packages/ai/src/gateway.ts`), so the gateway logs only metadata, not the request and response bodies. Bodies from before that change stay until they are deleted. The setting "100,000 logs, delete oldest" is the Legacy Logs control. Legacy Logs keeps a log until it is deleted, and has no age limit. The Logs view allows no range over 7 days, but that is the range of the view, not the retention. Google AI Studio keeps prompts and output 55 days for abuse monitoring. The terms of Anthropic and OpenAI are not checked. |
| Search engine (Google Search, through Gemini grounding in `knowledge/web-search.ts`) | Only the subject of the search | Google keeps the grounded prompt, context, and output 30 days. Nobody can turn this off. No Google source states terms for the search queries that Gemini makes from the prompt.                                                                                                                                                                                                                                                                                        |
| A web host (`fetch_url`, in `tool-runtime/internal/tools/fetch-url.ts`) | The URL that the model asks for | The host keeps its own logs. Alfred cannot know for how long. |

## 3. The rules

1. **Retention.** The owner accepts that an outside holder keeps data up to 30 days. A holder that keeps data longer is an open item (§5).
2. **A model provider gets the context.** It needs the context to do the job.
3. **A search engine gets only the subject.** The subject is a public person, company, product, event, or URL. The query never holds the owner's reason for the search or private context: mail text, plans, amounts, or private dates.
   - A person's name stays allowed, because the person is often the subject.
   - In cold start, the owner's name, public handles, and work email domain are allowed. The owner's email address is not.
4. **Code refuses a value that it can prove, in a search query.** The refusal has a fix hint, and the model writes the query again. Code does not remove the value silently, because then the model cannot know that the query changed. The owner rejected the silent removal. Code refuses two groups of values:
   - **A way to reach a person:** an email address or a phone number.
   - **A secret or an account number that code can prove:** an API key or a token with a known prefix, a private key, a payment card number (brand prefix and the Luhn check), an IBAN (the mod-97 check), and a URL with user info (a user name or a password, for example `https://TOKEN@host`).

   A value goes on this list only if code can prove it with a checksum, a known prefix, or a fixed structure. A date, a year, an ID, a version, or a timestamp must never match it. The secrets meet this test. The phone patterns do not meet it fully. The owner accepts their false refusals and keeps them (owner, 2026-12-11; §5). Other private facts need judgement, so rule 5 covers them (principles 1 and 4). Government IDs that are only digits are not on the list: their checksums pass too many random numbers. A public crypto wallet is not on the list, because it can be the subject of a search.
5. **The subject rule is guidance in the tool contract that the caller reads.** The model that calls `web_search` writes the query. The Gemini prompt in `runWebSearch` comes too late, because the query has already left Alfred there.
6. **`fetch_url` refuses only the secrets of rule 4, not a way to reach a person.** A link in a mail often carries the owner's email address, for example an unsubscribe link. The host already has that address, because the sender put it in the link. Thus the fetch tells the host nothing new. Code makes this true: `fetch_url` reads only a URL that appears exactly in the user's words or in an earlier outside-text tool result ([ADR-0130](../decisions/ADR-0130-chat-reads-ask-only-for-secrets-with-one-size-rule-and-discovery-in-the-sandbox.md) decision 3). Thus the model cannot add the owner's address to a URL. The author of that text already had the address. `fetch_url` refuses a proven secret with the reason `secret_in_url`. It also refuses URL user info, a private host, and a query parameter with a credential name (`validatePublicWebUrl`).

   `fetch_url` reads public pages. A search finds an article, and `fetch_url` reads the links of that article. A public page needs no token, so `fetch_url` also refuses a JWT in a link (owner, 2026-12-11; principle 6: the owner decides what Alfred may do alone). A read with the user's signed-in session is a different feature, for example a browser agent that drives Playwright with the user's session. It is not `fetch_url`, and it is not built.

An untrusted element on the query does not help. The query is the task of the Gemini call, so the rule in [untrusted-text.md](./untrusted-text.md) does not apply to it.

## 4. Evidence

Production on 2026-12-06 had 33 `web_search` calls in all:

- 25 from cold-start research on 2026-09-06. Cold start does not store its queries.
- 8 from chat, from 2026-09-14 to 2026-10-25. None came after that date.

The 7 different chat queries held only the owner's public GitHub data and a public incident. All 7 pass rule 3.

## 5. Residual risk and open items

- **Rule 3 is guidance.** A model can still put a private fact in a query. Code catches only the values of rule 4.
- **Some phone forms pass.** A phone number with no `+`, no 3-3-4 grouping, and no phone word passes, for example `98765 43210`. A rule for that form also refuses other numbers, for example two US ZIP codes. A national form needs the owner's country, and Alfred does not store it reliably. With a guessed country, a unix timestamp parses as a valid phone number.
- **The phone patterns refuse some values that are not phone numbers.** These inputs are refused: `mobile 2025 2026`, `+15.000.000 views`, `grew +10 000 000`, `SKU 555-123-4567`, and `ISBN 030-640-6152`. A phone number has no checksum or prefix that code can prove. The owner keeps the phone patterns in rule 4 and accepts this cost (owner, 2026-12-11). Each refusal costs one rewrite of the query.
- **`fetch_url` refuses a JWT in a link.** The `ey` start is a structure, not a vendor prefix. Thus a magic link or an unsubscribe link with a JWT that the host made is refused too. The owner accepts this: `fetch_url` reads public pages, and a public page needs no token (owner, 2026-12-11; rule 6). A signed-in read is a future browser feature, not `fetch_url`.
- **Some refusals cost one rewrite.** A query with `ssh://git@github.com` is refused, because the URL has a user name. About one 16-digit ID in ten with a card brand prefix passes the Luhn check and is refused.
- **Rules 4 and 6 stop a model error, not an attacker.** An attacker can encode a value (Base64), split it across calls, or write it in words (`john at gmail dot com`). Outside text that holds a full URL can make `fetch_url` send that URL. The URL guard of ADR-0130 stops only a URL that the model builds.
- **Not settled: MCP tool arguments.** A tool on an MCP server also sends its arguments outside Alfred. A call to the owner's own service can need the owner's email address, so the rules of this page do not apply to it as written. The MCP `openWorldHint` annotation could mark a tool that looks up the open world, but a server can set it falsely, and Alfred does not read it today. Until the owner settles this, the approval rules of ADR-0136 govern MCP calls.
- **Outside text can steer a query.** An instruction in a mail or a web page can ask the model to search for a private fact. The untrusted element lowers that chance, but it does not stop it.
- **The gateway logs have no age limit, but they no longer hold bodies.** Cloudflare Legacy Logs [keeps stored logs until you delete them](https://developers.cloudflare.com/ai-gateway/observability/logging/legacy-logs/#manage-storage). Automatic deletion removes the oldest log only when the account reaches its storage limit. The owner chose to turn off the body logs (2026-12-06). Each call now sends `cf-aig-collect-log-payload: false`, so a new log holds only metadata. Two risks stay. The Cloudflare docs do not state that the header applies to Legacy Logs, so check a new log row after the deploy. The bodies from before the change stay until they are deleted or pushed out by newer logs.
- **Google AI Studio keeps every Gemini call 55 days**, which is more than rule 1 allows. The gateway setting "Provider Zero Data Retention" is off. Nobody checked how it changes the models and routes. It cannot cover grounding.
