# ADR-004: Two-Tier Model Architecture

- **Status**: Accepted
- **Date**: 2026-08-12

## Context

A single model cannot efficiently serve all tasks in a Discord AI bot:

1. **Generation (conversation, reasoning)** wants a large, high-quality model; its context window should hold conversation, memory, and compressed tool results — not raw web pages.
2. **Summarization (web page extraction)** is mechanical extraction over 5,000–50,000-character pages; a small, fast model does it at a fraction of the cost.
3. **Transcription (audio)** requires a specialized speech-to-text model, not a general LLM.

One model for everything means either feeding raw pages to an expensive model or skipping extraction entirely.

## Decision

Define model roles, each independently configured and routed through OpenRouter via the AI SDK standard interface:

```ts
type ModelRole = "generation" | "summarization" | "transcription" | "vision";
```

| Role            | Purpose                                     | Config key      |
| --------------- | ------------------------------------------- | --------------- |
| `generation`    | Conversation, reasoning, tool orchestration | `generation`    |
| `summarization` | Web page compression, key fact extraction   | `summarization` |
| `transcription` | Audio-to-text                               | `transcription` |
| `vision`        | Image description for text-only models      | `vision`        |

Each role is an ordered **model chain** (defaults in `packages/ai`) with provider fallbacks, so the primary can fail over without code changes. `selectModel(role)` picks the head of the chain.

_Evolution note:_ the original decision defined three roles; `vision` was added when fallback models without native image input entered the generation chain (the `vision_describe` tool delegates to it). The transcription role is configured but not yet wired — no voice handling ships today.

_Amendment (2026-11-25):_ Review Trigger #1 has fired for two of the roles. `deepseek/deepseek-v4.1-flash-1017` — native-multimodal, with a 1M context — now leads both the `generation` and the `summarization` chain, with `deepseek/deepseek-v4-flash-0731` as the fallback. The roles stay separate, because they are still distinct failover and configuration units, but they no longer split for economic reasons. `transcription` is unchanged, and `vision` is unchanged — it still covers fallback models without native image input. The chains now live only in `packages/ai` (`DEFAULT_CHAINS`): `wrangler.jsonc` no longer hard-codes a `MODEL_CONFIG` var, so the drift between the two copies is gone and the var overrides a role only when an operator sets it explicitly.

_Amendment (2026-11-26):_ Review Trigger #2 has fired for DeepSeek routing (PR #33 and PR #35). When `HYPER_API_KEY` is configured, `packages/ai` routes `generation` and `summarization` (and `vision` when `OPENROUTER_API_KEY` is absent) through Charm Hyper's OpenAI-compatible endpoint (`deepseek-v4.1-flash-1017-economy` primary, `deepseek-v4.1-flash-1017` fallback) via `@ai-sdk/openai-compatible`, keeping OpenRouter as a cross-provider fallback when both keys are present. `resolveMaxOutputTokens` clamps every call to verified per-provider output token ceilings so elevated budgets never trigger upstream 400 errors on fallback models.

_Amendment (2026-12-01):_ models are now resolved through an AI SDK provider registry (`createProviderRegistry` over Charm Hyper and OpenRouter, only for providers whose key is set) in `packages/ai`. A model is a `provider:model` id; the `{ id, provider }` shape of the default chains stays valid (ADR-018 removed the `MODEL_CONFIG` override, so there is no operator-supplied shape to migrate). Per-model request options (Hyper `reasoning_effort`; OpenRouter `session_id`, provider routing, `reasoning`) travel as per-call `providerOptions` attached by `wrapLanguageModel`, and the Hyper `transformRequestBody` keeps only the output-token ceiling backstop. Roles and chains are unchanged, and the "routed through OpenRouter" wording in the Decision is superseded by this and the 2026-11-26 amendment. Plan: [ai-sdk-migration](../proposals/ai-sdk-migration.md).

_Amendment (2026-12-01, chain runner):_ failover is one implementation, `runChain` in `packages/ai`: it owns the shared wall-clock budget, the minimum useful attempt time, the pause between attempts, and the fatal-error rule, while each caller keeps what an attempt does. `generation`, the thread gate, conversation summaries, `read_url` compression, and `vision_describe` all run on it, so the last two now fall back along their role's chain instead of using only its head. A `UsageMeter` totals tokens across every attempt — fallback attempts, steps a failed call finished before it died, and rescue calls — so reported usage matches what was consumed; budget enforcement is unchanged.

