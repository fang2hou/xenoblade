import { describe, expect, it } from "vitest";
import type { GenerationRequest, HistoryMessage } from "@xenoblade/contracts";

import { assembleContext } from "../src/context";
import { CONTEXT_POLICY, contextAssemblyEnabled } from "../src/context-policy";
import { createTestD1 } from "./helpers/d1";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

function said(id: string, minutesAgo: number, overrides: Partial<HistoryMessage> = {}) {
  return {
    id,
    text: `text of ${id}`,
    authorId: "u1",
    authorName: "Alice",
    isBot: false,
    createdAt: NOW - minutesAgo * MIN,
    ...overrides,
  } satisfies HistoryMessage;
}

function request(overrides: Partial<GenerationRequest> = {}): GenerationRequest {
  return {
    messageId: "current",
    messageCreatedAt: NOW,
    containerId: "discord:g1:c1",
    scopeId: "g1",
    channelId: "c1",
    userId: "u1",
    userDisplayName: "Alice",
    summonKind: "user-mention",
    content: "hi",
    history: [],
    reference: null,
    attachments: [],
    ...overrides,
  };
}

const threadRequest = (overrides: Partial<GenerationRequest> = {}) =>
  request({
    containerId: "discord:g1:c1:t1",
    channelId: "t1",
    parentChannelId: "c1",
    ...overrides,
  });

const ids = (decision: { messages: HistoryMessage[] }) => decision.messages.map((m) => m.id);

describe("contextAssemblyEnabled", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["off", false],
    ["1", true],
    ["ON", true],
    ["all", true],
    ["g1,g2", true],
    ["g2", false],
  ])("reads %j as %s for g1", (value, expected) => {
    expect(contextAssemblyEnabled(value, "g1")).toBe(expected);
  });
});

