import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { createProviderRegistry, wrapLanguageModel, type LanguageModel } from "ai";

// ── Model Configuration ───────────────────────────────────────────────────

export type ModelProvider = "hyper" | "openrouter";

export type ReasoningEffort = "low" | "high" | "max";

export interface ModelConfig {
  id: string;
  /** Backend provider. Defaults to `"openrouter"` when omitted. */
  provider?: ModelProvider;
  /** OpenRouter provider routing preference (unused on Charm Hyper). */
  providers?: string[];
  temperature?: number;
  maxOutputTokens?: number;
  /** OpenRouter numeric thinking effort, or Charm Hyper `reasoning_effort` ("low" | "high" | "max"). */
  thinking?: number | ReasoningEffort;
  /** Whether this model accepts native image URL parts directly. */
  vision?: boolean;
}

export type ModelRole = "generation" | "summarization" | "vision" | "transcription";

/** Charm Hyper OpenAI-compatible Chat Completions endpoint for DeepSeek models. */
export const HYPER_BASE_URL = "https://hyper.charm.land/v1";

/** Head of the default OpenRouter generation and summarization chains (ADR-004 amendment). */
const DEFAULT_PRIMARY_MODEL = "deepseek/deepseek-v4.1-flash-1017";

/** Charm Hyper DeepSeek models: economy primary, standard fallback. */
const HYPER_PRIMARY_MODEL = "deepseek-v4.1-flash-1017-economy";
const HYPER_FALLBACK_MODEL = "deepseek-v4.1-flash-1017";

/**
 * Default OpenRouter model chains, used when `HYPER_API_KEY` is unset and as
 * cross-provider fallback when both keys are present.
 */
const OPENROUTER_DEFAULT_CHAINS: Record<ModelRole, ModelConfig[]> = {
  generation: [
    { id: DEFAULT_PRIMARY_MODEL, temperature: 0.7 },
    { id: "deepseek/deepseek-v4-flash-0731", providers: ["DeepSeek", "NovitaAI", "SiliconFlow"] },
  ],
  summarization: [
    { id: DEFAULT_PRIMARY_MODEL },
    { id: "deepseek/deepseek-v4-flash-0731", providers: ["DeepSeek", "NovitaAI", "SiliconFlow"] },
  ],
  vision: [{ id: "xiaomi/mimo-v2.5", providers: ["Xiaomi", "NovitaAI"] }],
  // Speech-to-text models of OpenRouter's /audio/transcriptions endpoint
  // (ADR-019). Priced per audio second: $0.000075 and ~$0.000008.
  transcription: [{ id: "openai/gpt-transcribe" }, { id: "openai/whisper-large-v3" }],
};

export const GENERATION_LIMITS = {
  maxOutputTokens: 163_840,
  timeout: { totalMs: 60_000, firstChunkMs: 15_000, chunkMs: 5_000 },
} as const;

/**
 * Elevated generation budget for owner-only server administration sessions,
 * which combine DeepSeek reasoning with bulk planning tool calls. No short
 * per-step timeout is imposed because a single reasoning + batch-planning step
 * routinely takes 50–90s on OpenRouter.
 */
export const ADMIN_GENERATION_LIMITS = {
  maxOutputTokens: 327_680,
  timeout: { totalMs: 120_000 },
} as const;

/**
 * Verified per-provider model output token ceilings (from Charm Hyper
 * `/v1/models` and OpenRouter `/api/v1/models`). Used to clamp requested
 * `maxOutputTokens` so fallback models with a
 * lower hard ceiling (e.g. Charm Hyper `deepseek-v4.1-flash-1017` at 262,144
 * on an admin turn requesting 327,680) never receive a 400 Bad Request.
 */
export const MODEL_MAX_OUTPUT_TOKENS: Readonly<Record<string, number>> = {
  "hyper:deepseek-v4.1-flash-1017-economy": 384_000,
  "hyper:deepseek-v4.1-flash-1017": 262_144,
  "hyper:deepseek-v4-pro-0813": 262_144,
  "hyper:prism": 131_072,
  "hyper:prism-core": 131_072,
  "hyper:prism-flash": 131_072,
  "hyper:kimi-k3.1-pro": 262_144,
  "hyper:kimi-k3": 16_000,
  "hyper:glm-5.3": 128_000,
  "hyper:glm-5.3-flash": 131_072,
  "hyper:qwen4-max": 128_000,
  "hyper:qwen3.8-max": 65_536,
  "hyper:qwen3.8-flash": 128_000,
  "hyper:gpt-oss-120b": 13_107,
  "hyper:gemma-4-26b-a4b-it": 25_600,
  "openrouter:deepseek/deepseek-v4.1-flash-1017": 393_216,
  "openrouter:deepseek/deepseek-v4-flash-0731": 943_718,
  "openrouter:xiaomi/mimo-v2.6-flash-mopd": 32_768,
};

/** Known hard output token ceiling for a model/provider pair, or undefined when unknown. */
export function getModelMaxOutputTokens(
  config: Pick<ModelConfig, "id" | "provider">,
): number | undefined {
  const { provider, modelId } = resolveModelRef(config);
  return MODEL_MAX_OUTPUT_TOKENS[`${provider}:${modelId}`];
}

/**
 * Resolve effective `maxOutputTokens` for a call: respect an explicit per-model
 * override (`config.maxOutputTokens`) when set, otherwise `defaultMaxOutputTokens`,
 * and always clamp to the model's known hard provider ceiling when one exists.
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
  HYPER_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  /** Comma-separated OpenRouter speech-to-text model ids replacing the default transcription chain. */
  TRANSCRIPTION_MODELS?: string;
}

