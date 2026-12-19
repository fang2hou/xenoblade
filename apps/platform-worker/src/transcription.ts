import { runChain, transcribeAudio, getModelChain, type UsageMeter } from "@xenoblade/ai";
import type { DiscordAttachment, GenerationRequest, HistoryMessage } from "@xenoblade/contracts";

import { DM_SCOPE } from "./db";
import { isUrlSafe } from "./tools/ssrf";

/** Largest audio file sent for transcription — OpenRouter's multipart cap. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/** Longest audio, in seconds, that is transcribed when its length is known. */
export const MAX_AUDIO_SECONDS = 300;

/** Uncached audio files transcribed for one generation; the rest read as not transcribed. */
export const MAX_TRANSCRIPTIONS_PER_REQUEST = 4;

/** Wall-clock budget for all transcription of one generation. */
const REQUEST_DEADLINE_MS = 40_000;

/** Longest transcript kept and shown to the model, in characters. */
const MAX_TRANSCRIPT_CHARS = 8_000;

const CACHE_TTL_MS = 90 * 24 * 3_600_000;

/** Token cost charged to the budget per audio second when the provider reports no tokens. */
const FALLBACK_TOKENS_PER_SECOND = 12;

const MAX_REDIRECTS = 3;

/** The containers MAI-Transcribe reads (WAV, MP3, FLAC, Ogg-Opus); Discord voice messages are Ogg-Opus. */
const FORMATS: Readonly<Record<string, string>> = {
  "audio/ogg": "ogg",
  "audio/opus": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};

export type TranscriptFailure =
  | "too_large"
  | "too_long"
  | "blocked"
  | "unsupported"
  | "fetch_failed"
  | "failed"
  | "unavailable"
  | "not_attempted";

export type TranscriptOutcome =
  | { status: "ok"; text: string; cached: boolean }
  | { status: "failed"; reason: TranscriptFailure };

/** Where a transcript may be kept: guild conversations only, never a DM or an admin session. */
export interface TranscriptScope {
  scopeId: string;
  /** False for a DM or an admin session: the transcript is not written to D1. */
  persist: boolean;
}

export function transcriptScopeOf(req: GenerationRequest, adminSession: boolean): TranscriptScope {
  return { scopeId: req.scopeId, persist: req.scopeId !== DM_SCOPE && !adminSession };
}

/** The container format of an audio attachment, or undefined when it is not audio the provider reads. */
export function audioFormat(
  attachment: Pick<DiscordAttachment, "contentType">,
): string | undefined {
  const type = attachment.contentType?.split(";")[0]?.trim().toLowerCase();
  return type === undefined ? undefined : FORMATS[type];
}

export function isAudioAttachment(attachment: Pick<DiscordAttachment, "contentType">): boolean {
  return attachment.contentType?.toLowerCase().startsWith("audio/") ?? false;
}

// ── Cache ────────────────────────────────────────────────────────────────

async function readCache(
  db: D1Database,
  scope: TranscriptScope,
  attachmentIds: readonly string[],
  now: number,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (!scope.persist || attachmentIds.length === 0) return found;
  try {
    // 90 ids at most: far under D1's bound-parameter limit.
    const marks = attachmentIds.map((_, i) => `?${i + 3}`).join(",");
    const rows = await db
      .prepare(
        `SELECT attachment_id, transcript FROM audio_transcripts
         WHERE scope_id = ?1 AND expires_at > ?2 AND attachment_id IN (${marks})`,
      )
      .bind(scope.scopeId, now, ...attachmentIds)
      .all<{ attachment_id: string; transcript: string }>();
    for (const row of rows.results) found.set(row.attachment_id, row.transcript);
  } catch (error) {
    console.log(JSON.stringify({ event: "transcript_cache_read_error", error: errorName(error) }));
  }
  return found;
}

