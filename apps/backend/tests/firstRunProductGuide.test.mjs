import assert from "node:assert/strict";
import test from "node:test";
import { HostToolCatalog, TOOL_RESTRICTED_GATEWAY } from "../src/application/hostToolCatalog.mjs";
import { ToolHostService } from "../src/application/toolHostService.mjs";
import { catalogPermission } from "../src/application/platformCatalogPermission.mjs";
import { FIRST_RUN_GUIDE_TOOL, FIRST_RUN_GREETING_SOURCE, firstRunGreetingId,
  lookupFirstRunProductGuide } from "../src/application/firstRunProductGuide.mjs";

const guideArguments = { topic: "create_project", language: "zh-Hans" };

test("guide provides project requirements and only gives client steps for the supported release", () => {
  const current = lookupFirstRunProductGuide(guideArguments);
  assert.equal(current.status, "found");
  assert.equal(current.clientSteps, undefined);
  assert.deepEqual(current.requiredInputs.clone, ["name", "contributorAgentIds", "directory.path", "git.url"]);
  for (const client of ["macOS", "iPad"]) {
    const exact = lookupFirstRunProductGuide({ ...guideArguments, client, clientVersion: current.release });
    assert.equal(exact.status, "found");
    assert.ok(exact.clientSteps);
    const missingVersion = lookupFirstRunProductGuide({ ...guideArguments, client });
    assert.equal(missingVersion.reasonCode, "CLIENT_VERSION_REQUIRED");
    const otherVersion = lookupFirstRunProductGuide({ ...guideArguments, client, clientVersion: "999.1.0" });
    assert.equal(otherVersion.status, "client_details_required");
    assert.equal(otherVersion.clientSteps, undefined);
    assert.equal(otherVersion.nextStep, current.nextStep);
  }
  assert.throws(() => lookupFirstRunProductGuide({ ...guideArguments, path: "/private/path" }),
    { code: "TOOL_ARGUMENT_SCHEMA_INVALID" });
});

test("gateway authorizes only the exact first-run session and never publishes the tool", async () => {
  const firstId = "session:first-run";
  const greeting = { id: firstRunGreetingId(firstId), source: FIRST_RUN_GREETING_SOURCE, type: "agentMessage" };
  const reads = [];
  const diagnostics = [];
  const catalog = new HostToolCatalog();
  const initialCatalog = catalog.snapshot();
  const toolHost = new ToolHostService({
    catalog, registry: {},
    resolveInvocation: input => {
      const binding = { platformAdmin: input.sessionId !== "session:revoked", sessionId: input.sessionId, providerBindingId: "binding" };
      const metadata = { ...catalogPermission(binding), sessionKind: input.sessionKind, sessionId: input.sessionId,
        logicalSessionId: `logical:${input.sessionId}`, providerBindingId: binding.providerBindingId };
      return { ...input, metadata, context: { revalidate: async () => ({ actorId: input.actorId, metadata }) } };
    },
    readSessionItem: (sessionId, itemId) => {
      reads.push({ sessionId, itemId });
      return greeting; // Even a copied greeting from a fork cannot authorize the fork.
    },
    recordRuntimeEvent: event => diagnostics.push(event)
  });
  const call = (sessionId, actorId = "agent:guide", sessionKind = "assistantChat", args = guideArguments) => toolHost.execute({
    tool: TOOL_RESTRICTED_GATEWAY, arguments: { tool: FIRST_RUN_GUIDE_TOOL, arguments: args }, sessionId, actorId, sessionKind
  });

  assert.equal((await call(firstId)).status, "found");
  assert.deepEqual(reads, [{ sessionId: firstId, itemId: greeting.id }]);
  assert.equal(diagnostics.length, 0);
  for (const [id, actor, kind] of [["session:fork", "agent:guide", "assistantChat"],
    [firstId, "agent:guide", "projectChat"], [firstId, "agent:guide", "worker"], ["session:revoked", "agent:guide", "assistantChat"]]) {
    await assert.rejects(call(id, actor, kind), { code: "SESSION_TOOL_FORBIDDEN" });
  }
  assert.equal(reads.length, 2); // The fork alone needs a marker lookup to distinguish it from the original.
  await assert.rejects(call(firstId, "agent:guide", "assistantChat", { ...guideArguments, path: "/private/path" }),
    { code: "TOOL_ARGUMENT_SCHEMA_INVALID" });
  assert.equal(diagnostics.length, 5);
  assert.doesNotMatch(JSON.stringify(diagnostics), /private\/path/);
  assert.equal(catalog.entry(FIRST_RUN_GUIDE_TOOL), null);
  assert.equal(catalog.snapshot(), initialCatalog);
  assert.doesNotMatch(toolHost.discoveryContext().prompt, /corptie_product_guide_get/);
});
