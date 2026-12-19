import { PermissionFlagsBits, type Client, type Message } from "discord.js";
import type { DiscordAttachment } from "@xenoblade/contracts";

import { isVoiceMessage, toWireAttachment } from "./history";
import { canReplyRead, replyChannelOf, type ChannelLookup } from "./source-scope";

/** Message links followed per turn. */
const MAX_LINKS = 2;

const MESSAGE_LINK =
  /https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/g;

/**
 * Audio attachments of the messages a guild message links to ("listen to the
 * voice at <link>"), for the Worker to transcribe with the message's own.
 *
 * A link counts only when it points into the same guild, at a channel both the
 * author and the bot can read — so linking never shows the bot anything the
 * author could not open themselves — and that the source policy lets the
 * message's channel read, so nothing private to a narrower audience surfaces
 * where a wider one reads the reply. Never throws; a link that cannot be read
 * is skipped, and the Worker tells the model it is not accessible.
 */
export async function fetchLinkedAudio(
  message: Message,
  client: Client,
): Promise<DiscordAttachment[]> {
  const guild = message.guild;
  if (guild === null || message.content === "") return [];

  const links = [...message.content.matchAll(MESSAGE_LINK)]
    .filter((match) => match[1] === guild.id)
    .slice(0, MAX_LINKS);
  const found: DiscordAttachment[] = [];
  for (const match of links) {
    const [, , channelId, messageId] = match;
    if (channelId === undefined || messageId === undefined) continue;
    try {
      const channel = await client.channels.fetch(channelId);
      if (channel === null || !channel.isTextBased() || channel.isDMBased()) continue;
      const lookup: ChannelLookup = (id) => guild.channels.cache.get(id);
      if (
        !canReplyRead(replyChannelOf(message.channel, guild.id), channel.guildId, channel, lookup)
      ) {
        console.log(
          JSON.stringify({ event: "linked_audio_out_of_scope", messageId: message.id, channelId }),
        );
        continue;
      }
      const botId = client.user?.id;
      const readable =
        message.member !== null &&
        channel
          .permissionsFor(message.member)
          ?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]) ===
          true &&
        botId !== undefined &&
        channel.permissionsFor(botId)?.has(PermissionFlagsBits.ViewChannel) === true;
      if (!readable) continue;
      const linked = await channel.messages.fetch(messageId);
      const voice = isVoiceMessage(linked);
      for (const attachment of linked.attachments.values()) {
        if (attachment.contentType?.startsWith("audio/") === true) {
          found.push(toWireAttachment(attachment, voice));
        }
      }
    } catch (error) {
      console.log(
        JSON.stringify({
          event: "linked_audio_error",
          messageId: message.id,
          error: error instanceof Error ? error.name : typeof error,
        }),
      );
    }
  }
  return found;
}
