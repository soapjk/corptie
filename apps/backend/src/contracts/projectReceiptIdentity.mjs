// Project the fixed contract's field names once, before compiling the validator.
// Receipts themselves must use the current identity and retain the closed shape.
export function projectIdentitySchema(schema, { namespaced = false } = {}) {
  const { workId, taskId, ...properties } = schema.properties;
  properties.workerSessionId = taskId;
  if (workId) properties.projectId = namespaced
    ? { ...workId, pattern: "^(?:project|work):.+$", maxLength: 512 }
    : workId;
  const required = schema.required.map(key => key === "taskId" ? "workerSessionId" : key === "workId" ? "projectId" : key);
  return { ...schema, properties, required };
}
