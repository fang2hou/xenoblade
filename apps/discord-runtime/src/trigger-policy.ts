import { MessageReferenceType, MessageType, type Message } from "discord.js";
import type { SummonKind } from "@xenoblade/contracts";

/** Outcome of evaluating a message against the summon matrix. */
export interface TriggerDecision {
  kind: SummonKind;
  /**
   * Set only for a mention-only message (just `<@botId>` or a watched role,
   * no other content) when the same author's immediately preceding messages
   * were found, oldest first. Together they are the request the mention is
   * addressed to: the caller folds their text and attachments into the turn.
   */
  fallbackMessages?: Message[];
}

/** How far before a mention-only message the author's own messages still count as its request. */
export const FOLD_WINDOW_MS = 120_000;

/** Most messages folded into the request of a mention-only message. */
export const FOLD_MAX_MESSAGES = 3;

/** Messages inspected when looking for what a mention-only message refers to. */
const FOLD_SCAN_LIMIT = 20;

/** Why Layer 1 deterministically skipped an un-summoned message in a followed thread. */
export type ThreadSkipReason = "reply-to-other" | "leading-mention" | "system-message";

/**
 * Whether a message is a user-authored chat message rather than a Discord
 * system event (thread rename, pin notice, member join). Test doubles that
 * omit `type` are treated as regular chat messages.
 */
function isChatMessage(message: Message): boolean {
  const type: MessageType | undefined = message.type;
  return type === undefined || type === MessageType.Default || type === MessageType.Reply;
}

/**
 * Whether `message.reference` represents a Discord reply rather than a
 * forwarded message (`MessageReferenceType.Forward`). Forwarding into a
 * thread shares material for discussion instead of addressing another user.
 */
function isReplyReference(message: Message): boolean {
  const reference = message.reference;
  if (!reference?.messageId) return false;
  return reference.type !== MessageReferenceType.Forward;
}

/**
 * Evaluate a Discord message against the summon matrix.
 *
 * Returns `null` for non-triggers (normal chat is ignored). Otherwise returns
 * the matching {@link SummonKind} and, for bare mentions, a fallback message.
 * Bot and webhook messages never trigger.
 *
 * Checks, in priority order:
 *  (a) direct user mention of the bot,
 *  (b) mention of a watched role,
 *  (c) a reply to one of the bot's messages.
 *
 * A bare mention — only `<@botId>` (or a watched role) with no other text —
 * is addressed to what the same author said just before it: see
 * {@link findPrecedingRequest}.
 *
 * Async because resolving a reply-to-bot may require one REST fetch when the
 * referenced message author is not already present in the payload.
 */
export async function evaluateTrigger(
  message: Message,
  botId: string,
  roleIds: readonly string[],
): Promise<TriggerDecision | null> {
  return evaluateTriggerInternal(message, botId, roleIds, undefined);
}

async function evaluateTriggerInternal(
  message: Message,
  botId: string,
  roleIds: readonly string[],
  knownReplyAuthorId: string | null | undefined,
): Promise<TriggerDecision | null> {
  // Never trigger on bot, webhook, or non-chat system messages.
  if (message.author.bot) return null;
  if (message.webhookId) return null;
  if (!isChatMessage(message)) return null;

  // (a) Direct user mention of the bot.
  if (message.mentions.users.has(botId)) {
    if (isBareMention(message.content)) {
      const fallbackMessages = await findPrecedingRequest(message, botId);
      if (fallbackMessages.length > 0) return { kind: "user-mention", fallbackMessages };
    }
    return { kind: "user-mention" };
  }

  // (b) Mention of a watched role.
  if (roleIds.length > 0) {
    const mentionedRoles = message.mentions.roles;
    for (const roleId of roleIds) {
      if (mentionedRoles.has(roleId)) {
        if (isMentionOnly(message.content)) {
          const fallbackMessages = await findPrecedingRequest(message, botId);
          if (fallbackMessages.length > 0) return { kind: "role-mention", fallbackMessages };
        }
        return { kind: "role-mention" };
      }
    }
  }

  // (c) Reply to one of the bot's messages (never a forwarded message).
  if (isReplyReference(message)) {
    const replyAuthorId =
      knownReplyAuthorId !== undefined ? knownReplyAuthorId : await resolveReplyAuthorId(message);
    if (replyAuthorId === botId) {
      return { kind: "reply-to-bot" };
    }
  }

  return null;
}

