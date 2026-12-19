import type { SessionId } from "@xenoblade/ai";

/** A well-formed session id for tests that build tools or models directly. */
export const TEST_SESSION_ID = `xb_${"A".repeat(22)}` as SessionId;
