import type { GenerationRequest, HistoryMessage } from "@xenoblade/contracts";

import { CONTEXT_POLICY } from "./context-policy";
import { DM_SCOPE, getGuildAllowlist, getUserContextState } from "./db";
import { getIndexedMessageById, type IndexedMessage } from "./history-index";

// ── Context budgets ───────────────────────────────────────────────────────

const MAX_CONTEXT_MESSAGES = 40;
const MAX_CONTEXT_CHARS = 24_000;
const MAX_CONTEXT_TOKENS = 12_000;

// ── Types ─────────────────────────────────────────────────────────────────

export interface ContextDecision {
  mode: "none" | "thread" | "channel";
  messages: HistoryMessage[];
}

// ── Helpers ───────────────────────────────────────────────────────────────

/**
 * A real Discord thread carries a four-segment container id
 * (`discord:<guild>:<channel>:<thread>`); channels and DMs use three segments.
 */
export function isThreadContainer(containerId: string): boolean {
  return containerId.split(":").length >= 4;
}

/**
 * The thread a request runs in, when it does: its own id and its parent
 * channel's. Null for a channel, and always for a DM — whose container keys
 * cannot name a thread, and must never come to (ADR-011).
 */
export function threadOf(
  req: GenerationRequest,
): { threadId: string; parentChannelId: string } | null {
  if (req.scopeId === DM_SCOPE || req.parentChannelId == null) return null;
  if (!isThreadContainer(req.containerId)) return null;
  return { threadId: req.channelId, parentChannelId: req.parentChannelId };
}

/**
 * The triggering user's effective context cutoff for this request (ADR-014
 * amendment, ADR-017): in a thread, the later of the thread container's
 * watermark and its parent channel's, so what a user truncated in the parent
 * stays gone in the threads started from it. Elsewhere, the container's own.
 */
export async function resolveCutoff(db: D1Database, req: GenerationRequest): Promise<number> {
  const own = await getUserContextState(db, {
    scopeId: req.scopeId,
    containerId: req.containerId,
    userId: req.userId,
  });
  const thread = threadOf(req);
  if (thread === null) return own.resetAt;
  const parent = await getUserContextState(db, {
    scopeId: req.scopeId,
    containerId: parentContainerId(req.containerId),
    userId: req.userId,
  });
  return Math.max(own.resetAt, parent.resetAt);
}

/** The container id of a thread's parent channel: the first three segments. */
export function parentContainerId(threadContainerId: string): string {
  return threadContainerId.split(":").slice(0, 3).join(":");
}

/**
 * Whether a message may be shown to the model again as context of this
 * request. The current message never is — it is the request. Neither is
 * anything older than `resetAt`, the triggering user's context watermark
 * (ADR-014): what they truncated away stays gone, whichever path reads the
 * history. In a DM, only the bot's replies and the requesting user's own
 * messages are (defense in depth, ADR-011 §3).
 */
export function isWithinContext(
  req: GenerationRequest,
  message: HistoryMessage,
  resetAt: number,
): boolean {
  if (message.id === req.messageId) return false;
  if (resetAt > 0 && message.createdAt < resetAt) return false;
  if (req.scopeId !== DM_SCOPE) return true;
  return message.isBot || message.authorId === req.userId;
}

/**
 * Scripts whose characters take roughly one token each. Every other
 * character counts as Latin-style text, about four to a token.
 */
const ONE_TOKEN_SCRIPTS = /\p{scx=Han}|\p{scx=Hiragana}|\p{scx=Katakana}|\p{scx=Hangul}/u;

/**
 * Rough token estimate for context budgeting only. Counting every character
 * as a quarter of a token under-budgeted Chinese conversations fourfold, so
 * CJK characters count as one token each.
 */
function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    if (ONE_TOKEN_SCRIPTS.test(char)) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

/**
 * Trim from the oldest end until every budget is satisfied: at most
 * {@link MAX_CONTEXT_MESSAGES} messages, {@link MAX_CONTEXT_CHARS} Unicode
 * chars, and {@link MAX_CONTEXT_TOKENS} estimated tokens. The most recent
 * messages are always preferred.
 */