/**
 * A message sent inside a thread resolves to one of four outcomes: nothing to
 * do (bot/webhook or unfollowed thread), deterministically skipped as
 * addressed to another participant in a followed thread, an explicit summon,
 * or ordinary chat in a thread the bot follows.
 */
export type ThreadTrigger =
  | { kind: "none" }
  | { kind: "skipped"; reason: ThreadSkipReason }
  | {
      kind: "summon";
      decision: TriggerDecision;
      /** True when the bot was not following the thread: the summon resumes it. */
      resume: boolean;
    }
  | { kind: "thread-chat" };

/**
 * Evaluate a message sent inside a thread.
 *
 * The summon matrix of {@link evaluateTrigger} comes first, so an explicit
 * summon is answered whether or not the bot follows the thread — and tells
 * the caller to resume following when it had stopped. In a followed thread,
 * an un-summoned message that is deterministically addressed to another user
 * (a reply to someone else, or a leading `@someone` / `@role` / `@everyone` /
 * `@here` mention) is skipped without unfollowing the thread; self-replies,
 * forwarded messages, and mid-sentence mentions pass through as `thread-chat`.
 * A bot's, webhook's, or non-chat system message never triggers.
 */
export async function evaluateThreadTrigger(
  message: Message,
  botId: string,
  roleIds: readonly string[],
  isFollowed: (threadId: string) => Promise<boolean>,
): Promise<ThreadTrigger> {
  // The follow covers what members say, not what posts itself: a bot's or a
  // webhook's message would otherwise answer itself in a followed thread.
  if (message.author.bot || message.webhookId) return { kind: "none" };
  if (!isChatMessage(message)) return { kind: "skipped", reason: "system-message" };

  // Resolve a reply's author at most once so explicit reply-to-bot and
  // Layer 1 reply-to-other never double-fetch the referenced message.
  const hasReply = isReplyReference(message);
  const needsReplyAuthor =
    hasReply &&
    !message.mentions.users.has(botId) &&
    !roleIds.some((roleId) => message.mentions.roles.has(roleId));
  const replyAuthorId = needsReplyAuthor ? await resolveReplyAuthorId(message) : undefined;

  const decision = await evaluateTriggerInternal(message, botId, roleIds, replyAuthorId);
  if (decision !== null) {
    return { kind: "summon", decision, resume: !(await isFollowed(message.channel.id)) };
  }

  if (!(await isFollowed(message.channel.id))) {
    return { kind: "none" };
  }

  // Layer 1 deterministic checks for followed threads:
  // 1. Reply to another user/bot (self-replies pass through as added context).
  if (hasReply && replyAuthorId !== message.author.id) {
    return { kind: "skipped", reason: "reply-to-other" };
  }

  // 2. Leading mention targeting another user, a non-watched role, or @everyone/@here.
  // Mid-sentence mentions (e.g. "summarize what @Alice said") pass through.
  if (hasLeadingOtherMention(message.content, message.author.id, botId, roleIds)) {
    return { kind: "skipped", reason: "leading-mention" };
  }

  return { kind: "thread-chat" };
}

/**
 * One leading mention token at the start of a message: `<@id>`, `<@!id>`,
 * `<@&roleId>`, or `@everyone` / `@here` followed by whitespace, punctuation,
 * or end of message.
 */
const LEADING_MENTION_TOKEN =
  /^(?:<@!?(\d+)>|<@&(\d+)>|@(everyone|here)(?=\s|$|[,.:;!?，。、：；！？]))/;

/** Separators allowed between multiple consecutive leading mentions (`@A @B`, `@A, @B`). */
const LEADING_MENTION_SEP = /^[\s,，、]+/;

/**
 * True when `content` opens with one or more mentions targeting someone other
 * than the author or the bot (and not a watched role). Mid-sentence mentions
 * return false because the user is talking *about* that person to the bot.
 */
export function hasLeadingOtherMention(
  content: string,
  authorId: string,
  botId: string,
  roleIds: readonly string[],
): boolean {
  let rest = content.trimStart();
  let sawOther = false;

  while (rest.length > 0) {
    const match = LEADING_MENTION_TOKEN.exec(rest);
    if (match === null) break;

    const userId = match[1];
    const roleId = match[2];
    const broadcast = match[3];

    if (userId !== undefined) {
      if (userId !== authorId && userId !== botId) sawOther = true;
    } else if (roleId !== undefined) {
      if (!roleIds.includes(roleId)) sawOther = true;
    } else if (broadcast !== undefined) {
      sawOther = true;
    }

    rest = rest.slice(match[0].length);
    const sep = LEADING_MENTION_SEP.exec(rest);
    if (sep === null) break;
    rest = rest.slice(sep[0].length);
  }

  return sawOther;
}

