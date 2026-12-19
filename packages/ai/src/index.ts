import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createProviderRegistry, wrapLanguageModel, type LanguageModel } from "ai";

import { isSessionId, type SessionId } from "./session";

// ── Model Configuration ───────────────────────────────────────────────────

export type ReasoningEffort = "low" | "high" | "max";

export interface ModelConfig {
  /** Command Code Provider API model id, as listed by `GET /provider/v1/models`. */
  id: string;
  temperature?: number;
  maxOutputTokens?: number;
  /** Chat Completions `reasoning_effort`; omitted for models that take none. */
  thinking?: ReasoningEffort;
  /** Whether this model accepts native image URL parts directly. */
  vision?: boolean;
}

export type ModelRole = "generation" | "summarization" | "vision" | "transcription";

/** Command Code Provider API, OpenAI Chat Completions dialect. */
export const COMMANDCODE_BASE_URL = "https://api.commandcode.ai/provider/v1";

const PRIMARY_MODEL = "deepseek/deepseek-v4.1-flash";
/** The same model on Command Code's faster serving lane: the fallback of the generation and summarization roles. */
const FAST_MODEL = "deepseek/deepseek-v4.1-flash-fast";
/** Command Code's dedicated DeepSeek vision model: the fallback of the vision role. */
const VISION_FALLBACK_MODEL = "deepseek/deepseek-v4-flash-vision-exp";

/**
 * Default model chains. Every chat and vision role runs on the Command Code
 * Provider API (ADR-004 amendment 2026-12-19); transcription stays on
 * OpenRouter's speech-to-text endpoint (ADR-019), the one path Command Code
 * cannot serve because its schema rejects audio parts.
 */
const DEFAULT_CHAINS: Record<ModelRole, ModelConfig[]> = {
  // Command Code passes image parts to the upstream without a per-model gate,
  // and only V4.1 Flash is documented as seeing them: the fast lane reads an
  // image as a text reference and looks at it through `vision_describe`.
  generation: [
    { id: PRIMARY_MODEL, temperature: 0.7, thinking: "low", vision: true },
    { id: FAST_MODEL, temperature: 0.7, thinking: "low", vision: false },
  ],
  summarization: [
    { id: PRIMARY_MODEL, thinking: "low" },
    { id: FAST_MODEL, thinking: "low" },
  ],
  vision: [
    { id: PRIMARY_MODEL, vision: true },
    { id: VISION_FALLBACK_MODEL, vision: true },
  ],
  // OpenRouter `/audio/transcriptions` (ADR-019 amendment 2026-12-19). One
  // model: the transcription key is restricted to it, so there is no fallback.
  transcription: [{ id: "microsoft/mai-transcribe-2.5" }],
};

/**
 * Per-attempt budget of a chat generation: two attempts and the pause between
 * them fit in the Worker's 240s chain deadline.
 */
export const GENERATION_LIMITS = {
  maxOutputTokens: 163_840,
  timeout: { totalMs: 110_000 },
} as const;

/**
 * Elevated generation budget for owner-only server administration sessions,
 * which combine DeepSeek reasoning with bulk planning tool calls. No short
 * per-step timeout is imposed because a single reasoning + batch-planning step
 * routinely takes 50–90s. Two attempts and the pause between them fit in the
 * Worker's 285s admin chain deadline.
 */
export const ADMIN_GENERATION_LIMITS = {
  maxOutputTokens: 327_680,
  timeout: { totalMs: 140_000 },
} as const;

/**
 * Per-model output token ceilings of the chain models. Command Code's
 * `/models` publishes no output limit: V4.1 Flash carries DeepSeek's published
 * 384K, and so does the fast lane, which Command Code states serves the
 * full-weight model; the V4 Flash vision model carries V4 Flash's 384K. Used
 * to clamp requested `maxOutputTokens` so no request above a model's ceiling
 * ever receives a 400.
 */
export const MODEL_MAX_OUTPUT_TOKENS: Readonly<Record<string, number>> = {
  "deepseek/deepseek-v4.1-flash": 384_000,
  "deepseek/deepseek-v4.1-flash-fast": 384_000,
  "deepseek/deepseek-v4-flash-vision-exp": 384_000,
};

/** Known hard output token ceiling for a model, or undefined when unknown. */
export function getModelMaxOutputTokens(config: Pick<ModelConfig, "id">): number | undefined {
  return MODEL_MAX_OUTPUT_TOKENS[config.id];
}

/**
 * Resolve effective `maxOutputTokens` for a call: respect an explicit per-model
 * override (`config.maxOutputTokens`) when set, otherwise `defaultMaxOutputTokens`,
 * and always clamp to the model's known hard ceiling when one exists.
 */
export function resolveMaxOutputTokens(
  config: ModelConfig | undefined,
  defaultMaxOutputTokens: number,
): number {
  const desired = config?.maxOutputTokens ?? defaultMaxOutputTokens;
  const ceiling = config !== undefined ? getModelMaxOutputTokens(config) : undefined;
  return ceiling !== undefined ? Math.min(desired, ceiling) : desired;
}

export interface AiEnv {
  COMMANDCODE_API_KEY?: string;
  /** HMAC key that turns a conversation container key into a session id. */
  SESSION_ID_KEY?: string;
  /** OpenRouter key restricted to the transcription model; used for speech-to-text only. */
  OPENROUTER_TRANSCRIPTION_KEY?: string;
  /** Comma-separated OpenRouter speech-to-text model ids replacing the default transcription chain. */
  TRANSCRIPTION_MODELS?: string;
}

