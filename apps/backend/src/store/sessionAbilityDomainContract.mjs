// Data-only catalog, safe to import on the HTTP thread. Implementations live in
// sessionAbilityDomain.mjs and execute on the central Store's existing queues.
export const sessionAbilityDomainOperations = Object.freeze(Object.fromEntries([
  ["getSessionAbilities", "read"],
  ["getSessionAbilityPreferences", "read"],
  ["assertSessionCapabilities", "read"],
  ["updateSessionAbilities", "write"],
  ["activateSessionAbilityMentions", "write"]
].map(([method, kind]) => [method, Object.freeze({ method, kind, domain: "sessionAbility" })])));
