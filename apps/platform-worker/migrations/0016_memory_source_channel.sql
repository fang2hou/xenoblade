-- Migration 0016: source channel of every memory entry (ADR-020 amendment)
--
-- A memory entry remembers where it was written: `source_scope` is the guild
-- id, or "dm", and `source_channel_id` the channel — a thread's parent
-- channel for a thread. Reads admit an entry only where the source channel
-- policy lets the reading channel read that source.
--
-- Rows written before this migration carry NULL in both columns. Nothing in
-- D1 ties a memory row to the conversation that wrote it, so they are not
-- backfilled: an untagged row is readable from 管理测试 alone, the channel
-- whose policy admits the whole guild.

ALTER TABLE user_memory ADD COLUMN source_scope TEXT;
ALTER TABLE user_memory ADD COLUMN source_channel_id TEXT;
ALTER TABLE guild_memory ADD COLUMN source_scope TEXT;
ALTER TABLE guild_memory ADD COLUMN source_channel_id TEXT;
