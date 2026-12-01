# Proposal: Context Assembly v2 (speaker identity, bot-reply memory, relevance retrieval, token-budgeted windows)

- **Status**: Approved by the owner; recorded as [ADR-017](../adr/017-context-assembly.md). Open questions below were resolved with the defaults listed in the ADR.
- **Scope**: `apps/platform-worker` (`context.ts`, `prompt.ts`, `generation.ts`, `history-index.ts`, `tools/history-tools.ts`), `apps/discord-runtime` (`history.ts`, `generation-flow.ts`, `thread-manager.ts`, `history-ingest.ts`), `packages/contracts`
- **Evidence base**: the earlier investigation (`context-bugs-report.md`, file:line cited there) plus a re-read of ARCHITECTURE.md, ADR-003/013/014, and migration 0009.

## 1. Problem statement

Today's context is "whatever the Runtime refetches from Discord, trimmed by count": last 50 fetched → 40 returned; 20 parent-channel anchors on a thread's first turn only; Worker `enforceLimits` (40 msgs / 24k chars / 12k est. tokens, newest wins). Everything older, and everything outside the channel, is reachable only if the model happens to call a history tool. Consequences:

| #   | Problem                                                            | Root cause                                                                                                                                                                                                                                                                                      |
| --- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | The same person appears under different names and gets "Name，你…" | Label computed in 3 places (turn label, persona header, memory text); history labels come from REST-refetched messages whose member may be uncached → username vs nickname; no addressing rule in the prompt                                                                                    |
| P2  | The bot forgets what it said                                       | Its replies exist only as Discord messages: dependent on gateway echo, split at 2000 chars into unrelated rows, no link to the prompt that caused them, absent from any channel not indexed, and subject to the same 40-message crowding                                                        |
| P3  | Old context is all-or-nothing                                      | Either inside the window (verbatim) or invisible; the model is never told older/parent material exists, so it rarely calls tools                                                                                                                                                                |
| P4  | Window feels arbitrary                                             | Fixed counts (20 / 40 / 50) ignore message size, conversation boundaries, and which messages are actually about the current question; thread anchors vanish after turn 1; starter lost at ≥ 40 msgs; truncation watermark is per-container so a thread ignores the parent's `/context truncate` |

## 2. Requirements (owner decisions)

1. One account = one stable label everywhere; username, nickname preferred when present; no name + 你 duplication.
2. Bot replies persisted independently and searchable with Discord messages; public channels only, no DM, 90 days unless justified.
3. Older messages enter context moderately, by relevance; specify triggers, budgets, ranking, per-user continuity.
4. Replace hard truncation / fixed anchors with a natural assembly model (token budget, thread awareness, summaries, reply chains, parent handling, `/context truncate` interplay).

## 3. Shared building blocks (common to all candidates)

### 3.1 Speaker identity (requirement 1 — no trade-off, ship in every design)

