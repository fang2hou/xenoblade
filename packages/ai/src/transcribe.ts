import type { AiEnv, ModelConfig } from "./index";

/** OpenRouter's speech-to-text endpoint. The AI SDK OpenRouter provider has no transcription model, so it is called directly (ADR-019). */
export const OPENROUTER_TRANSCRIPTION_URL = "https://openrouter.ai/api/v1/audio/transcriptions";

export interface TranscribeOptions {
  audio: Uint8Array;
  /** File extension the provider reads the container from: `ogg`, `mp3`, `wav`, `m4a`, `webm`, `flac`, `aac`. */
  format: string;
  /** Budget for the call, in ms. */
  timeoutMs: number;
  /** Test seam; defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
}

export interface TranscriptionResult {
  text: string;
  /** Audio duration the provider billed, when it reported one. */
  seconds: number | undefined;
  /** Tokens the provider reported, when it reported any. */
  tokens: number | undefined;
  /** Provider-reported cost in USD, when reported. */
  costUsd: number | undefined;
}

/** A failed transcription call: the status only, never provider text, which may quote the audio. */
export class TranscriptionError extends Error {
  readonly status: number | undefined;
  constructor(status: number | undefined) {
    super(status === undefined ? "transcription failed" : `transcription HTTP ${status}`);
    this.name = "TranscriptionError";
    this.status = status;
  }
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Transcribe audio with one OpenRouter speech-to-text model of a chain. */
export async function transcribeAudio(
  env: AiEnv,
  config: Pick<ModelConfig, "id">,
  options: TranscribeOptions,
): Promise<TranscriptionResult> {
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  if (apiKey === undefined || apiKey === "")
    throw new Error("OPENROUTER_API_KEY is not configured");

  const form = new FormData();
  form.set("model", config.id);
  form.set("file", new Blob([options.audio.slice().buffer]), `audio.${options.format}`);

  const response = await (options.fetchImpl ?? fetch)(OPENROUTER_TRANSCRIPTION_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  if (!response.ok) throw new TranscriptionError(response.status);

  const body: unknown = await response.json();
  if (body === null || typeof body !== "object") throw new TranscriptionError(undefined);
  const record = body as Record<string, unknown>;
  if (typeof record.text !== "string") throw new TranscriptionError(undefined);
  const usage =
    record.usage !== null && typeof record.usage === "object"
      ? (record.usage as Record<string, unknown>)
      : {};
  return {
    text: record.text.trim(),
    seconds: numberField(usage, "seconds"),
    tokens: numberField(usage, "total_tokens"),
    costUsd: numberField(usage, "cost"),
  };
}
