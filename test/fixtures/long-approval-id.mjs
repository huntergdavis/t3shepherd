// Match the pinned Claude allocator: encode the already structured provider-turn
// ID as a component of the runtime-request ID, then append the native ID and UUID.
const joinId = (prefix, ...parts) => [prefix, ...parts.map(encodeURIComponent)].join(":");
const nativeTurn = "turn:thread:delegated-task:" + "poolrad/fixture/agent:".repeat(15) + ":ordinal:7";
const providerTurn = joinId("provider-turn", "provider", "claude", "native-turn", nativeTurn);
export const longApprovalId = (suffix = "1") => joinId("runtime-request",
  "provider", "claude", "provider-turn", providerTurn, "native-request",
  "control:request:fixture:read", "00000000-0000-4000-8000-00000000000" + suffix);
