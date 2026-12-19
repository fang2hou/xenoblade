# ADR-020: Source Channel Policy

- **Status**: Accepted
- **Date**: 2026-12-19

## Context

Several channels of the served guild are visible to a subset of members only (role-gated or owner-only). Before this decision a reply could draw on any channel the bot could reach: the history tools searched every public channel, recall and reply-chain pinning read the whole index, a pasted message link pulled in that message's audio, and an admin turn could read any channel's messages. Content private to a narrow audience could therefore surface in a reply posted where a wider audience reads it.

## Decision

1. **One policy, in code.** `packages/contracts/src/source-policy.ts` holds the owner's explicit policy for guild `657892731888074762` and the functions both tiers decide with (`sourcePolicyFor`, `canReadSource`). There is no config surface: the owner is the only operator.
2. **What a reply in channel X may read.** 管理测试: the whole guild. 法外狂徒: itself, the 💬 聊天 category, and 前沿资讯. 实名闲聊: itself and 闲聊. 闲聊: itself. Every other channel, every other guild, and a DM: itself only. A thread takes its parent's policy and counts as its parent as a source.
3. **Enforced where data is read.** The Runtime resolves the policy against its channel cache into `GenerationRequest.sourceChannelIds`. The Worker decides the policy itself from the request's channel and filters every history-index read (history tools, recall, reply-chain pinning, stored bot turns) by that list; without a list it falls back to the channels the policy names. The Runtime gates linked-message audio and admin `discord_api_read` message reads (`/channels/{id}/messages|pins`, guild message search) with the same functions. The transcribe tool refuses links and attachments of channels out of scope.
4. **The model is told its scope.** Every guild turn carries a `[Context scope]` note naming what it may read and the pasted message links it may not follow.

## Alternatives Considered

- **Prompt-only scope**: rejected — a tool call or a recalled message would still carry the content.
- **Derive the policy from Discord permissions at read time** (readers of X ⊆ readers of source): exact, but it needs every member's roles on each read, and the owner wants an explicit rule they control.

## Consequences

- Cross-channel recall and search narrow for every channel but 管理测试 and 法外狂徒.
- The policy is the owner's, not Discord's: where they differ (see the PR that introduced this record) the code follows the owner.
- Durable memory follows the policy since the 2026-12-19 amendment below.

## Amendment 2026-12-19: memory under the policy

Durable memory (`user_memory`, `guild_memory`) now follows the same policy as message content:

- **Writes are tagged.** Migration 0016 adds `source_scope` (guild id or `"dm"`) and `source_channel_id` (a thread's parent for a thread) to both tables. `memory_save`, `/persona` / `/preference` sets, and button-confirmed guild memory saves tag the channel they ran in (`MemoryWhere` on the wire); an update moves the tag to where the new value was written.
- **Reads are filtered** with the policy's own `readableSourceChannelIds`: prompt injection of both memories, `memory_list`, and `/persona`, `/preference`, `/memory` listings (their replies are posted in the channel). A DM reads only what was written in that DM.
- **Deletes reach only readable entries** where the outcome is shown (`memory_delete`, confirmed guild deletes), so a `not_found` never tells of an entry the channel may not read. `/memory clear` and `/persona` / `/preference clear` remove the user's matching entries everywhere: removing shows nothing.
- **Legacy rows** (written before 0016) stay untagged and are readable from 管理测试 alone. They are not backfilled: no D1 table ties a memory row to the conversation that wrote it (`interactions` and `tool_invocations` hold no keys or arguments), so any backfill would be a timestamp guess.
- A request without `where`, or with a malformed one, reads nothing and writes untagged entries — it fails closed.

## Review Triggers

- The bot starts serving another guild, or the channel layout of the served guild changes.
- A new reader of message content is added on either tier.