describe("assembleContext", () => {
  it("keeps every message that fits the budget, oldest first", async () => {
    const history = Array.from({ length: 60 }, (_, i) => said(`m${i}`, 120 - i));
    const decision = await assembleContext(createTestD1(), request({ history }), 0);
    expect(decision.mode).toBe("channel");
    expect(decision.messages).toHaveLength(60);
    expect(ids(decision)[0]).toBe("m0");
  });

  it("trims by tokens, newest first, instead of by count", async () => {
    const big = "x".repeat(4_000);
    const history = Array.from({ length: 20 }, (_, i) => said(`m${i}`, 40 - i, { text: big }));
    const decision = await assembleContext(createTestD1(), request({ history }), 0);
    const live = CONTEXT_POLICY.totalTokens * CONTEXT_POLICY.liveShare;
    expect(decision.messages.length).toBeLessThan(10);
    expect(decision.messages.length).toBeGreaterThan(live / 1_100 - 2);
    expect(ids(decision).at(-1)).toBe("m19");
  });

  it("ends the live conversation at a long silence, keeping the newest few", async () => {
    const old = Array.from({ length: 5 }, (_, i) => said(`old${i}`, 24 * 60 + 10 - i));
    const recent = Array.from({ length: 8 }, (_, i) => said(`new${i}`, 30 - i));
    const decision = await assembleContext(
      createTestD1(),
      request({ history: [...old, ...recent] }),
      0,
    );
    expect(ids(decision)).toEqual(recent.map((m) => m.id));
  });

  it("keeps the newest messages even when the whole conversation is old", async () => {
    const history = Array.from({ length: 10 }, (_, i) => said(`m${i}`, 2 * 24 * 60 - i));
    const decision = await assembleContext(createTestD1(), request({ history }), 0);
    expect(decision.messages.length).toBeGreaterThanOrEqual(CONTEXT_POLICY.minLiveMessages);
    expect(ids(decision).at(-1)).toBe("m9");
  });

  it("limits other participants' share so the user's exchange survives a chatty channel", async () => {
    const chatter = Array.from({ length: 200 }, (_, i) =>
      said(`c${i}`, 300 - i, { authorId: "u2", authorName: "Bob", text: "y".repeat(400) }),
    );
    const exchange = [
      said("q1", 8),
      said("a1", 7, { authorId: "bot", authorName: "Bot", isBot: true }),
      said("q2", 6),
    ];
    const decision = await assembleContext(
      createTestD1(),
      request({ history: [...chatter, ...exchange] }),
      0,
    );
    expect(ids(decision)).toEqual(expect.arrayContaining(["q1", "a1", "q2"]));
    const bob = decision.messages.filter((m) => m.authorId === "u2").length;
    expect(bob).toBeLessThan(200);
  });

  it("never returns anything older than the cutoff or the current message", async () => {
    const history = [said("old", 60), said("kept", 20), said("current", 0)];
    const decision = await assembleContext(createTestD1(), request({ history }), NOW - 30 * MIN);
    expect(ids(decision)).toEqual(["kept"]);
  });

  it("answers mode none with nothing to read", async () => {
    expect(await assembleContext(createTestD1(), request(), 0)).toEqual({
      mode: "none",
      messages: [],
    });
  });

  it("pins a thread's starter when its own history is long", async () => {
    const starter = said("t1", 3000, { text: "the starter" });
    const history = [
      starter,
      ...Array.from({ length: 80 }, (_, i) => said(`m${i}`, 100 - i, { text: "z".repeat(600) })),
    ];
    const decision = await assembleContext(createTestD1(), threadRequest({ history }), 0);
    expect(ids(decision)[0]).toBe("t1");
    expect(decision.mode).toBe("thread");
  });

  it("follows the reply chain through the window", async () => {
    const history = [
      said("a", 4000),
      said("b", 3990, { replyToId: "a" }),
      ...Array.from({ length: 30 }, (_, i) => said(`m${i}`, 200 - i, { text: "z".repeat(900) })),
    ];
    const decision = await assembleContext(
      createTestD1(),
      request({ history, reference: { messageId: "b", channelId: "c1", authorId: null } }),
      0,
    );
    expect(ids(decision).slice(0, 2)).toEqual(["a", "b"]);
  });

  it("reads a reply target from the index when the window no longer holds it", async () => {
    const db = createTestD1();
    await db
      .prepare(
        `INSERT INTO guild_messages (message_id, guild_id, channel_id, author_id, author_name, is_bot, content, reply_to_id, created_at, updated_at)
         VALUES ('far', 'g1', 'c1', 'u2', 'Bob', 0, 'an old answer', NULL, ?1, ?1)`,
      )
      .bind(NOW - 3 * 24 * HOUR)
      .run();
    const decision = await assembleContext(
      db,
      request({
        history: [said("m1", 5)],
        reference: { messageId: "far", channelId: "c1", authorId: null },
        publicChannelIds: ["c1"],
      }),
      0,
    );
    expect(ids(decision)).toEqual(["far", "m1"]);
    expect(decision.messages[0]?.text).toBe("an old answer");
  });

  it("does not read a reply target from a channel that is not public", async () => {
    const db = createTestD1();
    await db
      .prepare(
        `INSERT INTO guild_messages (message_id, guild_id, channel_id, author_id, author_name, is_bot, content, reply_to_id, created_at, updated_at)
         VALUES ('far', 'g1', 'secret', 'u2', 'Bob', 0, 'private', NULL, ?1, ?1)`,
      )
      .bind(NOW - HOUR)
      .run();
    const decision = await assembleContext(
      db,
      request({
        history: [said("m1", 5)],
        reference: { messageId: "far", channelId: "secret", authorId: null },
        publicChannelIds: ["c1"],
      }),
      0,
    );
    expect(ids(decision)).toEqual(["m1"]);
  });

  it("gives parent context the room the thread leaves, at most its share", async () => {
    const anchors = Array.from({ length: 60 }, (_, i) =>
      said(`p${i}`, 600 - i, { text: "p".repeat(400) }),
    );
    const short = await assembleContext(
      createTestD1(),
      threadRequest({ anchorHistory: anchors, history: [said("t", 5)] }),
      0,
    );
    const parentShort = ids(short).filter((id) => id.startsWith("p")).length;
    expect(parentShort).toBeGreaterThan(0);
    expect(parentShort * 108).toBeLessThanOrEqual(
      CONTEXT_POLICY.totalTokens * CONTEXT_POLICY.parentShare + 108,
    );

    const crowded = await assembleContext(
      createTestD1(),
      threadRequest({
        anchorHistory: anchors,
        history: Array.from({ length: 120 }, (_, i) =>
          said(`h${i}`, 100 - i, { text: "h".repeat(800) }),
        ),
      }),
      0,
    );
    expect(ids(crowded).filter((id) => id.startsWith("p")).length).toBeLessThanOrEqual(parentShort);
  });

  it("drops anchors older than the cutoff and dedups the starter", async () => {
    const decision = await assembleContext(
      createTestD1(),
      threadRequest({
        anchorHistory: [said("p1", 900), said("t1", 60)],
        history: [said("t1", 60), said("m1", 5)],
      }),
      NOW - 120 * MIN,
    );
    expect(ids(decision)).toEqual(["t1", "m1"]);
  });

  it("leaves a DM to the earlier window", async () => {
    const decision = await assembleContext(
      createTestD1(),
      request({
        scopeId: "dm",
        containerId: "discord:@me:9",
        channelId: "9",
        history: [said("a", 5), said("b", 4, { authorId: "intruder" })],
      }),
      0,
    );
    expect(ids(decision)).toEqual(["a"]);
  });
});
