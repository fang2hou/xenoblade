import { describe, expect, it } from "vitest";
import type { GenerationRequest, HistoryMessage } from "@xenoblade/contracts";

import { truncateUserContext } from "../src/db";
import { assembleContext, isThreadContainer, resolveCutoff, threadOf } from "../src/context";
import { createTestD1 } from "./helpers/d1";

/**
 * Context membership and budgets. ADR-011 isolation invariants: DM context
 * lives under `scopeId = "dm"`, `containerId = discord:@me:<dmChannelId>`;
 * guild requests use a guild scope and container. History reaches
 * `assembleContext` only from the triggering channel itself, so these tests pin
 * the remaining invariants: DM containers are non-thread containers (channel
 * mode, user+bot filtering) and honor the reset cutoff, while a guild channel
 * carries every member's messages.
 */

function message(partial: Partial<HistoryMessage> & Pick<HistoryMessage, "id">): HistoryMessage {
  return {
    text: `text of ${partial.id}`,
    authorId: "author",
    authorName: "Author",
    isBot: false,
    createdAt: 1000,
    ...partial,
  };
}

const build = (req: GenerationRequest, cutoff: number) =>
  assembleContext(createTestD1(), req, cutoff);

function request(containerId: string, history: HistoryMessage[]): GenerationRequest {
  return {
    messageId: "current",
    containerId,
    scopeId: containerId.startsWith("discord:@me:") ? "dm" : "123",
    channelId: containerId.split(":").at(-1) ?? "",
    userId: "user-a",
    userDisplayName: "User A",
    summonKind: "dm-chat",
    content: "hello",
    history,
    reference: null,
    attachments: [],
  };
}

