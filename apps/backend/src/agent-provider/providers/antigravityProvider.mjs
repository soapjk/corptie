import { createNativeAcpProvider } from "./nativeAcpProvider.mjs";

export const nativeAcpAgents = [
  { id: "antigravity", displayName: "Google Antigravity", executable: "agy", args: ["acp"] }
];

export function createAntigravityProvider(options = {}) {
  return createNativeAcpProvider({ ...nativeAcpAgents[0], ...options });
}
