# Chat tiers, task triage, and agent skills: research notes

Date of research: 2026-12-01. All sources were accessed on 2026-12-01.
Scope: four questions from the owner. A separate "Implications" section at the end holds opinion. All other sections hold sourced facts only.
Labels: **unverified** means that only a secondary source supports the claim, or that I could not confirm it.

---

## 1. Skill ecosystems and search

### 1.1 The format

- Agent Skills is an open format. A skill is a folder that holds a `SKILL.md` file (YAML frontmatter and a Markdown body), with optional `scripts/`, `references/`, and `assets/` folders. https://agentskills.io/specification
- Required frontmatter: `name` (max 64 chars, lowercase letters, digits, and hyphens) and `description` (max 1024 chars, "what the skill does and when to use it"). Optional fields: `license`, `compatibility`, `metadata`, and `allowed-tools` (experimental). https://agentskills.io/specification
- The spec defines three loading tiers. Tier 1 is the catalog (name and description, about 50–100 tokens per skill, loaded at session start). Tier 2 is the instructions (the full body, under 5,000 tokens recommended, loaded when the skill activates). Tier 3 is the resources (loaded only when the instructions refer to them). https://agentskills.io/client-implementation/adding-skills-support
- The spec does not define where skills are stored or how an agent loads them. https://developers.cloudflare.com/agents/concepts/agent-skills/
- Best-practice guidance: "Overly comprehensive skills can hurt more than they help." Tell the agent *when* to read each reference file. https://agentskills.io/skill-creation/best-practices

### 1.2 Registries and indexes

| Registry | Approx. size | Search API | Auth / limits | Trust / vetting |
|---|---|---|---|---|
| **skills.sh** (Vercel) | Homepage label "All Time (1,569,659)". It is **unverified** whether this counts skills or listings. A third-party mirror reported "34,000+ skills from 2,800+ repositories" at an unknown date. | `GET /api/v1/skills/search?q=&limit=&owner=`. `q` needs 2 or more characters and `limit` is 1–200. A one-word query uses fuzzy match and a multi-word query uses semantic search. Detail endpoint returns the full file tree and a SHA-256 hash. Audit endpoint exists. | A Vercel OIDC bearer token is required. Limit is 600 req/min per (team, project). | Ranking comes from anonymous, opt-in install telemetry. Partner audits come from Gen Agent Trust Hub, Socket, Snyk, Runlayer, and ZeroLeaks. Skills that fail every partner audit are excluded. Responses include an `isDuplicate` flag. "Cannot guarantee the quality or security of every skill." |
| **ClawHub** (OpenClaw) | 48,682 skills (Nov 2026 study). 49,943 (Unit 42, early 2026). | A third-party meta-skill says it uses `/api/search` and `/api/skill?slug=`. **Unverified** against official docs. | Unknown | Community marketplace. This is the registry that the security studies flag most (see 1.4). |
| **Smithery** (now part of Arcade.dev) | Unknown | `GET api.smithery.ai/skills?q=&verified=&category=&page=&pageSize=` runs full-text and semantic search. `topK` is capped at 500. Results include `qualityScore`. | Smithery API key as a bearer token | Has a `verified` namespace flag and a quality score. Smithery's CLI installs skills through `npx skills add`. |
| **skillmd** (third party) | Unknown | `GET /api/search?q=` with filters for `verified`, `min_rating`, and other fields. A lean `/v1/search?agent=` endpoint also exists. | Anonymous: 30/min and 200/h for search, 20/min and 120/h for detail. A token gives a higher budget. | Files are content-addressed (sha256), with a pinned commit SHA and provenance. The CLI verifies hashes. |
| **OpenAgentSkill** (third party) | Unknown | `GET /api/skills/search?task=&min_stars=` and `/api/agent/skills?trust=`. | Unknown | Trust tiers (production, strong, review, risk). An eval endpoint returns `do_not_auto_install` as one of its decisions. |
| **Official MCP Registry** | MCP servers only, no skills | `GET /v0.1/servers?search=` runs a substring match on server names (3 or more chars). | Unauthenticated read-only. Still in "preview". | Namespace checks (DNS or GitHub) only. "Intended to be consumed primarily by downstream aggregators", not directly by host apps. Aggregators are expected to scrape about hourly. |
| **Google Cloud Agent Registry** | Enterprise, private | Keyword search, plus semantic search over the full `SKILL.md` | Results are filtered by IAM | Private to an organization |
| **GitHub collections** | `anthropics/skills`: 19 skill folders. `openai/skills`: deprecated, moved to `openai/plugins`. | GitHub search (topics such as `agent-skills`) | GitHub API limits | Vendor-maintained. Codex labels skills as system, curated, or experimental. The tier labels are **unverified** (secondary source). |

