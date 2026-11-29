export const sessionInteractionDomainOperations = Object.freeze({
  readSessionInterruptTarget: { method: "readSessionInterruptTarget", kind: "read" },
  claimSessionUserInput: { method: "claimSessionUserInput", kind: "write" },
  settleSessionUserInput: { method: "settleSessionUserInput", kind: "write" }
});
