import { PermissionFlagsBits, type Client, type Message } from "discord.js";
import { describe, expect, it, vi } from "vitest";

import { fetchLinkedAudio } from "../src/linked-audio";

const voice = {
  id: "a1",
  url: "https://cdn/x.ogg",
  name: "voice-message.ogg",
  contentType: "audio/ogg",
  size: 10,
  duration: 5,
};

const POLICY_GUILD = "657892731888074762";
const CHAT = "721283610363166740";
const OUTLAWS = "967778674545946644";
const CHAT_CATEGORY = "657892732789981202";
const OUTLAWS_CATEGORY = "1574758241785745530";

interface ChannelSpec {
  id: string;
  parentId?: string | null;
}

function setup(options: {
  content: string;
  canView?: boolean;
  guildId?: string;
  /** The channel the link points into; channel 200 of the message's guild by default. */
  linked?: ChannelSpec;
  /** The channel the message was sent in; the linked channel by default. */
  sentIn?: ChannelSpec;
  /** Other channels of the guild's cache. */
  cached?: ChannelSpec[];
}) {
  const guildId = options.guildId ?? "100";
  const linked = options.linked ?? { id: "200" };
  const fetchMessage = vi.fn<(id: string) => Promise<unknown>>(async () => ({
    flags: { has: () => true },
    attachments: new Map<string, Record<string, unknown>>([
      ["a1", voice],
      ["p", { id: "p", url: "https://cdn/p.png", contentType: "image/png", size: 1 }],
    ]),
  }));
  const channel = {
    id: linked.id,
    guildId,
    parentId: linked.parentId ?? null,
    isThread: () => false,
    isTextBased: () => true,
    isDMBased: () => false,
    permissionsFor: () => ({
      has: (flags: unknown) =>
        options.canView !== false || flags === PermissionFlagsBits.ViewChannel,
    }),
    messages: { fetch: fetchMessage },
  };
  const client = {
    user: { id: "bot" },
    channels: { fetch: vi.fn<(id: string) => Promise<unknown>>(async () => channel) },
  } as unknown as Client;
  const sentIn = options.sentIn ?? linked;
  const cache = new Map(
    [linked, sentIn, ...(options.cached ?? [])].map((spec) => [
      spec.id,
      { id: spec.id, parentId: spec.parentId ?? null, isThread: () => false },
    ]),
  );
  const message = {
    id: "m1",
    content: options.content,
    guild: { id: guildId, channels: { cache } },
    channel: cache.get(sentIn.id),
    member: {},
  } as unknown as Message;
  return { client, message, fetchMessage };
}

describe("fetchLinkedAudio", () => {
  it("returns the audio of a message the author links to", async () => {
    const { client, message } = setup({
      content: "listen https://discord.com/channels/100/200/300",
    });
    expect(await fetchLinkedAudio(message, client)).toEqual([
      {
        id: "a1",
        url: "https://cdn/x.ogg",
        contentType: "audio/ogg",
        size: 10,
        name: "voice-message.ogg",
        durationSecs: 5,
        voice: true,
      },
    ]);
  });

  it("ignores a link into another guild", async () => {
    const { client, message, fetchMessage } = setup({
      content: "https://discord.com/channels/999/200/300",
    });
    expect(await fetchLinkedAudio(message, client)).toEqual([]);
    expect(fetchMessage).not.toHaveBeenCalled();
  });

  it("ignores a channel the author cannot read", async () => {
    const { client, message, fetchMessage } = setup({
      content: "https://discord.com/channels/100/200/300",
      canView: false,
    });
    expect(await fetchLinkedAudio(message, client)).toEqual([]);
    expect(fetchMessage).not.toHaveBeenCalled();
  });

  it("ignores a link into a channel the source policy keeps from the message's channel", async () => {
    const { client, message, fetchMessage } = setup({
      content: `https://discord.com/channels/${POLICY_GUILD}/${OUTLAWS}/300`,
      guildId: POLICY_GUILD,
      linked: { id: OUTLAWS, parentId: OUTLAWS_CATEGORY },
      sentIn: { id: CHAT, parentId: CHAT_CATEGORY },
    });
    expect(await fetchLinkedAudio(message, client)).toEqual([]);
    expect(fetchMessage).not.toHaveBeenCalled();
  });

  it("follows a link the source policy admits", async () => {
    const { client, message } = setup({
      content: `https://discord.com/channels/${POLICY_GUILD}/${CHAT}/300`,
      guildId: POLICY_GUILD,
      linked: { id: CHAT, parentId: CHAT_CATEGORY },
      sentIn: { id: OUTLAWS, parentId: OUTLAWS_CATEGORY },
    });
    expect(await fetchLinkedAudio(message, client)).toHaveLength(1);
  });

  it("ignores a link into another channel of a guild without a written policy", async () => {
    const { client, message, fetchMessage } = setup({
      content: "https://discord.com/channels/100/200/300",
      sentIn: { id: "201" },
    });
    expect(await fetchLinkedAudio(message, client)).toEqual([]);
    expect(fetchMessage).not.toHaveBeenCalled();
  });

  it("does nothing in a DM", async () => {
    const { client, message } = setup({ content: "https://discord.com/channels/@me/200/300" });
    expect(
      await fetchLinkedAudio({ ...message, guild: null } as unknown as Message, client),
    ).toEqual([]);
  });
});