async function writeCache(
  db: D1Database,
  scope: TranscriptScope,
  attachmentId: string,
  text: string,
  model: string,
  seconds: number | undefined,
  now: number,
): Promise<void> {
  if (!scope.persist) return;
  try {
    await db.batch([
      db
        .prepare("DELETE FROM audio_transcripts WHERE scope_id = ?1 AND expires_at <= ?2")
        .bind(scope.scopeId, now),
      db
        .prepare(
          `INSERT OR REPLACE INTO audio_transcripts
             (scope_id, attachment_id, transcript, model, seconds, created_at, expires_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
        )
        .bind(scope.scopeId, attachmentId, text, model, seconds ?? null, now, now + CACHE_TTL_MS),
    ]);
  } catch (error) {
    console.log(JSON.stringify({ event: "transcript_cache_write_error", error: errorName(error) }));
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

// ── Download ─────────────────────────────────────────────────────────────

class AudioRefused extends Error {
  constructor(readonly reason: TranscriptFailure) {
    super(reason);
    this.name = "AudioRefused";
  }
}

/** Download audio through the SSRF gate, redirects included, never reading past the size cap. */
async function downloadAudio(url: string, fetchImpl: typeof fetch): Promise<Uint8Array> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isUrlSafe(current)) throw new AudioRefused("blocked");
    const response = await fetchImpl(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (location === null) throw new AudioRefused("fetch_failed");
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok || response.body === null) throw new AudioRefused("fetch_failed");
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_AUDIO_BYTES) throw new AudioRefused("too_large");

    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_AUDIO_BYTES) {
        await reader.cancel();
        throw new AudioRefused("too_large");
      }
      chunks.push(value);
    }
    const audio = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      audio.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return audio;
  }
  throw new AudioRefused("fetch_failed");
}

// ── Transcription ────────────────────────────────────────────────────────

export interface TranscribeContext {
  env: Env;
  scope: TranscriptScope;
  meter: UsageMeter;
  /** Epoch ms by which the call must be done. */
  deadlineAt: number;
  now: number;
  fetchImpl?: typeof fetch;
}

/**
 * Transcribe one audio attachment: the cached transcript when there is one,
 * otherwise download it (size and duration capped, SSRF-gated), run the
 * transcription chain, charge the usage to the meter, and cache the text.
 * Never throws; a failure is a content-free reason code.
 */
export async function transcribeAttachment(
  ctx: TranscribeContext,
  attachment: DiscordAttachment,
  cached?: ReadonlyMap<string, string>,
): Promise<TranscriptOutcome> {
  const known =
    cached?.get(attachment.id) ??
    (await readCache(ctx.env.DB, ctx.scope, [attachment.id], ctx.now)).get(attachment.id);
  if (known !== undefined) return { status: "ok", text: known, cached: true };

  const format = audioFormat(attachment);
  if (format === undefined) return { status: "failed", reason: "unsupported" };
  if (attachment.size > MAX_AUDIO_BYTES) return { status: "failed", reason: "too_large" };
  if (attachment.durationSecs !== undefined && attachment.durationSecs > MAX_AUDIO_SECONDS) {
    return { status: "failed", reason: "too_long" };
  }
  if ((ctx.env.OPENROUTER_TRANSCRIPTION_KEY ?? "").trim() === "") {
    return { status: "failed", reason: "unavailable" };
  }

  let audio: Uint8Array;
  try {
    audio = await downloadAudio(attachment.url, ctx.fetchImpl ?? fetch);
  } catch (error) {
    const reason = error instanceof AudioRefused ? error.reason : "fetch_failed";
    console.log(JSON.stringify({ event: "audio_download_failed", reason }));
    return { status: "failed", reason };
  }

  try {
    const { value, config } = await runChain({
      chain: getModelChain(ctx.env, "transcription"),
      deadlineAt: ctx.deadlineAt,
      minAttemptMs: 2_000,
      deadlineError: () => new Error("transcription deadline"),
      onFailure: ({ attempt, error }) =>
        console.log(
          JSON.stringify({
            event: "transcription_attempt_failed",
            model: attempt.config.id,
            error: errorName(error),
            ...(error instanceof Error && "status" in error && typeof error.status === "number"
              ? { statusCode: error.status }
              : {}),
          }),
        ),
      attempt: ({ config: model, remainingMs }) =>
        transcribeAudio(ctx.env, model, {
          audio,
          format,
          timeoutMs: remainingMs,
          ...(ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl }),
        }),
    });
    const seconds = value.seconds ?? attachment.durationSecs;
    const tokens =
      value.tokens ??
      Math.ceil((seconds ?? audio.byteLength / 16_000) * FALLBACK_TOKENS_PER_SECOND);
    ctx.meter.add({
      inputTokens: tokens,
      outputTokens: 0,
      inputTokenDetails: { cacheReadTokens: undefined, cacheWriteTokens: undefined },
    });
    const text = value.text.slice(0, MAX_TRANSCRIPT_CHARS);
    console.log(
      JSON.stringify({
        event: "audio_transcribed",
        model: config.id,
        bytes: audio.byteLength,
        seconds: seconds ?? null,
        textLength: text.length,
        ...(value.costUsd === undefined ? {} : { costUsd: value.costUsd }),
      }),
    );
    await writeCache(ctx.env.DB, ctx.scope, attachment.id, text, config.id, seconds, ctx.now);
    return { status: "ok", text, cached: false };
  } catch (error) {
    console.log(JSON.stringify({ event: "transcription_failed", error: errorName(error) }));
    return { status: "failed", reason: "failed" };
  }
}

// ── Prompt text ──────────────────────────────────────────────────────────

const FAILURE_TEXT: Readonly<Record<TranscriptFailure, string>> = {
  too_large: "file too large to transcribe",
  too_long: "longer than 5 minutes",
  blocked: "link not allowed",
  unsupported: "unsupported audio format",
  fetch_failed: "could not download it",
  failed: "transcription failed",
  unavailable: "transcription is not configured",
  not_attempted: "not transcribed",
};

/**
 * The marker a model reads in place of an audio attachment: its transcript —
 * quoted, as untrusted speech-to-text — or why there is none.
 */
export function transcriptMarker(
  attachment: Pick<DiscordAttachment, "voice" | "name">,
  outcome: TranscriptOutcome,
): string {
  const label =
    attachment.voice === true ? "voice message" : `audio file "${attachment.name ?? "audio"}"`;
  if (outcome.status === "ok") {
    return outcome.text === ""
      ? `[${label}, transcript: (no speech recognised)]`
      : `[${label}, transcript: ${JSON.stringify(outcome.text)}]`;
  }
  return `[${label}, no transcript: ${FAILURE_TEXT[outcome.reason]}]`;
}

function appendLines(text: string, lines: readonly string[]): string {
  if (lines.length === 0) return text;
  return text.trim() === "" ? lines.join("\n") : `${text}\n${lines.join("\n")}`;
}

/**
 * The request with every audio attachment of the current message and of the
 * history and anchor windows written into its text as a transcript marker.
 * Cached transcripts are free and always used; at most
 * {@link MAX_TRANSCRIPTIONS_PER_REQUEST} uncached files are transcribed, the
 * current message's first, then the newest history. Requests without audio
 * come back as they are.
 */
export async function withTranscripts(
  env: Env,
  req: GenerationRequest,
  scope: TranscriptScope,
  meter: UsageMeter,
  now: number,
  fetchImpl?: typeof fetch,
): Promise<GenerationRequest> {
  const current = req.attachments.filter(isAudioAttachment);
  const windowed = (messages: readonly HistoryMessage[] | undefined) =>
    (messages ?? []).flatMap((message) => message.audioAttachments ?? []).toReversed();
  // Priority order: the message being answered, then newest history, then newest anchors.
  const candidates = [...current, ...windowed(req.history), ...windowed(req.anchorHistory)];
  if (candidates.length === 0) return req;

  const cached = await readCache(
    env.DB,
    scope,
    [...new Set(candidates.map((attachment) => attachment.id))],
    now,
  );
  const ctx: TranscribeContext = {
    env,
    scope,
    meter,
    deadlineAt: now + REQUEST_DEADLINE_MS,
    now,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  };

  const outcomes = new Map<string, TranscriptOutcome>();
  const fresh: DiscordAttachment[] = [];
  for (const attachment of candidates) {
    if (outcomes.has(attachment.id) || fresh.some((entry) => entry.id === attachment.id)) continue;
    const text = cached.get(attachment.id);
    if (text !== undefined) {
      outcomes.set(attachment.id, { status: "ok", text, cached: true });
    } else if (fresh.length < MAX_TRANSCRIPTIONS_PER_REQUEST) {
      fresh.push(attachment);
    } else {
      outcomes.set(attachment.id, { status: "failed", reason: "not_attempted" });
    }
  }
  const results = await Promise.all(
    fresh.map((attachment) => transcribeAttachment(ctx, attachment, cached)),
  );
  for (const [i, attachment] of fresh.entries()) {
    const result = results[i];
    if (result !== undefined) outcomes.set(attachment.id, result);
  }

  const markersFor = (attachments: readonly DiscordAttachment[]): string[] =>
    attachments.map((attachment) =>
      transcriptMarker(
        attachment,
        outcomes.get(attachment.id) ?? { status: "failed", reason: "not_attempted" },
      ),
    );
  const withMarkers = (messages: HistoryMessage[]): HistoryMessage[] =>
    messages.map((message) =>
      message.audioAttachments === undefined
        ? message
        : { ...message, text: appendLines(message.text, markersFor(message.audioAttachments)) },
    );

  console.log(
    JSON.stringify({
      event: "audio_transcripts_attached",
      messageId: req.messageId,
      audioFiles: new Set(candidates.map((a) => a.id)).size,
      transcribed: results.filter((r) => r.status === "ok" && !r.cached).length,
      cached: cached.size,
    }),
  );
  return {
    ...req,
    content: appendLines(req.content, markersFor(current)),
    history: withMarkers(req.history),
    ...(req.anchorHistory === undefined ? {} : { anchorHistory: withMarkers(req.anchorHistory) }),
  };
}
