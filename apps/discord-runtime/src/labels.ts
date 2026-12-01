import type { Guild, GuildMember } from "discord.js";
import type { HistoryMessage } from "@xenoblade/contracts";

/** Distinct uncached authors looked up per generation; the rest keep the name their message carried. */
const MAX_MEMBER_LOOKUPS = 25;
const MEMBER_LOOKUP_TIMEOUT_MS = 1_500;

type MemberSource = Pick<Guild, "members">;

/**
 * Resolve each author of a conversation to one label (ADR-017): the guild
 * nickname, else the global display name, else the username — what
 * discord.js reports as `member.displayName` — falling back to the name the
 * message itself carried when the member cannot be read. The triggering user
 * keeps the live message's own label, so one account reads the same in the
 * current turn, the history, and the thread gate. Two accounts that would
 * share a label get a short id suffix, never the triggering user.
 */
export async function resolveAuthorLabels(
  guild: MemberSource | null | undefined,
  trigger: { userId: string; label: string },
  messages: readonly HistoryMessage[],
): Promise<Map<string, string>> {
  const carried = new Map<string, string>();
  for (const message of messages) {
    if (!message.isBot && !carried.has(message.authorId)) {
      carried.set(message.authorId, message.authorName);
    }
  }
  carried.delete(trigger.userId);

  const resolved = new Map<string, string>();
  const missing: string[] = [];
  for (const [id, name] of carried) {
    const cached = guild?.members?.cache?.get(id);
    if (cached === undefined) missing.push(id);
    resolved.set(id, cached?.displayName || name);
  }

  if (guild?.members !== undefined && missing.length > 0) {
    const fetched = await fetchMembers(guild, missing.slice(0, MAX_MEMBER_LOOKUPS));
    for (const member of fetched) {
      if (member.displayName !== "") resolved.set(member.id, member.displayName);
    }
  }

  return disambiguate(resolved, trigger);
}

async function fetchMembers(guild: MemberSource, ids: string[]): Promise<GuildMember[]> {
  try {
    const fetched = await Promise.race([
      guild.members.fetch({ user: ids }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), MEMBER_LOOKUP_TIMEOUT_MS)),
    ]);
    return fetched === null ? [] : [...fetched.values()];
  } catch (error) {
    console.log(
      JSON.stringify({
        event: "member_lookup_error",
        count: ids.length,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
    return [];
  }
}

function disambiguate(
  labels: Map<string, string>,
  trigger: { userId: string; label: string },
): Map<string, string> {
  const owners = new Map<string, string[]>([[trigger.label, [trigger.userId]]]);
  for (const [id, label] of labels) owners.set(label, [...(owners.get(label) ?? []), id]);

  const result = new Map<string, string>();
  for (const [id, label] of labels) {
    const sharing = owners.get(label) ?? [];
    result.set(id, sharing.length > 1 ? `${label} #${id.slice(-4)}` : label);
  }
  result.set(trigger.userId, trigger.label);
  return result;
}

/** Stamp every human message with its author's resolved label. */
export function applyAuthorLabels(
  messages: readonly HistoryMessage[],
  labels: ReadonlyMap<string, string>,
): HistoryMessage[] {
  return messages.map((message) => {
    const label = labels.get(message.authorId);
    return label === undefined || message.isBot ? message : { ...message, authorName: label };
  });
}
