function tool(name, description, properties, required = []) {
  return Object.freeze({
    type: "function",
    name,
    description,
    deferLoading: false,
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false
    }
  });
}

const evidence = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string", minLength: 1 },
    reference: {
      type: "string",
      minLength: 1,
      description: "A reproducible command, local artifact URI, or file/result locator that lets the user verify the evidence."
    }
  },
  required: ["summary", "reference"]
};

const result = {
  type: "object",
  additionalProperties: false,
  properties: {
    criterion: { type: "string", minLength: 1 },
    verdict: { type: "string", enum: ["passed", "failed", "unknown"] },
    evidence: { type: "array", items: evidence }
  },
  required: ["criterion", "verdict", "evidence"]
};

export const taskAcceptanceDynamicTools = Object.freeze([
  tool("corptie_session_capture_integration", "Capture the exact committed integration version of the parent Session before running verification. Capturing a version alone proves no tests and does not affect the Session.", {
    requestId:{type:"string",minLength:8,maxLength:200},expectedHierarchyRevision:{type:"integer",minimum:1},expectedBindingRevision:{type:"integer",minimum:1}
  },["requestId","expectedHierarchyRevision","expectedBindingRevision"]),
  tool(
    "corptie_session_get_bound",
    "Read the current Session scope, version numbers and verification evidence. This Provider-neutral recovery path never accepts an external target and cannot cross Session scope.",
    {}
  ),
  tool(
    "corptie_session_report_acceptance",
    "Report a criterion-by-criterion acceptance assessment for the current Session. Call only after verification. A passed criterion requires reproducible evidence; Session completion alone is never evidence.",
    {
      integrationSnapshotId:{type:"string",minLength:1,description:"Required for a parent coding Session; capture before testing and report only the unchanged version."},
      results: {
        type: "array",
        minItems: 1,
        items: result,
        description: "Non-empty, unique checked outcomes for the current revision. Each passed outcome requires reproducible evidence."
      }
    },
    ["results"]
  )
]);

export async function callTaskAcceptanceDynamicTool(handlers, input = {}) {
  if (!taskAcceptanceDynamicTools.some(tool => tool.name === input.tool)) {
    const error = new Error(`Unsupported Task acceptance tool: ${input.tool}`);
    error.code = "HOST_TOOL_UNSUPPORTED";
    throw error;
  }
  const actorId = String(input.actorId ?? "").trim();
  if (!actorId || !input.metadata?.sessionId) {
    const error = new Error("The Task acceptance tool requires an authenticated Session binding.");
    error.code = "SESSION_REQUIRED";
    throw error;
  }
  const reportAcceptance = typeof handlers === "function" ? handlers : handlers?.reportAcceptance;
  const getBoundWorkerSession = typeof handlers === "object" ? handlers?.getBoundWorkerSession : null;
  const operation = input.tool === "corptie_session_capture_integration" ? handlers?.captureIntegration
    : input.tool === "corptie_session_get_bound" ? getBoundWorkerSession : reportAcceptance;
  if (typeof operation !== "function") {
    const error = new Error("Session acceptance reporting is unavailable.");
    error.code = "TASK_ACCEPTANCE_UNAVAILABLE";
    throw error;
  }
  return operation(actorId, input.arguments ?? {}, input.metadata ?? {});
}
