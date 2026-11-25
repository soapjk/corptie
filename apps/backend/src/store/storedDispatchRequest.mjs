// Preserve field order for the existing idempotency comparison with older receipts.
export function readDispatchRequest(row) {
  const request = JSON.parse(row.request_json);
  if (request.creation && Object.hasOwn(request.creation, "agentId")) {
    request.creation = Object.fromEntries(Object.entries(request.creation).map(([key, value]) =>
      [key === "agentId" ? "roleId" : key, value]));
  }
  return request;
}