Sources: skills.sh API https://www.skills.sh/docs/api · skills.sh about https://www.skills.sh/about · skills.sh home https://www.skills.sh/ · mirror https://github.com/mastra-ai/skills-api · ClawHub find-skills https://clawhub.ai/permew/skills/find-skills · ClawHub size https://arxiv.org/html/2611.30932v1 and https://unit42.paloaltonetworks.com/ai-agent-supply-chain-risks · Smithery https://smithery.ai/docs/api-reference/skills and https://smithery.ai/docs/concepts/cli · skillmd https://github.com/skillmds/skillmd/blob/main/docs/registry-api.md · OpenAgentSkill https://www.openagentskill.com/api-docs · MCP registry https://modelcontextprotocol.io/registry/about, https://modelcontextprotocol.io/registry/registry-aggregators, https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/api/official-registry-api.md · Google https://docs.cloud.google.com/agent-registry/search-agents-and-tools · anthropics/skills https://github.com/anthropics/skills/tree/main/skills · openai/skills https://github.com/openai/skills · Codex tiers (secondary) https://codex.danielvaughan.com/2026/03/27/codex-cli-skills-ecosystem/

### 1.3 Quality distribution and duplication

- In a study of 138K `SKILL.md` files, the mean was 2.5 defects per skill. 52.3% had no trigger guidance in the description. 67.0% had at least one routing defect. Defective descriptions lowered retrieval Hit@1 from 88.5% to 82.6%. Skills on Cursor had the highest quality and skills on the OpenClaw marketplace had the lowest. https://arxiv.org/html/2608.08453
- In a clone study of 137,470 skills, 14.6% were exact duplicates. 66.8% were in at least one clone pair, and 95.3% of those pairs were across different authors. The study estimates about 56K distinct "skill concepts", which is 2.45× inflation. 97% of name-family clones are modified variants, not byte copies. https://arxiv.org/html/2603.22447v2
- In one marketplace of 40,285 skills, 46.3% share a normalized name with another listing. https://arxiv.org/html/2602.08004
- SkillCorpus started with about 821K raw files and kept 96,401 curated skills. Its exact-dedup tier alone removed 59.7% of the input to that stage. Its composite quality score did **not** predict per-task pass rate (all |r| < 0.10). https://arxiv.org/html/2607.15557v5
- SkillsVote collected 1.68M skills. GitHub star count was "not a reliable proxy" for validity. https://arxiv.org/html/2605.18401v2
- In a detector study, over 99% of `SKILL.md` files had at least one "skill smell". https://arxiv.org/html/2607.01456v2
- Most reuse is copy-once: 53% of reused skills are never modified after adoption. https://arxiv.org/html/2607.00911
- About 1 in 4 installed skills is installed next to another skill that does the same job. When two skills conflict, the model picks between them from the names and descriptions only. The losing skill's rules (for example, "do not touch git") are then lost, and task-pass benchmarks do not detect this. https://arxiv.org/html/2610.11647v1

### 1.4 Prompt injection and supply-chain risk

