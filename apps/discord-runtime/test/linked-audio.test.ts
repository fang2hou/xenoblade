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

function setup(options: { content: string; canView?: boolean; guildId?: string }) {
  const fetchMessage = vi.fn<(id: string) => Promise<unknown>>(async () => ({
    flags: { has: () => true },
    attachments: new Map<string, Record<string, unknown>>([
      ["a1", voice],
      ["p", { id: "p", url: "https://cdn/p.png", contentType: "image/png", size: 1 }],
    ]),
  }));
  const channel = {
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
  const message = {
    id: "m1",
    content: options.content,
    guild: { id: options.guildId ?? "100" },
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

  it("does nothing in a DM", async () => {
    const { client, message } = setup({ content: "https://discord.com/channels/@me/200/300" });
    expect(
      await fetchLinkedAudio({ ...message, guild: null } as unknown as Message, client),
    ).toEqual([]);
  });
});
