import type { ToolSet } from "ai";
import { z } from "zod";

import { DM_SCOPE } from "../db";
import {
  getIndexedMessageContext,
  getRecentIndexedMessages,
  searchIndexedMessages,
  type IndexedMessage,
} from "../history-index";
import { defineTool, shortText } from "./define";

/** What a history tool may read: the generation's guild, the channel it runs in, and what bounds a read. */
export interface HistoryToolContext {
  db: D1Database;
  /** The generation's scope: a guild id, or `"dm"`, which has no history. */
  scopeId: string;
  /** Channel the generation runs in — a thread's own id inside a thread. */
  channelId: string;
  /** Parent channel when `channelId` is a thread, else null. */
  parentChannelId: string | null;
  /**
   * Channels of the guild that are public right now; unset when the Runtime
   * did not say. Messages of any other channel are never read, however they
   * got into the index.
   */
  publicChannelIds?: string[];
  /**
   * The channels the reply's source policy admits, a thread of one included;
   * unset when the policy admits the whole guild. Messages of any other
   * channel are never read, even when they are public.
   */
  sourceChannelIds?: string[];
  /** Current label per author id; wins over the name stored with a message. */
  authorLabels?: Readonly<Record<string, string>>;
  /**
   * The triggering user's context watermark for the channel the generation
   * runs in (ADR-014): messages of that channel older than it were truncated
   * away from this user, and no tool may bring them back. 0 when there is none.
   */
  resetAt: number;
}

/** One stored message as a history tool reports it; `createdAt` is ISO 8601. */
export interface HistoryToolMessage {
  messageId: string;
  channelId: string;
  authorId: string;
  authorName: string;
  isBot: boolean;
  content: string;
  replyToId: string | null;
  createdAt: string;
}

export interface HistoryContextMessage extends HistoryToolMessage {
  isAnchor: boolean;
}

export type HistoryToolError =
  | "invalid_input"
  | "invalid_time_range"
  | "no_parent_channel"
  | "channel_not_accessible"
  | "message_not_found"
  | "history_read_failed";

export type HistoryToolOutput = { messages: HistoryToolMessage[] } | { error: HistoryToolError };

export type HistoryContextOutput =
  | { messages: HistoryContextMessage[] }
  | { error: HistoryToolError };

const DEFAULT_RECENT_LIMIT = 20;
const MAX_RECENT_LIMIT = 50;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 25;
const DEFAULT_CONTEXT_NEIGHBORS = 5;
const MAX_CONTEXT_NEIGHBORS = 15;

/**
 * Longest message text one tool result carries — per message, and for all of
 * them together. Without it a single call could flood the model's context
 * with fifty 4,000-character messages.
 */
const MAX_MESSAGE_CHARS = 1_000;
const MAX_TOTAL_CHARS = 24_000;
const TRUNCATED_MARK = "…[truncated]";

/** Longest search text and author filter a call may carry. */
const MAX_QUERY_CHARS = 500;
const MAX_AUTHOR_CHARS = 100;

/** Longest id or time bound a call may name. */
const MAX_SHORT_ARG_CHARS = 64;

/** `channel_id` value that means the parent channel of the current thread. */
const PARENT_CHANNEL = "parent";

/** The result of a call that failed: bad arguments, or a read that threw. */
function failure(code: "invalid_input" | "tool_failed"): { error: HistoryToolError } {
  return code === "invalid_input" ? INVALID_INPUT : READ_FAILED;
}

function readOutcome(output: HistoryToolOutput | HistoryContextOutput) {
  return "error" in output
    ? { ok: false, code: output.error }
    : { ok: true, count: output.messages.length };
}

const INVALID_INPUT = { error: "invalid_input" } as const;
const INVALID_TIME_RANGE = { error: "invalid_time_range" } as const;
const READ_FAILED = { error: "history_read_failed" } as const;
const NOT_ACCESSIBLE = { error: "channel_not_accessible" } as const;

/**
 * Whether an empty read of `channelId` is because the source policy keeps it
 * out of this conversation. A thread of a readable channel is not listed when
 * the Runtime had it uncached, so only an empty result is answered this way.
 */
function isOutOfScope(scope: HistoryToolContext, channelId: string | undefined): boolean {
  return (
    channelId !== undefined &&
    scope.sourceChannelIds !== undefined &&
    !scope.sourceChannelIds.includes(channelId)
  );
}

