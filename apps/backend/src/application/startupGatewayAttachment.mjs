import { randomBytes } from "node:crypto";

// Only the backend owns these entries. A gateway can claim the route chosen by
// its creation attempt, never a Session supplied by the gateway itself.
const attempts = new Map();
const tickets = new Map();

export function revokeStartupGateway(operationId, expectedTicket = null) {
  const ticket = attempts.get(operationId);
  if (!ticket || (expectedTicket && expectedTicket !== ticket)) return;
  clearTimeout(tickets.get(ticket).timer);
  tickets.delete(ticket);
  attempts.delete(operationId);
}

export function issueStartupGateway(operationId) {
  revokeStartupGateway(operationId);
  const ticket = randomBytes(32).toString("base64url");
  const timer = setTimeout(() => revokeStartupGateway(operationId, ticket), 120_000);
  timer.unref();
  attempts.set(operationId, ticket);
  tickets.set(ticket, { operationId, timer, route: null, sessionId: null });
  return ticket;
}

export function associateStartupGateway(ticket, sessionId) {
  const entry = tickets.get(ticket);
  if (entry) entry.sessionId = sessionId;
}

export function bindStartupGateway(operationId, sessionId, providerBindingId) {
  const entry = tickets.get(attempts.get(operationId));
  if (!entry) return false;
  if (entry.sessionId !== sessionId || !providerBindingId) return false;
  if (entry.route) return entry.route.providerBindingId === providerBindingId;
  entry.route = { sessionId, providerBindingId };
  return true;
}

export function readStartupGateway(ticket) {
  const entry = tickets.get(ticket);
  if (!entry) return undefined;
  return entry.exchanged ? undefined : entry.route;
}

export function finishStartupGateway(ticket, desiredVersion) {
  const entry = tickets.get(ticket);
  if (!entry?.route) return;
  if (!desiredVersion) return revokeStartupGateway(entry.operationId, ticket);
  entry.exchanged = true;
  entry.desiredVersion = desiredVersion;
}

export function consumeStartupObservation(ticket, evidence) {
  const entry = tickets.get(ticket);
  if (!entry?.exchanged || entry.route.sessionId !== evidence.sessionId
    || entry.route.providerBindingId !== evidence.providerBindingId) return null;
  revokeStartupGateway(entry.operationId, ticket);
  return entry.desiredVersion;
}