describe("guild channel context", () => {
  const channel = "discord:123:c1";

  it("includes every member's messages, not only the requesting user's", async () => {
    const history = [
      message({ id: "m1", authorId: "user-a", authorName: "A" }),
      message({ id: "m2", authorId: "user-b", authorName: "B" }),
      message({ id: "m3", authorId: "user-c", authorName: "C" }),
      message({ id: "m4", authorId: "bot", isBot: true }),
    ];
    const decision = await build(request(channel, history), 0);
    expect(decision.mode).toBe("channel");
    expect(decision.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
  });

  it("applies the reset cutoff to everyone's messages alike", async () => {
    const history = [
      message({ id: "old-b", authorId: "user-b", createdAt: 1000 }),
      message({ id: "new-a", authorId: "user-a", createdAt: 2000 }),
      message({ id: "new-b", authorId: "user-b", createdAt: 2100 }),
    ];
    const decision = await build(request(channel, history), 1500);
    expect(decision.messages.map((m) => m.id)).toEqual(["new-a", "new-b"]);
  });

  it("still includes other members when the requesting user has said nothing yet", async () => {
    const history = [
      message({ id: "m1", authorId: "user-b" }),
      message({ id: "m2", authorId: "user-c" }),
    ];
    const decision = await build(request(channel, history), 0);
    expect(decision.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("keeps every message of a thread", async () => {
    const history = [
      message({ id: "m1", authorId: "user-b" }),
      message({ id: "m2", authorId: "user-a" }),
    ];
    const decision = await build(request("discord:123:c1:t1", history), 0);
    expect(decision.mode).toBe("thread");
    expect(decision.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("degrades to no context when only the current message survives", async () => {
    const history = [
      message({ id: "old", authorId: "user-b", createdAt: 1000 }),
      message({ id: "current", authorId: "user-a", createdAt: 2000 }),
    ];
    expect(await build(request(channel, history), 1500)).toEqual({ mode: "none", messages: [] });
  });
});

describe("anchor history (a thread started from a channel discussion)", () => {
  const thread = "discord:123:c1:t1";

  function anchor(id: string, createdAt = 1000): HistoryMessage {
    return message({ id, authorId: "user-b", createdAt });
  }

  /** A thread's first turn: the mention is its starter, so it sits in both lists. */
  function startedRequest(
    anchorHistory: HistoryMessage[],
    history: HistoryMessage[] = [],
  ): GenerationRequest {
    return { ...request(thread, history), messageId: "mention", anchorHistory };
  }

  const anchors = [anchor("a1"), anchor("a2"), anchor("mention")];

  it("reads the parent channel's discussion ahead of the thread's own history", async () => {
    const decision = await build(startedRequest(anchors), 0);

    expect(decision.mode).toBe("thread");
    expect(decision.messages.map((m) => m.id)).toEqual(["a1", "a2"]);
  });

  it("shows a message present in both lists once, where it was said", async () => {
    const decision = await build(startedRequest(anchors, [anchor("mention"), anchor("h1")]), 0);

    expect(decision.messages.map((m) => m.id)).toEqual(["a1", "a2", "h1"]);
  });

  it("applies the reset cutoff to the anchors like to any other message", async () => {
    const decision = await build(startedRequest([anchor("a1", 1000), anchor("a2", 2000)]), 1500);

    expect(decision.messages.map((m) => m.id)).toEqual(["a2"]);
  });

  it("answers from the anchors alone when the thread is new", async () => {
    const decision = await build(startedRequest(anchors), 0);

    expect(decision.messages).toHaveLength(2);
    expect(await build(startedRequest([]), 0)).toEqual({ mode: "none", messages: [] });
  });

  it("keeps a DM to the requesting user's and the bot's anchors, as with its history", async () => {
    const req: GenerationRequest = {
      ...request("discord:@me:999888", []),
      anchorHistory: [
        anchor("theirs", 1000),
        message({ id: "mine", authorId: "user-a", createdAt: 1100 }),
        message({ id: "bots", authorId: "bot", isBot: true, createdAt: 1200 }),
      ],
    };

    const decision = await build(req, 0);

    expect(decision.messages.map((m) => m.id)).toEqual(["mine", "bots"]);
  });
});

describe("threadOf", () => {
  const thread: GenerationRequest = {
    ...request("123", []),
    containerId: "discord:123:c1:t1",
    channelId: "t1",
    parentChannelId: "c1",
  };

  it("names the thread and its parent channel for a thread request", async () => {
    expect(threadOf(thread)).toEqual({ threadId: "t1", parentChannelId: "c1" });
  });

  it("answers null for a channel, for a thread without a parent, and always for a DM", async () => {
    expect(threadOf(request("123", []))).toBeNull();
    expect(threadOf({ ...thread, parentChannelId: null })).toBeNull();
    expect(threadOf({ ...thread, parentChannelId: undefined })).toBeNull();
    expect(threadOf({ ...thread, scopeId: "dm", containerId: "discord:@me:t1" })).toBeNull();
  });
});

describe("DM container keying (ADR-011 §3)", () => {
  it("a DM container is never treated as a thread", async () => {
    expect(isThreadContainer("discord:@me:999888")).toBe(false);
    expect(isThreadContainer("discord:111:222:333")).toBe(true);
  });

  it("DM context keeps only the requesting user's and bot messages", async () => {
    const history = [
      message({ id: "m1", authorId: "user-a", createdAt: 1000 }),
      message({ id: "m2", authorId: "intruder", createdAt: 1100 }),
      message({ id: "m3", authorId: "bot", isBot: true, createdAt: 1200 }),
    ];
    const decision = await build(request("discord:@me:999888", history), 0);
    expect(decision.mode).toBe("channel");
    expect(decision.messages.map((m) => m.id)).toEqual(["m1", "m3"]);
  });

  it("DM context honors the reset cutoff", async () => {
    const history = [
      message({ id: "old", authorId: "user-a", createdAt: 1000 }),
      message({ id: "new", authorId: "user-a", createdAt: 2000 }),
    ];
    const decision = await build(request("discord:@me:999888", history), 1500);
    expect(decision.messages.map((m) => m.id)).toEqual(["new"]);
  });

  it("the current message is never part of its own context", async () => {
    const history = [message({ id: "current", authorId: "user-a", createdAt: 1000 })];
    const decision = await build(request("discord:@me:999888", history), 0);
    expect(decision.mode).toBe("none");
    expect(decision.messages).toEqual([]);
  });
});

describe("resolveCutoff", () => {
  const key = (containerId: string) => ({ scopeId: "g1", containerId, userId: "user-a" });
  const threadRequest = (): GenerationRequest => ({
    ...request("discord:g1:c1:t1", []),
    scopeId: "g1",
    channelId: "t1",
    parentChannelId: "c1",
    summonKind: "thread-chat",
  });

  it("is the container's own watermark outside a thread", async () => {
    const db = createTestD1();
    const { truncatedAt } = await truncateUserContext(db, key("discord:g1:c1"));
    const channel: GenerationRequest = { ...request("discord:g1:c1", []), scopeId: "g1" };
    expect(await resolveCutoff(db, channel)).toBe(truncatedAt);
    await truncateUserContext(db, key("discord:g1:c2"));
    expect(await resolveCutoff(db, channel)).toBe(truncatedAt);
  });

  it("takes the later of the thread's and its parent's watermark", async () => {
    const db = createTestD1();
    expect(await resolveCutoff(db, threadRequest())).toBe(0);
    const parent = await truncateUserContext(db, key("discord:g1:c1"));
    expect(await resolveCutoff(db, threadRequest())).toBe(parent.truncatedAt);
    await new Promise((resolve) => setTimeout(resolve, 3));
    const thread = await truncateUserContext(db, key("discord:g1:c1:t1"));
    expect(await resolveCutoff(db, threadRequest())).toBe(thread.truncatedAt);
  });

  it("does not let a thread's truncation move its parent's own cutoff", async () => {
    const db = createTestD1();
    await truncateUserContext(db, key("discord:g1:c1:t1"));
    const channel: GenerationRequest = { ...request("discord:g1:c1", []), scopeId: "g1" };
    expect(await resolveCutoff(db, channel)).toBe(0);
  });
});