/** What every read of one generation is bound to. */
function readScope(scope: HistoryToolContext, now: number) {
  return {
    guildId: scope.scopeId,
    ...(scope.publicChannelIds === undefined ? {} : { publicChannelIds: scope.publicChannelIds }),
    ...(scope.sourceChannelIds === undefined ? {} : { sourceChannelIds: scope.sourceChannelIds }),
    resetAt: scope.resetAt,
    containerChannelId: scope.channelId,
    ...(scope.parentChannelId === null ? {} : { cutoffChannelIds: [scope.parentChannelId] }),
    now,
  };
}

type HistoryToolName = "get_recent_messages" | "search_chat_history" | "get_message_context";

const idArg = () => shortText(MAX_SHORT_ARG_CHARS);
const textArg = (max: number) => shortText(max);

/** A count argument as it is used: absent means `fallback`; the value is floored and kept within [min, max]. */
function clampCount(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** The first moment a Discord message can have: the snowflake epoch, 2015-01-01T00:00:00Z. */
const MIN_EPOCH_MS = 1_420_070_400_000;

/** The last instant a four-digit year can name: 9999-12-31T23:59:59.999Z. */
const MAX_EPOCH_MS = 253_402_300_799_999;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/;

/** Days in a month of a year, leap years included. */
function daysInMonth(year: number, month: number): number {
  const probe = new Date(0);
  probe.setUTCFullYear(year, month, 0);
  return probe.getUTCDate();
}

/**
 * A time bound as epoch ms, read strictly.
 *
 * Either plain epoch milliseconds, or an ISO 8601 calendar date (`2026-11-01`)
 * or date-time (`2026-11-01T08:00`, `…T08:00:00.250Z`, `…T08:00+08:00`). A
 * date-time without a zone is read as UTC — the zone the index keeps — never
 * in the machine's own.
 *
 * Refused, as null: a date that does not exist, a field out of range, any
 * other wording, and a time no message can have — before Discord's first
 * message or past the year 9999. `Date.parse` would take the first kinds: it
 * normalizes 2026-02-30 into March and reads "yesterday" as a date. The last
 * kind catches digits that are not epoch milliseconds: a basic-format date
 * (`20261101`) or an epoch in seconds, which would otherwise read as 1970.
 */
function toEpochMs(value: string): number | null {
  if (/^\d{1,15}$/.test(value)) return inRange(Number(value));
  const parts = ISO_DATETIME.exec(value) ?? ISO_DATE.exec(value);
  if (parts === null) return null;
  const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "", zone] = parts;
  if (year === undefined || month === undefined || day === undefined) return null;
  const years = Number(year);
  const months = Number(month);
  const days = Number(day);
  if (months < 1 || months > 12 || days < 1 || days > daysInMonth(years, months)) return null;
  const hours = Number(hour);
  const minutes = Number(minute);
  const seconds = Number(second);
  if (hours > 23 || minutes > 59 || seconds > 59) return null;

  const offset = zone === undefined || zone === "Z" ? 0 : offsetMinutes(zone);
  const date = new Date(0);
  date.setUTCFullYear(years, months - 1, days);
  date.setUTCHours(hours, minutes, seconds, Number(fraction.padEnd(3, "0")));
  return inRange(date.getTime() - offset * 60_000);
}

/** The instant, or null when no message can have it. */
function inRange(epochMs: number): number | null {
  return epochMs >= MIN_EPOCH_MS && epochMs <= MAX_EPOCH_MS ? epochMs : null;
}

/** Minutes east of UTC that a `Z` or `±HH:MM` zone names. */
function offsetMinutes(zone: string): number {
  const sign = zone.startsWith("-") ? -1 : 1;
  return sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6)));
}

/** The longest message text of a result with `count` messages, under the total budget. */
function contentCap(count: number): number {
  return Math.max(1, Math.min(MAX_MESSAGE_CHARS, Math.floor(MAX_TOTAL_CHARS / Math.max(1, count))));
}

/**
 * One stored message as the model sees it, its text cut to `cap` characters.
 */
function toToolMessage(
  message: IndexedMessage,
  cap: number,
  authorLabels?: Readonly<Record<string, string>>,
): HistoryToolMessage {
  const text = message.content;
  return {
    messageId: message.messageId,
    channelId: message.channelId,
    authorId: message.authorId,
    authorName:
      (!message.isBot && Object.hasOwn(authorLabels ?? {}, message.authorId)
        ? authorLabels?.[message.authorId]
        : undefined) ?? message.authorName,
    isBot: message.isBot,
    content:
      text.length <= cap ? text : `${Array.from(text).slice(0, cap).join("")}${TRUNCATED_MARK}`,
    replyToId: message.replyToId,
    createdAt: new Date(message.createdAt).toISOString(),
  };
}