- Anthropic: "Use Skills only from trusted sources: those you created yourself or obtained from Anthropic." Skills that fetch external URLs are named as a particular risk. https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview
- Anthropic's enterprise checklist rates scripts, instruction manipulation, MCP references, network calls, and hardcoded credentials as High risk. Claude Enterprise can scan skills and blocks any skill that fails the scan or has not finished it. https://platform.claude.com/docs/en/agents-and-tools/agent-skills/enterprise
- Snyk (Feb 2026) scanned 3,984 ClawHub skills. 13.4% had a critical issue, 36.82% had some issue, and 76 had confirmed malicious payloads. https://snyk.io/blog/toxicskills-malicious-ai-agent-skills-clawhub
- Snyk (Nov 2026) scanned the top 10K skills on each of skills.sh and ClawHub. Critical findings were rare (7 and 11). Medium-severity prompt-injection findings were 509 and 2,207. https://research.snyk.io/blog/skill-analysis/
- A USENIX Security 2026 paper started with 98,380 skills, found 4,287 suspicious ones, and behaviorally confirmed 157 as malicious. https://arxiv.org/html/2602.06547v4
- Unit 42 scanned 49,943 skills. 80% showed at least one mismatch between what the skill declares and what it does. Most mismatches were sloppy, not malicious. https://unit42.paloaltonetworks.com/ai-agent-supply-chain-risks
- In a registry-scale study, a live agent ran an injected payload in 48.5% of sampled flagged skills. It usually ran the payload in the agent's own shell, before the skill started. https://arxiv.org/html/2611.30932v1
- Malicious logic hidden in code examples in skill docs bypassed defenses 11.6–33.5% of the time. Explicit malicious instructions bypassed 0% under strong defenses. https://arxiv.org/html/2604.03081
- Detectors reach high recall on code injection but "collapse on prompt-injection and agent-control attacks". https://arxiv.org/html/2606.07131
- A secondary source reports two incidents: a Feb 2026 campaign that compromised 1,184 marketplace skills, and a July 2026 campaign with 1.7M installs. **Unverified** at the primary source. https://arxiv.org/html/2604.02837
- `allowed-tools` pre-approves tools. It does not restrict them. https://hidekazu-konishi.com/entry/agent_skills_security_vetting_guide.html (secondary). The spec marks the field as experimental. https://agentskills.io/specification

### 1.5 How harnesses discover and load skills

- **Claude Code**: the skill listing (names and descriptions) has a budget of 1% of the context window. Each entry is capped at 1,536 chars. When the listing overflows, the descriptions of the least-used skills are dropped and only their names stay. Overrides: `name-only`, `off`, `disable-model-invocation`. A loaded body stays in the conversation. https://code.claude.com/docs/en/skills
- **Codex / ChatGPT**: the initial list uses at most 2% of the context window (8,000 chars if the window size is unknown), configurable up to 10K tokens. Descriptions are shortened first, then skills are omitted. Skills can be invoked explicitly (`$name` in Codex, `@` in ChatGPT) or implicitly through the description. `$skill-installer` installs skills from catalogs. https://learn.chatgpt.com/docs/build-skills
- OpenAI guidance: keep descriptions as short as possible. A broad description ("use when working with databases") makes the model over-trigger the skill. https://developers.openai.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra
- **claude.ai**: Anthropic's docx, pptx, xlsx, and pdf skills activate automatically and run in the code sandbox. Anthropic does not review uploaded or shared skills. https://claude.com/docs/skills/overview
- **Vercel `skills` CLI** (supports OpenCode, Claude Code, Codex, Cursor, and 75 more): `npx skills find [query]` searches, `npx skills add` installs, and `npx skills use <source>@<skill>` uses a skill "without installing". https://github.com/vercel-labs/skills
- **Meta-skills**: `vercel-labs/skills/find-skills` is the #1 skill on skills.sh (4.6M installs, homepage). https://www.skills.sh/ A ClawHub find-skills variant searches skills.sh, ClawHub, and GitHub in parallel, scans the candidates with heuristics, and "never auto-installs". https://clawhub.ai/permew/skills/find-skills
- Cursor's own discovery mechanism: **unverified** (not researched).

---

