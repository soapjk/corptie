// Data-only manifest: the main facade never imports the database handlers.
export const providerSessionLifecycleDomainOperations = Object.freeze(Object.fromEntries([
  "readSessionExecutionContext", "readSessionTransitionContext", "readSessionTurnChangesContext"
].map(method => [method, Object.freeze({ method, kind: "read", handler: "providerSessionLifecycle" })])));
