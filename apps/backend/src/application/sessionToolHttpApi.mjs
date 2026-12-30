import { authenticGatewayBinding } from "../utils/collaborationRuntime.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";

// Invoked after the server readiness, preview and maintenance gates.
export function handleSessionToolHttpRequest({
  request, response, url, toolHostService, readJson, sendJson, errorStatus
}) {
  const failure = (stage, fallback, error) => {
    logError(stage, error);
    sendJson(response, errorStatus(error, 403), { error: error.message, code: error.code ?? fallback });
  };
  const path = url.pathname;
  const posting = request.method === "POST" && ["/internal/session/tool", "/internal/project-chat/tool"].includes(path);
  const listing = request.method === "GET" && ["/internal/session/tool/catalog", "/internal/session/tool/catalog/revision"].includes(path);
  if (!posting && !listing) return false;
  const bindingId = header(request, "x-corptie-provider-binding-id");
  if (!authenticGatewayBinding(bindingId, header(request, "x-corptie-mcp-binding-proof"))
      || (request.headers["x-corptie-session-id"] != null && !header(request, "x-corptie-session-id"))) {
    sendJson(response, 403, { code: "SESSION_TOOL_SCOPE_REQUIRED", error: "Missing or invalid MCP connection identity." });
    return true;
  }
  const credentials = () => ({
    evidence: {
      kind: header(request, "x-corptie-session-id") ? "session-binding" : "provider-binding",
      sessionId: header(request, "x-corptie-session-id"),
      providerBindingId: bindingId
    }
  });
  if (posting) {
    const projectChat = url.pathname === "/internal/project-chat/tool";
    readJson(request).then(async (input) => {
      const authentication = credentials();
      if (projectChat) Object.assign(authentication.evidence, { sessionKind: "projectChat", projectId: input.projectId });
      const result = await toolHostService.execute({
        ...authentication, tool: input.tool, arguments: input.arguments ?? {},
        ...(typeof input.invocationId === "string" && input.invocationId && { invocationId: input.invocationId })
      });
      sendJson(response, 200, result);
    }).catch(error => failure(projectChat ? "project-chat-tool-http.execute" : "session-tool-http.execute",
      projectChat ? "PROJECT_CHAT_TOOL_FAILED" : "SESSION_TOOL_FAILED", error));
    return true;
  }
  const revision = path.endsWith("/revision");
  Promise.resolve().then(() => revision
    ? Promise.resolve(toolHostService.catalogRevision(credentials())).then(value => ({ revision: value }))
    : toolHostService.observeGeneratedMcpToolsList({ ...credentials(),
        desiredVersion: url.searchParams.get("desiredVersion") ?? undefined,
        observationId: url.searchParams.get("observationId") ?? undefined }))
    .then(result => sendJson(response, 200, result))
    .catch(error => failure("session-tool-http.catalog", "SESSION_TOOL_CATALOG_FAILED", error));
  return true;
}

function header(request, name) {
  return typeof request.headers[name] === "string" ? request.headers[name].trim() : "";
}
