import { generateText } from "ai";
import type { Tool } from "ai";

import {
  createModel,
  getModelChain,
  resolveMaxOutputTokens,
  runChain,
  type SessionId,
} from "@xenoblade/ai";

import { z } from "zod";

import { defineTool } from "./define";
import { isUrlSafe } from "./ssrf";

/** Content longer than this is compressed via the summarization model. */
const READ_URL_CONTENT_THRESHOLD = 2000;

/** Maximum characters of raw page text kept before compression/truncation. */
const READ_URL_MAX_CONTENT = 8000;

/** Output token budget for compressing long web pages (includes thinking tokens). */
const READ_URL_SUMMARY_MAX_OUTPUT_TOKENS = 40_960;

/**
 * Strip HTML to readable text: remove script/style/nav boilerplate, drop all
 * tags, decode common entities, and collapse whitespace.
 */
function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<nav[\s\S]*?<\/nav>/gi, "")
    .replace(/<header[\s\S]*?<\/header>/gi, "")
    .replace(/<footer[\s\S]*?<\/footer>/gi, "")
    .replace(/<aside[\s\S]*?<\/aside>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Create the `read_url` tool: fetch a web page, strip it to text, and compress
 * long content (> 2000 chars) via the summarization model so the context
 * window stays lean.
 *
 * SSRF-unsafe URLs are rejected before any network call. All failures return a
 * structured error — the tool never throws.
 */
interface ReadUrlOutput {
  content: string | null;
  sourceUrl?: string;
  originalLength?: number;
  compressed?: boolean;
  error?: string;
}

/** The host of a URL for logs: a full URL can carry a private path or token. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}

/** Total budget for compressing one page across the summarization chain. */
const READ_URL_COMPRESS_DEADLINE_MS = 30_000;

export function createReadUrlTool(env: Env, sessionId: SessionId): Tool {
  return defineTool({
    name: "read_url",
    description:
      "Read the text content of a web page at a given URL. " +
      "Use this to get details from a specific page found via web_search. " +
      "Long pages are automatically summarized to key facts.",
    input: z.object({ url: z.string().describe("The full HTTP(S) URL to read.") }),
    fail: (code): ReadUrlOutput => ({
      content: null,
      error: code === "invalid_input" ? "invalid_input" : "read_failed",
    }),
    execute: async ({ url }): Promise<ReadUrlOutput> => {
      // SSRF gate — reject before any network call.
      if (!isUrlSafe(url)) {
        return { content: null, error: "blocked" };
      }

      // Fetch + strip.
      let raw: string;
      try {
        const response = await fetch(url, {
          headers: { Accept: "text/html, text/plain, */*" },
          redirect: "follow",
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) {
          return {
            content: null,
            sourceUrl: url,
            originalLength: 0,
            compressed: false,
            error: `HTTP ${response.status}`,
          };
        }
        raw = stripHtml(await response.text());
      } catch (error) {
        console.log(
          JSON.stringify({
            event: "read_url_fetch_error",
            host: hostOf(url),
            error: error instanceof Error ? error.name : typeof error,
          }),
        );
        return {
          content: null,
          sourceUrl: url,
          originalLength: 0,
          compressed: false,
          error: "Fetch failed",
        };
      }

      const originalLength = raw.length;
      const truncated = raw.slice(0, READ_URL_MAX_CONTENT);

      // Compress long content via the summarization model.
      if (truncated.length > READ_URL_CONTENT_THRESHOLD) {
        try {
          const { value: summary } = await runChain({
            chain: getModelChain(env, "summarization"),
            deadlineAt: Date.now() + READ_URL_COMPRESS_DEADLINE_MS,
            minAttemptMs: 1_000,
            deadlineError: () => new Error("compression deadline"),
            attempt: ({ config, remainingMs }) =>
              generateText({
                model: createModel(env, config, sessionId),
                prompt:
                  "Extract key facts from this page. Preserve numbers, dates, names. " +
                  "Remove ads/navigation. Output markdown.\n\n" +
                  truncated,
                maxOutputTokens: resolveMaxOutputTokens(config, READ_URL_SUMMARY_MAX_OUTPUT_TOKENS),
                maxRetries: 0,
                timeout: remainingMs,
              }),
          });
          if (summary.text.trim()) {
            return {
              content: summary.text.trim(),
              sourceUrl: url,
              originalLength,
              compressed: true,
            };
          }
        } catch (error) {
          console.log(
            JSON.stringify({
              event: "read_url_compress_error",
              host: hostOf(url),
              error: error instanceof Error ? error.name : typeof error,
            }),
          );
          // Fall through — return raw truncated content.
        }
      }

      return {
        content: truncated,
        sourceUrl: url,
        originalLength,
        compressed: false,
      };
    },
  });
}
