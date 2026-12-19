import type { DiscordAttachment } from "@xenoblade/contracts";

/** Images the Worker hands to the model; later ones are never sent, so never downloaded. */
export const MAX_INLINE_IMAGES = 4;
/** Largest single image carried inline. */
export const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;
/**
 * Most image bytes one request carries. Base64 grows them by a third, and the
 * model request (32 MiB cap on Command Code) also carries the conversation.
 */
export const MAX_INLINE_TOTAL_BYTES = 16 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10_000;

function isImage(attachment: DiscordAttachment): boolean {
  return attachment.contentType?.startsWith("image/") ?? false;
}

/**
 * Download the turn's image attachments while their signed CDN URLs are
 * fresh and attach the bytes as base64, so neither the Worker nor the model
 * provider has to fetch a Discord URL later. An image that is too large or
 * fails to download keeps only its URL. Logs status codes and sizes only.
 */
export async function inlineImageAttachments(
  attachments: readonly DiscordAttachment[],
  fetchImpl: typeof fetch = fetch,
): Promise<DiscordAttachment[]> {
  const candidates = attachments
    .filter((attachment) => isImage(attachment) && attachment.data === undefined)
    .slice(0, MAX_INLINE_IMAGES);
  let budget = MAX_INLINE_TOTAL_BYTES;
  const chosen = new Set<DiscordAttachment>();
  for (const attachment of candidates) {
    if (attachment.size > MAX_INLINE_IMAGE_BYTES || attachment.size > budget) continue;
    budget -= attachment.size;
    chosen.add(attachment);
  }
  if (chosen.size === 0) return [...attachments];

  const downloaded = new Map<DiscordAttachment, string>();
  await Promise.all(
    [...chosen].map(async (attachment) => {
      const data = await download(attachment, fetchImpl);
      if (data !== null) downloaded.set(attachment, data);
    }),
  );
  console.log(
    JSON.stringify({
      event: "images_inlined",
      requested: chosen.size,
      inlined: downloaded.size,
    }),
  );
  return attachments.map((attachment) => {
    const data = downloaded.get(attachment);
    return data === undefined ? attachment : { ...attachment, data };
  });
}

async function download(
  attachment: DiscordAttachment,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  try {
    const response = await fetchImpl(attachment.url, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      console.log(
        JSON.stringify({
          event: "image_inline_failed",
          attachmentId: attachment.id,
          status: response.status,
        }),
      );
      return null;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
      console.log(
        JSON.stringify({
          event: "image_inline_failed",
          attachmentId: attachment.id,
          reason: "too_large",
          bytes: bytes.byteLength,
        }),
      );
      return null;
    }
    return Buffer.from(bytes).toString("base64");
  } catch (error) {
    console.log(
      JSON.stringify({
        event: "image_inline_failed",
        attachmentId: attachment.id,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
    return null;
  }
}
