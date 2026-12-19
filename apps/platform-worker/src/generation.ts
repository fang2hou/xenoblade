import { generateText, isStepCount, type ModelMessage, type ToolSet } from "ai";

import {
  ADMIN_GENERATION_LIMITS,
  ChainNext,
  composeSystemPrompt,
  conversationSessionId,
  createModel,
  describeFailure,
  GENERATION_LIMITS,
  getModelChain,
  resolveMaxOutputTokens,
  runChain,
  UsageMeter,
  type SessionId,
} from "@xenoblade/ai";
import type {
  AdminActionPlan,
  GenerationRequest,
  GenerationResult,
  GenerationUsage,
  GuildMemory,
  UserMemory,
} from "@xenoblade/contracts";

import {
  ADMIN_PLAN_TTL_MS,
  createAdminPlan,
  getAdminConfig,
  hashAdminPlanPayload,
  isAdminSession,
} from "./admin-plans";

import {
  claimMessage,
  claimRegenerate,
  releaseRegenerate,
  DM_SCOPE,
  finishGeneration,
  GenerationBudgetExceededError,
  getGuildMemory,
  getRecentSources,
  getUserMemory,
  markUserInteraction,
  recordInteraction,
  recordInteractionSources,
  recordToolInvocation,
  reserveGeneration,
  type InteractionRecord,
} from "./db";
import { assembleContext, resolveCutoff, type ContextDecision } from "./context";
import { formatRecallBlock, recallForTurn } from "./recall";
import { foldConversationSummary, formatSummaryBlock, getValidSummary } from "./summaries";
import { extractGuildMemoryProposals } from "./memory";
import { extractSources } from "./sources";
import { extractSoulProposal, formatSoulSegment, getBotSoul } from "./soul";
import { recordLastReply, recordLastTurn } from "./thread-sessions";
import { transcriptScopeOf, withTranscripts } from "./transcription";
import {
  allowedScripts,
  detectLanguageDrift,
  languageRetryNote,
  type GuardedScript,
  type LanguageDrift,
} from "./language-guard";
import {
  ADMIN_GUIDANCE,
  buildGenerationMessages,
  buildTextOnlyGenerationMessages,
  formatAdminReadResultsBlock,
  MEMORY_GUIDANCE,
  SAFETY_SYSTEM,
  formatSourceScopeBlock,
  formatSourcesBlock,
} from "./prompt";
import { recordBotTurn } from "./history-index";
import { memoryReadFilter } from "./memory-scope";
import { createFirstPartyTools } from "./tools";
import {
  extractAdminOperations,
  extractDiscordReadRequests,
  stoppedOnDiscordRead,
} from "./tools/admin-tools";
import {
  extractAskPrompt,
  hasRetry,
  hasThreadPause,
  pauseThread,
  stoppedOnAskUser,
} from "./tools/interaction-tools";
import { closeMcpClients, connectMcpServers } from "./tools/mcp-clients";

function formatMemoryBlock(memories: readonly UserMemory[]): string {
  if (memories.length === 0) return "";
  const lines = memories.map((m) => `- ${m.key}: ${m.value}`);
  return [
    "What you already know about the triggering user (weave in naturally; never list or cite this):",
    ...lines,
  ].join("\n");
}

function formatGuildMemoryBlock(memories: readonly GuildMemory[]): string {
  if (memories.length === 0) return "";
  const lines = memories.map((m) => `- ${m.key}: ${m.value}`);
  return [
    "What this server asked you to remember (shared knowledge for everyone here; weave in naturally; never list or cite this):",
    ...lines,
  ].join("\n");
}

/**
 * Store a completed reply as a bot turn in the history index (ADR-017), under
 * the gates of any stored message: the guild is not
 * the DM scope, the channel passed the generation gate and is public right
 * now. Best-effort: a failure costs the index a row, never the reply.
 */
