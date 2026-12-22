import assert from "node:assert/strict";
import test from "node:test";
import { createSessionToolContextResolver } from "../src/application/sessionToolScope.mjs";
import {
  createSessionToolBindingProjection, desiredToolDomainIds, appliedToolDomainIds
} from "../src/application/sessionToolBindingProjection.mjs";

import { createBusinessRecords } from "../src/store/repositories/businessRecords.mjs";

function fixture() {
  const session = { id: "session:1", agentId: "agent:1", sessionKind: "worker", workerSessionId: "logical:1" };
  const task = { legacy_session_id: session.id, ownership_revision: 4 };
  const binding = {
    bindingId: "binding:1", providerId: "provider:test", providerSessionId: "native:1",
    providerThreadId: "thread:1", routingVersion: 2, state: "active"
  };
  const logical = {
    logicalSessionId: "logical:1", legacySessionId: session.id, sessionKind: "worker", ownershipRevision: 4,
    activeThreadId: binding.providerThreadId, activeBinding: binding, routingVersion: 2
  };
  const queries = [], preparations = [];
  const store = {
    getSession: () => session,
    getWorkerSession: () => task,
    getSessionOwnership: () => ({
      logicalSessionId: logical.logicalSessionId, routingVersion: logical.routingVersion,
      sessionKind: logical.sessionKind, workerSessionId: logical.logicalSessionId, projectId: logical.projectId,
      parentLogicalSessionId: logical.parentLogicalSessionId, historicalSessionId: task.legacy_session_id,
      isCurrentWorker: task.legacy_session_id === session.id
    }),
    getLogicalSession: () => logical,
    getLogicalSessionByLegacySessionId: () => logical,
    getLogicalSessionByProviderThreadId: () => logical,
    getSessionToolCatalogMaterialization: () => ({
      desiredDomains: ["task-acceptance"], appliedDomains: [{ domainId: "git" }]
    }),
    selectOne: (sql, args) => { queries.push({ sql, args }); return null; }
  };
  store.records = createBusinessRecords(store);
  const projection = createSessionToolBindingProjection({
    store,
    prepareDesiredReplacement: (input) => { preparations.push(input); return input; }
  });
  return { projection, store, session, task, logical, binding, queries, preparations };
}

test("current binding identity is read afresh and stale binding IDs are rejected", () => {
  const f = fixture();
  assert.equal(f.projection.resolveToolHostBinding("logical:1", "stale"), null);
  f.logical.parentLogicalSessionId = "logical:parent";
  const current = f.projection.resolveToolHostBinding("logical:1", "binding:1");
  assert.equal(current.taskSessionAuthorization, "current");
  assert.equal(current.parentLogicalSessionId, "logical:parent");
  assert.equal(current.authorizationRevision, 4);
  assert.equal(current.isCurrent, true);
  assert.equal(f.queries.length, 0);
  f.logical.activeThreadId = "thread:new";
  f.session.deletedAt = "now";
  const changed = f.projection.resolveToolHostBinding("logical:1", "binding:1");
  assert.equal(changed, null);
});