/** The transcription chain an operator configured, when `TRANSCRIPTION_MODELS` names any model. */
function configuredTranscriptionChain(env: AiEnv): ModelConfig[] | undefined {
  const ids = (env.TRANSCRIPTION_MODELS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  return ids.length === 0 ? undefined : ids.map((id) => ({ id }));
}

let chainOverride: Partial<Record<ModelRole, ModelConfig[]>> | undefined;

/** Test seam: pin the chains of the listed roles process-wide; `undefined` restores the defaults. */
export function setModelChainsForTest(
  chains: Partial<Record<ModelRole, ModelConfig[]>> | undefined,
) {
  chainOverride = chains;
}

/** Get the model chain for a role (from env or defaults). */
export function getModelChain(env: AiEnv, role: ModelRole): ModelConfig[] {
  return (
    chainOverride?.[role] ??
    (role === "transcription" ? configuredTranscriptionChain(env) : undefined) ??
    DEFAULT_CHAINS[role]
  );
}

/** Header the Provider API reads a conversation's session id from. */
export const SESSION_ID_HEADER = "CommandCode-Session-Id";

/** Thrown before any byte leaves the Worker when a Provider API request lacks a session id. */
export class MissingSessionIdError extends Error {
  constructor() {
    super(`${SESSION_ID_HEADER} header missing`);
    this.name = "MissingSessionIdError";
  }
}

/**
 * Fail closed: the Provider API rejects a request without a session id from
 * 2026-12-23, and a request that would go out without one is a bug here.
 */
function requireSessionHeader(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const value = new Headers(init?.headers).get(SESSION_ID_HEADER);
    if (value === null || !isSessionId(value)) throw new MissingSessionIdError();
    return fetchImpl(input, init);
  };
}

/** Registry of the Command Code provider, its requests carrying the conversation's session id. */
export function createRegistry(apiKey: string, sessionId: SessionId) {
  return createProviderRegistry({
    commandcode: createOpenAICompatible({
      name: "commandcode",
      baseURL: COMMANDCODE_BASE_URL,
      apiKey,
      headers: { [SESSION_ID_HEADER]: sessionId },
      includeUsage: true,
      // Resolved per call so a test's stubbed global fetch is the one wrapped.
      fetch: (input, init) => requireSessionHeader(globalThis.fetch)(input, init),
      // Backstop for the per-call clamp: a body above a model's ceiling is a
      // 400 upstream, whatever produced it.
      transformRequestBody: clampBodyToCeiling,
    }),
  });
}

function clampBodyToCeiling(body: Record<string, unknown>): Record<string, unknown> {
  const ceiling =
    typeof body.model === "string" ? getModelMaxOutputTokens({ id: body.model }) : undefined;
  if (ceiling === undefined) return body;
  const next = { ...body };
  for (const key of ["max_tokens", "max_completion_tokens"]) {
    const value = next[key];
    if (typeof value === "number" && value > ceiling) next[key] = ceiling;
  }
  return next;
}

/**
 * Create a Command Code model whose every request carries `sessionId` — the
 * keyed hash of the conversation container (see {@link conversationSessionId}).
 */
export function createModel(env: AiEnv, config: ModelConfig, sessionId: SessionId): LanguageModel {
  const apiKey = env.COMMANDCODE_API_KEY?.trim();
  if (apiKey === undefined || apiKey === "") {
    throw new Error("COMMANDCODE_API_KEY is not configured");
  }
  const model = createRegistry(apiKey, sessionId).languageModel(`commandcode:${config.id}`);
  if (config.thinking === undefined) return model;
  const providerOptions = { commandcode: { reasoningEffort: config.thinking } };
  return wrapLanguageModel({
    model,
    middleware: {
      transformParams: async ({ params }) => ({
        ...params,
        providerOptions: { ...providerOptions, ...params.providerOptions },
      }),
    },
  });
}

/**
 * Render the request-time clock as a system segment. Kept last so the
 * stable prefix (safety/base/soul/guild memory/persona) stays cache-friendly;
 * only this trailing segment changes day to day.
 */
function formatNowSegment(now: Date): string {
  const iso = now.toISOString();
  const weekday = now.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
  return (
    `Current date: ${iso.slice(0, 10)} (${weekday}), ${iso.slice(11, 16)} UTC. ` +
    'Use this clock for every "today"/"now" reference; never infer the current ' +
    "date from training data or from dates mentioned in the conversation."
  );
}

export function composeSystemPrompt(parts: {
  safety: string;
  base?: string;
  /** Persona and voice: who the bot is and how it speaks. Changes only when
   * the soul is edited, so it belongs to the stable prefix, ahead of the
   * per-user persona. */
  soul?: string;
  /** Shared memory of the guild the conversation runs in. Identical for
   * every member of the guild, so it sits ahead of the per-user persona and
   * keeps that prefix cache-friendly across members. Never set for a DM. */
  guildMemory?: string;
  persona?: string;
  now?: Date;
}): string {
  const segments: string[] = [];
  for (const part of [parts.safety, parts.base, parts.soul, parts.guildMemory, parts.persona]) {
    if (part !== undefined && part.trim() !== "") segments.push(part);
  }
  if (parts.now !== undefined) {
    segments.push(formatNowSegment(parts.now));
  }
  return segments.join("\n\n");
}

export * from "./chain";
export * from "./session";
export * from "./usage";
export * from "./transcribe";