function enforceLimits(messages: HistoryMessage[]): HistoryMessage[] {
  const result: HistoryMessage[] = [];
  let totalChars = 0;
  let totalTokens = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (result.length >= MAX_CONTEXT_MESSAGES) break;
    const message = messages[i];
    if (message === undefined) continue;
    const chars = Array.from(message.text).length;
    const tokens = estimateTokens(message.text);
    if (totalChars + chars > MAX_CONTEXT_CHARS) break;
    if (totalTokens + tokens > MAX_CONTEXT_TOKENS) break;
    totalChars += chars;
    totalTokens += tokens;
    result.push(message);
  }
  result.reverse();
  return result;
}

// ── Public API ────────────────────────────────────────────────────────────

/**
 * The discussion that led up to a started thread, then the thread's own
 * history, each message once: a message present in both — the starter, for
 * one — keeps its place among the anchors, where it was said.
 */
function withAnchors(req: GenerationRequest): HistoryMessage[] {
  const anchors = req.anchorHistory ?? [];
  if (anchors.length === 0) return req.history;
  const seen = new Set(anchors.map((message) => message.id));
  return [...anchors, ...req.history.filter((message) => !seen.has(message.id))];
}

/**
 * Build context from the history provided in the request.
 *
 * - Excludes the current message and anything older than `resetAt` — for
 *   `anchorHistory` (the parent-channel discussion a thread was started from,
 *   ADR-003 amendment) and `history` alike, anchors read first.
 * - **Thread**: every surviving message.
 * - **Channel**: every surviving message in a guild — when someone asks about
 *   what another member just said, the whole recent conversation is what makes
 *   the question answerable. A DM keeps only the requesting user's messages
 *   and the bot's replies (defense in depth, ADR-011 §3).
 * - The budgets keep the most recent messages, so a long thread history
 *   crowds out the oldest anchors first.
 * - An empty result degrades to `mode: "none"` so generation answers only the
 *   current message.
 */
export function buildContext(req: GenerationRequest, resetAt: number): ContextDecision {
  const isThread = isThreadContainer(req.containerId);
  const visible = withAnchors(req).filter((message) => isWithinContext(req, message, resetAt));

  const capped = enforceLimits(visible);
  if (capped.length === 0) {
    return { mode: "none", messages: [] };
  }
  return { mode: isThread ? "thread" : "channel", messages: capped };
}

// ── Assembly (ADR-017) ────────────────────────────────────────────────────

function costOf(message: HistoryMessage): number {
  return estimateTokens(message.text) + CONTEXT_POLICY.messageOverheadTokens;
}

function fromIndexed(message: IndexedMessage): HistoryMessage {
  return {
    id: message.messageId,
    text: message.content,
    authorId: message.authorId,
    authorName: message.authorName,
    isBot: message.isBot,
    createdAt: message.createdAt,
    ...(message.replyToId === null ? {} : { replyToId: message.replyToId }),
  };
}

/**
 * The messages every turn keeps whatever the window crowds out: a thread's
 * starter (its message id is the thread's own id) and the reply chain of the
 * triggering message — the message it replied to, what that replied to, and
 * so on — followed through the window and then the stored index, so a reply
 * to something far back still shows what it answers.
 */
async function pinnedMessages(
  db: D1Database,
  req: GenerationRequest,
  cutoff: number,
  known: ReadonlyMap<string, HistoryMessage>,
): Promise<HistoryMessage[]> {
  const pinned: HistoryMessage[] = [];
  const seen = new Set<string>();
  const pin = (message: HistoryMessage | undefined): void => {
    if (message === undefined || seen.has(message.id)) return;
    if (!isWithinContext(req, message, cutoff)) return;
    seen.add(message.id);
    pinned.push(message);
  };

  if (threadOf(req) !== null) pin(known.get(req.channelId));

  const readable = req.scopeId !== DM_SCOPE && req.publicChannelIds !== undefined;
  let allowlist: Promise<string[] | null> | undefined;
  let next = req.reference?.messageId ?? null;
  for (let hop = 0; hop < CONTEXT_POLICY.replyChainHops && next !== null; hop++) {
    if (next === req.messageId || (hop > 0 && seen.has(next))) break;
    let message = known.get(next);
    if (message === undefined && readable) {
      allowlist ??= getGuildAllowlist(db, req.scopeId);
      const stored = await getIndexedMessageById(db, {
        guildId: req.scopeId,
        allowedChannels: await allowlist,
        ...(req.publicChannelIds === undefined ? {} : { publicChannelIds: req.publicChannelIds }),
        resetAt: cutoff,
        containerChannelId: req.channelId,
        ...(req.parentChannelId == null ? {} : { cutoffChannelIds: [req.parentChannelId] }),
        now: Date.now(),
        messageId: next,
      });
      message = stored === null ? undefined : fromIndexed(stored);
    }
    if (message === undefined) break;
    pin(message);
    next = message.replyToId ?? null;
  }
  return pinned;
}

