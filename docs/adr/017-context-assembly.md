# ADR-017: Context Assembly v2

- **Status**: Accepted
- **Date**: 2026-12-01
- **Supersedes**: the implicit "40 messages / 24k chars / 12k tokens, newest wins" window policy; amends ADR-003 (2026-11-25, thread anchors) and ADR-014 (watermark scope)

## Context

A generation's context was whatever the Runtime refetched from Discord, trimmed by message count (50 fetched, 40 returned, 20 parent anchors on a thread's first turn only). Consequences: one person appeared under several labels and was addressed "Name，你"; the bot's own replies lived only as incidental Discord messages (split at 2000 characters, unlinked to their prompt); older or parent-channel material was either inside the window verbatim or invisible; and `/context truncate` did not reach a thread from its parent. The full analysis and candidates are in [the proposal](../proposals/context-assembly.md).

## Decision

Adopt the proposal's Design B.

_Amendment (2026-12-01):_ the `CONTEXT_ASSEMBLY` rollout flag is removed on both tiers; Design B is the only path for guild conversations. It had been on in production since rollout, so the count-based guild window (50 fetched / 40 returned / 20 parent anchors on a thread's first turn only) is deleted. DMs keep the earlier window — a 40-message / 24k-character / 12k-token newest-wins trim of the requesting user's and the bot's messages — because they have no index, parent, or summaries.

1. **One label per account.** Per generation the Runtime resolves guild nickname → global display name → username once per author and stamps every history message; the Worker forces the triggering user's own label on their messages. Colliding labels get a short id suffix for that generation. Labels are metadata: the prompt forbids echoing them and tells the model to address the triggering user directly.
2. **Tiered, token-budgeted assembly** (default 12k estimated tokens): pinned items (soul, memory, current message, its reply target, thread starter) are never trimmed; the live window (≤ 60%) is conversation-aware — it follows reply chains, prefers the triggering user's exchange with the bot, and ends at a 6-hour gap; thread parent context (≤ 15%) is re-read every turn using the thread's own id as the cursor (nothing persisted); recalled items (≤ 20%, ≤ 5) come last.
3. **Unified cutoff.** `resolveCutoff` = max of the thread's and the parent's watermark (ADR-014 amendment) for every read.
4. **Bot turns are first-class.** The Worker writes each completed reply into `guild_messages` with `kind = 'bot_turn'`, whole (not split), linked by `reply_to_id` to its prompt; the gateway echo of the reply's chunks is not indexed again. Same gates as any indexed message: enabled guild, allowlisted public channel, never a DM or an admin session, 90-day prune, deleted with the message.
5. **Automatic recall is deterministic.** Triggered only by recall cues, a reply to a message older than the live window, or a cold return; the query is the message's content words (no model rewrite); ranking `0.6·bm25 + 0.25·recency + 0.15·continuity`; ≤ 5 hits and ≤ 1,200 tokens; never repeats what the window holds. The history tools remain for the model.
6. **Per-user rolling summaries.** Messages leaving the live window are folded asynchronously (`waitUntil`) into one ≤ 400-token summary per (container, user) with the `summarization` chain; only public-channel material, never a DM, never another user's request, TTL 90 days, dropped by truncation (ADR-014 amendment).
7. Private threads and DMs use the live window only; retention stays 90 days.

## Alternatives Considered

- **A — tuned windows + model-driven tools only**: no new durable state but depends on the model noticing missing context; not chosen once Design B shipped; with the flag removed there is no fallback path for guilds.
- **C — assemble entirely from the D1 index**: makes the index load-bearing before ingest has a freshness guarantee, and still needs the live path for DMs and private threads. Not chosen.
- **LLM-written recall queries / LLM trigger**: extra latency and cost on every turn for marginal gain; revisit if cue recall proves too narrow.

## Consequences

**Positive:** stable names; the bot remembers its own replies; older context arrives only when relevant; no arbitrary cliffs; truncation behaves the same in threads.

**Negative:** one more kind of row in `guild_messages`; a new derived table (`conversation_summaries`); one async summarization call per ~15 displaced messages; summaries can drift (bounded, replaced rather than appended, the index remains ground truth).

**Neutral:** ADR-011, ADR-013, ADR-016 are unchanged; every new store refuses the `dm` scope and admin sessions.

## Review Triggers

- Cue-triggered recall misses obvious cases (consider model-assisted query).
- Summaries visibly mislead replies (shorten, or drop phase 5).
- Ingest gains a freshness guarantee (reconsider Design C).
- Retention beyond 90 days is requested.
