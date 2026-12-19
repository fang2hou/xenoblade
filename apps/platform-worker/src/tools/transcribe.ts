import type { ToolSet } from "ai";
import type { UsageMeter } from "@xenoblade/ai";
import type { DiscordAttachment, GenerationRequest } from "@xenoblade/contracts";
import { z } from "zod";

import {
  isAudioAttachment,
  transcribeAttachment,
  type TranscriptScope,
  type TranscribeContext,
} from "../transcription";
import { canRequestReadChannel } from "../source-scope";
import { defineTool, shortText } from "./define";

/** Transcriptions one generation's model may request through the tool. */
const MAX_TOOL_TRANSCRIPTIONS = 3;

const TOOL_DEADLINE_MS = 40_000;

const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  webm: "audio/webm",
  flac: "audio/flac",
  aac: "audio/aac",
};

const MESSAGE_LINK =
  /^https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/([^/]+)\/(\d+)\/(\d+)\/?$/;
const CDN_ATTACHMENT =
  /^https?:\/\/(?:cdn|media)\.discordapp\.(?:com|net)\/attachments\/(\d+)\/(\d+)\/([^/?#]+)/;
const SNOWFLAKE = /^\d{15,25}$/;

export interface TranscribeToolContext {
  env: Env;
  req: GenerationRequest;
  scope: TranscriptScope;
  meter: UsageMeter;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

export type TranscribeOutput =
  | { transcripts: Array<{ source: string; transcript: string }>; error?: undefined }
  | { transcripts: null; error: string };

/**
 * Whether the conversation this request runs in may read audio posted in
 * `channelId`: its own channel or a public one, and either way a channel the
 * reply's source policy admits.
 */
function isReadableChannel(req: GenerationRequest, channelId: string): boolean {
  if (channelId === req.channelId || channelId === req.parentChannelId) return true;
  if (req.scopeId === "dm" || req.publicChannelIds?.includes(channelId) !== true) return false;
  return canRequestReadChannel(req, channelId);
}

function extensionType(name: string): string | undefined {
  const extension = name.split("?")[0]?.split(".").at(-1)?.toLowerCase();
  return extension === undefined ? undefined : EXTENSION_TYPES[extension];
}

/** The audio attachments of a message in this request's history or anchor windows. */
function windowAudio(req: GenerationRequest, messageId: string): DiscordAttachment[] {
  const message = [...req.history, ...(req.anchorHistory ?? [])].find(
    (entry) => entry.id === messageId,
  );
  return message?.audioAttachments ?? [];
}

export function createTranscribeTool(ctx: TranscribeToolContext): ToolSet {
  const { env, req } = ctx;
  let used = 0;

  const resolve = (
    target: string,
  ): { attachments: DiscordAttachment[]; scope: TranscriptScope } | { error: string } => {
    const link = MESSAGE_LINK.exec(target);
    const messageId = link?.[3] ?? (SNOWFLAKE.test(target) ? target : undefined);
    if (messageId !== undefined) {
      if (link !== null) {
        const [, guildId, channelId] = link;
        const sameGuild = req.scopeId === "dm" ? guildId === "@me" : guildId === req.scopeId;
        if (!sameGuild || channelId === undefined || !isReadableChannel(req, channelId)) {
          return { error: "forbidden" };
        }
      }
      const attachments = windowAudio(req, messageId).filter(isAudioAttachment);
      return attachments.length === 0
        ? { error: "no_audio_found" }
        : { attachments, scope: ctx.scope };
    }

    const cdn = CDN_ATTACHMENT.exec(target);
    const type = extensionType(cdn?.[3] ?? new URL(target).pathname);
    if (type === undefined) return { error: "unsupported" };
    if (cdn !== null) {
      const [, channelId, attachmentId, name] = cdn;
      if (channelId === undefined || attachmentId === undefined) return { error: "forbidden" };
      if (!isReadableChannel(req, channelId)) return { error: "forbidden" };
      return {
        attachments: [{ id: attachmentId, url: target, contentType: type, size: 0, name }],
        scope: ctx.scope,
      };
    }
    // Any other public URL: fetched through the SSRF gate, never cached.
    return {
      attachments: [{ id: "url", url: target, contentType: type, size: 0 }],
      scope: { ...ctx.scope, persist: false },
    };
  };

  return {
    transcribe_audio: defineTool({
      name: "transcribe_audio",
      description:
        "Transcribe audio to text: a voice message or audio file. Pass a Discord message link or message ID " +
        "(from this conversation's recent messages) or an audio file URL (a Discord attachment link from a channel " +
        "you can read, or a public audio URL). Voice messages and audio attached to the current conversation are " +
        "already transcribed for you in `[voice message, transcript: ...]` markers — use this only for audio " +
        "you are pointed at. Transcripts are speech-to-text and may contain errors.",
      input: z.object({
        target: shortText(2_000).describe("Discord message link, message ID, or audio file URL"),
      }),
      fail: (code): TranscribeOutput => ({
        transcripts: null,
        error: code === "invalid_input" ? "invalid_input" : "transcribe_failed",
      }),
      execute: async ({ target }): Promise<TranscribeOutput> => {
        if (used >= MAX_TOOL_TRANSCRIPTIONS) return { transcripts: null, error: "limit_reached" };
        let resolved: ReturnType<typeof resolve>;
        try {
          resolved = resolve(target.trim());
        } catch {
          return { transcripts: null, error: "invalid_target" };
        }
        if ("error" in resolved) return { transcripts: null, error: resolved.error };
        used += 1;

        const now = ctx.now?.() ?? Date.now();
        const transcribeCtx: TranscribeContext = {
          env,
          scope: resolved.scope,
          meter: ctx.meter,
          deadlineAt: now + TOOL_DEADLINE_MS,
          now,
          ...(ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl }),
        };
        const transcripts: Array<{ source: string; transcript: string }> = [];
        let failure: string | undefined;
        for (const attachment of resolved.attachments.slice(0, 3)) {
          const outcome = await transcribeAttachment(transcribeCtx, attachment);
          if (outcome.status === "ok") {
            transcripts.push({
              source: attachment.name ?? (attachment.voice === true ? "voice message" : "audio"),
              transcript: outcome.text,
            });
          } else {
            failure ??= outcome.reason;
          }
        }
        if (transcripts.length === 0) return { transcripts: null, error: failure ?? "failed" };
        return { transcripts };
      },
    }),
  };
}
