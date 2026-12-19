# ADR-019: Voice and Audio Transcription

- **Status**: Accepted
- **Date**: 2026-12-01
- **Amends**: ADR-004 (new `transcription` role); reads under ADR-002 (credential isolation) and the DM-privacy invariant
- **Amended**: 2026-12-19 (OpenRouter transcription-only key and model)

## Context

A Discord voice message is an `audio/ogg` attachment with no text. The bot saw an empty message and answered that it could not recognise the voice. Audio attachments and audio links were equally invisible, in the current message and in the history window.

## Decision

1. **Audio becomes text before the model sees the request.** The Worker transcribes every audio attachment of the current message and of the history and anchor windows and writes `[voice message, transcript: "…"]` (or `[audio file "name", transcript: "…"]`) into the message's text. A failure is a marker too (`[voice message, no transcript: longer than 5 minutes]`), never an error. The transcript is JSON-quoted and the system prompt calls it untrusted speech-to-text: only the triggering user's own voice is a request.
2. **Wire.** `DiscordAttachment` gains `name`, `durationSecs`, and `voice`; `HistoryMessage` gains `audioAttachments` (audio only — the Runtime adds no text marker for audio). The Runtime sends Discord CDN URLs; the Worker downloads them. The Worker never calls the Runtime, so ADR-002's direction holds; the provider key stays in the Worker.
3. **Provider.** OpenRouter's `POST /api/v1/audio/transcriptions` (multipart `file` + `model`; response `{ text, usage: { seconds, total_tokens, cost } }`). The AI SDK's OpenRouter provider (v3.0.0) has no transcription model, so `packages/ai` calls the endpoint directly (`transcribeAudio`) inside the existing `runChain` failover; the key comes from the same `OPENROUTER_API_KEY`. The `transcription` role's default chain is `openai/gpt-transcribe` ($0.000075 per audio second ≈ $0.0045/min) then `openai/whisper-large-v3` (roughly $0.000008/s, provider-dependent); `TRANSCRIPTION_MODELS` (comma-separated ids) replaces it. Discord voice is OGG/Opus; OpenRouter lists `ogg` as supported, with formats varying by provider — the fallback covers a provider that refuses it.
4. **Limits.** 25 MB (the provider's multipart cap, enforced on the declared size and again while streaming) and 300 s when the duration is known; at most 4 uncached files per generation (current message first, then newest history) with the rest marked "not transcribed"; one 40 s budget per generation; downloads go through `isUrlSafe` on every redirect hop.
5. **Budget.** Provider-reported tokens (or 12 per audio second when absent) are added to the generation's `UsageMeter`, so the rolling 20M-token window counts them. Provider cost is logged in USD.
6. **Cache.** `audio_transcripts` (migration 0015) keys a transcript by (guild, attachment id) for 90 days, so history is never transcribed twice. It is **never written for a DM or an admin session** (the DM-privacy and admin invariants); those transcribe afresh each turn.
7. **Logging.** `audio_transcribed`, `audio_transcripts_attached`, and failure events carry model, byte and character counts, seconds, status, and error names — never audio, transcript, URL, or provider text.
8. **`transcribe_audio` tool.** For audio a user points at: a Discord message link or id of a message in the request's history/anchor window, a Discord attachment URL, or a public audio URL (SSRF-gated, uncached). Discord links and attachment URLs must lie in this guild and in a channel the conversation can read (the current channel, its parent, or a public channel; a DM only its own). At most 3 calls per generation, charged to the same meter.
9. **Message links in a request.** The Runtime follows up to two message links in a guild message to the same guild when both the author and the bot can read the channel, and sends the linked message's audio attachments with the request, so "listen to the voice at <link>" reaches the same path as an attachment.

_Amendment (2026-12-19, provider key and model):_ OpenRouter now serves transcription and nothing else (every chat and vision call moved to the Command Code Provider API, ADR-004 amendment of the same date); Command Code's message schema rejects audio parts and it has no speech-to-text endpoint, so audio cannot move with them. The key is a dedicated Worker secret, `OPENROUTER_TRANSCRIPTION_KEY`, restricted on OpenRouter to the one model; `OPENROUTER_API_KEY` is gone from the code. The default chain is that single model, `microsoft/mai-transcribe-2.5` (Azure; 60 languages with automatic language identification and code switching; $0.10 per audio hour, about $0.0017 per minute, so an 8-second voice message costs about $0.0002). There is no fallback: when it fails the marker reads "transcription failed", and with no key "transcription is not configured". MAI-Transcribe reads WAV, MP3, FLAC, and Ogg-Opus — Discord voice messages are Ogg-Opus, so nothing is transcoded — and the Worker now offers only those containers; other audio (`m4a`, `webm`, `aac`) is marked "unsupported audio format" without a call. `TRANSCRIPTION_MODELS` still overrides the chain. Transcription requests carry no session id. Decision point 3's provider, key, and default chain are superseded by this amendment.

## Alternatives Considered

- **Audio parts in a chat-completions call.** Pros: reuses `generateText`. Cons: chat models bill and behave unevenly on audio, and the dedicated endpoint is cheaper per second. Not chosen.
- **Runtime downloads the bytes and posts them.** Pros: the Worker never contacts Discord's CDN. Cons: 25 MB bodies over the Runtime→Worker link for every voice message, and history transcription would need re-uploads. The CDN URLs are signed and short-lived, so the Worker fetches them within the turn. Not chosen.
- **Transcribe only the current message.** Cons: a voice message in history becomes an unreadable gap after the first turn. Not chosen; the cache makes history cheap.

## Consequences

- A voice message costs about $0.0006 (8 s on `openai/gpt-transcribe`) once, then nothing.
- Deploy order: Worker first (migration 0015 and the new fields are optional on the wire), then Runtime.
- Transcript text can enter guild history-adjacent stores (the stored last turn, summaries) like any user text; DMs never persist.

## Review Triggers

- The AI SDK OpenRouter provider ships a transcription model (replace the direct call with `transcribe`).
- A provider rejects Discord's Opus-in-OGG — change the default chain or transcode.
- Voice-channel speech (ADR-002's future voice support) needs streaming transcription.