test("Session ownership supplies current worker and parent together for tool discovery", () => {
  const f = fixture();
  Object.assign(f.logical, { lifecycleState: "active", sessionKind: "worker", agentId: f.session.agentId });
  let reads = 0;
  f.logical.parentLogicalSessionId = "logical:root";
  const getOwner = f.store.getSessionOwnership;
  f.store.getSessionOwnership = () => { reads++; return getOwner(); };
  f.store.getWorkerSession = () => assert.fail("ownership already resolved the worker");
  let lookups = 0;
  f.store.getLogicalSessionByLegacySessionId = () => { lookups++; return f.logical; };
  f.store.getLogicalSession = () => assert.fail("do not reload a route already obtained from transport evidence");
  const resolve = createSessionToolContextResolver({ store: f.store, projectToolHostBinding: f.projection.projectToolHostBinding });
  const { context } = resolve({ evidence: { kind: "session-binding", sessionId: f.session.id, providerBindingId: "binding:1" } });
  const current = context.binding;
  assert.equal(current.workerSessionId, f.session.workerSessionId);
  assert.equal(current.parentWorkerSessionId, "logical:root");
  assert.equal(current.currentTaskSessionId, f.session.id);
  assert.equal(reads, 1);
  assert.equal(lookups, 1);
  f.store.getSessionOwnership = () => ({ isCurrentWorker: false });
  assert.throws(() => context.revalidate(), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
  assert.equal(lookups, 2);
});

test("startup authorization checks managed execution fallback without granting current ownership", () => {
  const f = fixture();
  f.task.legacy_session_id = null;
  f.store.selectOne = (sql, args) => {
    f.queries.push({ sql, args });
    return sql.includes("FROM execution_spaces")
      ? { startup_operation_id: "execution:1", resource_version: 7 } : null;
  };
  const result = f.projection.resolveToolHostBinding("logical:1", "binding:1");
  assert.equal(result.taskSessionAuthorization, "startup");
  assert.equal(result.startupOperationId, "execution:1");
  assert.equal(result.currentTaskSessionId, null);
  assert.equal(result.authorizationRevision, 7);
  assert.equal(f.queries.length, 2);
  assert.deepEqual(f.queries[0].args, ["logical:1", "session:1", "logical:1", "provider:test", "native:1"]);
  assert.match(f.queries[0].sql, /startup.state IN \('session_bound','provider_bound'\)/);
  assert.match(f.queries[1].sql, /execution.strategy='managedSandbox'/);
});

test("an unowned Worker without startup evidence remains unauthorized", () => {
  const f = fixture();
  f.task.legacy_session_id = null;
  const result = f.projection.resolveToolHostBinding("logical:1", "binding:1");
  assert.equal(result, null);
});

test("an unrelated projection or project never falls back to startup authorization", () => {
  const f = fixture();
  f.task.legacy_session_id = "session:previous";
  assert.equal(f.projection.resolveToolHostBinding("logical:1", "binding:1"), null);
  f.task.legacy_session_id = f.session.id;
  f.logical.projectId = "work:other";
  assert.equal(f.projection.resolveToolHostBinding("logical:1", "binding:1"), null);
  assert.equal(f.queries.length, 0);
});

test("a shadow cannot claim current worker authority without a live delegation", () => {
  const f = fixture();
  f.session.sessionPurpose = "coordinationShadow";
  f.store.getSessionOwnership = () => assert.fail("no ordinary worker authorization for a shadow");
  assert.equal(f.projection.resolveToolHostBinding("logical:1", "binding:1"), null);
});

test("replacement preserves desired and applied domains with legacy acceptance alias normalization", async () => {
  const f = fixture();
  await f.projection.prepareDesiredWorkspaceToolMaterialization({
    logicalSessionId: "logical:1", sessionId: "session:1",
    sourceBinding: f.binding,
    binding: { ...f.binding, bindingId: "binding:new", routingVersion: 5 }
  });
  const prepared = f.preparations[0];
  assert.deepEqual(prepared.desiredDomains, ["git", "task-acceptance"]);
  assert.equal(prepared.binding.providerBindingId, "binding:new");
  assert.equal(prepared.binding.authorizationRevision, 5);
  assert.equal(prepared.binding.sessionId, "session:1");
});

test("applied domains require a matching applied revision and metadata favors the authoritative route", () => {
  assert.deepEqual(desiredToolDomainIds({ desiredDomains: ["git", "git", null] }), ["git"]);
  assert.deepEqual(appliedToolDomainIds({
    status: "applied", appliedVersion: 1, desiredVersion: 2, appliedDomains: ["git"]
  }), []);
  assert.deepEqual(appliedToolDomainIds({
    status: "applied", appliedVersion: 2, desiredVersion: 2, appliedDomains: [{ domainId: "git" }, "git"]
  }), ["git"]);
  const f = fixture();
  const metadata = f.projection.sessionToolMetadata(f.session);
  assert.equal(metadata.logicalSessionId, "logical:1");
  assert.equal(metadata.providerBindingId, "binding:1");
});
