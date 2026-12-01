-- Migration 0012: the bot's own replies as first-class index rows (ADR-017)
--
-- A completed generation's reply is stored whole in guild_messages with
-- kind = 'bot_turn', under the synthetic message id `bot-turn:<trigger id>`
-- and linked to its prompt through reply_to_id. reply_message_ids_json lists
-- the Discord messages the reply was posted as (chunks included), reported by
-- the Runtime after posting: it keeps the gateway echo of those chunks out of
-- the index and lets a deleted chunk remove the turn. Every other row keeps
-- kind = 'message'. Same gates, retention, and pruning as any indexed message.

ALTER TABLE guild_messages
  ADD COLUMN kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'bot_turn'));

ALTER TABLE guild_messages
  ADD COLUMN reply_message_ids_json TEXT;
