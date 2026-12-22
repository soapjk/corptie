const resourceType = { type: "string", enum: ["project", "workerSession", "session", "agent", "artifact"] };
const id = { type: "string", minLength: 1, maxLength: 200 };
const cursor = { type: "string", minLength: 1, maxLength: 4096 };
const limit = { type: "integer", minimum: 1, maximum: 10 };

export const contextReadDynamicTools = Object.freeze([
  Object.freeze({
    executionEffect: "read",
    type: "function", name: "corptie_context_search", deferLoading: false,
    description: "Search bounded, read-only Project/Task/Session/Artifact reference material in an exact target Project. The caller's Session binding never changes.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["target_project_id"],
      properties: {
        target_project_id: id, query: { type: "string", maxLength: 200 },
        resource_types: { type: "array", uniqueItems: true, maxItems: 3,
          items: { type: "string", enum: ["workerSession", "session", "artifact"] } },
        cursor, limit
      }
    }
  }),
  Object.freeze({
    executionEffect: "read",
    type: "function", name: "corptie_context_read", deferLoading: false,
    description: "Read one product resource or a bounded section of its persistent data by exact ID. For Session messages, query searches persistent conversation text. Artifact bodies use corptie_artifact_get with an immutable version and hash.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["target_type", "target_id"],
      properties: {
        target_type: resourceType, target_id: id,
        section: { type: "string", enum: ["overview", "definition", "summary", "workerSessions", "sessions", "artifacts", "messages", "message", "metadata", "checklist", "deliveries", "verification"] },
        item_id: id, query: { type: "string", maxLength: 200 }, cursor, limit
      }
    }
  })
]);

export function callContextReadDynamicTool(service, input) {
  if (!service) throw new Error("Context read service is unavailable.");
  return service.execute(input);
}