function hasKey(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== "";
}

/** Build the active default chains based on configured provider API keys. */
function defaultChainsForEnv(env: AiEnv): Record<ModelRole, ModelConfig[]> {
  if (!hasKey(env.HYPER_API_KEY)) {
    return OPENROUTER_DEFAULT_CHAINS;
  }
  const hasOpenRouter = hasKey(env.OPENROUTER_API_KEY);
  return {
    generation: [
      {
        id: HYPER_PRIMARY_MODEL,
        provider: "hyper",
        temperature: 0.7,
        thinking: "low",
        vision: true,
      },
      { id: HYPER_FALLBACK_MODEL, provider: "hyper", thinking: "low", vision: true },
      ...(hasOpenRouter
        ? [
            {
              id: DEFAULT_PRIMARY_MODEL,
              provider: "openrouter" as const,
              temperature: 0.7,
              vision: true,
            },
          ]
        : []),
    ],
    summarization: [
      { id: HYPER_PRIMARY_MODEL, provider: "hyper", thinking: "low" },
      { id: HYPER_FALLBACK_MODEL, provider: "hyper", thinking: "low" },
      ...(hasOpenRouter ? [{ id: DEFAULT_PRIMARY_MODEL, provider: "openrouter" as const }] : []),
    ],
    vision: hasOpenRouter
      ? OPENROUTER_DEFAULT_CHAINS.vision
      : [{ id: HYPER_PRIMARY_MODEL, provider: "hyper", vision: true }],
    transcription: OPENROUTER_DEFAULT_CHAINS.transcription,
  };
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
    defaultChainsForEnv(env)[role] ??
    []
  );
}

const PROVIDER_PREFIXES: readonly ModelProvider[] = ["hyper", "openrouter"];

/**
 * Split a config into its provider and bare model id. A registry-style id
 * (`hyper:deepseek-...`, `openrouter:vendor/model`) carries its provider; the
 * `{ id, provider }` shape the default chains use stays valid.
 */
export function resolveModelRef(config: Pick<ModelConfig, "id" | "provider">): {
  provider: ModelProvider;
  modelId: string;
} {
  for (const prefix of PROVIDER_PREFIXES) {
    if (config.id.startsWith(`${prefix}:`)) {
      return { provider: prefix, modelId: config.id.slice(prefix.length + 1) };
    }
  }
  return { provider: config.provider ?? "openrouter", modelId: config.id };
}

/** Registry of the direct providers whose API keys are configured. */
export function createRegistry(env: AiEnv) {
  const hyperKey = env.HYPER_API_KEY?.trim();
  const openRouterKey = env.OPENROUTER_API_KEY?.trim();
  return createProviderRegistry({
    ...(hyperKey
      ? {
          hyper: createOpenAICompatible({
            name: "hyper",
            baseURL: HYPER_BASE_URL,
            apiKey: hyperKey,
            includeUsage: true,
            // Backstop for the per-call clamp: a body above a model's verified
            // ceiling is a 400 upstream, whatever produced it.
            transformRequestBody: clampBodyToCeiling,
          }),
        }
      : {}),
    ...(openRouterKey ? { openrouter: createOpenRouter({ apiKey: openRouterKey }) } : {}),
  });
}

function clampBodyToCeiling(body: Record<string, unknown>): Record<string, unknown> {
  const ceiling =
    typeof body.model === "string"
      ? getModelMaxOutputTokens({ id: body.model, provider: "hyper" })
      : undefined;
  if (ceiling === undefined) return body;
  const next = { ...body };
  for (const key of ["max_tokens", "max_completion_tokens"]) {
    const value = next[key];
    if (typeof value === "number" && value > ceiling) next[key] = ceiling;
  }
  return next;
}

type JSONValue = string | number | boolean | null | JSONValue[] | { [key: string]: JSONValue };
type ModelProviderOptions = Record<string, Record<string, JSONValue>>;

/** Per-model request options, sent as `providerOptions` on every call of the model. */
function providerOptionsFor(
  config: ModelConfig,
  provider: ModelProvider,
  sessionId: string | undefined,
): ModelProviderOptions | undefined {
  if (provider === "hyper") {
    return typeof config.thinking === "string"
      ? { hyper: { reasoningEffort: config.thinking } }
      : undefined;
  }
  const options: Record<string, JSONValue> = {};
  if (sessionId) options.session_id = sessionId;
  if (config.providers) options.provider = { order: config.providers, allow_fallbacks: true };
  if (config.thinking !== undefined) options.reasoning = { effort: config.thinking };
  return Object.keys(options).length > 0 ? { openrouter: options } : undefined;
}

/** Create a LanguageModel from a config via Charm Hyper or OpenRouter. */
export function createModel(env: AiEnv, config: ModelConfig, sessionId?: string): LanguageModel {
  const { provider, modelId } = resolveModelRef(config);
  const keyName = provider === "hyper" ? "HYPER_API_KEY" : "OPENROUTER_API_KEY";
  if (!hasKey(env[keyName])) {
    throw new Error(`${keyName} is not configured`);
  }
  const registry = createRegistry(env);
  const model =
    provider === "hyper"
      ? registry.languageModel(`hyper:${modelId}`)
      : registry.languageModel(`openrouter:${modelId}`);
  const providerOptions = providerOptionsFor(config, provider, sessionId);
  if (providerOptions === undefined) return model;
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
export * from "./usage";
export * from "./transcribe";
