# ADR-018: Remove Unused Operator Configuration

- **Status**: Accepted
- **Date**: 2026-12-01
- **Supersedes**: the "allowed public channels" wording of the history-index invariant in ARCHITECTURE.md and ADR-017 (the configurable allowlist part only); the DM window of the ADR-017 amendment; the `bot_config.dm_enabled` switch of ADR-011; the always-on Context7 server of ADR-008; the `MODEL_CONFIG` override of ADR-004

## Context

Xenoblade is a single-owner deployment. An audit of production (2026-12-01) found that `guild_config` and `bot_config` held no rows, no `MODEL_CONFIG` was set, and the Context7 MCP server had never been called. Each of these was a branch every code path and test had to carry, with no configuration that ever took the other side.

## Decision

1. **No per-guild switch or channel allowlist.** The Worker answers every guild and channel the Runtime reaches. `guild_config` is dropped (migration 0014); `getRuntimeConfig`, `getGuildAllowlist`, the `allowedChannels` read scope, the `disabled` rejection code, and the `POST /internal/v1/threads/allowed` route are removed. Access to a guild is controlled by whether the bot is in it.
2. **What stays — the privacy rules never depended on the allowlist.** The history index holds **public channels only** (the Runtime indexes channels `@everyone` can read, never a private thread, never a DM); every read is bound to the guild, the 90-day window, the channels public at read time, and the triggering user's truncation (ADR-014); bot turns, recall, and summaries refuse DMs and admin sessions.
3. **No global DM switch.** `bot_config` is dropped; the per-user `/chat` opt-in is the DM gate (ADR-011).
4. **DMs use the token-budgeted assembly** of ADR-017. The 40-message / 24k-character `buildContext` window is deleted; a DM gets the live window under the same budget and 6-hour gap rule, filtered to the requesting user's and the bot's messages. DMs still have no parent context, index reads, recall, or summaries.
5. **No Context7 server, no `MODEL_CONFIG`.** Model chains live in `packages/ai`; tests pin them with `setModelChainsForTest`.

## Consequences

- Fewer branches and a smaller wire surface: `skipped` leaves the ingest response, `disabled` leaves the rejected-generation codes, and the `threads/allowed` call disappears.
- A guild can no longer be muted without removing the bot or its channel permissions. If a kill switch is needed again, add it deliberately.
- Deploy order: Runtime first, then Worker. A new Worker answers `404` to an old Runtime's `threads/allowed` call, which an old Runtime treats as "cannot say" and answers in the channel without starting a thread.
- Migration 0014 is irreversible; the dropped tables were empty.
