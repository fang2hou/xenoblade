import {
  canReadSource,
  readableSourceChannelIds,
  sourcePolicyFor,
  type ReplyChannel,
  type SourceChannel,
} from "@xenoblade/contracts";

/** The slice of a discord.js channel the source policy looks at. */
export interface ScopeChannel {
  id: string;
  /** A thread's parent channel; a channel's category. */
  parentId?: string | null;
  isThread?(): boolean;
}

/** Looks a channel up by id: the guild's channel cache, or a client fetch. */
export type ChannelLookup = (id: string) => ScopeChannel | null | undefined;

function isThreadChannel(channel: ScopeChannel): boolean {
  return typeof channel.isThread === "function" && channel.isThread();
}

/**
 * A channel as a source: a thread names its parent channel and that
 * channel's category, a channel its own category.
 */
export function sourceChannelOf(channel: ScopeChannel, lookup: ChannelLookup): SourceChannel {
  if (!isThreadChannel(channel)) {
    return { channelId: channel.id, threadParentId: null, categoryId: channel.parentId ?? null };
  }
  const parentId = channel.parentId ?? null;
  const parent = parentId === null ? undefined : lookup(parentId);
  return { channelId: channel.id, threadParentId: parentId, categoryId: parent?.parentId ?? null };
}

/** The channel a reply is posted in; `guildId` is null in a DM. */
export function replyChannelOf(channel: ScopeChannel, guildId: string | null): ReplyChannel {
  return {
    guildId,
    channelId: channel.id,
    threadParentId: isThreadChannel(channel) ? (channel.parentId ?? null) : null,
  };
}

/** May a reply posted in `reply` read content of `source`, a channel of `sourceGuildId`? */
export function canReplyRead(
  reply: ReplyChannel,
  sourceGuildId: string | null,
  source: ScopeChannel,
  lookup: ChannelLookup,
): boolean {
  if (sourceGuildId !== reply.guildId) return false;
  return canReadSource(sourcePolicyFor(reply), sourceChannelOf(source, lookup));
}

interface ScopeGuild {
  id: string;
  channels: {
    cache: { get(id: string): ScopeChannel | undefined; values(): Iterable<ScopeChannel> };
  };
}

/**
 * The guild's channels, cached threads included, that a reply posted in
 * `reply` may read — the Worker's `sourceChannelIds`. Undefined without a
 * guild, as in a DM.
 */
export function sourceChannelIdsFor(
  guild: ScopeGuild | null | undefined,
  reply: ReplyChannel,
): string[] | undefined {
  if (guild == null) return undefined;
  const lookup: ChannelLookup = (id) => guild.channels.cache.get(id);
  const sources = [...guild.channels.cache.values()].map((channel) =>
    sourceChannelOf(channel, lookup),
  );
  return readableSourceChannelIds(sourcePolicyFor(reply), reply, sources);
}