- **Label = `displayLabel(userId)`**, resolved **once per generation** in the Runtime: guild nickname → global display name → username (caveat: "username" in the owner's wording; fall back to it last). Build a `Map<authorId, label>` from the live trigger message's `member` plus a `guild.members.fetch(ids)` batch for the distinct authors in the assembled window (one REST call, cached by discord.js), and stamp every `HistoryMessage.authorName` from the map. The Worker additionally forces `req.userDisplayName` for any history message with `authorId === req.userId`, so the triggering user cannot split even if the Runtime map misses.
- **Persisted name** (`guild_messages.author_name`) is a snapshot at write time and may be stale; rendering always prefers the per-generation map and uses the stored value only as fallback. Search `author` filters match stored name **and** `author_id` resolved through the map.
- **Collisions**: two accounts with the same label in one window → suffix the later one with `#<last 4 of id>` for that generation only (stable inside the window).
- **Prompt rule** (system, every guild/DM prompt): labels are metadata; never output a label or prefix; address the triggering user as 你/you; use someone's label only to refer to a third party. Persona header becomes "What you already know about the triggering user" (no name). The bot's own turns carry no label.

### 3.2 Bot replies as first-class stored turns (requirement 2)

Observation: the gateway-fed index **already** holds bot messages (`is_bot = 1`, ingest accepts `author.id === botId`). That is incidental, not designed. Make it deliberate by adding a Worker-side write at generation completion:

- New table `bot_turns` (migration 0012), one row **per completed reply**, written by the Worker in the same request that finishes the generation (so no dependency on gateway echo, no chunk fragmentation):

```sql
CREATE TABLE bot_turns (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id      TEXT NOT NULL,
  channel_id    TEXT NOT NULL,
  parent_channel_id TEXT,
  trigger_message_id TEXT NOT NULL,     -- the prompt this answers
  trigger_user_id    TEXT NOT NULL,     -- who it was said to
  reply_message_ids_json TEXT,          -- filled by Runtime after posting (chunks)
  reply_text    TEXT NOT NULL,          -- full text, un-split, clamped at 8k chars
  tools_json    TEXT,                   -- tool names only, no args/results
  created_at    INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_bot_turns_trigger ON bot_turns(guild_id, trigger_message_id);
```

- A matching FTS row goes into `guild_messages_fts` (same rowid discipline) with a `kind` discriminator, **or** — simpler and preferred — bot turns are upserted into `guild_messages` itself with `kind='bot_turn'`, `reply_to_id = trigger_message_id`, full un-split content, and the gateway echo of each chunk is **suppressed at ingest** (matched through `reply_message_ids_json`). One index, one FTS, existing tools work unchanged. `bot_turns` then shrinks to a small linkage table (trigger → reply ids, trigger user) used for per-user continuity (§3.3) and `retry_last_reply` could eventually read it instead of `container_last_turns`.
- **Privacy**: written only when the guild is enabled, the channel passes `allow_channels_json`, the channel is public (Runtime already asserts this for ingest — reuse its `publicChannelIds` check, extended to "reply was posted in a public channel/thread"), never a DM scope, never an admin session (ADR-016: private channel), 90-day prune and `DELETE` on message delete (Runtime reports deleted reply ids through the existing ingest delete path). Memory/persona content echoed in a reply is already public once posted in a public channel; no new exposure.
- Logs unchanged: counts/ids only.

### 3.3 Retrieval primitives (requirement 3)

Extend the existing three tools rather than add new infrastructure:

- `search_chat_history` gains `participant: "me" | "bot" | <label>` and `include_bot_replies` (default true) and returns `kind` and, for bot turns, the prompt it answered (joined via `reply_to_id`). Result carries a `score`.
- **Ranking** (single formula, tunable in one place): `score = bm25_norm × 0.6 + recency × 0.25 + continuity × 0.15`, where recency = `exp(-age_days/14)`, continuity = 1 when the message is authored by, or is a bot reply addressed to, the triggering user (`bot_turns.trigger_user_id`), else 0. Same-channel boost ×1.2. BM25 comes from FTS5 `bm25()` over the CJK-segmented column (existing segmentation).
- **Budget per retrieval**: ≤ 5 hits, ≤ 1,200 est. tokens total, each hit rendered with ±1 neighbouring message only when the model asks (`get_message_context`). Hits older than 7 days render with a date stamp; no hit is ever injected twice in one conversation turn (dedup by `message_id` against the window).
- Never retrieved: anything older than the user's watermark (ADR-014 applied uniformly, see §3.4), DM rows, non-public channels at read time (existing rule).

### 3.4 Watermark made consistent (requirement 4, fixes report gap 4)

Effective cutoff for any read in a thread = `max(reset_at(thread container), reset_at(parent container))`; for a channel read from a thread (`channel_id:"parent"`) the same max. Implemented once in a `resolveCutoff(req)` helper used by window assembly, anchors, history tools, and automatic retrieval, replacing the three ad-hoc call sites. `/context truncate` therefore means "forget before now, everywhere this conversation can see", which is what users expect; `restore` pops per container as today (ADR-014 stack unchanged). Hard-reset floor stays container-scoped.

## 4. Candidate designs

### Design A — "Tuned windows + model-driven tools" (incremental)

Keep the Runtime-refetched window; replace fixed counts with a token budget (one 12k budget, newest first, always keep the starter + the triggering user's last exchange); persist thread anchor _ids_ (not text) on `thread_sessions` so anchors re-fetch each turn; add a system-prompt paragraph telling the model that older/parent material exists and which tools find it. Bot replies: the 3.2 write. Retrieval: model-driven only.

- Cost: no new model calls; +0–2 tokens-of-prompt for the paragraph. Latency: unchanged unless the model chooses a tool (+1 D1 FTS query ≈ 5–20 ms, +1 model step ≈ 1–3 s).
- D1: `bot_turns` (+ one nullable `thread_sessions.anchor_before_id`).
- Weakness: relies on the model noticing that it lacks context; weaker models (the DeepSeek chain) under-call tools. Older turns still just fall off a cliff when the budget is exceeded.

### Design B — "Tiered context with automatic gated retrieval + rolling summaries" (recommended basis)

Assemble context in four tiers under one token budget (default 12k, configurable per guild later):

1. **Pinned (never trimmed)**: system, soul, triggering user's memory, guild memory, the current message, the message it replies to (reply-chain, see below), thread starter.
2. **Live window (verbatim, newest first)**: the conversation's own recent messages — thread/channel history, token-budgeted (~60% of the budget), _conversation-aware_ (below).
3. **Thread parent context**: when the container is a thread, parent-channel messages before the thread's anchor id, same refetch every turn, budgeted to ≤ 15% and shrinking as the thread's own window fills (replaces the one-shot 20-message anchors).
4. **Recalled** (≤ 20%, ≤ 5 items): automatic retrieval from the index (§3.3), only when triggered.
   Plus a **rolling summary** of what fell out of tier 2 (below).

**Conversation-aware window**: instead of 40 messages, walk back from the current message and keep (a) the reply chain of the current message (follow `reply_to_id` up to 8 hops, even across the window edge, fetched from the index so no Discord REST), (b) messages from the triggering user and the bot's replies to them with priority weight 1.0, (c) other participants' messages weight 0.6, dropped first. A time gap > 6 h ends the "live" conversation: older messages leave tier 2 and become eligible only through tiers 3–4. This is what makes "per-user conversation continuity" structural rather than prompted.

**Automatic retrieval trigger** (cheap, deterministic, no model call): run tier-4 retrieval only when ≥ 1 of: the message contains a recall cue (CJK/EN list: 之前/上次/还记得/earlier/last time/remember when/"we talked about"), it replies to a message older than the live window, it names a channel/user/message link, or the live window holds < 4 messages from the triggering user while the user has bot turns in the last 90 days (a "cold return" after a gap). The query is the current message's content words (stop-words removed) — no LLM query rewriting in v1. If the trigger doesn't fire, nothing is injected and the model can still use the tools (3.3).

**Rolling summary** (the "modern agent" piece): when messages leave tier 2 for a _conversation_ (key `container + triggering user`), the Worker folds them into a ≤ 400-token summary using the existing `summarization` chain — **asynchronously via `ctx.waitUntil` after the reply is sent**, never on the hot path — stored in `conversation_summaries` (migration 0013: `guild_id, container_id, user_id, summary, covers_through_message_id, updated_at, expires_at = created+90d`). The summary is injected as a single labelled system note ("Earlier in this conversation: …"), is per-user (never shown to another user's generation — same isolation rule as `user_memory`), is invalidated by `/context truncate` (any summary covering messages older than the watermark is dropped and rebuilt lazily; `restore` simply rebuilds), and contains only public-channel material (same gate as the index).

- Cost: +1 cheap summarization call per ~15 displaced messages (amortised ≈ 1 small call per 10 turns), async so +0 ms perceived latency; prompt +≤ 400 tokens (vs. up to 12k of raw history). Automatic retrieval: 1 FTS query ≈ 5–20 ms on trigger only.
- D1: `bot_turns` (or the `guild_messages.kind` path), `conversation_summaries`, `thread_sessions.anchor_before_id`.
- Weakness: more moving parts; summary quality/drift risk (mitigate: summaries are replaced not appended, always bounded, and the verbatim index is the ground truth reachable through tools).

### Design C — "Index-only assembly" (everything from D1)

Stop refetching history from Discord at all; build the window entirely from `guild_messages` (+ bot turns). Anchors, reply chains, and thread parents become SQL queries; no Runtime `fetchHistory`.

- Cost: lowest steady-state (no Discord REST per turn), simplest Runtime. Latency: one indexed query.
- Cons: **correctness depends on ingest freshness** — a message not yet ingested (batched stream) or in a channel off the allowlist or a private thread would vanish from context; today's behavior works there. Edits/deletes lag. DM and private threads still need the live path, so you maintain two assemblers. Violates nothing in ARCHITECTURE but weakens the "reconstructible index" stance (it becomes load-bearing). Not recommended before the ingest path has an SLA.

## 5. Comparison

|                           | A                              | **B**                                       | C                           |
| ------------------------- | ------------------------------ | ------------------------------------------- | --------------------------- |
| Extra model calls         | 0                              | 1 async summary / ~10 turns                 | 0                           |
| Added hot-path latency    | 0 (tool use: +1–3 s when used) | +5–20 ms on trigger                         | −Discord REST, +1 query     |
| Prompt size               | similar to today               | smaller (summary replaces raw tail)         | similar                     |
| D1 changes                | `bot_turns`, 1 col             | + `conversation_summaries`                  | + freshness machinery       |
| Handles weak tool-callers | no                             | yes (auto retrieval + summary)              | partly                      |
| Privacy-invariant risk    | low                            | low–medium (summary is new derived storage) | medium (index load-bearing) |
| Unnatural cliffs removed  | partly                         | yes                                         | yes                         |

## 6. Recommendation

**Design B, shipped in phases so each phase is independently valuable and A is the checkpoint**: Phases 1–3 equal Design A plus the unified watermark; Phases 4–5 add automatic retrieval and summaries. Stop after any phase if quality is already acceptable.

Defaults (all constants in one `context-policy.ts`): total budget 12k est. tokens; live window ≤ 60%; parent ≤ 15%; recalled ≤ 20% / 5 items; live gap 6 h; retention 90 days (unchanged — a longer window would extend the privacy surface, and the summary TTL keeps derived data inside it; revisit only if users show demand for >90-day recall).

### ADR impact

| ADR / doc                                                                          | Action                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ADR-003 amendment (2026-11-25), Followed threads §2** ("Later turns carry none") | **Amend**: anchors are refetched each turn from a persisted `anchor_before_id`, sharing the token budget; "crowds out oldest anchors first" replaced by tier budgets                                                                     |
| **ADR-014**                                                                        | **Amend** (not supersede): watermark applies to the max of thread and parent containers, and to bot turns, summaries, and automatic retrieval; add "summaries covering truncated messages are discarded". Hard-floor semantics unchanged |
| **New ADR-017: Context assembly**                                                  | Records tiers, budgets, reply-chain following, retrieval triggers, summary storage, label resolution. Supersedes the implicit "40 msgs / 24k chars / 12k tokens" policy                                                                  |
| **ARCHITECTURE.md invariants**                                                     | Edit "Guild history index" (now also holds bot turns, kind-tagged, written by the Worker at completion) and add "Derived conversation summaries: per-user, public-channel only, ≤ 90 days, dropped by truncate"                          |
| ADR-013                                                                            | No change; user/guild memory unaffected, and the persona-header wording change is a prompt edit only                                                                                                                                     |
| ADR-011 / DM privacy                                                               | No change — all new storage refuses `dm` scope; DM keeps the live-window path only                                                                                                                                                       |
| ADR-016                                                                            | No change — admin sessions write no bot turns and read no summaries                                                                                                                                                                      |

## 7. Phased implementation plan

| Phase                                                 | Change                                                                                                                                                                                               | Tests                                                                                                                                                                                                                                                                                        | Rollout / rollback                                                                                                                                                              |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **0. Prompt-only fixes**                              | Addressing rule; persona header without name; `req.userDisplayName` override for same-id history; prompt note that parent channel/older history are reachable through tools                          | `prompt.test` (rule present, same-id label stable), `generation.test` (persona header), manual behavioural check in a thread                                                                                                                                                                 | Deploy Worker; rollback = redeploy previous Worker. No schema                                                                                                                   |
| **1. Identity map + unified watermark**               | Runtime `Map<authorId,label>` with batched member fetch + collision suffix; `resolveCutoff(req)` for anchors/history/tools;                                                                          | `history.test` (nickname used for uncached member), `context.test` (thread anchors older than parent `reset_at` dropped; thread truncate hides parent history), tools tests for cutoff                                                                                                       | Wire change is additive (optional fields) → ship Worker first, then Runtime. Rollback independent per side                                                                      |
| **2. Token-budgeted live window + persisted anchors** | Replace 40/20/50 counts with the budget; reply-chain following (index-backed); `thread_sessions.anchor_before_id` (migration 0012a, nullable); starter always kept for public threads; time-gap rule | `context.test` (budget vs. message size, newest-first with pinned items, gap cut), `history.test` (starter kept at ≥ 40), `generation-flow.test` (turn 2+ in followed thread carries parent context while thread is short), contract round-trip                                              | Feature flag `CONTEXT_ASSEMBLY=v2` (Worker env, per guild allowlist first). Rollback = flip flag; legacy `enforceLimits` path stays one release                                 |
| **3. Bot turns first-class + search**                 | `bot_turns` / `kind='bot_turn'` write at completion, chunk-echo suppression, delete propagation, tool params `participant`/`include_bot_replies`, score field                                        | `history-index.test` (write, dedup against gateway echo, 2000-char split replies stored once, prune at 90 d, delete), privacy tests (no write in DM, admin session, non-public/non-allowlisted channel, disabled guild), `history-tools.test` (ranking order, user continuity boost, cutoff) | Additive migration; writes on, reads behind flag; rollback = disable write, rows age out via existing prune. Backfill is unnecessary (history is already in the index via echo) |
| **4. Automatic gated retrieval**                      | Trigger rules, query building, tier-4 injection with dedup and budget                                                                                                                                | unit tests for trigger table (cue, old reply target, cold return, no-fire cases), integration: cold-return prompt receives ≤ 5 hits/≤ 1,200 tokens, none after truncate, none from another channel's private material; golden prompts in zh/en/ja                                            | Flag per guild; log `event: context_recall` with counts/ids only; rollback = flag off                                                                                           |
| **5. Rolling summaries**                              | `conversation_summaries` (migration 0013), async fold via `waitUntil`, injection note, truncate invalidation, 90-day TTL                                                                             | summary isolation (user A's summary never in B's request), truncate drops/rebuilds, restore rebuilds, DM never written, failure of summarizer leaves window path intact, idempotence under concurrent turns (CAS on `covers_through_message_id`)                                             | Flag; optional per-guild kill switch; rollback = flag off + `DELETE FROM conversation_summaries` (derived data, safe to drop)                                                   |

Cross-cutting each phase: `mise run check`, `mise run test`; regenerate worker types only if bindings change (none planned). Quality eval before widening a flag: replay ~30 saved real conversations (anonymised, public channels only) through v1 and v2 and compare for name+你 occurrences, bot self-consistency, and prompt token totals.

## 8. Open questions for the owner

1. **Label spelling**: you said "username preferring nickname". Confirm the chain is _guild nickname → global display name → username_, not skipping the global display name.
2. **Bot-turn storage form**: reuse `guild_messages` with a `kind` column (recommended, one FTS, simplest tools) vs. a separate `bot_turns` table plus a second FTS? The former changes a table the Runtime ingest also writes.
3. **Retention**: keep 90 days for bot turns and summaries? A longer period for bot replies alone is possible but breaks the single "90-day public index" invariant.
4. **Automatic retrieval**: acceptable that it is cue-triggered (deterministic) in v1, with no LLM query rewriting? Or should we pay a cheap model call to decide/write the query?
5. **Summaries**: is a derived, per-user stored summary acceptable as new durable data (public-channel content only, 90-day TTL, dropped by `/context truncate`)? If not, Phases 0–4 still deliver most of the value.
6. **Live-gap rule**: is 6 hours the right "conversation ended" threshold for active communities, and should it be per-guild configurable?
7. **Budget**: stay at 12k tokens total, or raise it now that output limits were raised 10× (#35)? Cost vs. quality call.
8. **Private threads**: they cannot be indexed, so bot turns/summaries/recall never cover them; accept that asymmetry (live window only)?
9. **`/context truncate` scope**: is "thread inherits the parent's truncation" the intended semantics, and should a thread truncation also hide parent history from that user's tools in that thread?
