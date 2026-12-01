-- Migration 0015: cached speech-to-text of audio attachments (ADR-019)
--
-- One transcript per (guild, attachment): a voice message is transcribed once,
-- however many later turns read it from the history. Derived data: safe to
-- drop at any time, expires after 90 days like the history index. Never
-- written for a DM or an admin session (scope_id is a guild id).

CREATE TABLE audio_transcripts (
    scope_id       TEXT NOT NULL,
    attachment_id  TEXT NOT NULL,
    transcript     TEXT NOT NULL,
    model          TEXT NOT NULL,
    seconds        REAL,
    created_at     INTEGER NOT NULL,
    expires_at     INTEGER NOT NULL,
    PRIMARY KEY (scope_id, attachment_id)
);

CREATE INDEX idx_audio_transcripts_expiry
    ON audio_transcripts(scope_id, expires_at);
