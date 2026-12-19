/**
 * Which channels' content may be read as context for a reply, decided by the
 * channel the reply is posted in. Some channels are private to a subset of
 * members, so nothing from them may surface in a channel with a wider
 * audience. Both tiers decide through this module: the Runtime where it
 * fetches from Discord, the Worker where it reads its own stores.
 *
 * The policy is the owner's, for the one guild Xenoblade serves. A thread
 * takes the policy of its parent channel and counts as that channel as a
 * source. Every channel the policy does not name — any other channel, any
 * other guild, a DM — reads itself only.
 */

/** The guild the explicit policy below is written for. */
export const SOURCE_POLICY_GUILD_ID = "657892731888074762";

/** Channels the owner's policy names. */
export const POLICY_CHANNELS = {
  /** 管理测试 (🚓 里世界): the owner's test channel. */
  adminTest: "1575116978191073291",
  /** 法外狂徒 (🚓 里世界). */
  outlaws: "967778674545946644",
  /** 闲聊 (💬 聊天): the widest audience. */
  chat: "721283610363166740",
  /** 实名闲聊 (💬 聊天). */
  verifiedChat: "945160207082872942",
  /** 前沿资讯 (🤖 机器人广场), gated by the 订阅・前沿资讯 role. */
  frontierNews: "1574414404655521952",
} as const;

/** The 💬 聊天 category. */
export const CHAT_CATEGORY_ID = "657892732789981202";

/** A channel as a source of content: a thread names its parent, a channel its category. */
export interface SourceChannel {
  channelId: string;
  /** The parent channel when `channelId` is a thread, else null. */
  threadParentId?: string | null;
  /** The category of the channel — of the thread's parent, for a thread. */
  categoryId?: string | null;
}

/** The channel a reply is posted in. */
export interface ReplyChannel {
  /** Guild id, or null in a DM. */
  guildId: string | null;
  channelId: string;
  /** The parent channel when `channelId` is a thread, else null. */
  threadParentId?: string | null;
}

/**
 * What a reply may read: every channel of its guild, or the listed channels
 * and the channels of the listed categories — each with its threads.
 */
export type SourcePolicy =
  | { kind: "guild" }
  | { kind: "channels"; channelIds: readonly string[]; categoryIds: readonly string[] };

const OWNER_POLICY: Readonly<Record<string, SourcePolicy>> = {
  [POLICY_CHANNELS.adminTest]: { kind: "guild" },
  [POLICY_CHANNELS.outlaws]: {
    kind: "channels",
    channelIds: [POLICY_CHANNELS.outlaws, POLICY_CHANNELS.frontierNews],
    categoryIds: [CHAT_CATEGORY_ID],
  },
  [POLICY_CHANNELS.verifiedChat]: {
    kind: "channels",
    channelIds: [POLICY_CHANNELS.verifiedChat, POLICY_CHANNELS.chat],
    categoryIds: [],
  },
  // 前沿资讯 is left out: only holders of 订阅・前沿资讯 can see it, and most of
  // the people who can read 闲聊 cannot.
  [POLICY_CHANNELS.chat]: { kind: "channels", channelIds: [POLICY_CHANNELS.chat], categoryIds: [] },
};

/** The channel a thread counts as; a channel counts as itself. */
export function baseChannelId(channel: {
  channelId: string;
  threadParentId?: string | null;
}): string {
  return channel.threadParentId ?? channel.channelId;
}

/** The sources a reply posted in `reply` may read. */
export function sourcePolicyFor(reply: ReplyChannel): SourcePolicy {
  const base = baseChannelId(reply);
  const explicit = reply.guildId === SOURCE_POLICY_GUILD_ID ? OWNER_POLICY[base] : undefined;
  return explicit ?? { kind: "channels", channelIds: [base], categoryIds: [] };
}

/**
 * May content of `source` be read under `policy`? Callers check the guild
 * themselves: a policy never reaches past the guild it was made for.
 */
export function canReadSource(policy: SourcePolicy, source: SourceChannel): boolean {
  if (policy.kind === "guild") return true;
  if (policy.channelIds.includes(baseChannelId(source))) return true;
  return (
    source.categoryId != null &&
    source.categoryId !== "" &&
    policy.categoryIds.includes(source.categoryId)
  );
}

/** May a reply posted in `reply` read content of `source`, which lies in `sourceGuildId`? */
export function canReplyReadSource(
  reply: ReplyChannel,
  sourceGuildId: string | null,
  source: SourceChannel,
): boolean {
  if (sourceGuildId !== reply.guildId) return false;
  return canReadSource(sourcePolicyFor(reply), source);
}

/**
 * The channels, out of `channels`, that a reply under `policy` may read, plus
 * the policy's own named channels and the reply's channel — the allowlist the
 * Runtime hands the Worker as `sourceChannelIds`.
 */
export function readableSourceChannelIds(
  policy: SourcePolicy,
  reply: ReplyChannel,
  channels: Iterable<SourceChannel>,
): string[] {
  const ids = new Set<string>([reply.channelId, baseChannelId(reply)]);
  if (policy.kind === "channels") for (const id of policy.channelIds) ids.add(id);
  for (const channel of channels) {
    if (canReadSource(policy, channel)) ids.add(channel.channelId);
  }
  return [...ids];
}