function toToolMessages(
  messages: readonly IndexedMessage[],
  authorLabels?: Readonly<Record<string, string>>,
): HistoryToolMessage[] {
  const cap = contentCap(messages.length);
  return messages.map((message) => toToolMessage(message, cap, authorLabels));
}

/** One metadata-only log line per history read: ids, counts, and timing — never a query, a name, or message text. */
function logRead(
  toolName: HistoryToolName,
  scope: HistoryToolContext,
  channelId: string | undefined,
  startedAt: number,
  results: number,
): void {
  console.log(
    JSON.stringify({
      event: "history_read",
      tool: toolName,
      scopeId: scope.scopeId,
      ...(channelId === undefined ? {} : { channelId }),
      results,
      durationMs: Date.now() - startedAt,
    }),
  );
}

function logReadFailed(
  toolName: HistoryToolName,
  scope: HistoryToolContext,
  startedAt: number,
  error: unknown,
): void {
  console.log(
    JSON.stringify({
      event: "history_read_failed",
      tool: toolName,
      scopeId: scope.scopeId,
      // The error's name only: a database error can quote the statement or its values.
      error: error instanceof Error ? error.name : typeof error,
      durationMs: Date.now() - startedAt,
    }),
  );
}

function createRecentMessagesTool(scope: HistoryToolContext) {
  return defineTool({
    name: "get_recent_messages",
    description:
      "Read recent messages of one public channel in this server that this conversation may read (see the [Context scope] note) — the last 90 days, oldest first. " +
      '`channel_id` defaults to the current channel; inside a thread, `channel_id: "parent"` reads the thread\'s parent channel. ' +
      "To page further back, pass a message id from an earlier result as `before_message_id`. " +
      "Returns { messages: [{ messageId, channelId, authorId, authorName, isBot, content, replyToId, createdAt }] }, where createdAt is ISO 8601 and isBot marks Xenoblade's own replies. " +
      "Use it for what was said recently; to find something older or in another channel, search_chat_history is faster.",
    input: z.object({
      channel_id: idArg()
        .optional()
        .describe(
          'Channel to read. Defaults to the current channel; "parent" reads the parent channel of the thread this conversation runs in.',
        ),
      before_message_id: idArg()
        .optional()
        .describe("A message id from an earlier result: only messages older than it are returned."),
      limit: z
        .number()
        .optional()
        .describe("How many messages to return, at most 50. Defaults to 20."),
    }),
    fail: failure,
    outcome: readOutcome,
    execute: async (input): Promise<HistoryToolOutput> => {
      const channelId =
        input.channel_id === PARENT_CHANNEL
          ? scope.parentChannelId
          : (input.channel_id ?? scope.channelId);
      if (channelId === null) return { error: "no_parent_channel" };
      const limit = clampCount(input.limit, DEFAULT_RECENT_LIMIT, 1, MAX_RECENT_LIMIT);
      const startedAt = Date.now();
      try {
        const messages = await getRecentIndexedMessages(scope.db, {
          ...readScope(scope, startedAt),
          channelId,
          ...(input.before_message_id === undefined
            ? {}
            : { beforeMessageId: input.before_message_id }),
          limit,
        });
        logRead("get_recent_messages", scope, channelId, startedAt, messages.length);
        if (messages.length === 0 && isOutOfScope(scope, channelId)) return NOT_ACCESSIBLE;
        return { messages: toToolMessages(messages, scope.authorLabels) };
      } catch (error) {
        logReadFailed("get_recent_messages", scope, startedAt, error);
        return READ_FAILED;
      }
    },
  });
}

