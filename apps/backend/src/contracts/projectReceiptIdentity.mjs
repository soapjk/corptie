// Called once on freshly parsed, integrity-checked schema bytes. Other fields retain their exact constraints.
export function projectIdentitySchema(schema, { namespaced = false } = {}) {
  const { workId, ...properties } = schema.properties;
  return { ...schema, required: schema.required.map(key => key === "workId" ? "projectId" : key),
    properties: { ...properties, projectId: namespaced
      ? { ...workId, pattern: "^(?:project|work):.+$", maxLength: 512 }
      : workId } };
}
