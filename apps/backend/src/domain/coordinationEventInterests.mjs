const budget = new Set([
  "AgentWorkCompleted", "AgentWorkFailed", "SessionRunCompleted", "SessionRunFailed",
  "SessionRunInterrupted"
]);
const delivery = new Set([
  "WorktreeIntegrationJobChanged", "SessionRunCompleted", "SessionRunFailed", "SessionRunInterrupted",
  "SessionCoordinationCompleted", "SessionTurnCompleted", "TurnCompleted", "AgentTurnCompleted",
  "CodexThreadCompleted", "AgentTurnFailed", "AgentWorkCompleted", "AgentWorkFailed",
  "MessageDeliveryChanged", "ArtifactChanged", "GitWorktreeChanged", "WorkspaceChanged"
]);
const coordination = new Set([
  "WorkerSessionChanged", "WorktreeIntegrationJobChanged", "GitWorktreeChanged", "WorkspaceChanged",
  "TaskBlocked", "SessionApprovalRequested", "AgentWorkDispatchBlocked", "AgentWorkCompleted",
  "AgentWorkFailed", "SessionTurnCompleted", "SessionTurnFailed", "SessionRunCompleted",
  "SessionRunFailed", "SessionRunInterrupted", "TurnCompleted", "AgentTurnCompleted",
  "AgentTurnFailed", "MessageDeliveryChanged"
]);
export const acceptsBudgetEvent = type => budget.has(type);
export const acceptsChildDeliveryEvent = type => delivery.has(type);
export const acceptsCoordinationEvent = (type, payload) => Boolean(payload?.task) || coordination.has(type);
export const acceptsChecklistEvent = (type, payload) => type.startsWith("ChildTaskDelivery") ||
  ["WorkerSessionChanged", "SessionCoordinationCompleted", "AgentWorkFailed", "AgentWorkCompleted", "VerificationBudgetChanged"].includes(type) ||
  (type === "SessionCoordinationRequestChanged" && payload?.status === "cancelled");
