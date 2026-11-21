export const observationOperations = Object.freeze({
  configuration: "read", ingestProviderEvent: "write", flush: "write",
  summary: "read", latestSummary: "read", timeline: "read", spans: "read",
  correlations: "read", executions: "read", executionReceipt: "read",
  executionReceiptForTurn: "read", terminalObservation: "read", export: "read", exportReceipt: "read"
});