function stripMentions(content: string): string {
  return content
    .replace(/<@!?\d+>/g, "")
    .replace(/<@&\d+>/g, "")
    .replace(/<#\d+>/g, "")
    .trim();
}

/**
 * A bare mention is a message whose text is only mention tokens
 * (`<@123>`, `<@&role>`, `<#channel>`) around at least one user mention,
 * with nothing else. The bot then reads what the author said just before it.
 * Ported from the bot-worker `isBareMention`.
 */
export function isBareMention(content: string): boolean {
  return /<@!?\d+>/.test(content) && stripMentions(content) === "";
}

/** A message whose text is only mention tokens, of users or roles, with at least one. */
export function isMentionOnly(content: string): boolean {
  return /<@[!&]?\d+>/.test(content) && stripMentions(content) === "";
}

/** Whether a message says anything: text, or something attached. */
function hasMaterial(message: Message): boolean {
  return message.content.trim() !== "" || (message.attachments?.size ?? 0) > 0;
}

/**
 * What a mention-only message is addressed to, oldest first. A reply to
 * the author's own earlier message is addressed to that message. Otherwise it
 * is the author's messages within {@link FOLD_WINDOW_MS} just before it, at
 * most {@link FOLD_MAX_MESSAGES}: someone sending a voice message or a picture
 * and then pinging the bot is asking about it. The walk stops at a bot's
 * message (the author's earlier words were answered) and at the author's
 * earlier mention of the bot (it already summoned the bot). Empty on any fetch
 * failure, or when nothing qualifies.
 */
export async function findPrecedingRequest(message: Message, botId: string): Promise<Message[]> {
  try {
    const replied = await repliedOwnMessage(message);
    if (replied !== null) return [replied];

    const fetched = await message.channel?.messages.fetch({
      limit: FOLD_SCAN_LIMIT,
      before: message.id,
    });
    const found: Message[] = [];
    // discord.js returns newest-first.
    for (const prior of fetched?.values() ?? []) {
      if (prior.id === message.id) continue;
      if (message.createdTimestamp - prior.createdTimestamp > FOLD_WINDOW_MS) break;
      if (prior.author.bot) break;
      if (prior.author.id !== message.author.id) continue;
      if (!isChatMessage(prior)) continue;
      if (prior.mentions.users.has(botId)) break;
      if (!hasMaterial(prior)) continue;
      found.push(prior);
      if (found.length === FOLD_MAX_MESSAGES) break;
    }
    return found.toReversed();
  } catch (error) {
    console.log(
      JSON.stringify({
        event: "find_preceding_request_error",
        messageId: message.id,
        error: String(error),
      }),
    );
    return [];
  }
}

/** The message a reply points at, when the same author wrote it and it says something. */
async function repliedOwnMessage(message: Message): Promise<Message | null> {
  if (!isReplyReference(message)) return null;
  const referenceId = message.reference?.messageId;
  if (!referenceId) return null;
  const referenced = await message.channel?.messages.fetch(referenceId);
  if (!referenced || referenced.author.bot || referenced.author.id !== message.author.id) {
    return null;
  }
  return hasMaterial(referenced) ? referenced : null;
}

/**
 * Resolve the author id of the message being replied to. Uses the synchronous
 * `repliedUser` hint when present, otherwise fetches the referenced message via
 * REST once. Never throws — any fetch failure resolves to `null`.
 */
export async function resolveReplyAuthorId(message: Message): Promise<string | null> {
  if (message.mentions.repliedUser?.id) return message.mentions.repliedUser.id;

  const reference = message.reference;
  if (!reference?.messageId) return null;

  try {
    const referenced = await message.channel?.messages.fetch(reference.messageId);
    return referenced?.author?.id ?? null;
  } catch (error) {
    console.log(
      JSON.stringify({
        event: "resolve_reply_to_bot_error",
        messageId: message.id,
        referenceId: reference.messageId,
        error: String(error),
      }),
    );
    return null;
  }
}

/**
 * Resolve whether a message is a reply to the bot. Uses the synchronous
 * `repliedUser` hint when present, otherwise fetches the referenced message via
 * REST once. Never throws — any fetch failure resolves to `false`.
 */
export async function resolveReplyToBot(message: Message, botId: string): Promise<boolean> {
  return (await resolveReplyAuthorId(message)) === botId;
}