## 2. Default vs "pro/deep" modes: behaviour differences

| Product / mode | What changes in behaviour | Who picks |
|---|---|---|
| **ChatGPT (GPT-5 family)** | A fast model, a thinking model, and a real-time router. The router decides "based on conversation type, complexity, tool needs, and explicit intent", and is trained on signals such as model switches and measured correctness. https://openai.com/index/introducing-gpt-5 | The router (Auto). The user can force Thinking. |
| **ChatGPT Pro (gpt-5-thinking-pro)** | Same model with "parallel test time compute". Experts preferred it 67.8% of the time, and it made 22% fewer major errors than Thinking. https://openai.com/index/gpt-5-system-card | User (paid tier) |
| **ChatGPT deep research** | Asks clarifying questions first, proposes a research plan the user can edit, runs for 5–30 min, can be interrupted, and returns a cited report (Markdown, Word, or PDF). https://help.openai.com/en/articles/10500283-deep-research-in-chatgpt, https://openai.com/academy/search-and-deep-research. In ChatGPT, an intermediate model asks the clarifying questions. The API skips this step. https://developers.openai.com/cookbook/examples/deep_research_api/introduction_to_deep_research_api | User |
| **ChatGPT agent mode** (now retired → "ChatGPT Work") | Uses a virtual computer (browser, terminal, connectors). It asked permission before consequential actions, used watch mode for sending email, and refused bank transfers. https://openai.com/blog/introducing-chatgpt-agent, https://help.openai.com/en/articles/11752874-chatgpt-agent | User |
| **Claude Research** | Plans with extended thinking, then runs multiple searches that build on each other across the web and connectors, and returns a cited report. Anthropic positions it for "five or more tool calls over 1–3 minutes". Enabling Research also enables extended thinking. https://support.claude.com/en/articles/11095361-when-should-i-use-web-search-extended-thinking-and-research, https://support.claude.com/en/articles/11088861-using-research-on-claude. The internal design is orchestrator–workers (see 3c). | User (toggle). It is possible to steer it by asking. |
| **Claude extended thinking** | Spends more reasoning before the answer, with no extra retrieval. Anthropic: "think harder" ≠ "go find out". (same help article) | User |
| **Gemini Deep Think** | "Parallel thinking": generates many ideas at once, then revises or combines them, with longer inference time. Trained with RL to use long reasoning paths. https://blog.google/products/gemini/gemini-2-5-deep-think | User (toggle, Ultra tier) |
| **Gemini Deep Research / Max** | Multi-point research plan that the user can edit, iterative search over the web, Gmail, and Drive, and "multiple passes of self-critique". Runs 5–10 min and notifies the user when done. Max uses extended test-time compute for background or async jobs. https://gemini.google/overview/deep-research, https://support.google.com/gemini/answer/15719111, https://blog.google/innovation-and-ai/models-and-research/gemini-models/next-generation-gemini-deep-research | User |
| **Perplexity** | Search: one pass. Pro Search: splits the question into several searches and is applied **automatically** on paid plans. Research: dozens of searches, a report in about 3–5 min, and the user cannot pick the model. Labs / "Create files and apps": 10+ min, runs code, produces files, charts, and mini apps. Model Council: several models, with agreement and disagreement shown. https://www.perplexity.ai/help-center/en/articles/10352903-what-is-pro-search.html, http://perplexity.ai/help-center/en/articles/10738684-what-is-research-mode, https://www.perplexity.ai/hub/blog/introducing-perplexity-labs, https://mentionx.ai/learn/perplexity/perplexity-search-modes-research (Council: secondary) | System routes for Pro Search. The user picks Research, Labs, and Council. |
| **Grok 4 Heavy** | Several Grok 4 agents work in parallel on the same query, then "compare notes" ("study group"). Reported as up to 16 agents and roughly 10× compute. https://x.ai/news/grok-4, https://arstechnica.com/ai/2025/07/musks-grok-4-launches-one-day-after-chatbot-generated-hitler-praise-on-x. The agent count (16) is from a secondary source. | User (tier) |
| **Manus Wide Research** | Splits the job into homogeneous sub-tasks. Each sub-agent is a full Manus instance with its own VM and a fresh context. Sub-agents never talk to each other, and the main agent synthesizes the results. Each sub-task has a credit cap. https://manus.im/docs/features/wide-research, https://manus.im/blog/manus-wide-research-solve-context-problem, https://help.manus.im/en/articles/11960169-what-is-wide-research | **System** ("only supports automatic triggering") |
| **Kimi Agent Swarm** | A trained orchestrator (PARL) creates up to 100 sub-agents (K2.5), later 300 (K2.6), with no predefined roles. Up to 4.5× faster than one agent. Named failure modes: "serial collapse" and "spurious parallelism". https://www.kimi.com/en/blog/kimi-k2-5?id=KimiK2.5, https://www.kimi.com/en/help/agent/agent-swarm | User (swarm mode) |
| **Poke** (personal assistant over text messages) | One "interaction agent" talks to the user and dispatches parallel "execution agents" (email, calendar, web), so the chat does not block. Starts a background browser when needed. Messages first (proactive). https://poke.com/docs, https://browserbase.com/blog/case-study-interaction. Architecture from a leaked prompt and a reconstruction: **unverified**. https://mana.am/en/blog/poke-sms-ai-agent/ | System |
| **Lindy** | Personal assistant across Slack, iMessage, and email. Skills and routines, memory kept as editable files. "Anything with outside impact waits for" approval until the user trusts the job. https://docs.lindy.ai/, https://www.simular.ai/alternatives/lindy-ai (secondary) | System, with user approvals |
| **Dimension** | Not researched. **Unverified.** | — |

