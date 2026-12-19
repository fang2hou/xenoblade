import type { DiscordAttachment } from "@xenoblade/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { inlineImageAttachments, MAX_INLINE_IMAGE_BYTES } from "../src/image-inline";

const SIGNED = "?ex=abc&is=def&hm=secret";

function image(id: string, size = 3): DiscordAttachment {
  return {
    id,
    url: `https://cdn.discordapp.com/attachments/1/${id}/a.png${SIGNED}`,
    contentType: "image/png",
    size,
  };
}

function logged(): string {
  return vi
    .mocked(console.log)
    .mock.calls.map((call) => String(call[0]))
    .join("\n");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("inlineImageAttachments", () => {
  it("attaches the downloaded bytes as base64 to each image, leaving other files alone", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([0, 1, 2])));
    const audio: DiscordAttachment = {
      id: "v",
      url: "https://cdn.discordapp.com/v.ogg",
      contentType: "audio/ogg",
      size: 5,
    };

    const result = await inlineImageAttachments([image("1"), audio], fetchImpl);

    expect(result).toEqual([{ ...image("1"), data: "AAEC" }, audio]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps only the URL of an image over the size cap, without downloading it", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([0])));
    const big = image("2", MAX_INLINE_IMAGE_BYTES + 1);

    expect(await inlineImageAttachments([big], fetchImpl)).toEqual([big]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("downloads at most four images", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([7])));
    const result = await inlineImageAttachments(
      ["1", "2", "3", "4", "5"].map((id) => image(id)),
      fetchImpl,
    );
    expect(result.filter((a) => a.data !== undefined)).toHaveLength(4);
    expect(result[4]?.data).toBeUndefined();
  });

  it("logs a failed download by status only, never the signed URL", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("gone", { status: 404 }));

    const result = await inlineImageAttachments([image("3")], fetchImpl);

    expect(result).toEqual([image("3")]);
    expect(logged()).toContain('"status":404');
    expect(logged()).not.toContain("secret");
    expect(logged()).not.toContain("cdn.discordapp.com");
  });
});
