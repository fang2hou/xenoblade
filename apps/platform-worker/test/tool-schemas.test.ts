import { asSchema } from "ai";
import type { ToolSet } from "ai";
import { describe, expect, it } from "vitest";
import type { GenerationRequest } from "@xenoblade/contracts";

import { createAdminTools } from "../src/tools/admin-tools";
import { createFirstPartyTools } from "../src/tools";
import { createTestD1 } from "./helpers/d1";
import { TEST_SESSION_ID } from "./helpers/session";

function request(): GenerationRequest {
  return {
    messageId: "m1",
    containerId: "discord:g1:t1",
    scopeId: "g1",
    channelId: "t1",
    parentChannelId: "c1",
    userId: "u1",
    userDisplayName: "User",
    summonKind: "user-mention",
    content: "hello",
    history: [],
    reference: null,
    attachments: [],
  };
}

async function schemasOf(tools: ToolSet) {
  const out: Record<string, { description: string | undefined; schema: unknown }> = {};
  for (const name of Object.keys(tools).sort()) {
    const tool = tools[name];
    out[name] = {
      description: typeof tool?.description === "string" ? tool.description : undefined,
      schema: await asSchema(tool?.inputSchema).jsonSchema,
    };
  }
  return out;
}

describe("first-party tool schemas", () => {
  it("match the recorded schemas and descriptions the model sees", async () => {
    const env = { DB: createTestD1() } as Env;
    const tools = createFirstPartyTools(env, request(), 0, TEST_SESSION_ID);
    expect(await schemasOf(tools)).toMatchSnapshot();
  });
});

describe("admin tool schemas", () => {
  it("match the recorded schemas and descriptions the model sees", async () => {
    const tools = createAdminTools({
      config: { guildId: "123456789012345678", ownerUserId: "223456789012345678" },
      protectedChannelIds: [],
      readResults: [],
    });
    expect(await schemasOf(tools)).toMatchSnapshot();
  });
});
