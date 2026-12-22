function tool(name, description, properties, required = []) {
  return Object.freeze({
    type: "function",
    name,
    executionEffect: "read",
    description,
    deferLoading: false,
    inputSchema: { type: "object", properties, required, additionalProperties: false }
  });
}

const snapshotId = { type: "string", minLength: 1, maxLength: 128, description: "Persisted RepositorySourceSnapshotReceipt receiptId from corptie_project_code_snapshot." };
export const PROJECT_CODE_MODEL_RECOMMENDATION_ENABLED = true;

export const projectCodeDynamicTools = Object.freeze([
  tool(
    "corptie_project_code_snapshot",
    "Create a source Snapshot only when a persisted snapshot of this Worker Session's bound Worktree is required. Ordinary search and reads need no explicit snapshot.",
    {}
  ),
  tool(
    "corptie_project_code_search",
    "Prefer Provider-native search for ordinary code navigation. Use indexed search only when native search is unavailable or insufficient, or semantic or snapshot search is required.",
    {
      snapshot_receipt_id: snapshotId,
      snapshot_policy: { type: "string", enum: ["reuse_current", "require_exact", "create_new"], description: "Defaults to reuse_current; require_exact requires snapshot_receipt_id." },
      response_detail: { type: "string", enum: ["compact", "full"], description: "Defaults to compact. Use full only for diagnostics and audit." },
      query: { type: "string", minLength: 1, maxLength: 500 },
      mode: { type: "string", enum: ["auto", "exact", "files", "symbols", "semantic"] },
      paths: { type: "array", maxItems: 100, description: "Snapshot-contained source files or directories used as search scopes.", items: { type: "string", minLength: 1 } },
      languages: { type: "array", maxItems: 32, items: { type: "string", minLength: 1 } },
      kinds: { type: "array", maxItems: 32, items: { type: "string", minLength: 1 } },
      toolset_validation_receipt_id: {
        type: "string",
        pattern: "^toolset_validation_receipt:[A-Za-z0-9_-]+$",
        description: "Authoritative ToolsetValidationReceipt v3 id required only for L3 semantic execution."
      },
      limit: { type: "integer", minimum: 1, maximum: 50 },
      min_results: { type: "integer", minimum: 1, maximum: 20 },
      timeout_ms: { type: "integer", minimum: 250, maximum: 10000 }
    },
    ["query"]
  ),
  tool(
    "corptie_project_code_read",
    "Prefer Provider-native file reads for current files. Use this bounded read only when native reads are unavailable or insufficient, for an exact snapshot (snapshot_receipt_id), or for an authorized peer's current Worktree (target_session_id without snapshot_receipt_id).",
    {
      target_session_id: { type: "string", minLength: 1, description: "Logical Session owning the target worktree." },
      snapshot_receipt_id: snapshotId,
      snapshot_policy: { type: "string", enum: ["reuse_current", "require_exact", "create_new"] },
      path: { type: "string", minLength: 1 },
      start_line: { type: "integer", minimum: 1 },
      line_count: { type: "integer", minimum: 1, maximum: 2000 },
      max_bytes: { type: "integer", minimum: 1, maximum: 65536 },
      max_scan_bytes: { type: "integer", minimum: 1, maximum: 67108864 }
    },
    ["path"]
  ),
  tool(
    "corptie_project_code_receipt_get",
    "Get one full persisted project-code receipt after re-authorizing it for the current Worker Session.",
    { receipt_id: { type: "string", minLength: 1, maxLength: 128 } },
    ["receipt_id"]
  )
]);

export function createProjectCodeHostNamespace(options = {}) {
  if (typeof options.getService !== "function") {
    throw new TypeError("Project-code Host namespace requires getService().");
  }
  const authorize = ({ tool, metadata }) => Boolean(metadata?.logicalSessionId)
    && (tool === "corptie_project_code_read"
      || Boolean(metadata.sessionKind === "worker" && metadata.workerSessionId && metadata.projectId));
  return Object.freeze({
    id: "project-code",
    tools: projectCodeDynamicTools,
    authorizeDiscover: authorize, authorize,
    execute: (input) => callProjectCodeDynamicTool(options.getService(), input)
  });
}

export async function callProjectCodeDynamicTool(service, input = {}) {
  if (!service) throw coded("PROJECT_CODE_SEARCH_UNAVAILABLE", "Project-code search service is unavailable.");
  const logicalSessionId = input.metadata?.logicalSessionId;
  const args = input.arguments ?? {};
  if (input.tool === "corptie_project_code_snapshot") {
    return service.createSnapshot({ logicalSessionId, signal: input.signal });
  }
  if (input.tool === "corptie_project_code_search") {
    return service.search({
      logicalSessionId,
      snapshotReceiptId: args.snapshot_receipt_id,
      snapshotPolicy: args.snapshot_policy,
      responseDetail: args.response_detail,
      query: args.query,
      mode: args.mode,
      paths: args.paths,
      languages: args.languages,
      kinds: args.kinds,
      limit: args.limit,
      minResults: args.min_results,
      timeoutMs: args.timeout_ms,
      toolsetValidationReceiptId: args.toolset_validation_receipt_id,
      toolsetRequired: args.mode === "semantic",
      signal: input.signal
    });
  }
  if (input.tool === "corptie_project_code_receipt_get") {
    return service.getReceipt({ logicalSessionId, receiptId: args.receipt_id });
  }
  if (input.tool === "corptie_project_code_read") {
    return service.pointRead({
      logicalSessionId,
      targetSessionId: args.target_session_id,
      snapshotReceiptId: args.snapshot_receipt_id,
      snapshotPolicy: args.snapshot_policy,
      path: args.path,
      startLine: args.start_line,
      lineCount: args.line_count,
      maxBytes: args.max_bytes,
      maxScanBytes: args.max_scan_bytes,
      signal: input.signal
    });
  }
  throw coded("HOST_TOOL_UNSUPPORTED", `Unsupported project-code tool: ${input.tool}`);
}

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