/**
 * Build a generation's context under one token budget (ADR-017), in tiers:
 *
 * 1. **Pinned**: a thread's starter and the triggering message's reply chain,
 *    kept whatever else is trimmed, within a quarter of the budget.
 * 2. **Live window**: the conversation's own recent messages, newest first,
 *    ending at a long silence. The triggering user's exchange with the bot
 *    comes first; other participants' messages take at most a share of it.
 * 3. **Parent context**: a thread's parent-channel discussion from before the
 *    thread, whatever room the thread's own history leaves, at most a share.
 *
 * Everything is cut at the user's cutoff. A DM keeps the earlier window.
 */
export async function assembleContext(
  db: D1Database,
  req: GenerationRequest,
  cutoff: number,
): Promise<ContextDecision> {
  if (req.scopeId === DM_SCOPE) return buildContext(req, cutoff);

  const total = CONTEXT_POLICY.totalTokens;
  const ownHistory = req.history.filter((message) => isWithinContext(req, message, cutoff));
  const anchors = (req.anchorHistory ?? []).filter((message) =>
    isWithinContext(req, message, cutoff),
  );
  const known = new Map<string, HistoryMessage>(
    [...anchors, ...ownHistory].map((message) => [message.id, message]),
  );

  // Tier 1.
  const pinnedBudget = total * CONTEXT_POLICY.pinnedShare;
  let pinnedTokens = 0;
  const pinned: HistoryMessage[] = [];
  for (const message of await pinnedMessages(db, req, cutoff, known)) {
    const cost = costOf(message);
    if (pinnedTokens + cost > pinnedBudget) continue;
    pinnedTokens += cost;
    pinned.push(message);
  }
  const taken = new Set(pinned.map((message) => message.id));

  // Tier 2.
  const liveBudget = total * CONTEXT_POLICY.liveShare;
  const othersBudget = liveBudget * CONTEXT_POLICY.otherParticipantsShare;
  const now = req.messageCreatedAt ?? Date.now();
  const live: HistoryMessage[] = [];
  let liveTokens = 0;
  let othersTokens = 0;
  let previousAt = now;
  for (const message of ownHistory.toReversed()) {
    if (taken.has(message.id)) continue;
    const silent = previousAt - message.createdAt > CONTEXT_POLICY.liveGapMs;
    if (silent && live.length >= CONTEXT_POLICY.minLiveMessages) break;
    previousAt = message.createdAt;
    const cost = costOf(message);
    const other = !message.isBot && message.authorId !== req.userId;
    if (liveTokens + cost > liveBudget) break;
    if (other && othersTokens + cost > othersBudget) continue;
    liveTokens += cost;
    if (other) othersTokens += cost;
    live.push(message);
    taken.add(message.id);
  }

  // Tier 3.
  const parentBudget = Math.max(
    0,
    Math.min(total * CONTEXT_POLICY.parentShare, total - pinnedTokens - liveTokens),
  );
  const parent: HistoryMessage[] = [];
  let parentTokens = 0;
  for (const message of anchors.toReversed()) {
    if (taken.has(message.id)) continue;
    const cost = costOf(message);
    if (parentTokens + cost > parentBudget) break;
    parentTokens += cost;
    parent.push(message);
    taken.add(message.id);
  }

  const messages = [...parent, ...pinned, ...live]
    .map((message, order) => ({ message, order }))
    .toSorted((a, b) => a.message.createdAt - b.message.createdAt || a.order - b.order)
    .map(({ message }) => message);
  if (messages.length === 0) return { mode: "none", messages: [] };
  return { mode: isThreadContainer(req.containerId) ? "thread" : "channel", messages };
}
