import type { MemoryWhere } from "@xenoblade/contracts";

import { isRecord } from "./guards";
import { readableSourceChannelIds } from "./source-scope";

/** Where an entry was written: the guild or `"dm"`, and the channel — a thread's parent. */
export interface MemorySource {
  scope: string;
  channelId: string;
}

/**
 * The memory entries a channel may read, as the three binds of
 * `memoryReadableSql` (db.ts): `mode` is `"all"` where the source policy opens
 * the whole guild (its untagged legacy entries included), `"channels"` for a
 * list of channels, and `"none"` when no channel was given.
 */
export interface MemoryReadFilter {
  mode: "all" | "channels" | "none";
  scope: string | null;
  channelIds: string;
}

const READS_NOTHING: MemoryReadFilter = { mode: "none", scope: null, channelIds: "[]" };

function isId(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= 64;
}

/**
 * `where` as it came over the wire, or undefined when it is missing or
 * malformed — which reads nothing and tags nothing, so a bad body fails closed.
 */
function validWhere(where: unknown): MemoryWhere | undefined {
  if (!isRecord(where) || !isId(where.scopeId) || !isId(where.channelId)) return undefined;
  const { parentChannelId, sourceChannelIds } = where;
  if (parentChannelId != null && !isId(parentChannelId)) return undefined;
  if (sourceChannelIds !== undefined) {
    if (!Array.isArray(sourceChannelIds) || !sourceChannelIds.every(isId)) return undefined;
  }
  return {
    scopeId: where.scopeId,
    channelId: where.channelId,
    parentChannelId: parentChannelId ?? null,
    ...(sourceChannelIds === undefined ? {} : { sourceChannelIds }),
  };
}

/** The tag a write made in `where` carries; null leaves the entry untagged. */
export function memorySourceOf(input: MemoryWhere | undefined): MemorySource | null {
  const where = validWhere(input);
  if (where === undefined) return null;
  return { scope: where.scopeId, channelId: where.parentChannelId ?? where.channelId };
}

/**
 * The entries a reply or command in `where` may read, by the same source
 * policy as every other read (ADR-020). An untagged entry is readable only
 * where the policy opens the whole guild.
 */
export function memoryReadFilter(input: MemoryWhere | undefined): MemoryReadFilter {
  const where = validWhere(input);
  if (where === undefined) return READS_NOTHING;
  const readable = readableSourceChannelIds(where);
  return readable === undefined
    ? { mode: "all", scope: where.scopeId, channelIds: "[]" }
    : { mode: "channels", scope: where.scopeId, channelIds: JSON.stringify(readable) };
}
