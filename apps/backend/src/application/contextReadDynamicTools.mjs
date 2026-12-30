export const contextSections = Object.freeze({
  project: ["overview", "workerSessions", "sessions", "artifacts"],
  workerSession: ["definition", "summary", "sessions", "artifacts", "checklist", "deliveries", "verification"],
  session: ["overview", "messages", "message"], agent: ["overview"], artifact: ["metadata"]
});
const resourceType = { type: "string", enum: Object.keys(contextSections) };
const id = { type: "string", minLength: 1, maxLength: 200 };
const cursor = { type: "string", minLength: 1, maxLength: 4096 };
const limit = { type: "integer", minimum: 1, maximum: 10, description: "1–10 items per page. Use the returned cursor to continue." };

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
    description: "Read one product resource or a bounded section of its persistent data by exact ID. Use workerSession for TaskSession checklists, deliveries and verification. Use session with messages for text search, or message with item_id for one message. Artifact bodies use corptie_artifact_get with an immutable version and hash.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["target_type", "target_id"],
      properties: {
        target_type: resourceType, target_id: id,
        section: { type: "string", enum: [...new Set(Object.values(contextSections).flat())] },
        item_id: id, query: { type: "string", maxLength: 200 }, cursor, limit
      },
      allOf: [
        ...Object.entries(contextSections).map(([type, sections]) => ({
          if: { required: ["target_type"], properties: { target_type: { const: type } } },
          then: { properties: { section: { enum: sections } } }
        })),
        { if: { required: ["section"], properties: { section: { const: "message" } } },
          then: { required: ["item_id"] }, else: { not: { required: ["item_id"] } } },
        { if: { required: ["query"] }, then: { required: ["section"], properties: { section: { const: "messages" } } } }
      ]
    }
  })
]);

export function callContextReadDynamicTool(service, input) {
  if (!service) throw new Error("Context read service is unavailable.");
  return service.execute(input);
}
