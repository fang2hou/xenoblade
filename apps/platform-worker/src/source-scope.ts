import {
  sourcePolicyFor,
  type GenerationRequest,
  type ReplyChannel,
  type SourcePolicy,
} from "@xenoblade/contracts";

import { DM_SCOPE } from "./db";

type ScopedRequest = Pick<
  GenerationRequest,
  "scopeId" | "channelId" | "parentChannelId" | "sourceChannelIds"
>;

function replyChannelOf(req: ScopedRequest): ReplyChannel {
  return {
    guildId: req.scopeId === DM_SCOPE ? null : req.scopeId,
    channelId: req.channelId,
    threadParentId: req.parentChannelId ?? null,
  };
}

/** The owner's source policy for the channel this request answers in. */
export function requestSourcePolicy(req: ScopedRequest): SourcePolicy {
  return sourcePolicyFor(replyChannelOf(req));
}

/**
 * The channels whose stored content this request may read — a thread of a
 * listed channel included — or undefined when the policy admits the whole
 * guild. The policy is decided here, from the request's own channel: a list
 * the Runtime sent only resolves which channels a category grant covers, and
 * without one only the channels the policy names are readable.
 */
export function readableSourceChannelIds(req: ScopedRequest): string[] | undefined {
  const policy = requestSourcePolicy(req);
  if (policy.kind === "guild") return undefined;
  const named = [req.channelId, ...(req.parentChannelId == null ? [] : [req.parentChannelId])];
  if (req.sourceChannelIds !== undefined) return [...new Set([...named, ...req.sourceChannelIds])];
  return [...new Set([...named, ...policy.channelIds])];
}

/** May this request read content posted in `channelId` (a channel or a thread) of its own guild? */
export function canRequestReadChannel(req: ScopedRequest, channelId: string): boolean {
  const readable = readableSourceChannelIds(req);
  return readable === undefined || readable.includes(channelId);
}

/** The source scope as the read helpers take it: absent when the whole guild is readable. */
export function sourceReadScope(req: ScopedRequest): { sourceChannelIds?: string[] } {
  const readable = readableSourceChannelIds(req);
  return readable === undefined ? {} : { sourceChannelIds: readable };
}
