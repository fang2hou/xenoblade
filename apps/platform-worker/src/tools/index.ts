import type { ToolSet } from "ai";
import type { SessionId, UsageMeter } from "@xenoblade/ai";
import type { GenerationRequest } from "@xenoblade/contracts";

import { getAdminConfig, isAdminSession } from "../admin-plans";
import { createAdminTools } from "./admin-tools";
import { createHistoryTools } from "./history-tools";
import { createInteractionTools } from "./interaction-tools";
import { createMemoryTools } from "./memory-tools";
import { createReadUrlTool } from "./read-url";
import { createSearchTools, type WebSearchBudget } from "./search";
import { createSoulTools } from "./soul-tools";
import { sourceReadScope } from "../source-scope";
import type { TranscriptScope } from "../transcription";
import { createTranscribeTool } from "./transcribe";
import { createVisionTool } from "./vision";

/**
 * The Worker's own tools for one generation, acting on the generation's
 * request: the soul tools read its scope and can only ever propose a soul for
 * it, the memory tools reach only its user's personal memory and its scope's
 * shared memory, and the history tools read only the stored history of its
 * guild, its public channels, and no further back in the current
 * channel than `resetAt` — the triggering user's context watermark (ADR-014).
 *
 * Server administration tools exist ONLY in verified owner-only private admin
 * sessions (`isAdminSession`) and are completely absent everywhere else.
 */
export function createFirstPartyTools(
  env: Env,
  req: GenerationRequest,
  resetAt: number,
  sessionId: SessionId,
  transcription?: { scope: TranscriptScope; meter: UsageMeter },
  webSearchBudget?: WebSearchBudget,
): ToolSet {
  const adminConfig = isAdminSession(env, req) ? getAdminConfig(env) : null;
  const protectedChannelIds = [
    ...new Set([
      req.channelId,
      ...(req.parentChannelId ? [req.parentChannelId] : []),
      ...(req.adminProtectedChannelIds ?? []),
    ]),
  ];
  return {
    ...createSearchTools(env, webSearchBudget),
    read_url: createReadUrlTool(env, sessionId),
    ...createVisionTool(env, sessionId, req.attachments ?? []),
    ...(transcription === undefined ? {} : createTranscribeTool({ env, req, ...transcription })),
    ...createMemoryTools({ db: env.DB, userId: req.userId, scopeId: req.scopeId, where: req }),
    ...createSoulTools(env, req.scopeId),
    ...createHistoryTools({
      db: env.DB,
      scopeId: req.scopeId,
      channelId: req.channelId,
      parentChannelId: req.parentChannelId ?? null,
      ...(req.publicChannelIds === undefined ? {} : { publicChannelIds: req.publicChannelIds }),
      ...sourceReadScope(req),
      ...(req.authorLabels === undefined ? {} : { authorLabels: req.authorLabels }),
      resetAt,
    }),
    ...createInteractionTools({ db: env.DB, req, resetAt }),
    ...(adminConfig === null
      ? {}
      : createAdminTools({
          config: adminConfig,
          protectedChannelIds,
          readResults: req.adminReadResults ?? [],
          ...(req.adminReadBudget === undefined ? {} : { readBudget: req.adminReadBudget }),
        })),
  };
}
