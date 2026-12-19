/**
 * Vision tool — describes an image from a URL through the vision chain
 * (DeepSeek V4.1 Flash, then the dedicated V4 Flash vision model) on the
 * Command Code Provider API.
 *
 * The generation chain's primary sees inline images natively; its text-only
 * fallback, and any model handed only a link, look at images through here.
 */
import { generateText } from "ai";
import type { ToolSet } from "ai";
import {
  createModel,
  describeFailure,
  getModelChain,
  resolveMaxOutputTokens,
  runChain,
  type SessionId,
} from "@xenoblade/ai";
import type { DiscordAttachment } from "@xenoblade/contracts";
import { z } from "zod";

import { defineTool } from "./define";

type VisionOutput =
  | { description: string; error?: undefined }
  | { description: null; error: string };

/** Output token budget for `vision_describe` (includes thinking tokens on reasoning vision models). */
const VISION_MAX_OUTPUT_TOKENS = 20_480;

/** Total budget for one image across the vision chain. */
const VISION_DEADLINE_MS = 30_000;

/**
 * The bytes the Runtime downloaded for an attachment of this turn that `url`
 * points at. Discord CDN URLs carry the attachment id as a path segment, and
 * their signed query may be stale or mangled by the time a model repeats it,
 * so the id alone decides.
 */
function inlinedImage(
  url: string,
  attachments: readonly DiscordAttachment[],
): { data: string; mediaType?: string } | undefined {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return undefined;
  }
  const segments = path.split("/");
  const match = attachments.find(
    (attachment) => attachment.data !== undefined && segments.includes(attachment.id),
  );
  if (match?.data === undefined) return undefined;
  return {
    data: match.data,
    ...(match.contentType === null ? {} : { mediaType: match.contentType }),
  };
}

export function createVisionTool(
  env: Env,
  sessionId: SessionId,
  attachments: readonly DiscordAttachment[] = [],
): ToolSet {
  return {
    vision_describe: defineTool({
      name: "vision_describe",
      description:
        "Describe or analyze an image from a URL. " +
        "Use this when a message contains an image you cannot see directly, " +
        "or when you need detailed visual analysis. " +
        "Returns a text description of the image content.",
      input: z.object({
        url: z.string().describe("The image URL to analyze"),
        question: z
          .string()
          .optional()
          .describe("Specific question about the image (default: describe everything you see)"),
      }),
      fail: (code): VisionOutput => ({
        description: null,
        error: code === "invalid_input" ? "invalid_input" : "vision_failed",
      }),
      execute: async ({ url, question }): Promise<VisionOutput> => {
        const started = Date.now();
        const inlined = inlinedImage(url, attachments);
        const image =
          inlined === undefined
            ? { image: url }
            : {
                image: inlined.data,
                ...(inlined.mediaType === undefined ? {} : { mediaType: inlined.mediaType }),
              };
        try {
          const { value: result } = await runChain({
            chain: getModelChain(env, "vision"),
            deadlineAt: started + VISION_DEADLINE_MS,
            minAttemptMs: 1_000,
            deadlineError: () => new Error("vision deadline"),
            // Metadata only: the URL and the question are request content.
            onFailure: ({ attempt, error, durationMs }) => {
              console.log(
                JSON.stringify({
                  event: "vision_attempt_failed",
                  model: attempt.config.id,
                  inlined: inlined !== undefined,
                  ...describeFailure(error),
                  durationMs,
                }),
              );
            },
            attempt: ({ config, remainingMs }) =>
              generateText({
                model: createModel(env, config, sessionId),
                messages: [
                  {
                    role: "user",
                    content: [
                      {
                        type: "text",
                        text:
                          question ??
                          "Describe this image in detail. Note any text, objects, people, scenes, charts, or code visible.",
                      },
                      { type: "image", ...image },
                    ],
                  },
                ],
                maxOutputTokens: resolveMaxOutputTokens(config, VISION_MAX_OUTPUT_TOKENS),
                maxRetries: 1,
                timeout: remainingMs,
              }),
          });
          return { description: result.text };
        } catch (error) {
          // The error text can quote the image URL or provider output: name only.
          return {
            description: null,
            error: error instanceof Error ? error.name : "vision_failed",
          };
        }
      },
    }),
  };
}