function createSearchTool(scope: HistoryToolContext) {
  return defineTool({
    name: "search_chat_history",
    description:
      "Search the last 90 days of this server's public channels that this conversation may read (see the [Context scope] note). Put in `query` the keywords exactly as they were written — names, terms, numbers. " +
      "Every keyword must appear in a message, so a few precise keywords work while a whole question usually finds nothing. " +
      "Narrow with `channel_id`, `author_name` (part of a display name), and `after` / `before` (ISO 8601 date or date-time, or epoch milliseconds). " +
      "Returns { messages: [...] }, best matches first, each with a `messageId` that get_message_context can expand.",
    input: z.object({
      query: textArg(MAX_QUERY_CHARS).describe(
        "The keywords to find, as they were written in the messages.",
      ),
      channel_id: idArg()
        .optional()
        .describe("Search this channel only. Omit to search the whole server."),
      author_name: textArg(MAX_AUTHOR_CHARS)
        .optional()
        .describe("Only messages whose author's display name contains this text."),
      after: textArg(MAX_SHORT_ARG_CHARS)
        .optional()
        .describe(
          "Only messages sent after this time: ISO 8601 (2026-11-01, or 2026-11-01T08:00:00Z) or epoch milliseconds.",
        ),
      before: textArg(MAX_SHORT_ARG_CHARS)
        .optional()
        .describe("Only messages sent before this time, in the same formats as `after`."),
      limit: z
        .number()
        .optional()
        .describe("How many messages to return, at most 25. Defaults to 10."),
    }),
    fail: failure,
    outcome: readOutcome,
    execute: async (input): Promise<HistoryToolOutput> => {
      const afterMs = input.after === undefined ? undefined : toEpochMs(input.after);
      const beforeMs = input.before === undefined ? undefined : toEpochMs(input.before);
      if (afterMs === null || beforeMs === null) return INVALID_TIME_RANGE;
      if (afterMs !== undefined && beforeMs !== undefined && afterMs >= beforeMs) {
        return INVALID_TIME_RANGE;
      }
      const limit = clampCount(input.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
      const startedAt = Date.now();
      try {
        const messages = await searchIndexedMessages(scope.db, {
          ...readScope(scope, startedAt),
          query: input.query,
          ...(input.channel_id === undefined ? {} : { channelId: input.channel_id }),
          ...(input.author_name === undefined ? {} : { authorName: input.author_name }),
          ...(afterMs === undefined ? {} : { afterMs }),
          ...(beforeMs === undefined ? {} : { beforeMs }),
          limit,
        });
        logRead("search_chat_history", scope, input.channel_id, startedAt, messages.length);
        if (messages.length === 0 && isOutOfScope(scope, input.channel_id)) return NOT_ACCESSIBLE;
        return { messages: toToolMessages(messages, scope.authorLabels) };
      } catch (error) {
        logReadFailed("search_chat_history", scope, startedAt, error);
        return READ_FAILED;
      }
    },
  });
}

function createMessageContextTool(scope: HistoryToolContext) {
  return defineTool({
    name: "get_message_context",
    description:
      "Read the conversation around one stored message — the `messageId` of a search_chat_history or get_recent_messages result. " +
      "Returns up to `before` earlier and `after` later messages of the same channel, oldest first, with `isAnchor: true` marking the requested one. " +
      "Use it after a search, to see what a match was about: what it answered, and what followed it.",
    input: z.object({
      message_id: idArg().describe("The messageId of the message to expand."),
      before: z
        .number()
        .optional()
        .describe("Earlier messages of the same channel to include, 0 to 15. Defaults to 5."),
      after: z
        .number()
        .optional()
        .describe("Later messages of the same channel to include, 0 to 15. Defaults to 5."),
    }),
    fail: failure,
    outcome: readOutcome,
    execute: async (input): Promise<HistoryContextOutput> => {
      const startedAt = Date.now();
      try {
        const context = await getIndexedMessageContext(scope.db, {
          ...readScope(scope, startedAt),
          messageId: input.message_id,
          before: clampCount(input.before, DEFAULT_CONTEXT_NEIGHBORS, 0, MAX_CONTEXT_NEIGHBORS),
          after: clampCount(input.after, DEFAULT_CONTEXT_NEIGHBORS, 0, MAX_CONTEXT_NEIGHBORS),
        });
        logRead("get_message_context", scope, context[0]?.channelId, startedAt, context.length);
        if (context.length === 0) return { error: "message_not_found" };
        const cap = contentCap(context.length);
        return {
          messages: context.map((message) => ({
            ...toToolMessage(message, cap, scope.authorLabels),
            isAnchor: message.isAnchor,
          })),
        };
      } catch (error) {
        logReadFailed("get_message_context", scope, startedAt, error);
        return READ_FAILED;
      }
    },
  });
}

/**
 * The three read-only history tools of one generation: `get_recent_messages`,
 * `search_chat_history`, and `get_message_context`.
 *
 * They read only stored messages of the generation's guild, within the last
 * 90 days, in the channels that are public now and that the reply's source
 * policy admits, and
 * — in the channel the generation runs in — no further back than the
 * triggering user's context truncation. A DM has no guild history to reach,
 * so a DM generation gets none of these tools.
 */
export function createHistoryTools(context: HistoryToolContext): ToolSet {
  if (context.scopeId === DM_SCOPE) return {};

  return {
    get_recent_messages: createRecentMessagesTool(context),
    search_chat_history: createSearchTool(context),
    get_message_context: createMessageContextTool(context),
  };
}
