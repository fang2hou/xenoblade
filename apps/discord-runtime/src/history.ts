import {
  MessageFlags,
  type DMChannel,
  type Message,
  type Snowflake,
  type TextChannel,
  type ThreadChannel,
} from "discord.js";
import type { DiscordAttachment, HistoryMessage } from "@xenoblade/contracts";

/**
 * Page size when fetching recent messages from Discord: Discord's page
 * ceiling, since the Worker budgets the window by tokens (ADR-017).
 */
const FETCH_LIMIT = 100;

/**
 * Fetch recent channel history and map it to wire {@link HistoryMessage}s.
 *
 * Fetches up to `limit` messages (discord.js returns newest-first), drops
 * messages with neither text nor attachments, and returns the result in chronological
 * (oldest-first) order for the Worker. With
 * `before`, only messages older than that message's id are fetched — never
 * the message itself, nor anything posted after it.
 *
 * For a thread started from a parent-channel message, Discord's
 * `GET /channels/{threadId}/messages` omits the starter message (returning only
 * an empty `ThreadStarterMessage` stub). When no `before` cursor was requested,
 * the starter message is fetched via
 * `fetchStarterMessage()` and prepended chronologically without duplicating it.
 */
export async function fetchHistory(
  channel: TextChannel | ThreadChannel | DMChannel,
  limit: number = FETCH_LIMIT,
  before?: Snowflake,
): Promise<HistoryMessage[]> {
  const fetched = await channel.messages.fetch({
    limit,
    ...(before === undefined ? {} : { before }),
  });

  const recent = [...fetched.values()]
    .filter((msg) => msg.content.trim() !== "" || hasAttachments(msg))
    .toReversed()
    .map(toHistoryMessage);

  if (before === undefined && canFetchStarter(channel)) {
    const alreadyPresent = recent.some((entry) => entry.id === channel.id);
    if (!alreadyPresent) {
      const starter = await fetchStarterSafely(channel);
      if (starter !== null && !recent.some((entry) => entry.id === starter.id)) {
        const entry = toStarterHistoryMessage(starter);
        if (entry !== null) {
          return [entry, ...recent].toSorted((a, b) => a.createdAt - b.createdAt);
        }
      }
    }
  }

  return recent;
}

function canFetchStarter(
  channel: TextChannel | ThreadChannel | DMChannel,
): channel is ThreadChannel {
  return (
    "isThread" in channel &&
    typeof channel.isThread === "function" &&
    channel.isThread() &&
    "fetchStarterMessage" in channel &&
    typeof channel.fetchStarterMessage === "function"
  );
}

/**
 * Fetch a thread's starter message, degrading cleanly to `null` when the thread
 * was not created from a message, the starter was deleted (404 / 10008), or the
 * bot lacks access to read it.
 */
async function fetchStarterSafely(thread: ThreadChannel): Promise<Message | null> {
  try {
    return (await thread.fetchStarterMessage()) ?? null;
  } catch (error) {
    console.log(
      JSON.stringify({
        event: "thread_starter_fetch_skipped",
        threadId: thread.id,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
    return null;
  }
}

/** Name the conversation shows for an author: server nickname, display name, then username. */
export function authorDisplayName(message: {
  member?: { displayName: string } | null;
  author: { displayName: string | null; username: string };
}): string {
  return message.member?.displayName || message.author.displayName || message.author.username;
}

/** Whether a message is carrying anything attached. */
function hasAttachments(message: Message): boolean {
  return (message.attachments?.size ?? 0) > 0;
}

function isAudio(attachment: { contentType?: string | null }): boolean {
  return attachment.contentType?.startsWith("audio/") ?? false;
}

/** Map one discord.js attachment to the wire shape; `voice` marks a Discord voice message. */
export function toWireAttachment(
  attachment: Message["attachments"] extends Map<string, infer A> ? A : never,
  voice: boolean,
): DiscordAttachment {
  return {
    id: attachment.id,
    url: attachment.url,
    contentType: attachment.contentType,
    size: attachment.size,
    ...(attachment.name ? { name: attachment.name } : {}),
    ...(typeof attachment.duration === "number" ? { durationSecs: attachment.duration } : {}),
    ...(voice ? { voice: true } : {}),
  };
}

/** Whether Discord flags the message as a voice message. */
export function isVoiceMessage(message: Pick<Message, "flags">): boolean {
  return message.flags?.has(MessageFlags.IsVoiceMessage) ?? false;
}

/** Audio attachments of a message, for the Worker to transcribe. */
function audioAttachments(message: Message): DiscordAttachment[] {
  if (!hasAttachments(message)) return [];
  const voice = isVoiceMessage(message);
  return [...message.attachments.values()]
    .filter((attachment) => isAudio(attachment))
    .map((attachment) => toWireAttachment(attachment, voice));
}

/** One line per non-audio attachment, so a message that is only a picture or a file still reads as one. */
function attachmentMarkers(message: Message): string[] {
  if (!hasAttachments(message)) return [];
  return [...message.attachments.values()]
    .filter((attachment) => !isAudio(attachment))
    .map((attachment) =>
      attachment.contentType?.startsWith("image/")
        ? `[Image: ${attachment.url}]`
        : `[Attachment: ${attachment.name ?? attachment.url}]`,
    );
}

/** What a message said and showed, as the model reads it: its text, then one marker per attachment. */
function messageText(message: Message): string {
  const markers = attachmentMarkers(message);
  if (markers.length === 0) return message.content;
  return message.content.trim() === ""
    ? markers.join("\n")
    : `${message.content}\n${markers.join("\n")}`;
}

function toStarterHistoryMessage(message: Message): HistoryMessage | null {
  const text = messageText(message);
  const audio = audioAttachments(message);
  if (text.trim() === "" && audio.length === 0) return null;
  return {
    id: message.id,
    text,
    authorId: message.author.id,
    authorName: authorDisplayName(message),
    isBot: message.author.bot,
    createdAt: message.createdTimestamp,
    ...(audio.length === 0 ? {} : { audioAttachments: audio }),
  };
}

function toHistoryMessage(message: Message): HistoryMessage {
  const replyToId = message.reference?.messageId;
  const audio = audioAttachments(message);
  return {
    id: message.id,
    text: messageText(message),
    ...(audio.length === 0 ? {} : { audioAttachments: audio }),
    authorId: message.author.id,
    authorName: authorDisplayName(message),
    isBot: message.author.bot,
    createdAt: message.createdTimestamp,
    ...(replyToId === undefined || replyToId === null ? {} : { replyToId }),
  };
}