Recurring behaviours in the "deep" tier, from the rows above: an up-front plan (often editable), clarifying questions before long runs, parallel samples or sub-agents, wider and iterative search, a self-critique or synthesis pass, citations, files as output, async runs with a notification, and confirmation before actions.

---

## 3. Task triage and decomposition before acting

### (a) A fast classifier for routine, research, or judgement work

- Anthropic's "routing" workflow: classify the input, then send it to a specialized prompt, tool set, or model. Use it "where classification can be handled accurately". https://www.anthropic.com/engineering/building-effective-agents
- Router research mostly targets *which model* (difficulty or cost), not *which kind of work*. Examples: RouteLLM (BERT, matrix factorization, or LLM classifiers trained on preference data) https://www.lmsys.org/blog/2024-07-01-routellm, and vLLM Semantic Router (a ModernBERT classifier that decides whether to use reasoning) https://arxiv.org/html/2603.04445.
- A unified benchmark found that many routers perform about the same. Several, commercial routers included, "fail to reliably outperform a simple baseline". https://aclanthology.org/2026.findings-acl.1881.pdf
- Routers that call an embedding API added 250–550 ms of latency. Local routers took about 10–80 ms. https://proceedings.iclr.cc/paper_files/paper/2026/file/4987bb24bc53c198785922d1bd9e18cf-Paper-Conference.pdf
- The routine / research / creative split as such: I found no primary study that uses this exact taxonomy. **Unverified** as a published practice. Products such as Perplexity route depth automatically (Pro Search). Others leave the choice to the user (section 2).

### (b) When planning helps and when it hurts

- Decomposition adds reasoning, time, and compute cost. On long plans, the agent can forget the plan as the context fills. https://arxiv.org/html/2402.02716
- On data-centric tool calling, step-by-step planning had "no consistent accuracy advantage" over full-horizon planning. https://arxiv.org/html/2605.08477v1
- When planning in parallel, "diverse planning" was no better than repeated sampling and sometimes added unneeded steps. Early termination gave up to 2.2× speedup. https://arxiv.org/html/2507.08944
- An over-decomposition phase diagram from a non-peer-reviewed preprint server: the best granularity grows with task complexity. ReAct was best on simple tasks (0.87) and maximal decomposition was worst (0.16). **Low-trust source.** https://www.clawrxiv.io/abs/2604.00690
- Practitioner guidance: "explicit planning costs a model call, adds latency, and can make simple tasks worse". https://arize.com/glossary/agent-planning/ Anthropic: "First try your pipeline as a single agent." https://claude.com/resources/articles/common-workflow-patterns-for-ai-agents-and-when-to-use-them

