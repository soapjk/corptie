export const verificationBudgetDynamicTools = [{ type: "function", name: "corptie_verification", deferLoading: false,
  description: "Run one coordinated verification batch after ALL development and test-code edits for the instruction are complete. First get the current session admission. admission.canStart is the host budget gate for a new batch. unlimited allows verification with no count limit; disabled and remaining:null indicate the cap is off. Only report an actual blocking code for the current session. budget:null means the session has no recorded runs. An executionId on get is a read-only lookup and cannot change the session balance. Budget limits are off unless the user enables them; run records one round, retrying the same executionId never re-executes. Collect failures and fix together before the next round. Native Shell is not blocked by this entry; do not claim global enforcement or bypass exhausted budgets. Each command defaults to a 120-second timeout, configurable with timeoutSeconds. A long run returns its executionId before the transport deadline. Use get with the same executionId to collect its result. Never resubmit an unknown execution. Outputs remain in ordinary tool results. Only the user can extend a budget.",
  inputSchema: { type: "object", additionalProperties: false, required: ["action"], properties: {
    action: { type: "string", enum: ["get", "run"] }, executionId: { type: "string", minLength: 1, maxLength: 512 },
    planId: { type: "string", minLength: 1, maxLength: 200,
      description: "On run, supply the checklist planId to record evidence for its eligible verification steps. Omit for a standalone check." },
    timeoutSeconds: { type: "integer", minimum: 1, maximum: 3600 },
    developmentComplete: { type: "boolean" }, commands: { type: "array", minItems: 1, maxItems: 20,
      items: { type: "object", additionalProperties: false, required: ["file", "args"], properties: {
        file: { type: "string", minLength: 1, maxLength: 4096 }, args: { type: "array", maxItems: 1000, items: { type: "string", maxLength: 16000 } }
      } } }
  }, allOf: [{ if: { properties: { action: { const: "run" } }, required: ["action"] },
    then: { required: ["executionId", "developmentComplete", "commands"] },
    else: { not: { required: ["planId"] } } }] }
}];

// Only deferred tool responses live here. The durable ledger holds execution
// identity and status, never command output. A lost response cannot start a run.
const deferred = new WeakMap();
function responseKey(context, instructionId, executionId) {
  const { logicalSessionId, providerBindingId, workerSessionId } = context.metadata;
  return JSON.stringify([logicalSessionId, providerBindingId, workerSessionId, instructionId, executionId]);
}

function keepResponse(service, key, results) {
  let entries = deferred.get(service);
  if (!entries) deferred.set(service, entries = new Map());
  const size = results.reduce((n, r) => n + Buffer.byteLength(r.stdout ?? "") + Buffer.byteLength(r.stderr ?? ""), 0);
  const maxBytes = 16 * 1024 * 1024;
  if (size > maxBytes) return;
  let total = size;
  for (const entry of entries.values()) total += entry.size;
  while (entries.size >= 16 || total > maxBytes) {
    const oldest = entries.keys().next().value;
    const entry = entries.get(oldest);
    total -= entry.size;
    clearTimeout(entry.expiry);
    entries.delete(oldest);
  }
  const expiry = setTimeout(() => entries.delete(key), 15 * 60_000);
  expiry.unref();
  entries.set(key, { size, results, expiry });
}

async function inspect(service, context, args) {
  const current = await context.revalidate();
  const state = await service.store.query("readVerificationBudgetTool", [
    { metadata: current.metadata, binding: current.binding }, args
  ]);
  if (state.executionReceipt?.status !== "found") return state;
  const { executionId, matches } = state.executionReceipt;
  const entry = deferred.get(service)?.get(responseKey(current, state.instructionId, executionId));
  if (entry) {
    await context.revalidate();
    return { ...state, results: entry.results };
  }
  if (["reserved", "running"].includes(matches[0]?.status)) {
    return { ...state, executionId, instruction: "验证仍在执行，请用原 executionId 查询结果，无需重新提交。" };
  }
  return state;
}

export async function callVerificationBudgetTool(service, input, { waitMs = 240_000 } = {}) {
  const args = input.arguments ?? {};
  if (args.action === "get") return inspect(service, input.context, args);
  if (args.action !== "run") throw Object.assign(new Error("VERIFICATION_ACTION_INVALID"), { statusCode: 400 });
  let timer, detached = false;
  const run = service.execute(input.context, args).then(result => {
    if (detached && result.results) keepResponse(service, responseKey(input.context, result.budget.instructionId, args.executionId), result.results);
    return result;
  });
  try {
    return await Promise.race([run, new Promise(resolve => {
      timer = setTimeout(() => {
        detached = true;
        resolve(inspect(service, input.context, { action: "get", executionId: args.executionId }));
      }, waitMs);
      timer.unref();
    })]);
  } finally {
    clearTimeout(timer);
  }
}
