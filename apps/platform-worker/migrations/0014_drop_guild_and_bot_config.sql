-- Migration 0014: drop the unused operator configuration tables (ADR-018)
--
-- guild_config (per-guild enabled switch and channel allowlist) and bot_config
-- (global DM switch) never held a row in production, and no code reads them
-- any more. Public-channel-only reads and the per-user opt-ins stay.

DROP TABLE IF EXISTS guild_config;
DROP TABLE IF EXISTS bot_config;
