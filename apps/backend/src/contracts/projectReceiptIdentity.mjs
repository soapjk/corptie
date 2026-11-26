// Use a read projection for legacy receipts. Hashes and references are checked against the original bytes.
export function projectReceiptIdentity(receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)
      || !Object.hasOwn(receipt, "workId") || Object.hasOwn(receipt, "projectId")) return receipt;
  const { workId, ...fields } = receipt;
  return { ...fields, projectId: workId };
}

export function projectToolsetReceiptFields(receipt) {
  const identity = projectReceiptIdentity(receipt?.identity);
  return identity === receipt?.identity ? receipt : { ...receipt, identity };
}

// Called once on freshly parsed, integrity-checked schema bytes. Other fields retain their exact constraints.
export function projectIdentitySchema(schema, { namespaced = false } = {}) {
  const { workId, ...properties } = schema.properties;
  return { ...schema, required: schema.required.map(key => key === "workId" ? "projectId" : key),
    properties: { ...properties, projectId: namespaced
      ? { ...workId, pattern: "^(?:project|work):.+$", maxLength: 512 }
      : workId } };
}
