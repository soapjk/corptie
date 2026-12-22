import {createHash} from "node:crypto";

export const detailSessionMetadata = session => createHash("sha256").update(JSON.stringify(session ? {
  workerSessionId: session.workerSessionId, projectId: session.projectId, kind: session.sessionKind, archived: session.archived,
  agentId: session.agentId, cwd: session.cwd, provider: session.external?.provider,
  model: session.external?.currentModel, reasoning: session.external?.currentReasoningLevel,
  externalCwd: session.external?.cwd, connectionStatus: session.external?.connectionStatus,
  routingVersion: session.external?.routingVersion, workspaceId: session.external?.workspace?.workspaceId,
  capabilities: Object.fromEntries(Object.entries(session.capabilities ?? {}).filter(([, value]) => typeof value === "boolean"))
} : null)).digest("hex");
