import { memoryReadFilter, type MemoryReadFilter, type MemorySource } from "../../src/memory-scope";

/** The tag of an entry written in `channelId` of `scope` — channel c1 by default, the tests' usual channel. */
export function sourceIn(scope: string, channelId = "c1"): MemorySource {
  return { scope, channelId };
}

/** What a reply in `channelId` of `scopeId` may read — channel c1 by default. */
export function readIn(scopeId: string, channelId = "c1"): MemoryReadFilter {
  return memoryReadFilter({ scopeId, channelId });
}
