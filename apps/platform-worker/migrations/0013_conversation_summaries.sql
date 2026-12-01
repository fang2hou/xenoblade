-- Migration 0013: per-user rolling conversation summaries (ADR-017)
--
-- One short summary per (guild, container, user), folded asynchronously from
-- the public-channel messages that left the live window. It is injected only
-- into that user's own generations, expires after 90 days, and is deleted when
-- the user truncates (or clears) the context it covers (ADR-014 amendment).
-- covers_from_at / covers_through_at bound the messages folded in: a summary
-- reaching back before the user's cutoff is never read. Derived data: safe to
-- drop at any time. Never written for a DM (scope_id is a guild id).

CREATE TABLE conversation_summaries (
    scope_id             TEXT NOT NULL,
    container_id         TEXT NOT NULL,
    user_id              TEXT NOT NULL,
    summary              TEXT NOT NULL,
    covers_from_at       INTEGER NOT NULL,
    covers_through_at    INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL,
    expires_at           INTEGER NOT NULL,
    PRIMARY KEY (scope_id, container_id, user_id)
);

CREATE INDEX idx_conversation_summaries_expiry
    ON conversation_summaries(scope_id, expires_at);
