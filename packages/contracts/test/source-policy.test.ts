import { describe, expect, it } from "vitest";

import {
  canReadSource,
  canReplyReadSource,
  readableSourceChannelIds,
  sourcePolicyFor,
  SOURCE_POLICY_GUILD_ID,
  type SourceChannel,
} from "../src/index";

const GUILD = SOURCE_POLICY_GUILD_ID;

const CATEGORY = {
  underworld: "1574758241785745530",
  chat: "657892732789981202",
  botSquare: "1574758245476597821",
  voice: "657892732789981203",
} as const;

/** Every channel the owner's policy speaks about, with its category. */
const CHANNELS = {
  adminTest: { channelId: "1575116978191073291", categoryId: CATEGORY.underworld },
  outlaws: { channelId: "967778674545946644", categoryId: CATEGORY.underworld },
  chat: { channelId: "721283610363166740", categoryId: CATEGORY.chat },
  verifiedChat: { channelId: "945160207082872942", categoryId: CATEGORY.chat },
  frontierNews: { channelId: "1574414404655521952", categoryId: CATEGORY.botSquare },
  settings: { channelId: "1574753811908661368", categoryId: CATEGORY.chat },
  study: { channelId: "737297764253171751", categoryId: CATEGORY.voice },
  games: { channelId: "721280387665494086", categoryId: CATEGORY.voice },
  serverHub: { channelId: "1569589217955160145", categoryId: null },
  unknown: { channelId: "1111111111111111111", categoryId: null },
} as const satisfies Record<string, SourceChannel>;

type Name = keyof typeof CHANNELS;
const NAMES = Object.keys(CHANNELS) as Name[];

/** The owner's rules: for a reply in each channel, the channels it may read. */
const READABLE: Record<Name, readonly Name[]> = {
  adminTest: NAMES,
  outlaws: ["outlaws", "chat", "verifiedChat", "settings", "frontierNews"],
  verifiedChat: ["verifiedChat", "chat"],
  chat: ["chat"],
  frontierNews: ["frontierNews"],
  settings: ["settings"],
  study: ["study"],
  games: ["games"],
  serverHub: ["serverHub"],
  unknown: ["unknown"],
};

function threadOf(name: Name, threadId = `9${CHANNELS[name].channelId}`): SourceChannel {
  return { ...CHANNELS[name], channelId: threadId, threadParentId: CHANNELS[name].channelId };
}

describe("source policy, channel by channel", () => {
  for (const reply of NAMES) {
    for (const source of NAMES) {
      const allowed = READABLE[reply].includes(source);
      it(`${reply} ${allowed ? "may" : "may not"} read ${source}`, () => {
        const policy = sourcePolicyFor({ guildId: GUILD, channelId: CHANNELS[reply].channelId });
        expect(canReadSource(policy, CHANNELS[source])).toBe(allowed);
      });
    }
  }
});

describe("threads", () => {
  it("take the policy of their parent channel", () => {
    for (const reply of NAMES) {
      const thread = threadOf(reply);
      const policy = sourcePolicyFor({
        guildId: GUILD,
        channelId: thread.channelId,
        threadParentId: thread.threadParentId ?? null,
      });
      for (const source of NAMES) {
        expect(canReadSource(policy, CHANNELS[source]), `${reply} thread → ${source}`).toBe(
          READABLE[reply].includes(source),
        );
      }
    }
  });

  it("count as their parent channel as a source", () => {
    for (const reply of NAMES) {
      const policy = sourcePolicyFor({ guildId: GUILD, channelId: CHANNELS[reply].channelId });
      for (const source of NAMES) {
        expect(canReadSource(policy, threadOf(source)), `${reply} → ${source} thread`).toBe(
          READABLE[reply].includes(source),
        );
      }
    }
  });

  it("of 法外狂徒 never read 管理测试", () => {
    const policy = sourcePolicyFor({
      guildId: GUILD,
      channelId: "42",
      threadParentId: CHANNELS.outlaws.channelId,
    });
    expect(canReadSource(policy, CHANNELS.adminTest)).toBe(false);
    expect(canReadSource(policy, threadOf("adminTest"))).toBe(false);
  });
});

describe("the 聊天 category grant", () => {
  it("reaches a channel added to the category later, from 法外狂徒 only", () => {
    const added = { channelId: "2222222222222222222", categoryId: CATEGORY.chat };
    const outlaws = sourcePolicyFor({ guildId: GUILD, channelId: CHANNELS.outlaws.channelId });
    const chat = sourcePolicyFor({ guildId: GUILD, channelId: CHANNELS.chat.channelId });
    expect(canReadSource(outlaws, added)).toBe(true);
    expect(canReadSource(chat, added)).toBe(false);
  });

  it("does not reach a channel whose category is unknown", () => {
    const outlaws = sourcePolicyFor({ guildId: GUILD, channelId: CHANNELS.outlaws.channelId });
    expect(canReadSource(outlaws, { channelId: CHANNELS.settings.channelId })).toBe(false);
  });
});

describe("outside the policy guild", () => {
  it("a reply in another guild reads its own channel only, whatever the channel id", () => {
    const policy = sourcePolicyFor({ guildId: "1", channelId: CHANNELS.adminTest.channelId });
    expect(canReadSource(policy, CHANNELS.adminTest)).toBe(true);
    expect(canReadSource(policy, CHANNELS.chat)).toBe(false);
  });

  it("a DM reads itself only", () => {
    const policy = sourcePolicyFor({ guildId: null, channelId: "dm-1" });
    expect(canReadSource(policy, { channelId: "dm-1" })).toBe(true);
    expect(canReadSource(policy, CHANNELS.chat)).toBe(false);
  });

  it("no reply reads a source of another guild", () => {
    const reply = { guildId: GUILD, channelId: CHANNELS.adminTest.channelId };
    expect(canReplyReadSource(reply, "1", CHANNELS.chat)).toBe(false);
    expect(canReplyReadSource(reply, GUILD, CHANNELS.chat)).toBe(true);
  });
});

describe("readableSourceChannelIds", () => {
  it("lists the channels and threads a reply may read, its own always", () => {
    const reply = { guildId: GUILD, channelId: CHANNELS.verifiedChat.channelId };
    const ids = readableSourceChannelIds(sourcePolicyFor(reply), reply, [
      ...Object.values(CHANNELS),
      threadOf("chat", "t-chat"),
      threadOf("outlaws", "t-outlaws"),
    ]);
    expect(ids.toSorted()).toEqual(
      [CHANNELS.verifiedChat.channelId, CHANNELS.chat.channelId, "t-chat"].toSorted(),
    );
  });
});
