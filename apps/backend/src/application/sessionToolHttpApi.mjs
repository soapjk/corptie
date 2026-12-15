import { consumeStartupObservation, finishStartupGateway, readStartupGateway } from "./startupGatewayAttachment.mjs";
import { TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS } from "./hostToolCatalog.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";

// Invoked after the server readiness, preview and maintenance gates.
export function handleSessionToolHttpRequest({
  request, response, url, toolHostService, readJson, sendJson, errorStatus
}) {
  const failure = (stage, fallback, error) => {
    logError(stage, error);
    const retryList = stage === "session-tool-http.catalog" && error.code === "PROVIDER_TOOL_OBSERVATION_STALE"
      && !url.searchParams.has("desiredVersion") && ["preparation_changed", "commit_race"].includes(error.observationReason);
    sendJson(response, errorStatus(error, 403), { error: error.message, code: error.code ?? fallback,
      ...(retryList ? { details: { retryList: true } } : {}) });
  };
  if (url.pathname === "/internal/session/tool/startup" && request.method === "GET") {
    response.setHeader("Cache-Control", "no-store");
    const ticket = header(request, "x-corptie-startup-ticket");
    const route = readStartupGateway(ticket);
    if (route === undefined) sendJson(response, 403, { code: "STARTUP_GATEWAY_EXPIRED", error: "Startup gateway attachment expired." });
    else if (!route) sendJson(response, 200, { tools: TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS, revision: "startup" });
    else toolHostService.prepareGatewayHandoff(route)
      .then(generation => {
        if (readStartupGateway(ticket) !== route) throw new Error("Startup gateway attachment was revoked.");
        finishStartupGateway(ticket, generation);
        sendJson(response, 200, { route, observeBootstrap: Boolean(generation) });
      })
      .catch(error => failure("startup-gateway.handoff", "STARTUP_GATEWAY_HANDOFF_FAILED", error));
    return true;
  }
  const credentials = () => ({
    evidence: {
      kind: "session-binding",
      sessionId: header(request, "x-corptie-session-id"),
      providerBindingId: header(request, "x-corptie-provider-binding-id")
    }
  });
  if (request.method === "POST" && ["/internal/session/tool", "/internal/project-chat/tool"].includes(url.pathname)) {
    const projectChat = url.pathname === "/internal/project-chat/tool";
    readJson(request).then(async (input) => {
      const authentication = credentials();
      if (projectChat) Object.assign(authentication.evidence, { sessionKind: "projectChat", projectId: input.projectId });
      const ticket = !projectChat && header(request, "x-corptie-bootstrap-call");
      const bootstrapGeneration = ticket && consumeStartupObservation(ticket, authentication.evidence);
      if (ticket && !bootstrapGeneration) {
        throw Object.assign(new Error("Startup observation expired or does not match this Session."), {
          code: "STARTUP_GATEWAY_EXPIRED", statusCode: 403
        });
      }
      const result = await toolHostService.execute({
        ...authentication, tool: input.tool, arguments: input.arguments ?? {},
        ...(bootstrapGeneration ? { bootstrapGeneration } : {})
      });
      sendJson(response, 200, result);
    }).catch(error => failure(projectChat ? "project-chat-tool-http.execute" : "session-tool-http.execute",
      projectChat ? "PROJECT_CHAT_TOOL_FAILED" : "SESSION_TOOL_FAILED", error));
    return true;
  }
  if (request.method === "GET" && [
    "/internal/session/tool/catalog", "/internal/session/tool/catalog/revision"
  ].includes(url.pathname)) {
    const isToolsList = url.pathname === "/internal/session/tool/catalog";
    const observationId = (url.searchParams.get("observationId") ?? "").slice(0, 128);
    const record = (status, errorCode = null) => {
      if (isToolsList) console.info("[tool-host-catalog]", JSON.stringify({
        stage: "catalog-http", status, observationId, errorCode
      }));
    };
    record("received");
    try {
      const authentication = credentials();
      if (!isToolsList) {
        Promise.resolve(toolHostService.catalogRevision(authentication))
          .then(revision => sendJson(response, 200, { revision }))
          .catch(error => failure("session-tool-http.revision", "SESSION_TOOL_CATALOG_FAILED", error));
        return true;
      }
      toolHostService.observeGeneratedMcpToolsList({
        ...authentication, desiredVersion: url.searchParams.get("desiredVersion") ?? undefined, observationId
      }).then(result => {
        record("catalog-returned");
        sendJson(response, 200, result);
      }).catch(error => {
        record("observation-rejected", error.code ?? "SESSION_TOOL_CATALOG_FAILED");
        failure("session-tool-http.catalog", "SESSION_TOOL_CATALOG_FAILED", error);
      });
    } catch (error) {
      record("authorization-rejected", error.code ?? "SESSION_TOOL_CATALOG_FAILED");
      failure("session-tool-http.authorize", "SESSION_TOOL_CATALOG_FAILED", error);
    }
    return true;
  }
  return false;
}

function header(request, name) {
  return typeof request.headers[name] === "string" ? request.headers[name].trim() : "";
}
