export const sessionInteractionDomainOperations = Object.freeze({
  readSessionInterruptTurn: { method: "readSessionInterruptTurn", kind: "read" },
  claimSessionUserInput: { method: "claimSessionUserInput", kind: "write" },
  settleSessionUserInput: { method: "settleSessionUserInput", kind: "write" }
});