async function safeRecordBotTurn(env: Env, req: GenerationRequest, reply: string): Promise<void> {
  if (req.scopeId === DM_SCOPE) return;
  if (req.publicChannelIds?.includes(req.channelId) !== true) return;
  try {
    await recordBotTurn(env.DB, {
      guildId: req.scopeId,
      channelId: req.channelId,
      parentChannelId: req.parentChannelId ?? null,
      triggerMessageId: req.messageId,
      reply,
      now: Date.now(),
    });
  } catch (error) {
    console.log(
      JSON.stringify({
        event: "bot_turn_record_error",
        messageId: req.messageId,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
  }
}

/** Whether the turn runs in a guild channel that is public right now — the only place summaries are built from or shown in. */
function isPublicTurn(req: GenerationRequest): boolean {
  return req.scopeId !== DM_SCOPE && req.publicChannelIds?.includes(req.channelId) === true;
}

/** The user's summary of this conversation as a reference block; empty when there is none to read. */
async function summaryBlockFor(
  env: Env,
  req: GenerationRequest,
  cutoff: number,
  now: number,
): Promise<string> {
  try {
    const summary = await getValidSummary(
      env.DB,
      { scopeId: req.scopeId, containerId: req.containerId, userId: req.userId },
      cutoff,
      now,
    );
    return summary === null ? "" : formatSummaryBlock(summary.summary);
  } catch (error) {
    console.log(
      JSON.stringify({
        event: "conversation_summary_read_error",
        messageId: req.messageId,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
    return "";
  }
}

/**
 * Older messages recalled for this turn (ADR-017), as a reference block: empty
 * when no trigger fired or nothing relevant was found. Logs counts and ids
 * only — never message text or the words searched for.
 */
async function recallBlockFor(
  env: Env,
  req: GenerationRequest,
  window: ContextDecision,
  cutoff: number,
  now: number,
): Promise<string> {
  const recall = await recallForTurn(env.DB, req, window, cutoff, now);
  if (recall === null) return "";
  console.log(
    JSON.stringify({
      event: "context_recall",
      messageId: req.messageId,
      triggers: recall.triggers,
      candidates: recall.candidates,
      injected: recall.messages.length,
    }),
  );
  return formatRecallBlock(recall.messages);
}

async function safeFinish(db: D1Database, reservationId: number): Promise<void> {
  try {
    await finishGeneration(db, reservationId, Date.now());
  } catch (error) {
    console.log(JSON.stringify({ event: "finish_error", error: String(error) }));
  }
}

async function safeRecord(db: D1Database, row: InteractionRecord): Promise<void> {
  try {
    await recordInteraction(db, row);
  } catch (error) {
    console.log(JSON.stringify({ event: "record_interaction_error", error: String(error) }));
  }
}

/** Store what `retry_last_reply` reads next; a failed write only costs the next retry its stored turn. */
async function safeRecordTurn(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    console.log(JSON.stringify({ event: "last_turn_record_error", error: String(error) }));
  }
}

/**
 * Store a run's `thread_pause` and report whether it took. A failed write
 * leaves the thread followed, and the result then says nothing about a pause
 * — the Runtime's view stays in step with the stored one.
 */
async function safePauseThread(env: Env, req: GenerationRequest): Promise<boolean> {
  try {
    return await pauseThread(env.DB, req, Date.now());
  } catch (error) {
    console.log(JSON.stringify({ event: "thread_pause_error", error: String(error) }));
    return false;
  }
}

function isRetryable(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes("rate-limited") || msg.includes("rate_limit") || msg.includes("429");
}

/**
 * Wall-clock budget for the whole model chain, from the request's arrival.
 * Attempts are not cut at a fixed length inside it: a step that stalls ends
 * an attempt, and a healthy run is closed with a final answer once
 * {@link FINAL_ANSWER_RESERVE_MS} is all that is left.
 * It sits under the Runtime's 255s request timeout (`GENERATION_TIMEOUT_MS`
 * in discord-runtime), so the Worker answers with a structured result — even
 * when every model of the chain hangs — before the Runtime gives up on the
 * call.
 */
const CHAIN_DEADLINE_MS = 240_000;

/**
 * Extended wall-clock budget for owner-only server administration sessions,
 * sitting 10s below the Runtime's 295s `ADMIN_GENERATION_TIMEOUT_MS`. Both
 * stay under the 300s that Node's fetch waits for response headers by
 * default: the Worker sends its headers only with the finished result.
 */
const ADMIN_CHAIN_DEADLINE_MS = 285_000;

/**
 * Smallest budget still worth handing to a model attempt. With less of the
 * chain's budget left, the chain gives up instead of starting a call that
 * cannot finish in time.
 */
const MIN_ATTEMPT_MS = 5_000;

/**
 * Most model steps (rounds of tool calls) one attempt may take. The last one
 * forbids further tool calls with `toolChoice: "none"` and a synthesis notice
 * (see `prepareStep` below), so a run that spends every earlier step on tool
 * calls still ends with a clean text reply.
 */
const MAX_STEPS = 12;

/**
 * Appended on the last step and on DSML-leak rescue calls so the model knows
 * its tool budget is spent and writes the final answer directly. Keeping
 * `tools` intact while setting `toolChoice: "none"` ensures the provider sends
 * `tool_choice: "none"` (dropping `tools` via `activeTools: []` omits
 * `tool_choice`, invalidates the prompt cache, and causes DeepSeek models to
 * emit raw DSML markup as plain text).
 */
const FINAL_STEP_SYNTHESIS_NOTICE =
  "[Tool call limit reached. Do not call any more tools or output tool-call markup. " +
  "Answer the user now using only the information already gathered, and note briefly if anything could not be verified.]";

/**
 * Chain time kept back for the final answer. Once less than this is left, the
 * next step forbids tools and asks for the answer from what was gathered, so
 * a run that keeps making progress ends with a reply instead of being cut
 * off by the deadline. It covers one tool step already in flight plus the
 * answer itself.
 */
const FINAL_ANSWER_RESERVE_MS = 60_000;
const ADMIN_FINAL_ANSWER_RESERVE_MS = 75_000;

/** Web lookups (`web_search` + `web_answer`) one generation may make. */
const WEB_LOOKUPS_PER_TURN = 4;
const ADMIN_WEB_LOOKUPS_PER_TURN = 6;

/** Prefix of the per-step budget note; the system prompt names it. */
const TURN_BUDGET_PREFIX = "[Turn budget";

/**
 * What one model step is sent with: on the last step allowed by
 * {@link MAX_STEPS}, or once the chain's time is down to the final-answer
 * reserve, no tools and the synthesis notice; otherwise the messages plus a
 * short note of the time, tool rounds, and web lookups left. Notes stay in
 * the step history, so earlier steps' prompt cache still holds.
 */
export function planStep(options: {
  stepNumber: number;
  messages: ModelMessage[];
  now: number;
  deadlineAt: number;
  finalReserveMs: number;
  webLookupsLeft: number;
  imagesInline: boolean;
}): { toolChoice?: "none"; messages: ModelMessage[]; final: "steps" | "time" | null } {
  const { stepNumber, messages } = options;
  const leftMs = options.deadlineAt - options.now;
  const final =
    stepNumber >= MAX_STEPS - 1 ? "steps" : leftMs <= options.finalReserveMs ? "time" : null;
  if (final !== null) {
    return {
      toolChoice: "none",
      messages: [...messages, { role: "user", content: FINAL_STEP_SYNTHESIS_NOTICE }],
      final,
    };
  }
  const toolSeconds = Math.max(0, Math.floor((leftMs - options.finalReserveMs) / 1000));
  const roundsLeft = MAX_STEPS - 1 - stepNumber;
  const imageHint =
    stepNumber === 0 && options.imagesInline
      ? " The attached image is in the user's message: look at it before reaching for any tool."
      : "";
  const note =
    `${TURN_BUDGET_PREFIX}: about ${toolSeconds}s left for tools, ${roundsLeft} tool rounds, ` +
    `${options.webLookupsLeft} web lookups. Use only what the answer needs.${imageHint}]`;
  return { messages: [...messages, { role: "user", content: note }], final: null };
}

/**
 * Matches raw DeepSeek DSML tool-call markup leaked into assistant text when
 * an upstream provider fails to parse a tool call — both canonical single-bar
 * fullwidth `<｜DSML｜function_calls>` (U+FF5C) and degraded double/ASCII forms
 * such as `<｜｜DSML｜｜ calls>` or `<||DSML||invoke ...>`.
 */
const LEAKED_TOOL_MARKUP_RE =
  /<\/?[｜|]+\s*DSML\s*[｜|]+\s*(?:function_calls|calls|invoke|parameter)\b/i;

export function containsLeakedToolMarkup(text: string): boolean {
  return LEAKED_TOOL_MARKUP_RE.test(text);
}

/**
 * Thrown when the model chain runs out of {@link CHAIN_DEADLINE_MS} before a
 * result arrives. Carries a stable code for telemetry.
 */
class GenerationDeadlineError extends Error {
  readonly code = "AI_GENERATION_DEADLINE";
  constructor() {
    super("Model chain exceeded its time budget");
    this.name = "GenerationDeadlineError";
  }
}

/**
 * Thrown when a generation hits its output token ceiling (`finishReason === "length"`)
 * and cannot produce a clean reply, so the pipeline reports truncation instead
 * of blindly re-running the same overflowing prompt on a fallback model.
 */
class OutputTruncatedError extends Error {
  readonly finishReason = "length";
  readonly outputTokens: number | null;
  readonly steps: number;
  constructor(modelId: string, outputTokens: number | null, steps: number) {
    super(
      `${modelId} hit output token limit (steps=${steps}, outputTokens=${outputTokens ?? "unknown"}); split large changes into smaller batches`,
    );
    this.name = "OutputTruncatedError";
    this.outputTokens = outputTokens;
    this.steps = steps;
  }
}

/**
 * Settle with `attempt`, or reject with {@link GenerationDeadlineError} once
 * `ms` has passed — whatever the attempt is still waiting on. An attempt's
 * own timeout does not bound a tool that ignores its abort signal.
 */
async function withDeadline<T>(attempt: Promise<T>, ms: number): Promise<T> {
  const { promise, reject } = Promise.withResolvers<T>();
  const timer = setTimeout(() => reject(new GenerationDeadlineError()), ms);
  try {
    return await Promise.race([attempt, promise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One retry of a reply that drifted into a script nobody in the conversation
 * wrote, with a system note naming the required language. Returns the better
 * of the two replies — fewer foreign letters, the original on a tie or any
 * retry failure. Logs counts only: the reply may carry anyone's content.
 */
async function retryLanguageDrift(options: {
  req: GenerationRequest;
  model: string;
  reply: string;
  drift: LanguageDrift;
  allowed: ReadonlySet<GuardedScript>;
  retryRemainingMs: number;
  run: (note: string, timeoutMs: number) => Promise<string>;
}): Promise<string> {
  const { req, model, reply, drift } = options;
  const base = { messageId: req.messageId, model, scripts: drift.scripts };
  if (options.retryRemainingMs < MIN_ATTEMPT_MS) {
    console.log(JSON.stringify({ event: "language_drift_unretried", ...base }));
    return reply;
  }
  console.log(JSON.stringify({ event: "language_drift_retry", ...base }));
  let retried: string;
  try {
    retried = await options.run(languageRetryNote(req.content, drift), options.retryRemainingMs);
  } catch (error) {
    console.log(
      JSON.stringify({
        event: "language_drift_retry_failed",
        ...base,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
    return reply;
  }
  if (retried.trim() === "" || containsLeakedToolMarkup(retried)) {
    console.log(JSON.stringify({ event: "language_drift_retry_unusable", ...base }));
    return reply;
  }
  const retryDrift = detectLanguageDrift(retried, options.allowed);
  if (retryDrift === undefined) {
    console.log(JSON.stringify({ event: "language_drift_corrected", ...base }));
    return retried;
  }
  const retryBetter = retryDrift.foreignLetters < drift.foreignLetters;
  console.log(
    JSON.stringify({
      event: "language_drift_persisted",
      ...base,
      retryScripts: retryDrift.scripts,
      sent: retryBetter ? "retry" : "original",
    }),
  );
  return retryBetter ? retried : reply;
}

/**
 * Did the run stop because it ran out of time — the chain's deadline, or the
 * attempt's own timeout (the SDK aborts with an error named `TimeoutError`)?
 */
function isTimeout(error: unknown): boolean {
  if (error instanceof GenerationDeadlineError) return true;
  return (
    (error instanceof Error || error instanceof DOMException) &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

/**
 * Derive a safe, content-free error code for logs and wire responses.
 * Distinguishes SDK step timeouts from total timeouts without leaking any
 * provider or request body text.
 */
function classifyErrorCode(error: unknown): string {
  if (error instanceof GenerationDeadlineError) return error.name;
  if (error instanceof Error || error instanceof DOMException) {
    if (error.name === "TimeoutError") {
      if (/^Step timeout\b/i.test(error.message)) return "StepTimeoutError";
      if (/^Total timeout\b/i.test(error.message)) return "TotalTimeoutError";
    }
    return error.name;
  }
  return "GENERATION_FAILED";
}

/**
 * Attribute a tool call to its MCP server, or `"builtin"` for a first-party
 * tool. MCP tools are registered as `<server>_<tool>` (see
 * `connectMcpServers`), and a first-party name such as `web_search` must not
 * be read as a call to a server named `web`.
 */
function toolServer(toolName: string, firstPartyTools: ToolSet): string {
  if (Object.hasOwn(firstPartyTools, toolName)) return "builtin";
  return toolName.split("_")[0] ?? "builtin";
}

export async function generate(
  env: Env,
  req: GenerationRequest,
  ctx?: ExecutionContext,
): Promise<GenerationResult> {
  const now = Date.now();
  const requestId = crypto.randomUUID();

  // Dedup by the message id. A request carrying `regenerateOf` — dormant
  // since ADR-015 was superseded: no Runtime sends it — claims a short-lived
  // lease on the original message instead, so racing duplicate deliveries are
  // rejected while sequential re-runs stay allowed; the rolling budget below
  // remains the real bound on totals.
  let isRegenerate = false;
  try {
    const claimed =
      req.regenerateOf !== undefined
        ? await claimRegenerate(env.DB, req.regenerateOf, now)
        : await claimMessage(env.DB, req.messageId, now);
    if (!claimed) {
      return { status: "rejected", requestId, code: "duplicate" };
    }
    isRegenerate = req.regenerateOf !== undefined;
  } catch (error) {
    return {
      status: "error",
      requestId,
      code: "claim_failed",
      message: String(error),
      retryable: true,
    };
  }

  if (!isRegenerate) return runGenerationPipeline(env, req, requestId, now, ctx);
  // Release the lease whatever the outcome — the next deliberate re-run
  // must not wait out the TTL. A failed release self-heals at expiry.
  try {
    return await runGenerationPipeline(env, req, requestId, now, ctx);
  } finally {
    const originalMessageId = req.regenerateOf;
    if (originalMessageId !== undefined) {
      try {
        await releaseRegenerate(env.DB, originalMessageId);
      } catch (error) {
        console.log(
          JSON.stringify({
            event: "regen_lease_release_error",
            messageId: originalMessageId,
            error: String(error),
          }),
        );
      }
    }
  }
}

async function runGenerationPipeline(
  env: Env,
  incoming: GenerationRequest,
  requestId: string,
  now: number,
  ctx: ExecutionContext | undefined,
): Promise<GenerationResult> {
  const adminSession = isAdminSession(env, incoming);

  // Every model call of this conversation carries one keyed session id; a
  // Worker that cannot derive it makes no model call at all.
  let sessionId: SessionId;
  try {
    sessionId = conversationSessionId(env, incoming.containerId);
  } catch (error) {
    console.log(
      JSON.stringify({
        event: "session_id_unavailable",
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
    return {
      status: "error",
      requestId,
      code: "session_id_unavailable",
      message: "SESSION_ID_KEY is not configured",
      retryable: false,
    };
  }

  // Budget (continuation hops of an admin read-proxy turn already reserved on hop 0).
  let reservationId: number | null = null;
  if (!(adminSession && incoming.adminContinuation === true)) {
    try {
      reservationId = (await reserveGeneration(env.DB, incoming.containerId, now)).reservationId;
    } catch (error) {
      if (error instanceof GenerationBudgetExceededError) {
        return { status: "rejected", requestId, code: "budget_exceeded" };
      }
      return {
        status: "error",
        requestId,
        code: "reserve_failed",
        message: String(error),
        retryable: true,
      };
    }
  }

  // Audio of the message, history, and anchors becomes transcript text before
  // anything reads the request; the transcription's tokens join the meter.
  const meter = new UsageMeter();
  const transcriptScope = transcriptScopeOf(incoming, adminSession);
  const req = await withTranscripts(env, incoming, transcriptScope, meter, now).catch(
    (error: unknown) => {
      console.log(
        JSON.stringify({
          event: "transcripts_failed",
          error: error instanceof Error ? error.name : typeof error,
        }),
      );
      return incoming;
    },
  );

  // Context + prompt
  const cutoff = await resolveCutoff(env.DB, req);
  const contextDecision = await assembleContext(env.DB, req, cutoff);
  const recallBlock = adminSession
    ? ""
    : await recallBlockFor(env, req, contextDecision, cutoff, now);
  const summaryBlock =
    !adminSession && isPublicTurn(req) ? await summaryBlockFor(env, req, cutoff, now) : "";

  let persona: string | undefined;
  try {
    const memories = await getUserMemory(env.DB, req.userId, memoryReadFilter(req));
    persona = formatMemoryBlock(memories);
  } catch (error) {
    console.log(JSON.stringify({ event: "memory_read_error", error: String(error) }));
  }
  // In owner-only admin sessions, skip guild-writable `bot_soul` and
  // `guild_memory` so ordinary members in public channels cannot inject
  // instructions into the admin system prompt.
  const soulSegment = adminSession
    ? ADMIN_GUIDANCE
    : formatSoulSegment((await getBotSoul(env.DB, req.scopeId)).content);
  const guildMemory =
    adminSession || req.scopeId === DM_SCOPE
      ? []
      : await getGuildMemory(env.DB, req.scopeId, memoryReadFilter(req));
  const system = composeSystemPrompt({
    safety: SAFETY_SYSTEM,
    base: MEMORY_GUIDANCE,
    soul: soulSegment,
    guildMemory: formatGuildMemoryBlock(guildMemory),
    persona,
    now: new Date(now),
  });

  // Reference block of sources cited in earlier replies of this container, plus
  // any Runtime-proxied live Discord read results on admin continuation hops.
  const sourcesBlock =
    formatSourcesBlock(await getRecentSources(env.DB, { containerId: req.containerId, now })) +
    summaryBlock +
    recallBlock +
    (adminSession
      ? formatAdminReadResultsBlock(req.adminReadResults ?? [], req.adminReadBudget)
      : "") +
    formatSourceScopeBlock(req);

  // Tools — ALL models get ALL tools (MCP + first-party + vision); the soul,
  // memory, and history tools act on this request's user, scope, and channel
  const webBudget = {
    remaining: adminSession ? ADMIN_WEB_LOOKUPS_PER_TURN : WEB_LOOKUPS_PER_TURN,
  };
  const firstPartyTools = createFirstPartyTools(
    env,
    req,
    cutoff,
    sessionId,
    { scope: transcriptScope, meter },
    webBudget,
  );
  // The route tests pass a bare object as the context, so waitUntil is not assumed here.
  const mcpResult = await connectMcpServers(env, { waitUntil: ctx?.waitUntil?.bind(ctx) });
  const allTools = { ...firstPartyTools, ...mcpResult.tools };

  // Messages — primary gets images natively, fallback uses text refs + vision tool
  const messagesWithImages = buildGenerationMessages(req, contextDecision, sourcesBlock);
  const messagesTextOnly = buildTextOnlyGenerationMessages(req, contextDecision, sourcesBlock);

  // Model chain — try each model until one produces a response, within one
  // wall-clock budget for the whole chain.
  const chain = getModelChain(env, "generation");
  const chainDeadline = now + (adminSession ? ADMIN_CHAIN_DEADLINE_MS : CHAIN_DEADLINE_MS);

  const replyScripts = allowedScripts(req);

  let result: Awaited<ReturnType<typeof generateText>> | undefined;
  let finalReply = "";
  let usedModel = chain[0]?.id ?? "unknown";
  let attemptsFailed = 0;
  const images = req.attachments?.filter((a) => a.contentType?.startsWith("image/")) ?? [];
  const inlinedImages = images.filter((a) => a.data !== undefined).length;
  const stepStallMs = adminSession
    ? ADMIN_GENERATION_LIMITS.timeout.stepMs
    : GENERATION_LIMITS.timeout.stepMs;
  const finalReserveMs = adminSession ? ADMIN_FINAL_ANSWER_RESERVE_MS : FINAL_ANSWER_RESERVE_MS;

  try {
    await runChain({
      chain,
      deadlineAt: chainDeadline,
      minAttemptMs: MIN_ATTEMPT_MS,
      deadlineError: () => new GenerationDeadlineError(),
      pauseMs: 3000,
      // The chain's time is gone, or the output hit its token ceiling:
      // retrying the same overflowing prompt on another model will not help.
      isFatal: (error) =>
        error instanceof GenerationDeadlineError || error instanceof OutputTruncatedError,
      onFailure: ({ attempt, error, durationMs }) => {
        attemptsFailed += 1;
        console.log(
          JSON.stringify({
            event: "attempt_failed",
            messageId: req.messageId,
            model: attempt.config.id,
            index: attempt.index,
            retryable: isRetryable(error),
            // Never the message: a provider or a tool may fill it with
            // request content, which no log may carry in any scope.
            ...describeFailure(error),
            ...(isTimeout(error) ? { error: classifyErrorCode(error) } : {}),
            durationMs,
            ...(error instanceof OutputTruncatedError
              ? {
                  finishReason: error.finishReason,
                  outputTokens: error.outputTokens,
                  steps: error.steps,
                }
              : {}),
          }),
        );
      },
      attempt: async ({ config, index, isLast, remainingMs }) => {
        const isPrimary = index === 0;
        usedModel = config.id;
        const attemptMaxOutputTokens = resolveMaxOutputTokens(
          config,
          adminSession
            ? ADMIN_GENERATION_LIMITS.maxOutputTokens
            : GENERATION_LIMITS.maxOutputTokens,
        );
        const model = createModel(env, config, sessionId);
        const attemptMeter = meter.attempt();
        const supportsVision = config.vision ?? isPrimary;
        const attemptMessages = supportsVision ? messagesWithImages : messagesTextOnly;
        const attemptStartedAt = Date.now();
        console.log(
          JSON.stringify({
            event: "attempt_started",
            messageId: req.messageId,
            model: config.id,
            index,
            adminSession,
            ...(images.length > 0
              ? { images: images.length, inlinedImages, imageParts: supportsVision }
              : {}),
            remainingMs,
            stepStallMs,
          }),
        );

        try {
          result = await withDeadline(
            generateText({
              model,
              system,
              messages: attemptMessages,
              tools: allTools,
              // A question for the user or a Runtime-proxied Discord read ends
              // the current hop cleanly.
              stopWhen: [isStepCount(MAX_STEPS), stoppedOnAskUser, stoppedOnDiscordRead],
              // The final step keeps `tools` defined so the provider serializes
              // `tool_choice: "none"` and keeps the prompt cache warm, paired
              // with an explicit synthesis notice so the model answers directly.
              prepareStep: ({ stepNumber, messages }) => {
                const plan = planStep({
                  stepNumber,
                  messages,
                  now: Date.now(),
                  deadlineAt: chainDeadline,
                  finalReserveMs,
                  webLookupsLeft: webBudget.remaining,
                  imagesInline: supportsVision && images.length > 0,
                });
                if (plan.final === "time") {
                  console.log(
                    JSON.stringify({
                      event: "final_step_forced",
                      messageId: req.messageId,
                      model: config.id,
                      stepNumber,
                      leftMs: chainDeadline - Date.now(),
                    }),
                  );
                }
                return plan.toolChoice === undefined
                  ? { messages: plan.messages }
                  : { toolChoice: plan.toolChoice, messages: plan.messages };
              },
              maxRetries: 1,
              // Catches a stalled step only; a run whose steps keep finishing
              // is closed by the final-answer reserve, not killed.
              timeout: { stepMs: stepStallMs },
              maxOutputTokens: attemptMaxOutputTokens,
              onStepEnd: attemptMeter.onStepEnd,
              // Omitted, not defaulted: reasoning models reject any temperature but their own.
              ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
            }),
            remainingMs,
          );
        } catch (error) {
          attemptMeter.commit();
          throw error;
        }
        attemptMeter.commit(result.usage);
        console.log(
          JSON.stringify({
            event: "attempt_completed",
            messageId: req.messageId,
            model: config.id,
            index,
            durationMs: Date.now() - attemptStartedAt,
            steps: result.steps.length,
            finishReason: result.finishReason,
          }),
        );

        finalReply = result.text;

        // A run that stopped on a question or a Runtime-proxied Discord read
        // has no final answer text to validate on this hop.
        const askedUser = extractAskPrompt(result.toolResults ?? []) !== undefined;
        const pendingReads = adminSession
          ? extractDiscordReadRequests(result.toolResults ?? [])
          : [];
        const hopSuspended = askedUser || pendingReads.length > 0;
        const outputTokens = result.usage?.outputTokens ?? null;
        const leakedMarkup = !hopSuspended && containsLeakedToolMarkup(finalReply);
        const emptyReply = !hopSuspended && !leakedMarkup && finalReply.trim() === "";
        if (leakedMarkup || emptyReply) {
          console.log(
            JSON.stringify({
              event: leakedMarkup ? "tool_markup_leaked" : "empty_generation",
              messageId: req.messageId,
              model: config.id,
              steps: result.steps.length,
              finishReason: result.finishReason,
              outputTokens,
            }),
          );
          const rescueRemainingMs = chainDeadline - Date.now();
          const priorMessages: ModelMessage[] =
            result.steps.length > 1
              ? result.steps.slice(0, -1).flatMap((step) => step.response?.messages ?? [])
              : [];
          let rescued = false;
          if (priorMessages.length > 0 && rescueRemainingMs >= MIN_ATTEMPT_MS) {
            const rescueTimeout = Math.min(stepStallMs, rescueRemainingMs);
            try {
              const rescueMeter = meter.attempt();
              let rescue: Awaited<ReturnType<typeof generateText>>;
              try {
                rescue = await withDeadline(
                  generateText({
                    model,
                    system,
                    messages: [
                      ...attemptMessages,
                      ...priorMessages,
                      { role: "user", content: FINAL_STEP_SYNTHESIS_NOTICE },
                    ],
                    tools: allTools,
                    toolChoice: "none",
                    stopWhen: isStepCount(1),
                    maxRetries: 0,
                    timeout: rescueTimeout,
                    maxOutputTokens: attemptMaxOutputTokens,
                    onStepEnd: rescueMeter.onStepEnd,
                    ...(config.temperature !== undefined
                      ? { temperature: config.temperature }
                      : {}),
                  }),
                  rescueRemainingMs,
                );
              } catch (error) {
                rescueMeter.commit();
                throw error;
              }
              rescueMeter.commit(rescue.usage);
              if (rescue.text.trim() !== "" && !containsLeakedToolMarkup(rescue.text)) {
                finalReply = rescue.text;
                rescued = true;
                console.log(
                  JSON.stringify({
                    event: leakedMarkup ? "tool_markup_rescued" : "empty_generation_rescued",
                    messageId: req.messageId,
                    model: config.id,
                  }),
                );
              }
            } catch (rescueError) {
              if (rescueError instanceof GenerationDeadlineError) throw rescueError;
              console.log(
                JSON.stringify({
                  event: leakedMarkup
                    ? "tool_markup_rescue_failed"
                    : "empty_generation_rescue_failed",
                  messageId: req.messageId,
                  model: config.id,
                  error: rescueError instanceof Error ? rescueError.name : typeof rescueError,
                }),
              );
            }
          }
          if (!rescued) {
            const failure =
              result.finishReason === "length"
                ? new OutputTruncatedError(config.id, outputTokens, result.steps.length)
                : new Error(
                    leakedMarkup
                      ? `${config.id} leaked raw tool markup`
                      : `${config.id} returned empty text`,
                  );
            // On the last model the failure is logged and thrown like any other.
            if (isLast) throw failure;
            throw new ChainNext(failure);
          }
        }

        if (hopSuspended) return;
        const drift = detectLanguageDrift(finalReply, replyScripts);
        if (drift === undefined) return;
        finalReply = await retryLanguageDrift({
          req,
          drift,
          reply: finalReply,
          allowed: replyScripts,
          retryRemainingMs: chainDeadline - Date.now(),
          run: (note, timeoutMs) => {
            const retryMeter = meter.attempt();
            // The tool calls already made stay part of the turn; the retry
            // only rewrites the answer, so no tool runs twice.
            const priorMessages =
              result?.steps.slice(0, -1).flatMap((step) => step.response?.messages ?? []) ?? [];
            return withDeadline(
              generateText({
                model,
                system: `${system}\n\n${note}`,
                messages: [...attemptMessages, ...priorMessages],
                tools: allTools,
                toolChoice: "none",
                stopWhen: isStepCount(1),
                maxRetries: 0,
                timeout: Math.min(stepStallMs, timeoutMs),
                maxOutputTokens: attemptMaxOutputTokens,
                onStepEnd: retryMeter.onStepEnd,
                ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
              }),
              timeoutMs,
            ).then(
              (retry) => {
                retryMeter.commit(retry.usage);
                return retry.text;
              },
              (error: unknown) => {
                retryMeter.commit();
                throw error;
              },
            );
          },
          model: config.id,
        });
      },
    });
  } catch (error) {
    await closeMcpClients(mcpResult.clients);
    const outOfTime = isTimeout(error);
    // A DOMException — how the SDK's timeout arrives — is read like an Error.
    const named = error instanceof Error || error instanceof DOMException ? error : null;
    const code = classifyErrorCode(error);
    const errorMsg = named === null ? String(error) : named.message;
    console.log(
      JSON.stringify({
        event: "generation_failed",
        messageId: req.messageId,
        requestId,
        model: usedModel,
        adminSession,
        ...describeFailure(error),
        code,
        attemptsFailed,
        totalDurationMs: Date.now() - now,
      }),
    );
    if (reservationId !== null) await safeFinish(env.DB, reservationId);
    await safeRecord(env.DB, {
      id: requestId,
      containerId: req.containerId,
      scopeId: req.scopeId,
      userId: req.userId,
      summonKind: req.summonKind,
      model: usedModel,
      status: outOfTime ? "timeout" : "failed",
      totalDurationMs: Date.now() - now,
      createdAt: Date.now(),
    });
    // A run that merely ran out of time is worth asking again.
    return {
      status: "error",
      requestId,
      code,
      message: errorMsg,
      retryable: outOfTime || isRetryable(error),
    };
  }

  if (!result) throw new Error("unreachable: no generation result");

  // Telemetry
  const totals = meter.total();
  const usage: GenerationUsage = {
    model: usedModel,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    durationMs: Date.now() - now,
  };

  if (reservationId !== null) await safeFinish(env.DB, reservationId);
  await safeRecord(env.DB, {
    id: requestId,
    containerId: req.containerId,
    scopeId: req.scopeId,
    userId: req.userId,
    summonKind: req.summonKind,
    model: usedModel,
    status: "completed",
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? null,
    cacheWriteTokens: usage.cacheWriteTokens ?? null,
    totalDurationMs: usage.durationMs,
    createdAt: Date.now(),
  });

  try {
    await markUserInteraction(env.DB, {
      scopeId: req.scopeId,
      containerId: req.containerId,
      userId: req.userId,
      now: Date.now(),
    });
  } catch (error) {
    console.log(JSON.stringify({ event: "mark_interaction_error", error: String(error) }));
  }

  // Tool audit
  try {
    for (const tr of result.toolResults ?? []) {
      const output: unknown = tr.output;
      const isError = output != null && typeof output === "object" && "error" in output;
      await recordToolInvocation(env.DB, {
        id: crypto.randomUUID(),
        interactionId: requestId,
        toolName: tr.toolName,
        server: toolServer(tr.toolName, firstPartyTools),
        status: isError ? "error" : "ok",
        inputSize: JSON.stringify(tr.input).length,
        outputSize: JSON.stringify(tr.output).length,
        createdAt: Date.now(),
      });
    }
  } catch (error) {
    console.log(JSON.stringify({ event: "tool_audit_error", error: String(error) }));
  }

  await closeMcpClients(mcpResult.clients);

  const sources = extractSources(result.toolResults ?? []);
  const guildMemoryProposals = extractGuildMemoryProposals(result.toolResults ?? []);
  const soulProposal = extractSoulProposal(result.toolResults ?? []);
  const askPrompt = extractAskPrompt(result.toolResults ?? []);
  const discordReadRequests = adminSession
    ? extractDiscordReadRequests(result.toolResults ?? [])
    : [];

  if (discordReadRequests.length > 0) {
    console.log(
      JSON.stringify({
        event: "generation_admin_reads_requested",
        messageId: req.messageId,
        model: usedModel,
        reads: discordReadRequests.length,
      }),
    );
    return {
      status: "completed",
      requestId,
      reply: "",
      usage,
      sources,
      discordReadRequests,
    };
  }

  let adminActionPlan: AdminActionPlan | undefined;
  if (adminSession) {
    const adminConfig = getAdminConfig(env);
    const operations = extractAdminOperations(result.toolResults ?? []);
    if (adminConfig !== null && operations.length > 0) {
      const planNow = Date.now();
      const risk = operations.some((op) => op.risk === "high") ? "high" : "standard";
      const payloadHash = await hashAdminPlanPayload(
        adminConfig.guildId,
        adminConfig.ownerUserId,
        operations,
      );
      const summary = operations
        .map((op) => op.description)
        .join("; ")
        .slice(0, 300);
      const plan: AdminActionPlan = {
        id: crypto.randomUUID(),
        guildId: adminConfig.guildId,
        channelId: req.channelId,
        ownerUserId: adminConfig.ownerUserId,
        summary,
        operations,
        risk,
        payloadHash,
        createdAt: planNow,
        expiresAt: planNow + ADMIN_PLAN_TTL_MS,
      };
      try {
        await createAdminPlan(env.DB, plan);
        adminActionPlan = plan;
      } catch (error) {
        console.log(
          JSON.stringify({
            event: "admin_plan_persist_error",
            messageId: req.messageId,
            error: error instanceof Error ? error.name : typeof error,
          }),
        );
      }
    }
  }

  await recordInteractionSources(env.DB, {
    interactionId: requestId,
    containerId: req.containerId,
    sources,
    now: Date.now(),
  });

  // A question ends the turn without an answer, so the thread it was asked in
  // is still mid-conversation: a pause asked beside one waits for the answer.
  const threadDeactivated =
    askPrompt === undefined && hasThreadPause(result.toolResults ?? [])
      ? await safePauseThread(env, req)
      : false;

  // What `retry_last_reply` reads next. A turn that stopped on a question has
  // not answered yet and leaves the stored turn alone; one that redid the
  // last reply replaces that reply, so the prompt — and when it was sent —
  // stay the user's own.
  const retried = askPrompt === undefined && hasRetry(result.toolResults ?? []);
  if (askPrompt === undefined) {
    const assistantReply = finalReply;
    const storedAt = Date.now();
    await safeRecordTurn(() =>
      retried
        ? recordLastReply(
            env.DB,
            { containerId: req.containerId, scopeId: req.scopeId, assistantReply },
            storedAt,
          )
        : recordLastTurn(
            env.DB,
            {
              containerId: req.containerId,
              scopeId: req.scopeId,
              channelId: req.channelId,
              userId: req.userId,
              userDisplayName: req.userDisplayName,
              triggerMessageId: req.messageId,
              // A Runtime that does not say when the message was sent gets the
              // time of the reply as the prompt's: late, never early.
              triggerCreatedAt: req.messageCreatedAt ?? storedAt,
              triggerContent: req.content,
              assistantReply,
            },
            storedAt,
          ),
    );
  }

  if (askPrompt === undefined && !adminSession) {
    await safeRecordBotTurn(env, req, finalReply);
    if (isPublicTurn(req)) {
      const fold = foldConversationSummary(
        env,
        req,
        sessionId,
        contextDecision,
        cutoff,
        Date.now(),
      );
      if (ctx?.waitUntil === undefined) await fold;
      else ctx.waitUntil(fold);
    }
  }

  console.log(
    JSON.stringify({
      event: "generation_completed",
      messageId: req.messageId,
      model: usedModel,
      // Length only: a reply can echo personal or shared memory, so no scope
      // logs a preview of it.
      replyLength: finalReply.length,
      toolCalls: (result.toolResults ?? []).length,
      steps: result.steps.length,
      sources: sources.length,
      guildMemoryProposals: guildMemoryProposals.length,
      soulProposal: soulProposal !== undefined,
      askPrompt: askPrompt !== undefined,
      adminActionPlan: adminActionPlan !== undefined,
      threadDeactivated,
      retried,
    }),
  );

  return {
    status: "completed",
    requestId,
    reply: finalReply,
    usage,
    sources,
    ...(guildMemoryProposals.length > 0 ? { guildMemoryProposals } : {}),
    ...(soulProposal !== undefined ? { soulProposal } : {}),
    ...(askPrompt !== undefined ? { askPrompt } : {}),
    ...(adminActionPlan !== undefined ? { adminActionPlan } : {}),
    ...(threadDeactivated ? { threadDeactivated: true } : {}),
    ...(retried ? { retriedLastReply: true } : {}),
  };
}