_Amendment (2026-12-01, cleanup):_ the `transcription` role is removed — it was configured but never called, and no voice handling ships; it returns with real requirements if voice does (Review Trigger #3). `selectModel` is removed too: no caller takes the head of a chain by itself any more, because every caller runs the whole chain through `runChain`. `ModelRole` is `generation | summarization | vision`.

_Amendment (2026-12-01, transcription):_ the `transcription` role returns with its caller — [ADR-019](019-voice-transcription.md). It runs on `runChain` like the others but calls OpenRouter's `/audio/transcriptions` directly, because the AI SDK provider has no transcription model; default chain `openai/gpt-transcribe` then `openai/whisper-large-v3`, overridable with `TRANSCRIPTION_MODELS`. `ModelRole` is `generation | summarization | vision | transcription`. This supersedes the cleanup amendment's removal of the role.

_Amendment (2026-12-19, Command Code):_ Charm Hyper has expired and OpenRouter no longer serves chat or vision. Every `generation` (including admin), `summarization` (thread gate, conversation summaries, `read_url` compression), and `vision` call now goes to the Command Code Provider API (`https://api.commandcode.ai/provider/v1`, Chat Completions) through one `@ai-sdk/openai-compatible` provider, `commandcode`, the only entry in the registry; `@openrouter/ai-sdk-provider` is removed, and so are `HYPER_API_KEY`, the `provider`/`providers` config fields, and `provider:model` ids. Chains: every chat and vision role runs `deepseek/deepseek-v4.1-flash` and falls back only to the same model's faster lane, `deepseek/deepseek-v4.1-flash-fast` — no fallback to a different model. `generation` (and admin) sets `reasoning_effort: low` and `vision: true` on both, so images go inline to either; `summarization` (thread gate, summaries, `read_url`) sets `low`; `vision` (`vision_describe`) sends image parts on `/chat/completions`, which the Provider API accepts (text and image parts). Command Code's `/models` publishes no output limit, so `MODEL_MAX_OUTPUT_TOKENS`, keyed by bare model id, holds DeepSeek's published 384,000 for V4.1 Flash and, since Command Code states the fast lane serves the full-weight model, the same 384,000 for the fast lane; every chain model must have an entry (a test enforces it). The Provider API requires a `CommandCode-Session-Id` header from 2026-12-23: `createModel` takes a branded `SessionId` — `xb_` plus 22 base64url characters of HMAC-SHA256(`SESSION_ID_KEY`, container key) — sets it as the header of every request, and refuses to send a request whose header is absent or malformed. One id per conversation container: the generation's `containerId`, shared by its tools and its summary fold; the thread gate rebuilds its thread's container key. Raw Discord ids never leave in it. Transcription is unchanged in shape and stays on OpenRouter (ADR-019 amendment of the same date), so this supersedes the 2026-11-26 and 2026-12-01 registry amendments' provider choices.

_Amendment (2026-12-19, image turns and time budget):_ A production admin turn with one PNG ran out its 180s deadline: the model searched the web for two minutes, a fixed 120s attempt timeout killed that healthy run, and the fallback restarted the tool loop from zero. Five changes:

- **Image bytes:** the Runtime downloads the current turn's image attachments while their signed CDN URLs are fresh. It sends them as base64 in `DiscordAttachment.data`, with caps of 4 images, 8 MiB each, and 16 MiB total. The Worker passes those bytes to the model. `vision_describe` uses them for any URL that names one of those attachments, so no one has to re-fetch the Discord URL. An image without bytes still goes by URL.
- **Stall bound:** a step stall bound replaces the per-attempt total. It is `stepMs` 90s for ordinary turns and 150s for admin turns, and covers one model call plus the tools that call runs. Only a stall or a provider error moves the chain to the next model.
- **Final answer:** once 60s (admin: 75s) of the chain deadline is left, the next step forbids tools and asks for the answer from what was gathered.
- **Turn budget:** each step carries a `[Turn budget]` note with the seconds left for tools, the tool rounds left, and the web lookups left. The note on the first step tells the model to look at an attached image before using any tool. `web_search` and `web_answer` share a cap of 4 lookups per turn (admin: 6).
- **Errors and deadlines:** `runChain` throws the last attempt's own error, not `deadlineError`, when the budget runs out after a failure. Chain deadlines are 240s (admin: 285s) with Runtime timeouts of 255s (admin: 295s). Both stay under the 300s that Node's fetch waits for response headers.

## Alternatives Considered

### One model for all roles

- Pros: single configuration, no role routing.
- Cons: generation-model prices paid for boilerplate extraction; context window pollution; wrong tool for audio.
- Why not chosen: order-of-magnitude token waste on web-heavy tasks.

### Per-call ad-hoc model choice (no roles/chains)

- Pros: maximum flexibility per request.
- Cons: configuration scattered across call sites; no fallback story; swapping providers means code changes.
- Why not chosen: roles + chains make swaps and failover configuration, not code.

## Consequences

**Positive:** the generation model sees compressed summaries (≤ 512 tokens), not raw pages; extraction runs near-free; each role upgrades/swaps independently; the AI SDK abstraction keeps direct-provider connections open as a future option.

**Negative:** two model calls per `read_url` invocation (latency); a weak summarizer starves the generation model; several model configurations to maintain.

**Neutral:** the summarization prompt is tuned for extraction (preserve numbers, dates, names, quotes; drop navigation/ads); on summarizer failure `read_url` falls back to truncating raw text — tool availability survives at the cost of token efficiency.

_Amendment (2026-12-01):_ the `MODEL_CONFIG` override is removed. It was never set in production; the chains live only in `packages/ai`, and tests pin them through `setModelChainsForTest`.

## Review Triggers

- A single model family serves all roles cheaply (large-context, low-cost models erase the economic split).
- OpenRouter pricing or provider availability breaks a chain's economics.
- Voice ships and the transcription role gains real constraints (streaming, formats), forcing re-evaluation.