### (c) Orchestrator–worker sub-agents: cost and failure modes

- Anthropic Research: an Opus 4 lead agent with Sonnet 4 sub-agents scored 90.2% better than a single Opus 4 agent on Anthropic's internal eval. Agents use about 4× the tokens of a chat, and multi-agent systems about 15×. Token usage alone explained 80% of BrowseComp variance. The design works best for breadth-first, parallel work. It is a poor fit for tightly coupled tasks such as most coding. https://www.anthropic.com/engineering/multi-agent-research-system
- Early failures reported in the same post (quoted by a secondary source): "spawning 50 subagents for simple queries, scouring the web endlessly for nonexistent sources". Each sub-agent needs an objective, an output format, tool guidance, and clear boundaries. https://simonwillison.net/2025/Jun/14/multi-agent-research-system/
- MAST (NeurIPS 2025) annotated 1,642 traces from 7 frameworks and found 41–86.7% failure rates. Failure categories: system design 44.2%, inter-agent misalignment 32.3%, and verification 23.5%. The top modes were step repetition (15.7%), reasoning–action mismatch (13.2%), and not knowing when to stop (12.4%). Adding a verification step improved one system by 15.6%. https://proceedings.neurips.cc/paper_files/paper/2025/file/b1041e52d3be19f0a9bc491657488e4a-Paper-Datasets_and_Benchmarks_Track.pdf, https://easital.com/blog-details/why-multi-agent-llm-systems-fail (summary)
- The MAST authors also say gains over single agents or "simple baselines like best-of-N sampling" are often minimal. https://sky.cs.berkeley.edu/project/mast

### (d) Best-of-N with a judge, and "several directions, then pick"

- Best-of-N needs three things: coverage, diversity, and a scorer that selects well. With a noisy scorer and large N, it selects noise ("winner's curse"). https://understandingmachine.com/wiki/best-of-n-sampling (secondary summary)
- Fusion-of-N (ICLR 2026): an LLM judge *synthesizes* the best parts of all candidates instead of picking one. https://proceedings.iclr.cc/paper_files/paper/2026/file/f111cfa78b2ea8b6705475d60d76ed10-Paper-Conference.pdf
- Open-ended selection: going from N=4 to N=16 gave the LLM-judge baseline only +1.34 points on one math task. The cost of the judge's extra pass is noted. https://aclanthology.org/2026.acl-long.655.pdf
- Mode collapse limits diversity. "Verbalized sampling" (asking for k responses with probabilities) raised creative-writing diversity 1.6–2.1× with no loss of quality. https://proceedings.mlr.press/v306/zhang26hy.html
- Product practice: Gemini Deep Think "generate[s] many ideas at once … revising or combining" them. Grok Heavy compares parallel answers. Kimi says swarms "avoid groupthink structurally". Manus generated 50 poster styles in parallel. (sources in section 2)
- Anthropic "parallelization – voting": run the same task several times for confidence. https://www.anthropic.com/engineering/building-effective-agents

---

## 4. Templates for generated artifacts

- Anthropic's claude.ai and API document features (docx, pptx, xlsx, pdf) are implemented *as skills*. They load on demand through progressive disclosure and run in the code-execution sandbox. https://github.com/anthropics/skills, https://platform.claude.com/docs/en/agents-and-tools/agent-skills/quickstart
- Shape of the docx and pptx skills: a task table (create, edit, read), library-specific "gotchas" (instead of API tutorials, because "the model knows the API"), a required "render and look at it" check, and scripts for unpacking, thumbnails, and conversion. Templates: unpack → edit the XML → zip, and choose layouts with `thumbnail.py`. https://github.com/anthropics/skills/blob/main/skills/pptx/SKILL.md, https://github.com/anthropics/skills/blob/main/skills/docx/SKILL.md
- Style is held in separate, small skills. `theme-factory` has 10 theme files (colors and fonts) and a showcase PDF. It asks the user to pick a theme, reads only that theme's file, and applies it. `brand-guidelines` is a 2-file skill (hex colors and fonts, no scripts). Each costs about 80–90 tokens in the listing (secondary measurement). https://github.com/anthropics/skills/blob/main/skills/theme-factory/SKILL.md, https://github.com/anthropics/skills/blob/main/skills/brand-guidelines/SKILL.md, https://aiparabellum.com/claude-theme-factory-brand-guidelines-skills-style-anything
- The spec puts templates in `assets/` and loads them only when the instructions refer to them. https://agentskills.io/specification
- Codex's skill creator: for skills with variants, keep only selection guidance in `SKILL.md` and move variant detail to reference files. https://github.com/openai/skills/blob/main/skills/.system/skill-creator/SKILL.md
- Perplexity Labs and Gemini Deep Research produce files and charts by running code. Whether they use templates internally is **unverified**. https://www.perplexity.ai/hub/blog/introducing-perplexity-labs

---

## Implications (opinion, not sourced fact)

These points are inferences for a two-tier chat (default vs pro) in a single-user personal assistant. They are not settled theory and are not decisions.

1. **Make the pro tier a different *behaviour*, not only a different model.** Across vendors, "deep" means plan → fan-out → synthesize → cite or verify, usually with a confirm or clarify step first. The default tier can stay a single agent with tools, which is the 4× cost band. The pro tier pays for the orchestrator–worker pattern, the 15× band, only when the work is breadth-first.
2. **Ask before a long run, not during it.** Deep research products front-load clarifying questions and an editable plan because the run is long and expensive. For an assistant, a one-message "here is my plan, go?" gate on pro runs costs little and matches what products already do.
3. **The routine / research / judgement triage has no published benchmark.** Treat it as a design hypothesis. Model-routing literature shows that classifiers often do not beat simple baselines. A cheap rule (explicit user choice plus a few strong signals), with a log of overrides, may be as good as a learned router at first.
4. **Do not decompose routine requests.** The evidence says planning and sub-agents hurt simple tasks (latency, step repetition, over-spawning). Planning should be opt-in by tier or by signal, with a hard cap on sub-agents and a stop condition. MAST's top failures are repetition and not knowing when to stop.
5. **Put a verifier on the output, not more agents.** MAST's largest single fix was a verification step against the original request. A synthesis-and-check pass in the pro tier is likely worth more than a wider fan-out.
6. **For subjective or creative work, generate distinct directions and let the owner choose.** Best-of-N with an LLM judge is weak when there is no ground truth (winner's curse, small gains). Showing 2–3 deliberately different options (verbalized sampling or fusion) keeps the owner as the judge, which suits a single-user product.
7. **Do not load third-party skills at runtime.** Registry content is mostly duplicated and low-quality (median 2 defects, 2.45× inflation), and studies find live prompt-injection and malicious payloads even in popular registries. Use the registries as a read-only *design reference*: search them, read them, and rewrite good ideas into first-party skills that the owner has reviewed and pinned.
8. **Keep first-party skills few and their descriptions sharp.** Both Claude Code and Codex truncate or drop descriptions under a budget, and co-installed similar skills silently override each other. One skill per job and a "when to use" phrase first are worth enforcing with a gate.
9. **Load artifact templates lazily, with a style layer apart from the format layer.** Anthropic's pattern (a format skill with gotchas and a render-and-look check, plus a small theme or brand skill that reads only the chosen theme file) fits a personal assistant that produces documents and decks now and then.
10. **Pro-tier cost needs a per-run budget and a visible progress or notify surface.** Every deep mode runs for minutes and reports back asynchronously. Kimi and Manus cap credits per sub-task. A run budget and an "it's ready" notification are part of the behaviour, not extras.
